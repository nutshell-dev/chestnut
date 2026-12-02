/**
 * AsyncTaskSystem audit event names.
 *
 * Module-owned event namespace per H1 design.
 * 字符串值 + 模块自治 const 集合 / 与起步态 events.ts TASK_ + PENDING_ + TOOL_TASK_ 系列等价 / 0 漂移。
 */
export const TASK_AUDIT_EVENTS = {
  TASK_SCHEDULED: 'task_scheduled',
  TASK_STARTED: 'task_started',
  TASK_COMPLETED: 'task_completed',
  PENDING_INGEST_FAILED: 'pending_ingest_failed',
  PENDING_QUEUE_OVERFLOW: 'task_pending_queue_overflow',
  PENDING_QUEUE_OVERFLOW_NOTIFIED: 'task_pending_queue_overflow_notified',
  PENDING_WATCHER_FAILED: 'task_pending_watcher_failed',
  PENDING_WATCHER_CALLBACK_FAILED: 'task_pending_watcher_callback_failed',
  RECOVERED: 'task_recovered',
  RECOVERY_COMPLETE: 'task_recovery_complete',
  RECOVERY_FAILED: 'task_recovery_failed',
  RECOVERY_FALLBACK_BATCH: 'task_recovery_fallback_batch',
  RECOVERY_DEAD_LETTER: 'task_recovery_dead_letter',
  START_FAILED: 'task_start_failed',
  HANDLER_FAILED: 'task_handler_failed',
  RESULT_WRITE_FAILED: 'task_result_write_failed',
  INBOX_WRITE_FAILED: 'task_inbox_write_failed',
  SHUTDOWN_TIMEOUT: 'task_shutdown_timeout',
  SHUTDOWN_REQUESTED: 'task_shutdown_requested',
  SHUTDOWN_PENDING: 'task_shutdown_pending',
  SHUTDOWN_FAILED: 'task_shutdown_failed',
  SHUTDOWN_COMPLETED: 'task_shutdown_completed',
  MOVE_FAILED: 'task_move_failed',
  TASK_MOVED: 'task_moved',
  TASK_CANCEL_RACE_LOST_TO_DISPATCH: 'task_cancel_race_lost_to_dispatch',
  CANCELLED: 'task_cancelled',
  TOOL_RETRY: 'tool_task_retry',
  TOOL_ASYNC_RESULT: 'tool_async_result',                // ← NEW (phase 850 / r108 F fork F2.3)
  SHUTDOWN_PENDING_CLEANUPS_DRAINED: 'task_shutdown_pending_cleanups_drained',
  TASK_CORRUPT: 'task_corrupt',                            // ← NEW (phase 852 / r110 F fork)
  CANCEL_PROMISE_REJECTED: 'task_cancel_promise_rejected', // ← NEW (phase 859 / r111 H fork Sa.2)
  CANCEL_SETTLE_TIMEOUT: 'task_cancel_settle_timeout',
  RESULT_DELIVERY_ENSURE_DIR_FAILED: 'result_delivery_ensure_dir_failed',  // ← NEW (phase 878 / B-β2)
  PARSE_FAILED: 'task_parse_failed', // ← NEW (phase 1013 / r123 E fork E.4)
  RESULT_DELIVERY_FAILED: 'task_result_delivery_failed', // ← NEW (phase 1069 / T3)
  RUNNING_FILE_DELETE_FAILED: 'task_running_file_delete_failed', // ← NEW (phase 1324 / r137 C fork F.hot.6)
  TASK_SHUTDOWN_TIMEOUT_HIT: 'task_shutdown_timeout_hit', // ← NEW (phase 1332 / r138 C fork N4)
  INVARIANT_VIOLATION: 'async_task_invariant_violation',  // phase 66 NEW
  ASYNC_TASK_INVARIANT_VIOLATED: 'async_task_invariant_violated', // phase 239 Step A
  ASYNC_TASK_QUEUE_CROSS_SOURCE_MISMATCH: 'async_task_queue_cross_source_mismatch', // phase 239 Step B
  ASYNC_TASK_QUEUE_CROSS_SOURCE_SKIPPED: 'async_task_queue_cross_source_skipped', // phase 239 Step B
  TASK_MIGRATED_REGISTERED: 'task_migrated_registered', // phase 770 Step B
  EXEC_IDENTITY_CHECKPOINTED: 'async_exec_identity_checkpointed',
  EXEC_CHECKPOINT_COMPLETED_SYNC: 'async_exec_checkpoint_completed_sync',
  TASK_MIGRATED_COMPLETED: 'task_migrated_completed', // phase 770 Step A
  TASK_MIGRATED_PID_REUSED: 'task_migrated_pid_reused', // phase 770 Step A
  TASK_MIGRATED_TIMED_OUT: 'task_migrated_timed_out', // phase 777 Step A
  TASK_MIGRATED_EXEC_TERMINATION: 'task_migrated_exec_termination', // phase 1269 Step E
  MIGRATED_TRUNCATED_RESULT_DELIVERED: 'task_migrated_truncated_result_delivered', // phase 1119 Step A
  TASK_QUERY_FILE_CORRUPT: 'task_query_file_corrupt', // phase 844 Step B
  TASK_QUERY_RESULT_IO_ERROR: 'task_query_result_io_error', // phase 844 Step B
  SHORT_ID_INDEX_LOAD_FAILED: 'short_id_index_load_failed', // phase 854
  SHORT_ID_INDEX_REBUILT: 'short_id_index_rebuilt', // phase 854
  SHORT_ID_COLLISION: 'short_id_collision', // phase 854
  PREPARED_TASK_REPLAY_CONFIRMED: 'prepared_task_replay_confirmed', // phase 1206 Step A
  PREPARED_TASK_IDENTITY_CONFLICT: 'prepared_task_identity_conflict', // phase 1206 Step A
  PREPARED_TASK_CLAIM_BACKFILLED: 'prepared_task_claim_backfilled', // phase 1904 Step D
  // Phase 1947 Step B: claim staging 清理失败（正常路径 finally / 启动 sweep）——不阻断调度，但必须可观察
  PREPARED_CLAIM_STAGING_CLEANUP_FAILED: 'prepared_claim_staging_cleanup_failed',
  POST_PROCESSOR_DEFERRED: 'task_post_processor_deferred', // Phase 1396 Step J
  TASK_POSTPROCESSOR_MISSING: 'task_post_processor_missing', // phase 1863 (AT-D14)
  LEGACY_RESULT_CLASSIFICATION_UNKNOWN: 'legacy_result_classification_unknown', // Phase 1396 Step L
  // Phase 1933 Step E：ATS 持久等待（共享 LLM 故障）生命周期留痕
  TASK_LLM_WAIT_PERSISTED: 'task_llm_wait_persisted',   // executor 判定共享故障 → 等待事实落盘、任务留 running
  TASK_LLM_WAIT_RESUMED: 'task_llm_wait_resumed',       // 恢复路径 gate 就绪 → 清事实、回 pending 重调度
  TASK_LLM_WAIT_CONTINUED: 'task_llm_wait_continued',   // 恢复路径 gate 未就绪/缺席 → 保持 waiting
  TASK_LLM_WAIT_EXPIRED: 'task_llm_wait_expired',       // 等待 deadline 到期 → failed（不误转成功）
  // Phase 1951 Step B：SubAgent 游标声明副作用不确定 → 任务留 running（不投递不终态）
  TASK_UNCERTAIN_SIDE_EFFECT: 'task_uncertain_side_effect',
  // Phase 2296 Step E: independent delivery attempt/submission lifecycle.
  DELIVERY_ATTEMPT_STARTED: 'task_delivery_attempt_started',
  DELIVERY_SUBMITTED: 'task_delivery_submitted',
  DELIVERY_RETRY_SCHEDULED: 'task_delivery_retry_scheduled',
  DELIVERY_BLOCKED: 'task_delivery_blocked',
  DELIVERY_CONFLICT: 'task_delivery_conflict',
  DELIVERY_MIGRATED: 'task_delivery_migrated',
  // Phase 2284 F1/F2: durable owner block and ATS notification lifecycle.
  TASK_EXECUTION_CONTEXT_BLOCKED: 'task_execution_context_blocked',
  TASK_EXECUTION_CONTEXT_NOTICE_INTENT_PERSISTED: 'task_execution_context_notice_intent_persisted',
  TASK_EXECUTION_CONTEXT_NOTICE_INTENT_FAILED: 'task_execution_context_notice_intent_failed',
  TASK_EXECUTION_CONTEXT_NOTICE_DELIVERED: 'task_execution_context_notice_delivered',
  TASK_EXECUTION_CONTEXT_NOTICE_DELIVERY_FAILED: 'task_execution_context_notice_delivery_failed',
  TASK_EXECUTION_CONTEXT_NOTICE_RECEIPT_PERSISTED: 'task_execution_context_notice_receipt_persisted',
  TASK_EXECUTION_CONTEXT_NOTICE_RECEIPT_FAILED: 'task_execution_context_notice_receipt_failed',
} as const;
