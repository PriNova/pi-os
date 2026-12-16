import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";

export interface AgentRunResult { responseText: string; toolCalls: number }

export function assistantMessageText(message: AssistantMessage): string {
  return message.content.filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map(part => part.text).join("\n");
}

export function countSessionImages(messages: readonly unknown[]): number {
  let count = 0;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") {
        count++;
      }
    }
  }
  return count;
}

export function abortError(signal: AbortSignal): Error {
  const reason = signal.reason instanceof Error ? signal.reason : undefined;
  const error = new Error(reason?.message ?? "Invocation aborted");
  error.name = "AbortError";
  return error;
}

export type SessionTransport = Pick<AgentSession, "prompt" | "subscribe" | "abort" | "dispose"> & {
  readonly isStreaming?: boolean;
  readonly messages?: readonly unknown[];
  waitForIdle?: () => Promise<void>;
};

export interface VoiceDelegationCallbacks {
  onActivity?: (activity: string | undefined) => void;
}

export interface VoiceDelegationOptions {
  preparedInput?: string;
  image?: ImageContent;
  interruptSignal?: AbortSignal;
  onPrimaryRunStart?: () => void;
}

function interruptError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  if (typeof signal.reason === "string" && signal.reason.trim()) return new Error(signal.reason);
  return abortError(signal);
}

function waitWithAbort(promise: Promise<void>, ...signals: Array<AbortSignal | undefined>): Promise<void> {
  const activeSignals = signals.filter((s): s is AbortSignal => s !== undefined);
  if (activeSignals.length === 0) return promise;
  for (const s of activeSignals) {
    if (s.aborted) return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      for (const s of activeSignals) s.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    for (const s of activeSignals) s.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

interface TurnTelemetry {
  index: number;
  llmStartMs: number;
  llmMs?: number;
  toolMs: number;
  toolStarts: Map<string, number>;
  input?: number;
  cacheRead?: number;
  output?: number;
}

/** Owns one in-memory SDK history and its resources; never queues concurrent prompts. */
export class LiveAgentSession {
  private capture?: { responseText: string; toolCalls: number; providerError?: string };
  private voiceReplyOwner?: symbol;
  private voiceActiveRuns = 0;
  private voiceStartGate?: Promise<void>;
  private turnCount = 0;
  private activeTurn?: TurnTelemetry;
  private closing?: Promise<void>;
  private closed = false;
  private prompted = false;
  private readonly unsubscribe: () => void;
  constructor(
    private readonly session: SessionTransport,
    readonly lifetime: AbortController,
    private readonly callbacks: {
      log: (line: string) => void;
      onToolCall?: (name: string) => void;
      onActivity?: (name: string | undefined) => void;
    },
    private readonly cleanup: () => Promise<void> = async () => {},
    private readonly beforeTurn: () => void = () => {},
    private readonly imageSupport: () => boolean = () => true,
  ) {
    this.unsubscribe = session.subscribe(event => this.event(event));
  }
  private event(event: AgentSessionEvent) {
    if (this.closed) return;
    this.recordTelemetry(event);

    const capture = this.capture;
    if (!capture) return;
    if (event.type === "tool_execution_start") {
      capture.toolCalls++;
      this.callbacks.log(`[agent] tool -> ${event.toolName}`);
      this.callbacks.onToolCall?.(event.toolName);
      this.callbacks.onActivity?.(event.toolName);
    } else if (event.type === "tool_execution_end") {
      this.callbacks.onActivity?.(undefined);
    } else if (event.type === "message_update") {
      if (event.assistantMessageEvent.type === "thinking_delta") this.callbacks.onActivity?.("thinking");
      if (event.assistantMessageEvent.type === "text_delta") this.callbacks.onActivity?.(undefined);
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      capture.responseText = assistantMessageText(event.message);
      if (event.message.stopReason === "error") capture.providerError = event.message.errorMessage ?? "Provider failed";
    }
  }
  private recordTelemetry(event: AgentSessionEvent) {
    if (event.type === "turn_start") {
      this.turnCount++;
      this.activeTurn = {
        index: this.turnCount,
        llmStartMs: Date.now(),
        toolMs: 0,
        toolStarts: new Map(),
      };
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const turn = this.activeTurn;
      if (!turn) return;
      turn.llmMs = Math.max(0, Date.now() - turn.llmStartMs);
      turn.input = event.message.usage?.input;
      turn.cacheRead = event.message.usage?.cacheRead;
      turn.output = event.message.usage?.output;
    } else if (event.type === "tool_execution_start") {
      this.activeTurn?.toolStarts.set(event.toolCallId, Date.now());
    } else if (event.type === "tool_execution_end") {
      const turn = this.activeTurn;
      const started = turn?.toolStarts.get(event.toolCallId);
      if (turn && started !== undefined) {
        turn.toolMs += Math.max(0, Date.now() - started);
        turn.toolStarts.delete(event.toolCallId);
      }
    } else if (event.type === "turn_end") {
      const turn = this.activeTurn;
      this.activeTurn = undefined;
      if (!turn) return;
      const images = countSessionImages(this.getMessages());
      const parts = [
        `turn=${turn.index}`,
        `llmMs=${turn.llmMs ?? 0}`,
        `toolMs=${turn.toolMs}`,
        `input=${turn.input ?? 0}`,
        `cacheRead=${turn.cacheRead ?? 0}`,
        `output=${turn.output ?? 0}`,
        `images=${images}`,
      ];
      this.callbacks.log(`[agent] ${parts.join(" ")}`);
    }
  }
  get supportsImages(): boolean { return this.imageSupport(); }
  get hasPrompted(): boolean { return this.prompted; }
  getMessages(): readonly unknown[] {
    return Array.isArray(this.session.messages) ? this.session.messages : [];
  }

  /**
   * Execute or steer a delegated Realtime Voice task on this session.
   *
   * Mirrors pi-android's single-reply-owner semantics: a newer delegation
   * supersedes earlier subscribers without cancelling active Pi work, steers
   * when Pi is already streaming, keeps activity local to the pill,
   * and returns only the final assistant text for speech playback.
   */
  async runVoiceDelegation(
    input: string,
    callbacks: VoiceDelegationCallbacks,
    signal: AbortSignal,
    options?: VoiceDelegationOptions,
  ): Promise<string> {
    if (this.closed) throw new Error("session_closed: Voice session was closed");
    if (this.capture) {
      const error: Error & { code?: string } = new Error("A text prompt is already running on this thread.");
      error.code = "voice_busy";
      throw error;
    }
    const interruptSignal = options?.interruptSignal;
    if (interruptSignal?.aborted) {
      void this.session.abort().catch(() => {});
      throw interruptError(interruptSignal);
    }
    if (signal.aborted) throw new Error("Realtime voice call was stopped before the delegation started");
    this.lifetime.signal.throwIfAborted();

    const owner = Symbol();
    this.voiceReplyOwner = owner;
    const ownsReply = () =>
      this.voiceReplyOwner === owner
      && !signal.aborted
      && !interruptSignal?.aborted
      && !this.closed
      && !this.lifetime.signal.aborted;
    const isStreaming = () => this.session.isStreaming === true || this.voiceActiveRuns > 0;

    let hasEmittedActivity = false;
    let lastActivity: string | undefined;
    const emitActivity = (activity: string | undefined): void => {
      if (hasEmittedActivity && lastActivity === activity) return;
      hasEmittedActivity = true;
      lastActivity = activity;
      callbacks.onActivity?.(activity);
    };

    const onInterrupt = () => {
      void this.session.abort().catch(() => {});
    };
    interruptSignal?.addEventListener("abort", onInterrupt, { once: true });

    let unsubscribe: (() => void) | undefined;
    let countedRun = false;
    let releaseStartGate: (() => void) | undefined;
    const clearStartGate = (): void => {
      if (!releaseStartGate) return;
      const done = releaseStartGate;
      releaseStartGate = undefined;
      this.voiceStartGate = undefined;
      done();
    };
    try {
      while (!isStreaming()) {
        if (this.voiceStartGate) {
          await waitWithAbort(this.voiceStartGate, interruptSignal, signal, this.lifetime.signal);
          continue;
        }
        if (!this.session.waitForIdle) {
          break;
        }
        let resolveGate!: () => void;
        this.voiceStartGate = new Promise<void>((resolve) => {
          resolveGate = resolve;
        });
        releaseStartGate = resolveGate;
        await waitWithAbort(this.session.waitForIdle(), interruptSignal, signal, this.lifetime.signal);
        break;
      }
      if (this.capture) {
        const error: Error & { code?: string } = new Error("A text prompt is already running on this thread.");
        error.code = "voice_busy";
        throw error;
      }
      if (interruptSignal?.aborted) throw interruptError(interruptSignal);
      if (signal.aborted) throw new Error("Realtime voice call was stopped before the delegation started");
      if (this.closed || this.lifetime.signal.aborted) throw new Error("session_closed: Voice session was closed");

      const shouldSteer = isStreaming();
      let finalMessage: AssistantMessage | undefined;

      unsubscribe = this.session.subscribe((event) => {
        if (!ownsReply()) return;
        if (event.type === "tool_execution_start") {
          this.callbacks.log(`[agent] tool -> ${event.toolName}`);
          this.callbacks.onToolCall?.(event.toolName);
          emitActivity(event.toolName);
        } else if (event.type === "tool_execution_end") {
          emitActivity(undefined);
        } else if (event.type === "message_start" && event.message.role === "assistant") {
          finalMessage = undefined;
        } else if (event.type === "message_update") {
          if (event.assistantMessageEvent.type === "thinking_delta") {
            emitActivity("thinking");
          } else if (event.assistantMessageEvent.type === "text_delta") {
            emitActivity(undefined);
          }
        } else if (event.type === "message_end" && event.message.role === "assistant") {
          finalMessage = event.message;
        }
      });

      if (shouldSteer) {
        clearStartGate();
        await this.session.prompt(input, { source: "interactive", streamingBehavior: "steer" });
        if (this.session.waitForIdle) {
          await waitWithAbort(this.session.waitForIdle(), interruptSignal, signal, this.lifetime.signal);
        }
      } else {
        this.voiceActiveRuns++;
        countedRun = true;
        this.prompted = true;
        options?.onPrimaryRunStart?.();
        this.beforeTurn();
        const textToSend = options?.preparedInput ?? input;
        const image = options?.image && this.supportsImages ? options.image : undefined;
        const promptPromise = this.session.prompt(textToSend, {
          source: "interactive",
          expandPromptTemplates: process.platform !== "darwin",
          ...(image ? { images: [image] } : {}),
        });
        clearStartGate();
        await promptPromise;
      }

      if (interruptSignal?.aborted) throw interruptError(interruptSignal);
      if (!ownsReply()) return "";
      if (finalMessage?.stopReason === "aborted") {
        throw new Error("Pi was interrupted before completing the delegated task.");
      }
      if (finalMessage?.stopReason === "error") {
        throw new Error(finalMessage.errorMessage ?? "Pi failed before completing the delegated task.");
      }
      if (finalMessage?.stopReason === "length") {
        throw new Error("Pi reached its output limit before completing the delegated task.");
      }
      if (finalMessage?.stopReason !== "stop") {
        throw new Error("Pi did not produce a completed final answer for the delegated task.");
      }
      const text = assistantMessageText(finalMessage).trim();
      if (!text) {
        throw new Error("Pi did not produce a spoken answer for the delegated task.");
      }
      return text;
    } finally {
      clearStartGate();
      interruptSignal?.removeEventListener("abort", onInterrupt);
      if (countedRun) this.voiceActiveRuns = Math.max(0, this.voiceActiveRuns - 1);
      unsubscribe?.();
      if (this.voiceReplyOwner === owner) {
        emitActivity(undefined);
      }
    }
  }

  async prompt(text: string, signal?: AbortSignal, image?: ImageContent): Promise<AgentRunResult> {
    if (this.closed) throw new Error("session_closed: Start a new task");
    if (this.capture || this.voiceActiveRuns > 0 || this.voiceStartGate !== undefined || this.session.isStreaming === true) {
      throw new Error("not_idle: A prompt is already running");
    }
    if (signal?.aborted) throw abortError(signal);
    this.lifetime.signal.throwIfAborted();
    const capture = { responseText: "", toolCalls: 0, providerError: undefined as string | undefined };
    this.capture = capture;
    this.prompted = true;
    const abort = () => { this.lifetime.abort(); void this.session.abort().catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      this.beforeTurn();
      await this.session.prompt(text, { expandPromptTemplates: process.platform !== "darwin", ...(image && this.supportsImages ? { images: [image] } : {}) });
      if (signal?.aborted) throw abortError(signal);
      this.lifetime.signal.throwIfAborted();
      if (this.closed) throw new Error("session_closed: Reader was closed");
      if (capture.providerError) throw new Error(capture.providerError);
      return { responseText: capture.responseText.trim(), toolCalls: capture.toolCalls };
    } finally {
      signal?.removeEventListener("abort", abort);
      this.capture = undefined;
    }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    // Publish the single cleanup promise before invoking re-entrant SDK callbacks.
    this.closing = Promise.resolve().then(async () => {
      try { this.session.dispose(); } catch { /* Still release browser/provider resources. */ }
      try { await this.cleanup(); } finally { this.lifetime.abort(); }
    });
    this.unsubscribe();
    // Active closure revokes browser authority synchronously, before awaiting cleanup.
    if (this.capture || this.voiceActiveRuns > 0) { this.lifetime.abort(); void this.session.abort().catch(() => {}); }
    return this.closing;
  }
}
