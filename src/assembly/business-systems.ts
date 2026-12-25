import path from 'path';
import { formatErr } from '../foundation/node-utils/index.js';
import { resolveChestnutRoot } from '../foundation/claw-identity/index.js';
import { DISPATCH_SKILLS_SUBDIR } from '../core/evolution-system/index.js';
import { CLAWSPACE_DIR, TASKS_SYNC_DIR } from '../foundation/claw-identity/index.js';
import { getRelativeClawDir, makeClawId } from '../foundation/claw-identity/index.js';

import { createClawPermissionChecker } from '../core/permissions/index.js';
import {
  createDefaultSubagentExecutionRunner,
  prepareLegacySubagentInput,
  prepareSubagentInput,
  type PreparedSubagentInput,
  type SubagentExecutionRunner,
  type SubagentInputDeclaration,
} from '../core/subagent/index.js';
import { createSpawnTool } from '../core/spawn-system/index.js';
import { createInboxWriter } from '../foundation/messaging/index.js';
import type { InboxWriter } from '../foundation/messaging/index.js';
import { createAsyncTaskSystem } from '../core/async-task-system/index.js';
import { TASK_AUDIT_EVENTS } from '../core/async-task-system/index.js';
import type { TaskExecutionPort } from '../core/async-task-system/index.js';
import { PersistentShortIdIndex, type AsyncTaskSystem } from '../core/async-task-system/index.js';
// phase 1872 Step D: task 事实读取经 owner 窄查询（Assembly 不再直读 ATS 目录/schema）。
import { loadSubAgentTask } from '../core/async-task-system/index.js';
import {
  createSummonContractExtractPostProcessor,
  SUMMON_CONTRACT_EXTRACT_POSTPROCESSOR_NAME,
  createSummonVerifyPolicy,
  createSummonCreationClaimStore,
  SummonTool,
} from '../core/summon-system/index.js';
import type { SummonContractQuery } from '../core/summon-system/index.js';
import { createDispatchSkillTool, createEvolutionSystem } from '../core/evolution-system/index.js';
import type { EvolutionSystem, MotionReviewContext } from '../core/evolution-system/index.js';
import { hasActiveContract, makeContractId } from '../core/contract/index.js';

import { createDoneTool } from '../core/subagent/index.js';
import { memorySearchTool } from '../core/memory/index.js';
import { createStatusTool } from '../core/status-service/index.js';
import { composeStatusMotionGuidance } from './motion-guidance-composer.js';
import { createSkillTool } from '../foundation/skill-system/index.js';
import {
  createSkillVersions as defaultCreateSkillVersions,
  type SkillVersions,
} from '../core/evolution-system/index.js';
import { CLAWS_DIR } from '../foundation/claw-identity/index.js';
import { createSendTool } from '../foundation/messaging/index.js';
import { formatClawStatusHint } from '../cli-protocol/index.js';
import {
  createInternalSystemMotionAccess,
  createNotifyClawTool,
  CLAW_TOPOLOGY_INBOX_MESSAGE_TYPES,
  MOTION_CLAW_ID,
  resolveClawDaemonDir,
} from '../core/claw-topology/index.js';
import {
  createCanonicalToolManifest,
  createToolExecutor,
} from '../foundation/tools/index.js';
import type { IToolExecutor } from '../foundation/tools/index.js';
import { createDialogStore, DIALOG_DIR, CURRENT_DIALOG_FILE } from '../foundation/dialog-store/index.js';
import type { DialogStore } from '../foundation/dialog-store/index.js';
import { createInboxReader } from '../foundation/messaging/index.js';
import type { InboxReader } from '../foundation/messaging/index.js';
import {
  createInboxMessageTypeRegistry,
  registerInboxMessageTypes,
  MESSAGING_INBOX_MESSAGE_TYPES,
} from '../foundation/messaging/index.js';
import { GATEWAY_INBOX_MESSAGE_TYPES } from '../core/gateway/index.js';
import { WATCHDOG_INBOX_MESSAGE_TYPES } from '../watchdog/index.js';
import { createHeartbeatInboxFormatter } from '../core/heartbeat/index.js';
import { CONTRACT_INBOX_MESSAGE_TYPES } from '../core/contract/index.js';
import { ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES } from '../core/async-task-system/index.js';
import { MEMORY_INBOX_MESSAGE_TYPES } from '../core/memory/index.js';
import { EVENTLOOP_INBOX_MESSAGE_TYPES } from '../core/event-loop/index.js';
import type { AssemblyContributions } from './types.js';
import { createMotionGuidanceRegistry, registerAllMotionGuidance } from './guidance/index.js';
import type { MotionGuidanceRegistry } from './guidance/index.js';
import type { GuidanceCompose } from '../core/runtime/index.js';
import type { InboxMessageTypeRegistry } from '../foundation/messaging/index.js';
import { createContractSystem, queryContractExistence } from '../core/contract/index.js';
import { createSystemAudit } from '../foundation/audit/index.js';
import { makeClawNotifyTargetResolver } from '../core/claw-topology/index.js';
import { createClawNotifier } from '../foundation/messaging/index.js';
import { ASSEMBLY_AUDIT_EVENTS } from './audit-events.js';
import type { CoreInfraOutput } from './core-infrastructure.js';
import type { ToolRegistry } from '../foundation/tools/index.js';
import { createContractCancellationDelivery } from './contract-cancellation-delivery.js';
import type { AssemblyRollback } from './rollback.js';
import { AssemblyConstructionError } from './construction-failure.js';
import { describeAgentExecutionAccess, rootPermissionOptions } from './agent-access.js';

interface BusinessSysInput {
  core: CoreInfraOutput;
  /** phase 1243 Step B: external production contributions（inbox message type declarations 等） */
  contributions?: AssemblyContributions;
  /** Phase 1919 Step B：dispatch 版本服务工厂覆盖（测试注入；生产缺省真实工厂） */
  createSkillVersions?: typeof defaultCreateSkillVersions;
  /** The single construction-time resource table shared by the whole assembly. */
  rollback: AssemblyRollback;
}

export interface BusinessSysOutput {
  taskSystem: AsyncTaskSystem;
  evolutionSystem?: EvolutionSystem;
  permissionChecker: ReturnType<typeof createClawPermissionChecker>;
  selfClawRoot: string;
  selfInbox: InboxWriter;
  toolExecutor: IToolExecutor;
  /** Phase 773: shared base registry with plain sync exec (used by subagents). */
  baseToolRegistry: ToolRegistry;
  /** The same real owner serves ATS and both synchronous tool consumers. */
  subagentRunner: SubagentExecutionRunner;
  /** Fixed SubAgent mechanism with Assembly-bound canonical tools; no business defaults. */
  prepareSubagentInput: (
    declaration: Omit<SubagentInputDeclaration, 'tools' | 'inheritedAccess' | 'parentActorId'>,
  ) => PreparedSubagentInput;
  sessionManager: DialogStore;
  makeDialogStore: () => DialogStore;
  inboxReader: InboxReader;
  formatterRegistry: InboxMessageTypeRegistry;
  guidanceRegistry?: MotionGuidanceRegistry;
  /** phase 1256 Step A: 引用 Runtime callback port 单一 type-only export（禁双源手写签名） */
  guidanceCompose: GuidanceCompose;
  /** phase 821: 供 motion-addons 桥接 worker claw 契约完成 → evolution retro */
  motionReviewContext?: MotionReviewContext;
}

/**
 * @module L6.Assembly.BusinessSystems
 * @layer L6 装配层
 * @consumers L6.Assembly.assemble
 *
 * Assemble 子工厂 — 步骤 9-11：AsyncTaskSystem → EvolutionSystem → DialogStore / InboxReader / FormatterRegistry / GuidanceRegistry。
 *
 * 抽出动机：assemble() M#1/SRP 治理（assembly-auditor §六.1 follow-up）。
 */
export async function createBusinessSystems(input: BusinessSysInput): Promise<BusinessSysOutput> {
  const { core } = input;
  const {
    fsFactory, systemFs, parentFs, processManager, clawDir, clawId, isMotion,
    auditWriter, llm, contractManager, toolRegistry, skillRegistry,
    toolTimeoutMs, maxConcurrent, outboxWriter, maxSteps, messagingLimits,
    streamWriter, agentAccess, permissionChecker,
  } = core;
  const { contributions, rollback } = input;

  try {
  // A.6 selfClawRoot 提前到 taskSystem / callback 定义前（双链路保险 / cron job 注册块同步引用）
  const selfClawRoot = clawDir;
  const selfInbox = createInboxWriter(systemFs, clawDir, auditWriter, messagingLimits);
  const prepareBoundSubagentInput = (
    declaration: Omit<SubagentInputDeclaration, 'tools' | 'inheritedAccess' | 'parentActorId'>,
  ): PreparedSubagentInput => prepareSubagentInput({
    ...declaration,
    tools: { manifest: createCanonicalToolManifest(toolRegistry.getAll()) },
    inheritedAccess: agentAccess,
    parentActorId: clawId,
  });
  const prepareLegacyBoundSubagentInput = (
    declaration: Omit<SubagentInputDeclaration, 'tools' | 'inheritedAccess' | 'parentActorId'>,
  ) => prepareLegacySubagentInput({
    ...declaration,
    tools: { manifest: createCanonicalToolManifest(toolRegistry.getAll()) },
  });

  // --- 9. AsyncTaskSystem（仅构造，不调 initialize / startDispatch；业务动作归 Runtime） ---
  const subagentRunner = createDefaultSubagentExecutionRunner({
    clawDir,
    syncDir: path.join(clawDir, TASKS_SYNC_DIR),
    fs: systemFs,
    fsFactory,
    llm,
    registry: toolRegistry,
    toolTimeoutMs,
    boundAccess: agentAccess,
    permissionChecker,
  });
  // Compile-time structural handoff: SubAgent does not import the ATS port.
  const execution: TaskExecutionPort = subagentRunner;
  // Phase 2302: the same assembly also proves the stop-request port is structurally
  // present; no runtime reverse dependency or callback is installed.
  const executionStopPort: Pick<TaskExecutionPort, 'requestStop' | 'queryStop'> = subagentRunner;
  void executionStopPort;
  // Phase 849: dual-key shortId ↔ fullId index
  const shortIdIndex = new PersistentShortIdIndex(systemFs);
  let taskSystem: AsyncTaskSystem;
  try {
    taskSystem = createAsyncTaskSystem(clawDir, systemFs, {
      maxConcurrent,
      auditWriter,
      registry: toolRegistry,
      selfInbox,
      fsFactory,
      shortIdIndex,
      execution,
      access: core.agentAccess,
      sharedRecovery: llm,
      prepareLegacyInput: prepareLegacyBoundSubagentInput,
      // phase 1872 Step F: parentStreamLog 构造参数一次固定（原
      // setParentStreamLog 构造后注入退役）；Phase 833 语义保持。
      parentStreamLog: streamWriter,
      // Phase 1934 Step C：LLM 等待 gate——只映射 owner 共享恢复判据（ready 即可
      // 恢复），Assembly 不再解释 breaker/snapshot。
      waitGate: { canResume: () => llm.getSharedRecoveryDecision().kind === 'ready' },
      // Phase 1933 Step F / 1934 Step C：等待事实落盘后通知 orchestrator 安排进程内
      // 探针（实例内单一调度；owner 下界钳制，on_change 不定时轮询）。
      onWaitScheduled: (fact) => { llm.scheduleProbe(fact.nextProbeAt); },
    });
  } catch (e) {
    auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=task_system`, `phase=construct`, `reason=${formatErr(e)}`);
    throw new Error(`Assembly: AsyncTaskSystem construct failed: ${formatErr(e)}`, { cause: e });
  }
  // Phase 1933 Step F：探针成功 → 唤醒本进程 waiting 任务（ATS 重新读取、校验
  // 等待事实，gate 判定后原子清理并回 pending；探针不直接执行任务）。
  // Register before any later factory/callback can throw or start accepted work.
  rollback.register('task_system', {
    created: true,
    requestWorkStop: () => taskSystem.requestShutdown(),
    release: { kind: 'owner', resource: 'task_system' },
    dependsOn: [],
  });
  // listener 不抛错——resumeWaitingTasks 内部已逐任务吸收异常并 audit，外层
  // catch 为防御性留证。退订不显式接线：清理经 runtime.stop()→llm.close()
  // 取消探针 timer 并停止投递（不破坏现有清理流程）。
  llm.subscribeReady(() => {
    void taskSystem.resumeWaitingTasks().catch((err) => {
      auditWriter.write(
        TASK_AUDIT_EVENTS.RECOVERY_FAILED,
        `context=llm_wait_wakeup_listener`,
        `error=${formatErr(err)}`,
      );
    });
  });
  // --- 10. EvolutionSystem (motion only / phase411 Step B) ---
  let evolutionSystem: EvolutionSystem | undefined;
  let motionReviewContext: MotionReviewContext | undefined;
  // Phase 1919 Step B：dispatch 技能版本服务（Motion 专属）——正式发布/读取唯一入口，
  // 供 EvolutionSystem retro 摘要、SummonTool 摘要与 EvolutionSystem 包装的 skill 工具共享。
  // 构造不做 I/O；技能池目录本身是版本库根（遗留布局）时，首次读取 loud 失败，
  // 复盘/summon 摘要读取处沿用 best-effort 审计，不降级为 live 目录读取。
  let skillVersions: SkillVersions | undefined;
  if (isMotion) {
    const motionClawspace = path.join(clawDir, CLAWSPACE_DIR);
    const createSkillVersionsFn = input.createSkillVersions ?? defaultCreateSkillVersions;
    try {
      skillVersions = await createSkillVersionsFn({
        poolDir: path.join(motionClawspace, DISPATCH_SKILLS_SUBDIR),
        versionStoreRoot: clawDir,
        rosterPath: path.join(motionClawspace, 'evolution', 'dispatch-skills.json'),
        fsFactory,
        audit: auditWriter,
      });
    } catch (e) {
      auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=skill_versions`, `phase=construct`, `reason=${formatErr(e)}`);
      throw new Error(`Assembly: SkillVersions construct failed: ${formatErr(e)}`, { cause: e });
    }
  }
  if (isMotion) {
    // phase 1445 Step D（裁定②）：init(motionReviewContext) 内化进 createEvolutionSystem 工厂，
    // motionReviewContext 提前构造、经工厂参数传入；init 失败由工厂抛错、并入 construct catch。
    motionReviewContext = {
      motionFs: systemFs,
      motionBaseDir: clawDir,
      motionAudit: auditWriter,
      clawsBaseDir: path.join(
        resolveChestnutRoot(clawDir, true),
        CLAWS_DIR
      ),
      clawFsFactory: fsFactory,
      clawContractManagerFactory: async (d: string, id: string, fs: typeof systemFs) => {
        const cr = resolveChestnutRoot(d, false);
        const perClawAudit = createSystemAudit(fs, d);
        // phase 1864 Step C（CT-D2）：发送归 Messaging；位置经拓扑 resolver 注入。
        const clawNotifier = createClawNotifier({
          fs,
          audit: perClawAudit,
          resolveTarget: makeClawNotifyTargetResolver(cr),
        });
        // phase 1445 Step D：旁路 per-claw 实例故意不传 bootReconcile（不 init、只读用途）
        return createContractSystem({
          clawDir: d,
          clawId: makeClawId(id),
          fs,
          audit: perClawAudit,
          access: describeAgentExecutionAccess({
            chestnutRoot: cr,
            clawId: id,
            clawDir: d,
            fs: fsFactory(cr),
          }),
          permissionChecker: createClawPermissionChecker({
            ...rootPermissionOptions(d),
            audit: perClawAudit,
            fs,
          }),
          toolRegistry,
          toolTimeoutMs,
          fsFactory,
          // phase 104: pre-bound notifyClaw
          notifyClaw: (targetClawId, message) => clawNotifier.notify(targetClawId, message),
          deliverCancellation: createContractCancellationDelivery({
            clawId: id,
            notifyAsync: (targetClawId, message) => clawNotifier.notifyAsync(targetClawId, message),
          }),
        });
      },
    };
    try {
      evolutionSystem = await createEvolutionSystem({
        fs: systemFs,
        audit: auditWriter,
        taskSystem,
        prepareSubagentInput: prepareBoundSubagentInput,
        contractManager,
        motionReviewContext,
        skillVersions,
      });
    } catch (e) {
      auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=evolution_system`, `phase=construct`, `reason=${formatErr(e)}`);
      throw new Error(`Assembly: EvolutionSystem construct failed: ${formatErr(e)}`, { cause: e });
    }
  }


  // Phase 230 / phase 281 Step B: wire SummonVerifyPolicy into ContractSystem
  // 必须在 AsyncTaskSystem 构造完成后注册，以便 policy 通过 taskSystem 加载 task metadata。
  // Phase 1396 Step B: SummonSystem 独占的 0/1 创建 claim store（workspace 级
  // `.chestnut/summons/<summonId>/creation-claim.json`），daemon 与 CLI 经同一 factory 注入。
  const chestnutRoot = resolveChestnutRoot(clawDir, isMotion);
  const summonClaimStore = createSummonCreationClaimStore({ fs: fsFactory(chestnutRoot) });
  const summonVerifyPolicy = createSummonVerifyPolicy({
    auditWriter,
    claimStore: summonClaimStore,
    // phase 1872 Step D: 目录口径/扫描顺序/schema 校验归 ATS owner（语义与迁移前等价）。
    loadTask: (taskId) => loadSubAgentTask(systemFs, taskId),
  });
  contractManager.registerCreatePolicy('summon-verify', summonVerifyPolicy);

  if (isMotion && evolutionSystem) {
    // Phase 1396 Step B: summon 创建事实查询 capability —— 核实 claim 指向的
    // contract 是否已提交（active 或 archive）。
    // phase 1872 Step E: 改消费 ContractSystem owner 窄查询（0-instance-dep，同
    // hasContract 语义）——不再为每次查询构造 audit/notifier/完整 ContractSystem。
    const summonContractQuery: SummonContractQuery = {
      async exists(targetExecutorId: string, contractId: string): Promise<boolean> {
        const execDir = path.join(chestnutRoot, CLAWS_DIR, targetExecutorId);
        const execFs = fsFactory(execDir);
        return queryContractExistence(execFs, makeContractId(contractId));
      },
    };
    // Phase 1396 Step M: summon post-processor 只注入 claimStore + contractQuery；
    // contract 创建事实确认即 SummonSystem 终点，retrospective 由 ContractObserver→Evolution 链路 own。
    const summonContractExtractPostProcessor = createSummonContractExtractPostProcessor(
      { claimStore: summonClaimStore, contractQuery: summonContractQuery },
    );
    taskSystem.addPostProcessor(SUMMON_CONTRACT_EXTRACT_POSTPROCESSOR_NAME, summonContractExtractPostProcessor);
    taskSystem.addPostProcessor('dispatch-contract-extract', summonContractExtractPostProcessor);

    // Phase 1396 Step M：retrospective 完成事实交付统一由 ContractObserver（archive 扫描 +
    // retrospective 专用水位，at-least-once）→ EvolutionSystem.observeContractCompleted 承担；
    // 不再订阅 ContractManager 的进程内 onContractCompleted，避免双 producer。
    // phase 1445 Step D：evolutionSystem.init(motionReviewContext) 已内化进 createEvolutionSystem 工厂。
  }

  // --- 11. 工具注册 + toolExecutor + DialogStore + InboxReader + ContractAuditor + FormatterRegistry + GuidanceRegistry ---
  toolRegistry.register(contractManager.createSubmitSubtaskTool());
  toolRegistry.register(createDoneTool());
  toolRegistry.register(
    createStatusTool(contractManager, isMotion ? composeStatusMotionGuidance() : undefined),
  );
  const skillTool = createSkillTool(skillRegistry);
  toolRegistry.register(skillTool);
  if (isMotion && skillVersions) {
    const wrapped = createDispatchSkillTool(skillTool, { skillVersions, fs: systemFs });
    if (typeof toolRegistry.replace === 'function') toolRegistry.replace(wrapped);
    else toolRegistry.register(wrapped); // legacy assembly test doubles
  }
  toolRegistry.register(memorySearchTool);
  toolRegistry.register(createSendTool(outboxWriter, MOTION_CLAW_ID));

  // phase 757: spawn/summon 工具改由 DI 注入 taskSystem，不再从 ExecContext 读取。
  // 注册放在 AsyncTaskSystem 构造完成后，确保 taskSystem 可用。
  toolRegistry.register(createSpawnTool({
    taskSystem,
    subagentRunner,
    originClawId: clawId,
    subagentMaxSteps: maxSteps,
  }));
  toolRegistry.register(new SummonTool({ scheduler: taskSystem, correlation: { originClawId: clawId }, skillVersions }));
  if (!isMotion) {
    const clawNotifier = createClawNotifier({
      fs: parentFs,
      audit: auditWriter,
      resolveTarget: makeClawNotifyTargetResolver(chestnutRoot),
    });
    toolRegistry.register(createNotifyClawTool({
      notifyClaw: (targetClawId, intent) => clawNotifier.notifyIntentAsync(targetClawId, intent),
      defaultSource: MOTION_CLAW_ID,
      authorized: false,
      sink: auditWriter,
      clawLiveness: (target) => processManager.liveness(resolveClawDaemonDir(chestnutRoot, makeClawId(target), createInternalSystemMotionAccess('read'))),
      formatClawStatusHint,
      clawExists: (target) => parentFs.existsSync(getRelativeClawDir(target)),
      hasActiveContract: (target) => hasActiveContract(fsFactory(path.join(chestnutRoot, getRelativeClawDir(target))), '.'),
    }));
  }

  let toolExecutor: IToolExecutor;
  try {
    toolExecutor = createToolExecutor(toolRegistry, toolTimeoutMs);
  } catch (e) {
    auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=tool_executor`, `phase=construct`, `reason=${formatErr(e)}`);
    throw new Error(`Assembly: IToolExecutor construct failed: ${formatErr(e)}`, { cause: e });
  }

  const makeDialogStore = (): DialogStore =>
    createDialogStore(systemFs, DIALOG_DIR, auditWriter, CURRENT_DIALOG_FILE, clawId);

  let sessionManager: DialogStore;
  try {
    sessionManager = makeDialogStore();
  } catch (e) {
    auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=session_manager`, `phase=construct`, `reason=${formatErr(e)}`);
    throw new Error(`Assembly: DialogStore construct failed: ${formatErr(e)}`, { cause: e });
  }


  let inboxReader: InboxReader;
  try {
    inboxReader = createInboxReader(systemFs, auditWriter, '.');
  } catch (e) {
    auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=inbox_reader`, `phase=construct`, `reason=${formatErr(e)}`);
    throw new Error(`Assembly: InboxReader construct failed: ${formatErr(e)}`, { cause: e });
  }

  // phase 1872 Step F: ContractAuditor 构造迁移至 core-infrastructure（owner 工厂
  // 构造参数一次固定，attachAuditor setter 退役）——本文件不再构造/后补。

  const formatterRegistry: InboxMessageTypeRegistry = createInboxMessageTypeRegistry();
  registerInboxMessageTypes(formatterRegistry, MESSAGING_INBOX_MESSAGE_TYPES);
  registerInboxMessageTypes(formatterRegistry, GATEWAY_INBOX_MESSAGE_TYPES);
  registerInboxMessageTypes(formatterRegistry, WATCHDOG_INBOX_MESSAGE_TYPES);
  registerInboxMessageTypes(formatterRegistry, CONTRACT_INBOX_MESSAGE_TYPES);
  registerInboxMessageTypes(formatterRegistry, ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES);
  registerInboxMessageTypes(formatterRegistry, MEMORY_INBOX_MESSAGE_TYPES);
  registerInboxMessageTypes(formatterRegistry, EVENTLOOP_INBOX_MESSAGE_TYPES);  // phase 1869 Step H
  registerInboxMessageTypes(formatterRegistry, CLAW_TOPOLOGY_INBOX_MESSAGE_TYPES);
  // phase 1243 Step B: Daemon 等外部 lifecycle caller 的 declarations 由 contributions 传入。
  registerInboxMessageTypes(formatterRegistry, contributions?.inboxMessageTypes ?? []);
  if (isMotion) {
    formatterRegistry.register({
      type: 'heartbeat',
      owner: 'motion-heartbeat',
      rendering: {
        kind: 'custom',
        formatter: createHeartbeatInboxFormatter({ systemFs, audit: auditWriter }),
      },
    });
  }

  let guidanceRegistry: MotionGuidanceRegistry | undefined;
  if (isMotion) {
    guidanceRegistry = createMotionGuidanceRegistry();
    registerAllMotionGuidance(guidanceRegistry);
  }

  // phase 1256 Step B: envelope 原样透传 registry（Step A 中间解包已删）
  const guidanceCompose: GuidanceCompose = input => guidanceRegistry?.compose(input) ?? null;

  return {
    taskSystem,
    evolutionSystem,
    permissionChecker,
    selfClawRoot,
    selfInbox,
    toolExecutor,
    baseToolRegistry: toolRegistry,
    subagentRunner,
    prepareSubagentInput: prepareBoundSubagentInput,
    sessionManager,
    makeDialogStore,
    inboxReader,
    formatterRegistry,
    guidanceRegistry,
    guidanceCompose,
    motionReviewContext,
  };
  } catch (e) {
    throw new AssemblyConstructionError(e, rollback.run());
  }
}
