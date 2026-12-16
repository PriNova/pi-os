import { existsSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { CuaConsentGate } from "./consent.js";
import { createStandaloneIdleProvider, InputGapGate, type IdleMsProvider } from "./inputGap.js";
import {
  CuaError,
  type CuaActionResult,
  type CuaAppInfo,
  type CuaBackend,
  type CuaCapabilities,
  type CuaDesktopState,
  type CuaFacadeConfig,
  type CuaForegroundWindowInfo,
  type CuaModifier,
  type CuaMouseButton,
  type CuaProgramImage,
  type CuaRpcDispatcher,
  type CuaWindowInfo,
} from "./types.js";

export interface CuaHostDispatcherOptions {
  backend: CuaBackend;
  config: CuaFacadeConfig;
  consent?: CuaConsentGate;
  inputGap?: InputGapGate;
  getIdleMs?: (signal?: AbortSignal) => Promise<number>;
  getForegroundWindow?: (signal?: AbortSignal) => Promise<CuaForegroundWindowInfo | null>;
  log?: (line: string) => void;
}

const VALID_MOUSE_BUTTONS = new Set<CuaMouseButton>(["left", "right", "middle"]);
const VALID_MODIFIERS = new Set<CuaModifier>(["ctrl", "alt", "shift", "win"]);

function normalizeWindowId(raw: unknown): string {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    return String(raw);
  }
  if (typeof raw === "bigint" && raw > 0n) {
    return raw.toString(10);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new CuaError("INVALID_ARGUMENT", "windowId must be a non-empty string.");
    }
    try {
      const parsed = BigInt(trimmed);
      if (parsed <= 0n) {
        throw new CuaError("INVALID_ARGUMENT", `windowId must be positive: ${raw}`);
      }
      return parsed.toString(10);
    } catch (err) {
      if (err instanceof CuaError) throw err;
      throw new CuaError("INVALID_ARGUMENT", `Invalid windowId: ${raw}`);
    }
  }
  throw new CuaError("INVALID_ARGUMENT", "windowId is required.");
}

function normalizeOptionalPinnedHwnd(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = BigInt(raw.trim());
    return parsed > 0n ? parsed.toString(10) : undefined;
  } catch {
    return undefined;
  }
}

function isAumid(value: string): boolean {
  const trimmed = value.trim();
  return Boolean(trimmed && trimmed.includes("!") && !/^[a-zA-Z]:[\\/]/.test(trimmed));
}

function normalizePathLower(value: string): string {
  return value.trim().replaceAll("/", "\\").toLowerCase();
}

function exeBasenameLower(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let candidate = raw.trim();
  if (!candidate) return undefined;
  if (candidate.startsWith("\"")) {
    const endQuote = candidate.indexOf("\"", 1);
    if (endQuote > 1) candidate = candidate.slice(1, endQuote);
  } else {
    const exeMatch = /^(.+?\.exe)(?:\s|$)/i.exec(candidate);
    if (exeMatch?.[1]) candidate = exeMatch[1];
  }
  const normalized = candidate.replaceAll("/", "\\");
  const idx = normalized.lastIndexOf("\\");
  const base = (idx >= 0 ? normalized.slice(idx + 1) : normalized).trim().toLowerCase();
  return base || undefined;
}

function stripExeSuffix(name: string): string {
  const lower = name.trim().toLowerCase();
  return lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
}

function expectNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new CuaError("INVALID_ARGUMENT", `${field} must be a non-empty string.`);
  }
  return value;
}

function expectString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new CuaError("INVALID_ARGUMENT", `${field} must be a string.`);
  }
  return value;
}

function expectFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new CuaError("INVALID_ARGUMENT", `${field} must be a finite number.`);
  }
  return value;
}

function parseOptionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return expectFiniteNumber(value, field);
}

function parseOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new CuaError("INVALID_ARGUMENT", `${field} must be a boolean.`);
  }
  return value;
}

function parseMouseButton(value: unknown): CuaMouseButton {
  if (value === undefined || value === null) return "left";
  if (typeof value === "string" && VALID_MOUSE_BUTTONS.has(value as CuaMouseButton)) {
    return value as CuaMouseButton;
  }
  throw new CuaError("INVALID_ARGUMENT", `Invalid mouseButton: ${String(value)}`);
}

function parseClickCount(value: unknown): number {
  if (value === undefined || value === null) return 1;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 3) {
    return value;
  }
  throw new CuaError("INVALID_ARGUMENT", `clickCount must be an integer between 1 and 3.`);
}

function parseModifiers(value: unknown): CuaModifier[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new CuaError("INVALID_ARGUMENT", "modifiers must be an array.");
  }
  const result: CuaModifier[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !VALID_MODIFIERS.has(item as CuaModifier)) {
      throw new CuaError("INVALID_ARGUMENT", `Invalid modifier: ${String(item)}`);
    }
    result.push(item as CuaModifier);
  }
  return result.length > 0 ? result : undefined;
}

function parsePoint(value: unknown, field: string): { x: number; y: number } {
  if (Array.isArray(value) && value.length === 2) {
    return {
      x: expectFiniteNumber(value[0], `${field}[0]`),
      y: expectFiniteNumber(value[1], `${field}[1]`),
    };
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return {
      x: expectFiniteNumber(obj.x, `${field}.x`),
      y: expectFiniteNumber(obj.y, `${field}.y`),
    };
  }
  throw new CuaError("INVALID_ARGUMENT", `${field} must be [x, y] or { x, y }.`);
}

function parseClickTarget(
  value: unknown,
): { elementId: string } | { x: number; y: number } {
  if (typeof value === "string" && value.trim()) {
    return { elementId: value.trim() };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.elementId === "string" && obj.elementId.trim()) {
      return { elementId: obj.elementId.trim() };
    }
    if (typeof obj.x === "number" && typeof obj.y === "number") {
      return parsePoint(obj, "target");
    }
  }
  if (Array.isArray(value)) {
    return parsePoint(value, "target");
  }
  throw new CuaError(
    "INVALID_ARGUMENT",
    "click target must be an elementId string, { elementId }, [x, y], or { x, y }.",
  );
}

function parseStringArray(value: unknown, field: string, minLength = 1): string[] {
  if (!Array.isArray(value) || value.length < minLength) {
    throw new CuaError(
      "INVALID_ARGUMENT",
      `${field} must be an array of at least ${minLength} string(s).`,
    );
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      throw new CuaError("INVALID_ARGUMENT", `${field} entries must be non-empty strings.`);
    }
    out.push(item);
  }
  return out;
}

function buildLaunchRequest(
  app: CuaAppInfo,
  startMinimized = false,
): {
  name?: string;
  bundleId?: string;
  launchPath?: string;
  aumid?: string;
  path?: string;
  startMinimized?: boolean;
} {
  let req: {
    name?: string;
    bundleId?: string;
    launchPath?: string;
    aumid?: string;
    path?: string;
    startMinimized?: boolean;
  };
  if (app.bundleId && isAumid(app.bundleId)) {
    req = { aumid: app.bundleId, name: app.displayName };
  } else if (app.launchPath) {
    req = { launchPath: app.launchPath, name: app.displayName };
  } else if (app.bundleId) {
    req = { bundleId: app.bundleId, name: app.displayName };
  } else if (isAbsolute(app.id) && app.id.toLowerCase().endsWith(".exe")) {
    req = { path: app.id, name: app.displayName };
  } else {
    req = { name: app.displayName || app.id };
  }
  if (startMinimized) {
    req.startMinimized = true;
  }
  return req;
}

function matchAppBySelector(apps: readonly CuaAppInfo[], rawSelector: string): CuaAppInfo | undefined {
  const selector = rawSelector.trim();
  const selectorLower = selector.toLowerCase();
  const selectorPathLower = normalizePathLower(selector);
  const selectorNoExe = stripExeSuffix(selector);
  const selectorIsAumid = isAumid(selector);

  // 1. Exact id / bundleId / launchPath match
  const exactIdMatches = apps.filter((app) => {
    if (selectorIsAumid) {
      return app.bundleId === selector || app.id === selector;
    }
    if (app.id.trim().toLowerCase() === selectorLower) return true;
    if (app.bundleId && normalizePathLower(app.bundleId) === selectorPathLower) return true;
    if (app.launchPath && normalizePathLower(app.launchPath) === selectorPathLower) return true;
    return false;
  });
  if (exactIdMatches.length === 1) return exactIdMatches[0];
  if (exactIdMatches.length > 1) {
    const running = exactIdMatches.filter((a) => a.isRunning);
    if (running.length === 1) return running[0];
    return exactIdMatches[0];
  }

  // 2. Exact displayName or executable basename match (case-insensitive)
  const exactNameMatches = apps.filter((app) => {
    if (app.displayName.trim().toLowerCase() === selectorLower) return true;
    if (stripExeSuffix(app.displayName) === selectorNoExe) return true;
    const launchBase = exeBasenameLower(app.launchPath);
    if (launchBase && (launchBase === selectorLower || stripExeSuffix(launchBase) === selectorNoExe)) {
      return true;
    }
    const bundleBase = app.bundleId && !isAumid(app.bundleId) ? exeBasenameLower(app.bundleId) : undefined;
    if (bundleBase && (bundleBase === selectorLower || stripExeSuffix(bundleBase) === selectorNoExe)) {
      return true;
    }
    return false;
  });
  if (exactNameMatches.length === 1) return exactNameMatches[0];
  if (exactNameMatches.length > 1) {
    const running = exactNameMatches.filter((a) => a.isRunning);
    if (running.length === 1) return running[0];
    throw new CuaError(
      "AMBIGUOUS_APP",
      `Selector "${selector}" matched ${exactNameMatches.length} apps: ${exactNameMatches
        .slice(0, 5)
        .map((a) => `${a.displayName} (${a.id})`)
        .join(", ")}. Pass an exact app id.`,
    );
  }

  // 3. Case-insensitive substring match
  const substringMatches = apps.filter((app) => {
    const haystack = [app.displayName, app.id, app.bundleId ?? "", app.launchPath ?? ""]
      .join("\n")
      .toLowerCase();
    return haystack.includes(selectorLower);
  });
  if (substringMatches.length === 1) return substringMatches[0];
  if (substringMatches.length > 1) {
    const running = substringMatches.filter((a) => a.isRunning);
    if (running.length === 1) return running[0];
    throw new CuaError(
      "AMBIGUOUS_APP",
      `Selector "${selector}" matched ${substringMatches.length} apps: ${substringMatches
        .slice(0, 5)
        .map((a) => `${a.displayName} (${a.id})`)
        .join(", ")}. Pass a more specific selector or exact id.`,
    );
  }

  return undefined;
}

function appMatchesWindow(app: CuaAppInfo, win: CuaWindowInfo): boolean {
  if (app.pid !== undefined && app.pid > 0 && win.pid === app.pid) {
    return true;
  }
  const winAppLower = win.appName.trim().toLowerCase();
  const winAppNoExe = stripExeSuffix(winAppLower);
  if (!winAppLower) return false;

  const candidates = [
    app.displayName,
    exeBasenameLower(app.launchPath),
    app.bundleId && !isAumid(app.bundleId) ? exeBasenameLower(app.bundleId) : undefined,
    !isAumid(app.id) ? exeBasenameLower(app.id) : undefined,
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidates) {
    const lower = candidate.trim().toLowerCase();
    if (lower === winAppLower || stripExeSuffix(lower) === winAppNoExe) {
      return true;
    }
  }

  // Packaged UWP apps (e.g. Windows Calculator) are hosted inside ApplicationFrameHost.exe,
  // where win.appName is "ApplicationFrameHost.exe" and win.title identifies the app.
  if (winAppNoExe === "applicationframehost" && app.kind === "uwp") {
    const titleLower = win.title.trim().toLowerCase();
    const displayLower = app.displayName.trim().toLowerCase();
    if (
      titleLower.length >= 3 &&
      displayLower.length >= 3 &&
      (titleLower === displayLower ||
        displayLower.includes(titleLower) ||
        titleLower.includes(displayLower))
    ) {
      return true;
    }
  }
  return false;
}

export class CuaHostDispatcher implements CuaRpcDispatcher {
  private readonly backend: CuaBackend;
  private readonly config: CuaFacadeConfig;
  private readonly consent: CuaConsentGate;
  private readonly inputGap: InputGapGate;
  private readonly ownedIdleProvider?: IdleMsProvider;
  private readonly getForegroundWindow?: (signal?: AbortSignal) => Promise<CuaForegroundWindowInfo | null>;
  private readonly log?: (line: string) => void;

  private readonly pinnedHwnd?: string;
  private readonly pinnedPid?: number;
  private readonly pinnedProcessName?: string;
  private readonly pinnedTitle?: string;

  private startPromise?: Promise<void>;
  private started = false;
  private lastAgentInputAt: number | undefined;
  private mutationQueue: Promise<void> = Promise.resolve();

  private handleCounter = 0;
  private readonly appHandles = new Map<string, CuaAppInfo>();
  private readonly appWindowIds = new Map<string, Set<string>>();
  private readonly windowPidCache = new Map<string, number>();
  private readonly windowInfoCache = new Map<string, CuaWindowInfo>();
  private readonly lastSnapshotIdByWindow = new Map<string, string>();
  private readonly lastCaptureIdByWindow = new Map<string, string>();

  constructor(options: CuaHostDispatcherOptions) {
    this.backend = options.backend;
    this.config = options.config;
    this.getForegroundWindow = options.getForegroundWindow;
    this.log = options.log;

    this.consent =
      options.consent ??
      new CuaConsentGate({
        mode: options.config.consentMode,
        allowlist: options.config.allowlist,
        allowSystemInput: options.config.allowSystemInput,
        log: options.log,
      });

    if (options.inputGap) {
      this.inputGap = options.inputGap;
    } else {
      const idleProvider = options.getIdleMs ?? createStandaloneIdleProvider();
      if (!options.getIdleMs) {
        this.ownedIdleProvider = idleProvider as IdleMsProvider;
      }
      this.inputGap = new InputGapGate({
        enabled: options.config.inputGapEnabled,
        getIdleMs: idleProvider,
        log: options.log,
      });
    }

    this.pinnedHwnd = normalizeOptionalPinnedHwnd(options.config.pinnedTarget?.hwnd);
    this.pinnedPid = options.config.pinnedTarget?.processId;
    this.pinnedProcessName = options.config.pinnedTarget?.processName?.trim().toLowerCase();
    this.pinnedTitle = options.config.pinnedTarget?.title?.trim().toLowerCase() || undefined;
  }

  getCapabilities(): CuaCapabilities {
    return {
      platform: "win32",
      backend: "cua-driver",
      scope: this.config.scope,
      allowSystemInput: this.config.allowSystemInput,
      inputGapEnabled: this.config.inputGapEnabled,
      supportsWgc: true,
      supportsShowDiff: true,
      supportsBackgroundInput: true,
      supportsDesktopRoot: this.config.scope === "root",
      supportsSplitHeldInput: false,
      supportsPatternReflection: false,
    };
  }

  reset(): void {
    this.lastAgentInputAt = undefined;
    this.appHandles.clear();
    this.appWindowIds.clear();
    this.windowPidCache.clear();
    this.windowInfoCache.clear();
    this.lastSnapshotIdByWindow.clear();
    this.lastCaptureIdByWindow.clear();
  }

  async dispose(): Promise<void> {
    this.started = false;
    this.startPromise = undefined;
    this.reset();
    this.ownedIdleProvider?.dispose?.();
    await this.backend.dispose();
  }

  private async ensureStarted(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new CuaError("ABORTED", "Operation aborted.");
    }
    if (this.started) return;
    if (!this.startPromise) {
      this.startPromise = this.backend
        .start(signal)
        .then(() => {
          this.started = true;
        })
        .catch((err) => {
          this.startPromise = undefined;
          throw err;
        });
    }
    await this.startPromise;
  }

  private resolveDeliveryMode(rawUseSystemInput: unknown, operation: string): "background" | "foreground" {
    const explicit = parseOptionalBoolean(rawUseSystemInput, "useSystemInput");
    const useForeground = explicit ?? this.config.allowSystemInput;
    if (useForeground) {
      this.consent.requireSystemInput(operation);
      return "foreground";
    }
    return "background";
  }

  /** Expand bare "[42]" or "42" element indices against the window's latest snapshotId. */
  private resolveElementToken(rawElementId: string, windowId: string): string {
    const trimmed = rawElementId.trim();
    const bareMatch = /^\[?(\d+)\]?$/.exec(trimmed);
    if (bareMatch?.[1]) {
      const snapshotId = this.lastSnapshotIdByWindow.get(windowId);
      if (snapshotId) {
        return `${snapshotId}:${bareMatch[1]}`;
      }
    }
    return trimmed;
  }

  /**
   * Wait for user input quiet interval before foreground input, without letting the
   * agent's own recent SendInput calls trip GetLastInputInfo() as USER_ACTIVE.
   */
  private async waitForQuietBeforeForeground(
    policy: "activate" | "systemInput",
    signal?: AbortSignal,
  ): Promise<void> {
    await this.inputGap.waitForQuiet(
      policy,
      signal,
      this.lastAgentInputAt !== undefined ? { lastAgentInputAt: this.lastAgentInputAt } : undefined,
    );
  }

  private async runForeground<T>(
    policy: "activate" | "systemInput",
    action: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    await this.waitForQuietBeforeForeground(policy, signal);
    const result = await action();
    this.lastAgentInputAt = this.inputGap.nowMs();
    return result;
  }

  private enqueueMutation<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new CuaError("ABORTED", "Operation aborted."));
    }
    const run = this.mutationQueue.then(async () => {
      if (signal?.aborted) {
        throw new CuaError("ABORTED", "Operation aborted.");
      }
      return fn();
    });
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private requireRootScope(operation: string): void {
    if (this.config.scope === "pinned-window") {
      throw new CuaError(
        "SCOPE_RESTRICTED",
        `Operation "${operation}" is not allowed in pinned-window scope. Switch Scope to 'Windows root' in Settings.`,
      );
    }
  }

  private isWindowInScope(win: CuaWindowInfo): boolean {
    if (this.config.scope === "root") return true;
    if (!this.pinnedHwnd) return false;
    let normWinId: string;
    try {
      normWinId = normalizeWindowId(win.windowId);
    } catch {
      return false;
    }
    if (normWinId !== this.pinnedHwnd) return false;
    if (this.pinnedPid !== undefined && win.pid > 0 && win.pid !== this.pinnedPid) {
      return false;
    }
    return true;
  }

  private isAppInScope(app: CuaAppInfo): boolean {
    if (this.config.scope === "root") return true;
    if (!this.pinnedHwnd || this.pinnedPid === undefined) return false;
    if (app.pid !== undefined && app.pid === this.pinnedPid) {
      return true;
    }
    if (!app.isRunning) {
      return false;
    }
    if (this.pinnedProcessName) {
      const pinnedBase = stripExeSuffix(this.pinnedProcessName);
      if (
        app.kind === "uwp" &&
        pinnedBase === "applicationframehost" &&
        this.pinnedTitle &&
        this.pinnedTitle.length >= 3
      ) {
        const displayLower = app.displayName.trim().toLowerCase();
        if (
          displayLower.length >= 3 &&
          (displayLower === this.pinnedTitle ||
            displayLower.includes(this.pinnedTitle) ||
            this.pinnedTitle.includes(displayLower))
        ) {
          return true;
        }
      }
      const appNames = [
        app.displayName,
        exeBasenameLower(app.launchPath),
        app.bundleId && !isAumid(app.bundleId) ? exeBasenameLower(app.bundleId) : undefined,
      ].filter((v): v is string => Boolean(v));
      if (appNames.some((n) => stripExeSuffix(n) === pinnedBase)) {
        return app.pid === undefined || app.pid === this.pinnedPid;
      }
    }
    return false;
  }

  private getRegisteredApp(appHandle: unknown): CuaAppInfo {
    const handle = expectNonEmptyString(appHandle, "appHandle");
    const app = this.appHandles.get(handle);
    if (!app) {
      throw new CuaError("APP_NOT_FOUND", `Unknown app handle "${handle}". Call cua.getApp(...) first.`);
    }
    return app;
  }

  private async listScopedApps(signal?: AbortSignal): Promise<CuaAppInfo[]> {
    await this.ensureStarted(signal);
    const apps = await this.backend.listApps(signal);
    if (this.config.scope === "root") return apps;
    return apps.filter((a) => this.isAppInScope(a));
  }

  private async listScopedWindows(
    filter?: { pid?: number; onScreenOnly?: boolean },
    signal?: AbortSignal,
  ): Promise<CuaWindowInfo[]> {
    await this.ensureStarted(signal);
    const windows = await this.backend.listWindows(filter, signal);
    for (const win of windows) {
      try {
        const normWinId = normalizeWindowId(win.windowId);
        this.windowInfoCache.set(normWinId, win);
        if (win.pid > 0) {
          this.windowPidCache.set(normWinId, win.pid);
        }
      } catch {
        // ignore malformed window id
      }
    }
    if (this.config.scope === "root") return windows;
    return windows.filter((w) => this.isWindowInScope(w));
  }

  private recordAppWindow(appHandle: string, windowId: string): void {
    let owned = this.appWindowIds.get(appHandle);
    if (!owned) {
      owned = new Set<string>();
      this.appWindowIds.set(appHandle, owned);
    }
    owned.add(windowId);
  }

  private async resolveAppWindows(
    appHandle: string,
    app: CuaAppInfo,
    signal?: AbortSignal,
  ): Promise<CuaWindowInfo[]> {
    await this.ensureStarted(signal);
    let windows: CuaWindowInfo[] = [];

    if (app.pid !== undefined && app.pid > 0) {
      windows = (await this.backend.listWindows({ pid: app.pid }, signal)).filter((w) =>
        appMatchesWindow(app, w),
      );
    }

    if (windows.length === 0) {
      const allWindows = await this.backend.listWindows({}, signal);
      windows = allWindows.filter((w) => appMatchesWindow(app, w));
      // Do not pin a UWP app handle to ApplicationFrameHost.exe's shared PID,
      // or later listWindows({ pid }) calls would match unrelated UWP apps.
      const firstWin = windows[0];
      if (firstWin && firstWin.pid > 0 && stripExeSuffix(firstWin.appName.trim().toLowerCase()) !== "applicationframehost") {
        app.pid = firstWin.pid;
        app.isRunning = true;
      } else if (firstWin) {
        app.isRunning = true;
      }
    }

    const scopedWindows =
      this.config.scope === "pinned-window"
        ? windows.filter((w) => this.isWindowInScope(w))
        : windows;

    for (const win of scopedWindows) {
      try {
        const normWinId = normalizeWindowId(win.windowId);
        this.recordAppWindow(appHandle, normWinId);
        this.windowInfoCache.set(normWinId, win);
        if (win.pid > 0) {
          this.windowPidCache.set(normWinId, win.pid);
        }
      } catch {
        // ignore
      }
    }

    return scopedWindows;
  }

  private async resolveWindowTarget(
    appHandle: unknown,
    rawWindowId: unknown,
    signal?: AbortSignal,
  ): Promise<{ pid: number; windowId: string; app: CuaAppInfo }> {
    const handle = expectNonEmptyString(appHandle, "appHandle");
    const app = this.getRegisteredApp(handle);
    const windowId = normalizeWindowId(rawWindowId);

    if (this.config.scope === "pinned-window") {
      if (!this.pinnedHwnd || windowId !== this.pinnedHwnd) {
        throw new CuaError(
          "SCOPE_RESTRICTED",
          `Window ${windowId} is outside the pinned window scope (${this.pinnedHwnd ?? "none"}).`,
        );
      }
    }

    if (this.appWindowIds.get(handle)?.has(windowId)) {
      const cachedPid = this.windowPidCache.get(windowId);
      if (cachedPid !== undefined && cachedPid > 0) {
        if (this.config.scope === "pinned-window" && this.pinnedPid !== undefined && cachedPid !== this.pinnedPid) {
          throw new CuaError(
            "SCOPE_RESTRICTED",
            `Window ${windowId} (pid ${cachedPid}) does not belong to pinned process ${this.pinnedPid}.`,
          );
        }
        const cachedInfo = this.windowInfoCache.get(windowId);
        await this.consent.requireWindowConsent(
          cachedInfo ?? { appName: app.displayName, windowId },
          signal,
        );
        return { pid: cachedPid, windowId, app };
      }
    }

    const windows = await this.resolveAppWindows(handle, app, signal);
    const found = windows.find((w) => {
      try {
        return normalizeWindowId(w.windowId) === windowId;
      } catch {
        return false;
      }
    });
    if (!found) {
      throw new CuaError("WINDOW_NOT_FOUND", `Window ${windowId} not found for app "${app.displayName}".`);
    }
    await this.consent.requireWindowConsent(found, signal);
    this.recordAppWindow(handle, windowId);
    this.windowInfoCache.set(windowId, found);
    if (found.pid > 0) {
      this.windowPidCache.set(windowId, found.pid);
    }
    return { pid: found.pid, windowId: found.windowId, app };
  }

  private async checkDesktopPointPolicy(
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const windows = await this.backend.listWindows({ onScreenOnly: true }, signal);
    const hit = windows.find(
      (w) =>
        !w.minimized &&
        x >= w.bounds.x &&
        x < w.bounds.x + w.bounds.width &&
        y >= w.bounds.y &&
        y < w.bounds.y + w.bounds.height,
    );
    if (hit) {
      await this.consent.requireWindowConsent(hit, signal);
    }
  }

  private async checkDesktopForegroundPolicy(signal?: AbortSignal): Promise<void> {
    if (!this.getForegroundWindow) return;
    let fg: CuaForegroundWindowInfo | null = null;
    try {
      fg = await this.getForegroundWindow(signal);
    } catch (err) {
      if (signal?.aborted || (err instanceof CuaError && err.code === "ABORTED")) {
        throw err;
      }
      return;
    }
    if (fg) {
      await this.consent.requireWindowConsent(fg, signal);
    }
  }

  async dispatch(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new CuaError("ABORTED", `RPC "${method}" aborted.`);
    }

    switch (method) {
      case "getCapabilities":
        return this.getCapabilities();

      case "listApps":
        return this.listScopedApps(signal);

      case "findApps": {
        const query = params.query;
        if (query !== undefined && query !== null && typeof query !== "string") {
          throw new CuaError("INVALID_ARGUMENT", "query must be a string or null.");
        }
        const apps = await this.listScopedApps(signal);
        const trimmed = typeof query === "string" ? query.trim() : "";
        if (!trimmed) {
          return apps;
        }
        const lower = trimmed.toLowerCase();
        const matches = apps.filter((app) => {
          const fields = [app.displayName, app.id, app.bundleId ?? "", app.launchPath ?? ""];
          return fields.some((f) => f.toLowerCase().includes(lower));
        });
        if (matches.length > 20) {
          throw new CuaError(
            "AMBIGUOUS_APP",
            `Query "${trimmed}" matched ${matches.length} apps (limit 20). Narrow your query.`,
          );
        }
        return matches;
      }

      case "getState": {
        const apps = await this.listScopedApps(signal);
        return { apps, browsers: [] as unknown[] };
      }

      case "listWindows": {
        const pid = parseOptionalNumber(params.pid, "pid");
        const onScreenOnly = parseOptionalBoolean(params.onScreenOnly, "onScreenOnly");
        return this.listScopedWindows({ pid, onScreenOnly }, signal);
      }

      case "getScreenSize": {
        await this.ensureStarted(signal);
        return this.backend.getScreenSize(signal);
      }

      case "getDesktopState": {
        this.requireRootScope("getDesktopState");
        await this.ensureStarted(signal);
        const includeScreenshot = parseOptionalBoolean(
          params.includeScreenshot,
          "includeScreenshot",
        );
        return this.backend.getDesktopState({ includeScreenshot }, signal);
      }

      case "clickDesktop": {
        this.requireRootScope("clickDesktop");
        const x = expectFiniteNumber(params.x, "x");
        const y = expectFiniteNumber(params.y, "y");
        const button = parseMouseButton(params.mouseButton);
        const count = parseClickCount(params.clickCount);
        const modifiers = parseModifiers(params.modifiers);
        this.consent.requireSystemInput("clickDesktop");
        await this.ensureStarted(signal);
        await this.checkDesktopPointPolicy(x, y, signal);
        return this.enqueueMutation(
          () =>
            this.runForeground(
              "systemInput",
              () =>
                this.backend.click(
                  { kind: "desktop" },
                  { x, y },
                  { deliveryMode: "foreground", button, count, modifiers },
                  signal,
                ),
              signal,
            ),
          signal,
        );
      }

      case "pressKeyDesktop": {
        this.requireRootScope("pressKeyDesktop");
        const key = expectNonEmptyString(params.key, "key");
        const modifiers = parseModifiers(params.modifiers);
        this.consent.requireSystemInput("pressKeyDesktop");
        await this.ensureStarted(signal);
        await this.checkDesktopForegroundPolicy(signal);
        return this.enqueueMutation(
          () =>
            this.runForeground(
              "systemInput",
              () =>
                this.backend.pressKey(
                  { kind: "desktop" },
                  key,
                  { modifiers, deliveryMode: "foreground" },
                  signal,
                ),
              signal,
            ),
          signal,
        );
      }

      case "hotkeyDesktop": {
        this.requireRootScope("hotkeyDesktop");
        const keys = parseStringArray(params.keys, "keys", 2);
        this.consent.requireSystemInput("hotkeyDesktop");
        await this.ensureStarted(signal);
        await this.checkDesktopForegroundPolicy(signal);
        return this.enqueueMutation(
          () =>
            this.runForeground(
              "systemInput",
              () =>
                this.backend.hotkey(
                  { kind: "desktop" },
                  keys,
                  { deliveryMode: "foreground" },
                  signal,
                ),
              signal,
            ),
          signal,
        );
      }

      case "getApp": {
        const selector = expectNonEmptyString(params.selector, "selector").trim();
        await this.ensureStarted(signal);
        const allApps = await this.backend.listApps(signal);
        let matched = matchAppBySelector(allApps, selector);

        // If the selector did not match a running app (e.g. "mspaint" substring-matching
        // stopped Paint 3D's bundleId Microsoft.MSPaint_* while Paint is running as mspaint.exe),
        // prefer a live window whose process/appName matches the selector directly.
        if (!matched || !matched.isRunning) {
          const selectorNoExe = stripExeSuffix(selector);
          if (selectorNoExe) {
            const liveWindows = await this.backend.listWindows({}, signal);
            const liveMatch = liveWindows.find(
              (w) => stripExeSuffix(w.appName.trim().toLowerCase()) === selectorNoExe,
            );
            if (liveMatch) {
              const catalogMatch =
                (liveMatch.pid > 0
                  ? allApps.find((a) => a.pid !== undefined && a.pid === liveMatch.pid)
                  : undefined) ??
                allApps.find((a) => {
                  const launchBase = exeBasenameLower(a.launchPath);
                  if (launchBase && stripExeSuffix(launchBase) === selectorNoExe) return true;
                  const bundleBase =
                    a.bundleId && !isAumid(a.bundleId) ? exeBasenameLower(a.bundleId) : undefined;
                  if (bundleBase && stripExeSuffix(bundleBase) === selectorNoExe) return true;
                  if (stripExeSuffix(a.displayName) === selectorNoExe) return true;
                  return appMatchesWindow(a, liveMatch);
                });
              matched = catalogMatch
                ? { ...catalogMatch, isRunning: true, pid: liveMatch.pid }
                : {
                    id: liveMatch.appName,
                    displayName: liveMatch.appName,
                    isRunning: true,
                    pid: liveMatch.pid,
                    kind: "desktop",
                  };
            }
          }
        }

        if (!matched && isAbsolute(selector) && selector.toLowerCase().endsWith(".exe") && existsSync(selector)) {
          matched = {
            id: selector,
            displayName: basename(selector),
            isRunning: false,
            launchPath: selector,
            kind: "desktop",
          };
        }

        if (!matched) {
          throw new CuaError("APP_NOT_FOUND", `No application matched selector "${selector}".`);
        }

        if (this.config.scope === "pinned-window" && !this.isAppInScope(matched)) {
          throw new CuaError(
            "SCOPE_RESTRICTED",
            `App "${matched.displayName}" (${selector}) is outside the pinned window scope.`,
          );
        }

        await this.consent.requireAppConsent(matched, selector, signal);

        const appCopy: CuaAppInfo = { ...matched };
        if (!appCopy.isRunning) {
          this.requireRootScope("launchApp");
          const startMinimized = !this.config.allowSystemInput;
          await this.enqueueMutation(async () => {
            const doLaunch = async (): Promise<void> => {
              const launchResult = await this.backend.launchApp(
                buildLaunchRequest(appCopy, startMinimized),
                signal,
              );
              appCopy.isRunning = true;
              const launchedPid = launchResult.data?.pid;
              if (typeof launchedPid === "number" && Number.isFinite(launchedPid) && launchedPid > 0) {
                appCopy.pid = launchedPid;
              } else {
                try {
                  const refreshed = await this.backend.listApps(signal);
                  const updated = matchAppBySelector(refreshed, appCopy.id);
                  if (updated?.isRunning && updated.pid) {
                    appCopy.pid = updated.pid;
                  }
                } catch {
                  // best-effort PID refresh
                }
              }
            };
            if (this.config.allowSystemInput) {
              await this.runForeground("activate", doLaunch, signal);
            } else {
              await doLaunch();
            }
          }, signal);
        }

        const appHandle = `app-${++this.handleCounter}`;
        this.appHandles.set(appHandle, appCopy);
        return { appHandle, app: { ...appCopy } };
      }

      case "app.launch": {
        const app = this.getRegisteredApp(params.appHandle);
        this.requireRootScope("app.launch");
        await this.ensureStarted(signal);
        const startMinimized = !this.config.allowSystemInput;
        return this.enqueueMutation(async () => {
          const doLaunch = async (): Promise<CuaActionResult> => {
            const result = await this.backend.launchApp(
              buildLaunchRequest(app, startMinimized),
              signal,
            );
            app.isRunning = true;
            const launchedPid = result.data?.pid;
            if (typeof launchedPid === "number" && Number.isFinite(launchedPid) && launchedPid > 0) {
              app.pid = launchedPid;
            }
            return result;
          };
          return this.config.allowSystemInput
            ? this.runForeground("activate", doLaunch, signal)
            : doLaunch();
        }, signal);
      }

      case "app.activate": {
        const handle = expectNonEmptyString(params.appHandle, "appHandle");
        const app = this.getRegisteredApp(handle);
        this.consent.requireSystemInput("app.activate");
        await this.ensureStarted(signal);
        return this.enqueueMutation(
          () =>
            this.runForeground(
              "activate",
              async () => {
                const windows = await this.resolveAppWindows(handle, app, signal);
                const targetWindow = windows.find((w) => !w.minimized) ?? windows[0];
                if (!targetWindow) {
                  throw new CuaError("WINDOW_NOT_FOUND", `No window found for app "${app.displayName}".`);
                }
                await this.consent.requireWindowConsent(targetWindow, signal);
                return this.backend.activateWindow(
                  { pid: targetWindow.pid, windowId: targetWindow.windowId },
                  signal,
                );
              },
              signal,
            ),
          signal,
        );
      }

      case "app.getWindows": {
        const handle = expectNonEmptyString(params.appHandle, "appHandle");
        const app = this.getRegisteredApp(handle);
        return this.resolveAppWindows(handle, app, signal);
      }

      case "app.getWindow": {
        const appHandle = expectNonEmptyString(params.appHandle, "appHandle");
        const app = this.getRegisteredApp(appHandle);
        const windowId = normalizeWindowId(params.windowId);

        if (this.config.scope === "pinned-window") {
          if (!this.pinnedHwnd || windowId !== this.pinnedHwnd) {
            throw new CuaError(
              "SCOPE_RESTRICTED",
              `Window ${windowId} is outside the pinned window scope (${this.pinnedHwnd ?? "none"}).`,
            );
          }
        }

        const windows = await this.resolveAppWindows(appHandle, app, signal);
        const found = windows.find((w) => {
          try {
            return normalizeWindowId(w.windowId) === windowId;
          } catch {
            return false;
          }
        });
        if (!found) {
          throw new CuaError(
            "WINDOW_NOT_FOUND",
            `Window ${windowId} not found for app "${app.displayName}".`,
          );
        }
        await this.consent.requireWindowConsent(found, signal);
        this.recordAppWindow(appHandle, windowId);
        this.windowInfoCache.set(windowId, found);
        if (found.pid > 0) {
          this.windowPidCache.set(windowId, found.pid);
        }
        return { windowId: found.windowId, pid: found.pid, appHandle };
      }

      case "window.activate": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        this.consent.requireSystemInput("window.activate");
        await this.ensureStarted(signal);
        return this.enqueueMutation(
          () =>
            this.runForeground(
              "activate",
              () => this.backend.activateWindow({ pid: target.pid, windowId: target.windowId }, signal),
              signal,
            ),
          signal,
        );
      }

      case "window.getAccessibilityTree": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const maxElements = parseOptionalNumber(params.maxElements, "maxElements");
        const maxDepth = parseOptionalNumber(params.maxDepth, "maxDepth");
        const timeoutMs = parseOptionalNumber(params.timeoutMs, "timeoutMs");
        const showDiff = parseOptionalBoolean(params.showDiff, "showDiff") ?? false;
        const query =
          params.query === undefined || params.query === null
            ? undefined
            : expectString(params.query, "query");

        const previousSnapshotId = showDiff
          ? this.lastSnapshotIdByWindow.get(target.windowId)
          : undefined;

        await this.ensureStarted(signal);
        const state = await this.backend.getWindowState(
          { pid: target.pid, windowId: target.windowId },
          {
            includeAccessibilityTree: true,
            includeScreenshot: false,
            maxElements,
            maxDepth,
            query,
            since: previousSnapshotId,
            timeoutMs,
          },
          signal,
        );

        if (state.snapshotId) {
          this.lastSnapshotIdByWindow.set(target.windowId, state.snapshotId);
        }

        if (state.sinceStatus === "no_change") {
          const snapInfo = state.snapshotId ? ` (snapshotId=${state.snapshotId})` : "";
          return `[no_change since ${previousSnapshotId ?? "previous snapshot"}]${snapInfo}`;
        }

        if (state.sinceStatus === "diff") {
          const snapInfo = state.snapshotId ? ` -> ${state.snapshotId}` : "";
          return `[diff since ${previousSnapshotId ?? "previous snapshot"}${snapInfo}]\n${state.treeMarkdown ?? ""}`;
        }

        const headerParts: string[] = [];
        if (showDiff && state.sinceStatus) headerParts.push(`sinceStatus=${state.sinceStatus}`);
        if (state.snapshotId) headerParts.push(`snapshotId=${state.snapshotId}`);
        if (state.truncated) headerParts.push("truncated=true");
        const prefix = headerParts.length > 0 ? `[${headerParts.join(" ")}]\n` : "";
        return `${prefix}${state.treeMarkdown ?? ""}`;
      }

      case "window.getScreenshot": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        await this.ensureStarted(signal);
        const state = await this.backend.getWindowState(
          { pid: target.pid, windowId: target.windowId },
          { includeAccessibilityTree: false, includeScreenshot: true },
          signal,
        );
        if (!state.screenshot) {
          throw new CuaError(
            "NATIVE_ERROR",
            `Backend returned no screenshot for window ${target.windowId}.`,
          );
        }
        const captureId = state.captureId ?? state.screenshot.captureId;
        if (captureId) {
          this.lastCaptureIdByWindow.set(target.windowId, captureId);
        }
        const screenshot: CuaProgramImage = captureId && !state.screenshot.captureId
          ? { ...state.screenshot, captureId }
          : state.screenshot;
        return screenshot;
      }

      case "window.invoke": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const elementId = this.resolveElementToken(
          expectNonEmptyString(params.elementId, "elementId"),
          target.windowId,
        );
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.invoke");
        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.click(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              { elementId },
              { deliveryMode, button: "left", count: 1 },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.setValue": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const elementId = this.resolveElementToken(
          expectNonEmptyString(params.elementId, "elementId"),
          target.windowId,
        );
        const value = expectString(params.value, "value");
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.setValue");
        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.setValue(
              { pid: target.pid, windowId: target.windowId },
              elementId,
              value,
              { deliveryMode },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.invokeMenu": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const path = parseStringArray(params.path, "path", 1);
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.invokeMenu");
        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.invokeMenu(
              { pid: target.pid, windowId: target.windowId },
              path,
              { deliveryMode },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.click": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const parsedTarget = parseClickTarget(params.target);
        const button = parseMouseButton(params.mouseButton);
        const count = parseClickCount(params.clickCount);
        const modifiers = parseModifiers(params.modifiers);
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.click");

        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () => {
            let pointOrElement: { elementId: string } | { x: number; y: number; captureId?: string };
            if ("elementId" in parsedTarget) {
              pointOrElement = {
                elementId: this.resolveElementToken(parsedTarget.elementId, target.windowId),
              };
            } else {
              // cua-driver capture_id is one-use; consume cached ID so subsequent clicks don't fail.
              const explicitCaptureId =
                typeof (params.target as Record<string, unknown> | undefined)?.captureId === "string"
                  ? ((params.target as Record<string, unknown>).captureId as string)
                  : undefined;
              const cachedCaptureId = explicitCaptureId ?? this.lastCaptureIdByWindow.get(target.windowId);
              if (!explicitCaptureId && cachedCaptureId) {
                this.lastCaptureIdByWindow.delete(target.windowId);
              }
              pointOrElement = {
                ...parsedTarget,
                ...(cachedCaptureId ? { captureId: cachedCaptureId } : {}),
              };
            }
            return this.backend.click(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              pointOrElement,
              { deliveryMode, button, count, modifiers },
              signal,
            );
          };
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.mouseMove": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const point = parsePoint(params.target, "target");
        await this.ensureStarted(signal);
        // Window-scoped move_cursor only updates the virtual agent cursor overlay
        // without moving the OS cursor or stealing foreground focus.
        return this.enqueueMutation(
          () =>
            this.backend.mouseMove(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              point,
              { deliveryMode: "background" },
              signal,
            ),
          signal,
        );
      }

      case "window.drag": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const from = parsePoint(params.from, "from");
        const to = parsePoint(params.to, "to");
        const button = parseMouseButton(params.mouseButton);
        const modifiers = parseModifiers(params.modifiers);
        const durationMs = parseOptionalNumber(params.durationMs, "durationMs");
        const steps = parseOptionalNumber(params.steps, "steps");
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.drag");

        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.drag(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              from,
              to,
              { deliveryMode, button, modifiers, durationMs, steps },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.scroll": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const x = parseOptionalNumber(params.x, "x");
        const y = parseOptionalNumber(params.y, "y");
        const deltaLinesX = parseOptionalNumber(params.deltaLinesX, "deltaLinesX") ?? 0;
        const deltaLinesY = parseOptionalNumber(params.deltaLinesY, "deltaLinesY") ?? 0;
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.scroll");

        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.scroll(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              { x, y, deltaLinesX, deltaLinesY, deliveryMode },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.pressKey": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const key = expectNonEmptyString(params.key, "key");
        const modifiers = parseModifiers(params.modifiers);
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.pressKey");

        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.pressKey(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              key,
              { modifiers, deliveryMode },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.hotkey": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const keys = parseStringArray(params.keys, "keys", 2);
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.hotkey");

        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.hotkey(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              keys,
              { deliveryMode },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.typeText": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const text = expectString(params.text, "text");
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.typeText");

        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.typeText(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              text,
              { deliveryMode },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      case "window.paste": {
        const target = await this.resolveWindowTarget(params.appHandle, params.windowId, signal);
        const text = expectString(params.text, "text");
        const deliveryMode = this.resolveDeliveryMode(params.useSystemInput, "window.paste");

        await this.ensureStarted(signal);
        return this.enqueueMutation(async () => {
          const exec = () =>
            this.backend.paste(
              { kind: "window", pid: target.pid, windowId: target.windowId },
              text,
              { deliveryMode },
              signal,
            );
          return deliveryMode === "foreground" ? this.runForeground("systemInput", exec, signal) : exec();
        }, signal);
      }

      default:
        throw new CuaError("UNSUPPORTED", `Unknown CUA RPC method "${method}".`);
    }
  }
}

export function createCuaHostDispatcher(options: CuaHostDispatcherOptions): CuaHostDispatcher {
  return new CuaHostDispatcher(options);
}
