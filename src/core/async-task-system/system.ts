/**
 * AsyncTaskSystem - SubAgent task lifecycle management
 * 
 * Manages subagent task queue and execution using directory-based persistence.
 * Uses a pending queue + dispatcher pattern for concurrency control.
 */

import { formatErr, newUuid, sha256Hex } from '../../foundation/node-utils/index.js';
import { systemClock, type TimerHandle } from '../../foundation/clock/index.js';

import { hostPath } from '../../foundation/fs/index.js';

import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';

import { CANCEL_SETTLE_TIMEOUT_MS, DEFAULT_MAX_CONCURRENT_TASKS, SHUTDOWN_DEFAULT_TIMEOUT_MS, DEFAULT_RETRY_BASE_DELAY_MS, DISPATCH_ERROR_RETRY_DELAY_MS, PENDING_QUEUE_MAX, PREPARED_IDENTITY_SCAN_ATTEMPTS, PREPARED_CLAIM_STAGING_PREFIX } from './constants.js';
import type { ToolRegistry } from '../../foundation/tools/index.js';
import type { InboxWriter } from '../../foundation/messaging/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import {
  RESULT_ENVELOPE_FILE,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASKS_QUEUES_CLAIMS_DIR,
} from './dirs.js';
import { CLAWSPACE_DIR, TASKS_SYNC_DIR } from '../../foundation/claw-identity/index.js';
import type { StreamLog } from '../../foundation/stream/index.js';
import type { Tool } from '../../foundation/tools/index.js';
import { sendResult, sendFallbackResult, sendToolResult, createStandardDeliverySink } from './result-delivery.js';
import type { SendResult, SendFallbackResult, SendToolResult, WriteInboxAsync } from './result-delivery-types.js';
import { recoverTasks, recoverMigratedToolTask } from './task-recovery.js';
import { validateTaskShape, backupCorruptTask } from './task-corrupt-helpers.js';
import { loadLLMWait } from './llm-wait-state.js';
import { executeSubAgentTask } from './subagent-executor.js';
import {
  createExecutionInputStore,
  ExecutionInputStoreError,
  type OwnedExecutionInputStore,
} from './execution-input-store.js';
import { executeToolTask } from './tool-executor.js';
import { createAsyncExecWrapper, type AsyncExecWrapperParams, ASYNC_EXEC_MIGRATED_HARD_TIMEOUT_MS } from './async-exec-wrapper.js';
import { activateQueueProtocol, assertQueueProtocol, requireConfirmedQueueProtocol, QUEUE_PROTOCOL_SUPPORTED_VERSION } from './queue-protocol.js';
import { createTaskCompletionOwner, type InternalTaskCompletionOwner } from './completion-owner.js';
import { createDeliveryDriver } from './delivery-driver.js';
import { TaskMutationQueue } from './task-mutation-queue.js';
import { readCancelIntent, persistCancelIntent, hasCompletionArtifact } from './cancel-intent.js';
import { readTaskExecutionLinkForQuery } from './execution-consumer.js';
import { readCancelTarget } from './cancel-target.js';
import { createCancellationDriver } from './cancellation-driver.js';
import { readLatestCancellationObservation } from './cancellation-recovery.js';
import { readTaskCompletionRecord } from './processed-result-store.js';
import { migrateLegacyTaskToV2 } from './completion-migration.js';
import {
  cancelledBeforeExecutionResult,
  cancelledWhileWaitingResult,
  overflowResult,
  startFailureResult,
} from './terminal-disposition.js';
import { createPendingWatcher, type PendingWatcherHandle } from './pending-watcher.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';
import { STREAM_TASK_EVENTS } from './stream-events.js';
import { assertTaskShapeOnSave, type SaveSource } from './invariants.js';
import { auditQueueCrossSource } from './queue-cross-source-audit.js';
import {
  emitTaskScheduled,
  emitTaskStarted,
  emitPendingIngestFailed,
  emitPendingQueueOverflow,
  emitPendingQueueOverflowNotified,
  emitStartFailed,
  emitMoveFailed,
  emitCancelPromiseRejected,
  emitCancelSettleTimeout,
  emitCancelled,
  emitShutdownTimeout,
  emitPreparedTaskReplayConfirmed,
  emitPreparedTaskIdentityConflict,
  emitPreparedTaskClaimBackfilled,
  emitRecoveryFailed,
} from './audit-emit.js';
import { applyWaitDisposition } from './wait-disposition.js';
import type { PostProcessor } from './post-processors/types.js';
import { SubAgentTaskSchema } from './task-schemas.js';
import { taskQueueOverflowBody } from '../../templates/messages/index.js';
import type { AsyncTaskSystemOptions, SubAgentTask, ToolTask, TaskKind, FullTaskId, ShortTaskId, ShortIdIndex, PreparedSubagentSchedule, PreparedScheduleResult, SubAgentTaskScheduler, PreparedSubAgentTaskScheduler, AsyncTaskRuntimeLifecycle, TaskLifecycleOutcome, TaskShutdownFailure, TaskShutdownHandle, TaskShutdownObservation, AbortRequestOutcome } from './types.js';
import type { DeliverySink, TaskDispatchFn, RunningTaskView, TaskExecutionPort, TaskExecutionRef, UnpreparedExecutionInput, CommitPreparedExecutionInput, PreparedExecutionInputRecord } from './types.js';
import { type TaskId, makeFullTaskId, readShortTaskId, adoptLegacyShortTaskId, deriveShortIdFromTaskId, taskShortId, adoptLegacyFullTaskId } from './types.js';
import { writeHostStderr } from '../../foundation/process-exec/index.js';




interface TaskState {
  abortController: AbortController;
  promise: Promise<void>;
  /** Real owner completion remains in promise; stop receipts never remove this slot. */
  execution?: TaskExecutionRef;
}

interface HeldWork {
  readonly key: string;
  readonly stage: string;
  readonly workRef: string;
  readonly completion: Promise<void>;
  readonly finish: () => void;
  readonly reportedFailures: Set<unknown>;
  commitPermitted: boolean;
  finished: boolean;
}

interface ShutdownOperation {
  readonly handle: TaskShutdownHandle;
  readonly completion: Promise<TaskShutdownObservation>;
  readonly complete: () => void;
  readonly initialIds: FullTaskId[];
  readonly failures: TaskShutdownFailure[];
  readonly recoveryRefs: Set<string>;
  readonly unknownPending: Set<string>;
  aborted: number;
  finalState: 'quiesced' | 'unknown' | null;
}

/**
 * Phase 1790: 取消业务语义 owner-local typed outcome（AT-D1 治理）。
 * Phase 1806: running 结算 typed 化（AT-D2 治理）。
 *
 * `cancelDetailed()` 每条路径 exhaustive 返回：
 * - `running_cancelled`：running 任务取消 —— `settle` 保留 promise 结算三分支
 *   （fulfilled / rejected 携带 formatErr error / timeout 携带 timeoutMs，不再压平、
 *   不再 throw 旁路），`terminal` 表达磁盘终态收敛观察（converged / not_observed，
 *   读不到不猜测）。
 * - `cancelled`：pending 终态（pending→failed / corrupt quarantine）；
 *   Phase 1933 Step E 新增 `from: 'running_waiting'`——running/ 中无内存句柄的
 *   持久等待任务（llm-wait 事实存在）按 pending 同款语义取消（通知 + move failed），
 *   事实文件保留作证据。
 * - `pending_notification_failure`：pending 通知失败 —— 任务保留 pending 不移动、
 *   可重试，携带 path 与原始 error（formatErr）；不压成 cancelled。
 * - `race_lost_to_dispatch`：pending move ENOENT = dispatch 已抢先，非终态。
 * - `not_found`：ShortIdIndex/running/pending 均无（race / caller bug）。
 *
 * 不在联合内（语义不改写、维持 throw）：pending→failed move 非 ENOENT 失败。
 */
/** running cancel 的 promise 结算维度：rejection 保留原始 error，timeout 保留预算。 */
export type RunningCancelSettle =
  | { kind: 'fulfilled' }
  | { kind: 'rejected'; error: string }
  | { kind: 'timeout'; timeoutMs: number };

export type CancelOutcome =
  | { kind: 'running_cancelled'; taskId: FullTaskId; settle: RunningCancelSettle; terminal: 'converged' | 'not_observed' }
  | { kind: 'cancelled'; from: 'pending' | 'pending_corrupt' | 'running_waiting' }
  | { kind: 'pending_notification_failure'; taskId: FullTaskId; path: string; error: string }
  | { kind: 'completion_pending'; taskId: FullTaskId; reason: string; evidence?: unknown }
  | { kind: 'already_terminal'; taskId: FullTaskId; observedTerminal: 'done' | 'failed' }
  | { kind: 'race_lost_to_dispatch'; taskId: FullTaskId }
  | { kind: 'not_found'; taskId: TaskId };

export class AsyncTaskSystem implements SubAgentTaskScheduler, PreparedSubAgentTaskScheduler, AsyncTaskRuntimeLifecycle {
  // Runtime execution handles only (abort controller + promise). This is NOT a memory view of
  // the running set; the fs running directory remains the authoritative running state.
  private executingTasks: Map<FullTaskId, TaskState> = new Map();
  private _wakeupRequested = false;
  private _wakeupResolve: (() => void) | null = null;
  private readonly maxConcurrent: number;
  private readonly registry: ToolRegistry;
  private readonly execution: TaskExecutionPort;
  private readonly executionInputStore: OwnedExecutionInputStore;
  /** phase 1863 (AT-D5)：最小交付面（装配注入；缺省走标准 sendResult 实现）。 */
  private readonly deliverySink: DeliverySink;
  private readonly selfInbox?: InboxWriter;
  // phase 7: dedup overflow 通知 / 同 overflow 窗口 (queue 满) 多次 reject 仅 1 通知 / 队列降回 cap 以下后清 0 允许下次再发
  private overflowNotified = false;
  private auditWriter: AuditLog;
  private parentStreamLog?: StreamLog;
  private pendingWatcherHandle?: PendingWatcherHandle;

  private postProcessors: Map<string, PostProcessor> = new Map();
  private cancellingIds: Set<FullTaskId> = new Set();
  /** Phase 1934 Step D：同任务等待处置串行化（ready/deadline 扫描互斥）。 */
  private _waitDispositionInFlight: Set<FullTaskId> = new Set();
  /** Phase 1934 Step D：等待到期检查定时器（只按本任务 expiresAt 安排）。 */
  private _waitDeadlineTimer: TimerHandle | undefined;
  private _waitDeadlineAt?: number;
  private fsFactory: (baseDir: string) => FileSystem;
  private readonly shortIdIndex: ShortIdIndex;
  private readonly pendingQueueMax: number;
  private readonly completionOwner: InternalTaskCompletionOwner;
  private readonly deliveryDriver: import('./delivery-driver.js').DeliveryDriver;
  private readonly cancellationDriver: import('./cancellation-driver.js').CancellationDriver;
  private readonly sendResult: SendResult<SubAgentTask>;
  private readonly sendFallbackResult: SendFallbackResult<SubAgentTask | ToolTask>;
  private readonly sendToolResult: SendToolResult<ToolTask>;
  private readonly writeInboxAsync?: WriteInboxAsync;
  private _shuttingDown = false;
  private _dispatchRunning = false;
  private _dispatchRetryTimer: TimerHandle | undefined;
  private _dispatchRetryResolve: (() => void) | null = null;
  private _startPromise: Promise<void> | null = null;
  /** Phase 2257 Step B: every admitted async operation, not just executingTasks. */
  private readonly heldWork: Map<string, HeldWork> = new Map();
  private heldWorkSequence = 0;
  private workDrainResolve: (() => void) | null = null;
  private shutdownOperation?: ShutdownOperation;
  /**
   * phase 1863 (AT-D4)：initialize 前为装配窗口；之后依赖面冻结
   * （M#4 依赖稳定——构造期注入、运行期不再变）。
   */
  private configFrozen = false;
  private initialization: Promise<void> | undefined;
  private initialized = false;
  private deliveryInitializationStarted = false;
  private cancellationInitializationStarted = false;

  private assertInitialized(): void {
    if (!this.initialized) throw new Error('AsyncTaskSystem initialization is not complete; task admission rejected');
  }

  /** phase 1863 (AT-D4)：装配依赖面冻结 guard。 */
  private assertConfigOpen(op: string): void {
    if (this.configFrozen) {
      throw new Error(
        `AsyncTaskSystem.${op} rejected: dependency surface frozen after initialize (phase 1863 AT-D4)`,
      );
    }
  }

  private _stoppingError(stage: string): Error {
    return new Error(`AsyncTaskSystem is stopping; ${stage} admission rejected`);
  }

  /**
   * Register before invoking the operation. The internal completion always
   * fulfills after failure collection and unregistration; the caller still sees
   * the operation's original result or rejection.
   */
  private _runHeldWork<T>(
    stage: string,
    workRef: string,
    operation: (slot: HeldWork) => Promise<T>,
    options: { allowWhenStopping?: boolean; commit?: boolean; unknownOnFailure?: boolean } = {},
  ): Promise<T> {
    if (this._shuttingDown && !options.allowWhenStopping) {
      return Promise.reject(this._stoppingError(stage));
    }

    const sequence = ++this.heldWorkSequence;
    const key = `${stage}:${workRef}#${sequence}`;
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    const slot: HeldWork = {
      key,
      stage,
      workRef,
      completion,
      finish,
      reportedFailures: new Set(),
      commitPermitted: options.commit === true,
      finished: false,
    };
    // A registration failure rejects the public async entry before operation()
    // can start an executor or perform a persistent mutation.
    this.heldWork.set(key, slot);

    let result: Promise<T>;
    try {
      result = Promise.resolve(operation(slot));
    } catch (error) {
      result = Promise.reject(error);
    }
    return result.then(
      value => {
        this._finishWork(slot);
        return value;
      },
      error => {
        this._recordFailure(stage, error, workRef, slot);
        if (options.unknownOnFailure) this.shutdownOperation?.unknownPending.add(workRef);
        this._finishWork(slot);
        throw error;
      },
    );
  }

  /** Commit permission is synchronous and obtained before the first mutation. */
  private _permitCommit(slot: HeldWork): void {
    if (!slot.commitPermitted) {
      if (this._shuttingDown) throw this._stoppingError(slot.stage);
      slot.commitPermitted = true;
    }
  }

  private _finishWork(slot: HeldWork): void {
    if (slot.finished) return;
    slot.finished = true;
    if (this.heldWork.get(slot.key) === slot) this.heldWork.delete(slot.key);
    slot.finish();
    if (this.heldWork.size === 0 && this.workDrainResolve) {
      const resolve = this.workDrainResolve;
      this.workDrainResolve = null;
      resolve();
    }
  }

  private _recordFailure(
    stage: string,
    error: unknown,
    workRef?: string,
    slot?: HeldWork,
  ): void {
    if (slot?.reportedFailures.has(error)) return;
    slot?.reportedFailures.add(error);
    const operation = this.shutdownOperation;
    if (!operation) return;
    const failure: TaskShutdownFailure = {
      stage,
      error: formatErr(error),
      ...(workRef !== undefined ? { workRef } : {}),
    };
    operation.failures.push(failure);
    try {
      this.auditWriter.write(
        TASK_AUDIT_EVENTS.SHUTDOWN_FAILED,
        `stage=${stage}`,
        `work_ref=${workRef ?? ''}`,
        `error=${failure.error}`,
      );
    } catch (auditError) {
      // Logging failure is independent evidence; never recurse through the same
      // failing writer or prevent other stop requests from running.
      operation.failures.push({
        stage: 'shutdown_failure_audit',
        error: formatErr(auditError),
        ...(workRef !== undefined ? { workRef } : {}),
      });
    }
  }

  private _snapshotShutdown(operation: ShutdownOperation): TaskShutdownObservation {
    const pending = new Set<string>(operation.unknownPending);
    const completion = this.completionOwner.observe();
    for (const ref of completion.unsafe) pending.add(`completion:${ref}`);
    for (const slot of this.heldWork.values()) pending.add(slot.workRef);
    const deliveryObservation = this.deliveryDriver.observe();
    for (const packetId of deliveryObservation.inFlight) pending.add(`delivery:${packetId}`);
    if (deliveryObservation.scanning) pending.add('delivery:scan');
    const cancellation = this.cancellationDriver.observe();
    for (const failure of cancellation.failures) {
      pending.add(`cancellation:${failure.context}${failure.taskId !== undefined ? `:${failure.taskId}` : ''}`);
    }
    const deliveryActive = deliveryObservation.active > 0 || deliveryObservation.scanning;
    return {
      observedAt: new Date().toISOString(),
      phase: operation.finalState ?? (operation.finalState === null && (this.heldWork.size > 0 || deliveryActive) ? 'draining' : 'requested'),
      work: operation.finalState ?? 'active',
      pending: [...pending],
      failures: operation.failures.map(failure => ({ ...failure })),
      recoveryRefs: [...new Set([...operation.recoveryRefs, ...completion.recoverable.map(ref => `completion:${ref}`)])],
    };
  }

  private _waitForWorkDrain(): Promise<void> {
    if (this.heldWork.size === 0) return Promise.resolve();
    return new Promise(resolve => {
      this.workDrainResolve = resolve;
      // Registration and finalization are synchronous. Recheck after installing
      // the waiter so a same-stack finalization cannot strand the drain.
      if (this.heldWork.size === 0 && this.workDrainResolve === resolve) {
        this.workDrainResolve = null;
        resolve();
      }
    });
  }

  private async _driveShutdown(operation: ShutdownOperation): Promise<void> {
    // Event-driven only: no disk polling and no grace timer that can release or
    // clear real work. Late failures are recorded before their slots unregister.
    const driver = this.deliveryDriver;
    const deliveryBusy = (): boolean => {
      const observation = driver.observe();
      return observation.active > 0 || observation.scanning;
    };
    while (this.heldWork.size > 0 || deliveryBusy()) {
      if (deliveryBusy()) await driver.whenIdle();
      else await this._waitForWorkDrain();
    }
    try {
      await this.cancellationDriver.whenIdle();
    } catch (error) {
      // silent: retained in the shutdown observation before completion flush.
      this._recordFailure('cancellation_shutdown_wait', error);
    }
    for (const failure of this.cancellationDriver.observe().failures) {
      operation.failures.push({
        stage: `cancellation_${failure.context}`,
        error: `${formatErr(failure.error)}${failure.auditError !== undefined ? `; audit=${formatErr(failure.auditError)}` : ''}`,
        ...(failure.taskId !== undefined ? { workRef: failure.taskId } : {}),
      });
    }
    try {
      await this.completionOwner.retryPendingCompletions();
    } catch (error) {
      // silent: shutdown observation retains the original flush error and unsafe work.
      this._recordFailure('completion_shutdown_flush', error);
    }
    operation.finalState = operation.unknownPending.size > 0
      || this.completionOwner.observe().unsafe.length > 0
      || this.cancellationDriver.observe().unsaved.length > 0
      ? 'unknown' : 'quiesced';
    try {
      const snapshot = this._snapshotShutdown(operation);
      this.auditWriter.write(
        TASK_AUDIT_EVENTS.SHUTDOWN_COMPLETED,
        `phase=${snapshot.phase}`,
        `work=${snapshot.work}`,
        `pending=${snapshot.pending.join(',')}`,
        `failures=${snapshot.failures.length}`,
        `recovery_refs=${snapshot.recoveryRefs.join(',')}`,
      );
    } catch (error) {
      operation.failures.push({ stage: 'shutdown_completion_audit', error: formatErr(error) });
    }
    operation.complete();
  }

  private _noteExecutionNotStarted(fullId: FullTaskId): void {
    const operation = this.shutdownOperation;
    operation?.recoveryRefs.add(fullId);
    try {
      this.auditWriter.write(
        TASK_AUDIT_EVENTS.SHUTDOWN_PENDING,
        'phase=execution_admission_blocked',
        `pending=${fullId}`,
        `recovery_ref=${fullId}`,
        'reason=executor_not_started_shutdown_recovery_required',
      );
    } catch (error) {
      // silent: admission audit failure is retained in the shutdown observation.
      this._recordFailure('execution_admission_audit', error, fullId);
    }
  }

  /**
   * 装配期注册 PostProcessor
   * 应然：name 唯一 / handler 是 standalone function / 0 closure / 0 跨 task state
   */
  addPostProcessor(name: string, handler: PostProcessor): void {
    this.assertConfigOpen('addPostProcessor');
    if (this.postProcessors.has(name)) {
      throw new Error(`PostProcessor "${name}" already registered`);
    }
    this.postProcessors.set(name, handler);
  }

  // phase 1872 Step F: setParentStreamLog 退役——parentStreamLog 由 options 构造
  // 参数一次固定（Phase 833 原语保持：migrated exec tasks 发 viewport 事件）。

  /**
   * Phase 770: create an async-aware `exec` Tool.
   *
   * The returned Tool shares the same name/schema/profiles as the sync exec Tool,
   * but migrates commands that exceed the soft timeout to background execution.
   */
  createAsyncExecWrapper(params: AsyncExecWrapperParams): Tool {
    const tool = createAsyncExecWrapper(params, {
      fs: this.fs,
      mutationQueue: this.mutationQueue,
      assertAdmission: () => this.assertInitialized(),
      holdBackground: (id, operation) => this._runHeldWork('exec_monitor', id, operation, { allowWhenStopping: true }),
      auditWriter: this.auditWriter,
      retryBaseDelayMs: this.retryBaseDelayMs,
      moveTaskToDone: (id: TaskId) => this.moveTaskToDone(id),
      moveTaskToFailed: (id: TaskId) => this.moveTaskToFailed(id),
      parentStreamLog: this.parentStreamLog,
      shortIdIndex: this.shortIdIndex,
      sendToolResult: this.sendToolResult,
      sendFallbackResult: this.sendFallbackResult,
      writeInboxAsync: this.writeInboxAsync,
      unifiedCompletion: { commit: (t, r, o) => this.completionOwner.complete(t, r, o) },
    });
    return {
      ...tool,
      execute: (args, ctx) => this._runHeldWork('exec_wrapper', 'exec', () => tool.execute(args, ctx)),
    };
  }

  private readonly retryBaseDelayMs: number;
  private readonly mutationQueue = new TaskMutationQueue();
  private readonly executors: Record<TaskKind, TaskDispatchFn>;

  constructor(
    _clawDir: string,
    private readonly fs: FileSystem,
    private readonly options: AsyncTaskSystemOptions,
  ) {
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_TASKS;
    this.auditWriter = options.auditWriter;
    this.parentStreamLog = options.parentStreamLog;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.execution = options.execution;
    this.executionInputStore = createExecutionInputStore(fs, {
      hasActiveExecution: taskId => this.executingTasks.has(taskId),
    });
    const deliverySink = options.deliverySink ?? createStandardDeliverySink({ writeInboxAsync: options.writeInboxAsync });
    this.deliverySink = {
      deliver: async (task, envelope, runtime) => {
        // Legacy delivery surface retained only for pre-v2 history/tests. New
        // tasks commit through completionOwner and never reach this sink.
        try {
          return await deliverySink.deliver(task, envelope, runtime);
        } catch (error) {
          this._recordFailure('result_delivery', error, String(task.id));
          throw error;
        }
      },
    };
    let ownerRef: InternalTaskCompletionOwner | undefined;
    const deliveryDriver = createDeliveryDriver({
      fs,
      auditWriter: options.auditWriter,
      ...(options.writeInboxAsync !== undefined ? { writeInboxAsync: options.writeInboxAsync } : {}),
      retryPendingCompletions: async () => {
        if (ownerRef !== undefined) await ownerRef.retryPendingCompletions();
      },
    });
    const completionOwner = createTaskCompletionOwner({
      fs,
      auditWriter: options.auditWriter,
      deliveryDriver,
      mutationQueue: this.mutationQueue,
    });
    ownerRef = completionOwner;
    this.deliveryDriver = deliveryDriver;
    this.completionOwner = completionOwner;
    this.cancellationDriver = createCancellationDriver({
      fs,
      execution: this.execution,
      auditWriter: options.auditWriter,
      mutationQueue: this.mutationQueue,
      completion: { commit: (t, r, o) => completionOwner.complete(t, r, o) },
      processing: completionOwner,
      inspectCompletion: taskId => completionOwner.inspect(taskId),
      postProcessors: this.postProcessors,
      deliverySink: this.deliverySink,
      ...(options.selfInbox !== undefined ? { selfInbox: options.selfInbox } : {}),
      onWaitScheduled: (fact) => {
        this._scheduleWaitDeadlineCheck(fact.expiresAt);
        this.options.onWaitScheduled?.(fact);
      },
      hold: (taskId, operation) => this._runHeldWork(
        'cancellation', taskId, () => operation(), { allowWhenStopping: true },
      ),
    });
    this.selfInbox = options.selfInbox;
    this.registry = options.registry;
    this.fsFactory = options.fsFactory;
    this.shortIdIndex = options.shortIdIndex;
    this.pendingQueueMax = options.pendingQueueMax ?? PENDING_QUEUE_MAX;
    this.sendResult = options.sendResult ?? sendResult;
    this.sendFallbackResult = options.sendFallbackResult ?? sendFallbackResult;
    this.sendToolResult = options.sendToolResult ?? sendToolResult;
    this.writeInboxAsync = options.writeInboxAsync;

    // Strategy table: dispatches task body by kind. Adding a new kind
    // requires extending union + registering one entry — _startTask itself
    // does not change. (phase 16 Step B / audit finding H2)
    this.executors = {
      tool: async (task, signal) => {
        if (task.kind !== 'tool') return;
        const tool = this.registry.getAll().find(t => t.name === task.toolName);
        if (!tool) {
          await completionOwner.complete(task, startFailureResult(`Tool "${task.toolName}" not found in registry`),
            { terminal: 'failed', disposition: 'execution_failed', delivery: task.deliveryMode ?? 'inbox' });
          return;
        }
        const reconstructedCtx = this.buildToolTaskExecContext(task, signal);
        const callback = () => tool.execute(task.args, reconstructedCtx);
        await executeToolTask(task, callback, signal, {
          fs: this.fs,
          auditWriter: this.auditWriter,
          retryBaseDelayMs: this.retryBaseDelayMs,
          moveTaskToDone: (id: TaskId) => this.moveTaskToDone(id),
          moveTaskToFailed: (id: TaskId) => this.moveTaskToFailed(id),
          sendToolResult: this.sendToolResult,
          sendFallbackResult: this.sendFallbackResult,
          writeInboxAsync: this.writeInboxAsync,
          unifiedCompletion: { commit: (t, r, o) => completionOwner.complete(t, r, o) },
        });
      },
      subagent: async (task, signal) => {
        if (task.kind === 'tool') return;
        // phase 1863 (AT-D5)：deps 收窄为最小执行/交付面 + ATS 自有生命周期面。
        await executeSubAgentTask(task, signal, {
          fs: this.fs,
          auditWriter: this.auditWriter,
          parentStreamLog: this.parentStreamLog,
          postProcessors: this.postProcessors,
          moveTaskToDone: (id: TaskId) => this.moveTaskToDone(id),
          moveTaskToFailed: (id: TaskId) => this.moveTaskToFailed(id),
          execution: this.execution,
          inputStore: this.executionInputStore,
          // Fixed at construction; the F2 consumer receives only write(), never
          // an authorization callback or a runtime-mutable messaging facility.
          selfInbox: this.options.selfInbox,
          sharedRecovery: this.options.sharedRecovery,
          onExecutionReference: ref => {
            const fullId = task.id as FullTaskId;
            const state = this.executingTasks.get(fullId);
            if (state) state.execution = ref;
            // The reference may arrive after requestShutdown took its snapshot.
            // Register and stop that late reference without waiting for watcher.close.
            if (this._shuttingDown || signal.aborted) this._requestExecutionStop(fullId, ref);
          },
          deliverySink: this.deliverySink,
          unifiedCompletion: { commit: (t, r, o) => completionOwner.complete(t, r, o) },
          processing: completionOwner,
          // Phase 1933 Step F：等待事实落盘后的进程内通知钩子（装配注入探针调度）
          // Phase 1934 Step D：ATS 同时安排本任务 expiresAt 到期检查（探针时间归 owner）
          onWaitScheduled: (fact) => {
            this._scheduleWaitDeadlineCheck(fact.expiresAt);
            this.options.onWaitScheduled?.(fact);
          },
        });
      },
    };
  }

  private get shortIdIndexAuditWriter() {
    return {
      write: (event: string, payload: Record<string, unknown>) => {
        const cols = Object.entries(payload).map(([key, value]) => {
          const str = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
            ? String(value)
            : JSON.stringify(value);
          return `${key}=${str}`;
        });
        this.auditWriter?.write(event, ...cols);
      },
    };
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initialization) return this.initialization;
    const tracked = this._runHeldWork('initialize', 'initialize', () => this._initializeHeld());
    const attempt = tracked.catch(async (error: unknown) => {
      let failure = error;
      try {
        await this._cleanupFailedInitialization();
      } catch (cleanupError) {
        failure = new AggregateError([error, cleanupError], 'AsyncTaskSystem initialization and cleanup failed', { cause: error });
      }
      // A rejected attempt must not poison an explicit retry after the storage
      // fault is repaired. All concurrent callers share this same cleanup first.
      if (this.initialization === attempt) this.initialization = undefined;
      throw failure;
    });
    this.initialization = attempt;
    return attempt;
  }

  private async _cleanupFailedInitialization(): Promise<void> {
    const errors: unknown[] = [];
    const watcher = this.pendingWatcherHandle;
    this.pendingWatcherHandle = undefined;
    if (watcher) {
      try { await watcher.close(); } catch (error) { // silent: retained in the aggregate cleanup failure.
        errors.push(error);
      }
    }
    if (this._waitDeadlineTimer) {
      this._waitDeadlineTimer.cancel();
      this._waitDeadlineTimer = undefined;
      this._waitDeadlineAt = undefined;
    }
    if (this.deliveryInitializationStarted) {
      try { this.deliveryDriver.requestStop(); } catch (error) { // silent: retained in the aggregate cleanup failure.
        errors.push(error);
      }
    }
    if (this.cancellationInitializationStarted) {
      try { this.cancellationDriver.requestStop(); } catch (error) { // silent: retained in the aggregate cleanup failure.
        errors.push(error);
      }
    }
    try { await this.deliveryDriver.whenIdle(); } catch (error) { // silent: retained in the aggregate cleanup failure.
      errors.push(error);
    }
    try { await this.cancellationDriver.whenIdle(); } catch (error) { // silent: retained in the aggregate cleanup failure.
      errors.push(error);
    }
    if (!this._shuttingDown) {
      if (this.deliveryInitializationStarted) {
        try { this.deliveryDriver.resetAfterFailedInitialize(); } catch (error) { // silent: retained in the aggregate cleanup failure.
          errors.push(error);
        }
      }
      if (this.cancellationInitializationStarted) {
        try { this.cancellationDriver.resetAfterFailedInitialize(); } catch (error) { // silent: retained in the aggregate cleanup failure.
          errors.push(error);
        }
      }
    }
    this.deliveryInitializationStarted = false;
    this.cancellationInitializationStarted = false;
    if (errors.length > 0) throw new AggregateError(errors, 'AsyncTaskSystem initialization cleanup failed');
  }

  private _assertInitializationContinues(): void {
    if (this._shuttingDown) throw this._stoppingError('initialize');
  }

  private async _initializeHeld(): Promise<void> {
    // Phase 2296 Step B: establish the root queue protocol before touching any
    // queue directory or recovering a task. Absence is protocol 1; a marker
    // newer than this build is refused with zero task/execution side effects.
    await assertQueueProtocol(this.fs, QUEUE_PROTOCOL_SUPPORTED_VERSION);
    // R1 activation order: establish and confirm v3 before any new recovery
    // record or execution side effect. Activation failure is fail-closed.
    try {
      await activateQueueProtocol(this.fs, 3);
    } catch (error) {
      try {
        emitRecoveryFailed(this.auditWriter, {
          taskId: 'queue-protocol',
          context: 'queue_protocol_v3_activation_failed',
          error: formatErr(error),
        });
      } catch (auditError) {
        throw new AggregateError([error, auditError], 'Queue protocol activation and audit failed', { cause: error });
      }
      throw error;
    }
    this._assertInitializationContinues();

    // Ensure task directories exist
    await this.fs.ensureDir(TASKS_QUEUES_PENDING_DIR);
    await this.fs.ensureDir(TASKS_QUEUES_RUNNING_DIR);
    await this.fs.ensureDir(TASKS_QUEUES_DONE_DIR);
    await this.fs.ensureDir(TASKS_QUEUES_FAILED_DIR);
    await this.fs.ensureDir(TASKS_QUEUES_RESULTS_DIR);

    // Phase 1947 Step B: sweep 崩溃残留的 claim staging（单 daemon 前提，init 时
    // 尚无并发 scheduler）；须在 recoverTasks 之前、只删 staging 前缀文件。
    await this._sweepPreparedClaimStaging();

    // Phase 849/854: load shortId ↔ fullId index from disk, rebuild if needed
    this.shortIdIndex.load(this.shortIdIndexAuditWriter);
    if (this.shortIdIndex.needsRebuild) {
      this.shortIdIndex.rebuildFromDisk(this.fs, this.shortIdIndexAuditWriter);
      this.shortIdIndex.save();
    }

    // Phase 868: migrate legacy files BEFORE recovery/dispatch so strict schema
    // validation can assume every task file has explicit `id` + `shortId`.
    await this._migrateLegacyTaskFiles();

    // Ordinary legacy declarations go only to the injected lower prepare capability.
    // Unknown owner payloads remain listed and paused; no Shadow callback is installed.
    await this._prepareOrdinaryLegacyInputs();

    // R1: import active v1 completions before execution recovery. Old terminal
    // directories are read-only history and are never converted here.
    await this._migrateActiveLegacyTasks();

    this._assertInitializationContinues();
    // R1: recover durable v2 completions/packets before the legacy execution
    // recovery. A saved completion is advanced to done/failed here, so recovery
    // never re-runs its callback/processor.
    await this.completionOwner.recoverCompletions();

    // Cold-start recovery: running tasks are moved back to pending by recoverTasks.
    // No in-memory pending queue is kept; pending state is derived from fs on demand.
    await recoverTasks({
      unifiedCompletion: { commit: (t, r, o) => this.completionOwner.complete(t, r, o) },
      mutationQueue: this.mutationQueue,
      lockedCompletion: { commit: (t, r, o) => this.completionOwner.completeLocked(t, r, o) },
      fs: this.fs,
      auditWriter: this.auditWriter,
      sendResult: this.sendResult,
      sendFallbackResult: this.sendFallbackResult,
      sendToolResult: this.sendToolResult,
      writeInboxAsync: this.writeInboxAsync,
      postProcessors: this.postProcessors,
      // Phase 1933 Step E：LLM 等待 gate 透传（装配期注入；缺席时等待任务保持 waiting）
      waitGate: this.options.waitGate,
      execution: this.execution,
      isExecutionInputPrepared: taskId => this.executionInputStore.hasPreparedInput(taskId),
      selfInbox: this.options.selfInbox,
      processing: this.completionOwner,
      deliverySink: this.deliverySink,
    });

    // Recovery requeues unprepared running legacy tasks without executing them.
    // Re-scan their moved bytes so ordinary tasks can commit before Shadow/Runtime
    // migration and before dispatch; unknown owner payloads remain pending.
    await this._prepareOrdinaryLegacyInputs();

    // phase 1863 (AT-D4)：成功路径后冻结装配依赖面（三 setter 继续调用即 throw）。
    this.configFrozen = true;

    // Phase 1934 Step D：startup 重建等待订阅——扫 running/ 残留等待事实，按最早
    // expiresAt 安排到期检查（LLM 探针时间归 orchestrator owner，不在此排）。
    await this.completionOwner.retryPendingCompletions().catch(error => {
      // silent: the owner retains all failed work; initialization starts its retry driver below.
      emitRecoveryFailed(this.auditWriter, { context: 'initial_completion_pending', error: formatErr(error) });
    });
    this._assertInitializationContinues();
    this.deliveryInitializationStarted = true;
    await this.deliveryDriver.initialize();
    this._assertInitializationContinues();
    await this._rescheduleWaitDeadlineFromDisk();
    this._assertInitializationContinues();
    // Step D: start automatic cancellation recovery after the startup scan.
    this.cancellationInitializationStarted = true;
    await this.cancellationDriver.initialize();
    this._assertInitializationContinues();
    this.initialized = true;

  }

  /**
   * R1/§4.5: active legacy tasks with a complete v1 envelope are converted to
   * v2 before any execution recovery. The migration writes the durable
   * conversion intent and replaces the same envelope path; it never deletes v1
   * first and never restores v1 after v2 is visible.
   */
  private async _migrateActiveLegacyTasks(): Promise<void> {
    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR]) {
      let entries;
      try {
        entries = await this.fs.list(dir, { includeDirs: false });
      } catch (error) {
        if (isFileNotFound(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.name.endsWith('.json')) continue;
        const taskPath = `${dir}/${entry.name}`;
        let task: SubAgentTask | ToolTask;
        try {
          const parsed: unknown = JSON.parse(await this.fs.read(taskPath));
          if (!validateTaskShape(parsed)) throw new Error('migration task shape mismatch');
          task = parsed as SubAgentTask | ToolTask;
          if (entry.name !== `${task.id}.json`) throw new Error('migration task path identity mismatch');
        } catch (error) {
          emitRecoveryFailed(this.auditWriter, { path: taskPath, context: 'migration_task_read', error: formatErr(error) });
          continue;
        }
        const taskId = String(task.id);
        const envelopePath = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`;
        if (!(await this.fs.exists(envelopePath))) continue;
        try {
        const result = await this.mutationQueue.run(taskId, () => migrateLegacyTaskToV2({ fs: this.fs }, { task }));
        this.auditWriter.write(
          TASK_AUDIT_EVENTS.DELIVERY_MIGRATED,
          `taskId=${taskId}`,
          `kind=${result.kind}`,
          ...(result.kind === 'migrated' ? [`backupDir=${result.backupDir}`] : []),
          ...(result.kind === 'not_migratable' ? [`reason=${result.reason}`] : []),
        );
        } catch (error) {
          emitRecoveryFailed(this.auditWriter, { taskId, context: 'completion_migration', error: formatErr(error) });
        }
      }
    }
  }

  private async _prepareOrdinaryLegacyInputs(): Promise<void> {
    if (!this.options.prepareLegacyInput) return;
    for (const item of await this.executionInputStore.listUnpreparedInputs()) {
      if (item.kind !== 'ordinary_legacy' || !item.sourcePath.startsWith(`${TASKS_QUEUES_PENDING_DIR}/`)) continue;
      try {
        const input = await this.options.prepareLegacyInput(item.declaration);
        await this.executionInputStore.commitPreparedInput({
          taskId: item.taskId,
          sourceHash: item.sourceHash,
          migrationSource: 'ordinary_legacy',
          input,
        });
      } catch (error) {
        const taskConflict = error instanceof ExecutionInputStoreError
          && (error.code === 'source_changed' || error.code === 'conflict' || error.code === 'active_execution');
        if (!(error instanceof TypeError) && !taskConflict) throw error;
        // Owner validation/conditional-commit failure blocks only this task. The
        // original failure remains observable; global scan/IO failures still throw.
        emitRecoveryFailed(this.auditWriter, {
          taskId: item.taskId,
          context: 'ordinary_legacy_input_prepare_failed',
          error: formatErr(error),
        });
      }
    }
  }

  /** Narrow owner-driven migration entry; ATS never calls Shadow itself. */
  async listUnpreparedInputs(): Promise<readonly UnpreparedExecutionInput[]> {
    return this.executionInputStore.listUnpreparedInputs();
  }

  async commitPreparedInput(request: CommitPreparedExecutionInput): Promise<PreparedExecutionInputRecord> {
    // Phase 2296 Step B: owner-driven migration writes are queue admissions too.
    await requireConfirmedQueueProtocol(this.fs);
    return this._runHeldWork(
      'commit_prepared_input',
      request.taskId,
      () => this.executionInputStore.commitPreparedInput(request),
      { commit: true },
    );
  }

  /**
   * One-time disk migration: scan all queue directories for legacy-format
   * task files (8-char filename or missing shortId field) and rewrite them
   * to the Phase 867+ format (UUID filename + id/shortId fields).
   *
   * Must run BEFORE recoverTasks() and _getPendingTasks() so that strict
   * schema validation passes.
   */
  private async _migrateLegacyTaskFiles(): Promise<void> {
    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR,
                       TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR]) {
      if (!await this.fs.exists(dir)) continue;
      const entries = await this.fs.list(dir, { includeDirs: false });
      for (const e of entries) {
        if (!e.name.endsWith('.json')) continue;
        const oldPath = `${dir}/${e.name}`;
        try {
          const raw = await this.fs.read(oldPath);
          const task = JSON.parse(raw) as Record<string, unknown>;

          // Determine fullId and shortId
          let fullId: FullTaskId;
          let shortId: ShortTaskId;

          const storedId = task.id as string | undefined;
          const storedShortId = task.shortId as string | undefined;
          const nameId = e.name.replace(/\.json$/, '');

          if (storedShortId && storedId && storedId.length === 36) {
            // Already Phase 867+ format — just register index, skip rewrite
            // phase 1863 (AT-D11)：持久化 shortId 宽容读（collision/invalid 由 add 面承接）
            fullId = makeFullTaskId(storedId);
            shortId = readShortTaskId(storedShortId) ?? adoptLegacyShortTaskId(storedShortId);
            try {
              this.shortIdIndex.add(shortId, fullId, this.shortIdIndexAuditWriter, 'migrateLegacyTaskFiles');
            } catch {
              // add() already emitted SHORT_ID_COLLISION with context — don't duplicate
              const isActive = dir === TASKS_QUEUES_PENDING_DIR || dir === TASKS_QUEUES_RUNNING_DIR;
              if (isActive) {
                throw new Error(`ShortId collision in ${dir}: ${shortId}`);
              }
              continue;
            }
            if (nameId.length !== 36) {
              // Rename to UUID filename
              const newPath = `${dir}/${fullId}.json`;
              await this.fs.move(oldPath, newPath);
            }
            continue;
          }

          if (storedId && storedId.length === 36) {
            // Pre-867 UUID task without shortId — derive and add
            fullId = makeFullTaskId(storedId);
            shortId = this.shortIdIndex.deriveShortId(fullId);
          } else if (storedId && storedId.length === 8) {
            // Legacy 8-char — preserve as shortId, generate fullId
            // phase 1863 (AT-D11)：磁盘历史值宽容（read 优先、非 hex 采纳）
            shortId = readShortTaskId(storedId) ?? adoptLegacyShortTaskId(storedId);
            const resolvedFullId = this.shortIdIndex.resolve(shortId);
            if (resolvedFullId) {
              fullId = resolvedFullId;
            } else {
              fullId = makeFullTaskId(newUuid());
              this.shortIdIndex.add(shortId, fullId, this.shortIdIndexAuditWriter, 'migrateLegacyTaskFiles');
            }
          } else {
            this.shortIdIndexAuditWriter.write(TASK_AUDIT_EVENTS.SHORT_ID_INDEX_LOAD_FAILED, {
              path: oldPath,
              storedId: String(storedId),
              error: `malformed task file: id is missing or has illegal length (${storedId ? storedId.length : 'undefined'})`,
              context: 'migrate_malformed',
            });
            const isActive = dir === TASKS_QUEUES_PENDING_DIR || dir === TASKS_QUEUES_RUNNING_DIR;
            if (isActive) {
              const err = new Error(`Malformed task file in ${dir}: id is missing or has illegal length (${storedId ? storedId.length : 'undefined'})`);
              (err as { isMalformed?: boolean }).isMalformed = true;
              throw err;
            }
            // terminal (done/failed) — audit + skip
            continue;
          }

          // Rewrite JSON with both fields
          task.id = fullId;
          task.shortId = shortId;
          await this.fs.writeAtomic(oldPath, JSON.stringify(task));

          // Rename to UUID filename
          const newPath = `${dir}/${fullId}.json`;
          if (oldPath !== newPath) {
            await this.fs.move(oldPath, newPath);
          }
        } catch (e) {
          if ((e as { isMalformed?: boolean }).isMalformed) {
            throw e; // already audited above
          }
          const isActive = dir === TASKS_QUEUES_PENDING_DIR || dir === TASKS_QUEUES_RUNNING_DIR;
          const context = isActive ? 'active' : 'terminal';
          this.shortIdIndexAuditWriter.write(TASK_AUDIT_EVENTS.SHORT_ID_INDEX_LOAD_FAILED, {
            path: oldPath,
            error: String(e),
            context: `migrate_${context}`,
          });
          if (isActive) throw e; // can't proceed with corrupted active task
          // terminal → skip
        }
      }
    }
    this.shortIdIndex.save();
  }

  /**
   * Start dispatching pending tasks.
   * The LLM service is injected via constructor; dispatch is ready once
   * initialize() has completed.
   */
  async startDispatch(): Promise<void> {
    this.assertInitialized();
    if (this._dispatchRunning) return;
    if (this._startPromise) return this._startPromise;

    const start = this._runHeldWork('start_dispatch', 'watcher_start', async slot => {
      try {
        if (!this.pendingWatcherHandle) {
          this.pendingWatcherHandle = createPendingWatcher({
            fs: this.fs,
            auditWriter: this.auditWriter,
            pendingDir: TASKS_QUEUES_PENDING_DIR,
            ingest: (filePath) => this._ingestPendingFile(filePath),
            createWatcher: this.options.createWatcher,
          });
        }
        const watcher = this.pendingWatcherHandle;
        await watcher.start();
        // watcher.start() may resume after requestShutdown(); never admit the
        // dispatch loop or executor from that continuation.
        if (this._shuttingDown) return;
        this._dispatchRunning = true;
        void this._runDispatchLoop().catch(() => {
          // silent: _runHeldWork retained the dispatch failure; this handler only consumes the rejection.
        });
        // 首次触发：扫 pending 目录中已有任务
        this._signalWork();
      } catch (e) {
        // Watcher start failed — preserve both the start error and any separate
        // cleanup failure, without allowing cleanup to mask the original throw.
        if (this.pendingWatcherHandle) {
          try {
            await this.pendingWatcherHandle.close();
          } catch (cleanupError) {
            // silent: watcher cleanup failure is retained in the held-work observation.
            this._recordFailure('watcher_start_cleanup', cleanupError, 'watcher_start', slot);
          }
          this.pendingWatcherHandle = undefined;
        }
        throw e;
      }
    });
    this._startPromise = start;
    try {
      await start;
    } finally {
      if (this._startPromise === start) this._startPromise = null;
    }
  }

  /**
   * Phase 1933 Step F：进程内唤醒入口（orchestrator 探针成功 → ready 信号驱动，
   * 装配层经 subscribeReady 接线；信号丢失不影响重启恢复——initialize→
   * recoverTasks 走同一处置协议）。返回本次唤醒（回 pending）的任务数。
   *
   * Phase 1934 Step D（F-13）：与启动恢复、deadline 定时器共用 wait-disposition
   * 处置协议（deadline 优先于 ready；缺 gate 保持等待但 deadline 仍可到期）。
   * 扫描只驱动等待任务：真实 executing（有内存句柄）/取消中/处置中的任务跳过；
   * 单任务失败 audit 留证后继续其余任务，整体不向调用方抛错（listener 场景）。
   */
  async resumeWaitingTasks(): Promise<number> {
    return this._runHeldWork('resume_waiting', 'resume_waiting', async () => {
      const resumed = await this._scanWaitingTasks();
      if (resumed > 0 && !this._shuttingDown) this._signalWork();
      return resumed;
    });
  }

  /**
   * Phase 1934 Step D：等待任务扫描（ready 信号与 deadline 定时器共用）。
   * 每个 waiting 文件独立处理，返回回 pending 的任务数。
   */
  private async _scanWaitingTasks(): Promise<number> {
    let entries: Awaited<ReturnType<FileSystem['list']>>;
    try {
      entries = await this.fs.list(TASKS_QUEUES_RUNNING_DIR, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return 0;
      emitRecoveryFailed(this.auditWriter, {
        context: 'llm_wait_wakeup_list_running_failed',
        error: formatErr(err),
      });
      return 0;
    }
    let resumed = 0;
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      try {
        resumed += await this._disposeWaitingTask(entry.path);
      } catch (err) {
        // 单任务失败不扩散：audit 留证后继续其余 waiting 文件。
        emitRecoveryFailed(this.auditWriter, {
          path: entry.path,
          context: 'llm_wait_wakeup_task_failed',
          error: formatErr(err),
        });
      }
    }
    return resumed;
  }

  /**
   * Phase 1934 Step D：单个 running 任务的等待处置（返回 1 = 已回 pending）。
   * 与启动恢复共用 applyWaitDisposition；串行化由 _waitDispositionInFlight +
   * cancellingIds 保证（取消竞争不复活）；commit 前 mayProceed 检查保证
   * shutdown 后不入 pending。
   */
  private async _disposeWaitingTask(runningPath: string): Promise<number> {
    const content = await this.fs.read(runningPath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      // 损坏任务文件：audit 留证、不动（处置归重启恢复的 corrupt 分支，不越权 backup）。
      emitRecoveryFailed(this.auditWriter, {
        path: runningPath,
        context: 'llm_wait_wakeup_task_corrupt',
        error: 'invalid_json',
      });
      return 0;
    }
    if (!validateTaskShape(parsed)) {
      emitRecoveryFailed(this.auditWriter, {
        path: runningPath,
        context: 'llm_wait_wakeup_task_corrupt',
        error: 'shape_mismatch',
      });
      return 0;
    }
    const task = parsed;
    if (task.kind === 'tool') return 0;  // 等待事实只有 subagent 任务产生
    const fullId = task.id as FullTaskId;
    // ready/deadline 只驱动等待任务：真实 executing（有内存句柄）/取消中/处置中 → 跳过
    if (this.executingTasks.has(fullId)) return 0;
    if (this.cancellingIds.has(fullId)) return 0;
    if (this._waitDispositionInFlight.has(fullId)) return 0;
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const load = await loadLLMWait(this.fs, resultDir);
    if (load === undefined) return 0;  // 无等待事实：不受影响
    if (load.kind === 'corrupt') {
      // 损坏事实不猜：audit 留证、不动不删（与重启恢复 corrupt 分支语义一致）。
      emitRecoveryFailed(this.auditWriter, {
        taskId: task.id,
        context: 'llm_wait_wakeup_fact_corrupt',
        error: load.detail,
      });
      return 0;
    }
    this._waitDispositionInFlight.add(fullId);
    try {
      const outcome = await this.mutationQueue.run(fullId, async () => {
        if (await hasCompletionArtifact(this.fs, fullId) || await readCancelIntent(this.fs, fullId)) return { kind: 'deferred' as const };
        return applyWaitDisposition(
        {
          unifiedCompletion: { commit: (t, r, o) => this.completionOwner.completeLocked(t, r, o) },
          fs: this.fs,
          auditWriter: this.auditWriter,
          sendFallbackResult: this.sendFallbackResult,
          writeInboxAsync: this.writeInboxAsync,
        },
        {
          filePath: runningPath,
          task,
          fact: load.fact,
          gate: this.options.waitGate,
          // shutdown 后不入 pending / 取消竞争不复活：commit 前最后检查
          mayProceed: () => !this._shuttingDown && !this.cancellingIds.has(fullId),
        },
      );
      });
      return outcome.kind === 'resumed' ? 1 : 0;
    } finally {
      this._waitDispositionInFlight.delete(fullId);
    }
  }

  // ─── Phase 1934 Step D：deadline 到期检查（只按本任务 expiresAt 安排） ──────

  /**
   * 安排到期检查定时器（取最早 expiresAt；新事实更早则重排）。
   * LLM 探针时间归 orchestrator owner（Step C），ATS 只安排本任务 expiresAt。
   */
  private _scheduleWaitDeadlineCheck(expiresAt: number): void {
    if (this._shuttingDown) return;
    if (this._waitDeadlineTimer && this._waitDeadlineAt !== undefined && this._waitDeadlineAt <= expiresAt) {
      return;  // 已有更早（或同时刻）的检查安排
    }
    if (this._waitDeadlineTimer) this._waitDeadlineTimer.cancel();
    this._waitDeadlineAt = expiresAt;
    const timer = systemClock.scheduleAfter(Math.max(0, expiresAt - Date.now()), () => {
      void this._runHeldWork('wait_deadline', 'wait_deadline', () => this._onWaitDeadline()).catch(() => {
        // silent: the held-work boundary retained the deadline failure for shutdown observation.
      });
    }, { keepAlive: false });
    this._waitDeadlineTimer = timer;
  }

  /** 到期检查触发：走同一扫描处置（deadline 优先于 ready），完成后重排下一次。 */
  private async _onWaitDeadline(): Promise<void> {
    this._waitDeadlineTimer = undefined;
    this._waitDeadlineAt = undefined;
    if (this._shuttingDown) return;
    try {
      const resumed = await this._scanWaitingTasks();
      if (resumed > 0) this._signalWork();
    } catch (err) {
      emitRecoveryFailed(this.auditWriter, {
        context: 'llm_wait_deadline_scan_failed',
        error: formatErr(err),
      });
    }
    await this._rescheduleWaitDeadlineFromDisk();
  }

  /**
   * startup 重建等待订阅 / 到期检查后重排：扫 running/ 的等待事实取最早
   * expiresAt 安排下一次检查。单条失败 audit 留证不阻塞整体重排。
   */
  private async _rescheduleWaitDeadlineFromDisk(): Promise<void> {
    if (this._shuttingDown) return;
    let entries: Awaited<ReturnType<FileSystem['list']>>;
    try {
      entries = await this.fs.list(TASKS_QUEUES_RUNNING_DIR, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return;
      emitRecoveryFailed(this.auditWriter, {
        context: 'llm_wait_deadline_reschedule_failed',
        error: formatErr(err),
      });
      return;
    }
    let earliest: number | undefined;
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      try {
        const raw = await this.fs.read(entry.path);
        const parsed: unknown = JSON.parse(raw);
        if (!validateTaskShape(parsed)) continue;
        if (parsed.kind === 'tool') continue;
        const load = await loadLLMWait(this.fs, `${TASKS_QUEUES_RESULTS_DIR}/${parsed.id}`);
        if (load?.kind === 'ok' && (earliest === undefined || load.fact.expiresAt < earliest)) {
          earliest = load.fact.expiresAt;
        }
      } catch (err) {
        emitRecoveryFailed(this.auditWriter, {
          path: entry.path,
          context: 'llm_wait_deadline_reschedule_entry_failed',
          error: formatErr(err),
        });
      }
    }
    if (earliest !== undefined) this._scheduleWaitDeadlineCheck(earliest);
  }

  /**
   * Schedule a new subagent task
   * Returns taskId immediately, task enters pending queue and will be dispatched
   */
  async scheduleSubAgent(taskData: Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>): Promise<ShortTaskId> {
    return this.schedule('subagent', taskData);
  }

  /**
   * Semantic scheduling API (phase 1332 N2).
   * Replaces cross-L4 writePendingSubagentTaskFile leak.
   */
  async schedule(
    taskKind: 'subagent',
    payload: Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>,
  ): Promise<ShortTaskId> {
    this.assertInitialized();
    return this._runHeldWork('schedule', 'schedule', slot => this._scheduleHeld(taskKind, payload, slot));
  }

  private async _scheduleHeld(
    taskKind: 'subagent',
    payload: Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>,
    slot: HeldWork,
  ): Promise<ShortTaskId> {
    // Phase 2296 Step B: no new task may be published before protocol admission.
    await requireConfirmedQueueProtocol(this.fs);
    // New writers must persist a complete owner-prepared declaration. The legacy
    // preparer below is exclusively for already-registered disk migration.
    const effectivePayload = payload;
    if (payload.executionInput === undefined) {
      throw new Error('new subagent schedule requires prepared executionInput; legacy preparation is migration-only');
    }
    // Preparation may finish after shutdown. Only a call that synchronously gets
    // this permit before the first persistent mutation may publish its task.
    this._permitCommit(slot);

    // Phase 849: dual-key task IDs. fullId for persistence, shortId for agents/CLI.
    let fullId: FullTaskId;
    let shortId: ShortTaskId;
    do {
      fullId = makeFullTaskId(newUuid());
      shortId = this.shortIdIndex.deriveShortId(fullId);
    } while (this.shortIdIndex.has(shortId));

    const task = {
      ...effectivePayload,
      id: fullId,
      shortId: shortId,
      createdAt: new Date().toISOString(),
      // R1: new production tasks are born on the v2 completion protocol and
      // deliver through the inbox, never through the legacy sender.
      completionProtocol: 2,
      deliveryMode: 'inbox',
    } as SubAgentTask;

    await this._persistSubagentTask(task, taskKind, 'schedule_subagent');
    // This owner already knows the durable admission; native watch delivery is
    // only needed for external writes, never as the sole trigger for our own.
    if (!this._shuttingDown) await this._enqueueAndDispatch(task);
    return shortId;
  }

  /**
   * Phase 1206 Step A: prepared identity submission.
   * Idempotent: same id + same payload returns existing task without rewrite.
   * Fail-closed: same id + different payload, corrupt task, or duplicate
   * lifecycle files throws.
   *
   * Phase 1902 Step D: pending 首次提交用 writeExclusive (O_EXCL) 裁决。
   *
   * Phase 1904 Step D（RACE-ATS-LIFECYCLE-CLAIM 治理）：路径级 O_EXCL 在
   * winner task 被 dispatcher move 腾空后失效，身份裁决迁到不随 lifecycle
   * move 的稳定 claim（tasks/queues/claims/<fullId>.json，O_EXCL 创建）。
   *
   * 提交协议与崩溃矩阵（claim 先行、task 后发布；Phase 1947 Step B 起 claim
   * 经唯一 staging + linkExclusiveSync 原子发布，不再出现半写/空 claim）：
   * - crash before claim：无事实；下次 schedulePrepared 重新裁决。
   * - crash before link（staging 写入中途）：claim 路径不存在；staging 残留
   *   由 initialize() sweep 清理；下次 schedule 重新裁决。
   * - crash after link：claim 完整可见；staging 残留由 sweep 清理。
   * - crash after claim, before task：claim 为唯一身份事实；hash 相同的重试
   *   以 claim 身份 + 本调用 payload 完成 winner 的提交（writeExclusive 仲裁，
   *   至多一个 task artifact、一条 scheduled 事实）。
   * - crash after task：task+claim 一致；重试 replay，不产生第二事实。
   * - 旧数据（无 claim 的 task file）：首次 replay 时一次性 O_EXCL 补建
   *   claim（PREPARED_TASK_CLAIM_BACKFILLED）；冲突保留证据并 fail-closed。
   * - legacy/外部损坏的半写 claim（非新发布协议产物）：读取侧有限重读后仍
   *   不可解析 → fail-closed 保留证据，绝不覆盖。
   */
  async schedulePrepared(
    taskKind: 'subagent',
    prepared: PreparedSubagentSchedule,
  ): Promise<PreparedScheduleResult> {
    this.assertInitialized();
    const result = await this._runHeldWork(
      'schedule_prepared',
      prepared.id,
      () => this._schedulePreparedHeld(taskKind, prepared),
      { commit: true },
    );
    // A prepared task may be written with O_EXCL, which the watcher bridge does
    // not see as an ordinary atomic-write event. Nudge the dispatch loop so a
    // newly persisted task cannot wait for an unrelated filesystem event.
    if (!this._shuttingDown) this._signalWork();
    return result;
  }

  private async _schedulePreparedHeld(
    taskKind: 'subagent',
    prepared: PreparedSubagentSchedule,
  ): Promise<PreparedScheduleResult> {
    // Phase 2296 Step B: prepared scheduling (including replay) is an admission
    // action; refuse an unsupported queue before reading/writing identity state.
    await requireConfirmedQueueProtocol(this.fs);
    const fullId = prepared.id;
    const shortId = deriveShortIdFromTaskId(fullId);

    // Build canonical task first so we can validate shape before touching disk.
    const task = {
      ...prepared.payload,
      id: fullId,
      shortId,
      createdAt: prepared.createdAt,
      completionProtocol: 2,
      deliveryMode: 'inbox',
    } as SubAgentTask;

    assertTaskShapeOnSave(task, this.auditWriter, 'schedule_prepared');

    const expectedHash = hashTaskPayload(stripProtocolMetadataFields(prepared.payload));
    const lifecycleDirs = [
      TASKS_QUEUES_PENDING_DIR,
      TASKS_QUEUES_RUNNING_DIR,
      TASKS_QUEUES_DONE_DIR,
      TASKS_QUEUES_FAILED_DIR,
    ] as const;

    const replay = await this._resolvePreparedIdentity(fullId, shortId, expectedHash, lifecycleDirs, false);
    if (replay) {
      // replay 路径也核对/补建稳定 claim（旧 task 的一次性迁移点）。
      await this._reconcilePreparedClaim(prepared, shortId, expectedHash);
      return replay;
    }

    // No existing task — 稳定 claim 是身份的唯一原子创建点；lifecycle 目录
    // 腾空的 pending 路径不再充当裁决。
    const claimOutcome = await this._tryCreatePreparedClaim(prepared, shortId, expectedHash);
    if (claimOutcome === 'created') {
      try {
        await this._persistSubagentTask(task, taskKind, 'schedule_prepared', { exclusiveCreate: true });
      } catch (err) {
        if (!isAlreadyExists(err)) throw err;
        const racedReplay = await this._resolvePreparedIdentity(fullId, shortId, expectedHash, lifecycleDirs, true);
        if (racedReplay === null) {
          // mustExist=true 时 helper 不会返回 null（超出重读预算已 throw）；防御性 guard。
          throw new Error(`Prepared task identity indeterminate for ${fullId}: exclusive create conflicted but no task file is readable`);
        }
        return racedReplay;
      }
      return { taskId: fullId, disposition: 'created' };
    }

    // claim 已存在 —— winner 身份已 durable，按 canonical payload hash 比较。
    const winnerClaim = claimOutcome;
    if (winnerClaim.payloadHash !== expectedHash) {
      emitPreparedTaskIdentityConflict(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        lifecycleDir: TASKS_QUEUES_CLAIMS_DIR,
        reason: 'payload hash mismatch (stable claim)',
      });
      throw new Error(`Prepared task identity conflict for ${fullId}: payload hash mismatch`);
    }

    // claim 已证明身份被占用，但 task file 可能 legitimately 缺失（崩溃窗口）——
    // 用 mustExist=false：找不到不抛 indeterminate，交由下面的重建路径以
    // writeExclusive 仲裁（同 claim 身份 + 同 payload hash，内容一致）。
    const resolved = await this._resolvePreparedIdentity(fullId, winnerClaim.shortId, expectedHash, lifecycleDirs, false);
    if (resolved) return resolved;

    // 崩溃窗口：claim 已提交、task 从未发布 —— 以 claim 身份 + 本调用
    // payload（hash 相同）完成 winner 的提交；writeExclusive 保证至多一个
    // artifact，EEXIST 时重读 winner。
    const rebuildTask = {
      ...prepared.payload,
      id: fullId,
      shortId: winnerClaim.shortId,
      createdAt: winnerClaim.createdAt,
    } as SubAgentTask;
    try {
      await this._persistSubagentTask(rebuildTask, taskKind, 'schedule_prepared', { exclusiveCreate: true });
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      const racedReplay = await this._resolvePreparedIdentity(fullId, winnerClaim.shortId, expectedHash, lifecycleDirs, true);
      if (racedReplay === null) {
        throw new Error(`Prepared task identity indeterminate for ${fullId}: exclusive create conflicted but no task file is readable`);
      }
      return racedReplay;
    }
    return { taskId: fullId, disposition: 'created' };
  }

  private _preparedClaimPath(fullId: FullTaskId): string {
    return `${TASKS_QUEUES_CLAIMS_DIR}/${fullId}.json`;
  }

  /**
   * Phase 1904 Step D: 读取稳定 claim。Phase 1947 Step B 起 claim 经 staging
   * + linkExclusiveSync 原子发布，路径可见即内容完整，半写窗口不再由生产
   * 路径产生；有限重读保留为 legacy/外部损坏 claim 的首读不完整防御——
   * 解析失败有限重读；schema 不符 / 超预算 = corrupt。
   */
  private async _readPreparedClaimStable(fullId: FullTaskId): Promise<PreparedClaimReadResult> {
    const claimPath = this._preparedClaimPath(fullId);
    for (let attempt = 0; attempt < PREPARED_IDENTITY_SCAN_ATTEMPTS; attempt++) {
      let raw: string;
      try {
        raw = await this.fs.read(claimPath);
      } catch (e) {
        if (isFileNotFound(e)) return { kind: 'absent' };
        throw e;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue; // 半写窗口 —— 重读
      }
      if (parsed === null || typeof parsed !== 'object') {
        return { kind: 'corrupt', reason: 'not_an_object' };
      }
      const r = parsed as Record<string, unknown>;
      if (r.schema_version !== 1) {
        return { kind: 'corrupt', reason: 'unsupported_version' };
      }
      if (
        typeof r.id !== 'string' ||
        typeof r.shortId !== 'string' ||
        typeof r.payloadHash !== 'string' ||
        typeof r.createdAt !== 'string'
      ) {
        return { kind: 'corrupt', reason: 'missing_required_fields' };
      }
      // Phase 1908 Step D: 路径 key 与内容 identity 绑定 —— claim.id 必须等于
      // 请求 fullId，claim.shortId 必须是其 canonical short id
      //（RACE-ATS-CLAIM-PATH-IDENTITY）。
      if (r.id !== fullId) {
        return { kind: 'corrupt', reason: 'path_identity_mismatch' };
      }
      if (r.shortId !== deriveShortIdFromTaskId(fullId)) {
        return { kind: 'corrupt', reason: 'short_id_mismatch' };
      }
      return {
        kind: 'ok',
        claim: {
          schema_version: 1,
          id: adoptLegacyFullTaskId(r.id),
          shortId: adoptLegacyShortTaskId(r.shortId),
          payloadHash: r.payloadHash,
          createdAt: r.createdAt,
        },
      };
    }
    return { kind: 'corrupt', reason: 'invalid_json' };
  }

  /**
   * Phase 1947 Step B：staging 路径（唯一 UUID token，并发 contender 不共享
   * staging 内容；与 claim 同目录 ⇒ 同文件系统，hard link 前提满足）。
   * staging 不承载身份语义——claim 路径是唯一权威入口。
   */
  private _preparedClaimStagingPath(): string {
    return `${TASKS_QUEUES_CLAIMS_DIR}/${PREPARED_CLAIM_STAGING_PREFIX}${newUuid()}`;
  }

  /**
   * Phase 1904 Step D / Phase 1947 Step B: 原子发布稳定 claim。
   * 完整内容 + 文件 fsync 先落在唯一 staging 路径（此时 claim 路径不可见），
   * 再以 linkExclusiveSync 原子 no-replace 提交——claim 路径首次可见即内容完整，
   * loser 要么看到完整 claim、要么看不到路径（不再有空/半写窗口）。
   * 返回 'created' 或 winner claim；EEXIST 后读不到有效 claim（损坏/消失）→
   * fail-closed indeterminate。staging 在 finally 清理（成功/EEXIST/异常同路径）；
   * 崩溃残留由 initialize() 的 sweep 兜底。
   */
  private async _tryCreatePreparedClaim(
    prepared: PreparedSubagentSchedule,
    shortId: ShortTaskId,
    expectedHash: string,
  ): Promise<'created' | PreparedTaskIdentityClaim> {
    const fullId = prepared.id;
    const claim: PreparedTaskIdentityClaim = {
      schema_version: 1,
      id: fullId,
      shortId,
      payloadHash: expectedHash,
      createdAt: prepared.createdAt,
    };
    const claimPath = this._preparedClaimPath(fullId);
    const stagingPath = this._preparedClaimStagingPath();
    try {
      // staging 的 writeExclusive EEXIST（UUID 碰撞）按异常上抛；概率可忽略。
      await this.fs.writeExclusive(stagingPath, JSON.stringify(claim, null, 2));
      try {
        // 原子 no-replace 提交：link 成功后 staging 与 claim 同 inode，
        // finally 删除 staging 不影响 claim。
        this.fs.linkExclusiveSync(stagingPath, claimPath);
        return 'created';
      } catch (err) {
        if (!isAlreadyExists(err)) throw err;
        // EEXIST：winner 已提交完整 claim；落到下方读取
      }
    } finally {
      await this._deleteClaimStaging(stagingPath);
    }

    const read = await this._readPreparedClaimStable(fullId);
    if (read.kind !== 'ok') {
      const detail = read.kind === 'corrupt' ? `is corrupt (${read.reason})` : 'vanished after exclusive conflict';
      emitPreparedTaskIdentityConflict(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        lifecycleDir: TASKS_QUEUES_CLAIMS_DIR,
        reason: `stable claim ${detail}`,
      });
      throw new Error(`Prepared task identity indeterminate for ${fullId}: exclusive create conflicted but claim ${detail}`);
    }
    return read.claim;
  }

  /**
   * Phase 1947 Step B：清理本次 staging（成功/EEXIST/异常路径共用）。
   * 清理失败不阻断 schedule（claim 提交语义已完成），但必须 audit 可观察；
   * 崩溃残留由启动 sweep 兜底。
   */
  private async _deleteClaimStaging(stagingPath: string): Promise<void> {
    try {
      await this.fs.delete(stagingPath);
    } catch (err) {
      if (isFileNotFound(err)) return;
      this.auditWriter.write(
        TASK_AUDIT_EVENTS.PREPARED_CLAIM_STAGING_CLEANUP_FAILED,
        'stage=post_publish',
        `file=${hostPath.basename(stagingPath)}`,
        `reason=${formatErr(err)}`,
      );
    }
  }

  /**
   * Phase 1947 Step B：启动 sweep 清理崩溃残留的 staging 文件。
   * 前提：per-claw 单 daemon（generation 协议），init 时尚无并发 scheduler。
   * 只删 PREPARED_CLAIM_STAGING_PREFIX 前缀文件，绝不动 `<fullId>.json` claim。
   */
  private async _sweepPreparedClaimStaging(): Promise<void> {
    if (!(await this.fs.exists(TASKS_QUEUES_CLAIMS_DIR))) return;
    let entries;
    try {
      entries = await this.fs.list(TASKS_QUEUES_CLAIMS_DIR, { includeDirs: false });
    } catch (err) {
      this.auditWriter.write(
        TASK_AUDIT_EVENTS.PREPARED_CLAIM_STAGING_CLEANUP_FAILED,
        'stage=startup_sweep',
        'file=',
        `reason=list:${formatErr(err)}`,
      );
      return;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(PREPARED_CLAIM_STAGING_PREFIX)) continue;
      try {
        await this.fs.delete(`${TASKS_QUEUES_CLAIMS_DIR}/${entry.name}`);
      } catch (err) {
        if (isFileNotFound(err)) continue;
        this.auditWriter.write(
          TASK_AUDIT_EVENTS.PREPARED_CLAIM_STAGING_CLEANUP_FAILED,
          'stage=startup_sweep',
          `file=${entry.name}`,
          `reason=${formatErr(err)}`,
        );
      }
    }
  }

  /**
   * Phase 1904 Step D: replay 路径的 claim↔task 一致性核对与旧数据一次性迁移。
   * claim 缺失时以 task 身份 O_EXCL 补建（迁移只有一次）；claim 存在时必须与
   * 本调用 payload hash 一致，冲突/损坏保留证据并 fail-closed。
   */
  private async _reconcilePreparedClaim(
    prepared: PreparedSubagentSchedule,
    shortId: ShortTaskId,
    expectedHash: string,
  ): Promise<void> {
    const fullId = prepared.id;
    const read = await this._readPreparedClaimStable(fullId);
    if (read.kind === 'ok') {
      if (read.claim.payloadHash !== expectedHash) {
        emitPreparedTaskIdentityConflict(this.auditWriter, {
          fullTaskId: fullId,
          shortTaskId: shortId,
          lifecycleDir: TASKS_QUEUES_CLAIMS_DIR,
          reason: 'claim/task payload hash mismatch',
        });
        throw new Error(`Prepared task identity conflict for ${fullId}: claim/task payload hash mismatch`);
      }
      return;
    }
    if (read.kind === 'corrupt') {
      emitPreparedTaskIdentityConflict(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        lifecycleDir: TASKS_QUEUES_CLAIMS_DIR,
        reason: `stable claim is corrupt (${read.reason})`,
      });
      throw new Error(`Prepared task identity conflict for ${fullId}: stable claim is corrupt`);
    }

    // claim 缺失 = 旧 task file —— 一次性补建；并发补建 EEXIST 后重读比较。
    const outcome = await this._tryCreatePreparedClaim(prepared, shortId, expectedHash);
    if (outcome === 'created') {
      emitPreparedTaskClaimBackfilled(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
      });
      return;
    }
    if (outcome.payloadHash !== expectedHash) {
      emitPreparedTaskIdentityConflict(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        lifecycleDir: TASKS_QUEUES_CLAIMS_DIR,
        reason: 'claim/task payload hash mismatch',
      });
      throw new Error(`Prepared task identity conflict for ${fullId}: claim/task payload hash mismatch`);
    }
  }

  /**
   * Phase 1902 Step D: 跨 lifecycle 目录定位 `fullId` 的 durable task file，
   * 并按 canonical payload hash 校验。
   * - 恰好一个文件且 payload 相同 → replay confirmed（'existing'）；
   * - 恰好一个文件但不可读/损坏/schema 不符/payload 不同 → identity conflict throw；
   * - 多个文件 → duplicate lifecycle conflict throw；
   * - 零个文件 → `mustExist=false` 时返回 null（caller 可尝试 exclusive create）；
   *   `mustExist=true`（EEXIST 后重读）时有限重读吸收 dispatcher/recovery 的
   *   move 窗口，超出预算抛 typed indeterminate，绝不静默重建。
   */
  private async _resolvePreparedIdentity(
    fullId: FullTaskId,
    shortId: ShortTaskId,
    expectedHash: string,
    lifecycleDirs: readonly string[],
    mustExist: boolean,
  ): Promise<PreparedScheduleResult | null> {
    for (let attempt = 0; attempt < PREPARED_IDENTITY_SCAN_ATTEMPTS; attempt++) {
      const found: Array<{ dir: string; path: string }> = [];
      for (const dir of lifecycleDirs) {
        const filePath = `${dir}/${fullId}.json`;
        if (await this.fs.exists(filePath)) {
          found.push({ dir, path: filePath });
        }
      }

      if (found.length > 1) {
        const reason = `duplicate task files across ${found.map(f => f.dir).join(', ')}`;
        emitPreparedTaskIdentityConflict(this.auditWriter, {
          fullTaskId: fullId,
          shortTaskId: shortId,
          lifecycleDir: found.map(f => f.dir).join(';'),
          reason,
        });
        throw new Error(`Prepared task identity conflict for ${fullId}: ${reason}`);
      }

      if (found.length === 0) {
        if (!mustExist) return null;
        continue; // winner 在扫描窗口内被移动 —— 有限重读
      }

      const { dir, path: filePath } = found[0];
      let raw: string;
      try {
        raw = await this.fs.read(filePath);
      } catch (e) {
        if (isFileNotFound(e)) continue; // scan→read 之间被移动 —— 重读新位置
        emitPreparedTaskIdentityConflict(this.auditWriter, {
          fullTaskId: fullId,
          shortTaskId: shortId,
          lifecycleDir: dir,
          reason: `cannot read existing task file: ${formatErr(e)}`,
        });
        throw new Error(`Prepared task identity conflict for ${fullId}: cannot read existing file`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        emitPreparedTaskIdentityConflict(this.auditWriter, {
          fullTaskId: fullId,
          shortTaskId: shortId,
          lifecycleDir: dir,
          reason: `existing task file is not valid JSON: ${formatErr(e)}`,
        });
        throw new Error(`Prepared task identity conflict for ${fullId}: existing file is corrupt JSON`);
      }

      const validated = SubAgentTaskSchema.safeParse(parsed);
      if (!validated.success) {
        emitPreparedTaskIdentityConflict(this.auditWriter, {
          fullTaskId: fullId,
          shortTaskId: shortId,
          lifecycleDir: dir,
          reason: `existing task file schema mismatch: ${validated.error.message}`,
        });
        throw new Error(`Prepared task identity conflict for ${fullId}: existing file schema mismatch`);
      }

      const existingTask = validated.data as SubAgentTask;
      // Phase 1908 Step D: lifecycle 文件内容 identity 与路径绑定 —— 内容 id
      // 必须等于路径 fullId，shortId 必须是 canonical 派生；错配即 identity
      // conflict，payload hash 不能替代 identity 校验。
      if (existingTask.id !== fullId || existingTask.shortId !== shortId) {
        emitPreparedTaskIdentityConflict(this.auditWriter, {
          fullTaskId: fullId,
          shortTaskId: shortId,
          lifecycleDir: dir,
          reason: `task file identity mismatch: content id=${existingTask.id} shortId=${existingTask.shortId}`,
        });
        throw new Error(`Prepared task identity conflict for ${fullId}: task file identity mismatch`);
      }
      const existingPayload = stripTaskIdentityFields(existingTask);
      const existingHash = hashTaskPayload(existingPayload);
      if (existingHash !== expectedHash) {
        emitPreparedTaskIdentityConflict(this.auditWriter, {
          fullTaskId: fullId,
          shortTaskId: shortId,
          lifecycleDir: dir,
          reason: 'payload hash mismatch',
        });
        throw new Error(`Prepared task identity conflict for ${fullId}: payload hash mismatch`);
      }

      emitPreparedTaskReplayConfirmed(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        lifecycleDir: dir,
      });
      return { taskId: fullId, disposition: 'existing' };
    }

    // 超出重读预算：文件持续移动/消失，显式 indeterminate，绝不静默重建。
    emitPreparedTaskIdentityConflict(this.auditWriter, {
      fullTaskId: fullId,
      shortTaskId: shortId,
      lifecycleDir: lifecycleDirs.join(';'),
      reason: 'identity indeterminate: task file moved repeatedly during schedule',
    });
    throw new Error(`Prepared task identity indeterminate for ${fullId}: task file moved repeatedly during schedule`);
  }

  private async _persistSubagentTask(
    task: SubAgentTask,
    taskKind: 'subagent',
    source: SaveSource,
    opts?: { exclusiveCreate?: boolean },
  ): Promise<void> {
    const fullId = task.id as FullTaskId;
    const shortId = taskShortId(task);
    const taskPath = `${TASKS_QUEUES_PENDING_DIR}/${fullId}.json`;

    assertTaskShapeOnSave(task, this.auditWriter, source);

    if (opts?.exclusiveCreate) {
      // Phase 1902 Step D: prepared schedule 的 durable identity claim ——
      // O_EXCL 裁决唯一 winner；EEXIST 由 caller 重读 winner，绝不覆盖。
      await this.fs.writeExclusive(taskPath, JSON.stringify(task, null, 2));
    } else {
      await this.fs.writeAtomic(taskPath, JSON.stringify(task, null, 2));
    }

    // Only register index after successful file write to avoid dangling entries.
    // Phase 883: add() failure (collision) must propagate — the shortId is unusable.
    // Phase 885: if add() fails, move the orphaned pending file to failed so it
    // won't be silently executed by the watcher.
    try {
      this.shortIdIndex.add(shortId, fullId);
    } catch (e) {
      this.shortIdIndexAuditWriter.write(TASK_AUDIT_EVENTS.INVARIANT_VIOLATION, {
        site: 'schedule_add_collision',
        shortId,
        fullId,
        error: formatErr(e),
      });
      await this.fs.move(taskPath, `${TASKS_QUEUES_FAILED_DIR}/${fullId}.json`)
        .catch((moveErr) => {
          emitMoveFailed(this.auditWriter, {
            fullTaskId: fullId,
            shortTaskId: shortId,
            context: 'schedule_add_collision_move_to_failed',
            error: formatErr(moveErr),
          });
        });
      throw e;
    }

    let indexPersisted = true;
    try {
      this.shortIdIndex.save();
    } catch (e) {
      indexPersisted = false;
      // File is already written and may be picked up by watcher.
      // Don't delete it — rebuildFromDisk() will recover the index on next startup.
      // The caller must NOT retry; the task will execute from the pending file.
      this.shortIdIndexAuditWriter.write(TASK_AUDIT_EVENTS.SHORT_ID_INDEX_LOAD_FAILED, {
        path: taskPath,
        error: `schedule index save failed: ${String(e)}`,
        context: 'schedule_index_save',
      });
    }

    emitTaskScheduled(this.auditWriter, {
      fullTaskId: fullId,
      shortTaskId: shortId,
      kind: taskKind,
      parent: task.parentClawId,
      maxSteps: task.maxSteps,
      indexPersisted,
    });
  }



  /**
   * Resolve any TaskId (short or full) to the canonical FullTaskId.
   * Short IDs are looked up in the ShortIdIndex; FullTaskIds pass through.
   */
  private _resolveFullTaskId(taskId: TaskId): FullTaskId {
    if (taskId.length === 36) return taskId as FullTaskId;
    const resolved = this.shortIdIndex.resolve(taskId);
    if (resolved) return resolved;
    // Fallback: treat non-8-char / non-indexed IDs as legacy full IDs (test fixtures).
    return taskId as FullTaskId;
  }

  /**
   * Public resolver for tests / tooling to map a shortId to the persisted FullTaskId.
   */
  resolveFullTaskId(taskId: string): string {
    return this._resolveFullTaskId(taskId as TaskId);
  }

  /**
   * Dedup gate: check runtime execution handles + transient cancelling set.
   * The actual pending/running authoritative state lives on fs; this gate only
   * prevents duplicate ingestion/dispatch for ids already being processed in
   * memory. Concurrent ingestion of the same file is serialized by the dispatch
   * loop guard and fs.move atomicity.
   */
  private _isDuplicate(taskId: TaskId): boolean {
    const fullId = this._resolveFullTaskId(taskId);
    if (!fullId) return false;
    return this.executingTasks.has(fullId) || this.cancellingIds.has(fullId);
  }

  /**
   * Async load + parse a task file. Returns null if parsing fails or shape is invalid.
   * Backups corrupt files to prevent repeated ingestion attempts.
   */
  private async _loadTaskFromFile(filePath: string): Promise<SubAgentTask | ToolTask | null> {
    const content = await this.fs.read(filePath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (e) {
      await backupCorruptTask(this.fs, this.auditWriter, filePath, content, e);
      return null;
    }
    if (!validateTaskShape(parsed)) {
      await backupCorruptTask(this.fs, this.auditWriter, filePath, content, new Error('shape_mismatch'));
      return null;
    }
    return parsed;
  }

  /**
   * Phase 2302: a cancellation may claim "not executed" only when neither an
   * execution link nor a cancel target exists. Corrupt/unreadable evidence is
   * unknown, never absence.
   */
  private async _hasExecutionBinding(fullId: FullTaskId): Promise<boolean> {
    try {
      if (await readTaskExecutionLinkForQuery(this.fs, fullId) !== undefined) return true;
    } catch {
      return true;
    }
    const target = await readCancelTarget(this.fs, fullId);
    return target.kind !== 'absent';
  }

  /**
   * Derive pending task ids from the pending directory, excluding tasks that are
   * currently being cancelled. Returns canonical FullTaskIds.
   */
  private async _getPendingTaskIds(): Promise<Set<FullTaskId>> {
    let entries: Awaited<ReturnType<FileSystem['list']>>;
    try {
      entries = await this.fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
    } catch (err) {
      // Race: pending dir or an entry disappeared between list and stat (NodeFileSystem.list stats entries).
      if (isFileNotFound(err)) return new Set();
      throw err;
    }
    const ids = new Set<FullTaskId>();
    for (const e of entries) {
      if (!e.name.endsWith('.json')) continue;
      const nameId = e.name.slice(0, -5);
      let fullId: FullTaskId | undefined;
      if (nameId.length === 36) {
        fullId = makeFullTaskId(nameId);
      } else {
        fullId = this.shortIdIndex.resolve(nameId);
        if (!fullId) {
          // phase 1863 (AT-D11)：磁盘历史/legacy 非 UUID 名 —— 宽容采纳（原语义保持、不拒绝）。
          fullId = adoptLegacyFullTaskId(nameId);
        }
      }
      if (this.cancellingIds.has(fullId)) continue;
      ids.add(fullId);
    }
    return ids;
  }

  /**
   * Derive pending tasks from fs: list, parse, filter cancellingIds, sort by createdAt.
   */
  private async _getPendingTasks(): Promise<Array<SubAgentTask | ToolTask>> {
    const ids = await this._getPendingTaskIds();
    const tasks: Array<SubAgentTask | ToolTask> = [];
    for (const id of ids) {
      const filePath = `${TASKS_QUEUES_PENDING_DIR}/${id}.json`;
      try {
        const task = await this._loadTaskFromFile(filePath);
        if (!task) {
          // schema drift / corrupt file: emit audit, skip (derive is read-only)
          this.auditWriter?.write(
            TASK_AUDIT_EVENTS.ASYNC_TASK_INVARIANT_VIOLATED,
            `fullTaskId=${id}`,
            `shortTaskId=${deriveShortIdFromTaskId(id)}`,
            `context=derive_pending_corrupt`,
            `reason=load_returned_null`,
          );
          continue;
        }

        if (await hasCompletionArtifact(this.fs, String(task.id))) continue;
        const cancellation = await readCancelIntent(this.fs, String(task.id));
        if (cancellation) {
          if (cancellation.sourceQueue === 'running' || await this._hasExecutionBinding(id)) {
            // A cancellation that might target a started attempt is not a
            // "never executed" fact. Leave the file; the cancellation driver owns it.
            this.cancellationDriver.wake(String(task.id));
            this.auditWriter?.write(
              TASK_AUDIT_EVENTS.ASYNC_TASK_INVARIANT_VIOLATED,
              `fullTaskId=${id}`,
              `shortTaskId=${deriveShortIdFromTaskId(id)}`,
              'context=pending_cancel_has_execution_binding',
              'reason=delegated_to_cancellation_driver',
            );
            continue;
          }
          await this.completionOwner.completeTerminal(task, cancelledBeforeExecutionResult(),
            { terminal: 'failed', disposition: 'cancelled', delivery: task.deliveryMode ?? 'inbox' });
          continue;
        }

        // Phase 887: terminalState='failed' — don't dispatch, retry overflow move/notify.
        const ts = ((task as unknown) as Record<string, unknown>).terminalState as string | undefined;
        if (ts === 'failed') {
          await this._retryOverflowMove(task, filePath);
          continue;
        }

        // Phase 1934 Step D：resume 意图残留（move 成功但清事实失败/崩溃窗口）——
        // 确认清理完成再执行业务；清理失败本轮跳过（留 pending 下轮重试）。
        if (task.kind !== 'tool' && !(await this._clearResumedWaitIntent(task))) continue;
        if (task.kind !== 'tool') {
          // Unprepared/unknown input stays pending for the owner migration entry.
          if (!(await this.executionInputStore.hasPreparedInput(task.id as FullTaskId))) continue;
        }

        tasks.push(task);
      } catch (err) {
        if (isFileNotFound(err)) continue; // race: file moved/deleted between list and read
        this.auditWriter?.write(
          TASK_AUDIT_EVENTS.ASYNC_TASK_INVARIANT_VIOLATED,
          `fullTaskId=${id}`,
          `shortTaskId=${deriveShortIdFromTaskId(id)}`,
          `context=derive_pending_corrupt`,
          `error=${formatErr(err)}`,
        );
      }
    }
    tasks.sort((a, b) => {
      const ta = a.createdAt ?? '';
      const tb = b.createdAt ?? '';
      if (ta && tb) return ta.localeCompare(tb);
      return ta ? -1 : tb ? 1 : a.id.localeCompare(b.id);
    });
    return tasks;
  }

  /**
   * Phase 1934 Step D：pending 消费的 resume 意图清理确认。
   * 无事实 / 事实无意图 / 事实损坏（不清未知记录）→ true 放行；意图在场则先清
   * 事实，清理成功才执行业务；读/清失败 → audit 留证 + false（本轮跳过，留
   * pending 下轮重试）。
   */
  private async _clearResumedWaitIntent(task: SubAgentTask): Promise<boolean> {
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    let load: Awaited<ReturnType<typeof loadLLMWait>>;
    try {
      load = await loadLLMWait(this.fs, resultDir);
    } catch (err) {
      // 读不出不猜：本轮不执行（非 ENOENT IO 错误）
      emitRecoveryFailed(this.auditWriter, {
        taskId: task.id,
        context: 'pending_wait_intent_load_failed',
        error: formatErr(err),
      });
      return false;
    }
    if (!load || load.kind !== 'ok' || !load.fact.resumeIntent) return true;
    // Reference mode consumes the durable resume identity in execution-consumer;
    // clearing here would lose the only explicit resume authorization after restart.
    return true;
  }

  /**
   * Phase 887: retry overflow notification + move for tasks stuck in pending with
   * terminalState='failed'. This prevents the dispatcher from executing a task that
   * was already marked as failed, and ensures the parent eventually receives the
   * overflow notification even if the first attempt failed.
   */
  private async _retryOverflowMove(task: SubAgentTask | ToolTask, _pendingPath: string): Promise<void> {
    // A legacy terminal intent is an execution barrier, not delivery evidence.
    // Preserve the rejection as a completion; notification never gates its move.
    await this.completionOwner.complete(task,
      { content: 'Task rejected: pending queue overflow.', isError: true, error: 'Task rejected: pending queue overflow.' },
      { terminal: 'failed', disposition: 'rejected', delivery: task.deliveryMode ?? 'inbox' });
  }

  /**
   * Best-effort daemon overload notice, deduplicated per overflow window.
   * This is a system-level operational signal, not the task result delivery;
   * it never gates the task's terminal state or the owner's packet commit.
   */
  private _notifyOverflowSystem(fullId: FullTaskId, shortId: ShortTaskId, pendingCount: number): void {
    if (!this.selfInbox || this.overflowNotified) return;
    try {
      this.selfInbox.writeSync({
        type: 'task_queue_overflow',
        source: 'async-task-system',
        priority: 'critical',
        body: taskQueueOverflowBody({
          taskId: fullId,
          queueLength: pendingCount,
          cap: this.pendingQueueMax,
        }),
        idPrefix: `${Date.now()}_overflow`,
        extraFields: {
          cap: String(this.pendingQueueMax),
          queue_length: String(pendingCount),
        },
      });
      emitPendingQueueOverflowNotified(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        queueLength: pendingCount,
        cap: this.pendingQueueMax,
      });
      this.overflowNotified = true;
    } catch (notifyErr) {
      emitMoveFailed(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        context: 'overflow_notify_failed',
        error: formatErr(notifyErr),
      });
    }
  }

  /**
   * Enqueue a validated task (with cap check) and trigger dispatch.
   * The task file is already persisted in pending/; this method only drives the
   * dispatcher and handles overflow by moving the file to failed/.
   */
  private async _enqueueAndDispatch(task: SubAgentTask | ToolTask): Promise<void> {
    const fullId = task.id as FullTaskId;
    const shortId = taskShortId(task);
    const pendingIds = await this._getPendingTaskIds();
    const pendingCount = pendingIds.size;

    // T6: pendingQueueMax cap check
    // Phase 886: off-by-one fix — accept exactly MAX pending tasks, reject MAX+1.
    if (pendingCount > this.pendingQueueMax) {
      emitPendingQueueOverflow(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        queueLength: pendingCount,
        cap: this.pendingQueueMax,
      });

      {
        const receipt = await this.mutationQueue.run(fullId, async () => {
          if (await hasCompletionArtifact(this.fs, fullId) || await readCancelIntent(this.fs, fullId)) return undefined;
          // The completion input is the authoritative persisted task, not a
          // caller's partial in-memory view of it.
          const authoritative = await this._loadTaskFromFile(`${TASKS_QUEUES_PENDING_DIR}/${fullId}.json`) ?? task;
          return this.completionOwner.completeLocked(authoritative, overflowResult(pendingCount, this.pendingQueueMax),
            { terminal: 'failed', disposition: 'rejected', delivery: authoritative.deliveryMode ?? 'inbox' });
        });
        if (receipt === undefined) return;
        if (receipt.kind !== 'committed') {
          emitMoveFailed(this.auditWriter, {
            fullTaskId: fullId,
            shortTaskId: shortId,
            context: 'cap_overflow_completion_pending',
            error: `${receipt.kind}: ${formatErr(receipt.error)}`,
          });
        } else {
          // The result delivery is now the owner's packet/driver obligation.
          // The daemon-facing overload notice is independent of that delivery
          // and must keep the old dedup/audit semantics.
          this._notifyOverflowSystem(fullId, shortId, pendingCount);
        }
        return;
      }

    }

    // phase 7: queue 已降回 cap 以下 / 重置 dedup 允许下次 overflow 再发通知
    if (this.overflowNotified && pendingCount < this.pendingQueueMax) {
      this.overflowNotified = false;
    }

    this._signalWork();
  }

  /**
   * Ingest a single pending file: read, parse, dedupe, dispatch.
   * Shared by watcher callback and _initialScanPending.
   */
  private async _ingestPendingFile(filePath: string): Promise<void> {
    return this._runHeldWork('pending_ingest', filePath, () => this._ingestPendingFileHeld(filePath));
  }

  private async _ingestPendingFileHeld(filePath: string): Promise<void> {
    let taskId: FullTaskId | undefined;
    try {
      const task = await this._loadTaskFromFile(filePath);
      if (!task) return;
      taskId = task.id as FullTaskId;
      if (this._isDuplicate(taskId)) return;

      // β race fix (phase 556 + phase 612): concurrent ingest 同 taskId 可
      // 在 _loadTaskFromFile await 间隙双通过 sync gate / cancel 也可 race ahead.
      // Re-check runtime handles to prevent:
      // (a) cancel 期间 ghost dispatch (phase 556 β)
      // (b) concurrent ingest 双 dispatch 同 taskId (phase 612 P1.7)
      // (c) 上次 ingest 已 dispatch 但本次 await 慢于其
      if (this._isDuplicate(taskId)) return;

      await this._enqueueAndDispatch(task);

      // phase 284: QC-4 only (cancellingIds subset of active) after ingest
      void auditQueueCrossSource(
        { cancellingIds: new Set(Array.from(this.cancellingIds).map(id => this.shortIdIndex.canonicalShortId(id) ?? this.shortIdIndex.deriveShortId(id))) },
        this.fs,
        this.auditWriter,
        'ingest_pending_file',
      ).catch(() => { /* audit 路径 self-defensive、不影响主路径 */ });
    } catch (err) {
      emitPendingIngestFailed(this.auditWriter, {
        taskId: taskId ?? '<unknown>',
        path: filePath,
        error: formatErr(err),
      });
    }
  }

  private _signalWork(): void {
    if (this._wakeupResolve) {
      this._wakeupResolve();
      this._wakeupResolve = null;
    } else if (!this._shuttingDown) {
      this._wakeupRequested = true;
    }
  }

  /**
   * Phase 906: dispatcher runtime convergence for migrated exec tasks.
   * Scan the running directory each cycle and re-run recovery for any migrated
   * tool task whose hard deadline has passed. This avoids relying on the next
   * startup recovery scan to converge.
   */
  private async _checkMigratedDeadlines(): Promise<void> {
    let entries: Awaited<ReturnType<FileSystem['list']>>;
    try {
      entries = await this.fs.list(TASKS_QUEUES_RUNNING_DIR, { includeDirs: false });
    } catch (err) {
      if (isFileNotFound(err)) return;
      this.auditWriter?.write(
        TASK_AUDIT_EVENTS.INVARIANT_VIOLATION,
        `site=async-task-system/system.ts:_checkMigratedDeadlines`,
        `context=list_running_failed`,
        `error=${formatErr(err)}`,
      );
      return;
    }

    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      const runningPath = entry.path;
      const task = await this._loadTaskFromFile(runningPath);
      if (!task) continue;
      if (task.kind !== 'tool' || task.mode !== 'migrated') continue;

      const deadlineMs = task.migratedDeadlineMs ?? (Date.parse(task.createdAt) + ASYNC_EXEC_MIGRATED_HARD_TIMEOUT_MS);
      if (!deadlineMs || Date.now() < deadlineMs) continue;

      await recoverMigratedToolTask(
        {
          unifiedCompletion: { commit: (t, r, o) => this.completionOwner.complete(t, r, o) },
          processing: this.completionOwner,
          fs: this.fs,
          auditWriter: this.auditWriter,
          sendResult: this.sendResult,
          sendFallbackResult: this.sendFallbackResult,
          sendToolResult: this.sendToolResult,
          writeInboxAsync: this.writeInboxAsync,
        },
        runningPath,
        task as ToolTask,
      );
    }
  }

  /**
   * Core dispatch loop: derive pending tasks from fs, then start them until
   * concurrency is saturated. Runs persistently and atomically sleeps when no
   * work is available, avoiding the missed-wakeup race of the previous boolean
   * guard.
   */
  private async _runDispatchLoop(): Promise<void> {
    return this._runHeldWork('dispatch_loop', 'dispatch_loop', () => this._runDispatchLoopHeld());
  }

  private async _runDispatchLoopHeld(): Promise<void> {
    while (this._dispatchRunning && !this._shuttingDown) {
      try {
        await this._checkMigratedDeadlines();
        while (this.executingTasks.size < this.maxConcurrent && !this._shuttingDown) {
          const pendingTasks = await this._getPendingTasks();
          // _getPendingTasks includes reads and owner-input checks; its
          // continuation must not admit execution after a shutdown request.
          if (this._shuttingDown) break;
          const task = pendingTasks.find(t => !this.executingTasks.has(t.id as FullTaskId));
          if (!task) break;
          if (!(await this._launchTask(task))) break;
        }
        if (this._shuttingDown) return;
        // 原子化睡眠：注册 waiter + 检查 pending flag 在 Promise constructor 内同步完成
        await new Promise<void>(r => {
          this._wakeupResolve = r;
          if (this._wakeupRequested) {
            this._wakeupRequested = false;
            r();
          }
        });
        this._wakeupResolve = null;
      } catch (err) {
        if (this._shuttingDown) return;
        this.auditWriter?.write(
          TASK_AUDIT_EVENTS.INVARIANT_VIOLATION,
          `site=async-task-system/system.ts:_runDispatchLoop`,
          `kind=dispatch_loop_error`,
          `error=${formatErr(err)}`,
        );
        await new Promise<void>(resolve => {
          if (this._shuttingDown) {
            resolve();
            return;
          }
          this._dispatchRetryResolve = resolve;
          this._dispatchRetryTimer = systemClock.scheduleAfter(Math.max(0, DISPATCH_ERROR_RETRY_DELAY_MS), () => {
            this._dispatchRetryTimer = undefined;
            this._dispatchRetryResolve = null;
            resolve();
          });
        });
      }
    }
  }

  /**
   * Start a task: move from pending to running, then execute
   */
  private async _launchTask(task: SubAgentTask | ToolTask): Promise<boolean> {
    const fullId = task.id as FullTaskId;
    let releaseAdmission!: () => void;
    const admitted = new Promise<void>(resolve => { releaseAdmission = resolve; });
    try {
      return await this.mutationQueue.run(fullId, async () => {
      if (this._shuttingDown || this.executingTasks.has(fullId)
        || await hasCompletionArtifact(this.fs, fullId) || await readCancelIntent(this.fs, fullId)) return false;
      await this.movePendingToRunning(fullId);
      if (this._shuttingDown) { this._noteExecutionNotStarted(fullId); return false; }
      const abortController = new AbortController();
      let resolvePromise!: () => void;
      let rejectPromise!: (error: unknown) => void;
      const promise = new Promise<void>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
      void promise.catch(() => {
        // silent: the held execution slot retains the original rejection.
      });
      this.executingTasks.set(fullId, { abortController, promise });
      // Registration happens before releasing admission. _startTask queues the
      // final check, but its execution promise is NEVER awaited under this lock.
      const execution = this._runHeldWork('execution', fullId,
        async slot => { await admitted; return this._startTask(task, abortController.signal, slot); });
      execution.then(resolvePromise, rejectPromise);
      return true;
      });
    } finally { releaseAdmission(); }
  }

  private async _startTask(
    task: SubAgentTask | ToolTask,
    signal: AbortSignal,
    slot: HeldWork,
  ): Promise<void> {
    let executionAttempted = false;
    try {
      if (this._shuttingDown) {
        // The queue move is durable, but no executor has started. Keep the real
        // running artifact and expose its identity for restart recovery.
        this._noteExecutionNotStarted(task.id as FullTaskId);
        return;
      }

      // phase 284: QC-4 only (cancellingIds subset of active) after move
      void auditQueueCrossSource(
        { cancellingIds: new Set(Array.from(this.cancellingIds).map(id => this.shortIdIndex.canonicalShortId(id) ?? this.shortIdIndex.deriveShortId(id))) },
        this.fs,
        this.auditWriter,
        'dispatch_after_move',
      ).catch(() => { /* audit 路径 self-defensive、不影响主路径 */ });

      // task_started: ToolTask emitted here (no per-task result dir / no stream reader needed);
      // SubAgentTask emitted in executeSubAgentTask after dir creation.
      if (task.kind === 'tool') {
        this.parentStreamLog?.write({
          ts: Date.now(),
          type: STREAM_TASK_EVENTS.TASK_STARTED,
          taskId: taskShortId(task),
          fullTaskId: task.id,
          taskKind: 'spawn_subagent',
          silent: false,
        });
      }

      let execution: Promise<void> | undefined;
      await this.mutationQueue.run(String(task.id), async () => {
        const completed = await hasCompletionArtifact(this.fs, String(task.id));
        const cancelled = await readCancelIntent(this.fs, String(task.id));
        if (completed || this._shuttingDown) return;
        if (cancelled && await this._hasExecutionBinding(task.id as FullTaskId)) {
          // The task may already have a real attempt; only the cancellation
          // driver may consume its outcome. Never fabricate "not executed".
          this.cancellationDriver.wake(String(task.id));
          return;
        }
        if (cancelled || signal.aborted) {
          await this.completionOwner.completeTerminalLocked(task, cancelledBeforeExecutionResult(),
            { terminal: 'failed', disposition: 'cancelled', delivery: task.deliveryMode ?? 'inbox' });
          return;
        }
        // No await between the final gate and invoking the executor.
        executionAttempted = true;
        execution = this.executors[task.kind](task, signal);
      });
      if (execution) await execution;
    } catch (error) {
      const errorMsg = formatErr(error);
      const fullId = task.id as FullTaskId;
      const shortId = taskShortId(task);
      // Save the original failure before audit/fallback/finally can unregister.
      this._recordFailure('execution', error, fullId, slot);
      emitStartFailed(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: shortId,
        error: formatErr(error),
      });
      // Once invoked, the executor/completion owner retains its actual result.
      // A submission or audit failure cannot replace that result with a fallback.
      if (executionAttempted) return;
      await this.completionOwner.complete(task, startFailureResult(errorMsg),
        { terminal: 'failed', disposition: 'execution_failed', delivery: task.deliveryMode ?? 'inbox' });

    } finally {
      // Remove from running and signal that a slot is free
      this.executingTasks.delete(task.id as FullTaskId);
      this._signalWork();
    }
  }

  /**
   * Best-effort migrate a task JSON after its file has been renamed to the UUID filename.
   * Phase 867: persists both `id` (fullId) and `shortId`.
   */
  private async _migrateTaskJsonId(filePath: string, fullId: FullTaskId): Promise<void> {
    try {
      const raw = await this.fs.read(filePath);
      const task = JSON.parse(raw) as Record<string, unknown>;
      const legacyShortId = task.shortId as string | undefined;
      let changed = false;
      if (task.id && (task.id as string).length === 8) {
        // Legacy: id is the 8-char shortId → preserve as shortId, set fullId
        task.shortId = task.id;
        task.id = fullId;
        changed = true;
      } else if (!legacyShortId) {
        // Pre-867 UUID task without explicit shortId → derive from fullId
        task.shortId = this.shortIdIndex.deriveShortId(fullId);
        changed = true;
      }
      if (changed) {
        await this.fs.writeAtomic(filePath, JSON.stringify(task));
      }
    } catch {
      // silent: best-effort migration — rebuildFromDisk handles inconsistency
    }
  }

  /**
   * Find a legacy task file by scanning the directory and matching content to the fullId.
   * Returns undefined if no matching file is found.
   */
  private async _findLegacyTaskFile(dir: string, fullId: FullTaskId): Promise<string | undefined> {
    let entries: Awaited<ReturnType<FileSystem['list']>>;
    try {
      entries = await this.fs.list(dir, { includeDirs: false });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      const filePath = `${dir}/${entry.name}`;
      try {
        const raw = await this.fs.read(filePath);
        const task = JSON.parse(raw) as Record<string, unknown>;
        const storedId = task.id as string | undefined;
        const storedShortId = task.shortId as string | undefined;
        if (storedId === fullId) {
          return filePath;
        }
        if (storedShortId && this.shortIdIndex.resolve(storedShortId) === fullId) {
          return filePath;
        }
        if (storedId && storedId.length === 8 && this.shortIdIndex.resolve(storedId) === fullId) {
          return filePath;
        }
      } catch {
        // silent: skip unreadable/corrupt files — caller handles not-found
      }
    }
    return undefined;
  }

  /**
   * Move task file from pending to running directory
   */
  private async movePendingToRunning(taskId: TaskId): Promise<void> {
    const fullId = this._resolveFullTaskId(taskId);
    if (!fullId) {
      throw new Error(`[INVARIANT VIOLATION] movePendingToRunning: cannot resolve ${taskId}`);
    }
    const auditShortId = this.shortIdIndex.reverseResolve(fullId) ?? this.shortIdIndex.deriveShortId(fullId);
    const fromFull = `${TASKS_QUEUES_PENDING_DIR}/${fullId}.json`;
    const to = `${TASKS_QUEUES_RUNNING_DIR}/${fullId}.json`;

    let fromPath: string;
    if (await this.fs.exists(fromFull)) {
      fromPath = fromFull;
    } else {
      const legacyPath = await this._findLegacyTaskFile(TASKS_QUEUES_PENDING_DIR, fullId);
      if (!legacyPath) {
        throw new Error(`Cannot find task file for ${fullId} in pending directory`);
      }
      fromPath = legacyPath;
    }

    await this.fs.move(fromPath, to);
    if (fromPath !== fromFull) {
      await this._migrateTaskJsonId(to, fullId);
    }
    this.fs.syncSync(to);
    this.fs.syncSync(TASKS_QUEUES_PENDING_DIR);
    this.fs.syncSync(TASKS_QUEUES_RUNNING_DIR);
    emitTaskStarted(this.auditWriter, { fullTaskId: fullId, shortTaskId: auditShortId });
  }

  /**
   * Move task file from running to done
   */
  private async moveTaskToDone(taskId: TaskId): Promise<void> {
    const fullId = this._resolveFullTaskId(taskId);
    if (!fullId) {
      throw new Error(`[INVARIANT VIOLATION] moveTaskToDone: cannot resolve ${taskId}`);
    }
    const auditShortId = this.shortIdIndex.reverseResolve(fullId) ?? this.shortIdIndex.deriveShortId(fullId);

    const fromFull = `${TASKS_QUEUES_RUNNING_DIR}/${fullId}.json`;
    const to = `${TASKS_QUEUES_DONE_DIR}/${fullId}.json`;
    let fromPath: string;
    if (await this.fs.exists(fromFull)) {
      fromPath = fromFull;
    } else {
      const legacyPath = await this._findLegacyTaskFile(TASKS_QUEUES_RUNNING_DIR, fullId);
      if (!legacyPath) {
        throw new Error(`Cannot find task file for ${fullId} in running directory`);
      }
      fromPath = legacyPath;
    }

    // Phase 874: persist terminal state OUTSIDE the move catch.
    // If this fails, the error propagates — we cannot safely proceed.
    await this._setTerminalState(fromPath, 'done');

    try {
      await this.fs.move(fromPath, to);
      if (fromPath !== fromFull) {
        await this._migrateTaskJsonId(to, fullId);
      }
      this.auditWriter.write(
        TASK_AUDIT_EVENTS.TASK_MOVED,
        `fullTaskId=${fullId}`,
        `shortTaskId=${auditShortId}`,
        `from=running`,
        `to=done`,
      );
    } catch (err) {
      emitMoveFailed(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: auditShortId,
        context: 'move_to_done',
        error: formatErr(err),
      });
      // Keep the running file — terminalState + sent marker ensure correct recovery routing.
      // On next startup, recoverTasks will see the running file + sent marker
      // and complete the move to done. Deleting the running file would block recovery.
    }
  }

  private async moveTaskToFailed(taskId: TaskId): Promise<void> {
    const fullId = this._resolveFullTaskId(taskId);
    if (!fullId) {
      throw new Error(`[INVARIANT VIOLATION] moveTaskToFailed: cannot resolve ${taskId}`);
    }
    const auditShortId = this.shortIdIndex.reverseResolve(fullId) ?? this.shortIdIndex.deriveShortId(fullId);

    const fromFull = `${TASKS_QUEUES_RUNNING_DIR}/${fullId}.json`;
    const to = `${TASKS_QUEUES_FAILED_DIR}/${fullId}.json`;
    let fromPath: string;
    if (await this.fs.exists(fromFull)) {
      fromPath = fromFull;
    } else {
      const legacyPath = await this._findLegacyTaskFile(TASKS_QUEUES_RUNNING_DIR, fullId);
      if (!legacyPath) {
        throw new Error(`Cannot find task file for ${fullId} in running directory`);
      }
      fromPath = legacyPath;
    }

    // Phase 874: persist terminal state OUTSIDE the move catch.
    // If this fails, the error propagates — we cannot safely proceed.
    await this._setTerminalState(fromPath, 'failed');

    try {
      await this.fs.move(fromPath, to);
      if (fromPath !== fromFull) {
        await this._migrateTaskJsonId(to, fullId);
      }
      this.auditWriter.write(
        TASK_AUDIT_EVENTS.TASK_MOVED,
        `fullTaskId=${fullId}`,
        `shortTaskId=${auditShortId}`,
        `from=running`,
        `to=failed`,
      );
    } catch (err) {
      emitMoveFailed(this.auditWriter, {
        fullTaskId: fullId,
        shortTaskId: auditShortId,
        context: 'move_to_failed',
        error: formatErr(err),
      });
      // Keep the running file — terminalState ensures recovery routes to failed on next startup.
    }
  }

  /**
   * phase 1806: running cancel 后磁盘 terminal convergence 只读观察。
   * converged = task 文件已在 done/ 或 failed/（move 落地）；仍在 running/（move
   * 失败待 recovery）、或 fs 观察本身失败 → 一律 not_observed，不伪造终态。
   */
  private async _inspectTerminalConvergence(fullId: FullTaskId): Promise<'converged' | 'not_observed'> {
    try {
      if (await this.fs.exists(`${TASKS_QUEUES_DONE_DIR}/${fullId}.json`)) return 'converged';
      if (await this.fs.exists(`${TASKS_QUEUES_FAILED_DIR}/${fullId}.json`)) return 'converged';
    } catch {
      // silent: 观察失败不得升级成 converged，降级 not_observed（不猜测磁盘终态）
      return 'not_observed';
    }
    return 'not_observed';
  }

  /**
   * Write terminalState into the task JSON before attempting the move.
   * If the move fails, recovery reads this field to correctly route the task.
   */
  private async _setTerminalState(filePath: string, state: 'done' | 'failed'): Promise<void> {
    try {
      const raw = await this.fs.read(filePath);
      const task = JSON.parse(raw) as Record<string, unknown>;
      task.terminalState = state;
      await this.fs.writeAtomic(filePath, JSON.stringify(task));
    } catch (e) {
      this.auditWriter.write(
        TASK_AUDIT_EVENTS.SHORT_ID_INDEX_LOAD_FAILED,
        `path=${filePath}`,
        `error=cannot persist terminalState=${state}: ${String(e)}`,
        `context=set_terminal_state`,
      );
      throw e; // can't proceed — recovery would route incorrectly without this field
    }
  }

  /**
   * phase 1863 (AT-D13)：运行任务查询——磁盘 SoT（running/ 目录）派生 + runtime handle 附注。
   * 重启后磁盘 running 残留（无句柄）仍可见（inProcess=false）；口径与 listPending 同源。
   */
  async listRunning(): Promise<RunningTaskView[]> {
    const ids = await this._getRunningTaskIds();
    return Array.from(ids).map(fullId => ({
      id: this.shortIdIndex.canonicalShortId(fullId) ?? this.shortIdIndex.deriveShortId(fullId),
      inProcess: this.executingTasks.has(fullId),
    }));
  }

  /**
   * phase 1863 (AT-D13)：本进程执行句柄计数（显式命名——消费方语义为「现在是否在跑」，
   * 与磁盘 SoT 的 listRunning().length 是两个视图）。
   */
  getInProcessRunningCount(): number {
    return this.executingTasks.size;
  }

  /** phase 1863 (AT-D13)：running/ 目录磁盘派生（镜像 _getPendingTaskIds 口径）。 */
  private async _getRunningTaskIds(): Promise<Set<FullTaskId>> {
    let entries: Awaited<ReturnType<FileSystem['list']>>;
    try {
      entries = await this.fs.list(TASKS_QUEUES_RUNNING_DIR, { includeDirs: false });
    } catch (err) {
      // Race: running dir or an entry disappeared between list and stat.
      if (isFileNotFound(err)) return new Set();
      throw err;
    }
    const ids = new Set<FullTaskId>();
    for (const e of entries) {
      if (!e.name.endsWith('.json')) continue;
      const nameId = e.name.slice(0, -5);
      if (nameId.length === 36) {
        ids.add(makeFullTaskId(nameId));
      } else {
        ids.add(this.shortIdIndex.resolve(nameId) ?? adoptLegacyFullTaskId(nameId));
      }
    }
    return ids;
  }

  /**
   * List pending task IDs derived from fs.
   */
  async listPending(): Promise<ShortTaskId[]> {
    const ids = await this._getPendingTaskIds();
    return Array.from(ids).map(id => this.shortIdIndex.canonicalShortId(id) ?? this.shortIdIndex.deriveShortId(id));
  }

  async getPendingCount(): Promise<number> {
    const ids = await this._getPendingTaskIds();
    return ids.size;
  }

  getCancellingIds(): ShortTaskId[] {
    return [...this.cancellingIds].map(id => this.shortIdIndex.canonicalShortId(id) ?? this.shortIdIndex.deriveShortId(id));
  }

  /**
   * Cancel a running or pending task — legacy compat wrapper.
   *
   * phase 1790: 兼容入口只做明确投影（legacy throw/void 语义逐路径保留）；
   * typed 观察（含 pending_notification_failure）走 cancelDetailed()。
   */
  async cancel(taskId: TaskId): Promise<void> {
    return this._runHeldWork('cancel', taskId, async () => {
      const outcome = await this._cancelDetailedHeld(taskId);
      switch (outcome.kind) {
        case 'running_cancelled':
          // legacy 语义投影：fulfilled/rejected → void（rejection forensics 在 outcome.settle
          // 与 CANCEL_PROMISE_REJECTED audit）；timeout → 维持原 throw 行为
          if (outcome.settle.kind === 'timeout') {
            const shortId = this.shortIdIndex.canonicalShortId(outcome.taskId) ?? this.shortIdIndex.deriveShortId(outcome.taskId);
            throw new Error(`Task cancellation timed out after ${outcome.settle.timeoutMs}ms: ${shortId}`);
          }
          return;
        case 'cancelled':
          return;
        case 'pending_notification_failure':
          // legacy 语义：通知失败曾静默 void（任务留 pending 可重试）；typed evidence 见 outcome
          return;
        case 'already_terminal':
          return;
        case 'completion_pending':
          throw new Error(`Task ${outcome.taskId} completion is pending confirmation: ${outcome.reason}`);
        case 'race_lost_to_dispatch':
          throw new Error(`Cancel race lost: task ${this.shortIdIndex.canonicalShortId(outcome.taskId) ?? this.shortIdIndex.deriveShortId(outcome.taskId)} already dispatched to running`);
        case 'not_found':
          throw new Error(`[INVARIANT VIOLATION] async-task-system: Task ${outcome.taskId} not found (race / caller bug)`);
      }
    });
  }

  /**
   * phase 1790: typed 取消控制流 —— 每条路径 exhaustive 返回 CancelOutcome。
   *
   * 单写者顺序保持：`read/validate → sendFallbackResult → (失败: return
   * pending_notification_failure，pending 保留不移动、携带原始 error) → move
   * pending→failed → cancelled`。原始异常经结构化 outcome 与既有 audit 双记录。
   *
   * 语义不改写（不在联合内、维持 throw）：pending→failed move 非 ENOENT 失败。
   * phase 1806：running settle timeout 已进入联合（settle.kind='timeout'），
   * throw 投影只保留在 legacy cancel() wrapper。
   */
  async cancelDetailed(taskId: TaskId): Promise<CancelOutcome> {
    return this._runHeldWork('cancel_detailed', taskId, () => this._cancelDetailedHeld(taskId));
  }

  private async _cancelDetailedHeld(taskId: TaskId): Promise<CancelOutcome> {
    const fullId = this._resolveFullTaskId(taskId);
    if (!fullId) {
      const violationMsg = `Task ${taskId} not found in ShortIdIndex (race / caller bug)`;
      this.auditWriter?.write(
        TASK_AUDIT_EVENTS.INVARIANT_VIOLATION,
        `site=async-task-system/system.ts:cancel`,
        `kind=task_not_found`,
        `taskId=${taskId}`,
        `msg=${violationMsg}`,
      );
      return { kind: 'not_found', taskId };
    }
    const shortId = this.shortIdIndex.canonicalShortId(fullId) ?? this.shortIdIndex.deriveShortId(fullId);

    const admission = await this.mutationQueue.run(fullId, async (): Promise<
      { state: TaskState } | { outcome: CancelOutcome } | undefined
    > => {
      // Cancellation may persist intent/target/observations and may abort an
      // active execution. Enter the per-task queue before any await so a racing
      // dispatch cannot slip past the cancellation decision. The writer
      // admission is checked only when a durable queue record actually exists;
      // an in-process-only execution has no queue write to authorize.
      const authority = await readTaskCompletionRecord(this.fs, fullId);
      if (authority) {
        const terminalDir = authority.terminal === 'done' ? TASKS_QUEUES_DONE_DIR : TASKS_QUEUES_FAILED_DIR;
        return { outcome: await this.fs.exists(`${terminalDir}/${fullId}.json`)
          ? { kind: 'already_terminal', taskId: fullId, observedTerminal: authority.terminal }
          : { kind: 'completion_pending', taskId: fullId, reason: 'existing_authority', evidence: authority } };
      }
      if (await hasCompletionArtifact(this.fs, fullId)) {
        return { outcome: { kind: 'completion_pending', taskId: fullId, reason: 'existing_authority', evidence: { taskId: fullId } } };
      }
      const state = this.executingTasks.get(fullId);
      const runningExists = await this.fs.exists(`${TASKS_QUEUES_RUNNING_DIR}/${fullId}.json`);
      const pendingExists = await this.fs.exists(`${TASKS_QUEUES_PENDING_DIR}/${fullId}.json`);
      const durableQueue = runningExists
        ? 'running' as const
        : pendingExists
          ? 'pending' as const
          : undefined;
      const queue = durableQueue ?? 'pending' as const;

      if (state) {
        // An in-memory handle is not queue authority. Before aborting or asking
        // the owner to stop, the durable running record must exist alone and be
        // a valid task; otherwise the result is typed unconfirmed.
        if (durableQueue === undefined) {
          return { outcome: {
            kind: 'completion_pending', taskId: fullId, reason: 'cancel_queue_record_missing',
            evidence: { taskId: fullId, running: false, pending: false },
          } };
        }
        if (durableQueue !== 'running' || pendingExists) {
          return { outcome: {
            kind: 'completion_pending', taskId: fullId, reason: 'cancel_queue_record_conflict',
            evidence: { taskId: fullId, running: runningExists, pending: pendingExists },
          } };
        }
        const stateFile = `${TASKS_QUEUES_RUNNING_DIR}/${fullId}.json`;
        let stateBytes: string;
        try {
          stateBytes = await this.fs.read(stateFile);
        } catch (error) {
          return { outcome: {
            kind: 'completion_pending', taskId: fullId, reason: 'cancel_queue_record_unreadable',
            evidence: { taskId: fullId, path: stateFile, error: formatErr(error) },
          } };
        }
        let stateParsed: unknown;
        try {
          stateParsed = JSON.parse(stateBytes);
        } catch (error) {
          return { outcome: {
            kind: 'completion_pending', taskId: fullId, reason: 'cancel_queue_record_invalid',
            evidence: { taskId: fullId, path: stateFile, error: formatErr(error) },
          } };
        }
        if (!validateTaskShape(stateParsed) || String((stateParsed as { id?: unknown }).id) !== fullId) {
          return { outcome: {
            kind: 'completion_pending', taskId: fullId, reason: 'cancel_queue_record_invalid',
            evidence: { taskId: fullId, path: stateFile },
          } };
        }
        await requireConfirmedQueueProtocol(this.fs);
        await persistCancelIntent(this.fs, fullId, 'running');
        state.abortController.abort();
        return { state };
      }

      if (durableQueue === undefined) {
        const entries = await this.fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
        if (entries.some(entry => [fullId, shortId].some(id => entry.name.startsWith(`${id}.json.corrupt-`)))) {
          emitCancelled(this.auditWriter, { fullTaskId: fullId, shortTaskId: shortId, from: 'pending_corrupt' });
          return { outcome: { kind: 'cancelled', from: 'pending_corrupt' } };
        }
        return undefined;
      }
      await requireConfirmedQueueProtocol(this.fs);
      await persistCancelIntent(this.fs, fullId, queue);
      const file = `${queue === 'running' ? TASKS_QUEUES_RUNNING_DIR : TASKS_QUEUES_PENDING_DIR}/${fullId}.json`;
      const bytes = await this.fs.read(file);
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes);
        if (!validateTaskShape(parsed)) throw new Error('shape_mismatch');
      } catch (error) {
        const quarantined = await backupCorruptTask(this.fs, this.auditWriter, file, bytes, error);
        if (quarantined) {
          emitCancelled(this.auditWriter, { fullTaskId: fullId, shortTaskId: shortId, from: 'pending_corrupt' });
          return { outcome: { kind: 'cancelled', from: 'pending_corrupt' } };
        }
        return { outcome: { kind: 'completion_pending', taskId: fullId,
          reason: 'cancel_task_invalid', evidence: { file, error } } };
      }
      if (!validateTaskShape(parsed)) throw new Error('unreachable invalid task');
      const wait = queue === 'running'
        ? await loadLLMWait(this.fs, `${TASKS_QUEUES_RESULTS_DIR}/${fullId}`) : undefined;
      if (queue === 'running' && wait?.kind !== 'ok') {
        // A durable cancellation blocks dispatch. Step D hands the exact target
        // binding and request to the automatic cancellation driver; the caller
        // never waits for the remote stop.
        this.cancellationDriver.wake(fullId);
        emitRecoveryFailed(this.auditWriter, { taskId: fullId,
          context: 'cancel_recovery_pending', error: 'delegated to cancellation driver' });
        return { outcome: { kind: 'completion_pending', taskId: fullId,
          reason: 'execution_stop_unconfirmed',
          evidence: {
            cancelIntent: await readCancelIntent(this.fs, fullId),
            target: await readCancelTarget(this.fs, fullId),
            observation: await readLatestCancellationObservation(this.fs, fullId),
          } } };
      }
      if (queue === 'pending' && await this._hasExecutionBinding(fullId)) {
        // A pending queue file with a recorded execution attempt is not a
        // "never executed" task; the driver must consume the real outcome.
        this.cancellationDriver.wake(fullId);
        return { outcome: { kind: 'completion_pending', taskId: fullId,
          reason: 'execution_stop_unconfirmed',
          evidence: {
            cancelIntent: await readCancelIntent(this.fs, fullId),
            target: await readCancelTarget(this.fs, fullId),
          } } };
      }
      const from = queue === 'running' ? 'running_waiting' as const : 'pending' as const;
      const receipt = await this.completionOwner.completeTerminalLocked(parsed,
        queue === 'running' ? cancelledWhileWaitingResult() : cancelledBeforeExecutionResult(),
        { terminal: 'failed', disposition: 'cancelled', delivery: parsed.deliveryMode ?? 'inbox' });
      if (receipt.kind !== 'committed') return { outcome: {
        kind: 'completion_pending', taskId: fullId, reason: receipt.kind, evidence: receipt,
      } };
      emitCancelled(this.auditWriter, { fullTaskId: fullId, shortTaskId: shortId, from });
      return { outcome: { kind: 'cancelled', from } };
    });
    if (admission && 'outcome' in admission) return admission.outcome;
    const state = admission && 'state' in admission ? admission.state : undefined;
    if (state) {
      state.abortController.abort();
      if (state.execution) {
        try {
          // A receipt (including accepted=false) is not completion; the same real
          // state.promise below remains the sole cancel convergence authority.
          await state.execution.requestStop('caller_requested');
        } catch (error) {
          this._recordFailure('execution_stop_request', error, fullId);
          emitRecoveryFailed(this.auditWriter, {
            taskId: fullId,
            context: 'execution_stop_request_failed',
            error: formatErr(error),
          });
        }
      }
      let settleTimer: TimerHandle | undefined;
      const settle = await Promise.race<RunningCancelSettle>([
        state.promise.then(
          () => ({ kind: 'fulfilled' as const }),
          (error: unknown) => ({ kind: 'rejected' as const, error: formatErr(error) }),
        ),
        new Promise<RunningCancelSettle>((resolve) => {
          settleTimer = systemClock.scheduleAfter(Math.max(0, CANCEL_SETTLE_TIMEOUT_MS), () => resolve({ kind: 'timeout', timeoutMs: CANCEL_SETTLE_TIMEOUT_MS }), { keepAlive: false });
        }),
      ]);
      if (settleTimer !== undefined) settleTimer.cancel();

      if (settle.kind === 'rejected') {
        // abort 设计意是同步 cancel 不等 settle，但 reject content forensics 留痕
        // per feedback_silent_x_audit_kit (silent catch swallow → audit 注入)
        try {
          emitCancelPromiseRejected(this.auditWriter, {
            fullTaskId: fullId,
            shortTaskId: shortId,
            error: settle.error,
          });
        } catch (innerErr) {
          // L2 audit writer recursion border: align `[AUDIT CRITICAL]` console.error pattern
          // (foundation/audit/writer.ts:81+99 + foundation/audit/index.ts:14-16 design)
          writeHostStderr(`[AUDIT CRITICAL] task cancel audit nested throw: fullTaskId=${fullId} shortTaskId=${shortId} reason=${formatErr(innerErr)}\n`);
        }
      }
      if (settle.kind === 'timeout') {
        emitCancelSettleTimeout(this.auditWriter, {
          fullTaskId: fullId,
          shortTaskId: shortId,
          timeoutMs: CANCEL_SETTLE_TIMEOUT_MS,
        });
      } else {
        emitCancelled(this.auditWriter, { fullTaskId: fullId, shortTaskId: shortId, from: 'running' });
      }
      // phase 1806: settle 与 terminal convergence 两个正交维度 typed 交付，不再 throw 旁路
      return {
        kind: 'running_cancelled',
        taskId: fullId,
        settle,
        terminal: await this._inspectTerminalConvergence(fullId),
      };
    }

    this.auditWriter.write(TASK_AUDIT_EVENTS.INVARIANT_VIOLATION,
      'site=async-task-system/system.ts:cancel', 'kind=task_not_found',
      `taskId=${taskId}`, `fullTaskId=${fullId}`, 'msg=No task or completion authority exists');
    return { kind: 'not_found', taskId };
  }

  /**
   * Shutdown - wait for all tasks to complete or timeout
   */


  private buildToolTaskExecContext(task: ToolTask, signal: AbortSignal): import('../../foundation/tools/index.js').ExecContext {
    return {
      clawId: task.parentClawId,
      clawDir: task.parentClawDir,
      access: this.options.access,
      workspaceDir: hostPath.join(task.parentClawDir, CLAWSPACE_DIR),
      syncDir: hostPath.join(task.parentClawDir, TASKS_SYNC_DIR),
      fs: this.fs,
      fsFactory: this.fsFactory,
      profile: 'full',
      signal,
      auditWriter: this.auditWriter,
      getElapsedMs: () => 0,
      readFileState: new Map(),
      stopRequested: false,
      requestStop: () => { /* no-op (async tool tasks run a single tool, not a ReAct loop) */ },
    };
  }

  /**
   * Abort all running tasks immediately.
   * Used by Runtime when shutdown timeout is hit (phase 1332 N4).
   *
   * Phase 1814 Step B（AT-D3）：返回 abort 请求证据（收到信号的句柄 identity），
   * 不再 void——调用者可观察 abort 实际触及哪些任务。
   */
  private _requestExecutionStop(fullId: FullTaskId, execution: TaskExecutionRef): void {
    let request: Promise<unknown>;
    try {
      request = this._runHeldWork(
        'execution_stop_request',
        fullId,
        () => execution.requestStop('shutdown'),
        { allowWhenStopping: true },
      );
    } catch (error) {
      this._recordFailure('execution_stop_registration', error, fullId);
      return;
    }
    void request.catch(error => {
      // The held slot has retained the rejection. Keep the legacy audit fact too,
      // and retain a logging failure independently if that writer also fails.
      try {
        emitRecoveryFailed(this.auditWriter, {
          context: 'execution_shutdown_stop_failed',
          error: formatErr(error),
        });
      } catch (auditError) {
        this._recordFailure('execution_stop_audit', auditError, fullId);
      }
    });
  }

  abort(): AbortRequestOutcome {
    const taskIds = Array.from(this.executingTasks.keys());
    for (const [fullId, state] of this.executingTasks) {
      try {
        state.abortController.abort();
      } catch (error) {
        // silent: abort failure is retained in the shutdown observation.
        this._recordFailure('execution_abort', error, fullId);
      }
      if (state.execution) this._requestExecutionStop(fullId, state.execution);
    }
    return { kind: 'abort_requested', taskIds };
  }

  requestShutdown(): TaskShutdownHandle {
    if (this.shutdownOperation) return this.shutdownOperation.handle;

    // Gate and operation identity are established synchronously, before watcher
    // cleanup or any other await. Every reentrant caller receives this handle.
    this._shuttingDown = true;
    this._dispatchRunning = false;
    this._wakeupRequested = false;
    try {
      this.deliveryDriver.requestStop();
    } catch (error) {
      // silent: stop failure is retained in the shutdown observation.
      this._recordFailure('delivery_driver_stop', error);
    }
    try {
      this.cancellationDriver.requestStop();
    } catch (error) {
      // silent: stop failure is retained in the shutdown observation.
      this._recordFailure('cancellation_driver_stop', error);
    }
    const initialIds = Array.from(this.executingTasks.keys());
    let completeObservation!: (observation: TaskShutdownObservation) => void;
    const completion = new Promise<TaskShutdownObservation>(resolve => { completeObservation = resolve; });
    let operation!: ShutdownOperation;
    const handle: TaskShutdownHandle = {
      snapshot: () => this._snapshotShutdown(operation),
      completion,
    };
    operation = {
      handle,
      completion,
      complete: () => completeObservation(this._snapshotShutdown(operation)),
      initialIds,
      failures: [],
      recoveryRefs: new Set(),
      unknownPending: new Set(),
      aborted: 0,
      finalState: null,
    };
    this.shutdownOperation = operation;

    // Legacy/direct owners may have published an executingTasks entry without a
    // HeldWork slot. Bridge that existing owner state instead of reporting an
    // empty drain; normal reference-mode executions already have a slot.
    for (const [fullId, state] of this.executingTasks) {
      const alreadyHeld = [...this.heldWork.values()].some(slot =>
        slot.stage === 'execution' && slot.workRef === fullId
      );
      if (alreadyHeld) continue;
      try {
        const tracked = this._runHeldWork(
          'execution',
          fullId,
          async () => { await state.promise; },
          { allowWhenStopping: true },
        );
        void tracked.catch(() => {
          // silent: the held-work boundary retains the execution rejection.
        });
      } catch (error) {
        // silent: registration failure is retained and marked unknown below.
        this._recordFailure('execution_tracking_registration', error, fullId);
        operation.unknownPending.add(fullId);
      }
    }

    this._signalWork();
    if (this._dispatchRetryTimer) {
      this._dispatchRetryTimer.cancel();
      this._dispatchRetryTimer = undefined;
    }
    if (this._dispatchRetryResolve) {
      const resolve = this._dispatchRetryResolve;
      this._dispatchRetryResolve = null;
      resolve();
    }
    if (this._waitDeadlineTimer) {
      this._waitDeadlineTimer.cancel();
      this._waitDeadlineTimer = undefined;
      this._waitDeadlineAt = undefined;
    }
    try {
      this.auditWriter.write(TASK_AUDIT_EVENTS.SHUTDOWN_REQUESTED, 'phase=requested');
    } catch (error) {
      // silent: shutdown request audit failure is retained in the shutdown observation.
      this._recordFailure('shutdown_request_audit', error);
    }

    // Stop requests are issued before awaiting watcher.close. A blocked watcher
    // therefore cannot delay abort/requestStop delivery to existing executions.
    operation.aborted = this.abort().taskIds.length;
    const watcher = this.pendingWatcherHandle;
    if (watcher) {
      const closing = this._runHeldWork(
        'watcher_close',
        'pending_watcher',
        () => watcher.close(),
        { allowWhenStopping: true, unknownOnFailure: true },
      );
      void closing.then(
        () => { if (this.pendingWatcherHandle === watcher) this.pendingWatcherHandle = undefined; },
        (error: unknown) => {
          if (this.pendingWatcherHandle === watcher) this.pendingWatcherHandle = undefined;
          // Preserve the pre-existing watcher-close audit channel in addition to
          // the new typed failure held by the shutdown observation.
          try {
            this.auditWriter.write(
              TASK_AUDIT_EVENTS.SHUTDOWN_TIMEOUT,
              'context=watcher_close_failed',
              `error=${formatErr(error)}`,
            );
          } catch (auditError) {
            // silent: watcher-close audit failure is retained as an independent failure.
            this._recordFailure('watcher_close_audit', auditError, 'pending_watcher');
          }
        },
      );
    }
    void this._driveShutdown(operation);
    return handle;
  }

  private _outcomeForObservation(
    operation: ShutdownOperation,
    observation: TaskShutdownObservation,
  ): TaskLifecycleOutcome {
    const facts = {
      terminal: operation.initialIds.filter(id => !this.executingTasks.has(id)),
      failures: observation.failures,
      recoveryRefs: observation.recoveryRefs,
    };
    if (observation.work === 'quiesced') {
      return { kind: 'converged', aborted: operation.aborted, ...facts };
    }
    const pending = Array.from(this.executingTasks.keys());
    if (observation.work === 'unknown') return { kind: 'unknown', pending, ...facts };
    return { kind: 'timed_out', pending, ...facts };
  }

  async shutdown(timeoutMs: number = SHUTDOWN_DEFAULT_TIMEOUT_MS): Promise<TaskLifecycleOutcome> {
    const handle = this.requestShutdown();
    const operation = this.shutdownOperation!;
    let snapshot = handle.snapshot();
    if (snapshot.work !== 'active') return this._outcomeForObservation(operation, snapshot);

    let timer: TimerHandle | undefined;
    try {
      await Promise.race([
        handle.completion,
        new Promise<void>(resolve => {
          timer = systemClock.scheduleAfter(Math.max(0, timeoutMs), resolve);
        }),
      ]);
    } finally {
      // Whichever side wins, the observer timer is cleaned without aborting or
      // releasing any owner work. Later callers observe the same handle.
      if (timer !== undefined) timer.cancel();
    }
    snapshot = handle.snapshot();
    if (snapshot.work === 'active') {
      try {
        emitShutdownTimeout(this.auditWriter);
        this.auditWriter.write(
          TASK_AUDIT_EVENTS.SHUTDOWN_PENDING,
          'phase=observation_timeout',
          `pending=${snapshot.pending.join(',')}`,
          `failures=${snapshot.failures.length}`,
          `recovery_refs=${snapshot.recoveryRefs.join(',')}`,
        );
      } catch (error) {
        // silent: timeout audit failure is retained before refreshing the shutdown snapshot.
        this._recordFailure('shutdown_timeout_audit', error);
        snapshot = handle.snapshot();
      }
    }
    return this._outcomeForObservation(operation, snapshot);
  }
}

// ─── Phase 1206 Step A: prepared identity helpers ─────────────────────────────

function stripTaskIdentityFields(
  task: SubAgentTask,
): Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'> {
  // R1 adds completionProtocol/deliveryMode as protocol metadata on every new
  // task. They are not caller identity payload: replaying the same prepared
  // schedule must hash the same regardless of whether the winner was written
  // before or after R1, and regardless of its delivery mode.
  const {
    id: _id,
    shortId: _shortId,
    createdAt: _createdAt,
    completionProtocol: _completionProtocol,
    deliveryMode: _deliveryMode,
    ...rest
  } = task;
  return rest as Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>;
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJsonStringify).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const pairs = keys.map(k => `${JSON.stringify(k)}:${canonicalJsonStringify((value as Record<string, unknown>)[k])}`);
  return '{' + pairs.join(',') + '}';
}

/** R1 protocol metadata is assigned by ATS, never part of prepared identity. */
function stripProtocolMetadataFields(
  payload: Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>,
): Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'> {
  const { completionProtocol: _completionProtocol, deliveryMode: _deliveryMode, ...rest } = payload;
  return rest as Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>;
}

function hashTaskPayload(payload: Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>): string {
  return sha256Hex(canonicalJsonStringify(payload));
}

/** Phase 1902 Step D: writeExclusive (O_EXCL) 冲突检测 —— 对称 contract/creation.ts 的本地 helper。 */
function isAlreadyExists(err: unknown): boolean {
  return err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EEXIST';
}

/**
 * Phase 1904 Step D: 跨 lifecycle 稳定身份 claim —— 不随
 * pending→running→done/failed move，是同一 prepared fullId 的唯一原子创建点。
 * 只表达 fullId task identity（hash 比对），不解释业务 payload。
 */
interface PreparedTaskIdentityClaim {
  schema_version: 1;
  id: FullTaskId;
  shortId: ShortTaskId;
  payloadHash: string;
  createdAt: string;
}

type PreparedClaimReadResult =
  | { kind: 'absent' }
  | { kind: 'ok'; claim: PreparedTaskIdentityClaim }
  | { kind: 'corrupt'; reason: string };


/**
 * AsyncTaskSystem 工厂函数。签名与 constructor 1:1；纯透传不加工。
 *
 * 调用方：Assembly。
 * 不调 initialize / startDispatch——业务动作归 Runtime（见 l4_task_system.md §2 "#2 归属辨析"）。
 */
export function createAsyncTaskSystem(
  clawDir: string,
  fs: FileSystem,
  options: AsyncTaskSystemOptions,
): AsyncTaskSystem {
  return new AsyncTaskSystem(clawDir, fs, options);
}
