/**
 * @module L4.Runtime.Types
 * Runtime interface types — 1:1 保 runtime.ts:47-126 body
 */

import type { FileSystem } from '../../foundation/fs/index.js';
import type { LLMOrchestrator, LLMRuntimeCapability, LLMFailureDisposition } from '../../foundation/llm-orchestrator/index.js';
import type { DurableOrchestratorConfig, LLMOrchestratorConfig } from '../../foundation/llm-orchestrator/index.js';
import type { AuditLog, ConfirmedAuditLog } from '../../foundation/audit/index.js';
import type { SnapshotCommitter } from '../../foundation/snapshot/index.js';
import type { DialogSessionLifecycle } from '../../foundation/dialog-store/index.js';
import type { InboxDeliverySession, InboxMessageRenderingResolver } from '../../foundation/messaging/index.js';

import type { AgentAccessBinding, ToolRegistry, ToolRegistryRuntimeCapability } from '../../foundation/tools/index.js';
import type { IToolExecutor } from '../../foundation/tools/index.js';
import type { ContextInjector } from './injector.js';
import type { SkillContextSource } from '../../foundation/skill-system/index.js';
import type { ContractRuntimeLifecycle, ContractCloseOutcome, ContractId } from '../contract/index.js';
import type { ContractTerminalFact } from '../contract/index.js';
import type { TrimRuntimePolicy } from '../context_manager/index.js';
import type { AsyncTaskRuntimeLifecycle, TaskShutdownObservation } from '../async-task-system/index.js';
import type { PermissionChecker } from '../../foundation/tool-protocol/index.js';

import type { ToolProfile } from '../../foundation/tool-protocol/index.js';

import type { InboxMessage } from '../../foundation/messaging/index.js';
import type { InboxHandle } from '../../foundation/messaging/index.js';
import type { Message } from '../../foundation/dialog-store/index.js';

/**
 * phase 1860 (RT-D6)：MemoryOnlyState 显式登记——以下 Runtime 实例内存态经设计决策
 * 不进入 checkpoint/恢复；登记即决策（DP「未经显式设计决策不得丢弃」）。
 * 恢复 SoT = DialogStore session + read-state 磁盘 + snapshot 提交（initialize 路径）：
 * - turnCount：进程内 turn 序号（audit context `turn-N`）；跨重启关联由 trace_id 承载。
 * - lastLLMCallAt：proactive trim 判据；重启归 0 = 首 turn 不触发顺手裁（runtime.ts by-design）。
 * - currentTraceId：per-turn 重设，不跨 turn 存活。
 */

/**
 * Phase 1847: 原始消息交接 —— 一条已领取（inflight）消息及其结算句柄。
 * handle 由 Messaging mint（branded），Runtime 只关联不伪造。
 */
export interface PreparedInboxEntry {
  readonly message: InboxMessage;
  readonly handle: InboxHandle;
}

/**
 * Phase 1847: Runtime.prepareInbox 的返回 —— 磁盘 inflight 消息的运行时视图。
 * 不是新持久队列，不代表智能体已收到；准备完成未格式化、未注入、未结算。
 */
export interface PreparedInboxBatch {
  readonly entries: readonly PreparedInboxEntry[];
}

/** Phase 2476 Step H: durable per-input evidence for an interrupted selection. */
export interface InputEvidence {
  readonly id: string;
  readonly state: 'present' | 'saved';
}

/** Narrow Runtime capabilities consumed by the interrupted-event owner. */
export interface InterruptedInputSink {
  ensureInterruptedInputs(inputs: readonly Message[]): Promise<readonly InputEvidence[]>;
  /** Settle one live handle; unlike legacy ackHandles, failures are delivered to the caller. */
  ackInterruptedInput(handle: InboxHandle): Promise<void>;
}

/**
 * Phase 1847: Runtime.formatPreparedInbox 的返回 —— 已领取批次的注入数据。
 * 格式化是可失败的后续动作；任一拒绝则整体抛原 error（不返回不完整 injected）。
 *
 * Phase 1967 Step B: 预算选择结果显式三分——
 * - selected：预算选中集合，注入数据（injected/sources/infos）只覆盖它，
 *   disposition（ack/nack）只作用于它；
 * - deferred：预算未选集合，caller 负责经 InboxReader.defer 回 pending
 *   （不 ack、不 nack、不计 delivery_attempts），下一轮继续轮转；
 * - oversizedAlone：单条超预算消息显式单独放行标记（不截断/不摘要，已审计）。
 */
export interface FormattedInboxBatch {
  readonly injected: Message[];
  readonly sources: Array<{ text: string; type: string; body?: string; id?: string }>;
  readonly count: number;
  readonly infos: InboxMessage[];
  readonly selected: readonly PreparedInboxEntry[];
  readonly deferred: readonly PreparedInboxEntry[];
  readonly oversizedAlone: boolean;
}



/**
 * phase 1256 Step A: guidance envelope — Runtime 格式化 inbox 时一次性持有的最小输入。
 *
 * 持久化消息已有的 `{ type, from, meta }` 原样穿过 Runtime callback boundary；
 * Assembly 不得从 meta 猜测或补写 from。字段 readonly（M#9 显式表达）。
 * Phase 2188: `meta` 只投影 Messaging codec 分类出的业务 metadata；`__*`
 * diagnostics 留在独立 `internal`，不平铺覆盖业务字段，也不序列化回 wire。
 */
export interface GuidanceEnvelope {
  readonly type: string;
  readonly from: string;
  /** Business wire metadata projected by the Messaging codec. */
  readonly meta: Readonly<Record<string, string>>;
  /** Optional internal evidence; never serialized as business metadata. */
  readonly internal?: Readonly<Record<string, string>>;
}

/**
 * phase 27 Step D P5: guidance compose callback hook、替代直接 import L6 type。
 * Assembly 注入实际 composer（基于 MotionGuidanceRegistry）、Runtime 仅调用 callback。
 * phase 1256 Step A: 收窄为单一 envelope 入参（替 positional (type, state)、消除 from 丢失）。
 */
export type GuidanceCompose = (input: GuidanceEnvelope) => { text: string } | null;

/** Phase 2257 Step F: one retained Runtime shutdown failure. */
export interface RuntimeStopFailure {
  readonly stage: string;
  readonly error: string;
  readonly workRef?: string;
}

/** A dependency whose completion could not be obtained; never fabricated as success. */
export interface RuntimeStopUnknown {
  readonly kind: 'unknown';
  readonly error: string;
}

/** Final LLM release is separate from local work completion. */
export interface RuntimeResourceObservation {
  readonly resource: 'llm';
  readonly state: 'held' | 'closed' | 'failed' | 'not_created';
  readonly error?: string;
}

/** Synchronous, I/O-free observation of the single Runtime stop operation. */
export interface RuntimeStopObservation {
  readonly observedAt: string;
  readonly work: 'active' | 'quiesced' | 'unknown';
  readonly pending: readonly string[];
  readonly failures: readonly RuntimeStopFailure[];
  readonly recoveryRefs: readonly string[];
  /** active dialog operation join 结果（'none' = 无在途）。 */
  readonly dialogJoin: 'none' | 'joined' | 'failed';
  /** ATS's original requestShutdown observation, or an explicit acquisition failure. */
  readonly tasks: TaskShutdownObservation | RuntimeStopUnknown;
  /** Contract's original close outcome, or an explicit acquisition failure. */
  readonly contractClose: ContractCloseOutcome | RuntimeStopUnknown;
  /** Local work completion never releases the LLM. */
  readonly llm: RuntimeResourceObservation;
}

export interface RuntimeStopHandle {
  snapshot(): RuntimeStopObservation;
  readonly completion: Promise<RuntimeStopObservation>;
}

export type RuntimeFinalKind = 'complete' | 'partial_failure' | 'blocked';

/** True final result: only complete requires an actually fulfilled LLM.close. */
export interface RuntimeStopOutcome extends RuntimeStopObservation {
  readonly kind: RuntimeFinalKind;
}

export interface RuntimeStopPort {
  requestStop(): RuntimeStopHandle;
  stop(): Promise<RuntimeStopOutcome>;
}

/** Phase 2151 B4: consumer-owned cancellation stop evidence boundary. */
export interface RuntimeCancellationStop {
  noteCancellationStop(
    contractId: ContractId,
    deliveryId: string,
    reason: 'observed_without_abort' | 'injected_without_abort_confirmation',
  ): Promise<boolean>;
  confirmCancellationStop(
    contractId: ContractId,
    deliveryId: string,
    evidence: 'abort' | 'worker_stopped',
  ): Promise<boolean>;
}

/** 1:1 保 runtime.ts:47-72 body */
export interface RuntimeDependencies {
  // === L1 ===
  readonly systemFs: FileSystem;

  // === L2 ===
  readonly auditWriter: AuditLog;
  /** Receipt-capable writer used for the root access admission barrier. */
  readonly confirmedAuditWriter: ConfirmedAuditLog;
  readonly access: AgentAccessBinding;
  readonly snapshot: SnapshotCommitter;
  readonly sessionManager: DialogSessionLifecycle;
  readonly inboxReader: InboxDeliverySession;

  // === L3-L5 ===
  /** Runtime 私有消费面：provider 信息、失败处置、配置重载与关闭；选择缓存由 orchestrator 自主管理。 */
  readonly llm: LLMRuntimeCapability;
  /**
   * phase 1860：转发面——ExecContext/AgentExecutor 消费的完整编排面（stream/call 等）；
   * Runtime 不消费、仅传递（Assembly 注入同一对象）。
   */
  readonly llmOrchestrator: LLMOrchestrator;
  /** phase 1860 (RT-D1)：Runtime 私有消费面——仅 getForProfile/formatForLLM 2 方法。 */
  readonly toolRegistry: ToolRegistryRuntimeCapability;
  readonly toolExecutor: IToolExecutor;
  /** Phase 773: base registry with plain sync exec for subagent spawn paths. */
  readonly baseToolRegistry?: ToolRegistry;
  readonly contractManager: ContractRuntimeLifecycle;
  /** Optional only for narrow tests; daemon assembly binds the ContractSystem owner. */
  readonly cancellationStop?: RuntimeCancellationStop;
  readonly taskSystem: AsyncTaskRuntimeLifecycle;
  /** Fixed Shadow-owner migration over ATS's narrow store; Runtime never reads payloads. */
  readonly prepareTaskExecutionInputs: () => unknown | Promise<unknown>;
  readonly skillRegistry: SkillContextSource;

  // === L4 (phase 1273) ===
  readonly permissionChecker: PermissionChecker;  // required / 编译期 enforce M#9

  // phase 1283: fsFactory inject (M#3 file I/O resource unique ownership)
  readonly fsFactory: (baseDir: string) => FileSystem;

  /** phase 521: regime 切换协调装配 / Assembly own factory / per L5.G1-G4 closure 2026-05-07 */
  readonly dialogStoreFactory: () => DialogSessionLifecycle;

  /** phase 1414/1367: Assembly 装配完成的 inbox rendering 只读查询能力。 */
  readonly formatterRegistry: InboxMessageRenderingResolver;

  /**
   * phase 27 Step D P5: guidance compose callback hook、替代直接 import L6 type。
   * Assembly 注入实际 composer（基于 MotionGuidanceRegistry）、Runtime 仅调用 callback。
   */
  readonly guidanceCompose?: GuidanceCompose;

  /**
   * phase 1869 (Step G) / phase 2094 Step C: 契约终态事实只读查询
   * （1846 `readContractTerminalFact`）。
   *
   * Runtime.prepareInbox 消费适用性判定用，判定范围：
   * - `execution_recovery` 提醒（1869 原有范围，保持不变）；
   * - `contract_created` / `contract_resume` 工作指令（2094 新增，身份由 owner 侧
   *   `getContractWorkMessageId` 判定：system 来源 + 非空 metadata.contract_id）。
   * 契约已终态（completed / failed / cancelled）→ 不交付（ack 到 done/ + 审计）。
   *
   * 保留的失败兼容边界（不变）：查询抛错 fail-open（照常交付 + 留证）——误丢唤醒
   * 机会的代价大于一次可能过期的交付；未注入 = 判定面关闭。目录为生命周期权威，
   * 只读、无缓存。字段签名与可选性均未变。
   */
  readonly contractTerminalFact?: (contractId: string) => Promise<ContractTerminalFact>;
}

/**
 * Phase 1945 Step C：一次 applied identity 发布的结果证据（publisher 成功时返回）。
 * 供 Runtime 在 runtime_llm_reloaded 审计中记录前后身份链。
 */
export interface AppliedLLMIdentityPublishOutcome {
  /** 旧事实可读时的身份摘要；用于审计前后链。 */
  readonly previousIdentity?: string;
  /** 旧事实可读性证据。 */
  readonly previousFact: 'ok' | 'missing' | 'malformed';
}

/** 1:1 保 runtime.ts:74-101 body */
export interface RuntimeConfigReloadSnapshot {
  config: LLMOrchestratorConfig;
  /** L4 持久保存修订；与配置 identity 短指纹分离。 */
  revision: string;
  /** 实际 apply/probe/ready 使用的 operational identity。 */
  identity?: string;
  /** 生产为 L4 完整有序候选 applyIdentity；兼容调用可沿用旧联合身份。 */
  reloadIdentity?: string;
}

export interface RuntimeConfigApplicationFact {
  processId: number;
  revision: string;
  identity: string;
  outcome: 'applied' | 'failed';
  publishPending: boolean;
}

export interface RuntimeConfigApplicationStore {
  read(clawId: string): RuntimeConfigApplicationFact | undefined;
  record(input: RuntimeConfigApplicationFact & { clawId: string; error?: unknown }): Promise<unknown>;
}

export interface StaticPromptSnapshot {
  readonly revision: string;
  readonly content: string;
}

/** One complete production configuration application, including all recovery and identity facts. */
export type RuntimeConfigApplication = Readonly<{
  config: DurableOrchestratorConfig;
  savedRevision: string;
  applyIdentity: Readonly<{ kind: 'apply'; value: string }>;
  operationalIdentity: Readonly<{ kind: 'operational'; value: string }>;
}>;

/** Initial construction, disk reread and narrow durable application stay on one port. */
export type RuntimeConfigApplicationPort = Readonly<{
  initial: RuntimeConfigApplication;
  load: () => Promise<RuntimeConfigApplication>;
  reload: (config: DurableOrchestratorConfig) => void;
}>;

export interface RuntimeOptions {
  clawId: string;
  clawDir: string;
  llmConfig: LLMOrchestratorConfig;
  maxSteps?: number;
  toolProfile?: ToolProfile;
  maxConsecutiveParseErrors?: number;
  maxConsecutiveMaxTokensToolUse?: number;
  idleTimeoutMs: number;   // LLM stream idle timeout（0 = 禁用、由 config boundary resolve）

  /**
   * phase 320: LLM 配置热更新 reloader。Assembly 装配期注入；调时**重读磁盘**拿最新配置。
   * inbox 收到 `reload_llm_config` 消息时由 drainInbox 拦截路径调用、传给 llm.reloadConfig。
   * undefined → 拦截路径 silent skip + audit LLM_RELOAD_SKIPPED。
   * Phase 2245：允许 Promise，以便 durable owner 在返回候选前完成锁内 ID 建档。
   */
  configReloader?: () => LLMOrchestratorConfig | RuntimeConfigReloadSnapshot
    | Promise<LLMOrchestratorConfig | RuntimeConfigReloadSnapshot>;

  /**
   * Phase 1945 Step C：兼容/测试上下文可从 configReloader 返回的同一 object
   * 派生配置身份。与 configReloader 分离注入；同步测试 double 仍由 Runtime await 兼容。
   * 生产 Assembly 直接使用 L4 snapshot 携带的 identity，不从 L2 config 反推；缺省 = 不发布身份。
   */
  configIdentityOf?: (config: LLMOrchestratorConfig) => string;

  /** 初始装配 snapshot 的 operational 身份；供 ready/probe 与持久应用事实使用。 */
  initialConfigIdentity?: string;
  /** 初始完整 applyIdentity；兼容调用缺省时回退 initialConfigIdentity。 */
  initialConfigReloadIdentity?: string;

  /**
   * Phase 1945 Step C：热重载成功后发布「本进程已应用」LLM 身份的 capability
   * （motion daemon 经 Assembly 注入；claw/测试未注入 = 不发布，行为与此前一致）。
   * Runtime 只在 llm.reloadConfig 成功后调用；抛错 = 发布失败（独立 audit，
   * 不伪装成 reload 失败，下一条 reload 命中 already_applied 时补偿重试）。
   */
  appliedLLMIdentityPublisher?: (identity: string) => Promise<AppliedLLMIdentityPublishOutcome>;

  /** L4 持久应用事实；注入后启动无需 inbox 也会对账 saved revision。 */
  configApplicationStore?: RuntimeConfigApplicationStore;

  dependencies: RuntimeDependencies;  // 必传（phase155B 起，字段随 phase155C 扩展）

  // Motion/claw 身份差异由 Assembly 按 identity 分支注入（phase266 消除 MotionRuntime subclass）
  systemPromptBuilder?: (params: {
    contextInjector: ContextInjector;
    systemFs: FileSystem;
    audit?: AuditLog;
  }) => Promise<string>;
  identityToolFilter?: (registry: ToolRegistry) => void;

  /** phase 521: regime 切换 messages 继承 strategy / default 'all' / per L5.G1+G2 */
  regimeSwitchStrategy?: 'all' | 'none' | 'last-turn';

  /** phase 1190：上下文管理器运行时配置（filterSubtypes 已移除） */
  /** Explicit Runtime-owned trim enablement; omitted/false disables trimming. */
  contextTrimmingEnabled?: boolean;

  /** phase 1861 (CM-D1)：裁剪规则注入面——缺省项回落模块常量默认值。 */
  contextTrimPolicy?: Partial<TrimRuntimePolicy>;
}

/** Narrow production construction; legacy raw-config/reload fields are deliberately absent. */
export type RuntimeProductionOptions = Omit<RuntimeOptions,
  | 'llmConfig'
  | 'configReloader'
  | 'configIdentityOf'
  | 'initialConfigIdentity'
  | 'initialConfigReloadIdentity'
> & Readonly<{
  configApplication: RuntimeConfigApplicationPort;
}>;

/**
 * Phase 1956 Step C：失败 turn 的 step 结算事实（跨层协议，EventLoop 消费）。
 * - failed_step_discarded：当前未完成 step 已丢弃，已完成 step / checkpoint /
 *   工具 journal 保留；已注入并持久化的消息不重复注入，按 recovery schedule resume。
 * - recovery_required：无法安全自动恢复（事务损坏 / step 处置写失败 / 结果交付
 *   失败 / 未知系统错误）；EventLoop 必须阻断自动重试，等待人工/恢复器处理。
 */
export type TurnStepSettlement = 'failed_step_discarded' | 'recovery_required';

/** Phase 2476 Step J: caller-owned signal and synchronous protected-decision recheck for one turn. */
export interface RuntimeTurnSignal {
  readonly signal: AbortSignal;
  readonly recheck: () => void;
}

export interface TurnResult {
  status: 'success' | 'failed' | 'interrupted';
  error?: unknown;
  cause?: string;
  /**
   * Phase 1944 Step B：LLM 失败处置事实（LLMOrchestrator capability 产出、Runtime
   * 透传；仅 status='failed' 的失败出口填入）。rollback 叠加失败时 error 为
   * AggregateError（含原始失败与 rollback 失败），本字段仍只描述原始主失败。
   * Phase 1956 Step C：本分类不决定 dialog 结算粒度（统一由 step 处置协议决定）。
   */
  failureDisposition?: LLMFailureDisposition;
  /**
   * Phase 1956 Step C：失败出口的 step 结算事实；缺省 = 无可结算 step
   * （pre-turn 失败 / 无 step 恢复能力的旧 store 迁移回落）。
   */
  stepSettlement?: TurnStepSettlement;
  /**
   * Phase 1955 Step C / 1956 Step C：失败时已保留最后完整 step checkpoint（未回滚整轮）。
   * true 表示失败消息重投递后将续作已有 dialog，而非从空 turn 重放。
   */
  preservedCheckpoint?: boolean;
}

export interface PendingTurnFacts {
  addressed: InboxMessage[];
  controls: InboxMessage[];
}
