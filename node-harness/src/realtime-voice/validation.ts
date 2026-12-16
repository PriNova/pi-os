/**
 * Server-side validation for Realtime Voice HTTP requests.
 *
 * All bounds come from REALTIME_VOICE_CONFIG; upstream model, endpoint,
 * headers, voice, and prompt are never accepted from call setup requests.
 */
import { REALTIME_VOICE_CONFIG, byteLength } from "./config.js";

export class RealtimeVoiceValidationError extends Error {
  readonly code: string;
  constructor(message: string, code = "voice_invalid") {
    super(message);
    this.name = "RealtimeVoiceValidationError";
    this.code = code;
  }
}

export interface ValidatedCallRequest {
  sdp: string;
  contextId?: string;
  invocationId?: string;
  includeScreenshot: boolean;
}

export interface ValidatedDelegationRequest {
  callId: string;
  itemId: string;
  input: string;
  providerEventSequence: number;
  providerEventReceivedAt: string;
}

export interface ValidatedProviderEventLogRequest {
  callId: string;
  providerEventSequence: number;
  providerEventReceivedAt: string;
  event: Record<string, unknown>;
}

export interface ValidatedStopRequest {
  callId: string;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new RealtimeVoiceValidationError(`${field} must be a string`);
  }
  return value;
}

function validateProviderEventMetadata(
  record: Record<string, unknown>,
): { providerEventSequence: number; providerEventReceivedAt: string } {
  const providerEventSequence = record.providerEventSequence;
  if (
    typeof providerEventSequence !== "number"
    || !Number.isSafeInteger(providerEventSequence)
    || providerEventSequence < 1
  ) {
    throw new RealtimeVoiceValidationError("providerEventSequence must be a positive integer");
  }

  const providerEventReceivedAt = asString(record.providerEventReceivedAt, "providerEventReceivedAt");
  if (providerEventReceivedAt.length > 64 || !Number.isFinite(Date.parse(providerEventReceivedAt))) {
    throw new RealtimeVoiceValidationError("providerEventReceivedAt is invalid");
  }

  return { providerEventSequence, providerEventReceivedAt };
}

export function validateCallRequest(payload: unknown): ValidatedCallRequest {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new RealtimeVoiceValidationError("Invalid call payload");
  }
  const record = payload as Record<string, unknown>;

  const sdp = asString(record.sdp, "sdp");
  if (sdp.length === 0) throw new RealtimeVoiceValidationError("sdp must not be empty");
  if (byteLength(sdp) > REALTIME_VOICE_CONFIG.maxSdpBytes) {
    throw new RealtimeVoiceValidationError(`sdp exceeds ${REALTIME_VOICE_CONFIG.maxSdpBytes} bytes`);
  }

  let contextId: string | undefined;
  if (record.contextId !== undefined && record.contextId !== null) {
    contextId = asString(record.contextId, "contextId").trim();
    if (contextId.length === 0 || contextId.length > 512) {
      throw new RealtimeVoiceValidationError("contextId is invalid");
    }
  }

  let invocationId: string | undefined;
  if (record.invocationId !== undefined && record.invocationId !== null) {
    invocationId = asString(record.invocationId, "invocationId").trim();
    if (!/^[\w-]{1,128}$/.test(invocationId)) {
      throw new RealtimeVoiceValidationError("invocationId is invalid");
    }
  }

  if (record.includeScreenshot !== undefined && typeof record.includeScreenshot !== "boolean") {
    throw new RealtimeVoiceValidationError("includeScreenshot must be a boolean");
  }

  return {
    sdp,
    ...(contextId !== undefined ? { contextId } : {}),
    ...(invocationId !== undefined ? { invocationId } : {}),
    includeScreenshot: record.includeScreenshot !== false,
  };
}

export function validateDelegationRequest(payload: unknown): ValidatedDelegationRequest {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new RealtimeVoiceValidationError("Invalid delegation payload");
  }
  const record = payload as Record<string, unknown>;

  const callId = asString(record.callId, "callId");
  if (callId.trim().length === 0 || callId.length > 512) {
    throw new RealtimeVoiceValidationError("callId is invalid");
  }

  const itemId = asString(record.itemId, "itemId");
  if (itemId.trim().length === 0 || itemId.length > REALTIME_VOICE_CONFIG.maxItemIdLength) {
    throw new RealtimeVoiceValidationError("itemId is invalid");
  }

  const input = asString(record.input, "input");
  if (input.length === 0) {
    throw new RealtimeVoiceValidationError("input must not be empty");
  }
  if (byteLength(input) > REALTIME_VOICE_CONFIG.maxDelegationInputBytes) {
    throw new RealtimeVoiceValidationError("delegation input is too large");
  }

  return { callId, itemId, input, ...validateProviderEventMetadata(record) };
}

export function validateProviderEventLogRequest(payload: unknown): ValidatedProviderEventLogRequest {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new RealtimeVoiceValidationError("Invalid provider event log payload");
  }
  const record = payload as Record<string, unknown>;

  const callId = asString(record.callId, "callId");
  if (callId.trim().length === 0 || callId.length > 512) {
    throw new RealtimeVoiceValidationError("callId is invalid");
  }

  const event = record.event;
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new RealtimeVoiceValidationError("provider event must be an object");
  }
  const eventRecord = event as Record<string, unknown>;
  const eventType = asString(eventRecord.type, "provider event type");
  if (eventType.length === 0 || eventType.length > 128) {
    throw new RealtimeVoiceValidationError("provider event type is invalid");
  }
  if (byteLength(JSON.stringify(eventRecord)) > REALTIME_VOICE_CONFIG.maxSseEventBytes) {
    throw new RealtimeVoiceValidationError("provider event is too large");
  }

  return { callId, event: eventRecord, ...validateProviderEventMetadata(record) };
}

export function validateStopRequest(payload: unknown): ValidatedStopRequest {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new RealtimeVoiceValidationError("Invalid stop payload");
  }
  const record = payload as Record<string, unknown>;
  const callId = asString(record.callId, "callId");
  if (callId.trim().length === 0 || callId.length > 512) {
    throw new RealtimeVoiceValidationError("callId is invalid");
  }
  return { callId };
}
