// src/core/evolution-system/system.ts
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { loadSubAgentTask, type PreparedSubAgentTaskScheduler } from '../async-task-system/index.js';
import { archiveContainerDir, ContractSystem, readContractTerminalFact } from '../contract/index.js';
import type { SkillVersions } from './version-types.js';
import {
  buildRetroSubagentPayload,
  type PrepareRetroSubagentInput,
} from './retro-scheduler.js';
import { RETRO_AUDIT_EVENTS } from './retro-audit-events.js';
import { hostPath } from '../../foundation/fs/index.js';

import { type ContractId } from '../contract/index.js';
import type { ClawId } from '../../foundation/claw-identity/index.js';
import type { FullTaskId, PreparedSubagentSchedule } from '../async-task-system/index.js';
import {
  RetrospectiveStore,
  DISPATCHING_DIR,
  executorIdOf,
  type RetrospectiveWorkItem,
} from './retrospective-store.js';
import type { RetrospectiveContractObservation } from './types.js';
import { writeHostStderr } from '../../foundation/process-exec/index.js';

interface EvolutionSystemDeps {
  fs: FileSystem;
  audit: AuditLog;
  taskSystem: PreparedSubAgentTaskScheduler;
  /** Fixed SubAgent preparation capability, including its canonical tool binding. */
  prepareSubagentInput: PrepareRetroSubagentInput;
  contractManager: ContractSystem;
  retroSubagentTimeoutMs?: number;   // default 600000ms (10 min)
  /** Phase 1919 Step B：retro 摘要的 dispatch 技能唯一来源（固定版本读取） */
  skillVersions?: SkillVersions;
  /**
   * phase 1445 Step D（裁定②）：boot reconcile（init）内化进 createEvolutionSystem 工厂，
   *  ctx 经工厂参数传入（原 Assembly 直调 evolutionSystem.init(ctx) 已删）。
   */
  motionReviewContext: MotionReviewContext;
}

interface RetroResult {
  status:
    | 'submitted'
    | 'already_submitted'
    | 'already_dispatching'
    | 'missing_work_item'
    | 'error';
  detail?: string;
  taskId?: string;
  reason?: string;
}

/**
 * Phase 2291 Step B：私有提交路径的正常结果。observe 只允许以已确认的接收
 * 结果 resolve，因此 submit 不再可能返回 error/missing。
 */
type SubmittedRetroResult = Omit<RetroResult, 'status'> & {
  status: 'submitted' | 'already_submitted';
};

/**
 * Phase 2291 Step B：observe 的确认契约。
 *
 * - submitted / already_submitted：工作项已耐久落位为 submitted。
 * - accepted_for_recovery：已读到有效 dispatching row，工作项由本模块耐久
 *   接收，但立即派发未确认；原始 row 留在 dispatching，由既有恢复模型
 *   继续负责。taskId 始终是 row 上的稳定身份。
 *
 * 未取得可确认的接收事实时 observe 必须 reject（原对象/原错误），不得用
 * `status=error` resolve 让调用方误以为确认成功。
 */
type ObservedContractResult =
  | SubmittedRetroResult
  | {
    status: 'accepted_for_recovery';
    taskId: string;
    detail: string;
  };

/**
 * Phase 1396 Step M: 跨模块传递的已完成契约稳定身份。
 * completedAt / archive path / observer cursor / summon source 都不跨边界。
 */
export interface CompletedContractRef {
  contractId: ContractId;
  executorId: ClawId;
}

/** Motion 侧资源（pending-retrospective 索引读取 + motion audit 路由）。 */
interface MotionResources {
  /** Motion agent 根目录的 FileSystem */
  motionFs: FileSystem;
  /** Motion agent 根目录绝对路径 */
  motionBaseDir: string;
  /** Motion audit sink（与 deps.audit 区分） */
  motionAudit: AuditLog;
  /** Claws 基础目录 */
  clawsBaseDir: string;
}

/** target claw 构造 factory（运行期按 targetClaw 解析）。 */
interface ClawFactories {
  /** 临时构建 target claw FileSystem 的 factory（assembly 注入 / 业务 0 触 L1 impl）*/
  clawFsFactory: (clawDir: string) => FileSystem;
  /** 临时构建 target claw ContractSystem 的 factory（assembly 注入 / 业务 0 触 L4 ctor）。
   *  factory 内部封装 createSystemAudit（避免 L2 audit instance leak 到业务）。
   *  phase 1445 Step D：createContractSystem 工厂变 async（bootReconcile opt-in），
   *  本 factory 随之 async；旁路实例故意不传 bootReconcile（不 init、只读用途）。 */
  clawContractManagerFactory: (clawDir: string, targetClaw: string, fs: FileSystem) => Promise<ContractSystem>;
}

/** Context for retrospective review: motion resources + claw factories. */
export type MotionReviewContext = MotionResources & ClawFactories;

const LEGACY_STATE_FILE_PATH = '.evolution-system-state.json';

export class EvolutionSystem {
  private readonly store: RetrospectiveStore;

  constructor(private readonly deps: EvolutionSystemDeps) {
    this.store = new RetrospectiveStore({ fs: deps.fs, audit: deps.audit });
  }

  /**
   * Phase 1396 Step M: contract completed 事实入口（ContractObserver 经 Assembly 喂入）。
   * EvolutionSystem 先幂等提交 v2 work item，再 acquire/dispatch；重复观察由
   * durable row 吸收。
   *
   * Phase 2291 Step B：resolve 仅表示明确耐久接收。ensure/查询/迁移失败、
   * ensure 后 row 消失、acquire 后读不到 row 都 reject；只有已取得有效
   * dispatching row 后的立即派发失败以 accepted_for_recovery resolve。
   */
  async observeContractCompleted(
    ref: CompletedContractRef,
    ctx: MotionReviewContext,
  ): Promise<ObservedContractResult> {
    // 1. 先幂等提交 v2 work item —— 只有落盘成功后才允许推进 observer 水位。
    try {
      await this.store.ensure({
        contractId: ref.contractId,
        targetExecutorId: ref.executorId,
      });
    } catch (e) {
      // 审计保留完整 code/message；原错误原样上抛，不重新构造 Error 丢 code/cause。
      this.deps.audit.write(
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        `contractId=${ref.contractId}`,
        `state=observe`,
        `reason=${formatErr(e)}`,
      );
      throw e;
    }

    // 2. acquire dispatch authority；'busy' = 上次崩于 dispatching（或并发在飞）——
    //    原地重投同一 durable row（task_id 稳定、幂等），使 observer 重试同 boot 内收敛。
    //    beginDispatch 的查询/迁移异常继续直传，不折叠成 business disposition。
    const disposition = await this.store.beginDispatch(ref.contractId);
    if (disposition === 'submitted') return { status: 'already_submitted' };
    if (disposition === 'missing') {
      // ensure 刚写成功却读不到：防御分支，audit 可观察；仍不得确认成功。
      this.deps.audit.write(
        RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT,
        `contractId=${ref.contractId}`,
        `state=ready`,
        `reason=row_disappeared_after_ensure`,
      );
      throw new Error(`work_item_lost_after_ensure: contractId=${ref.contractId}`);
    }

    const item = await this.store.readDispatching(ref.contractId);
    if (!item) {
      this.deps.audit.write(
        RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT,
        `contractId=${ref.contractId}`,
        `state=dispatching`,
        `reason=row_disappeared_after_acquire`,
      );
      throw new Error(`dispatching_row_lost: contractId=${ref.contractId}`);
    }

    // 3. 到这里 item 已是有效 dispatching row：工作项已被本模块耐久接收。
    //    仅包住立即派发；prepare/schedule/markSubmitted 失败显式表达“已接收、
    //    未确认派发”，不伪称 submitted，也不把 catch 扩大到上面的接收判定。
    try {
      return await this.submitDispatching(item, ctx);
    } catch (e) {
      // 派发失败：row 保留在 dispatching，由 observer 重试或 boot recovery 恢复。
      this.deps.audit.write(
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        `contractId=${ref.contractId}`,
        `state=dispatching`,
        `reason=${formatErr(e)}`,
      );
      return {
        status: 'accepted_for_recovery',
        taskId: item.task_id,
        detail: formatErr(e),
      };
    }
  }

  /**
   * Boot reconcile: migrate legacy rows, recover dispatching, and drive any
   * ready rows whose contracts are already completed.
   */
  async init(ctx: MotionReviewContext): Promise<void> {
    await this._observeLegacyStateFile(ctx.motionFs);
    await this.recoverRetrospectives(ctx);
  }

  private async _observeLegacyStateFile(motionFs: FileSystem): Promise<void> {
    // Phase 1934 Step G（F-08）：legacy 观察不读取内容、不赋予权威；
    // 未知读取失败（EIO/EACCES）保留原因并审计，不再以 .catch(() => false) 吞掉。
    // return 仅离开本函数——init 后续 recoverRetrospectives 不受影响。
    let exists: boolean;
    try {
      exists = await motionFs.exists(LEGACY_STATE_FILE_PATH);
    } catch (error) {
      try {
        this.deps.audit.write(
          RETRO_AUDIT_EVENTS.EVOLUTION_LEGACY_STATE_READ_FAILED,
          `path=${LEGACY_STATE_FILE_PATH}`,
          `reason=${formatErr(error)}`,
        );
      } catch (auditErr) {
        // audit 自身故障：保留原错与审计异常，不假称已成功留证。
        writeHostStderr(
          `[evolution] legacy state read failed (path=${LEGACY_STATE_FILE_PATH}, reason=${formatErr(error)}); audit error: ${formatErr(auditErr)}\n`,
        );
      }
      return;
    }
    if (exists) {
      this.deps.audit.write(
        RETRO_AUDIT_EVENTS.EVOLUTION_LEGACY_STATE_FILE_OBSERVED,
        `path=${LEGACY_STATE_FILE_PATH}`,
        `reason=phase1206_state_no_longer_authoritative`,
      );
    }
  }

  /**
   * Phase 1206 entry point: contract completion is a wake-up signal only.
   * The disk row is the single source of truth.
   */
  async notifyContractCompleted(
    contractId: ContractId,
    ctx: MotionReviewContext,
  ): Promise<RetroResult> {
    const disposition = await this.store.beginDispatch(contractId);
    if (disposition === 'submitted') return { status: 'already_submitted' };
    if (disposition === 'busy') return { status: 'already_dispatching' };
    if (disposition === 'missing') return { status: 'missing_work_item' };

    const item = await this.store.readDispatching(contractId);
    if (!item) {
      // Race: row moved or corrupt between beginDispatch and read.
      this.deps.audit.write(
        RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT,
        `contractId=${contractId}`,
        `state=dispatching`,
        `reason=row_disappeared_after_acquire`,
      );
      return { status: 'error', detail: 'dispatching_row_lost' };
    }

    return this.submitDispatching(item, ctx);
  }

  /**
   * Single path for submitting a dispatching row. Keeps the row in dispatching
   * on schedule/markSubmitted failure so recovery can retry.
   *
   * Phase 2291 Step B：正常结果只有 submitted/already_submitted；失败由
   * observe 的已接收边界转成 accepted_for_recovery，notify/recover 入口的
   * 旧 RetroResult 语义不变。
   */
  private async submitDispatching(
    item: RetrospectiveWorkItem,
    ctx: MotionReviewContext,
  ): Promise<SubmittedRetroResult> {
    // A durable ATS task is the prepared declaration. Replay it byte-for-byte by
    // payload value; never inject new defaults, prompt text or skill summaries.
    const persisted = await this._readPersistedPreparedRetroTask(item, ctx);
    const prepared = persisted ?? await this._buildPreparedRetroTask(item, ctx);
    const scheduled = await this.deps.taskSystem.schedulePrepared('subagent', prepared);
    const outcome = await this.store.markSubmitted(item.contract_id);
    return {
      status: outcome === 'already_submitted' ? 'already_submitted' : 'submitted',
      taskId: scheduled.taskId,
    };
  }

  /**
   * Recover from disk on startup:
   * 1. Re-submit any dispatching rows (crash after move, before markSubmitted).
   * 2. Drive ready rows whose contracts are completed.
   *
   * （phase 1890 Step G：legacy pending-retrospective 迁移步骤删除——存量废弃。）
   */
  async recoverRetrospectives(ctx: MotionReviewContext): Promise<{
    failed: number;
    recovered: number;
    driven: number;
    retired: number;
  }> {
    let recovered = 0;
    let failed = 0;
    let retired = 0;
    const dispatching = await this.store.listDispatching();
    for (const item of dispatching) {
      try {
        const observation = await this._observeContractLifecycle(item, ctx);
        if (observation.kind === 'completed_archived') {
          const disposition = await this.store.retireArchivedOrphan(item, observation);
          if (disposition.kind === 'retired_archived') retired++;
          continue;
        }
        if (observation.kind !== 'active') {
          failed++;
          const cause = 'error' in observation ? observation.error : 'contract_not_found';
          this.deps.audit.write(
            RETRO_AUDIT_EVENTS.RETRO_ORPHAN_UNRESOLVED,
            `contractId=${item.contract_id}`,
            `observation=${observation.kind}`,
            `dispatchingPath=${DISPATCHING_DIR}/${item.contract_id}.json`,
            `nextAttemptAtMs=${Date.now()}`,
            `cause=${cause}`,
          );
          continue;
        }
        const result = await this.submitDispatching(item, ctx);
        if (result.status === 'submitted' || result.status === 'already_submitted') {
          recovered++;
        } else {
          failed++;
          this.deps.audit.write(
            RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
            `contractId=${item.contract_id}`,
            `state=dispatching`,
            `reason=${result.status}`,
            `detail=${result.detail ?? ''}`,
          );
        }
      } catch (e) {
        failed++;
        this.deps.audit.write(
          RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
          `contractId=${item.contract_id}`,
          `state=dispatching`,
          `reason=${formatErr(e)}`,
        );
      }
    }

    let driven = 0;
    const ready = await this.store.listReady();
    for (const item of ready) {
      try {
        if (await this._isContractCompleted(item, ctx)) {
          const result = await this.notifyContractCompleted(item.contract_id, ctx);
          if (result.status === 'submitted' || result.status === 'already_submitted') {
            driven++;
          } else {
            failed++;
            this.deps.audit.write(
              RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
              `contractId=${item.contract_id}`,
              `state=ready`,
              `reason=${result.status}`,
              `detail=${result.detail ?? ''}`,
            );
          }
        }
      } catch (e) {
        failed++;
        this.deps.audit.write(
          RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
          `contractId=${item.contract_id}`,
          `state=ready`,
          `reason=${formatErr(e)}`,
        );
      }
    }

    this.deps.audit.write(
      RETRO_AUDIT_EVENTS.EVOLUTION_BOOT_RECONCILE,
      `failed=${failed}`,
      `recovered=${recovered}`,
      `driven=${driven}`,
      `retired=${retired}`,
    );

    return {
      failed,
      recovered,
      driven,
      retired,
    };
  }

  private async _observeContractLifecycle(
    item: RetrospectiveWorkItem,
    ctx: MotionReviewContext,
  ): Promise<RetrospectiveContractObservation> {
    const contractId = item.contract_id;
    const executorId = executorIdOf(item);
    const clawDir = hostPath.join(ctx.clawsBaseDir, executorId);
    const clawFs = ctx.clawFsFactory(clawDir);

    let terminal;
    try {
      terminal = await readContractTerminalFact(clawFs, contractId);
    } catch (error) {
      return classifyContractObservationError(contractId, error);
    }

    if (terminal.kind === 'terminal') {
      if (terminal.state !== 'completed') {
        return {
          kind: 'corrupt',
          contractId,
          error: `contract terminal state is ${terminal.state}, not completed`,
        };
      }

      // The archive directory is the lifecycle authority. Progress is optional
      // supplementary evidence; an unreadable payload must not reopen a contract
      // whose completed archive fact has already committed.
      let completedAt: string | null = null;
      let cause: string | undefined;
      try {
        const manager = await ctx.clawContractManagerFactory(clawDir, executorId, clawFs);
        completedAt = (await manager.getProgress(contractId))?.completed_at ?? null;
      } catch (error) {
        cause = formatErr(error);
      }
      return {
        kind: 'completed_archived',
        contractId,
        archivePath: `${archiveContainerDir()}/completed/${contractId}`,
        completedAt,
        cause,
      };
    }

    try {
      const manager = await ctx.clawContractManagerFactory(clawDir, executorId, clawFs);
      const progress = await manager.getProgress(contractId);
      return progress
        ? { kind: 'active', contractId }
        : { kind: 'missing', contractId };
    } catch (error) {
      return classifyContractObservationError(contractId, error);
    }
  }

  private async _readPersistedPreparedRetroTask(
    item: RetrospectiveWorkItem,
    ctx: MotionReviewContext,
  ): Promise<PreparedSubagentSchedule | undefined> {
    const persisted = await loadSubAgentTask(ctx.motionFs, item.task_id);
    if (!persisted) return undefined;
    const { id: _id, shortId: _shortId, createdAt: _createdAt, ...payload } = persisted;
    return {
      id: item.task_id,
      createdAt: persisted.createdAt,
      payload,
    };
  }

  private async _buildPreparedRetroTask(
    item: RetrospectiveWorkItem,
    ctx: MotionReviewContext,
  ): Promise<PreparedSubagentSchedule> {
    // Phase 1396 Step M: retro task payload 只用 target executor + contract YAML；
    // v1 的 mining/shadow source task id 无行为消费者，v2 已不保存。
    const executorId = executorIdOf(item);
    const clawDir = hostPath.join(ctx.clawsBaseDir, executorId);
    const clawFs = ctx.clawFsFactory(clawDir);
    const clawContractManager = await ctx.clawContractManagerFactory(clawDir, executorId, clawFs);

    let contractYaml: string;
    try {
      contractYaml = await clawContractManager.readContractYamlRaw(item.contract_id);
    } catch (e) {
      this.deps.audit.write(
        RETRO_AUDIT_EVENTS.YAML_FAILED,
        `contractId=${item.contract_id}`,
        `error=${formatErr(e)}`,
      );
      throw e;
    }

    const payload = await buildRetroSubagentPayload({
      targetClaw: executorId,
      contractId: item.contract_id,
      contractYaml,
      motionFs: ctx.motionFs,
      audit: this.deps.audit,
      retroSubagentTimeoutMs: this.deps.retroSubagentTimeoutMs,
      skillVersions: this.deps.skillVersions,
      prepareSubagentInput: this.deps.prepareSubagentInput,
    });

    return {
      id: item.task_id as FullTaskId,
      createdAt: item.created_at,
      payload,
    };
  }

  private async _isContractCompleted(
    item: RetrospectiveWorkItem,
    ctx: MotionReviewContext,
  ): Promise<boolean> {
    const executorId = executorIdOf(item);
    const clawDir = hostPath.join(ctx.clawsBaseDir, executorId);
    const clawFs = ctx.clawFsFactory(clawDir);
    const clawContractManager = await ctx.clawContractManagerFactory(clawDir, executorId, clawFs);
    try {
      const progress = await clawContractManager.getProgress(item.contract_id);
      return !!progress?.completed_at;
    } catch (e) {
      this.deps.audit.write(
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        `contractId=${item.contract_id}`,
        `state=ready`,
        `reason=getProgress_failed`,
        `error=${formatErr(e)}`,
      );
      return false;
    }
  }
}

function classifyContractObservationError(
  contractId: ContractId,
  error: unknown,
): RetrospectiveContractObservation {
  const corrupt =
    error instanceof SyntaxError ||
    (error instanceof Error && (
      error.name === 'ContractArchiveReadError' ||
      error.name === 'ContractLayoutCorruptedError' ||
      error.name === 'ContractLocationAmbiguityError'
    ));
  return {
    kind: corrupt ? 'corrupt' : 'io_failed',
    contractId,
    error: formatErr(error),
  };
}

/**
 * phase 1445 Step D（裁定②）：init(ctx) 内化进工厂 —— 构造后工厂内 await init
 * （boot reconcile：legacy 观察 + retrospective 恢复）；init 失败原样冒泡。调用方一律 await。
 */
export async function createEvolutionSystem(deps: EvolutionSystemDeps): Promise<EvolutionSystem> {
  const system = new EvolutionSystem(deps);
  await system.init(deps.motionReviewContext);
  return system;
}
