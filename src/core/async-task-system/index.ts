// phase 471: constants barrel re-export
export {
  DEFAULT_MAX_CONCURRENT_TASKS,
  ASYNC_EXEC_SOFT_TIMEOUT_MS,
} from './constants.js';

/**
 * @module L4.AsyncTaskSystem
 * Task system exports
 */

export { AsyncTaskSystem, createAsyncTaskSystem } from './system.js';
// phase 1790: 取消业务语义 owner typed outcome（pending 通知失败显式可观察）
export type { CancelOutcome } from './system.js';
export { PersistentShortIdIndex } from './short-id-index.js';
export { validateTaskShape } from './task-corrupt-helpers.js';
export { ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES } from './inbox-formatter.js';
export type {
  SubAgentTask,
  PreparedSubagentSchedule,
  SubAgentTaskScheduler,
  PreparedSubAgentTaskScheduler,
  AsyncTaskRuntimeLifecycle,
  TaskLifecycleOutcome,
  TaskShutdownFailure,
  TaskShutdownObservation,
  TaskShutdownHandle,
  AbortRequestOutcome,
  TaskId,
  FullTaskId,
  ShortTaskId,
  TaskIdResolver,
  ShortIdIndex,
  RunningTaskView,
  TaskExecutionPort,
  TaskExecutionRef,
  TaskExecutionObserver,
  TaskExecutionObservation,
  TaskExecutionView,
  TaskExecutionIdentity,
  TaskExecutionQuery,
  TaskExecutionLocation,
  TaskExecutionStartRequest,
  TaskExecutionResumeRequest,
  TaskExecutionRecoveryReadiness,
  TaskExecutionLink,
  TaskExecutionState,
  TaskSourceOutcome,
  TaskSourceOutcomeKind,
  TaskRecoveryFact,
  TaskStopReceipt,
  TaskStopRequest,
  TaskStopQuery,
  TaskStopObservation,
  TaskStopDurability,
  TaskStopRequestFact,
  TaskStopAcknowledgementFact,
  TaskSharedRecovery,
  TaskSharedRecoveryDecision,
  TaskExecutionInputEnvelope,
  TaskExecutionInputStore,
  LegacyExecutionInputDeclaration,
  LegacyExecutionInputPreparation,
  UnpreparedExecutionInput,
  CommitPreparedExecutionInput,
  PreparedExecutionInputRecord,
  DeliverySink,
  TaskDeliveryRuntime,
  TaskDeliveryDriverLifecycle,
  TaskTerminalCompletionPort,
  TaskTerminalDispositionName,
} from './types.js';
export { makeShortTaskId, makeFullTaskId, deriveShortIdFromTaskId } from './types.js';
// phase 1863 (AT-D11)：反序列化入口（宽容读）+ legacy 采纳（读路径专用）
export { readFullTaskId, readShortTaskId, adoptLegacyFullTaskId, adoptLegacyShortTaskId } from './types.js';
export type { PostProcessor } from './post-processors/types.js';
export type { ProcessedTaskResult, JsonValue, TaskCompletionResult } from './result-delivery-types.js';

// Phase 2296 Step C: v2 completion authority, commit receipt and per-task queue.
export { TaskMutationQueue } from './task-mutation-queue.js';
export { createTaskCompletionCommitter } from './completion-commit.js';
export type {
  CompletionCommitReceipt,
  CompletionCommitStage,
  TaskCompletionCommitOptions,
  TaskCompletionCommitter,
  TaskCompletionCommitterDeps,
  TaskCompletionQueueState,
} from './completion-commit.js';
export {
  TASK_COMPLETION_SCHEMA_VERSION,
  TASK_COMPLETION_TERMINALS,
  TASK_COMPLETION_DISPOSITIONS,
  TASK_COMPLETION_DELIVERIES,
  TaskCompletionRecordSchema,
  validateTaskCompletionResult,
  readTaskCompletionRecord,
  writeTaskCompletionRecord,
  confirmTaskCompletionDurability,
  sameTaskCompletionAuthority,
  completionEnvelopePath,
} from './processed-result-store.js';
export type {
  TaskCompletionRecord,
  TaskCompletionRecordResult,
  TaskCompletionTerminal,
  TaskCompletionDisposition,
  TaskCompletionDelivery,
  TaskCompletionDiagnostic,
  TaskCompletionValidation,
} from './processed-result-store.js';

// phase 1863 (AT-D10) 收口：processed-result-store 机制面内化（barrel 撤出）——
// ProcessedResultStore/createProcessedResultStore/ProcessedTaskResultSchema/3 错误类
// 由模块内与测试经深链消费（无 barrel 消费方）；需要时经 owner 面再开。

// phase 1863 (AT-D10) 收口：envelope 文件名机制面内化（POST_PROCESS_INPUT_FILE/
// RESULT_META_FILE/RESULT_ENVELOPE_FILE 由深链消费）；
// TASKS_QUEUES_* 保留（装配布局/权限/CLI 读路径依赖；收窄候选登记于 barrel 锁注释）。
export {
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASK_SNAPSHOT_IGNORE,  // phase 693 Step B
} from './dirs.js';

export { classifyTaskError } from './_helpers.js';
export { createStandardDeliverySink } from './result-delivery.js';
// phase 1863 (AT-D5)：executor adapter 消费面（执行留痕 + shortId 派生）
export { emitHandlerFailed } from './audit-emit.js';
export { taskShortId } from './types.js';

// phase 481: TASK_AUDIT_EVENTS barrel re-export
export { TASK_AUDIT_EVENTS } from './audit-events.js';
// phase 485: task-schemas type barrel re-export
// phase 1863 (AT-D10) 收口：SummonDecisionMetadata 内化（零外部消费；1866 summon 面需要时再开）
export type { LegacySummonDecisionV1 } from './task-schemas.js';

// phase 1130: typed audit emit functions
// phase 1302: 32 个 emit* 符号在 src + tests 中经 barrel 消费全为 0；撤销 phase 132 wildcard。
// audit-emit.js 仍由模块内文件深链消费，barrel 不再对外 re-export。




// phase 843: migrated exec task query API
export { listMigratedExecTasks } from './list-migrated-exec.js';
export type { MigratedExecTaskInfo, TaskReadError } from './list-migrated-exec.js';

// phase 1758: task queue 最小只读 capability（STATUS-TASK-QUEUE-OWNER-BYPASS 修复）
export { readTaskQueueCounts } from './task-queue-snapshot.js';
export type { TaskQueueCounts } from './task-queue-snapshot.js';

// phase 1872 Step D: task 单条只读查询（assembly-async-task-storage-bypass 收口）
// Phase 2296 Step K: owner-only list/query view for the CLI; never reads private
// queue schema outside ATS.
export {
  loadSubAgentTask,
  createTaskCompletionReader,
  queryTaskCompletion,
  listTaskCompletions,
  resolveFullTaskIdForQuery,
} from './task-query.js';
export type {
  TaskCompletionContent,
  TaskCompletionRead,
  TaskCompletionReader,
  TaskCompletionDeliveryState,
  TaskCompletionView,
  TaskCompletionList,
  TaskCompletionListError,
  TaskCompletionViewQueueState,
  TaskCompletionResultState,
  TaskCompletionAttemptView,
  TaskCompletionHistoryEntry,
  TaskCancellationView,
  TaskCancellationState,
} from './task-query.js';
// phase 1879 Step C: task result 目录存在性查询（results 命名空间布局归 owner）
export { resolveTaskResultDir } from './task-query.js';

// Phase 2296 Step B: root queue protocol admission / rollback baseline.
// Phase 2296 Step I: explicit legacy -> v2 completion migration (capability).
export {
  MIGRATION_DIR,
  MIGRATION_MANIFEST_FILE,
  MIGRATION_TASK_FILE,
  MIGRATION_ENVELOPE_FILE,
  MIGRATION_TRANSITION_FILE,
  migrateLegacyTaskToV2,
} from './completion-migration.js';
export type {
  LegacyTaskMigrationDeps,
  LegacyTaskMigrationInput,
  LegacyTaskMigrationResult,
} from './completion-migration.js';

// Phase 2296 Step H: ATS-generated terminal disposition texts (M05).
export {
  CANCELLED_BEFORE_EXECUTION_TEXT,
  CANCELLED_WAITING_TEXT,
  START_FAILED_PREFIX,
  WAIT_EXPIRED_PREFIX,
  cancelledBeforeExecutionResult,
  cancelledWhileWaitingResult,
  overflowResult,
  startFailureResult,
  waitExpiredResult,
  cancelledResult,
} from './terminal-disposition.js';

// Phase 2296 Step G: shared migrated-exec completion adapter (live/recovery).
export { toMigratedTaskCompletion } from './migrated-exec-result.js';
export type {
  MigratedExecTaskDisposition,
  MigratedTaskCompletion,
  MigratedTaskCompletionOutcome,
} from './migrated-exec-result.js';

// Phase 2296 Step F: producer-side v2 completion adapters (opt-in until activation).
export {
  createUnifiedCompletionPort,
  toolResultToCompletion,
  thrownExecutionToCompletion,
  processedToCompletion,
  subagentTerminalOptions,
} from './unified-producer.js';
export type {
  UnifiedCompletionPort,
  UnifiedCompletionPortDeps,
} from './unified-producer.js';

// Phase 2296 Step E: delivery driver and durable attempt/submission records.
export { DeliveryDriver, createDeliveryDriver } from './delivery-driver.js';
export type {
  DeliveryDriverDeps,
  DeliveryDriverObservation,
  DeliveryHeldWork,
} from './delivery-driver.js';
export {
  DELIVERY_BACKOFF_BASE_MS,
  DELIVERY_BACKOFF_CAP_MS,
  DELIVERY_ERROR_RECHECK_MS,
  DELIVERY_MAX_CONCURRENT_PACKETS,
} from './delivery-driver.js';
export {
  DELIVERY_BEGIN_FILE,
  DELIVERY_OUTCOME_FILE,
  DELIVERY_SUBMISSION_FILE,
  projectDeliveryError,
  readDeliveryAttempts,
  readDeliverySubmission,
} from './delivery-attempt-store.js';
export type {
  DeliveryBeginRecord,
  DeliveryOutcomeRecord,
  DeliverySubmissionRecord,
  DeliveryAttemptsRead,
  DeliverySubmissionRead,
  DeliveryErrorProjection,
  DiagnosticValue,
  DeliveryOperation,
} from './delivery-attempt-store.js';

// Phase 2296 Step D: immutable packet authority, allocation, and message shape.
export {
  DELIVERY_PACKETS_DIR,
  deliveryPacketDir,
  deliveryPacketPath,
  readDeliveryPacket,
  scanDeliveryPackets,
  publishDeliveryPacket,
  confirmDeliveryPacket,
  createDeliveryPacketPreparer,
  PacketAllocationUnknownError,
  PacketMemberConflictError,
  PacketPublishConflictError,
  PacketSourceInvalidError,
  PacketUnrepresentableError,
} from './delivery-packet-store.js';
export type {
  DeliveryPacket,
  DeliveryPacketMember,
  DeliveryPacketPreparer,
  DeliveryPacketPreparerDeps,
  PacketPreparation,
  DeliveryPacketRead,
  DeliveryPacketScan,
} from './delivery-packet-store.js';
export {
  ATS_DELIVERY_BUDGET_BYTES,
  DELIVERY_SUMMARY_MAX_CODE_POINTS,
  DELIVERY_BATCH_MAX_ITEMS,
  DELIVERY_RESULT_NOTE,
  DELIVERY_BATCH_NOTICE,
  summarizeDeliveryResult,
  deliveryResultRef,
  deliveryPriority,
  buildInlineDeliveryItem,
  buildReferencedDeliveryItem,
  buildDeliveryItemView,
  buildSingleMessageContent,
  buildBatchMessageContent,
  buildDeliveryInboxMessage,
  ensureDeliveryResultReference,
  readDeliveryResultReference,
  DeliveryReferenceError,
} from './delivery-message.js';
export type {
  DeliveryItemInput,
  DeliveryItem,
  InlineDeliveryItem,
  ReferencedDeliveryItem,
  DeliveryItemView,
  DeliveryPriority,
} from './delivery-message.js';

export {
  TASKS_QUEUES_PROTOCOL_FILE,
  QUEUE_PROTOCOL_SUPPORTED_VERSION,
  QueueProtocolUnsupportedError,
  QueueProtocolUnavailableError,
  readQueueProtocol,
  assertQueueProtocol,
  activateQueueProtocol,
  requireActivatedQueueProtocol,
} from './queue-protocol.js';
export type { QueueProtocolVersion, QueueProtocolReadResult } from './queue-protocol.js';

// phase 1321: async-task-system 自有 stream 事件 const（分层拆件、恢复 1312 删的名）
export { STREAM_TASK_EVENTS } from './stream-events.js';

// Phase 1933 Step E：ATS 持久等待事实面（共享 LLM 故障等待的持久化/恢复契约）
export { LLM_WAIT_FILE, persistLLMWait, loadLLMWait, clearLLMWait } from './llm-wait-state.js';
export type { LLMWaitFact, LLMWaitGate, LLMWaitLoadResult, LLMWaitExecutionIdentity } from './llm-wait-state.js';

// Phase 2302 Step D: ATS-owned cancel target and automatic cancellation recovery.
export {
  CANCEL_TARGET_FILE,
  cancelTargetPath,
  readCancelTarget,
  persistCancelTarget,
} from './cancel-target.js';
export type {
  CancelTarget,
  CancelTargetRead,
  CancelTargetPersist,
} from './cancel-target.js';
export {
  CANCELLATION_ATTEMPTS_DIR,
  CANCELLATION_RECHECK_CAP_MS,
  CANCELLATION_ERROR_RECHECK_MS,
  cancellationAttemptsDir,
  nextBackoffMs,
  persistCancellationObservation,
  readLatestCancellationObservation,
  resolveCancellationTarget,
  persistResolvedCancelTarget,
} from './cancellation-recovery.js';
export type {
  CancellationObservationRecord,
  CancellationObservationState,
  CancellationRead,
  BindCancellationTargetResult,
} from './cancellation-recovery.js';
export { CancellationDriver, createCancellationDriver } from './cancellation-driver.js';
export type { CancellationDriverDeps, CancellationDriverObservation } from './cancellation-driver.js';
export { consumeObservedTaskOutcome } from './subagent-executor.js';
export type { ConsumeObservedOutcomeDeps, ObservedOutcomeConsumption, ObservedOutcomeSource } from './subagent-executor.js';

// Phase 2248 F: owner-bound immutable input migration and deterministic link path.
export {
  EXECUTION_INPUT_FILE,
  ExecutionInputStoreError,
  createExecutionInputStore,
} from './execution-input-store.js';
export type { ExecutionInputStoreErrorCode } from './execution-input-store.js';
export { EXECUTION_LINK_FILE } from './execution-consumer.js';
