/**
 * @module L4.ContractSystem.ExecutorSupervisor
 * Phase 1974 Step B / Phase 2155 Step B4 / Phase 2262 Step B-D: executor-supervisor tick。
 *
 * - 只对有已发布 active contract 的 local claw 动作；motion 自身归 watchdog。
 * - dead / absent → ensureDaemon；alive + heartbeat stale → Contract 编排 stop→ensure。
 * - malformed / probe_unavailable / heartbeat unknown 不推进持久 recovery。
 * - 恢复动作失败写 per-claw backoff/circuit；窗口内不 probe、不重复动作。
 * - 动作成功先落 action_succeeded 屏障再 clear；clear 失败下一 tick 只复核清理。
 * - 取消只阻止新动作；已开始动作与成功屏障清理继续完成。
 * - 单 claw 工作经 allSettled 收尾；未完整交付的动作/存储/审计失败聚合上抛。
 */
import { formatErr } from '../../../../foundation/node-utils/index.js';
import { isFileNotFound } from '../../../../foundation/fs/index.js';
import type { ClawId } from '../../../../foundation/claw-identity/index.js';
import type { StopProcessOutcome } from '../../../../foundation/process-manager/index.js';
import { listActiveContracts } from '../../lightweight-query.js';
import { EXECUTOR_SUPERVISOR_AUDIT_EVENTS as EV } from './audit-events.js';
import {
  reduceSupervisorFailure,
  type SupervisorRecoveryState,
  type SupervisorRecoveryStore,
} from './recovery-state.js';
import type { ExecutorSupervisorDeps } from './types.js';

interface FailureFact {
  clawId: string;
  stage: string;
  cause: unknown;
}

interface TickContext {
  deps: ExecutorSupervisorDeps;
  now: () => number;
  failures: FailureFact[];
}

function projectFailures(facts: readonly FailureFact[]): AggregateError {
  return new AggregateError(
    facts.map(fact => fact.cause),
    facts.map(fact =>
      `owner=Contract claw=${fact.clawId} stage=${fact.stage} error=${formatErr(fact.cause)}`
    ).join(' | '),
  );
}

function writeAudit(
  ctx: TickContext,
  clawId: string,
  event: string,
  ...cols: (string | number)[]
): boolean {
  try {
    ctx.deps.audit.write(event, ...cols);
    return true;
  } catch (error) {
    ctx.failures.push({ clawId, stage: `audit.${event}`, cause: error });
    return false;
  }
}

export async function runExecutorSupervisorTick(deps: ExecutorSupervisorDeps): Promise<void> {
  if (deps.signal?.aborted) return;
  const ctx: TickContext = {
    deps,
    now: deps.now ?? (() => Date.now()),
    failures: [],
  };

  let clawIds: ClawId[];
  try {
    clawIds = deps.clawTopology.enumerate();
  } catch (err) {
    // 空 workspace（claws/ 未建）= 正常状态，静默返回（对齐 contract-observer）。
    if (isFileNotFound(err)) return;
    writeAudit(ctx, 'tick', EV.SCAN_FAILED, `error=${formatErr(err)}`);
    if (ctx.failures.length > 0) throw projectFailures(ctx.failures);
    return;
  }

  const candidates = clawIds.filter(id => id !== deps.motionClawId);
  const settled = await Promise.allSettled(candidates.map(clawId => superviseOne(clawId, ctx)));
  for (const [index, result] of settled.entries()) {
    if (result.status === 'fulfilled') continue;
    ctx.failures.push({
      clawId: candidates[index] as string,
      stage: 'supervise',
      cause: result.reason,
    });
  }
  if (ctx.failures.length > 0) throw projectFailures(ctx.failures);
}

async function superviseOne(clawId: ClawId, ctx: TickContext): Promise<void> {
  const { deps } = ctx;
  if (deps.signal?.aborted) return;
  const rawClawId = clawId as string;
  try {
    let clawDir: string;
    try {
      const loc = deps.clawTopology.resolve(clawId);
      if (loc.kind !== 'local') {
        writeAudit(ctx, rawClawId, EV.SKIPPED, `claw=${rawClawId}`, 'reason=non_local');
        return;
      }
      clawDir = loc.clawDir;
    } catch (err) {
      writeAudit(
        ctx, rawClawId, EV.SKIPPED,
        `claw=${rawClawId}`, 'reason=resolve_failed', `error=${formatErr(err)}`,
      );
      return;
    }

    let clawFs: ReturnType<ExecutorSupervisorDeps['fsFactory']>;
    try {
      clawFs = deps.fsFactory(clawDir);
      if (listActiveContracts(clawFs, '.').length === 0) return;
    } catch (err) {
      writeAudit(ctx, rawClawId, EV.CONTRACT_SCAN_FAILED, `claw=${rawClawId}`, `error=${formatErr(err)}`);
      return;
    }

    let recovery: SupervisorRecoveryStore;
    let loaded: Awaited<ReturnType<SupervisorRecoveryStore['load']>>;
    try {
      recovery = deps.recoveryStateFactory(clawFs, rawClawId);
      loaded = await recovery.load();
    } catch (err) {
      ctx.failures.push({ clawId: rawClawId, stage: 'recovery.load', cause: err });
      writeAudit(
        ctx, rawClawId, EV.RECOVERY_STATE_UNREADABLE,
        `claw=${rawClawId}`, `error=${formatErr(err)}`,
      );
      return;
    }
    if (loaded.kind === 'unreadable') {
      writeAudit(
        ctx, rawClawId, EV.RECOVERY_STATE_UNREADABLE,
        `claw=${rawClawId}`, `error=${loaded.reason}`,
      );
      return;
    }
    const previous = loaded.kind === 'scheduled' ? loaded.state : undefined;

    // 成功屏障已有持久提交，即使 load 返回后取消也只清理，绝不重放动作。
    if (previous?.status === 'action_succeeded') {
      await clearRecovery(rawClawId, previous, recovery, ctx, 'pending_clear', true);
      return;
    }
    if (deps.signal?.aborted) return;
    if (previous && ctx.now() < previous.next_attempt_at) {
      writeAudit(
        ctx, rawClawId, EV.RECOVERY_DEFERRED,
        `claw=${rawClawId}`,
        `attempt=${previous.attempt}`,
        `next_attempt_at=${previous.next_attempt_at}`,
        `circuit=${previous.circuit}`,
      );
      return;
    }

    let live: ReturnType<ExecutorSupervisorDeps['liveness']>;
    try {
      live = deps.liveness(rawClawId);
    } catch (err) {
      writeAudit(ctx, rawClawId, EV.LIVENESS_PROBE_FAILED, `claw=${rawClawId}`, `error=${formatErr(err)}`);
      return;
    }

    switch (live.kind) {
      case 'alive': {
        const observedAt = ctx.now();
        const evidenceCols = (hb?: ReturnType<ExecutorSupervisorDeps['readHeartbeat']>): string[] => [
          `live_generation=${live.generationId ?? 'unknown'}`,
          `live_pid=${live.pid}`,
          `live_start_time=${live.startTime ?? 'unknown'}`,
          `heartbeat_generation=${hb?.kind === 'ok' ? hb.generationId : 'unknown'}`,
          `heartbeat_pid=${hb?.kind === 'ok' ? hb.pid : 'unknown'}`,
          `heartbeat_start_time=${hb?.kind === 'ok' ? hb.startTime : 'unknown'}`,
          `heartbeat_ts=${hb?.kind === 'ok' ? hb.ts : 'unknown'}`,
          `observed_at=${observedAt}`,
        ];
        const auditUnknown = (
          reason: string,
          hb?: ReturnType<ExecutorSupervisorDeps['readHeartbeat']>,
          error?: unknown,
        ): void => {
          writeAudit(
            ctx, rawClawId, EV.HEARTBEAT_UNKNOWN,
            `claw=${rawClawId}`,
            `reason=${reason}`,
            ...evidenceCols(hb),
            ...(error !== undefined ? [`error=${formatErr(error)}`] : []),
          );
        };

        let hb: ReturnType<ExecutorSupervisorDeps['readHeartbeat']>;
        try {
          hb = deps.readHeartbeat(rawClawId);
        } catch (err) {
          auditUnknown('read_failed', undefined, err);
          return;
        }
        if (hb.kind !== 'ok') {
          auditUnknown(hb.kind, hb, hb.kind === 'corrupt' ? hb.reason : undefined);
          return;
        }
        if (
          live.generationId === undefined
          || live.startTime === undefined
          || hb.generationId !== live.generationId
          || hb.pid !== live.pid
          || hb.startTime !== live.startTime
        ) {
          auditUnknown('identity_mismatch_or_missing', hb);
          return;
        }
        if (hb.ts > observedAt) {
          auditUnknown('future_timestamp', hb);
          return;
        }
        if (observedAt - hb.ts > deps.heartbeatStaleTimeoutMs) {
          writeAudit(
            ctx, rawClawId, EV.HEARTBEAT_STALE,
            `claw=${rawClawId}`,
            `now=${observedAt}`,
            `stale_timeout_ms=${deps.heartbeatStaleTimeoutMs}`,
            ...evidenceCols(hb),
          );
          await restartOne(rawClawId, previous, recovery, ctx);
          return;
        }

        // open circuit 不是永久放弃：已观察到健康进程，收敛旧 intent。
        if (previous) {
          await clearRecovery(rawClawId, previous, recovery, ctx, 'observed_healthy', false);
        }
        return;
      }
      case 'dead':
      case 'absent':
        // open + 到期 + liveness 可用 = capped 半开探测；unknown 不会走到这里。
        await ensureOne(rawClawId, live.kind, previous, recovery, ctx);
        return;
      case 'malformed':
      case 'probe_unavailable':
        writeAudit(ctx, rawClawId, EV.SKIPPED, `claw=${rawClawId}`, `reason=${live.kind}`);
        return;
      default: {
        const _exhaustive: never = live;
        return _exhaustive;
      }
    }
  } catch (err) {
    ctx.failures.push({ clawId: rawClawId, stage: 'internal_error', cause: err });
    writeAudit(
      ctx, rawClawId, EV.SKIPPED,
      `claw=${rawClawId}`, 'reason=internal_error', `error=${formatErr(err)}`,
    );
  }
}

async function ensureOne(
  rawClawId: string,
  trigger: 'dead' | 'absent',
  previous: SupervisorRecoveryState | undefined,
  recovery: SupervisorRecoveryStore,
  ctx: TickContext,
): Promise<void> {
  // 最后 gate 与动作调用之间不得插入 callback / await。
  if (ctx.deps.signal?.aborted) return;
  let outcome: Awaited<ReturnType<ExecutorSupervisorDeps['ensureDaemon']>>;
  try {
    outcome = await ctx.deps.ensureDaemon(rawClawId);
  } catch (err) {
    const audited = writeAudit(
      ctx, rawClawId, EV.START_FAILED,
      `claw=${rawClawId}`, `trigger=${trigger}`, `error=${formatErr(err)}`,
    );
    const recovered = await recordFailure(rawClawId, 'ensure', err, previous, recovery, ctx);
    if (!audited || !recovered) {
      ctx.failures.push({ clawId: rawClawId, stage: 'ensure', cause: err });
    }
    return;
  }

  if (outcome.kind === 'suppressed') {
    // Phase 2280 C04: a stopped run intent suppresses recovery. Do not clear
    // the durable recovery state; a later explicit start will be evaluated.
    writeAudit(
      ctx, rawClawId, EV.SKIPPED,
      `claw=${rawClawId}`,
      'reason=intent_stopped',
      `revision=${outcome.revision}`,
    );
    return;
  }

  writeAudit(
    ctx, rawClawId, EV.ENSURED,
    `claw=${rawClawId}`,
    `trigger=${trigger}`,
    `outcome=${outcome.kind}`,
    `pid=${outcome.pid}`,
  );
  await settleActionSuccess(rawClawId, previous, recovery, ctx);
}

function stopOutcomeColumns(stop: StopProcessOutcome): string[] {
  const cols = [`stop_outcome=${stop.kind}`];
  if (stop.kind === 'failed') {
    cols.push(`stop_stage=${stop.stage}`, `stop_reason=${stop.reason}`);
    if (stop.error !== undefined) cols.push(`stop_error=${formatErr(stop.error)}`);
  }
  return cols;
}

async function restartOne(
  rawClawId: string,
  previous: SupervisorRecoveryState | undefined,
  recovery: SupervisorRecoveryStore,
  ctx: TickContext,
): Promise<void> {
  // 一旦 stop 已调用，同次 stop→ensure→状态结算由 Contract 持有到底。
  if (ctx.deps.signal?.aborted) return;
  let stop: StopProcessOutcome;
  try {
    stop = await ctx.deps.stopDaemon(rawClawId);
  } catch (err) {
    const audited = writeAudit(ctx, rawClawId, EV.RESTART_FAILED, `claw=${rawClawId}`, `error=${formatErr(err)}`);
    const recovered = await recordFailure(rawClawId, 'restart', err, previous, recovery, ctx);
    if (!audited || !recovered) {
      ctx.failures.push({ clawId: rawClawId, stage: 'restart.stop', cause: err });
    }
    return;
  }

  const stopCols = stopOutcomeColumns(stop);
  let ensured: Awaited<ReturnType<ExecutorSupervisorDeps['ensureDaemon']>>;
  try {
    ensured = await ctx.deps.ensureDaemon(rawClawId);
  } catch (err) {
    const failure = new Error(
      `restart ensure failed after ${stopCols.join(' ')}`,
      { cause: err },
    );
    const audited = writeAudit(
      ctx, rawClawId, EV.RESTART_FAILED,
      `claw=${rawClawId}`, ...stopCols, `error=${formatErr(failure)}`,
    );
    const recovered = await recordFailure(rawClawId, 'restart', failure, previous, recovery, ctx);
    if (!audited || !recovered) {
      ctx.failures.push({
        clawId: rawClawId,
        stage: `restart.ensure ${stopCols.join(' ')}`,
        cause: err,
      });
    }
    return;
  }

  const restartedAudited = writeAudit(
    ctx, rawClawId, EV.RESTARTED,
    `claw=${rawClawId}`,
    ...stopCols,
    `outcome=${ensured.kind}`,
    `pid=${ensured.pid}`,
  );
  if (!restartedAudited && stop.kind === 'failed') {
    // RESTARTED 未送达时，完整 stop outcome 与其原始错误仍需独立交付。
    ctx.failures.push({
      clawId: rawClawId,
      stage: `restart.stop ${stopCols.join(' ')}`,
      cause: stop.error ?? stop,
    });
  }
  await settleActionSuccess(rawClawId, previous, recovery, ctx);
}

async function settleActionSuccess(
  rawClawId: string,
  previous: SupervisorRecoveryState | undefined,
  recovery: SupervisorRecoveryStore,
  ctx: TickContext,
): Promise<void> {
  if (!previous) return;
  const succeeded: SupervisorRecoveryState = { ...previous, status: 'action_succeeded' };
  if (await saveRecovery(rawClawId, succeeded, recovery, ctx, true)) {
    await clearRecovery(rawClawId, succeeded, recovery, ctx, 'action_succeeded', true);
  }
}

async function recordFailure(
  rawClawId: string,
  intent: SupervisorRecoveryState['intent'],
  error: unknown,
  previous: SupervisorRecoveryState | undefined,
  recovery: SupervisorRecoveryStore,
  ctx: TickContext,
): Promise<boolean> {
  const next = reduceSupervisorFailure(previous, {
    clawId: rawClawId,
    intent,
    now: ctx.now(),
    error: formatErr(error),
  });
  if (!(await saveRecovery(rawClawId, next, recovery, ctx, false))) return false;
  return writeAudit(
    ctx, rawClawId, EV.RECOVERY_SCHEDULED,
    `claw=${rawClawId}`,
    `attempt=${next.attempt}`,
    `next_attempt_at=${next.next_attempt_at}`,
    `circuit=${next.circuit}`,
  );
}

/** false 仅表示 rename 前失败；committed_* 明确按已写入继续 transition。 */
async function saveRecovery(
  rawClawId: string,
  state: SupervisorRecoveryState,
  recovery: SupervisorRecoveryStore,
  ctx: TickContext,
  actionSucceeded: boolean,
): Promise<boolean> {
  try {
    const result = await recovery.save(state);
    if (result.kind !== 'durable') {
      const degradedAudited = writeAudit(
        ctx, rawClawId, EV.RECOVERY_STATE_WRITE_DEGRADED,
        `claw=${rawClawId}`,
        `durability=${result.kind}`,
        `action_succeeded=${actionSucceeded}`,
        `error=${formatErr(result.error)}`,
      );
      if (!degradedAudited) {
        // 已提交事实继续 transition；审计失败不能吞掉原始持久化降级原因。
        ctx.failures.push({
          clawId: rawClawId,
          stage: `recovery.save.${result.kind}`,
          cause: result.error,
        });
      }
    }
    return true;
  } catch (err) {
    ctx.failures.push({ clawId: rawClawId, stage: 'recovery.save', cause: err });
    writeAudit(
      ctx, rawClawId, EV.RECOVERY_STATE_WRITE_FAILED,
      `claw=${rawClawId}`,
      `action_succeeded=${actionSucceeded}`,
      `error=${formatErr(err)}`,
    );
    return false;
  }
}

async function clearRecovery(
  rawClawId: string,
  state: SupervisorRecoveryState,
  recovery: SupervisorRecoveryStore,
  ctx: TickContext,
  reason: 'action_succeeded' | 'pending_clear' | 'observed_healthy',
  actionSucceeded: boolean,
): Promise<void> {
  try {
    await recovery.clear();
  } catch (err) {
    ctx.failures.push({ clawId: rawClawId, stage: 'recovery.clear', cause: err });
    // ENSURED/RESTARTED 已记录动作成功；clear 原错与其次生审计错误分别交付。
    writeAudit(
      ctx, rawClawId, EV.RECOVERY_CLEAR_FAILED,
      `claw=${rawClawId}`,
      `action_succeeded=${actionSucceeded}`,
      `intent=${state.intent}`,
      `attempt=${state.attempt}`,
      `error=${formatErr(err)}`,
    );
    return;
  }
  // clear 已成功；此处审计失败不能被改记成 clear 失败。
  writeAudit(
    ctx, rawClawId, EV.RECOVERY_CLEARED,
    `claw=${rawClawId}`,
    `reason=${reason}`,
    `intent=${state.intent}`,
    `attempt=${state.attempt}`,
  );
}
