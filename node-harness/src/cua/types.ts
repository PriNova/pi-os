import type { CuaConsentMode, CuaScopeMode } from "../agent/computerUseSettings.js";

/**
 * Shared contracts for the Windows CUA REPL prototype (pi SDK extension backed
 * by @trycua/cua-driver in-process, with zero MCP layer).
 */

export type CuaErrorCode =
  | "POLICY_BLOCKED"
  | "CONSENT_DENIED"
  | "SYSTEM_INPUT_DENIED"
  | "SCOPE_RESTRICTED"
  | "USER_ACTIVE"
  | "BACKGROUND_UNAVAILABLE"
  | "WINDOW_NOT_FOUND"
  | "APP_NOT_FOUND"
  | "AMBIGUOUS_APP"
  | "STALE_SNAPSHOT"
  | "INVALID_ARGUMENT"
  | "UNSUPPORTED"
  | "NATIVE_ERROR"
  | "ABORTED";

export class CuaError extends Error {
  constructor(readonly code: CuaErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CuaError";
  }
}

export interface CuaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CuaAppInfo {
  /** Opaque selector to pass back to cua.getApp(id). */
  id: string;
  displayName: string;
  isRunning: boolean;
  pid?: number;
  bundleId?: string;
  launchPath?: string;
  kind?: "desktop" | "uwp" | string;
}

export interface CuaWindowInfo {
  windowId: string;
  pid: number;
  appName: string;
  title: string;
  bounds: CuaRect;
  isOnScreen: boolean;
  minimized: boolean;
}

export interface CuaProgramImage {
  readonly __cuaImage: true;
  readonly mimeType: "image/png";
  readonly width: number;
  readonly height: number;
  readonly filePath?: string;
  readonly data?: string;
  readonly imageRef?: string;
  readonly captureId?: string;
  readonly windowId?: string;
}

export interface CuaCapabilities {
  platform: "win32";
  backend: "cua-driver";
  scope: CuaScopeMode;
  allowSystemInput: boolean;
  inputGapEnabled: boolean;
  supportsWgc: boolean;
  supportsShowDiff: boolean;
  supportsBackgroundInput: boolean;
  supportsDesktopRoot: boolean;
  supportsSplitHeldInput: false;
  supportsPatternReflection: false;
}

export interface CuaAccessibilityOptions {
  maxElements?: number;
  maxDepth?: number;
  query?: string;
  showDiff?: boolean;
  timeoutMs?: number;
}

export type CuaMouseButton = "left" | "right" | "middle";
export type CuaModifier = "ctrl" | "alt" | "shift" | "win";

export interface CuaSystemInputOptions {
  useSystemInput?: boolean;
}

export interface CuaClickOptions extends CuaSystemInputOptions {
  mouseButton?: CuaMouseButton;
  clickCount?: number;
  modifiers?: CuaModifier[];
}

export interface CuaDragOptions extends CuaSystemInputOptions {
  mouseButton?: CuaMouseButton;
  modifiers?: CuaModifier[];
  durationMs?: number;
  steps?: number;
}

export interface CuaScrollOptions extends CuaSystemInputOptions {
  x?: number;
  y?: number;
  deltaLinesX?: number;
  deltaLinesY?: number;
}

export interface CuaActionResult {
  dispatched: boolean;
  deliveryMode?: "background" | "foreground";
  note?: string;
  data?: Record<string, unknown>;
}

export interface CuaDesktopState {
  screenWidth: number;
  screenHeight: number;
  screenshot?: CuaProgramImage;
  windows: CuaWindowInfo[];
}

export interface CuaWindowStateResult {
  windowId: string;
  pid: number;
  snapshotId?: string;
  captureId?: string;
  appName?: string;
  windowTitle?: string;
  treeMarkdown?: string;
  sinceStatus?: string;
  truncated?: boolean;
  screenshot?: CuaProgramImage;
}

export interface CuaPinnedTarget {
  hwnd: string;
  processId: number;
  processName?: string;
  title?: string;
}

export interface CuaForegroundWindowInfo {
  hwnd?: string;
  processId?: number;
  processName?: string;
  title?: string;
  className?: string;
}

export interface CuaFacadeConfig {
  scope: CuaScopeMode;
  consentMode: CuaConsentMode;
  allowlist: string[];
  allowSystemInput: boolean;
  inputGapEnabled: boolean;
  pinnedTarget?: CuaPinnedTarget;
  capturesDir: string;
}

/**
 * Low-level platform driver abstraction implemented by cuaDriverBackend.ts
 * (backed by @trycua/cua-driver) and mocked in unit tests.
 */
export interface CuaBackend {
  start(signal?: AbortSignal): Promise<void>;
  dispose(): Promise<void>;

  listApps(signal?: AbortSignal): Promise<CuaAppInfo[]>;
  listWindows(filter?: { pid?: number; onScreenOnly?: boolean }, signal?: AbortSignal): Promise<CuaWindowInfo[]>;
  launchApp(app: { name?: string; bundleId?: string; launchPath?: string; aumid?: string; path?: string; startMinimized?: boolean }, signal?: AbortSignal): Promise<CuaActionResult>;

  getScreenSize(signal?: AbortSignal): Promise<{ width: number; height: number }>;
  getDesktopState(options?: { includeScreenshot?: boolean }, signal?: AbortSignal): Promise<CuaDesktopState>;

  activateWindow(target: { pid: number; windowId: string }, signal?: AbortSignal): Promise<CuaActionResult>;
  getWindowState(
    target: { pid: number; windowId: string },
    options: {
      includeAccessibilityTree: boolean;
      includeScreenshot: boolean;
      maxElements?: number;
      maxDepth?: number;
      query?: string;
      since?: string;
      timeoutMs?: number;
    },
    signal?: AbortSignal,
  ): Promise<CuaWindowStateResult>;

  click(
    target: { kind: "window"; pid: number; windowId: string } | { kind: "desktop" },
    pointOrElement: { elementId: string } | { x: number; y: number; captureId?: string },
    options: { deliveryMode: "background" | "foreground"; button: CuaMouseButton; count: number; modifiers?: CuaModifier[] },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  mouseMove(
    target: { kind: "window"; pid: number; windowId: string } | { kind: "desktop" },
    point: { x: number; y: number },
    options: { deliveryMode: "background" | "foreground" },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  drag(
    target: { kind: "window"; pid: number; windowId: string } | { kind: "desktop" },
    from: { x: number; y: number },
    to: { x: number; y: number },
    options: { deliveryMode: "background" | "foreground"; button: CuaMouseButton; modifiers?: CuaModifier[]; durationMs?: number; steps?: number },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  scroll(
    target: { kind: "window"; pid: number; windowId: string } | { kind: "desktop" },
    options: { x?: number; y?: number; deltaLinesX: number; deltaLinesY: number; deliveryMode: "background" | "foreground" },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  pressKey(
    target: { kind: "window"; pid: number; windowId: string } | { kind: "desktop" },
    key: string,
    options: { modifiers?: CuaModifier[]; deliveryMode: "background" | "foreground" },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  hotkey(
    target: { kind: "window"; pid: number; windowId: string } | { kind: "desktop" },
    keys: string[],
    options: { deliveryMode: "background" | "foreground" },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  typeText(
    target: { kind: "window"; pid: number; windowId: string } | { kind: "desktop" },
    text: string,
    options: { deliveryMode: "background" | "foreground" },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  paste(
    target: { kind: "window"; pid: number; windowId: string } | { kind: "desktop" },
    text: string,
    options: { deliveryMode: "background" | "foreground" },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  setValue(
    target: { pid: number; windowId: string },
    elementId: string,
    value: string,
    options: { deliveryMode: "background" | "foreground" },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;

  invokeMenu(
    target: { pid: number; windowId: string },
    path: string[],
    options: { deliveryMode: "background" | "foreground" },
    signal?: AbortSignal,
  ): Promise<CuaActionResult>;
}

/** Parent-side RPC dispatcher invoked by the persistent REPL child process. */
export interface CuaRpcDispatcher {
  dispatch(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  getCapabilities(): CuaCapabilities;
  reset?(): Promise<void> | void;
  dispose(): Promise<void>;
}

/** IPC messages between replRuntime (parent) and replWorker (child). */
export type ParentToWorkerMessage =
  | { type: "eval"; id: string; code: string }
  | { type: "rpc_result"; id: string; ok: true; value: unknown }
  | { type: "rpc_result"; id: string; ok: false; code?: string; message: string };

export interface InspectedImage {
  mimeType: "image/png";
  data: string;
  width: number;
  height: number;
  label?: string;
}

export interface WorkerInspectedImage {
  mimeType: "image/png";
  data?: string;
  imageRef?: string;
  width: number;
  height: number;
  label?: string;
}

export type WorkerToParentMessage =
  | { type: "ready" }
  | { type: "rpc"; id: string; method: string; params: Record<string, unknown> }
  | {
      type: "eval_done";
      id: string;
      ok: true;
      textOutputs: string[];
      images: WorkerInspectedImage[];
      truncatedText: boolean;
      droppedImages: number;
    }
  | {
      type: "eval_done";
      id: string;
      ok: false;
      error: string;
      textOutputs: string[];
      images: WorkerInspectedImage[];
      truncatedText: boolean;
      droppedImages: number;
    };
