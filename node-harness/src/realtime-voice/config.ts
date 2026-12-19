/**
 * Server-controlled Realtime Voice configuration for pi-os.
 *
 * All upstream endpoint details, model identity, headers, voice allowlists,
 * and request/history bounds live here and are never accepted from clients.
 */

const DELEGATION_INSTRUCTIONS =
  "You are a concise, helpful desktop voice assistant for pi-os. Keep your " +
  "answers short and natural for speech. Delegate desktop actions, screen " +
  "inspection, coding, and agent tasks to Pi. Pi works in one ongoing " +
  "session. When the user gives new instructions while Pi is working, " +
  "delegate them immediately so Pi can steer the ongoing work. Do not ask " +
  "the user to wait. A new delegation replaces the earlier reply stream, " +
  "but does not cancel work already running in Pi. Do not promise separate " +
  "parallel tasks or a separate reply for each delegation. The latest reply " +
  "may cover both the original request and the new instructions. A " +
  "[SUPERSEDED] update ends reply forwarding for an older delegation, not " +
  "the Pi task. Do not wait for a separate result from a superseded or " +
  "duplicate request.";

// Older settings persisted the default even when only the voice or hotkey changed.
export const LEGACY_VOICE_PROMPT =
  DELEGATION_INSTRUCTIONS +
  " When a reply is appended to a delegation item, read " +
  "that reply aloud verbatim. Do not merely confirm that you forwarded the task.";

const QUIET_DELEGATION_PROMPT =
  DELEGATION_INSTRUCTIONS +
  " Acknowledge a new task briefly once. While Pi works, " +
  "remain silent unless the user addresses you, clarification is required, " +
  "or a confirmed blocker needs attention. Never narrate intermediate steps " +
  "or volunteer progress. If asked, report only confirmed progress. " +
  "Keep control messages private.";

const CANVAS_GUIDANCE = " Delegate on-screen ‘where’ and ‘show me’ requests to Pi for visual guidance, not clicks. Delegate drawing, removing marks and clearing the canvas too.";

export const PRE_CANVAS_VOICE_PROMPT =
  QUIET_DELEGATION_PROMPT + " Read the latest delegation's final " +
  "speakable result or confirmed failure aloud once, verbatim.";

export const VERBATIM_CANVAS_PROMPT = PRE_CANVAS_VOICE_PROMPT + CANVAS_GUIDANCE;

export const REALTIME_VOICE_CONFIG = {
  // Upstream Codex Realtime WebRTC call endpoint (V3 / FramelessBidi).
  upstreamCallsUrl: "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas",

  // Fixed model, data channel, and protocol headers.
  model: "gpt-live-1-codex",
  dataChannel: "oai-events",
  originator: "codex-voice",
  openaiAlpha: "quicksilver=v2",

  // Upstream V3/Frameless voice allowlist and default.
  supportedVoices: [
    "juniper", "maple", "spruce", "ember", "vale", "breeze", "arbor", "sol", "cove",
    "aube", "bubbie", "haetsal", "hanul", "himari", "leher", "miko", "neer",
    "porto", "rindo", "rio", "rivage", "selva", "sonna", "tinta", "viola",
  ] as const,
  defaultVoice: "cove",
  defaultHotkeyEnabled: true,

  defaultSystemPrompt: QUIET_DELEGATION_PROMPT +
    " Answer directly in one short sentence by default. Use a second only if needed. " +
    "Summarize Pi's latest final result or confirmed failure once. Preserve important " +
    "warnings, uncertainty and required next steps. Skip recaps, technical details " +
    "and follow-up offers. Give more detail or read exact wording when requested." +
    CANVAS_GUIDANCE,

  // Bounds.
  maxSdpBytes: 300 * 1024,
  maxAnswerBytes: 256 * 1024,
  maxPromptChars: 20_000,
  maxDelegationInputBytes: 64 * 1024,
  maxItemIdLength: 256,
  delegationQueueSize: 4,

  // Keep initial Pi session context well below upstream 128-item / 8,192-token limits.
  initialHistoryItems: 32,
  maxInitialHistoryChars: 12_000,
  maxInitialHistoryItemChars: 4_000,

  // Timeouts (ms).
  callSetupTimeoutMs: 30_000,
  delegationTimeoutMs: 5 * 60_000,
  callTtlMs: 30 * 60_000,

  // SSE and provider-event bounds.
  maxSseEventBytes: 64 * 1024,
} as const;

export type RealtimeVoiceConfig = typeof REALTIME_VOICE_CONFIG;

export function isSupportedVoice(voice: string): boolean {
  return (REALTIME_VOICE_CONFIG.supportedVoices as readonly string[]).includes(voice);
}

export function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
