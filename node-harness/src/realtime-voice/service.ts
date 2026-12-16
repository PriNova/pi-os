/**
 * Server-side Realtime Voice WebRTC call setup.
 *
 * Builds the upstream Codex Realtime request from server-owned config plus
 * persisted voice/prompt settings, injects Codex OAuth credentials server-side,
 * bounds response size and timeout, and validates the returned SDP answer.
 */
import { randomUUID } from "node:crypto";
import { REALTIME_VOICE_CONFIG, byteLength } from "./config.js";
import type { RealtimeVoiceCoordinator } from "./coordinator.js";
import type { StoredRealtimeVoiceSettings } from "./settings.js";

export interface RealtimeVoiceInitialItem {
  role: "user" | "assistant";
  text: string;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function initialItemFromPiMessage(message: unknown): RealtimeVoiceInitialItem | undefined {
  const record = asRecord(message);
  if (!record || (record.role !== "user" && record.role !== "assistant")) return undefined;

  const content = record.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((block) => {
        const blockRecord = asRecord(block);
        return blockRecord?.type === "text" && typeof blockRecord.text === "string"
          ? [blockRecord.text]
          : [];
      }).join("\n")
      : "";
  const boundedText = text.trim().slice(0, REALTIME_VOICE_CONFIG.maxInitialHistoryItemChars);
  return boundedText ? { role: record.role, text: boundedText } : undefined;
}

export function buildRealtimeVoiceInitialItems(messages: readonly unknown[]): RealtimeVoiceInitialItem[] {
  const items = messages.flatMap((message) => {
    const item = initialItemFromPiMessage(message);
    return item ? [item] : [];
  });
  let totalChars = items.reduce((total, item) => total + item.text.length, 0);
  while (
    items.length > REALTIME_VOICE_CONFIG.initialHistoryItems
    || totalChars > REALTIME_VOICE_CONFIG.maxInitialHistoryChars
  ) {
    const removed = items.shift();
    if (removed) totalChars -= removed.text.length;
  }
  return items;
}

export interface RealtimeVoiceServiceOptions {
  coordinator: RealtimeVoiceCoordinator;
  getAuth: () => Promise<{ bearer: string; accountId: string } | undefined>;
  getSettings: () => StoredRealtimeVoiceSettings;
  getSessionMessages?: (invocationId: string) => readonly unknown[];
  fetchImpl?: typeof fetch;
  setupTimeoutMs?: number;
}

export interface CreatedVoiceCall {
  callId: string;
  invocationId: string;
  sdp: string;
}

const MAX_ERROR_BODY_BYTES = 16 * 1024;

async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  rejectOnOverflow: boolean,
): Promise<string> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let text = "";
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(new Error("aborted"));
        void reader.cancel().catch(() => undefined);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
    abortPromise.catch(() => undefined);

    try {
      while (true) {
        const { done, value } = await Promise.race([reader.read(), abortPromise]);
        if (signal.aborted) {
          await reader.cancel().catch(() => undefined);
          throw new Error("aborted");
        }
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            if (rejectOnOverflow) {
              const error: Error & { code?: string } = new Error("Realtime voice upstream answer SDP is too large.");
              error.code = "voice_error";
              throw error;
            }
            break;
          }
          text += decoder.decode(value, { stream: true });
        }
      }
      if (signal.aborted) {
        throw new Error("aborted");
      }
      text += decoder.decode();
      return text;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("aborted"));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
  abortPromise.catch(() => undefined);

  try {
    const text = await Promise.race([response.text(), abortPromise]);
    if (rejectOnOverflow && byteLength(text) > maxBytes) {
      const error: Error & { code?: string } = new Error("Realtime voice upstream answer SDP is too large.");
      error.code = "voice_error";
      throw error;
    }
    return text;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export class RealtimeVoiceService {
  private readonly coordinator: RealtimeVoiceCoordinator;
  private readonly getAuth: RealtimeVoiceServiceOptions["getAuth"];
  private readonly getSettings: RealtimeVoiceServiceOptions["getSettings"];
  private readonly getSessionMessages: NonNullable<RealtimeVoiceServiceOptions["getSessionMessages"]>;
  private readonly fetchImpl: typeof fetch;
  private readonly setupTimeoutMs: number;

  constructor(options: RealtimeVoiceServiceOptions) {
    this.coordinator = options.coordinator;
    this.getAuth = options.getAuth;
    this.getSettings = options.getSettings;
    this.getSessionMessages = options.getSessionMessages ?? (() => []);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.setupTimeoutMs = options.setupTimeoutMs ?? REALTIME_VOICE_CONFIG.callSetupTimeoutMs;
  }

  async createCall(
    invocationId: string,
    offerSdp: string,
    ownedThread = true,
    reservationToken?: string,
  ): Promise<CreatedVoiceCall> {
    const ownsReservation = reservationToken === undefined;
    const token = reservationToken ?? this.coordinator.reservePending();
    try {
      const credential = await this.getAuth();
      if (!credential) {
        const error: Error & { code?: string } = new Error(
          "Codex OAuth is not configured. Sign in with ChatGPT in Settings → Accounts before enabling Realtime Voice.",
        );
        error.code = "voice_auth";
        throw error;
      }

      const settings = this.getSettings();
      const initialItems = buildRealtimeVoiceInitialItems(this.getSessionMessages(invocationId));
      const body = this.buildUpstreamBody(offerSdp, settings, initialItems);
      const headers: Record<string, string> = {
        authorization: `Bearer ${credential.bearer}`,
        originator: REALTIME_VOICE_CONFIG.originator,
        "x-session-id": randomUUID(),
        "user-agent": "codex-voice/0.1",
        "openai-alpha": REALTIME_VOICE_CONFIG.openaiAlpha,
        "content-type": "application/json",
      };
      const accountId = credential.accountId.trim();
      if (accountId) {
        headers["chatgpt-account-id"] = accountId;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.setupTimeoutMs);
      timeout.unref?.();
      let answerText: string;
      try {
        const response = await this.fetchImpl(REALTIME_VOICE_CONFIG.upstreamCallsUrl, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
        if (!response.ok) {
          await readResponseTextBounded(response, MAX_ERROR_BODY_BYTES, controller.signal, false).catch(() => undefined);
          if (controller.signal.aborted) {
            throw new Error("Realtime voice call setup timed out.");
          }
          throw new Error(`Realtime voice upstream rejected call setup (${response.status}).`);
        }
        answerText = await readResponseTextBounded(
          response,
          REALTIME_VOICE_CONFIG.maxAnswerBytes,
          controller.signal,
          true,
        );
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error("Realtime voice call setup timed out.");
        }
        if ((error as { code?: unknown } | null)?.code === "voice_error") {
          throw error;
        }
        if (error instanceof Error && error.message.startsWith("Realtime voice upstream ")) {
          throw error;
        }
        throw new Error(
          `Realtime voice call setup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        clearTimeout(timeout);
      }

      if (!answerText.includes("m=application")) {
        throw new Error("Realtime voice upstream returned an invalid SDP answer.");
      }

      const record = this.coordinator.register(invocationId, ownedThread, token);
      return { callId: record.callId, invocationId, sdp: answerText };
    } finally {
      if (ownsReservation) {
        this.coordinator.releasePending(token);
      }
    }
  }

  private buildUpstreamBody(
    offerSdp: string,
    settings: StoredRealtimeVoiceSettings,
    initialItems: readonly RealtimeVoiceInitialItem[],
  ): string {
    return JSON.stringify({
      sdp: offerSdp,
      session: {
        model: REALTIME_VOICE_CONFIG.model,
        instructions: settings.systemPrompt,
        audio: { output: { voice: settings.voice } },
        delegation: {
          type: "client",
          ack_filler: true,
        },
        ...(initialItems.length > 0 ? {
          initial_items: initialItems.map((item) => ({
            type: "message",
            role: item.role,
            content: [{ type: item.role === "assistant" ? "output_text" : "input_text", text: item.text }],
          })),
        } : {}),
      },
    });
  }
}
