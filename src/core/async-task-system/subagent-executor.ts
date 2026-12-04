import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { MAX_POST_PROCESSOR_DEFERS } from './constants.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { type StreamLog, STREAM_FILE, createPerResourceStreamWriter } from '../../foundation/stream/index.js';
import { formatErr, sha256Hex } from '../../foundation/node-utils/index.js';


import { STREAM_TASK_EVENTS } from './stream-events.js';
import {
  emitTaskCompleted,
  emitHandlerFailed,
  emitResultWriteFailed,
  emitResultDeliveryFailed,
  emitRecoveryFailed,
  emitTaskPostProcessorMissing,
  emitLLMWaitPersisted,
  emitUncertainSideEffect,
} from './audit-emit.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';
import {
  TASKS_QUEUES_RESULTS_DIR,
  POST_PROCESS_INPUT_FILE,
} from './dirs.js';
import { createProcessedResultStore } from './processed-result-store.js';
import {
  confirmExistingRecordDurability,
  requireDurableRecordWrite,
} from './execution-durability.js';
import { persistLLMWait, readOrInitWaitDeadline, type LLMWaitFact } from './llm-wait-state.js';
import { consumeTaskExecution } from './execution-consumer.js';
import { readCancelIntent } from './cancel-intent.js';
import {
  deliverExecutionContextNotice,
  type ExecutionContextNoticeInbox,
} from './execution-context-notice.js';
import type { OwnedExecutionInputStore } from './execution-input-store.js';
import type { CompletionProcessingPort } from './completion-owner.js';

import type { ProcessedTaskResult } from './result-delivery-types.js';

import type { PostProcessor } from './post-processors/types.js';
import type { SubAgentTask, FullTaskId, DeliverySink, TaskExecutionOutcome, TaskExecutionPort, TaskExecutionRef, TaskSharedRecovery } from './types.js';
import { taskShortId } from './types.js';
import type { TaskId } from './types.js';
import {
  processedToCompletion,
  subagentTerminalOptions,
  type UnifiedCompletionPort,
} from './unified-producer.js';





/**
 * Unified completion is a package deal: a producer that can commit through the
 * fixed completion owner must also hold the owner's processing admission. The
 * legacy branch exists only when unified completion is absent; it is not an
 * optional fallback that can bypass a missing owner admission.
 */
export type UnifiedCompletionAdmission =
  | { readonly unifiedCompletion: UnifiedCompletionPort; readonly processing: CompletionProcessingPort }
  | { readonly unifiedCompletion?: undefined; readonly processing?: CompletionProcessingPort };

/**
 * phase 1863 (AT-D5)：deps 收窄为最小执行/交付面 + ATS 自有生命周期面。
 * 执行引用归注入的 TaskExecutionPort；交付归 DeliverySink；
 * 本接口只留 ATS 自有的持久化/处理器/生命周期能力。
 */
interface ExecuteSubAgentTaskDeps {
  fs: FileSystem;
  auditWriter: AuditLog;
  parentStreamLog?: StreamLog;
  postProcessors: Map<string, PostProcessor>;
  moveTaskToDone: (taskId: TaskId) => Promise<void>;
  moveTaskToFailed: (taskId: TaskId) => Promise<void>;
  /** True completion/reference consumption. */
  execution: TaskExecutionPort;
  inputStore: OwnedExecutionInputStore;
  sharedRecovery?: TaskSharedRecovery;
  onExecutionReference?: (ref: TaskExecutionRef) => void;
  /** phase 1863 (AT-D5)：最小交付面（装配注入）。 */
  deliverySink: DeliverySink;
  /** Construction-fixed self inbox; F2 uses only its asynchronous write method. */
  selfInbox?: ExecutionContextNoticeInbox;
  /**
   * Phase 1933 Step F：等待事实持久化后的进程内通知钩子（装配注入探针调度；
   * 通知语义——异常经 audit 留证，不影响任务状态）。
   */
  onWaitScheduled?: (fact: LLMWaitFact) => void;
}

type AdmittedExecuteSubAgentTaskDeps = ExecuteSubAgentTaskDeps & UnifiedCompletionAdmission;

/**
 * phase 1863 (AT-D14)：defer 来源可分辨——
 * `not_registered`=装配面缺失（initialize 后冻结 → 永久，terminal）；
 * `handler_deferred`=handler 内部 defer（有界重试）。
 */
export class PostProcessorDeferredError extends Error {
  constructor(message: string, readonly kind: 'not_registered' | 'handler_deferred') {
    super(message);
    this.name = 'PostProcessorDeferredError';
  }
}

/**
 * phase 1863 (AT-D14)：handler defer 累计上限（跨 live/recovery 的持久计数）。
 * Derivation: 3 = 与 MAX_RECOVERY_RETRIES 同型经验值（1 首跑 + 2 重试）；
 * 防 handler 永久 defer 使任务永留 running。
 */

/** phase 1863 (AT-D14)：defer 计数持久化路径（result 目录内，跨重启累计）。 */
const POST_PROCESS_DEFER_COUNT_PATH = (taskId: TaskId) =>
  `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/post-process.defer-count`;

/**
 * phase 1863 (AT-D14)：记录一次 defer（读-增-写，result 目录内持久化）。
 * 异常不改变 defer 语义（任务仍留 running 重试）——均经 audit 显式：
 * 读取非 ENOENT 失败按 0 起算（宁延后触顶、不误杀）；计数损坏按已达上限
 * （mirror retry-counter corrupt→terminal，防损坏计数致无限 defer）。
 */
export async function recordProcessorDefer(
  fs: FileSystem,
  auditWriter: AuditLog,
  task: SubAgentTask,
): Promise<number> {
  let count = 0;
  try {
    const raw = await fs.read(POST_PROCESS_DEFER_COUNT_PATH(task.id));
    const parsed = parseInt(raw, 10);
    if (Number.isNaN(parsed) || parsed < 0) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'defer_counter_corrupt',
        raw: auditWriter.preview(raw),
      });
      count = MAX_POST_PROCESSOR_DEFERS;
    } else {
      count = parsed;
    }
  } catch (err) {
    if (!isFileNotFound(err)) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'defer_counter_read_failed',
        error: formatErr(err),
      });
    }
  }
  count += 1;
  try {
    await fs.writeAtomic(POST_PROCESS_DEFER_COUNT_PATH(task.id), String(count));
  } catch (err) {
    emitResultWriteFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      context: 'defer_counter_write_failed',
      error: formatErr(err),
    });
  }
  return count;
}

function makeIdentityResult(content: string, isError: boolean): ProcessedTaskResult {
  return { schema_version: 1, content, isError };
}

/** Durable post-process input record (the authority for handler replay). */
export interface PostProcessInputRecord {
  readonly schema_version: 1;
  readonly content: string;
  readonly source_is_error: boolean;
}

function inputDiagnosticFromCause(cause: unknown): Record<string, unknown> {
  if (!(cause instanceof Error)) return { message: formatErr(cause) };
  const error = cause as NodeJS.ErrnoException;
  const record = cause as unknown as Record<string, unknown>;
  const fields = ['code', 'errno', 'syscall', 'path', 'dest'] as const;
  return {
    name: error.name,
    message: error.message,
    ...(fields.reduce<Record<string, unknown>>((acc, field) => {
      if (record[field] !== undefined) acc[field] = record[field];
      return acc;
    }, {})),
    ...(error.stack !== undefined ? { stack: error.stack } : {}),
  };
}

/**
 * A visible input is not automatically usable: parse errors, future versions and
 * conflicts are typed failures, never "absent". An absent input (ENOENT) is the
 * only case that authorizes a first write.
 */
export class PostProcessInputRecordError extends Error {
  readonly name = 'PostProcessInputRecordError';

  constructor(
    readonly path: string,
    readonly reason: 'read' | 'corrupt' | 'unsupported_version' | 'conflict',
    cause?: unknown,
    readonly candidateJson?: string,
  ) {
    super(JSON.stringify({
      path,
      reason,
      ...(candidateJson !== undefined ? { candidate: candidateJson } : {}),
      ...(cause !== undefined ? { cause: inputDiagnosticFromCause(cause) } : {}),
    }), cause !== undefined ? { cause } : undefined);
  }
}

/**
 * Read + validate + confirm the post-process input. Only the confirmed record is
 * returned; callers may not re-run the handler from an unconfirmed file.
 */
export async function readPostProcessInput(
  fs: FileSystem,
  taskResultDir: string,
): Promise<PostProcessInputRecord | undefined> {
  const inputPath = `${taskResultDir}/${POST_PROCESS_INPUT_FILE}`;
  let raw: string;
  try {
    raw = await fs.read(inputPath);
  } catch (err) {
    if (isFileNotFound(err)) return undefined;
    throw new PostProcessInputRecordError(inputPath, 'read', err);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new PostProcessInputRecordError(inputPath, 'corrupt', err);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PostProcessInputRecordError(inputPath, 'corrupt', new Error('post-process input is not a JSON object'));
  }
  const record = parsed as Record<string, unknown>;
  const version = record.schema_version;
  if (typeof version === 'number' && version !== 1) {
    throw new PostProcessInputRecordError(inputPath, 'unsupported_version', new Error(`unsupported schema_version=${version}`));
  }
  if (version !== 1) {
    throw new PostProcessInputRecordError(inputPath, 'corrupt', new Error('missing or non-numeric schema_version'));
  }
  if (typeof record.content !== 'string' || typeof record.source_is_error !== 'boolean') {
    throw new PostProcessInputRecordError(inputPath, 'corrupt', new Error('content/source_is_error shape mismatch'));
  }

  confirmExistingRecordDurability(fs, { kind: 'post_process_input', path: inputPath });
  return {
    schema_version: 1,
    content: record.content,
    source_is_error: record.source_is_error,
  };
}

export async function writePostProcessInput(
  fs: FileSystem,
  taskResultDir: string,
  content: string,
  sourceIsError: boolean,
): Promise<void> {
  const inputPath = `${taskResultDir}/${POST_PROCESS_INPUT_FILE}`;
  const candidate: PostProcessInputRecord = {
    schema_version: 1,
    content,
    source_is_error: sourceIsError,
  };

  const existing = await readPostProcessInput(fs, taskResultDir);
  if (existing !== undefined) {
    if (existing.content !== content || existing.source_is_error !== sourceIsError) {
      throw new PostProcessInputRecordError(
        inputPath,
        'conflict',
        undefined,
        JSON.stringify(candidate),
      );
    }
    return;
  }

  requireDurableRecordWrite(
    { kind: 'post_process_input', path: inputPath },
    await fs.writeAtomic(inputPath, JSON.stringify(candidate)),
  );
}

export async function applyPostProcessor(
  input: { content: string; sourceIsError: boolean },
  task: SubAgentTask,
  postProcessors: Map<string, PostProcessor>,
  fs: FileSystem,
  auditWriter: AuditLog,
  genericFailure: 'defer' | 'throw' = 'defer',
): Promise<ProcessedTaskResult> {
  if (!task.postProcessor) return makeIdentityResult(input.content, input.sourceIsError);
  const handler = postProcessors.get(task.postProcessor);
  if (!handler) {
    emitHandlerFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      context: 'postProcessor_not_found',
      name: task.postProcessor,
    });
    throw new PostProcessorDeferredError(`postProcessor "${task.postProcessor}" not registered`, 'not_registered');
  }
  try {
    return await handler(input, task, fs, auditWriter);
  } catch (handlerErr) {
    if (handlerErr instanceof PostProcessorDeferredError) throw handlerErr;
    const ctx = input.sourceIsError ? 'postProcessor_threw_error_path' : 'postProcessor_threw';
    emitHandlerFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      context: ctx,
      error: formatErr(handlerErr),
    });
    // R2B: the unified processing path must treat a generic throw as a possible
    // side effect, not a safe replay signal. Legacy callers keep the historical
    // bounded-defer contract until they migrate to completion admission.
    if (genericFailure === 'defer') {
      throw new PostProcessorDeferredError(formatErr(handlerErr), 'handler_deferred');
    }
    throw handlerErr;
  }
}

export interface ObservedOutcomeSource {
  readonly content: string;
  readonly sourceIsError: boolean;
}

export type ObservedOutcomeConsumption =
  | { readonly kind: 'held'; readonly reason: string }
  | {
      readonly kind: 'terminal';
      readonly outcome: 'done' | 'failed';
      readonly unifiedCommitted: boolean;
      readonly source: ObservedOutcomeSource;
      readonly errorCategory?: string;
    }
  | {
      readonly kind: 'committed';
      readonly unifiedCommitted: boolean;
      readonly source: ObservedOutcomeSource;
      readonly errorCategory?: string;
    };

interface ConsumeObservedOutcomeBase {
  readonly fs: FileSystem;
  readonly auditWriter: AuditLog;
  readonly postProcessors: Map<string, PostProcessor>;
  readonly deliverySink: DeliverySink;
  readonly selfInbox?: ExecutionContextNoticeInbox;
  readonly onWaitScheduled?: (fact: LLMWaitFact) => void;
}

export type ConsumeObservedOutcomeDeps = ConsumeObservedOutcomeBase & UnifiedCompletionAdmission;

/**
 * Phase 2302 Step D: shared outcome consumption. The live executor and the
 * restart cancellation recovery both call this entry after a real owner outcome
 * exists. It never calls execution.start/resume and never re-runs the tool.
 */
export async function consumeObservedTaskOutcome(
  task: SubAgentTask,
  execution: TaskExecutionOutcome,
  deps: ConsumeObservedOutcomeDeps,
  startedAtMs: number,
): Promise<ObservedOutcomeConsumption> {
  const { fs, auditWriter, postProcessors, deliverySink } = deps;
  const taskResultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
  let unifiedCommitted = false;

  let processingToken: string | undefined;
  const commitProcessorFailure = async (reason: string): Promise<boolean> => {
    const failureResult = { content: reason, isError: true, error: reason };
    const failureOptions = { terminal: 'failed' as const, disposition: 'execution_failed' as const, delivery: 'inbox' as const };
    let receipt;
    if (deps.processing !== undefined && processingToken !== undefined) {
      receipt = await deps.processing.completeProcessing(task, processingToken, failureResult, failureOptions);
    } else if (deps.unifiedCompletion !== undefined) {
      receipt = await deps.unifiedCompletion.commit(task, failureResult, failureOptions);
    } else {
      return false;
    }
    if (receipt.kind === 'committed') {
      unifiedCommitted = true;
      return true;
    }
    emitHandlerFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      context: 'unified_completion_not_committed',
      error: receipt.kind,
    });
    return false;
  };
  const processingHeld = async (reason: string, error?: unknown): Promise<ObservedOutcomeConsumption> => {
    if (deps.processing !== undefined && processingToken !== undefined) {
      try {
        await deps.processing.finishProcessingFailure(String(task.id), processingToken, error ?? new Error(reason));
      } catch (finishError) {
        emitRecoveryFailed(auditWriter, {
          taskId: task.id,
          context: 'post_process_failure_record',
          error: formatErr(finishError),
        });
      }
    }
    return { kind: 'held', reason };
  };

  if (execution.blocked) {
    auditWriter.write(
      TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_BLOCKED,
      `taskId=${task.id}`,
      `attemptId=${execution.blocked.execution.attemptId}`,
      `reason=${auditWriter.message(execution.blocked.content)}`,
      ...(execution.blocked.evidenceRef !== undefined ? [`evidenceRef=${execution.blocked.evidenceRef}`] : []),
    );
    await deliverExecutionContextNotice(
      { fs, auditWriter, selfInbox: deps.selfInbox },
      task,
      {
        code: execution.blocked.code,
        content: execution.blocked.content,
        evidenceRef: execution.blocked.evidenceRef ?? execution.blocked.execution.resultDir,
        execution: execution.blocked.execution,
      },
    );
    return { kind: 'held', reason: 'execution_context_blocked' };
  }

  if (execution.sourceIsError) {
    emitHandlerFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      parent: task.parentClawId,
      error: execution.content,
    });
  }
  const source: ObservedOutcomeSource = {
    content: execution.content,
    sourceIsError: execution.sourceIsError,
  };
  const execErrorCategory = execution.errorCategory;

  if (execution.waiting) {
    let waiting = execution.waiting;
    try {
      const deadlineInit = await readOrInitWaitDeadline(fs, taskResultDir, execution.waiting.expiresAt);
      if (deadlineInit.kind === 'repaired') {
        emitRecoveryFailed(auditWriter, {
          taskId: task.id,
          context: 'llm_wait_deadline_corrupt',
          error: deadlineInit.detail,
        });
      }
      if (deadlineInit.expiresAt < waiting.expiresAt) {
        waiting = { ...waiting, expiresAt: deadlineInit.expiresAt };
      }
    } catch (deadlineErr) {
      emitResultWriteFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'llm_wait_deadline',
        error: formatErr(deadlineErr),
      });
      return { kind: 'held', reason: 'llm_wait_deadline_failed' };
    }
    try {
      await persistLLMWait(fs, taskResultDir, waiting);
    } catch (waitErr) {
      emitResultWriteFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'llm_wait_persist',
        error: formatErr(waitErr),
      });
      return { kind: 'held', reason: 'llm_wait_persist_failed' };
    }
    emitLLMWaitPersisted(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      orchestratorInstance: waiting.orchestratorInstance,
      nextProbeAt: waiting.nextProbeAt,
    });
    try {
      deps.onWaitScheduled?.(waiting);
    } catch (hookErr) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'llm_wait_schedule_hook_failed',
        error: formatErr(hookErr),
      });
    }
    return { kind: 'held', reason: 'llm_waiting' };
  }

  if (execution.uncertain) {
    emitUncertainSideEffect(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      reason: execution.uncertain.reason,
    });
    return { kind: 'held', reason: 'uncertain_side_effect' };
  }

  if (deps.processing !== undefined) {
    const sourceDigest = sha256Hex(JSON.stringify({
      content: source.content,
      sourceIsError: source.sourceIsError,
      postProcessor: task.postProcessor ?? null,
    }));
    const admission = await deps.processing.beginProcessing(task, sourceDigest);
    if (admission.kind === 'owned') {
      return { kind: 'held', reason: `post_process_owned_${admission.state}` };
    }
    if (admission.kind === 'held') {
      return { kind: 'held', reason: admission.reason };
    }
    processingToken = admission.token;
  }

  try {
    await writePostProcessInput(fs, taskResultDir, source.content, source.sourceIsError);
  } catch (inputErr) {
    const held = await processingHeld('post_process_input_persist_failed', inputErr);
    emitResultWriteFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      context: 'post_process_input_persist',
      error: formatErr(inputErr),
    });
    return held;
  }

  const resultStore = createProcessedResultStore(fs);
  let existingEnvelope: ProcessedTaskResult | undefined;
  try {
    existingEnvelope = await resultStore.read(task.id);
  } catch (envelopeErr) {
    emitResultWriteFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      context: 'envelope_read_failed',
      error: formatErr(envelopeErr),
    });
    return processingHeld('envelope_read_failed', envelopeErr);
  }

  let envelope: ProcessedTaskResult;
  if (existingEnvelope !== undefined) {
    envelope = existingEnvelope;
  } else {
    try {
      envelope = await applyPostProcessor(
        source, task, postProcessors, fs, auditWriter,
        deps.processing !== undefined ? 'throw' : 'defer',
      );
    } catch (processorErr) {
      if (processorErr instanceof PostProcessorDeferredError) {
        if (processorErr.kind === 'not_registered') {
          emitTaskPostProcessorMissing(auditWriter, {
            fullTaskId: task.id as FullTaskId,
            shortTaskId: taskShortId(task),
            processorName: task.postProcessor ?? '',
            reason: 'not_registered',
          });
          const committed = await commitProcessorFailure(processorErr.message);
          return {
            kind: 'terminal', outcome: 'failed', unifiedCommitted: committed,
            source, ...(execErrorCategory !== undefined ? { errorCategory: execErrorCategory } : {}),
          };
        }
        let deferCount: number;
        let exhausted = false;
        if (deps.processing !== undefined && processingToken !== undefined) {
          const disposition = await deps.processing.finishProcessingDefer(
            String(task.id), processingToken, processorErr.message);
          if (disposition.kind === 'held') {
            emitRecoveryFailed(auditWriter, {
              taskId: task.id,
              context: 'post_process_defer_record',
              error: disposition.reason,
            });
            return { kind: 'held', reason: 'post_process_defer_unconfirmed' };
          }
          deferCount = disposition.count;
          exhausted = disposition.kind === 'exhausted';
        } else {
          deferCount = await recordProcessorDefer(fs, auditWriter, task);
          exhausted = deferCount >= MAX_POST_PROCESSOR_DEFERS;
        }
        if (exhausted) {
          emitTaskPostProcessorMissing(auditWriter, {
            fullTaskId: task.id as FullTaskId,
            shortTaskId: taskShortId(task),
            processorName: task.postProcessor ?? '',
            reason: 'defer_bounded',
          });
          const committed = await commitProcessorFailure(processorErr.message);
          return {
            kind: 'terminal', outcome: 'failed', unifiedCommitted: committed,
            source, ...(execErrorCategory !== undefined ? { errorCategory: execErrorCategory } : {}),
          };
        }
        auditWriter.write(
          TASK_AUDIT_EVENTS.POST_PROCESSOR_DEFERRED,
          `taskId=${task.id}`,
          `reason=${auditWriter.message(processorErr.message)}`,
          `deferCount=${deferCount}`,
        );
        return { kind: 'held', reason: 'post_processor_deferred' };
      }
      return processingHeld('post_process_failure', processorErr);
    }

    if (deps.unifiedCompletion === undefined) {
      try {
        await resultStore.commit(task.id, envelope);
      } catch (commitErr) {
        emitResultWriteFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          context: 'envelope_commit_failed',
          error: formatErr(commitErr),
        });
        return { kind: 'held', reason: 'envelope_commit_failed' };
      }
    }
  }
  let outcome: 'done' | 'failed' | undefined;
  if (deps.unifiedCompletion !== undefined) {
    // The owner capture is synchronous and happens on the next call: no
    // projection, no audit and no post-return disk work may run before it.
    // Interrupted classification is the one input that still needs an owner
    // fact; a failure to read it holds instead of guessing completion.
    let cancellation = false;
    if (execution.sourceKind === 'interrupted') {
      try {
        cancellation = await readCancelIntent(fs, String(task.id)) !== undefined;
      } catch (cancelError) {
        emitResultWriteFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          context: 'cancel_intent_read_failed',
          error: formatErr(cancelError),
        });
        return { kind: 'held', reason: 'cancel_intent_read_failed' };
      }
    }
    const commitOptions = cancellation
      ? { terminal: 'failed' as const, disposition: 'cancelled' as const, delivery: 'inbox' as const }
      : subagentTerminalOptions(envelope);
    const receipt = processingToken !== undefined
      ? await deps.processing.completeProcessing(task, processingToken, processedToCompletion(envelope), commitOptions)
      : await deps.unifiedCompletion.commit(task, processedToCompletion(envelope), commitOptions);
    if (receipt.kind === 'committed') {
      unifiedCommitted = true;
    } else {
      emitHandlerFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'unified_completion_not_committed',
        error: receipt.kind,
      });
    }
  } else {
    try {
      await resultStore.projectText(task.id, envelope);
    } catch (projectErr) {
      emitResultWriteFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'result_text_projection_failed',
        error: formatErr(projectErr),
      });
    }
    let deliveryEvidence: import('./result-delivery-types.js').DeliveryEvidence;
    try {
      deliveryEvidence = await deliverySink.deliver(task, envelope, { fs, auditWriter });
    } catch (deliveryErr) {
      emitResultDeliveryFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        reason: 'delivery_failed',
        error: formatErr(deliveryErr),
      });
      return { kind: 'held', reason: 'delivery_failed' };
    }
    if (deliveryEvidence.kind !== 'delivered') {
      auditWriter.write(
        TASK_AUDIT_EVENTS.POST_PROCESSOR_DEFERRED,
        `taskId=${task.id}`,
        `reason=delivery_${deliveryEvidence.kind}${deliveryEvidence.reason ? `_${deliveryEvidence.reason}` : ''}`,
      );
      return { kind: 'held', reason: 'delivery_not_confirmed' };
    }
    outcome = envelope.isError ? 'failed' : 'done';
  }

  emitTaskCompleted(auditWriter, {
    fullTaskId: task.id as FullTaskId,
    shortTaskId: taskShortId(task),
    status: source.sourceIsError ? 'err' : 'ok',
    kind: 'subagent',
    parent: task.parentClawId,
    callerType: task.correlation?.source ?? 'spawn_subagent',
    intent: auditWriter.preview(task.intent),
    ...(execErrorCategory !== undefined ? { errorCategory: execErrorCategory } : {}),
    elapsedMs: Date.now() - startedAtMs,
    len: source.content.length,
    subAuditPath: `tasks/queues/results/${task.id}/audit.tsv`,
  });

  if (deps.unifiedCompletion !== undefined) {
    return {
      kind: 'committed', unifiedCommitted, source,
      ...(execErrorCategory !== undefined ? { errorCategory: execErrorCategory } : {}),
    };
  }
  return {
    kind: 'terminal', outcome: outcome ?? 'failed', unifiedCommitted,
    source, ...(execErrorCategory !== undefined ? { errorCategory: execErrorCategory } : {}),
  };
}

/**
 * Execute a subagent task
 */
export async function executeSubAgentTask(
  task: SubAgentTask,
  signal: AbortSignal,
  deps: AdmittedExecuteSubAgentTaskDeps,
): Promise<void> {
  const { fs, auditWriter, parentStreamLog, postProcessors, moveTaskToDone, moveTaskToFailed } = deps;
  const taskStartTime = Date.now();

  // outcome: 'done'|'failed' = terminal move performed; undefined = leave in
  // running for recovery (delivery or processor deferral).
  let outcome: 'done' | 'failed' | undefined = undefined;
  let unifiedCommitted = false;

  // Per-task result dir + TASK_ATTEMPT_START stream marker（async 特有生命周期）
  const taskResultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
  fs.ensureDirSync(taskResultDir);
  // task_started emitted here (after dir exists) so viewport per-task reader won't ENOENT
  parentStreamLog?.write({
    ts: Date.now(),
    type: STREAM_TASK_EVENTS.TASK_STARTED,
    taskId: task.id,
    taskKind: task.correlation?.source ?? 'spawn_subagent',
    silent: false,
  });
  const taskStreamPath = `${taskResultDir}/${STREAM_FILE}`;
  const taskStreamWriter = createPerResourceStreamWriter(fs, taskStreamPath, auditWriter);
  taskStreamWriter.write({
    ts: Date.now(),
    type: STREAM_TASK_EVENTS.TASK_ATTEMPT_START,
    taskId: task.id,
  });

  try {
    // Phase 1 — consume the real owner reference and its final outcome.
    const execution = await consumeTaskExecution(task, signal, {
      fs,
      execution: deps.execution,
      inputStore: deps.inputStore,
      sharedRecovery: deps.sharedRecovery,
      onReference: deps.onExecutionReference,
    });
    const commonConsumptionDeps = {
      fs,
      auditWriter,
      postProcessors,
      deliverySink: deps.deliverySink,
      ...(deps.selfInbox !== undefined ? { selfInbox: deps.selfInbox } : {}),
      ...(deps.onWaitScheduled !== undefined ? { onWaitScheduled: deps.onWaitScheduled } : {}),
    };
    const consumption = await consumeObservedTaskOutcome(task, execution,
      deps.unifiedCompletion !== undefined
        ? { ...commonConsumptionDeps, unifiedCompletion: deps.unifiedCompletion, processing: deps.processing }
        : commonConsumptionDeps,
      taskStartTime);
    if (consumption.kind === 'held') return;
    if (deps.unifiedCompletion !== undefined && !consumption.unifiedCommitted) {
      // A terminal classification whose completion was not committed is not a
      // terminal fact. Leave the task in running for the owner/recovery path.
      return;
    }
    unifiedCommitted = consumption.unifiedCommitted;
    outcome = consumption.kind === 'terminal' ? consumption.outcome : undefined;
  } finally {
    try {
      if (unifiedCommitted) {
        // v2 commit already advanced the directory; never double-move.
      } else if (outcome === 'done') {
        await moveTaskToDone(task.id);
      } else if (outcome === 'failed') {
        await moveTaskToFailed(task.id);
      }
      // undefined => leave in running for recovery
    } finally {
      // Parent stream owns viewport watcher lifecycle. Emit on every terminal
      // path, including crashes before the per-task stream can write turn_end.
      parentStreamLog?.write({
        ts: Date.now(),
        type: STREAM_TASK_EVENTS.TASK_COMPLETED,
        taskId: task.id,
      });
    }
  }
}
