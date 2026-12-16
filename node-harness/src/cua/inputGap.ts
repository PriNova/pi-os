import { spawn, type ChildProcess } from "node:child_process";
import { CuaError } from "./types.js";

export type InputGapPolicyName = "activate" | "systemInput";

export interface InputGapPolicy {
  quietForMs: number;
  maxWaitMs: number;
}

export interface InputGapGateOptions {
  enabled: boolean;
  getIdleMs: (signal?: AbortSignal) => Promise<number>;
  policies?: Partial<Record<InputGapPolicyName, InputGapPolicy>>;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (line: string) => void;
}

export const DEFAULT_INPUT_GAP_POLICIES: Readonly<Record<InputGapPolicyName, Readonly<InputGapPolicy>>> = Object.freeze({
  activate: Object.freeze({ quietForMs: 1000, maxWaitMs: 4000 }),
  systemInput: Object.freeze({ quietForMs: 500, maxWaitMs: 1000 }),
});

export const DEFAULT_INPUT_GAP_POLL_INTERVAL_MS = 75;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new CuaError("ABORTED", "Input gap wait aborted."));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CuaError("ABORTED", "Input gap wait aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class InputGapGate {
  private readonly enabled: boolean;
  private readonly getIdleMs: (signal?: AbortSignal) => Promise<number>;
  private readonly policies: Record<InputGapPolicyName, InputGapPolicy>;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly log?: (line: string) => void;

  constructor(options: InputGapGateOptions) {
    this.enabled = options.enabled;
    this.getIdleMs = options.getIdleMs;
    this.policies = {
      activate: options.policies?.activate ?? { ...DEFAULT_INPUT_GAP_POLICIES.activate },
      systemInput: options.policies?.systemInput ?? { ...DEFAULT_INPUT_GAP_POLICIES.systemInput },
    };
    this.pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_INPUT_GAP_POLL_INTERVAL_MS);
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.log = options.log;
  }

  nowMs(): number {
    return this.now();
  }

  async waitForQuiet(
    policy: InputGapPolicyName,
    signal?: AbortSignal,
    options?: { lastAgentInputAt?: number },
  ): Promise<void> {
    if (!this.enabled) {
      return;
    }
    if (signal?.aborted) {
      throw new CuaError("ABORTED", "Input gap check aborted.");
    }

    const { quietForMs, maxWaitMs } = this.policies[policy];
    const deadline = this.now() + maxWaitMs;
    let lastIdleMs = 0;

    while (true) {
      if (signal?.aborted) {
        throw new CuaError("ABORTED", "Input gap check aborted.");
      }

      lastIdleMs = await this.getIdleMs(signal);

      if (signal?.aborted) {
        throw new CuaError("ABORTED", "Input gap check aborted.");
      }

      if (lastIdleMs >= quietForMs) {
        return;
      }

      if (options?.lastAgentInputAt !== undefined) {
        const currentNow = this.now();
        const sinceAgent = currentNow - options.lastAgentInputAt;
        const estimatedLastInputAt = currentNow - lastIdleMs;
        if (
          sinceAgent >= 0 &&
          sinceAgent < 1500 &&
          estimatedLastInputAt <= options.lastAgentInputAt + 50
        ) {
          return;
        }
      }

      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) {
        this.log?.(
          `[cua:inputGap] user active during ${policy} check (idle=${Math.round(lastIdleMs)}ms, required=${quietForMs}ms, maxWait=${maxWaitMs}ms)`,
        );
        throw new CuaError(
          "USER_ACTIVE",
          `User is actively using keyboard/mouse (idle ${Math.round(lastIdleMs)} ms < required ${quietForMs} ms after waiting ${maxWaitMs} ms). Retry when the user pauses.`,
        );
      }

      await this.sleep(Math.min(this.pollIntervalMs, remainingMs), signal);
    }
  }
}

export type IdleMsProvider = ((signal?: AbortSignal) => Promise<number>) & {
  dispose?: () => void;
};

const IDLE_PROBE_SCRIPT = [
  "$code = @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class PiOsIdleProbe {",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
  "  [DllImport(\"user32.dll\")]",
  "  static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);",
  "  public static uint GetIdleMs() {",
  "    var info = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };",
  "    if (!GetLastInputInfo(ref info)) return uint.MaxValue;",
  "    uint now = unchecked((uint)Environment.TickCount);",
  "    return unchecked(now - info.dwTime);",
  "  }",
  "}",
  "'@",
  "Add-Type -TypeDefinition $code -ErrorAction Stop",
  "[Console]::Out.WriteLine('READY')",
  "[Console]::Out.Flush()",
  "while (($line = [Console]::In.ReadLine()) -ne $null) {",
  "  if ($line -eq 'exit') { break }",
  "  if ($line -match '^idle\\s+(\\d+)$') {",
  "    [Console]::Out.WriteLine($Matches[1] + ' ' + [PiOsIdleProbe]::GetIdleMs())",
  "  } else {",
  "    [Console]::Out.WriteLine([PiOsIdleProbe]::GetIdleMs())",
  "  }",
  "  [Console]::Out.Flush()",
  "}",
].join("\n");

/**
 * Lightweight persistent Win32 GetLastInputInfo provider for standalone CLI mode
 * (when host-dotnet's desktop.getIdleMs endpoint is not available).
 * Falls back gracefully to Infinity if unavailable or on non-Windows platforms.
 */
export function createStandaloneIdleProvider(): IdleMsProvider {
  if (process.platform !== "win32") {
    const noop: IdleMsProvider = async () => Number.POSITIVE_INFINITY;
    noop.dispose = () => {};
    return noop;
  }

  let child: ChildProcess | undefined;
  let broken = false;
  let buffer = "";
  let readyPromise: Promise<boolean> | undefined;
  let queue: Promise<void> = Promise.resolve();
  let reqSeq = 0;
  let currentSeq: number | undefined;
  let currentResolver: ((line: string | undefined) => void) | undefined;

  const dispose = (): void => {
    buffer = "";
    currentSeq = undefined;
    const pending = currentResolver;
    currentResolver = undefined;
    pending?.(undefined);
    if (!child) return;
    const proc = child;
    child = undefined;
    readyPromise = undefined;
    try {
      proc.stdin?.end("exit\n");
    } catch {
      // ignore
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };

  const ensureWorker = (signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted) {
      return Promise.reject(new CuaError("ABORTED", "Idle check aborted."));
    }
    if (broken) return Promise.resolve(false);
    if (!readyPromise) {
      readyPromise = new Promise<boolean>((resolveReady) => {
        let settled = false;
        const finishReady = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          if (!ok) {
            broken = true;
            dispose();
          }
          resolveReady(ok);
        };

        try {
          const proc = spawn(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", IDLE_PROBE_SCRIPT],
            {
              windowsHide: true,
              stdio: ["pipe", "pipe", "ignore"],
            },
          );
          child = proc;
          proc.unref();

          const startupTimer = setTimeout(() => finishReady(false), 5000);
          startupTimer.unref();

          proc.stdout?.setEncoding("utf8");
          proc.stdout?.on("data", (chunk: string) => {
            if (child !== proc) return;
            buffer += chunk;
            let nl = buffer.indexOf("\n");
            while (nl >= 0) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!settled) {
                if (line === "READY") {
                  clearTimeout(startupTimer);
                  finishReady(true);
                }
              } else if (currentResolver && currentSeq !== undefined) {
                const seqMatch = /^(\d+)\s+(\d+)$/.exec(line);
                if (seqMatch) {
                  const replySeq = Number.parseInt(seqMatch[1]!, 10);
                  if (replySeq === currentSeq) {
                    const resolver = currentResolver;
                    currentResolver = undefined;
                    currentSeq = undefined;
                    resolver(seqMatch[2]!);
                  }
                }
              }
              nl = buffer.indexOf("\n");
            }
          });

          proc.once("error", () => {
            clearTimeout(startupTimer);
            finishReady(false);
          });

          proc.once("exit", () => {
            clearTimeout(startupTimer);
            if (child === proc) {
              const pending = currentResolver;
              currentResolver = undefined;
              currentSeq = undefined;
              buffer = "";
              child = undefined;
              readyPromise = undefined;
              pending?.(undefined);
            }
            finishReady(false);
          });
        } catch {
          finishReady(false);
        }
      });
    }

    if (!signal) {
      return readyPromise;
    }

    return new Promise<boolean>((resolve, reject) => {
      if (signal.aborted) {
        reject(new CuaError("ABORTED", "Idle check aborted."));
        return;
      }
      const onAbort = (): void => {
        reject(new CuaError("ABORTED", "Idle check aborted."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      readyPromise!.then(
        (ok) => {
          signal.removeEventListener("abort", onAbort);
          resolve(ok);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };

  const queryOnce = async (signal?: AbortSignal): Promise<number> => {
    if (signal?.aborted) {
      throw new CuaError("ABORTED", "Idle check aborted.");
    }
    const ok = await ensureWorker(signal);
    if (!ok || !child || !child.stdin || child.killed) {
      return Number.POSITIVE_INFINITY;
    }

    return new Promise<number>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new CuaError("ABORTED", "Idle check aborted."));
        return;
      }

      const seq = ++reqSeq;
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        if (currentResolver === onLine) {
          currentResolver = undefined;
          currentSeq = undefined;
        }
        fn();
      };

      const onAbort = (): void => {
        done(() => reject(new CuaError("ABORTED", "Idle check aborted.")));
      };

      const timeout = setTimeout(() => {
        done(() => resolve(Number.POSITIVE_INFINITY));
      }, 500);
      timeout.unref();

      const onLine = (line: string | undefined): void => {
        if (line === undefined) {
          done(() => resolve(Number.POSITIVE_INFINITY));
          return;
        }
        const parsed = Number.parseInt(line, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          done(() => resolve(parsed));
        } else {
          done(() => resolve(Number.POSITIVE_INFINITY));
        }
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      currentSeq = seq;
      currentResolver = onLine;

      try {
        child?.stdin?.write(`idle ${seq}\n`);
      } catch {
        done(() => resolve(Number.POSITIVE_INFINITY));
      }
    });
  };

  const provider: IdleMsProvider = (signal?: AbortSignal): Promise<number> => {
    const run = queue.then(() => queryOnce(signal));
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  provider.dispose = dispose;

  return provider;
}
