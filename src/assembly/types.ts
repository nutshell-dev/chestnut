import type { AuditLog, ConfirmedAuditLog } from '../foundation/audit/index.js';
import type { Snapshot } from '../foundation/snapshot/index.js';
import type { StreamWriter } from '../foundation/stream/index.js';
import type { DaemonDir, ProcessManager, SpawnOptions } from '../foundation/process-manager/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import type { ClawId, ChestnutRoot } from '../foundation/claw-identity/index.js';
import type { ExecutorHeartbeatRead } from '../core/contract/index.js';
import type { Runtime } from '../core/runtime/index.js';
import type { AppliedLLMIdentityPublishOutcome } from '../core/runtime/index.js';
import type { Heartbeat } from '../core/heartbeat/index.js';
import type { EventLoopExecutionRecoveryDeps, EventLoopTurnStateSink, EventLoop, InterruptTargets } from '../core/event-loop/index.js';
import type { ClawGlobalConfig, ClawConfig } from './config/compose-config.js';
import type { createSkillSystem as defaultCreateSkillSystem } from '../foundation/skill-system/index.js';
import type { createSkillVersions as defaultCreateSkillVersions } from '../core/evolution-system/index.js';
import type { InboxMessageTypeDeclaration } from '../foundation/messaging/index.js';
import type { AuditFileRoutingContribution } from '../foundation/audit/index.js';
import type { llmProviderCall } from '../foundation/llm-provider/index.js';

export type Identity = 'motion' | 'claw';

export interface AssembleOverrides {
  createSkillSystem?: typeof defaultCreateSkillSystem;
  /** Phase 1919 Step B：dispatch 版本服务工厂（测试注入 mock，避免真实嵌套 Git） */
  createSkillVersions?: typeof defaultCreateSkillVersions;
  /** Phase 2476 Step M: real-process tests replace only the offline provider boundary. */
  providerFactory?: llmProviderCall.ProviderFactory;
  /** Phase 2476 Step M: observe/decorate real filesystem operations without replacing owners. */
  fsFactory?: (baseDir: string) => FileSystem;
}

/**
 * phase 1243 Step B: production contributions passed into Assembly by the external lifecycle caller.
 * These are static declarations, not test overrides; they must not be mixed with AssembleDeps.
 */
export interface AssemblyContributions {
  readonly auditFileRouting?: readonly AuditFileRoutingContribution[];
  readonly inboxMessageTypes?: readonly InboxMessageTypeDeclaration[];
}

interface AssembleConfigBase {
  readonly clawId: string;
  readonly clawDir: string;
  readonly globalConfig: ClawGlobalConfig;
  /** Phase 1204 Step C: parent 传入的 spawn generation identity（env CHESTNUT_PROCESS_GENERATION）。 */
  readonly processGenerationId?: string;
  /** Phase 2135 Step B：Daemon 创建的 turn-state store；Assembly 仅透传给 EventLoop。 */
  readonly turnState?: EventLoopTurnStateSink;
  /**
   * Phase 2476 Step K: daemon-owned factory, invoked once with the runtime audit
   * instance while Assembly constructs EventLoop. Tests may explicitly omit it.
   */
  readonly createInterruptTargets?: (audit: AuditLog) => InterruptTargets;
  /**
   * Phase 1945 Step C：热重载成功后发布「已应用」LLM 身份的工厂（motion daemon 注入；
   * claw 缺省 = 无发布语义）。Daemon own 事实 schema 与发布时机语义；Assembly 只负责
   * 把 PM/daemonDir 绑定进去（不 import daemon 模块，避免 daemon → assembly → daemon cycle）。
   */
  readonly createAppliedLLMIdentityPublisher?: (
    pm: ProcessManager,
    daemonDir: DaemonDir,
  ) => (identity: string) => Promise<AppliedLLMIdentityPublishOutcome>;
  /**
   * Phase 1974 Step B：executor daemon 监督所需的 daemon 协议 capability（motion-only）。
   * Daemon own spawn 规格（entry/argv/env/cwd/log 协议）与心跳事实协议；Assembly
   * 只负责绑定 PM/clawDir/ClawTopology（不 import daemon 模块——phase 1243 Step F
   * Assembly→Daemon 依赖方向 ratchet）。缺省时 executor-supervisor cron job 不注册
   * （同 createAppliedLLMIdentityPublisher 可选注入先例）。
   */
  readonly executorDaemonProtocol?: ExecutorDaemonProtocol;
}

/** Phase 1974 Step B：daemon 协议 capability（实现归 Daemon owner，类型归 Assembly 输入面）。 */
export interface ExecutorDaemonProtocol {
  /** daemon spawn 规格构造（= createDaemonSpawnOptions 语义本体）。 */
  readonly createSpawnOptions: (input: {
    clawId: ClawId;
    agentDir: string;
    chestnutRoot: ChestnutRoot;
  }) => SpawnOptions;
  /** 读 daemon 心跳并保留 ts/pid/generation/start_time；legacy/corrupt 均收窄为 unknown。 */
  readonly readHeartbeat: (agentDirFs: FileSystem) => ExecutorHeartbeatRead;
}

/**
 * phase 1872 Step B: 判别联合表达分支契约（此前 clawConfig 可空 + assemble 内
 * 运行时 throw 拦截）：
 * - identity='motion'：无 clawConfig（`never` 兜住结构性赋值绕过）；
 * - identity='claw'：clawConfig 必填。
 * 非法装配输入编译期拒绝，运行时检查退役。
 */
export type AssembleConfig =
  | (AssembleConfigBase & { readonly identity: 'motion'; readonly clawConfig?: never })
  | (AssembleConfigBase & { readonly identity: 'claw'; readonly clawConfig: ClawConfig });

export type AssemblyWorkState = 'active' | 'quiesced' | 'unknown';

export interface AssemblyWorkFailure {
  readonly stage: string;
  readonly error: string;
  readonly workRef?: string;
}

/** A structural projection of one owner's public stop observation. */
export interface AssemblyOwnerWorkObservation {
  readonly owner: string;
  readonly phase: string;
  readonly observedAt: string;
  readonly work: AssemblyWorkState;
  readonly pending: readonly string[];
  readonly failures: readonly AssemblyWorkFailure[];
  readonly recoveryRefs: readonly string[];
}

export interface AssemblyResourceObservation {
  readonly resource: string;
  readonly state: 'held' | 'closed' | 'failed' | 'not_created';
  readonly error?: string;
}

/** Non-I/O snapshot and true work-completion observation for one assembly session. */
export interface AssemblyStopObservation {
  readonly observedAt: string;
  readonly work: AssemblyWorkState;
  readonly pending: readonly string[];
  readonly owners: readonly AssemblyOwnerWorkObservation[];
  readonly resources: readonly AssemblyResourceObservation[];
  readonly failures: readonly AssemblyWorkFailure[];
}

export interface AssemblyStopHandle {
  snapshot(): AssemblyStopObservation;
  readonly completion: Promise<AssemblyStopObservation>;
}

export interface AssemblyDisposeOutcome extends AssemblyStopObservation {
  readonly kind: 'complete' | 'partial_failure' | 'blocked';
}

export interface Instances {
  readonly runtime: Runtime;
  /** phase 1873 Step C: 装配期交付的 EventLoop（daemon 只驱动；构造/初始化归装配）。 */
  readonly eventLoop: EventLoop;
  readonly streamWriter: StreamWriter;
  readonly snapshot: Snapshot;
  readonly processManager: ProcessManager;
  readonly auditWriter: ConfirmedAuditLog;
  readonly heartbeat?: Heartbeat;     // motion + heartbeat_interval_ms > 0
  /** Phase 1396 Step E: EventLoop 执行停滞恢复的 probe/sink（daemon 传给 EventLoop）。 */
  readonly executionRecovery?: EventLoopExecutionRecoveryDeps;
  /** Start stopping every private owner without releasing the shared LLM/Stream. */
  readonly requestDispose: (cause: string) => AssemblyStopHandle;
  /** Join the same session and perform its final resource release exactly once. */
  readonly dispose: (cause: string) => Promise<AssemblyDisposeOutcome>;
}
