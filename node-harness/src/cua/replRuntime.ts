import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CuaError,
  type CuaProgramImage,
  type CuaRpcDispatcher,
  type InspectedImage,
  type ParentToWorkerMessage,
  type WorkerInspectedImage,
  type WorkerToParentMessage,
} from "./types.js";

export const DEFAULT_REPL_TIMEOUT_MS = 120_000;
export const MIN_REPL_TIMEOUT_MS = 1_000;
export const MAX_REPL_TIMEOUT_MS = 600_000;
export const MAX_STORED_IMAGES = 16;
const WORKER_READY_TIMEOUT_MS = 15_000;

export interface CuaReplRunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  includeImages?: boolean;
}

export interface CuaReplRunResult {
  ok: boolean;
  error?: string;
  timedOut?: boolean;
  textOutputs: string[];
  images: InspectedImage[];
  truncatedText: boolean;
  droppedImages: number;
  suppressedImages?: number;
}

export interface CuaReplRuntimeOptions {
  log?: (line: string) => void;
  maxStoredImages?: number;
}

const STRIP_FLAGS_WITH_VALUE = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-shard",
  "--test-timeout",
  "--test-global-setup",
  "--test-isolation",
  "--test-rerun-failures",
  "--watch-path",
  "--inspect-port",
]);

const STRIP_BOOLEAN_FLAGS = new Set([
  "-c",
  "--check",
  "--test",
  "--test-only",
  "--test-force-exit",
  "--test-update-snapshots",
  "--experimental-test-coverage",
  "--experimental-test-snapshots",
  "--experimental-test-module-mocks",
  "--watch",
  "--watch-preserve-output",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
]);

/**
 * Removes test runner, eval, watch, and debugger flags from `process.execArgv`
 * while preserving TypeScript loader flags (`--import`, `--require`, `--loader`).
 */
export function sanitizeExecArgvForTsWorker(execArgv: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i]!;
    if (STRIP_BOOLEAN_FLAGS.has(arg)) continue;
    if (STRIP_FLAGS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flagName = arg.slice(0, eqIdx);
      if (
        STRIP_FLAGS_WITH_VALUE.has(flagName) ||
        STRIP_BOOLEAN_FLAGS.has(flagName) ||
        flagName.startsWith("--test") ||
        flagName.startsWith("--experimental-test") ||
        flagName.startsWith("--watch") ||
        flagName.startsWith("--inspect")
      ) {
        continue;
      }
    }
    if (
      arg.startsWith("--test") ||
      arg.startsWith("--experimental-test") ||
      arg.startsWith("--watch") ||
      arg.startsWith("--inspect")
    ) {
      continue;
    }
    result.push(arg);
  }
  return result;
}

function resolveWorkerLaunch(): { workerPath: string; execArgv: string[] } {
  if (import.meta.url.endsWith(".ts")) {
    return {
      workerPath: fileURLToPath(new URL("./replWorker.ts", import.meta.url)),
      execArgv: sanitizeExecArgvForTsWorker(process.execArgv),
    };
  }
  return {
    workerPath: fileURLToPath(new URL("./replWorker.js", import.meta.url)),
    execArgv: [],
  };
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_REPL_TIMEOUT_MS;
  }
  return Math.min(MAX_REPL_TIMEOUT_MS, Math.max(MIN_REPL_TIMEOUT_MS, Math.floor(timeoutMs)));
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.length > 0
        ? reason
        : "CUA REPL execution aborted";
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isRawProgramImage(value: unknown): value is CuaProgramImage & { data: string } {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.__cuaImage === true && typeof candidate.data === "string";
}

interface ActiveEval {
  id: string;
  includeImages: boolean;
  callAbort: AbortController;
  settleResolve: (result: CuaReplRunResult) => void;
  settleReject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Manages one persistent TypeScript REPL child process (`replWorker`) per
 * session, proxying `cua` RPC requests through the parent `CuaRpcDispatcher`.
 */
export class CuaReplRuntime {
  private worker: ChildProcess | null = null;
  private workerReady: Promise<ChildProcess> | null = null;
  private activeEval: ActiveEval | null = null;
  private disposed = false;
  private evalCounter = 0;
  private imageCounter = 0;
  private readonly imageStore = new Map<string, string>();
  private readonly maxStoredImages: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly dispatcher: CuaRpcDispatcher,
    private readonly options?: CuaReplRuntimeOptions,
  ) {
    const maxImages = options?.maxStoredImages;
    this.maxStoredImages =
      typeof maxImages === "number" && Number.isFinite(maxImages) && maxImages >= 1
        ? Math.floor(maxImages)
        : MAX_STORED_IMAGES;
  }

  runCode(code: string, options?: CuaReplRunOptions): Promise<CuaReplRunResult> {
    if (this.disposed) {
      return Promise.reject(new CuaError("ABORTED", "CUA REPL runtime has been disposed"));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(createAbortError(options.signal));
    }

    const execute = (): Promise<CuaReplRunResult> => this.runCodeSerialized(code, options);
    const next = this.queue.then(execute, execute);
    // Keep the queue alive even if an individual call rejects.
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async reset(): Promise<void> {
    this.imageStore.clear();
    const active = this.activeEval;
    if (active) {
      this.activeEval = null;
      active.cleanup();
      active.callAbort.abort(new Error("CUA REPL reset"));
      active.settleResolve({
        ok: false,
        error: "CUA REPL was reset while code was running.",
        textOutputs: [],
        images: [],
        truncatedText: false,
        droppedImages: 0,
      });
    }
    await this.terminateWorker();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.imageStore.clear();
    const active = this.activeEval;
    if (active) {
      this.activeEval = null;
      active.cleanup();
      active.callAbort.abort(new Error("CUA REPL disposed"));
      active.settleReject(new CuaError("ABORTED", "CUA REPL runtime disposed"));
    }
    await this.terminateWorker();
  }

  private async runCodeSerialized(
    code: string,
    options?: CuaReplRunOptions,
  ): Promise<CuaReplRunResult> {
    if (this.disposed) {
      throw new CuaError("ABORTED", "CUA REPL runtime has been disposed");
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const timeoutMs = clampTimeoutMs(options?.timeoutMs);
    const child = await this.ensureWorker(signal);

    if (this.disposed) {
      throw new CuaError("ABORTED", "CUA REPL runtime has been disposed");
    }
    if (signal?.aborted) {
      await this.terminateWorker();
      throw createAbortError(signal);
    }

    const evalId = `eval-${++this.evalCounter}`;
    const callAbort = new AbortController();

    return new Promise<CuaReplRunResult>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.activeEval?.id === evalId) {
          this.activeEval = null;
        }
        callAbort.abort(signal?.reason);
        void this.terminateWorker().finally(() => {
          reject(createAbortError(signal));
        });
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.activeEval?.id === evalId) {
          this.activeEval = null;
        }
        callAbort.abort(new Error(`Execution timed out after ${timeoutMs}ms`));
        void this.terminateWorker().finally(() => {
          resolve({
            ok: false,
            timedOut: true,
            error: `Execution timed out after ${timeoutMs}ms (REPL worker was terminated and variables were reset).`,
            textOutputs: [],
            images: [],
            truncatedText: false,
            droppedImages: 0,
          });
        });
      }, timeoutMs);
      timer.unref();

      signal?.addEventListener("abort", onAbort, { once: true });

      this.activeEval = {
        id: evalId,
        includeImages: options?.includeImages !== false,
        callAbort,
        settleResolve: (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        settleReject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
        cleanup,
      };

      const msg: ParentToWorkerMessage = { type: "eval", id: evalId, code };
      try {
        if (!child.connected) {
          throw new Error("REPL worker IPC channel is closed");
        }
        child.send(msg);
      } catch (err) {
        if (this.activeEval?.id === evalId) {
          this.activeEval = null;
        }
        settled = true;
        cleanup();
        callAbort.abort();
        void this.terminateWorker().finally(() => {
          resolve({
            ok: false,
            error: `Failed to send code to REPL worker: ${err instanceof Error ? err.message : String(err)}`,
            textOutputs: [],
            images: [],
            truncatedText: false,
            droppedImages: 0,
          });
        });
      }
    });
  }

  private ensureWorker(signal?: AbortSignal): Promise<ChildProcess> {
    if (this.worker && this.worker.connected && this.workerReady) {
      return this.workerReady;
    }

    const { workerPath, execArgv } = resolveWorkerLaunch();
    const child = fork(workerPath, [], {
      execArgv,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.worker = child;

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (!text || text.includes("ExperimentalWarning: stripTypeScriptTypes")) return;
      this.options?.log?.(`[cua-repl-worker:stderr] ${text}`);
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      this.options?.log?.(`[cua-repl-worker:stdout] ${text}`);
    });

    const readyPromise = new Promise<ChildProcess>((resolve, reject) => {
      let ready = false;
      const readyTimer = setTimeout(() => {
        if (ready) return;
        ready = true;
        cleanupReady();
        void this.terminateWorker(child);
        reject(new Error(`REPL worker did not become ready within ${WORKER_READY_TIMEOUT_MS}ms`));
      }, WORKER_READY_TIMEOUT_MS);
      readyTimer.unref();

      const onAbort = () => {
        if (ready) return;
        ready = true;
        cleanupReady();
        void this.terminateWorker(child);
        reject(createAbortError(signal));
      };

      const cleanupReady = () => {
        clearTimeout(readyTimer);
        signal?.removeEventListener("abort", onAbort);
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      child.on("message", (raw: unknown) => {
        const msg = raw as WorkerToParentMessage;
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "ready") {
          if (!ready) {
            ready = true;
            cleanupReady();
            resolve(child);
          }
          return;
        }

        if (msg.type === "rpc") {
          void this.handleWorkerRpc(child, msg);
          return;
        }

        if (msg.type === "eval_done") {
          const active = this.activeEval;
          if (!active || active.id !== msg.id) return;
          this.activeEval = null;
          const { textOutputs, images, suppressedImages } = this.hydrateEvalImages(
            msg.images,
            active.includeImages,
            msg.textOutputs,
          );
          if (msg.ok) {
            active.settleResolve({
              ok: true,
              textOutputs,
              images,
              truncatedText: msg.truncatedText,
              droppedImages: msg.droppedImages,
              ...(suppressedImages !== undefined ? { suppressedImages } : {}),
            });
          } else {
            active.settleResolve({
              ok: false,
              error: msg.error,
              textOutputs,
              images,
              truncatedText: msg.truncatedText,
              droppedImages: msg.droppedImages,
              ...(suppressedImages !== undefined ? { suppressedImages } : {}),
            });
          }
        }
      });

      child.on("error", (err) => {
        if (!ready) {
          ready = true;
          cleanupReady();
          if (this.worker === child) {
            this.worker = null;
            this.workerReady = null;
          }
          reject(err);
        }
      });

      child.on("exit", (code, exitSignal) => {
        if (this.worker === child) {
          this.worker = null;
          this.workerReady = null;
        }
        if (!ready) {
          ready = true;
          cleanupReady();
          reject(
            new Error(
              `REPL worker exited before becoming ready (code=${code ?? "null"}, signal=${exitSignal ?? "null"})`,
            ),
          );
          return;
        }
        const active = this.activeEval;
        if (active) {
          this.activeEval = null;
          active.callAbort.abort(new Error("REPL worker exited unexpectedly"));
          active.settleResolve({
            ok: false,
            error: `REPL worker exited unexpectedly (code=${code ?? "null"}, signal=${exitSignal ?? "null"}). State was reset.`,
            textOutputs: [],
            images: [],
            truncatedText: false,
            droppedImages: 0,
          });
        }
      });
    });

    this.workerReady = readyPromise;
    return readyPromise;
  }

  private safeSend(child: ChildProcess, msg: ParentToWorkerMessage): void {
    if (this.worker !== child || !child.connected) return;
    try {
      child.send(msg, (err) => {
        if (err) {
          this.options?.log?.(`[cua-repl] IPC send failed: ${err.message}`);
        }
      });
    } catch (err) {
      this.options?.log?.(
        `[cua-repl] IPC send failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private storeImage(data: string): string {
    const ref = `img-${++this.imageCounter}`;
    this.imageStore.set(ref, data);
    while (this.imageStore.size > this.maxStoredImages) {
      const oldestKey = this.imageStore.keys().next().value;
      if (oldestKey === undefined) break;
      this.imageStore.delete(oldestKey);
    }
    return ref;
  }

  private dehydrateImage(img: CuaProgramImage & { data: string }): CuaProgramImage {
    const imageRef = this.storeImage(img.data);
    return {
      __cuaImage: true,
      mimeType: "image/png",
      width: img.width,
      height: img.height,
      imageRef,
      ...(img.filePath ? { filePath: img.filePath } : {}),
      ...(img.captureId ? { captureId: img.captureId } : {}),
      ...(img.windowId ? { windowId: img.windowId } : {}),
    };
  }

  private dehydrateRpcValue(value: unknown): unknown {
    if (isRawProgramImage(value)) {
      return this.dehydrateImage(value);
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const proto = Object.getPrototypeOf(value);
      if (proto === Object.prototype || proto === null) {
        const record = value as Record<string, unknown>;
        if (isRawProgramImage(record.screenshot)) {
          return {
            ...record,
            screenshot: this.dehydrateImage(record.screenshot),
          };
        }
      }
    }
    return value;
  }

  private hydrateEvalImages(
    workerImages: WorkerInspectedImage[],
    includeImages: boolean,
    rawTextOutputs: string[],
  ): {
    textOutputs: string[];
    images: InspectedImage[];
    suppressedImages?: number;
  } {
    if (!includeImages) {
      return {
        textOutputs: rawTextOutputs,
        images: [],
        suppressedImages: workerImages.length,
      };
    }

    const textOutputs = [...rawTextOutputs];
    const images: InspectedImage[] = [];
    for (const img of workerImages) {
      const data = img.imageRef ? this.imageStore.get(img.imageRef) : img.data;
      if (typeof data === "string" && data.length > 0) {
        images.push({
          mimeType: "image/png",
          data,
          width: img.width,
          height: img.height,
          ...(img.label ? { label: img.label } : {}),
        });
      } else if (img.imageRef) {
        textOutputs.push(
          "[Notice] Screenshot reference expired from cache; call win.getScreenshot() again.",
        );
      }
    }
    return { textOutputs, images };
  }

  private async handleWorkerRpc(
    child: ChildProcess,
    msg: Extract<WorkerToParentMessage, { type: "rpc" }>,
  ): Promise<void> {
    const active = this.activeEval;
    if (!active) {
      this.safeSend(child, {
        type: "rpc_result",
        id: msg.id,
        ok: false,
        code: "ABORTED",
        message: "CUA RPC rejected: no active cua_run_code execution.",
      });
      return;
    }

    const signal = active.callAbort.signal;
    try {
      const value = await this.dispatcher.dispatch(msg.method, msg.params, signal);
      this.safeSend(child, {
        type: "rpc_result",
        id: msg.id,
        ok: true,
        value: this.dehydrateRpcValue(value),
      });
    } catch (err) {
      const code =
        err instanceof CuaError
          ? err.code
          : typeof (err as { code?: unknown } | null)?.code === "string"
            ? ((err as { code: string }).code)
            : undefined;
      const message = err instanceof Error ? err.message : String(err);
      this.safeSend(child, {
        type: "rpc_result",
        id: msg.id,
        ok: false,
        ...(code ? { code } : {}),
        message,
      });
    }
  }

  private async terminateWorker(target?: ChildProcess): Promise<void> {
    const child = target ?? this.worker;
    if (!child) return;
    if (this.worker === child) {
      this.worker = null;
      this.workerReady = null;
    }
    if (child.exitCode !== null || child.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have already exited.
        }
        finish();
      }, 2_000);
      killTimer.unref();

      child.once("exit", finish);
      try {
        child.kill();
      } catch {
        finish();
      }
    });
  }
}
