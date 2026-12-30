import type { AuditLog, TraceId } from '../../foundation/audit/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type { StreamWriter } from '../../foundation/stream/index.js';
import type { InboxHandle, InboxMessage } from '../../foundation/messaging/index.js';
import type { llmProviderProtocol } from '../../foundation/llm-provider/index.js';
type ToolDefinition = llmProviderProtocol.ToolDefinition;
import type { Message } from '../../foundation/dialog-store/index.js';
import type { ReactiveTrimOutcome } from '../context_manager/index.js';
import type { TurnResult, RuntimeTurnCallbacks, RuntimeTurnSignal } from '../runtime/index.js';
import type { LLMFailureDisposition, LLMRecoveryFacts, LLMRecoverySchedule } from '../../foundation/llm-orchestrator/index.js';
// Phase 1847: 原始批次交接 / 可失败格式化边界类型（自 Runtime barrel 导入，type-only，
// 不新增对 Runtime 类的运行依赖）。
import type { PreparedInboxBatch, FormattedInboxBatch, InterruptedInputSink } from '../runtime/index.js';

/** Phase 2135 Step B：consumer-owned turn 持久事实写面；实现归 Daemon。 */
export interface EventLoopTurnStateSink {
  turnStart(traceId?: TraceId): void;
  turnEnd(): void;
  turnInterrupted(): void;
  turnError(): void;
  /** processTurn finally 的兜底收束；与 terminal callback 重复调用须幂等。 */
  turnFinish(): void;
}

/**
 * Phase 2476 Step I: Daemon-owned target decisions and durable input receipts.
 * Selection is an EventLoop-encoded, versioned opaque payload.
 */
export interface InterruptTargets {
  open(t: TraceId, selection: string): Promise<void>;
  /** Synchronous read-only query for this target's protected stop/archive decision. */
  accepted(t: TraceId): boolean;
  close(t: TraceId): Promise<'ended' | 'accepted' | 'unknown'>;
  pendingInputs(): Promise<readonly { target: TraceId; selection: string }[]>;
  inputsDone(t: TraceId): Promise<void>;
}

/** Consumer-owned trace capability used by EventLoop stream projection. */
export interface EventLoopTraceSource {
  getCurrentTraceId(): TraceId | undefined;
}

/**
 * phase 1856 (AE-D5): onTurnStart 语义归 EventLoop —— 唯一 invoke 点在
 * event-loop.ts 的 turn_start_callback 阶段（此前由 L3 StreamCallbacks 跨层持有）。
 */
export interface TurnStartCallback {
  onTurnStart?: (
    sources: Array<{ text: string; type: string; body?: string; id?: string }>,
    traceId?: TraceId,
  ) => void;
}

/** EventLoop 可为单轮终态显式绑定目标；Runtime 直接调用时仍沿用当前 trace 回退。 */
export interface EventLoopTerminalCallbacks {
  onTurnEnd?: (traceId?: TraceId) => void;
  onTurnError?: (error: string, traceId?: TraceId) => void;
  onTurnInterrupted?: (cause: string, message?: string, traceId?: TraceId) => void;
}

/**
 * EventLoop 装配的完整 stream 投影面：Runtime turn sink（stream 段 + turn/provider
 * 生命周期，各归 owner）+ 本模块 invoke 的 onTurnStart。
 */
export type EventLoopStreamCallbacks =
  Omit<RuntimeTurnCallbacks, keyof EventLoopTerminalCallbacks>
  & EventLoopTerminalCallbacks
  & TurnStartCallback;

/**
 * Runtime capability actually consumed by EventLoop.
 *
 * This interface deliberately lives with the consumer. Runtime satisfies it structurally;
 * EventLoop does not depend on the concrete Runtime class or expose fields it never reads.
 */
export interface EventLoopRuntime extends EventLoopTraceSource {
  abort(): void;
  ackHandles(handles: InboxHandle[], path: string): Promise<void>;
  nackHandles(handles: InboxHandle[], reason: string, path: string): Promise<void>;
  computeTurnRequestFingerprint(): Promise<string>;
  /** Phase 1153: 只读 pending 事实（准入前空工作检查）。 */
  peekPendingTurnFacts(): Promise<{ addressed: InboxMessage[]; controls: InboxMessage[] }>;
  /** Phase 1826: 尚未处理的用户干预身份（用户来源消息 id 列表，不透明）。 */
  peekPendingInterventionFacts(): Promise<{ userIds: string[] }>;
  /** Phase 1826: 等待期间的 Runtime 控制入口（应用最新配置并返回身份修订）。 */
  consumePendingControls(): Promise<{ consumed: number; configRevision?: string }>;
  /** Phase 2056：已应用配置、已提交健康与 pending 用户身份的只读 gate 投影。 */
  peekLlmGateFacts?(): Promise<{
    configurationRevision?: string;
    userMessageIds: string[];
    providerHealth: Array<{ providerId: string; epoch: number; healthKey: string }>;
  }>;
  /**
   * Phase 1847: 原始消息准备 —— 只领取/分流，返回未格式化消息及其句柄；
   * 句柄自返回起归 EventLoop 处置。准备完成不注入、不发 INBOX_INJECT。
   */
  prepareInbox(): Promise<PreparedInboxBatch>;
  /**
   * Phase 1847: 已持有句柄后的可失败格式化（只生成注入数据，不领取/不结算）；
   * 失败抛原 error，由 EventLoop 的 disposition guard 回队全批。
   * Phase 1967 Step B: 返回预算选择结果——selected（注入与 disposition 对象）
   * 与 deferred（预算未选，由 EventLoop 经 deferHandles 回 pending 轮转）。
   */
  formatPreparedInbox(batch: PreparedInboxBatch): Promise<FormattedInboxBatch>;
  /** Phase 2151 B4: final terminal-fact recheck before injection; optional for narrow test doubles. */
  recheckFormattedInbox?(batch: FormattedInboxBatch): Promise<FormattedInboxBatch>;
  /**
   * Phase 1967 Step B: 预算延后——deferred 句柄回 pending（不 ack/nack、
   * 不计 delivery_attempts）；返回失败句柄集合（成功为空数组）。
   */
  deferHandles(handles: readonly InboxHandle[], reason: string): Promise<InboxHandle[]>;
  getMessages(): Promise<Message[]>;
  getSystemPrompt(): Promise<string>;
  getToolsForLLM(): ToolDefinition[];
  /** Required whenever interruptTargets is injected; optional for legacy narrow doubles. */
  ensureInterruptedInputs?: InterruptedInputSink['ensureInterruptedInputs'];
  ackInterruptedInput?: InterruptedInputSink['ackInterruptedInput'];
  peekPendingInterruptControlIds?: () => Promise<string[]>;
  proactiveTrimIfNeeded(
    messages: Message[],
    systemPrompt: string,
    toolsForLLM: ToolDefinition[],
  ): Promise<Message[]>;
  processTurn(
    messages: Message[],
    systemPrompt: string,
    toolsForLLM: ToolDefinition[],
    callbacks?: RuntimeTurnCallbacks,
    reuseTraceId?: TraceId,
    recoveryFacts?: LLMRecoveryFacts,
    turnSignal?: RuntimeTurnSignal,
  ): Promise<TurnResult>;
  reactiveTrim(error?: unknown): Promise<ReactiveTrimOutcome>;
  /**
   * Phase 1944 Step B：LLM 失败处置事实查询（Runtime 转发 LLMOrchestrator
   * capability 的只读结论）。post-drain catch 的唯一 LLM 策略事实来源；
   * EventLoop 不得自行 classify provider 错误。失败 turn 路径改读
   * TurnResult.failureDisposition，不调本方法。
   */
  getLLMFailureDisposition(error: unknown): LLMFailureDisposition;
}

// Phase 1950 Step B：provider retry/cooldown 调度类型（phase 1268 的
// RecoverableLLMErrorClass / LLMRetryWaitingState）已随 phase 1826 owner 迁移退役，
// 本层不再声明 provider 退避/分类词汇——恢复安排唯一归 LLMOrchestrator
// （LLM owner 的 ready/at/on_change typed facts），EventLoop 只消费。

export interface EventLoopRecoveryDelays {
  /** Default: {@link INTERRUPT_RECOVERY_DELAY_MS} */
  interruptRecoveryDelayMs?: number;
  /** Default: {@link UNKNOWN_ERROR_RECOVERY_DELAY_MS} */
  unknownErrorRecoveryDelayMs?: number;
  /** Default: {@link CONTEXT_TRIM_RETRY_INITIAL_DELAY_MS} */
  contextTrimRetryInitialDelayMs?: number;
  /** Default: {@link CONTEXT_TRIM_RETRY_MAX_DELAY_MS} */
  contextTrimRetryMaxDelayMs?: number;
}

export interface LoopErrorContext {
  audit: AuditLog;
  signal?: AbortSignal;
  /** Default: {@link INTERRUPT_RECOVERY_DELAY_MS} */
  interruptRecoveryDelayMs?: number;
  /** Default: {@link UNKNOWN_ERROR_RECOVERY_DELAY_MS} */
  unknownErrorRecoveryDelayMs?: number;
}

export type LlmGateReleaseFact =
  | { kind: 'config_applied'; revision: string }
  | { kind: 'provider_health_changed'; providerId: string; epoch: number }
  | { kind: 'new_user_message'; messageId: string };

export interface LlmGateReleaseBaseline {
  configurationRevision?: string;
  userMessageIds: string[];
  providerHealth: Array<{ providerId: string; epoch: number; healthKey: string }>;
}

interface LLMRequestBlockedBase {
  version: 2;
  requestFingerprint: string;
  blockedAt: string;
  /** 进入 blocked 后的首次 gate 重建并持久化；旧 V2 缺失时先补建，不猜空基线。 */
  releaseBaseline?: LlmGateReleaseBaseline;
  /** 先持久化释放事实，再删除 blocked；删除失败可在下一 tick/重启重放。 */
  pendingRelease?: { fact: LlmGateReleaseFact; fingerprint: string };
}

export type LLMRequestBlockedState =
  | (LLMRequestBlockedBase & {
      reason: 'no_progress' | 'policy_conflict';
      before: number;
      after: number;
    })
  | (LLMRequestBlockedBase & {
      reason: 'retry_exhausted';
      attempts: number;
      maxAttempts: number;
    })
  | (LLMRequestBlockedBase & {
      /**
       * Phase 1956 Step E：TurnResult.stepSettlement=recovery_required——
       * 无法安全自动恢复（事务损坏 / 结果交付失败 / 未知系统错误）；
       * 阻断自动重试，等待人工/新事实改变 fingerprint 释放。
       */
      reason: 'recovery_required';
      /** 阻断原因证据（原始失败摘要）。 */
      detail: string;
    });
// phase 1890 Step D：provider 类阻断（invalid_request / permanent_provider_error）
// 归 LLMOrchestrator owner（phase 1826）；EventLoop 不再持有其状态变体。

export type LLMRequestGateDecision =
  | { kind: 'open'; fingerprint: string }
  | { kind: 'released'; previous: LLMRequestBlockedState; fingerprint: string; releaseFact?: LlmGateReleaseFact }
  | { kind: 'blocked'; state: LLMRequestBlockedState }
  | { kind: 'indeterminate'; error: import('../../foundation/messaging/index.js').PendingViewError };

/**
 * Phase 1396 Step E: Assembly 注入的执行停滞恢复依赖。
 * Phase 1840: 提醒链不再携带契约失败出口（failureSink 退役）；Assembly 只注入
 * 持久事实 probe 与 async-task 在途 probe。
 */
export interface EventLoopExecutionRecoveryDeps {
  /**
   * 读持久事实：本 claw 当前选中的 active contract + 最近一次持久 activity ts
   * （stream LLM output / contract 创建时间 merge）。activeContractId 存在时
   * lastActivityAt 必须非 null。
   * Phase 1841: probe 只给出当前选中的一个契约 ID（底层列表异常还可能折空）；
   * 未给出的 ID 不构成终态事实，不授权对其记录做任何清理。
   */
  // Phase 1989：lastToolCallAt 为行动信号事实（最近一次 tool_call 的 ts；无则 null，
  // EventLoop 侧 ?? 0）；与 lastActivityAt（超时基线）分离。
  probeActivity: () => Promise<{
    activeContractId?: string;
    lastActivityAt: number | null;
    lastToolCallAt: number | null;
  }>;
  /** AsyncTaskSystem 在途 probe（async task 在途不得判 stall）。 */
  isAsyncTaskInFlight?: () => Promise<boolean>;
  /** 只读 LLM owner 安排；EventLoop 不持有 turn admission controller。 */
  inspectLlmRecoverySchedule?: () => Promise<LLMRecoverySchedule | undefined>;
  /** 停滞判定超时（默认 EXECUTION_INACTIVITY_TIMEOUT_MS）。 */
  timeoutMs?: number;
}

export interface EventLoopOptions {
  runtime: EventLoopRuntime;
  fsFactory: (baseDir: string) => FileSystem;
  agentDir: string;
  clawId: string;
  audit: AuditLog;
  inbox: { clawRoot: string; fallbackTimeoutMs?: number };
  streamWriter?: StreamWriter;
  turnState?: EventLoopTurnStateSink;
  /** Step I only exposes the injectable capability; production wiring belongs to Step K. */
  interruptTargets?: InterruptTargets;
  onBatchComplete?: () => Promise<void>;
  executionRecovery?: EventLoopExecutionRecoveryDeps;
  recoveryDelays?: EventLoopRecoveryDelays;
}
