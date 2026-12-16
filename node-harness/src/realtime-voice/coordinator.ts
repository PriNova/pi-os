/**
 * Process-local call registry for Realtime Voice.
 *
 * Enforces a single active voice call at a time on the desktop host (and per
 * thread), tracks seen delegation IDs and active inputs for deduplication,
 * bounds queued delegations, and prunes stale calls via TTL.
 */
import { randomBytes } from "node:crypto";
import { REALTIME_VOICE_CONFIG } from "./config.js";

export type VoiceCallStatus = "active" | "stopping" | "revoked";

export interface VoiceCallRecord {
  callId: string;
  invocationId: string;
  ownedThread: boolean;
  createdAt: number;
  lastActiveAt: number;
  status: VoiceCallStatus;
  seenDelegationIds: Set<string>;
  activeDelegationInputs: Set<string>;
}

export interface RealtimeVoiceCoordinatorOptions {
  now?: () => number;
  callTtlMs?: number;
  delegationQueueSize?: number;
  onExpire?: (record: VoiceCallRecord) => void;
}

export class RealtimeVoiceCoordinator {
  private readonly calls = new Map<string, VoiceCallRecord>();
  private readonly delegationSlots = new Map<string, number>();
  private pendingReservationToken?: string;
  private readonly now: () => number;
  private readonly callTtlMs: number;
  private readonly delegationQueueSize: number;
  private readonly onExpire?: (record: VoiceCallRecord) => void;
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: RealtimeVoiceCoordinatorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.callTtlMs = options.callTtlMs ?? REALTIME_VOICE_CONFIG.callTtlMs;
    this.delegationQueueSize = options.delegationQueueSize ?? REALTIME_VOICE_CONFIG.delegationQueueSize;
    this.onExpire = options.onExpire;
  }

  startPruning(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.pruneExpired(), Math.min(this.callTtlMs, 60_000));
    this.timer.unref?.();
  }

  stopPruning(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  hasActiveOrPending(): boolean {
    return Boolean(this.activeCall() || this.pendingReservationToken);
  }

  reservePending(): string {
    if (this.hasActiveOrPending()) {
      const error: Error & { code?: string } = new Error("A realtime voice call is already active");
      error.code = "voice_busy";
      throw error;
    }
    const token = randomBytes(16).toString("hex");
    this.pendingReservationToken = token;
    return token;
  }

  releasePending(token: string): void {
    if (this.pendingReservationToken === token) {
      this.pendingReservationToken = undefined;
    }
  }

  register(invocationId: string, ownedThread = true, reservationToken?: string): VoiceCallRecord {
    const existing = this.activeCall();
    if (existing) {
      const error: Error & { code?: string } = new Error("A realtime voice call is already active");
      error.code = "voice_busy";
      throw error;
    }
    if (reservationToken !== undefined) {
      if (this.pendingReservationToken !== reservationToken) {
        const error: Error & { code?: string } = new Error("A realtime voice call is already active");
        error.code = "voice_busy";
        throw error;
      }
      this.pendingReservationToken = undefined;
    } else if (this.pendingReservationToken !== undefined) {
      const error: Error & { code?: string } = new Error("A realtime voice call is already active");
      error.code = "voice_busy";
      throw error;
    }
    const callId = randomBytes(16).toString("hex");
    const now = this.now();
    const record: VoiceCallRecord = {
      callId,
      invocationId,
      ownedThread,
      createdAt: now,
      lastActiveAt: now,
      status: "active",
      seenDelegationIds: new Set(),
      activeDelegationInputs: new Set(),
    };
    this.calls.set(callId, record);
    return record;
  }

  get(callId: string): VoiceCallRecord | undefined {
    return this.calls.get(callId);
  }

  activeCall(): VoiceCallRecord | undefined {
    for (const record of this.calls.values()) {
      if (record.status === "active") return record;
    }
    return undefined;
  }

  activeForThread(invocationId: string): VoiceCallRecord | undefined {
    for (const record of this.calls.values()) {
      if (record.invocationId === invocationId && record.status === "active") return record;
    }
    return undefined;
  }

  touch(callId: string): void {
    const record = this.calls.get(callId);
    if (record) record.lastActiveAt = this.now();
  }

  hasSeenDelegation(callId: string, itemId: string): boolean {
    return this.calls.get(callId)?.seenDelegationIds.has(itemId) ?? false;
  }

  markDelegationSeen(callId: string, itemId: string): void {
    this.calls.get(callId)?.seenDelegationIds.add(itemId);
  }

  hasActiveDelegationInput(callId: string, input: string): boolean {
    return this.calls.get(callId)?.activeDelegationInputs.has(input) ?? false;
  }

  markDelegationInputActive(callId: string, input: string): void {
    this.calls.get(callId)?.activeDelegationInputs.add(input);
  }

  releaseDelegationInput(callId: string, input: string): void {
    this.calls.get(callId)?.activeDelegationInputs.delete(input);
  }

  acquireDelegationSlot(callId: string): boolean {
    const record = this.calls.get(callId);
    if (!record || record.status !== "active") return false;
    const active = this.delegationSlots.get(callId) ?? 0;
    if (active >= this.delegationQueueSize) return false;
    this.delegationSlots.set(callId, active + 1);
    return true;
  }

  releaseDelegationSlot(callId: string): void {
    const active = this.delegationSlots.get(callId) ?? 0;
    if (active <= 1) this.delegationSlots.delete(callId);
    else this.delegationSlots.set(callId, active - 1);
  }

  revoke(callId: string): VoiceCallRecord | undefined {
    const record = this.calls.get(callId);
    if (!record) return undefined;
    record.status = "revoked";
    this.calls.delete(callId);
    this.delegationSlots.delete(callId);
    return record;
  }

  revokeAllForThread(invocationId: string): VoiceCallRecord[] {
    const revoked: VoiceCallRecord[] = [];
    for (const [callId, record] of this.calls) {
      if (record.invocationId !== invocationId) continue;
      record.status = "revoked";
      this.calls.delete(callId);
      this.delegationSlots.delete(callId);
      revoked.push(record);
    }
    return revoked;
  }

  listActive(): VoiceCallRecord[] {
    return [...this.calls.values()].filter((record) => record.status === "active");
  }

  pruneExpired(): VoiceCallRecord[] {
    const cutoff = this.now() - this.callTtlMs;
    const expired: VoiceCallRecord[] = [];
    for (const [callId, record] of this.calls) {
      if (record.lastActiveAt < cutoff) {
        record.status = "revoked";
        this.calls.delete(callId);
        this.delegationSlots.delete(callId);
        expired.push(record);
      }
    }
    if (expired.length > 0 && this.onExpire) {
      for (const record of expired) this.onExpire(record);
    }
    return expired;
  }

  clear(): void {
    for (const record of this.calls.values()) {
      record.status = "revoked";
    }
    this.calls.clear();
    this.delegationSlots.clear();
    this.pendingReservationToken = undefined;
  }
}
