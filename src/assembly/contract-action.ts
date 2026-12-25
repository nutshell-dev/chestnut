/**
 * phase 1874 Step F (cli-contract-action-overassembly): contract CLI action 窄装配入口。
 *
 * 背景：CLI 为单次 contract create/cancel/show/events 自行构造
 * AuditLog + ToolRegistry (+ FileTools + ClawTopology wiring + Summon policy) + 完整
 * ContractSystem——模块装配在 CLI 复制、句柄无对称 dispose、ContractSystem 内部增长波及 CLI。
 *
 * 归属（F §4 判定）：动作**业务语义**（create 的 claim/verify、cancel 的终态转移）留
 * ContractSystem；「为一次动作组装运行栈」的**装配语义**归 Assembly（本文件；M#1 独立可变：
 * 装配随 owner 依赖面变化、动作语义随业务变化）。CLI 只消费本入口 + 呈现。
 *
 * dispose：本入口 own 其创建的 audit 生命周期；caller 在动作所有终态调 dispose()
 * （幂等、best-effort）。toolRegistry 为无状态注册表、无 dispose 需求。
 */
import * as path from 'path';
import type { FileSystem } from '../foundation/fs/index.js';
import { createSystemAudit, type AuditLog } from '../foundation/audit/index.js';
import { createToolRegistry } from '../foundation/tools/index.js';
import { createFileTools } from '../foundation/file-tool/index.js';
import { makeClawId, resolveChestnutRoot } from '../foundation/claw-identity/index.js';
import { getAssemblyClawDir, getAssemblyNamedSubrootDir } from './config/instance-root.js';
import { createClawNotifier } from '../foundation/messaging/index.js';
import { makeClawNotifyTargetResolver, MOTION_CLAW_ID } from '../core/claw-topology/index.js';
import { createContractSystem, type ContractSystem } from '../core/contract/index.js';
import { createSummonVerifyPolicy, createSummonCreationClaimStore } from '../core/summon-system/index.js';
import { loadSubAgentTask } from '../core/async-task-system/index.js';
import { wireClawTopology } from './wire-claw-topology.js';
import { createCrossTargetAccess } from './cross-target-access.js';
import { createContractCancellationDelivery } from './contract-cancellation-delivery.js';
import { describeAgentExecutionAccess, rootPermissionOptions } from './agent-access.js';
import { createClawPermissionChecker } from '../core/permissions/index.js';

export interface ContractActionFsDeps {
  fsFactory: (baseDir: string) => FileSystem;
}

export interface ClawActionAudit {
  audit: AuditLog;
  /** 幂等 best-effort：flush/释放本入口创建的 audit 句柄。 */
  dispose: () => void;
}

/**
 * 轻量入口：仅为一次 owner 只读/审计动作提供 claw audit（如 contract events）。
 * 不构造 ContractSystem/ToolRegistry——按 action 最小依赖面（§7「按 action 拆分」）。
 */
export function createClawContractAudit(deps: ContractActionFsDeps, clawId: string): ClawActionAudit {
  const clawDir = getAssemblyClawDir(clawId);
  const clawFs = deps.fsFactory(clawDir);
  const audit = createSystemAudit(clawFs, clawDir);
  return { audit, dispose: makeDispose(audit) };
}

export interface ContractActionContext extends ClawActionAudit {
  /** 与装配前 CLI 内联构造逐位等价的 ContractSystem（含 clawFs/clawDir 绑定）。 */
  system: ContractSystem;
}

/** 装配目标：普通 claw（.chestnut/claws/<id>）或 motion（.chestnut/motion）。 */
interface ContractActionTarget {
  clawDir: string;
  clawId: string;
  /** chestnutRoot 反推层级：motion 一层 up / 普通 claw 两层 up。 */
  isMotion: boolean;
}

/**
 * phase 1901 Step B：policy authority 与 support capability 分离装配。
 * - withSummonVerifyPolicy（create --dir 路径）：policy + fileTools + ClawTopology
 *   wiring + crossTargetAccess（与迁移前 cli/index.ts 内联块逐位同序）；
 * - registerSummonVerifyPolicy（create --file / start onboarding 路径）：仅注册
 *   summon-verify create policy，不附带 support tools/topology capability；
 * - 皆否（cancel / show）保持原有裸 createToolRegistry() 形态（零行为漂移）。
 */
export interface ContractActionOptions {
  /** create --dir：policy + support tools（fileTools/topology/crossTargetAccess）。 */
  withSummonVerifyPolicy?: boolean;
  /** create --file / start：仅注册 summon-verify policy，不扩大工具能力面。 */
  registerSummonVerifyPolicy?: boolean;
}

export async function createContractActionContext(
  deps: ContractActionFsDeps,
  clawId: string,
  opts: ContractActionOptions = {},
): Promise<ContractActionContext> {
  return buildContractActionContext(
    deps,
    { clawDir: getAssemblyClawDir(clawId), clawId, isMotion: false },
    opts,
  );
}

/**
 * motion 变体（phase 1879 Step B，cli-contract-action-residual-overassembly 收口）：
 * `start` 命令 onboarding contract 的一次性 create 动作——目标是 motion 目录
 * （getNamedSubrootDir(MOTION_CLAW_ID)，非 getClawDir），chestnutRoot 反推 isMotion=true。
 * 除目标解析外与 createContractActionContext 逐位同构；opts 语义同 ContractActionOptions
 * （phase 1901 Step B：start onboarding 传 registerSummonVerifyPolicy——仅 policy、无 support tools）。
 */
export async function createMotionContractActionContext(
  deps: ContractActionFsDeps,
  opts: ContractActionOptions = {},
): Promise<ContractActionContext> {
  return buildContractActionContext(
    deps,
    { clawDir: getAssemblyNamedSubrootDir(MOTION_CLAW_ID), clawId: MOTION_CLAW_ID, isMotion: true },
    opts,
  );
}

async function buildContractActionContext(
  deps: ContractActionFsDeps,
  target: ContractActionTarget,
  opts: ContractActionOptions,
): Promise<ContractActionContext> {
  const { clawDir, clawId, isMotion } = target;
  const clawFs = deps.fsFactory(clawDir);
  const chestnutRoot = resolveChestnutRoot(clawDir, isMotion);
  const audit = createSystemAudit(clawFs, clawDir);
  const agentAccess = describeAgentExecutionAccess({
    chestnutRoot,
    clawId,
    clawDir,
    fs: deps.fsFactory(chestnutRoot),
  });
  const toolRegistry = createToolRegistry();

  let summonPolicy: ReturnType<typeof createSummonVerifyPolicy> | undefined;
  // phase 1901 Step B：policy 注册与 support tools 解耦——policy authority 覆盖所有
  // 生产 create 入口（--dir/--file/start），support capability 仅 --dir 保留。
  const shouldRegisterPolicy =
    opts.withSummonVerifyPolicy || opts.registerSummonVerifyPolicy;
  if (shouldRegisterPolicy) {
    // phase 1874 Step E: task 事实读取归 AsyncTaskSystem owner 窄查询
    const motionFs = deps.fsFactory(path.join(chestnutRoot, MOTION_CLAW_ID));
    summonPolicy = createSummonVerifyPolicy({
      auditWriter: audit,
      claimStore: createSummonCreationClaimStore({ fs: deps.fsFactory(chestnutRoot) }),
      loadTask: (taskId) => loadSubAgentTask(motionFs, taskId),
    });
  }
  if (opts.withSummonVerifyPolicy) {
    for (const tool of createFileTools()) {
      toolRegistry.register(tool);
    }
    wireClawTopology({
      fs: clawFs,
      chestnutRoot,
      audit,
      toolRegistry,
      isMotion,
      agentAccess,
      // phase 1864 Step G（CT-D10）：跨目标 capability 装配期授予。
      crossTargetAccess: createCrossTargetAccess({
        grantedBy: 'claw-cross-target',
        audit,
      }),
    });
  }

  // phase 1864 Step C（CT-D2）：发送归 Messaging；位置经拓扑 resolver 注入。
  const clawNotifier = createClawNotifier({
    fs: clawFs,
    audit,
    resolveTarget: makeClawNotifyTargetResolver(chestnutRoot),
  });
  const system = await createContractSystem({
    clawDir,
    clawId: makeClawId(clawId),
    fs: clawFs,
    audit,
    access: agentAccess,
    permissionChecker: createClawPermissionChecker({
      ...rootPermissionOptions(clawDir),
      audit,
      fs: clawFs,
    }),
    toolRegistry,
    fsFactory: deps.fsFactory,
    notifyClaw: (targetClawId, message) => clawNotifier.notify(targetClawId, message),
    deliverCancellation: createContractCancellationDelivery({
      clawId,
      notifyAsync: (targetClawId, message) => clawNotifier.notifyAsync(targetClawId, message),
    }),
  });
  if (summonPolicy) {
    system.registerCreatePolicy('summon-verify', summonPolicy);
  }

  return { system, audit, dispose: makeDispose(audit) };
}

function makeDispose(audit: AuditLog): () => void {
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    try {
      audit.dispose?.();
    } catch { /* silent: dispose best-effort——flush 失败不改变动作结果 */ }
  };
}
