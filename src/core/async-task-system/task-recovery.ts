import type { FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import type { SubAgentTask, ToolTask, FullTaskId, TaskExecutionPort, TaskExecutionOutcome, DeliverySink } from './types.js';
import { taskShortId } from './types.js';
import {
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_RESULTS_DIR,
} from './dirs.js';
import { MAX_POST_PROCESSOR_DEFERS } from './constants.js';
import { ASYNC_EXEC_MIGRATED_HARD_TIMEOUT_MS } from './async-exec-wrapper.js';
import {
  emitRecovered,
  emitRecoveryComplete,
  emitRecoveryFailed,
  emitRecoveryDeadLetter,
  emitMigratedExecTermination,
  emitLegacyResultClassificationUnknown,
  emitTaskPostProcessorMissing,
} from './audit-emit.js';
import { loadLLMWait, type LLMWaitGate } from './llm-wait-state.js';
import { applyWaitDisposition } from './wait-disposition.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';
import {
  deliverExecutionContextNotice,
  type ExecutionContextNoticeInbox,
} from './execution-context-notice.js';

import { validateTaskShape, backupCorruptTask } from './task-corrupt-helpers.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import {
  decodeExecutionTarget,
  observeExecutionTarget as defaultObserveExecutionTarget,
  terminateExecutionTarget as defaultTerminateExecutionTarget,
} from '../../foundation/process-exec/index.js';
import type { ProcessEvidence } from '../../foundation/process-exec/index.js';
import {
  hasConfirmedSentMarker,
  persistSentMarker,
  sendResult as defaultSendResult,
  sendFallbackResult as defaultSendFallbackResult,
  sendToolResult as defaultSendToolResult,
} from './result-delivery.js';
import type { SendResult, SendFallbackResult, SendToolResult, WriteInboxAsync, ResultDeliveryDeps } from './result-delivery-types.js';
import type { ProcessedTaskResult } from './result-delivery-types.js';
import { POST_PROCESS_INPUT_FILE } from './dirs.js';
import {
  applyPostProcessor,
  recordProcessorDefer,
  PostProcessorDeferredError,
  readPostProcessInput,
  PostProcessInputRecordError,
} from './subagent-executor.js';
import { ExecutionRecordDurabilityError } from './execution-durability.js';
import { readTaskCompletionRecord, createProcessedResultStore, type ProcessedResultStore } from './processed-result-store.js';
import { persistTaskExecutionLink, readTaskExecutionLinkForQuery } from './execution-consumer.js';
import { readCancelTarget } from './cancel-target.js';
import {
  loadExecutionResumeIntent,
  persistExecutionResumeIntent,
} from './execution-resume-intent.js';
import {
  createRecoveryFallbackPass,
  queueRecoveryFallback,
  type RecoveryFallbackPass,
} from './recovery-fallback.js';
import { migrateLegacyTaskToV2 } from './completion-migration.js';
import { hasCompletionArtifact, readCancelIntent } from './cancel-intent.js';
import type { UnifiedCompletionPort } from './unified-producer.js';
import { cancelledWhileWaitingResult } from './terminal-disposition.js';
import type { TaskMutationQueue } from './task-mutation-queue.js';
import { consumeObservedTaskOutcome, type UnifiedCompletionAdmission } from './subagent-executor.js';
import type { TaskId } from './types.js';
import {
  toMigratedTaskCompletion,
  decodeMigratedExecResult,
  decodeMigratedExecTerminalIntent,
  encodeMigratedExecResult,
  MigratedExecResultDecodeError,
  MigratedExecTerminalIntentDecodeError,
  type DecodedMigratedExecResult,
  type MigratedExecResultRecord,
} from './migrated-exec-result.js';


const RETRY_COUNT_PATH = (taskId: TaskId) =>
  `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/result.txt.retry-count`;
/**
 * Task recovery 最大重试次数 — 防 startup recovery 路径无限循环.
 * Derivation: 3 = 1 initial + 2 retry / 平衡 fast-fail vs transient fs error 容忍;
 * 与 DEFAULT_VERIFICATION_ATTEMPTS (3) 同型经验值.
 */
const MAX_RECOVERY_RETRIES = 3;
// SENT_MARKER 迁 result-delivery.ts（写者归属 / phase 789）

/** M9: 闭包 ≥ 4 依赖 → deps interface */
interface RecoverTasksDepsBase {
  mutationQueue?: TaskMutationQueue;
  lockedCompletion?: UnifiedCompletionPort;
  fs: FileSystem;
  auditWriter: AuditLog;
  sendResult?: SendResult<SubAgentTask>;
  sendFallbackResult?: SendFallbackResult<SubAgentTask | ToolTask>;
  sendToolResult?: SendToolResult<ToolTask>;
  writeInboxAsync?: WriteInboxAsync;
  /** Internal one-pass recovery notice aggregator; absent for direct recovery calls. */
  recoveryFallbackPass?: RecoveryFallbackPass;
  postProcessors?: Map<string, import('./post-processors/types.js').PostProcessor>;
  /**
   * Phase 1933 Step E：LLM 等待 gate（装配期注入；判定归 orchestrator，ATS 只消费
   * 结论）。缺席时等待任务保持 waiting——orchestrator 未就绪不静默转 failed/completed。
   */
  waitGate?: LLMWaitGate;
  /** Phase 2248 F: reconnect an existing owner before any pending requeue. */
  execution?: TaskExecutionPort;
  /** Running legacy/unknown input is held rather than silently executed. */
  isExecutionInputPrepared?: (taskId: FullTaskId) => Promise<boolean>;
  /** Construction-fixed self inbox; F2 uses only its asynchronous write method. */
  selfInbox?: ExecutionContextNoticeInbox;
  readonly deliverySink?: DeliverySink;
  readonly observeExecutionTarget?: typeof defaultObserveExecutionTarget;
  readonly terminateExecutionTarget?: typeof defaultTerminateExecutionTarget;
}

export type RecoverTasksDeps = RecoverTasksDepsBase & UnifiedCompletionAdmission;

async function _recoverRunningTasks(deps: RecoverTasksDeps): Promise<number> {
  const { fs, auditWriter } = deps;
  let recoveredCount = 0;
  const runningEntries = await fs.list(TASKS_QUEUES_RUNNING_DIR);
  for (const entry of runningEntries) {
    if (!entry.name.endsWith('.json')) continue;
    try {
      const content = await fs.read(entry.path);
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch (e) {
        await backupCorruptTask(fs, auditWriter, entry.path, content, e);
        continue;
      }
      if (!validateTaskShape(parsed)) {
        await backupCorruptTask(fs, auditWriter, entry.path, content, new Error('shape_mismatch'));
        continue;
      }
      const task = parsed;
      const recoverOne = async (deps: RecoverTasksDeps): Promise<void> => {
      if (deps.unifiedCompletion && await hasCompletionArtifact(fs, String(task.id))) {
        const record = await readTaskCompletionRecord(fs, String(task.id));
        if (record) {
          await deps.unifiedCompletion.commit(task,
            { content: record.result.content, isError: record.result.is_error,
              ...(record.result.error !== undefined ? { error: record.result.error } : {}),
              ...(record.result.metadata !== undefined ? { metadata: record.result.metadata } : {}) }, record);
        }
        // Existing v1 belongs to migration; invalid v2 throws into the per-task
        // audit boundary. Neither can authorize execution recovery.
        return;
      }
      if (task.kind === 'tool') {
        recoveredCount += await _recoverToolTask(deps, entry.path, task);
      } else {
        recoveredCount += await _recoverSubAgentTask(deps, entry.path, task);
      }
      };
      // R2B: recovery must not hold the task mutation queue while the fixed
      // completion owner acquires its short admission/submission locks.
      await recoverOne(deps);
    } catch (err) {
      const errMsg = formatErr(err);
      emitRecoveryFailed(auditWriter, {
        path: entry.path,
        context: 'recover_running',
        error: errMsg,
      });
    }
  }
  return recoveredCount;
}

async function _recoverToolTask(
  deps: RecoverTasksDeps, filePath: string, task: ToolTask,
): Promise<number> {
  const sendFallbackResult = deps.sendFallbackResult ?? defaultSendFallbackResult;
  const resultDeliveryDeps: ResultDeliveryDeps = { writeInboxAsync: deps.writeInboxAsync };
  if (deps.unifiedCompletion && task.terminalState !== undefined) {
    emitRecoveryFailed(deps.auditWriter, { taskId: task.id, context: 'terminal_result_missing',
      error: 'terminal intent without complete result; execution and terminal move are blocked' });
    return 0;
  }
  if (deps.unifiedCompletion && task.mode !== 'migrated') {
    if (await readCancelIntent(deps.fs, String(task.id))) {
      // No execution handle exists after restart: don't invent physical stop.
      emitRecoveryFailed(deps.auditWriter, { taskId: task.id, context: 'cancel_execution_unknown', error: 'running tool has no confirmed execution outcome' });
      return 0;
    }
    if (!task.isIdempotent) {
      await deps.unifiedCompletion.commit(task,
        { content: 'Non-idempotent task interrupted; manual intervention required', isError: true },
        { terminal: 'failed', disposition: 'execution_failed', delivery: task.deliveryMode ?? 'inbox' });
      return 0;
    }
  }
  // Phase 875: terminalState outranks mode; a migrated task may already be done/failed.
  const ts = (task as unknown as Record<string, unknown>).terminalState as string | undefined;
  if (ts === 'done') {
    await deps.fs.move(filePath, `${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)
      .then(() => {
        emitRecovered(deps.auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          kind: task.kind,
          from: 'running',
          to: 'done',
          reason: 'terminal_state_done',
        });
      })
      .catch(async (e) => {
        emitRecoveryFailed(deps.auditWriter, {
          taskId: task.id,
          context: 'tool_done_move_failed',
          error: formatErr(e),
        });
      });
    return 0;
  }
  if (ts === 'failed') {
    await deps.fs.move(filePath, `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)
      .then(() => {
        emitRecovered(deps.auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          kind: task.kind,
          from: 'running',
          to: 'failed',
          reason: 'terminal_state_failed',
        });
      })
      .catch(async (e) => {
        emitRecoveryFailed(deps.auditWriter, {
          taskId: task.id,
          context: 'tool_failed_move_failed',
          error: formatErr(e),
        });
      });
    return 0;
  }

  if (task.mode === 'migrated') {
    return recoverMigratedToolTask(deps, filePath, task);
  }

  // No terminalState: fresh task — re-execute only if idempotent
  if (task.isIdempotent) {
    const pendingPath = `${TASKS_QUEUES_PENDING_DIR}/${task.id}.json`;
    await deps.fs.move(filePath, pendingPath);
    emitRecovered(deps.auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      kind: task.kind,
      from: 'running',
      to: 'pending',
    });
    return 1;
  }

  // Non-idempotent: don't re-execute — move to failed/manual-recovery
  const notifiedPath = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}/result.txt.notified`;
  let alreadyNotified = false;
  try {
    alreadyNotified = await deps.fs.exists(notifiedPath);
  } catch (e) {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'non_idempotent_marker_read_failed',
      error: formatErr(e),
    });
    // Can't determine state — stop, keep in running, retry next recovery
    return 0;
  }

  if (alreadyNotified) {
    // Notification already sent — just move to failed, don't re-notify
    await deps.fs.move(filePath, `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)
      .then(() => {
        emitRecovered(deps.auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          kind: task.kind,
          from: 'running',
          to: 'failed',
          reason: 'non_idempotent_already_notified',
        });
      })
      .catch(async (e) => {
        emitRecoveryFailed(deps.auditWriter, {
          taskId: task.id,
          context: 'non_idempotent_move_failed',
          error: formatErr(e),
        });
      });
    return 0;
  }

  const result = { schema_version: 1 as const, content: 'Non-idempotent tool task cannot be retried after crash. Manual intervention required.', isError: true };
  const completeNotification = async (): Promise<void> => {
    // Persist notification-sent marker BEFORE moving to failed.
    try {
      await deps.fs.writeAtomic(notifiedPath, '');
    } catch (e) {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'non_idempotent_marker_write_failed',
        error: formatErr(e),
      });
      return;
    }
    await deps.fs.move(filePath, `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`).then(() => {
      emitRecovered(deps.auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        kind: task.kind,
        from: 'running',
        to: 'failed',
        reason: 'non_idempotent_recovery',
      });
    }).catch((e: unknown) => {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'non_idempotent_move_failed',
        error: formatErr(e),
      });
    });
  };
  const notificationFailed = async (e: unknown): Promise<void> => {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'non_idempotent_notify_failed',
      error: formatErr(e),
    });
  };
  if (await queueRecoveryFallback(
    deps,
    task,
    result,
    'non_idempotent_recovery',
    completeNotification,
    notificationFailed,
  )) return 0;

  // First time — send notification, then marker, then move
  await sendFallbackResult(deps.fs, deps.auditWriter, task, result, resultDeliveryDeps)
    .then(completeNotification)
    .catch(notificationFailed);
  return 0;
}
/**
 * Deliver a one-shot manual-intervention notification for an indeterminate
 * task past its hard deadline, guarded by a persistent marker so restart
 * recovery never re-notifies (same idempotency pattern as result.txt.sent).
 * Returns true when the notification was delivered (or had already been
 * delivered); false keeps the task in running/ for a retry.
 */
async function notifyManualIntervention(
  deps: RecoverTasksDeps,
  filePath: string,
  task: ToolTask,
  reason: string,
): Promise<boolean> {
  const { fs, auditWriter } = deps;
  const sendFallbackResult = deps.sendFallbackResult ?? defaultSendFallbackResult;
  const resultDeliveryDeps: ResultDeliveryDeps = { writeInboxAsync: deps.writeInboxAsync };
  if (deps.unifiedCompletion) {
    emitRecoveryFailed(auditWriter, { taskId: task.id, context: 'migrated_execution_unknown', error: reason });
    return false;
  }
  const manualPath = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}/result.txt.manual-intervention`;
  let alreadyNotified = false;
  try {
    alreadyNotified = await fs.exists(manualPath);
  } catch (err) {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_manual_marker_read_failed',
      error: formatErr(err),
    });
    return false;
  }
  if (alreadyNotified) return true;
  const result = { schema_version: 1 as const, content: `Migrated process ownership cannot be verified (${reason}) after the hard deadline. Manual intervention required.`, isError: true };
  const notificationFailed = async (e: unknown): Promise<void> => {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_manual_notify_failed',
      error: formatErr(e),
    });
  };
  const completeNotification = async (): Promise<void> => {
    try {
      await fs.writeAtomic(manualPath, '1');
    } catch (err) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'migrated_manual_marker_write_failed',
        error: formatErr(err),
      });
      throw err;
    }
  };
  if (await queueRecoveryFallback(
    deps,
    task,
    result,
    'migrated_manual_intervention',
    async () => {
      await completeNotification();
      await moveToFailedAfterManualIntervention(deps, filePath, task);
    },
    notificationFailed,
  )) return false;

  const sent = await sendFallbackResult(fs, auditWriter, task, result, resultDeliveryDeps)
    .then(() => true)
    .catch(async (e) => { await notificationFailed(e); return false; });
  if (!sent) return false;
  try {
    await completeNotification();
  } catch {
    return false;
  }
  return true;
}

/**
 * Complete a checkpoint-failure cleanup intent without entering normal result
 * delivery. The intent preserves the original failure; only a gone fact permits
 * the error exit record and failed move.
 */
async function recoverMigratedExecFailureIntent(
  deps: RecoverTasksDeps,
  filePath: string,
  task: ToolTask,
): Promise<number> {
  const { fs, auditWriter } = deps;
  const observeExecutionTarget = deps.observeExecutionTarget ?? defaultObserveExecutionTarget;
  const terminateExecutionTarget = deps.terminateExecutionTarget ?? defaultTerminateExecutionTarget;
  let intent: ReturnType<typeof decodeMigratedExecTerminalIntent>;
  try {
    intent = decodeMigratedExecTerminalIntent(task.migratedExecTerminalIntent);
  } catch (err) {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: err instanceof MigratedExecTerminalIntentDecodeError && err.kind === 'future_version'
        ? 'migrated_terminal_intent_future_version'
        : 'migrated_terminal_intent_malformed',
      error: formatErr(err),
    });
    return 0;
  }

  const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
  const commitGone = async (
    termination: MigratedExecResultRecord['termination'],
    evidence: MigratedExecResultRecord['evidence'],
  ): Promise<number> => {
    try {
      await fs.ensureDir(resultDir);
      await fs.writeAtomic(`${resultDir}/exit.json`, encodeMigratedExecResult({
        version: 1,
        taskId: task.id,
        completedAt: new Date().toISOString(),
        classification: 'error',
        exitCode: null,
        termination,
        evidence,
      }));
    } catch (err) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'migrated_terminal_intent_exit_write_failed',
        error: formatErr(err),
      });
      return 0;
    }
    if (deps.unifiedCompletion) {
      await deps.unifiedCompletion.commit(task,
        { content: intent.error, isError: true, error: intent.error },
        { terminal: 'failed', disposition: 'execution_failed', delivery: task.deliveryMode ?? 'inbox' });
      return 0;
    }
    await fs.move(filePath, `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`).then(() => {
      emitRecovered(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        kind: task.kind,
        from: 'running',
        to: 'failed',
        reason: 'migrated_terminal_intent_completed',
      });
    }).catch((err: unknown) => {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'migrated_terminal_intent_move_failed',
        error: formatErr(err),
      });
    });
    return 0;
  };

  if (intent.termination?.status === 'gone') {
    return commitGone(intent.termination, intent.evidence);
  }

  const decoded = decodeExecutionTarget(task.migratedExecution, task.migratedPid, task.migratedStartTime);
  if (decoded.kind !== 'decoded') {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_terminal_intent_identity_indeterminate',
      error: decoded.reason,
      evidence: JSON.stringify(decoded.evidence),
    });
    return 0;
  }
  const observation = observeExecutionTarget(decoded.target);
  if (observation.kind === 'unknown') {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_terminal_intent_probe_indeterminate',
      error: observation.reason,
      evidence: JSON.stringify(observation.evidence),
    });
    return 0;
  }
  if (observation.kind === 'gone') {
    return commitGone(intent.termination, observation.evidence);
  }

  if (intent.termination === undefined) {
    const deadlineMs = task.migratedDeadlineMs ?? (Date.parse(task.createdAt) + ASYNC_EXEC_MIGRATED_HARD_TIMEOUT_MS);
    if (Date.now() < deadlineMs) {
      emitRecovered(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        kind: task.kind,
        from: 'running',
        to: 'running',
        reason: 'migrated_persistence_failure_process_alive',
      });
      return 0;
    }
  }

  if (decoded.target.version === 0) {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_terminal_intent_legacy_identity_alive',
      error: 'legacy execution identity cannot authorize group termination',
      evidence: JSON.stringify(observation.evidence),
    });
    return 0;
  }
  const outcome = await terminateExecutionTarget(
    decoded.target,
    intent.termination === undefined ? 'timeout' : 'caller_requested',
  );
  emitMigratedExecTermination(auditWriter, {
    taskId: task.id,
    context: 'recovery_terminal_intent',
    identityCols: [
      `leader_pid=${decoded.target.leaderPid}`,
      `process_group_id=${decoded.target.processGroupId}`,
    ],
    trigger: outcome.trigger,
    termSent: outcome.termSent,
    killSent: outcome.killSent,
    status: outcome.status,
    reason: outcome.status === 'indeterminate' ? outcome.reason : undefined,
    evidence: JSON.stringify(outcome.evidence),
  });
  if (outcome.status !== 'gone') return 0;
  return commitGone({
    status: outcome.status,
    trigger: outcome.trigger,
    termSent: outcome.termSent,
    killSent: outcome.killSent,
    identity: outcome.identity,
    completedAt: outcome.completedAt,
  }, outcome.evidence);
}

/**
 * Move a manually-interventioned task to failed/. Move failure keeps the
 * running file; the marker guarantees the next recovery only retries the
 * move, never re-notifies.
 */
async function moveToFailedAfterManualIntervention(
  deps: RecoverTasksDeps,
  filePath: string,
  task: ToolTask,
): Promise<void> {
  await deps.fs.move(filePath, `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)
    .then(() => {
      emitRecovered(deps.auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        kind: task.kind,
        from: 'running',
        to: 'failed',
        reason: 'migrated_manual_intervention',
      });
    })
    .catch(async (e) => {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'migrated_manual_move_failed',
        error: formatErr(e),
      });
    });
}

export async function recoverMigratedToolTask(
  deps: RecoverTasksDeps, filePath: string, task: ToolTask,
): Promise<number> {
  const { fs, auditWriter } = deps;
  const sendToolResult = deps.sendToolResult ?? defaultSendToolResult;
  const sendFallbackResult = deps.sendFallbackResult ?? defaultSendFallbackResult;
  const observeExecutionTarget = deps.observeExecutionTarget ?? defaultObserveExecutionTarget;
  const terminateExecutionTarget = deps.terminateExecutionTarget ?? defaultTerminateExecutionTarget;
  const resultDeliveryDeps: ResultDeliveryDeps = { writeInboxAsync: deps.writeInboxAsync };
  const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
  let killedByRecovery = false;
  let recoveryExitRecord: MigratedExecResultRecord | undefined;
  let pidForAudit: number | undefined = task.migratedPid;
  const resultPath = `${resultDir}/result.txt`;
  const exitPath = `${resultDir}/exit.json`;

  // Checkpoint failure has failed-business intent but no delivery semantics.
  // Handle it before sent/exit/result recovery so an error exit can never be
  // reinterpreted as a normal done result.
  if (task.migratedExecTerminalIntent !== undefined) {
    return recoverMigratedExecFailureIntent(deps, filePath, task);
  }

  // A durable sent marker is the terminal delivery fact. Preserve the existing
  // crash-after-delivery idempotency without consulting stale process/exit data.
  let alreadySent = false;
  try {
    alreadySent = await hasConfirmedSentMarker(fs, task.id);
  } catch (err) {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_sent_marker_read_failed',
      error: formatErr(err),
    });
    return 0;
  }
  if (alreadySent && deps.unifiedCompletion) {
    emitRecoveryFailed(auditWriter, { taskId: task.id, context: 'legacy_sent_without_completion',
      error: 'submission does not establish execution terminal; migration requires complete result evidence' });
    return 0;
  }
  if (alreadySent) {
    await fs.move(filePath, `${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)
      .then(() => {
        emitRecovered(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          kind: task.kind,
          from: 'running',
          to: 'done',
          reason: 'migrated_sent_marker_found',
        });
      })
      .catch(async (e) => {
        emitRecoveryFailed(auditWriter, {
          taskId: task.id,
          context: 'migrated_done_move_failed_after_sent',
          error: formatErr(e),
        });
        // Keep running file — sent marker ensures idempotency on next recovery.
      });
    return 0;
  }

  // Read the terminal record directly: ENOENT is the only missing-marker case.
  // Malformed/future records and all other I/O failures stay observable/running.
  let decodedExit: DecodedMigratedExecResult | undefined;
  try {
    decodedExit = decodeMigratedExecResult(await fs.read(exitPath), task.id);
  } catch (err) {
    if (!isFileNotFound(err)) {
      const context = err instanceof MigratedExecResultDecodeError
        ? err.kind === 'future_version'
          ? 'migrated_exit_record_future_version'
          : 'migrated_exit_record_malformed'
        : 'migrated_exit_record_read_io_error';
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context,
        error: formatErr(err),
      });
      return 0;
    }
  }

  // Decode and observation are ProcessExec facts. ATS only maps them to task
  // running/recoverable/indeterminate decisions when no terminal record exists.
  const holdIndeterminate = async (reason: string, evidence: ProcessEvidence): Promise<number> => {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_exec_probe_indeterminate',
      error: reason,
      evidence: JSON.stringify(evidence),
    });
    const deadlineMs = task.migratedDeadlineMs ?? (Date.parse(task.createdAt) + ASYNC_EXEC_MIGRATED_HARD_TIMEOUT_MS);
    if (Date.now() < deadlineMs) return 0;
    if (!(await notifyManualIntervention(deps, filePath, task, reason))) return 0;
    await moveToFailedAfterManualIntervention(deps, filePath, task);
    return 0;
  };

  // A committed exit record already proves business termination. Only an
  // absent record needs an OS observation before legacy truncated recovery.
  if (decodedExit === undefined) {
    const decoded = decodeExecutionTarget(
      task.migratedExecution,
      task.migratedPid,
      task.migratedStartTime,
    );
    if (decoded.kind !== 'decoded') {
      return holdIndeterminate(decoded.reason, decoded.evidence);
    }
    const target = decoded.target;
    pidForAudit = target.leaderPid;
    const observation = observeExecutionTarget(target);
    if (observation.kind === 'unknown') {
      return holdIndeterminate(observation.reason, observation.evidence);
    }

    if (observation.kind === 'alive') {
      const deadlineMs = task.migratedDeadlineMs ?? (Date.parse(task.createdAt) + ASYNC_EXEC_MIGRATED_HARD_TIMEOUT_MS);
      if (Date.now() < deadlineMs) {
        emitRecovered(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          kind: task.kind,
          from: 'running',
          to: 'running',
          reason: 'migrated_process_still_alive',
        });
        return 0;
      }
      if (target.version === 0) {
        // Legacy PID-only artifacts never gain group-signal authority.
        return holdIndeterminate('legacy_execution_identity_not_terminable', observation.evidence);
      }
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'migrated_process_hard_timeout_exceeded',
        error: `createdAt=${task.createdAt} deadlineMs=${deadlineMs}`,
      });
      const outcome = await terminateExecutionTarget(target, 'caller_requested');
      emitMigratedExecTermination(auditWriter, {
        taskId: task.id,
        context: 'recovery_hard_timeout',
        identityCols: [
          `leader_pid=${target.leaderPid}`,
          `process_group_id=${target.processGroupId}`,
        ],
        trigger: outcome.trigger,
        termSent: outcome.termSent,
        killSent: outcome.killSent,
        status: outcome.status,
        reason: outcome.status === 'indeterminate' ? outcome.reason : undefined,
        evidence: JSON.stringify(outcome.evidence),
      });
      if (outcome.status !== 'gone') return 0;
      killedByRecovery = true;
      recoveryExitRecord = {
        version: 1,
        taskId: task.id,
        completedAt: new Date().toISOString(),
        classification: 'timeout',
        exitCode: null,
        termination: {
          status: outcome.status,
          trigger: outcome.trigger,
          termSent: outcome.termSent,
          killSent: outcome.killSent,
          identity: outcome.identity,
          completedAt: outcome.completedAt,
        },
        evidence: outcome.evidence,
      };
    }
  }
  // A committed record or a gone observation now permits persisted-result recovery.

  let resultExists: boolean;
  try {
    resultExists = await fs.exists(resultPath);
  } catch (err) {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_result_exists_io_error',
      error: formatErr(err),
    });
    // I/O error: don't know whether the result exists — keep running for next recovery.
    return 0;
  }

  if (resultExists) {
    let resultContent: string;
    try {
      resultContent = await fs.read(resultPath);
    } catch (err) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'migrated_result_read_io_error',
        error: formatErr(err),
      });
      // I/O error: result exists but cannot be read — keep running for next recovery.
      return 0;
    }

    // phase 1119: determine whether the wrapper cleanly exited before daemon crash.
    let deliveredContent = resultContent;
    if (killedByRecovery) {
      deliveredContent += '\n[Process killed by recovery: hard timeout exceeded]';
      try {
        await fs.append(resultPath, '\n[Process killed by recovery: hard timeout exceeded]');
      } catch (err) {
        emitRecoveryFailed(auditWriter, {
          taskId: task.id,
          context: 'migrated_recovery_output_append_failed',
          error: formatErr(err),
        });
        return 0;
      }
      if (decodedExit === undefined) {
        decodedExit = { kind: 'v1', record: recoveryExitRecord! };
        try {
          await fs.writeAtomic(exitPath, encodeMigratedExecResult(recoveryExitRecord!));
        } catch (err) {
          emitRecoveryFailed(auditWriter, {
            taskId: task.id,
            context: 'migrated_exit_record_write_failed',
            error: formatErr(err),
          });
          return 0;
        }
      }
    } else if (decodedExit === undefined) {
      deliveredContent += '\n[Recovery note: daemon restarted while process was still running — output may be truncated]';
      auditWriter.write(
        TASK_AUDIT_EVENTS.MIGRATED_TRUNCATED_RESULT_DELIVERED,
        `taskId=${task.id}`,
        `pid=${pidForAudit ?? 'unknown'}`,
      );
    }

    if (deps.unifiedCompletion) {
      if (decodedExit?.kind !== 'v1') {
        emitRecoveryFailed(auditWriter, { taskId: task.id, context: 'migrated_exit_missing', error: 'no complete execution outcome' });
        return 0;
      }
      const converted = toMigratedTaskCompletion(decodedExit.record, resultContent,
        decodedExit.record.classification === 'abort' ? 'cancelled' : 'completed');
      if (converted.kind === 'non_terminal') {
        emitRecoveryFailed(auditWriter, { taskId: task.id, context: 'migrated_execution_unknown', error: converted.reason });
        return 0;
      }
      await deps.unifiedCompletion.commit(task, converted.completion.result, {
        terminal: converted.completion.terminal,
        disposition: converted.completion.disposition,
        delivery: task.deliveryMode ?? 'inbox',
      });
      return 0;
    }

    const recoveredRecord = decodedExit?.kind === 'v1' ? decodedExit.record : undefined;
    const recoveredIsError = recoveredRecord !== undefined && recoveredRecord.classification !== 'success';
    if (recoveredIsError) {
      deliveredContent += `\n[Recovered process result: ${JSON.stringify({
        classification: recoveredRecord.classification,
        exitCode: recoveredRecord.exitCode,
        signal: recoveredRecord.signal,
        termination: recoveredRecord.termination,
        evidence: recoveredRecord.evidence,
      })}]`;
    }
    const sent = await sendToolResult(fs, auditWriter, task, deliveredContent, recoveredIsError, resultDeliveryDeps)
      .then(() => true)
      .catch(() => false);

    if (sent) {
      // Persist sent marker BEFORE moving to done. If the move fails, the marker
      // guarantees the next recovery will skip re-delivery and only retry the move.
      try {
        await persistSentMarker(fs, task.id);
      } catch (err) {
        emitRecoveryFailed(auditWriter, {
          taskId: task.id,
          context: 'migrated_sent_marker_persist_failed',
          error: formatErr(err),
        });
        return 0;
      }

      await fs.move(filePath, `${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)
        .then(() => {
          emitRecovered(auditWriter, {
            fullTaskId: task.id as FullTaskId,
            shortTaskId: taskShortId(task),
            kind: task.kind,
            from: 'running',
            to: 'done',
            reason: 'migrated_result_delivered',
          });
        })
        .catch(async (e) => {
          emitRecoveryFailed(auditWriter, {
            taskId: task.id,
            context: 'migrated_done_move_failed',
            error: formatErr(e),
          });
          // Keep running file — sent marker ensures idempotency on next recovery.
        });
      return 0;
    }

    // Delivery failed: leave in running/ and retry on next startup.
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_result_delivery_failed',
    });
    return 0;
  }

  if (deps.unifiedCompletion) {
    await deps.unifiedCompletion.commit(task,
      { content: 'Migrated process exited without producing output', isError: true },
      { terminal: 'failed', disposition: 'execution_failed', delivery: task.deliveryMode ?? 'inbox' });
    return 0;
  }

  // 3. Process is dead and no result exists: output is unrecoverable.
  //    Marker-guarded like the result path: a move failure must never cause a
  //    duplicate notification on the next recovery pass.
  const fallbackMarkerPath = `${resultDir}/result.txt.manual`;
  let fallbackAlreadyNotified = false;
  try {
    fallbackAlreadyNotified = await fs.exists(fallbackMarkerPath);
  } catch (err) {
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'migrated_fallback_marker_read_failed',
      error: formatErr(err),
    });
    return 0;
  }

  const completeFallback = async (): Promise<void> => {
    try {
      await fs.writeAtomic(fallbackMarkerPath, '1');
    } catch (err) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'migrated_fallback_marker_write_failed',
        error: formatErr(err),
      });
      throw err;
    }
  };
  const moveFallbackToFailed = async (): Promise<void> => {
    await fs.move(filePath, `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`).then(() => {
      emitRecovered(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        kind: task.kind,
        from: 'running',
        to: 'failed',
        reason: 'migrated_process_dead_no_result',
      });
    }).catch((e: unknown) => {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'migrated_failed_move_failed',
        error: formatErr(e),
      });
    });
  };

  if (!fallbackAlreadyNotified) {
    const result = { schema_version: 1 as const, content: 'Migrated process exited without producing output', isError: true };
    const notificationFailed = async (e: unknown): Promise<void> => {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'migrated_fallback_error_failed',
        error: formatErr(e),
      });
    };
    if (await queueRecoveryFallback(
      deps,
      task,
      result,
      'migrated_process_dead_no_result',
      async () => { await completeFallback(); await moveFallbackToFailed(); },
      notificationFailed,
    )) return 0;

    const fallbackSent = await sendFallbackResult(fs, auditWriter, task, result, resultDeliveryDeps)
      .then(() => true)
      .catch(async (e) => { await notificationFailed(e); return false; });
    if (!fallbackSent) return 0;
    try {
      await completeFallback();
    } catch {
      return 0;
    }
  }

  await moveFallbackToFailed();
  return 0;
}

/** Replay an already-authorized execution-context migration before any LLM wait path. */
async function _recoverExecutionContextIntent(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask, resultDir: string,
): Promise<{ handled: boolean; recovered: number }> {
  const load = await loadExecutionResumeIntent(deps.fs, {
    taskId: task.id,
    runId: task.id,
    resultDir,
  });
  if (load === undefined) return { handled: false, recovered: 0 };
  if (load.kind === 'corrupt') {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'execution_resume_intent_corrupt',
      error: load.reason,
    });
    return { handled: true, recovered: 0 };
  }
  const wait = await loadLLMWait(deps.fs, resultDir);
  const previousAttemptId = wait?.kind === 'ok' && wait.fact.resumeIntent
    ? wait.fact.execution?.attemptId
    : undefined;
  if (wait?.kind === 'ok' && wait.fact.resumeIntent
      && previousAttemptId !== load.intent.previousAttemptId) {
    deps.auditWriter.write(
      TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_BLOCKED,
      `taskId=${task.id}`,
      'reason=conflicting_resume_intents',
      `previousAttemptId=${load.intent.previousAttemptId}`,
      `llmPreviousAttemptId=${previousAttemptId ?? 'missing'}`,
    );
    return { handled: true, recovered: 0 };
  }
  // Visibility from an earlier process does not prove durability: confirm the
  // existing intent (file then parent) before replaying its queue migration.
  await persistExecutionResumeIntent(deps.fs, load.intent);
  // The intent was persisted before the original pending move. Replaying only the
  // queue migration cannot start work; the consumer performs idempotent resume.
  return { handled: true, recovered: await _recoverWithoutResult(deps, filePath, task) };
}

/**
 * Phase 1933 Step E：持久等待事实恢复分支。
 * Phase 1934 Step D（F-13）：处置统一——与运行中唤醒/deadline 定时器共用
 * wait-disposition 协议（deadline 优先于 ready；expired 走失败投递/terminal
 * intent 协议而非仅 move failed；resume 先留可恢复迁移意图再 move 再清事实）。
 * 返回 handled=false = 无有效等待事实（缺席或损坏），继续既有决策序。
 */
async function _recoverLLMWait(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask, resultDir: string,
): Promise<{ handled: boolean; recovered: number }> {
  const load = await loadLLMWait(deps.fs, resultDir);
  if (load === undefined) return { handled: false, recovered: 0 };

  if (load.kind === 'corrupt') {
    // Phase 1934 Step D：损坏不删除（原文保留作证据；不清未知记录）——audit 留证
    // 后 fall through 既有决策序；任务经既有分支离开 running 后恢复不再触碰该
    // 事实（无死循环），与运行中唤醒的“不动不删”语义一致。
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'llm_wait_corrupt',
      error: load.detail,
    });
    return { handled: false, recovered: 0 };
  }

  const outcome = await applyWaitDisposition(
    {
      fs: deps.fs,
      auditWriter: deps.auditWriter,
      unifiedCompletion: deps.unifiedCompletion,
      sendFallbackResult: deps.sendFallbackResult,
      writeInboxAsync: deps.writeInboxAsync,
      recoveryFallbackPass: deps.recoveryFallbackPass,
    },
    { filePath, task, fact: load.fact, gate: deps.waitGate },
  );
  // resumed=1（回 pending 重调度）；expired/kept/deferred/raced 均非 recovered。
  return { handled: true, recovered: outcome.kind === 'resumed' ? 1 : 0 };
}

/**
 * Phase 1396 Step L: recovery decision order is fixed —
 *   sent marker → committed envelope → durable input → Step J intermediate →
 *   no result.
 * phase 1890 Step C：pre-Step-J bare result.txt 兼容面删除（存量废弃）——裸
 * result.txt 不再特设分类，直落 _recoverWithoutResult 常规路径。
 * Terminal classification always comes from the committed envelope.
 * Indeterminate state keeps the task in running/ and is audited — never
 * silently defaulted to success.
 */
async function _recoverSubAgentTask(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask,
): Promise<number> {
  const store = createProcessedResultStore(deps.fs);
  const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
  const inputPath = `${resultDir}/${POST_PROCESS_INPUT_FILE}`;

  if (deps.unifiedCompletion && await readCancelIntent(deps.fs, String(task.id))) {
    return _recoverWithoutResult(deps, filePath, task);
  }

  // Phase 1933 Step E：等待分支置于决策序最前——等待事实存在时任务从未完成
  // 执行（executor 判定共享 LLM 故障后持久化等待即 return），sent marker /
  // committed envelope / durable input 等后续分支的产物不可能存在。
  const executionIntent = await _recoverExecutionContextIntent(deps, filePath, task, resultDir);
  if (executionIntent.handled) return executionIntent.recovered;

  const waitOutcome = await _recoverLLMWait(deps, filePath, task, resultDir);
  if (waitOutcome.handled) return waitOutcome.recovered;

  let alreadySent = false;
  try {
    alreadySent = await hasConfirmedSentMarker(deps.fs, task.id);
  } catch (err) {
    // A visible marker that cannot be confirmed authorizes nothing: do not read
    // input, resend, re-process, or move. The marker stays for a later recovery.
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'sent_marker_durability_failed',
      error: formatErr(err),
    });
    return 0;
  }

  if (alreadySent && deps.unifiedCompletion) {
    emitRecoveryFailed(deps.auditWriter, { taskId: task.id, context: 'legacy_sent_without_completion',
      error: 'confirmed legacy submission has no completion envelope; task held for evidence' });
    return 0;
  }
  if (alreadySent) {
    await _recoverAlreadySent(deps, filePath, task, store);
    return 0;
  }

  // Committed envelope: resend exactly it; the processor is never re-run.
  let envelope: ProcessedTaskResult | undefined;
  try {
    envelope = await store.read(task.id);
  } catch (err) {
    // corrupt/future/IO — fail-observable, never default to success
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'envelope_read_failed',
      error: formatErr(err),
    });
    return 0;
  }
  if (envelope) {
    return await _recoverWithEnvelope(deps, filePath, task, envelope);
  }

  let inputPresent = false;
  try {
    inputPresent = await deps.fs.exists(inputPath);
  } catch (err) {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'post_process_input_read_failed',
      error: formatErr(err),
    });
    return 0;
  }
  if (inputPresent) {
    // Durable input present but envelope not committed; replay the processor once.
    return await _recoverWithInput(deps, filePath, task, resultDir, store);
  }

  // Step J intermediate (result.txt + result-meta.json): migrate once into an envelope.
  const migration = await _migrateStepJIntermediate(deps, task, store);
  if (migration === 'migrated') {
    const migrated = await store.read(task.id);
    if (migrated) {
      return await _recoverWithEnvelope(deps, filePath, task, migrated);
    }
    return 0;
  }
  if (migration === 'indeterminate') {
    return 0; // audited in _migrateStepJIntermediate; keep running
  }

  if (deps.execution) {
    if (deps.isExecutionInputPrepared && !(await deps.isExecutionInputPrepared(task.id as FullTaskId))) {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'execution_input_not_prepared',
        error: 'task requeued pending owner input preparation; dispatch remains paused',
      });
      // Startup has no live owner to reconnect for an unprepared legacy task. Requeue
      // only its queue file; owner preparation must succeed before dispatch can start.
      return await _recoverWithoutResult(deps, filePath, task);
    }
    // open is the only startup admission: never infer not-started from missing new
    // files and never create a successor without an explicit LLM resume intent.
    const observation = await deps.execution.open({
      runId: task.id,
      resultDir,
    });
    if (observation.kind !== 'found') {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'execution_open_not_attachable',
        error: `${observation.kind}${'reason' in observation ? `: ${observation.reason}` : ''}`,
      });
      return 0;
    }
    if (observation.view.outcome?.recovery === 'uncertain_side_effect') {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'execution_uncertain_side_effect_held',
        error: observation.view.outcome.content,
      });
      return 0;
    }
    if (observation.view.outcome?.recovery === 'execution_context') {
      const readiness = await deps.execution.inspectRecoveryReadiness({ runId: task.id, resultDir });
      if (readiness.kind !== 'ready' || readiness.previousAttemptId !== observation.identity.attemptId) {
        deps.auditWriter.write(
          TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_BLOCKED,
          `taskId=${task.id}`,
          `attemptId=${observation.identity.attemptId}`,
          `reason=${readiness.kind === 'ready' ? 'attempt_changed_during_readiness' : readiness.reason}`,
          ...(readiness.kind === 'blocked' ? [`evidenceRef=${readiness.evidenceRef}`]
            : observation.view.outcome.evidenceRef !== undefined ? [`evidenceRef=${observation.view.outcome.evidenceRef}`] : []),
        );
        if (readiness.kind === 'blocked') {
          await deliverExecutionContextNotice(
            { fs: deps.fs, auditWriter: deps.auditWriter, selfInbox: deps.selfInbox },
            task,
            {
              code: readiness.reason,
              content: observation.view.outcome.content,
              evidenceRef: readiness.evidenceRef,
              execution: observation.identity,
            },
          );
        }
        // Unavailable/raced readiness and notification failure alike hold running;
        // neither is authority to resume, post-process, deliver, or terminate.
        return 0;
      }
      await persistExecutionResumeIntent(deps.fs, {
        schema_version: 1,
        taskId: task.id,
        runId: task.id,
        resultDir,
        previousAttemptId: readiness.previousAttemptId,
        reason: 'execution_context',
        createdAtMs: Date.now(),
      });
      return await _recoverWithoutResult(deps, filePath, task);
    }
    if (observation.view.outcome === undefined && observation.owner !== 'alive') {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'execution_owner_gone_without_outcome',
        error: `attempt=${observation.identity.attemptId}`,
      });
      return 0;
    }
    // Publish the observed identity before pending requeue. Dispatch can therefore
    // attach with open even after a start→link crash; it never needs a second start.
    await persistTaskExecutionLink(deps.fs, task, observation.identity);
    // A settled outcome or live observation is re-attached by dispatch through open;
    // start/resume are not called by this recovery branch.
    return await _recoverWithoutResult(deps, filePath, task);
  }

  return await _recoverWithoutResult(deps, filePath, task);
}

async function _recoverWithInput(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask, resultDir: string, store: ProcessedResultStore,
): Promise<number> {
  const sendResult = deps.sendResult ?? defaultSendResult;
  const resultDeliveryDeps: ResultDeliveryDeps = { writeInboxAsync: deps.writeInboxAsync };

  let input;
  try {
    input = await readPostProcessInput(deps.fs, resultDir);
  } catch (err) {
    // Durability failures keep their typed stage/receipt/cause and use the new
    // context. Parse/shape failures keep the existing corrupt/read surfaces.
    const durabilityFailure = err instanceof ExecutionRecordDurabilityError;
    const corrupt = err instanceof PostProcessInputRecordError
      && (err.reason === 'corrupt' || err.reason === 'unsupported_version');
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: durabilityFailure
        ? 'post_process_input_durability_failed'
        : corrupt
          ? 'post_process_input_corrupt'
          : 'post_process_input_read_failed',
      error: formatErr(err),
    });
    return 0;
  }
  if (input === undefined) {
    // Present at the decision check but gone when read: do not fall through to
    // "no result" (which would re-execute the LLM); hold running this round.
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'post_process_input_read_failed',
      error: 'post-process input disappeared after presence check',
    });
    return 0;
  }

  if (deps.unifiedCompletion) {
    // A durable post-process input records content, not why execution ended.
    // Never fabricate sourceKind=completed: the legacy classifier keeps its
    // existing business classification and cancellation needs an owner fact.
    const outcome: TaskExecutionOutcome = {
      content: input.content,
      sourceIsError: input.source_is_error,
    };
    const consumption = await consumeObservedTaskOutcome(task, outcome, {
      fs: deps.fs,
      auditWriter: deps.auditWriter,
      postProcessors: deps.postProcessors ?? new Map(),
      deliverySink: deps.deliverySink ?? { deliver: async () => ({ kind: 'delivered' }) },
      unifiedCompletion: deps.unifiedCompletion,
      processing: deps.processing,
      ...(deps.selfInbox !== undefined ? { selfInbox: deps.selfInbox } : {}),
    }, Date.parse(task.createdAt) || Date.now());
    if (consumption.kind === 'held') {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'post_process_replay_held',
        error: consumption.reason,
      });
    }
    return 0;
  }

  let envelope: ProcessedTaskResult;
  try {
    envelope = await applyPostProcessor(
      { content: input.content, sourceIsError: input.source_is_error },
      task,
      deps.postProcessors ?? new Map(),
      deps.fs,
      deps.auditWriter,
    );
  } catch (err) {
    // phase 1863 (AT-D14)：defer 分道——未注册=永久、handler defer=有界；其余保持原重试语义。
    if (err instanceof PostProcessorDeferredError) {
      if (err.kind === 'not_registered') {
        emitTaskPostProcessorMissing(deps.auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          processorName: task.postProcessor ?? '',
          reason: 'not_registered',
        });
        await _recoverToFailed(deps, filePath, task, 'post_processor_not_registered', 'post_processor_missing_move_failed');
        return 0;
      }
      const deferCount = await recordProcessorDefer(deps.fs, deps.auditWriter, task);
      if (deferCount >= MAX_POST_PROCESSOR_DEFERS) {
        emitTaskPostProcessorMissing(deps.auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          processorName: task.postProcessor ?? '',
          reason: 'defer_bounded',
        });
        await _recoverToFailed(deps, filePath, task, 'post_processor_defer_bounded', 'post_processor_defer_bounded_move_failed');
        return 0;
      }
    }
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'post_process_replay_failed',
      error: formatErr(err),
    });
    // Leave in running; next recovery will retry (bounded for handler defers).
    return 0;
  }

  try {
    await store.commit(task.id, envelope);
  } catch (err) {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'post_process_replay_commit_failed',
      error: formatErr(err),
    });
    return 0;
  }
  try {
    await store.projectText(task.id, envelope);
  } catch (err) {
    // Non-authoritative projection — observable but blocks neither delivery nor move.
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'post_process_replay_projection_failed',
      error: formatErr(err),
    });
  }

  try {
    await sendResult(deps.fs, deps.auditWriter, task, envelope, resultDeliveryDeps);
  } catch (err) {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'post_process_replay_delivery_failed',
      error: formatErr(err),
    });
    // Envelope is committed — next recovery resends it without re-running the processor.
    return 0;
  }

  await _moveToEnvelopeTerminal(deps, filePath, task, envelope, 'post_process_input_replayed');
  return 0;
}

async function _recoverToDone(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask, reason: string,
  moveFailedContext: string,
): Promise<void> {
  await deps.fs.move(filePath, `${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)
    .then(async () => {
      // C.3 (phase 989): mirror _recoverWithEnvelope cleanup / D5 hygiene / retry-count file 不 accumulate
      // phase 18: narrow ENOENT silent + 其他 IO error audit emit (Design Principle 不可预期失败暴露而非吞没)
      await deps.fs.delete(RETRY_COUNT_PATH(task.id)).catch((err) => {
        if (!isFileNotFound(err)) {
          emitRecoveryFailed(deps.auditWriter, {
            taskId: task.id,
            context: 'retry_counter_cleanup_failed',
            error: formatErr(err),
          });
        }
        // silent: ENOENT/FS_NOT_FOUND first-time recovery、retry-count file 未生成、cleanup 无目标
      });
      emitRecovered(deps.auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        reason,
      });
    })
    .catch(async (moveErr) => {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: moveFailedContext,
        error: formatErr(moveErr),
      });
      // Keep running file — sent marker ensures idempotency on next recovery.
    });
}

async function _recoverToFailed(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask, reason: string,
  moveFailedContext: string,
): Promise<void> {
  await deps.fs.move(filePath, `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)
    .then(async () => {
      // C.3 (phase 989): mirror _recoverWithEnvelope cleanup / D5 hygiene / retry-count file 不 accumulate
      await deps.fs.delete(RETRY_COUNT_PATH(task.id)).catch((err) => {
        if (!isFileNotFound(err)) {
          emitRecoveryFailed(deps.auditWriter, {
            taskId: task.id,
            context: 'retry_counter_cleanup_failed',
            error: formatErr(err),
          });
        }
        // silent: ENOENT/FS_NOT_FOUND first-time recovery、retry-count file 未生成、cleanup 无目标
      });
      emitRecovered(deps.auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        reason,
      });
    })
    .catch(async (moveErr) => {
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: moveFailedContext,
        error: formatErr(moveErr),
      });
      // Keep running file — terminalState ensures correct routing on next recovery.
    });
}

async function _recoverAlreadySent(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask, store: ProcessedResultStore,
): Promise<void> {
  // The committed envelope is the terminal classification authority — even when
  // terminalState was never persisted (crash between sent marker and move).
  let envelope: ProcessedTaskResult | undefined;
  try {
    envelope = await store.read(task.id);
  } catch (err) {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'sent_envelope_read_failed',
      error: formatErr(err),
    });
    return; // corrupt/future/IO — keep running; never default to done
  }
  if (envelope) {
    await _moveToEnvelopeTerminal(deps, filePath, task, envelope, 'sent_envelope');
    return;
  }

  // terminalState 分流（现行面；phase 1890 Step C：audit 行分类的 legacy 回退已删）。
  const terminalState = _terminalStateOf(task);
  if (terminalState === 'failed') {
    await _recoverToFailed(deps, filePath, task, 'terminal_state_failed', 'terminal_state_failed_move_failed');
    return;
  }
  if (terminalState === 'done') {
    await _recoverToDone(deps, filePath, task, 'terminal_state_done', 'alreadysent_move_failed');
    return;
  }
  const migration = await _migrateStepJIntermediate(deps, task, store);
  if (migration === 'migrated') {
    const migrated = await store.read(task.id);
    if (migrated) {
      await _moveToEnvelopeTerminal(deps, filePath, task, migrated, 'sent_stepj_migrated');
    }
    return;
  }
  if (migration === 'indeterminate') {
    return; // audited; keep running
  }
  emitLegacyResultClassificationUnknown(deps.auditWriter, {
    fullTaskId: task.id as FullTaskId,
    shortTaskId: taskShortId(task),
  });
}

/** terminalState persisted by moveTaskToDone/Failed before the terminal move. */
function _terminalStateOf(task: SubAgentTask): 'done' | 'failed' | undefined {
  const ts = ((task as unknown) as Record<string, unknown>).terminalState as string | undefined;
  if (ts === 'done' || ts === 'failed') return ts;
  return undefined;
}

/** Step J intermediate migration with audit; commit failure is fail-observable. */
async function _migrateStepJIntermediate(
  deps: RecoverTasksDeps, task: SubAgentTask, store: ProcessedResultStore,
): Promise<'migrated' | 'absent' | 'indeterminate'> {
  let result: 'migrated' | 'absent' | 'indeterminate';
  try {
    result = await store.migrateIntermediate(task);
  } catch (err) {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'stepj_intermediate_migrate_failed',
      error: formatErr(err),
    });
    return 'indeterminate';
  }
  if (result === 'indeterminate') {
    emitRecoveryFailed(deps.auditWriter, {
      taskId: task.id,
      context: 'stepj_intermediate_indeterminate',
    });
  }
  return result;
}

/** Terminal move routed by the envelope: is_error=true → failed, false → done. */
async function _moveToEnvelopeTerminal(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask,
  envelope: ProcessedTaskResult, reason: string,
): Promise<void> {
  if (envelope.isError) {
    await _recoverToFailed(deps, filePath, task, reason, 'envelope_terminal_move_failed');
  } else {
    await _recoverToDone(deps, filePath, task, reason, 'envelope_terminal_move_failed');
  }
}

/**
 * Resend a committed envelope (unchanged bytes, no processor re-run) with the
 * retry-counter / dead-letter guard. Terminal classification is envelope.isError.
 */
async function _recoverWithEnvelope(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask, envelope: ProcessedTaskResult,
): Promise<number> {
  const { fs, auditWriter } = deps;
  if (deps.unifiedCompletion) {
    const migrated = await migrateLegacyTaskToV2({ fs: deps.fs }, { task });
    if (migrated.kind !== 'migrated' && migrated.kind !== 'already_migrated') {
      emitRecoveryFailed(deps.auditWriter, { taskId: task.id, context: 'legacy_completion_migration_pending', error: JSON.stringify(migrated) });
    }
    return 0;
  }
  const sendResult = deps.sendResult ?? defaultSendResult;
  const sendFallbackResult = deps.sendFallbackResult ?? defaultSendFallbackResult;
  const resultDeliveryDeps: ResultDeliveryDeps = { writeInboxAsync: deps.writeInboxAsync };
  const retryPath = RETRY_COUNT_PATH(task.id);

  let retryCount = 0;
  let counterCorrupt = false;
  try {
    const raw = await fs.read(retryPath);
    const parsed = parseInt(raw, 10);
    if (Number.isNaN(parsed) || parsed < 0) {
      counterCorrupt = true;
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'retry_counter_corrupt',
        raw: auditWriter.preview(raw),
      });
    } else {
      retryCount = parsed;
    }
  } catch (err) {
    // phase 1154 r+ derive: 统一用 foundation helper (FileSystem 抽象层抛 FS_NOT_FOUND)
    // first-run / file 不存在 silent OK；其他 IO 错 audit（防 silent retry counter reset）
    if (!isFileNotFound(err)) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'retry_counter_read_failed',
        error: formatErr(err),
      });
      // Phase 889: non-ENOENT counter read failure must stop this recovery attempt.
      return 0;
    }
  }

  // counterCorrupt → force dead-letter promotion 防永循环 retry
  if (counterCorrupt) {
    retryCount = MAX_RECOVERY_RETRIES;
  }

  const completeDelivery = async (): Promise<void> => {
    // phase 789 / phase 2292 D: marker durability is the precondition for
    // consuming the delivery fact. Hold running without touching the retry
    // counter or moving terminal; never treat this as an inbox/delivery failure.
    try {
      await persistSentMarker(fs, task.id);
    } catch (e) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'sent_marker_persist_failed',
        error: formatErr(e),
      });
      return;
    }
    await fs.delete(retryPath).catch((err) => {
      if (!isFileNotFound(err)) {
        emitRecoveryFailed(auditWriter, {
          taskId: task.id,
          context: 'retry_counter_cleanup_failed',
          error: formatErr(err),
        });
      }
    });
    await _moveToEnvelopeTerminal(deps, filePath, task, envelope, 'result_envelope_resent');
  };
  const failDelivery = async (): Promise<void> => {
    retryCount++;
    try {
      await fs.writeAtomic(retryPath, String(retryCount));
    } catch (e) {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'retry_counter_persist_failed',
        error: formatErr(e),
      });
      return;
    }
    if (retryCount >= MAX_RECOVERY_RETRIES) {
      await _moveToDeadLetter(deps, filePath, task, retryCount, retryPath);
      return;
    }
    emitRecoveryFailed(auditWriter, {
      taskId: task.id,
      context: 'retry_pending',
      retryCount,
      maxRetries: MAX_RECOVERY_RETRIES,
    });
  };

  let fallbackQueued = false;
  const resultSent = await sendResult(fs, auditWriter, task, envelope, resultDeliveryDeps)
    .then(() => true)
    .catch(async (e) => {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'resend_result_failed',
        error: formatErr(e),
      });
      const fallbackFailed = async (fallbackErr: unknown): Promise<void> => {
        emitRecoveryFailed(auditWriter, {
          taskId: task.id,
          context: 'fallback_send_failed',
          error: formatErr(fallbackErr),
        });
      };
      if (await queueRecoveryFallback(
        deps,
        task,
        envelope,
        'result_envelope_recovery_fallback',
        completeDelivery,
        async (fallbackErr) => { await fallbackFailed(fallbackErr); await failDelivery(); },
      )) {
        fallbackQueued = true;
        return false;
      }
      try {
        await sendFallbackResult(fs, auditWriter, task, envelope, resultDeliveryDeps);
        return true;
      } catch (fallbackErr) {
        await fallbackFailed(fallbackErr);
        return false;
      }
    });

  if (fallbackQueued) return 0;
  if (resultSent) await completeDelivery();
  else await failDelivery();
  return 0;
}

async function _moveToDeadLetter(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask, retryCount: number, retryPath: string,
): Promise<void> {
  const { fs, auditWriter } = deps;
  await fs.move(filePath, `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)
    .then(async () => {
      // Phase 874: only cleanup retry counter on successful move
      await fs.delete(retryPath).catch((cleanupErr) => {
        if (!isFileNotFound(cleanupErr)) {
          emitRecoveryFailed(auditWriter, {
            taskId: task.id,
            context: 'dead_letter_retrypath_cleanup_failed',
            error: formatErr(cleanupErr),
          });
        }
        // silent: ENOENT/FS_NOT_FOUND — retry counter already absent; cleanup has no target
      });
      // Phase 875: only emit dead-letter audit after the move succeeds.
      emitRecoveryDeadLetter(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        retries: retryCount,
      });
    })
    .catch(async (moveErr) => {
      emitRecoveryFailed(auditWriter, {
        taskId: task.id,
        context: 'dead_letter_move_failed',
        error: formatErr(moveErr),
      });
      // Keep running file + retry counter for next recovery attempt.
    });
}

async function _recoverWithoutResult(
  deps: RecoverTasksDeps, filePath: string, task: SubAgentTask,
): Promise<number> {
  // phase 1119 P1-15: terminalState 分流（mirror _recoverAlreadySent）——
  // 已宣告终态的任务不得移回 pending 重执行。
  if (deps.unifiedCompletion && await readCancelIntent(deps.fs, String(task.id))) {
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const wait = await loadLLMWait(deps.fs, resultDir);
    let hasBinding = false;
    try {
      hasBinding = await readTaskExecutionLinkForQuery(deps.fs, task.id as FullTaskId) !== undefined;
    } catch {
      // silent: an unreadable link is unknown (treated as a binding), never absence.
      hasBinding = true;
    }
    const target = await readCancelTarget(deps.fs, String(task.id));
    hasBinding ||= target.kind !== 'absent';
    if (wait?.kind === 'ok' && !hasBinding) {
      // A genuinely unstarted waiting task may be cancelled while waiting, but
      // only after excluding every execution binding. Absence of the owner is
      // not inferred from the wait file alone.
      let observed: Awaited<ReturnType<TaskExecutionPort['open']>> | undefined;
      if (deps.execution) {
        try {
          observed = await deps.execution.open({ runId: task.id, resultDir });
        } catch (error) {
          emitRecoveryFailed(deps.auditWriter, { taskId: task.id,
            context: 'cancel_recovery_open_failed', error: formatErr(error) });
          return 0;
        }
      }
      if (!deps.execution || observed?.kind === 'not_found' || observed?.kind === 'legacy') {
        await deps.unifiedCompletion.commit(task, cancelledWhileWaitingResult(),
          { terminal: 'failed', disposition: 'cancelled', delivery: task.deliveryMode ?? 'inbox' });
        return 0;
      }
    }
    // Step D: hand the exact binding/outcome to the cancellation driver. Never
    // move the task back to pending or fabricate a not-executed cancellation.
    emitRecoveryFailed(deps.auditWriter, { taskId: task.id, context: 'cancel_recovery_delegated',
      error: 'cancellation driver owns target binding and real outcome consumption' });
    return 0;
  }
  const terminalState = ((task as unknown) as Record<string, unknown>).terminalState as string | undefined;
  if (deps.unifiedCompletion && terminalState !== undefined) {
    emitRecoveryFailed(deps.auditWriter, { taskId: task.id, context: 'terminal_result_missing',
      error: `terminal=${terminalState}; complete result required before moving queue` });
    return 0;
  }
  if (terminalState === 'failed') {
    await _recoverToFailed(deps, filePath, task, 'terminal_state_failed', 'without_result_failed_move_failed');
    return 0;
  }
  if (terminalState === 'done') {
    await _recoverToDone(deps, filePath, task, 'terminal_state_done', 'without_result_done_move_failed');
    return 0;
  }

  const pendingPath = `${TASKS_QUEUES_PENDING_DIR}/${task.id}.json`;
  let recovered = 1;
  await deps.fs.move(filePath, pendingPath)
    .then(() => {
      emitRecovered(deps.auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        kind: task.kind,
        from: 'running',
        to: 'pending',
      });
    })
    .catch(async (moveErr) => {
      recovered = 0; // move failed — not recovered
      emitRecoveryFailed(deps.auditWriter, {
        taskId: task.id,
        context: 'without_result_move_failed',
        error: formatErr(moveErr),
      });
      // Keep running file — next recovery will retry the move back to pending.
    });
  return recovered;
}

async function _loadPendingTasks(deps: RecoverTasksDeps): Promise<void> {
  const { fs, auditWriter } = deps;
  const pendingEntries = await fs.list(TASKS_QUEUES_PENDING_DIR);
  for (const entry of pendingEntries) {
    if (!entry.name.endsWith('.json')) continue;
    try {
      const content = await fs.read(entry.path);
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch (e) {
        await backupCorruptTask(fs, auditWriter, entry.path, content, e);
        continue;
      }
      if (!validateTaskShape(parsed)) {
        await backupCorruptTask(fs, auditWriter, entry.path, content, new Error('shape_mismatch'));
        continue;
      }
      // 文件保留 / by _initialScanPending 入队
    } catch (err) {
      const errMsg = formatErr(err);
      emitRecoveryFailed(auditWriter, {
        path: entry.path,
        context: 'load_pending',
        error: errMsg,
      });
    }
  }
}


/**
 * Recover tasks from filesystem on startup
 * - Pending tasks: load into queue
 * - Running tasks: move back to pending (they need to be re-executed)
 */
export async function recoverTasks(deps: RecoverTasksDeps): Promise<void> {
  const { auditWriter } = deps;
  try {
    const recoveryFallbackPass = createRecoveryFallbackPass(deps);
    const recoveredFromRunning = await _recoverRunningTasks({ ...deps, recoveryFallbackPass });
    await recoveryFallbackPass.flush();
    await _loadPendingTasks(deps);

    let pendingCount: number;
    try {
      const pendingEntries = await deps.fs.list(TASKS_QUEUES_PENDING_DIR);
      pendingCount = pendingEntries.filter(e => e.name.endsWith('.json')).length;
    } catch (e) {
      emitRecoveryFailed(auditWriter, {
        source: 'system',
        context: 'recovery_pending_list_failed',
        error: formatErr(e),
      });
      throw e;
    }

    let failedCount: number;
    try {
      const failedEntries = await deps.fs.list(TASKS_QUEUES_FAILED_DIR);
      failedCount = failedEntries.filter(e => e.name.endsWith('.json')).length;
    } catch (e) {
      emitRecoveryFailed(auditWriter, {
        source: 'system',
        context: 'recovery_failed_list_failed',
        error: formatErr(e),
      });
      throw e;
    }

    emitRecoveryComplete(auditWriter, {
      pending: pendingCount,
      recoveredRunning: recoveredFromRunning,
      failed: failedCount,
    });
  } catch (err) {
    const errMsg = formatErr(err);
    emitRecoveryFailed(auditWriter, {
      source: 'system',
      context: 'recovery_top',
      error: errMsg,
    });
    throw err; // Phase 877: recovery failure must prevent initialization
  }
}
