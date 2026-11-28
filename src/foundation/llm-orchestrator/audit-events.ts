// src/foundation/llm-orchestrator/audit-events.ts
/**
 * LLMOrchestrator audit event names（phase 1872 Step H：声明归 owner）。
 *
 * 原文件 src/assembly/llm-audit-events.ts（phase328 起物理归 Assembly）——LLM
 * provider/retry/breaker/stream 事件协议归 LLMOrchestrator owner，Assembly 只做
 * sink 绑定。事件字面 1:1 不变（审计历史不断链）；routing 常量随属主更名
 * ASSEMBLY_LLM_FILE_ROUTING → LLM_ORCHESTRATOR_FILE_ROUTING。
 *
 * 字符串值与起步态 events.ts LLM_* 系列等价 / 0 漂移。
 */
export const LLM_AUDIT_EVENTS = {
  PROVIDER_ATTEMPT_FAILED: 'llm_provider_attempt_failed',
  PROVIDER_CLOSE_FAILED: 'llm_provider_close_failed',
  LEGACY_CONFIG_IGNORED: 'llm_legacy_config_ignored',
  RETRY_SCHEDULED: 'llm_retry_scheduled',
  PROVIDER_EXHAUSTED: 'llm_provider_exhausted',
  FALLBACK_SWITCHED: 'llm_fallback_switched',
  BREAKER_OPENED: 'llm_breaker_opened',
  BREAKER_HALF_OPEN: 'llm_breaker_half_open',
  BREAKER_CLOSED: 'llm_breaker_closed',
  HEALTHCHECK_FAILED: 'llm_healthcheck_failed',
  STREAM_RESET: 'llm_stream_reset',
  STREAM_PARSE_ERROR: 'llm_stream_parse_error',
  TOOL_ARG_PARSE_ERROR: 'llm_tool_arg_parse_error',
  IDLE_FAILOVER_TRIGGERED: 'llm_idle_failover_triggered',
  STREAM_IDLE_PROBE_ATTEMPTED: 'llm_stream_idle_probe_attempted',
  STREAM_IDLE_PROBE_SUCCEEDED: 'llm_stream_idle_probe_succeeded',
  HEDGE_STARTED: 'llm.hedge.started',
  HEDGE_PRIMARY_RECOVERED: 'llm.hedge.primary_recovered',
  HEDGE_PRIMARY_POST_FIRST_CHUNK_FAILURE: 'llm.hedge.primary_post_first_chunk_failure', // phase 289 Step A
  HEDGE_FALLBACK_COMMITTED: 'llm.hedge.fallback_committed',
  HEDGE_PRIMARY_SUCCEEDED_AFTER_RACE_LOST: 'llm.hedge.primary_succeeded_after_race_lost',
  CONTEXT_EXCEEDED_FAILOVER: 'llm_context_exceeded_failover',
  CONTEXT_EXCEEDED_THROWTHROUGH: 'llm_context_exceeded_throwthrough',
  CALL_AUDIT_WRITE_FAILED: 'llm_call_audit_write_failed',
  CALL_ATTEMPT_RESULT: 'llm_call_attempt_result',
  CALL_INVOCATION_STARTED: 'llm_call_invocation_started',
  CALL_SELECTION: 'llm_call_selection',
  INPUT_MEASUREMENT: 'llm_input_measurement',
  PROBE_TARGET_SELECTED: 'llm_probe_target_selected',
  PROBE_RESULT: 'llm_probe_result',
  PERMANENT_SKIP_RETRY: 'llm_permanent_skip_retry',
  ALL_PROVIDERS_CONTEXT_EXCEEDED: 'llm_all_providers_context_exceeded',
  RACE_LOSER_CLEANED: 'llm_race_loser_cleaned',
  SDK_CLIENT_CACHE_HIT: 'llm_sdk_client_cache_hit',
  SDK_CLIENT_CACHE_MISS: 'llm_sdk_client_cache_miss',
  // phase 1827: 恢复事实接受证据（完整新事实；admission 的单 trigger 只是显示摘要）
  RECOVERY_FACTS_ACCEPTED: 'llm_recovery_facts_accepted',
  // phase 1953: 恢复决定链证据——此前 recovery_scheduled/ready/attempt_* /state_write_failed
  // 只进 stream.jsonl 不进 audit.tsv，恢复决定（schedule 迁移/准入/就绪/写失败）在
  // audit 侧不可重建。revision 列提供与 recovery-state 磁盘 revision 的对齐锚点。
  RECOVERY_SCHEDULED: 'llm_recovery_scheduled',
  RECOVERY_READY: 'llm_recovery_ready',
  RECOVERY_ATTEMPT_ADMITTED: 'llm_recovery_attempt_admitted',
  RECOVERY_ATTEMPT_FINISHED: 'llm_recovery_attempt_finished',
  RECOVERY_STATE_WRITE_FAILED: 'llm_recovery_state_write_failed',
  RECOVERY_STATE_WRITE_DEGRADED: 'llm_recovery_state_write_degraded',
  INSTANCE_STATE_WRITE_FAILED: 'llm_instance_state_write_failed',
  INSTANCE_STATE_WRITE_DEGRADED: 'llm_instance_state_write_degraded',
} as const;


/**
 * Phase 163 业主声明 file 归属（phase 122 §5.A + §6.7 + phase 159 模式）.
 *
 * 全 'audit'：业务事件归业务事件主 file（信噪比已通过 cron tick 分流改善）.
 */
export const LLM_ORCHESTRATOR_FILE_ROUTING: Readonly<Record<string, 'audit'>> = {
  llm_provider_attempt_failed: 'audit',
  llm_provider_close_failed: 'audit',
  llm_legacy_config_ignored: 'audit',
  llm_retry_scheduled: 'audit',
  llm_provider_exhausted: 'audit',
  llm_fallback_switched: 'audit',
  llm_breaker_opened: 'audit',
  llm_breaker_half_open: 'audit',
  llm_breaker_closed: 'audit',
  llm_healthcheck_failed: 'audit',
  llm_stream_reset: 'audit',
  llm_stream_parse_error: 'audit',
  llm_tool_arg_parse_error: 'audit',
  llm_idle_failover_triggered: 'audit',
  llm_stream_idle_probe_attempted: 'audit',
  llm_stream_idle_probe_succeeded: 'audit',
  'llm.hedge.primary_post_first_chunk_failure': 'audit', // phase 289 Step A
  llm_context_exceeded_failover: 'audit',
  llm_context_exceeded_throwthrough: 'audit',
  llm_call_audit_write_failed: 'audit',
  llm_call_attempt_result: 'audit',
  llm_call_invocation_started: 'audit',
  llm_call_selection: 'audit',
  llm_input_measurement: 'audit',
  llm_probe_target_selected: 'audit',
  llm_probe_result: 'audit',
  llm_permanent_skip_retry: 'audit',
  llm_all_providers_context_exceeded: 'audit',
  llm_race_loser_cleaned: 'audit',
  llm_sdk_client_cache_hit: 'audit',
  llm_sdk_client_cache_miss: 'audit',
  llm_recovery_facts_accepted: 'audit',
  llm_recovery_scheduled: 'audit',
  llm_recovery_ready: 'audit',
  llm_recovery_attempt_admitted: 'audit',
  llm_recovery_attempt_finished: 'audit',
  llm_recovery_state_write_failed: 'audit',
  llm_recovery_state_write_degraded: 'audit',
  llm_instance_state_write_failed: 'audit',
  llm_instance_state_write_degraded: 'audit',
} as const;
