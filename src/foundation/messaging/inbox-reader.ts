/**
 * InboxReader - Inbox message processor (Messaging L2)
 *
 * Pure message pull and file management. No file-watching.
 * - init(): ensure 4 dirs（pending/inflight/done/failed）+ reconcile orphaned inflight → pending
 * - drainInbox(): read pending, sort by priority, return entries (legacy, no file move)
 * - drainAndDeliver(): read pending, move to inflight/, return entries + handles
 * - ack/nack: confirm or reject delivery of inflight handles
 * - peekMetas(filter?): non-consuming peek pending metas with optional priority filter
 * - findByExtraMeta(key, value, opts?): dedup query — scan pending/inflight/done within window
 * - markDone/markFailed: move files to done/ or failed/ (legacy helpers)
 *
 * File-watching orchestration lives in Runtime (assembly layer).
 */

import { formatErr, decodeHexUtf8, getErrorCode } from "../node-utils/index.js";
import { newShortUuid } from  '../node-utils/index.js';
import type { FileSystem } from '../fs/index.js';
import { isFileNotFound, hostPath } from '../fs/index.js';
import type { InboxMessage, InboxHandle, InboxInitResult, InboxPeekResult } from '../messaging/types.js';
import { PRIORITY_VALUES, type Priority } from '../messaging/types.js';
import { decodeProcessRef, inspectProcessRef } from '../process-exec/index.js';
import { decodeInbox, encodeInbox } from './codec-inbox.js';
import type { MessagingAuditSink } from './audit-sink.js';
import {
  emitInboxDeduped,
  emitInboxDeferred,
  emitInboxDone,
  emitInboxFailed,
  emitInboxLegacyClawIdField,
  emitInboxListFailed,
  emitInboxMarkDoneFailed,
  emitInboxMetaFailed,
  emitInboxMisrouted,
  emitInboxMoveFailed,
  emitInboxNack,
  emitInboxPeekRaceSkip,
  emitInboxPriorityUnknown,
  emitInboxReconcile,
  emitInboxRestoreConflict,
  emitInboxStageQuarantine,
} from './audit-emit.js';
import { InboxWriter, type InboxMessageMeta } from './inbox-writer.js';
import { makeClawId } from '../claw-identity/index.js';
import { InboxListFailed, InboxMoveFailed } from './errors.js';
import { makeInboxTarget } from './dirs.js';
import { observeLegacyClaim, type ClaimProcessObserver } from './claim-process-observation.js';
import {
  CLAIM_STALE_THRESHOLD_MS,
  ClaimObservationPersistenceError,
  ClaimObservationStore,
  type ClaimDecision,
  type ClaimLease,
} from './claim-observation-store.js';
import {
  ClaimRecordUnavailableError,
  loadClaimDescriptor,
  type ClaimRecordEvidence,
} from './claim-record.js';
import { createBatchClaimCaptureScope, prepareClaimRecord } from './claim-record-store.js';
import { recordRecoveryIo } from './recovery-io-evidence.js';

// Phase 992: inbox-reader owns its transient-read error to avoid reaching into dialog-store internals.
class InboxReadError extends Error {
  constructor(message: string, readonly causeErr: unknown) {
    super(message);
    this.name = 'InboxReadError';
  }
}




function classifyErrno(err: unknown): 'ENOSPC' | 'EACCES' | 'EIO' | 'EMFILE' | 'ENOENT' | 'OTHER' {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = getErrorCode(err);
    if (code === 'ENOSPC' || code === 'EACCES' || code === 'EIO' || code === 'EMFILE' || code === 'ENOENT') {
      return code;
    }
  }
  return 'OTHER';
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function extractTaskDedupKey(message: InboxMessage): { key?: string; shortTaskId?: string; fullTaskId?: string } {
  try {
    const parsed = JSON.parse(message.content);
    if (typeof parsed.taskId === 'string') {
      return { key: parsed.taskId, shortTaskId: parsed.taskId };
    }
    if (typeof parsed.fullTaskId === 'string') {
      return { key: parsed.fullTaskId, fullTaskId: parsed.fullTaskId };
    }
  } catch {
    // silent: non-JSON inbox content has no taskId — dedupe skipped by design
  }
  return {};
}

function compareInboxEntries(a: InboxEntry, b: InboxEntry): number {
  const pa = PRIORITY_VALUES[a.message.priority] ?? PRIORITY_VALUES.normal;
  const pb = PRIORITY_VALUES[b.message.priority] ?? PRIORITY_VALUES.normal;
  if (pa !== pb) return pb - pa;
  const ta = new Date(a.message.timestamp).getTime() || 0;
  const tb = new Date(b.message.timestamp).getTime() || 0;
  return ta - tb;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => [key, canonicalize(nested)]),
  );
}

/** Delivery bookkeeping is not part of the stable business identity of a message. */
function inboxBusinessIdentity(message: InboxMessage): string {
  const metadata = message.metadata === undefined
    ? undefined
    : Object.fromEntries(Object.entries(message.metadata).filter(
        ([key]) => key !== 'delivery_attempts' && key !== 'last_redelivered_at',
      ));
  return JSON.stringify(canonicalize({ ...message, ...(metadata !== undefined && { metadata }) }));
}

class InboxIdentityConflictError extends Error {
  constructor(id: string, detail: string) {
    super(`Inbox identity "${id}" is not unique: ${detail}`);
    this.name = 'InboxIdentityConflictError';
  }
}

// phase 196: inbox 状态机状态空间单源、扫描语义决策编入 switch。
// 未来加新态（如 'archived'）必触 INBOX_LOCATIONS 扩 + 编译期 assertNever
// catch missing case、自动暴露所有 helper（如本 findByExtraMeta）需做语义决策的点。
const INBOX_LOCATIONS = ['pending', 'inflight', 'done', 'failed'] as const;
type InboxLocation = typeof INBOX_LOCATIONS[number];

/** Locations that findByExtraMeta returns on hit (failed/ scanning is by-design declined). */
export type ScannedInboxLocation = Exclude<InboxLocation, 'failed'>;

export interface InboxEntry {
  message: InboxMessage;
  filePath: string;
}

/** Phase 994: drainInbox result includes error summary for observability. */
interface DrainInboxResult {
  entries: InboxEntry[];
  transientErrors: number;  // files kept in pending for retry (InboxReadError)
  permanentErrors: number;  // files moved to failed/
}

type PendingViewIssue =
  | { kind: 'transient_read'; filePath: string; error: InboxReadError }
  | { kind: 'malformed'; filePath: string; error: Error }
  | { kind: 'duplicate'; filePath: string; duplicateOf: string; shortTaskId?: string; fullTaskId?: string; id?: string; type?: string };

interface PendingView {
  entries: InboxEntry[];
  issues: PendingViewIssue[];
}

type RestoreOutcome = 'restored' | 'vanished' | 'deduped' | 'conflict';

/** Optional drain routing controls; omitted options preserve legacy taskId dedupe. */
export interface InboxDrainOptions {
  /** Excluded messages are delivered normally but neither claim nor match a taskId dedupe slot. */
  readonly excludeFromTaskDedup?: (message: InboxMessage) => boolean;
}

/** Claimed inbox entries and their durable settlement handles. */
export interface InboxDeliveryBatch {
  readonly entries: InboxEntry[];
  readonly handles: InboxHandle[];
  readonly transientErrors: number;
  readonly permanentErrors: number;
}

/**
 * Phase 1782: typed delivery batch outcome.
 *
 * claim/move 中途失败必须显式携带停止原因 + 已处理/未处理 evidence，
 * 不得把 partial batch 压平为完整成功：
 * - `complete`：pending entries 全部 claim 并 move 到 inflight/。
 * - `partial_failure`：claim（pending 读取/malformed quarantine）、quarantine
 *   （duplicate 隔离，fail-closed 不交付主副本）或 move（→ inflight/）失败；
 *   携带 stage、entry identity 或逐文件 failures、原始 error 与已 claim 的
 *   entries/handles。已交付 handles 仍可正常 ack/nack/markMisrouted；未处理
 *   entries 留在 pending/（不丢、不重复 claim），caller 必须显式处理（audit
 *   /降级继续），下轮 drain 幂等重试。
 */
// @verifies Messaging-BATCH
export type InboxDeliveryResult =
  | (InboxDeliveryBatch & { readonly kind: 'complete' })
  | (InboxDeliveryBatch & {
      readonly kind: 'partial_failure';
      readonly stage: 'claim' | 'move';
      readonly entry?: string;
      readonly error: unknown;
    })
  | (InboxDeliveryBatch & {
      readonly kind: 'partial_failure';
      readonly stage: 'quarantine';
      readonly failures: readonly { readonly file: string; readonly error: unknown }[];
    });

/** Exact-ID lookup/claim outcome. Failures never collapse into `absent`. */
export type InboxIdentityResult =
  | { kind: 'claimed'; message: InboxMessage; handle: InboxHandle }
  | { kind: 'pending' | 'inflight' | 'done'; message: InboxMessage }
  | { kind: 'absent' }
  | { kind: 'unknown' | 'conflict'; error: unknown };

interface InboxIdentityHit {
  message: InboxMessage;
  filePath: string;
  location: 'pending' | 'inflight' | 'done';
  identity: string;
}

type PendingClaimResult =
  | { kind: 'claimed'; entry: InboxEntry; handle: InboxHandle }
  | { kind: 'failed'; stage: 'claim' | 'move'; error: unknown };

/**
 * Minimal session used by an inbox delivery consumer.
 *
 * Messaging owns observation, claim, settlement, and quarantine semantics;
 * consumers do not need the reader's legacy mutation or dedup-query surface.
 */
export interface InboxDeliverySession {
  init(): Promise<InboxInitResult>;
  drainAndDeliver(options?: InboxDrainOptions): Promise<InboxDeliveryResult>;
  ack(handle: InboxHandle): Promise<void>;
  nack(handle: InboxHandle, reason?: string): Promise<void>;
  /**
   * Phase 1967 Step B: 预算延后 —— inflight→pending，不做 redelivery 计数
   * （不调 _markRedelivery、不递增 delivery_attempts），区别于 nack 的失败重投语义。
   */
  defer(handle: InboxHandle, reason: string): Promise<void>;
  markMisrouted(handle: InboxHandle): Promise<void>;
  peekMetas(filter?: { priority?: Priority[] }): Promise<InboxPeekResult<InboxMessageMeta[]>>;
  peekPending(): Promise<PendingView>;
}

export class PendingViewError extends Error {
  constructor(readonly view: PendingView) {
    super(`Pending view incomplete: ${view.issues.length} issue(s)`);
    this.name = 'PendingViewError';
  }
}

/**
 * phase 1804: Messaging-owned pending cleanup typed outcome
 * （Daemon heartbeat 清理归 owner；调用方不见目录/文件名/删除动作）。
 */
export type CleanupPendingResult =
  | { kind: 'complete'; removed: number }
  | { kind: 'partial'; removed: number; failures: readonly { messageId?: string; error: string }[] };

/**
 * 最小清理 capability（phase 1804）：只按解码后的 message type 清理 pending/，
 * 不暴露通用 predicate 删除。
 */
export interface InboxMaintenance {
  cleanupPendingByType(type: string): Promise<CleanupPendingResult>;
}

export interface InboxReaderOptions {
  readonly processObserver?: ClaimProcessObserver;
}

export class InboxReader implements InboxDeliverySession, InboxMaintenance {
  static create(
    fs: FileSystem,
    audit: MessagingAuditSink,
    clawRoot: string,
    options?: InboxReaderOptions,
  ): InboxReader {
    const target = makeInboxTarget(clawRoot);
    return new InboxReader(
      target.pendingDir,
      target.doneDir,
      target.failedDir,
      fs,
      audit,
      target.inflightDir,
      target.misroutedDir,
      options?.processObserver,
    );
  }

  private readonly inflightDir: string;
  // phase 442: misroutedDir 隔离 to=<other_claw> 误投消息、与 done/failed 同级独立子目录
  private readonly misroutedDir: string;

  private constructor(
    private readonly pendingDir: string,
    private readonly doneDir: string,
    private readonly failedDir: string,
    private readonly fs: FileSystem,
    private readonly audit: MessagingAuditSink,
    inflightDir: string,
    misroutedDir: string,
    private readonly processObserver?: ClaimProcessObserver,
  ) {
    this.inflightDir = inflightDir;
    this.misroutedDir = misroutedDir;
  }

  /**
   * Mint a branded InboxHandle. Only InboxReader may create handles so that
   * ack/nack/markMisrouted can rely on the handle having originated from
   * drainAndDeliver() under this reader's inflight directory.
   */
  private _makeHandle(filePath: string, originalFileName: string): InboxHandle {
    return { filePath, originalFileName } as InboxHandle;
  }

  /**
   * Validate that a handle points inside this reader's inflight directory
   * and that the original filename is a plain basename.
   * Returns the safe, normalized source path.
   */
  private _validateHandle(handle: InboxHandle): string {
    const normalized = hostPath.normalize(handle.filePath);
    const normalizedInflight = hostPath.normalize(this.inflightDir);

    // Reject any traversal attempt (.. segments).
    if (hostPath.splitSegments(normalized).includes('..')) {
      throw new Error(`Path traversal detected in handle: "${handle.filePath}"`);
    }

    // Ensure the path is contained within the inflight directory.
    if (normalized === normalizedInflight || !hostPath.isWithin(normalizedInflight, normalized)) {
      throw new Error(`Path traversal detected in handle: "${handle.filePath}"`);
    }

    if (handle.originalFileName !== hostPath.basename(handle.originalFileName)) {
      throw new Error(`Invalid originalFileName in handle: "${handle.originalFileName}"`);
    }
    return normalized;
  }

  /**
   * Ensure inbox directories exist + reconcile orphaned inflight files.
   *
   * phase 1781: 返回 typed recovery outcome —— reconcile list/read/move 失败
   * 返回 `degraded`（携带阶段/entry identity/原始 error），不得伪装为 ready；
   * 目录创建与 stage 恢复失败依旧 throw（显式失败）。
   */
  async init(): Promise<InboxInitResult> {
    await this.fs.ensureDir(this.pendingDir);
    await this.fs.ensureDir(this.doneDir);
    await this.fs.ensureDir(this.failedDir);
    await this.fs.ensureDir(this.inflightDir);
    await this.fs.ensureDir(this.misroutedDir);  // phase 442
    const outcome = await this._reconcileInflight();
    await this._recoverStaged();  // phase 1021: recover crash-leftover stage files
    return outcome;
  }

  /**
   * Reconcile orphaned inflight files back to pending on startup.
   * Guarantees DP「中断可恢复」+「未经显式决策不得丢弃」。
   *
   * Phase 930: inflight filenames carry a claim lease `{pid}_{startTime}_{originalName}`.
   * Only explicitly gone owners or eligible expired leases are reclaimed.
   *
   * Phase 1781: 失败不静默——list 失败即 degraded；read(move-stat)/move 失败记录首个
   * 失败（保留 entry identity 与原始 error）后继续处置其余 entry（各自独立、
   * _restoreToPending 幂等冲突感知，重试不会重复 disposition），未恢复 entry
   * 留在 inflight/ 原处。
   */
  private async _reconcileInflight(): Promise<InboxInitResult> {
    let observationStore: ClaimObservationStore | undefined;
    const getObservationStore = (): ClaimObservationStore => {
      observationStore ??= new ClaimObservationStore(this.fs, this.inflightDir);
      return observationStore;
    };

    let entries: { name: string }[] = [];
    try {
      entries = await this.fs.list(this.inflightDir, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return { kind: 'ready', recovered: 0 };
      const reason = formatErr(err);
      emitInboxListFailed(this.audit, {
        dir: this.inflightDir,
        op: 'reconcile',
        errorCode: classifyErrno(err),
        reason,
      });
      await recordRecoveryIo(getObservationStore(), this.audit, {
        operation: 'list', stage: 'list', path: this.inflightDir, error: err,
      });
      return { kind: 'degraded', stage: 'list', error: err, recovered: 0 };
    }

    const CLAIM_RE = /^(\d+)_([0-9a-f]+)_(.+\.md)$/i;
    let revertedCount = 0;
    // 首个失败证据（entry identity + 原始 error）；其余 entry 继续处置
    let firstFailure: { stage: 'read' | 'move'; entry: string; error: unknown } | null = null;

    for (const entry of entries) {
      if (!entry.name.endsWith('.md')) continue;

      const sourcePath = hostPath.join(this.inflightDir, entry.name);
      const match = entry.name.startsWith('mclaim_') ? null : entry.name.match(CLAIM_RE);
      let originalName = match ? match[3] : entry.name;
      let facts: ReturnType<typeof observeLegacyClaim> | undefined;
      let claim: ClaimRecordEvidence | undefined;
      let decision: ClaimDecision | undefined;
      let lease: ClaimLease | undefined;
      let shouldStat = !match;
      let legacyIdentityUnknown = false;

      if (entry.name.startsWith('mclaim_')) {
        let loaded: Awaited<ReturnType<typeof loadClaimDescriptor>>;
        try {
          loaded = await loadClaimDescriptor(this.fs, this.inflightDir, entry.name, 'inbox');
        } catch (error) {
          if (!(error instanceof ClaimRecordUnavailableError)) throw error;
          claim = {
            ...(error.recordPath !== undefined && { recordPath: error.recordPath }),
            ...(error.raw !== undefined && { raw: error.raw }),
            issue: error.issue,
          };
          const recoveryError = error.cause ?? error;
          if (error.issue.kind === 'io') {
            await recordRecoveryIo(getObservationStore(), this.audit, {
              operation: 'read',
              stage: 'read',
              path: error.recordPath ?? sourcePath,
              error: recoveryError,
              rawName: entry.name,
              originalName: entry.name,
            });
          }
          await getObservationStore().recordObservation({
            rawName: entry.name,
            originalName: entry.name,
            claim,
          }, { originalClaimReadError: recoveryError });
          throw error;
        }
        originalName = loaded.descriptor.originalName;
        claim = { recordPath: loaded.recordPath, raw: loaded.raw };
        const capture = loaded.descriptor.capture;
        if (capture.kind === 'captured') {
          const decode = this.processObserver?.decodeProcessRef ?? decodeProcessRef;
          const inspect = this.processObserver?.inspectProcessRef ?? inspectProcessRef;
          const decoded = decode(capture.value);
          facts = {
            decoded,
            ...(decoded.kind === 'decoded' && { observed: inspect(decoded.value) }),
          };
          await getObservationStore().recordObservation({
            rawName: entry.name,
            originalName,
            process: facts,
            claim,
          });
          if (decoded.kind !== 'decoded') {
            decision = { kind: 'retain', reason: 'invalid_reference' };
            await getObservationStore().recordDecision({
              rawName: entry.name,
              originalName,
              process: facts,
              claim,
              decision,
            });
            throw new ClaimRecordUnavailableError(entry.name, {
              kind: decoded.kind === 'unsupported_version' ? 'unsupported' : 'invalid',
              detail: decoded.kind === 'invalid'
                ? `process reference is invalid: ${decoded.reason}`
                : 'process reference version is not supported',
            }, { recordPath: loaded.recordPath, raw: loaded.raw });
          }
          decision = facts.observed?.kind === 'gone'
            ? { kind: 'reclaim', reason: 'process_gone' }
            : {
                kind: 'retain',
                reason: facts.observed?.kind === 'alive' ? 'alive' : 'unknown',
              };
          shouldStat = false;
        } else {
          await getObservationStore().recordObservation({
            rawName: entry.name,
            originalName,
            claim,
          });
          if (capture.kind === 'unknown') {
            // A failed capture is not a reference-free historical lease.
            decision = { kind: 'retain', reason: 'unknown' };
            shouldStat = false;
          } else {
            shouldStat = true;
          }
        }
      } else if (match) {
        const pid = parseInt(match[1], 10);
        const startTimeHex = match[2];
        facts = observeLegacyClaim(
          pid,
          startTimeHex === '0' ? undefined : decodeHexUtf8(startTimeHex),
          this.processObserver,
        );
        await getObservationStore().recordObservation({
          rawName: entry.name,
          originalName,
          process: facts,
        });

        if (facts.decoded.kind !== 'decoded') {
          decision = { kind: 'retain', reason: 'invalid_reference' };
        } else if (facts.observed?.kind === 'gone') {
          decision = { kind: 'reclaim', reason: 'process_gone' };
        } else if (startTimeHex !== '0') {
          // Legacy nonzero startTimes cannot establish identity or lease eligibility.
          decision = {
            kind: 'retain',
            reason: facts.observed?.kind === 'alive' ? 'alive' : 'unknown',
          };
        } else if (facts.observed?.kind === 'unknown') {
          // Stat may prove the lease is still active, but an expired lease never
          // authorizes recovery when the holder identity is unknown.
          legacyIdentityUnknown = true;
          shouldStat = true;
        } else {
          // An alive v0 owner without a startTime retains the original mtime lease.
          shouldStat = true;
        }
      }

      if (shouldStat) {
        let mtime: number;
        try {
          const stat = await this.fs.stat(sourcePath);
          mtime = stat.mtime.getTime();
        } catch (err) {
          if (!isFileNotFound(err)) {
            // phase 1781: read 失败不再 throw 中断整批 —— 记录证据、该 entry 留 inflight/
            emitInboxMoveFailed(this.audit, {
              file: entry.name,
              op: 'reconcile_stat',
              errorCode: classifyErrno(err),
              reason: formatErr(err),
            });
            await recordRecoveryIo(getObservationStore(), this.audit, {
              operation: 'stat',
              stage: 'read',
              path: sourcePath,
              error: err,
              rawName: entry.name,
              originalName,
            });
            firstFailure ??= { stage: 'read', entry: entry.name, error: err };
          }
          await getObservationStore().recordDecision({
            rawName: entry.name,
            originalName,
            ...(facts !== undefined && { process: facts }),
            ...(claim !== undefined && { claim }),
            decision: {
              kind: 'skip',
              reason: isFileNotFound(err) ? 'source_absent' : 'stat_failed',
            },
          }, { originalStatError: err });
          continue;
        }

        const observedAtMs = Date.now();
        lease = {
          thresholdMs: CLAIM_STALE_THRESHOLD_MS,
          observedAtMs,
          ...(Number.isFinite(mtime) ? { valueMs: mtime } : { valueMsText: String(mtime) }),
        };
        const leaseElapsed = Number.isFinite(mtime) && observedAtMs - mtime >= CLAIM_STALE_THRESHOLD_MS;
        decision = legacyIdentityUnknown
          ? { kind: 'retain', reason: leaseElapsed ? 'unknown' : 'lease_active' }
          : leaseElapsed
            ? { kind: 'reclaim', reason: 'lease_elapsed' }
            : { kind: 'retain', reason: 'lease_active' };
      }

      if (decision === undefined) throw new Error('unreachable inbox claim decision state');
      await getObservationStore().recordDecision({
        rawName: entry.name,
        originalName,
        ...(facts !== undefined && { process: facts }),
        ...(claim !== undefined && { claim }),
        ...(lease !== undefined && { lease }),
        decision,
      });
      if (decision.kind !== 'reclaim') continue;

      try {
        // phase 1020: conflict-aware restore — never silently overwrite a pending
        // file with the same name (bare rename semantics).
        const restored = await this._restoreToPending(sourcePath, originalName, 'reconcile');
        if (restored === 'restored') revertedCount++;
      } catch (err) {
        if (err instanceof ClaimObservationPersistenceError) throw err;
        const reason = formatErr(err);
        emitInboxMoveFailed(this.audit, {
          file: entry.name,
          op: 'reconcile_pending',
          errorCode: classifyErrno(err),
          reason,
        });
        firstFailure ??= { stage: 'move', entry: entry.name, error: err };
      }
    }

    if (revertedCount > 0) {
      emitInboxReconcile(this.audit, {
        revertedCount,
        from: 'inflight',
        to: 'pending',
        reason: 'startup_reconcile',
      });
    }

    if (firstFailure) {
      return {
        kind: 'degraded',
        stage: firstFailure.stage,
        entry: firstFailure.entry,
        error: firstFailure.error,
        recovered: revertedCount,
      };
    }
    return { kind: 'ready', recovered: revertedCount };
  }

  /**
   * phase 1021 + phase 1034: recover crash-leftover stage files in pending/.
   *
   * `_restoreToPending` stages inflight files as `.tmp_<uuid>_<name>.staging`
   * inside pending/. A crash between the target claim (O_EXCL write) and the
   * stage cleanup leaves the `.staging` file behind. On startup, finish the
   * interrupted restore with the same three-way semantics:
   *   - target missing   → complete the restore (claim name, drop stage)
   *   - same content     → the claim succeeded before the crash; drop the
   *                        redundant stage copy (dedupe audit)
   *   - different content → DLQ the stage copy to failed/ (both preserved)
   *
   * phase 1034: additionally recover the legacy `.tmp_<uuid>_<original>.md`
   * stage files produced before the `.staging` rename. Unparseable legacy
   * stage files are quarantined to failed/ and audited instead of silently
   * skipped.
   */
  private async _recoverStaged(): Promise<void> {
    const STAGE_RE = /^\.tmp_[a-f0-9]{8}_(.+)\.staging$/;
    const OLD_STAGE_RE = /^\.tmp_([a-f0-9]{8})_(.+\.md)$/;
    const observationStore = new ClaimObservationStore(this.fs, this.pendingDir);

    let entries: { name: string }[] = [];
    try {
      entries = await this.fs.list(this.pendingDir, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return;
      await recordRecoveryIo(observationStore, this.audit, {
        operation: 'list', stage: 'list', path: this.pendingDir, error: err,
      });
      throw err;
    }

    let revertedCount = 0;

    for (const entry of entries) {
      // 新版格式: .tmp_<uuid>_<original>.staging
      if (entry.name.endsWith('.staging')) {
        const match = entry.name.match(STAGE_RE);
        if (!match) {
          // 无法可靠解析 staging 文件名 → 移入 failed/ 隔离审计（与旧格式一致）
          const stagePath = hostPath.join(this.pendingDir, entry.name);
          const quarantineName = `${Date.now()}_${newShortUuid()}_quarantine_staging_${entry.name}`;
          const quarantinePath = hostPath.join(this.failedDir, quarantineName);
          try {
            await this.fs.move(stagePath, quarantinePath);
          } catch (err) {
            if (isFileNotFound(err)) continue;
            await recordRecoveryIo(observationStore, this.audit, {
              operation: 'move',
              stage: 'recover_stage_quarantine',
              path: stagePath,
              sourcePath: stagePath,
              targetPath: quarantinePath,
              completedActions: ['stage_existing'],
              error: err,
              rawName: entry.name,
            });
            throw err;
          }
          emitInboxStageQuarantine(this.audit, {
            file: entry.name,
            reason: 'unparseable_staging_format',
          });
          continue;
        }
        const originalName = match[1];
        const stagePath = hostPath.join(this.pendingDir, entry.name);
        let stageContent: string;
        try {
          stageContent = await this.fs.read(stagePath);
        } catch (err) {
          if (isFileNotFound(err)) continue;
          await recordRecoveryIo(observationStore, this.audit, {
            operation: 'read',
            stage: 'recover_stage',
            path: stagePath,
            sourcePath: stagePath,
            targetPath: hostPath.join(this.pendingDir, originalName),
            completedActions: ['stage_existing'],
            error: err,
            rawName: entry.name,
            originalName,
          });
          throw err;
        }
        const result = await this._resolveStagedFile(entry.name, originalName, stageContent);
        if (result === 'restored') revertedCount++;
        continue;
      }

      // 旧版格式 (phase 1020 之前): .tmp_<uuid>_<original>.md
      if (entry.name.startsWith('.tmp_') && entry.name.endsWith('.md')) {
        const match = entry.name.match(OLD_STAGE_RE);
        if (!match) {
          // 无法可靠解析原文件名 → 移入 failed/ 隔离审计
          const stagePath = hostPath.join(this.pendingDir, entry.name);
          const quarantineName = `${Date.now()}_${newShortUuid()}_quarantine_${entry.name}`;
          const quarantinePath = hostPath.join(this.failedDir, quarantineName);
          try {
            await this.fs.move(stagePath, quarantinePath);
          } catch (err) {
            if (isFileNotFound(err)) continue;
            await recordRecoveryIo(observationStore, this.audit, {
              operation: 'move',
              stage: 'recover_stage_quarantine',
              path: stagePath,
              sourcePath: stagePath,
              targetPath: quarantinePath,
              completedActions: ['stage_existing'],
              error: err,
              rawName: entry.name,
            });
            throw err;
          }
          emitInboxStageQuarantine(this.audit, {
            file: entry.name,
            reason: 'unparseable_old_stage_format',
          });
          continue;
        }
        const originalName = match[2];  // group 2 = 原文件名（含 .md）
        const stagePath = hostPath.join(this.pendingDir, entry.name);
        let stageContent: string;
        try {
          stageContent = await this.fs.read(stagePath);
        } catch (err) {
          if (isFileNotFound(err)) continue;
          await recordRecoveryIo(observationStore, this.audit, {
            operation: 'read',
            stage: 'recover_stage',
            path: stagePath,
            sourcePath: stagePath,
            targetPath: hostPath.join(this.pendingDir, originalName),
            completedActions: ['stage_existing'],
            error: err,
            rawName: entry.name,
            originalName,
          });
          throw err;
        }
        const result = await this._resolveStagedFile(entry.name, originalName, stageContent);
        if (result === 'restored') revertedCount++;
        continue;
      }
    }

    if (revertedCount > 0) {
      emitInboxReconcile(this.audit, {
        revertedCount,
        from: 'stage',
        to: 'pending',
        reason: 'startup_stage_recover',
      });
    }
  }

  /**
   * phase 1034: 三向 stage 文件恢复决策（新旧格式共用）。
   *
   * @returns 'restored' — 目标不存在，已恢复为原文件名
   *          'deduped'  — 目标存在且同内容，stage 副本已删除
   *          'dlq'      — 目标存在但不同内容，stage 已移入 failed/
   */
  private async _resolveStagedFile(
    stageName: string,
    originalName: string,
    stageContent: string,
  ): Promise<'restored' | 'vanished' | 'deduped' | 'dlq'> {
    const stagePath = hostPath.join(this.pendingDir, stageName);
    const targetPath = hostPath.join(this.pendingDir, originalName);
    const observationStore = new ClaimObservationStore(this.fs, this.pendingDir);
    const identity = { rawName: stageName, originalName };
    const completedActions = ['stage_existing'];
    const read = async (filePath: string): Promise<string | null> => {
      try {
        return await this.fs.read(filePath);
      } catch (err) {
        if (isFileNotFound(err)) return null;
        await recordRecoveryIo(observationStore, this.audit, {
          operation: 'read',
          stage: 'recover_stage',
          path: filePath,
          sourcePath: filePath,
          targetPath: filePath === targetPath ? stagePath : targetPath,
          completedActions: [...completedActions],
          error: err,
          ...identity,
        });
        throw err;
      }
    };
    const publish = async (): Promise<void> => {
      try {
        this.fs.writeExclusiveSync(targetPath, stageContent);
      } catch (err) {
        if (getErrorCode(err) === 'EEXIST' || isFileNotFound(err)) throw err;
        await recordRecoveryIo(observationStore, this.audit, {
          operation: 'restore',
          stage: 'recover_stage',
          path: targetPath,
          sourcePath: stagePath,
          targetPath,
          completedActions: [...completedActions],
          error: err,
          ...identity,
        });
        throw err;
      }
    };
    const deleteStage = async (): Promise<void> => {
      try {
        this.fs.deleteSync(stagePath);
      } catch (err) {
        if (isFileNotFound(err)) return;
        await recordRecoveryIo(observationStore, this.audit, {
          operation: 'delete',
          stage: 'recover_stage',
          path: stagePath,
          sourcePath: stagePath,
          targetPath,
          completedActions: [...completedActions],
          error: err,
          ...identity,
        });
        throw err;
      }
    };
    const moveStage = async (destination: string): Promise<boolean> => {
      try {
        await this.fs.move(stagePath, destination);
        return true;
      } catch (err) {
        if (isFileNotFound(err)) return false;
        await recordRecoveryIo(observationStore, this.audit, {
          operation: 'move',
          stage: 'recover_stage',
          path: stagePath,
          sourcePath: stagePath,
          targetPath: destination,
          completedActions: [...completedActions],
          error: err,
          ...identity,
        });
        throw err;
      }
    };

    let targetContent = await read(targetPath);
    if (targetContent === null) {
      try {
        // 崩溃发生在 target claim 之前 → 完成恢复
        await publish();
        completedActions.push('publish');
        await deleteStage();
        return 'restored';
      } catch (err) {
        if (getErrorCode(err) !== 'EEXIST') throw err;
        // 并发写入出现了 target → 重读，fall through 到三向决策
        targetContent = await read(targetPath);
        if (targetContent === null) {
          // target 在 EEXIST→重读之间又消失了（极端竞态）→ 重试恢复
          await publish();
          await deleteStage();
          return 'restored';
        }
      }
    }

    if (stageContent === targetContent) {
      // 崩溃发生在 claim 之后、stage 清理之前 → 丢弃冗余副本
      await deleteStage();
      emitInboxDeduped(this.audit, { file: originalName });
      return 'deduped';
    }

    // target 存在且内容不同 → 双方保留，stage 入 failed/DLQ
    const dlqPath = hostPath.join(this.failedDir, `${Date.now()}_${newShortUuid()}_${originalName}`);
    if (!await moveStage(dlqPath)) return 'vanished';
    emitInboxRestoreConflict(this.audit, { file: originalName, op: 'recover_stage', stageName });
    return 'dlq';
  }

  /**
   * Phase 1153 Step C: shared pending read view — list, decode, sort, identify duplicates.
   * No side effects (no move/ack/nack). Malformed/transient issues are reported in
   * the view; callers decide whether to fail-closed (peek) or apply consumptive handling
   * (drain).
   */
  private async _readPendingView(opts?: {
    emitObservability?: boolean;
    excludeFromTaskDedup?: (message: InboxMessage) => boolean;
  }): Promise<PendingView> {
    let files: { name: string }[] = [];
    try {
      files = await this.fs.list(this.pendingDir, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return { entries: [], issues: [] };
      const reason = formatErr(err);
      emitInboxListFailed(this.audit, {
        dir: this.pendingDir,
        op: 'peek',
        errorCode: classifyErrno(err),
        reason,
      });
      throw new InboxListFailed(this.pendingDir, err);
    }

    const decoded: InboxEntry[] = [];
    const issues: PendingViewIssue[] = [];
    const firstPathByTaskId = new Map<string, string>();

    for (const entry of files) {
      if (!entry.name.endsWith('.md')) continue;
      if (entry.name.startsWith('.tmp_')) continue;  // phase 1021: defense-in-depth — never drain temp files
      const filePath = hostPath.join(this.pendingDir, entry.name);
      try {
        let content: string;
        try {
          content = await this.fs.read(filePath);
        } catch (readErr) {
          if (isFileNotFound(readErr)) continue;  // race: consumed between list and read
          throw new InboxReadError(`I/O error reading inbox file: ${formatErr(readErr)}`, readErr);
        }
        const message = decodeInbox(content);
        if (opts?.emitObservability !== false) {
          if (message.extraMeta?.__original_priority !== undefined) {
            emitInboxPriorityUnknown(this.audit, {
              file: entry.name,
              original: message.extraMeta.__original_priority,
              fallback: message.priority,
            });
          }
          if (message.extraMeta?.__legacy_claw_id !== undefined) {
            emitInboxLegacyClawIdField(this.audit, {
              file: entry.name,
              clawId: makeClawId(message.extraMeta.__legacy_claw_id),
            });
          }
        }

        const { key, shortTaskId, fullTaskId } = opts?.excludeFromTaskDedup?.(message)
          ? {}
          : extractTaskDedupKey(message);
        const duplicateOf = key ? firstPathByTaskId.get(key) : undefined;
        if (duplicateOf) {
          issues.push({
            kind: 'duplicate',
            filePath,
            duplicateOf,
            shortTaskId,
            fullTaskId,
            id: message.id,
            type: message.type,
          });
        } else {
          if (key) firstPathByTaskId.set(key, filePath);
          decoded.push({ message, filePath });
        }
      } catch (err) {
        if (err instanceof InboxReadError) {
          issues.push({ kind: 'transient_read', filePath, error: err });
        } else {
          issues.push({ kind: 'malformed', filePath, error: toError(err) });
        }
      }
    }

    decoded.sort(compareInboxEntries);
    return { entries: decoded, issues };
  }

  /**
   * Phase 1153 Step C: non-consuming pending view for context-gate fingerprinting.
   * Duplicate entries are acceptable (they yield a unique semantic view). Any
   * I/O or parse failure is typed and fail-closed — never silently returned as empty.
   */
  async peekPending(): Promise<PendingView> {
    const view = await this._readPendingView({ emitObservability: false });
    if (view.issues.some(i => i.kind !== 'duplicate')) {
      throw new PendingViewError(view);
    }
    return view;
  }

  /**
   * Phase 1869 (Step C): 未结算事实枚举 —— 扫 pending/ + inflight/（与
   * findByExtraMeta 同口径 by-design 排除 done/failed），解码后按三要素
   * （type / from / metadata.contract_id）精确匹配，返回全部命中及其位置。
   * 只读、不 init/drain/ack；读取或解码失败原样抛出（不折空——caller 不得
   * 以空集推断「不存在」，这是 pending-only 单视图缺口的收口面）。
   */
  async peekUnsettled(filter: {
    type: string;
    from: string;
    contractId: string;
  }): Promise<Array<{ id: string; location: 'pending' | 'inflight' }>> {
    const hits: Array<{ id: string; location: 'pending' | 'inflight' }> = [];
    const locations: Array<{ dir: string; location: 'pending' | 'inflight' }> = [
      { dir: this.pendingDir, location: 'pending' },
      { dir: this.inflightDir, location: 'inflight' },
    ];
    for (const { dir, location } of locations) {
      let entries: { name: string }[] = [];
      try {
        entries = await this.fs.list(dir, { includeDirs: false });
      } catch (err) {
        if (isFileNotFound(err)) continue;
        throw err;
      }
      for (const entry of entries) {
        if (!entry.name.endsWith('.md')) continue;
        if (entry.name.startsWith('.tmp_')) continue;  // phase 1021: defense-in-depth — never read temp files
        const message = decodeInbox(await this.fs.read(hostPath.join(dir, entry.name)));
        if (
          message.type === filter.type &&
          message.from === filter.from &&
          message.metadata?.contract_id === filter.contractId
        ) {
          hits.push({ id: message.id, location });
        }
      }
    }
    return hits;
  }

  /**
   * Read all pending messages, sort by priority (desc) then timestamp (asc).
   *
   * Side effects (phase 427 Step C, review N12 — replaces earlier self-contradictory
   * "non-consuming read" claim):
   * - Malformed files are moved to failed/ via markFailed (consumed for that file).
   * - Duplicate-taskId files are moved to done/ via markDone (deduped consumed).
   * - Successful entries remain in pending/ — caller decides via markDone/markFailed.
   *
   * Legacy path; Runtime should prefer drainAndDeliver().
   */
  async drainInbox(): Promise<DrainInboxResult> {
    const view = await this._readPendingView();
    await this._applyPendingIssues(view.issues);
    return this._toDrainResult(view);
  }

  private async _applyPendingIssues(issues: PendingViewIssue[]): Promise<void> {
    for (const issue of issues) {
      if (issue.kind === 'duplicate') {
        const fileName = hostPath.basename(issue.filePath);
        emitInboxDeduped(this.audit, {
          file: fileName,
          shortTaskId: issue.shortTaskId,
          fullTaskId: issue.fullTaskId,
          id: issue.id,
          type: issue.type,
        });
        try {
          await this.markDone(issue.filePath);
        } catch (e) {
          if (!isFileNotFound(e)) {
            // phase 578: 加 file forensic col
            emitInboxMarkDoneFailed(this.audit, { file: fileName, reason: (e as Error).message });
          }
        }
      } else if (issue.kind === 'malformed') {
        const fileName = hostPath.basename(issue.filePath);
        const reason = formatErr(issue.error);
        emitInboxFailed(this.audit, {
          file: fileName,
          errorCode: classifyErrno(issue.error),
          reason,
        });
        try {
          await this.markFailed(issue.filePath);
        } catch (moveErr) {
          const vanished = isFileNotFound(moveErr) ||
            (moveErr instanceof InboxMoveFailed && isFileNotFound(moveErr.cause));
          if (vanished) continue;  // race: vanished after pending view
          throw moveErr;
        }
      } else {
        // Phase 992: InboxReadError (transient read fault) stays in pending for retry.
        const fileName = hostPath.basename(issue.filePath);
        emitInboxFailed(this.audit, {
          file: fileName,
          errorCode: classifyErrno(issue.error.causeErr),
          reason: `transient IO error — kept in pending: ${formatErr(issue.error)}`,
        });
      }
    }
  }

  private _toDrainResult(view: PendingView): DrainInboxResult {
    return {
      entries: view.entries,
      transientErrors: view.issues.filter(i => i.kind === 'transient_read').length,
      permanentErrors: view.issues.filter(i => i.kind === 'malformed').length,
    };
  }

  private async _listIdentityEntries(dir: string): Promise<{ name: string }[]> {
    try {
      return await this.fs.list(dir, { includeDirs: false });
    } catch (error) {
      if (isFileNotFound(error)) return [];
      throw error;
    }
  }

  private _identityNames(entries: readonly { name: string }[]): string[] {
    return entries
      .map(entry => entry.name)
      .filter(name => name.endsWith('.md') || name.endsWith('.staging'))
      .sort();
  }

  /**
   * Read actual message bodies in all durable inbox locations. A second directory
   * listing and hit re-read reject cross-location movement instead of treating a
   * moving or unreadable copy as absence.
   */
  private async _readIdentityHits(id: string): Promise<InboxIdentityHit[]> {
    const locations = [
      { location: 'pending', dir: this.pendingDir },
      { location: 'inflight', dir: this.inflightDir },
      { location: 'done', dir: this.doneDir },
    ] as const;
    const listedNames = new Map<InboxIdentityHit['location'], string[]>();
    const hits: InboxIdentityHit[] = [];

    for (const { location, dir } of locations) {
      const entries = await this._listIdentityEntries(dir);
      listedNames.set(location, this._identityNames(entries));
      for (const entry of entries) {
        if (entry.name.endsWith('.staging') || entry.name.startsWith('.tmp_')) {
          if (entry.name.endsWith('.md') || entry.name.endsWith('.staging')) {
            throw new Error(`Inbox identity lookup encountered an in-flight stage file: ${entry.name}`);
          }
          continue;
        }
        if (!entry.name.endsWith('.md')) continue;
        const filePath = hostPath.join(dir, entry.name);
        const message = decodeInbox(await this.fs.read(filePath));
        if (message.id === id) {
          hits.push({ message, filePath, location, identity: inboxBusinessIdentity(message) });
        }
      }
    }

    for (const { location, dir } of locations) {
      const currentNames = this._identityNames(await this._listIdentityEntries(dir));
      if (JSON.stringify(currentNames) !== JSON.stringify(listedNames.get(location))) {
        throw new Error(`Inbox identity lookup was unstable in ${location}`);
      }
    }
    for (const hit of hits) {
      const current = decodeInbox(await this.fs.read(hit.filePath));
      if (current.id !== id) {
        throw new Error(`Inbox identity lookup was unstable at ${hit.filePath}`);
      }
      const identity = inboxBusinessIdentity(current);
      if (identity !== hit.identity) {
        throw new InboxIdentityConflictError(id, 'a copy changed during lookup');
      }
      hit.message = current;
    }
    return hits;
  }

  /**
   * Resolve one exact message ID without consuming a whole batch. `inspect` is
   * read-only. `claim` first applies the existing recovery protocol, then claims
   * only a pending hit; live/unknown inflight owners are never taken over.
   */
  async byId(id: string, mode: 'inspect' | 'claim'): Promise<InboxIdentityResult> {
    try {
      if (mode === 'claim') {
        const recovery = await this._reconcileInflight();
        if (recovery.kind === 'degraded') return { kind: 'unknown', error: recovery.error };
        await this._recoverStaged();
      }

      const hits = await this._readIdentityHits(id);
      if (hits.length === 0) return { kind: 'absent' };
      if (new Set(hits.map(hit => hit.identity)).size !== 1) {
        throw new InboxIdentityConflictError(id, 'copies have different business content');
      }
      const hit = hits.find(candidate => candidate.location === 'inflight')
        ?? hits.find(candidate => candidate.location === 'pending')
        ?? hits[0];
      if (mode === 'inspect' || hit.location !== 'pending') {
        return { kind: hit.location, message: hit.message };
      }

      const claimed = await this._claimPendingEntry(
        { message: hit.message, filePath: hit.filePath },
        createBatchClaimCaptureScope(),
      );
      if (claimed.kind === 'failed') return { kind: 'unknown', error: claimed.error };

      // Once the move succeeds, a failed reread/identity check must not strand a
      // live claim without its handle. Return it to pending without redelivery
      // bookkeeping, preserving both failures if settlement itself cannot finish.
      try {
        const message = decodeInbox(await this.fs.read(claimed.handle.filePath));
        if (message.id !== id || inboxBusinessIdentity(message) !== hit.identity) {
          throw new InboxIdentityConflictError(id, 'claimed content failed verification');
        }
        return { kind: 'claimed', message, handle: claimed.handle };
      } catch (verificationError) {
        try {
          await this.defer(claimed.handle, 'post_move_verification_failed');
        } catch (restoreError) {
          throw new AggregateError(
            [verificationError, restoreError],
            'Selective claim verification and pending restore failed',
            { cause: verificationError },
          );
        }
        throw verificationError;
      }
    } catch (error) {
      // silent: the original failure is returned as typed unknown/conflict evidence.
      return {
        kind: error instanceof InboxIdentityConflictError ? 'conflict' : 'unknown',
        error,
      };
    }
  }

  /**
   * Drain pending messages and move them to inflight/ (delivered but not yet acked).
   * Returns both decoded entries and handles for subsequent ack/nack.
   * Crash before ack → init() reconcile moves inflight/ back to pending/.
   */
  async drainAndDeliver(options: InboxDrainOptions = {}): Promise<InboxDeliveryResult> {
    // Reconcile on every active recovery pass, not only during init(). A degraded
    // reconcile is already audited; keep draining the entries that are available.
    try {
      await this._reconcileInflight();
    } catch (err) {
      if (!(err instanceof ClaimObservationPersistenceError)
        && !(err instanceof ClaimRecordUnavailableError)) throw err;
      return {
        kind: 'partial_failure',
        entries: [],
        handles: [],
        transientErrors: 0,
        permanentErrors: 0,
        stage: 'claim',
        entry: err.entry,
        error: err,
      };
    }
    // Pending 读取失败：尚未 claim 任何 entry，保留原始 error 交 caller。
    let view: PendingView;
    try {
      view = await this._readPendingView(options);
    } catch (err) {
      // silent: the original pending-view error is returned as typed partial_failure evidence.
      return {
        kind: 'partial_failure',
        entries: [],
        handles: [],
        transientErrors: 0,
        permanentErrors: 0,
        stage: 'claim',
        entry: err instanceof InboxMoveFailed ? hostPath.basename(err.filePath) : undefined,
        error: err,
      };
    }

    // duplicate 必须先于主副本交付完成隔离。任何真实失败均 fail-closed：
    // 主副本及其他 entries 本轮不 claim，失败路径与底层原始 error 显式返回。
    const quarantineFailures: { file: string; error: unknown }[] = [];
    for (const issue of view.issues) {
      if (issue.kind !== 'duplicate') continue;
      const fileName = hostPath.basename(issue.filePath);
      try {
        await this.markDone(issue.filePath);
        emitInboxDeduped(this.audit, {
          file: fileName,
          shortTaskId: issue.shortTaskId,
          fullTaskId: issue.fullTaskId,
          id: issue.id,
          type: issue.type,
        });
      } catch (error) {
        const vanished = isFileNotFound(error) ||
          (error instanceof InboxMoveFailed && isFileNotFound(error.cause));
        if (vanished) continue; // quarantine-success: concurrent consumer already moved it
        emitInboxMarkDoneFailed(this.audit, { file: fileName, reason: formatErr(error) });
        quarantineFailures.push({
          file: issue.filePath,
          error: error instanceof InboxMoveFailed ? error.cause : error,
        });
      }
    }
    if (quarantineFailures.length > 0) {
      return {
        kind: 'partial_failure',
        entries: [],
        handles: [],
        transientErrors: view.issues.filter(i => i.kind === 'transient_read').length,
        permanentErrors: view.issues.filter(i => i.kind === 'malformed').length,
        stage: 'quarantine',
        failures: quarantineFailures,
      };
    }

    // malformed quarantine 失败仍属 claim；duplicates 已在上方全部成功处置。
    try {
      await this._applyPendingIssues(view.issues.filter(issue => issue.kind !== 'duplicate'));
    } catch (err) {
      // silent: the original quarantine error is returned as typed partial_failure evidence.
      return {
        kind: 'partial_failure',
        entries: [],
        handles: [],
        transientErrors: 0,
        permanentErrors: 0,
        stage: 'claim',
        entry: err instanceof InboxMoveFailed ? hostPath.basename(err.filePath) : undefined,
        error: err,
      };
    }
    const { entries, transientErrors, permanentErrors } = this._toDrainResult(view);
    const handles: InboxHandle[] = [];
    const deliveredEntries: InboxEntry[] = [];

    const batchScope = createBatchClaimCaptureScope();
    for (const entry of entries) {
      const claimed = await this._claimPendingEntry(entry, batchScope);
      if (claimed.kind === 'failed') {
        // Phase 1782: preserve earlier deliveries and the original failure. The
        // failed and later entries remain pending instead of becoming a false success.
        return {
          kind: 'partial_failure',
          entries: deliveredEntries,
          handles,
          transientErrors,
          permanentErrors,
          stage: claimed.stage,
          entry: hostPath.basename(entry.filePath),
          error: claimed.error,
        };
      }
      handles.push(claimed.handle);
      deliveredEntries.push(claimed.entry);
    }

    return { kind: 'complete', entries: deliveredEntries, handles, transientErrors, permanentErrors };

  }

  /** Shared single-entry claim path used by batch drain and exact-ID claim. */
  private async _claimPendingEntry(
    entry: InboxEntry,
    batchScope: ReturnType<typeof createBatchClaimCaptureScope>,
  ): Promise<PendingClaimResult> {
    const fileName = hostPath.basename(entry.filePath);
    let prepared: Awaited<ReturnType<typeof prepareClaimRecord>>;
    try {
      prepared = await prepareClaimRecord(this.fs, this.inflightDir, 'inbox', fileName, batchScope);
    } catch (error) {
      // silent: the original preparation error is returned as typed claim evidence.
      return { kind: 'failed', stage: 'claim', error };
    }

    const inflightPath = hostPath.join(this.inflightDir, prepared.claimName);
    try {
      await this.fs.move(entry.filePath, inflightPath);
    } catch (error) {
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'deliver_inflight',
        errorCode: classifyErrno(error),
        reason: formatErr(error),
      });
      return { kind: 'failed', stage: 'move', error };
    }

    // mtime update is best-effort; failure does not invalidate the delivery.
    try {
      const now = new Date();
      await this.fs.utimes(inflightPath, now, now);
    } catch (error) {
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'deliver_utimes',
        errorCode: classifyErrno(error),
        reason: formatErr(error),
      });
    }

    return {
      kind: 'claimed',
      entry: { message: entry.message, filePath: inflightPath },
      handle: this._makeHandle(inflightPath, fileName),
    };
  }

  /** Acknowledge handle: move from inflight/ to done/ */
  async ack(handle: InboxHandle): Promise<void> {
    const sourcePath = this._validateHandle(handle);
    const fileName = handle.originalFileName;
    const uuid8 = newShortUuid();
    const targetPath = hostPath.join(this.doneDir, `${Date.now()}_${uuid8}_${fileName}`);
    try {
      await this.fs.move(sourcePath, targetPath);
    } catch (err) {
      const reason = formatErr(err);
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'ack_done',
        errorCode: classifyErrno(err),
        reason,
      });
      throw new InboxMoveFailed(handle.filePath, 'ack_done', err);
    }
    emitInboxDone(this.audit, { file: fileName });
  }

  /**
   * phase 442 (review N3-C-H1 / R2-C-N1): Move inflight handle to misrouted/
   * for `to=<other_claw>` messages.
   *
   * Preserves the file (vs ack→done/ which conflates with normally-processed
   * messages), giving DP「持久化一切信息」+ DP「事后可审计」a dedicated quarantine
   * sink. Caller (Runtime._drainAndInjectFromInbox unaddressed branch) uses this
   * instead of ack().
   */
  async markMisrouted(handle: InboxHandle): Promise<void> {
    const sourcePath = this._validateHandle(handle);
    const fileName = handle.originalFileName;
    const uuid8 = newShortUuid();
    const targetPath = hostPath.join(this.misroutedDir, `${Date.now()}_${uuid8}_${fileName}`);
    try {
      await this.fs.move(sourcePath, targetPath);
    } catch (err) {
      const reason = formatErr(err);
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'misrouted',
        errorCode: classifyErrno(err),
        reason,
      });
      throw new InboxMoveFailed(handle.filePath, 'misrouted', err);
    }
    emitInboxMisrouted(this.audit, { file: fileName });
  }

  /**
   * Phase 1967 Step B: 预算延后 —— inflight/ 回 pending/，不做 redelivery 计数。
   * defer 是预算轮转（本轮未选中），不是失败重投；崩溃窗口由 inflight reconcile 兜底。
   */
  async defer(handle: InboxHandle, reason: string): Promise<void> {
    const sourcePath = this._validateHandle(handle);
    const fileName = handle.originalFileName;
    let outcome: RestoreOutcome;
    try {
      // 不调 _markRedelivery：defer 不递增 delivery_attempts。
      outcome = await this._restoreToPending(sourcePath, fileName, 'defer');
    } catch (err) {
      if (err instanceof ClaimObservationPersistenceError) throw err;
      const errReason = formatErr(err);
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'defer_pending',
        errorCode: classifyErrno(err),
        reason: errReason,
      });
      throw new InboxMoveFailed(handle.filePath, 'defer_pending', err);
    }
    if (outcome === 'vanished') {
      const err = Object.assign(new Error('inflight source vanished before defer'), { code: 'ENOENT' });
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'defer_vanished',
        errorCode: 'ENOENT',
        reason: formatErr(err),
      });
      throw new InboxMoveFailed(handle.filePath, 'defer_pending', err);
    }
    if (outcome !== 'restored') return;
    emitInboxDeferred(this.audit, { file: fileName, reason });
  }

  /** Negative acknowledge: move from inflight/ back to pending/ */
  async nack(handle: InboxHandle, reason?: string): Promise<void> {
    const sourcePath = this._validateHandle(handle);
    const fileName = handle.originalFileName;
    let outcome: RestoreOutcome;
    try {
      // Phase 1955 Step D：幂等业务消息重投递计数（首次 timestamp 保持不变）。
      await this._markRedelivery(sourcePath, fileName);
      // phase 1020: conflict-aware restore — dedupe/conflict paths are audited
      // inside _restoreToPending and sourcePath no longer exists afterwards, so
      // skip the INBOX_NACK emit there.
      outcome = await this._restoreToPending(sourcePath, fileName, 'nack');
    } catch (err) {
      if (err instanceof ClaimObservationPersistenceError) throw err;
      const errReason = formatErr(err);
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'nack_pending',
        errorCode: classifyErrno(err),
        reason: errReason,
      });
      throw new InboxMoveFailed(handle.filePath, 'nack_pending', err);
    }
    if (outcome === 'vanished') {
      const err = Object.assign(new Error('inflight source vanished before nack'), { code: 'ENOENT' });
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'nack_vanished',
        errorCode: 'ENOENT',
        reason: formatErr(err),
      });
      throw new InboxMoveFailed(handle.filePath, 'nack_pending', err);
    }
    if (outcome !== 'restored') return;
    emitInboxNack(this.audit, { file: fileName, reason });
  }

  /**
   * Phase 1955 Step D：nack 重投递时递增幂等业务消息的 delivery_attempts。
   * 仅改写带 idempotency_key 的消息（普通消息内容保持不变）；解析失败的不改写，
   * 由后续 drain 的既有错误处置暴露。
   */
  private async _markRedelivery(sourcePath: string, originalName: string): Promise<void> {
    const observationStore = new ClaimObservationStore(this.fs, hostPath.dirname(sourcePath));
    const identity = { rawName: hostPath.basename(sourcePath), originalName };
    let raw: string;
    try {
      raw = await this.fs.read(sourcePath);
    } catch (err) {
      if (isFileNotFound(err)) return;
      await recordRecoveryIo(observationStore, this.audit, {
        operation: 'read', stage: 'nack_redelivery', path: sourcePath, error: err, ...identity,
      });
      throw err;
    }
    let message: InboxMessage;
    try {
      message = decodeInbox(raw);
    } catch {
      return;   // 非合法 inbox 编码：不改写；原样走既有 nack 协议
    }
    if (message.metadata?.idempotency_key === undefined) return;
    const attempts = Number.parseInt(message.metadata.delivery_attempts ?? '0', 10);
    message.metadata = {
      ...message.metadata,
      delivery_attempts: String(Number.isFinite(attempts) ? attempts + 1 : 1),
      last_redelivered_at: new Date().toISOString(),
    };
    try {
      await this.fs.writeAtomic(sourcePath, encodeInbox(message));
    } catch (error) {
      if (!isFileNotFound(error)) {
        await recordRecoveryIo(observationStore, this.audit, {
          operation: 'restore', stage: 'nack_redelivery', path: sourcePath, error, ...identity,
        });
      }
      throw error;
    }
  }

  /**
   * phase 1020: restore an inflight file back to pending/ with conflict detection.
   *
   * Bare `rename(2)` silently overwrites a same-named pending file; this method
   * replaces it with a 3-stage protocol (mirrors outbox-reader._reconcileProcessing
   * semantics, but TOCTOU-safe via O_EXCL create-if-absent):
   *
   *   Stage 1 — atomic stage: move source to a unique temp name inside pending/
   *             (cannot conflict). ENOENT → another consumer already handled it.
   *   Stage 2 — atomic detect: if the target name is absent, claim it with an
   *             O_EXCL exclusive write (fails atomically with EEXIST if the
   *             target appears concurrently — no exists→rename window).
   *   Stage 3 — conflict resolve: target exists → compare content.
   *             same content → archive the stage copy to done/ (dedupe);
   *             different content → stage copy to failed/ DLQ (both preserved).
   *
   * @returns whether the message was restored, vanished, deduped, or quarantined
   *          after a conflict. Callers must not treat vanished as success.
   */
  private async _restoreToPending(
    sourcePath: string,
    originalName: string,
    op: string,
  ): Promise<RestoreOutcome> {
    // Stage 1 — atomic stage (unique name cannot conflict).
    // phase 1021: `.staging` suffix — must NOT end with `.md`, or a crash between
    // the target claim and the stage cleanup would leave a drainable duplicate.
    const stageName = `.tmp_${newShortUuid()}_${originalName}.staging`;
    const stagePath = hostPath.join(this.pendingDir, stageName);
    const targetPath = hostPath.join(this.pendingDir, originalName);
    const observationStore = new ClaimObservationStore(this.fs, hostPath.dirname(sourcePath));
    const identity = { rawName: hostPath.basename(sourcePath), originalName };
    const completedActions: string[] = [];
    const fail = async (
      operation: 'restore' | 'read' | 'move' | 'delete',
      failurePath: string,
      error: unknown,
      targetPath?: string,
    ): Promise<void> => {
      await recordRecoveryIo(observationStore, this.audit, {
        operation,
        stage: op === 'reconcile' ? 'move' : op,
        path: failurePath,
        sourcePath: failurePath,
        ...(targetPath !== undefined && { targetPath }),
        completedActions: [...completedActions],
        error,
        ...identity,
      });
    };
    try {
      await this.fs.move(sourcePath, stagePath);
    } catch (err) {
      if (isFileNotFound(err)) return 'vanished'; // concurrent ack/cleanup already handled
      await fail('move', sourcePath, err, stagePath);
      throw err;
    }
    completedActions.push('stage');
    const readTarget = async (): Promise<string | null> => {
      try {
        return await this.fs.read(targetPath);
      } catch (err) {
        if (isFileNotFound(err)) return null;
        await fail('read', targetPath, err, stagePath);
        throw err;
      }
    };
    const readStage = async (): Promise<string | null> => {
      try {
        return await this.fs.read(stagePath);
      } catch (err) {
        if (isFileNotFound(err)) return null;
        await fail('read', stagePath, err, targetPath);
        throw err;
      }
    };
    const deleteStage = async (): Promise<void> => {
      try {
        this.fs.deleteSync(stagePath);
      } catch (err) {
        if (isFileNotFound(err)) return;
        await fail('delete', stagePath, err, targetPath);
        throw err;
      }
    };
    const publish = async (stageContent: string): Promise<void> => {
      try {
        this.fs.writeExclusiveSync(targetPath, stageContent);
      } catch (err) {
        if (getErrorCode(err) === 'EEXIST' || isFileNotFound(err)) throw err;
        await fail('restore', targetPath, err, stagePath);
        throw err;
      }
    };

    // Stage 2 — atomic create-if-absent via O_EXCL exclusive write
    let targetContent = await readTarget();
    if (targetContent === null) {
      const stageContent = await readStage();
      if (stageContent === null) return 'vanished';
      try {
        await publish(stageContent);
        completedActions.push('publish');
        await deleteStage();
        return 'restored';
      } catch (err) {
        if (getErrorCode(err) !== 'EEXIST') throw err;
        // target appeared concurrently → re-read and fall through to Stage 3
        targetContent = await readTarget();
        if (targetContent === null) return 'vanished';
      }
    }

    // Stage 3 — conflict resolution: target exists
    const stageContent = await readStage();
    if (stageContent === null) return 'vanished';
    if (stageContent === targetContent) {
      // same content → archive the stage copy to done/, keep the pending target
      const archivePath = hostPath.join(this.doneDir, `${Date.now()}_${newShortUuid()}_${originalName}`);
      try {
        await this.fs.move(stagePath, archivePath);
      } catch (err) {
        if (isFileNotFound(err)) return 'vanished';
        await fail('move', stagePath, err, archivePath);
        throw err;
      }
      emitInboxDeduped(this.audit, { file: originalName });
      return 'deduped';
    }
    // different content → keep both: stage copy goes to failed/ DLQ
    const dlqPath = hostPath.join(this.failedDir, `${Date.now()}_${newShortUuid()}_${originalName}`);
    try {
      await this.fs.move(stagePath, dlqPath);
    } catch (err) {
      if (isFileNotFound(err)) return 'vanished';
      await fail('move', stagePath, err, dlqPath);
      throw err;
    }
    emitInboxRestoreConflict(this.audit, { file: originalName, op, stageName });
    return 'conflict';
  }

  /** Move processed file to done/ (legacy helper; ack() preferred) */
  async markDone(filePath: string): Promise<void> {
    const fileName = hostPath.basename(filePath);
    const uuid8 = newShortUuid();
    const targetPath = hostPath.join(this.doneDir, `${Date.now()}_${uuid8}_${fileName}`);
    try {
      await this.fs.move(filePath, targetPath);
    } catch (err) {
      const reason = formatErr(err);
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'done',
        errorCode: classifyErrno(err),
        reason,
      });
      throw new InboxMoveFailed(filePath, 'done', err);
    }
    emitInboxDone(this.audit, { file: fileName });
  }

  /**
   * Lightweight pending message count — no file reads, directory list only.
   * ENOENT is a legitimate empty result; all other list failures remain unavailable.
   */
  async peekPendingCount(): Promise<InboxPeekResult<number>> {
    try {
      const entries = await this.fs.list(this.pendingDir, { includeDirs: false });
      const value = entries.filter(e => e.name.endsWith('.md')).length;
      return { kind: value === 0 ? 'empty' : 'found', value };
    } catch (err) {
      if (isFileNotFound(err)) return { kind: 'empty', value: 0 };
      const reason = formatErr(err);
      emitInboxListFailed(this.audit, {
        dir: this.pendingDir,
        op: 'peek_count',
        errorCode: classifyErrno(err),
        reason,
      });
      return { kind: 'unavailable', stage: 'list', path: this.pendingDir, error: err };
    }
  }

  /** Non-consuming peek of inbox meta entries (no file move, no delete). */
  async peekMetas(filter?: { priority?: Priority[] }): Promise<InboxPeekResult<InboxMessageMeta[]>> {
    let entries: { name: string }[] = [];
    try {
      entries = await this.fs.list(this.pendingDir, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return { kind: 'empty', value: [] };
      const reason = formatErr(err);
      emitInboxListFailed(this.audit, {
        dir: this.pendingDir,
        op: 'peek',
        errorCode: classifyErrno(err),
        reason,
      });
      return { kind: 'unavailable', stage: 'list', path: this.pendingDir, error: err };
    }

    const results: InboxMessageMeta[] = [];
    for (const entry of entries) {
      if (!entry.name.endsWith('.md')) continue;
      const filePath = hostPath.join(this.pendingDir, entry.name);
      let result: ReturnType<typeof InboxWriter.readMeta>;
      try {
        result = InboxWriter.readMeta(this.fs, filePath);
      } catch (error) {
        // silent: the thrown metadata error is returned unchanged as typed unavailable evidence.
        return { kind: 'unavailable', stage: 'read', path: filePath, error };
      }
      if (!result.ok) {
        if (result.error.kind === 'not_found') {
          emitInboxPeekRaceSkip(this.audit, { file: entry.name });
          continue;
        }
        emitInboxMetaFailed(this.audit, { file: entry.name, kind: result.error.kind });
        return {
          kind: 'unavailable',
          stage: result.error.kind === 'parse_failed' ? 'decode' : 'read',
          path: filePath,
          error: result.error.cause,
        };
      }
      const meta = result.value;
      if (filter?.priority && !filter.priority.includes(meta.priority as Priority)) continue;
      results.push(meta);
    }
    return { kind: results.length === 0 ? 'empty' : 'found', value: results };
  }

  /**
   * phase 1804: Messaging-owned pending cleanup（按解码 meta.type 匹配，不解析文件名 substring）。
   *
   * - 仅扫 pending/；解码失败/删除失败 → failure evidence + 保留文件（不静默删、不猜测）；
   * - race（list 后文件被消费）→ 跳过不计 failure；
   * - list 故障（非 ENOENT）→ partial{removed:0} + list 失败证据 + audit。
   */
  async cleanupPendingByType(type: string): Promise<CleanupPendingResult> {
    let entries: { name: string }[];
    try {
      entries = await this.fs.list(this.pendingDir, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return { kind: 'complete', removed: 0 };
      const reason = formatErr(err);
      emitInboxListFailed(this.audit, {
        dir: this.pendingDir,
        op: 'cleanup',
        errorCode: classifyErrno(err),
        reason,
      });
      return { kind: 'partial', removed: 0, failures: [{ error: reason }] };
    }

    let removed = 0;
    const failures: { messageId?: string; error: string }[] = [];
    for (const entry of entries) {
      if (!entry.name.endsWith('.md')) continue;
      const filePath = hostPath.join(this.pendingDir, entry.name);
      const meta = InboxWriter.readMeta(this.fs, filePath);
      if (!meta.ok) {
        if (meta.error.kind === 'not_found') continue;  // race：已被消费，非 failure
        // 损坏消息无法解码 type → 保留文件 + evidence（不猜测、不误删）
        failures.push({ error: `meta decode failed: kind=${meta.error.kind}` });
        continue;
      }
      if (meta.value.type !== type) continue;
      try {
        await this.fs.delete(filePath);
        removed++;
      } catch (e) {
        if (isFileNotFound(e)) continue;  // race: consumed between readMeta and delete
        failures.push({ messageId: meta.value.id, error: formatErr(e) });
      }
    }
    return failures.length > 0
      ? { kind: 'partial', removed, failures }
      : { kind: 'complete', removed };
  }

  /**
   * Find first inbox message whose extraMeta[key] === value.
   *
   * Scope (forward state-machine order):
   * - pending/ (any age)
   * - inflight/ (any age — drained but not yet acked, phase 196)
   * - done/ (mtime within opts.includeDoneWithinMs)
   *
   * `failed/` is NOT scanned by-design: failed inbox handling should let caller
   * (e.g. outbox-summary cron dedup) re-emit, not be suppressed by dedup.
   *
   * Returns first hit (no need to enumerate all).
   *
   * Use case: dedup query — caller wants to check "is there already a delivered/pending/
   * inflight message with this hash within 24h?" before writing a new one.
   *
   * Performance: parses every candidate file's meta (no index). For high-frequency
   * queries, caller should cache result or this method should grow a hash index sidecar.
   *
   * 扫描 inbox 状态机正向 3 态（pending → inflight → done within window）。
   * `failed/` 不扫为显式语义决策：失败的 inbox 处理应让 caller（如 outbox-summary
   * cron dedup）re-emit、不该 dedup 屏蔽。该决策编入下方 switch `case 'failed'`
   * 语言层面、未来作者无需重新推导。
   *
   * 状态空间扩态时（如未来加 'archived'）：
   *   1. INBOX_LOCATIONS 加 literal → InboxLocation type 自动扩
   *   2. 本函数 switch 必报 TS error（assertNever default 不再 unreachable）
   *   3. 作者被强制处理新态的扫描/不扫语义决策
   *
   * Phase 1869 (Step D) 边界声明（owner 显式契约，caller 可依赖的承诺面）：
   *   ① 跨目录顺序扫描、非原子——无快照保证：扫描期间其他写者可能改变目录内容，
   *      caller 不得据一次 null 结果推「全队列唯一」；需要更强保证须走独立
   *      owner 协议（升档项，不在本接口）；
   *   ② `failed/` 不扫 = 显式语义决策（见上），caller 对失败消息应 re-emit；
   *   ③ 确认语义承诺边界 = 正常单实例串行链中「可见消息」的确认，不含
   *      exactly-once、跨进程互斥或掉电耐久性保证。
   *
   * @returns null if no hit, else { file: <basename>, location: ScannedInboxLocation }
   */
  async findByExtraMeta(
    key: string,
    value: string,
    opts: { includeDoneWithinMs?: number } = {},
  ): Promise<{ file: string; location: ScannedInboxLocation } | null> {
    for (const location of INBOX_LOCATIONS) {
      const hit = await this._tryScanLocation(location, key, value, opts);
      if (hit) return hit;
    }
    return null;
  }

  private async _tryScanLocation(
    location: InboxLocation,
    key: string,
    value: string,
    opts: { includeDoneWithinMs?: number },
  ): Promise<{ file: string; location: ScannedInboxLocation } | null> {
    switch (location) {
      case 'pending': {
        const file = await this._scanByExtraMeta(this.pendingDir, key, value, undefined);
        return file ? { file, location: 'pending' } : null;
      }
      case 'inflight': {
        // phase 196: 扫 inflight 修 outbox-summary cron tick 在 motion drain→ack 窗口
        // 的 dedup miss、无 mtime 窗口（inflight 本应短暂态、文件不该长期驻留）。
        const file = await this._scanByExtraMeta(this.inflightDir, key, value, undefined);
        return file ? { file, location: 'inflight' } : null;
      }
      case 'done': {
        const windowMs = opts.includeDoneWithinMs ?? 0;
        if (windowMs <= 0) return null;
        const cutoff = Date.now() - windowMs;
        const file = await this._scanByExtraMeta(this.doneDir, key, value, cutoff);
        return file ? { file, location: 'done' } : null;
      }
      case 'failed':
        // 显式语义决策：failed/ 不扫、让 caller re-emit。本 case 不可改为扫描、
        // 否则 dedup 会屏蔽失败的通知、违反「失败需重新通知」契约。
        return null;
      default: {
        const _exhaustive: never = location;
        return _exhaustive;
      }
    }
  }

  private async _scanByExtraMeta(
    dir: string,
    key: string,
    value: string,
    mtimeCutoff: number | undefined,
  ): Promise<string | null> {
    let entries: { name: string }[] = [];
    try {
      entries = await this.fs.list(dir, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return null;
      throw err; // EACCES/EIO → propagate — caller must not assume "no duplicate"
    }

    for (const entry of entries) {
      if (!entry.name.endsWith('.md')) continue;
      const filePath = hostPath.join(dir, entry.name);

      if (mtimeCutoff !== undefined) {
        try {
          const s = await this.fs.stat(filePath);
          if (s.mtime.getTime() < mtimeCutoff) continue;
        } catch (statErr) {
          if (isFileNotFound(statErr)) continue; // TOCTOU
          throw statErr; // real I/O error → propagate
        }
      }

      const result = InboxWriter.readMeta(this.fs, filePath);
      if (!result.ok) {
        // TOCTOU: file vanished between list and read → skip
        if (result.error.kind === 'not_found') continue;
        // Real error: permission, I/O, parse → propagate. Can't give a definitive "no duplicate".
        // Phase 1869 (Step D): 保留完整 cause 链（typed InboxMetaError 含原始异常），
        // 调用方可据此分类与审计——不再只留 kind 丢原错误。
        throw new Error(`Dedup scan failed reading ${filePath}: ${result.error.kind}`, { cause: result.error });
      }
      const meta = result.value;
      if (meta[key] === value) return entry.name;
    }
    return null;
  }

  /** Move failed file to failed/ (legacy helper) */
  async markFailed(filePath: string): Promise<void> {
    const fileName = hostPath.basename(filePath);
    const uuid8 = newShortUuid();
    const targetPath = hostPath.join(this.failedDir, `${Date.now()}_${uuid8}_${fileName}`);
    try {
      await this.fs.move(filePath, targetPath);
    } catch (err) {
      const reason = formatErr(err);
      emitInboxMoveFailed(this.audit, {
        file: fileName,
        op: 'failed',
        errorCode: classifyErrno(err),
        reason,
      });
      throw new InboxMoveFailed(filePath, 'failed', err);
    }
  }
}


export function createInboxReader(
  fs: FileSystem,
  audit: MessagingAuditSink,
  clawRoot: string,
  options?: InboxReaderOptions,
): InboxReader {
  return InboxReader.create(fs, audit, clawRoot, options);
}
