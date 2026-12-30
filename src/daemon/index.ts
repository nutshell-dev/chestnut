/**
 * @module L6.Daemon
 * Daemon module barrel
 */
export {
  DAEMON_LOG,
  DAEMON_FALLBACK_TIMEOUT_MS,
  STARTUP_CHECK_COOLDOWN_MS,
  INTERRUPT_POLL_WARN_EVERY,
  INTERRUPT_POLL_MAX_ERRORS,
  INTERRUPT_POLL_RECOVERY_BACKOFF_MS,
  EXPECTED_LLM_IDENTITY_ENV,
} from './constants.js';

export { DAEMON_AUDIT_EVENTS } from './audit-events.js';
export type { DaemonAuditEvent } from './audit-events.js';

// phase 1243 Step B: Daemon inbox message type declarations（external contribution to Assembly）
export { DAEMON_INBOX_MESSAGE_TYPES } from './inbox-formatter.js';

export { DAEMON_FILE_ROUTING } from './audit-events.js';
export { resolveDaemonEntry } from './entry-resolver.js';

// Phase 1464 Step B: daemon spawn specification 唯一 owner capability（CLIProcess/Watchdog 唯一启动规格入口）
export { createDaemonSpawnOptions } from './spawn-options.js';
export type { DaemonSpawnOptionsInput } from './spawn-options.js';

// Phase 1878 Step B: Daemon 稳定心跳协议面（Watchdog 单向消费）
export { DAEMON_HEARTBEAT_FILE, readDaemonHeartbeat } from './heartbeat-fact.js';
export type { DaemonHeartbeatFact, DaemonHeartbeatRead } from './heartbeat-fact.js';

// Phase 2135 Step B: daemon-owned turn 状态协议（EventLoop 写入 / motion viewport 只读恢复）
export {
  DAEMON_TURN_STATE_FILE,
  createDaemonTurnStateStore,
  readDaemonTurnState,
} from './turn-state.js';
export type {
  DaemonTurnState,
  DaemonTurnStateRead,
  DaemonTurnStateStore,
  DaemonTurnStateStoreOptions,
} from './turn-state.js';

// Phase 1927 Step C: motion daemon LLM 身份 ready 业务事实协议（daemon 发布 / start 消费）
export {
  MOTION_LLM_READY_FACT_SCHEMA_VERSION,
  MotionLLMIdentityMismatchError,
  MotionLLMReadyFactPublishError,
  createMotionLLMReadyFactPublisher,
  encodeMotionLLMReadyFact,
  decodeMotionLLMReadyFact,
  ensureMotionLLMIdentity,
} from './llm-ready-fact.js';
export type { MotionLLMReadyFact, MotionLLMIdentityFailure } from './llm-ready-fact.js';

// Phase 2476 Step E: Viewport 只提交可见目标；目录协议与 EventLoop 消费能力不进入 UI barrel。
export { submitInterruptTarget } from './interrupt-target.js';
export type { DaemonInterruptResult, InterruptDecision } from './interrupt-target.js';

// Phase 2476 Step G: stop 副本的独立补投/复查能力；生产调度接入归 Step K。
export { createInterruptDelivery } from './interrupt-delivery.js';
export type {
  InterruptDelivery,
  InterruptDeliveryLocation,
  InterruptDeliveryOptions,
  InterruptDeliveryOutcome,
} from './interrupt-delivery.js';
