import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import type { AgentSessionEvent, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { HarnessServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { AgentModelSettings } from "../src/agent/modelSettings.js";
import { ComputerUseSettings } from "../src/agent/computerUseSettings.js";
import { AgentResourceSettings } from "../src/agent/resourceSettings.js";
import { LiveAgentSession, type SessionTransport } from "../src/agent/liveSession.js";
import { RealtimeVoiceSettingsStore } from "../src/realtime-voice/settings.js";
import { RealtimeVoiceCoordinator } from "../src/realtime-voice/coordinator.js";
import { RealtimeVoiceEventLogger } from "../src/realtime-voice/eventLog.js";
import type { HostClient, DesktopContextSnapshot } from "../src/hostClient.js";

const VALID_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m0AAAAASUVORK5CYII=",
  "base64",
);

function makeJwt(): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" } })).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeAssistantMessage(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai-codex",
    model: "gpt-5",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  };
}

function parseSsePayload(raw: string): Array<Record<string, unknown>> {
  return raw
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data:"))
    .map((block) => JSON.parse(block.slice(5).trim()) as Record<string, unknown>);
}

class VoiceFixtureTransport implements SessionTransport {
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  isStreaming = false;
  messages: unknown[] = [];
  readonly prompts: Array<{ text: string; options?: unknown }> = [];
  disposed = false;
  abortCalls = 0;
  private idleWaiters: Array<() => void> = [];
  private currentGate?: { resolve: () => void };

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: AgentSessionEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  async waitForIdle(): Promise<void> {
    if (!this.isStreaming) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  releaseCurrentRun(finalText: string): void {
    this.emit({ type: "message_start", message: makeAssistantMessage("") } as AgentSessionEvent);
    this.emit({ type: "message_end", message: makeAssistantMessage(finalText, "stop") } as AgentSessionEvent);
    this.isStreaming = false;
    this.currentGate?.resolve();
    this.currentGate = undefined;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  async prompt(text: string, options?: { streamingBehavior?: string; images?: unknown[] }): Promise<void> {
    this.prompts.push({ text, options });
    if (options?.streamingBehavior === "steer") {
      return;
    }
    this.isStreaming = true;
    this.emit({
      type: "message_update",
      message: makeAssistantMessage(""),
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Inspecting", partial: makeAssistantMessage("") },
    } as AgentSessionEvent);
    this.emit({ type: "message_end", message: makeAssistantMessage("Opening the editor", "toolUse") } as AgentSessionEvent);
    this.emit({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "cua_run_code", args: {} } as AgentSessionEvent);
    this.emit({
      type: "message_update",
      message: makeAssistantMessage(""),
      assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Inspecting Notepad", partial: makeAssistantMessage("") },
    } as AgentSessionEvent);
    this.emit({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "cua_run_code", result: {}, isError: false } as AgentSessionEvent);
    await new Promise<void>((resolve) => {
      this.currentGate = { resolve };
    });
  }

  async abort(): Promise<void> {
    this.abortCalls++;
    this.isStreaming = false;
    this.currentGate?.resolve();
    this.currentGate = undefined;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  dispose(): void {
    this.disposed = true;
  }
}

test("HarnessServer realtime-voice settings, call setup, initial screenshot, SSE delegation, steering, and stop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-rv-server-"));
  const capturesDir = join(dir, "captures");
  const shotPath = join(capturesDir, "shot-1.png");
  const eventLogPath = join(dir, "voice-events.jsonl");

  const transport = new VoiceFixtureTransport();
  let hasCodexAuth = true;
  const snapshot: DesktopContextSnapshot = {
    id: "ctx-voice-1",
    capturedAt: new Date().toISOString(),
    cursor: { x: 100, y: 100 },
    foregroundWindow: {
      hwnd: "0x1234",
      title: "Untitled - Notepad",
      processId: 123,
      processName: "notepad.exe",
      className: "Notepad",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    },
    windowUnderCursor: null,
    targetWindow: {
      hwnd: "0x1234",
      title: "Untitled - Notepad",
      processId: 123,
      processName: "notepad.exe",
      className: "Notepad",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    },
    monitors: [],
    screenshot: {
      imageId: "shot-1",
      kind: "window",
      filePath: shotPath,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      imageWidth: 1,
      imageHeight: 1,
    },
  };

  const server = new HarnessServer(
    { ...loadConfig({}), port: 0, hostToken: "voice-token", readOnly: false, agentEnabled: true, capturesDir },
    {
      modelSettings: new AgentModelSettings(join(dir, "settings.json"), () => {}),
      computerUseSettings: new ComputerUseSettings(join(dir, "computer-use.json"), () => {}),
      resourceSettings: new AgentResourceSettings(join(dir, "resources.json")),
      realtimeVoiceSettings: new RealtimeVoiceSettingsStore(join(dir, "realtime-voice.json"), () => {}),
      realtimeVoiceEventLogger: new RealtimeVoiceEventLogger(eventLogPath),
      hostClient: {
        getToolNames: async () => ["desktop.getContext"],
        getSnapshot: async () => ({ ok: true, result: snapshot }),
      } as unknown as HostClient,
      modelRuntimeFactory: async () => ({
        getAuth: async (provider: string) =>
          hasCodexAuth && provider === "openai-codex"
            ? { auth: { type: "api_key", apiKey: makeJwt() } }
            : undefined,
      }) as unknown as ModelRuntime,
      realtimeVoiceFetch: async () =>
        new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 }),
      createSession: async (options) =>
        new LiveAgentSession(transport, new AbortController(), options, undefined, undefined, () => true),
    },
  );

  await (await import("node:fs/promises")).mkdir(capturesDir, { recursive: true });
  await writeFile(shotPath, VALID_PNG_1X1);

  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "X-Harness-Token": "voice-token", "Content-Type": "application/json" };

  try {
    // Unauthorized checks
    assert.equal((await fetch(`${base}/settings/realtime-voice`)).status, 401);
    assert.equal((await fetch(`${base}/realtime-voice/calls`, { method: "POST", body: "{}" })).status, 401);

    // Settings GET / POST / reset
    const initialSettings = await (await fetch(`${base}/settings/realtime-voice`, { headers })).json() as {
      current: { voice: string; hotkeyEnabled: boolean; supportedVoices: string[] };
      authConfigured: boolean;
    };
    assert.equal(initialSettings.authConfigured, true);
    assert.equal(initialSettings.current.voice, "cove");
    assert.equal(initialSettings.current.hotkeyEnabled, true);
    assert.equal(initialSettings.current.supportedVoices.length, 25);

    const updatedResp = await fetch(`${base}/settings/realtime-voice`, {
      method: "POST",
      headers,
      body: JSON.stringify({ voice: "maple", hotkeyEnabled: false, systemPrompt: "Short desktop replies." }),
    });
    assert.equal(updatedResp.status, 200);
    const updatedJson = await updatedResp.json() as { current: { voice: string; hotkeyEnabled: boolean; systemPrompt: string } };
    assert.equal(updatedJson.current.voice, "maple");
    assert.equal(updatedJson.current.hotkeyEnabled, false);

    const resetResp = await fetch(`${base}/settings/realtime-voice/reset`, { method: "POST", headers });
    assert.equal(resetResp.status, 200);
    const resetJson = await resetResp.json() as { current: { voice: string; hotkeyEnabled: boolean } };
    assert.equal(resetJson.current.voice, "cove");
    assert.equal(resetJson.current.hotkeyEnabled, true);

    // Missing Codex OAuth returns 401 voice_auth
    hasCodexAuth = false;
    const unauthCall = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9", contextId: "ctx-voice-1" }),
    });
    assert.equal(unauthCall.status, 401);
    hasCodexAuth = true;

    // Create call succeeds and enforces single active call
    const callResp = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9", contextId: "ctx-voice-1", includeScreenshot: true }),
    });
    assert.equal(callResp.status, 200);
    const callData = await callResp.json() as { callId: string; invocationId: string; sdp: string };
    assert.ok(callData.callId);
    assert.ok(callData.sdp.includes("m=application"));

    const busyResp = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9" }),
    });
    assert.equal(busyResp.status, 409);

    // Start first delegation (stays streaming until we release it)
    const firstDelegationPromise = fetch(`${base}/realtime-voice/delegations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        itemId: "del-1",
        input: "Type hello in Notepad",
        providerEventSequence: 1,
        providerEventReceivedAt: new Date().toISOString(),
      }),
    });

    // Wait until transport enters streaming
    for (let i = 0; i < 50 && !transport.isStreaming; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(transport.isStreaming, true);
    assert.equal(transport.prompts.length, 1);
    assert.ok(transport.prompts[0]!.text.includes("Untitled - Notepad"));
    assert.equal((transport.prompts[0]!.options as { images?: unknown[] }).images?.length, 1);

    // Duplicate itemId is rejected
    const dupResp = await fetch(`${base}/realtime-voice/delegations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        itemId: "del-1",
        input: "something else",
        providerEventSequence: 2,
        providerEventReceivedAt: new Date().toISOString(),
      }),
    });
    assert.equal(dupResp.status, 400);

    // Second delegation steers active run and becomes sole reply owner
    const secondDelegationPromise = fetch(`${base}/realtime-voice/delegations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        itemId: "del-2",
        input: "Also add an exclamation mark",
        providerEventSequence: 3,
        providerEventReceivedAt: new Date().toISOString(),
      }),
    });

    for (let i = 0; i < 50 && transport.prompts.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((transport.prompts[1]!.options as { streamingBehavior?: string }).streamingBehavior, "steer");

    // Release the run -> first returns empty (superseded), second returns final text
    transport.releaseCurrentRun("Typed hello! in Notepad.");

    const firstEvents = parseSsePayload(await (await firstDelegationPromise).text());
    const secondEvents = parseSsePayload(await (await secondDelegationPromise).text());

    const events = [...firstEvents, ...secondEvents];
    assert.ok(firstEvents.some((e) => e.type === "activity" && e.activity === "thinking"));
    assert.ok(events.every((e) => e.type === "activity" || e.type === "done"));
    assert.doesNotMatch(JSON.stringify(events), /Inspecting|Opening the editor/);
    assert.deepEqual(events.filter((e) => e.type === "done" && e.text), [
      { type: "done", text: "Typed hello! in Notepad." },
    ]);
    assert.ok(firstEvents.some((e) => e.type === "activity" && e.activity === "cua_run_code"));
    assert.deepEqual(firstEvents.at(-1), { type: "done", text: "" });
    assert.deepEqual(secondEvents.at(-1), { type: "done", text: "Typed hello! in Notepad." });

    // Provider event logging
    const evResp = await fetch(`${base}/realtime-voice/provider-events`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        providerEventSequence: 4,
        providerEventReceivedAt: new Date().toISOString(),
        event: { type: "session.started" },
      }),
    });
    assert.equal(evResp.status, 200);
    const logged = await readFile(eventLogPath, "utf8");
    assert.ok(logged.includes("\"session.started\""));
    assert.ok(logged.includes("\"duplicate\""));

    // Stop revokes call and disposes owned voice session
    const stopResp = await fetch(`${base}/realtime-voice/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ callId: callData.callId }),
    });
    assert.equal(stopResp.status, 200);
    assert.equal(transport.disposed, true);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HarnessServer concurrent createCall executes one upstream fetch, returns 409 voice_busy, and releases on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-rv-concurrent-"));
  let fetchCalls = 0;
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  let shouldFail = false;

  const server = new HarnessServer(
    { ...loadConfig({}), port: 0, hostToken: "voice-token", readOnly: false, agentEnabled: false, capturesDir: join(dir, "captures") },
    {
      modelSettings: new AgentModelSettings(join(dir, "settings.json"), () => {}),
      computerUseSettings: new ComputerUseSettings(join(dir, "computer-use.json"), () => {}),
      resourceSettings: new AgentResourceSettings(join(dir, "resources.json")),
      realtimeVoiceSettings: new RealtimeVoiceSettingsStore(join(dir, "realtime-voice.json"), () => {}),
      realtimeVoiceEventLogger: null,
      hostClient: {
        getToolNames: async () => ["desktop.getContext"],
        getSnapshot: async () => ({ ok: false, error: { code: "not_found", message: "none" } }),
      } as unknown as HostClient,
      modelRuntimeFactory: async () => ({
        getAuth: async () => ({ auth: { type: "api_key", apiKey: makeJwt() } }),
      }) as unknown as ModelRuntime,
      realtimeVoiceFetch: async () => {
        fetchCalls++;
        if (shouldFail) {
          return new Response("upstream failure", { status: 500 });
        }
        await fetchGate;
        return new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 });
      },
    },
  );

  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "X-Harness-Token": "voice-token", "Content-Type": "application/json" };

  try {
    const req1 = fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9" }),
    });
    // Wait until req1 has entered realtimeVoiceFetch
    for (let i = 0; i < 50 && fetchCalls < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(fetchCalls, 1);

    const req2 = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9" }),
    });
    assert.equal(req2.status, 409);
    const req2Body = await req2.json() as { error: { code: string } };
    assert.equal(req2Body.error.code, "voice_busy");
    assert.equal(fetchCalls, 1);

    releaseFetch();
    const res1 = await req1;
    assert.equal(res1.status, 200);
    const call1 = await res1.json() as { callId: string };

    // Stop call1, then trigger a failed call setup and confirm pending slot is released.
    assert.equal((await fetch(`${base}/realtime-voice/stop`, { method: "POST", headers, body: JSON.stringify({ callId: call1.callId }) })).status, 200);
    shouldFail = true;
    const failedResp = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9" }),
    });
    assert.equal(failedResp.status, 502);

    shouldFail = false;
    const retryResp = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9" }),
    });
    assert.equal(retryResp.status, 200);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HarnessServer session boot survives first delegation disconnect and concurrent first delegations preserve context and steer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-rv-boot-"));
  const capturesDir = join(dir, "captures");
  const shotPath = join(capturesDir, "shot-boot.png");
  await (await import("node:fs/promises")).mkdir(capturesDir, { recursive: true });
  await writeFile(shotPath, VALID_PNG_1X1);

  const transport = new VoiceFixtureTransport();
  let createSessionCalls = 0;
  let bootSignal: AbortSignal | undefined;
  let releaseBoot!: () => void;
  const bootGate = new Promise<void>((resolve) => { releaseBoot = resolve; });

  const snapshot: DesktopContextSnapshot = {
    id: "ctx-boot",
    capturedAt: new Date().toISOString(),
    cursor: { x: 10, y: 10 },
    foregroundWindow: {
      hwnd: "0x4567",
      title: "Project - Blender",
      processId: 456,
      processName: "blender.exe",
      className: "GHOST_WindowClass",
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
    },
    windowUnderCursor: null,
    targetWindow: {
      hwnd: "0x4567",
      title: "Project - Blender",
      processId: 456,
      processName: "blender.exe",
      className: "GHOST_WindowClass",
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
    },
    monitors: [],
    screenshot: {
      imageId: "shot-boot",
      kind: "window",
      filePath: shotPath,
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
      imageWidth: 1,
      imageHeight: 1,
    },
  };

  const server = new HarnessServer(
    { ...loadConfig({}), port: 0, hostToken: "voice-token", readOnly: false, agentEnabled: true, capturesDir },
    {
      modelSettings: new AgentModelSettings(join(dir, "settings.json"), () => {}),
      computerUseSettings: new ComputerUseSettings(join(dir, "computer-use.json"), () => {}),
      resourceSettings: new AgentResourceSettings(join(dir, "resources.json")),
      realtimeVoiceSettings: new RealtimeVoiceSettingsStore(join(dir, "realtime-voice.json"), () => {}),
      realtimeVoiceEventLogger: null,
      hostClient: {
        getToolNames: async () => ["desktop.getContext"],
        getSnapshot: async () => ({ ok: true, result: snapshot }),
      } as unknown as HostClient,
      modelRuntimeFactory: async () => ({
        getAuth: async () => ({ auth: { type: "api_key", apiKey: makeJwt() } }),
      }) as unknown as ModelRuntime,
      realtimeVoiceFetch: async () =>
        new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 }),
      createSession: async (options) => {
        createSessionCalls++;
        bootSignal = options.signal;
        await bootGate;
        if (options.signal?.aborted) throw new Error("Boot aborted");
        return new LiveAgentSession(transport, new AbortController(), options, undefined, undefined, () => true);
      },
    },
  );

  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "X-Harness-Token": "voice-token", "Content-Type": "application/json" };

  try {
    const callResp = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9", contextId: "ctx-boot", includeScreenshot: true }),
    });
    assert.equal(callResp.status, 200);
    const callData = await callResp.json() as { callId: string };

    // Pre-warm should already have initiated createSession on a thread-scoped signal.
    for (let i = 0; i < 50 && createSessionCalls < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(createSessionCalls, 1);

    // Delegation 1 connects during boot, then disconnects (simulating superseding abortDelegation).
    const abortDel1 = new AbortController();
    const del1Promise = fetch(`${base}/realtime-voice/delegations`, {
      method: "POST",
      headers,
      signal: abortDel1.signal,
      body: JSON.stringify({
        callId: callData.callId,
        itemId: "boot-del-1",
        input: "First task during boot",
        providerEventSequence: 1,
        providerEventReceivedAt: new Date().toISOString(),
      }),
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    abortDel1.abort();
    await del1Promise;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(bootSignal?.aborted, false, "Disconnecting delegation 1 must not abort thread session boot");

    // Now race TWO concurrent delegations while boot completes so both enter first-prompt serialization together.
    const del2Promise = fetch(`${base}/realtime-voice/delegations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        itemId: "boot-del-2",
        input: "Add a cube",
        providerEventSequence: 2,
        providerEventReceivedAt: new Date().toISOString(),
      }),
    });
    const del3Promise = fetch(`${base}/realtime-voice/delegations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        itemId: "boot-del-3",
        input: "Make it blue",
        providerEventSequence: 3,
        providerEventReceivedAt: new Date().toISOString(),
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    releaseBoot();

    for (let i = 0; i < 80 && transport.prompts.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(createSessionCalls, 1);
    assert.equal(transport.prompts.length, 2);
    // First prompt must carry initial desktop context + screenshot and NOT be a steer.
    assert.equal((transport.prompts[0]!.options as { streamingBehavior?: string })?.streamingBehavior, undefined);
    assert.ok(transport.prompts[0]!.text.includes("Project - Blender"));
    assert.equal((transport.prompts[0]!.options as { images?: unknown[] })?.images?.length, 1);
    // Second prompt must steer rather than launching a concurrent primary prompt.
    assert.equal((transport.prompts[1]!.options as { streamingBehavior?: string })?.streamingBehavior, "steer");

    transport.releaseCurrentRun("Added a blue cube.");
    const del2Events = parseSsePayload(await (await del2Promise).text());
    const del3Events = parseSsePayload(await (await del3Promise).text());
    const allDone = [...del2Events, ...del3Events].filter((e) => e.type === "done");
    assert.deepEqual(allDone.filter((e) => e.text !== ""), [{ type: "done", text: "Added a blue cube." }]);
    assert.deepEqual(allDone.filter((e) => e.text === ""), [{ type: "done", text: "" }]);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HarnessServer delegation timeout aborts Pi and emits SSE error event", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-rv-timeout-"));
  const transport = new VoiceFixtureTransport();

  const server = new HarnessServer(
    { ...loadConfig({}), port: 0, hostToken: "voice-token", readOnly: false, agentEnabled: true, capturesDir: join(dir, "captures") },
    {
      modelSettings: new AgentModelSettings(join(dir, "settings.json"), () => {}),
      computerUseSettings: new ComputerUseSettings(join(dir, "computer-use.json"), () => {}),
      resourceSettings: new AgentResourceSettings(join(dir, "resources.json")),
      realtimeVoiceSettings: new RealtimeVoiceSettingsStore(join(dir, "realtime-voice.json"), () => {}),
      realtimeVoiceEventLogger: null,
      realtimeVoiceDelegationTimeoutMs: 80,
      hostClient: {
        getToolNames: async () => ["desktop.getContext"],
        getSnapshot: async () => ({ ok: false, error: { code: "not_found", message: "none" } }),
      } as unknown as HostClient,
      modelRuntimeFactory: async () => ({
        getAuth: async () => ({ auth: { type: "api_key", apiKey: makeJwt() } }),
      }) as unknown as ModelRuntime,
      realtimeVoiceFetch: async () =>
        new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 }),
      createSession: async (options) =>
        new LiveAgentSession(transport, new AbortController(), options, undefined, undefined, () => true),
    },
  );

  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "X-Harness-Token": "voice-token", "Content-Type": "application/json" };

  try {
    const callData = await (await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9" }),
    })).json() as { callId: string };

    const delResp = await fetch(`${base}/realtime-voice/delegations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        itemId: "timeout-del-1",
        input: "Long stuck task",
        providerEventSequence: 1,
        providerEventReceivedAt: new Date().toISOString(),
      }),
    });
    const events = parseSsePayload(await delResp.text());
    assert.ok(transport.abortCalls >= 1, `Expected transport.abort() on timeout, got ${transport.abortCalls}`);
    const last = events.at(-1);
    assert.equal(last?.type, "error");
    assert.match(String(last?.message ?? ""), /timed out/i);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HarnessServer shared-thread mutual exclusion and stop interrupting active voice delegation without disposing thread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-rv-shared-"));
  const transport = new VoiceFixtureTransport();
  const snapshot: DesktopContextSnapshot = {
    id: "ctx-shared",
    capturedAt: new Date().toISOString(),
    cursor: { x: 0, y: 0 },
    foregroundWindow: null,
    windowUnderCursor: null,
    targetWindow: null,
    monitors: [],
  };

  const server = new HarnessServer(
    { ...loadConfig({}), port: 0, hostToken: "voice-token", readOnly: false, agentEnabled: true, capturesDir: join(dir, "captures") },
    {
      modelSettings: new AgentModelSettings(join(dir, "settings.json"), () => {}),
      computerUseSettings: new ComputerUseSettings(join(dir, "computer-use.json"), () => {}),
      resourceSettings: new AgentResourceSettings(join(dir, "resources.json")),
      realtimeVoiceSettings: new RealtimeVoiceSettingsStore(join(dir, "realtime-voice.json"), () => {}),
      realtimeVoiceEventLogger: null,
      hostClient: {
        getToolNames: async () => ["desktop.getContext"],
        getSnapshot: async () => ({ ok: true, result: snapshot }),
      } as unknown as HostClient,
      modelRuntimeFactory: async () => ({
        getAuth: async () => ({ auth: { type: "api_key", apiKey: makeJwt() } }),
      }) as unknown as ModelRuntime,
      realtimeVoiceFetch: async () =>
        new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 }),
      createSession: async (options) =>
        new LiveAgentSession(transport, new AbortController(), options, undefined, undefined, () => true),
    },
  );

  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "X-Harness-Token": "voice-token", "Content-Type": "application/json" };

  try {
    // 1. Start a retained text invocation.
    const invResp = await fetch(`${base}/invoke`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        invocationId: "shared-thread-1",
        contextId: "ctx-shared",
        prompt: "Initial text prompt",
        retainSession: true,
        includeScreenshot: false,
      }),
    });
    assert.equal(invResp.status, 202);

    // Wait for text invocation to enter streaming
    for (let i = 0; i < 50 && !transport.isStreaming; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(transport.isStreaming, true);

    // Attaching a voice call while the text invocation is running must return 409 voice_busy.
    const busyAttach = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9", invocationId: "shared-thread-1" }),
    });
    assert.equal(busyAttach.status, 409);
    assert.equal(((await busyAttach.json()) as { error: { code: string } }).error.code, "voice_busy");

    // Finish text invocation so the retained thread is idle.
    transport.releaseCurrentRun("Initial text done.");
    for (let i = 0; i < 50; i++) {
      const status = await (await fetch(`${base}/invocations/shared-thread-1`, { headers })).json() as { state: string };
      if (status.state === "completed") break;
      await new Promise((r) => setTimeout(r, 10));
    }

    // 2. Attach voice call to the existing shared thread (ownedThread = false).
    const attachResp = await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9", invocationId: "shared-thread-1" }),
    });
    assert.equal(attachResp.status, 200);
    const callData = await attachResp.json() as { callId: string; invocationId: string };
    assert.equal(callData.invocationId, "shared-thread-1");

    // Follow-up text prompt on the shared thread must be rejected with 409 not_idle while voice call is active.
    const followupResp = await fetch(`${base}/invocations/shared-thread-1/followup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Follow-up during active voice call" }),
    });
    assert.equal(followupResp.status, 409);
    assert.equal(((await followupResp.json()) as { error: { code: string } }).error.code, "not_idle");

    // 3. Start a voice delegation on the shared thread, then POST /realtime-voice/stop.
    const delPromise = fetch(`${base}/realtime-voice/delegations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        itemId: "shared-del-1",
        input: "Voice task on shared thread",
        providerEventSequence: 1,
        providerEventReceivedAt: new Date().toISOString(),
      }),
    });
    for (let i = 0; i < 50 && !transport.isStreaming; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(transport.isStreaming, true);

    const stopResp = await fetch(`${base}/realtime-voice/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ callId: callData.callId }),
    });
    assert.equal(stopResp.status, 200);

    const delEvents = parseSsePayload(await (await delPromise).text());
    assert.ok(transport.abortCalls >= 1, "Stopping a shared-thread voice call must interrupt active Pi delegation");
    assert.equal(transport.disposed, false, "Stopping a shared-thread voice call must not dispose the shared thread");
    assert.equal(delEvents.at(-1)?.type, "error");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HarnessServer provider-events refreshes call TTL so active voice conversation does not expire", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-rv-ttl-"));
  let clock = 1_000;
  const coordinator = new RealtimeVoiceCoordinator({
    now: () => clock,
    callTtlMs: 5_000,
  });

  const server = new HarnessServer(
    { ...loadConfig({}), port: 0, hostToken: "voice-token", readOnly: false, agentEnabled: false, capturesDir: join(dir, "captures") },
    {
      now: () => clock,
      realtimeVoiceCoordinator: coordinator,
      modelSettings: new AgentModelSettings(join(dir, "settings.json"), () => {}),
      computerUseSettings: new ComputerUseSettings(join(dir, "computer-use.json"), () => {}),
      resourceSettings: new AgentResourceSettings(join(dir, "resources.json")),
      realtimeVoiceSettings: new RealtimeVoiceSettingsStore(join(dir, "realtime-voice.json"), () => {}),
      realtimeVoiceEventLogger: null,
      hostClient: {
        getToolNames: async () => ["desktop.getContext"],
        getSnapshot: async () => ({ ok: false, error: { code: "not_found", message: "none" } }),
      } as unknown as HostClient,
      modelRuntimeFactory: async () => ({
        getAuth: async () => ({ auth: { type: "api_key", apiKey: makeJwt() } }),
      }) as unknown as ModelRuntime,
      realtimeVoiceFetch: async () =>
        new Response("v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", { status: 200 }),
    },
  );

  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "X-Harness-Token": "voice-token", "Content-Type": "application/json" };

  try {
    const callData = await (await fetch(`${base}/realtime-voice/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nm=audio 9" }),
    })).json() as { callId: string };

    // Advance 4s (before 5s TTL) and send a provider event -> refreshes lastActiveAt to 5_000.
    clock = 5_000;
    const ev1 = await fetch(`${base}/realtime-voice/provider-events`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        providerEventSequence: 1,
        providerEventReceivedAt: new Date(clock).toISOString(),
        event: { type: "response.done" },
      }),
    });
    assert.equal(ev1.status, 200);

    // Advance past original 6_000 expiry (to 8_000, still within 5_000 + 5_000 = 10_000).
    clock = 8_000;
    assert.equal(coordinator.pruneExpired().length, 0);
    assert.ok(coordinator.activeCall());

    const ev2 = await fetch(`${base}/realtime-voice/provider-events`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        callId: callData.callId,
        providerEventSequence: 2,
        providerEventReceivedAt: new Date(clock).toISOString(),
        event: { type: "response.done" },
      }),
    });
    assert.equal(ev2.status, 200);

    // Advance well past TTL without activity -> prunes cleanly.
    clock = 20_000;
    assert.equal(coordinator.pruneExpired().length, 1);
    assert.equal(coordinator.activeCall(), undefined);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
