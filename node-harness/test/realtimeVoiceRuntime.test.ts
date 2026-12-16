import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

interface VoiceRuntimeModule {
  parseDelegationCreated(event: unknown): { itemId: string; input: string } | null;
  chunkText(text: string, maxBytes?: number): string[];
  appendDelegationChunks(
    sink: { send(message: unknown): boolean },
    itemId: string,
    channel: string,
    text: string,
    maxBytes?: number,
  ): void;
  createRealtimeEventRouter(options: {
    sink: { send(message: unknown): boolean };
    delegationHost: { dispatch(itemId: string, input: string, seq: number, at: string): void; dispose(): void };
    onInfo(msg: string): void;
    onProviderEvent?(event: Record<string, unknown>, seq: number, at: string): void;
    onSessionStarted?(): void;
    onError?(detail: string): void;
  }): { handleMessage(msg: unknown): void; dispose(): void };
  createRealtimeWebRtcSession(
    options: {
      surface?: unknown;
      initialMuted?: boolean;
      iceTimeoutMs?: number;
      setup(sdp: string): Promise<{ callId: string; sdp: string }>;
    },
    callbacks: {
      onInfo(msg: string): void;
      onMessage(data: unknown): void;
      onOpen?(): void;
      onClose?(reason?: string): void;
      onClosed?(reason?: string): void;
      onError?(detail: string): void;
      onRemoteAudio?(stream: unknown): void;
    },
  ): {
    start(): Promise<{ callId: string; sdp: string } | null>;
    stop(): void;
    send(message: unknown): boolean;
    setMuted(muted: boolean): void;
    readonly active: boolean;
    readonly muted: boolean;
    readonly isDataChannelOpen: boolean;
  };
  createVoiceRuntimeController(options: {
    postMessage(msg: Record<string, unknown>): void;
    surface?: unknown;
  }): { handleHostMessage(msg: Record<string, unknown>): void; dispose(): void };
}

const runtimeUrl = pathToFileURL(
  resolve(import.meta.dirname, "../../host-dotnet/WindowsHarness.Host/Voice/Runtime/voice-runtime.js"),
).href;
const {
  appendDelegationChunks,
  chunkText,
  createRealtimeEventRouter,
  createRealtimeWebRtcSession,
  createVoiceRuntimeController,
  parseDelegationCreated,
} = (await import(runtimeUrl)) as VoiceRuntimeModule;

test("voice-runtime parses valid client delegations and ignores malformed items", () => {
  assert.deepEqual(
    parseDelegationCreated({
      type: "delegation.created",
      item: {
        id: "item-1",
        type: "delegation",
        target: "client",
        content: [
          { type: "input_text", text: "Open " },
          { type: "ignored", text: "nope" },
          { type: "input_text", text: "Notepad" },
        ],
      },
    }),
    { itemId: "item-1", input: "Open Notepad" },
  );

  assert.equal(parseDelegationCreated({ item: { id: "x", type: "delegation", target: "server", content: [{ type: "input_text", text: "hi" }] } }), null);
  assert.equal(parseDelegationCreated({ item: { id: "", type: "delegation", target: "client", content: [{ type: "input_text", text: "hi" }] } }), null);
  assert.equal(parseDelegationCreated({ item: { id: "x", type: "delegation", target: "client", content: [] } }), null);
});

test("voice-runtime chunks UTF-8 text safely within byte bounds", () => {
  const emoji = "🚀".repeat(4); // 16 UTF-8 bytes
  const chunks = chunkText(emoji, 10);
  assert.deepEqual(chunks, ["🚀🚀", "🚀🚀"]);
  for (const chunk of chunks) {
    assert.ok(new TextEncoder().encode(chunk).byteLength <= 10);
  }

  const sent: unknown[] = [];
  appendDelegationChunks({ send: (m) => { sent.push(m); return true; } }, "del-1", "speakable", emoji, 10);
  assert.equal(sent.length, 2);
});

test("voice-runtime event router filters noisy events and dispatches delegations", () => {
  const logged: string[] = [];
  const dispatched: Array<{ itemId: string; input: string }> = [];
  const infos: string[] = [];

  const router = createRealtimeEventRouter({
    sink: { send: () => true },
    delegationHost: {
      dispatch: (itemId: string, input: string) => dispatched.push({ itemId, input }),
      dispose: () => undefined,
    },
    onInfo: (msg: string) => infos.push(msg),
    onProviderEvent: (ev: Record<string, unknown>) => logged.push(String(ev.type)),
  });

  router.handleMessage("not json");
  router.handleMessage(JSON.stringify({ type: "turn.delta" }));
  router.handleMessage(JSON.stringify({ type: "session.started" }));
  router.handleMessage(JSON.stringify({
    type: "delegation.created",
    item: { id: "d-1", type: "delegation", target: "client", content: [{ type: "input_text", text: "Check logs" }] },
  }));

  assert.deepEqual(logged, ["session.started", "delegation.created"]);
  assert.deepEqual(dispatched, [{ itemId: "d-1", input: "Check logs" }]);
  assert.ok(infos.some((line) => line.includes("bad realtime")));
});

test("voice-runtime controller orchestrates WebRTC setup, mute, delegation superseding, and stop", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const sentOnChannel: Array<Record<string, unknown>> = [];
  const track = { enabled: true, stopped: false, stop() { this.stopped = true; } };
  let channel!: {
    readyState: string;
    onmessage?: (e: { data: string }) => void;
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    send: (raw: string) => void;
  };
  let peerClosed = false;

  const surface = {
    getUserMedia: async () => ({
      getAudioTracks: () => [track],
      getTracks: () => [track],
    }),
    createPeerConnection: () => ({
      iceGatheringState: "complete",
      connectionState: "connected",
      localDescription: { sdp: "v=0\r\nm=audio 9" },
      addTrack: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      createDataChannel: () => {
        channel = {
          readyState: "open",
          send: (raw: string) => sentOnChannel.push(JSON.parse(raw) as Record<string, unknown>),
        };
        return channel;
      },
      createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
      setLocalDescription: async () => undefined,
      setRemoteDescription: async () => undefined,
      close: () => { peerClosed = true; },
    }),
    createAudio: () => ({
      setStream: () => undefined,
      play: async () => undefined,
      clear: () => undefined,
    }),
  };

  const controller = createVoiceRuntimeController({
    postMessage: (msg: Record<string, unknown>) => posted.push(msg),
    surface,
  });

  controller.handleHostMessage({ type: "start" });
  await new Promise((r) => setTimeout(r, 10));

  const setupReq = posted.find((m) => m.type === "setupCall");
  assert.ok(setupReq);

  controller.handleHostMessage({
    type: "setupCallResult",
    requestId: setupReq.requestId,
    ok: true,
    callId: "call-42",
    sdp: "v=0\r\nm=audio 9\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.ok(posted.some((m) => m.type === "state" && m.status === "listening" && m.callId === "call-42"));

  // Mute toggles track.enabled
  controller.handleHostMessage({ type: "setMuted", muted: true });
  assert.equal(track.enabled, false);
  controller.handleHostMessage({ type: "setMuted", muted: false });
  assert.equal(track.enabled, true);

  // Delegation 1 arrives
  channel.onmessage?.({
    data: JSON.stringify({
      type: "delegation.created",
      item: { id: "d-1", type: "delegation", target: "client", content: [{ type: "input_text", text: "Open Notepad" }] },
    }),
  });
  assert.ok(posted.some((m) => m.type === "startDelegation" && m.itemId === "d-1"));

  // Duplicate active input under new itemId gets duplicate commentary and no startDelegation
  channel.onmessage?.({
    data: JSON.stringify({
      type: "delegation.created",
      item: { id: "d-dup", type: "delegation", target: "client", content: [{ type: "input_text", text: "Open Notepad" }] },
    }),
  });
  assert.equal(posted.filter((m) => m.type === "startDelegation" && m.itemId === "d-dup").length, 0);
  assert.ok(sentOnChannel.some((m) => m.delegation_item_id === "d-dup" && String((m.content as Array<{ text: string }>)[0]?.text).includes("Duplicate request")));

  // Delegation 2 supersedes Delegation 1
  channel.onmessage?.({
    data: JSON.stringify({
      type: "delegation.created",
      item: { id: "d-2", type: "delegation", target: "client", content: [{ type: "input_text", text: "Type hello" }] },
    }),
  });
  assert.ok(sentOnChannel.some((m) => m.delegation_item_id === "d-1" && String((m.content as Array<{ text: string }>)[0]?.text).includes("[SUPERSEDED]")));
  assert.ok(posted.some((m) => m.type === "abortDelegation" && m.itemId === "d-1"));

  // Legacy progress and the superseded answer must never reach the provider.
  const before = sentOnChannel.length;
  controller.handleHostMessage({ type: "delegationDelta", itemId: "d-2", channel: "speakable", delta: "Progress" });
  controller.handleHostMessage({ type: "delegationDone", itemId: "d-1", text: "Old answer" });
  assert.equal(sentOnChannel.length, before);

  // Done on d-2 appends [COMPLETE] commentary + speakable text
  controller.handleHostMessage({ type: "delegationDone", itemId: "d-2", text: "Done typing hello." });
  assert.ok(sentOnChannel.some((m) => m.delegation_item_id === "d-2" && m.channel === "speakable" && (m.content as Array<{ text: string }>)[0]?.text === "Done typing hello."));

  assert.deepEqual(sentOnChannel.slice(before).map((m) => m.channel), ["commentary", "speakable"]);
  channel.onmessage?.({
    data: JSON.stringify({
      type: "delegation.created",
      item: { id: "d-3", type: "delegation", target: "client", content: [{ type: "input_text", text: "Try again" }] },
    }),
  });
  controller.handleHostMessage({ type: "delegationError", itemId: "d-3", message: "Window closed" });
  assert.match(JSON.stringify(sentOnChannel.at(-2)), /\[FAILED\]/);
  assert.equal(sentOnChannel.at(-1)?.channel, "speakable");
  assert.match(JSON.stringify(sentOnChannel.at(-1)), /Window closed/);

  // Stop sends session.close and stops mic
  controller.handleHostMessage({ type: "stop" });
  assert.ok(sentOnChannel.some((m) => m.type === "session.close"));
  assert.equal(track.stopped, true);
  assert.equal(peerClosed, true);
});

interface MockTrack {
  enabled: boolean;
  stopped: boolean;
  stop(): void;
}

interface MockChannel {
  readyState: string;
  bufferedAmount?: number;
  onmessage?: (e: { data: string }) => void;
  onopen?: () => void;
  onclose?: () => void;
  onerror?: (e?: { error?: { message?: string }; message?: string }) => void;
  send: (raw: string) => void;
  close?: () => void;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockTrack(): MockTrack {
  return {
    enabled: true,
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
}

function tick(ms = 10) {
  return new Promise((r) => setTimeout(r, ms));
}

test("voice-runtime stops mic tracks and suppresses setupCall when stopped during pending getUserMedia", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const gumDeferred = createDeferred<{ getAudioTracks(): MockTrack[]; getTracks(): MockTrack[] }>();
  const track1 = createMockTrack();
  const track2 = createMockTrack();
  let peerCreated = false;

  const surface = {
    getUserMedia: () => gumDeferred.promise,
    createPeerConnection: () => {
      peerCreated = true;
      throw new Error("should not create peer connection after stop");
    },
    createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
  };

  const controller = createVoiceRuntimeController({
    postMessage: (msg) => posted.push(msg),
    surface,
  });

  controller.handleHostMessage({ type: "start" });
  controller.handleHostMessage({ type: "stop" });

  gumDeferred.resolve({
    getAudioTracks: () => [track1, track2],
    getTracks: () => [track1, track2],
  });
  await tick();

  assert.equal(track1.stopped, true);
  assert.equal(track2.stopped, true);
  assert.equal(peerCreated, false);
  assert.equal(posted.some((m) => m.type === "setupCall"), false);
  assert.equal(posted.some((m) => m.type === "state" && (m.status === "listening" || m.status === "muted")), false);
  assert.equal(posted.some((m) => m.type === "error"), false);
});

test("voice-runtime cleans up ICE gathering listener/timer and skips setupCall when stopped during ICE gathering", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const track = createMockTrack();
  const iceListeners = new Set<() => void>();
  let peerClosed = false;
  let addCount = 0;
  let removeCount = 0;

  const peer = {
    iceGatheringState: "gathering",
    connectionState: "new",
    localDescription: { sdp: "v=0\r\nm=audio 9" },
    addTrack: () => undefined,
    addEventListener: (event: string, fn: () => void) => {
      if (event === "icegatheringstatechange") {
        addCount += 1;
        iceListeners.add(fn);
      }
    },
    removeEventListener: (event: string, fn: () => void) => {
      if (event === "icegatheringstatechange") {
        removeCount += 1;
        iceListeners.delete(fn);
      }
    },
    createDataChannel: (): MockChannel => ({
      readyState: "connecting",
      send: () => undefined,
    }),
    createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
    setLocalDescription: async () => undefined,
    setRemoteDescription: async () => undefined,
    close: () => {
      peerClosed = true;
    },
  };

  const surface = {
    getUserMedia: async () => ({
      getAudioTracks: () => [track],
      getTracks: () => [track],
    }),
    createPeerConnection: () => peer,
    createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
  };

  const controller = createVoiceRuntimeController({
    postMessage: (msg) => posted.push(msg),
    surface,
  });

  controller.handleHostMessage({ type: "start" });
  await tick();

  assert.equal(addCount, 1);
  assert.equal(iceListeners.size, 1);

  controller.handleHostMessage({ type: "stop" });
  assert.equal(removeCount, 1);
  assert.equal(iceListeners.size, 0);
  assert.equal(track.stopped, true);
  assert.equal(peerClosed, true);

  peer.iceGatheringState = "complete";
  await tick();

  assert.equal(posted.some((m) => m.type === "setupCall"), false);
  assert.equal(posted.some((m) => m.type === "state" && m.status === "listening"), false);
  assert.equal(posted.some((m) => m.type === "error"), false);
});

test("voice-runtime stale startup resolving after stop and restart cleans up only itself and keeps newer call alive", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const gum1 = createDeferred<{ getAudioTracks(): MockTrack[]; getTracks(): MockTrack[] }>();
  const track1 = createMockTrack();
  const track2 = createMockTrack();
  const peerState = { closed1: false, closed2: false };
  let channel2!: MockChannel;
  let callCount = 0;

  const surface = {
    getUserMedia: () => {
      callCount += 1;
      if (callCount === 1) return gum1.promise;
      return Promise.resolve({
        getAudioTracks: () => [track2],
        getTracks: () => [track2],
      });
    },
    createPeerConnection: () => {
      const idx = callCount;
      return {
        iceGatheringState: "complete",
        connectionState: "connected",
        localDescription: { sdp: `v=0\r\nattempt=${idx}` },
        addTrack: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        createDataChannel: (): MockChannel => {
          const ch: MockChannel = {
            readyState: "open",
            send: () => undefined,
          };
          if (idx === 2) channel2 = ch;
          return ch;
        },
        createOffer: async () => ({ type: "offer", sdp: `v=0\r\nattempt=${idx}` }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: async () => undefined,
        close: () => {
          if (idx === 1) peerState.closed1 = true;
          if (idx === 2) peerState.closed2 = true;
        },
      };
    },
    createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
  };

  const controller = createVoiceRuntimeController({
    postMessage: (msg) => posted.push(msg),
    surface,
  });

  // Start call 1 (stuck in getUserMedia), stop, then start call 2.
  controller.handleHostMessage({ type: "start" });
  controller.handleHostMessage({ type: "stop" });
  controller.handleHostMessage({ type: "start" });
  await tick();

  const setupReq = posted.find((m) => m.type === "setupCall");
  assert.ok(setupReq);
  controller.handleHostMessage({
    type: "setupCallResult",
    requestId: setupReq.requestId,
    ok: true,
    callId: "call-2",
    sdp: "v=0\r\nm=audio 9\r\n",
  });
  await tick();

  assert.ok(posted.some((m) => m.type === "state" && m.status === "listening" && m.callId === "call-2"));

  // Now stale call 1's getUserMedia resolves.
  gum1.resolve({
    getAudioTracks: () => [track1],
    getTracks: () => [track1],
  });
  await tick();

  // Stale mic track stopped; newer call completely untouched.
  assert.equal(track1.stopped, true);
  assert.equal(track2.stopped, false);
  assert.equal(peerState.closed2, false);

  // Newer call still dispatches delegations under call-2.
  channel2.onmessage?.({
    data: JSON.stringify({
      type: "delegation.created",
      item: { id: "d-new", type: "delegation", target: "client", content: [{ type: "input_text", text: "Still alive" }] },
    }),
  });
  assert.ok(posted.some((m) => m.type === "startDelegation" && m.callId === "call-2" && m.itemId === "d-new"));

  controller.dispose();
});

test("voice-runtime stale setRemoteDescription resolving after restart does not teardown newer call", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const srd1 = createDeferred<void>();
  const track1 = createMockTrack();
  const track2 = createMockTrack();
  let peer1Closed = false;
  let peer2Closed = false;
  let attempt = 0;

  const surface = {
    getUserMedia: async () => {
      attempt += 1;
      const t = attempt === 1 ? track1 : track2;
      return { getAudioTracks: () => [t], getTracks: () => [t] };
    },
    createPeerConnection: () => {
      const myAttempt = attempt;
      return {
        iceGatheringState: "complete",
        connectionState: "connected",
        localDescription: { sdp: "v=0\r\nm=audio 9" },
        addTrack: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        createDataChannel: (): MockChannel => ({ readyState: "open", send: () => undefined }),
        createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: () => (myAttempt === 1 ? srd1.promise : Promise.resolve()),
        close: () => {
          if (myAttempt === 1) peer1Closed = true;
          if (myAttempt === 2) peer2Closed = true;
        },
      };
    },
    createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
  };

  const controller = createVoiceRuntimeController({
    postMessage: (msg) => posted.push(msg),
    surface,
  });

  controller.handleHostMessage({ type: "start" });
  await tick();
  const setup1 = posted.find((m) => m.type === "setupCall");
  assert.ok(setup1);
  controller.handleHostMessage({
    type: "setupCallResult",
    requestId: setup1.requestId,
    ok: true,
    callId: "call-1",
    sdp: "v=0\r\nm=audio 9\r\n",
  });
  await tick();

  // Restart while attempt 1 is stuck inside setRemoteDescription.
  controller.handleHostMessage({ type: "stop" });
  controller.handleHostMessage({ type: "start" });
  await tick();

  const setup2 = posted.filter((m) => m.type === "setupCall")[1];
  assert.ok(setup2);
  controller.handleHostMessage({
    type: "setupCallResult",
    requestId: setup2.requestId,
    ok: true,
    callId: "call-2",
    sdp: "v=0\r\nm=audio 9\r\n",
  });
  await tick();

  assert.ok(posted.some((m) => m.type === "state" && m.status === "listening" && m.callId === "call-2"));

  // Now attempt 1's setRemoteDescription finally settles.
  srd1.resolve();
  await tick();

  assert.equal(track1.stopped, true);
  assert.equal(peer1Closed, true);
  assert.equal(track2.stopped, false);
  assert.equal(peer2Closed, false);
  assert.equal(posted.some((m) => m.type === "state" && m.callId === "call-1"), false);

  controller.dispose();
});

test("voice-runtime honors initial muted: true on start and setMuted during Connecting before getUserMedia resolves", async () => {
  // Case 1: start with muted: true
  {
    const posted: Array<Record<string, unknown>> = [];
    const track = createMockTrack();
    let trackEnabledAtSetup: boolean | undefined;

    const surface = {
      getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
      createPeerConnection: () => ({
        iceGatheringState: "complete",
        connectionState: "connected",
        localDescription: { sdp: "v=0\r\nm=audio 9" },
        addTrack: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        createDataChannel: (): MockChannel => ({ readyState: "open", send: () => undefined }),
        createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: async () => undefined,
        close: () => undefined,
      }),
      createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
    };

    const controller = createVoiceRuntimeController({
      postMessage: (msg) => {
        if (msg.type === "setupCall") trackEnabledAtSetup = track.enabled;
        posted.push(msg);
      },
      surface,
    });

    controller.handleHostMessage({ type: "start", muted: true });
    await tick();

    assert.equal(trackEnabledAtSetup, false);
    assert.equal(track.enabled, false);

    const setupReq = posted.find((m) => m.type === "setupCall");
    assert.ok(setupReq);
    controller.handleHostMessage({
      type: "setupCallResult",
      requestId: setupReq.requestId,
      ok: true,
      callId: "call-muted-start",
      sdp: "v=0\r\nm=audio 9\r\n",
    });
    await tick();

    assert.ok(
      posted.some((m) => m.type === "state" && m.status === "muted" && m.callId === "call-muted-start" && m.muted === true),
    );
    assert.equal(posted.some((m) => m.type === "state" && m.status === "listening"), false);
    controller.dispose();
  }

  // Case 2: setMuted arrives during Connecting while getUserMedia is pending
  {
    const posted: Array<Record<string, unknown>> = [];
    const gum = createDeferred<{ getAudioTracks(): MockTrack[]; getTracks(): MockTrack[] }>();
    const track = createMockTrack();

    const surface = {
      getUserMedia: () => gum.promise,
      createPeerConnection: () => ({
        iceGatheringState: "complete",
        connectionState: "connected",
        localDescription: { sdp: "v=0\r\nm=audio 9" },
        addTrack: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        createDataChannel: (): MockChannel => ({ readyState: "open", send: () => undefined }),
        createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: async () => undefined,
        close: () => undefined,
      }),
      createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
    };

    const controller = createVoiceRuntimeController({
      postMessage: (msg) => posted.push(msg),
      surface,
    });

    controller.handleHostMessage({ type: "start" });
    controller.handleHostMessage({ type: "setMuted", muted: true });
    // Should not emit ready state while still connecting.
    assert.equal(posted.some((m) => m.type === "state" && (m.status === "muted" || m.status === "listening")), false);

    gum.resolve({ getAudioTracks: () => [track], getTracks: () => [track] });
    await tick();

    assert.equal(track.enabled, false);
    const setupReq = posted.find((m) => m.type === "setupCall");
    assert.ok(setupReq);
    controller.handleHostMessage({
      type: "setupCallResult",
      requestId: setupReq.requestId,
      ok: true,
      callId: "call-muted-mid",
      sdp: "v=0\r\nm=audio 9\r\n",
    });
    await tick();

    assert.ok(
      posted.some((m) => m.type === "state" && m.status === "muted" && m.callId === "call-muted-mid" && m.muted === true),
    );
    assert.equal(posted.some((m) => m.type === "state" && m.status === "listening"), false);
    controller.dispose();
  }
});

test("voice-runtime defers listening state until data channel opens or session.started arrives", async () => {
  // Case 1: waits for channel.onopen
  {
    const posted: Array<Record<string, unknown>> = [];
    const track = createMockTrack();
    let channel!: MockChannel;

    const surface = {
      getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
      createPeerConnection: () => ({
        iceGatheringState: "complete",
        connectionState: "connecting",
        localDescription: { sdp: "v=0\r\nm=audio 9" },
        addTrack: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        createDataChannel: (): MockChannel => {
          channel = { readyState: "connecting", send: () => undefined };
          return channel;
        },
        createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: async () => undefined,
        close: () => undefined,
      }),
      createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
    };

    const controller = createVoiceRuntimeController({
      postMessage: (msg) => posted.push(msg),
      surface,
    });

    controller.handleHostMessage({ type: "start" });
    await tick();

    const setupReq = posted.find((m) => m.type === "setupCall");
    assert.ok(setupReq);
    controller.handleHostMessage({
      type: "setupCallResult",
      requestId: setupReq.requestId,
      ok: true,
      callId: "call-deferred",
      sdp: "v=0\r\nm=audio 9\r\n",
    });
    await tick();

    // Must NOT emit listening while channel is still connecting.
    assert.equal(posted.some((m) => m.type === "state" && m.status === "listening"), false);

    channel.readyState = "open";
    channel.onopen?.();
    assert.equal(
      posted.filter((m) => m.type === "state" && m.status === "listening" && m.callId === "call-deferred").length,
      1,
    );

    // Subsequent session.started must not emit duplicate listening state.
    channel.onmessage?.({ data: JSON.stringify({ type: "session.started" }) });
    assert.equal(
      posted.filter((m) => m.type === "state" && m.status === "listening" && m.callId === "call-deferred").length,
      1,
    );

    controller.dispose();
  }

  // Case 2: session.started triggers ready even before onopen fires
  {
    const posted: Array<Record<string, unknown>> = [];
    const track = createMockTrack();
    let channel!: MockChannel;

    const surface = {
      getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
      createPeerConnection: () => ({
        iceGatheringState: "complete",
        connectionState: "connecting",
        localDescription: { sdp: "v=0\r\nm=audio 9" },
        addTrack: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        createDataChannel: (): MockChannel => {
          channel = { readyState: "connecting", send: () => undefined };
          return channel;
        },
        createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: async () => undefined,
        close: () => undefined,
      }),
      createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
    };

    const controller = createVoiceRuntimeController({
      postMessage: (msg) => posted.push(msg),
      surface,
    });

    controller.handleHostMessage({ type: "start" });
    await tick();
    const setupReq = posted.find((m) => m.type === "setupCall");
    assert.ok(setupReq);
    controller.handleHostMessage({
      type: "setupCallResult",
      requestId: setupReq.requestId,
      ok: true,
      callId: "call-session-started",
      sdp: "v=0\r\nm=audio 9\r\n",
    });
    await tick();

    assert.equal(posted.some((m) => m.type === "state" && m.status === "listening"), false);
    channel.onmessage?.({ data: JSON.stringify({ type: "session.started" }) });
    assert.equal(
      posted.filter((m) => m.type === "state" && m.status === "listening" && m.callId === "call-session-started").length,
      1,
    );
    controller.dispose();
  }
});

test("voice-runtime surfaces data-channel onclose, onerror, and upstream provider errors with details", async () => {
  async function startActiveCall() {
    const posted: Array<Record<string, unknown>> = [];
    const track = createMockTrack();
    let channel!: MockChannel;
    const surface = {
      getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
      createPeerConnection: () => ({
        iceGatheringState: "complete",
        connectionState: "connected",
        localDescription: { sdp: "v=0\r\nm=audio 9" },
        addTrack: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        createDataChannel: (): MockChannel => {
          channel = { readyState: "open", send: () => undefined };
          return channel;
        },
        createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: async () => undefined,
        close: () => undefined,
      }),
      createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
    };

    const controller = createVoiceRuntimeController({
      postMessage: (msg) => posted.push(msg),
      surface,
    });
    controller.handleHostMessage({ type: "start" });
    await tick();
    const setupReq = posted.find((m) => m.type === "setupCall");
    assert.ok(setupReq);
    controller.handleHostMessage({
      type: "setupCallResult",
      requestId: setupReq.requestId,
      ok: true,
      callId: "call-err",
      sdp: "v=0\r\nm=audio 9\r\n",
    });
    await tick();
    return { controller, posted, channel, track };
  }

  // Data-channel onclose surfaces state: "closed"
  {
    const { controller, posted, channel, track } = await startActiveCall();
    channel.onclose?.();
    assert.ok(
      posted.some((m) => m.type === "state" && m.status === "closed" && m.reason === "Realtime data channel closed."),
    );
    assert.equal(track.stopped, true);
    controller.dispose();
  }

  // Data-channel onerror surfaces error detail
  {
    const { controller, posted, channel, track } = await startActiveCall();
    channel.onerror?.({ error: { message: "SCTP transport reset" } });
    assert.ok(posted.some((m) => m.type === "error" && m.message === "SCTP transport reset"));
    assert.ok(posted.some((m) => m.type === "info" && String(m.message).includes("SCTP transport reset")));
    assert.equal(track.stopped, true);
    controller.dispose();
  }

  // Upstream provider error surfaces info + error with structured detail
  {
    const { controller, posted, channel } = await startActiveCall();
    channel.onmessage?.({
      data: JSON.stringify({
        type: "error",
        error: { message: "Session quota exceeded", code: "quota_exceeded" },
      }),
    });
    assert.ok(posted.some((m) => m.type === "info" && m.message === "realtime provider error: Session quota exceeded"));
    assert.ok(posted.some((m) => m.type === "error" && m.message === "Realtime provider error: Session quota exceeded"));
    controller.dispose();
  }

  // Router extracts fallbacks cleanly (message, error.code, code, unknown)
  {
    const errors: string[] = [];
    const infos: string[] = [];
    const router = createRealtimeEventRouter({
      sink: { send: () => true },
      delegationHost: { dispatch: () => undefined, dispose: () => undefined },
      onInfo: (msg) => infos.push(msg),
      onError: (detail) => errors.push(detail),
    });

    router.handleMessage(JSON.stringify({ type: "error", message: "Top-level message" }));
    router.handleMessage(JSON.stringify({ type: "error", error: { code: "rate_limited" } }));
    router.handleMessage(JSON.stringify({ type: "error", code: "bad_request" }));
    router.handleMessage(JSON.stringify({ type: "error" }));

    assert.deepEqual(errors, ["Top-level message", "rate_limited", "bad_request", "Unknown provider error"]);
    assert.deepEqual(infos, [
      "realtime provider error: Top-level message",
      "realtime provider error: rate_limited",
      "realtime provider error: bad_request",
      "realtime provider error: Unknown provider error",
    ]);
  }
});

test("voice-runtime chunkText handles ASCII, multi-byte BMP, and 4-byte surrogate pairs and send enforces backpressure", async () => {
  const encoder = new TextEncoder();

  // Empty string
  assert.deepEqual(chunkText("", 10), []);

  // Fast-path ASCII
  assert.deepEqual(chunkText("hello", 10), ["hello"]);

  // Multi-chunk ASCII
  assert.deepEqual(chunkText("abcdefghijk", 4), ["abcd", "efgh", "ijk"]);

  // 2-byte UTF-8 (Latin accents)
  assert.deepEqual(chunkText("éééé", 5), ["éé", "éé"]);

  // 3-byte BMP (CJK)
  assert.deepEqual(chunkText("你好世界", 6), ["你好", "世界"]);

  // 4-byte surrogate pairs (emoji)
  assert.deepEqual(chunkText("🚀🎉🔥💡", 9), ["🚀🎉", "🔥💡"]);

  // Mixed ASCII + 2-byte + 3-byte + 4-byte
  const mixed = "aé你🚀b";
  const mixedChunks = chunkText(mixed, 6);
  assert.deepEqual(mixedChunks, ["aé你", "🚀b"]);
  assert.equal(mixedChunks.join(""), mixed);
  for (const chunk of mixedChunks) {
    assert.ok(encoder.encode(chunk).byteLength <= 6);
  }

  // Backpressure & send error handling in createRealtimeWebRtcSession
  const infos: string[] = [];
  const sent: string[] = [];
  let shouldThrow = false;
  const channel: MockChannel = {
    readyState: "open",
    bufferedAmount: 0,
    send: (raw: string) => {
      if (shouldThrow) throw new Error("buffer full");
      sent.push(raw);
    },
  };
  const track = createMockTrack();

  const session = createRealtimeWebRtcSession(
    {
      surface: {
        getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
        createPeerConnection: () => ({
          iceGatheringState: "complete",
          connectionState: "connected",
          localDescription: { sdp: "v=0\r\nm=audio 9" },
          addTrack: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          createDataChannel: () => channel,
          createOffer: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9" }),
          setLocalDescription: async () => undefined,
          setRemoteDescription: async () => undefined,
          close: () => undefined,
        }),
        createAudio: () => ({ setStream: () => undefined, play: async () => undefined, clear: () => undefined }),
      },
      setup: async () => ({ callId: "call-bp", sdp: "v=0\r\nm=audio 9\r\n" }),
    },
    {
      onInfo: (msg) => infos.push(msg),
      onMessage: () => undefined,
      onClosed: () => undefined,
    },
  );

  await session.start();

  // At exact 1 MiB threshold -> allowed
  channel.bufferedAmount = 1_048_576;
  assert.equal(session.send({ type: "ok" }), true);
  assert.equal(sent.length, 1);

  // Above 1 MiB threshold -> rejected with info log
  channel.bufferedAmount = 1_048_577;
  assert.equal(session.send({ type: "dropped" }), false);
  assert.equal(sent.length, 1);
  assert.ok(infos.some((line) => line.includes("backpressure")));

  // channel.send throwing -> caught and returns false
  channel.bufferedAmount = 0;
  shouldThrow = true;
  assert.equal(session.send({ type: "throws" }), false);
  assert.ok(infos.some((line) => line.includes("buffer full")));

  session.stop();
});
