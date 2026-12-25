/**
 * @module L3.SubAgent.StopRequestDriver
 * Phase 2302 Step C: the live original owner consumes cross-process stop
 * requests for exactly one attempt and records an immutable acknowledgement.
 *
 * The receiver is the only writer of `stop-acknowledgements/`. It observes a
 * request file, re-checks the fixed access binding and claim identity, calls the
 * local owner stop path, and only then persists the acknowledgement. A failed
 * acknowledgement is retried; the actual completion still comes from the real
 * attempt and its outcome.
 */

import { hostPath } from '../../foundation/fs/index.js';
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import type { Watcher, WatcherFactory } from '../../foundation/file-watcher/index.js';
import { createWatcher } from '../../foundation/file-watcher/index.js';
import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import { systemClock, type TimerHandle } from '../../foundation/clock/index.js';
import type { AgentAccessBinding } from '../../foundation/tools/index.js';
import { inspectSubagentInputAccess } from './access-binding.js';
import { SUBAGENT_AUDIT_EVENTS } from './audit-events.js';
import { STOP_REQUEST_RECHECK_MS } from './constants.js';
import type { SubagentAttemptClaim, SubagentExecutionStore } from './execution-store.js';
import {
  readStopAcknowledgement,
  readStopRequestDocument,
  stopAcknowledgementSchema,
  stopRequestMatchesClaim,
  type StopAcknowledgementDocument,
} from './stop-request.js';
import type {
  SubagentExecutionAuditWriter,
  SubagentJsonValue,
  SubagentStopReceipt,
} from './execution-types.js';
import { writeHostStderr } from '../../foundation/process-exec/index.js';

export { STOP_REQUEST_RECHECK_MS } from './constants.js';

export interface SubagentStopRequestDriverOptions {
  readonly fs: FileSystem;
  readonly store: SubagentExecutionStore;
  readonly claim: SubagentAttemptClaim;
  readonly input: SubagentJsonValue;
  readonly boundAccess?: AgentAccessBinding;
  readonly createWatcher?: WatcherFactory;
  readonly auditWriter?: SubagentExecutionAuditWriter;
  /** Original owner's local stop path (persists its own stop + aborts the attempt). */
  readonly requestLocalStop: (reason: unknown) => Promise<SubagentStopReceipt>;
  readonly now?: () => number;
  readonly recheckMs?: number;
  readonly onError?: (error: unknown) => void;
}

export interface SubagentStopRequestDriverClose {
  readonly ok: boolean;
  readonly error?: string;
  /** Local stop calls that actually entered before close; part of close evidence. */
  readonly applied: number;
}

export interface SubagentStopRequestDriver {
  start(): void;
  /** Idempotent: disables new scans and waits for an already-started scan. */
  close(): Promise<SubagentStopRequestDriverClose>;
  observe(): { readonly applied: number; readonly scanned: number; readonly failed: number; readonly closed: boolean; readonly degraded: boolean };
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'EEXIST';
}

export class OriginalOwnerStopRequestDriver implements SubagentStopRequestDriver {
  private readonly fs: FileSystem;
  private readonly store: SubagentExecutionStore;
  private readonly claim: SubagentAttemptClaim;
  private readonly input: SubagentJsonValue;
  private readonly boundAccess?: AgentAccessBinding;
  private readonly createWatcherFactory: WatcherFactory;
  private readonly auditWriter?: SubagentExecutionAuditWriter;
  private readonly requestLocalStop: (reason: unknown) => Promise<SubagentStopReceipt>;
  private readonly now: () => number;
  private readonly recheckMs: number;
  private readonly onError?: (error: unknown) => void;

  private watcher?: Watcher;
  private started = false;
  private closed = false;
  private closePromise?: Promise<SubagentStopRequestDriverClose>;
  private loop?: Promise<void>;
  private currentScan?: Promise<void>;
  private pendingWake = false;
  private resolveWait?: () => void;
  private retryTimer?: TimerHandle;
  private scanFailed = false;
  private watcherFailed = false;
  private readonly applied = new Map<string, { readonly receipt: SubagentStopReceipt; readonly requestDigest: string }>();
  private appliedCount = 0;
  private scanCount = 0;
  private failureCount = 0;

  constructor(options: SubagentStopRequestDriverOptions) {
    this.fs = options.fs;
    this.store = options.store;
    this.claim = options.claim;
    this.input = options.input;
    this.boundAccess = options.boundAccess;
    this.createWatcherFactory = options.createWatcher ?? createWatcher;
    this.auditWriter = options.auditWriter;
    this.requestLocalStop = options.requestLocalStop;
    this.now = options.now ?? Date.now;
    this.recheckMs = options.recheckMs ?? STOP_REQUEST_RECHECK_MS;
    this.onError = options.onError;
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.loop = this.runLoop();
  }

  observe(): { readonly applied: number; readonly scanned: number; readonly failed: number; readonly closed: boolean; readonly degraded: boolean } {
    return {
      applied: this.appliedCount,
      scanned: this.scanCount,
      failed: this.failureCount,
      closed: this.closed,
      degraded: this.scanFailed || this.watcherFailed,
    };
  }

  async close(): Promise<SubagentStopRequestDriverClose> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.closeOnce();
    return this.closePromise;
  }

  private async closeOnce(): Promise<SubagentStopRequestDriverClose> {
    this.closed = true;
    if (this.retryTimer !== undefined) {
      this.retryTimer.cancel();
      this.retryTimer = undefined;
    }
    this.wake();
    const errors: unknown[] = [];
    // Wait for an already-started request round before touching its watcher:
    // the round may still be publishing its acknowledgement.
    if (this.currentScan) {
      try {
        await this.currentScan;
      } catch (error) {
        // silent: retained in the close error aggregate below; never replaces the outcome.
        errors.push(error);
      }
    }
    if (this.loop) {
      try {
        await this.loop;
      } catch (error) {
        // silent: retained in the close error aggregate below; never replaces the outcome.
        errors.push(error);
      }
    }
    if (this.watcher) {
      try {
        await this.watcher.close();
      } catch (error) {
        // silent: retained in the close error aggregate below; never replaces the outcome.
        errors.push(error);
      }
      this.watcher = undefined;
    }
    if (errors.length > 0) {
      const message = errors.map(formatErr).join('; ');
      this.report(new Error(`stop request receiver close failed: ${message}`));
      return { ok: false, error: message, applied: this.appliedCount };
    }
    return { ok: true, applied: this.appliedCount };
  }

  private report(error: unknown): void {
    this.failureCount += 1;
    this.audit(SUBAGENT_AUDIT_EVENTS.RECOVERY_FALLBACK, `runId=${this.claim.runId}`,
      `attemptId=${this.claim.attemptId}`, 'context=stop_request_receiver', `error=${formatErr(error)}`);
    try {
      this.onError?.(error);
    } catch {
      // silent: the observer error callback cannot replace the receiver failure.
    }
  }

  private audit(event: string, ...columns: unknown[]): void {
    try {
      this.auditWriter?.write(event, ...columns);
    } catch (error) {
      try {
        writeHostStderr(`[subagent] stop request audit failed: ${formatErr(error)}\n`);
      } catch {
        // silent: stderr is best-effort and must not replace the receiver fact.
      }
    }
  }

  private wake(): void {
    this.pendingWake = true;
    const resolve = this.resolveWait;
    this.resolveWait = undefined;
    if (this.retryTimer !== undefined) {
      this.retryTimer.cancel();
      this.retryTimer = undefined;
    }
    resolve?.();
  }

  private async runLoop(): Promise<void> {
    const directory = this.store.stopRequestsDir(this.claim.ordinal);
    try {
      await this.fs.ensureDir(directory);
      if (this.closed) return;
      const absolute = this.fs.resolve(directory);
      const watcher = this.createWatcherFactory(absolute, () => { this.wake(); }, {
        recursive: false,
        persistent: true,
        stability: 'immediate',
        onReady: () => { this.wake(); },
        onError: error => {
          // A watcher error is retained; the named recheck cadence continues
          // scanning. There is no retry-count exhaustion.
          this.watcherFailed = true;
          this.scanFailed = true;
          this.report(error);
          this.wake();
        },
      });
      this.watcher = watcher;
      if (this.closed) {
        // close() raced watcher creation: close the late handle here and never scan.
        await watcher.close().catch(error => { // silent: retained by report below
          this.report(error);
        });
        this.watcher = undefined;
        return;
      }
    } catch (error) {
      // silent: report() records audit/error evidence; polling continues on the named cadence.
      this.report(error);
      this.watcherFailed = true;
      this.scanFailed = true;
    }

    while (!this.closed) {
      this.scanFailed = false;
      await this.scanOnce();
      if (this.closed) break;
      if (this.pendingWake) {
        this.pendingWake = false;
        continue;
      }
      // Normal operation also keeps the named fallback scan: watcher events only
      // wake early, they are never the correctness barrier for a lost event.
      await this.waitForWork(this.recheckMs);
    }
  }

  private async scanOnce(): Promise<void> {
    if (this.closed || this.currentScan) return;
    const scan = this.scanRequests();
    this.currentScan = scan;
    try {
      await scan;
    } finally {
      if (this.currentScan === scan) this.currentScan = undefined;
    }
  }

  private async scanRequests(): Promise<void> {
    this.scanCount += 1;
    const directory = this.store.stopRequestsDir(this.claim.ordinal);
    let entries;
    try {
      entries = await this.fs.list(directory, { includeDirs: false });
    } catch (error) {
      if (isFileNotFound(error)) return;
      this.scanFailed = true;
      this.report(error);
      return;
    }
    for (const entry of entries) {
      if (this.closed) return;
      if (!entry.isFile || !entry.name.endsWith('.json')) continue;
      if (entry.name.startsWith('.')) continue; // Atomic staging has no authority.
      const requestId = entry.name.slice(0, -'.json'.length);
      try {
        await this.processRequest(requestId);
      } catch (error) {
        // silent: report() records audit/error evidence; other requests continue.
        this.scanFailed = true;
        this.report(error);
        // Keep the request file and continue with other good requests.
      }
    }
  }

  private async processRequest(requestId: string): Promise<void> {
    const requestRead = await readStopRequestDocument(this.fs, this.store, this.claim, requestId);
    if (requestRead.kind === 'not_found') return;
    if (requestRead.kind === 'unknown') {
      this.audit(SUBAGENT_AUDIT_EVENTS.EXECUTION_IDENTITY_CONFLICT,
        `runId=${this.claim.runId}`, `attemptId=${this.claim.attemptId}`,
        `requestId=${requestId}`, `reason=stop_request_unreadable`, `error=${formatErr(requestRead.reason)}`);
      return;
    }
    const document = requestRead.document;
    if (!stopRequestMatchesClaim(document, this.claim, requestId)) {
      this.audit(SUBAGENT_AUDIT_EVENTS.EXECUTION_IDENTITY_CONFLICT,
        `runId=${this.claim.runId}`, `attemptId=${this.claim.attemptId}`,
        `requestId=${requestId}`, 'reason=stop_request_identity_mismatch');
      return;
    }
    if (!this.boundAccess) {
      this.audit(SUBAGENT_AUDIT_EVENTS.EXECUTION_IDENTITY_CONFLICT,
        `runId=${this.claim.runId}`, `attemptId=${this.claim.attemptId}`,
        `requestId=${requestId}`, 'reason=stop_request_fixed_capability_unavailable');
      return;
    }
    const inspected = inspectSubagentInputAccess(this.input, this.boundAccess);
    if (inspected.kind !== 'allowed') {
      this.audit(SUBAGENT_AUDIT_EVENTS.EXECUTION_IDENTITY_CONFLICT,
        `runId=${this.claim.runId}`, `attemptId=${this.claim.attemptId}`,
        `requestId=${requestId}`, `reason=stop_request_access_${inspected.error.reason}`);
      return;
    }

    // Step R3: a visible request file is not yet a receivable request. Confirm
    // the exact immutable bytes and their parent before any local stop.
    this.confirmRequest(requestRead.path);
    if (this.closed) return;
    const confirmed = await readStopRequestDocument(this.fs, this.store, this.claim, requestId);
    if (confirmed.kind !== 'found' || confirmed.document.requestDigest !== document.requestDigest) {
      this.scanFailed = true;
      this.audit(SUBAGENT_AUDIT_EVENTS.EXECUTION_IDENTITY_CONFLICT,
        `runId=${this.claim.runId}`, `attemptId=${this.claim.attemptId}`,
        `requestId=${requestId}`, 'reason=stop_request_changed_during_confirm');
      return;
    }
    if (this.closed) return;

    const existingAck = await readStopAcknowledgement(this.fs, this.store, this.claim, requestId);
    if (existingAck.kind === 'unknown') {
      // A visible but unreadable acknowledgement must never be overwritten.
      this.audit(SUBAGENT_AUDIT_EVENTS.EXECUTION_IDENTITY_CONFLICT,
        `runId=${this.claim.runId}`, `attemptId=${this.claim.attemptId}`,
        `requestId=${requestId}`, `reason=stop_acknowledgement_unreadable`,
        `error=${formatErr(existingAck.reason)}`);
      this.scanFailed = true;
      return;
    }
    if (existingAck.kind === 'found') {
      if (existingAck.document.requestDigest !== document.requestDigest) {
        this.audit(SUBAGENT_AUDIT_EVENTS.EXECUTION_IDENTITY_CONFLICT,
          `runId=${this.claim.runId}`, `attemptId=${this.claim.attemptId}`,
          `requestId=${requestId}`, 'reason=stop_acknowledgement_request_mismatch');
        return;
      }
      this.confirmAcknowledgement(existingAck.path);
      return;
    }

    const applied = this.applied.get(requestId);
    if (!applied && this.closed) return;
    const receipt = applied ?? {
      receipt: await this.requestLocalStop(document.reason),
      requestDigest: document.requestDigest,
    };
    if (!applied) {
      this.applied.set(requestId, receipt);
      this.appliedCount += 1;
    }
    const acknowledgement: StopAcknowledgementDocument = {
      schema_version: 1,
      kind: 'subagent_stop_acknowledgement',
      runId: this.claim.runId,
      resultDir: this.claim.resultDir,
      attemptId: this.claim.attemptId,
      ordinal: this.claim.ordinal,
      requestId,
      requestDigest: document.requestDigest,
      receipt: {
        accepted: receipt.receipt.accepted,
        state: receipt.receipt.state,
        persisted: receipt.receipt.persisted,
        durable: receipt.receipt.durable,
      },
      acknowledgedAtMs: this.now(),
    };
    const pathname = await this.publishAcknowledgement(acknowledgement);
    if (pathname !== undefined) this.confirmAcknowledgement(pathname);
  }

  /** Receiver-side durability barrier: final request file then its parent. */
  private confirmRequest(requestPath: string): void {
    try {
      this.fs.syncSync(requestPath);
      this.fs.syncSync(hostPath.dirname(requestPath));
    } catch (error) {
      throw new Error(`stop request could not be confirmed by the receiver: ${formatErr(error)}`);
    }
  }

  private confirmAcknowledgement(pathname: string): void {
    try {
      this.fs.syncSync(pathname);
      this.fs.syncSync(hostPath.dirname(pathname));
    } catch (error) {
      throw new Error(`stop acknowledgement could not be confirmed durable: ${formatErr(error)}`);
    }
  }

  private async publishAcknowledgement(document: StopAcknowledgementDocument): Promise<string | undefined> {
    const parsed = stopAcknowledgementSchema.safeParse(document);
    if (!parsed.success) throw new Error(`invalid stop acknowledgement: ${formatErr(parsed.error)}`);
    const directory = this.store.stopAcknowledgementsDir(this.claim.ordinal);
    // writeAtomic creates the parent; only the watched request directory needs
    // an explicit ensureDir before watch registration.
    const recordPath = this.store.stopAcknowledgementPath(this.claim.ordinal, document.requestId);
    const stagingPath = hostPath.join(directory, `.${document.requestId}.staging-${newUuid()}`);
    const receipt = await this.fs.writeAtomic(stagingPath, JSON.stringify(document));
    if (receipt.kind !== 'durable') {
      throw new Error(`stop acknowledgement staging write was not durable (${receipt.kind})`);
    }
    try {
      try {
        this.fs.linkExclusiveSync(stagingPath, recordPath);
      } catch (error) {
        if (!isEexist(error)) throw error;
        const existing = await readStopAcknowledgement(this.fs, this.store, this.claim, document.requestId);
        if (existing.kind === 'found' && existing.document.requestDigest === document.requestDigest) {
          return existing.path;
        }
        throw new Error('conflicting stop acknowledgement already exists');
      }
      this.audit(SUBAGENT_AUDIT_EVENTS.EXECUTION_RECORD_COMMITTED,
        `runId=${this.claim.runId}`, `path=${recordPath}`,
        `kind=stop_acknowledgement`, `durable=${receipt.kind === 'durable'}`);
      return recordPath;
    } finally {
      try {
        await this.fs.delete(stagingPath);
      } catch {
        // silent: staging has no authority; preserve the ack result.
      }
    }
  }

  private async waitForWork(ms: number | undefined): Promise<void> {
    if (this.closed || this.pendingWake) return;
    await new Promise<void>(resolve => {
      this.resolveWait = resolve;
      if (ms !== undefined) {
        this.retryTimer = systemClock.scheduleAfter(Math.max(0, ms), () => {
          this.retryTimer = undefined;
          this.resolveWait = undefined;
          resolve();
        }, { keepAlive: false });
      }
    });
    if (this.retryTimer !== undefined) {
      this.retryTimer.cancel();
      this.retryTimer = undefined;
    }
  }
}

export function createOriginalOwnerStopRequestDriver(
  options: SubagentStopRequestDriverOptions,
): SubagentStopRequestDriver {
  return new OriginalOwnerStopRequestDriver(options);
}
