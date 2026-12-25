/**
 * @module L4.ContractSystem
 * Contract lifecycle orchestrator — thin class / 装配 + delegate
 *
 * 业务逻辑下沉到 sub-module:
 * - types.ts        / 5 interface
 * - lock.ts         / lock primitives
 * - discovery.ts    / loadActive/Paused
 * - persistence.ts  / yaml + progress.json fs helpers
 * - verifier-job.ts / runContractVerifier
 * - lifecycle.ts    / cancel/markCorrupted/isComplete/commitTerminalLifecycle
 * - verification.ts / completeSubtask + verification pipeline
 *
 * 本 class own:
 * - 装配（ctx 构造）
 * - public API method（thin delegate）
 * - private contractDir helper（路径解析跨 active/archive；paused 仅 legacy detector）
 * - getProgress（读 progress.json）
 * - create（contract 创建）
 * - onNotify（构造注入）+ onContractCompleted + _emitContractCompleted（事件）
 */

import { hostPath } from '../../foundation/fs/index.js';
import { formatErr } from "../../foundation/node-utils/index.js";
import { newShortUuid } from '../../foundation/node-utils/index.js';

import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import type { LLMOrchestrator } from '../../foundation/llm-orchestrator/index.js';
import type { Contract } from '../contract/types.js';
import { ToolError } from '../../foundation/tools/index.js';
import { type AuditLog } from '../../foundation/audit/index.js';
import type { AgentAccessBinding, Tool, ToolRegistry } from '../../foundation/tools/index.js';
import type { PermissionChecker } from '../../foundation/tool-protocol/index.js';


import {
  emitContractCompletedHandlerFailed,
  emitContractNotifyFailed,
  emitContractCreated,
  emitContractProgressSchemaInvalid,
  emitContractCreatePolicyRejected,
  emitContractVerifierRegistered,
  emitContractVerifierUnregistered,
  emitContractCreationClaimed,
  emitContractCreationInterrupted,
  emitVerificationOutcomeReplay,
  emitVerifierAbortFailed,
} from './audit-emit.js';
import { CONTRACT_AUDIT_EVENTS } from './audit-events.js';
import { isolateCorruptedFile } from './_isolation-helper.js';
import { classifyCorruption, classifySchemaViolation, isolationReasonFor } from './corruption.js';
import { CONTRACT_ACTIVE_DIR, CONTRACT_ARCHIVE_DIR, PROGRESS_FILE } from './dirs.js';
import { resolveContractLocation, resolveActiveContractLocation, listPhysicalActiveContractIds, type ActiveContractLocation } from './locations.js';
import { type ClawId } from '../../foundation/claw-identity/index.js';

import type {
  ContractYaml, ProgressData, VerificationResult, VerifierConfig, VerifierResult,
  ContractCreatePolicy, CreatePolicyContext, CreateContractOptions,
  ContractRuntimeLifecycle, ContractCloseOutcome,
  VerifierExecutionIdentity, VerifierExecutionRef,
} from './types.js';
import { ContractCreatePolicyViolationError, deriveProgressStatus, ARCHIVE_STATES } from './types.js';
import type { ContractNotification, ContractNotificationSink } from './notification.js';
import {
  createContractNotificationDelivery,
  type ContractNotificationDelivery,
} from './notification-delivery.js';
import { readContractTerminalFact, type ContractTerminalFact } from './terminal-fact.js';
import {
  createCancellationDeliveryStore,
  newCancellationDeliveryRecord,
  type CancellationDeliveryRecord,
  type CancellationDeliveryStore,
} from './cancellation-delivery-store.js';
import {
  attemptCancellationDelivery,
  notifyCancellationObserver,
  type CancellationDelivery,
  type CancellationDeliveryResult,
  type ContractCancelledEvent,
  type ContractCancelOutcome,
} from './cancellation-delivery.js';

import { loadActiveContract, type DiscoveryContext } from './discovery.js';
import {
  loadContractYaml as loadYaml, readContractYamlRaw as readYaml,
  loadContract as loadCt, saveActiveProgressExisting as saveActiveProg,
  checkAllSubtasksCompleted,
  type PersistenceContext,
  PROGRESS_CURRENT_SCHEMA_VERSION,
} from './persistence.js';
import { ContractProgressPersistedSchema, ContractProgressArchiveLooseSchema } from './schemas.js';
import { type ContractId, makeContractId } from './types.js';

import { ContractValidationError, ContractArchiveReadError, ContractLocationAmbiguityError } from './errors.js';
import { type SubtaskId, type ArchiveDir, makeArchiveDir } from './types.js';
import { runContractVerifier as defaultRunContractVerifier } from './verifier-job.js';
import {
  cancelContract, markCorrupted, failContract,
  isContractComplete,
  reconcilePendingLifecycleIntents,
  type LifecycleContext,
  type TerminalTransitionOutcome,
} from './lifecycle.js';
import { failActiveContractsForExecutor } from './execution-failure.js';
import { VerificationAdmissionClosedError } from './verification-types.js';
import type {
  NotifyClawFn,
  VerificationGatewayResult,
  SyncCompletionGatewayResult,
  VerificationWorkFailureInput,
} from './verification-types.js';
import type { VerificationAttemptTransition } from './verification-transition-types.js';
import type { ContractCorruptionEvidence } from './types.js';
import type { ContractFailure, ContractExecutionFailure, ExecutionFailureReportOutcome } from './types.js';
import {
  runVerificationPipeline,
  runScriptVerification as runScriptVerificationFn,
  runLLMVerification as runLLMVerificationFn,
  writeVerificationError,
  type VerificationContext,
} from './verification.js';
import { buildSubmitSubtaskTool, type SubmitSubtaskParams } from './tools/submit-subtask.js';
import { archiveAndEmit } from './verification-lifecycle.js';
import { formatValidIds } from './verification-format.js';
import {
  isOutcomeAlreadyApplied,
  persistVerificationOutcome,
  readVerificationOutcomesForContract,
  type PersistVerificationOutcomeResult,
  type VerificationOutcomeIntent,
} from './verification-outcome.js';
import { reconcileArchiveStaleEntries } from './jobs/archive-reconciler.js';

import { readArchivePayload } from './archive-reader.js';
import {
  ProgressMutationQueue,
  type ProgressMutationMeta,
  type ProgressMutationKind,
  type ProgressMutationResultMap,
  type BootResetMutationOutcome,
  type BootReplayMutationOutcome,
} from './progress-mutation-queue.js';
import type { ContractAuditor } from './contract-auditor.js';
import {
  CREATION_CLAIM_FILE,
  buildCreationIntent,
  findArchiveCollisionLocation,
  isAlreadyExists,
  materializeClaimedCreation,
  materializeVerificationAssets,
  stageVerificationAssets,
  publishCreation,
  serializeCreationIntent,
  recoverUnpublishedCreation,
} from './creation.js';
import { writeHostStderr } from '../../foundation/process-exec/index.js';

export {
  type ContractYaml,
  type ProgressData,
  type VerificationResult,
  type VerifierConfig,
  type VerifierResult,
};


export interface ContractSystemDeps {
  clawDir: string;
  clawId: ClawId;
  /** phase 104: caller (装配期) pre-bound notifyClaw (bind fs + chestnutRoot + audit) */
  notifyClaw: NotifyClawFn;
  /** Phase 2091: committed 取消的必填 throwing 业务投递能力，独立于可选观察 sink。 */
  deliverCancellation: CancellationDelivery;
  fs: FileSystem;
  audit: AuditLog;
  access: AgentAccessBinding;
  permissionChecker: PermissionChecker;
  llm?: LLMOrchestrator;
  toolRegistry: ToolRegistry;
  toolTimeoutMs?: number;
  fsFactory: (baseDir: string) => FileSystem;
  runContractVerifier?: typeof defaultRunContractVerifier;
  /** phase 1862 Step D (CT-D4): typed verifier runner 注入（owner 语义 request/raw result）。 */
  runVerifier?: VerifierConfig['runVerifier'];
  /**
   * phase 1872 Step F: 契约通知 sink 由装配期构造参数一次固定（原 setOnNotify
   * 构造后注入退役）；可选语义保持（无 sink = 无事件外推）。
   */
  onNotify?: ContractNotificationSink;
  /**
   * phase 1872 Step F: ContractAuditor 由装配期构造参数一次固定（原 attachAuditor
   * 退役）；可选语义保持（无 auditor = maybeAuditStep 直返）。
   */
  auditor?: ContractAuditor;
  /**
   * phase 1445 Step D（裁定②例外）：boot reconcile（init()）由工厂内参数触发。
   * 仅 daemon 装配主路径（core-infrastructure、自有 claw）传 true；
   * CLI / watchdog narrow sink / claw-contract-bridge / summon contractQuery 等旁路实例
   * （只读或单方法用途、acting on 其他 claw 目录）不传——boot reconcile 是 owner-daemon
   * 的职责，旁路实例故意不 init（实核 2026-08-20，详 coding plan/phase1445/Step D §4.1）。
   */
  bootReconcile?: boolean;
}

interface ActiveVerifierEntry {
  controller: AbortController;
  promise: Promise<unknown>;
  identity?: VerifierExecutionIdentity;
}

interface VerificationWorkEntry {
  readonly contractId: ContractId;
  readonly subtaskId?: SubtaskId;
  readonly controller: AbortController;
  readonly completion: Promise<void>;
  readonly failures: string[];
  readonly finish: () => void;
}

export class ContractSystem implements ContractRuntimeLifecycle {
  private fs: FileSystem;
  private clawDir: string;
  private readonly clawId: ClawId;
  private readonly audit: AuditLog;
  private readonly access: AgentAccessBinding;
  private readonly permissionChecker: PermissionChecker;
  private llm?: LLMOrchestrator;
  private notifyClaw: NotifyClawFn;
  private readonly deliverCancellation: CancellationDelivery;
  private readonly cancellationDeliveryStore: CancellationDeliveryStore;
  private readonly notificationDelivery?: ContractNotificationDelivery;
  private toolRegistry: ToolRegistry;
  private toolTimeoutMs?: number;
  private fsFactory: (baseDir: string) => FileSystem;
  private runContractVerifier: typeof defaultRunContractVerifier;
  private runVerifier?: VerifierConfig['runVerifier'];
  private activeDir = CONTRACT_ACTIVE_DIR;
  private archiveDir: ArchiveDir = makeArchiveDir(CONTRACT_ARCHIVE_DIR);
  onNotify?: ContractNotificationSink;

  // phase 1424: contract auditor 周期 LLM 对照 expectations 检查 + inbox 高优反馈
  private auditor?: ContractAuditor;
  /** 同 contract 内 last audited step（防同 step 重复触发） */
  private auditorState = new Map<string, number>();

  private contractCompletedCallbacks: Set<(contractId: ContractId) => Promise<void>> = new Set();

  /**
   * phase 1020 (r124 C fork): per-contract active verifier controllers
   * cancelContract 触发后 abort 所有 controller / 真 propagate verifier subagent abort
   * 反 phase 993 D.1 dead field
   */
  private _activeContractControllers = new Map<string, Set<ActiveVerifierEntry>>();

  /** Complete submit/background processing owned independently of execution completion. */
  private readonly _verificationWork = new Set<VerificationWorkEntry>();
  /** Failures remain observable even when their work settles before close begins. */
  private _verificationCompletedWorkFailures: string[] = [];

  // Phase 2253 B: close 同步封闭准入，并让所有 caller 观察同一次关闭事实。
  // `_closed` 保留给既有执行/取消路径；完成槽必须先于任何可重入 cleanup 发布。
  private _closed = false;
  private _closeState: 'open' | 'closing' | 'closed' = 'open';
  private _closePromise?: Promise<ContractCloseOutcome>;
  private _closeOutcome?: ContractCloseOutcome;

  /**
   * Phase 1201 Step A: per-contract FIFO progress mutation queue.
   * Owner = ContractSystem（progress 业务语义与资源所有权归此）；queue key 是
   * contractId（资源粒度 = 整份 progress.json）。Step B/C 起全部 published
   * active progress 短事务经 `_enqueueProgressMutation` 调度。
   */
  private readonly progressMutationQueue: ProgressMutationQueue;

  // Phase 230: contract create policy plug-in registry
  private createPolicies = new Map<string, ContractCreatePolicy>();

  private _assertVerificationOpen(): void {
    if (this._closed) throw new VerificationAdmissionClosedError();
  }

  private _formatVerificationWorkFailure(
    entry: VerificationWorkEntry,
    failure: VerificationWorkFailureInput,
  ): string {
    const identity = [
      `stage=${failure.stage}`,
      `contract=${failure.contractId ?? entry.contractId}`,
      `subtask=${failure.subtaskId ?? entry.subtaskId ?? 'unknown'}`,
      `attempt=${failure.attemptId ?? 'unknown'}`,
    ].join(' ');
    return `${identity} error=${failure.error}`;
  }

  private _holdVerificationWork<T>(
    contractId: ContractId,
    subtaskId: SubtaskId | undefined,
    start: (ctx: VerificationContext) => Promise<T>,
    parentSignal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const signal = parentSignal
      ? AbortSignal.any([controller.signal, parentSignal])
      : controller.signal;
    let resolveCompletion!: () => void;
    const completion = new Promise<void>(resolve => { resolveCompletion = resolve; });
    const entry: VerificationWorkEntry = {
      contractId,
      subtaskId,
      controller,
      completion,
      failures: [],
      finish: () => {
        this._verificationWork.delete(entry);
        if (entry.failures.length > 0) {
          this._verificationCompletedWorkFailures.push(...entry.failures);
        }
        resolveCompletion();
      },
    };
    // Publish the completion slot before invoking any pipeline or synchronous callback.
    this._verificationWork.add(entry);
    const ctx = this._verificationCtx(signal, entry);
    let operation: Promise<T>;
    try {
      operation = start(ctx);
    } catch (error) {
      operation = Promise.reject(error);
    }
    operation.then(
      () => entry.finish(),
      error => {
        if (!(
          this._closed
          && (error instanceof VerificationAdmissionClosedError
            || (error instanceof Error && error.name === 'AbortError'))
        )) {
          entry.failures.push(this._formatVerificationWorkFailure(entry, {
            stage: 'operation',
            error: formatErr(error),
          }));
        }
        entry.finish();
      },
    );
    return operation;
  }

  private _registerVerifierController(
    contractId: ContractId,
    ctrl: AbortController,
    promise: Promise<unknown>,
  ): ActiveVerifierEntry {
    // The already-created slot is observed even when registration audit fails.
    promise.catch(() => { // silent: original promise remains available to the caller
    });
    emitContractVerifierRegistered(this.audit, { contractId });
    let s = this._activeContractControllers.get(contractId);
    if (!s) {
      s = new Set();
      this._activeContractControllers.set(contractId, s);
    }
    const entry: ActiveVerifierEntry = { controller: ctrl, promise };
    s.add(entry);
    return entry;
  }

  /** Phase 2248 H3: attach the already-registered control entry to the real execution. */
  private _attachVerifierExecution(
    contractId: ContractId,
    entry: ActiveVerifierEntry,
    execution: VerifierExecutionRef,
  ): void {
    execution.completion.catch(() => { // silent: execution slot/caller retains the rejection
    });
    entry.identity = execution.identity;
    entry.promise = execution.completion;
    let entries = this._activeContractControllers.get(contractId);
    if (!entries) {
      entries = new Set();
      this._activeContractControllers.set(contractId, entries);
    }
    if (entries.has(entry)) return;
    // Restore owner responsibility before exposing the invariant failure.
    entries.add(entry);
    throw new Error(`verifier execution attach failed for ${contractId}: missing controller entry`);
  }

  private _unregisterVerifierController(
    contractId: ContractId,
    ctrl: AbortController,
    identity?: VerifierExecutionIdentity,
  ): void {
    // Phase 970: remove from tracking FIRST so audit failures never leave stale controllers.
    const s = this._activeContractControllers.get(contractId);
    if (!s) return;
    for (const entry of s) {
      const identityMatches = identity === undefined || (
        entry.identity?.runId === identity.runId
        && entry.identity.attemptId === identity.attemptId
        && entry.identity.resultDir === identity.resultDir
      );
      if (entry.controller === ctrl && identityMatches) {
        s.delete(entry);
        break;
      }
    }
    if (s.size === 0) this._activeContractControllers.delete(contractId);
    // Audit is best-effort — failure must not prevent tracking cleanup.
    try {
      emitContractVerifierUnregistered(this.audit, { contractId });
    } catch {
      // silent: tracking is correct but leave a trace for audit subsystem diagnosis
      writeHostStderr(`[contract] unregister verifier audit failed for ${contractId}\n`);
    }
  }

  hasActiveVerifiers(contractId: ContractId): boolean {
    const set = this._activeContractControllers.get(contractId);
    return set ? set.size > 0 : false;
  }

  getActiveVerifierCount(): number {
    let total = 0;
    for (const set of this._activeContractControllers.values()) {
      total += set.size;
    }
    return total;
  }

  private _abortContractVerifiers(contractId: ContractId, reason: string): void {
    const s = this._activeContractControllers.get(contractId);
    if (!s) return;
    const err = new Error(`contract ${contractId} cancelled: ${reason}`);
    for (const { controller } of s) {
      try {
        controller.abort(err);
      } catch (abortErr) {
        // unsafe abort: 容错防破 cancelContract 主流程。
        // phase 1862 Step B (CT-D5): abort 失败是独立执行失败事实，
        // 不再以无 reason 的 cancelled 行承载（避免与真实取消请求混淆）。
        emitVerifierAbortFailed(
          this.audit,
          {
            contractId,
            reason,
            error: formatErr(abortErr),
          },
        );
      }
    }
  }

  constructor(deps: ContractSystemDeps) {
    this.clawDir = deps.clawDir;
    this.clawId = deps.clawId;
    this.fs = deps.fs;
    this.audit = deps.audit;
    this.access = deps.access;
    this.permissionChecker = deps.permissionChecker;
    this.llm = deps.llm;
    this.notifyClaw = deps.notifyClaw;
    this.deliverCancellation = deps.deliverCancellation;
    this.cancellationDeliveryStore = createCancellationDeliveryStore({ fs: this.fs, audit: this.audit });
    this.toolRegistry = deps.toolRegistry;
    this.toolTimeoutMs = deps.toolTimeoutMs;
    this.fsFactory = deps.fsFactory;
    this.runContractVerifier = deps.runContractVerifier ?? defaultRunContractVerifier;
    this.runVerifier = deps.runVerifier;
    this.progressMutationQueue = new ProgressMutationQueue(this.audit);
    // phase 1872 Step F: 通知 sink / auditor 构造参数一次固定（setter 退役——消除
    // 「构造后改同一实例」的运行期可变装配面）。Phase 2193 C2 在 owner 边界持久化
    // 标准化事件；无 sink 时不创建 outbox，也不改变既有无通知路径。
    this.notificationDelivery = deps.onNotify
      ? createContractNotificationDelivery({ fs: this.fs, audit: this.audit, sink: deps.onNotify })
      : undefined;
    // Public observers retain the legacy raw-throw projection; verification consumes
    // the richer internal outcome directly from notificationDelivery.
    this.onNotify = this.notificationDelivery?.emitExternal;
    this.auditor = deps.auditor;
  }

  /**
   * Runtime.onStepComplete 钩子调 / 每 ReAct step 完成后触发
   *
   * 1. 无 auditor 注入 → 直返（不破坏既有调用）
   * 2. 无 active contract → 直返
   * 3. contract.audit_interval 缺省 / 0 → 直返
   * 4. currentStep - lastAuditedStep < interval → 直返
   * 5. 否则：mark lastAuditedStep、fire-and-forget auditor.maybeAudit
   *
   * 容错：auditor 抛错不传播、写 audit 即返
   * 不 await LLM call（fire-and-forget / 不阻塞 Runtime step 推进）
   */
  async maybeAuditStep(currentStep: number): Promise<void> {
    if (!this.auditor) return;
    let active: Contract | null;
    try {
      active = await this.loadActive();
    } catch (err) {
      // phase 160: emit audit（DP「不丢弃静默」、playbook §1）
      this.audit.write(
        CONTRACT_AUDIT_EVENTS.AUDITOR_LOAD_ACTIVE_FAILED,
        `clawId=${this.clawId}`,
        `step=${currentStep}`,
        `error=${formatErr(err)}`,
      );
      return;
    }
    if (!active) return;

    const contractYaml = await this.loadContractYaml(makeContractId(active.id));
    if (!contractYaml) {
      return;  // 容错：loadContractYaml schema corruption 不影响 Runtime
    }

    const interval = contractYaml.audit_interval ?? 0;
    if (interval <= 0) return;

    const last = this.auditorState.get(active.id) ?? 0;
    if (currentStep - last < interval) return;

    const progress = await this.getProgress(makeContractId(active.id));
    if (!progress) {
      return;  // 容错：getProgress schema corruption 不 advance auditorState、下次 step 仍会重试
    }

    const done: string[] = [];
    const pending: string[] = [];
    let inProgress: string | null = null;
    for (const [subtaskId, info] of Object.entries(progress.subtasks)) {
      if (info.status === 'completed') done.push(subtaskId);
      else if (info.status === 'in_progress') inProgress = subtaskId;
      else pending.push(subtaskId);
    }

    // 同步 mark：在确定要 fire-and-forget 后移到此处、防 Runtime 再次进入 maybeAuditStep 重复触发；
    // 上移到 getProgress 之前会让 getProgress null 容错路径静默丢失一次 audit（phase 438 修）
    this.auditorState.set(active.id, currentStep);

    // fire-and-forget
    void this.auditor.maybeAudit({
      contractId: active.id,
      contractTitle: active.title,
      clawId: this.clawId,
      currentStep,
      auditInterval: interval,
      lastAuditedStep: last,
      expectations: contractYaml.expectations,
      contractStartedAt: progress.started_at,
      progress: { done, in_progress: inProgress, pending },
    }).catch(() => {
      // 容错：auditor 内部已 audit + 限流、外层不重复 audit
    });
  }

  // ============================================================================
  // contractDir helper
  // ============================================================================

  private async contractDir(contractId: ContractId): Promise<string> {
    // phase 1127 Step B: typed resolver covers active + three archive state dirs + legacy flat.
    const loc = await resolveContractLocation({
      fs: this.fs,
      activeDir: this.activeDir,
      archiveDir: this.archiveDir,
      contractId,
      audit: this.audit,
    });
    if (!loc) throw new ToolError(`Contract "${contractId}" not found`);
    return loc.containerDir;
  }

  /** Phase 1201 Step C: durable verification outcome store 归 ContractSystem（M#3）。 */
  private _persistVerificationOutcome(outcome: VerificationOutcomeIntent): Promise<PersistVerificationOutcomeResult> {
    return persistVerificationOutcome(this.fs, this.audit, this.clawDir, outcome);
  }

  /**
   * Phase 1201 Step C: boot replay durable verification outcomes。
   *
   * 顺序契约：init() 在 reset 遗留 in_progress 之前调用本方法；replay 经同一
   * per-contract queue + attempt guard，只应用 progress fact（success
   * audit/notify/inbox 等 process-local side effect 不在 boot 重放——无法证明
   * 未投递，不伪称 exactly-once）。重复 boot 由 already_applied 分类保证幂等。
   */
  private async _replayVerificationOutcomes(contractId: ContractId): Promise<void> {
    const { outcomes } = await readVerificationOutcomesForContract(this.fs, this.audit, this.clawDir, contractId);
    for (const outcome of outcomes) {
      const replay = await this._enqueueProgressMutation(
        contractId,
        { mutationId: `boot-replay-${outcome.attempt_id}-${newShortUuid()}`, kind: 'boot_replay' },
        async (): Promise<BootReplayMutationOutcome> => {
          const activeLoc = await resolveActiveContractLocation({
            fs: this.fs,
            activeDir: this.activeDir,
            contractId,
          });
          if (!activeLoc) return { result: 'not_active' };
          const readResult = await this._readActiveProgressForMutation(contractId, activeLoc);
          if (readResult === 'not_active') return { result: 'not_active' };
          if (!readResult) return { result: 'invalid', detail: 'progress unavailable' };
          const progress = readResult;
          const subtask = progress.subtasks[outcome.subtask_id];
          if (!subtask) return { result: 'invalid', detail: 'subtask missing from progress' };

          if (subtask.status === 'in_progress' && subtask.verification_attempt_id === outcome.attempt_id) {
            // 应用 durable fact（与 typed transition 等价的 mutation 语义）。
            if (outcome.kind === 'passed') {
              subtask.status = 'completed';
              subtask.completed_at = outcome.completed_at;
            } else if (outcome.kind === 'rejected' || outcome.kind === 'errored') {
              const feedback = outcome.kind === 'rejected' ? outcome.result.feedback : outcome.feedback;
              subtask.retry_count = (subtask.retry_count ?? 0) + 1;
              subtask.last_failed_feedback = { feedback, cause: outcome.cause };
              if (subtask.retry_count >= outcome.max_attempts) {
                subtask.status = 'completed';
                subtask.completed_at = outcome.completed_at;
                subtask.force_accepted = true;
              } else {
                subtask.status = 'todo';
              }
            } else {
              // interrupted / execution_unavailable（Phase 1934 Step E）：只释放
              // in_progress，不增拒绝预算、不写失败反馈；执行不可用不是业务否决。
              subtask.status = 'todo';
              delete subtask.verification_attempt_id;
            }
            const stillActive = await resolveActiveContractLocation({
              fs: this.fs,
              activeDir: this.activeDir,
              contractId,
            });
            if (!stillActive) return { result: 'not_active' };
            try {
              await this.saveActiveProgressExisting(contractId, progress);
            } catch (err) {
              if (isFileNotFound(err)) return { result: 'not_active' };
              throw err;
            }
            return { result: 'replayed' };
          }

          // idempotent replay（已应用）vs superseded（新 attempt 已取代）。
          if (isOutcomeAlreadyApplied(subtask, outcome)) return { result: 'already_applied' };
          return { result: 'superseded' };
        },
      );
      emitVerificationOutcomeReplay(this.audit, {
        contractId,
        subtaskId: outcome.subtask_id,
        attemptId: outcome.attempt_id,
        outcomeKind: outcome.kind,
        result: replay.result,
        ...(replay.detail !== undefined ? { detail: replay.detail } : {}),
      });
    }
  }

  // ============================================================================
  // Phase 1201 Step A: progress mutation queue delegate
  // ============================================================================

  /**
   * 唯一 progress 短事务调度入口（private owner delegate）。
   * Phase 1201 Step E: 收窄为 private——production caller 只能经 typed 业务
   * capability（transitionVerificationAttempt / submitSyncCompletion / boot）
   * 间接调度，不暴露 arbitrary callback enqueue 表面。
   * mutation callback 必须在执行时 fresh-read（不接受 caller 预读 snapshot）、
   * 不得包含长耗时 verifier/LLM/script 或 terminal side effect 等待。
   */
  private async _enqueueProgressMutation<K extends ProgressMutationKind>(
    contractId: ContractId,
    meta: ProgressMutationMeta<K>,
    mutation: () => Promise<ProgressMutationResultMap[K]>,
  ): Promise<ProgressMutationResultMap[K]> {
    return this.progressMutationQueue.enqueue(contractId, meta, mutation);
  }

  // ============================================================================
  // Phase 1136 Step B: layout-neutral verification resource gateway
  // ============================================================================

  async isActiveContract(contractId: ContractId): Promise<boolean> {
    const loc = await resolveActiveContractLocation({
      fs: this.fs,
      activeDir: this.activeDir,
      contractId,
    });
    return loc !== null;
  }

  /**
   * Phase 1396 Step B: 创建事实核实 —— contract 是否已在本 claw 提交
   * （active 或任一 archive 位置）。供 SummonSystem 等 caller 在回执丢失后
   * 核实 claim 指向的 contract 是否真实存在；只读，不产生副作用。
   */
  async hasContract(contractId: ContractId): Promise<boolean> {
    const loc = await resolveContractLocation({
      fs: this.fs,
      activeDir: this.activeDir,
      archiveDir: this.archiveDir,
      contractId,
      audit: this.audit,
    });
    return loc !== null;
  }

  async getContractRoot(contractId: ContractId): Promise<string> {
    const activeLoc = await resolveActiveContractLocation({
      fs: this.fs,
      activeDir: this.activeDir,
      contractId,
    });
    if (activeLoc) {
      return activeLoc.contractRoot;
    }
    const loc = await resolveContractLocation({
      fs: this.fs,
      activeDir: this.activeDir,
      archiveDir: this.archiveDir,
      contractId,
      audit: this.audit,
    });
    if (!loc) throw new ToolError(`Contract "${contractId}" not found`);
    return loc.contractRoot;
  }

  async transitionVerificationAttempt(
    contractId: ContractId,
    subtaskId: SubtaskId,
    transition: VerificationAttemptTransition,
  ): Promise<VerificationGatewayResult> {
    // Phase 1201 Step B: 全部 attempt transition 经 per-contract queue 串行，
    // callback 执行时 fresh-resolve active + fresh-read progress。
    const kind = transition.kind === 'start'
      ? 'attempt_start'
      : transition.kind === 'pass'
        ? 'attempt_pass'
        : transition.kind === 'reject'
          ? 'attempt_reject'
          : transition.kind === 'unavailable'
            ? 'attempt_unavailable'
            : 'attempt_interrupt';
    return this._enqueueProgressMutation(
      contractId,
      { mutationId: `${transition.kind}-${newShortUuid()}`, kind },
      async () => {
        const activeLoc = await resolveActiveContractLocation({
          fs: this.fs,
          activeDir: this.activeDir,
          contractId,
        });

        if (activeLoc) {
          return this._applyVerificationAttemptTransition(contractId, subtaskId, transition, activeLoc);
        }

        return { kind: 'skipped', reason: `contract ${contractId} is not active` };
      },
    );
  }

  /**
   * Phase 1201 Step B/C: queued mutation 共用的 active progress fresh-read。
   * read ENOENT 时 re-resolve：active 已消失 → 'not_active'（rename 胜出，
   * fail-closed）；active 仍在 → 真 corruption，上抛。
   */
  private async _readActiveProgressForMutation(
    contractId: ContractId,
    activeLoc: ActiveContractLocation,
  ): Promise<ProgressData | null | 'not_active'> {
    try {
      return await this._readActiveProgress(contractId, activeLoc.contractRoot);
    } catch (err) {
      if (isFileNotFound(err)) {
        const stillActive = await resolveActiveContractLocation({
          fs: this.fs,
          activeDir: this.activeDir,
          contractId,
        });
        if (!stillActive) return 'not_active';
      }
      throw err;
    }
  }

  private async _applyVerificationAttemptTransition(
    contractId: ContractId,
    subtaskId: SubtaskId,
    transition: VerificationAttemptTransition,
    activeLoc: ActiveContractLocation,
  ): Promise<VerificationGatewayResult> {
    // Phase 1201 Step B: active-only read —— queued callback 不得 fallback 读
    // archive progress（rename 竞争时 getProgress 会读到 archive view）。
    const readResult = await this._readActiveProgressForMutation(contractId, activeLoc);
    if (readResult === 'not_active') {
      return { kind: 'skipped', reason: `contract ${contractId} is not active` };
    }
    const progress = readResult;
    if (!progress) {
      return { kind: 'skipped', reason: `progress unavailable for ${contractId}` };
    }

    const subtask = progress.subtasks[subtaskId];
    if (!subtask) {
      return { kind: 'skipped', reason: `subtask ${subtaskId} missing from progress` };
    }

    if (transition.kind === 'start') {
      if (subtask.status !== 'todo') {
        return { kind: 'skipped', reason: `start requires todo, got ${subtask.status}` };
      }
      subtask.status = 'in_progress';
      subtask.evidence = transition.evidence;
      subtask.artifacts = transition.artifacts;
      subtask.verification_attempt_id = transition.attemptId;
    } else if (transition.kind === 'pass') {
      if (subtask.status === 'in_progress' && subtask.verification_attempt_id !== transition.attemptId) {
        // Phase 1201 Step C: 旧 attempt 的 outcome 晚到新 attempt —— late/superseded，
        // durable fact 保留、progress 不被覆盖。
        return { kind: 'late', expectedAttemptId: transition.attemptId, actualAttemptId: subtask.verification_attempt_id };
      }
      if (subtask.status !== 'in_progress' || subtask.verification_attempt_id !== transition.attemptId) {
        return { kind: 'skipped', reason: 'attempt id mismatch or subtask not in_progress' };
      }
      subtask.status = 'completed';
      subtask.completed_at = transition.at;
    } else if (transition.kind === 'reject') {
      if (subtask.status === 'in_progress' && subtask.verification_attempt_id !== transition.attemptId) {
        return { kind: 'late', expectedAttemptId: transition.attemptId, actualAttemptId: subtask.verification_attempt_id };
      }
      if (subtask.status !== 'in_progress' || subtask.verification_attempt_id !== transition.attemptId) {
        return { kind: 'skipped', reason: 'attempt id mismatch or subtask not in_progress' };
      }
      // Phase 1201 Step B: forceAccept 由 queued mutation 基于 fresh retry_count 计算，
      // 不由 caller 的 queue 外预读快照决定。
      const forceAccept = (subtask.retry_count ?? 0) + 1 >= transition.maxAttempts;
      subtask.retry_count = (subtask.retry_count || 0) + 1;
      subtask.last_failed_feedback = { feedback: transition.feedback, cause: transition.cause };
      if (forceAccept) {
        subtask.status = 'completed';
        subtask.completed_at = transition.at;
        subtask.force_accepted = true;
      } else {
        subtask.status = 'todo';
      }
    } else if (transition.kind === 'interrupt') {
      if (subtask.status === 'in_progress' && subtask.verification_attempt_id !== transition.attemptId) {
        return { kind: 'late', expectedAttemptId: transition.attemptId, actualAttemptId: subtask.verification_attempt_id };
      }
      if (subtask.status !== 'in_progress' || subtask.verification_attempt_id !== transition.attemptId) {
        return { kind: 'skipped', reason: 'attempt id mismatch or subtask not in_progress' };
      }
      subtask.status = 'todo';
      delete subtask.verification_attempt_id;
    } else if (transition.kind === 'unavailable') {
      // Phase 1934 Step E：执行无结论——释放 in_progress，不增 retry_count、
      // 不写 last_failed_feedback、不触发 force_accept（attempt guard 与 interrupt 相同）。
      if (subtask.status === 'in_progress' && subtask.verification_attempt_id !== transition.attemptId) {
        return { kind: 'late', expectedAttemptId: transition.attemptId, actualAttemptId: subtask.verification_attempt_id };
      }
      if (subtask.status !== 'in_progress' || subtask.verification_attempt_id !== transition.attemptId) {
        return { kind: 'skipped', reason: 'attempt id mismatch or subtask not in_progress' };
      }
      subtask.status = 'todo';
      delete subtask.verification_attempt_id;
    }

    // Phase 1201 Step B: terminal rename 可与 queued mutation 竞争；写前 re-verify
    // active，rename loser 不得在 archive 中写 progress。
    const stillActive = await resolveActiveContractLocation({
      fs: this.fs,
      activeDir: this.activeDir,
      contractId,
    });
    if (!stillActive) {
      return { kind: 'skipped', reason: `contract ${contractId} is not active` };
    }
    if (transition.kind === 'start') this._assertVerificationOpen();
    try {
      await this.saveActiveProgressExisting(contractId, progress);
    } catch (err) {
      // rename 在 re-verify 后胜出：active 目录已消失，fail-closed 不写 archive。
      if (isFileNotFound(err)) {
        return { kind: 'skipped', reason: `contract ${contractId} is not active` };
      }
      throw err;
    }
    return { kind: 'updated', progress };
  }

  /**
   * Phase 1201 Step B: queued sync-completion capability。
   * 整段 RMW（resolve active → fresh-read → validate → mutate → save）在
   * per-contract queue callback 内完成；post-commit audit/notify/archive 由
   * caller（verification-lifecycle.completeSubtaskSync）基于返回结果执行。
   */
  async _submitSyncCompletion(
    contractId: ContractId,
    subtaskId: SubtaskId,
    facts: { evidence: string; artifacts?: string[]; at: string },
  ): Promise<SyncCompletionGatewayResult> {
    return this._enqueueProgressMutation(
      contractId,
      { mutationId: `sync-${newShortUuid()}`, kind: 'sync_complete' },
      async () => {
        const activeLoc = await resolveActiveContractLocation({
          fs: this.fs,
          activeDir: this.activeDir,
          contractId,
        });
        if (!activeLoc) {
          return { kind: 'not_active' };
        }

        // rename 在 resolve 后胜出时 read ENOENT → fail-closed not_active。
        const readResult = await this._readActiveProgressForMutation(contractId, activeLoc);
        if (readResult === 'not_active') {
          return { kind: 'not_active' };
        }
        const progress = readResult;
        if (!progress) {
          throw new ToolError(`Contract "${contractId}" progress unavailable: schema corruption`);
        }

        const subtask = progress.subtasks[subtaskId];
        if (!subtask) {
          return { kind: 'unknown_subtask', validIds: formatValidIds(progress) };
        }
        if (subtask.status === 'in_progress') {
          return { kind: 'duplicate' };
        }
        if (subtask.status === 'completed') {
          return { kind: 'already_completed' };
        }

        progress.subtasks[subtaskId] = {
          ...subtask,
          status: 'completed',
          completed_at: facts.at,
          evidence: facts.evidence,
          artifacts: facts.artifacts,
        };
        const allCompleted = await this.checkAllCompleted(contractId, progress);
        if (allCompleted) {
          progress.completed_at = facts.at;
        }

        // 同 transition：写前 re-verify active（rename 竞争 fail-closed）。
        const stillActive = await resolveActiveContractLocation({
          fs: this.fs,
          activeDir: this.activeDir,
          contractId,
        });
        if (!stillActive) {
          return { kind: 'not_active' };
        }
        this._assertVerificationOpen();
        try {
          await this.saveActiveProgressExisting(contractId, progress);
        } catch (err) {
          // rename 在 re-verify 后胜出：fail-closed 不写 archive。
          if (isFileNotFound(err)) {
            return { kind: 'not_active' };
          }
          throw err;
        }
        return { kind: 'completed', progress, allCompleted };
      },
    );
  }

  // ============================================================================
  // ctx 装配 helper
  // ============================================================================

  private _persistenceCtx(): PersistenceContext {
    return {
      fs: this.fs,
      audit: this.audit,
      contractDir: (id) => this.contractDir(id),
      getProgress: (id) => this.getProgress(id),
      markCorrupted: (id, evidence) => this.markCorrupted(id, evidence),
    };
  }

  private _discoveryCtx(): DiscoveryContext {
    return {
      fs: this.fs,
      audit: this.audit,
      loadContract: (id) => this.loadContract(id),
    };
  }

  private _lifecycleCtx(): LifecycleContext {
    return {
      fs: this.fs,
      audit: this.audit,
      baseDir: this.clawDir,
      activeDir: this.activeDir,
      archiveDir: this.archiveDir,
      contractDir: (id) => this.contractDir(id),
      loadContract: (id) => this.loadContractYaml(id),
      getProgress: (id) => this.getProgress(id),
      checkAllSubtasksCompleted: (id, p) => this.checkAllCompleted(id, p),
      abortContractVerifiers: (id, reason) => this._abortContractVerifiers(id, reason),
      // phase 438: lazy thunk、onNotify 构造注入的回调能在 ctx 已分发场景下生效（review N3-C-H3 / R2-C-N18）
      onNotify: (event) => this.onNotify?.(event),
    };
  }

  private _verificationCtx(signal?: AbortSignal, work?: VerificationWorkEntry): VerificationContext {
    const self = this;
    return {
      fs: this.fs,
      audit: this.audit,
      access: this.access,
      permissionChecker: this.permissionChecker,
      clawDir: this.clawDir,
      clawId: this.clawId,
      // phase 104: caller pre-bound、直接 forward
      notifyClaw: this.notifyClaw,
      llm: this.llm,
      contractDir: (id) => this.contractDir(id),
      loadContractYaml: (id) => this.loadContractYaml(id),
      getProgress: (id) => this.getProgress(id),
      submitSyncCompletion: (id, stId, facts) => this._submitSyncCompletion(id, stId, facts),
      persistVerificationOutcome: (outcome) => this._persistVerificationOutcome(outcome),
      checkAllSubtasksCompleted: (id, p) => this.checkAllCompleted(id, p),
      baseDir: this.clawDir,
      activeDir: this.activeDir,
      archiveDir: this.archiveDir,
      abortContractVerifiers: (id, reason) => this._abortContractVerifiers(id, reason),
      emitContractCompleted: (id) => this._emitContractCompleted(id),
      isActiveContract: (id) => this.isActiveContract(id),
      getContractRoot: (id) => this.getContractRoot(id),
      transitionVerificationAttempt: (id, stId, t) => this.transitionVerificationAttempt(id, stId, t),
      // Consume the internal delivery result; external sinks retain their void API.
      onNotify: event => {
        if (!this.notificationDelivery) {
          this.onNotify?.(event);
          return;
        }
        const delivered = this.notificationDelivery.emit(event);
        for (const error of delivered.failures) {
          if (work) {
            work.failures.push(this._formatVerificationWorkFailure(work, {
              contractId: event.contractId,
              stage: `notify:${event.type}`,
              error,
            }));
          } else {
            writeHostStderr(`[verification] unowned notification failure: ${error}\n`);
          }
        }
      },
      // Phase 965: propagate cancellation signal to verification execution
      signal,
      holdVerificationBackground: start => {
        if (!work) throw new Error('verification background requires a Contract work owner');
        void this._holdVerificationWork(
          work.contractId,
          work.subtaskId,
          start,
          work.controller.signal,
        );
      },
      reportVerificationFailure: failure => {
        if (work) {
          work.failures.push(this._formatVerificationWorkFailure(work, failure));
          return;
        }
        // Resource-only boot/archive contexts have no active work slot; preserve the fact.
        writeHostStderr(`[verification] unowned work failure: ${JSON.stringify(failure)}\n`);
      },
      assertVerificationOpen: () => this._assertVerificationOpen(),
      runScriptVerification: function(scriptFile: string, contractAbsDir: string) {
        return self.runScriptVerification(scriptFile, contractAbsDir, this.signal);
      },
      runLLMVerification: function(promptFile: string, contractAbsDir: string, contractId: ContractId, subtaskId: SubtaskId, subtaskDesc: string, evidence: string, artifacts: string[], verificationAttemptId: string) {
        return self.runLLMVerification(promptFile, contractAbsDir, contractId, subtaskId, subtaskDesc, evidence, artifacts, verificationAttemptId, this.signal);
      },
      toolRegistry: this.toolRegistry,
      toolTimeoutMs: this.toolTimeoutMs,
      // Phase 965: register/unregister active verifier controllers for cancel/close
      registerController: (contractId, controller, promise) => {
        this._registerVerifierController(contractId, controller, promise);
      },
      unregisterController: (contractId, controller) => {
        this._unregisterVerifierController(contractId, controller);
      },
      runVerifierWithCancel: async function(contractId, config) {
        const controller = new AbortController();
        const signal = this.signal;
        const effectiveSignal = signal
          ? AbortSignal.any([controller.signal, signal])
          : controller.signal;
        let resolveSlot!: (value: unknown | PromiseLike<unknown>) => void;
        let rejectSlot!: (reason: unknown) => void;
        const slot = new Promise<unknown>((resolve, reject) => {
          resolveSlot = resolve;
          rejectSlot = reject;
        });
        slot.catch(() => { // silent: close and the operation retain the original outcome
        });

        let entry: ActiveVerifierEntry;
        try {
          entry = self._registerVerifierController(contractId, controller, slot);
        } catch (error) {
          // No factory has been created or scheduled yet. Settle the observed slot and
          // preserve registration/audit failure independently of unavailable handling.
          rejectSlot(error);
          const formatted = work
            ? self._formatVerificationWorkFailure(work, {
              stage: 'verifier_registration',
              error: formatErr(error),
            })
            : `stage=verifier_registration contract=${contractId} subtask=unknown attempt=unknown error=${formatErr(error)}`;
          if (work) work.failures.push(formatted);
          else self._verificationCompletedWorkFailures.push(formatted);
          throw error;
        }

        let identity: VerifierExecutionIdentity | undefined;
        let sawExecution = false;
        // Factory scheduling is authorized only after registration and its audit succeed.
        const operation = Promise.resolve().then(() => {
          self._assertVerificationOpen();
          return self.runContractVerifier(
            { ...config, signal: effectiveSignal, contractId, fsFactory: self.fsFactory, runVerifier: self.runVerifier },
            {
              attach: execution => {
                sawExecution = true;
                identity = execution.identity;
                // A close that captured the original slot still waits for the real ref.
                resolveSlot(execution.completion);
                self._attachVerifierExecution(contractId, entry, execution);
              },
            },
          );
        });
        operation.catch(() => { // silent: awaited below and mirrored into the execution slot
        });
        try {
          return await operation;
        } finally {
          if (!sawExecution) resolveSlot(operation);
          try {
            await slot;
          } catch {
            // silent: the operation/caller and close observe the original rejection
          }
          self._unregisterVerifierController(contractId, controller, identity);
        }
      },
    };
  }

  // ============================================================================
  // public API method（thin delegate to sub-module function）
  // ============================================================================

  // Discovery
  async loadActive(): Promise<Contract | null> {
    return loadActiveContract(this._discoveryCtx(), this.activeDir);
  }

  /**
   * boot reconcile / DP「中断恢复 + 持久化一切 + 事后可审计」直接 derive
   * phase 1285 InboxReader.init() 模板 mirror
   */
  async init(): Promise<void> {
    // Phase 1132 Step E: boot reconcile derives all state from active path + subtask facts.
    this.audit.write(
      CONTRACT_AUDIT_EVENTS.CONTRACT_BOOT_RECONCILE,
      'recovered=false',
    );

    let failedCount = 0;

    // Phase 1197 Step B: recover durable creation intents before normal active reconcile.
    if (await this.fs.exists(this.activeDir)) {
      const allEntries = await this.fs.list(this.activeDir, { includeDirs: true });
      for (const entry of allEntries) {
        if (!entry.isDirectory) continue;
        const contractId = makeContractId(entry.name);
        if (await this.fs.exists(`${this.activeDir}/${contractId}/${CREATION_CLAIM_FILE}`)) {
          try {
            await recoverUnpublishedCreation({
              fs: this.fs,
              audit: this.audit,
              activeDir: this.activeDir,
              archiveDir: this.archiveDir,
              contractId,
            });
          } catch (err) {
            this.audit.write(
              CONTRACT_AUDIT_EVENTS.CONTRACT_BOOT_RECONCILE_SKIPPED,
              `contract=${contractId}`,
              `error=${formatErr(err)}`,
            );
            failedCount++;
          }
        }
      }
    }

    if (await this.fs.exists(this.activeDir)) {
      const activeIds = await listPhysicalActiveContractIds({
        fs: this.fs,
        activeDir: this.activeDir,
      });

      for (const contractId of activeIds) {
        try {
          // Phase 1198 Step D: replay any pending lifecycle intents before active reconcile.
          // If a terminal intent wins the rename race, the contract is no longer active.
          const reconcileResult = await reconcilePendingLifecycleIntents(
            this._lifecycleCtx(),
            contractId,
          );
          if (reconcileResult.committed) {
            continue;
          }

          // Phase 1399: migrate legacy 'escalated' subtask status -> completed + force_accepted.
          // Use the loose archive schema because strict active schema no longer recognises
          // 'escalated'; after migration strict getProgress will succeed.
          const activeProgressPath = `${this.activeDir}/${contractId}/progress.json`;
          if (await this.fs.exists(activeProgressPath)) {
            try {
              const raw = await this.fs.read(activeProgressPath);
              const loose = ContractProgressArchiveLooseSchema.safeParse(JSON.parse(raw));
              if (loose.success && loose.data.subtasks) {
                let migrated = false;
                for (const [stId, st] of Object.entries(loose.data.subtasks)) {
                  const stRecord = st as Record<string, unknown>;
                  if (stRecord.status === 'escalated') {
                    stRecord.status = 'completed';
                    stRecord.force_accepted = true;
                    delete stRecord.escalated_at;
                    if (!stRecord.completed_at) stRecord.completed_at = new Date().toISOString();
                    migrated = true;
                    this.audit.write(
                      CONTRACT_AUDIT_EVENTS.CONTRACT_BOOT_MIGRATE_ESCALATED,
                      `contractId=${contractId}`,
                      `subtaskId=${stId}`,
                    );
                  }
                }
                if (migrated) {
                  // Phase 1201 Step E: active progress 写一律 existing-parent，
                  // rename 先胜出时 ENOENT（下方 catch 静默，不 ghost-recreate）。
                  await this.fs.writeAtomicExisting(activeProgressPath, JSON.stringify(loose.data, null, 2));
                }
              }
            } catch {
              // silent: best-effort legacy migration; strict getProgress below will surface real corruption.
            }
          }

          // Phase 1201 Step C: replay durable verification outcomes BEFORE reset.
          // boot 先 replay 已持久化的 verifier 计算事实（queued + attempt guard），
          // 再 reset 没有可重放结果的遗留 in_progress attempt。
          await this._replayVerificationOutcomes(contractId);

          // Phase 1201 Step B/C: boot reset 也经 per-contract queue（fresh-read、
          // rename 竞争 fail-closed）。
          const bootReset = await this._enqueueProgressMutation(
            contractId,
            { mutationId: `boot-reset-${newShortUuid()}`, kind: 'boot_reset' },
            async (): Promise<BootResetMutationOutcome> => {
              const activeLoc = await resolveActiveContractLocation({
                fs: this.fs,
                activeDir: this.activeDir,
                contractId,
              });
              if (!activeLoc) return { kind: 'not_active' };
              const readResult = await this._readActiveProgressForMutation(contractId, activeLoc);
              if (readResult === 'not_active') return { kind: 'not_active' };
              const progress = readResult;
              if (!progress) return { kind: 'schema_failed' };

              // Phase 966 / 1132 Step E: reset leftover in_progress subtasks based on subtask fact
              const resetIds: string[] = [];
              for (const [stId, subtask] of Object.entries(progress.subtasks)) {
                if (subtask.status === 'in_progress') {
                  subtask.status = 'todo';
                  delete subtask.verification_attempt_id;
                  resetIds.push(stId);
                }
              }

              if (resetIds.length > 0) {
                const stillActive = await resolveActiveContractLocation({
                  fs: this.fs,
                  activeDir: this.activeDir,
                  contractId,
                });
                if (!stillActive) return { kind: 'not_active' };
                try {
                  // Phase 970: save progress FIRST so audit failures cannot block the reset.
                  await this.saveActiveProgressExisting(contractId, progress);
                } catch (err) {
                  if (isFileNotFound(err)) return { kind: 'not_active' };
                  throw err;
                }
              }
              return { kind: 'done', resetIds, progress };
            },
          );

          if (bootReset.kind === 'schema_failed') {
            this.audit.write(
              CONTRACT_AUDIT_EVENTS.BOOT_RECONCILE_SCHEMA_FAILED,
              `contract=${contractId}`,
              'reason=schema_parse_failed',
            );
            failedCount++;
            continue;
          }
          if (bootReset.kind === 'not_active') {
            continue;
          }

          const progress = bootReset.progress;
          for (const stId of bootReset.resetIds) {
            try {
              this.audit.write(
                CONTRACT_AUDIT_EVENTS.BOOT_RECONCILE_IN_PROGRESS_RESET,
                `contract=${contractId}`,
                `subtask=${stId}`,
              );
            } catch {
              // best-effort audit: leave stderr trace for diagnosis
              writeHostStderr(`[contract] boot reconcile in_progress reset audit failed for ${contractId}/${stId}\n`);
            }
          }

          // Phase 1132 Step E: active all-subtasks-completed -> retry completed archive
          if (deriveProgressStatus(progress) === 'completed') {
            let contractYaml: Awaited<ReturnType<typeof this.loadContractYaml>> | null = null;
            try {
              contractYaml = await this.loadContractYaml(contractId);
            } catch (err) {
              this.audit.write(
                CONTRACT_AUDIT_EVENTS.CONTRACT_BOOT_MIGRATE_ARCHIVE_SKIPPED,
                `contractId=${contractId}`,
                `reason=yaml_load_failed`,
                `error=${formatErr(err)}`,
              );
            }
            if (contractYaml) {
              await archiveAndEmit(this._verificationCtx(), contractId, contractYaml, 'init.completedActiveRetry');
            }
          }
        } catch (err) {
          this.audit.write(
            CONTRACT_AUDIT_EVENTS.CONTRACT_BOOT_RECONCILE_SKIPPED,
            `contract=${contractId}`,
            `error=${formatErr(err)}`,
          );
          failedCount++;
        }
      }
    }

    if (failedCount > 0) {
      this.audit.write(
        CONTRACT_AUDIT_EVENTS.CONTRACT_BOOT_RECONCILE,
        `schema_failed_count=${failedCount}`,
      );
    }

    // NEW phase 188 Step C: archive 目录 stale active 态 sweep
    try {
      await reconcileArchiveStaleEntries(
        { fs: this.fs, audit: this.audit },
        this.clawId,
        this.clawDir,
      );
      // summary 已由 reconcileArchiveStaleEntries 内 emit
      // 此处不再额外 audit、不阻断 init 后续路径
    } catch (err) {
      // reconciler 内已 catch + audit emit；此处兜底（理论 unreachable）
      this.audit.write(
        CONTRACT_AUDIT_EVENTS.CONTRACT_ARCHIVE_RECONCILE_FAILED,
        `clawId=${this.clawId}`,
        `context=init_outer_catch`,
        `error=${formatErr(err)}`,
      );
    }

    await this._recoverCancellationDeliveries();
    // Last: earlier boot reconciliation may append new events; replay older
    // pending facts only after business-state recovery has settled.
    this.notificationDelivery?.recover();
  }

  // Verification
  createSubmitSubtaskTool(): Tool {
    return buildSubmitSubtaskTool({
      loadForeground: () => this.loadActive(),
      submit: (params: SubmitSubtaskParams) => this.submitSubtaskInternal(params),
    });
  }

  private submitSubtaskInternal(params: SubmitSubtaskParams): Promise<VerificationResult> {
    this._assertVerificationOpen();
    return this._holdVerificationWork(
      params.contractId,
      params.subtaskId,
      ctx => runVerificationPipeline(ctx, params),
    );
  }

  // Lifecycle
  // phase 1862 Step C (CT-D2): 终态 transition 返回单一 typed outcome（commit + postCommit 事实）。
  async cancel(contractId: ContractId, reason: string): Promise<ContractCancelOutcome> {
    // Persist the delivery/stop obligation BEFORE the lifecycle rename. Reusing an
    // existing record also reuses its intent, reason and stable delivery id on an
    // already_committed retry instead of minting a second notification identity.
    let record = await this.cancellationDeliveryStore.load(contractId);
    if (!record) {
      record = newCancellationDeliveryRecord(
        contractId,
        `cancel-${Date.now()}-${newShortUuid()}`,
        reason,
      );
      await this.cancellationDeliveryStore.save(record);
    }

    const outcome = await cancelContract(
      this._lifecycleCtx(),
      contractId,
      record.reason,
      record.intentId,
      record.requestedAt,
    );
    // phase 398 Step D (review N9): 终态清 auditorState、防 unbounded growth +
    // contract-id 复用残留。cancel 失败 throw、entry 留待重试。
    this.auditorState.delete(contractId);
    if (outcome.commit.kind !== 'committed' && outcome.commit.kind !== 'already_committed') {
      return { ...outcome, cancellationDelivery: { kind: 'not_attempted' } };
    }

    record = await this._markCancellationStopUnknown(record, 'no_execution_stop_confirmation');
    const event: ContractCancelledEvent = {
      type: 'contract_cancelled',
      contractId,
      reason: record.reason,
      deliveryId: record.deliveryId,
    };
    const cancellationDelivery = await this._deliverCancellationRecord(record, event);
    // already_committed owns no new business side effects; only the independent,
    // durable delivery obligation is reconciled. Observation remains winner-only.
    const observerFailures = outcome.commit.kind === 'committed'
      ? notifyCancellationObserver(event, this.onNotify, this.audit)
      : [];
    return {
      ...outcome,
      cancellationFailures: [...outcome.cancellationFailures, ...observerFailures],
      cancellationDelivery,
    };
  }

  /** Reconcile pending, message-written and unknown deliveries after restart. */
  private async _recoverCancellationDeliveries(): Promise<void> {
    let records: readonly CancellationDeliveryRecord[];
    try {
      records = await this.cancellationDeliveryStore.list();
    } catch (error) {
      this.audit.write(
        CONTRACT_AUDIT_EVENTS.CONTRACT_BOOT_RECONCILE_SKIPPED,
        'context=cancellation_delivery_list',
        `error=${formatErr(error)}`,
      );
      return;
    }

    for (let record of records) {
      if (record.delivery.kind === 'confirmed') continue;
      let terminal: ContractTerminalFact;
      try {
        terminal = await readContractTerminalFact(this.fs, record.contractId as ContractId);
      } catch (error) {
        record = {
          ...record,
          delivery: {
            kind: 'unknown',
            updatedAt: new Date().toISOString(),
            stage: 'terminal_query',
            error: formatErr(error),
          },
        };
        await this.cancellationDeliveryStore.save(record);
        this.audit.write(
          CONTRACT_AUDIT_EVENTS.NOTIFY_FAILED,
          'notify_type=contract_cancelled',
          'context=cancellation_terminal_query',
          `contract=${record.contractId}`,
          `delivery_id=${record.deliveryId}`,
          `error=${formatErr(error)}`,
        );
        continue;
      }
      // An intent without the owner terminal rename is not deliverable. Keep the
      // record untouched so a later boot can reconcile it after the rename.
      if (terminal.kind !== 'terminal') continue;
      if (terminal.state !== 'cancelled') {
        this.audit.write(
          CONTRACT_AUDIT_EVENTS.CONTRACT_BOOT_RECONCILE,
          'context=cancellation_delivery',
          `contract=${record.contractId}`,
          `delivery_id=${record.deliveryId}`,
          `state=${terminal.state}`,
          'reason=terminal_state_conflict',
        );
        continue;
      }

      record = await this._markCancellationStopUnknown(record, 'restart_without_execution_stop_confirmation');
      await this._deliverCancellationRecord(record, {
        type: 'contract_cancelled',
        contractId: record.contractId as ContractId,
        reason: record.reason,
        deliveryId: record.deliveryId,
      });
    }
  }

  private async _deliverCancellationRecord(
    record: CancellationDeliveryRecord,
    event: ContractCancelledEvent,
  ): Promise<CancellationDeliveryResult> {
    if (record.delivery.kind === 'confirmed') return { kind: 'delivered' };
    const result = await attemptCancellationDelivery(event, this.deliverCancellation, this.audit);
    if (result.kind === 'failed') {
      await this.cancellationDeliveryStore.save({
        ...record,
        delivery: {
          kind: 'unknown',
          updatedAt: new Date().toISOString(),
          stage: 'delivery',
          error: formatErr(result.cause),
        },
      });
      return result;
    }

    // Separate durable transitions close the write/confirmation crash window.
    // Recovery in either state starts with Messaging's stable-id reconciliation.
    const written: CancellationDeliveryRecord = {
      ...record,
      delivery: { kind: 'message_written', updatedAt: new Date().toISOString() },
    };
    await this.cancellationDeliveryStore.save(written);
    await this.cancellationDeliveryStore.save({
      ...written,
      delivery: { kind: 'confirmed', updatedAt: new Date().toISOString() },
    });
    return result;
  }

  private async _markCancellationStopUnknown(
    record: CancellationDeliveryRecord,
    reason: string,
  ): Promise<CancellationDeliveryRecord> {
    if (record.stop.kind === 'stop_confirmed') return record;
    if (record.stop.kind === 'stop_unknown' && record.stop.reason === reason) return record;
    const next: CancellationDeliveryRecord = {
      ...record,
      stop: { kind: 'stop_unknown', updatedAt: new Date().toISOString(), reason },
    };
    await this.cancellationDeliveryStore.save(next);
    return next;
  }

  /** Runtime consumer boundary: delivery/injection never implies execution stopped. */
  async noteCancellationStop(
    contractId: ContractId,
    deliveryId: string,
    reason: 'observed_without_abort' | 'injected_without_abort_confirmation',
  ): Promise<boolean> {
    const record = await this.cancellationDeliveryStore.load(contractId);
    if (!record || record.deliveryId !== deliveryId) return false;
    await this._markCancellationStopUnknown(record, reason);
    return true;
  }

  /** Only an explicit Runtime abort (or an equivalent worker-stopped fact) may confirm. */
  async confirmCancellationStop(
    contractId: ContractId,
    deliveryId: string,
    evidence: 'abort' | 'worker_stopped',
  ): Promise<boolean> {
    const record = await this.cancellationDeliveryStore.load(contractId);
    if (!record || record.deliveryId !== deliveryId) return false;
    if (record.stop.kind === 'stop_confirmed') return true;
    await this.cancellationDeliveryStore.save({
      ...record,
      stop: { kind: 'stop_confirmed', updatedAt: new Date().toISOString(), evidence },
    });
    return true;
  }

  async markCorrupted(
    contractId: ContractId,
    evidence: ContractCorruptionEvidence,
    knownDir?: string,
  ): Promise<TerminalTransitionOutcome> {
    const outcome = await markCorrupted(this._lifecycleCtx(), contractId, evidence, knownDir);
    // phase 398 Step D (review N9): 同 cancel。
    this.auditorState.delete(contractId);
    return outcome;
  }

  /**
   * Phase 1396 Step D: ContractSystem-owned execution-failure terminal commit.
   *
   * Reporters submit the failure fact only; the intent + rename winner protocol
   * decides the outcome. cancelled is never used to express execution failure.
   */
  async fail(
    contractId: ContractId,
    failure: ContractFailure,
    requestId?: string,
  ): Promise<TerminalTransitionOutcome> {
    const outcome = await failContract(this._lifecycleCtx(), contractId, failure, requestId);
    // 同 cancel / markCorrupted：终态清 auditorState。
    this.auditorState.delete(contractId);
    return outcome;
  }

  /**
   * Phase 1396 Step D: fail all active contracts owned by this executor.
   *
   * ContractSystem 自己枚举/核实 active contract（按 sorted id deterministic
   * 顺序逐个走 fail() 的 intent + rename winner 协议）；调用者只传 executor
   * identity + failure fact，不得传 contract 路径或执行 rename。executorId 与
   * 本 claw 不一致时拒绝并留 audit（下层不得跨边界改写别的 executor 的资源）。
   *
   * Phase 1803 Step B: 对外返回 typed ExecutionFailureReportOutcome。
   * terminal winner 已确定（committed / already_committed / lost_to_state）
   * 或无 active contract → committed；任一 contract 本轮 retryable →
   * retryable{error}（携带原始 cause），报告方保留证据后重试；executor
   * mismatch → rejected{reason}（永久拒绝，重试无意义）。单个 retryable 不
   * 阻断本轮其他 active contract。相同 contract + executor + producer +
   * reason + evidenceRef 派生稳定 requestId，at-least-once 重试复用同一
   * intent。意外异常（fs 故障等）仍以 rejection 上抛，不并入 outcome。
   */
  async failActiveForExecutor(
    input: ContractExecutionFailure,
  ): Promise<ExecutionFailureReportOutcome> {
    // Phase 1878 Step D: 语义本体抽至 execution-failure.ts（窄 sink 同一实现源）；
    // auditorState 清理经 onTerminalSettled 钩子保持原 fail() 语义。
    return failActiveContractsForExecutor(
      {
        fs: this.fs,
        audit: this.audit,
        clawDir: this.clawDir,
        clawId: this.clawId,
        abortContractVerifiers: (contractId, reason) => this._abortContractVerifiers(contractId, reason),
        onNotify: this.onNotify,
        onTerminalSettled: (contractId) => this.auditorState.delete(contractId),
      },
      input,
    );
  }

  async isComplete(contractId: ContractId): Promise<boolean> {
    return isContractComplete(this._lifecycleCtx(), contractId);
  }

  // Persistence
  public async readContractYamlRaw(contractId: ContractId): Promise<string> {
    return readYaml(this._persistenceCtx(), contractId);
  }

  // Events
  onContractCompleted(cb: (contractId: ContractId) => Promise<void>): () => void {
    this.contractCompletedCallbacks.add(cb);
    return () => { this.contractCompletedCallbacks.delete(cb); };
  }

  private async _emitContractCompleted(contractId: ContractId): Promise<void> {
    for (const cb of this.contractCompletedCallbacks) {
      try {
        await cb(contractId);
      } catch (e) {
        emitContractCompletedHandlerFailed(
          this.audit,
          {
            contractId,
            error: formatErr(e),
          },
        );
      }
    }
    // phase 398 Step D (review N9): 完成态清 auditorState、防 unbounded growth +
    // contract-id 复用残留（callback 失败已 audit、不阻 delete）。
    this.auditorState.delete(contractId);
  }

  // ============================================================================
  // class own logic（不下沉的部分）
  // ============================================================================

  /**
   * phase 1862 Step H (CT-D9)：create policy 注册面显式化。
   *
   * 注册时机约定：装配期（construction / assembly phase）一次性注册——系统只注册
   * /迭代，不构造、不解释 policy（「policy 由调用方拥有」：caller 模块构造并持有
   * 实例，本 Map 只存引用）。
   *
   * 重名语义：last-write-wins 覆盖（装配期重复 wire 以最后一次为准），非报错——
   * 运行期重注册无真实 caller，若出现视为装配错误，由覆盖语义显式暴露而非静默并存。
   *
   * 迭代契约：create() 在 schema/ID 规范化之后、creation claim publish 之前按
   * 注册顺序逐个 await policy.check（见 types.ts ContractCreatePolicy）。
   */
  registerCreatePolicy(name: string, policy: ContractCreatePolicy): void {
    // by-design: 后注册覆盖（caller 模块装配期通常只注册一次、Assembly 集中 wire）
    this.createPolicies.set(name, policy);
  }

  async create(contractYaml: ContractYaml): Promise<string>;
  async create(options: CreateContractOptions): Promise<string>;
  async create(arg: ContractYaml | CreateContractOptions): Promise<string> {
    const opts = 'contract' in arg ? arg : { contract: arg };
    const contractYaml = opts.contract;

    if (contractYaml.id !== undefined && contractYaml.id.trim() === '') {
      throw new ContractValidationError('id', 'empty',
        'contract id must not be empty (yaml: id: "<not blank>")');
    }
    const contractId = makeContractId(contractYaml.id || `${Date.now()}-${newShortUuid()}`);

    // Phase 956: preflight uniqueness check across current directories (active + archive states + legacy flat).
    // phase 1123 Step C: paused/ is legacy-only and must not block creation.
    // phase 1127 Step B: creation must not collide with any current archive state container or legacy flat entry.
    // Phase 1197: preflight is friendly diagnostic only; real authority comes from exclusive claim.
    const archiveStateDirs = [...ARCHIVE_STATES].map(state => `${this.archiveDir}/${state}`);
    for (const dir of [this.activeDir, ...archiveStateDirs, this.archiveDir]) {
      if (await this.fs.exists(`${dir}/${contractId}`)) {
        throw new ContractValidationError('id', 'already_exists',
          `contract id "${contractId}" already exists in ${hostPath.basename(dir)}`,
          { contractId });
      }
    }

    if (!contractYaml.subtasks || contractYaml.subtasks.length === 0) {
      throw new ContractValidationError('subtasks', 'missing',
        'contract must have at least one subtask (yaml: subtasks: [- id: ..., description: ...])');
    }

    // phase 366 L4 (review-2026-06-13): schema 已 require script_file / prompt_file
    // per type、生产 yaml parse 路径已 enforce。本 runtime check 保留作 defense in depth
    // —— 直接 caller（测试 / 未来 SDK）若绕过 parse 传 raw object 也能在 manager.create
    // 入口被拒。TS narrow 使分支编译期看是 never，用 as Record 绕回 runtime 真验。
    for (const a of contractYaml.verification ?? []) {
      const aRaw = a as unknown as Record<string, unknown>;
      if (a.type === 'script' && typeof aRaw.script_file !== 'string') {
        throw new ContractValidationError('verification', 'config_missing_field',
          `verification config for subtask "${a.subtask_id}" has type='script' but missing 'script_file' (POSIX: ./hostPath.sh; Windows: ./hostPath.cmd or ./hostPath.bat; yaml: verification: [- subtask_id: "${a.subtask_id}", type: script, script_file: ./hostPath.sh])`,
          { subtaskId: a.subtask_id, configType: 'script', missingField: 'script_file' });
      }
      if (a.type === 'llm' && typeof aRaw.prompt_file !== 'string') {
        throw new ContractValidationError('verification', 'config_missing_field',
          `verification config for subtask "${a.subtask_id}" has type='llm' but missing 'prompt_file' (yaml: verification: [- subtask_id: "${a.subtask_id}", type: llm, prompt_file: ./prompt.md])`,
          { subtaskId: a.subtask_id, configType: 'llm', missingField: 'prompt_file' });
      }
    }

    const seenSubtaskIds = new Set<string>();
    for (const a of contractYaml.verification ?? []) {
      if (seenSubtaskIds.has(a.subtask_id)) {
        throw new ContractValidationError('verification', 'duplicate',
          `verification config: duplicate subtask_id "${a.subtask_id}" — each subtask can only have one verification entry (remove duplicate row in yaml)`,
          { subtaskId: a.subtask_id });
      }
      seenSubtaskIds.add(a.subtask_id);
    }

    // Phase 230 / phase 1396 Step B: policy iteration 移到 schema/ID 规范化之后、
    // creation claim publish 之前 —— policy 拿到的是规范化 proposedContractId，
    // 无效 YAML 不会污染 policy 的 durable caller correlation（如 summon 0/1 claim）。
    // policy 仍只返回 void：通过 = void、拒 = throw ContractCreatePolicyViolationError。
    const ctx: CreatePolicyContext = {
      subagentTaskId: opts.subagentTaskId,
      clawDir: opts.clawDir,
      proposedContractId: contractId,
    };
    for (const policy of this.createPolicies.values()) {
      try {
        await policy.check(ctx, contractYaml);
      } catch (err) {
        if (err instanceof ContractCreatePolicyViolationError) {
          emitContractCreatePolicyRejected(this.audit, {
            policyName: err.policyName,
            cause: err.cause,
            details: err.details,
          });
        }
        throw err; // 上抛、契约不创建
      }
    }

    const startedAt = new Date().toISOString();
    // Phase 1911 Step F（RACE-CONTRACT-DIR-ASSET-PUBLISH-ORDER）：verifier 资产
    // 随创建 intent 提交。owner 侧防御性校验资产名（裸文件名、不越界、不重复），
    // manifest 记入 durable intent，字节落 `.creating-assets/` staging。
    const assets = opts.verificationAssets ?? [];
    const seenAssetNames = new Set<string>();
    for (const asset of assets) {
      if (
        !asset.name ||
        asset.name !== hostPath.basename(asset.name) ||
        asset.name.startsWith('.') ||
        seenAssetNames.has(asset.name)
      ) {
        throw new ContractValidationError('verification', 'invalid_asset_name',
          `verification asset name "${asset.name}" must be a unique plain file name (no path separators, no dot-files)`,
          { assetName: asset.name });
      }
      seenAssetNames.add(asset.name);
    }
    const intent = buildCreationIntent(contractYaml, contractId, startedAt, assets);

    // Phase 1197: exclusive claim grants creation authority.
    try {
      await this.fs.writeExclusive(
        `${this.activeDir}/${contractId}/${CREATION_CLAIM_FILE}`,
        serializeCreationIntent(intent),
      );
    } catch (error) {
      if (isAlreadyExists(error)) {
        throw new ContractValidationError('id', 'already_exists',
          `contract id "${contractId}" already exists`,
          { contractId });
      }
      throw error;
    }

    emitContractCreationClaimed(this.audit, { contractId, startedAt });

    // Recheck archive collision after claim (another process may have archived the same id).
    const collisionAfterClaim = await findArchiveCollisionLocation({
      fs: this.fs,
      archiveDir: this.archiveDir,
      contractId,
    });
    if (collisionAfterClaim) {
      emitContractCreationInterrupted(this.audit, {
        contractId,
        startedAt,
        boundary: 'archive_collision_recheck',
        error: `contract id "${contractId}" already exists in ${hostPath.basename(collisionAfterClaim)}`,
      });
      throw new ContractValidationError('id', 'already_exists',
        `contract id "${contractId}" already exists in ${hostPath.basename(collisionAfterClaim)}`,
        { contractId });
    }

    try {
      // Phase 1911 Step F：资产字节先于 publish 落 durable staging 并移入
      // verification/；消费者见到 published 合同时 verifier 资产必然完整。
      await stageVerificationAssets({ fs: this.fs, activeDir: this.activeDir, contractId, assets });
      await materializeClaimedCreation({ fs: this.fs, activeDir: this.activeDir, contractId, intent });
      const assetsResult = await materializeVerificationAssets({ fs: this.fs, activeDir: this.activeDir, contractId, intent });
      if (assetsResult === 'incomplete') {
        throw new Error(`verification assets staging incomplete for contract "${contractId}" (fail-closed, evidence preserved)`);
      }
      if (assetsResult === 'conflict') {
        // Phase 1912 Step C：目标已出现且字节与 durable intent 不同——不替换、不发布
        throw new Error(`verification assets target conflict for contract "${contractId}" (existing bytes differ; evidence preserved, not overwritten)`);
      }
      await publishCreation({ fs: this.fs, activeDir: this.activeDir, contractId });
    } catch (err) {
      emitContractCreationInterrupted(this.audit, {
        contractId,
        startedAt,
        boundary: 'materialize_or_publish',
        error: formatErr(err),
      });
      throw err;
    }

    try {
      this.onNotify?.({
        type: 'contract_created',
        contractId,
        title: contractYaml.title,
        subtaskCount: contractYaml.subtasks.length,
        // Phase 1955 Step D：稳定业务身份与首次创建时间（重投递不生成新身份）。
        messageId: `contract:${contractId}:created`,
        idempotencyKey: `contract:${contractId}:contract_created`,
        createdAt: new Date().toISOString(),
      } satisfies ContractNotification);
    } catch (err) {
      emitContractNotifyFailed(
        this.audit,
        { error: formatErr(err) },
      );
    }
    emitContractCreated(
      this.audit,
      {
        contractId,
        subtasks: contractYaml.subtasks.length,
        title: contractYaml.title,
      },
    );
    return contractId;
  }

  /**
   * Phase 1910 Step C: 单 contract 创建恢复 capability（onboarding singleton 等
   * 稳定 id 创建入口的 loser/crash-retry 路径）。
   *
   * 语义：
   * - 'absent'：active 下无此 id 目录（调用方可正常走 create）。
   * - 'published'：已无 `.creating` marker（已发布或 pre-1197 legacy）——winner
   *   事实可读，调用方重读后 resume。
   * - 'recovered'：claim-only 崩溃窗口按 durable intent 完成 materialize+publish。
   * - 'failed'：intent 损坏/身份错配/publish 失败 —— fail-closed 保留证据
   *   （CONTRACT_CREATION_RECOVERY_FAILED 已 emit），调用方不得覆盖。
   *
   * 与 init() 的全量 boot reconcile 不同：本方法只处理指定 id，供运行期动作
   * 调用（不触发全目录扫描/重放）。
   */
  async recoverCreation(contractId: ContractId): Promise<'absent' | 'published' | 'recovered' | 'failed'> {
    const contractRoot = `${this.activeDir}/${contractId}`;
    if (!(await this.fs.exists(contractRoot))) return 'absent';
    if (!(await this.fs.exists(`${contractRoot}/${CREATION_CLAIM_FILE}`))) return 'published';
    await recoverUnpublishedCreation({
      fs: this.fs,
      audit: this.audit,
      activeDir: this.activeDir,
      archiveDir: this.archiveDir,
      contractId,
    });
    return (await this.fs.exists(`${contractRoot}/${CREATION_CLAIM_FILE}`)) ? 'failed' : 'recovered';
  }

  /**
   * 读 contract progress。
   *
   * Phase 1193 Step A: active runtime uses the single `active/<id>` layout with
   * progress.json. Archive payloads are read via readArchivePayload (flat layout;
   * subtasks/ layout is explicitly rejected as unsupported).
   *
   * TOCTOU mitigation: active→archive / archive→active race 通过单次重试回到顶层
   * dispatcher；持久双位置仍 fail-closed。
   */
  async getProgress(contractId: ContractId): Promise<ProgressData | null> {
    return this._getProgressWithRetry(contractId, 0);
  }

  private async _getProgressWithRetry(contractId: ContractId, retry: number): Promise<ProgressData | null> {
    const activeLoc = await resolveActiveContractLocation({
      fs: this.fs,
      activeDir: this.activeDir,
      contractId,
    });
    if (activeLoc) {
      // Phase 956 regression guard: active must not simultaneously exist in archive.
      const archiveLoc = await resolveContractLocation({
        fs: this.fs,
        activeDir: this.activeDir,
        archiveDir: this.archiveDir,
        contractId,
        audit: this.audit,
      });
      if (archiveLoc && archiveLoc.kind !== 'active') {
        if (retry === 0) {
          // TOCTOU: contract moved to archive between the two resolves; retry once.
          return this._getProgressWithRetry(contractId, retry + 1);
        }
        const locations = [activeLoc.contractRoot, archiveLoc.contractRoot];
        this.audit.write(
          CONTRACT_AUDIT_EVENTS.CONTRACT_MULTI_DIR,
          `contractId=${contractId}`,
          `dirs=${locations.join(',')}`,
          `context=getProgress`,
        );
        throw new ContractLocationAmbiguityError(contractId, locations);
      }
      return this._readActiveProgress(contractId, activeLoc.contractRoot);
    }

    const loc = await resolveContractLocation({
      fs: this.fs,
      activeDir: this.activeDir,
      archiveDir: this.archiveDir,
      contractId,
      audit: this.audit,
    });
    if (!loc) return null;
    if (loc.kind === 'active') {
      // TOCTOU: contract became active after the first resolve; retry once from top.
      if (retry === 0) {
        return this._getProgressWithRetry(contractId, retry + 1);
      }
      const locations = [this.activeDir + '/' + contractId, loc.contractRoot];
      this.audit.write(
        CONTRACT_AUDIT_EVENTS.CONTRACT_MULTI_DIR,
        `contractId=${contractId}`,
        `dirs=${locations.join(',')}`,
        `context=getProgress`,
      );
      throw new ContractLocationAmbiguityError(contractId, locations);
    }

    const result = await readArchivePayload({
      fs: this.fs,
      audit: this.audit,
      location: loc,
      contractId,
      baseDir: this.clawDir,
    });
    if (result.kind === 'found') return result.view.progress;
    throw new ContractArchiveReadError(
      `failed to read archive payload for ${contractId}: ${result.issue.code}`,
      result.issue,
    );
  }

  private async _readActiveProgress(contractId: ContractId, contractRoot: string): Promise<ProgressData | null> {
    const progressPath = `${contractRoot}/${PROGRESS_FILE}`;
    let content: string;
    try {
      content = await this.fs.read(progressPath);
    } catch (err) {
      // phase 1862 Step E (CT-D6)：FNF 竞态 = retryable_io（不隔离、可重读）；其余原样上抛。
      if (classifyCorruption(err, { kind: 'progress' }).disposition !== 'retryable_io') throw err;
      // Active progress.json should exist; one race retry for TOCTOU.
      content = await this.fs.read(progressPath);
    }
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(content);
    } catch (parseErr) {
      // phase 958 + 1862 Step E (CT-D6)：JSON.parse SyntaxError → 经单一 classify 判定
      // （schema 类 → isolate），隔离路径与 schema validation failure 相同。
      const classification = classifyCorruption(parseErr, { kind: 'progress' });
      if (classification.disposition === 'isolate') {
        this.audit.write(
          CONTRACT_AUDIT_EVENTS.PROGRESS_SCHEMA_INVALID,
          `contractId=${contractId}`,
          `reason=json_parse_failed`,
          `error=${formatErr(parseErr)}`,
        );
        const isolated = await isolateCorruptedFile(this.fs, this.audit, {
          contractId, contractDir: contractRoot, filename: PROGRESS_FILE,
          reason: isolationReasonFor(classification),
        });
        if (!isolated) {
          this.audit.write(
            CONTRACT_AUDIT_EVENTS.CONTRACT_FILE_ISOLATION_FAILED,
            `contractId=${contractId}`,
            `context=isolation_failed_cannot_proceed`,
            `reason=isolation_move_failed`,
          );
          throw new Error(`Cannot isolate corrupt progress.json for ${contractId} — aborting to avoid recursive getProgress`);
        }
        await this.markCorrupted(contractId, {
          reason: classification.reason as ContractCorruptionEvidence['reason'],
          relativePath: isolated.relativePath,
        }, hostPath.dirname(contractRoot));
        return null;
      }
      throw parseErr;
    }

    // Step C: current progress.json no longer carries lifecycle status or contract_id.
    // Both are derive fields: contract_id from caller/dir, status from subtasks.
    const rawObj = rawParsed as Record<string, unknown>;
    const legacyContractId = rawObj.contract_id;
    if (legacyContractId !== undefined) {
      this.audit.write(
        CONTRACT_AUDIT_EVENTS.CONTRACT_LEGACY_CONTRACT_ID_FIELD_IGNORED,
        `contractId=${contractId}`,
        `legacy_contract_id=${String(legacyContractId)}`,
      );
      delete rawObj.contract_id;
    }
    const observedStatus = rawObj.status;
    if (observedStatus !== undefined) {
      this.audit.write(
        CONTRACT_AUDIT_EVENTS.CONTRACT_LEGACY_STATUS_FIELD_IGNORED,
        `contractId=${contractId}`,
        `legacy_status=${String(observedStatus)}`,
      );
      delete rawObj.status;
    }

    // phase 319: Zod SoT safeParse (mirror phase 311 ContractYamlSchema pattern)
    // phase 1862 Step E (CT-D6)：schema 事实判定经单一 classifySchemaViolation。
    const result = ContractProgressPersistedSchema.safeParse(rawObj);
    if (!result.success) {
      const firstIssue = result.error.issues[0];
      const classification = classifySchemaViolation('progress', firstIssue?.path[0]);
      const isSchemaVersionIssue = classification.reason === 'progress_unknown_schema_version';
      if (isSchemaVersionIssue) {
        emitContractProgressSchemaInvalid(
          this.audit,
          {
            contractId,
            path: progressPath,
            reason: 'unknown_schema_version',
            actual: String((rawParsed as Record<string, unknown>).schema_version),
            current: PROGRESS_CURRENT_SCHEMA_VERSION,
          },
        );
      } else {
        emitContractProgressSchemaInvalid(
          this.audit,
          {
            contractId,
            path: progressPath,
            raw: this.audit.preview(content),
          },
        );
      }
      // phase 958: isolate corrupted progress.json first, then markCorrupted with known dir.
      // markCorrupted internally re-resolves contractDir via progress.json existence;
      // after isolation progress.json is gone, so pass the known dir to avoid orphan.
      const isolated = await isolateCorruptedFile(this.fs, this.audit, {
        contractId, contractDir: contractRoot, filename: PROGRESS_FILE,
        reason: isolationReasonFor(classification),
      });
      if (!isolated) {
        this.audit.write(
          CONTRACT_AUDIT_EVENTS.CONTRACT_FILE_ISOLATION_FAILED,
          `contractId=${contractId}`,
          `context=isolation_failed_cannot_proceed`,
          `reason=isolation_move_failed`,
        );
        throw new Error(`Cannot isolate corrupt progress.json for ${contractId} — aborting to avoid recursive getProgress`);
      }
      await this.markCorrupted(contractId, {
        reason: classification.reason as ContractCorruptionEvidence['reason'],
        relativePath: isolated.relativePath,
      }, hostPath.dirname(contractRoot));
      return null;
    }

    // phase 282 Step A/B: derive status + contract_id from caller/dir/subtasks
    const derivedStatus = deriveProgressStatus({ subtasks: result.data.subtasks });
    return {
      ...result.data,
      contract_id: contractId,
      status: derivedStatus,
    };
  }

  // ============================================================================
  // private thin delegate（保 method 名 / tests white-box 调用面 + spy 保护）
  // ============================================================================


  private async loadContractYaml(contractId: ContractId): Promise<ContractYaml | null> {
    return loadYaml(this._persistenceCtx(), contractId);
  }

  async _writeVerificationError(contractId: ContractId, subtaskId: SubtaskId, error: unknown): Promise<{ archived?: boolean }> {
    return writeVerificationError(this._verificationCtx(), contractId, subtaskId, error);
  }

  private async loadContract(contractId: ContractId): Promise<Contract> {
    return loadCt(this._persistenceCtx(), contractId);
  }

  private async saveActiveProgressExisting(contractId: ContractId, progress: ProgressData): Promise<void> {
    return saveActiveProg(this._persistenceCtx(), contractId, progress, this.activeDir);
  }

  private async checkAllCompleted(contractId: ContractId, progress: ProgressData): Promise<boolean> {
    return checkAllSubtasksCompleted(this._persistenceCtx(), contractId, progress);
  }

  private async runScriptVerification(scriptFile: string, contractAbsDir: string, signal?: AbortSignal): Promise<VerificationResult> {
    this._assertVerificationOpen();
    return runScriptVerificationFn(this._verificationCtx(signal), scriptFile, contractAbsDir);
  }

  private async runLLMVerification(
    promptFile: string,
    contractAbsDir: string,
    contractId: ContractId,
    subtaskId: SubtaskId,
    subtaskDesc: string,
    evidence: string,
    artifacts: string[],
    verificationAttemptId: string,
    signal?: AbortSignal,
  ): Promise<VerificationResult> {
    this._assertVerificationOpen();
    return runLLMVerificationFn(this._verificationCtx(signal), promptFile, contractAbsDir, contractId, subtaskId, subtaskDesc, evidence, artifacts, verificationAttemptId);
  }

  /**
   * phase 1217 (r131 C fork): true disposable / abort all active verifier controllers
   * phase 1335 (r138 F fork): async close / await verifier termination promises
   */
  close(): Promise<ContractCloseOutcome> {
    if (this._closed) {
      if (this._closeState === 'closing') return this._closePromise!;
      // 意外 rejection 没有可投影 outcome：继续共享原 rejection，不能伪造空成功。
      if (!this._closeOutcome) return this._closePromise!;
      return Promise.resolve({
        alreadyClosed: true,
        failures: [...this._closeOutcome.failures],
      });
    }

    this._closed = true;
    this._closeState = 'closing';
    let resolveClose!: (outcome: ContractCloseOutcome) => void;
    let rejectClose!: (reason: unknown) => void;
    const closePromise = new Promise<ContractCloseOutcome>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    this._closePromise = closePromise;
    // 立即安装 rejection observer；返回值仍保留原 rejection 给每个 caller。
    closePromise.catch(() => { // silent: the original promise still rejects for every caller
    });

    void this._performClose().then(
      outcome => {
        const frozen = Object.freeze({
          alreadyClosed: false,
          failures: Object.freeze([...outcome.failures]),
        });
        this._closeOutcome = frozen;
        this._closeState = 'closed';
        resolveClose(frozen);
      },
      error => {
        this._closeState = 'closed';
        rejectClose(error);
      },
    );
    return closePromise;
  }

  private async _performClose(): Promise<ContractCloseOutcome> {
    const failures: string[] = [];
    // Stop is requested before a slow auditor or any completion wait. Child work
    // inherits the already-aborted parent signal during the handoff.
    const closeReason = new Error('Contract closing');
    for (const entry of this._verificationWork) {
      try {
        entry.controller.abort(closeReason);
      } catch (e) {
        failures.push(formatErr(e));
      }
    }
    for (const [, entries] of this._activeContractControllers) {
      for (const { controller } of entries) {
        try {
          controller.abort(closeReason);
        } catch (e) {
          failures.push(formatErr(e));
        }
      }
    }

    if (this.auditor) {
      try {
        await this.auditor.close();
      } catch (e) {
        failures.push(formatErr(e));
      }
    }

    const observedWork = new Set<VerificationWorkEntry>();
    const observedExecutions = new Set<{
      controller: AbortController;
      promise: Promise<unknown>;
      identity?: VerifierExecutionIdentity;
    }>();
    // Drain until every handed-off child has settled. Never clear an unobserved entry.
    while (this._verificationWork.size > 0 || this._activeContractControllers.size > 0) {
      const work = [...this._verificationWork];
      const executions = [...this._activeContractControllers].flatMap(([contractId, entries]) =>
        [...entries].map(entry => ({ contractId, entry })),
      );
      const settlements = await Promise.allSettled([
        ...work.map(entry => entry.completion),
        ...executions.map(({ entry }) => entry.promise),
      ]);
      work.forEach((entry, index) => {
        if (observedWork.has(entry)) return;
        observedWork.add(entry);
        if (settlements[index].status === 'rejected') {
          failures.push(formatErr((settlements[index] as PromiseRejectedResult).reason));
        }
        this._verificationWork.delete(entry);
      });
      executions.forEach(({ contractId, entry }, index) => {
        const result = settlements[work.length + index];
        if (!observedExecutions.has(entry)) {
          observedExecutions.add(entry);
          if (result.status === 'rejected') failures.push(formatErr(result.reason));
        }
        // The execution has really settled and its rejection/result has been observed.
        const current = this._activeContractControllers.get(contractId);
        current?.delete(entry);
        if (current?.size === 0) this._activeContractControllers.delete(contractId);
      });
    }
    failures.push(...this._verificationCompletedWorkFailures);
    this._verificationCompletedWorkFailures = [];
    this.contractCompletedCallbacks.clear();
    try {
      this.audit?.write(CONTRACT_AUDIT_EVENTS.CONTRACT_SYSTEM_CLOSED, `clawId=${this.clawId}`);
    } catch (e) {
      failures.push(formatErr(e));
    }
    return { alreadyClosed: false, failures };
  }
}


/**
 * ContractSystem 工厂 —— 严格对齐 ctor 7 参数
 *
 * 输入：clawDir / clawId / fs 必填；llm / runContractVerifier / runVerifier 可选
 * 输出：ContractSystem 实例
 * 边界：可选参数未传时运行期能力降级（见 design/modules/l4_contract_system.md §2.a）
 * 失败：不抛；能力降级延迟到方法调用
 *
 * phase 1445 Step D（裁定②例外）：`bootReconcile: true` 时工厂内 await init()
 * （boot reconcile 内化）；init 失败原样冒泡。默认 false 保持显式 init 语义。
 */
export async function createContractSystem(deps: ContractSystemDeps): Promise<ContractSystem> {
  const system = new ContractSystem(deps);
  if (deps.bootReconcile) {
    await system.init();
  }
  return system;
}

/**
 * Phase 1398 Step B: 稳定 requestId 派生已随语义本体迁入 execution-failure.ts
 * （Phase 1878 Step D）。
 */
