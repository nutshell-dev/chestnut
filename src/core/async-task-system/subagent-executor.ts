import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { type StreamLog, STREAM_FILE, createPerResourceStreamWriter } from '../../foundation/stream/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';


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
import {
  deliverExecutionContextNotice,
  type ExecutionContextNoticeInbox,
} from './execution-context-notice.js';
import type { OwnedExecutionInputStore } from './execution-input-store.js';

import type { ProcessedTaskResult } from './result-delivery-types.js';

import type { PostProcessor } from './post-processors/types.js';
import type { SubAgentTask, FullTaskId, DeliverySink, TaskExecutionPort, TaskExecutionRef, TaskSharedRecovery } from './types.js';
import { taskShortId } from './types.js';
import type { TaskId } from './types.js';
import {
  processedToCompletion,
  subagentTerminalOptions,
  type UnifiedCompletionPort,
} from './unified-producer.js';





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
  /** Phase 2296 Step F: opt-in v2 completion; absent keeps the legacy path. */
  unifiedCompletion?: UnifiedCompletionPort;
}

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
export const MAX_POST_PROCESSOR_DEFERS = 3;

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
    throw new PostProcessorDeferredError(formatErr(handlerErr), 'handler_deferred');
  }
}

/**
 * Execute a subagent task
 */
export async function executeSubAgentTask(
  task: SubAgentTask,
  signal: AbortSignal,
  deps: ExecuteSubAgentTaskDeps,
): Promise<void> {
  const { fs, auditWriter, parentStreamLog, postProcessors, moveTaskToDone, moveTaskToFailed } = deps;
  const taskStartTime = Date.now();

  // outcome: 'done'|'failed' = terminal move performed; undefined = leave in
  // running for recovery (delivery or processor deferral).
  let outcome: 'done' | 'failed' | undefined = undefined;
  let unifiedCommitted = false;
  const commitProcessorFailure = async (reason: string): Promise<void> => {
    const receipt = await deps.unifiedCompletion!.commit(
      task,
      { content: reason, isError: true, error: reason },
      { terminal: 'failed', disposition: 'execution_failed', delivery: 'inbox' },
    );
    if (receipt.kind === 'committed') unifiedCommitted = true;
    else {
      emitHandlerFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'unified_completion_not_committed',
        error: receipt.kind,
      });
    }
  };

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
      // Notification failure leaves the same owner-blocked task in running. No
      // post-process input, result processor, final delivery, or terminal move.
      return;
    }
    if (execution.sourceIsError) {
      // Failure facts now arrive from SubAgent; ATS owns this task audit emission.
      emitHandlerFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        parent: task.parentClawId,
        error: execution.content,
      });
    }
    const source: { content: string; sourceIsError: boolean } = {
      content: execution.content,
      sourceIsError: execution.sourceIsError,
    };
    const execErrorCategory = execution.errorCategory;

    // Phase 1933 Step E：executor 判定共享 LLM 故障 → 持久化等待事实并把任务
    // 留在 running（不投递、不终态、不写 post-process input——执行从未完成，
    // 后续阶段产物不可能存在）。唤醒仅经启动恢复路径（gate 就绪 → 回 pending
    // 重调度，续跑去重由 subagent checkpoint 保证）；进程内唤醒留后续 phase
    // 接 EventLoop 恢复信号。
    if (execution.waiting) {
      // Phase 1934 Z-D1：等待预算帽归 ATS。executor（Assembly）每次按
      // nowMs + task.timeoutMs 提案完整新预算；ATS 把 expiresAt 钳制到任务
      // 首次持久 deadline（llm-wait-deadline.json，不随等待事实清除）——
      // 第二次起的等待不随唤醒重获完整预算。Assembly 不读 ATS 私有事实。
      // 钳制到过去 = 预算已耗尽：事实按过去 deadline 落盘（合法，非损坏），
      // 立即到期语义由处置协议的 deadline 优先规则消费。
      let waiting = execution.waiting;
      try {
        const deadlineInit = await readOrInitWaitDeadline(fs, taskResultDir, execution.waiting.expiresAt);
        if (deadlineInit.kind === 'repaired') {
          // deadline 记录损坏：原文已改名备份（llm-wait-state），此处留证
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
        // 预算帽读写失败 → 留证并 return 留 running（同事实落盘失败语义；
        // 不在预算帽缺席时落盘无限预算的事实）
        emitResultWriteFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          context: 'llm_wait_deadline',
          error: formatErr(deadlineErr),
        });
        return;
      }
      try {
        await persistLLMWait(fs, taskResultDir, waiting);
      } catch (waitErr) {
        // 事实落盘失败 → 走既有 result-write-failed 留证并 return 留 running；
        // 恢复路径按无等待事实的既有分支处置（不虚构等待状态）。
        emitResultWriteFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          context: 'llm_wait_persist',
          error: formatErr(waitErr),
        });
        return;
      }
      emitLLMWaitPersisted(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        orchestratorInstance: waiting.orchestratorInstance,
        nextProbeAt: waiting.nextProbeAt,
      });
      // Phase 1933 Step F：事实已落盘后通知装配层安排进程内探针（通知语义——
      // hook 异常 audit 留证，不改变任务留 running 的等待状态；信号丢失不影响
      // 重启恢复路径）。钩子载荷 = 持久化事实（Z-D1：含钳制后的 expiresAt——
      // deadline 检查安排消费同一值）。
      try {
        deps.onWaitScheduled?.(waiting);
      } catch (hookErr) {
        emitRecoveryFailed(auditWriter, {
          taskId: task.id,
          context: 'llm_wait_schedule_hook_failed',
          error: formatErr(hookErr),
        });
      }
      return; // outcome 保持 undefined：任务留 running，不投递不终态
    }

    // Phase 1951 Step B：executor 判定 SubAgent 游标声明「工具副作用不确定」
    // → 任务留 running（不投递普通失败结果、不做 done/failed 终态迁移）。
    // uncertain 不是失败也不是成功：权威事实归 SubAgent recovery store（游标
    // 留盘，ATS 不复制、不写 post-process input——执行未完成结算）；启动恢复
    // 经既有「无结果」分支回 pending 重调度，由 subagent resume 重新消费游标，
    // 恢复流程取得新事实前每次 resume 仍 typed 拒绝。
    if (execution.uncertain) {
      emitUncertainSideEffect(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        reason: execution.uncertain.reason,
      });
      return; // outcome 保持 undefined：任务留 running，不投递不终态
    }
 
    // Phase 2 — persist durable post-process input. Failure leaves the task in
    // running; nothing has been committed yet, so recovery re-executes.
    try {
      await writePostProcessInput(fs, taskResultDir, source.content, source.sourceIsError);
    } catch (inputErr) {
      emitResultWriteFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'post_process_input_persist',
        error: formatErr(inputErr),
      });
      return;
    }

    // Phase 3 — an already committed envelope is authority. Confirm/read it
    // BEFORE any handler runs: a visible-but-unconfirmed envelope must hold the
    // task in running instead of producing a second business outcome.
    const resultStore = createProcessedResultStore(fs);
    let existingEnvelope: ProcessedTaskResult | undefined;
    try {
      existingEnvelope = await resultStore.read(task.id);
    } catch (envelopeErr) {
      // Confirm/read failure is not a handler defer: hold running and audit the
      // existing result-write failure surface (never fall back to input replay).
      emitResultWriteFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'envelope_read_failed',
        error: formatErr(envelopeErr),
      });
      return;
    }

    let envelope: ProcessedTaskResult;
    if (existingEnvelope !== undefined) {
      envelope = existingEnvelope;
    } else {
      // Post-processor: decide the business outcome. Bounded-deferred keeps
      // the task in running with the durable input for startup recovery replay.
      try {
        envelope = await applyPostProcessor(source, task, postProcessors, fs, auditWriter);
      } catch (processorErr) {
        if (processorErr instanceof PostProcessorDeferredError) {
          // phase 1863 (AT-D14)：未注册=永久（装配面 initialize 后冻结）→ terminal failed，不再留 running。
          if (processorErr.kind === 'not_registered') {
            emitTaskPostProcessorMissing(auditWriter, {
              fullTaskId: task.id as FullTaskId,
              shortTaskId: taskShortId(task),
              processorName: task.postProcessor ?? '',
              reason: 'not_registered',
            });
            if (deps.unifiedCompletion !== undefined) await commitProcessorFailure(processorErr.message);
            outcome = 'failed';
            return;
          }
          // handler 内部 defer：有界重试（累计 defer 次数达上限 → terminal failed）。
          const deferCount = await recordProcessorDefer(fs, auditWriter, task);
          if (deferCount >= MAX_POST_PROCESSOR_DEFERS) {
            emitTaskPostProcessorMissing(auditWriter, {
              fullTaskId: task.id as FullTaskId,
              shortTaskId: taskShortId(task),
              processorName: task.postProcessor ?? '',
              reason: 'defer_bounded',
            });
            if (deps.unifiedCompletion !== undefined) await commitProcessorFailure(processorErr.message);
            outcome = 'failed';
            return;
          }
          auditWriter.write(
            TASK_AUDIT_EVENTS.POST_PROCESSOR_DEFERRED,
            `taskId=${task.id}`,
            `reason=${auditWriter.message(processorErr.message)}`,
            `deferCount=${deferCount}`,
          );
          return;
        }
        throw processorErr;
      }

      // Phase 4 — commit the final envelope (single atomic write; the only
      // business commit point). After this succeeds the processor is never
      // re-run for this task. The result.txt projection is non-authoritative:
      // its failure is audited but blocks neither delivery nor the terminal move.
      if (deps.unifiedCompletion === undefined) {
        // Legacy v1 authority (activation switches this to v2 below).
        try {
          await resultStore.commit(task.id, envelope);
        } catch (commitErr) {
          emitResultWriteFailed(auditWriter, {
            fullTaskId: task.id as FullTaskId,
            shortTaskId: taskShortId(task),
            context: 'envelope_commit_failed',
            error: formatErr(commitErr),
          });
          return; // leave in running; recovery replays the durable input
        }
      }
    }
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

    // Phase 5 — deliver. A delivery failure only affects delivery status: the
    // committed envelope/content/isError stay untouched, the task stays in
    // running, and startup recovery resends the committed envelope.
    // phase 1863 (AT-D5)：投递经最小交付面（DeliverySink）。
    if (deps.unifiedCompletion !== undefined) {
      // Phase 2296 Step F: commit processed result+terminal. No delivery send in
      // this control flow; the delivery driver owns every later attempt.
      const receipt = await deps.unifiedCompletion.commit(
        task,
        processedToCompletion(envelope),
        subagentTerminalOptions(envelope),
      );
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
      let deliveryEvidence: import('./result-delivery-types.js').DeliveryEvidence;
      try {
        deliveryEvidence = await deps.deliverySink.deliver(task, envelope, { fs, auditWriter });
      } catch (deliveryErr) {
        emitResultDeliveryFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          reason: 'delivery_failed',
          error: formatErr(deliveryErr),
        });
        return;
      }

      // phase 1863 (AT-D12)：lifecycle 可见投递状态——证据 kind 参与终态判定前的可观测面
      // （delivered 才进入终态；其余 kind 视为投递未完成、留 running 待恢复——当前标准实现仅返 delivered）。
      if (deliveryEvidence.kind !== 'delivered') {
        auditWriter.write(
          TASK_AUDIT_EVENTS.POST_PROCESSOR_DEFERRED,   // 复用既有 deferred 面：投递未完成留 running
          `taskId=${task.id}`,
          `reason=delivery_${deliveryEvidence.kind}${deliveryEvidence.reason ? `_${deliveryEvidence.reason}` : ''}`,
        );
        return;
      }
      outcome = envelope.isError ? 'failed' : 'done';
    }

    // task_completed records the SOURCE execution outcome (status=ok|err) after
    // successful delivery — it is the post-inbox-write causal signal. The
    // processed terminal outcome (done/failed) is derived from envelope.isError.
    emitTaskCompleted(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      status: source.sourceIsError ? 'err' : 'ok',
      kind: 'subagent',
      parent: task.parentClawId,
      callerType: task.correlation?.source ?? 'spawn_subagent',
      intent: auditWriter.preview(task.intent),  // phase 218: union 简化后两 mode 均有 intent
      ...(execErrorCategory !== undefined ? { errorCategory: execErrorCategory } : {}),
      elapsedMs: Date.now() - taskStartTime,
      len: source.content.length,
      subAuditPath: `tasks/queues/results/${task.id}/audit.tsv`,
    });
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
