/**
 * Optional diagnostic JSONL logger for Realtime Voice provider events and
 * delegation dispatch decisions. Logs metadata only by default (never OAuth
 * credentials, raw SDP, or spoken/delegation content unless explicitly opted in).
 */
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { supportDirectory } from "../platformPaths.js";
import type {
  ValidatedDelegationRequest,
  ValidatedProviderEventLogRequest,
} from "./validation.js";

const LOG_ENV = "PI_OS_REALTIME_VOICE_EVENT_LOG";
const CONTENT_LOG_ENV = "PI_OS_REALTIME_VOICE_EVENT_LOG_CONTENT";
const DEFAULT_LOG_NAME = "realtime-voice-provider-events.jsonl";
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_PENDING = 256;

export type RealtimeVoiceDelegationDecision = "accepted" | "duplicate";

export interface RealtimeVoiceDelegationLogEntry {
  recordedAt: string;
  kind: "delegation_dispatch";
  callId: string;
  itemId: string;
  decision: RealtimeVoiceDelegationDecision;
  inputBytes: number;
  providerEventSequence: number;
  providerEventReceivedAt: string;
  input?: string;
}

export interface RealtimeVoiceProviderEventLogEntry {
  recordedAt: string;
  kind: "provider_event";
  callId: string;
  providerEventSequence: number;
  providerEventReceivedAt: string;
  eventType: string | null;
  eventKeys: string[];
  event?: Record<string, unknown>;
}

export interface RealtimeVoiceEventLoggerOptions {
  includeContent?: boolean;
  maxBytes?: number;
  maxPending?: number;
}

function resolveIncludeContentFromEnv(): boolean {
  const configured = process.env[CONTENT_LOG_ENV]?.trim().toLowerCase();
  return configured === "1" || configured === "true";
}

export function resolveRealtimeVoiceEventLogPath(supportDirOverride?: string): string | undefined {
  const configured = process.env[LOG_ENV]?.trim();
  if (configured === "0" || configured?.toLowerCase() === "false") return undefined;
  if (configured && configured !== "1" && configured.toLowerCase() !== "true") {
    return isAbsolute(configured) ? configured : resolve(configured);
  }
  const baseDir = supportDirOverride ?? supportDirectory();
  return join(baseDir, "logs", DEFAULT_LOG_NAME);
}

export class RealtimeVoiceEventLogger {
  readonly path: string;
  private readonly includeContent: boolean;
  private readonly maxBytes: number;
  private readonly maxPending: number;
  private tail: Promise<void> = Promise.resolve();
  private dirReady = false;
  private currentSizeBytes?: number;
  private pendingCount = 0;

  constructor(path: string, options: RealtimeVoiceEventLoggerOptions = {}) {
    this.path = path;
    this.includeContent = options.includeContent ?? resolveIncludeContentFromEnv();
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
  }

  appendDelegation(
    delegation: ValidatedDelegationRequest,
    decision: RealtimeVoiceDelegationDecision,
  ): Promise<void> {
    return this.appendLine(this.buildDelegationEntry(delegation, decision));
  }

  enqueueDelegation(
    delegation: ValidatedDelegationRequest,
    decision: RealtimeVoiceDelegationDecision,
  ): boolean {
    if (this.pendingCount >= this.maxPending) {
      return false;
    }
    void this.appendLine(this.buildDelegationEntry(delegation, decision)).catch(() => undefined);
    return true;
  }

  appendProviderEvent(request: ValidatedProviderEventLogRequest): Promise<void> {
    const eventType = typeof request.event.type === "string" ? request.event.type : null;
    const eventKeys = Object.keys(request.event).sort();
    const entry: RealtimeVoiceProviderEventLogEntry = {
      recordedAt: new Date().toISOString(),
      kind: "provider_event",
      callId: request.callId,
      providerEventSequence: request.providerEventSequence,
      providerEventReceivedAt: request.providerEventReceivedAt,
      eventType,
      eventKeys,
      ...(this.includeContent ? { event: request.event } : {}),
    };
    return this.appendLine(entry);
  }

  flush(): Promise<void> {
    return this.tail;
  }

  private buildDelegationEntry(
    delegation: ValidatedDelegationRequest,
    decision: RealtimeVoiceDelegationDecision,
  ): RealtimeVoiceDelegationLogEntry {
    return {
      recordedAt: new Date().toISOString(),
      kind: "delegation_dispatch",
      callId: delegation.callId,
      itemId: delegation.itemId,
      decision,
      inputBytes: Buffer.byteLength(delegation.input, "utf8"),
      providerEventSequence: delegation.providerEventSequence,
      providerEventReceivedAt: delegation.providerEventReceivedAt,
      ...(this.includeContent ? { input: delegation.input } : {}),
    };
  }

  private appendLine(
    entry: RealtimeVoiceDelegationLogEntry | RealtimeVoiceProviderEventLogEntry,
  ): Promise<void> {
    const line = `${JSON.stringify(entry)}\n`;
    this.pendingCount++;
    const write = this.tail.then(() => this.writeLine(line));
    this.tail = write
      .catch(() => undefined)
      .finally(() => {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      });
    return write;
  }

  private async writeLine(line: string): Promise<void> {
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (!this.dirReady) {
      await mkdir(dirname(this.path), { recursive: true });
      this.dirReady = true;
    }
    if (this.currentSizeBytes === undefined) {
      try {
        const info = await stat(this.path);
        this.currentSizeBytes = info.size;
      } catch {
        this.currentSizeBytes = 0;
      }
    }
    if (this.maxBytes > 0 && this.currentSizeBytes > 0 && this.currentSizeBytes + lineBytes > this.maxBytes) {
      try {
        await rename(this.path, `${this.path}.1`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }
      this.currentSizeBytes = 0;
    }
    try {
      await appendFile(this.path, line, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.dirReady = false;
        await mkdir(dirname(this.path), { recursive: true });
        this.dirReady = true;
        this.currentSizeBytes = 0;
        await appendFile(this.path, line, "utf8");
      } else {
        throw err;
      }
    }
    this.currentSizeBytes = (this.currentSizeBytes ?? 0) + lineBytes;
  }
}
