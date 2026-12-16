/**
 * Headless WebView2 Realtime Voice runtime for pi-os.
 *
 * Owns microphone capture, RTCPeerConnection, remote audio playback, and the
 * oai-events WebRTC data channel. Never performs HTTP calls or handles harness
 * auth tokens; all signaling, delegation streaming, and diagnostics go through
 * window.chrome.webview.postMessage.
 */

export const DELEGATION_CHUNK_BYTES = 500;
const MAX_PENDING_PROVIDER_LOG_EVENTS = 256;
const DEFAULT_ICE_TIMEOUT_MS = 15_000;
const DEFAULT_DISCONNECT_GRACE_MS = 2_000;
const DEFAULT_MAX_ANSWER_BYTES = 256 * 1024;
const MAX_DATA_CHANNEL_BUFFERED_BYTES = 1_048_576;

const textEncoder = new TextEncoder();

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function delegationId(event) {
  const item = event?.item;
  if (!isRecord(item)) return null;
  return typeof item.id === "string" ? item.id : null;
}

export function delegationInput(event) {
  const item = event?.item;
  if (!isRecord(item) || !Array.isArray(item.content)) return null;
  return item.content
    .filter((part) => isRecord(part) && part.type === "input_text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

export function parseDelegationCreated(event) {
  if (!isRecord(event)) return null;
  const item = event.item;
  if (!isRecord(item) || item.type !== "delegation" || item.target !== "client") return null;
  const id = delegationId(event);
  const input = delegationInput(event);
  if (!id || input === null || id.length === 0 || input.length === 0) return null;
  return { itemId: id, input };
}

/** Split text into UTF-8-safe byte-bounded chunks. */
export function chunkText(text, maxBytes = DELEGATION_CHUNK_BYTES) {
  if (text.length === 0) return [];
  if (textEncoder.encode(text).byteLength <= maxBytes) return [text];

  const chunks = [];
  let chunkStart = 0;
  let chunkBytes = 0;

  for (let i = 0; i < text.length; ) {
    const codeUnit = text.charCodeAt(i);
    let step = 1;
    let charBytes;

    if (codeUnit < 0x80) {
      charBytes = 1;
    } else if (codeUnit < 0x800) {
      charBytes = 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        // Lone high surrogate encodes as U+FFFD (3 UTF-8 bytes).
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }

    if (chunkBytes + charBytes > maxBytes && i > chunkStart) {
      chunks.push(text.slice(chunkStart, i));
      chunkStart = i;
      chunkBytes = 0;
    }

    chunkBytes += charBytes;
    i += step;
  }

  if (chunkStart < text.length) {
    chunks.push(text.slice(chunkStart));
  }
  return chunks;
}

/** Append a bounded, chunked delegation update on the given channel. */
export function appendDelegationChunks(sink, itemId, channel, text, chunkBytes = DELEGATION_CHUNK_BYTES) {
  for (const chunk of chunkText(text, chunkBytes)) {
    sink.send({
      type: "delegation.context.append",
      delegation_item_id: itemId,
      channel,
      content: [{ type: "input_text", text: chunk }],
    });
  }
}

function extractProviderErrorDetail(event) {
  const err = isRecord(event.error) ? event.error : null;
  const candidates = [err?.message, event.message, err?.code, event.code];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "Unknown provider error";
}

export function createRealtimeEventRouter(options) {
  let disposed = false;
  let providerEventSequence = 0;

  function routeEvent(event) {
    if (disposed) return;
    const sequence = ++providerEventSequence;
    const receivedAt = new Date().toISOString();
    const type = typeof event.type === "string" ? event.type : "unknown";
    if (
      type !== "turn.delta"
      && type !== "input_transcript.added"
      && type !== "output_transcript.added"
      && type !== "delegation.context.appended"
    ) {
      options.onProviderEvent?.(event, sequence, receivedAt);
    }

    switch (type) {
      case "input_transcript.added":
      case "output_transcript.added":
      case "turn.done":
      case "delegation.context.appended":
        break;
      case "delegation.created": {
        const delegation = parseDelegationCreated(event);
        if (!delegation) {
          options.onInfo("delegation.created invalid client delegation; ignored");
          break;
        }
        options.delegationHost.dispatch(delegation.itemId, delegation.input, sequence, receivedAt);
        break;
      }
      case "session.started":
        options.onInfo(`realtime session: ${type}`);
        options.onSessionStarted?.();
        break;
      case "session.updated":
        options.onInfo(`realtime session: ${type}`);
        break;
      case "error": {
        const detail = extractProviderErrorDetail(event);
        options.onInfo(`realtime provider error: ${detail}`);
        options.onError?.(detail);
        break;
      }
      default:
        break;
    }
  }

  function handleMessage(message) {
    try {
      const parsed = JSON.parse(String(message));
      if (!isRecord(parsed)) return;
      routeEvent(parsed);
    } catch {
      options.onInfo("bad realtime data-channel message; ignored");
    }
  }

  return {
    handleMessage,
    dispose() {
      disposed = true;
      options.delegationHost.dispose();
    },
  };
}

function createDefaultBrowserSurface() {
  return {
    async getUserMedia(constraints) {
      try {
        return await navigator.mediaDevices.getUserMedia(constraints);
      } catch {
        return await navigator.mediaDevices.getUserMedia({ audio: true });
      }
    },
    createPeerConnection: () => new RTCPeerConnection(),
    createAudio() {
      const audio = new Audio();
      audio.autoplay = true;
      return {
        setStream(stream) {
          audio.srcObject = stream;
        },
        play: () => audio.play(),
        clear() {
          audio.pause();
          audio.srcObject = null;
        },
      };
    },
  };
}

function waitForIceGathering(peer, timeoutMs, registerCancel) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    function cleanup() {
      clearTimeout(timeout);
      peer.removeEventListener("icegatheringstatechange", handleState);
      registerCancel?.(null);
    }
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Realtime voice ICE gathering timed out."));
    }, timeoutMs);
    function handleState() {
      if (settled) return;
      if (peer.iceGatheringState === "complete") {
        settled = true;
        cleanup();
        resolve();
      }
    }
    registerCancel?.(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    });
    peer.addEventListener("icegatheringstatechange", handleState);
  });
}

export function createRealtimeWebRtcSession(options, callbacks) {
  const surface = options.surface ?? createDefaultBrowserSurface();
  const dataChannelLabel = options.dataChannelLabel ?? "oai-events";
  const iceTimeoutMs = options.iceTimeoutMs ?? DEFAULT_ICE_TIMEOUT_MS;
  const disconnectGraceMs = options.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;
  const maxAnswerBytes = options.maxAnswerBytes ?? DEFAULT_MAX_ANSWER_BYTES;

  let peer = null;
  let dataChannel = null;
  let microphone = null;
  let audio = null;
  let active = false;
  let cancelled = false;
  let muted = Boolean(options.initialMuted);
  let graceTimer;
  let cancelIceGathering = null;

  function clearGraceTimer() {
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
  }

  function teardown(sendSessionClose = false) {
    clearGraceTimer();
    const cancelIce = cancelIceGathering;
    cancelIceGathering = null;
    if (cancelIce) cancelIce();

    const dc = dataChannel;
    const pc = peer;
    const mic = microphone;
    const aud = audio;

    dataChannel = null;
    peer = null;
    microphone = null;
    audio = null;

    if (dc) {
      dc.onopen = null;
      dc.onclose = null;
      dc.onerror = null;
      dc.onmessage = null;
      if (sendSessionClose && dc.readyState === "open") {
        try {
          dc.send(JSON.stringify({ type: "session.close" }));
        } catch {
          // channel may already be closing
        }
      }
      try {
        dc.close?.();
      } catch {
        // channel may already be closed
      }
    }
    if (pc) {
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // already closed
      }
    }
    mic?.getTracks().forEach((track) => track.stop());
    aud?.clear();
  }

  function applyMute(value) {
    muted = Boolean(value);
    microphone?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
  }

  async function start() {
    if (cancelled) return null;
    if (active) throw new Error("Realtime voice call is already active.");

    try {
      const stream = await surface.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (cancelled) {
        stream?.getTracks().forEach((track) => track.stop());
        teardown(false);
        return null;
      }

      microphone = stream;
      const audioTracks = microphone.getAudioTracks();
      const track = audioTracks[0];
      if (!track) throw new Error("Microphone supplied no audio track.");
      audioTracks.forEach((audioTrack) => {
        audioTrack.enabled = !muted;
      });

      const nextPeer = surface.createPeerConnection();
      peer = nextPeer;
      nextPeer.addTrack(track, microphone);

      nextPeer.ontrack = (event) => {
        if (cancelled || peer !== nextPeer) return;
        const remoteStream = event.streams?.[0] ?? (typeof MediaStream !== "undefined" ? new MediaStream([event.track]) : null);
        if (!audio) audio = surface.createAudio();
        audio.setStream(remoteStream);
        callbacks.onRemoteAudio?.(remoteStream);
        void audio.play().catch(() => undefined);
      };

      nextPeer.onconnectionstatechange = () => {
        if (cancelled || peer !== nextPeer) return;
        const state = nextPeer.connectionState;
        callbacks.onInfo(`peer state: ${state}`);
        if (state === "failed" || state === "closed") {
          const wasActive = active;
          active = false;
          teardown(false);
          if (wasActive) callbacks.onClosed?.(`peer_${state}`);
        } else if (state === "disconnected") {
          clearGraceTimer();
          graceTimer = setTimeout(() => {
            if (!cancelled && active && peer === nextPeer) {
              callbacks.onInfo("peer disconnected too long; stopping realtime voice.");
              active = false;
              teardown(false);
              callbacks.onClosed?.("peer_disconnected");
            }
          }, disconnectGraceMs);
        } else if (state === "connected") {
          clearGraceTimer();
        }
      };

      const nextDataChannel = nextPeer.createDataChannel(dataChannelLabel);
      dataChannel = nextDataChannel;
      nextDataChannel.onopen = () => {
        if (cancelled || dataChannel !== nextDataChannel) return;
        callbacks.onInfo("oai-events data channel open.");
        callbacks.onOpen?.();
      };
      nextDataChannel.onclose = () => {
        if (cancelled || dataChannel !== nextDataChannel) return;
        callbacks.onInfo("oai-events data channel closed.");
        if (active) {
          active = false;
          teardown(false);
          if (callbacks.onClose) {
            callbacks.onClose("Realtime data channel closed.");
          } else {
            callbacks.onClosed?.("Realtime data channel closed.");
          }
        }
      };
      nextDataChannel.onerror = (event) => {
        if (cancelled || dataChannel !== nextDataChannel) return;
        const detail =
          (typeof event?.error?.message === "string" && event.error.message) ||
          (typeof event?.message === "string" && event.message) ||
          "Realtime data channel error.";
        callbacks.onInfo(`oai-events data channel error: ${detail}`);
        callbacks.onError?.(detail);
      };
      nextDataChannel.onmessage = (event) => {
        if (cancelled || dataChannel !== nextDataChannel) return;
        callbacks.onMessage(event.data);
      };

      const offer = await nextPeer.createOffer();
      if (cancelled) {
        teardown(false);
        return null;
      }

      await nextPeer.setLocalDescription(offer);
      if (cancelled) {
        teardown(false);
        return null;
      }

      await waitForIceGathering(nextPeer, iceTimeoutMs, (cancel) => {
        cancelIceGathering = cancel;
      });
      if (cancelled) {
        teardown(false);
        return null;
      }

      const localSdp = nextPeer.localDescription?.sdp || offer.sdp;
      if (!localSdp) throw new Error("Realtime voice offer has no SDP.");

      const result = await options.setup(localSdp);
      if (cancelled) {
        teardown(false);
        return null;
      }

      if (!result || typeof result.sdp !== "string" || result.sdp.length === 0) {
        throw new Error("Realtime voice call setup returned an empty SDP.");
      }
      if (textEncoder.encode(result.sdp).byteLength > maxAnswerBytes) {
        throw new Error("Realtime voice call setup returned an oversized SDP.");
      }

      await nextPeer.setRemoteDescription({ type: "answer", sdp: result.sdp });
      if (cancelled) {
        teardown(false);
        return null;
      }

      active = true;
      return result;
    } catch (error) {
      if (cancelled) {
        teardown(false);
        return null;
      }
      callbacks.onInfo(`realtime voice start failed: ${errorMessage(error)}`);
      active = false;
      teardown(false);
      throw error;
    }
  }

  function stop() {
    const wasActive = active;
    cancelled = true;
    active = false;
    teardown(wasActive);
  }

  function send(message) {
    if (dataChannel?.readyState !== "open") return false;
    if (typeof dataChannel.bufferedAmount === "number" && dataChannel.bufferedAmount > MAX_DATA_CHANNEL_BUFFERED_BYTES) {
      callbacks.onInfo?.(`oai-events data channel backpressure exceeded (${dataChannel.bufferedAmount} bytes); dropping message.`);
      return false;
    }
    try {
      dataChannel.send(JSON.stringify(message));
      return true;
    } catch (error) {
      callbacks.onInfo?.(`oai-events data channel send failed: ${errorMessage(error)}`);
      return false;
    }
  }

  return {
    start,
    stop,
    send,
    setMuted: applyMute,
    get active() {
      return active;
    },
    get muted() {
      return muted;
    },
    get isDataChannelOpen() {
      return dataChannel?.readyState === "open";
    },
  };
}

export function createVoiceRuntimeController(options) {
  const postMessage = options.postMessage;
  const surface = options.surface;

  let operation = 0;
  let requestCounter = 0;
  let callId;
  let muted = false;
  let readyEmitted = false;
  let webrtc;
  let router;
  let activeDelegationItemId;
  let activeDelegationInput;
  const seenDelegationItemIds = new Set();
  const pendingSetupRequests = new Map();
  let pendingProviderLogEvents = [];

  function emit(payload) {
    postMessage(payload);
  }

  function emitInfo(message) {
    emit({ type: "info", message });
  }

  function sendSetupRequest(sdp, op) {
    const requestId = `req-${++requestCounter}`;
    return new Promise((resolve, reject) => {
      pendingSetupRequests.set(requestId, { resolve, reject, op });
      emit({ type: "setupCall", requestId, sdp });
    });
  }

  function rejectPendingSetups(reason) {
    for (const [id, pending] of pendingSetupRequests) {
      pendingSetupRequests.delete(id);
      pending.reject(new Error(reason));
    }
  }

  function flushPendingProviderEvents(activeCallId) {
    const pending = pendingProviderLogEvents;
    pendingProviderLogEvents = [];
    for (const item of pending) {
      emit({
        type: "providerEvent",
        callId: activeCallId,
        providerEventSequence: item.sequence,
        providerEventReceivedAt: item.receivedAt,
        event: item.event,
      });
    }
  }

  function logProviderEvent(event, sequence, receivedAt) {
    if (!callId) {
      pendingProviderLogEvents.push({ event, sequence, receivedAt });
      if (pendingProviderLogEvents.length > MAX_PENDING_PROVIDER_LOG_EVENTS) {
        pendingProviderLogEvents.shift();
      }
      return;
    }
    emit({
      type: "providerEvent",
      callId,
      providerEventSequence: sequence,
      providerEventReceivedAt: receivedAt,
      event,
    });
  }

  function teardown() {
    rejectPendingSetups("Realtime voice call was stopped.");
    if (activeDelegationItemId) {
      emit({ type: "abortDelegation", itemId: activeDelegationItemId });
    }
    activeDelegationItemId = undefined;
    activeDelegationInput = undefined;
    seenDelegationItemIds.clear();
    router?.dispose();
    router = undefined;
    webrtc?.stop();
    webrtc = undefined;
    callId = undefined;
    muted = false;
    readyEmitted = false;
    pendingProviderLogEvents = [];
  }

  function dispatchDelegation(itemId, input, providerEventSequence, providerEventReceivedAt) {
    if (!webrtc || !callId) return;
    if (seenDelegationItemIds.has(itemId)) {
      emitInfo("duplicate realtime voice delegation ignored");
      return;
    }
    seenDelegationItemIds.add(itemId);

    const sink = { send: (message) => webrtc.send(message) };
    if (activeDelegationInput === input) {
      emitInfo("duplicate realtime voice delegation ignored");
      appendDelegationChunks(
        sink,
        itemId,
        "commentary",
        "[COMPLETE] Duplicate request. The active delegation will provide the result; no separate work was started.",
        DELEGATION_CHUNK_BYTES,
      );
      return;
    }

    if (activeDelegationItemId) {
      appendDelegationChunks(
        sink,
        activeDelegationItemId,
        "commentary",
        "[SUPERSEDED] New instructions are being sent to Pi. This delegation will receive no further updates; the newest delegation owns the reply. Existing Pi work is not cancelled.",
        DELEGATION_CHUNK_BYTES,
      );
      emit({ type: "abortDelegation", itemId: activeDelegationItemId });
    }

    activeDelegationItemId = itemId;
    activeDelegationInput = input;
    emit({
      type: "startDelegation",
      callId,
      itemId,
      input,
      providerEventSequence,
      providerEventReceivedAt,
    });
  }

  async function handleStart(initialMuted = false) {
    if (webrtc?.active) return;
    operation += 1;
    const myOp = operation;
    teardown();
    muted = Boolean(initialMuted);
    emit({ type: "state", status: "connecting" });

    let remoteDescriptionApplied = false;
    let channelReady = false;
    let nextRouter;

    function maybeEmitReady() {
      if (myOp !== operation || readyEmitted || !remoteDescriptionApplied || !callId) return;
      if (!channelReady && !nextWebrtc.isDataChannelOpen) return;
      readyEmitted = true;
      emit({ type: "state", status: muted ? "muted" : "listening", callId, muted });
    }

    const nextWebrtc = createRealtimeWebRtcSession(
      {
        surface,
        initialMuted: muted,
        setup: (sdp) => {
          if (myOp !== operation) {
            return Promise.reject(new Error("Voice start cancelled."));
          }
          return sendSetupRequest(sdp, myOp);
        },
      },
      {
        onInfo: emitInfo,
        onMessage: (data) => {
          if (myOp !== operation) return;
          nextRouter?.handleMessage(data);
        },
        onOpen: () => {
          if (myOp !== operation) return;
          channelReady = true;
          maybeEmitReady();
        },
        onRemoteAudio: () => undefined,
        onClose: (reason) => {
          if (myOp !== operation) return;
          operation += 1;
          teardown();
          emit({ type: "state", status: "closed", reason: reason ?? "Realtime data channel closed." });
        },
        onClosed: (reason) => {
          if (myOp !== operation) return;
          operation += 1;
          teardown();
          emit({ type: "state", status: "closed", reason: reason ?? "peer_closed" });
        },
        onError: (detail) => {
          if (myOp !== operation) return;
          operation += 1;
          teardown();
          emit({ type: "error", message: detail });
        },
      },
    );
    webrtc = nextWebrtc;

    const sink = { send: (message) => nextWebrtc.send(message) };
    nextRouter = createRealtimeEventRouter({
      sink,
      delegationHost: {
        dispatch: (itemId, input, seq, at) => {
          if (myOp !== operation) return;
          dispatchDelegation(itemId, input, seq, at);
        },
        dispose() {
          if (activeDelegationItemId) {
            emit({ type: "abortDelegation", itemId: activeDelegationItemId });
          }
          activeDelegationItemId = undefined;
          activeDelegationInput = undefined;
        },
      },
      onInfo: emitInfo,
      onProviderEvent: (event, seq, at) => {
        if (myOp !== operation) return;
        logProviderEvent(event, seq, at);
      },
      onSessionStarted: () => {
        if (myOp !== operation) return;
        channelReady = true;
        maybeEmitReady();
      },
      onError: (detail) => {
        if (myOp !== operation) return;
        emit({ type: "error", message: `Realtime provider error: ${detail}` });
      },
    });
    router = nextRouter;

    try {
      const result = await nextWebrtc.start();
      if (myOp !== operation || !result) {
        nextWebrtc.stop();
        return;
      }
      callId = result.callId;
      remoteDescriptionApplied = true;
      flushPendingProviderEvents(result.callId);
      maybeEmitReady();
    } catch (error) {
      if (myOp !== operation) {
        nextWebrtc.stop();
        return;
      }
      teardown();
      emit({ type: "error", message: errorMessage(error) });
    }
  }

  function handleHostMessage(message) {
    if (!isRecord(message) || typeof message.type !== "string") return;

    switch (message.type) {
      case "start":
        void handleStart(Boolean(message.muted));
        break;
      case "stop":
        operation += 1;
        teardown();
        emit({ type: "state", status: "off" });
        break;
      case "setMuted":
        muted = Boolean(message.muted);
        webrtc?.setMuted(muted);
        if (callId && readyEmitted) {
          emit({ type: "state", status: muted ? "muted" : "listening", callId, muted });
        }
        break;
      case "setupCallResult": {
        const pending = pendingSetupRequests.get(message.requestId);
        if (!pending) return;
        pendingSetupRequests.delete(message.requestId);
        if (pending.op !== operation) return;
        if (message.ok) {
          pending.resolve({ callId: message.callId, sdp: message.sdp });
        } else {
          pending.reject(new Error(message.error || "Realtime voice call setup failed."));
        }
        break;
      }
      case "delegationDone": {
        if (!webrtc || !callId || message.itemId !== activeDelegationItemId) return;
        const sink = { send: (m) => webrtc.send(m) };
        appendDelegationChunks(
          sink,
          message.itemId,
          "commentary",
          "[COMPLETE] Delegated work is complete. The following speakable content is the final result.",
          DELEGATION_CHUNK_BYTES,
        );
        if (typeof message.text === "string" && message.text.trim().length > 0) {
          appendDelegationChunks(sink, message.itemId, "speakable", message.text, DELEGATION_CHUNK_BYTES);
        }
        activeDelegationItemId = undefined;
        activeDelegationInput = undefined;
        break;
      }
      case "delegationError": {
        if (!webrtc || !callId || message.itemId !== activeDelegationItemId) return;
        const sink = { send: (m) => webrtc.send(m) };
        appendDelegationChunks(
          sink,
          message.itemId,
          "commentary",
          "[FAILED] Delegated work failed. The following speakable content is the confirmed failure.",
          DELEGATION_CHUNK_BYTES,
        );
        appendDelegationChunks(
          sink,
          message.itemId,
          "speakable",
          `(delegation failed: ${message.message || "unknown error"})`,
          DELEGATION_CHUNK_BYTES,
        );
        activeDelegationItemId = undefined;
        activeDelegationInput = undefined;
        break;
      }
      default:
        break;
    }
  }

  return {
    handleHostMessage,
    dispose() {
      operation += 1;
      teardown();
    },
  };
}

if (typeof window !== "undefined" && window.chrome?.webview) {
  const controller = createVoiceRuntimeController({
    postMessage: (payload) => window.chrome.webview.postMessage(payload),
  });
  window.chrome.webview.addEventListener("message", (event) => {
    controller.handleHostMessage(event.data);
  });
  window.chrome.webview.postMessage({ type: "ready" });
}
