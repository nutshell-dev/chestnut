/**
 * @module L4.AsyncTaskSystem.AuditEmit
 * Typed audit emit functions for async-task-system.
 *
 * Per-event typed payload enforces phase 706 audit key naming decision tree
 * (business ID typed camelCase: taskId= / toolName= / toolUseId=).
 * Zero audit row format change — typed emit serializes bit-identical to string col.
 */

import type { AuditLog } from '../../foundation/audit/index.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';
import type { FullTaskId, ShortTaskId } from './types.js';
import type { llmProviderProtocol } from '../../foundation/llm-provider/index.js';
type ToolUseId = llmProviderProtocol.ToolUseId;



// ─── TASK_SCHEDULED ───────────────────────────────────────────────────────────
export function emitTaskScheduled(
  audit: AuditLog,
  opts: {
    fullTaskId: FullTaskId;
    shortTaskId: ShortTaskId;
    kind: string;
    parent?: string;
    maxSteps?: number;
    tool?: string;
    indexPersisted?: boolean;
  },
): void {
  const cols: (string | number)[] = [
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `kind=${opts.kind}`,
  ];
  if (opts.parent !== undefined) cols.push(`parent=${opts.parent}`);
  if (opts.maxSteps !== undefined) cols.push(`maxSteps=${opts.maxSteps}`);
  if (opts.tool !== undefined) cols.push(`tool=${opts.tool}`);
  if ('indexPersisted' in opts) cols.push(`indexPersisted=${opts.indexPersisted}`);
  audit.write(TASK_AUDIT_EVENTS.TASK_SCHEDULED, ...cols);
}

// ─── TASK_STARTED ─────────────────────────────────────────────────────────────
export function emitTaskStarted(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TASK_STARTED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  );
}

// ─── TASK_COMPLETED ───────────────────────────────────────────────────────────
export function emitTaskCompleted(
  audit: AuditLog,
  opts: {
    fullTaskId: FullTaskId;
    shortTaskId: ShortTaskId;
    status: 'ok' | 'err';
    kind: string;
    parent?: string;
    callerType?: string;
    intent?: string;
    elapsedMs?: number;
    len?: number;
    subAuditPath?: string;
    toolName?: string;
    retries?: number;
    errorCategory?: string;
  },
): void {
  // phase 706: raw status 加 key= prefix、与同 fn 其他 cols 统一形态、forensic 可 join status 维度
  const cols: (string | number)[] = [
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `status=${opts.status}`,
    `kind=${opts.kind}`,
  ];
  if (opts.parent !== undefined) cols.push(`parent=${opts.parent}`);
  if (opts.callerType !== undefined) cols.push(`callerType=${opts.callerType}`);
  if (opts.intent !== undefined) cols.push(`intent=${opts.intent}`);
  if (opts.errorCategory !== undefined) cols.push(`error_category=${opts.errorCategory}`);
  if (opts.elapsedMs !== undefined) cols.push(`elapsed_ms=${opts.elapsedMs}`);
  if (opts.len !== undefined) cols.push(`len=${opts.len}`);
  if (opts.subAuditPath !== undefined) cols.push(`subAuditPath=${opts.subAuditPath}`);
  if (opts.toolName !== undefined) cols.push(`toolName=${opts.toolName}`);
  if (opts.retries !== undefined) cols.push(`retries=${opts.retries}`);
  audit.write(TASK_AUDIT_EVENTS.TASK_COMPLETED, ...cols);
}

// ─── TASK_POSTPROCESSOR_MISSING (phase 1863 AT-D14) ───────────────────────────
/**
 * post-processor 无法完成 → 任务 terminal failed 的专属留痕。
 * `reason=not_registered`：未注册（装配面 initialize 后冻结，缺失=永久，不再留 running 等待注册）；
 * `reason=defer_bounded`：handler 内部 defer 累计达上限（有界重试界外）。
 * task 记录移入 failed/、result 目录保留 post-process input 作为证据。
 */
export function emitTaskPostProcessorMissing(
  audit: AuditLog,
  opts: {
    fullTaskId: FullTaskId;
    shortTaskId: ShortTaskId;
    processorName: string;
    reason: 'not_registered' | 'defer_bounded';
  },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TASK_POSTPROCESSOR_MISSING,
    `taskId=${opts.fullTaskId}`,
    `shortId=${opts.shortTaskId}`,
    `processorName=${opts.processorName}`,
    `reason=${opts.reason}`,
  );
}

// ─── PENDING_INGEST_FAILED ────────────────────────────────────────────────────
export function emitPendingIngestFailed(
  audit: AuditLog,
  opts: {
    taskId?: string;
    context?: string;
    path?: string;
    error: string;
  },
): void {
  const cols: (string | number)[] = [];
  if (opts.taskId !== undefined) cols.push(`taskId=${opts.taskId}`);
  if (opts.context !== undefined) cols.push(`context=${opts.context}`);
  if (opts.path !== undefined) cols.push(`path=${opts.path}`);
  cols.push(`error=${opts.error}`);
  audit.write(TASK_AUDIT_EVENTS.PENDING_INGEST_FAILED, ...cols);
}

// ─── PENDING_QUEUE_OVERFLOW ───────────────────────────────────────────────────
export function emitPendingQueueOverflow(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; queueLength: number; cap: number },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.PENDING_QUEUE_OVERFLOW,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `queueLength=${opts.queueLength}`,
    `cap=${opts.cap}`,
  );
}

// ─── PENDING_QUEUE_OVERFLOW_NOTIFIED ──────────────────────────────────────────
export function emitPendingQueueOverflowNotified(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; queueLength: number; cap: number },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.PENDING_QUEUE_OVERFLOW_NOTIFIED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `queueLength=${opts.queueLength}`,
    `cap=${opts.cap}`,
  );
}

// ─── PENDING_WATCHER_FAILED / PENDING_WATCHER_CALLBACK_FAILED ─────────────────
export function emitPendingWatcherFailed(
  audit: AuditLog,
  opts: { event: typeof TASK_AUDIT_EVENTS.PENDING_WATCHER_FAILED | typeof TASK_AUDIT_EVENTS.PENDING_WATCHER_CALLBACK_FAILED; path: string; context: string; reason: string },
): void {
  audit.write(opts.event, `path=${opts.path}`, `context=${opts.context}`, `reason=${opts.reason}`);
}

// ─── RECOVERED ────────────────────────────────────────────────────────────────
export function emitRecovered(
  audit: AuditLog,
  opts: {
    fullTaskId: FullTaskId;
    shortTaskId: ShortTaskId;
    kind?: string;
    from?: string;
    to?: string;
    reason?: string;
  },
): void {
  const cols: (string | number)[] = [
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  ];
  if (opts.kind !== undefined) cols.push(`kind=${opts.kind}`);
  if (opts.from !== undefined) cols.push(`from=${opts.from}`);
  if (opts.to !== undefined) cols.push(`to=${opts.to}`);
  if (opts.reason !== undefined) cols.push(`reason=${opts.reason}`);
  audit.write(TASK_AUDIT_EVENTS.RECOVERED, ...cols);
}

// ─── RECOVERY_COMPLETE ────────────────────────────────────────────────────────
export function emitRecoveryComplete(
  audit: AuditLog,
  opts: { pending: number; recoveredRunning: number; failed: number },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.RECOVERY_COMPLETE,
    'system',
    `pending=${opts.pending}`,
    `recovered_running=${opts.recoveredRunning}`,
    `failed=${opts.failed}`,
  );
}

// ─── RECOVERY_FAILED ──────────────────────────────────────────────────────────
export function emitRecoveryFailed(
  audit: AuditLog,
  opts: {
    taskId?: string;
    path?: string;
    source?: string;
    context: string;
    error?: string;
    raw?: string;
    evidence?: string;
    retryCount?: number;
    maxRetries?: number;
  },
): void {
  const cols: (string | number)[] = [];
  if (opts.taskId !== undefined) cols.push(`taskId=${opts.taskId}`);
  if (opts.path !== undefined) cols.push(`path=${opts.path}`);
  if (opts.source !== undefined) cols.push(`source=${opts.source}`);
  cols.push(`context=${opts.context}`);
  if (opts.raw !== undefined) cols.push(`raw=${opts.raw}`);
  if (opts.retryCount !== undefined) cols.push(`retryCount=${opts.retryCount}`);
  if (opts.maxRetries !== undefined) cols.push(`maxRetries=${opts.maxRetries}`);
  if (opts.error !== undefined) cols.push(`error=${opts.error}`);
  if (opts.evidence !== undefined) cols.push(`evidence=${opts.evidence}`);
  audit.write(TASK_AUDIT_EVENTS.RECOVERY_FAILED, ...cols);
}

// ─── RECOVERY_DEAD_LETTER ─────────────────────────────────────────────────────
export function emitRecoveryDeadLetter(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; retries: number },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.RECOVERY_DEAD_LETTER,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `retries=${opts.retries}`,
    'action=move_to_failed',
  );
}

// ─── START_FAILED ─────────────────────────────────────────────────────────────
export function emitStartFailed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; context?: string; error: string },
): void {
  const cols: (string | number)[] = [
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  ];
  if (opts.context !== undefined) cols.push(`context=${opts.context}`);
  cols.push(`error=${opts.error}`);
  audit.write(TASK_AUDIT_EVENTS.START_FAILED, ...cols);
}

// ─── HANDLER_FAILED ───────────────────────────────────────────────────────────
export function emitHandlerFailed(
  audit: AuditLog,
  opts: {
    fullTaskId: FullTaskId;
    shortTaskId: ShortTaskId;
    context?: string;
    error?: string;
    evidence?: string;
    parent?: string;
    name?: string;
    tool?: string;
  },
): void {
  const cols: (string | number)[] = [
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  ];
  if (opts.tool !== undefined) cols.push(`tool=${opts.tool}`);
  if (opts.context !== undefined) cols.push(`context=${opts.context}`);
  if (opts.name !== undefined) cols.push(`name=${opts.name}`);
  if (opts.parent !== undefined) cols.push(`parent=${opts.parent}`);
  if (opts.error !== undefined) cols.push(`error=${opts.error}`);
  if (opts.evidence !== undefined) cols.push(`evidence=${opts.evidence}`);
  audit.write(TASK_AUDIT_EVENTS.HANDLER_FAILED, ...cols);
}

// ─── RESULT_WRITE_FAILED ──────────────────────────────────────────────────────
export function emitResultWriteFailed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; context: string; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.RESULT_WRITE_FAILED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `context=${opts.context}`,
    `error=${opts.error}`,
  );
}

// ─── INBOX_WRITE_FAILED ───────────────────────────────────────────────────────
export function emitInboxWriteFailed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; context?: string; error: string },
): void {
  const cols: (string | number)[] = [
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  ];
  if (opts.context !== undefined) cols.push(`context=${opts.context}`);
  cols.push(`error=${opts.error}`);
  audit.write(TASK_AUDIT_EVENTS.INBOX_WRITE_FAILED, ...cols);
}

// ─── SHUTDOWN_TIMEOUT ─────────────────────────────────────────────────────────
export function emitShutdownTimeout(audit: AuditLog): void {
  audit.write(TASK_AUDIT_EVENTS.SHUTDOWN_TIMEOUT);
}

// ─── MOVE_FAILED ──────────────────────────────────────────────────────────────
export function emitMoveFailed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; context: string; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.MOVE_FAILED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `context=${opts.context}`,
    `error=${opts.error}`,
  );
}

// ─── TASK_CANCEL_RACE_LOST_TO_DISPATCH ────────────────────────────────────────
export function emitTaskCancelRaceLostToDispatch(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TASK_CANCEL_RACE_LOST_TO_DISPATCH,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  );
}

// ─── CANCELLED ────────────────────────────────────────────────────────────────
export function emitCancelled(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; from: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.CANCELLED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `from=${opts.from}`,
  );
}

// ─── TOOL_RETRY ───────────────────────────────────────────────────────────────
export function emitToolRetry(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; tool: string; attempt: number; max: number; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TOOL_RETRY,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `tool=${opts.tool}`,
    `attempt=${opts.attempt}`,
    `max=${opts.max}`,
    `error=${opts.error}`,
  );
}

// ─── TOOL_ASYNC_RESULT ────────────────────────────────────────────────────────
export function emitToolAsyncResult(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; toolName: string; toolUseId: ToolUseId },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TOOL_ASYNC_RESULT,
    `tool_name=${opts.toolName}`,
    `tool_use_id=${String(opts.toolUseId)}`,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  );
}

// ─── SHUTDOWN_PENDING_CLEANUPS_DRAINED ────────────────────────────────────────
export function emitShutdownPendingCleanupsDrained(audit: AuditLog): void {
  audit.write(TASK_AUDIT_EVENTS.SHUTDOWN_PENDING_CLEANUPS_DRAINED);
}

// ─── TASK_CORRUPT ─────────────────────────────────────────────────────────────
export function emitTaskCorrupt(
  audit: AuditLog,
  opts: { backup: string; moveOk: boolean; moveError?: string; error: string },
): void {
  const cols: (string | number)[] = [
    `backup=${opts.backup}`,
    `move_ok=${opts.moveOk}`,
  ];
  if (!opts.moveOk && opts.moveError !== undefined) {
    cols.push(`move_error=${opts.moveError}`);
  }
  cols.push(`error=${opts.error}`);
  audit.write(TASK_AUDIT_EVENTS.TASK_CORRUPT, ...cols);
}

// ─── CANCEL_PROMISE_REJECTED ──────────────────────────────────────────────────
export function emitCancelPromiseRejected(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.CANCEL_PROMISE_REJECTED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `error=${opts.error}`,
  );
}

export function emitCancelSettleTimeout(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; timeoutMs: number },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.CANCEL_SETTLE_TIMEOUT,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `timeout_ms=${opts.timeoutMs}`,
  );
}

// ─── RESULT_DELIVERY_ENSURE_DIR_FAILED ────────────────────────────────────────
export function emitResultDeliveryEnsureDirFailed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; dir: string; code: string; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.RESULT_DELIVERY_ENSURE_DIR_FAILED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `dir=${opts.dir}`,
    `code=${opts.code}`,
    `error=${opts.error}`,
  );
}

// ─── PARSE_FAILED ─────────────────────────────────────────────────────────────
export function emitParseFailed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; context: string; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.PARSE_FAILED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `context=${opts.context}`,
    `error=${opts.error}`,
  );
}

// ─── RESULT_DELIVERY_FAILED ───────────────────────────────────────────────────
export function emitResultDeliveryFailed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; reason: string; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.RESULT_DELIVERY_FAILED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `reason=${opts.reason}`,
    `error=${opts.error}`,
  );
}

// ─── PREPARED TASK IDENTITY ───────────────────────────────────────────────────
export function emitPreparedTaskReplayConfirmed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; lifecycleDir: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.PREPARED_TASK_REPLAY_CONFIRMED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `lifecycleDir=${opts.lifecycleDir}`,
  );
}

export function emitPreparedTaskIdentityConflict(
  audit: AuditLog,
  opts: {
    fullTaskId: FullTaskId;
    shortTaskId: ShortTaskId;
    lifecycleDir: string;
    reason: string;
  },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `lifecycleDir=${opts.lifecycleDir}`,
    `reason=${opts.reason}`,
  );
}

/** phase 1904 Step D: 旧 task（无稳定 claim）首次 replay 时一次性补建 claim。 */
export function emitPreparedTaskClaimBackfilled(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.PREPARED_TASK_CLAIM_BACKFILLED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  );
}

// ─── TASK_MIGRATED_EXEC_TERMINATION (phase 1269 Step E) ───
/**
 * Termination outcome audit for migrated exec. Every L1 terminate call from
 * runtime (caller abort / persist failure / hard timeout) or restart
 * recovery must emit exactly one row with the full three-state outcome.
 * `indeterminate` must surface its reason and must never be flattened.
 */
export function emitMigratedExecTermination(
  audit: AuditLog,
  opts: {
    taskId: string;
    context: 'caller_abort' | 'persist_failed' | 'identity_checkpoint_failed' | 'hard_timeout' | 'recovery_hard_timeout' | 'recovery_terminal_intent' | 'pre_deadline_termination';
    /** Identity cols, e.g. ['leader_pid=123', 'process_group_id=123']. */
    identityCols: string[];
    trigger: string;
    termSent: boolean;
    killSent: boolean;
    status: 'gone' | 'still_alive' | 'indeterminate';
    reason?: string;
    evidence?: string;
  },
): void {
  const cols: (string | number)[] = [
    `taskId=${opts.taskId}`,
    `context=${opts.context}`,
    ...opts.identityCols,
    `trigger=${opts.trigger}`,
    `term_sent=${opts.termSent}`,
    `kill_sent=${opts.killSent}`,
    `status=${opts.status}`,
  ];
  if (opts.reason !== undefined) cols.push(`reason=${opts.reason}`);
  if (opts.evidence !== undefined) cols.push(`evidence=${opts.evidence}`);
  audit.write(TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION, ...cols);
}

// ─── LEGACY_RESULT_CLASSIFICATION_UNKNOWN (Phase 1396 Step L) ────────────────
/**
 * A legacy (pre-envelope) result cannot be reliably classified as done/failed
 * from the committed envelope, terminalState, or typed task_completed audit
 * evidence. The task stays in running/ for manual recovery — never guessed.
 */
export function emitLegacyResultClassificationUnknown(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.LEGACY_RESULT_CLASSIFICATION_UNKNOWN,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
  );
}

// ─── TASK_LLM_WAIT_* (Phase 1933 Step E) ─────────────────────────────────────
/** executor 判定共享 LLM 故障 → 等待事实已落盘、任务留 running（不投递不终态）。 */
export function emitLLMWaitPersisted(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; orchestratorInstance: string; nextProbeAt: number },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TASK_LLM_WAIT_PERSISTED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `orchestrator_instance=${opts.orchestratorInstance}`,
    `nextProbeAt=${opts.nextProbeAt}`,
  );
}

/** 恢复路径 gate 就绪 → 等待事实已清除、任务回 pending 重调度。 */
export function emitLLMWaitResumed(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; orchestratorInstance: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TASK_LLM_WAIT_RESUMED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `orchestrator_instance=${opts.orchestratorInstance}`,
  );
}

/** 恢复路径 gate 未就绪/缺席 → 任务保持 waiting（留 running，不进其他分支）。 */
export function emitLLMWaitContinued(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; orchestratorInstance: string; nextProbeAt: number; reason: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TASK_LLM_WAIT_CONTINUED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `orchestrator_instance=${opts.orchestratorInstance}`,
    `nextProbeAt=${opts.nextProbeAt}`,
    `reason=${opts.reason}`,
  );
}

/** 等待 deadline 到期 → 等待事实清除、任务转 failed（deadline 不是成功）。 */
export function emitLLMWaitExpired(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; orchestratorInstance: string; expiresAt: number },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TASK_LLM_WAIT_EXPIRED,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `orchestrator_instance=${opts.orchestratorInstance}`,
    `expiresAt=${opts.expiresAt}`,
  );
}

// ─── TASK_UNCERTAIN_SIDE_EFFECT (Phase 1951 Step B) ──────────────────────────
/**
 * SubAgent 恢复游标声明工具副作用不确定 → 任务留 running：不投递普通失败结果、
 * 不做 done/failed 终态迁移。uncertain 不是失败也不是成功；权威事实归 SubAgent
 * recovery store，本事件只是 ATS 侧结算决策的可观测面。
 */
export function emitUncertainSideEffect(
  audit: AuditLog,
  opts: { fullTaskId: FullTaskId; shortTaskId: ShortTaskId; reason: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.TASK_UNCERTAIN_SIDE_EFFECT,
    `fullTaskId=${opts.fullTaskId}`,
    `shortTaskId=${opts.shortTaskId}`,
    `reason=${audit.message(opts.reason)}`,
  );
}

// ─── Phase 2296 Step E: delivery attempt/submission events ────────────────────
export function emitDeliveryAttemptStarted(
  audit: AuditLog,
  opts: { packetId: string; attemptId: string; attempt: number },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.DELIVERY_ATTEMPT_STARTED,
    `packetId=${opts.packetId}`,
    `attemptId=${opts.attemptId}`,
    `attempt=${opts.attempt}`,
  );
}

export function emitDeliverySubmitted(
  audit: AuditLog,
  opts: { packetId: string; attemptId: string; submittedAt: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.DELIVERY_SUBMITTED,
    `packetId=${opts.packetId}`,
    `attemptId=${opts.attemptId}`,
    `submittedAt=${opts.submittedAt}`,
  );
}

export function emitDeliveryRetryScheduled(
  audit: AuditLog,
  opts: { packetId: string; attemptId: string; nextAttemptAt: string; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.DELIVERY_RETRY_SCHEDULED,
    `packetId=${opts.packetId}`,
    `attemptId=${opts.attemptId}`,
    `nextAttemptAt=${opts.nextAttemptAt}`,
    `error=${audit.message(opts.error)}`,
  );
}

export function emitDeliveryBlocked(
  audit: AuditLog,
  opts: { packetId?: string; stage: string; error: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
    ...(opts.packetId === undefined ? [] : [`packetId=${opts.packetId}`]),
    `stage=${opts.stage}`,
    `error=${audit.message(opts.error)}`,
  );
}

export function emitDeliveryConflict(
  audit: AuditLog,
  opts: { packetId: string; reason: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.DELIVERY_CONFLICT,
    `packetId=${opts.packetId}`,
    `reason=${audit.message(opts.reason)}`,
  );
}

export function emitDeliveryMigrated(
  audit: AuditLog,
  opts: { taskId: string; inputHash: string; outputHash: string },
): void {
  audit.write(
    TASK_AUDIT_EVENTS.DELIVERY_MIGRATED,
    `taskId=${opts.taskId}`,
    `inputHash=${opts.inputHash}`,
    `outputHash=${opts.outputHash}`,
  );
}
