import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ActionResult,
  CuaDriverLike,
  ImageContent,
  SnapshotImage,
  ToolResult,
} from "@trycua/cua-driver";
import {
  CuaError,
  type CuaActionResult,
  type CuaAppInfo,
  type CuaBackend,
  type CuaDesktopState,
  type CuaModifier,
  type CuaMouseButton,
  type CuaProgramImage,
  type CuaWindowInfo,
  type CuaWindowStateResult,
} from "./types.js";

type CuaDriverWithDestroy = CuaDriverLike & {
  uniffiDestroy?: () => void;
};

type ActionTargetInput =
  | { kind: "window"; pid: number; windowId: string }
  | { kind: "desktop" };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ACTION_EFFECT_REFUSED = 4;
const ACTION_DELIVERY_BACKGROUND = 0;
const ACTION_DELIVERY_FOREGROUND = 1;

export function parsePngDimensions(buffer: Buffer): { width: number; height: number } {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { width: 0, height: 0 };
  }
  const chunkType = buffer.subarray(12, 16).toString("ascii");
  if (chunkType !== "IHDR") {
    return { width: 0, height: 0 };
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function parseWindowIdToBigInt(windowId: string): bigint {
  const trimmed = windowId.trim();
  if (!trimmed) {
    throw new CuaError("INVALID_ARGUMENT", "windowId must be a non-empty integer string.");
  }
  try {
    const parsed = BigInt(trimmed);
    if (parsed <= 0n) {
      throw new CuaError("INVALID_ARGUMENT", `windowId must be positive: ${windowId}`);
    }
    return parsed;
  } catch (err) {
    if (err instanceof CuaError) throw err;
    throw new CuaError("INVALID_ARGUMENT", `Invalid windowId: ${windowId}`);
  }
}

function parseWindowIdToJsonNumber(windowId: string): number {
  const parsed = parseWindowIdToBigInt(windowId);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CuaError("INVALID_ARGUMENT", `windowId exceeds safe integer range: ${windowId}`);
  }
  return Number(parsed);
}

function asyncOpts(signal?: AbortSignal): { signal: AbortSignal } | undefined {
  return signal ? { signal } : undefined;
}

function parseStructuredJson(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed structuredJson
  }
  return undefined;
}

function mapErrorCode(code: string | undefined, message: string): CuaError {
  const normalizedCode = (code ?? "").trim().toLowerCase();
  const normalizedMsg = message.toLowerCase();

  if (
    normalizedCode === "background_unavailable" ||
    normalizedMsg.includes("background_unavailable")
  ) {
    return new CuaError("BACKGROUND_UNAVAILABLE", message);
  }
  if (
    normalizedCode === "stale_revision" ||
    normalizedCode === "stale_snapshot" ||
    normalizedCode === "screenshot_context_missing" ||
    normalizedCode === "capture_stale" ||
    normalizedCode === "capture_expired" ||
    normalizedCode === "capture_not_found" ||
    normalizedMsg.includes("stale_revision") ||
    normalizedMsg.includes("stale_snapshot") ||
    normalizedMsg.includes("no screenshot frame for window")
  ) {
    return new CuaError("STALE_SNAPSHOT", message);
  }
  if (
    normalizedCode === "window_not_found" ||
    normalizedCode === "window_target_not_found" ||
    normalizedCode === "not_found" ||
    normalizedMsg.includes("window_not_found")
  ) {
    return new CuaError("WINDOW_NOT_FOUND", message);
  }
  if (normalizedCode === "invalid_argument" || normalizedCode === "invalid_params") {
    return new CuaError("INVALID_ARGUMENT", message);
  }
  return new CuaError("NATIVE_ERROR", message);
}

function wrapUnknownError(err: unknown, signal?: AbortSignal): never {
  if (err instanceof CuaError) throw err;
  if (signal?.aborted) {
    throw new CuaError("ABORTED", "CUA driver operation aborted.");
  }
  if (err instanceof Error && err.name === "AbortError") {
    throw new CuaError("ABORTED", err.message || "CUA driver operation aborted.");
  }
  const message = err instanceof Error ? err.message : String(err);
  throw mapErrorCode(undefined, message);
}

function deliveryModeFromAction(
  action: ActionResult | undefined,
  fallback: "background" | "foreground",
): "background" | "foreground" {
  const mode = action?.delivery?.mode;
  if (mode === ACTION_DELIVERY_BACKGROUND) return "background";
  if (mode === ACTION_DELIVERY_FOREGROUND) return "foreground";
  return fallback;
}

function assertToolResultOk(result: ToolResult): Record<string, unknown> | undefined {
  const structured = parseStructuredJson(result.structuredJson);
  const actionRefused = result.action?.effect === ACTION_EFFECT_REFUSED;
  if (result.isError || actionRefused) {
    const code =
      result.errorCode ??
      result.action?.error?.code ??
      (typeof structured?.error_code === "string" ? structured.error_code : undefined);
    const baseMsg =
      result.action?.summary ??
      (result.text.trim() || (typeof structured?.error === "string" ? structured.error : undefined)) ??
      code ??
      "CUA driver tool call failed";
    const hint = result.action?.error?.hint;
    const message = hint ? `${baseMsg} (${hint})` : baseMsg;
    throw mapErrorCode(code, message);
  }
  return structured;
}

function isScreenshotContextMissing(result: ToolResult): boolean {
  const code = (result.errorCode ?? result.action?.error?.code ?? "").trim().toLowerCase();
  if (code === "screenshot_context_missing") return true;
  return /no screenshot frame for window/i.test(result.text);
}

function parseBoundsObject(
  raw: unknown,
): { x: number; y: number; width: number; height: number } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const x = obj.x;
  const y = obj.y;
  const width = obj.width ?? obj.w;
  const height = obj.height ?? obj.h;
  if (
    typeof x === "number" && Number.isFinite(x) &&
    typeof y === "number" && Number.isFinite(y) &&
    typeof width === "number" && Number.isFinite(width) && width > 0 &&
    typeof height === "number" && Number.isFinite(height) && height > 0
  ) {
    return { x, y, width, height };
  }
  return undefined;
}

function toActionResult(
  result: ToolResult,
  fallbackMode: "background" | "foreground",
): CuaActionResult {
  const structured = assertToolResultOk(result);
  const note = result.action?.summary ?? (result.text.trim() || undefined);
  return {
    dispatched: true,
    deliveryMode: deliveryModeFromAction(result.action, fallbackMode),
    note,
    data: structured,
  };
}

export function buildTargetArgs(target: ActionTargetInput): Record<string, unknown> {
  if (target.kind === "desktop") {
    return {
      target: { kind: "desktop", display_id: "primary" },
    };
  }
  const windowIdNum = parseWindowIdToJsonNumber(target.windowId);
  return {
    target: { kind: "window", pid: target.pid, window_id: windowIdNum },
  };
}

function buildScreenshotImage(
  capturesDir: string,
  image: ImageContent | SnapshotImage,
  options: {
    captureId?: string;
    windowId?: string;
    saveCaptures: boolean;
    log?: (line: string) => void;
  },
): CuaProgramImage {
  if (!image.dataBase64 || image.dataBase64.trim().length === 0) {
    throw new CuaError("NATIVE_ERROR", "CUA driver returned an empty screenshot buffer.");
  }
  const headerBuffer = Buffer.from(image.dataBase64.slice(0, 32), "base64");
  if (headerBuffer.length === 0) {
    throw new CuaError("NATIVE_ERROR", "CUA driver returned an empty screenshot buffer.");
  }
  const { width, height } = parsePngDimensions(headerBuffer);

  let filePath: string | undefined;
  if (options.saveCaptures) {
    filePath = join(capturesDir, `cua-shot-${randomUUID()}.png`);
    const targetPath = filePath;
    const rawBase64 = image.dataBase64;
    void (async () => {
      await mkdir(capturesDir, { recursive: true });
      await writeFile(targetPath, Buffer.from(rawBase64, "base64"));
    })().catch((err) => {
      options.log?.(
        `[cua:driver] async screenshot save warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  return {
    __cuaImage: true,
    mimeType: "image/png",
    width,
    height,
    ...(filePath !== undefined ? { filePath } : {}),
    data: image.dataBase64,
    captureId: options.captureId,
    windowId: options.windowId,
  };
}

export interface CuaDriverBackendOptions {
  driver?: CuaDriverLike;
  clipboardRestoreDelayMs?: number;
  saveCaptures?: boolean;
}

export function createCuaDriverBackend(
  capturesDir: string,
  log?: (line: string) => void,
  options?: CuaDriverBackendOptions,
): CuaBackend {
  let driver: CuaDriverWithDestroy | undefined;
  let startPromise: Promise<void> | undefined;
  let sessionId = `pi-os-${randomUUID().slice(0, 8)}`;
  let sessionStarted = false;
  let lifecycleGen = 0;
  const saveCaptures = options?.saveCaptures ?? process.env.PI_OS_CUA_SAVE_CAPTURES === "1";
  const clipboardRestoreDelayMs =
    options?.clipboardRestoreDelayMs !== undefined &&
    Number.isFinite(options.clipboardRestoreDelayMs) &&
    options.clipboardRestoreDelayMs >= 0
      ? options.clipboardRestoreDelayMs
      : 120;
  interface WindowFrameState {
    bounds?: { x: number; y: number; width: number; height: number };
    lastScreenshotSize?: { width: number; height: number };
  }
  interface WindowFrameShotUpdate {
    state: WindowFrameState;
    freshBounds?: { x: number; y: number; width: number; height: number };
  }
  const windowFrameByWindow = new Map<string, WindowFrameState>();

  const updateWindowBounds = (
    windowId: string,
    bounds: { x: number; y: number; width: number; height: number },
  ): void => {
    const existing = windowFrameByWindow.get(windowId);
    if (existing) {
      existing.bounds = bounds;
    } else {
      windowFrameByWindow.set(windowId, { bounds });
    }
  };

  const updateWindowFrameFromShot = (
    windowId: string,
    structured: Record<string, unknown> | undefined,
  ): WindowFrameShotUpdate => {
    const existing = windowFrameByWindow.get(windowId) ?? {};
    const freshBounds = parseBoundsObject(structured?.window_bounds);
    const bounds = freshBounds ?? existing.bounds;
    const next: WindowFrameState = {
      bounds,
      lastScreenshotSize: freshBounds
        ? { width: freshBounds.width, height: freshBounds.height }
        : existing.lastScreenshotSize ?? (bounds ? { width: bounds.width, height: bounds.height } : undefined),
    };
    windowFrameByWindow.set(windowId, next);
    return { state: next, freshBounds };
  };

  const ensureDriver = async (signal?: AbortSignal): Promise<CuaDriverWithDestroy> => {
    if (signal?.aborted) {
      throw new CuaError("ABORTED", "CUA driver operation aborted.");
    }
    if (!driver) {
      await start(signal);
    }
    if (!driver) {
      throw new CuaError("NATIVE_ERROR", "CUA driver failed to initialize.");
    }
    return driver;
  };

  const destroyDriverInstance = async (
    instance: CuaDriverWithDestroy,
    endSessId?: string,
  ): Promise<void> => {
    if (endSessId) {
      try {
        await instance.endSession({ session: endSessId });
      } catch (err) {
        log?.(`[cua:driver] endSession warning: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      await instance.shutdown();
    } catch (err) {
      log?.(`[cua:driver] shutdown warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      instance.uniffiDestroy?.();
    } catch {
      // best-effort native cleanup
    }
  };

  const start = async (signal?: AbortSignal): Promise<void> => {
    if (driver && sessionStarted) return;
    if (startPromise) return startPromise;

    const myGen = lifecycleGen;
    startPromise = (async () => {
      if (signal?.aborted) {
        throw new CuaError("ABORTED", "CUA driver startup aborted.");
      }
      try {
        let instance: CuaDriverWithDestroy;
        if (options?.driver) {
          instance = options.driver as CuaDriverWithDestroy;
        } else {
          const sdk = await import("@trycua/cua-driver");
          if (myGen !== lifecycleGen) {
            throw new CuaError("ABORTED", "CUA driver was disposed during startup.");
          }
          instance = sdk.CuaDriver.create({
            embedded: true,
            claudeCodeCompatibility: false,
          }) as CuaDriverWithDestroy;
        }
        const nextSessionId = `pi-os-${randomUUID().slice(0, 8)}`;
        try {
          await instance.startSession({ session: nextSessionId }, asyncOpts(signal));
        } catch (startErr) {
          await destroyDriverInstance(instance);
          throw startErr;
        }
        if (myGen !== lifecycleGen) {
          await destroyDriverInstance(instance, nextSessionId);
          throw new CuaError("ABORTED", "CUA driver was disposed during startup.");
        }
        sessionId = nextSessionId;
        driver = instance;
        sessionStarted = true;
        log?.(`[cua:driver] started embedded session ${sessionId}`);
      } catch (err) {
        if (myGen === lifecycleGen) {
          startPromise = undefined;
        }
        wrapUnknownError(err, signal);
      }
    })();

    return startPromise;
  };

  const dispose = async (): Promise<void> => {
    lifecycleGen += 1;
    const active = driver;
    const hadSession = sessionStarted;
    const activeSessionId = sessionId;
    driver = undefined;
    sessionStarted = false;
    startPromise = undefined;
    windowFrameByWindow.clear();
    if (!active) return;

    await destroyDriverInstance(active, hadSession ? activeSessionId : undefined);
  };

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> => {
    const active = await ensureDriver(signal);
    try {
      return await active.callTool(name, JSON.stringify(args), asyncOpts(signal));
    } catch (err) {
      wrapUnknownError(err, signal);
    }
  };

  const listApps = async (signal?: AbortSignal): Promise<CuaAppInfo[]> => {
    const active = await ensureDriver(signal);
    try {
      const output = await active.listApps({}, asyncOpts(signal));
      return output.apps.map((app) => ({
        id: app.bundleId || app.launchPath || app.name,
        displayName: app.name,
        isRunning: Boolean(app.running),
        pid: app.running && app.pid > 0 ? app.pid : undefined,
        bundleId: app.bundleId,
        launchPath: app.launchPath,
        kind: app.kind,
      }));
    } catch (err) {
      wrapUnknownError(err, signal);
    }
  };

  const listWindows = async (
    filter?: { pid?: number; onScreenOnly?: boolean },
    signal?: AbortSignal,
  ): Promise<CuaWindowInfo[]> => {
    const active = await ensureDriver(signal);
    try {
      const output = await active.listWindows(
        {
          pid: filter?.pid,
          onScreenOnly: filter?.onScreenOnly,
        },
        asyncOpts(signal),
      );
      return output.windows.map((win) => {
        const winId = win.windowId.toString(10);
        const bounds = {
          x: win.bounds.x,
          y: win.bounds.y,
          width: win.bounds.width,
          height: win.bounds.height,
        };
        updateWindowBounds(winId, bounds);
        return {
          windowId: winId,
          pid: win.pid ?? 0,
          appName: win.appName,
          title: win.title,
          bounds,
          isOnScreen: Boolean(win.isOnScreen),
          minimized: Boolean(win.minimized),
        };
      });
    } catch (err) {
      wrapUnknownError(err, signal);
    }
  };

  const launchApp: CuaBackend["launchApp"] = async (app, signal) => {
    const args: Record<string, unknown> = { session: sessionId };
    if (app.aumid) {
      args.aumid = app.aumid;
    } else if (app.bundleId && app.bundleId.includes("!") && !/^[a-zA-Z]:[\\/]/.test(app.bundleId)) {
      // Prefer aumid over launch_path for precise UWP PID capture.
      args.aumid = app.bundleId;
    } else if (app.launchPath) {
      args.launch_path = app.launchPath;
    } else if (app.path) {
      args.path = app.path;
    } else if (app.bundleId) {
      args.bundle_id = app.bundleId;
    } else if (app.name) {
      args.name = app.name;
    } else {
      throw new CuaError("INVALID_ARGUMENT", "launchApp requires name, bundleId, aumid, path, or launchPath.");
    }
    if (app.startMinimized === true) {
      args.start_minimized = true;
    }

    const result = await callTool("launch_app", args, signal);
    return toActionResult(result, "foreground");
  };

  const getScreenSize: CuaBackend["getScreenSize"] = async (signal) => {
    const active = await ensureDriver(signal);
    try {
      const result = await active.getScreenSize({ session: sessionId }, asyncOpts(signal));
      const structured = assertToolResultOk(result);
      const width = Number(structured?.width);
      const height = Number(structured?.height);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { width, height };
      }
      const match = /(\d+)\s*x\s*(\d+)/i.exec(result.text);
      if (match?.[1] && match[2]) {
        return {
          width: Number.parseInt(match[1], 10),
          height: Number.parseInt(match[2], 10),
        };
      }
      throw new CuaError("NATIVE_ERROR", `Unable to parse screen size from CUA driver response: ${result.text}`);
    } catch (err) {
      wrapUnknownError(err, signal);
    }
  };

  const getDesktopState: CuaBackend["getDesktopState"] = async (options, signal) => {
    const includeScreenshot = options?.includeScreenshot !== false;
    const windows = await listWindows({ onScreenOnly: true }, signal);

    if (!includeScreenshot) {
      const size = await getScreenSize(signal);
      return {
        screenWidth: size.width,
        screenHeight: size.height,
        windows,
      };
    }

    const active = await ensureDriver(signal);
    try {
      const result = await active.getDesktopState({ session: sessionId }, asyncOpts(signal));
      const structured = assertToolResultOk(result);
      const captureId =
        typeof structured?.capture_id === "string" ? structured.capture_id : undefined;
      const firstImage = result.images[0];
      const screenshot = firstImage
        ? buildScreenshotImage(capturesDir, firstImage, { captureId, saveCaptures, log })
        : undefined;

      let screenWidth =
        Number(structured?.screen_width ?? structured?.width ?? screenshot?.width ?? 0);
      let screenHeight =
        Number(structured?.screen_height ?? structured?.height ?? screenshot?.height ?? 0);
      if (!(screenWidth > 0 && screenHeight > 0)) {
        const size = await getScreenSize(signal);
        screenWidth = size.width;
        screenHeight = size.height;
      }

      return {
        screenWidth,
        screenHeight,
        screenshot,
        windows,
      };
    } catch (err) {
      wrapUnknownError(err, signal);
    }
  };

  const activateWindow: CuaBackend["activateWindow"] = async (target, signal) => {
    const result = await callTool(
      "bring_to_front",
      {
        pid: target.pid,
        window_id: parseWindowIdToJsonNumber(target.windowId),
        session: sessionId,
      },
      signal,
    );
    return toActionResult(result, "foreground");
  };

  const getWindowState: CuaBackend["getWindowState"] = async (target, options, signal) => {
    if (options.includeScreenshot) {
      // Use callTool so structuredJson exposes capture_id alongside ToolResult.images.
      const args: Record<string, unknown> = {
        pid: target.pid,
        window_id: parseWindowIdToJsonNumber(target.windowId),
        session: sessionId,
        include_accessibility_tree: options.includeAccessibilityTree,
        include_screenshot: true,
      };
      if (options.maxElements !== undefined) args.max_elements = options.maxElements;
      if (options.maxDepth !== undefined) args.max_depth = options.maxDepth;
      if (options.query !== undefined) args.query = options.query;
      if (options.since !== undefined) args.since = options.since;
      if (options.timeoutMs !== undefined) args.timeout_ms = options.timeoutMs;

      const result = await callTool("get_window_state", args, signal);
      const structured = assertToolResultOk(result);
      updateWindowFrameFromShot(parseWindowIdToBigInt(target.windowId).toString(10), structured);
      const captureId =
        typeof structured?.capture_id === "string" ? structured.capture_id : undefined;
      const snapshotId =
        typeof structured?.snapshot_id === "string" ? structured.snapshot_id : undefined;
      const appName =
        typeof structured?.app_name === "string" ? structured.app_name : undefined;
      const windowTitle =
        typeof structured?.window_title === "string" ? structured.window_title : undefined;
      const treeMarkdown =
        typeof structured?.tree_markdown === "string"
          ? structured.tree_markdown
          : typeof structured?.tree_diff === "string"
            ? structured.tree_diff
            : undefined;
      const sinceStatus =
        typeof structured?.since_status === "string" ? structured.since_status : undefined;
      const truncated =
        typeof structured?.truncated === "boolean" ? structured.truncated : undefined;

      const firstImage = result.images[0];
      const screenshot = firstImage
        ? buildScreenshotImage(capturesDir, firstImage, {
            captureId,
            windowId: target.windowId,
            saveCaptures,
            log,
          })
        : undefined;

      return {
        windowId: target.windowId,
        pid: target.pid,
        snapshotId,
        captureId,
        appName,
        windowTitle,
        treeMarkdown,
        sinceStatus,
        truncated,
        screenshot,
      };
    }

    const active = await ensureDriver(signal);
    try {
      const output = await active.getWindowState(
        {
          pid: target.pid,
          windowId: parseWindowIdToBigInt(target.windowId),
          session: sessionId,
          includeAccessibilityTree: options.includeAccessibilityTree,
          includeScreenshot: false,
          maxElements: options.maxElements,
          maxDepth: options.maxDepth,
          query: options.query,
          since: options.since,
          timeoutMs: options.timeoutMs,
        },
        asyncOpts(signal),
      );

      const firstImage = output.images[0];
      const screenshot = firstImage
        ? buildScreenshotImage(capturesDir, firstImage, {
            windowId: output.windowId.toString(10),
            saveCaptures,
            log,
          })
        : undefined;

      return {
        windowId: output.windowId.toString(10),
        pid: output.pid,
        snapshotId: output.snapshotId,
        appName: output.appName,
        windowTitle: output.windowTitle,
        treeMarkdown: output.treeMarkdown ?? output.treeDiff,
        sinceStatus: output.sinceStatus,
        truncated: output.truncated,
        screenshot,
      };
    } catch (err) {
      wrapUnknownError(err, signal);
    }
  };

  const ensureScreenshotFrame = async (
    winTarget: { pid: number; windowId: string },
    signal?: AbortSignal,
  ): Promise<WindowFrameShotUpdate> => {
    const result = await callTool(
      "get_window_state",
      {
        pid: winTarget.pid,
        window_id: parseWindowIdToJsonNumber(winTarget.windowId),
        session: sessionId,
        include_accessibility_tree: false,
        include_screenshot: true,
      },
      signal,
    );
    const structured = assertToolResultOk(result);
    return updateWindowFrameFromShot(parseWindowIdToBigInt(winTarget.windowId).toString(10), structured);
  };

  const callWindowCoordinateTool = async (
    toolName: string,
    target: ActionTargetInput,
    args: Record<string, unknown>,
    deliveryMode: "background" | "foreground",
    signal?: AbortSignal,
  ): Promise<CuaActionResult> => {
    const result = await callTool(toolName, args, signal);
    if (target.kind === "window" && isScreenshotContextMissing(result)) {
      const targetWindowId = parseWindowIdToBigInt(target.windowId).toString(10);
      const prevSize = windowFrameByWindow.get(targetWindowId)?.lastScreenshotSize;
      if (prevSize !== undefined) {
        const liveWindows = await listWindows({ pid: target.pid }, signal);
        const liveWin = liveWindows.find((w) => w.windowId === targetWindowId);
        if (
          !liveWin ||
          liveWin.bounds.width !== prevSize.width ||
          liveWin.bounds.height !== prevSize.height
        ) {
          return toActionResult(result, deliveryMode);
        }
      }
      const refreshed = await ensureScreenshotFrame(target, signal);
      const canRetry =
        prevSize === undefined ||
        (refreshed.freshBounds !== undefined &&
          refreshed.freshBounds.width === prevSize.width &&
          refreshed.freshBounds.height === prevSize.height);
      if (canRetry) {
        const retryArgs = { ...args };
        delete retryArgs.capture_id;
        const retryResult = await callTool(toolName, retryArgs, signal);
        return toActionResult(retryResult, deliveryMode);
      }
    }
    return toActionResult(result, deliveryMode);
  };

  const click: CuaBackend["click"] = async (target, pointOrElement, options, signal) => {
    const args: Record<string, unknown> = {
      session: sessionId,
      delivery_mode: options.deliveryMode,
      button: options.button as CuaMouseButton,
      count: options.count,
    };

    if (options.modifiers && options.modifiers.length > 0) {
      args.modifier = options.modifiers as CuaModifier[];
    }

    if ("elementId" in pointOrElement) {
      args.element_token = pointOrElement.elementId;
      if (target.kind === "window") {
        args.target = {
          kind: "window",
          pid: target.pid,
          window_id: parseWindowIdToJsonNumber(target.windowId),
        };
      }
      const result = await callTool("click", args, signal);
      return toActionResult(result, options.deliveryMode);
    }

    Object.assign(args, buildTargetArgs(target));
    args.x = pointOrElement.x;
    args.y = pointOrElement.y;
    if (pointOrElement.captureId) {
      args.capture_id = pointOrElement.captureId;
    }
    return callWindowCoordinateTool("click", target, args, options.deliveryMode, signal);
  };

  const mouseMove: CuaBackend["mouseMove"] = async (target, point, options, signal) => {
    let x = point.x;
    let y = point.y;
    if (target.kind === "window") {
      const targetWindowId = parseWindowIdToBigInt(target.windowId).toString(10);
      let bounds = windowFrameByWindow.get(targetWindowId)?.bounds;
      if (!bounds) {
        try {
          await listWindows({ pid: target.pid }, signal);
          bounds = windowFrameByWindow.get(targetWindowId)?.bounds;
        } catch (err) {
          if (signal?.aborted || (err instanceof CuaError && err.code === "ABORTED")) {
            wrapUnknownError(err, signal);
          }
          // Best-effort lookup; fall back to raw coordinates if window enumeration fails.
        }
      }
      if (bounds) {
        x = bounds.x + point.x;
        y = bounds.y + point.y;
      }
    }
    const args: Record<string, unknown> = {
      session: sessionId,
      ...buildTargetArgs(target),
      x,
      y,
    };
    const result = await callTool("move_cursor", args, signal);
    return toActionResult(result, options.deliveryMode);
  };

  const drag: CuaBackend["drag"] = async (target, from, to, options, signal) => {
    const args: Record<string, unknown> = {
      session: sessionId,
      ...buildTargetArgs(target),
      from_x: from.x,
      from_y: from.y,
      to_x: to.x,
      to_y: to.y,
      button: options.button,
      delivery_mode: options.deliveryMode,
    };
    if (options.modifiers && options.modifiers.length > 0) {
      args.modifier = options.modifiers;
    }
    if (options.durationMs !== undefined) {
      args.duration_ms = options.durationMs;
    }
    if (options.steps !== undefined) {
      args.steps = options.steps;
    }
    return callWindowCoordinateTool("drag", target, args, options.deliveryMode, signal);
  };

  const scroll: CuaBackend["scroll"] = async (target, options, signal) => {
    const steps: Array<{ direction: "up" | "down" | "left" | "right"; amount: number }> = [];
    if (options.deltaLinesY !== 0) {
      steps.push({
        direction: options.deltaLinesY > 0 ? "up" : "down",
        amount: Math.min(50, Math.max(1, Math.round(Math.abs(options.deltaLinesY)))),
      });
    }
    if (options.deltaLinesX !== 0) {
      steps.push({
        direction: options.deltaLinesX > 0 ? "left" : "right",
        amount: Math.min(50, Math.max(1, Math.round(Math.abs(options.deltaLinesX)))),
      });
    }
    if (steps.length === 0) {
      return {
        dispatched: false,
        deliveryMode: options.deliveryMode,
        note: "Zero scroll delta; no scroll event dispatched.",
      };
    }

    let lastResult: CuaActionResult = { dispatched: true, deliveryMode: options.deliveryMode };
    for (const step of steps) {
      const args: Record<string, unknown> = {
        session: sessionId,
        ...buildTargetArgs(target),
        direction: step.direction,
        amount: step.amount,
        by: "line",
        delivery_mode: options.deliveryMode,
      };
      if (options.x !== undefined && options.y !== undefined) {
        args.x = options.x;
        args.y = options.y;
        lastResult = await callWindowCoordinateTool(
          "scroll",
          target,
          args,
          options.deliveryMode,
          signal,
        );
      } else {
        const result = await callTool("scroll", args, signal);
        lastResult = toActionResult(result, options.deliveryMode);
      }
    }
    return lastResult;
  };

  const pressKey: CuaBackend["pressKey"] = async (target, key, options, signal) => {
    const args: Record<string, unknown> = {
      session: sessionId,
      ...buildTargetArgs(target),
      key,
      delivery_mode: options.deliveryMode,
    };
    if (options.modifiers && options.modifiers.length > 0) {
      args.modifiers = options.modifiers;
    }
    const result = await callTool("press_key", args, signal);
    return toActionResult(result, options.deliveryMode);
  };

  const hotkey: CuaBackend["hotkey"] = async (target, keys, options, signal) => {
    const args: Record<string, unknown> = {
      session: sessionId,
      ...buildTargetArgs(target),
      keys,
      delivery_mode: options.deliveryMode,
    };
    const result = await callTool("hotkey", args, signal);
    return toActionResult(result, options.deliveryMode);
  };

  const typeText: CuaBackend["typeText"] = async (target, text, options, signal) => {
    const rawInterval = Number.parseInt(process.env.PI_OS_TYPE_INTERVAL_MS ?? "20", 10);
    const delayMs =
      Number.isFinite(rawInterval) && rawInterval >= 0 ? Math.min(200, rawInterval) : 20;
    const args: Record<string, unknown> = {
      session: sessionId,
      ...buildTargetArgs(target),
      text,
      literal: true,
      delivery_mode: options.deliveryMode,
      ...(options.deliveryMode === "foreground" && delayMs > 0 ? { delay_ms: delayMs } : {}),
    };
    const result = await callTool("type_text", args, signal);
    return toActionResult(result, options.deliveryMode);
  };

  const paste: CuaBackend["paste"] = async (target, text, options, signal) => {
    const active = await ensureDriver(signal);
    let previousText: string | undefined;
    try {
      const readRes = await active.clipboardRead(
        { includeText: true, session: sessionId },
        asyncOpts(signal),
      );
      if (!readRes.isError) {
        const structured = parseStructuredJson(readRes.structuredJson);
        if (typeof structured?.text === "string") {
          previousText = structured.text;
        }
      }
    } catch {
      // Best-effort snapshot of prior clipboard text; never block paste if read fails.
    }

    let wroteClipboard = false;
    try {
      try {
        const clipResult = await active.clipboardWrite(
          { text, session: sessionId },
          asyncOpts(signal),
        );
        assertToolResultOk(clipResult);
        wroteClipboard = true;
      } catch (err) {
        wrapUnknownError(err, signal);
      }
      return await hotkey(target, ["ctrl", "v"], { deliveryMode: options.deliveryMode }, signal);
    } finally {
      if (wroteClipboard && previousText !== undefined && previousText !== text) {
        try {
          if (clipboardRestoreDelayMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, clipboardRestoreDelayMs));
          }
          await active.clipboardWrite({ text: previousText, session: sessionId });
        } catch {
          // Best-effort clipboard restore; never mask the paste result or error.
        }
      }
    }
  };

  const setValue: CuaBackend["setValue"] = async (target, elementId, value, options, signal) => {
    const result = await callTool(
      "set_value",
      {
        session: sessionId,
        pid: target.pid,
        window_id: parseWindowIdToJsonNumber(target.windowId),
        element_token: elementId,
        value,
        delivery_mode: options.deliveryMode,
      },
      signal,
    );
    return toActionResult(result, options.deliveryMode);
  };

  const invokeMenu: CuaBackend["invokeMenu"] = async (target, path, options, signal) => {
    const result = await callTool(
      "invoke_menu",
      {
        session: sessionId,
        pid: target.pid,
        window_id: parseWindowIdToJsonNumber(target.windowId),
        path,
        delivery_mode: options.deliveryMode,
      },
      signal,
    );
    return toActionResult(result, options.deliveryMode);
  };

  return {
    start,
    dispose,
    listApps,
    listWindows,
    launchApp,
    getScreenSize,
    getDesktopState,
    activateWindow,
    getWindowState,
    click,
    mouseMove,
    drag,
    scroll,
    pressKey,
    hotkey,
    typeText,
    paste,
    setValue,
    invokeMenu,
  };
}
