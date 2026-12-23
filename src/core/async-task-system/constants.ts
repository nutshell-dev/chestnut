/** Default maximum concurrent tasks */
export const DEFAULT_MAX_CONCURRENT_TASKS = 3;

/**
 * AsyncTaskSystem retry exponential backoff base delay (ms).
 * 失败 task retry 首次延迟、后续 retry 用 `baseDelay * 2^attempt`。
 * Default = 500ms 行业 retry backoff 经验值（< 1s, 0 starvation 风险）。
 */
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;

/** Dispatch loop error backoff delay before retrying (1s; matches task retry base granularity). */
export const DISPATCH_ERROR_RETRY_DELAY_MS = 1_000;

/**
 * Shutdown remaining task promises drain grace cap.
 * phase 779 Step B: AsyncTaskSystem.shutdown() drains pendingCleanups after task-timeout race
 * using `Promise.race([allSettled(remainingPromises), setTimeout(grace)])` to avoid indefinite
 * hangs on misbehaving tasks. 1s grace = 同 `EXEC_SIGKILL_GRACE_MS` (foundation/process-exec/exec.ts)
 * + POSIX SIGTERM grace period industry default 模板 mirror.
 * phase 863 const promote (r111 J fork / `feedback_config_defaults_single_source`).
 */
export const SHUTDOWN_DRAIN_GRACE_MS = 1000;

/**
 * AsyncTaskSystem.shutdown() default timeoutMs.
 * Caller 不传 timeoutMs 时使用此默认值；超过此时间未 drain 完则 timedOut=true 返 false。
 * 与 SHUTDOWN_DRAIN_GRACE_MS 独立可变（前者是整体 shutdown 上限、后者是 task race 后 cleanup grace）。
 * phase 105 const 化（修 phase 1xx pre-existing system.ts:704 inline default、playbook §fallback default 子型）
 */
export const SHUTDOWN_DEFAULT_TIMEOUT_MS = 30_000;

/** Maximum time cancel() waits for a running task to cooperate after abort. */
export const CANCEL_SETTLE_TIMEOUT_MS = 5_000;

/**
 * Pending queue 上限 / 达此 cap 时 schedule 触发 reject + audit emit
 * + notify motion (overflow notification per phase 670).
 */
export const PENDING_QUEUE_MAX = 1000;

/**
 * Phase 1902 Step D: prepared schedule 身份解析的有限重读次数。
 * winner task file 被 dispatcher/recovery 在 scan→read 窗口内移动时重读；
 * 超过次数抛 typed indeterminate，绝不静默重建身份。
 */
export const PREPARED_IDENTITY_SCAN_ATTEMPTS = 3;

/**
 * Phase 1947 Step B：prepared claim 原子发布的 staging 文件名前缀
 * （`tasks/queues/claims/.claim-staging-<uuid>`）。staging 不承载身份语义，
 * 正常路径 finally 清理、崩溃残留由 initialize() sweep 清理；读取方只认
 * `<fullId>.json` claim 路径。
 */
export const PREPARED_CLAIM_STAGING_PREFIX = '.claim-staging-';

/**
 * Phase 770: default soft timeout for async exec wrapper.
 * Commands running longer than this are migrated to background async execution
 * instead of blocking the agent turn.
 */
export const ASYNC_EXEC_SOFT_TIMEOUT_MS = 10_000;



// ─── Phase 2296 Step E: delivery retry policy ─────────────────────────────────
/** First retry delay; doubles per attempt up to the cap. */
export const DELIVERY_BACKOFF_BASE_MS = 1_000;
/** Hard cap for retry delay and for any runtime timer comparison. */
export const DELIVERY_BACKOFF_CAP_MS = 60_000;
/** Independent of task execution slots. */
export const DELIVERY_MAX_CONCURRENT_PACKETS = 3;
/** Recheck interval for scan/begin/outcome/ack failures. */
export const DELIVERY_ERROR_RECHECK_MS = 60_000;

// ─── Phase 2307 Step E: processed-result retry policy ────────────────────────
/** One initial run plus two bounded post-processor deferrals. */
export const MAX_POST_PROCESSOR_DEFERS = 3;
