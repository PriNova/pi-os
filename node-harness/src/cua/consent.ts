import { spawn } from "node:child_process";
import type { CuaConsentMode } from "../agent/computerUseSettings.js";
import { CuaError, type CuaAppInfo } from "./types.js";

export interface CuaConsentPromptRequest {
  kind: "app" | "sensitive-app" | "sensitive-window" | "system-input";
  appName: string;
  selector: string;
}

export interface CuaWindowPolicyTarget {
  appName?: string;
  processName?: string;
  title?: string;
  className?: string;
  windowId?: string;
}

export interface CuaConsentGateOptions {
  mode: CuaConsentMode;
  allowlist: string[];
  allowSystemInput: boolean;
  promptUser?: (request: CuaConsentPromptRequest, signal?: AbortSignal) => Promise<boolean>;
  log?: (line: string) => void;
}

interface NormalizedAppIdentity {
  /** Case-sensitive AUMID / packaged bundle identifiers. */
  aumids: Set<string>;
  /** Case-insensitive executable paths, basenames, and display names. */
  caseInsensitive: Set<string>;
  /** Normalized process/executable names without `.exe` suffix (lowercased). */
  processNames: Set<string>;
  /** Stable session cache key. */
  cacheKey: string;
}

const APPS_FOLDER_PREFIX = "shell:appsfolder\\";

/**
 * Always blocked regardless of consent mode: pi-os must never automate its own
 * host overlay, tray, or settings UI.
 */
const ALWAYS_BLOCKED_PROCESSES = new Set<string>([
  "pi-os",
  "windowsharness.host",
]);

/**
 * Protected/sensitive applications mirroring ComputerUsePolicy.cs. Even when
 * normal apps are allowed by default (`consentMode: "allow"`), interacting with
 * these always requires an explicit user confirmation prompt.
 */
const SENSITIVE_PROCESSES = new Set<string>([
  "pi", "pi-android", "chatgpt", "codex",
  "windowsterminal", "wt", "cmd", "powershell", "pwsh", "conhost", "mintty", "bash", "wsl",
  "1password", "bitwarden", "keepass", "keepassxc",
  "sechealthui", "securityhealthsystray", "msmpeng", "nissrv",
  "credentialuibroker", "consent", "logonui", "ngciso", "useroobebroker",
  "startmenuexperiencehost", "searchhost", "searchapp",
]);

const SENSITIVE_WINDOW_CLASSES = new Set<string>([
  "credential dialog xaml host",
]);

function stripExeSuffixLower(value: string): string {
  const lower = value.trim().toLowerCase();
  return lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
}

function isAumid(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || !trimmed.includes("!")) return false;
  // Windows drive paths like C:\foo!bar\app.exe are file paths, not AUMIDs.
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) return false;
  return true;
}

function stripAppsFolderPrefix(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.toLowerCase().startsWith(APPS_FOLDER_PREFIX)) {
    const rest = trimmed.slice(APPS_FOLDER_PREFIX.length).trim();
    return rest || undefined;
  }
  return undefined;
}

/**
 * Extracts the executable path from a Windows command line (which may quote
 * the executable or append arguments) and normalizes directory separators.
 */
function extractExecutablePath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let candidate = trimmed;
  if (trimmed.startsWith("\"")) {
    const endQuote = trimmed.indexOf("\"", 1);
    if (endQuote > 1) {
      candidate = trimmed.slice(1, endQuote);
    }
  } else {
    const exeMatch = /^(.+?\.exe)(?:\s|$)/i.exec(trimmed);
    if (exeMatch?.[1]) {
      candidate = exeMatch[1];
    }
  }

  return candidate.replaceAll("/", "\\").trim() || undefined;
}

function normalizePathLower(value: string): string {
  return value.trim().replaceAll("/", "\\").toLowerCase();
}

function basenameWinLower(value: string): string {
  const normalized = value.trim().replaceAll("/", "\\");
  const idx = normalized.lastIndexOf("\\");
  return (idx >= 0 ? normalized.slice(idx + 1) : normalized).toLowerCase();
}

function normalizeAppIdentity(app: CuaAppInfo): NormalizedAppIdentity {
  const aumids = new Set<string>();
  const caseInsensitive = new Set<string>();
  const processNames = new Set<string>();

  const addProcessCandidate = (raw: string | undefined): void => {
    if (!raw) return;
    const stripped = stripExeSuffixLower(raw);
    if (stripped) processNames.add(stripped);
  };

  const addCandidate = (raw: string | undefined, treatAsPath = false): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;

    const fromAppsFolder = stripAppsFolderPrefix(trimmed);
    if (fromAppsFolder) {
      aumids.add(fromAppsFolder);
      return;
    }

    if (isAumid(trimmed)) {
      aumids.add(trimmed);
      return;
    }

    if (treatAsPath || trimmed.includes("\\") || trimmed.includes("/")) {
      const exePath = extractExecutablePath(trimmed) ?? trimmed;
      const lowerPath = normalizePathLower(exePath);
      caseInsensitive.add(lowerPath);
      const base = basenameWinLower(exePath);
      if (base) {
        caseInsensitive.add(base);
        addProcessCandidate(base);
      }
      return;
    }

    caseInsensitive.add(trimmed.toLowerCase());
    addProcessCandidate(trimmed);
  };

  addCandidate(app.bundleId, Boolean(app.bundleId && (app.bundleId.includes("\\") || app.bundleId.includes("/"))));
  addCandidate(app.launchPath, true);
  addCandidate(app.id, Boolean(app.id.includes("\\") || app.id.includes("/")));
  if (app.displayName.trim()) {
    caseInsensitive.add(app.displayName.trim().toLowerCase());
    addProcessCandidate(app.displayName);
  }

  // Deterministic canonical cache key: prefer AUMID, then full exe path, then display name, then id.
  let cacheKey: string;
  const firstAumid = aumids.values().next().value;
  if (firstAumid) {
    cacheKey = `aumid:${firstAumid}`;
  } else if (app.launchPath && !stripAppsFolderPrefix(app.launchPath)) {
    const exePath = extractExecutablePath(app.launchPath) ?? app.launchPath;
    cacheKey = `path:${normalizePathLower(exePath)}`;
  } else if (app.bundleId && !isAumid(app.bundleId)) {
    const exePath = extractExecutablePath(app.bundleId) ?? app.bundleId;
    cacheKey = `path:${normalizePathLower(exePath)}`;
  } else if (app.displayName.trim()) {
    cacheKey = `name:${app.displayName.trim().toLowerCase()}`;
  } else {
    cacheKey = `id:${app.id.trim().toLowerCase()}`;
  }

  return { aumids, caseInsensitive, processNames, cacheKey };
}

function windowProcessBase(win: CuaWindowPolicyTarget): string | undefined {
  const raw = win.processName ?? win.appName;
  if (!raw || !raw.trim()) return undefined;
  const base = basenameWinLower(extractExecutablePath(raw) ?? raw);
  const stripped = stripExeSuffixLower(base);
  return stripped || undefined;
}

export function isAlwaysBlockedApp(app: CuaAppInfo): boolean {
  const identity = normalizeAppIdentity(app);
  for (const proc of identity.processNames) {
    if (ALWAYS_BLOCKED_PROCESSES.has(proc)) return true;
  }
  return false;
}

export function isAlwaysBlockedWindow(win: CuaWindowPolicyTarget): boolean {
  const proc = windowProcessBase(win);
  return proc !== undefined && ALWAYS_BLOCKED_PROCESSES.has(proc);
}

function findSensitiveProcessForApp(app: CuaAppInfo): string | undefined {
  const identity = normalizeAppIdentity(app);
  for (const proc of identity.processNames) {
    if (SENSITIVE_PROCESSES.has(proc)) return proc;
  }
  return undefined;
}

export function isSensitiveApp(app: CuaAppInfo): boolean {
  return findSensitiveProcessForApp(app) !== undefined;
}

function isRunDialogWindow(win: CuaWindowPolicyTarget): boolean {
  const proc = windowProcessBase(win);
  if (proc !== "explorer") return false;
  const title = win.title?.trim().toLowerCase();
  if (title !== "run") return false;
  if (win.className !== undefined && win.className.trim() !== "") {
    return win.className.trim() === "#32770";
  }
  return true;
}

function classifySensitiveWindow(
  win: CuaWindowPolicyTarget,
): { cacheKey: string; label: string; selector: string } | undefined {
  const proc = windowProcessBase(win);
  if (proc && SENSITIVE_PROCESSES.has(proc)) {
    const label = win.appName || win.processName || proc;
    const selector = win.title?.trim() ? `${label} — ${win.title.trim()}` : label;
    return { cacheKey: `sensitive-proc:${proc}`, label, selector };
  }
  const classLower = win.className?.trim().toLowerCase();
  if (classLower && SENSITIVE_WINDOW_CLASSES.has(classLower)) {
    const label = win.title?.trim() || win.className!.trim();
    return {
      cacheKey: `sensitive-class:${classLower}`,
      label,
      selector: win.className!.trim(),
    };
  }
  if (isRunDialogWindow(win)) {
    return {
      cacheKey: "sensitive-win:explorer:run",
      label: "Windows Run dialog",
      selector: "explorer.exe — Run",
    };
  }
  return undefined;
}

export function isSensitiveWindow(win: CuaWindowPolicyTarget): boolean {
  return classifySensitiveWindow(win) !== undefined;
}

function matchesAllowlist(identity: NormalizedAppIdentity, allowlist: readonly string[]): boolean {
  for (const rawEntry of allowlist) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;

    const fromAppsFolder = stripAppsFolderPrefix(trimmed);
    if (fromAppsFolder) {
      if (identity.aumids.has(fromAppsFolder)) return true;
      continue;
    }

    if (isAumid(trimmed)) {
      if (identity.aumids.has(trimmed)) return true;
      continue;
    }

    const lowerNormalized = normalizePathLower(trimmed);
    if (identity.caseInsensitive.has(lowerNormalized)) {
      return true;
    }
  }
  return false;
}

/**
 * Default interactive Windows Yes/No MessageBox prompt via PowerShell.
 * Uses environment variables for text to avoid shell/script injection.
 */
async function defaultWindowsPromptUser(
  request: CuaConsentPromptRequest,
  signal?: AbortSignal,
): Promise<boolean> {
  if (process.platform !== "win32") return false;
  if (signal?.aborted) {
    throw new CuaError("ABORTED", "Consent prompt aborted.");
  }

  const isSensitive = request.kind === "sensitive-app" || request.kind === "sensitive-window";
  const title = isSensitive ? "pi-os Protected App Confirmation" : "pi-os CUA App Access";
  const body =
    request.kind === "sensitive-app" || request.kind === "sensitive-window"
      ? `"${request.appName}" is a protected/sensitive application or window.\n\nTarget: ${request.selector}\n\nAllow pi-os to interact with it for this session?`
      : request.kind === "app"
        ? `Allow pi-os to interact with "${request.appName}"?\n\nSelector: ${request.selector}\n\nThis permission applies for the current session.`
        : `Allow pi-os to send foreground system input for "${request.appName}"?\n\nReason: ${request.selector}`;

  const icon = isSensitive ? "Warning" : "Question";
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$res = [System.Windows.Forms.MessageBox]::Show(",
    "  $env:PI_OS_CONSENT_BODY,",
    "  $env:PI_OS_CONSENT_TITLE,",
    "  [System.Windows.Forms.MessageBoxButtons]::YesNo,",
    `  [System.Windows.Forms.MessageBoxIcon]::${icon},`,
    "  [System.Windows.Forms.MessageBoxDefaultButton]::Button2,",
    "  [System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly",
    ")",
    "if ($res -eq [System.Windows.Forms.DialogResult]::Yes) { exit 0 } else { exit 1 }",
  ].join("\n");

  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", script],
      {
        windowsHide: true,
        stdio: "ignore",
        env: {
          ...process.env,
          PI_OS_CONSENT_TITLE: title,
          PI_OS_CONSENT_BODY: body,
        },
      },
    );

    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = (): void => {
      try {
        child.kill();
      } catch {
        // best-effort termination
      }
      finish(() => reject(new CuaError("ABORTED", "Consent prompt aborted.")));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.once("error", () => {
      finish(() => resolve(false));
    });

    child.once("exit", (code) => {
      finish(() => resolve(code === 0));
    });
  });
}

interface PendingConsentPrompt {
  promise: Promise<boolean>;
  controller: AbortController;
  waiters: number;
}

export class CuaConsentGate {
  private readonly mode: CuaConsentMode;
  private readonly allowlist: string[];
  private readonly allowSystemInput: boolean;
  private readonly promptUser: (request: CuaConsentPromptRequest, signal?: AbortSignal) => Promise<boolean>;
  private readonly log?: (line: string) => void;
  private readonly sessionDecisions = new Map<string, boolean>();
  private readonly pendingPrompts = new Map<string, PendingConsentPrompt>();

  constructor(options: CuaConsentGateOptions) {
    this.mode = options.mode;
    this.allowlist = options.allowlist.map((entry) => entry.trim()).filter(Boolean);
    this.allowSystemInput = options.allowSystemInput;
    this.promptUser = options.promptUser ?? defaultWindowsPromptUser;
    this.log = options.log;
  }

  private async promptWithSessionCache(
    cacheKey: string,
    request: CuaConsentPromptRequest,
    deniedMessage: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const cached = this.sessionDecisions.get(cacheKey);
    if (cached === true) {
      return;
    }
    if (cached === false) {
      throw new CuaError("CONSENT_DENIED", deniedMessage);
    }

    let entry = this.pendingPrompts.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      const created: PendingConsentPrompt = {
        controller,
        waiters: 0,
        promise: Promise.resolve()
          .then(() => this.promptUser(request, controller.signal))
          .finally(() => {
            if (this.pendingPrompts.get(cacheKey) === created) {
              this.pendingPrompts.delete(cacheKey);
            }
          }),
      };
      // Prevent unhandled rejection if all waiters abort before promptUser settles.
      created.promise.catch(() => {});
      this.pendingPrompts.set(cacheKey, created);
      entry = created;
    }

    entry.waiters += 1;
    let released = false;
    const releaseWaiter = (aborted: boolean): void => {
      if (released) return;
      released = true;
      entry.waiters -= 1;
      if (aborted && entry.waiters <= 0) {
        if (this.pendingPrompts.get(cacheKey) === entry) {
          this.pendingPrompts.delete(cacheKey);
        }
        entry.controller.abort();
      }
    };

    let allowed: boolean;
    try {
      allowed = await new Promise<boolean>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new CuaError("ABORTED", "Consent prompt aborted."));
          return;
        }
        const onAbort = (): void => {
          reject(new CuaError("ABORTED", "Consent prompt aborted."));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        entry.promise.then(
          (val) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(val);
          },
          (err) => {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } catch (err) {
      const wasAborted =
        Boolean(signal?.aborted) || (err instanceof CuaError && err.code === "ABORTED");
      releaseWaiter(wasAborted);
      throw err;
    }
    releaseWaiter(false);

    if (signal?.aborted) {
      throw new CuaError("ABORTED", "Consent prompt aborted.");
    }

    this.sessionDecisions.set(cacheKey, Boolean(allowed));
    if (!allowed) {
      this.log?.(`[cua:consent] user denied (${request.kind}): ${request.appName} (${request.selector})`);
      throw new CuaError("CONSENT_DENIED", deniedMessage);
    }
    this.log?.(`[cua:consent] user allowed (${request.kind}): ${request.appName} (${request.selector})`);
  }

  async requireAppConsent(app: CuaAppInfo, selector: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new CuaError("ABORTED", "Consent check aborted.");
    }

    if (isAlwaysBlockedApp(app)) {
      this.log?.(`[cua:policy] blocked self-target app: ${app.displayName} (${selector})`);
      throw new CuaError(
        "POLICY_BLOCKED",
        `Interaction with pi-os ("${app.displayName}") is always blocked.`,
      );
    }

    const sensitiveProc = findSensitiveProcessForApp(app);
    if (sensitiveProc) {
      await this.promptWithSessionCache(
        `sensitive-proc:${sensitiveProc}`,
        { kind: "sensitive-app", appName: app.displayName, selector },
        `User denied access to sensitive application "${app.displayName}".`,
        signal,
      );
      return;
    }

    if (this.mode === "allow") {
      return;
    }

    const identity = normalizeAppIdentity(app);

    if (this.mode === "allowlist") {
      if (matchesAllowlist(identity, this.allowlist)) {
        return;
      }
      this.log?.(`[cua:consent] denied by allowlist: ${app.displayName} (${selector})`);
      throw new CuaError(
        "CONSENT_DENIED",
        `App "${app.displayName}" (${selector}) is not in the configured CUA allowlist.`,
      );
    }

    // mode === "prompt"
    await this.promptWithSessionCache(
      identity.cacheKey,
      { kind: "app", appName: app.displayName, selector },
      `User denied CUA access to "${app.displayName}".`,
      signal,
    );
  }

  async requireWindowConsent(win: CuaWindowPolicyTarget, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new CuaError("ABORTED", "Consent check aborted.");
    }

    if (isAlwaysBlockedWindow(win)) {
      const label = win.appName || win.processName || "pi-os";
      this.log?.(`[cua:policy] blocked self-target window: ${label}`);
      throw new CuaError(
        "POLICY_BLOCKED",
        `Interaction with pi-os ("${label}") is always blocked.`,
      );
    }

    const sensitive = classifySensitiveWindow(win);
    if (!sensitive) {
      return;
    }

    await this.promptWithSessionCache(
      sensitive.cacheKey,
      { kind: "sensitive-window", appName: sensitive.label, selector: sensitive.selector },
      `User denied access to sensitive window "${sensitive.label}".`,
      signal,
    );
  }

  requireSystemInput(reason: string): void {
    if (!this.allowSystemInput) {
      this.log?.(`[cua:consent] blocked foreground/system input (${reason})`);
      throw new CuaError(
        "SYSTEM_INPUT_DENIED",
        "Foreground/system input is disabled in pi-os Settings. Enable 'Allow foreground system input' or use background operations.",
      );
    }
  }
}
