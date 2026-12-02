/**
 * phase 1863 (AT-D10)：AsyncTaskSystem barrel 公共面锁。
 *
 * 公共面 = owner API 四族（schedule / cancel / query / lifecycle）+ 装配接线必要面 +
 * 跨模块读路径常量（登记于保留项）；机制面（result-store 实现、envelope 文件名等）内化。
 * 锁语义：白名单 == 实际导出（增删导出必须同步本表并附理由）。
 * 禁止：wildcard re-export、导出别名回流。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');
const BARREL = 'src/core/async-task-system/index.ts';

/**
 * phase 1863 (AT-D10) 白名单（四族 + 接线/能力面；分组注记裁决依据）：
 * - schedule：AsyncTaskSystem/createAsyncTaskSystem + 调度 capability 类型族 + PostProcessor 注册面
 * - cancel：CancelOutcome/AbortRequestOutcome/TaskLifecycleOutcome + AsyncTaskRuntimeLifecycle
 * - query：listMigratedExecTasks 族 + readTaskQueueCounts(1758 最小只读能力) + RunningTaskView + TaskIdResolver
 * - lifecycle/执行交付面：TaskExecutionPort/DeliverySink 族 + 输入迁移面 + ProcessedTaskResult + classifyTaskError
 * - id 契约：make/read/adopt/derive 工厂族 + taskShortId + brand 类型
 * - 装配接线：PersistentShortIdIndex/validateTaskShape/createStandardDeliverySink/emitHandlerFailed/常量
 * - 跨模块读路径：TASKS_QUEUES_* + TASK_SNAPSHOT_IGNORE（装配布局/权限/CLI；收窄候选，未收窄前锁内登记）
 * - 审计/事件注册面：TASK_AUDIT_EVENTS、STREAM_TASK_EVENTS（AT-D10 §5 明确不动）
 * - legacy 契约：LegacySummonDecisionV1（summon-verify-policy 消费；SummonDecisionMetadata 已内化）
 */
// Phase 2296 Step L: the barrel already exposes the B-J completion/delivery/
// query surface; the lock below keeps the full surface explicit (no wildcard).
const ALLOWED_EXPORTS: readonly string[] = [
  'ASYNC_EXEC_SOFT_TIMEOUT_MS',
  'ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES',
  'ATS_DELIVERY_BUDGET_BYTES',
  'AbortRequestOutcome',
  'AsyncTaskRuntimeLifecycle',
  'AsyncTaskSystem',
  'CANCELLED_BEFORE_EXECUTION_TEXT',
  'CANCELLED_WAITING_TEXT',
  'CancelOutcome',
  'CommitPreparedExecutionInput',
  'CompletionCommitReceipt',
  'CompletionCommitStage',
  'DEFAULT_MAX_CONCURRENT_TASKS',
  'DELIVERY_BACKOFF_BASE_MS',
  'DELIVERY_BACKOFF_CAP_MS',
  'DELIVERY_BATCH_MAX_ITEMS',
  'DELIVERY_BATCH_NOTICE',
  'DELIVERY_BEGIN_FILE',
  'DELIVERY_ERROR_RECHECK_MS',
  'DELIVERY_MAX_CONCURRENT_PACKETS',
  'DELIVERY_OUTCOME_FILE',
  'DELIVERY_PACKETS_DIR',
  'DELIVERY_RESULT_NOTE',
  'DELIVERY_SUBMISSION_FILE',
  'DELIVERY_SUMMARY_MAX_CODE_POINTS',
  'DeliveryAttemptsRead',
  'DeliveryBeginRecord',
  'DeliveryDriver',
  'DeliveryDriverDeps',
  'DeliveryDriverObservation',
  'DeliveryErrorProjection',
  'DeliveryHeldWork',
  'DeliveryItem',
  'DeliveryItemInput',
  'DeliveryItemView',
  'DeliveryOperation',
  'DeliveryOutcomeRecord',
  'DeliveryPacket',
  'DeliveryPacketMember',
  'DeliveryPacketPreparer',
  'DeliveryPacketPreparerDeps',
  'DeliveryPacketRead',
  'DeliveryPacketScan',
  'DeliveryPriority',
  'DeliveryReferenceError',
  'DeliverySink',
  'DeliverySubmissionRead',
  'DeliverySubmissionRecord',
  'DiagnosticValue',
  'EXECUTION_INPUT_FILE',
  'EXECUTION_LINK_FILE',
  'ExecutionInputStoreError',
  'ExecutionInputStoreErrorCode',
  'FullTaskId',
  'InlineDeliveryItem',
  'JsonValue',
  'LLMWaitExecutionIdentity',
  'LLMWaitFact',
  'LLMWaitGate',
  'LLMWaitLoadResult',
  'LLM_WAIT_FILE',
  'LegacyExecutionInputDeclaration',
  'LegacyExecutionInputPreparation',
  'LegacySummonDecisionV1',
  'LegacyTaskMigrationDeps',
  'LegacyTaskMigrationInput',
  'LegacyTaskMigrationResult',
  'MIGRATION_DIR',
  'MIGRATION_ENVELOPE_FILE',
  'MIGRATION_MANIFEST_FILE',
  'MIGRATION_TASK_FILE',
  'MIGRATION_TRANSITION_FILE',
  'MigratedExecTaskDisposition',
  'MigratedExecTaskInfo',
  'MigratedTaskCompletion',
  'MigratedTaskCompletionOutcome',
  'PacketAllocationUnknownError',
  'PacketMemberConflictError',
  'PacketPreparation',
  'PacketPublishConflictError',
  'PacketSourceInvalidError',
  'PacketUnrepresentableError',
  'PersistentShortIdIndex',
  'PostProcessor',
  'PreparedExecutionInputRecord',
  'PreparedSubAgentTaskScheduler',
  'PreparedSubagentSchedule',
  'ProcessedTaskResult',
  'QUEUE_PROTOCOL_SUPPORTED_VERSION',
  'QueueProtocolReadResult',
  'QueueProtocolUnavailableError',
  'QueueProtocolUnsupportedError',
  'QueueProtocolVersion',
  'ReferencedDeliveryItem',
  'RunningTaskView',
  'START_FAILED_PREFIX',
  'STREAM_TASK_EVENTS',
  'ShortIdIndex',
  'ShortTaskId',
  'SubAgentTask',
  'SubAgentTaskScheduler',
  'TASKS_QUEUES_DONE_DIR',
  'TASKS_QUEUES_FAILED_DIR',
  'TASKS_QUEUES_PENDING_DIR',
  'TASKS_QUEUES_PROTOCOL_FILE',
  'TASKS_QUEUES_RESULTS_DIR',
  'TASKS_QUEUES_RUNNING_DIR',
  'TASK_AUDIT_EVENTS',
  'TASK_COMPLETION_DELIVERIES',
  'TASK_COMPLETION_DISPOSITIONS',
  'TASK_COMPLETION_SCHEMA_VERSION',
  'TASK_COMPLETION_TERMINALS',
  'TASK_SNAPSHOT_IGNORE',
  'TaskCompletionAttemptView',
  'TaskCompletionCommitOptions',
  'TaskCompletionCommitter',
  'TaskCompletionCommitterDeps',
  'TaskCompletionDelivery',
  'TaskCompletionDeliveryState',
  'TaskCompletionDiagnostic',
  'TaskCompletionDisposition',
  'TaskCompletionHistoryEntry',
  'TaskCompletionList',
  'TaskCompletionListError',
  'TaskCompletionQueueState',
  'TaskCompletionRead',
  'TaskCompletionReader',
  'TaskCompletionRecord',
  'TaskCompletionRecordResult',
  'TaskCompletionRecordSchema',
  'TaskCompletionResult',
  'TaskCompletionResultState',
  'TaskCompletionTerminal',
  'TaskCompletionValidation',
  'TaskCompletionView',
  'TaskCompletionViewQueueState',
  'TaskDeliveryDriverLifecycle',
  'TaskDeliveryRuntime',
  'TaskExecutionIdentity',
  'TaskExecutionInputEnvelope',
  'TaskExecutionInputStore',
  'TaskExecutionLink',
  'TaskExecutionLocation',
  'TaskExecutionObservation',
  'TaskExecutionObserver',
  'TaskExecutionPort',
  'TaskExecutionQuery',
  'TaskExecutionRecoveryReadiness',
  'TaskExecutionRef',
  'TaskExecutionResumeRequest',
  'TaskExecutionStartRequest',
  'TaskExecutionState',
  'TaskExecutionView',
  'TaskId',
  'TaskIdResolver',
  'TaskLifecycleOutcome',
  'TaskMutationQueue',
  'TaskQueueCounts',
  'TaskReadError',
  'TaskRecoveryFact',
  'TaskSharedRecovery',
  'TaskSharedRecoveryDecision',
  'TaskShutdownFailure',
  'TaskShutdownHandle',
  'TaskShutdownObservation',
  'TaskSourceOutcome',
  'TaskSourceOutcomeKind',
  'TaskStopReceipt',
  'TaskTerminalCompletionPort',
  'TaskTerminalDispositionName',
  'UnifiedCompletionPort',
  'UnifiedCompletionPortDeps',
  'UnpreparedExecutionInput',
  'WAIT_EXPIRED_PREFIX',
  'activateQueueProtocol',
  'adoptLegacyFullTaskId',
  'adoptLegacyShortTaskId',
  'assertQueueProtocol',
  'buildBatchMessageContent',
  'buildDeliveryInboxMessage',
  'buildDeliveryItemView',
  'buildInlineDeliveryItem',
  'buildReferencedDeliveryItem',
  'buildSingleMessageContent',
  'cancelledBeforeExecutionResult',
  'cancelledResult',
  'cancelledWhileWaitingResult',
  'classifyTaskError',
  'clearLLMWait',
  'completionEnvelopePath',
  'confirmDeliveryPacket',
  'confirmTaskCompletionDurability',
  'createAsyncTaskSystem',
  'createDeliveryDriver',
  'createDeliveryPacketPreparer',
  'createExecutionInputStore',
  'createStandardDeliverySink',
  'createTaskCompletionCommitter',
  'createTaskCompletionReader',
  'createUnifiedCompletionPort',
  'deliveryPacketDir',
  'deliveryPacketPath',
  'deliveryPriority',
  'deliveryResultRef',
  'deriveShortIdFromTaskId',
  'emitHandlerFailed',
  'ensureDeliveryResultReference',
  'listMigratedExecTasks',
  'listTaskCompletions',
  'loadLLMWait',
  'loadSubAgentTask',
  'makeFullTaskId',
  'makeShortTaskId',
  'migrateLegacyTaskToV2',
  'overflowResult',
  'persistLLMWait',
  'processedToCompletion',
  'projectDeliveryError',
  'publishDeliveryPacket',
  'queryTaskCompletion',
  'readDeliveryAttempts',
  'readDeliveryPacket',
  'readDeliveryResultReference',
  'readDeliverySubmission',
  'readFullTaskId',
  'readQueueProtocol',
  'readShortTaskId',
  'readTaskCompletionRecord',
  'readTaskQueueCounts',
  'requireActivatedQueueProtocol',
  'resolveFullTaskIdForQuery',
  'resolveTaskResultDir',
  'sameTaskCompletionAuthority',
  'scanDeliveryPackets',
  'startFailureResult',
  'subagentTerminalOptions',
  'summarizeDeliveryResult',
  'taskShortId',
  'thrownExecutionToCompletion',
  'toMigratedTaskCompletion',
  'toolResultToCompletion',
  'validateTaskCompletionResult',
  'validateTaskShape',
  'waitExpiredResult',
  'writeTaskCompletionRecord',
].sort();

function collectBarrelExports(source: string): { names: string[]; wildcard: boolean; aliases: string[] } {
  const names = new Set<string>();
  const aliases: string[] = [];
  // 去注释后再解析（export 块内允许行内注释，如 `TASK_SNAPSHOT_IGNORE,  // phase 693 Step B`）
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  for (const m of stripped.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.includes(' as ')) aliases.push(trimmed);
      names.add(trimmed.split(' as ').pop()!.trim());
    }
  }
  for (const m of stripped.matchAll(/export\s+(?:async\s+)?(?:function|const|class|interface|type)\s+(\w+)/g)) {
    names.add(m[1]);
  }
  const wildcard = /export\s+(?:type\s+)?\*\s+from/.test(stripped);
  return { names: [...names].sort(), wildcard, aliases };
}

describe('phase 1863 (AT-D10): AsyncTaskSystem barrel surface lock', () => {
  it('白名单 == 实际导出（增删导出必须同步白名单）', () => {
    const { names } = collectBarrelExports(read(BARREL));
    expect(names).toEqual([...ALLOWED_EXPORTS]);
  });

  it('无 wildcard re-export、无导出别名', () => {
    const { wildcard, aliases } = collectBarrelExports(read(BARREL));
    expect(wildcard).toBe(false);
    expect(aliases).toEqual([]);
  });

  it('机制面已内化（result-store / envelope 文件名不在 barrel）', () => {
    const source = read(BARREL);
    for (const internalized of [
      'createProcessedResultStore',
      'ProcessedResultStore',
      'ProcessedTaskResultSchema',
      'ProcessedResultReadError',
      'ProcessedResultCorruptError',
      'ProcessedResultUnsupportedVersionError',
      'POST_PROCESS_INPUT_FILE',
      'RESULT_META_FILE',
      'RESULT_ENVELOPE_FILE',
      'SummonDecisionMetadata',
    ]) {
      expect(source).not.toMatch(new RegExp(`export[^\\n]*\\b${internalized}\\b`));
    }
  });
});
