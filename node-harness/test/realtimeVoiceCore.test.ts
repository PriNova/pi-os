import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { LEGACY_VOICE_PROMPT, PRE_CANVAS_VOICE_PROMPT, VERBATIM_CANVAS_PROMPT, REALTIME_VOICE_CONFIG, byteLength, isSupportedVoice } from "../src/realtime-voice/config.js";
import { decodeAccountIdFromToken, hasOpenaiCodexAuth, resolveOpenaiCodexAuth } from "../src/realtime-voice/auth.js";
import { RealtimeVoiceSettingsStore } from "../src/realtime-voice/settings.js";
import {
  RealtimeVoiceValidationError,
  validateCallRequest,
  validateDelegationRequest,
  validateProviderEventLogRequest,
  validateStopRequest,
} from "../src/realtime-voice/validation.js";
import { RealtimeVoiceCoordinator } from "../src/realtime-voice/coordinator.js";
import { RealtimeVoiceService, buildRealtimeVoiceInitialItems } from "../src/realtime-voice/service.js";
import { RealtimeVoiceEventLogger } from "../src/realtime-voice/eventLog.js";
import { LiveAgentSession, countSessionImages, type SessionTransport } from "../src/agent/liveSession.js";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

test("realtime-voice config allowlist and byteLength", () => {
  assert.equal(REALTIME_VOICE_CONFIG.supportedVoices.length, 25);
  assert.equal(isSupportedVoice("cove"), true);
  assert.equal(isSupportedVoice("ember"), true);
  assert.equal(isSupportedVoice("not-a-voice"), false);
  assert.equal(byteLength("hello"), 5);
  assert.equal(byteLength("🚀"), 4);
});

test("realtime-voice auth resolves Codex OAuth bearer and decodes account ID", async () => {
  const jwt = makeJwt({
    "https://api.openai.com/auth": {
      chatgpt_account_id: "acct_12345",
    },
  });
  assert.equal(decodeAccountIdFromToken(jwt), "acct_12345");
  assert.equal(decodeAccountIdFromToken("not-a-jwt"), "");

  const resolved = await resolveOpenaiCodexAuth({
    getAuth: async (provider) => {
      assert.equal(provider, "openai-codex");
      return { auth: { type: "api_key", apiKey: jwt }, source: "oauth" } as never;
    },
  });
  assert.deepEqual(resolved, { bearer: jwt, accountId: "acct_12345" });

  const missing = await resolveOpenaiCodexAuth({ getAuth: async () => undefined });
  assert.equal(missing, undefined);
  assert.equal(await hasOpenaiCodexAuth({ getAuth: async () => undefined }), false);

  await assert.rejects(
    () => resolveOpenaiCodexAuth({ getAuth: async () => ({ auth: { type: "api_key", apiKey: "   " } }) as never }),
    (err: Error & { code?: string }) => err.code === "voice_auth",
  );

  // Missing chatgpt_account_id must NOT fall back to arbitrary claims under https://api.openai.com/auth
  const jwtWithoutAccountId = makeJwt({
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "plus",
      chatgpt_user_id: "user_999",
      organizations: ["org_abc"],
    },
  });
  assert.equal(decodeAccountIdFromToken(jwtWithoutAccountId), "");

  const jwtBlankAccountId = makeJwt({
    "https://api.openai.com/auth": {
      chatgpt_account_id: "   ",
      chatgpt_plan_type: "pro",
    },
  });
  assert.equal(decodeAccountIdFromToken(jwtBlankAccountId), "");
});

test("realtime-voice settings store persists, validates, and resets atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-rv-settings-"));
  try {
    const file = join(dir, "realtime-voice.json");
    const store = new RealtimeVoiceSettingsStore(file, () => {});
    assert.equal(store.get().voice, REALTIME_VOICE_CONFIG.defaultVoice);
    assert.equal(store.get().hotkeyEnabled, true);

    store.update({ voice: "ember", systemPrompt: "Custom prompt", hotkeyEnabled: false });
    const reloaded = new RealtimeVoiceSettingsStore(file, () => {});
    assert.deepEqual(reloaded.get(), {
      voice: "ember",
      systemPrompt: "Custom prompt",
      hotkeyEnabled: false,
    });

    assert.throws(() => store.update({ voice: "unknown" }), RealtimeVoiceValidationError);
    assert.throws(() => store.update({ systemPrompt: "   " }), RealtimeVoiceValidationError);
    assert.throws(() => store.update({ hotkeyEnabled: "yes" }), RealtimeVoiceValidationError);

    store.update({ systemPrompt: LEGACY_VOICE_PROMPT });
    const upgraded = new RealtimeVoiceSettingsStore(file, () => {}).get();
    assert.deepEqual(upgraded, { voice: "ember", hotkeyEnabled: false, systemPrompt: REALTIME_VOICE_CONFIG.defaultSystemPrompt });
    assert.match(upgraded.systemPrompt, /remain silent/);
    store.update({ systemPrompt: PRE_CANVAS_VOICE_PROMPT });
    assert.match(new RealtimeVoiceSettingsStore(file, () => {}).get().systemPrompt, /visual guidance/);
    store.update({ systemPrompt: VERBATIM_CANVAS_PROMPT });
    const concise = new RealtimeVoiceSettingsStore(file, () => {}).get().systemPrompt;
    assert.match(concise, /one short sentence/);
    assert.doesNotMatch(concise, /verbatim/);
    const customized = VERBATIM_CANVAS_PROMPT + " Speak German.";
    store.update({ systemPrompt: customized });
    assert.equal(new RealtimeVoiceSettingsStore(file, () => {}).get().systemPrompt, customized);

    const reset = store.reset();
    assert.equal(reset.voice, REALTIME_VOICE_CONFIG.defaultVoice);
    assert.equal(reset.hotkeyEnabled, true);
    assert.equal(reset.systemPrompt, REALTIME_VOICE_CONFIG.defaultSystemPrompt);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("realtime-voice validation enforces bounds and rejects malformed payloads", () => {
  const validCall = validateCallRequest({ sdp: "v=0\r\nm=audio 9", contextId: "ctx-1" });
  assert.equal(validCall.includeScreenshot, true);
  assert.equal(validCall.contextId, "ctx-1");

  assert.throws(() => validateCallRequest({ sdp: "" }), RealtimeVoiceValidationError);
  assert.throws(
    () => validateCallRequest({ sdp: "a".repeat(REALTIME_VOICE_CONFIG.maxSdpBytes + 1) }),
    RealtimeVoiceValidationError,
  );

  const validDelegation = validateDelegationRequest({
    callId: "call-1",
    itemId: "item-1",
    input: "open notepad",
    providerEventSequence: 1,
    providerEventReceivedAt: new Date().toISOString(),
  });
  assert.equal(validDelegation.itemId, "item-1");

  assert.throws(() => validateDelegationRequest({ callId: "call-1", itemId: "", input: "hi", providerEventSequence: 1, providerEventReceivedAt: new Date().toISOString() }), RealtimeVoiceValidationError);
  assert.throws(() => validateProviderEventLogRequest({ callId: "call-1", event: [], providerEventSequence: 1, providerEventReceivedAt: new Date().toISOString() }), RealtimeVoiceValidationError);
  assert.throws(() => validateStopRequest({ callId: "  " }), RealtimeVoiceValidationError);
});

test("realtime-voice coordinator enforces single active call, slots, dedup, and TTL expiry", () => {
  let now = 1_000;
  const expired: string[] = [];
  const coordinator = new RealtimeVoiceCoordinator({
    now: () => now,
    callTtlMs: 5_000,
    delegationQueueSize: 2,
    onExpire: (record) => expired.push(record.callId),
  });

  const first = coordinator.register("thread-1", true);
  assert.throws(() => coordinator.register("thread-2", true), (err: Error & { code?: string }) => err.code === "voice_busy");

  assert.equal(coordinator.acquireDelegationSlot(first.callId), true);
  assert.equal(coordinator.acquireDelegationSlot(first.callId), true);
  assert.equal(coordinator.acquireDelegationSlot(first.callId), false);
  coordinator.releaseDelegationSlot(first.callId);
  assert.equal(coordinator.acquireDelegationSlot(first.callId), true);

  coordinator.markDelegationSeen(first.callId, "item-1");
  assert.equal(coordinator.hasSeenDelegation(first.callId, "item-1"), true);

  now += 6_000;
  const pruned = coordinator.pruneExpired();
  assert.equal(pruned.length, 1);
  assert.deepEqual(expired, [first.callId]);
  assert.equal(coordinator.activeCall(), undefined);
});

test("realtime-voice service sends server-owned upstream payload and validates SDP answer", async () => {
  const coordinator = new RealtimeVoiceCoordinator();
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  let seenBody: Record<string, unknown> = {};

  const service = new RealtimeVoiceService({
    coordinator,
    getAuth: async () => ({ bearer: "tok-secret", accountId: "acct-9" }),
    getSettings: () => ({ voice: "ember", systemPrompt: "Be concise.", hotkeyEnabled: true }),
    getSessionMessages: () => [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "hi there" }, { type: "thinking", thinking: "ignored" }] },
    ],
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 });
    },
  });

  const created = await service.createCall("voice-1", "v=0\r\nm=audio 9");
  assert.equal(seenUrl, REALTIME_VOICE_CONFIG.upstreamCallsUrl);
  assert.equal(seenHeaders.authorization, "Bearer tok-secret");
  assert.equal(seenHeaders["chatgpt-account-id"], "acct-9");
  assert.equal(seenHeaders["openai-alpha"], REALTIME_VOICE_CONFIG.openaiAlpha);
  assert.equal((seenBody.session as { model: string }).model, REALTIME_VOICE_CONFIG.model);
  assert.equal((seenBody.session as { audio: { output: { voice: string } } }).audio.output.voice, "ember");
  assert.equal((seenBody.session as { initial_items: unknown[] }).initial_items.length, 2);
  assert.ok(created.callId.length > 0);
  assert.ok(created.sdp.includes("m=application"));

  // Initial history truncation check
  const many = Array.from({ length: 50 }, (_, idx) => ({ role: "user", content: `msg-${idx}` }));
  const bounded = buildRealtimeVoiceInitialItems(many);
  assert.equal(bounded.length, REALTIME_VOICE_CONFIG.initialHistoryItems);
  assert.equal(bounded[0]?.text, "msg-18");
});

test("realtime-voice service omits empty chatgpt-account-id header", async () => {
  const coordinator = new RealtimeVoiceCoordinator();
  let seenHeaders: Record<string, string> = {};
  const service = new RealtimeVoiceService({
    coordinator,
    getAuth: async () => ({ bearer: "tok-no-acct", accountId: "   " }),
    getSettings: () => ({ voice: "cove", systemPrompt: "Be concise.", hotkeyEnabled: true }),
    fetchImpl: async (_url, init) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 });
    },
  });

  await service.createCall("voice-no-acct", "v=0\r\nm=audio 9");
  assert.equal(Object.prototype.hasOwnProperty.call(seenHeaders, "chatgpt-account-id"), false);
  assert.equal(seenHeaders.authorization, "Bearer tok-no-acct");
});

test("realtime-voice service enforces timeout during stalled response body read", async () => {
  const coordinator = new RealtimeVoiceCoordinator();
  let canceled = false;
  const service = new RealtimeVoiceService({
    coordinator,
    setupTimeoutMs: 60,
    getAuth: async () => ({ bearer: "tok-1", accountId: "acct-1" }),
    getSettings: () => ({ voice: "cove", systemPrompt: "Be concise.", hotkeyEnabled: true }),
    fetchImpl: async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("v=0\r\nm=audio 9\r\n"));
        },
        cancel() {
          canceled = true;
        },
      });
      return new Response(stream, { status: 200 });
    },
  });

  await assert.rejects(
    () => service.createCall("voice-stall", "v=0\r\nm=audio 9"),
    /timed out/i,
  );
  assert.equal(canceled, true);
  assert.equal(coordinator.hasActiveOrPending(), false);
});

test("realtime-voice service enforces maxAnswerBytes via streaming reader without buffering unbounded body", async () => {
  const coordinator = new RealtimeVoiceCoordinator();
  let chunksPulled = 0;
  let canceled = false;
  const chunk = new Uint8Array(64 * 1024).fill(65); // 64 KiB of 'A'

  const service = new RealtimeVoiceService({
    coordinator,
    getAuth: async () => ({ bearer: "tok-1", accountId: "acct-1" }),
    getSettings: () => ({ voice: "cove", systemPrompt: "Be concise.", hotkeyEnabled: true }),
    fetchImpl: async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled++;
          controller.enqueue(chunk);
        },
        cancel() {
          canceled = true;
        },
      });
      return new Response(stream, { status: 200 });
    },
  });

  await assert.rejects(
    () => service.createCall("voice-big", "v=0\r\nm=audio 9"),
    (err: Error & { code?: string }) => err.code === "voice_error" && /too large/i.test(err.message),
  );
  assert.equal(canceled, true);
  // maxAnswerBytes is 256 KiB (4 chunks); overflow happens on chunk 5 (stream may pre-pull at most 1 extra).
  assert.ok(chunksPulled <= 6, `Expected bounded stream read, got ${chunksPulled} chunks`);
  assert.equal(coordinator.hasActiveOrPending(), false);
});

test("realtime-voice service reserves pending slot synchronously across concurrent createCall requests", async () => {
  const coordinator = new RealtimeVoiceCoordinator();
  let fetchCalls = 0;
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });

  const service = new RealtimeVoiceService({
    coordinator,
    getAuth: async () => ({ bearer: "tok-1", accountId: "acct-1" }),
    getSettings: () => ({ voice: "cove", systemPrompt: "Be concise.", hotkeyEnabled: true }),
    fetchImpl: async () => {
      fetchCalls++;
      await fetchGate;
      return new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 });
    },
  });

  const first = service.createCall("voice-a", "v=0\r\nm=audio 9");
  const second = service.createCall("voice-b", "v=0\r\nm=audio 9");

  await assert.rejects(
    () => second,
    (err: Error & { code?: string }) => err.code === "voice_busy",
  );
  assert.equal(coordinator.hasActiveOrPending(), true);
  releaseFetch();
  const created = await first;
  assert.equal(fetchCalls, 1);
  assert.equal(created.invocationId, "voice-a");

  // Pending slot is released on failure so subsequent createCall succeeds.
  coordinator.clear();
  let failOnce = true;
  const retryingService = new RealtimeVoiceService({
    coordinator,
    getAuth: async () => ({ bearer: "tok-1", accountId: "acct-1" }),
    getSettings: () => ({ voice: "cove", systemPrompt: "Be concise.", hotkeyEnabled: true }),
    fetchImpl: async () => {
      if (failOnce) {
        failOnce = false;
        return new Response("upstream error", { status: 500 });
      }
      return new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 });
    },
  });
  await assert.rejects(() => retryingService.createCall("voice-fail", "v=0\r\nm=audio 9"), /rejected call setup \(500\)/);
  assert.equal(coordinator.hasActiveOrPending(), false);
  const ok = await retryingService.createCall("voice-retry", "v=0\r\nm=audio 9");
  assert.equal(ok.invocationId, "voice-retry");
});

test("realtime-voice event logger writes metadata-only JSONL by default, supports opt-in content, and rotates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-rv-log-"));
  try {
    const logFile = join(dir, "events.jsonl");
    const logger = new RealtimeVoiceEventLogger(logFile);
    await logger.appendDelegation({
      callId: "c1",
      itemId: "i1",
      input: "secret open calc prompt",
      providerEventSequence: 2,
      providerEventReceivedAt: new Date().toISOString(),
    }, "accepted");
    await logger.appendProviderEvent({
      callId: "c1",
      providerEventSequence: 3,
      providerEventReceivedAt: new Date().toISOString(),
      event: { type: "session.started", transcript: "secret spoken transcript", extra: 1 },
    });

    const raw = await readFile(logFile, "utf8");
    assert.equal(raw.includes("secret open calc prompt"), false);
    assert.equal(raw.includes("secret spoken transcript"), false);

    const lines = raw.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.kind, "delegation_dispatch");
    assert.equal(lines[0]?.decision, "accepted");
    assert.equal(lines[0]?.inputBytes, Buffer.byteLength("secret open calc prompt", "utf8"));
    assert.equal(lines[0]?.input, undefined);
    assert.equal(lines[1]?.kind, "provider_event");
    assert.equal(lines[1]?.eventType, "session.started");
    assert.deepEqual(lines[1]?.eventKeys, ["extra", "transcript", "type"]);
    assert.equal(lines[1]?.event, undefined);

    // Opt-in includeContent persists payload text
    const optInFile = join(dir, "events-content.jsonl");
    const optInLogger = new RealtimeVoiceEventLogger(optInFile, { includeContent: true });
    optInLogger.enqueueDelegation({
      callId: "c2",
      itemId: "i2",
      input: "opt-in input text",
      providerEventSequence: 1,
      providerEventReceivedAt: new Date().toISOString(),
    }, "accepted");
    await optInLogger.appendProviderEvent({
      callId: "c2",
      providerEventSequence: 2,
      providerEventReceivedAt: new Date().toISOString(),
      event: { type: "transcript.done", transcript: "opt-in transcript" },
    });
    await optInLogger.flush();
    const optInLines = (await readFile(optInFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(optInLines[0]?.input, "opt-in input text");
    assert.equal((optInLines[1]?.event as { transcript?: string })?.transcript, "opt-in transcript");

    // Log rotation when exceeding maxBytes
    const rotFile = join(dir, "rotated.jsonl");
    const rotLogger = new RealtimeVoiceEventLogger(rotFile, { maxBytes: 240 });
    for (let i = 1; i <= 4; i++) {
      await rotLogger.appendProviderEvent({
        callId: "c-rot",
        providerEventSequence: i,
        providerEventReceivedAt: new Date().toISOString(),
        event: { type: `event.${i}` },
      });
    }
    const backupStat = await stat(`${rotFile}.1`);
    assert.ok(backupStat.size > 0);
    const activeLines = (await readFile(rotFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(activeLines.length >= 1 && activeLines.length < 4);
    assert.equal(activeLines.at(-1)?.eventType, "event.4");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LiveAgentSession logs per-turn timing, token/cache usage, and session image count without private content", async () => {
  const logs: string[] = [];
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const messages: unknown[] = [
    { role: "user", content: [{ type: "text", text: "secret-prompt-text" }, { type: "image", data: "abc", mimeType: "image/png" }] },
    { role: "toolResult", content: [{ type: "image", data: "def", mimeType: "image/png" }, { type: "image", data: "ghi", mimeType: "image/png" }] },
  ];
  assert.equal(countSessionImages(messages), 3);

  const assistantMsg: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "secret-reply-text" }],
    api: "openai-responses",
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    usage: {
      input: 12500,
      output: 240,
      cacheRead: 9800,
      cacheWrite: 0,
      totalTokens: 22540,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };

  const transport: SessionTransport = {
    messages,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      for (const l of listeners) l({ type: "turn_start" } as AgentSessionEvent);
      await new Promise((r) => setTimeout(r, 15));
      for (const l of listeners) l({ type: "message_end", message: assistantMsg } as AgentSessionEvent);
      for (const l of listeners) l({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "cua_run_code", args: {} } as AgentSessionEvent);
      await new Promise((r) => setTimeout(r, 15));
      for (const l of listeners) l({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "cua_run_code", result: {}, isError: false } as AgentSessionEvent);
      for (const l of listeners) l({ type: "turn_end", message: assistantMsg, toolResults: [] } as AgentSessionEvent);
    },
    async abort() {},
    dispose() {},
  };

  const live = new LiveAgentSession(transport, new AbortController(), { log: (line) => logs.push(line) });
  try {
    await live.prompt("secret-prompt-text");
  } finally {
    await live.close();
  }

  const turnLine = logs.find((line) => line.startsWith("[agent] turn=1 "));
  assert.ok(turnLine, `Expected turn telemetry line, got: ${logs.join(" | ")}`);
  assert.match(turnLine, /llmMs=\d+/);
  assert.match(turnLine, /toolMs=\d+/);
  assert.ok(turnLine.includes("input=12500"));
  assert.ok(turnLine.includes("cacheRead=9800"));
  assert.ok(turnLine.includes("output=240"));
  assert.ok(turnLine.includes("images=3"));
  assert.ok(!turnLine.includes("secret-prompt-text"));
  assert.ok(!turnLine.includes("secret-reply-text"));
});

test("LiveAgentSession deduplicates consecutive onActivity transitions, serializes racing idle delegations, and enforces text/voice mutual exclusion", async () => {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const prompts: Array<{ text: string; options?: Record<string, unknown> }> = [];
  let isStreaming = false;
  let releasePrompt!: () => void;
  const idleWaiters: Array<() => void> = [];

  const makeAssistant = (text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai-codex",
    model: "gpt-5",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  });

  const emit = (event: AgentSessionEvent) => {
    for (const l of [...listeners]) l(event);
  };

  const transport: SessionTransport = {
    get isStreaming() { return isStreaming; },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async waitForIdle() {
      // Yield a tick even when idle to exercise racing delegations.
      await new Promise((r) => setTimeout(r, 15));
      if (!isStreaming) return;
      await new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
    async prompt(text, options) {
      prompts.push({ text, options: options as Record<string, unknown> | undefined });
      if ((options as { streamingBehavior?: string } | undefined)?.streamingBehavior === "steer") {
        return;
      }
      isStreaming = true;
      await new Promise<void>((resolve) => {
        releasePrompt = () => {
          isStreaming = false;
          resolve();
          for (const w of idleWaiters.splice(0)) w();
        };
      });
    },
    async abort() {
      releasePrompt?.();
    },
    dispose() {},
  };

  const live = new LiveAgentSession(transport, new AbortController(), { log: () => {} });
  try {
    // 1. Concurrent idle voice delegations: first starts primary run, second steers.
    const activities1: Array<string | undefined> = [];
    const activities2: Array<string | undefined> = [];
    let primaryStarts = 0;
    const d1 = live.runVoiceDelegation(
      "first voice task",
      { onActivity: (a) => activities1.push(a) },
      new AbortController().signal,
      { onPrimaryRunStart: () => { primaryStarts++; } },
    );
    const d2 = live.runVoiceDelegation(
      "second voice steer",
      { onActivity: (a) => activities2.push(a) },
      new AbortController().signal,
      { onPrimaryRunStart: () => { primaryStarts++; } },
    );

    for (let i = 0; i < 50 && prompts.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(primaryStarts, 1);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0]?.options?.streamingBehavior, undefined);
    assert.equal(prompts[1]?.options?.streamingBehavior, "steer");

    // 2. Text prompt is rejected while voice delegation is active.
    await assert.rejects(() => live.prompt("text while voice active"), /not_idle/);

    // 3. Consecutive thinking/text deltas are deduplicated on the active reply owner (d2).
    for (let i = 0; i < 5; i++) {
      emit({
        type: "message_update",
        message: makeAssistant(""),
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: `t${i}`, partial: makeAssistant("") },
      } as AgentSessionEvent);
    }
    emit({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "cua_run_code", args: {} } as AgentSessionEvent);
    emit({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "cua_run_code", result: {}, isError: false } as AgentSessionEvent);
    for (let i = 0; i < 3; i++) {
      emit({
        type: "message_update",
        message: makeAssistant(""),
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `w${i}`, partial: makeAssistant("") },
      } as AgentSessionEvent);
    }
    emit({ type: "message_start", message: makeAssistant("") } as AgentSessionEvent);
    emit({ type: "message_end", message: makeAssistant("done voice", "stop") } as AgentSessionEvent);
    releasePrompt();

    assert.equal(await d1, "");
    assert.equal(await d2, "done voice");
    assert.deepEqual(activities2, ["thinking", "cua_run_code", undefined]);

    // 4. Voice delegation is rejected with voice_busy while text prompt is active.
    const textRun = live.prompt("active text prompt");
    for (let i = 0; i < 50 && !isStreaming; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await assert.rejects(
      () => live.runVoiceDelegation("voice during text", {}, new AbortController().signal),
      (err: Error & { code?: string }) => err.code === "voice_busy",
    );
    emit({ type: "message_end", message: makeAssistant("done text", "stop") } as AgentSessionEvent);
    releasePrompt();
    const textRes = await textRun;
    assert.equal(textRes.responseText, "done text");
  } finally {
    await live.close();
  }
});
