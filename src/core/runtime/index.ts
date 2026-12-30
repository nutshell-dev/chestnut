/**
 * @module L4.Runtime
 * phase 488: barrel re-export RELOAD_LLM_CONFIG_MESSAGE_TYPE for cli/config
 * Runtime — 核心运行时编排器。
 */

export { Runtime } from './runtime.js';
export type {
  RuntimeOptions,
  RuntimeProductionOptions,
  RuntimeConfigApplication,
  RuntimeConfigApplicationPort,
  RuntimeDependencies,
  TurnResult,
  RuntimeTurnSignal,
  GuidanceCompose,
  GuidanceEnvelope,
  AppliedLLMIdentityPublishOutcome,
  RuntimeStopFailure,
  RuntimeStopUnknown,
  RuntimeResourceObservation,
  RuntimeStopObservation,
  RuntimeStopHandle,
  RuntimeFinalKind,
  RuntimeStopOutcome,
  RuntimeStopPort,
  InputEvidence,
  InterruptedInputSink,
} from './types.js';
// phase 1856 (AE-D5): turn/provider 生命周期回调归 Runtime（invoke owner）；stream 段协议不转发
export type { TurnLifecycleCallbacks, ProviderLifecycleCallbacks, RuntimeTurnCallbacks } from './turn-callbacks.js';
// phase 1847: 原始批次交接 / 可失败格式化边界类型
export type { PreparedInboxEntry, PreparedInboxBatch, FormattedInboxBatch } from './types.js';
// Phase 1967 Step B: inbox 注入预算常量/类型与选择辅助
export {
  INBOX_BATCH_MAX_ITEMS,
  INBOX_BATCH_MAX_FORMATTED_BYTES,
  DEFAULT_INBOX_FORMAT_BUDGET,
  orderInboxEntries,
  formattedMessageBytes,
  type InboxFormatBudget,
} from './inbox-budget.js';
export { createRuntime, type CreateRuntimeOptions } from './create-runtime.js';
// phase 488: reload inbox protocol barrel re-export (cli/config caller)
export { RELOAD_LLM_CONFIG_MESSAGE_TYPE } from './inbox-message-types.js';
export { USER_INTERRUPT_MESSAGE_TYPE } from './inbox-message-types.js';
export { runtimeMotionConfigSchema } from './config-schema.js';
export { clawConfigSchema } from './claw-config-schema.js';
