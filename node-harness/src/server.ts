import { ProviderAccounts } from "./providerAccounts.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { loadConfig, type HarnessConfig } from "./config.js";
import { HostClient, type DesktopContextSnapshot, type ScreenshotRef } from "./hostClient.js";
import { InvocationStore, type InvocationRecord } from "./invocations.js";
import {
  abortError,
  createLiveSession,
  prepareFirstPrompt,
  promptFirst,
  promptFollowup,
  type AgentRunOptions,
  type LiveAgentSession,
} from "./agent/agentRunner.js";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createModelCatalogContext, listAvailableModels } from "./agent/modelCatalog.js";
import { AgentModelSettings, type ModelSelection } from "./agent/modelSettings.js";
import { ComputerUseSettings, validateComputerUseConfig, type ComputerUseConfig } from "./agent/computerUseSettings.js";
import { AgentResourceSettings, TRUST_WARNING } from "./agent/resourceSettings.js";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { REALTIME_VOICE_CONFIG } from "./realtime-voice/config.js";
import { hasOpenaiCodexAuth, resolveOpenaiCodexAuth } from "./realtime-voice/auth.js";
import { RealtimeVoiceSettingsStore } from "./realtime-voice/settings.js";
import { RealtimeVoiceCoordinator } from "./realtime-voice/coordinator.js";
import { RealtimeVoiceService } from "./realtime-voice/service.js";
import { RealtimeVoiceEventLogger, resolveRealtimeVoiceEventLogPath } from "./realtime-voice/eventLog.js";
import {
  RealtimeVoiceValidationError,
  validateCallRequest,
  validateDelegationRequest,
  validateProviderEventLogRequest,
  validateStopRequest,
} from "./realtime-voice/validation.js";

/**
 * Node agent harness HTTP surface per shared/protocol/protocol.md:
 * - GET  /health
 * - POST /invoke            (202, async processing)
 * - GET  /invocations/{id}  (execution status)
 *
 * Bound to loopback only. All non-health routes require X-Harness-Token.
 */

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface InvokeBody {
  invocationId?: unknown;
  contextId?: unknown;
  prompt?: unknown;
  invokedAt?: unknown;
  retainSession?: unknown;
  includeScreenshot?: unknown;
}

export interface HarnessServerOptions {
  onInvocation?: (record: InvocationRecord) => Promise<void>;
  /** Fixture injection; production always creates the isolated SDK session. */
  createSession?: (options: AgentRunOptions) => Promise<LiveAgentSession>;
  modelSettings?: AgentModelSettings;
  computerUseSettings?: ComputerUseSettings;
  resourceSettings?: AgentResourceSettings;
  realtimeVoiceSettings?: RealtimeVoiceSettingsStore;
  realtimeVoiceCoordinator?: RealtimeVoiceCoordinator;
  realtimeVoiceService?: RealtimeVoiceService;
  realtimeVoiceEventLogger?: RealtimeVoiceEventLogger | null;
  realtimeVoiceFetch?: typeof fetch;
  realtimeVoiceDelegationTimeoutMs?: number;
  modelRuntimeFactory?: (trustedResources: boolean) => Promise<ModelRuntime>;
  /** Deterministic expiry clock for fixture tests. */
  now?: () => number;
}

/** Bookkeeping for one in-flight invocation (A.3: cancel + timeout). */
interface RunningInvocation {
  controller: AbortController;
  timedOut: boolean;
  timer?: NodeJS.Timeout;
}

interface VoiceThreadContext {
  contextId: string;
  snapshot: DesktopContextSnapshot & { screenshot?: ScreenshotRef | null };
  includeScreenshot: boolean;
  firstDelegationSubmitted: boolean;
  firstPromptPending?: Promise<void>;
}

interface ThreadEntry {
  live?: LiveAgentSession;
  livePromise?: Promise<LiveAgentSession>;
  voiceBootController?: AbortController;
  expires: number;
  readOnly?: boolean;
  computerUseConfig?: ComputerUseConfig;
  voiceContext?: VoiceThreadContext;
}

type RealtimeVoiceSseEvent =
  | { type: "activity"; activity: string | null }
  | { type: "done"; text: string }
  | { type: "error"; message: string };

const MAX_THREADS = 20;
const THREAD_TTL_MS = 30 * 60_000;

export class HarnessServer {
  private readonly accounts = new ProviderAccounts();
  private readonly threads = new Map<string, ThreadEntry>();
  private stopping = false;
  readonly invocations = new InvocationStore();
  private readonly running = new Map<string, RunningInvocation>();
  private readonly server: Server;
  /** Settings-page model choice applied to every new invocation. */
  private readonly modelSettings: AgentModelSettings;
  private readonly computerUseSettings: ComputerUseSettings;
  private readonly resourceSettings: AgentResourceSettings;
  private readonly realtimeVoiceSettings: RealtimeVoiceSettingsStore;
  private readonly realtimeVoiceCoordinator: RealtimeVoiceCoordinator;
  private readonly realtimeVoiceService: RealtimeVoiceService;
  private readonly realtimeVoiceEventLogger?: RealtimeVoiceEventLogger;
  private readonly callAbortControllers = new Map<string, AbortController>();

  constructor(
    private readonly config: HarnessConfig = loadConfig(),
    private readonly options: HarnessServerOptions & { hostClient?: HostClient } = {},
  ) {
    this.modelSettings = options.modelSettings ?? new AgentModelSettings();
    this.computerUseSettings = options.computerUseSettings ?? new ComputerUseSettings();
    this.resourceSettings = options.resourceSettings ?? new AgentResourceSettings();
    this.realtimeVoiceSettings = options.realtimeVoiceSettings ?? new RealtimeVoiceSettingsStore();
    this.realtimeVoiceCoordinator = options.realtimeVoiceCoordinator ?? new RealtimeVoiceCoordinator({
      now: options.now,
      onExpire: (record) => {
        this.abortCall(record.callId, "Realtime voice call expired.");
        if (record.ownedThread) void this.closeThread(record.invocationId);
      },
    });
    this.realtimeVoiceService = options.realtimeVoiceService ?? new RealtimeVoiceService({
      coordinator: this.realtimeVoiceCoordinator,
      getAuth: () => this.withModelRuntime((runtime) => resolveOpenaiCodexAuth(runtime)),
      getSettings: () => this.realtimeVoiceSettings.get(),
      getSessionMessages: (invocationId) => this.threads.get(invocationId)?.live?.getMessages() ?? [],
      fetchImpl: options.realtimeVoiceFetch,
    });
    if (options.realtimeVoiceEventLogger === null) {
      this.realtimeVoiceEventLogger = undefined;
    } else if (options.realtimeVoiceEventLogger !== undefined) {
      this.realtimeVoiceEventLogger = options.realtimeVoiceEventLogger;
    } else {
      const logPath = resolveRealtimeVoiceEventLogPath();
      this.realtimeVoiceEventLogger = logPath ? new RealtimeVoiceEventLogger(logPath) : undefined;
    }
    this.realtimeVoiceCoordinator.startPruning();
    this.options.hostClient ??= new HostClient(config);
    this.server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5000 }, (request, response) => {
      void this.handle(request, response);
    });
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      // Loopback only; never bind 0.0.0.0 (protocol.md).
      this.server.listen(this.config.port, "127.0.0.1", () => {
        resolve((this.server.address() as { port: number }).port);
      });
    });
  }

  async close(): Promise<void> {
    this.stopping = true;
    this.accounts.close();
    this.realtimeVoiceCoordinator.stopPruning();
    for (const callId of [...this.callAbortControllers.keys()]) {
      this.abortCall(callId, "Server shutting down.");
    }
    this.realtimeVoiceCoordinator.clear();
    for (const id of [...this.threads.keys()]) void this.closeThread(id);
    for (const entry of this.running.values()) {
      entry.controller.abort();
      if (entry.timer) clearTimeout(entry.timer);
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
      this.server.closeAllConnections();
    });
    await this.realtimeVoiceEventLogger?.flush().catch(() => undefined);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const route = `${request.method} ${url.pathname}`;

      if (route === "GET /health") {
        return this.json(response, 200, {
          service: "node-harness",
          version: "0.1.0",
          uptimeSeconds: Math.round(process.uptime()),
          // Non-secret spawn identity prevents readiness attaching to a different listener.
          sessionId: process.env.PI_OS_SESSION_ID,
        });
      }

      if (!this.authorized(request)) {
        return this.json(response, 401, {
          error: { code: "unauthorized", message: "Missing or wrong X-Harness-Token" },
        });
      }

      if (route === "POST /accounts") {
        response.setHeader("Cache-Control", "no-store");
        if (!this.config.hostToken || this.stopping) return this.json(response, 403, { state: "disabled" });
        const command = await this.readJson(request).catch(() => null);
        if (!command) return this.json(response, 400, { state: "invalid" });
        return this.json(response, 200, await this.accounts.handle(command));
      }

      if (route === "POST /invoke") {
        await this.handleInvoke(request, response);
        return;
      }

      if (route === "GET /models") {
        // Catalog for the host settings page; 500s flow through handle().
        return this.json(response, 200, {
          models: await this.withModelRuntime(runtime => listAvailableModels(runtime)),
          current: this.modelSettings.get(),
        });
      }

      if (route === "GET /settings/resources") {
        return this.json(response, 200, { current: this.resourceSettings.get(), warning: TRUST_WARNING });
      }
      if (route === "POST /settings/resources") {
        const body = await this.readJson(request) as { mode?: unknown; acknowledgeUnpinnedAccess?: unknown } | null;
        if (!body || !["isolated", "trustedGlobal"].includes(body.mode as string)
          || (body.mode === "trustedGlobal" && body.acknowledgeUnpinnedAccess !== true)) {
          return this.json(response, 400, { error: { code: "invalid_arguments", message: "mode and explicit trust acknowledgement are required" } });
        }
        if (body.mode === "trustedGlobal" && (this.config.readOnly || !(await this.hostAllowsInput()))) {
          return this.json(response, 409, { error: { code: "control_disabled", message: "Trusted compatibility requires the signed native host's computer-control permissions first" } });
        }
        const current = this.resourceSettings.set(body.mode as "isolated" | "trustedGlobal", body.acknowledgeUnpinnedAccess === true);
        return this.json(response, 200, { current });
      }

      if (route === "POST /settings/model") {
        await this.handleSetModel(request, response);
        return;
      }

      if (route === "GET /settings/computer-use") {
        return this.json(response, 200, { current: this.computerUseSettings.get() });
      }
      if (route === "POST /settings/computer-use") {
        const body = await this.readJson(request);
        const validated = validateComputerUseConfig(body);
        if (!validated.ok) {
          return this.json(response, 400, { error: { code: "invalid_arguments", message: validated.error } });
        }
        const previous = this.computerUseSettings.set(validated.value);
        console.log(
          `[settings] computer-use switched: ${previous.backend}/${previous.scope} -> ${validated.value.backend}/${validated.value.scope}` +
          ` consent=${validated.value.consentMode} systemInput=${validated.value.allowSystemInput} inputGap=${validated.value.inputGapEnabled}`,
        );
        return this.json(response, 200, { current: this.computerUseSettings.get() });
      }

      if (route === "GET /settings/realtime-voice") {
        let authConfigured = false;
        try {
          authConfigured = await this.withModelRuntime((runtime) => hasOpenaiCodexAuth(runtime));
        } catch {
          authConfigured = false;
        }
        return this.json(response, 200, {
          current: this.realtimeVoiceSettings.toPayload(),
          authConfigured,
        });
      }
      if (route === "POST /settings/realtime-voice") {
        try {
          const body = await this.readJson(request);
          const updated = this.realtimeVoiceSettings.update(body);
          console.log(`[settings] realtime-voice updated: voice=${updated.voice} hotkeyEnabled=${updated.hotkeyEnabled}`);
          return this.json(response, 200, { current: this.realtimeVoiceSettings.toPayload() });
        } catch (error) {
          return this.json(response, this.voiceHttpStatus(error), this.voiceErrorPayload(error));
        }
      }
      if (route === "POST /settings/realtime-voice/reset") {
        const reset = this.realtimeVoiceSettings.reset();
        console.log(`[settings] realtime-voice reset: voice=${reset.voice} hotkeyEnabled=${reset.hotkeyEnabled}`);
        return this.json(response, 200, { current: this.realtimeVoiceSettings.toPayload() });
      }

      if (route === "POST /realtime-voice/calls") {
        await this.handleRealtimeVoiceCreateCall(request, response);
        return;
      }
      if (route === "POST /realtime-voice/delegations") {
        await this.handleRealtimeVoiceDelegation(request, response);
        return;
      }
      if (route === "POST /realtime-voice/provider-events") {
        await this.handleRealtimeVoiceProviderEvent(request, response);
        return;
      }
      if (route === "POST /realtime-voice/stop") {
        await this.handleRealtimeVoiceStop(request, response);
        return;
      }

      const invocationMatch = /^\/invocations\/([\w-]+)$/.exec(url.pathname);
      if (request.method === "GET" && invocationMatch) {
        const record = this.invocations.get(invocationMatch[1] as string);
        if (!record) {
          return this.json(response, 404, {
            error: { code: "not_found", message: `Unknown invocation '${invocationMatch[1]}'` },
          });
        }
        return this.json(response, 200, record);
      }

      const cancelMatch = /^\/invocations\/([\w-]+)\/cancel$/.exec(url.pathname);
      if (request.method === "POST" && cancelMatch) {
        return this.handleCancel(cancelMatch[1] as string, response);
      }

      const followupMatch = /^\/invocations\/([\w-]+)\/followup$/.exec(url.pathname);
      if (request.method === "POST" && followupMatch) {
        return await this.handleFollowup(followupMatch[1]!, request, response);
      }
      const closeMatch = /^\/invocations\/([\w-]+)\/close$/.exec(url.pathname);
      if (request.method === "POST" && closeMatch) {
        const id = closeMatch[1]!;
        this.running.get(id)?.controller.abort();
        await this.closeThread(id);
        return this.json(response, 200, { closed: true, invocationId: id });
      }
      this.json(response, 404, { error: { code: "not_found", message: `No route: ${route}` } });
    } catch (error) {
      const status = error instanceof RequestError ? error.status : error instanceof SyntaxError ? 400 : 500;
      this.json(response, status, {
        error: { code: status < 500 ? "invalid_arguments" : "internal_error", message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  private async handleInvoke(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = (await this.readJson(request)) as InvokeBody | null;
    if (!body || typeof body !== "object") {
      return void this.json(response, 400, {
        error: { code: "invalid_arguments", message: "Body must be a JSON object" },
      });
    }

    const { contextId, prompt } = body;
    if (typeof contextId !== "string" || typeof prompt !== "string" || !prompt.trim() || prompt.length > 20_000
      || (body.retainSession !== undefined && typeof body.retainSession !== "boolean")
      || (body.includeScreenshot !== undefined && typeof body.includeScreenshot !== "boolean")) {
      return void this.json(response, 400, {
        error: { code: "invalid_arguments", message: "contextId (string) and prompt (non-empty string) are required" },
      });
    }

    if (body.invocationId !== undefined && (typeof body.invocationId !== "string"
      || !/^[\w-]{1,128}$/.test(body.invocationId))) {
      return this.json(response, 400, { error: { code: "invalid_arguments", message: "Invalid invocationId" } });
    }
    if (typeof body.invocationId === "string" && this.invocations.get(body.invocationId)) {
      return this.json(response, 409, { error: { code: "duplicate_invocation", message: "Invocation already exists; it was not re-executed" } });
    }

    this.expireThreads();
    if (body.retainSession === true && this.threads.size >= MAX_THREADS) {
      return this.json(response, 409, { error: { code: "thread_limit", message: "Close an existing reader before starting another thread" } });
    }
    const record = this.invocations.create(
      contextId,
      prompt,
      typeof body.invokedAt === "string" ? body.invokedAt : new Date().toISOString(),
      typeof body.invocationId === "string" ? body.invocationId : undefined,
      body.includeScreenshot !== false,
    );

    if (body.retainSession === true) this.threads.set(record.invocationId, { expires: (this.options.now?.() ?? Date.now()) + THREAD_TTL_MS });
    console.log(`[invoke] id=${record.invocationId}`);
    console.log(`[invoke] invokedAt=${record.invokedAt}`);

    this.json(response, 202, { accepted: true, invocationId: record.invocationId });

    // Async processing after the 202 is out.
    void this.processInvocation(record);
  }

  /** POST /settings/model — validate + store the settings-page model choice.
   *  Validation uses the live pi catalog so unauthenticated/unknown models are
   *  rejected here instead of failing an invocation later. */
  private async handleSetModel(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = (await this.readJson(request)) as Partial<ModelSelection> | null;
    const { provider, modelId, thinkingLevel } = body ?? {};
    if (typeof provider !== "string" || typeof modelId !== "string"
      || typeof thinkingLevel !== "string" || !provider || !modelId || !thinkingLevel) {
      return void this.json(response, 400, {
        error: { code: "invalid_arguments", message: "provider, modelId and thinkingLevel (non-empty strings) are required" },
      });
    }

    const available = await this.withModelRuntime(runtime => runtime.getAvailable());
    const model = available.find(model => model.provider === provider && model.id === modelId);
    if (!model) {
      return void this.json(response, 400, {
        error: { code: "invalid_arguments", message: `model ${provider}/${modelId} is not available in the pi catalog` },
      });
    }
    const selection = { provider, modelId, thinkingLevel };
    const supported = getSupportedThinkingLevels(model) as string[];
    if (!supported.includes(thinkingLevel)) {
      return void this.json(response, 400, {
        error: {
          code: "invalid_arguments",
          message: `model ${provider}/${modelId} supports effort levels [${supported.join(", ")}], got '${thinkingLevel}'`,
        },
      });
    }

    const previous = this.modelSettings.set(selection);
    const describe = (s: ModelSelection | null) =>
      s ? `${s.provider}/${s.modelId} effort=${s.thinkingLevel}` : "pi automatic default";
    console.log(`[settings] model switched: ${describe(previous)} -> ${describe(selection)}`);

    return this.json(response, 200, { current: selection });
  }

  private async hostAllowsInput(signal?: AbortSignal): Promise<boolean> {
    const tools = await this.options.hostClient!.getToolNames(signal);
    return ["window.focus", "input.click", "input.typeText", "input.pressKey", "input.keyChord", "input.scroll"].every(name => tools.includes(name));
  }
  private async withModelRuntime<T>(use: (runtime: ModelRuntime) => Promise<T>): Promise<T> {
    const trusted = this.resourceSettings.get().mode === "trustedGlobal" && !this.config.readOnly && await this.hostAllowsInput();
    if (this.options.modelRuntimeFactory) return use(await this.options.modelRuntimeFactory(trusted));
    const context = await createModelCatalogContext(trusted);
    try { return await use(context.runtime); } finally { context.dispose(); }
  }

  /** POST /invocations/{id}/cancel — request cancellation of a running invocation. */
  private handleCancel(id: string, response: ServerResponse): void {
    if (!this.invocations.get(id)) {
      return this.json(response, 404, {
        error: { code: "not_found", message: `Unknown invocation '${id}'` },
      });
    }

    const entry = this.running.get(id);
    if (!entry || entry.controller.signal.aborted) {
      return this.json(response, 409, {
        error: { code: "not_running", message: `Invocation '${id}' is not running` },
      });
    }

    console.log(`[invoke] cancel requested id=${id}`);
    entry.controller.abort();
    this.json(response, 202, { accepted: true, invocationId: id });
  }

  private async closeThread(id: string): Promise<void> {
    const revokedCalls = this.realtimeVoiceCoordinator.revokeAllForThread(id);
    for (const revoked of revokedCalls) {
      this.abortCall(revoked.callId, "Realtime voice thread was closed.");
    }
    const thread = this.threads.get(id);
    this.threads.delete(id); // Revoke before awaiting cleanup; startup cannot resurrect it.
    thread?.voiceBootController?.abort();
    const record = this.invocations.get(id);
    if (record) record.followupAvailable = false;
    if (thread?.live) {
      await thread.live.close();
    } else if (thread?.livePromise) {
      const live = await thread.livePromise.catch(() => undefined);
      await live?.close();
    }
  }
  private expireThreads(): void {
    for (const [id, thread] of this.threads) {
      if (
        thread.expires <= (this.options.now?.() ?? Date.now())
        && !this.running.has(id)
        && !this.realtimeVoiceCoordinator.activeForThread(id)
      ) {
        void this.closeThread(id);
      }
    }
  }
  private async handleFollowup(id: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.readJson(request) as { prompt?: unknown } | null;
    if (typeof body?.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 20_000) {
      return this.json(response, 400, { error: { code: "invalid_arguments", message: "A nonempty prompt of at most 20,000 characters is required" } });
    }
    this.expireThreads();
    const record = this.invocations.get(id);
    if (!record) return this.json(response, 404, { error: { code: "not_found", message: "Unknown invocation" } });
    if (this.running.has(id) || record.state === "queued" || record.state === "running") {
      return this.json(response, 409, { error: { code: "not_idle", message: "The previous prompt is still running; follow-ups are sequential" } });
    }
    if (this.realtimeVoiceCoordinator.activeForThread(id)) {
      return this.json(response, 409, { error: { code: "not_idle", message: "Thread has an active voice call." } });
    }
    if (!this.threads.has(id)) return this.json(response, 404, { error: { code: "session_closed", message: "The thread ended or expired. Start a new task" } });
    if (!this.invocations.requeueForFollowup(id, body.prompt.trim())) return;
    record.followupAvailable = false;
    this.json(response, 202, { accepted: true, invocationId: id });
    void this.processInvocation(record, true);
  }

  private async processInvocation(record: InvocationRecord, followup = false): Promise<void> {
    // A.3: one AbortController per invocation; timeout fires it when configured.
    const entry: RunningInvocation = { controller: new AbortController(), timedOut: false };
    if (this.config.invokeTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        entry.timedOut = true;
        entry.controller.abort();
        console.warn(`[invoke] timeout (${this.config.invokeTimeoutMs}ms) id=${record.invocationId}`);
      }, this.config.invokeTimeoutMs);
      entry.timer.unref();
    }
    this.running.set(record.invocationId, entry);
    const signal = entry.controller.signal;

    try {
      this.invocations.start(record.invocationId);
      if (this.options.onInvocation) {
        await this.options.onInvocation(record);
      }
      else {
        await this.defaultProcessor(record, signal, followup);
      }
      if (signal.aborted) {
        throw abortError(signal);
      }
      record.followupAvailable = this.threads.has(record.invocationId);
      this.invocations.finish(record.invocationId, "completed");
    } catch (error) {
      const aborted = signal.aborted;
      const message = error instanceof Error ? error.message : String(error);
      const thread = this.threads.get(record.invocationId);
      if (aborted || (!followup && !thread?.live?.hasPrompted)) await this.closeThread(record.invocationId);
      record.followupAvailable = this.threads.has(record.invocationId);
      if (aborted) {
        console.warn(`[invoke] ${entry.timedOut ? "timed out" : "aborted"} id=${record.invocationId}`);
        this.invocations.addStep(record.invocationId,
          entry.timedOut ? "timeout" : "cancel", false, message);
        this.invocations.finish(record.invocationId, entry.timedOut ? "timed_out" : "aborted", message);
      } else {
        console.error(`[invoke] failed id=${record.invocationId}`);
        this.invocations.addStep(record.invocationId, "process", false, message);
        this.invocations.finish(record.invocationId, "failed", message);
      }
    } finally {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      this.running.delete(record.invocationId);
    }
  }

  /** Validate the original context before every turn; history never renews authority. */
  private async defaultProcessor(record: InvocationRecord, signal?: AbortSignal, followup = false): Promise<void> {
    const hostClient = this.options.hostClient;
    if (!hostClient) {
      throw new Error("No host client configured");
    }

    // A warm Mac child may outlive permission/settings changes. Negotiate the host's
    // actual input catalog for EACH session; never infer input authority from the OS alone.
    let readOnly = this.config.readOnly ?? false;
    if (process.platform === "darwin" && !readOnly) {
      readOnly = !(await this.hostAllowsInput(signal));
    }
    const thread = this.threads.get(record.invocationId);
    if (followup && thread?.readOnly === false && readOnly) {
      await this.closeThread(record.invocationId);
      throw new Error("control_disabled: Permissions changed. Start a new task");
    }

    const computerUseConfig = (followup ? thread?.computerUseConfig : undefined) ?? this.computerUseSettings.get();
    const isCuaRoot = process.platform === "win32" && !readOnly
      && computerUseConfig.backend === "cua-repl" && computerUseConfig.scope === "root";

    let snapshot: DesktopContextSnapshot;
    if (isCuaRoot && followup) {
      // Windows-root CUA sessions are not pinned to the initial HWND; follow-ups
      // continue even after the original window closes or focus moves.
      snapshot = {
        id: record.contextId,
        capturedAt: record.invokedAt,
        cursor: { x: 0, y: 0 },
        foregroundWindow: null,
        windowUnderCursor: null,
        targetWindow: null,
        monitors: [],
      };
    } else {
      console.log("[context] fetching pinned context from host");
      const outcome = await hostClient.getSnapshot(record.contextId, signal);

      if (!outcome.ok) {
        if (isCuaRoot) {
          console.log(`[context] advisory snapshot unavailable (${outcome.error.code}); starting from Windows desktop root`);
          this.invocations.addStep(record.invocationId, "desktop.getContext", true,
            `root fallback (${outcome.error.code})`);
          snapshot = {
            id: record.contextId,
            capturedAt: record.invokedAt,
            cursor: { x: 0, y: 0 },
            foregroundWindow: null,
            windowUnderCursor: null,
            targetWindow: null,
            monitors: [],
          };
        } else {
          // Domain outcome as data (protocol.md): e.g. target_gone / expired.
          console.warn(`[context] unavailable: ${outcome.error.code}`);
          this.invocations.addStep(record.invocationId, "desktop.getContext", false,
            `${outcome.error.code}: ${outcome.error.message}`);
          await this.closeThread(record.invocationId);
          throw new Error(`Pinned context unavailable (${outcome.error.code})`);
        }
      } else {
        snapshot = outcome.result;
        // Do not persist window contents, context capabilities, or the user's prompt in logs.
        const target = snapshot.targetWindow ?? snapshot.foregroundWindow;
        console.log(`[context] target=${target?.processName ?? "?"}`);
        this.invocations.addStep(record.invocationId, "desktop.getContext", true,
          `target=${target?.processName ?? "?"}`);
      }
    }

    if (!this.config.agentEnabled) {
      // Deterministic slice mode (default): prove the round trip without an LLM.
      await this.roundTripCapture(record, record.contextId, signal);
      this.invocations.setResponse(record.invocationId,
        "[slice] round-trip capture ok (PI_OS_AGENT=0)");
      return;
    }

    // Original model/resources/tool scope remain fixed for the entire thread.
    const runOptions: AgentRunOptions = {
      hostClient,
      contextId: record.contextId,
      prompt: record.prompt,
      includeScreenshot: record.includeScreenshot,
      snapshot: snapshot as DesktopContextSnapshot & { screenshot?: ScreenshotRef | null },
      capturesDir: this.config.capturesDir,
      readOnly,
      resourceSelection: this.resourceSettings.get(),
      computerUseConfig,
      log: (line) => console.log(line),
      modelSelection: this.modelSettings.get(),
      signal,
      onToolCall: (toolName) =>
        this.invocations.addStep(record.invocationId, `agent.${toolName}`, true),
      onActivity: (activity) => this.invocations.setActivity(record.invocationId, activity),
    };
    let live = thread?.live;
    if (!live) {
      if (followup) throw new Error("session_closed: Start a new task");
      live = await (this.options.createSession ?? createLiveSession)(runOptions);
      if (signal?.aborted || this.stopping || (thread && this.threads.get(record.invocationId) !== thread)) {
        await live.close();
        throw signal?.aborted ? abortError(signal) : new Error("session_closed: Reader closed during startup");
      }
      if (thread) {
        thread.live = live;
        thread.readOnly = readOnly;
        thread.computerUseConfig = computerUseConfig;
      }
    }
    let result;
    try { result = followup ? await promptFollowup(live, record.prompt, signal) : await promptFirst(live, runOptions); }
    finally { if (!thread) await live.close(); }
    console.log(`[agent] finished (${result.toolCalls} tool calls)`);
    this.invocations.setResponse(record.invocationId, result.responseText);
    this.invocations.addStep(record.invocationId, "agent.run", true,
      `${result.toolCalls} tool calls; ${result.responseText.length} chars`);
  }

  /** Round-trip test (handoff section 23, item 9): call back into the C#
   * host for a fresh screenshot of the pinned target window. */
  private async roundTripCapture(
    record: InvocationRecord,
    contextId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const hostClient = this.options.hostClient;
    if (!hostClient) {
      throw new Error("No host client configured");
    }

    const capture = await hostClient.invokeTool<ScreenshotRef>(
      "desktop.captureWindow",
      { contextId },
      signal,
    );

    if (!capture.ok) {
      console.warn(`[roundtrip] capture failed: ${capture.error.code}`);
      this.invocations.addStep(record.invocationId, "desktop.captureWindow", false,
        `${capture.error.code}: ${capture.error.message}`);
      throw new Error(`Round-trip capture failed (${capture.error.code})`);
    }

    console.log("[roundtrip] fresh screenshot captured");
    this.invocations.addStep(record.invocationId, "desktop.captureWindow", true,
      `imageId=${capture.result.imageId}`);
  }

  // ── Realtime Voice ──────────────────────────────────────────────────────────

  private voiceHttpStatus(error: unknown): number {
    if (error instanceof RealtimeVoiceValidationError) return 400;
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "voice_invalid") return 400;
    if (code === "voice_auth") return 401;
    if (code === "voice_busy" || code === "voice_call_stale" || code === "voice_session_stale") return 409;
    return 502;
  }

  private voiceErrorPayload(error: unknown): { error: { code: string; message: string } } {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      error: {
        code: typeof code === "string" ? code : "voice_error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }

  private abortCall(callId: string, reason = "Realtime voice call was stopped."): void {
    const controller = this.callAbortControllers.get(callId);
    if (!controller) return;
    this.callAbortControllers.delete(callId);
    if (!controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
  }

  private awaitWithVoiceSignals<T>(
    promise: Promise<T>,
    disconnectSignal: AbortSignal,
    interruptSignal: AbortSignal,
  ): Promise<T> {
    if (interruptSignal.aborted) {
      const reason = interruptSignal.reason instanceof Error
        ? interruptSignal.reason
        : abortError(interruptSignal);
      return Promise.reject(reason);
    }
    if (disconnectSignal.aborted) {
      return Promise.reject(new Error("Realtime voice delegation disconnected."));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        interruptSignal.removeEventListener("abort", onInterrupt);
        disconnectSignal.removeEventListener("abort", onDisconnect);
      };
      const onInterrupt = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const reason = interruptSignal.reason instanceof Error
          ? interruptSignal.reason
          : abortError(interruptSignal);
        reject(reason);
      };
      const onDisconnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Realtime voice delegation disconnected."));
      };
      interruptSignal.addEventListener("abort", onInterrupt, { once: true });
      disconnectSignal.addEventListener("abort", onDisconnect, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  }

  private async handleRealtimeVoiceCreateCall(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let createdThreadId: string | undefined;
    let reservationToken: string | undefined;
    try {
      const payload = await this.readJson(request);
      const callReq = validateCallRequest(payload);
      reservationToken = this.realtimeVoiceCoordinator.reservePending();

      this.expireThreads();
      let threadId: string;
      let ownedThread = true;

      if (callReq.invocationId) {
        if (!this.threads.has(callReq.invocationId)) {
          const error: Error & { code?: string } = new Error("Realtime voice thread is unavailable.");
          error.code = "voice_session_stale";
          throw error;
        }
        if (this.running.has(callReq.invocationId)) {
          const error: Error & { code?: string } = new Error("Thread has an active invocation.");
          error.code = "voice_busy";
          throw error;
        }
        threadId = callReq.invocationId;
        ownedThread = false;
      } else {
        if (this.threads.size >= MAX_THREADS) {
          const error: Error & { code?: string } = new Error("Close an existing task before starting realtime voice.");
          error.code = "voice_busy";
          throw error;
        }
        const computerUseConfig = this.computerUseSettings.get();
        let readOnly = this.config.readOnly ?? false;
        if (process.platform === "darwin" && !readOnly) {
          readOnly = !(await this.hostAllowsInput());
        }
        const isCuaRoot = process.platform === "win32" && !readOnly
          && computerUseConfig.backend === "cua-repl" && computerUseConfig.scope === "root";
        const snapshot = await this.resolveVoiceSnapshot(callReq.contextId, isCuaRoot);
        threadId = `voice-${randomUUID().replaceAll("-", "")}`;
        createdThreadId = threadId;
        this.threads.set(threadId, {
          expires: (this.options.now?.() ?? Date.now()) + THREAD_TTL_MS,
          readOnly,
          computerUseConfig,
          voiceContext: {
            contextId: callReq.contextId ?? snapshot.id,
            snapshot,
            includeScreenshot: callReq.includeScreenshot,
            firstDelegationSubmitted: false,
          },
        });
      }

      const created = await this.realtimeVoiceService.createCall(threadId, callReq.sdp, ownedThread, reservationToken);
      createdThreadId = undefined;
      this.callAbortControllers.set(created.callId, new AbortController());
      const activeThread = this.threads.get(threadId);
      if (this.config.agentEnabled && activeThread?.voiceContext && !activeThread.live && !activeThread.livePromise) {
        void this.ensureVoiceLiveSession(threadId, activeThread).catch(() => undefined);
      }
      console.log(`[voice] call created id=${created.callId} thread=${created.invocationId}`);
      this.json(response, 200, { callId: created.callId, invocationId: created.invocationId, sdp: created.sdp });
    } catch (error) {
      if (createdThreadId) {
        this.threads.delete(createdThreadId);
      }
      this.json(response, this.voiceHttpStatus(error), this.voiceErrorPayload(error));
    } finally {
      if (reservationToken) {
        this.realtimeVoiceCoordinator.releasePending(reservationToken);
      }
    }
  }

  private async resolveVoiceSnapshot(
    contextId: string | undefined,
    allowRootFallback: boolean,
  ): Promise<DesktopContextSnapshot & { screenshot?: ScreenshotRef | null }> {
    const emptySnapshot = (): DesktopContextSnapshot & { screenshot?: ScreenshotRef | null } => ({
      id: contextId ?? `voice-ctx-${randomUUID().replaceAll("-", "")}`,
      capturedAt: new Date().toISOString(),
      cursor: { x: 0, y: 0 },
      foregroundWindow: null,
      windowUnderCursor: null,
      targetWindow: null,
      monitors: [],
    });

    if (!contextId || !this.options.hostClient) {
      return emptySnapshot();
    }

    const outcome = await this.options.hostClient.getSnapshot(contextId);
    if (outcome.ok) {
      return outcome.result as DesktopContextSnapshot & { screenshot?: ScreenshotRef | null };
    }
    if (allowRootFallback) {
      console.log(`[voice] advisory snapshot unavailable (${outcome.error.code}); starting from Windows desktop root`);
      return emptySnapshot();
    }
    const error: Error & { code?: string } = new Error(`Pinned desktop context unavailable (${outcome.error.code})`);
    error.code = "voice_session_stale";
    throw error;
  }

  private async ensureVoiceLiveSession(
    threadId: string,
    thread: ThreadEntry,
  ): Promise<LiveAgentSession> {
    if (thread.live) return thread.live;
    if (thread.livePromise) return thread.livePromise;

    const hostClient = this.options.hostClient;
    if (!hostClient) throw new Error("No host client configured");
    const voiceContext = thread.voiceContext;
    if (!voiceContext) throw new Error("Voice thread context is unavailable");

    thread.voiceBootController ??= new AbortController();
    if (this.stopping || this.threads.get(threadId) !== thread || thread.voiceBootController.signal.aborted) {
      throw new Error("session_closed: Voice call closed during startup");
    }

    const runOptions: AgentRunOptions = {
      hostClient,
      contextId: voiceContext.contextId,
      prompt: "",
      includeScreenshot: voiceContext.includeScreenshot,
      snapshot: voiceContext.snapshot,
      capturesDir: this.config.capturesDir,
      readOnly: thread.readOnly ?? this.config.readOnly ?? false,
      resourceSelection: this.resourceSettings.get(),
      computerUseConfig: thread.computerUseConfig ?? this.computerUseSettings.get(),
      log: (line) => console.log(line),
      modelSelection: this.modelSettings.get(),
      signal: thread.voiceBootController.signal,
    };

    const creation = (this.options.createSession ?? createLiveSession)(runOptions).then(async (live) => {
      if (this.stopping || this.threads.get(threadId) !== thread || thread.voiceBootController?.signal.aborted) {
        await live.close();
        throw new Error("session_closed: Voice call closed during startup");
      }
      thread.live = live;
      return live;
    }).finally(() => {
      if (thread.livePromise === creation) thread.livePromise = undefined;
    });

    thread.livePromise = creation;
    return creation;
  }

  private async handleRealtimeVoiceDelegation(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const payload = await this.readJson(request);
      const delegation = validateDelegationRequest(payload);
      const call = this.realtimeVoiceCoordinator.get(delegation.callId);
      if (!call || call.status !== "active") {
        const error: Error & { code?: string } = new Error("Realtime voice call is stale or stopped.");
        error.code = "voice_call_stale";
        throw error;
      }
      const thread = this.threads.get(call.invocationId);
      if (!thread) {
        const error: Error & { code?: string } = new Error("Realtime voice thread is unavailable.");
        error.code = "voice_call_stale";
        throw error;
      }
      if (
        this.realtimeVoiceCoordinator.hasSeenDelegation(delegation.callId, delegation.itemId)
        || this.realtimeVoiceCoordinator.hasActiveDelegationInput(delegation.callId, delegation.input)
      ) {
        this.realtimeVoiceEventLogger?.enqueueDelegation(delegation, "duplicate");
        const error: Error & { code?: string } = new Error("Duplicate realtime voice delegation.");
        error.code = "voice_invalid";
        throw error;
      }
      if (!this.realtimeVoiceCoordinator.acquireDelegationSlot(delegation.callId)) {
        const error: Error & { code?: string } = new Error("Realtime voice delegation queue is full.");
        error.code = "voice_busy";
        throw error;
      }

      this.realtimeVoiceCoordinator.markDelegationSeen(delegation.callId, delegation.itemId);
      this.realtimeVoiceCoordinator.markDelegationInputActive(delegation.callId, delegation.input);
      this.realtimeVoiceCoordinator.touch(delegation.callId);
      thread.expires = (this.options.now?.() ?? Date.now()) + THREAD_TTL_MS;
      this.realtimeVoiceEventLogger?.enqueueDelegation(delegation, "accepted");

      await this.runVoiceDelegationSse(response, call.invocationId, thread, delegation.callId, delegation.input);
    } catch (error) {
      if (!response.headersSent) {
        this.json(response, this.voiceHttpStatus(error), this.voiceErrorPayload(error));
      }
    }
  }

  private async runVoiceDelegationSse(
    response: ServerResponse,
    threadId: string,
    thread: ThreadEntry,
    callId: string,
    input: string,
  ): Promise<void> {
    response.setTimeout(0);
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const disconnectController = new AbortController();
    const interruptController = new AbortController();
    const delegationTimeoutMs = this.options.realtimeVoiceDelegationTimeoutMs ?? REALTIME_VOICE_CONFIG.delegationTimeoutMs;
    const timeout = setTimeout(() => {
      if (!interruptController.signal.aborted) {
        interruptController.abort(new Error("Realtime voice delegation timed out."));
      }
    }, delegationTimeoutMs);
    timeout.unref?.();

    let callController = this.callAbortControllers.get(callId);
    if (!callController) {
      callController = new AbortController();
      this.callAbortControllers.set(callId, callController);
    }
    const forwardCallAbort = () => {
      if (!interruptController.signal.aborted) {
        const reason = callController.signal.reason instanceof Error
          ? callController.signal.reason
          : new Error("Realtime voice call was stopped.");
        interruptController.abort(reason);
      }
    };
    if (callController.signal.aborted) {
      forwardCallAbort();
    } else {
      callController.signal.addEventListener("abort", forwardCallAbort, { once: true });
    }

    let finished = false;
    let closed = false;
    let releaseFirstPromptGate: (() => void) | undefined;

    const safeWrite = (chunk: string): void => {
      if (closed || finished) return;
      try {
        response.write(chunk);
      } catch {
        closed = true;
      }
    };
    const writeEvent = (payload: RealtimeVoiceSseEvent): void => {
      safeWrite(`data: ${JSON.stringify(payload)}\n\n`);
    };

    response.on("close", () => {
      closed = true;
      if (!disconnectController.signal.aborted) {
        disconnectController.abort();
      }
    });

    try {
      if (!this.config.agentEnabled) {
        writeEvent({ type: "done", text: "[slice] realtime voice delegation ok (PI_OS_AGENT=0)" });
        return;
      }

      const emitActivity = (activity: string | undefined) => {
        writeEvent({ type: "activity", activity: activity ?? null });
      };
      const live = await this.awaitWithVoiceSignals(
        this.ensureVoiceLiveSession(threadId, thread),
        disconnectController.signal,
        interruptController.signal,
      );

      let firstOptions: {
        preparedInput?: string;
        image?: Awaited<ReturnType<typeof prepareFirstPrompt>>["image"];
        onPrimaryRunStart?: () => void;
      } | undefined;
      const vc = thread.voiceContext;
      if (vc) {
        while (!vc.firstDelegationSubmitted) {
          if (vc.firstPromptPending) {
            await this.awaitWithVoiceSignals(
              vc.firstPromptPending,
              disconnectController.signal,
              interruptController.signal,
            );
            continue;
          }
          let resolveGate!: () => void;
          const pending = new Promise<void>((resolve) => {
            resolveGate = resolve;
          });
          vc.firstPromptPending = pending;
          releaseFirstPromptGate = () => {
            if (vc.firstPromptPending === pending) {
              vc.firstPromptPending = undefined;
            }
            resolveGate();
          };

          const hostClient = this.options.hostClient!;
          const prepared = await this.awaitWithVoiceSignals(
            prepareFirstPrompt(live, {
              hostClient,
              contextId: vc.contextId,
              prompt: input,
              includeScreenshot: vc.includeScreenshot,
              snapshot: vc.snapshot,
              capturesDir: this.config.capturesDir,
              readOnly: thread.readOnly ?? this.config.readOnly ?? false,
              resourceSelection: this.resourceSettings.get(),
              computerUseConfig: thread.computerUseConfig ?? this.computerUseSettings.get(),
              log: (line) => console.log(line),
              modelSelection: this.modelSettings.get(),
              signal: thread.voiceBootController?.signal ?? interruptController.signal,
            }),
            disconnectController.signal,
            interruptController.signal,
          );
          const release = releaseFirstPromptGate;
          firstOptions = {
            preparedInput: prepared.userMessage,
            image: prepared.image,
            onPrimaryRunStart: () => {
              vc.firstDelegationSubmitted = true;
              release();
            },
          };
          break;
        }
      }

      const text = await live.runVoiceDelegation(
        input,
        { onActivity: emitActivity },
        disconnectController.signal,
        {
          ...firstOptions,
          interruptSignal: interruptController.signal,
        },
      );
      this.realtimeVoiceCoordinator.touch(callId);
      writeEvent({ type: "done", text });
    } catch (error) {
      if (!closed && (!disconnectController.signal.aborted || interruptController.signal.aborted)) {
        writeEvent({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      finished = true;
      clearTimeout(timeout);
      callController.signal.removeEventListener("abort", forwardCallAbort);
      releaseFirstPromptGate?.();
      this.realtimeVoiceCoordinator.releaseDelegationInput(callId, input);
      this.realtimeVoiceCoordinator.releaseDelegationSlot(callId);
      if (!closed && !response.writableEnded) {
        response.end();
      }
    }
  }

  private async handleRealtimeVoiceProviderEvent(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const providerEvent = validateProviderEventLogRequest(await this.readJson(request));
      const call = this.realtimeVoiceCoordinator.get(providerEvent.callId);
      if (!call || call.status !== "active") {
        const error: Error & { code?: string } = new Error("Realtime voice call is stale or stopped.");
        error.code = "voice_call_stale";
        throw error;
      }
      this.realtimeVoiceCoordinator.touch(providerEvent.callId);
      const thread = this.threads.get(call.invocationId);
      if (thread) {
        thread.expires = (this.options.now?.() ?? Date.now()) + THREAD_TTL_MS;
      }
      await this.realtimeVoiceEventLogger?.appendProviderEvent(providerEvent).catch(() => undefined);
      this.json(response, 200, { success: true });
    } catch (error) {
      this.json(response, this.voiceHttpStatus(error), this.voiceErrorPayload(error));
    }
  }

  private async handleRealtimeVoiceStop(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const stop = validateStopRequest(await this.readJson(request));
      const revoked = this.realtimeVoiceCoordinator.revoke(stop.callId);
      if (revoked) {
        this.abortCall(revoked.callId, "Realtime voice call was stopped.");
        console.log(`[voice] call stopped id=${revoked.callId} thread=${revoked.invocationId}`);
        if (revoked.ownedThread) {
          await this.closeThread(revoked.invocationId);
        }
      }
      this.json(response, 200, { success: true });
    } catch (error) {
      this.json(response, this.voiceHttpStatus(error), this.voiceErrorPayload(error));
    }
  }

  private authorized(request: IncomingMessage): boolean {
    const expected = this.config.hostToken;
    if (!expected) return this.config.insecureDev === true;
    const supplied = request.headers["x-harness-token"];
    if (typeof supplied !== "string") return false;
    const a = Buffer.from(supplied), b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async readJson(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      total += (chunk as Buffer).length;
      if (total > 1_000_000) {
        throw new RequestError(413, "Request body too large");
      }
      chunks.push(chunk as Buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw.length > 0 ? JSON.parse(raw) : null;
  }

  private json(response: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    response.end(body);
  }
}
