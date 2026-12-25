/**
 * @module L6.Assembly.MotionAddons
 * @layer L6 装配层
 *
 * assemble() SRP 子工厂：Motion-only 附加组件（Gateway + Heartbeat + CronRunner + MemorySystem）。
 * phase 34 Step D：从 assemble() 抽出步骤 16-17（motion-only addons）。
 */

import { resolveChestnutRoot, getRelativeClawDir } from '../foundation/claw-identity/index.js';
import { makeClawNotifyTargetResolver } from '../core/claw-topology/index.js';
import { createClawNotifier } from '../foundation/messaging/index.js';
import { AUDIT_FILE, AUDIT_PATHS, AUDIT_LEGACY_PATHS } from '../foundation/audit/index.js';
import { createSystemAudit } from '../foundation/audit/index.js';
import path from 'path';
import { formatErr } from '../foundation/node-utils/index.js';
import type { StreamWriter } from '../foundation/stream/index.js';
import type { Snapshot, SnapshotMaintenanceConfig } from '../foundation/snapshot/index.js';
import { createHeartbeat, createHeartbeatCursorStore, type Heartbeat } from '../core/heartbeat/index.js';
import type { Runtime } from '../core/runtime/index.js';
import { CronRunner, parseSchedule, type CronJob } from '../foundation/cron/index.js';
// phase 1242 Step A: AuditLog 只暴露 monitor capability；Assembly 负责 CronJob descriptor 组合
import { runAuditSizeMonitor, AUDIT_SIZE_MONITOR_CRON_TIMEOUT_MS } from '../foundation/audit/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import { createDreamTriggerJob } from '../core/memory/index.js';
import { createMemorySystem, memorySearchTool } from '../core/memory/index.js';
import type { MemorySystem } from '../core/memory/index.js';
import { createClawContractBridge } from '../core/memory/index.js';
import { createTaskCompletionReader } from '../core/async-task-system/index.js';
import { readSubagentLog } from '../core/subagent/index.js';
import {
  createContractObserverJob,
  createExecutorSupervisorJob,
  createSupervisorRecoveryStore,
} from '../core/contract/index.js';
import { createContractSystem, type ContractSystem } from '../core/contract/index.js';
import { createOutboxSummaryJob } from '../core/claw-topology/index.js';
import { createGateway } from '../core/gateway/index.js';
import type { Gateway } from '../core/gateway/index.js';
import { createStreamReader, STREAM_EVENT_NAMES, STREAM_FILE, findRecentTurnStartOffset } from '../foundation/stream/index.js';
import { createNotifyClawTool } from '../core/claw-topology/index.js';
import { formatClawStatusHint } from '../cli-protocol/index.js';
import { createOutboxReader } from '../foundation/messaging/index.js';
import { hasActiveContract } from '../core/contract/index.js';
import {
  createInternalSystemMotionAccess,
  resolveClawDaemonDir,
  MOTION_CLAW_ID,
} from '../core/claw-topology/index.js';
import { makeClawId, makeChestnutRoot, resolveClawDir } from '../foundation/claw-identity/index.js';
import type { CoreInfraOutput } from './core-infrastructure.js';
import type { BusinessSysOutput } from './business-systems.js';
import { closeBridgeContractSystems, type ContractBridgeDisposeResult } from './contract-bridge-dispose.js';
import {
  createContractSystemCacheLifecycle,
  type CacheCloseRequestPort,
} from './contract-system-cache-lifecycle.js';
import { ASSEMBLY_AUDIT_EVENTS } from './audit-events.js';
import { RETRO_AUDIT_EVENTS } from '../core/evolution-system/index.js';
import { CONTRACT_AUDIT_EVENTS } from '../core/contract/index.js';
import type { AssembleConfig } from './types.js';
import type { ContractId } from '../core/contract/index.js';
import { createContractCancellationDelivery } from './contract-cancellation-delivery.js';
import type { AssemblyRollback } from './rollback.js';
import { AssemblyConstructionError } from './construction-failure.js';
import { describeAgentExecutionAccess, rootPermissionOptions } from './agent-access.js';
import { createClawPermissionChecker } from '../core/permissions/index.js';

interface MotionAddonsInput {
  core: CoreInfraOutput;
  business: BusinessSysOutput;
  runtime: Runtime;
  config: AssembleConfig;
  streamWriter: StreamWriter;
  snapshot: Snapshot;
  rollback: AssemblyRollback;
}

/** Phase 1242 Step A: Assembly-owned audit-size-monitor CronJob descriptor. */
export function createAuditSizeMonitorCronJob(
  deps: {
    fs: FileSystem;
    audit: Parameters<typeof runAuditSizeMonitor>[0]['audit'];
    primaryAuditPath: string;
    secondaryAuditPath: string;
    /** Phase 1288 Step D：legacy 根 audit.tsv 常驻观察（必填，与 monitor 收口一致）。 */
    legacyAuditPath: string;
    streamLog?: Parameters<typeof runAuditSizeMonitor>[0]['streamLog'];
    streamEventType?: string;
  },
  globalConfig: { cron: { jobs: { audit_size_monitor: { enabled: boolean; schedule: string } } } },
): CronJob {
  return {
    name: 'audit-size-monitor',
    enabled: globalConfig.cron.jobs.audit_size_monitor.enabled,
    schedule: parseSchedule(globalConfig.cron.jobs.audit_size_monitor.schedule, deps.audit),
    handler: (signal) => runAuditSizeMonitor({ ...deps, signal }),
    timeoutMs: AUDIT_SIZE_MONITOR_CRON_TIMEOUT_MS,
  } satisfies CronJob;
}

/** Assembly binds the single motion Snapshot; no cross-repository scanning. */
export function createSnapshotMaintenanceCronJob(
  snapshot: Snapshot,
  globalConfig: {
    cron: { jobs: { snapshot_maintenance: SnapshotMaintenanceConfig & { schedule: string } } };
  },
): CronJob {
  const jobConfig = globalConfig.cron.jobs.snapshot_maintenance;
  return {
    name: 'snapshot-maintenance',
    enabled: jobConfig.enabled,
    schedule: parseSchedule(jobConfig.schedule),
    timeoutMs: jobConfig.timeout_ms,
    handler: async (signal) => {
      await snapshot.maintain({
        timeoutMs: jobConfig.timeout_ms,
        signal,
        thresholds: {
          gitWarnBytes: jobConfig.git_warn_bytes,
          looseObjectWarnCount: jobConfig.loose_object_warn_count,
          diskAvailableWarnBytes: jobConfig.disk_available_warn_bytes,
        },
      });
    },
  };
}

interface MotionAddonsOutput {
  gateway?: Gateway;
  heartbeat?: Heartbeat;
  cronRunner?: CronRunner;
  // Phase 2257 Step E: H 消费同一 request/snapshot/completion；不导出到 barrel。
  contractSystemCache?: CacheCloseRequestPort;
  // phase 1808 Step B: typed dispose outcome（close 失败证据可观察）
  disposeContractSystems?: () => Promise<ContractBridgeDisposeResult>;
}

/**
 * R2: fixed Memory resource entry. Both capabilities are bound to the motion
 * system root; Memory never receives a FileSystem and never guesses ATS paths.
 */
export function createMemoryCompletionGate(fs: import('../foundation/fs/index.js').FileSystem) {
  const reader = createTaskCompletionReader(fs);
  return {
    reader: (fullId: string) => reader.read(fullId),
    logReader: (location: Parameters<typeof readSubagentLog>[1]) => readSubagentLog(fs, location),
  };
}

export async function createMotionAddons(
  input: MotionAddonsInput,
): Promise<MotionAddonsOutput> {
  const { core, business, runtime, config, streamWriter, snapshot, rollback } = input;
  const { clawDir, globalConfig } = config;
  const {
    systemFs, parentFs, auditWriter,
    llmApplication, llm,
    toolTimeoutMs,
    toolRegistry, fsFactory,
  } = core;
  const { inboxReader } = business;

  let gateway: Gateway | undefined;
  let heartbeat: Heartbeat | undefined;
  let cronRunner: CronRunner | undefined;
  let contractSystemCache: CacheCloseRequestPort | undefined;
  let disposeContractSystems: (() => Promise<ContractBridgeDisposeResult>) | undefined;

  try {
  // Reserve every possible entry before a factory can start Gateway/Cron work.
  rollback.register('gateway', {
    created: false,
    requestWorkStop: () => {
      if (!gateway) throw new Error('Gateway rollback has no constructed owner');
      return gateway.requestStop();
    },
    release: { kind: 'owner', resource: 'gateway' },
    dependsOn: [],
  });
  rollback.register('contract_bridge', {
    created: false,
    requestWorkStop: () => {
      if (!contractSystemCache) throw new Error('Contract bridge rollback has no constructed owner');
      return contractSystemCache.requestClose();
    },
    release: { kind: 'owner', resource: 'contract_system_cache' },
    dependsOn: [],
  });
  rollback.register('cron_runner', {
    created: false,
    requestWorkStop: () => {
      if (!cronRunner) throw new Error('Cron rollback has no constructed owner');
      return cronRunner.requestStop();
    },
    release: { kind: 'owner', resource: 'cron_runner' },
    dependsOn: [],
  });

  // --- Gateway (motion only, offline mode) ---
  // phase 1445 Step D（裁定②）：start 内化进 createGateway 工厂（工厂变 async）；
  // start 失败由工厂抛错、本 catch 载荷不变（phase=start）。
  try {
    gateway = await createGateway({
      streamFactory: (onEvent) => createStreamReader(systemFs, STREAM_FILE, onEvent, auditWriter),
      getInitialOffset: () => findRecentTurnStartOffset(systemFs, STREAM_FILE),
      transport: undefined,                      // offline mode (latent: future wire UnixDomainSocketTransport per phase 1055)
      interrupt: () => runtime.abort(),          // offline 不会触发，留接口
      audit: auditWriter,
    });
    rollback.markCreated('gateway');
  } catch (e) {
    auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=gateway`, `phase=start`, `reason=${formatErr(e)}`);
    throw new Error(`Assembly: Gateway start failed: ${formatErr(e)}`, { cause: e });
  }
  // notify_claw 工具：motion-only（D11 单向访问特权 / phase 477 design / phase 822 实施 / phase 1021 P0 三重错位 hotfix）
  // motion → claw inbox push、与 send（claw → 自己 outbox pull）物理不同、§10.3 不对称设计
  // fs = parentFs (baseDir = .chestnut/) align chestnutRoot、避免 systemFs (baseDir = motion/) 沙箱拒 sibling claws/<to> absolute path
  const chestnutRoot = resolveChestnutRoot(clawDir, true);  // phase 241: hoist for callbacks
  // phase 1864 Step C（CT-D2）：发送归 Messaging（createClawNotifier）；目标位置经拓扑 resolver 注入。
  const clawNotifier = createClawNotifier({
    fs: parentFs,
    audit: auditWriter,
    resolveTarget: makeClawNotifyTargetResolver(chestnutRoot),
  });
  toolRegistry.register(createNotifyClawTool({
    notifyClaw: (targetClawId, intent) => clawNotifier.notifyIntentAsync(targetClawId, intent),
    defaultSource: MOTION_CLAW_ID,
    authorized: true,
    // phase 1864 Step I（CT-D12）：最小 sink（AuditLog 结构兼容）。
    sink: auditWriter,
    clawLiveness: (clawId: string) => core.processManager.liveness(resolveClawDaemonDir(makeChestnutRoot(core.chestnutRoot), makeClawId(clawId), createInternalSystemMotionAccess('read'))), // phase 232
    formatClawStatusHint, // phase 232: M#1 single source
    clawExists: (clawId: string) => parentFs.existsSync(getRelativeClawDir(clawId)), // phase 241
    hasActiveContract: (clawId: string) => { // phase 241
      try {
        const clawFs = fsFactory(path.join(chestnutRoot, getRelativeClawDir(clawId)));
        return hasActiveContract(clawFs, '.');
      } catch {
        return false;
      }
    },
  }));


  // --- Heartbeat (motion + interval > 0, daemon.ts L158-169) ---
  const heartbeatIntervalMs = globalConfig.motion.heartbeat_interval_ms;
  if (heartbeatIntervalMs > 0) {
    try {
      // phase 84: DI callback - L6 装配期 bind chestnutRoot + MOTION_CLAW_ID + notifyClaw
      heartbeat = createHeartbeat({  // phase 1406: motion-only context
        interval: heartbeatIntervalMs / 1000,
        audit: auditWriter,
        inboxReader,
        notifyInbox: (msg) => clawNotifier.notify(MOTION_CLAW_ID, msg),
        // phase 1791: Heartbeat-owned 单 cursor 文件（motion claw 根），装配期注入路径
        cursorStore: createHeartbeatCursorStore(systemFs, 'heartbeat-cursor.json'),
      });
      // phase 1791: 显式恢复点 —— 重启后从 cursor 重建 due 基线；恢复状态必须显式处理
      const cursorRead = await heartbeat.initialize();
      if (cursorRead.kind === 'malformed' || cursorRead.kind === 'unavailable') {
        // Heartbeat 已 audit CURSOR_DEGRADED（stage/error 保留）；安全策略 = 从 now
        // 重建等满 interval，装配期降级继续（不阻塞 daemon 启动、不重复 audit）。
      }
    } catch (e) {
      auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=heartbeat`, `phase=construct`, `reason=${formatErr(e)}`);
      throw new Error(`Assembly: Heartbeat construct failed: ${formatErr(e)}`, { cause: e });
    }
  }

  // --- CronRunner (motion + cron.enabled, daemon.ts L187-248) ---
  if (globalConfig.cron.enabled) {
    const chestnutRoot = resolveChestnutRoot(clawDir, true);  // phase 1406: motion-only context (isMotion+cron guard)
    const tickMs = globalConfig.cron.tick_interval_ms;

    // phase155D：预制 chestnutFs，被 dream-trigger 闭包共用（冻结 §6）
    // 失败语义：与既有模块（Snapshot / StreamWriter）一致 —— audit 写 assemble_failed 后上抛
    let chestnutFs: import('../foundation/fs/index.js').FileSystem;
    try {
      chestnutFs = fsFactory(chestnutRoot);
    } catch (e) {
      auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=cron_runner`, `phase=fs_construct`, `reason=${formatErr(e)}`);
      throw new Error(`Assembly: chestnutFs construct failed: ${formatErr(e)}`, { cause: e });
    }

    // --- MemorySystem (L5, motion only) ---
    let memorySystem: MemorySystem | undefined;
    {
      // M#3: random-dream 读取 contract progress 走 ContractSystem API（phase 1104）
      // phase 1807 Step B（MEMORY-CONTRACT-BRIDGE-OVERWIDE-ADAPTER）：Memory 只注入
      // 窄 ContractProgressReader capability——per-claw ContractSystem 的构造、缓存
      // 与 close 生命周期全部收口在装配层，不再泄漏 LLM/ToolRegistry/notifyClaw 给
      // Memory。
      // Phase 2257 Step E：先登记工厂槽再启动真实构造；关闭后拒绝新工厂，
      // 已准入工厂即使迟到也交付同一个 close 集合。变量声明在 bridge 之后，
      // createReader 只会在后续真实读取时执行，不存在构造期 TDZ 访问。
      const clawContractBridge = createClawContractBridge({
        clawTopology: core.topology,  // phase 259
        createReader: (targetClawId, targetClawDir) =>
          bridgeContractSystems.forClaw(targetClawId).create(async () => {
            const cFs = fsFactory(targetClawDir);
            const cAudit = createSystemAudit(cFs, targetClawDir);
            // phase 1445 Step D：只读 getProgress 用途、故意不传 bootReconcile（不 init）
            const cs: ContractSystem = await createContractSystem({
              clawDir: targetClawDir,
              clawId: targetClawId,
              fs: cFs,
              audit: cAudit,
              access: describeAgentExecutionAccess({
                chestnutRoot: resolveChestnutRoot(targetClawDir, false),
                clawId: targetClawId,
                clawDir: targetClawDir,
                fs: fsFactory(resolveChestnutRoot(targetClawDir, false)),
              }),
              permissionChecker: createClawPermissionChecker({
                ...rootPermissionOptions(targetClawDir),
                audit: cAudit,
                fs: cFs,
              }),
              llm,
              toolRegistry,
              toolTimeoutMs,
              fsFactory,
              // phase 104: pre-bound notifyClaw
              notifyClaw: (notifyTarget, message) => clawNotifier.notify(notifyTarget, message),
              deliverCancellation: createContractCancellationDelivery({
                clawId: targetClawId,
                notifyAsync: (notifyTarget, message) => clawNotifier.notifyAsync(notifyTarget, message),
              }),
            });
            // 缓存的 reader 同时承载私有 close 转发；Memory 仍只消费 getProgress。
            // 让 create 的 Promise 直接覆盖完整 createReader 交付，reader cache
            // 只会在该已准入调用及其真实实例进入关闭后清理。
            return {
              getProgress: (id: ContractId) => cs.getProgress(id),
              close: () => cs.close(),
            };
          }),
      });
      const bridgeContractSystems = createContractSystemCacheLifecycle({
        readerCache: {
          clawId: MOTION_CLAW_ID,
          clear: () => clawContractBridge.dispose(),
        },
      });
      contractSystemCache = bridgeContractSystems;
      rollback.markCreated('contract_bridge');
      disposeContractSystems = (): Promise<ContractBridgeDisposeResult> => {
        // 旧入口只适配同一 handle 的最终结果，不再清 cache 后另拍实例快照。
        return closeBridgeContractSystems(bridgeContractSystems);
      };

      try {
        memorySystem = createMemorySystem({
          clawTopology: core.topology,  // phase 259
          motionDir: clawDir,
          fs: chestnutFs,
          motionFs: systemFs,
          audit: auditWriter,
          taskSystem: business.taskSystem,
          prepareSubagentInput: business.prepareSubagentInput,
          llmService: llm,
          llmConfig: llmApplication.config,
          maxCompressionTokens: globalConfig.cron.jobs.dream_trigger.max_compression_tokens,
          clawFsFactory: fsFactory,
          getContractProgress: clawContractBridge.getContractProgress,
          // phase 92 / phase 1159 Step C: DI callback for random-dream notify motion inbox (fail-loud async)
          notifyMotion: (msg) => clawNotifier.notifyAsync(MOTION_CLAW_ID, msg),
          // phase 1162 Step C: DI callback for deep-dream notify target claw inbox (fail-loud async)
          notifyClaw: (targetClawId, msg) => clawNotifier.notifyAsync(targetClawId, msg),
          completionGate: createMemoryCompletionGate(systemFs),
        });
      } catch (e) {
        auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=memory_system`, `phase=construct`, `reason=${formatErr(e)}`);
        throw new Error(`Assembly: MemorySystem construct failed: ${formatErr(e)}`, { cause: e });
      }
      toolRegistry.register(memorySearchTool);
    }

    try {
      // phase 1864 Step C（CT-D2）：cron 面以 chestnutFs 绑定（原 routeNotify* 的 fs 入参保持）。
      const cronClawNotifier = createClawNotifier({
        fs: chestnutFs,
        audit: auditWriter,
        resolveTarget: makeClawNotifyTargetResolver(chestnutRoot),
      });
      // Phase 1974 Step B：daemon 协议 capability（daemon.ts 经 AssembleConfig 注入）。
      const executorProtocol = config.executorDaemonProtocol;
      const cronJobs = [
        createDreamTriggerJob({ memorySystem: memorySystem! }, globalConfig),
        createContractObserverJob({
          clawTopology: core.topology,  // phase 259
          motionDir: path.join(chestnutRoot, 'motion'),  // phase 101
          fs: chestnutFs,
          motionAudit: auditWriter,  // phase 724 α：主 auditWriter 单 instance 复用
          notifyMotion: (msg) => cronClawNotifier.notifyAsync(MOTION_CLAW_ID, msg),
          // Phase 1396 Step M：observer at-least-once 完成事实 → EvolutionSystem.observeContractCompleted
          // （幂等 v2 work item ensure + 自行 dispatch/recover），不再经过 notifyContractCompleted
          onCompletedContract: business.evolutionSystem && business.motionReviewContext
            ? async (clawId, contractId) => {
                try {
                  const result = await business.evolutionSystem!.observeContractCompleted(
                    { contractId: contractId as ContractId, executorId: makeClawId(clawId) },
                    business.motionReviewContext!,
                  );
                  auditWriter.write(
                    RETRO_AUDIT_EVENTS.RETRO_TRIGGERED,
                    `contractId=${contractId}`,
                    `source=contract_observer`,
                    `status=${result.status}`,
                  );
                } catch (e) {
                  auditWriter.write(
                    CONTRACT_AUDIT_EVENTS.CONTRACT_COMPLETED_HANDLER_FAILED,
                    `contractId=${contractId}`,
                    `source=contract_observer`,
                    `reason=${formatErr(e)}`,
                  );
                  throw e;
                }
              }
            : undefined,
        }, globalConfig),
        createAuditSizeMonitorCronJob({
          fs: chestnutFs,
          audit: auditWriter,
          primaryAuditPath: path.join(chestnutRoot, 'motion', AUDIT_FILE),
          // Phase 1288 Step D: 根审计三段常驻观察收口 —— 新写入只进 audit/audit.tsv
          // （secondary）；legacy 根 audit.tsv 原样保留、只读观察（清退属后续 Phase）
          secondaryAuditPath: path.join(chestnutRoot, AUDIT_PATHS.audit),
          legacyAuditPath: path.join(chestnutRoot, AUDIT_LEGACY_PATHS.audit),
          streamLog: streamWriter,   // phase 8: viewport stream (取代 motionInbox)
          streamEventType: STREAM_EVENT_NAMES.SYSTEM_NOTIFY,
        }, globalConfig),
        createSnapshotMaintenanceCronJob(snapshot, globalConfig),
        // Phase 1974 Step B：有已发布 active contract 的 claw，其 executor daemon 由
        // ContractSystem cron 确保运行。daemonDir 推导经 ClawTopology；spawn 规格/心跳
        // 协议 capability 由 daemon lifecycle 注入（缺省时不注册本 job）；ChestnutRoot
        // brand 由 core.chestnutRoot 显式构造（不用 ambient）。
        ...(executorProtocol
          ? [createExecutorSupervisorJob({
              clawTopology: core.topology,
              motionClawId: MOTION_CLAW_ID,
              fsFactory,
              recoveryStateFactory: createSupervisorRecoveryStore,
              audit: auditWriter,
              liveness: (rawId) => core.processManager.liveness(resolveClawDaemonDir(makeChestnutRoot(core.chestnutRoot), makeClawId(rawId), createInternalSystemMotionAccess('read'))),
              ensureDaemon: async (rawId) => {
                const daemonDir = resolveClawDaemonDir(makeChestnutRoot(core.chestnutRoot), 
                  makeClawId(rawId),
                  createInternalSystemMotionAccess('read'),
                );
                // Phase 2280 C02: only a first business demand initializes
                // running. A known stopped intent is preserved; ensureRunning
                // then suppresses the spawn instead of overriding the user.
                const intent = await core.processManager.requestRunMode(
                  daemonDir,
                  'running',
                  { onlyIf: 'never_requested' },
                );
                if (intent.kind === 'blocked' || intent.kind === 'pending') {
                  throw new Error(
                    `executor run intent ${intent.kind} for ${rawId}: ${intent.evidenceId}`,
                  );
                }
                return core.processManager.ensureRunning(
                  daemonDir,
                  executorProtocol.createSpawnOptions({
                    clawId: makeClawId(rawId),
                    agentDir: resolveClawDir(makeChestnutRoot(core.chestnutRoot), rawId),
                    chestnutRoot: makeChestnutRoot(core.chestnutRoot),
                  }),
                );
              },
              stopDaemon: (rawId) => {
                const daemonDir = resolveClawDaemonDir(makeChestnutRoot(core.chestnutRoot), 
                  makeClawId(rawId),
                  createInternalSystemMotionAccess('read'),
                );
                // Phase 2280 C02: heartbeat-stale replacement stops exactly the
                // observed generation and intent revision without changing mode.
                const view = core.processManager.inspectLifecycle(daemonDir);
                if (view.intent.kind === 'known' && view.process.generationId !== undefined) {
                  return core.processManager.stopGeneration(daemonDir, {
                    expectedGeneration: view.process.generationId,
                    expectedIntentRevision: view.intent.value.revision,
                    cause: 'replace',
                  });
                }
                return core.processManager.stop(daemonDir);
              },
              readHeartbeat: (rawId) =>
                executorProtocol.readHeartbeat(fsFactory(resolveClawDir(makeChestnutRoot(core.chestnutRoot), rawId))),
              heartbeatStaleTimeoutMs: globalConfig.cron.jobs.executor_supervisor.heartbeat_stale_timeout_ms,
            }, globalConfig)]
          : []),
        createOutboxSummaryJob({
          clawTopology: core.topology,  // phase 259
          fs: chestnutFs,
          audit: auditWriter,
          inboxReader,
          inboxWriter: business.selfInbox,
          outboxReaderFactory: (clawRoot) => createOutboxReader({
            clawRoot,
            fs: chestnutFs,
            audit: auditWriter,
          }),
        }, globalConfig),
      ];
      // Reserve first, publish the constructed owner, then start. A start failure
      // therefore retains the real runner instead of losing it inside a factory.
      cronRunner = new CronRunner(cronJobs, auditWriter);
      rollback.markCreated('cron_runner');
      cronRunner.start(tickMs);
    } catch (e) {
      auditWriter.write(ASSEMBLY_AUDIT_EVENTS.ASSEMBLE_FAILED, `module=cron_runner`, `phase=construct`, `reason=${formatErr(e)}`);
      throw new Error(`Assembly: CronRunner construct failed: ${formatErr(e)}`, { cause: e });
    }
  }

  return { gateway, heartbeat, cronRunner, contractSystemCache, disposeContractSystems };
  } catch (e) {
    throw new AssemblyConstructionError(e, rollback.run());
  }
}
