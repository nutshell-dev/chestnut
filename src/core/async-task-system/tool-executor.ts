import type { FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import type { ToolResult } from '../../foundation/tool-protocol/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { sleep, systemClock } from '../../foundation/clock/index.js';
import type { ToolTask, FullTaskId } from './types.js';
import { taskShortId } from './types.js';
import { sendToolResult as defaultSendToolResult, sendFallbackResult as defaultSendFallbackResult } from './result-delivery.js';
import type { SendToolResult, SendFallbackResult, WriteInboxAsync, ResultDeliveryDeps } from './result-delivery-types.js';
import { classifyTaskError } from './_helpers.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import {
  decodeExecutionTarget,
  observeExecutionTarget,
} from '../../foundation/process-exec/index.js';
import {
  emitTaskCompleted,
  emitHandlerFailed,
  emitToolRetry,
  emitToolAsyncResult,
} from './audit-emit.js';
import { TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_RESULTS_DIR } from './dirs.js';
import type { TaskId } from './types.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';
import {
  toolResultToCompletion,
  thrownExecutionToCompletion,
  type UnifiedCompletionPort,
} from './unified-producer.js';
import { decodeMigratedExecResult, toMigratedTaskCompletion } from './migrated-exec-result.js';


interface ExecuteToolTaskDeps {
  fs: FileSystem;
  auditWriter: AuditLog;
  retryBaseDelayMs: number;
  moveTaskToDone: (taskId: TaskId) => Promise<void>;
  moveTaskToFailed: (taskId: TaskId) => Promise<void>;
  sendToolResult?: SendToolResult<ToolTask>;
  sendFallbackResult?: SendFallbackResult<ToolTask>;
  writeInboxAsync?: WriteInboxAsync;
  /** Phase 2296 Step F: opt-in v2 completion; absent keeps the legacy path. */
  unifiedCompletion?: UnifiedCompletionPort;
}


/**
 * Read persisted migrated result from disk.
 * Returns a fallback message if the file is missing.
 */
async function readMigratedResult(fs: FileSystem, taskId: TaskId): Promise<string> {
  try {
    return await fs.read(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/result.txt`);
  } catch (err) {
    if (isFileNotFound(err)) {
      return '(no output)';
    }
    throw err;
  }
}

/** A migrated completion is only terminal when the owner left a decodable exit record. */
async function readMigratedExit(fs: FileSystem, taskId: TaskId) {
  let raw: string;
  try {
    raw = await fs.read(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/exit.json`);
  } catch (err) {
    if (isFileNotFound(err)) return undefined;
    throw err;
  }
  const decoded = decodeMigratedExecResult(raw, String(taskId));
  return decoded.kind === 'legacy' ? undefined : decoded.record;
}

/**
 * Execute a migrated tool task: monitor an already-running process and deliver
 * its result once it exits. This path does not spawn a new process.
 */
async function executeMigratedToolTask(
  task: ToolTask,
  _signal: AbortSignal,
  deps: ExecuteToolTaskDeps,
): Promise<void> {
  const { fs, auditWriter, moveTaskToDone, moveTaskToFailed } = deps;
  const sendToolResult = deps.sendToolResult ?? defaultSendToolResult;
  const sendFallbackResult = deps.sendFallbackResult ?? defaultSendFallbackResult;
  const resultDeliveryDeps: ResultDeliveryDeps = { writeInboxAsync: deps.writeInboxAsync };
  const taskStartTime = Date.now();

  // ProcessExec owns persistence decoding, PID/start-time comparison and all
  // OS observations. Unknown never becomes a successful result delivery.
  const decoded = decodeExecutionTarget(
    task.migratedExecution,
    task.migratedPid,
    task.migratedStartTime,
  );
  if (decoded.kind !== 'decoded') {
    emitHandlerFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      context: 'migrated_execution_decode_failed',
      error: decoded.reason,
      evidence: JSON.stringify(decoded.evidence),
    });
    return;
  }
  const monitorPid = decoded.target.leaderPid;
  const observation = observeExecutionTarget(decoded.target);
  if (observation.kind === 'unknown') {
    emitHandlerFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      context: 'migrated_execution_observation_unknown',
      error: observation.reason,
      evidence: JSON.stringify(observation.evidence),
    });
    return;
  }
  if (observation.kind === 'gone' && observation.reason === 'identity_changed') {
    auditWriter.write(
      TASK_AUDIT_EVENTS.TASK_MIGRATED_PID_REUSED,
      `taskId=${task.id}`,
      `pid=${monitorPid}`,
      `expected=${decoded.target.leaderStartTime ?? 'unavailable'}`,
      `actual=${observation.observedStartTime ?? 'unavailable'}`,
    );
    const errorMsg = 'Migrated process PID reused';
    if (deps.unifiedCompletion !== undefined) {
      const receipt = await deps.unifiedCompletion.commit(
        task,
        { content: errorMsg, isError: true, error: errorMsg },
        {
          terminal: 'failed',
          disposition: 'execution_failed',
          delivery: task.deliveryMode === 'foreground' ? 'foreground' : 'inbox',
        },
      );
      if (receipt.kind !== 'committed' && receipt.kind !== 'pending_confirmation') {
        emitHandlerFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          context: 'unified_completion_not_committed',
          error: receipt.kind,
        });
      }
      return;
    }
    await sendToolResult(fs, auditWriter, task, errorMsg, true, resultDeliveryDeps).catch((sendErr) => {
      emitHandlerFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'sendFallbackResult_migrated_pid_reused',
        error: formatErr(sendErr),
      });
    });
    emitTaskCompleted(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      status: 'err',
      kind: 'tool',
      toolName: task.toolName,
      errorCategory: classifyTaskError(errorMsg),
      elapsedMs: Date.now() - taskStartTime,
    });
    await moveTaskToFailed(task.id);
    return;
  }

  // The wrapper already waited for the process to exit and wrote the full
  // result.txt. The exit record is the terminal authority; result.txt is the
  // exact output bytes.
  const resultContent = await readMigratedResult(fs, task.id);
  if (deps.unifiedCompletion !== undefined) {
    const exit = await readMigratedExit(fs, task.id);
    if (exit === undefined) {
      emitHandlerFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'migrated_completion_missing_exit',
        error: 'no decodable exit record for migrated task',
      });
      return; // stay running; recovery owns the unknown terminal
    }
    const completion = toMigratedTaskCompletion(exit, resultContent, 'completed');
    if (completion.kind !== 'terminal') {
      emitHandlerFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'migrated_completion_non_terminal',
        error: completion.reason,
      });
      return;
    }
    const receipt = await deps.unifiedCompletion.commit(
      task,
      completion.completion.result,
      {
        terminal: completion.completion.terminal,
        disposition: completion.completion.disposition,
        delivery: 'inbox',
      },
    );
    if (receipt.kind !== 'committed' && receipt.kind !== 'pending_confirmation') {
      emitHandlerFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'unified_completion_not_committed',
        error: receipt.kind,
      });
    }
    emitTaskCompleted(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      status: completion.completion.result.isError ? 'err' : 'ok',
      kind: 'tool',
      toolName: task.toolName,
      elapsedMs: Date.now() - taskStartTime,
    });
    return;
  }
  const result: ToolResult = { success: true, content: resultContent };

  try {
    await sendToolResult(fs, auditWriter, task, result, false, resultDeliveryDeps);
  } catch (sendErr) {
    await sendFallbackResult(fs, auditWriter, task, { schema_version: 1, content: 'Failed to send migrated result', isError: true }, resultDeliveryDeps).catch((e) => {
      emitHandlerFailed(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        context: 'sendFallbackResult_migrated_result',
        error: formatErr(e),
      });
    });
  }

  emitTaskCompleted(auditWriter, {
    fullTaskId: task.id as FullTaskId,
    shortTaskId: taskShortId(task),
    status: 'ok',
    kind: 'tool',
    toolName: task.toolName,
    elapsedMs: Date.now() - taskStartTime,
  });

  if (task.toolUseId) {
    emitToolAsyncResult(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      toolName: task.toolName,
      toolUseId: task.toolUseId,
    });
  }

  auditWriter.write(
    TASK_AUDIT_EVENTS.TASK_MIGRATED_COMPLETED,
    `taskId=${task.id}`,
    `pid=${monitorPid}`,
  );

  await moveTaskToDone(task.id);
}

/**
 * Execute a tool task - internal method
 * Implements retry logic for idempotent tools with exponential backoff
 */
export async function executeToolTask(
  task: ToolTask,
  executeCallback: () => Promise<ToolResult>,
  signal: AbortSignal,
  deps: ExecuteToolTaskDeps,
): Promise<void> {
  // Phase 770: migrated path monitors an already-running process.
  if (task.mode === 'migrated') {
    await executeMigratedToolTask(task, signal, deps);
    return;
  }

  const { fs, auditWriter, retryBaseDelayMs, moveTaskToDone, moveTaskToFailed } = deps;
  const sendToolResult = deps.sendToolResult ?? defaultSendToolResult;
  const sendFallbackResult = deps.sendFallbackResult ?? defaultSendFallbackResult;
  const resultDeliveryDeps: ResultDeliveryDeps = { writeInboxAsync: deps.writeInboxAsync };
  const taskStartTime = Date.now();
  const unified = deps.unifiedCompletion;
  const unifiedOptions = {
    terminal: 'done' as const,
    disposition: 'returned' as const,
    delivery: task.deliveryMode === 'foreground' ? 'foreground' as const : 'inbox' as const,
  };
  let lastError: string | undefined;
  let success = false;
  let completedResult: ToolResult | undefined;
  let completedAttempt = 0;
  const maxAttempts = task.maxRetries + 1; // Initial + retries

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Check abort signal before each attempt
    if (signal.aborted) {
      lastError = 'Execution aborted';
      break;
    }

    try {
      completedResult = await executeCallback();
      completedAttempt = attempt;
      break;
    } catch (error) {
      const errorMsg = formatErr(error);
      lastError = errorMsg;

      // Check if we should retry (only idempotent tools may be retried)
      if (task.isIdempotent && attempt < task.maxRetries) {
        // Update retry count in task and persist to running file
        task.retryCount = attempt + 1;
        try {
          await fs.writeAtomic(
            `${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`,
            JSON.stringify(task, null, 2)
          );
        } catch (writeErr) {
          // Non-critical: just log
          emitHandlerFailed(auditWriter, {
            fullTaskId: task.id as FullTaskId,
            shortTaskId: taskShortId(task),
            context: 'retry_count_update',
            error: formatErr(writeErr),
          });
        }

        emitToolRetry(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          tool: task.toolName,
          attempt: attempt + 1,
          max: task.maxRetries,
          error: errorMsg,
        });

        // Exponential backoff: retryBaseDelayMs, retryBaseDelayMs*2, etc.
        const backoffMs = retryBaseDelayMs * Math.pow(2, attempt);
        await sleep(systemClock, Math.max(0, backoffMs));

        // Check abort signal after sleep
        if (signal.aborted) {
          lastError = 'Execution aborted during retry wait';
          break;
        }
      } else {
        // No more retries allowed: exit the loop
        break;
      }
    }
  }

  // Execution retries end above. Completion, delivery and audit errors must
  // never re-enter the callback or replace its result with a transport failure.
  if (completedResult !== undefined) {
    if (unified !== undefined) {
      // Phase 2296 Step F: commit result+terminal only. Delivery is a later,
      // independent attempt; a send failure can never re-enter this callback.
      const receipt = await unified.commit(task, toolResultToCompletion(completedResult), unifiedOptions);
      if (receipt.kind !== 'committed') {
        emitHandlerFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          context: 'unified_completion_not_committed',
          error: receipt.kind,
        });
        return;
      }
    } else {
      // Legacy path retained until activation.
      try {
        await sendToolResult(fs, auditWriter, task, completedResult, false, resultDeliveryDeps);
      } catch (sendErr) {
        // sendToolResult 本身失败：降级写最小通知，不进入重试（执行已成功）
        await sendFallbackResult(fs, auditWriter, task, { schema_version: 1, content: 'Failed to send result', isError: true }, resultDeliveryDeps).catch((e) => {
          emitHandlerFailed(auditWriter, {
            fullTaskId: task.id as FullTaskId,
            shortTaskId: taskShortId(task),
            context: 'sendFallbackResult_error_path',
            error: formatErr(e),
          });
        });
      }
    }
    success = true;
    emitTaskCompleted(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      status: 'ok',
      kind: 'tool',
      toolName: task.toolName,
      elapsedMs: Date.now() - taskStartTime,
      retries: completedAttempt,
    });
    // tool_async_result：仅当 toolUseId 已记录时写入
    if (task.toolUseId) {
      emitToolAsyncResult(auditWriter, {
        fullTaskId: task.id as FullTaskId,
        shortTaskId: taskShortId(task),
        toolName: task.toolName,
        toolUseId: task.toolUseId,
      });
    }
  }

  // If not successful after all attempts, send error result
  if (!success) {
    const finalError = lastError || 'Unknown error';
    if (unified !== undefined) {
      const receipt = await unified.commit(
        task,
        thrownExecutionToCompletion(finalError, task.retryCount),
        { ...unifiedOptions, terminal: 'failed', disposition: 'execution_failed' },
      );
      if (receipt.kind !== 'committed') {
        emitHandlerFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          context: 'unified_completion_not_committed',
          error: receipt.kind,
        });
      }
    } else {
      try {
        await sendToolResult(
          fs,
          auditWriter,
          task,
          task.maxRetries > 0
            ? `Execution failed after ${task.retryCount} retries: ${finalError}`
            : finalError,
          true,
          resultDeliveryDeps
        );
      } catch (sendErr) {
      // sendToolResult 失败：降级写最小通知
      await sendFallbackResult(fs, auditWriter, task, { schema_version: 1, content: finalError, isError: true }, resultDeliveryDeps).catch((e) => {
        emitHandlerFailed(auditWriter, {
          fullTaskId: task.id as FullTaskId,
          shortTaskId: taskShortId(task),
          context: 'sendFallbackResult_retry',
          error: formatErr(e),
        });
      });
      }
    }

    emitHandlerFailed(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      tool: task.toolName,
      context: 'retries_exhausted',
      error: finalError,
    });
    emitTaskCompleted(auditWriter, {
      fullTaskId: task.id as FullTaskId,
      shortTaskId: taskShortId(task),
      status: 'err',
      kind: 'tool',
      toolName: task.toolName,
      errorCategory: classifyTaskError(lastError),
      elapsedMs: Date.now() - taskStartTime,
    });
  }

  // The v2 committer owns the lifecycle move when selected; never double-move.
  if (unified !== undefined) return;
  if (success) {
    await moveTaskToDone(task.id);
  } else {
    await moveTaskToFailed(task.id);
  }
}
