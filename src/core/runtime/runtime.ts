/**
 * Runtime - assembles all modules into a runnable Claw instance
 *
 * Final assembly layer integrating L1-L4 modules into runnable Claw instance.
 * 详 design/architecture.md + design/modules/l4_runtime.md。
 */

import { getCurrentProcessId, writeHostStderr } from '../../foundation/process-exec/index.js';
import { hostPath } from '../../foundation/fs/index.js';
import { randomHex, sha256Hex } from '../../foundation/node-utils/index.js';

import type { LLMOrchestrator, LLMRuntimeCapability, LLMFailureDisposition, LLMOrchestratorConfig, LLMRecoveryFacts } from '../../foundation/llm-orchestrator/index.js';
import { LLMRecoveryWaitRequiredError } from '../../foundation/llm-orchestrator/index.js';
import { type FileSystem } from '../../foundation/fs/index.js';
// phase 1414: isFileNotFound import removed — HEARTBEAT.md 读迁 Heartbeat 模块 inbox-formatter
import { llmProviderCall } from '../../foundation/llm-provider/index.js';
import type { llmProviderProtocol } from '../../foundation/llm-provider/index.js';
type ToolDefinition = llmProviderProtocol.ToolDefinition;
import type { llmProviderModelMeasurement } from '../../foundation/llm-provider/index.js';
type InputMeasurement = llmProviderModelMeasurement.InputMeasurement;
type ModelInputMeter = llmProviderModelMeasurement.ModelInputMeter;
import type { Message } from '../../foundation/dialog-store/index.js';
import type { InboxMessage } from '../../foundation/messaging/index.js';
import type { InboxMessageRenderingResolver } from '../../foundation/messaging/index.js';
import { renderStandardInboxMessage } from '../../foundation/messaging/index.js';

import {
  applyBlockIdAssignments,
  DIALOG_AUDIT_EVENTS,
  performRegimeSwitch,
  repairDialogMessages,
  type DialogSessionLifecycle,
} from '../../foundation/dialog-store/index.js';
import { loadReadFileState, clearReadFileState, persistReadFileState } from '../../foundation/file-tool/index.js';
// phase 1406: SummonTool import removed — Assembly 标准注册路径，G→F 单向依赖恢复
import { runReact, isAgentLoopTerminationError } from '../agent-executor/index.js';
import type { RuntimeTurnCallbacks } from './turn-callbacks.js';
import { createAgentExecutorAuditSink } from './agent-executor-audit-sink.js';
import { createTurnRecoveryDelivery } from './turn-recovery-delivery.js';
import { isStepAbortError, abortEvidenceAuditCols, isToolResultDeliveryError, throwAbortError } from '../step-executor/index.js';
import type { CallerSnapshot } from '../../foundation/tool-protocol/index.js';
import { RUNTIME_AUDIT_EVENTS, REACT_LOOP_AUDIT_EVENTS } from './runtime-audit-events.js';
import {
  RELOAD_LLM_CONFIG_MESSAGE_TYPE,
  USER_INTERRUPT_MESSAGE_TYPE,
  EXECUTION_RECOVERY_MESSAGE_TYPE,
  EXECUTION_RECOVERY_DELIVERY_META_KEY,
} from './inbox-message-types.js';
import {
  getContractWorkMessageId,
  readContractCancellationMessageReference,
} from '../contract/index.js';
import type { ContractTerminalFact } from '../contract/index.js';
// phase 71: writeErrorResponse 消（error-response.ts 整删）
import type { TaskShutdownHandle, TaskShutdownObservation } from '../async-task-system/index.js';
// phase 1414: HEARTBEAT_AUDIT_EVENTS import removed — heartbeat 自家 inbox-formatter 持 audit
// phase 1406: DIALOG_DIR no longer used here — regime-switch recovery path is owned by performRegimeSwitch helper
import { formatErr } from '../../foundation/node-utils/index.js';

import { makeStepNumber } from '../agent-executor/index.js';
import { makeTraceId, type AuditLog, type TraceId } from '../../foundation/audit/index.js';
import type { SnapshotCommitter } from '../../foundation/snapshot/index.js';
import type { InboxDeliveryBatch, InboxDeliverySession, InboxEntry, InboxHandle } from '../../foundation/messaging/index.js';
import {
  createCanonicalToolManifest,
  createCanonicalToolManifestFromDefinitions,
  ExecContextImpl,
  type CanonicalToolManifest,
} from '../../foundation/tools/index.js';
import { CLAWSPACE_DIR, TASKS_SYNC_DIR } from '../../foundation/claw-identity/index.js';
import type { ExecContext } from '../../foundation/tools/index.js';
import type { ToolRegistry, ToolRegistryRuntimeCapability, IToolExecutor } from '../../foundation/tools/index.js';
import { createContextInjector, type ContextInjector } from './injector.js';
import type { ContractRuntimeLifecycle, ContractCloseOutcome } from '../contract/index.js';
import type {
  RuntimeFinalKind,
  RuntimeStopFailure,
  RuntimeStopHandle,
  RuntimeStopObservation,
  RuntimeStopOutcome,
  RuntimeStopPort,
  RuntimeStopUnknown,
  AppliedLLMIdentityPublishOutcome,
} from './types.js';
import type { AsyncTaskRuntimeLifecycle } from '../async-task-system/index.js';
import {
  type RuntimeOptions,
  type RuntimeProductionOptions,
  type RuntimeConfigApplication,
  type RuntimeConfigApplicationPort,
  type TurnResult,
  type RuntimeTurnSignal,
  type TurnStepSettlement,
  type PendingTurnFacts,
  type PreparedInboxBatch,
  type PreparedInboxEntry,
  type FormattedInboxBatch,
  type InputEvidence,
  type InterruptedInputSink,
} from './types.js';
import {
  assertInterruptedInputsPresent,
  INTERRUPTED_INPUT_AUDIT_EVENTS,
  planInterruptedInputMerge,
  validateInterruptedInputs,
} from './interrupted-input.js';
import {
  DEFAULT_INBOX_FORMAT_BUDGET,
  formattedMessageBytes,
  orderInboxEntries,
  type InboxFormatBudget,
} from './inbox-budget.js';
import {
  maybeTrimProactive,
  CACHE_TTL_MS,
  CONTEXT_TRIM_RECENT_WINDOW_MS,
  CONTEXT_TRIM_PREVIEW_BYTES,
  CONTEXT_TRIM_PROACTIVE_TRIGGER_RATIO,
  CONTEXT_TRIM_PROACTIVE_TARGET_RATIO,
  CONTEXT_TRIM_REACTIVE_TARGET_RATIO,
  buildReactiveTrimPolicy,
  ContextInputMeasurementError,
  type ReactiveTrimOutcome,
  type TrimRuntimePolicy,
} from '../context_manager/index.js';
import { trimAndPersist } from '../context_manager/index.js';


import { formatTimeAgo } from './utils.js';

function auditError(
  audit: AuditLog,
  event: string,
  err: unknown,
  ...extras: string[]
): void {
  audit.write(event, ...extras, `reason=${formatErr(err)}`);
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalize(item ?? null));
  const source = value as Record<string, unknown>;
  const target: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    if (source[key] !== undefined) target[key] = canonicalize(source[key]);
  }
  return target;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/**
 * Phase 1826: 配置身份修订（不透明指纹，不入明文凭据）。
 * Phase 1946：仅作 `configIdentityOf` 未注入的测试/兼容上下文回退；
 * 生产路径的 skip 判定与 revision 统一用 applied identity（llmConfigIdentity）
 * 同一投影——本投影窄于 identity（不覆盖 temperature/timeoutMs/retry/breaker
 * 等），继续用于生产判定会让投影外字段变化静默不生效。
 */
function runtimeProviderInput(candidate: LLMOrchestratorConfig['primary']): llmProviderCall.ProviderInput {
  return 'input' in candidate ? candidate.input : candidate;
}

function runtimeProviderDisplayName(candidate: LLMOrchestratorConfig['primary']): string {
  const input = runtimeProviderInput(candidate);
  return 'input' in candidate && candidate.displayName !== undefined
    ? candidate.displayName
    : llmProviderCall.describeProviderInput(input).providerId;
}

function computeConfigRevision(config: LLMOrchestratorConfig): string {
  const identities = [config.primary, ...(config.fallbacks ?? [])].map(candidate => {
    const c = runtimeProviderInput(candidate);
    const descriptor = llmProviderCall.describeProviderInput(c);
    return [
      descriptor.providerId,
      descriptor.protocol,
      descriptor.model,
      c.baseUrl,
      c.authentication.identity?.slice(0, 8) ?? '',
    ].join('|');
  });
  return sha256Hex(identities.join(';')).slice(0, 16);
}

function configurationRevisionFor(
  config: LLMOrchestratorConfig,
  reloadIdentity: string | undefined,
): string {
  return reloadIdentity === undefined
    ? computeConfigRevision(config)
    : reloadIdentity.slice(0, 16);
}

type NormalizedRuntimeOptions = RuntimeOptions & {
  configApplication?: RuntimeConfigApplicationPort;
};

/** Production and legacy inputs are normalized once; only legacy retains raw reload derivation. */
function normalizeRuntimeOptions(
  options: RuntimeOptions | RuntimeProductionOptions,
): NormalizedRuntimeOptions {
  if (!('configApplication' in options)) return options;
  const { configApplication, ...common } = options;
  const { initial } = configApplication;
  return {
    ...common,
    llmConfig: initial.config,
    initialConfigIdentity: initial.operationalIdentity.value,
    initialConfigReloadIdentity: initial.applyIdentity.value,
    configApplication,
  };
}

// phase 1406: extractLastTurn 迁出 → foundation/dialog-store/regime-switch.ts（per M#2 业务归属）

/**
 * Runtime - fully assembled Claw runtime instance
 */
/**
 * Phase 2094 Step C：判定面候选 ID 选择（唯一入口，纯函数）。
 *
 * - execution_recovery：沿用 1869 语义，只认 metadata.contract_id；
 * - contract_created / contract_resume：交给 owner 侧
 *   `getContractWorkMessageId`（system 来源 + 类型 + 非空 metadata.contract_id，
 *   不读正文）；
 * - 其他一律 undefined（含 contract_cancelled 等终态通知、非 system 来源消息）。
 */
function selectJudgedContractId(message: InboxEntry['message']): string | undefined {
  if (message.type === EXECUTION_RECOVERY_MESSAGE_TYPE) {
    const id = message.metadata?.contract_id;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  }
  return getContractWorkMessageId(message);
}

interface MutableRuntimeStopState {
  dialogPending: boolean;
  dialogJoin: RuntimeStopObservation['dialogJoin'];
  taskPending: boolean;
  taskUnknown: boolean;
  taskObservationError?: string;
  tasks?: TaskShutdownObservation | RuntimeStopUnknown;
  contractPending: boolean;
  contractUnknown: boolean;
  contractClose?: RuntimeStopObservation['contractClose'];
  failures: RuntimeStopFailure[];
  llm: RuntimeStopObservation['llm'];
}

interface RuntimeStopOperation {
  readonly handle: RuntimeStopHandle;
  readonly state: MutableRuntimeStopState;
  taskHandle?: TaskShutdownHandle;
}

export class Runtime implements RuntimeStopPort, InterruptedInputSink {
  protected options: RuntimeOptions;
  protected initialized = false;
  /** Phase 2257 Step F: one work-stop operation and one final-release promise. */
  private stopOperation?: RuntimeStopOperation;
  private stopFinalPromise?: Promise<RuntimeStopOutcome>;
  /** Accepted inbox preparation/disposition and configuration work, independent of dialog serialization. */
  private readonly localOperations = new Map<Promise<unknown>, string>();
  private currentAbortController: AbortController | null = null;
  /** phase 1860 (RT-D6)：MemoryOnlyState 登记（types.ts 登记段）——进程内 turn 序号。 */
  private turnCount = 0;
  protected auditWriter!: AuditLog;
  /**
   * phase 1343 α-6: current turn-level trace id for cross-module audit correlation。
   * phase 1860 (RT-D6)：MemoryOnlyState 登记——per-turn 重设、不跨 turn 存活、不进恢复。
   */
  private currentTraceId?: TraceId;
  private currentTurnSnapshot?: CallerSnapshot;
  private canonicalManifest?: CanonicalToolManifest;

  /** Phase 1218 Step A: single active dialog mutation operation join handle */
  protected activeDialogOperation: Promise<unknown> | null = null;
  /** Phase 1218 Step A: stop gate — once true, new public operations fail-fast */
  private stopping = false;

  /** phase 1343 α-6: expose current trace id for daemon-loop stream callbacks */
  getCurrentTraceId(): TraceId | undefined { return this.currentTraceId; }

  /** phase 146: delegate caller-snapshot to ExecContext (canonical source, direct read true owner) */
  async getCallerSnapshot(): Promise<CallerSnapshot> {
    if (!this.execContext?.getCallerSnapshot) {
      return {
        systemPrompt: '',
        tools: [],
        messages: [],
        manifestRevision: 'unavailable',
        promptRevision: sha256Hex(''),
      };
    }
    return this.execContext.getCallerSnapshot();
  }

  // Foundation
  /**
   * @protected allows system-files read (SOUL.md, etc.) by create-runtime helper + identity-based system path builders
   * (phase 266 reframed MotionRuntime subclass to identity-based dispatch; preserve runtime encapsulation — no direct writes)
   */
  protected systemFs!: FileSystem;  // used by system components (no permission check)
  /**
   * phase 1860 (RT-D1)：llm 单一存储 = Assembly 注入的完整编排对象（initialize 时自
   * deps.llmOrchestrator 赋值；deps.llm / deps.llmOrchestrator 契约上同一对象）。
   * 不直接访问本字段——经下方两个类型视图消费。
   */
  private _llmImpl!: LLMOrchestrator & LLMRuntimeCapability;
  /**
   * phase 1860 (RT-D1)：Runtime 私有消费面（窄 capability 视图）——仅
   * getProviderInfo / getFailureDisposition / reloadConfig / close 方法可编译调用。
   */
  protected get llm(): LLMRuntimeCapability {
    return this._llmImpl;
  }
  protected set llm(value: LLMRuntimeCapability) {
    // Test seam：既有测试以窄 mock poke 本字段；mock 实带 stream/call 宽面、存储保持宽类型。
    this._llmImpl = value as LLMOrchestrator & LLMRuntimeCapability;
  }
  /**
   * phase 1860 (RT-D1)：llm 转发面视图——ExecContext 构造与 runReact 消费的完整编排面；
   * Runtime 不消费、仅传递；与 this.llm 同一底层对象。
   */
  protected get llmOrchestrator(): LLMOrchestrator {
    return this._llmImpl;
  }

  // Core
  protected sessionManager!: DialogSessionLifecycle;
  /**
   * @protected allows create-runtime helper to call buildParts() / customize prompt injection order
   * (phase 266 reframed MotionRuntime subclass to identity-based dispatch; treat as read-only — no injector state mutation)
   */
  protected contextInjector!: ContextInjector;
  /**
   * phase 1860 (RT-D1)：toolRegistry 单一存储。deps.toolRegistry 窄类型声明 Runtime 私有
   * 消费面；Assembly 契约注入对象为完整 ToolRegistry（ExecContext/runReact/identityToolFilter
   * 转发消费宽面），存储保持宽类型。
   */
  private _toolRegistryImpl!: ToolRegistry;
  /**
   * phase 1860 (RT-D1)：Runtime 私有消费面（窄 capability 视图）——仅
   * getForProfile / formatForLLM 2 方法可编译调用。
   */
  protected get toolRegistry(): ToolRegistryRuntimeCapability {
    return this._toolRegistryImpl;
  }
  protected set toolRegistry(value: ToolRegistryRuntimeCapability) {
    // Assembly 契约：注入对象为完整 ToolRegistry；窄类型为消费面纪律（M#7）。
    this._toolRegistryImpl = value as ToolRegistry;
  }
  /**
   * phase 1860 (RT-D1)：toolRegistry 转发面视图——ExecContext 构造、runReact 与
   * identityToolFilter 消费的完整注册表；Runtime 不消费、仅传递；与 this.toolRegistry 同一底层对象。
   */
  protected get toolRegistryForwarding(): ToolRegistry {
    return this._toolRegistryImpl;
  }
  protected taskSystem!: AsyncTaskRuntimeLifecycle;
  protected contractManager!: ContractRuntimeLifecycle;
  /**
   * phase 1860 (RT-D5)：stop() 链上 contract close 的 typed outcome（失败证据不吞）。
   * Step F 组装 RuntimeStopOutcome 时消费；close 自身异常经 catch 转为 outcome（failures 承载）。
   * protected：TestRuntime 测试 helper 读取断言（src 内零消费至 Step F）。
   */
  protected _contractCloseOutcome?: ContractCloseOutcome;
  protected execContext!: ExecContext;
  protected toolExecutor!: IToolExecutor;
  private inboxReader!: InboxDeliverySession;
  private snapshot!: SnapshotCommitter;
  // phase 1414: inbox 消息 formatter 注册表（Assembly 装配期填、各业主自家）
  private formatterRegistry!: InboxMessageRenderingResolver;
  // phase 27 Step D P5: guidance compose callback hook
  private guidanceCompose?: import('./types.js').GuidanceCompose;

  // phase 521: regime switch coordination
  private dialogStoreFactory!: () => DialogSessionLifecycle;
  protected lastIdentityHash?: string;  // protected: TestRuntime subclass needs read access for regime switch tests
  // phase 1190：上下文管理器运行时配置（filterSubtypes 已移除）
  private contextTrimmingEnabled: boolean;
  /** phase 1861 (CM-D1)：裁剪规则边界值（options.contextTrimPolicy 覆盖、缺省回落模块常量）。 */
  private contextTrimPolicy: TrimRuntimePolicy;
  /**
   * Phase 1826: 已应用的配置身份修订（幂等 reload 防重复替换 breaker）。
   * Phase 1946：注入 configIdentityOf 时为 applied identity 的短指纹（slice 0,16），
   * 与 skip 判定同一投影；未注入时为旧 computeConfigRevision 回退值。
   */
  private appliedConfigRevision?: string;
  /**
   * Phase 1945 Step C：本进程实际 apply 过的配置身份（configIdentityOf 派生）。
   * 与 appliedConfigRevision 配对更新；skip 分支只发布本字段（真正 apply 过的身份），
   * 绝不发布未 apply 的本次快照身份。
   */
  private appliedConfigIdentity?: string;
  /** 完整候选视图的应用基线；生产使用 L4 applyIdentity 决定是否需要 reload。 */
  private appliedConfigReloadIdentity?: string;
  /** Phase 1945 Step C：上次发布失败待补偿标记（下一条 reload 命中 skip 时重试）。 */
  private appliedIdentityPublishPending = false;
  private readonly configApplication?: RuntimeConfigApplicationPort;
  /**
   * phase 453：上次 LLM call 完成时刻 (ms epoch)；0 = 从未调用过、第一个 turn 不触发顺手裁。
   * phase 1860 (RT-D6)：MemoryOnlyState 登记——重启归 0 为 by-design（proactive trim 判据）。
   */
  private lastLLMCallAt: number = 0;
  constructor(options: RuntimeOptions | RuntimeProductionOptions) {
    // phase 1485: ctor 不再 fallback DEFAULT_MAX_STEPS — assemble 层 undefined 直传、
    // runReact 接口接受 maxSteps?: number 并内部 fallback（运行时不变量 boundary）。
    const normalized = normalizeRuntimeOptions(options);
    this.configApplication = normalized.configApplication;
    this.options = {
      toolProfile: 'full',
      ...normalized,
    };
    // auditWriter now comes from dependencies (phase155B+)
    this.auditWriter = normalized.dependencies.auditWriter;
    const deps = normalized.dependencies;
    this.dialogStoreFactory = deps.dialogStoreFactory;
    this.formatterRegistry = deps.formatterRegistry;   // phase 1414: ctor-time bind（formatInboxMessage 可在 initialize 前调）
    this.guidanceCompose = deps.guidanceCompose;        // phase 27 Step D P5: callback hook
    this.contextTrimmingEnabled = options.contextTrimmingEnabled ?? false;
    // phase 1861 (CM-D1)：规则注入面——算法只消费此处解析后的边界值。
    this.contextTrimPolicy = {
      recentWindowMs: options.contextTrimPolicy?.recentWindowMs ?? CONTEXT_TRIM_RECENT_WINDOW_MS,
      previewBytes: options.contextTrimPolicy?.previewBytes ?? CONTEXT_TRIM_PREVIEW_BYTES,
      proactiveTriggerRatio: options.contextTrimPolicy?.proactiveTriggerRatio
        ?? CONTEXT_TRIM_PROACTIVE_TRIGGER_RATIO,
      proactiveTargetRatio: options.contextTrimPolicy?.proactiveTargetRatio
        ?? options.contextTrimPolicy?.targetRatio
        ?? CONTEXT_TRIM_PROACTIVE_TARGET_RATIO,
      reactiveTargetRatio: options.contextTrimPolicy?.reactiveTargetRatio
        ?? options.contextTrimPolicy?.floorRatio
        ?? CONTEXT_TRIM_REACTIVE_TARGET_RATIO,
    };
  }

  /** phase 1343 α-6: set/clear turn-level trace id on audit writer */
  private setTraceId(traceId: TraceId | undefined): void {
    this.currentTraceId = traceId;
    const aw = this.auditWriter as unknown as { traceId?: TraceId };
    if (aw) aw.traceId = traceId;
  }

  /**
   * Initialize all modules
   */
  async initialize(opts?: { interruptionMessage?: string }): Promise<void> {
    return this._trackLocalWork(
      'initialize',
      () => this._initializeImpl(opts),
      { allowWhenStopping: false },
    );
  }

  private async _initializeImpl(opts?: { interruptionMessage?: string }): Promise<void> {
    if (this.initialized) return;

    const deps = this.options.dependencies;

    // 1. 消费 dependencies；claw layout 已由 Assembly 在构造业务模块前初始化。
    this.systemFs = deps.systemFs;
    this.auditWriter = deps.auditWriter;
    // phase 1860 (RT-D1)：llm 单一存储 = deps.llmOrchestrator（Assembly 契约：与 deps.llm
    // 注入同一对象；deps.llm 窄字段 = Runtime 私有消费面的类型级声明）。
    this._llmImpl = deps.llmOrchestrator as LLMOrchestrator & LLMRuntimeCapability;
    this.snapshot = deps.snapshot;
    this.sessionManager = deps.sessionManager;
    this.inboxReader = deps.inboxReader;
    const access = deps.access;
    const rootBinding = deps.confirmedAuditWriter.write(
      RUNTIME_AUDIT_EVENTS.ROOT_ACCESS_BOUND,
      `actorId=${this.options.clawId}`,
      `clawDir=${this.options.clawDir}`,
      `trace_id=${String(this.currentTraceId ?? 'unassigned')}`,
      `schema_version=${access.schema_version}`,
      `subject=${access.subject}`,
      `scope=${access.scope}`,
      `policyRevision=${access.policyRevision}`,
    );
    if (rootBinding.kind === 'committed_with_retention_failure') {
      writeHostStderr(`[runtime] root access binding is durable; retention failed: ${formatErr(rootBinding.error)}\n`);
    } else if (rootBinding.kind !== 'durable') {
      throw new Error(`Runtime root access binding was not durable: ${rootBinding.kind}`, {
        cause: rootBinding.error,
      });
    }
    try {
      const initResult = await this.inboxReader.init();
      if (initResult.kind === 'degraded') {
        // phase 1781: reconcile 失败显式降级——保留 stage/entry/原始 error 证据，
        // 未恢复 entry 留在 inflight/（不丢不重复处置），下次启动幂等重试；启动继续。
        auditError(
          this.auditWriter,
          RUNTIME_AUDIT_EVENTS.INBOX_INIT_DEGRADED,
          initResult.error,
          `stage=${initResult.stage}`,
          ...(initResult.entry !== undefined ? [`entry=${initResult.entry}`] : []),
          `recovered=${initResult.recovered}`,
        );
      }
    } catch (e) {
      auditError(this.auditWriter, RUNTIME_AUDIT_EVENTS.INBOX_INIT_FAILED, e);
      throw e;
    }
    // phase 1414: formatterRegistry 已在 ctor 期初始化（initialize 前可用）
    this.toolRegistry = deps.toolRegistry;
    this.toolExecutor = deps.toolExecutor;
    this.contractManager = deps.contractManager;
    this.taskSystem = deps.taskSystem;
    // phase 1211: ContextInjector + ExecContext 是 Runtime 内部组件（phase 1440: injector 物理迁 runtime/）
    // 用既有 RuntimeDeps 字段自构造、不接受外部 inject
    this.contextInjector = createContextInjector({
      fs: this.systemFs,
      skillRegistry: deps.skillRegistry,
      audit: this.auditWriter,
    });
    this.execContext = new ExecContextImpl({
      clawId: this.options.clawId,
      access: deps.access,
      clawDir: this.options.clawDir,
      workspaceDir: hostPath.join(this.options.clawDir, CLAWSPACE_DIR),
      syncDir: hostPath.join(this.options.clawDir, TASKS_SYNC_DIR),
      profile: this.options.toolProfile ?? 'full',
      permissionChecker: deps.permissionChecker,  // NEW phase 1273
      fs: this.systemFs,
      fsFactory: this.options.dependencies.fsFactory,
      llm: this.llmOrchestrator,   // phase 1860 (RT-D1)：转发面（非 Runtime 私有消费面）
      auditWriter: this.auditWriter,
      persistReadFileState: true,  // phase 1443: main claw ctx persists readFileState to <clawDir>/read-state.json
      // phase 146: M#3 资源唯一归属真治、直接 read 真 owner、不经 Runtime mirror state
      getCallerSnapshot: async () => {
        const snapshot = this.currentTurnSnapshot;
        if (!snapshot) throw new Error('turn_snapshot_missing');
        return structuredClone(snapshot);
      },
      execution: {
        callerKind: 'main',
        allowDone: false,
        allowShadow: true,
        allowSummon: true,
        allowNotifyClaw: this.options.systemPromptBuilder !== undefined,
      },
      registry: this.toolRegistryForwarding,   // phase 1860 (RT-D1)：转发面（工具执行消费宽面）
      baseRegistry: deps.baseToolRegistry,
    });

    // 3. Session repair（业务链路）
    //    load 后 in-memory recovery 即完成、current.json 不动。
    //    phase 405: 撤启动归档（archive() 不防长度增长、对 session 物理长度零控制效果；
    //    archive 入口保留在 regime-switch 真有 session 实体断裂语义的场景）。
    await this.repairSessionIfNeeded(opts?.interruptionMessage);

    // 在恢复任务分发前完成 saved revision 对账，避免旧配置执行新恢复任务。
    await this._recoverConfigApplication();

    // 4. AsyncTaskSystem 业务动作（M#2 归属消费者 / Assembly 只构造不调）
    try {
      await this.taskSystem.initialize();
    } catch (e) {
      auditError(this.auditWriter, RUNTIME_AUDIT_EVENTS.TASK_SYSTEM_INIT_FAILED, e);
      throw new Error(`Runtime: AsyncTaskSystem.initialize failed: ${formatErr(e)}`, { cause: e });
    }
    // Fixed startup graph: ATS recovery admission → Shadow-owned input migration
    // → dispatch. Runtime only coordinates this static capability, never payloads.
    await deps.prepareTaskExecutionInputs();
    try {
      await this.taskSystem.startDispatch();
    } catch (e) {
      auditError(this.auditWriter, RUNTIME_AUDIT_EVENTS.TASK_SYSTEM_START_DISPATCH_FAILED, e);
      throw new Error(`Runtime: AsyncTaskSystem.startDispatch failed: ${formatErr(e)}`, { cause: e });
    }

    // phase 1406: SummonTool 注册迁出 Runtime → Assembly 标准路径
    // （assemble.ts:251 toolRegistry.register(new SummonTool())）。
    // Runtime 不再反向 import 此 L4 Tool 类，G→F 单向依赖恢复。
    if (this.options.identityToolFilter) {
      this.options.identityToolFilter(this.toolRegistryForwarding);
    }

    // phase 1443: load readFileState from disk to survive daemon restart
    // (M#4「持久化一切信息到磁盘」 + DP「事后能完整重建任一时刻状态」).
    // Missing / corrupt file → empty Map + audit (fail-safe: claw must re-read).
    this.execContext.readFileState = await loadReadFileState(this.systemFs, this.auditWriter);

    // L4 saved revision 是恢复权威：通知丢失、通知已 ack 但 apply 失败、或 publisher
    // 失败后，重启都在首次驱动前对账。初始装配配置先建立本进程基线，避免升级后
    // 对相同配置做一次无意义 reload；装配至 initialize 间的真实漂移仍会 apply。
    this.initialized = true;
  }

  private async _recoverConfigApplication(): Promise<void> {
    if (!this.options.configApplicationStore
      || (!this.configApplication && !this.options.configReloader)) return;
    const previous = this.options.configApplicationStore.read(this.options.clawId);
    this.appliedIdentityPublishPending = previous?.publishPending ?? false;
    const initial = this.configApplication?.initial.operationalIdentity.value
      ?? this.options.initialConfigIdentity
      ?? this._deriveAppliedConfigIdentity(this.options.llmConfig).identity;
    this.appliedConfigIdentity = initial;
    this.appliedConfigReloadIdentity = this.options.initialConfigReloadIdentity ?? initial;
    this.appliedConfigRevision = configurationRevisionFor(
      this.options.llmConfig, this.appliedConfigReloadIdentity,
    );
    await this._applyConfigReload(0);
  }

  private async repairSessionIfNeeded(interruptionMessage?: string): Promise<void> {
    const loadResult = await this.sessionManager.load().catch((err) => {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.SESSION_REPAIR_FAILED,
        `context=load_skipped`,
        `reason=${formatErr(err)}`,
      );
      return null;
    });
    if (!loadResult) return;
    if (loadResult.source === 'io_error') {
      throw new Error(`Session load failed: ${loadResult.error}`);
    }
    const { session, source } = loadResult;
    // interruptionMessage 由 caller（daemon）传入，runtime 不再直读 audit 文件
    this.auditWriter.write(RUNTIME_AUDIT_EVENTS.SESSION_LOADED, `source=${source}`);
    const { repaired, toolCount } = repairDialogMessages(
      session.messages,
      interruptionMessage ? { interruptionMessage } : undefined,
    );
    if (toolCount > 0) {
      try {
        const repairTools = this.getToolsForLLM();
        const saved = await this.sessionManager.save({
          systemPrompt: session.systemPrompt,
          messages: repaired,
          toolsForLLM: repairTools,
        });
        // phase 1850 Step C: save 不再隐式写 caller 数组——显式回传 blockId
        applyBlockIdAssignments(repaired, saved.assignedBlockIds);
      } catch (e) {
        auditError(this.auditWriter, RUNTIME_AUDIT_EVENTS.SESSION_REPAIR_FAILED, e);
        throw e;
      }
      this.auditWriter.write(RUNTIME_AUDIT_EVENTS.SESSION_REPAIRED, `tools=${toolCount}`);
      const result = await this.snapshot.commit(`session-repair tools=${toolCount}`).catch((err: unknown): null => {
        auditError(this.auditWriter, RUNTIME_AUDIT_EVENTS.SNAPSHOT_COMMIT_FAILED, err, `context=session-repair`);
        return null;
      });
      if (result && !result.ok) {
        if (result.error.kind === 'uncategorized') {
          this.auditWriter.write(RUNTIME_AUDIT_EVENTS.SNAPSHOT_COMMIT_UNCATEGORIZED, `context=session-repair`, `exitCode=${result.error.exitCode}`);
        } else {
          this.auditWriter.write(RUNTIME_AUDIT_EVENTS.SNAPSHOT_COMMIT_FAILED, `context=session-repair`, `kind=${result.error.kind}`);
        }
      }
    }
  }

  /**
   * Phase 2257 Step F: synchronously close admission and issue every independent
   * stop request. The returned completion covers local work only; it never closes
   * the LLM. Reentrant callers receive the same handle.
   */
  requestStop(): RuntimeStopHandle {
    if (this.stopOperation) return this.stopOperation.handle;

    this.stopping = true;
    const active = this.activeDialogOperation;
    let complete!: (observation: RuntimeStopObservation) => void;
    const completion = new Promise<RuntimeStopObservation>(resolve => { complete = resolve; });
    let operation: RuntimeStopOperation;
    const handle: RuntimeStopHandle = {
      snapshot: () => this._snapshotStop(operation),
      completion,
    };
    operation = {
      handle,
      state: {
        dialogPending: active !== null,
        dialogJoin: 'none',
        taskPending: true,
        taskUnknown: false,
        contractPending: true,
        contractUnknown: false,
        failures: [],
        llm: { resource: 'llm', state: 'held' },
      },
    };
    // Publish before any callback can reenter Runtime or start more work.
    this.stopOperation = operation;

    try {
      this.abort();
    } catch (error) {
      // silent: dialog abort failure is retained in the runtime stop observation.
      this._recordStopFailure('dialog_abort', error);
    }

    let tasks: Promise<void>;
    try {
      const taskHandle = this.taskSystem.requestShutdown();
      operation.taskHandle = taskHandle;
      tasks = this._joinTaskShutdown(operation, taskHandle);
    } catch (error) {
      const message = formatErr(error);
      operation.state.taskPending = false;
      operation.state.taskUnknown = true;
      operation.state.tasks = { kind: 'unknown', error: message };
      this._recordStopFailure('tasks_request', error);
      tasks = Promise.resolve();
    }

    let contract: Promise<void>;
    try {
      // Invoke now, not in a later microtask: dialog/ATS/Contract requests are independent.
      const request = this.contractManager.close();
      contract = this._joinContractClose(operation, request);
    } catch (error) {
      const message = formatErr(error);
      operation.state.contractPending = false;
      operation.state.contractUnknown = true;
      operation.state.contractClose = { kind: 'unknown', error: message };
      this._recordStopFailure('contract_close_request', error);
      contract = Promise.resolve();
    }

    const dialog = this._joinDialogOperation(operation, active);
    void this._completeLocalStop(operation, dialog, tasks, contract).then(complete, error => {
      this._recordStopFailure('stop_completion', error);
      operation.state.taskUnknown = true;
      complete(this._snapshotStop(operation));
    });
    return handle;
  }

  /** Join local work first, then perform at most one real final LLM release. */
  stop(): Promise<RuntimeStopOutcome> {
    if (this.stopFinalPromise) return this.stopFinalPromise;
    const handle = this.requestStop();
    // A dependency callback may have reentered stop() during requestStop().
    if (this.stopFinalPromise) return this.stopFinalPromise;
    const final = this._finalizeStop(handle.completion);
    // Registered synchronously, before this public entry has any await.
    this.stopFinalPromise = final;
    return final;
  }

  private async _joinDialogOperation(
    operation: RuntimeStopOperation,
    active: Promise<unknown> | null,
  ): Promise<void> {
    if (!active) return;
    try {
      await active;
      operation.state.dialogJoin = 'joined';
    } catch (error) {
      operation.state.dialogJoin = 'failed';
      this._recordStopFailure('dialog_join', error);
      try {
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.DIALOG_OPERATION_JOIN_FAILED,
          `reason=${formatErr(error)}`,
        );
      } catch (auditFailure) {
        this._recordStopFailure('dialog_join_audit', auditFailure);
      }
    } finally {
      operation.state.dialogPending = false;
    }
  }

  private async _joinTaskShutdown(
    operation: RuntimeStopOperation,
    handle: TaskShutdownHandle,
  ): Promise<void> {
    try {
      const observation = await handle.completion;
      operation.state.tasks = observation;
      operation.state.taskUnknown = observation.work !== 'quiesced';
      if (observation.work === 'active') {
        this._recordStopFailure(
          'tasks_completion',
          new Error('ATS completion returned active work'),
        );
      }
    } catch (error) {
      operation.state.taskUnknown = true;
      operation.state.tasks = { kind: 'unknown', error: formatErr(error) };
      this._recordStopFailure('tasks_completion', error);
    } finally {
      operation.state.taskPending = false;
    }
  }

  private async _joinContractClose(
    operation: RuntimeStopOperation,
    request: Promise<ContractCloseOutcome>,
  ): Promise<void> {
    try {
      const outcome = await request;
      if (!outcome || typeof outcome !== 'object') {
        throw new Error('Contract close returned no outcome');
      }
      operation.state.contractClose = outcome;
      this._contractCloseOutcome = outcome;
    } catch (error) {
      operation.state.contractUnknown = true;
      operation.state.contractClose = { kind: 'unknown', error: formatErr(error) };
      this._recordStopFailure('contract_close', error);
    } finally {
      operation.state.contractPending = false;
    }
  }

  private async _completeLocalStop(
    operation: RuntimeStopOperation,
    dialog: Promise<void>,
    tasks: Promise<void>,
    contract: Promise<void>,
  ): Promise<RuntimeStopObservation> {
    await Promise.all([dialog, tasks, contract]);
    // Admission is closed, but accepted cleanup may register another disposition.
    // Drain to a fixed point without serializing these independent operations.
    while (this.localOperations.size > 0) {
      await Promise.allSettled([...this.localOperations.keys()]);
    }
    return this._snapshotStop(operation);
  }

  private async _finalizeStop(
    completion: Promise<RuntimeStopObservation>,
  ): Promise<RuntimeStopOutcome> {
    const observation = await completion;
    const operation = this.stopOperation!;
    if (observation.work !== 'quiesced') {
      operation.state.llm = { resource: 'llm', state: 'held' };
      return { ...this._snapshotStop(operation), kind: 'blocked' };
    }

    if (!this._llmImpl) {
      operation.state.llm = { resource: 'llm', state: 'not_created' };
    } else {
      try {
        await this.llm.close();
        operation.state.llm = { resource: 'llm', state: 'closed' };
      } catch (error) {
        operation.state.llm = { resource: 'llm', state: 'failed', error: formatErr(error) };
        this._recordStopFailure('llm_close', error);
      }
    }
    const final = this._snapshotStop(operation);
    const kind: RuntimeFinalKind = final.failures.length === 0 ? 'complete' : 'partial_failure';
    return { ...final, kind };
  }

  private _recordStopFailure(stage: string, error: unknown, workRef?: string): void {
    const operation = this.stopOperation;
    if (!operation) return;
    operation.state.failures.push({
      stage,
      error: formatErr(error),
      ...(workRef !== undefined ? { workRef } : {}),
    });
  }

  private _snapshotStop(operation: RuntimeStopOperation): RuntimeStopObservation {
    const { state } = operation;
    if (operation.taskHandle && !state.taskUnknown) {
      try {
        state.tasks = operation.taskHandle.snapshot();
        state.taskPending = state.tasks.work === 'active';
        state.taskUnknown = state.tasks.work === 'unknown';
      } catch (error) {
        const message = formatErr(error);
        if (state.taskObservationError !== message) {
          state.taskObservationError = message;
          this._recordStopFailure('tasks_snapshot', error);
        }
        state.taskUnknown = true;
        state.tasks = { kind: 'unknown', error: message };
      }
    }

    const tasks: TaskShutdownObservation | RuntimeStopUnknown = state.tasks ?? {
      kind: 'unknown',
      error: 'Task shutdown observation is not yet available',
    };
    const contractClose = state.contractClose ?? {
      kind: 'unknown' as const,
      error: 'Contract close outcome is not yet available',
    };
    const pending: string[] = [];
    if (state.dialogPending) pending.push('dialog');
    if (state.taskPending || state.taskUnknown) pending.push('tasks');
    if ('work' in tasks) pending.push(...tasks.pending);
    if (state.contractPending || state.contractUnknown) pending.push('contract_close');
    for (const stage of this.localOperations.values()) pending.push(`local:${stage}`);

    const failures = [...state.failures];
    const recoveryRefs: string[] = [];
    if ('work' in tasks) {
      recoveryRefs.push(...tasks.recoveryRefs);
      for (const failure of tasks.failures) {
        failures.push({
          stage: `tasks:${failure.stage}`,
          error: failure.error,
          ...(failure.workRef !== undefined ? { workRef: failure.workRef } : {}),
        });
      }
    }
    if (!('kind' in contractClose)) {
      for (const [index, error] of contractClose.failures.entries()) {
        failures.push({ stage: 'contract_close', error, workRef: `failure[${index}]` });
      }
    }

    const active = state.dialogPending
      || state.taskPending
      || state.contractPending
      || this.localOperations.size > 0;
    const work = active
      ? 'active'
      : state.taskUnknown || state.contractUnknown
        ? 'unknown'
        : 'quiesced';
    return {
      observedAt: new Date().toISOString(),
      work,
      pending,
      failures,
      recoveryRefs,
      dialogJoin: state.dialogJoin,
      tasks: 'work' in tasks ? {
        ...tasks,
        pending: [...tasks.pending],
        failures: tasks.failures.map(failure => ({ ...failure })),
        recoveryRefs: [...tasks.recoveryRefs],
      } : { ...tasks },
      contractClose: 'kind' in contractClose
        ? { ...contractClose }
        : { ...contractClose, failures: [...contractClose.failures] },
      llm: { ...state.llm },
    };
  }

  /**
   * Phase 1218 Step A: non-queuing dialog mutation operation guard.
   *
   * - Rejects new operations while stopping.
   * - Rejects concurrent public operations (fail-fast + audit).
   * - Stores the derived join handle so stop() can await the active operation.
   * - Caller still awaits the original promise and receives its original error.
   */
  private async _withDialogOperation<T>(operation: () => Promise<T>): Promise<T> {
    this._assertAcceptingWork('dialog');
    if (this.activeDialogOperation) {
      this.auditWriter.write(RUNTIME_AUDIT_EVENTS.DIALOG_OPERATION_CONCURRENT);
      throw new Error('Concurrent dialog operation detected');
    }
    // Register before invoking user/module code so synchronous reentry cannot start
    // an unowned dialog operation. If registration throws, operation is never scheduled.
    let resolveWork!: (value: T | PromiseLike<T>) => void;
    let rejectWork!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveWork = resolve;
      rejectWork = reject;
    });
    this.activeDialogOperation = promise;
    void Promise.resolve().then(operation).then(resolveWork, rejectWork);
    try {
      return await promise;
    } finally {
      if (this.activeDialogOperation === promise) {
        this.activeDialogOperation = null;
      }
    }
  }

  private _assertAcceptingWork(stage: string): void {
    if (!this.stopping) return;
    try {
      this.auditWriter.write(RUNTIME_AUDIT_EVENTS.DIALOG_OPERATION_WHILE_STOPPING, `stage=${stage}`);
    } catch (error) {
      // silent: stop-admission audit failure is retained before the admission error is thrown.
      this._recordStopFailure('stop_admission_audit', error, stage);
    }
    throw new Error('Runtime is stopping');
  }

  /** Track accepted preparation/disposition work without imposing dialog serialization. */
  private async _trackLocalWork<T>(
    stage: string,
    operation: () => Promise<T>,
    options: { allowWhenStopping: boolean },
  ): Promise<T> {
    if (this.stopping && !options.allowWhenStopping) this._assertAcceptingWork(stage);
    let resolveWork!: (value: T | PromiseLike<T>) => void;
    let rejectWork!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveWork = resolve;
      rejectWork = reject;
    });
    // A registration failure throws before operation can be scheduled.
    this.localOperations.set(promise, stage);
    void Promise.resolve().then(operation).then(resolveWork, rejectWork);
    void promise.then(
      () => { this.localOperations.delete(promise); },
      error => {
        this.localOperations.delete(promise);
        if (this.stopping) this._recordStopFailure(stage, error);
      },
    );
    return promise;
  }

  /**
   * Format the injection text for an inbox message by its type.
   * user_chat: no prefix (user typed in the chat)
   * user_inbox_message: [user inbox message] prefix (user sent a message via CLI)
   * system events: [system message] prefix
   */
  /**
   * phase 1414: Runtime 收窄为纯 dispatch + DP 不静默 fallback。
   * 各业主模块（Messaging / Heartbeat / Watchdog / Gateway）在 Assembly 装配期
   * 各 owner 的 formatter declaration 由 Assembly 注册，Runtime 只按 type resolve。
   * Runtime 不字面持任何上下游 message type / 措辞 / FS 读 / 业主 audit。
   */
  protected async formatInboxMessage(
    type: string,
    from: string,
    body: string,
    timestamp?: string,
    extraMeta?: Record<string, string>,
    metadata?: Readonly<Record<string, string>>,
  ): Promise<string> {
    const ago = timestamp ? formatTimeAgo(timestamp) : '';
    const t = ago ? ` (${ago})` : '';

    const rendering = this.formatterRegistry.resolve(type);
    let formatted: string;
    if (!rendering) {
      // DP 不静默：未注册 type 必 audit + 走默 fallback（不丢消息）
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.INBOX_UNKNOWN_TYPE,
        `type=${type}`,
        `from=${from}`,
      );
      formatted = renderStandardInboxMessage({ from, body, timestampSec: t, metadata }, 'system');
    } else if (rendering.kind === 'standard') {
      formatted = renderStandardInboxMessage(
        { from, body, timestampSec: t, metadata },
        rendering.presentation,
      );
    } else {
      formatted = await rendering.formatter({ from, body, timestampSec: t, metadata });
    }

    // phase 27 Step D P5: motion-side append guidance（motion 装配 guidanceCompose 必持 / claw undefined → 跳）
    if (this.guidanceCompose) {
      try {
        // phase 1256 Step A: 唯一 envelope 构造点 — type/from/meta 一次性交给 Assembly、不丢 from。
        // Phase 2188: codec 已将非保留 wire 字段分类到 metadata；internal diagnostics
        // 独立传递，避免无规则 spread 覆盖业务字段，也避免 __* 污染公开 metadata。
        const g = this.guidanceCompose({
          type,
          from,
          meta: metadata ?? {},
          ...(extraMeta ? { internal: extraMeta } : {}),
        });
        if (g) formatted += '\n\n' + g.text;
      } catch (e) {
        // 不可预期失败暴露 / audit emit / 不破 message 投递（fallback graceful、仅缺 guidance 追加）
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.GUIDANCE_COMPOSER_FAILED,
          `type=${type}`,
          `reason=${formatErr(e)}`,
        );
      }
    }
    return formatted;
  }

  /**
   * Read and drain inbox/pending/*.md for this instance.
   * Uses drainAndDeliver() to move files to inflight/ (delivered but not yet acked).
   * Unaddressed messages are immediately acked; addressed handles returned for turn-end ack.
   * @protected available for create-runtime helper reuse (phase 266 reframed MotionRuntime subclass to identity-based dispatch)
   */
  async drainInbox(): Promise<{
    injected: Message[];
    sources: Array<{ text: string; type: string; body?: string; id?: string }>;
    count: number;
    infos: InboxMessage[];
    addressedHandles: InboxHandle[];
  }> {
    return this._trackLocalWork('drain_inbox', () => this._drainOwnInbox(), { allowWhenStopping: false });
  }

  protected async _drainOwnInbox(): Promise<{
    injected: Message[];
    sources: Array<{ text: string; type: string; body?: string; id?: string }>;
    count: number;
    infos: InboxMessage[];
    addressedHandles: InboxHandle[];
  }> {
    // phase 1847: 旧组合入口 = prepareInbox → formatPreparedInbox。
    // format 拒绝时本批句柄尚未交接调用方 → Runtime 负责回队（不吞失败、
    // 不返回空结果），再向 caller 重抛原 error。
    // The combined entry was admitted as one unit; nested public admission checks
    // must not reject its already accepted preparation when stop begins.
    const prepared = await this._prepareInboxImpl();
    let formatted: FormattedInboxBatch;
    try {
      formatted = await this._formatPreparedInboxImpl(prepared, DEFAULT_INBOX_FORMAT_BUDGET);
    } catch (error) {
      await this.nackHandles(
        prepared.entries.map(e => e.handle),
        formatErr(error),
        'inbox_format_failure',
      );
      throw error;
    }
    // Phase 1967 Step B: 预算未选消息回 pending 轮转（不 ack/nack、不计
    // delivery_attempts）；defer 失败的句柄回队走 nack 兜底，不留在 inflight。
    if (formatted.deferred.length > 0) {
      const failedDefers = await this.deferHandles(
        formatted.deferred.map(e => e.handle),
        'budget_deferred',
      );
      if (failedDefers.length > 0) {
        await this.nackHandles(failedDefers, 'budget_defer_failed', 'inbox_format_failure');
      }
    }
    return {
      injected: formatted.injected,
      sources: formatted.sources,
      count: formatted.count,
      infos: formatted.infos,
      addressedHandles: formatted.selected.map(e => e.handle),
    };
  }

  /**
   * Phase 1847: 原始消息准备 —— 只领取（pending→inflight）与分流，不格式化、
   * 不生成注入数据、不发 INBOX_INJECT、不 ack/nack 普通消息。
   *
   * 返回的 addressed 消息/句柄自此归调用方处置；格式化是可失败的后续动作
   * （见 formatPreparedInbox）。分流规则与旧组合入口一致：
   * - reload 控制消息沿 _handleReloadEntries 应用配置并 ack（句柄所有权转控制处理）；
   * - 误路由（to=其他 claw）沿 Messaging.markMisrouted（句柄所有权转误路由分支）；
   * - 控制句柄只属于控制处理，不再能被误路由集合选中（按非 reload 集合拆分）。
   *
   * entry↔handle 按 filePath 关联（不按消息 ID：历史 ID 可重复；不假设两个数组
   * 索引永远一致）。合法 entry 缺对应 handle 视为编排错误（不伪造 branded handle），
   * 进入准备失败处置。
   *
   * 准备失败处置：取得 handle 后、交给调用方前若发生未被既有分支处理的异常，
   * 对尚未转交控制/误路由分支的普通句柄 nackHandles(..., 'inbox_prepare_failure')
   * 后重抛原 error；已转交分支的句柄不重复 nack/误路由（其逐项失败留证行为保持）。
   */
  async prepareInbox(): Promise<PreparedInboxBatch> {
    return this._trackLocalWork('prepare_inbox', () => this._prepareInboxImpl(), { allowWhenStopping: false });
  }

  private async _prepareInboxImpl(): Promise<PreparedInboxBatch> {
    const { entries, handles, transientErrors, permanentErrors } = await this._drainEntriesOrEmpty();
    if (transientErrors > 0 || permanentErrors > 0) {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.INBOX_DRAIN_ERRORS,
        `transient=${transientErrors}`,
        `permanent=${permanentErrors}`,
      );
    }
    if (entries.length === 0) {
      return { entries: [] };
    }

    const handleByPath = new Map(handles.map(h => [h.filePath, h]));
    // reload 由原旁路处理；中断控制先在 ownedHandles 内单独结算，其余句柄才进入普通路径。
    const nonReloadPaths = new Set(
      entries.filter(e => e.message.type !== RELOAD_LLM_CONFIG_MESSAGE_TYPE).map(e => e.filePath),
    );
    const ownedHandles = new Set(handles.filter(h => nonReloadPaths.has(h.filePath)));
    try {
      // Phase 2476 Step G: type 是唯一分流依据。伪造 source/target/body/priority 的同类型
      // 消息同样只能清理，绝不能进入 reload、误路由、契约、取消、去重或格式化路径。
      const interruptEntries = entries.filter(e => e.message.type === USER_INTERRUPT_MESSAGE_TYPE);
      const nonInterruptEntries = entries.filter(e => e.message.type !== USER_INTERRUPT_MESSAGE_TYPE);
      for (const entry of interruptEntries) {
        const handle = handleByPath.get(entry.filePath);
        if (!handle) {
          throw new Error(`Runtime.prepareInbox: interrupt control has no delivery handle: ${entry.filePath}`);
        }
        try {
          await this.inboxReader.ack(handle);
        } catch (ackError) {
          // ack 失败不进入普通批次；优先 defer 让下轮重试。defer 也失败时仍留在
          // ownedHandles，由既有 prepare 失败路径 nack/留证，不能静默遗失在 inflight。
          this.auditWriter.write(
            RUNTIME_AUDIT_EVENTS.INBOX_ACK_FAILED,
            `file=${handle.originalFileName}`,
            'path=user_interrupt_control',
            `trace_id=${String(this.execContext?.trace_id ?? '')}`,
            `error=${formatErr(ackError)}`,
          );
          try {
            await this.inboxReader.defer(handle, 'user_interrupt_ack_failed');
            ownedHandles.delete(handle);
          } catch (deferError) {
            this.auditWriter.write(
              RUNTIME_AUDIT_EVENTS.INBOX_DEFER_FAILED,
              `file=${handle.originalFileName}`,
              'reason=user_interrupt_ack_failed',
              `trace_id=${String(this.execContext?.trace_id ?? '')}`,
              `error=${formatErr(deferError)}`,
            );
            throw new AggregateError([ackError, deferError], 'Interrupt control settlement failed');
          }
          continue;
        }
        ownedHandles.delete(handle);
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.INBOX_INTERRUPT_CONTROL,
          `id=${entry.message.id}`,
          `from=${entry.message.from}`,
          `to=${entry.message.to}`,
          `target=${entry.message.metadata?.target ?? ''}`,
          'disposition=ack',
        );
      }

      // phase 320: hot-reload 拦截 — reload_llm_config 旁路、不入 AI 上下文、不入 turn lifecycle。
      // 调用后控制句柄所有权转控制处理（不在 ownedHandles 集合内，不会再被 nack/误路由）。
      const reloadEntries = nonInterruptEntries.filter(e => e.message.type === RELOAD_LLM_CONFIG_MESSAGE_TYPE);
      const nonReloadEntries = nonInterruptEntries.filter(e => e.message.type !== RELOAD_LLM_CONFIG_MESSAGE_TYPE);
      if (reloadEntries.length > 0) {
        await this._handleReloadEntries(reloadEntries, handles);
      }
      if (nonReloadEntries.length === 0) {
        return { entries: [] };
      }

      const { addressed } = this._splitAndAuditEntries(nonReloadEntries);

      // phase 442 (review N3-C-H1 / R2-C-N1): unaddressed (to=<other_claw>) 消息
      // 移到 misrouted/ 隔离、不 ack 到 done/。句柄自此转误路由分支（markMisrouted
      // 内部逐项失败已发 INBOX_MOVE_FAILED audit），不再归 Runtime 回队责任。
      const addressedPaths = new Set(addressed.map(e => e.filePath));
      for (const h of [...ownedHandles]) {
        if (addressedPaths.has(h.filePath)) continue;
        ownedHandles.delete(h);
        try {
          await this.inboxReader.markMisrouted(h);
        } catch (e) {
          // best-effort; markMisrouted 内已发 INBOX_MOVE_FAILED(op=misrouted) audit
        }
      }

      const prepared: PreparedInboxEntry[] = [];
      for (const entry of addressed) {
        const handle = handleByPath.get(entry.filePath);
        if (!handle) {
          // 编排错误：drainAndDeliver 承诺 entry↔handle 成对；缺 handle 不伪造、
          // 未转交句柄走准备失败处置回队。
          throw new Error(
            `Runtime.prepareInbox: claimed entry has no delivery handle: ${entry.filePath}`,
          );
        }
        // phase 1869 (Step G): 消费适用性判定（execution_recovery × 契约终态事实）。
        // 不适用 → ack 到 done/ 并留证，不进入交付批次；句柄已结算、从 ownedHandles
        // 移除（不被后续 catch 回队）。判定与 ack 之间崩溃：消息留 inflight →
        // reconcile 回 pending → 重启重判（幂等；重复判定不产生副作用）。
        if (!(await this._judgeContractApplicability(entry, handle))) {
          ownedHandles.delete(handle);
          continue;
        }
        await this._observeCancellationStop(entry.message);
        prepared.push({ message: entry.message, handle });
      }
      return { entries: prepared };
    } catch (error) {
      // 未被既有分支处理的异常：仍归 Runtime 的普通句柄回队，重抛原 error。
      // 不是 finally 无条件 nack —— 成功交付批次/已转交分支不受影响。
      await this.nackHandles([...ownedHandles], formatErr(error), 'inbox_prepare_failure');
      throw error;
    }
  }

  /**
   * Phase 2151 B4: a keyed cancellation records the consumption/stop boundary.
   * Delivery or formatting is never stop confirmation. Only an actually present
   * turn controller receiving an explicit abort supplies confirmation evidence.
   * Legacy unkeyed messages cannot be joined to the current durable intent.
   */
  private async _observeCancellationStop(message: InboxMessage): Promise<void> {
    const reference = readContractCancellationMessageReference(message);
    if (reference?.kind !== 'keyed') return;
    const manager = this.options.dependencies.cancellationStop;
    if (!manager) return;
    const keyed = await manager.noteCancellationStop(
      reference.contractId,
      reference.deliveryId,
      'observed_without_abort',
    );
    if (!keyed || !this.currentAbortController) return;
    this.abort();
    await manager.confirmCancellationStop(
      reference.contractId,
      reference.deliveryId,
      'abort',
    );
  }

  /** Persist the honest pre-injection boundary; a confirmed stop never regresses. */
  private async _noteCancellationInjection(message: InboxMessage): Promise<void> {
    const reference = readContractCancellationMessageReference(message);
    if (reference?.kind !== 'keyed') return;
    await this.options.dependencies.cancellationStop?.noteCancellationStop(
      reference.contractId,
      reference.deliveryId,
      'injected_without_abort_confirmation',
    );
  }

  /**
   * phase 1869 (Step G): 领取后、格式化前的消费适用性判定。
   *
   * 判定对象（phase 2094 Step C 扩展候选 ID 选择，复用同一 query / 审计 / ack 路径）：
   * - type=execution_recovery 且 metadata.contract_id 存在（1869 原有范围，保持不变）；
   * - type=contract_created / contract_resume 且 from=system 且 metadata.contract_id
   *   非空（owner 侧唯一识别入口 `getContractWorkMessageId`，不读正文、不从正文猜引用）。
   * 其余消息（含 contract_cancelled 等终态通知、非 system 来源的同名字段消息）不判定。
   * 只读查询契约终态事实（1846 readContractTerminalFact，目录为生命周期权威，
   * 不读契约内部目录；不召回、不删除已写消息）。
   * - 终态（completed/failed/cancelled）→ 不交付：ack 到 done/（正文保留）
   *   + runtime_inbox_contract_terminal 留证（file/contract/state/reason/delivery_id）；
   * - unconfirmed / 非本类型 / 无 contract_id → 可交付；
   * - 查询失败 → **fail-open**：照常交付 + runtime_inbox_terminal_query_failed 留证
   *   ——提醒系统的目的即唤醒，误丢唤醒机会的代价大于一次可能过期的交付；失败
   *   可观察，若实测造成困扰 → 升档 fail-closed（不交付 + reason=query_unknown）。
   * 未注入查询能力 = 判定面关闭（照常交付；生产装配必注入，装配测试锁定）。
   *
   * @returns true = 可交付；false = 已处置（ack 到 done/，不再进入本次交付批次）
   */
  private async _judgeContractApplicability(
    entry: Pick<InboxEntry, 'message'>,
    handle: InboxHandle,
    onQueryError: 'deliver' | 'requeue' = 'deliver',
  ): Promise<boolean> {
    const message = entry.message;
    const contractId = selectJudgedContractId(message);
    if (contractId === undefined) return true;
    const query = this.options.dependencies.contractTerminalFact;
    if (!query) return true;

    let fact: ContractTerminalFact;
    try {
      fact = await query(contractId);
    } catch (error) {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.INBOX_TERMINAL_QUERY_FAILED,
        `file=${handle.originalFileName}`,
        `contract=${contractId}`,
        `error=${formatErr(error)}`,
      );
      if (onQueryError === 'requeue') {
        await this.nackHandles([handle], formatErr(error), 'terminal_query_unknown');
        return false;
      }
      return true;
    }
    if (fact.kind !== 'terminal') return true;

    // delivery_id 只属于 execution_recovery 提醒协议；工作指令没有该键则不写该列。
    const deliveryId = message.type === EXECUTION_RECOVERY_MESSAGE_TYPE
      ? message.metadata?.[EXECUTION_RECOVERY_DELIVERY_META_KEY]
      : undefined;
    this.auditWriter.write(
      RUNTIME_AUDIT_EVENTS.INBOX_CONTRACT_TERMINAL,
      `file=${handle.originalFileName}`,
      `contract=${contractId}`,
      `state=${fact.state}`,
      `reason=contract_terminal`,
      ...(typeof deliveryId === 'string' && deliveryId.length > 0 ? [`delivery_id=${deliveryId}`] : []),
    );
    // ack 失败由 ackHandles 逐项留证（INBOX_ACK_FAILED）且不抛出：原消息保留在
    // inflight、不入本轮交付批次，且此处已从 ownedHandles 移除 —— 不会被重新 nack。
    await this.ackHandles([handle], 'contract_terminal');
    return false;
  }

  /**
   * Phase 1847: 已领取批次的格式化 —— 输入仅是 prepared.entries，不调用 reader、
   * 不查目录、不结算。这是通用格式化边界，不是契约判定/业务筛选入口。
   *
   * Phase 1967 Step B: 单轮注入预算（1939 拍板 20 条 / 64KiB，1940 D3 按最终
   * 格式化表示计量）。按稳定 priority→age 顺序选择：
   * - 选中（selected）项成功格式化后发原 INBOX_INJECT 列（格式化交付记录，
   *   不是 LLM 已执行的证明）；file 使用 handle.originalFileName、trace_id 规则保持；
   * - 未选（deferred）项不格式化到注入、不发 INBOX_INJECT、不产生交付记录，
   *   由 caller 经 deferHandles 回 pending 轮转；
   * - 单条超预算且为当前首条 → 显式单独放行（不截断/不摘要）+
   *   runtime_inbox_oversized_alone 审计，后续消息全部 deferred；
   * - Phase 1969 起 orchestrator 不做 80% 预检阻断，超限由 provider 真实判定
   *   → typed context_exceeded → reactive trim（不截断）。
   *
   * 任一被选中项的 formatter 拒绝向调用者抛原 error：批次整体交给调用者回队，
   * 不返回不完整 injected 伪装成功（已格式化的文本未发给 LLM）。
   */
  async formatPreparedInbox(
    batch: PreparedInboxBatch,
    budget: InboxFormatBudget = DEFAULT_INBOX_FORMAT_BUDGET,
  ): Promise<FormattedInboxBatch> {
    return this._trackLocalWork(
      'format_prepared_inbox',
      () => this._formatPreparedInboxImpl(batch, budget),
      { allowWhenStopping: true },
    );
  }

  private async _formatPreparedInboxImpl(
    batch: PreparedInboxBatch,
    budget: InboxFormatBudget,
  ): Promise<FormattedInboxBatch> {
    const injected: Message[] = [];
    const sources: Array<{ text: string; type: string; body?: string; id?: string }> = [];
    const infos: InboxMessage[] = [];
    const selected: PreparedInboxEntry[] = [];
    const deferred: PreparedInboxEntry[] = [];
    let usedBytes = 0;
    let oversizedAlone = false;
    const now = new Date().toISOString();
    const traceCol = `trace_id=${String(this.execContext?.trace_id ?? '')}`;
    for (const entry of orderInboxEntries(batch.entries)) {
      // prepareInbox 已结算保留控制；此 guard 防止非标准调用把伪造批次交给 formatter。
      if (entry.message.type === USER_INTERRUPT_MESSAGE_TYPE) continue;
      if (selected.length >= budget.maxItems) {
        deferred.push(entry);
        continue;
      }
      const { message, handle } = entry;
      const formatted = await this.formatInboxMessage(
        message.type,
        message.from,
        message.content,
        message.timestamp,
        message.extraMeta,   // Phase 2188: internal diagnostics projection for guidance
        message.metadata,    // business metadata for rendering and guidance
      );
      // phase 436: user_chat + user_inbox_message → 用户意图来源（origin='user'）
      // 其他 inbox type → 系统事件（origin='system' + systemSubtype = InboxMessage.type 单源）
      const isUserOrigin = message.type === 'user_chat' || message.type === 'user_inbox_message';
      const candidate: Message = {
        role: 'user',
        content: formatted,
        origin: isUserOrigin ? 'user' : 'system',
        ...(isUserOrigin ? {} : { systemSubtype: message.type }),
        addedAt: now,
        inboxId: message.id,
      };
      // 1940 D3: 预算按最终格式化表示（注入 Message 的 JSON 字节）计量。
      const bytes = formattedMessageBytes(candidate);
      if (bytes > budget.maxFormattedBytes) {
        if (selected.length > 0) {
          // 本轮已有选中 → 超预算单条不搭车，defer 到下一轮单独放行。
          deferred.push(entry);
          continue;
        }
        // 单条超预算显式单独放行：不截断、不摘要；后续消息全部 deferred。
        oversizedAlone = true;
        selected.push(entry);
        injected.push(candidate);
        sources.push({ text: formatted.replace(/\r?\n/g, ' '), type: message.type, body: message.content, id: message.id });
        infos.push(message);
        usedBytes += bytes;
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.INBOX_OVERSIZED_ALONE,
          `file=${handle.originalFileName}`,
          `bytes=${bytes}`,
          `budget_bytes=${budget.maxFormattedBytes}`,
          traceCol,
        );
        continue;
      }
      if (usedBytes + bytes > budget.maxFormattedBytes) {
        deferred.push(entry);
        continue;
      }
      selected.push(entry);
      injected.push(candidate);
      sources.push({
        text: formatted.replace(/\r?\n/g, ' '),
        type: message.type,
        body: message.content,
        id: message.id,
      });
      infos.push(message);
      usedBytes += bytes;
      // phase 1847: 审计时点迁到单项格式化成功之后（phase 565 forensic 列保持）
      // Phase 1967 Step B: 只对 selected 发 INBOX_INJECT；deferred 不产生交付记录。
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.INBOX_INJECT,
        `file=${handle.originalFileName}`,
        `type=${message.extraMeta?.__original_type ?? message.type}`,
        `from=${message.from}`,
        `to=${message.to || this.options.clawId}`,
        `pri=${message.priority}`,
        ...(() => {
          const reference = readContractCancellationMessageReference(message);
          return reference?.kind === 'legacy_unkeyed' || reference?.kind === 'identity_conflict'
            ? [`cancellation_identity=${reference.kind}`]
            : [];
        })(),
        traceCol,
      );
    }
    return {
      injected,
      sources,
      count: selected.length,
      infos,
      selected,
      deferred,
      oversizedAlone,
    };
  }

  /**
   * Phase 2151 B4: final read-after-format applicability gate. A terminal rename
   * racing the prepare query is settled before injection. Query errors requeue at
   * this final fail-closed boundary; unknown never crosses the LLM injection point.
   */
  async recheckFormattedInbox(batch: FormattedInboxBatch): Promise<FormattedInboxBatch> {
    return this._trackLocalWork(
      'recheck_formatted_inbox',
      () => this._recheckFormattedInboxImpl(batch),
      { allowWhenStopping: true },
    );
  }

  private async _recheckFormattedInboxImpl(batch: FormattedInboxBatch): Promise<FormattedInboxBatch> {
    const keep: number[] = [];
    for (const [index, entry] of batch.selected.entries()) {
      if (!(await this._judgeContractApplicability(entry, entry.handle, 'requeue'))) continue;
      await this._noteCancellationInjection(entry.message);
      keep.push(index);
    }
    if (keep.length === batch.selected.length) return batch;
    return {
      ...batch,
      injected: keep.map(index => batch.injected[index]),
      sources: keep.map(index => batch.sources[index]),
      infos: keep.map(index => batch.infos[index]),
      selected: keep.map(index => batch.selected[index]),
      count: keep.length,
    };
  }

  /**
   * phase 320: 处理 reload_llm_config 拦截消息。
   * - 同批 N 条只 reload 1 次（idempotent / 都读最新磁盘）
   * - reload 消息无视 to 字段（reload 是「daemon 自家配置」、to 无意义）
   * - 所有 reload 消息一律 ack（成功 / 失败 / skipped 都已消费、不留在 inflight）
   */
  /**
   * Phase 1826: 应用磁盘上的最新 LLM 配置，返回配置身份修订。
   * - 重复 revision 不重复 reloadConfig（防二次重载清空 breaker 失败历史）。
   * - 失败以 audit 暴露并返回 undefined（调用方不据此放行新的尝试）。
   * Phase 1945 Step C：reloadConfig 成功后发布「已应用」身份（注入 publisher 时）；
   * 应用失败与发布失败分型——发布失败独立 audit（LLM_IDENTITY_PUBLISH_FAILED）、
   * 不伪装成 reload 失败；skip 分支仅补偿尚未成功的发布（只发 appliedConfigIdentity）。
   * Phase 2267：生产 skip 判定使用完整 L4 applyIdentity，恢复 revision 从同一
   * 摘要截取 16 hex；ready/probe 与持久事实仍使用 operational identity。
   * 未注入 identity 的测试/兼容上下文回退旧 computeConfigRevision。
   */
  private async _applyConfigReload(triggeredBy: number): Promise<string | undefined> {
    const production = this.configApplication;
    if (!production && !this.options.configReloader) {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.LLM_RELOAD_SKIPPED,
        `count=${triggeredBy}`,
        `reason=no_reloader_configured`,
      );
      return undefined;
    }

    let newConfig: LLMOrchestratorConfig;
    let savedRevision: string | undefined;
    let loadedIdentity: string | undefined;
    let loadedReloadIdentity: string | undefined;
    let loaded: RuntimeConfigApplication | undefined;
    try {
      if (production) {
        loaded = await production.load();
        newConfig = loaded.config;
        savedRevision = loaded.savedRevision;
        loadedIdentity = loaded.operationalIdentity.value;
        loadedReloadIdentity = loaded.applyIdentity.value;
      } else {
        const legacyLoaded = await this.options.configReloader!();
        if ('config' in legacyLoaded && 'revision' in legacyLoaded) {
          newConfig = legacyLoaded.config;
          savedRevision = legacyLoaded.revision;
          loadedIdentity = legacyLoaded.identity;
          loadedReloadIdentity = legacyLoaded.reloadIdentity;
        } else {
          newConfig = legacyLoaded;
        }
      }
    } catch (err) {
      this.auditWriter.write(RUNTIME_AUDIT_EVENTS.LLM_RELOAD_FAILED, `reason=${formatErr(err)}`);
      return undefined;
    }

    const derived: { identity?: string; error?: unknown } = production
      ? {}
      : this._deriveAppliedConfigIdentity(newConfig);
    const identity = loadedIdentity ?? derived.identity;
    const reloadIdentity = loadedReloadIdentity ?? identity;
    const revision = configurationRevisionFor(newConfig, reloadIdentity);
    const alreadyApplied = reloadIdentity !== undefined
      ? reloadIdentity === this.appliedConfigReloadIdentity
      : revision === this.appliedConfigRevision;
    const applicationStore = this.options.configApplicationStore;

    if (alreadyApplied) {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.LLM_RELOAD_SKIPPED,
        `count=${triggeredBy}`,
        `reason=already_applied`,
        `revision=${revision}`,
      );
      // 同 identity 的新 saved revision 只推进持久事实，不重复 reset orchestrator。
      if (applicationStore && savedRevision !== undefined && identity !== undefined) {
        const previous = applicationStore.read(this.options.clawId);
        if (previous?.revision !== savedRevision || previous.outcome !== 'applied') {
          await this._recordConfigApplication({
            revision: savedRevision,
            identity,
            outcome: 'applied',
            publishPending: this.appliedIdentityPublishPending,
          });
        }
      }
      if (this.appliedIdentityPublishPending && this.appliedConfigIdentity !== undefined) {
        const outcome = await this._publishAppliedLLMIdentity(this.appliedConfigIdentity);
        if (outcome !== undefined && applicationStore && savedRevision !== undefined) {
          await this._recordConfigApplication({
            revision: savedRevision,
            identity: this.appliedConfigIdentity,
            outcome: 'applied',
            publishPending: false,
          });
        }
      }
      return revision;
    }

    try {
      if (production && loaded) production.reload(loaded.config);
      else this.llm.reloadConfig(newConfig);
    } catch (err) {
      this.auditWriter.write(RUNTIME_AUDIT_EVENTS.LLM_RELOAD_FAILED, `reason=${formatErr(err)}`);
      if (applicationStore && savedRevision !== undefined && identity !== undefined) {
        await this._recordConfigApplication({
          revision: savedRevision,
          identity,
          outcome: 'failed',
          publishPending: false,
          error: err,
        });
      }
      return undefined;
    }

    // apply 已成功；先记录应用事实，再发布对外 ready identity。
    this.appliedConfigRevision = revision;
    this.appliedConfigIdentity = identity;
    this.appliedConfigReloadIdentity = reloadIdentity;
    if (applicationStore && savedRevision !== undefined && identity !== undefined) {
      await this._recordConfigApplication({
        revision: savedRevision,
        identity,
        outcome: 'applied',
        publishPending: this.options.appliedLLMIdentityPublisher !== undefined,
      });
    }

    let publishOutcome: AppliedLLMIdentityPublishOutcome | undefined;
    if (identity !== undefined) {
      publishOutcome = await this._publishAppliedLLMIdentity(identity);
      if (publishOutcome !== undefined && applicationStore && savedRevision !== undefined) {
        await this._recordConfigApplication({
          revision: savedRevision,
          identity,
          outcome: 'applied',
          publishPending: false,
        });
      }
    } else if (this.options.appliedLLMIdentityPublisher) {
      this.appliedIdentityPublishPending = true;
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.LLM_IDENTITY_PUBLISH_FAILED,
        derived.error !== undefined
          ? `reason=identity_derivation_failed:${formatErr(derived.error)}`
          : 'reason=identity_unavailable',
        `revision=${revision}`,
      );
    }

    this.auditWriter.write(
      RUNTIME_AUDIT_EVENTS.LLM_RELOADED,
      `provider=${runtimeProviderDisplayName(newConfig.primary) || 'unknown'}`,
      `fallbacks=${newConfig.fallbacks?.length ?? 0}`,
      `triggered_by=${triggeredBy}`,
      `revision=${revision}`,
      ...(identity !== undefined ? [`identity=${identity}`] : []),
      ...(publishOutcome?.previousIdentity !== undefined
        ? [`previous_identity=${publishOutcome.previousIdentity}`]
        : []),
      ...(publishOutcome !== undefined ? [`previous_fact=${publishOutcome.previousFact}`] : []),
    );
    return revision;
  }

  private async _recordConfigApplication(input: {
    revision: string;
    identity: string;
    outcome: 'applied' | 'failed';
    publishPending: boolean;
    error?: unknown;
  }): Promise<void> {
    const store = this.options.configApplicationStore;
    if (!store) return;
    try {
      await store.record({
        clawId: this.options.clawId,
        processId: getCurrentProcessId(),
        ...input,
      });
    } catch (error) {
      // apply 与事实落盘不是同一原子事务；保留失败证据，重启按 saved revision 重放。
      this.appliedIdentityPublishPending = input.outcome === 'applied';
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.LLM_RELOAD_FAILED,
        `reason=application_fact_write_failed:${formatErr(error)}`,
        `revision=${input.revision}`,
      );
    }
  }

  /**
   * Phase 1946：从注入投影派生配置身份（与出生事实/start 验证同源）。
   * 未注入或派生失败 → 空结果；调用方回退旧 computeConfigRevision，
   * 仅用于测试/兼容 double，不作为生产判定路径（派生失败在 apply 后按
   * 既有 identity_derivation_failed audit 留证，不静默）。
   */
  private _deriveAppliedConfigIdentity(
    config: LLMOrchestratorConfig,
  ): { identity?: string; error?: unknown } {
    if (!this.options.configIdentityOf) return {};
    try {
      return { identity: this.options.configIdentityOf(config) };
    } catch (err) {
      return { error: err };
    }
  }

  /**
   * Phase 1945 Step C：发布已应用身份（publisher 未注入 = 无发布语义，返回 undefined）。
   * 失败：登记 pending 供 skip 分支补偿 + 独立 audit；不抛给调用方（配置应用已成功）。
   */
  private async _publishAppliedLLMIdentity(
    identity: string,
  ): Promise<AppliedLLMIdentityPublishOutcome | undefined> {
    const publisher = this.options.appliedLLMIdentityPublisher;
    if (!publisher) return undefined;
    try {
      const outcome = await publisher(identity);
      this.appliedIdentityPublishPending = false;
      return outcome;
    } catch (err) {
      this.appliedIdentityPublishPending = true;
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.LLM_IDENTITY_PUBLISH_FAILED,
        `identity=${identity}`,
        `reason=${formatErr(err)}`,
      );
      return undefined;
    }
  }

  private async _handleReloadEntries(reloadEntries: InboxEntry[], handles: InboxHandle[]): Promise<void> {
    const reloadPaths = new Set(reloadEntries.map(e => e.filePath));
    const reloadHandles = handles.filter(h => reloadPaths.has(h.filePath));

    await this._applyConfigReload(reloadEntries.length);

    for (const h of reloadHandles) {
      try {
        await this.inboxReader.ack(h);
      } catch (ackErr) {
        // phase 525 (review-round4 Core L): observability、防 ack 失败时 reconcile
        // 把 reload 消息移回 pending → 下次 drain 重复 reload。延续 phase 521
        // INBOX_ACK_FAILED forensic 模式（path=reload_entries 区分）。
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.INBOX_ACK_FAILED,
          `file=${h.originalFileName}`,
          `path=reload_entries`,
          `error=${formatErr(ackErr)}`,
        );
      }
    }
  }

  private async _drainEntriesOrEmpty(): Promise<InboxDeliveryBatch> {
    // claim/quarantine/move 失败以 typed partial_failure 返回（不以异常穿越
    // drain 边界、不把 partial batch 压平为完整成功）。audit 保留停止原因 evidence；
    // 已 claim entries/handles 照常交付，未处理 entries 留 pending/ 下轮幂等重试。
    const result = await this.inboxReader.drainAndDeliver({
      // Reserved controls are settled by Runtime before ordinary routing. They
      // must not consume a taskId slot that could quarantine the real input.
      excludeFromTaskDedup: message => message.type === USER_INTERRUPT_MESSAGE_TYPE,
    });
    if (result.kind === 'partial_failure') {
      const failureEvidence = result.stage === 'quarantine'
        ? [
            `failures=${result.failures.length}`,
            ...result.failures.map(failure => `failure=${failure.file}:${formatErr(failure.error)}`),
          ]
        : [
            `entry=${result.entry ?? ''}`,
            `error=${result.error instanceof Error ? result.error.constructor.name : 'unknown'}`,
            `reason=${formatErr(result.error)}`,
          ];
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.INBOX_DRAIN_FAILED,
        `stage=${result.stage}`,
        `delivered=${result.entries.length}`,
        ...failureEvidence,
        // phase 567: 加 trace_id forensic field（optional chain 兜底 init 调用路径）
        `trace_id=${String(this.execContext?.trace_id ?? '')}`,
      );
    }
    return result;
  }

  private _splitAndAuditEntries(entries: InboxEntry[]): {
    addressed: InboxEntry[];
    unaddressed: InboxEntry[];
  } {
    const addressed: InboxEntry[] = [];
    const unaddressed: InboxEntry[] = [];
    for (const entry of entries) {
      const to = entry.message.to;
      if (!to || to === this.options.clawId) {
        addressed.push(entry);
      } else {
        unaddressed.push(entry);
      }
    }
    // phase 565: forensic 完整化、加 trace_id 跨源 join 到 turn
    // （execContext 在 test 直接调用时可能未设 trace_id、optional chain 兜底）
    // phase 1847: addressed 的 INBOX_INJECT 迁到 formatPreparedInbox 单项格式化
    // 成功后发（准备阶段只分流，不发格式化交付记录）。
    const traceCol = `trace_id=${String(this.execContext?.trace_id ?? '')}`;
    for (const { message, filePath } of unaddressed) {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.INBOX_UNADDRESSED,
        `file=${hostPath.basename(filePath)}`,
        `type=${message.extraMeta?.__original_type ?? message.type}`,
        `from=${message.from}`,
        `to=${message.to}`,
        // phase 434 Step A (review N11 partial): contract_id forensic field
        // — cross-source join with contract audit log when sender attached
        // metadata.contract_id; empty string when not present.
        `contract_id=${message.metadata?.contract_id ?? ''}`,
        traceCol,
      );
    }
    return { addressed, unaddressed };
  }

  /**
   * 装配 turn 上下文：traceId + abort controller。
   * 返回 cleanup 函数 + traceId 供 finally 块调用。
   */
  private _setupTurnContext(reuseTraceId?: TraceId): {
    traceId: TraceId;
    abortController: AbortController;
    cleanup: () => void;
  } {
    const traceId = reuseTraceId ?? makeTraceId(randomHex(8));
    this.setTraceId(traceId);
    this.execContext.trace_id = traceId;
    const abortController = new AbortController();
    this.currentAbortController = abortController;
    this.execContext.signal = abortController.signal;
    return {
      traceId,
      abortController,
      cleanup: () => {
        this.currentAbortController = null;
        this.execContext.signal = undefined;
        this.setTraceId(undefined);
        this.execContext.trace_id = undefined;
      },
    };
  }

  /** per-handle ack with atomic audit on failure. */
  async ackHandles(handles: InboxHandle[], path: string): Promise<void> {
    return this._trackLocalWork('inbox_ack', () => this._ackHandlesImpl(handles, path), { allowWhenStopping: true });
  }

  private async _ackHandlesImpl(handles: InboxHandle[], path: string): Promise<void> {
    for (const h of handles) {
      try {
        await this.inboxReader.ack(h);
      } catch (ackErr) {
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.INBOX_ACK_FAILED,
          `file=${h.originalFileName}`,
          `path=${path}`,
          `trace_id=${String(this.execContext.trace_id ?? '')}`,
          `error=${formatErr(ackErr)}`,
        );
      }
    }
  }

  /** per-handle nack with atomic audit on failure. */
  async nackHandles(handles: InboxHandle[], reason: string, path: string): Promise<void> {
    return this._trackLocalWork(
      'inbox_nack',
      () => this._nackHandlesImpl(handles, reason, path),
      { allowWhenStopping: true },
    );
  }

  private async _nackHandlesImpl(handles: InboxHandle[], reason: string, path: string): Promise<void> {
    for (const h of handles) {
      try {
        await this.inboxReader.nack(h, reason);
      } catch (nackErr) {
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.INBOX_NACK_FAILED,
          `file=${h.originalFileName}`,
          `path=${path}`,
          `trace_id=${String(this.execContext.trace_id ?? '')}`,
          `error=${formatErr(nackErr)}`,
        );
      }
    }
  }

  /**
   * Phase 1967 Step B: per-handle defer（预算延后回 pending，不计 delivery_attempts）
   * with atomic audit on failure。返回失败句柄集合，由 caller 决定回队/中止。
   */
  async deferHandles(handles: readonly InboxHandle[], reason: string): Promise<InboxHandle[]> {
    return this._trackLocalWork('inbox_defer', () => this._deferHandlesImpl(handles, reason), { allowWhenStopping: true });
  }

  private async _deferHandlesImpl(handles: readonly InboxHandle[], reason: string): Promise<InboxHandle[]> {
    const failed: InboxHandle[] = [];
    for (const h of handles) {
      try {
        await this.inboxReader.defer(h, reason);
      } catch (deferErr) {
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.INBOX_DEFER_FAILED,
          `file=${h.originalFileName}`,
          `reason=${reason}`,
          `trace_id=${String(this.execContext.trace_id ?? '')}`,
          `error=${formatErr(deferErr)}`,
        );
        failed.push(h);
      }
    }
    return failed;
  }

  /**
   * Phase 1944 Step B：EventLoop post-drain catch 的 LLM 失败处置查询面。
   * 转发 LLMOrchestrator capability 的 typed 事实（只读、无副作用）；
   * EventLoop 不再自行 classify provider 策略。失败 turn 路径的同类事实
   * 由 TurnResult.failureDisposition 携带，不读本方法。
   */
  getLLMFailureDisposition(error: unknown): LLMFailureDisposition {
    // 防御式可选链保留旧窄 mock double 的兼容 seam：
    // 生产装配类型保证实现存在；旧窄 mock double 缺省时回落 'unknown'（通用 dispatch）。
    return this.llm.getFailureDisposition?.(error) ?? 'unknown';
  }

  /**
   * Run the LLM ReAct loop over the given messages and save the session.
   * @protected available for create-runtime helper reuse (phase 266 reframed MotionRuntime subclass to identity-based dispatch)
   */
  protected async _runReact(
    messages: Message[],
    systemPrompt: string,
    tools: ToolDefinition[],
    callbacks?: RuntimeTurnCallbacks,
    recoveryFacts?: LLMRecoveryFacts,
    turnSignal?: RuntimeTurnSignal,
  ): Promise<void> {
    this._recheckTurnSignal(turnSignal);
    // phase 786: stopRequested 是 per-turn flag，每 turn 起首 reset
    // 防 P0.14 跨 turn sticky bug（done 工具误调后下 turn silent empty）
    this.execContext.stopRequested = false;
    // 解析一次 regime/identity 信息；LLM 仍使用 caller 传入的 systemPrompt。
    const { systemPrompt: resolvedSystemPrompt, identityContent } = await this._resolveSystemPromptForRun();

    // phase 518 (review-round4 N4-Core-H3): per-turn cache contract_id for tool event audit
    // forensic join 路径（与 phase 434 messaging path 对称）。loadActive 抛错 silent +
    // fallback ''、防 contract loader corruption 拦 turn execution。
    let currentContractId = '';
    try {
      const active = await this.contractManager.loadActive();
      if (active) currentContractId = active.id;
    } catch (loadErr) {
      // phase 555 (拆 phase 544 misuse): contract loader 半态时 tool emit fallback ''、
      // 不阻 turn execution、forensic 留痕走专属 event TURN_CONTRACT_ID_CACHE_FAILED
      // （phase 544 误用 MAYBE_AUDIT_STEP_FAILED 让 onStepComplete 路径 forensic 混淆）。
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.TURN_CONTRACT_ID_CACHE_FAILED,
        `trace_id=${String(this.execContext.trace_id ?? '')}`,
        `error=${this.auditWriter.message(formatErr(loadErr))}`,
      );
    }

    // Phase 1955 Step C：turn 内的严格恢复交付（工具/响应事实持久化）。
    // 无 turnRecovery 能力的窄 mock/旧 store → 不注入，保持既有语义。
    // 直接调用 _runReact（测试/helper）可能没有活跃 turn transaction；
    // 此时不注入事实通道，保持既有行为（生产 processTurn 路径必有事务）。
    const turnRecovery = this.sessionManager.turnRecovery?.hasActiveTurn()
      ? this.sessionManager.turnRecovery
      : undefined;
    const recovery = turnRecovery ? createTurnRecoveryDelivery(turnRecovery) : undefined;
    // Phase 1956 Step B：step-start 边界持久化（写失败传播，不静默继续）。
    await turnRecovery?.beginStep(1);

    // 首个 LLM 输出 delta 时上报本次 invocation 实际交付输出的 provider。
    // 旧窄 mock 没有观察投影时才保留实例摘要回退；生产路径不读全局槽。
    let providerInfoEmitted = false;
    let invocationProvider: { name: string; model: string; isFallback: boolean } | undefined;
    const observedLLM = this.llm.withProviderObserver?.(fact => {
      invocationProvider = { name: fact.name, model: fact.model, isFallback: fact.isFallback };
    });
    const baseLLM = observedLLM ?? this.llmOrchestrator;
    // StepExecutor's onBeforeLLMCall is intentionally error-isolated. Guard the
    // actual orchestrator entry too, so an accepted stop cannot start a provider.
    const reactLLM: LLMOrchestrator = turnSignal ? {
      call: options => {
        this._recheckTurnSignal(turnSignal);
        return baseLLM.call(options);
      },
      stream: options => {
        this._recheckTurnSignal(turnSignal);
        return baseLLM.stream(options);
      },
      getProviderInfo: () => baseLLM.getProviderInfo(),
    } : baseLLM;
    const emitProviderInfoOnce = () => {
      if (providerInfoEmitted) return;
      const info = observedLLM === undefined ? this.llm.getProviderInfo() : invocationProvider;
      if (info) {
        providerInfoEmitted = true;
        callbacks?.onProviderInfo?.(info);
      }
    };


    try {
      await runReact({
        messages,
        systemPrompt,
        llm: reactLLM,   // 请求观察投影 + 本轮停止复查；底层仍是同一 orchestrator 实例
        executor: this.toolExecutor,
        ctx: this.execContext,
        tools,
        registry: this.toolRegistryForwarding,  // phase 1860 (RT-D1)：转发面（parallel readonly 执行消费）
        maxSteps: this.options.maxSteps,
        maxConsecutiveParseErrors: this.options.maxConsecutiveParseErrors,
        maxConsecutiveMaxTokensToolUse: this.options.maxConsecutiveMaxTokensToolUse,
        idleTimeoutMs: this.options.idleTimeoutMs,
        auditWriter: this.auditWriter,
        currentContractId,
        // phase 1856 (AE-D9): AgentExecutor-owned 结构化事件经 caller adapter 绑定
        // contract_id/trace_id 并格式化为审计行（行内容与原循环内直写逐列一致）。
        eventSink: createAgentExecutorAuditSink({
          auditWriter: this.auditWriter,
          currentContractId,
          execContext: this.execContext,
        }),
        ...(recovery ? { recovery } : {}),
        recoveryFacts,
        stepCallbacks: {
          onLLMResult: (info) => {
          // phase 453: 每次 LLM call 完成后更新、供下轮 turn 入口判顺手裁
          this.lastLLMCallAt = Date.now();
          if (info.error) {
            // phase 525 (review-round4 Core L): error 走 auditWriter.message() sanitize、
            // 防长 stack / base64 灌 audit、与其他 catch 路径对齐
            // phase 560: 加 trace_id forensic field 跨源 join（与 phase 557 模式对齐）
            this.auditWriter.write(REACT_LOOP_AUDIT_EVENTS.LLM_ERROR, info.model, `trace_id=${String(this.execContext.trace_id ?? '')}`, `error=${this.auditWriter.message(info.error)}`, `latency_ms=${info.latencyMs}`);
          } else {
            // phase 560: 同上
            this.auditWriter.write(REACT_LOOP_AUDIT_EVENTS.LLM_CALL, info.model, `trace_id=${String(this.execContext.trace_id ?? '')}`, `in=${info.inputTokens}`, `out=${info.outputTokens}`, `latency_ms=${info.latencyMs}`);
          }
        },
        onTextDelta: (d) => { emitProviderInfoOnce(); callbacks?.onTextDelta?.(d); },
        onThinkingDelta: (d) => { emitProviderInfoOnce(); callbacks?.onThinkingDelta?.(d); },
        // phase 688: API 收到的 args body 落 stream.jsonl（daemon callback 已实现 onToolUseInput、此处仅透传）
        // 与 onToolCallInput（audit-only size index）互补、不重复 audit。
        onToolUseInput: callbacks?.onToolUseInput,
        onToolUseInputDelta: callbacks?.onToolUseInputDelta,
        onBeforeLLMCall: () => {
          this._recheckTurnSignal(turnSignal);
          providerInfoEmitted = false;
          invocationProvider = undefined;
          callbacks?.onBeforeLLMCall?.();
        },
        onReset: (provider, timeoutMs) => {
          providerInfoEmitted = false;
          callbacks?.onProviderFailover?.({ from: provider, timeoutMs });
        },
        onProviderFailed: (provider, model, error) => {
          callbacks?.onProviderFailed?.({ provider, model, error });
        },
        },
        onStepComplete: async (stepCount) => {
          // phase 1860 (RT-D2)：step 提交经单一编排协议（dialog save → blockId 回写 → read-state persist）。
          await this._commitStepBoundary(systemPrompt, messages, tools);
          // Phase 1955 Step C：dialog 已持久化后固化 step checkpoint（顺序不变量）。
          await turnRecovery?.checkpointTurn(stepCount);
          // Phase 1956 Step B：下一 step 的 step-start 边界（step-complete 后对偶）。
          await turnRecovery?.beginStep(stepCount + 1);
          // phase 1424: contract auditor 周期 LLM 对照 expectations 检查
          // fire-and-forget（不阻塞 Runtime step / 反馈走 inbox high priority 下轮 step 起 step_yield 中断）
          // phase 446 (review): 防御 .catch 兜底 unhandledRejection（内部已多层容错、本 catch 几乎不触发）
          void this.contractManager.maybeAuditStep(makeStepNumber(stepCount))
            .catch(err => {
              // phase 563: 加 trace_id forensic field（延续 phase 557/560 模式）
              this.auditWriter.write(
                RUNTIME_AUDIT_EVENTS.MAYBE_AUDIT_STEP_FAILED,
                `step_count=${stepCount}`,
                `trace_id=${String(this.execContext.trace_id ?? '')}`,
                `error=${formatErr(err)}`,
              );
            });
          // 步间检查：高优先级消息到达时提前结束本轮
          if (await this._hasHighPriorityInbox()) {
            this.currentAbortController?.abort({ type: 'step_yield' });
          }
          // This is deliberately after the last await, including priority observation.
          this._recheckTurnSignal(turnSignal);
        },

        streamCallbacks: callbacks,
      });
      // phase 1860 (RT-D2)：turn 尾提交经同一编排协议；read-state 已由最后 step persist、
      // 不重复提交（保持原 turn 尾语义）。
      await this._commitStepBoundary(systemPrompt, messages, tools, { persistReadState: false });

      // phase 521: turn 末 regime change 检测（per L5.G3 (a) 自动检测）
      await this._checkRegimeSwitch(resolvedSystemPrompt, identityContent);
    } finally {
      // phase 146: mirror state removed — no reset needed
    }
  }

  /**
   * phase 1860 (RT-D2)：单一提交编排协议——定点序 DialogStore.save → blockId 回写 →
   * FileTool read-state persist；step 边界（onStepComplete）与 turn 结束后统一经此，
   * 禁止在本方法外重排提交序。
   *
   * phase 1850 Step C: save 不隐式写 caller 数组——blockId 经 applyBlockIdAssignments 显式回传。
   * Phase 1229 Step A: FileTool owns the entry/schema and persistence primitive;
   * Runtime owns the boundary timing. Order is fixed: dialog → read-state.
   *
   * @param opts.persistReadState 默认 true（step 边界）；turn 尾传 false——read-state 已由
   *   最后 step persist，turn 尾不重复提交（保持 phase1860 前 turn 尾原语义）。
   */
  private async _commitStepBoundary(
    systemPrompt: string,
    messages: Message[],
    tools: ToolDefinition[],
    opts?: { persistReadState?: boolean },
  ): Promise<void> {
    const saved = await this.sessionManager.save({
      systemPrompt, messages, toolsForLLM: tools, trace_id: this.currentTraceId,
    });
    applyBlockIdAssignments(messages, saved.assignedBlockIds);
    if (opts?.persistReadState !== false) {
      await persistReadFileState(this.execContext);
    }
  }

  /** Persist one forensic boundary for every completed turn disposition. */
  private async _commitTurnSnapshot(outcome: TurnResult['status']): Promise<void> {
    this.turnCount++;
    const context = `turn-${this.turnCount}`;
    const traceCol = `trace_id=${String(this.execContext?.trace_id ?? '')}`;
    const commitResult = await this.snapshot
      .commit(`${context} outcome=${outcome} ${new Date().toISOString()}`)
      .catch((err: unknown): null => {
        auditError(
          this.auditWriter,
          RUNTIME_AUDIT_EVENTS.SNAPSHOT_COMMIT_FAILED,
          err,
          `context=${context}`,
          `outcome=${outcome}`,
          traceCol,
        );
        return null;
      });
    if (commitResult && !commitResult.ok) {
      if (commitResult.error.kind === 'uncategorized') {
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.SNAPSHOT_COMMIT_UNCATEGORIZED,
          `context=${context}`,
          `outcome=${outcome}`,
          `exitCode=${commitResult.error.exitCode}`,
          traceCol,
        );
      } else {
        this.auditWriter.write(
          RUNTIME_AUDIT_EVENTS.SNAPSHOT_COMMIT_FAILED,
          `context=${context}`,
          `outcome=${outcome}`,
          `kind=${commitResult.error.kind}`,
          traceCol,
        );
      }
    }
  }

  /**
   * Phase 1158 Step B: 安全失败结算，保留 original 与 recovery error 双因果。
   * Phase 1944 Step B: 失败出口携带 LLM owner 的 typed 失败处置事实；结算
   * 叠加失败时 disposition 仍只描述原始主失败（AggregateError 完整保留双因果）。
   * Phase 1956 Step C：所有可恢复 turn failure 统一只结算当前 step——保留
   * 1..N-1 完整 step、checkpoint 与工具 journal，丢弃第 N 步未完成片段；
   * 无 checkpoint（首步前失败）同样只丢当前 step，不再整轮 rollback。
   * step 处置本身失败 = transaction 无法安全定位 step → recovery_required，
   * 不静默整轮回滚。整轮 rollback 仅剩两条显式路径：无 step 恢复能力的旧
   * store（迁移回落）与无活跃事务（pre-turn 失败，无 step 可结算）。
   */
  private async _settleFailedTurn(original: unknown): Promise<TurnResult> {
    const failureDisposition = this.llm.getFailureDisposition?.(original) ?? 'unknown';
    const turnRecovery = this.sessionManager.turnRecovery;
    if (turnRecovery?.hasActiveTurn()) {
      try {
        const disposition = await turnRecovery.discardCurrentStep(
          `turn_failure:${failureDisposition}`,
        );
        // agent loop 控制终止（max steps / wall time / parse-limit 等）与已分类
        // LLM 失败：可恢复，只丢当前 step。工具结果交付失败（副作用已发生、
        // 不可重跑）与未知系统错误不伪装成可立即重试——保留 step 结算事实并标
        // recovery_required，由 EventLoop 阻断自动重试。
        const settlement: TurnStepSettlement =
          isToolResultDeliveryError(original)
          || (failureDisposition === 'unknown' && !isAgentLoopTerminationError(original))
            ? 'recovery_required'
            : 'failed_step_discarded';
        return {
          status: 'failed',
          error: original,
          failureDisposition,
          stepSettlement: settlement,
          preservedCheckpoint: disposition.preservedCheckpoint !== null,
        };
      } catch (settleError) {
        return {
          status: 'failed',
          error: new AggregateError(
            [original, settleError],
            'Turn failed and current-step disposition failed; recovery required',
            { cause: original },
          ),
          failureDisposition,
          stepSettlement: 'recovery_required',
        };
      }
    }
    // 无 step 恢复能力的旧 store（迁移回落）或无活跃事务（pre-turn 失败）：
    // 无已完成 step 可保留，保持既有 all-or-nothing 语义。
    try {
      await this.sessionManager.rollbackTurn(formatErr(original));
      return { status: 'failed', error: original, failureDisposition };
    } catch (rollbackError) {
      return {
        status: 'failed',
        error: new AggregateError(
          [original, rollbackError],
          'Turn failed and dialog rollback also failed',
          { cause: original },
        ),
        failureDisposition,
        stepSettlement: 'recovery_required',
      };
    }
  }

  /**
   * Execute a single ReAct turn for the given messages.
   * Orchestration-free: callers decide drain/trim/ack/nack/retry policy.
   *
   * Phase 1158 Step B: transaction 失败均 resolve 为 TurnResult；Phase 2032 的
   * typed invocation 等待是例外，专用清理后保留原错误 reject 给 EventLoop。
   *
   * Phase 1218 Step A: public entry guarded by _withDialogOperation.
   */
  async processTurn(
    messages: Message[],
    systemPrompt: string,
    toolsForLLM: ToolDefinition[],
    callbacks?: RuntimeTurnCallbacks,
    reuseTraceId?: TraceId,
    recoveryFacts?: LLMRecoveryFacts,
    turnSignal?: RuntimeTurnSignal,
  ): Promise<TurnResult> {
    return this._withDialogOperation(async () => {
      if (!this.initialized) await this._initializeImpl();
      return this._processTurnImpl(
        messages, systemPrompt, toolsForLLM, callbacks, reuseTraceId, recoveryFacts, turnSignal,
      );
    });
  }

  /**
   * Phase 1218 Step A: internal turn implementation. Must only be invoked
   * inside the public processTurn entry's active _withDialogOperation guard.
   */
  private async _processTurnImpl(
    messages: Message[],
    systemPrompt: string,
    toolsForLLM: ToolDefinition[],
    callbacks?: RuntimeTurnCallbacks,
    reuseTraceId?: TraceId,
    recoveryFacts?: LLMRecoveryFacts,
    turnSignal?: RuntimeTurnSignal,
  ): Promise<TurnResult> {
    const { cleanup, abortController } = this._setupTurnContext(reuseTraceId);
    let outcome: TurnResult['status'] = 'failed';
    let detachTurnSignal = () => {};
    try {
      if (turnSignal) {
        const onAbort = () => {
          if (!abortController.signal.aborted) abortController.abort(turnSignal.signal.reason);
        };
        turnSignal.signal.addEventListener('abort', onAbort, { once: true });
        detachTurnSignal = () => turnSignal.signal.removeEventListener('abort', onAbort);
        // Install first, then close the pre-registration cancellation race.
        if (turnSignal.signal.aborted) onAbort();
        turnSignal.recheck();
        if (turnSignal.signal.aborted) onAbort();
      }
      // phase 569: 加 trace_id forensic field（turn 入口 trace_id 已设）
      // phase 722: 加 caller col 区分 processTurn caller 路径
      this.auditWriter.write(REACT_LOOP_AUDIT_EVENTS.TURN_START, `caller=processTurn`, `trace_id=${String(this.execContext?.trace_id ?? '')}`);

      try {
        await this.sessionManager.beginTurn();
        const saved = await this.sessionManager.save({
          systemPrompt,
          messages,
          toolsForLLM,
          trace_id: this.currentTraceId,
        });
        // phase 1850 Step C: save 不再隐式写 caller 数组——显式回传 blockId
        applyBlockIdAssignments(messages, saved.assignedBlockIds);
        this.currentTurnSnapshot = structuredClone({
          systemPrompt,
          tools: toolsForLLM,
          messages,
          manifestRevision: this._toolRegistryImpl
            ? this.getCanonicalToolManifest().revision
            : createCanonicalToolManifestFromDefinitions(toolsForLLM).revision,
          promptRevision: sha256Hex(systemPrompt),
        });

        await this._runReact(messages, systemPrompt, toolsForLLM, callbacks, recoveryFacts, turnSignal);

        callbacks?.onTurnEnd?.();
        // phase 569: 加 trace_id forensic field
        // phase 722: 加 caller col 区分 processTurn caller 路径
        this.auditWriter.write(REACT_LOOP_AUDIT_EVENTS.TURN_END, `caller=processTurn`, `trace_id=${String(this.execContext?.trace_id ?? '')}`);
        await this.sessionManager.commitTurn();
        outcome = 'success';
        return { status: 'success' };
      } catch (error) {
        // invocation 等待不是 turn 失败：专用结算仅释放 open transaction，保留已完成 step，
        // 随后原样抛出，由 EventLoop 回队并等待；不得进入普通失败分类。
        if (error instanceof LLMRecoveryWaitRequiredError) {
          const turnRecovery = this.sessionManager.turnRecovery;
          try {
            if (turnRecovery?.hasActiveTurn()) {
              await turnRecovery.discardCurrentStep('llm_recovery_wait');
            } else {
              await this.sessionManager.rollbackTurn('llm_recovery_wait');
            }
          } catch (cleanupError) {
            return this._settleFailedTurn(new AggregateError(
              [error, cleanupError],
              'LLM recovery wait transaction cleanup failed',
              { cause: error },
            ));
          }
          throw error;
        }
        handleTurnInterrupt(error, this.auditWriter, callbacks, this.execContext?.trace_id ? String(this.execContext.trace_id) : undefined);
        // phase 1857 Step B (SE-D1): 中断判据改 StepAbortError.reason.kind 数据判据
        if (isStepAbortError(error)) {
          const cause = error.reason.kind === 'step_yield'      ? 'priority_inbox'
                      : error.reason.kind === 'user_interrupt'  ? 'user_interrupt'
                      :                                          'idle_timeout';
          try {
            await this.sessionManager.commitTurn(cause);
            outcome = 'interrupted';
            return { status: 'interrupted', error, cause };
          } catch (commitError) {
            return this._settleFailedTurn(
              new AggregateError([error, commitError], 'Interrupted turn commit failed', { cause: error }),
            );
          }
        }
        return this._settleFailedTurn(error);
      }
    } finally {
      detachTurnSignal();
      try {
        await this._commitTurnSnapshot(outcome);
      } finally {
        this.currentTurnSnapshot = undefined;
        cleanup();
      }
    }
  }

  /** Synchronous protected-decision recheck paired with this turn's local signal. */
  private _recheckTurnSignal(turnSignal?: RuntimeTurnSignal): void {
    if (!turnSignal) return;
    turnSignal.recheck();
    if (this.execContext.signal?.aborted) throwAbortError(this.execContext.signal);
  }

  // P1-10: retryLastTurn 方法已删除。rollback-first 流程下其「截断到 lastUserIdx 重放」
  // 语义必然命中上一轮成功 turn，导致非幂等副作用重复执行；删除后 LLM 类失败重试走
  // rollback + nack + 退避 → re-drain 全新 turn。

  /**
   * Abort the currently running turn
   */
  abort(): void {
    this.currentAbortController?.abort({ type: 'user' });
  }

  /**
   * Check if inbox has high/critical priority messages
   */
  private async _hasHighPriorityInbox(): Promise<boolean> {
    const peek = await this.inboxReader.peekMetas({ priority: ['high', 'critical'] });
    if (peek.kind === 'unavailable') {
      throw new Error(`Inbox metadata unavailable during ${peek.stage}: ${peek.path}`, { cause: peek.error });
    }
    return peek.value.some(meta => meta.type !== USER_INTERRUPT_MESSAGE_TYPE);
  }

  /**
   * Get runtime status (for diagnostics)
   */
  getStatus(): {
    initialized: boolean;
    clawId: string;
  } {
    return {
      initialized: this.initialized,
      clawId: this.options.clawId,
    };
  }

  // ============================================================================
  // Protected methods (may be overridden by subclasses)
  // ============================================================================

  /**
   * Build the system prompt (may be overridden by subclasses to customize injection order).
   * Default behavior: AGENTS.md + MEMORY.md + skills + contract
   */
  protected async buildSystemPrompt(): Promise<string> {
    if (this.options.systemPromptBuilder) {
      return this.options.systemPromptBuilder({
        contextInjector: this.contextInjector,
        systemFs: this.systemFs,
        audit: this.auditWriter,
      });
    }
    return this.contextInjector.buildSystemPrompt();
  }

  // ============================================================================
  // Private helpers
  // ============================================================================

  /**
   * Resolve systemPrompt + identityContent for a turn run.
   * - If systemPromptBuilder is configured, use full prompt as identityContent (U3 (a) / phase 521 兼容).
   * - Else, use contextInjector.buildSystemPromptForRegime() to get full + identityContent 分层。
   */
  private async _resolveSystemPromptForRun(): Promise<{
    systemPrompt: string;
    identityContent: string;
  }> {
    if (this.options.systemPromptBuilder) {
      const systemPrompt = await this.buildSystemPrompt();
      return { systemPrompt, identityContent: systemPrompt };
    }
    const r = await this.contextInjector.buildSystemPromptForRegime();
    return { systemPrompt: r.full, identityContent: r.identityContent };
  }

  /** Resolve a content-addressed static prompt for an upcoming turn. */
  async getSystemPromptSnapshot(): Promise<import('./types.js').StaticPromptSnapshot> {
    const { systemPrompt } = await this._resolveSystemPromptForRun();
    return { content: systemPrompt, revision: sha256Hex(systemPrompt) };
  }

  /** Resolve the system prompt for an upcoming turn. */
  async getSystemPrompt(): Promise<string> {
    return (await this.getSystemPromptSnapshot()).content;
  }

  private getCanonicalToolManifest(): CanonicalToolManifest {
    if (this.canonicalManifest) return this.canonicalManifest;
    if (typeof this._toolRegistryImpl.getManifest === 'function') {
      try {
        const manifest = this._toolRegistryImpl.getManifest();
        if (manifest && typeof manifest.revision === 'string') {
          this.canonicalManifest = manifest;
          return manifest;
        }
      } catch {
        // silent: early session repair precedes Assembly freeze; use an uncached view.
      }
    }
    return createCanonicalToolManifest(this.toolRegistry.getAll());
  }

  /** Serialize the one canonical manifest, independent of caller profile. */
  getToolsForLLM(): ToolDefinition[] {
    return this.toolRegistry.formatForLLM(this.getCanonicalToolManifest());
  }

  /**
   * Phase 2476 Step H: persist only the missing members of an already selected
   * interrupted batch. No turn is opened and no provider/model path is entered.
   */
  async ensureInterruptedInputs(inputs: readonly Message[]): Promise<readonly InputEvidence[]> {
    return this._withDialogOperation(async () => {
      validateInterruptedInputs(inputs);
      if (inputs.length === 0) return [];
      if (!this.initialized) await this._initializeImpl();
      if (this.sessionManager.turnRecovery?.hasActiveTurn()) {
        throw new Error('Cannot ensure interrupted inputs while a dialog turn transaction is active');
      }

      const loaded = await this.sessionManager.load();
      if (loaded.source === 'io_error') {
        throw new Error(`Interrupted input session load failed: ${loaded.error}`);
      }
      const { session } = loaded;
      const plan = planInterruptedInputMerge(session.messages, inputs);
      const savedIds = new Set(plan.savedIds);
      if (savedIds.size > 0) {
        // Prompt/tool generation is needed only for a genuinely empty session.
        const systemPrompt = loaded.source === 'empty' ? await this.getSystemPrompt() : session.systemPrompt;
        const toolsForLLM = loaded.source === 'empty' ? this.getToolsForLLM() : session.toolsForLLM;
        if (this.sessionManager.turnRecovery?.hasActiveTurn()) {
          throw new Error('Cannot save interrupted inputs while a dialog turn transaction is active');
        }
        const saved = await this.sessionManager.save({
          systemPrompt,
          messages: plan.messages,
          toolsForLLM,
          ...(session.trace_id !== undefined ? { trace_id: session.trace_id } : {}),
        });
        applyBlockIdAssignments(plan.messages, saved.assignedBlockIds);
        const reread = await this.sessionManager.load();
        if (reread.source === 'io_error') {
          throw new Error(`Interrupted input reread failed after save: ${reread.error}`);
        }
        if (reread.source !== 'current') {
          throw new Error(`Interrupted input reread after save has unexpected source: ${reread.source}`);
        }
        assertInterruptedInputsPresent(reread.session.messages, inputs);
        this.auditWriter.write(
          INTERRUPTED_INPUT_AUDIT_EVENTS.SAVED,
          'main_snapshot_verified=true',
          `block_index_persisted=${saved.blockIndexPersisted}`,
          `saved_count=${savedIds.size}`,
        );
      }

      return inputs.map(input => ({
        id: input.inboxId!,
        state: savedIds.has(input.inboxId!) ? 'saved' : 'present',
      }));
    });
  }

  /**
   * Phase 2476 Step I: settle one interrupted input through this Runtime's live
   * reader. Unlike ackHandles, an acknowledgment failure is not swallowed: the
   * EventLoop must inspect Messaging and retry the same responsibility.
   */
  async ackInterruptedInput(handle: InboxHandle): Promise<void> {
    return this._trackLocalWork(
      'interrupted_input_ack',
      () => this.inboxReader.ack(handle),
      { allowWhenStopping: true },
    );
  }

  /** Load current session messages for turn construction. */
  async getMessages(): Promise<Message[]> {
    const loadResult = await this.sessionManager.load();
    if (loadResult.source === 'io_error') {
      throw new Error(`Session load failed: ${loadResult.error}`);
    }
    const { session } = loadResult;
    return session.messages;
  }

  /**
   * Phase 1153 Step C: read a stable, non-consuming view of pending inbox facts.
   * Controls (reload_llm_config) remain visible for application, but are excluded from
   * the request fingerprint until their configuration identity is actually applied.
   */
  /**
   * Phase 1826: 尚未处理的用户干预身份（用户来源消息 id 列表）。
   * EventLoop 只用不透明 id 向 owner 请求准入；正文仍在正常 drain 进入上下文。
   */
  async peekPendingInterventionFacts(): Promise<{ userIds: string[] }> {
    if (!this.inboxReader) {
      throw new Error('Runtime not initialized: inboxReader unavailable');
    }
    const view = await this.inboxReader.peekPending();
    const userIds = view.entries
      .filter(e => e.message.type === 'user_chat' || e.message.type === 'user_inbox_message')
      .filter(e => !e.message.to || e.message.to === this.options.clawId)
      .map(e => e.message.id);
    return { userIds };
  }

  /**
   * Phase 2476 Step G: 只读枚举尚未领取的保留控制 ID，供中断处置在普通 gate 前
   * 经 Messaging.byId 精确领取。peekPending 的读取/解析问题仍沿既有异常路径交付。
   */
  async peekPendingInterruptControlIds(): Promise<string[]> {
    if (!this.inboxReader) {
      throw new Error('Runtime not initialized: inboxReader unavailable');
    }
    const view = await this.inboxReader.peekPending();
    return view.entries
      .filter(e => e.message.type === USER_INTERRUPT_MESSAGE_TYPE)
      .map(e => e.message.id);
  }

  /** Phase 2056：只投影已应用配置、owner 已提交健康与 pending 用户身份。 */
  async peekLlmGateFacts(): Promise<{
    configurationRevision?: string;
    userMessageIds: string[];
    providerHealth: Array<{ providerId: string; epoch: number; healthKey: string }>;
  }> {
    const [{ userIds }, health] = await Promise.all([
      this.peekPendingInterventionFacts(),
      Promise.resolve(this.llm.getProviderHealthSnapshot?.()),
    ]);
    return {
      ...(this.appliedConfigRevision !== undefined ? { configurationRevision: this.appliedConfigRevision } : {}),
      userMessageIds: userIds,
      providerHealth: (health?.providers ?? []).map(provider => ({
        providerId: provider.providerId,
        epoch: health?.revision ?? 0,
        healthKey: provider.healthKey,
      })),
    };
  }

  /**
   * Phase 1826: 等待期间的 Runtime 控制入口。
   * 应用磁盘上的最新 LLM 配置并返回配置身份修订；不 claim/ack 消息（仍留在
   * pending，由正常 drain 消费一次），也不搬动普通消息。
   */
  async consumePendingControls(): Promise<{ consumed: number; configRevision?: string }> {
    return this._trackLocalWork(
      'consume_pending_controls',
      () => this._consumePendingControlsImpl(),
      { allowWhenStopping: false },
    );
  }

  private async _consumePendingControlsImpl(): Promise<{ consumed: number; configRevision?: string }> {
    if (!this.inboxReader) {
      throw new Error('Runtime not initialized: inboxReader unavailable');
    }
    const view = await this.inboxReader.peekPending();
    const controls = view.entries.filter(e => e.message.type === RELOAD_LLM_CONFIG_MESSAGE_TYPE);
    if (controls.length === 0) return { consumed: 0 };
    const revision = await this._applyConfigReload(controls.length);
    return {
      consumed: controls.length,
      ...(revision !== undefined ? { configRevision: revision } : {}),
    };
  }

  async peekPendingTurnFacts(): Promise<PendingTurnFacts> {
    if (!this.inboxReader) {
      throw new Error('Runtime not initialized: inboxReader unavailable');
    }
    const view = await this.inboxReader.peekPending();
    const controls = view.entries
      .filter(e => e.message.type === RELOAD_LLM_CONFIG_MESSAGE_TYPE
        || e.message.type === USER_INTERRUPT_MESSAGE_TYPE)
      .map(e => e.message);
    const addressed = view.entries
      .filter(e => e.message.type !== RELOAD_LLM_CONFIG_MESSAGE_TYPE
        && e.message.type !== USER_INTERRUPT_MESSAGE_TYPE)
      .filter(e => !e.message.to || e.message.to === this.options.clawId)
      .map(e => e.message);
    return { addressed, controls };
  }

  /**
   * Phase 1153 Step C: canonical SHA-256 fingerprint of the request that would be
   * sent to the LLM if drain/processing proceeded now. Any material change to
   * session, system prompt, tools, pending addressed messages, applied configuration,
   * provider, or trim policy changes the fingerprint. Raw reload controls are excluded:
   * only an actually applied revision may participate in gate release.
   */
  async computeTurnRequestFingerprint(): Promise<string> {
    const providerInfo = this.llm.getProviderInfo?.();
    const primary = runtimeProviderInput(this.options.llmConfig.primary);
    const primaryDescriptor = llmProviderCall.describeProviderInput(primary);
    const pending = await this.peekPendingTurnFacts();
    const budget = await this.prepareTrimBudget({ kind: 'preview' });
    const meter = budget.kind === 'available' ? budget.meter : undefined;
    const facts = {
      version: 2,
      sessionMessages: await this.getMessages(),
      systemPrompt: await this.getSystemPrompt(),
      tools: this.getToolsForLLM(),
      // pending reload 先经 consumePendingControls 应用；原始 control 不直接释放 gate。
      pending: { addressed: pending.addressed },
      configurationRevision: this.appliedConfigRevision ?? null,
      provider: {
        name: providerInfo?.name ?? primaryDescriptor.providerId,
        model: providerInfo?.model ?? primary.model,
        contextWindow: meter?.descriptor.contextWindow ?? null,
        contextWindowSource: meter?.descriptor.windowResolution?.source ?? null,
        contextWindowRevision: meter?.descriptor.windowResolution?.revision ?? null,
        explicitMaxTokens: primaryDescriptor.maxTokens ?? 0,
      },
      trimPolicy: {
        recentWindowMs: this.contextTrimPolicy.recentWindowMs,
        proactiveTriggerRatio: this.contextTrimPolicy.proactiveTriggerRatio,
        proactiveTargetRatio: this.contextTrimPolicy.proactiveTargetRatio,
        reactiveTargetRatio: this.contextTrimPolicy.reactiveTargetRatio,
        previewBytes: this.contextTrimPolicy.previewBytes,
      },
    };
    return sha256Hex(canonicalJson(facts));
  }

  /**
   * Public proactive context trim before a turn; returns the (possibly trimmed) messages.
   *
   * Phase 1218 Step D: this is a public mutation operation and must acquire the
   * dialog operation authority.
   */
  private async prepareTrimBudget(
    request: { kind: 'preview' } | { kind: 'failure'; error: unknown },
  ): Promise<{ kind: 'available'; meter: ModelInputMeter } | { kind: 'unavailable'; reason: string }> {
    if (typeof this.llm.prepareInputBudget !== 'function') return { kind: 'unavailable', reason: 'capability_missing' };
    try {
      const result = await this.llm.prepareInputBudget(request);
      return result.kind === 'available' ? result : { kind: 'unavailable', reason: result.reason };
    } catch {
      // silent: unavailable model capability is returned to the trim policy as typed state.
      return { kind: 'unavailable', reason: 'capability_failed' };
    }
  }

  private completeInputMeasurement(
    meter: ModelInputMeter | undefined,
    systemPrompt: string,
    toolsForLLM: ToolDefinition[],
  ): (messages: readonly Message[]) => InputMeasurement {
    return (messages) => meter
      ? meter.measure({
          messages: messages.map(message => ({ role: message.role, content: message.content })),
          system: systemPrompt,
          tools: toolsForLLM,
        })
      : { kind: 'unavailable', reason: 'input_meter_unavailable' };
  }

  async proactiveTrimIfNeeded(
    messages: Message[],
    systemPrompt: string,
    toolsForLLM: ToolDefinition[],
  ): Promise<Message[]> {
    return this._withDialogOperation(() =>
      this._proactiveTrimIfNeededImpl(messages, systemPrompt, toolsForLLM),
    );
  }

  /** Phase 1218 Step D: internal proactive trim implementation. */
  private async _proactiveTrimIfNeededImpl(
    messages: Message[],
    systemPrompt: string,
    toolsForLLM: ToolDefinition[],
  ): Promise<Message[]> {
    if (!this.contextTrimmingEnabled || !this.sessionManager) {
      return messages;
    }
    const budget = await this.prepareTrimBudget({ kind: 'preview' });
    if (budget.kind === 'unavailable') {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.TRIM_WINDOW_UNAVAILABLE,
        'kind=proactive',
        `reason=${budget.reason}`,
      );
      return messages;
    }
    const meter = budget.meter;
    const contextWindow = meter.descriptor.contextWindow;
    const measureComplete = this.completeInputMeasurement(meter, systemPrompt, toolsForLLM);
    // phase 1861 (CM-D2+D8)：缓存失效判据归 caller——TTL 比较与「非首次」在此计算注入。
    const now = Date.now();
    const trimResult = await maybeTrimProactive({
      messages,
      systemPrompt,
      toolsForLLM,
      contextWindow,
      now,
      cacheExpired:
        this.lastLLMCallAt !== 0 && now - this.lastLLMCallAt > CACHE_TTL_MS,
      policy: this.contextTrimPolicy,
      dialogStore: this.sessionManager,
      audit: this.auditWriter,
      measureComplete,
      measurementCapability: meter?.capability,
      measurementDescriptor: meter?.descriptor,
    });
    // 候选只有在裁前快照、archive、裁后 save 全部成功后才可交付给本轮 LLM。
    return trimResult?.archived ? trimResult.newMessages : messages;
  }

  /**
   * Reactive context trim for the current session; returns stable outcome for EventLoop routing.
   *
   * Phase 1218 Step A: this is an independent public mutation operation and must
   * acquire the dialog operation authority.
   */
  async reactiveTrim(error?: unknown): Promise<ReactiveTrimOutcome> {
    return this._withDialogOperation(() => this._reactiveTrimImpl(error));
  }

  /** Phase 1218 Step A: internal reactive trim implementation. */
  private async _reactiveTrimImpl(error?: unknown): Promise<ReactiveTrimOutcome> {
    if (!this.contextTrimmingEnabled || !this.sessionManager) {
      return {
        status: 'no_progress',
        before: 0,
        after: 0,
        reason: 'already_within_target',
        newMessages: [],
        archived: false,
      };
    }
    const loadResult = await this.sessionManager.load();
    if (loadResult.source === 'io_error') {
      throw new Error(`Session load failed: ${loadResult.error}`);
    }
    const { session } = loadResult;
    const tools = this.getToolsForLLM();
    const providerInfo = this.llm.getProviderInfo?.();
    const budget = await this.prepareTrimBudget(
      error === undefined ? { kind: 'preview' } : { kind: 'failure', error },
    );
    this.auditWriter.write(
      RUNTIME_AUDIT_EVENTS.REACTIVE_TRIM_TRIGGERED,
      `provider=${providerInfo?.name ?? 'unknown'}`,
      `trace_id=${String(this.execContext?.trace_id ?? '')}`,
    );
    if (budget.kind === 'unavailable') {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.TRIM_WINDOW_UNAVAILABLE,
        'kind=reactive',
        `reason=${budget.reason}`,
      );
      throw new ContextInputMeasurementError(`window_resolution_unavailable:${budget.reason}`);
    }
    const meter = budget.meter;
    const contextWindow = meter.descriptor.contextWindow;
    const measureComplete = this.completeInputMeasurement(meter, session.systemPrompt, tools);
    const measurement = measureComplete(session.messages);
    if (measurement.kind === 'unavailable') {
      throw new ContextInputMeasurementError(measurement.reason, meter.descriptor);
    }
    const triggerRatio = this.contextTrimPolicy.proactiveTriggerRatio;
    const triggerTokens = Math.floor(contextWindow * triggerRatio);
    if (measurement.tokens < triggerTokens) {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.REACTIVE_TRIM_NOT_APPLICABLE,
        'reason=primary_threshold_not_reached',
        `before=${measurement.tokens}`,
        `primary_window=${contextWindow}`,
        `trigger_ratio=${triggerRatio}`,
        `trigger_tokens=${triggerTokens}`,
      );
      return {
        status: 'not_applicable',
        reason: 'primary_threshold_not_reached',
        before: measurement.tokens,
        primaryWindow: contextWindow,
        triggerRatio,
        triggerTokens,
        newMessages: session.messages,
        archived: false,
      };
    }
    const outcome = await trimAndPersist({
      messages: session.messages,
      systemPrompt: session.systemPrompt,
      toolsForLLM: tools,
      contextWindow,
      recentWindowMs: this.contextTrimPolicy.recentWindowMs,
      previewBytes: this.contextTrimPolicy.previewBytes,
      dialogStore: this.sessionManager,
      audit: this.auditWriter,
      triggerKind: 'reactive_overflow',
      policy: buildReactiveTrimPolicy({
        contextWindow,
        explicitMaxTokens: meter.descriptor.explicitMaxTokens,
      }, {
        targetRatio: this.contextTrimPolicy.reactiveTargetRatio,
      }),
      measureComplete,
      measurementCapability: meter.capability,
      measurementDescriptor: meter.descriptor,
    });
    if (outcome.status === 'no_progress' || outcome.status === 'policy_conflict') {
      this.auditWriter.write(
        RUNTIME_AUDIT_EVENTS.REACTIVE_TRIM_EXHAUSTED,
        `provider=${providerInfo?.name ?? 'unknown'}`,
        `trace_id=${String(this.execContext?.trace_id ?? '')}`,
        `status=${outcome.status}`,
        `reason=${outcome.reason}`,
      );
    }
    return outcome;
  }

  getAuditWriter(): AuditLog {
    return this.auditWriter;
  }

  // ============================================================================
  // phase 521: regime switch coordination
  // ============================================================================

  private async _checkRegimeSwitch(newSystemPrompt: string, identityContent: string): Promise<void> {
    if (this.lastIdentityHash !== undefined && this.lastIdentityHash !== identityContent) {
      try {
        await this._performRegimeSwitch(newSystemPrompt);   // 仅 switch 语义
        this.lastIdentityHash = identityContent;            // 提交判定先落
      } catch (err) {
        // phase 573: 加 trace_id forensic field（_checkRegimeSwitch 由 turn 末调、trace_id 已设）
        auditError(this.auditWriter, DIALOG_AUDIT_EVENTS.REGIME_SWITCH_FAILED, err, `trace_id=${String(this.execContext?.trace_id ?? '')}`);
        // lastIdentityHash 不更新 → 下 turn 重试自愈（D7）
        return;
      }
      // post-commit 清理（phase 1443 语义保留）：gate state 随 dialog 上下文清除。
      // 时序理由：清理失败不得回溯提交判定，否则已提交切换会被重复执行。
      // 失败由 clearReadFileState 内部审计（READ_FILE_STATE_PERSIST_FAILED op=clear）。
      await clearReadFileState(this.execContext);
    } else {
      this.lastIdentityHash = identityContent;
    }
  }

  /**
   * phase 1406: regime switch 实质逻辑迁出 → `foundation/dialog-store/regime-switch.ts`
   *   `performRegimeSwitch(opts)` helper（dialog 资源重组归 DialogStore module）
   * Runtime 仅保留薄壳：装配 opts + 调 helper + commit `this.sessionManager`。
   *
   * 设计 align：M#2 业务语义归属（dialog 重组 = DialogStore 业务）+ M#3 资源唯一
   * 归属（dialog messages + archive + factory 全在 DialogStore 持）+ DP 中断可恢复
   * atomicity（phase 600/646 invariants 不破、audit 命名空间不变）。
   */
  private async _performRegimeSwitch(newSystemPrompt: string): Promise<void> {
    const regimeTools = this.getToolsForLLM();
    const result = await performRegimeSwitch({
      strategy: this.options.regimeSwitchStrategy ?? 'all',
      newSystemPrompt,
      currentStore: this.sessionManager,
      dialogStoreFactory: this.dialogStoreFactory,
      toolsForLLM: regimeTools,
      systemFs: this.systemFs,
      audit: this.auditWriter,
    });
    // commit 替换（caller responsibility per regime-switch.ts JSDoc）
    this.sessionManager = result.newStore;
  }

}

/**
 * phase 71: handleTurnInterrupt 从 error-response.ts 内联（error-response.ts 整删）。
 * 处理 turn 中断信号 (idle timeout / priority inbox / user interrupt) 或一般 error。
 */
export function handleTurnInterrupt(
  err: unknown,
  audit: AuditLog,
  callbacks?: RuntimeTurnCallbacks,
  traceId?: string,  // phase 571: forensic field、optional 兼容既有 test caller
): void {
  // phase 571: trace_id col fallback ''、test 不传时为空 col 保 forensic 形态一致
  const traceCol = `trace_id=${traceId ?? ''}`;
  if (isStepAbortError(err)) {
    // phase 1857 Step B (SE-D1): 中断信号按 reason.kind 数据判据分发，展示语义本地
    if (err.reason.kind === 'idle_timeout') {
      const msg = `Interrupted (idle timeout: ${Math.round(err.reason.ms / 1000)}s)`;
      callbacks?.onTurnInterrupted?.('idle_timeout', msg);
      audit.write(REACT_LOOP_AUDIT_EVENTS.TURN_INTERRUPTED, 'cause=idle_timeout', `idle_timeout_ms=${err.reason.ms}`, traceCol, ...abortEvidenceAuditCols(err));
    } else if (err.reason.kind === 'step_yield') {
      callbacks?.onTurnInterrupted?.('priority_inbox', 'Interrupted (priority inbox)');
      audit.write(REACT_LOOP_AUDIT_EVENTS.TURN_INTERRUPTED, 'cause=priority_inbox', traceCol, ...abortEvidenceAuditCols(err));
    } else {
      callbacks?.onTurnInterrupted?.('user_interrupt');
      audit.write(REACT_LOOP_AUDIT_EVENTS.TURN_INTERRUPTED, 'cause=user_interrupt', traceCol, ...abortEvidenceAuditCols(err));
    }
  } else {
    const errorMsg = formatErr(err);
    callbacks?.onTurnError?.(errorMsg);
    audit.write(REACT_LOOP_AUDIT_EVENTS.TURN_ERROR, `error=${errorMsg}`, traceCol);
  }
}
