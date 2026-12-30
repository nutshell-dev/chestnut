/**
 * @module L6.Assembly.RuntimeAssembly
 * @layer L6 装配层
 *
 * assemble() SRP 子工厂：Snapshot + StreamWriter + Runtime 构造与装配。
 * phase 34 Step C：从 assemble() 抽出步骤 12-15（Snapshot → StreamWriter → Runtime → shadowTool）。
 */

// resolveChestnutRoot and CLAWS_DIR removed: phase 263
import path from 'path';
import { formatErr } from '../foundation/node-utils/index.js';
import { createSnapshot } from '../foundation/snapshot/index.js';
// phase 693 Step C: SNAPSHOT_IGNORE_PATTERNS 归 Assembly 装配组装、走 sibling-direct (合法 assembly 自家)
import { SNAPSHOT_IGNORE_PATTERNS } from './config/snapshot-patterns.js';
import type { Snapshot } from '../foundation/snapshot/index.js';
import type { StreamWriter } from '../foundation/stream/index.js';
import { type Runtime, type RuntimeDependencies, type GuidanceEnvelope } from '../core/runtime/index.js';
import { createRuntime } from '../core/runtime/index.js';
import type { CoreInfraOutput } from './core-infrastructure.js';
import type { BusinessSysOutput } from './business-systems.js';
import { ASSEMBLY_AUDIT_EVENTS } from './audit-events.js';
// phase 320: LLM hot-reload — reloader 每次调时重读磁盘
import { ensureClawPrimaryEntryId, loadClawConfig } from './config/config-load.js';
import {
  createLLMApplicationStore,
  createLLMConfiguration,
  createAuthenticationCapability,
  snapshotLLMDurableConfig,
} from '../core/llm-configuration/index.js';
import {
  assembleConfigApplication,
  type AssembledConfigApplicationPort,
} from './llm-orchestrator-config.js';
import { resolveClawConfigPath, resolveChestnutRoot, makeClawId } from '../foundation/claw-identity/index.js';
import { TASKS_SYNC_EXEC_DIR } from '../foundation/command-tool/index.js';
import { TASKS_SYNC_WRITE_DIR } from '../foundation/file-tool/index.js';
import {
  createShadowTool,
  migrateShadowTaskInputs,
  SHADOW_DEFAULT_TIMEOUT_MS,
} from '../core/shadow-system/index.js';
import {
  createInternalSystemMotionAccess,
  MOTION_CLAW_ID,
  resolveClawDaemonDir,
} from '../core/claw-topology/index.js';
import type { AssembleConfig } from './types.js';
import { createExecWithHandle, EXEC_TOOL_NAME, EXEC_ASYNC_MIGRATION } from '../foundation/command-tool/index.js';
import { createToolExecutor } from '../foundation/tools/index.js';
import { ASYNC_EXEC_SOFT_TIMEOUT_MS } from '../core/async-task-system/index.js';
import { createAntiSelfKillGuard } from './anti-self-kill.js';
import type { AssemblyRollback } from './rollback.js';
import { AssemblyConstructionError } from './construction-failure.js';
// Phase 1396 Step E: EventLoop 执行停滞恢复的 probe/sink 组装（事实源 + Step D narrow sink）
import { listActiveContracts, getActiveContractTimestamp, makeContractId, readContractTerminalFact } from '../core/contract/index.js';
import { EventLoop, readStreamExecutionActivityMs, readStreamToolCallActivityMs } from '../core/event-loop/index.js';
import type { EventLoopExecutionRecoveryDeps } from '../core/event-loop/index.js';
// phase 1873 Step C: 装配期构造 EventLoop 的 inbox 路径推导（daemon 侧迁入）

interface RuntimeAssemblyInput {
  core: CoreInfraOutput;
  business: BusinessSysOutput;
  config: AssembleConfig;
  rollback: AssemblyRollback;
}

interface RuntimeAssemblyOutput {
  snapshot: Snapshot;
  streamWriter: StreamWriter;
  runtime: Runtime;
  executionRecovery: EventLoopExecutionRecoveryDeps;
  /** phase 1873 Step C: 装配期构造并初始化的 EventLoop（完整模块图交付；daemon 只驱动）。 */
  eventLoop: EventLoop;
}

export async function createRuntimeAssembly(
  input: RuntimeAssemblyInput,
): Promise<RuntimeAssemblyOutput> {
  const { core, business, config, rollback } = input;
  const { clawDir, identity, clawId } = config;
  const isMotion = identity === 'motion';
  const {
    systemFs, auditWriter, llm: llmOwner, llmApplication: initialLLMApplication,
    maxSteps, toolProfile, idleTimeoutMs, toolTimeoutMs,
    skillRegistry, contractManager, fsFactory, streamWriter, agentAccess,
  } = core;
  const {
    taskSystem, subagentRunner, permissionChecker, sessionManager, makeDialogStore,
    inboxReader, formatterRegistry, guidanceRegistry,
  } = business;

  try {
  // --- Snapshot（phase155B 已搬，但需保证在 Runtime 之前） ---
  // phase 1445 Step D（裁定②）：init 内化进 createSnapshot 工厂；init 失败由工厂抛错
  // （message 含 `Snapshot.init failed` 标记），并入本 catch（phase=construct、reason 含 init 字样）。
  let snapshot: Snapshot;
  try {
    snapshot = await createSnapshot(clawDir, systemFs, auditWriter, SNAPSHOT_IGNORE_PATTERNS, [
      path.join(clawDir, TASKS_SYNC_EXEC_DIR),
      path.join(clawDir, TASKS_SYNC_WRITE_DIR),
    ]);
  } catch (e) {
    auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=snapshot`, `phase=construct`, `reason=${formatErr(e)}`);
    throw new Error(`Assembly: Snapshot construct failed: ${formatErr(e)}`, { cause: e });
  }

  const recoveryResult = await snapshot.commit('recovery-snapshot');
  if (!recoveryResult.ok) {
    auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=snapshot`, `phase=recovery-commit`, `reason=${recoveryResult.error.kind}`);
  }

  // StreamWriter 已由 CoreInfrastructure 在创建任何 event sink 前打开；
  // runtime assembly 只消费同一实例，不重复建立 session boundary。

  // === RuntimeDependencies 分组构造（assembly-auditor §六.5 follow-up / 可读性） ===
  const messagingDeps = {
    inboxReader,
  };

  // One canonical descriptor registry, with a parent-only exec handler binding.
  // Subagents keep the base sync handler; neither path formats a separate manifest.
  const baseRegistry = business.baseToolRegistry;
  const handlerOverrides = new Map<string, import('../foundation/tools/index.js').Tool>();
  const bind = (tool: import('../foundation/tools/index.js').Tool) => handlerOverrides.get(tool.name) ?? tool;
  const mainRegistry: import('../foundation/tools/index.js').ToolRegistry = {
    register: (tool) => baseRegistry.register(tool),
    replace: (tool) => baseRegistry.replace(tool),
    unregister: (name) => baseRegistry.unregister(name),
    freeze: () => baseRegistry.freeze(),
    getManifest: () => baseRegistry.getManifest(),
    get: (name) => {
      const tool = baseRegistry.get(name);
      return tool ? bind(tool) : undefined;
    },
    has: (name) => baseRegistry.has(name),
    getAll: () => baseRegistry.getAll().map(bind),
    getForProfile: (profile) => baseRegistry.getForProfile(profile).map(bind),
    formatForLLM: (tools) => baseRegistry.formatForLLM(tools),
  };

  if (typeof taskSystem.createAsyncExecWrapper === 'function') {
    const execWithHandle = createExecWithHandle(isMotion ? createAntiSelfKillGuard() : undefined);
    const asyncExecTool = taskSystem.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: ASYNC_EXEC_SOFT_TIMEOUT_MS,
      migrationPolicy: EXEC_ASYNC_MIGRATION,
    });
    if (asyncExecTool.name !== EXEC_TOOL_NAME) {
      throw new Error('Assembly: async exec handler changed the canonical tool name.');
    }
    handlerOverrides.set(EXEC_TOOL_NAME, asyncExecTool);
  }
  const mainToolExecutor = createToolExecutor(mainRegistry, toolTimeoutMs);

  const toolingDeps = {
    toolRegistry: mainRegistry,
    toolExecutor: mainToolExecutor,
    skillRegistry,
    formatterRegistry,
    // phase 27 Step D P5: guidance compose callback hook（motion-only / claw 装配 undefined）
    // phase 1256 Step B: envelope 原样透传 registry（Step A 中间解包已删）
    guidanceCompose: guidanceRegistry
      ? (input: GuidanceEnvelope) => guidanceRegistry.compose(input) ?? null
      : undefined,
  };

  const lifecycleDeps = {
    snapshot,
    sessionManager,
  };

  const dependencies: RuntimeDependencies = {
    fsFactory,
    systemFs,
    auditWriter,
    confirmedAuditWriter: auditWriter,
    access: agentAccess,
    // 前台、子代理与 Contract 均直接持有同一真实 owner；恢复内化于 call/stream。
    llm: llmOwner,
    llmOrchestrator: llmOwner,
    contractManager,
    // Phase 2151 B4: cancellation consumption/stop evidence is a separate narrow
    // Runtime capability; the three-operation lifecycle interface stays unchanged.
    cancellationStop: contractManager,
    taskSystem,
    // Fixed Runtime → Shadow preparation → ATS narrow store dependency.
    prepareTaskExecutionInputs: () => migrateShadowTaskInputs(taskSystem),
    permissionChecker,  // NEW phase 1273 / 复用 line 287 既有构造
    // phase 521: regime switch coordination / Assembly own factory / closure capture 5 const
    dialogStoreFactory: makeDialogStore,
    // Phase 773: plain sync exec registry for subagent spawn paths.
    baseToolRegistry: business.baseToolRegistry,
    // phase 1869 (Step G): 消费适用性判定只读能力（1846 终态事实查询，目录为权威；
    // 只读 stat、无缓存）。注入绑定注入面，Runtime 侧 fail-open 语义见其契约注释。
    contractTerminalFact: (contractId) => readContractTerminalFact(systemFs, makeContractId(contractId)),
    ...messagingDeps,
    ...toolingDeps,
    ...lifecycleDeps,
  };

  // Initial and every reload use complete durable snapshots and the same private-brand mapper.
  // This loader deliberately captures no startup global/claw document.
  const llmConfiguration = createLLMConfiguration({ fsFactory, chestnutRoot: resolveChestnutRoot(clawDir, isMotion), env: process.env });
  const configApplication: AssembledConfigApplicationPort = {
    initial: initialLLMApplication,
    load: async () => {
      // The async owner boundary runs before L2 prepares any replacement handles.
      await llmConfiguration.ensureEntryIds();
      const fresh = llmConfiguration.loadSnapshot();
      const chestnutRoot = resolveChestnutRoot(clawDir, isMotion);
      let freshClawCfg = isMotion
        ? undefined
        : loadClawConfig({ fsFactory, chestnutRoot, env: process.env }, resolveClawConfigPath(chestnutRoot, clawId));
      if (freshClawCfg?.llm?.primary !== undefined) {
        await ensureClawPrimaryEntryId({ fsFactory }, resolveClawConfigPath(chestnutRoot, clawId));
        freshClawCfg = loadClawConfig({ fsFactory, chestnutRoot, env: process.env }, resolveClawConfigPath(chestnutRoot, clawId));
      }
      const snapshot = snapshotLLMDurableConfig(fresh, freshClawCfg, {
        clawId,
        credentials: createAuthenticationCapability({ fsFactory, chestnutRoot, env: process.env }),
      });
      return assembleConfigApplication(snapshot, {
        providerFactory: initialLLMApplication.config.providerFactory,
        events: initialLLMApplication.config.events,
        lifecycle: initialLLMApplication.config.lifecycle,
      });
    },
    // The production reload closure captures only the owner returned by the durable factory.
    reload: config => llmOwner.reloadConfig(config),
  };

  // Phase 1945 Step C：热重载成功后发布「已应用」LLM 身份。daemonDir 推导与
  // daemon.ts 同一式（resolveClawDaemonDir(chestnutRoot, makeClawId(clawId))）——写错目录即写错事实。
  // 身份从 reloader 返回的同一 resolved object 派生（无 TOCTOU、无第二套投影）。
  const appliedLLMIdentityPublisher = config.createAppliedLLMIdentityPublisher?.(
    core.processManager,
    resolveClawDaemonDir(resolveChestnutRoot(clawDir, isMotion), 
      makeClawId(clawId),
      createInternalSystemMotionAccess('configure'),
      'configure',
    ),
  );

  const llmApplicationStore = createLLMApplicationStore({ fsFactory, chestnutRoot: resolveChestnutRoot(clawDir, isMotion) });
  const configApplicationStore = {
    read: (targetClawId: string) => {
      const fact = llmApplicationStore.read(targetClawId);
      return fact === undefined ? undefined : {
        processId: fact.process_id,
        revision: fact.revision,
        identity: fact.identity,
        outcome: fact.outcome,
        publishPending: fact.publish_pending,
      };
    },
    record: (input: {
      clawId: string;
      processId: number;
      revision: string;
      identity: string;
      outcome: 'applied' | 'failed';
      publishPending: boolean;
      error?: unknown;
    }) => llmApplicationStore.record({
      clawId: input.clawId,
      processId: input.processId,
      revision: input.revision,
      identity: input.identity,
      outcome: input.outcome,
      publishPending: input.publishPending,
      ...(input.error !== undefined ? { error: input.error } : {}),
    }),
  };

  // --- Runtime 构造（deps 注入） ---
  let runtime: Runtime;
  try {
    runtime = createRuntime({
      identity: isMotion ? 'motion' : 'claw',
      clawId: isMotion ? MOTION_CLAW_ID : clawId,
      clawDir,
      configApplication,
      maxSteps,
      toolProfile,
      idleTimeoutMs,
      configApplicationStore,
      ...(appliedLLMIdentityPublisher !== undefined ? { appliedLLMIdentityPublisher } : {}),
      dependencies,
      contextTrimmingEnabled: true,
    });
  } catch (e) {
    auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=runtime`, `phase=construct`, `reason=${formatErr(e)}`);
    throw new Error(`Assembly: Runtime construct failed: ${formatErr(e)}`, { cause: e });
  }

  // Runtime now exclusively owns ATS/Contract/LLM stop and final LLM release.
  rollback.register('runtime', {
    created: true,
    requestWorkStop: () => runtime.requestStop(),
    release: {
      kind: 'close',
      resource: 'llm',
      close: async () => {
        const outcome = await runtime.stop();
        return { resource: { ...outcome.llm }, failures: outcome.failures };
      },
    },
    dependsOn: ['cron_runner', 'gateway', 'contract_bridge'],
  });
  rollback.handoff('task_system', 'runtime');
  rollback.handoff('contract_manager', 'runtime');
  rollback.handoff('llm', 'runtime');

  // shadow tool — 依赖 Runtime.getCallerSnapshot（L4 turn state 快照）
  // 必须在 runtime 创建后注册，不能提前（runtime 尚未存在）
  mainRegistry.register(createShadowTool({
    getTurnSnapshot: () => runtime.getCallerSnapshot(),
    taskSystem,
    subagentRunner,
    subagentMaxSteps: maxSteps,
    // phase 1865 (SH-D7)：默认执行策略由装配方注入（值来源 constants）
    defaultTimeoutMs: SHADOW_DEFAULT_TIMEOUT_MS,
  }));

  // Phase 1396 Step E: EventLoop 执行停滞恢复的 Assembly DI。
  // Phase 1840: 提醒链失败出口退役（不再适配 ContractSystem.failActiveForExecutor）；
  // probe 只读持久事实（stream LLM output / contract 创建时间 merge），EventLoop
  // 不直接持有 ContractSystem、不做 rename/cancel。
  const executionRecovery: EventLoopExecutionRecoveryDeps = {
    probeActivity: async () => {
      const active = listActiveContracts(systemFs, '.');
      // Phase 1841: active[0] 只选择本次观察对象（单个 claw 的提醒对象）；
      // 不授予清理其他记录的权利——未列出的契约不等于终态。
      const activeContractId = active[0]?.contractId;
      const streamMs = await readStreamExecutionActivityMs(systemFs, auditWriter);
      // Phase 1989：行动信号与超时基线分离——tool_call 时间独立读取注入。
      const toolCallMs = await readStreamToolCallActivityMs(systemFs, auditWriter);
      const createdMs = getActiveContractTimestamp(systemFs, '.', auditWriter);
      const lastActivityAt = streamMs !== null && createdMs !== null
        ? Math.max(streamMs, createdMs)
        : (streamMs ?? createdMs);
      return { activeContractId, lastActivityAt, lastToolCallAt: toolCallMs };
    },
    // phase 1863 (AT-D13)：语义 = 本进程是否有执行句柄（in-process 视图；磁盘 SoT 见 listRunning）。
    // phase 1869 (Step E 核证登记)：queued（磁盘 pending）**显式排除**——它是 dispatcher
    // 领取前的预派发态，唯一推进者 = startDispatch 调度循环（其启动失败则 Runtime.init
    // 抛错、EventLoop 不运行）；循环侧无法区分「瞬时排队」与「停滞」（watcher 漏事件 /
    // movePendingToRunning 失败重试），排除后停滞场景提醒照常触发；饱和排队必伴随
    // in-process>0（已被本事实覆盖）。磁盘 running 含崩溃残留（归 task-recovery），
    // 不作在途判据。核证用例：tests/core/async-task-system/queue-wait-facts.test.ts。
    isAsyncTaskInFlight: async () => taskSystem.getInProcessRunningCount() > 0,
    inspectLlmRecoverySchedule: () => llmOwner.inspectRecoverySchedule(),
  };

  // --- phase 1873 Step C: EventLoop 构造/初始化归装配 ---
  // 原 daemon 直接 new EventLoop + initialize（装配根边界破裂、失败不入统一 rollback）；
  // 迁移后 daemon 只驱动 instances.eventLoop。EventLoop 无可 teardown 资源
  // （abort 仅对运行中循环有意义、装配期未运行）——无需 rollback 登记。
  const eventLoop = new EventLoop({
    runtime,
    fsFactory,
    agentDir: clawDir,
    clawId,
    audit: auditWriter,
    inbox: { clawRoot: clawDir },
    streamWriter,
    turnState: config.turnState,
    ...(config.createInterruptTargets !== undefined
      ? { interruptTargets: config.createInterruptTargets(auditWriter) }
      : {}),
    executionRecovery,
  });
  // 初始化须在「驱动前」完成；装配序整体先于 daemon 驱动（风险项照应）。
  await eventLoop.initialize();

  return { snapshot, streamWriter, runtime, executionRecovery, eventLoop };
  } catch (e) {
    throw new AssemblyConstructionError(e, rollback.run());
  }
}
