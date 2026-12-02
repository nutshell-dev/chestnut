/**
 * Phase 2296 Step E: the single delivery driver.
 *
 * It owns packet retry/acknowledgement, not task execution. A completed task
 * stays completed whether or not delivery succeeds. Each packet has at most one
 * active attempt; at most three packets send/ack in parallel, independently of
 * execution slots. Waits are timer-driven with a 1s,2s,4s…60s cap and no attempt
 * exhaustion. On resolve the submission is written immediately; if that write
 * fails the process retains the confirmed fact and retries only the ack, never
 * the send. After a restart without that fact the same packet may be resent.
 *
 * Shutdown closes admission and clears the timer but never cancels an in-flight
 * send/ack; callers observe it as active until it settles (or observe a timeout
 * that is explicitly not "stopped").
 */

import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { writeInboxAsync as defaultWriteInboxAsync } from '../../foundation/messaging/index.js';
import type { WriteInboxAsync } from './result-delivery-types.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';
import {
  confirmDeliveryPacket,
  scanDeliveryPackets,
  type DeliveryPacket,
} from './delivery-packet-store.js';
import {
  deliveryPacketSha256,
  projectDeliveryError,
  readDeliveryAttempts,
  readDeliverySubmission,
  writeDeliveryBegin,
  writeDeliveryOutcome,
  writeDeliverySubmission,
  type DeliverySubmissionRecord,
} from './delivery-attempt-store.js';

import {
  DELIVERY_BACKOFF_BASE_MS,
  DELIVERY_BACKOFF_CAP_MS,
  DELIVERY_ERROR_RECHECK_MS,
  DELIVERY_MAX_CONCURRENT_PACKETS,
} from './constants.js';

export {
  DELIVERY_BACKOFF_BASE_MS,
  DELIVERY_BACKOFF_CAP_MS,
  DELIVERY_ERROR_RECHECK_MS,
  DELIVERY_MAX_CONCURRENT_PACKETS,
} from './constants.js';

export interface DeliveryDriverObservation {
  readonly active: number;
  readonly inFlight: readonly string[];
  readonly pendingAck: readonly string[];
  readonly nextAttemptAt: string | null;
  readonly stopped: boolean;
}

export interface DeliveryHeldWork {
  begin(ref: string): () => void;
}

export interface DeliveryDriverDeps {
  readonly fs: FileSystem;
  readonly auditWriter: AuditLog;
  readonly writeInboxAsync?: WriteInboxAsync;
  /** Wall clock in ms (injectable for deterministic backoff tests). */
  readonly now?: () => number;
  readonly setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeoutFn?: (timer: unknown) => void;
  readonly maxConcurrentPackets?: number;
  /** Owner-driven retry of pending completion commits (independent of sends). */
  readonly retryPendingCompletions?: () => Promise<void>;
  readonly heldWork?: DeliveryHeldWork;
}

interface PendingAck {
  readonly submission: DeliverySubmissionRecord;
  readonly attemptId: string;
}

interface PacketDue {
  readonly kind: 'due';
  readonly attemptNumber: number;
  readonly dueAtMs: number;
}

interface PacketDone {
  readonly kind: 'submitted';
}

interface PacketBlocked {
  readonly kind: 'blocked';
  readonly stage: string;
  readonly error: unknown;
}

type PacketState = PacketDue | PacketDone | PacketBlocked;

function backoffMs(attemptNumber: number): number {
  // Cap before exponentiation so large counts cannot overflow.
  const exponent = Math.max(0, Math.min(30, attemptNumber - 1));
  return Math.min(DELIVERY_BACKOFF_CAP_MS, DELIVERY_BACKOFF_BASE_MS * Math.pow(2, exponent));
}

export class DeliveryDriver {
  private readonly fs: FileSystem;
  private readonly auditWriter: AuditLog;
  private readonly writeInbox: WriteInboxAsync;
  private readonly heldWork: DeliveryHeldWork | undefined;
  private readonly now: () => number;
  private readonly setTimeoutFn: (callback: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (timer: unknown) => void;
  private readonly maxConcurrentPackets: number;

  private stopped = false;
  private scanning = false;
  private rescanRequested = false;
  private timer: unknown | undefined;
  private timerAtMs: number | null = null;
  private active = 0;
  private readonly inFlight = new Set<string>();
  private readonly pendingAck = new Map<string, PendingAck>();
  private idleResolvers: Array<() => void> = [];

  constructor(private readonly deps: DeliveryDriverDeps) {
    this.fs = deps.fs;
    this.auditWriter = deps.auditWriter;
    this.writeInbox = deps.writeInboxAsync ?? defaultWriteInboxAsync;
    this.heldWork = deps.heldWork;
    this.now = deps.now ?? (() => Date.now());
    this.setTimeoutFn = deps.setTimeoutFn ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimeoutFn = deps.clearTimeoutFn ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
    this.maxConcurrentPackets = Math.max(1, deps.maxConcurrentPackets ?? DELIVERY_MAX_CONCURRENT_PACKETS);
  }

  /** Trigger a scan on the next timer turn; safe to call repeatedly. */
  wake(): void {
    if (this.stopped) return;
    this.armTimer(0, true);
  }

  async initialize(): Promise<void> {
    if (this.stopped) return;
    await this.scanNow();
  }

  /** Close admission and cancel the timer; in-flight work is not cancelled. */
  requestStop(): void {
    this.stopped = true;
    this.disarmTimer();
    if (this.active === 0 && !this.scanning) this.notifyIdle();
  }

  observe(): DeliveryDriverObservation {
    return {
      active: this.active,
      inFlight: [...this.inFlight],
      pendingAck: [...this.pendingAck.keys()],
      nextAttemptAt: this.timerAtMs === null ? null : new Date(this.timerAtMs).toISOString(),
      stopped: this.stopped,
    };
  }

  /** Resolves once no scan/send/ack is active; immediate when already idle. */
  whenIdle(): Promise<void> {
    if (this.active === 0 && !this.scanning) return Promise.resolve();
    return new Promise(resolve => { this.idleResolvers.push(resolve); });
  }

  /** Exposed for deterministic tests; production uses wake/timer. */
  async runScanNow(): Promise<void> {
    await this.scanNow();
  }

  private notifyIdle(): void {
    if (this.active !== 0 || this.scanning) return;
    const waiters = this.idleResolvers;
    this.idleResolvers = [];
    for (const resolve of waiters) resolve();
  }

  private armTimer(delayMs: number, force: boolean): void {
    if (this.stopped) return;
    const clamped = Math.max(0, Math.min(DELIVERY_BACKOFF_CAP_MS, delayMs));
    const at = this.now() + clamped;
    if (!force && this.timer !== undefined && this.timerAtMs !== null && this.timerAtMs <= at) return;
    this.disarmTimer();
    this.timerAtMs = at;
    this.timer = this.setTimeoutFn(() => {
      this.timer = undefined;
      this.timerAtMs = null;
      void this.scanNow();
    }, clamped);
    const unref = (this.timer as { unref?: () => void } | undefined)?.unref;
    if (typeof unref === 'function') unref.call(this.timer);
  }

  private disarmTimer(): void {
    if (this.timer !== undefined) {
      this.clearTimeoutFn(this.timer);
      this.timer = undefined;
    }
    this.timerAtMs = null;
  }

  private async scanNow(): Promise<void> {
    if (this.stopped) return;
    if (this.scanning) {
      this.rescanRequested = true;
      return;
    }
    this.scanning = true;
    this.disarmTimer();
    let nextDueMs: number | null = null;
    try {
      if (this.deps.retryPendingCompletions !== undefined) {
        try {
          await this.deps.retryPendingCompletions();
        } catch (error) {
          // silent: the original error is retained in the blocked audit/retry schedule.
          this.emitBlocked('completion_retry_scan', error, null);
          nextDueMs = this.now() + DELIVERY_ERROR_RECHECK_MS;
        }
      }

      const scan = await scanDeliveryPackets(this.fs);
      if (scan.unknown.length > 0) {
        for (const unknown of scan.unknown) this.emitBlocked('packet_scan', new Error(`${unknown.path}: ${unknown.reason}`), unknown.packetId);
        nextDueMs = this.now() + DELIVERY_ERROR_RECHECK_MS;
        return;
      }

      for (const packet of scan.packets) {
        if (this.stopped) break;
        const state = await this.packetState(packet);
        if (state.kind === 'submitted') continue;
        if (state.kind === 'blocked') {
          if (state.stage === 'submission_conflict') this.emitConflict(packet.packetId, state.error);
          this.emitBlocked(state.stage, state.error, packet.packetId);
          nextDueMs = this.earliest(nextDueMs, this.now() + DELIVERY_ERROR_RECHECK_MS);
          continue;
        }
        if (state.dueAtMs > this.now()) {
          nextDueMs = this.earliest(nextDueMs, state.dueAtMs);
          continue;
        }
        if (this.inFlight.has(packet.packetId) || this.pendingAck.has(packet.packetId)) continue;
        if (this.active >= this.maxConcurrentPackets) {
          nextDueMs = this.earliest(nextDueMs, this.now() + 1_000);
          continue;
        }
        this.startSend(packet, state.attemptNumber);
      }

      // Pending acknowledgements are confirmations only; never resend here.
      for (const [packetId, ack] of this.pendingAck) {
        if (this.stopped) break;
        if (this.inFlight.has(packetId)) continue;
        if (this.active >= this.maxConcurrentPackets) {
          nextDueMs = this.earliest(nextDueMs, this.now() + 1_000);
          continue;
        }
        this.startAck(packetId, ack);
      }
    } catch (error) {
      // silent: the original error is retained in the blocked audit/retry schedule.
      this.emitBlocked('delivery_scan', error, null);
      nextDueMs = this.now() + DELIVERY_ERROR_RECHECK_MS;
    } finally {
      this.scanning = false;
      if (!this.stopped) {
        if (nextDueMs !== null) this.armTimer(nextDueMs - this.now(), false);
        this.notifyIdle();
      }
      if (this.rescanRequested) {
        this.rescanRequested = false;
        this.wake();
      }
    }
  }

  private earliest(current: number | null, candidate: number): number {
    return current === null ? candidate : Math.min(current, candidate);
  }

  private async packetState(packet: DeliveryPacket): Promise<PacketState> {
    try {
      confirmDeliveryPacket(this.fs, packet.packetId);
    } catch (error) {
      // silent: returned as the typed blocked state with the original error.
      return { kind: 'blocked', stage: 'packet_confirm', error };
    }

    const sha = deliveryPacketSha256(packet);
    const submission = await readDeliverySubmission(this.fs, packet.packetId);
    if (submission.kind === 'unknown') return { kind: 'blocked', stage: 'submission_read', error: new Error(submission.reason) };
    if (submission.kind === 'found') {
      if (submission.record.packetSha256 !== sha) {
        return { kind: 'blocked', stage: 'submission_conflict', error: new Error('submission belongs to a different packet bytes') };
      }
      return { kind: 'submitted' };
    }

    const attempts = await readDeliveryAttempts(this.fs, packet.packetId);
    if (attempts.unknown.length > 0) {
      return { kind: 'blocked', stage: 'attempt_read', error: new Error(attempts.unknown.map(u => `${u.path}: ${u.reason}`).join('; ')) };
    }
    const latest = attempts.outcomes[attempts.outcomes.length - 1];
    const attemptNumber = Math.max(attempts.outcomes.length, attempts.begins.length) + 1;
    if (latest?.result === 'failed') {
      const due = latest.nextAt === null ? this.now() : Date.parse(latest.nextAt);
      return {
        kind: 'due',
        attemptNumber,
        dueAtMs: Number.isFinite(due) ? due : this.now() + DELIVERY_ERROR_RECHECK_MS,
      };
    }
    // No outcome (fresh, or crashed after begin) → restart may resend the same
    // packet because no submission fact was durably confirmed.
    return { kind: 'due', attemptNumber, dueAtMs: this.now() };
  }

  private beginWork(packetId: string): (() => void) | undefined {
    if (this.stopped) return undefined;
    try {
      return this.heldWork?.begin(`delivery:${packetId}`) ?? (() => undefined);
    } catch (error) {
      // silent: admission refusal means shutdown already owns the observation.
      this.emitBlocked('delivery_held_work', error, packetId);
      return undefined;
    }
  }

  private startSend(packet: DeliveryPacket, attemptNumber: number): void {
    const release = this.beginWork(packet.packetId);
    if (release === undefined) return;
    this.active++;
    this.inFlight.add(packet.packetId);
    void this.sendAttempt(packet, attemptNumber)
      .catch(error => {
        // silent: the original send rejection is retained in the blocked audit.
        this.emitBlocked('delivery_send', error, packet.packetId);
      })
      .finally(() => {
        this.active--;
        this.inFlight.delete(packet.packetId);
        release();
        this.notifyIdle();
        if (!this.stopped) this.wake();
      });
  }

  private startAck(packetId: string, ack: PendingAck): void {
    const release = this.beginWork(packetId);
    if (release === undefined) return;
    this.active++;
    this.inFlight.add(packetId);
    void this.ackAttempt(packetId, ack)
      .catch(error => {
        // silent: the original ack rejection is retained in the blocked audit.
        this.emitBlocked('delivery_ack', error, packetId);
      })
      .finally(() => {
        this.active--;
        this.inFlight.delete(packetId);
        release();
        this.notifyIdle();
      });
  }

  private async sendAttempt(packet: DeliveryPacket, attemptNumber: number): Promise<void> {
    const attemptId = newUuid();
    const startedAt = new Date(this.now()).toISOString();
    const packetSha = deliveryPacketSha256(packet);
    try {
      await writeDeliveryBegin(this.fs, {
        version: 1,
        packetId: packet.packetId,
        packetSha256: packetSha,
        attemptId,
        operation: 'send',
        startedAt,
      });
    } catch (error) {
      this.emitBlocked('begin_write', error, packet.packetId);
      this.armTimer(DELIVERY_ERROR_RECHECK_MS, false);
      return;
    }
    this.safeAudit(
      TASK_AUDIT_EVENTS.DELIVERY_ATTEMPT_STARTED,
      `packetId=${packet.packetId}`,
      `attemptId=${attemptId}`,
      `attempt=${attemptNumber}`,
    );

    // Single-flight re-check: another actor may have confirmed while this
    // attempt was starting.
    const existing = await readDeliverySubmission(this.fs, packet.packetId);
    if (existing.kind === 'found') return;
    if (existing.kind === 'unknown') {
      this.emitBlocked('submission_read', new Error(existing.reason), packet.packetId);
      this.armTimer(DELIVERY_ERROR_RECHECK_MS, false);
      return;
    }

    try {
      await this.writeInbox(this.fs, '.', packet.message, this.auditWriter);
    } catch (sendError) {
      const nextAt = new Date(this.now() + backoffMs(attemptNumber)).toISOString();
      try {
        await writeDeliveryOutcome(this.fs, {
          version: 1,
          packetId: packet.packetId,
          attemptId,
          endedAt: new Date(this.now()).toISOString(),
          nextAt,
          result: 'failed',
          error: projectDeliveryError(sendError),
        });
      } catch (outcomeError) {
        // silent: the original outcome write error is retained in the blocked audit.
        this.emitBlocked('outcome_write', outcomeError, packet.packetId);
      }
      this.emitRetry(packet.packetId, attemptId, nextAt, sendError);
      this.armTimer(backoffMs(attemptNumber), false);
      return;
    }

    const submission: DeliverySubmissionRecord = {
      version: 1,
      packetId: packet.packetId,
      packetSha256: packetSha,
      attemptId,
      submittedAt: new Date(this.now()).toISOString(),
    };
    try {
      await writeDeliverySubmission(this.fs, submission);
    } catch (ackError) {
      // Messaging resolved: retain the confirmed fact in this process and only
      // retry the confirmation. Never resend from this state.
      this.pendingAck.set(packet.packetId, { submission, attemptId });
      this.emitBlocked('submission_write', ackError, packet.packetId);
      this.armTimer(DELIVERY_ERROR_RECHECK_MS, false);
      return;
    }
    await this.writeSubmittedOutcome(packet.packetId, attemptId, submission.submittedAt);
    this.emitSubmitted(packet.packetId, attemptId, submission.submittedAt);
  }

  private async ackAttempt(packetId: string, ack: PendingAck): Promise<void> {
    try {
      await writeDeliverySubmission(this.fs, ack.submission);
    } catch (error) {
      this.emitBlocked('submission_write', error, packetId);
      this.armTimer(DELIVERY_ERROR_RECHECK_MS, false);
      return;
    }
    this.pendingAck.delete(packetId);
    await this.writeSubmittedOutcome(packetId, ack.attemptId, ack.submission.submittedAt);
    this.emitSubmitted(packetId, ack.attemptId, ack.submission.submittedAt);
  }

  private async writeSubmittedOutcome(packetId: string, attemptId: string, endedAt: string): Promise<void> {
    try {
      await writeDeliveryOutcome(this.fs, {
        version: 1,
        packetId,
        attemptId,
        endedAt,
        nextAt: null,
        result: 'submitted',
      });
    } catch (error) {
      // silent: submission is already durable; the original outcome write error
      // is retained in the blocked audit and must not cause a resend.
      this.emitBlocked('outcome_write', error, packetId);
    }
  }

  private emitSubmitted(packetId: string, attemptId: string, submittedAt: string): void {
    this.safeAudit(
      TASK_AUDIT_EVENTS.DELIVERY_SUBMITTED,
      `packetId=${packetId}`,
      `attemptId=${attemptId}`,
      `submittedAt=${submittedAt}`,
    );
  }

  private emitRetry(packetId: string, attemptId: string, nextAt: string, error: unknown): void {
    this.safeAudit(
      TASK_AUDIT_EVENTS.DELIVERY_RETRY_SCHEDULED,
      `packetId=${packetId}`,
      `attemptId=${attemptId}`,
      `nextAttemptAt=${nextAt}`,
      `error=${this.auditMessage(error)}`,
    );
  }

  private emitConflict(packetId: string, error: unknown): void {
    this.safeAudit(
      TASK_AUDIT_EVENTS.DELIVERY_CONFLICT,
      `packetId=${packetId}`,
      `reason=${this.auditMessage(error)}`,
    );
  }

  private emitBlocked(stage: string, error: unknown, packetId: string | null): void {
    this.safeAudit(
      TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
      ...(packetId === null ? [] : [`packetId=${packetId}`]),
      `stage=${stage}`,
      `error=${this.auditMessage(error)}`,
    );
  }

  private auditMessage(error: unknown): string {
    try {
      return this.auditWriter.message(formatErr(error));
    } catch {
      // silent: audit sanitization failure falls back to the raw formatter.
      return formatErr(error);
    }
  }

  private safeAudit(event: string, ...cols: string[]): void {
    try {
      this.auditWriter.write(event, ...cols);
    } catch {
      // silent: audit failure must not change delivery facts or retry state.
    }
  }
}

export function createDeliveryDriver(deps: DeliveryDriverDeps): DeliveryDriver {
  return new DeliveryDriver(deps);
}
