/**
 * CronRunner — 轻量调度引擎
 * 独立 setInterval，与 daemon-loop 主循环解耦，支持秒级精度
 */

import { formatErr } from "../../foundation/node-utils/index.js";
import { CRON_AUDIT_EVENTS, type CronAuditEvent } from './audit-events.js';
import { CRON_TICK_INTERVAL_MS } from './constants.js';

/** 由 Cron 消费方实现的最小事件 sink：只接受 Cron 自有审计事件。 */
export interface CronEventSink {
  write(event: CronAuditEvent, ...columns: string[]): void;
}

export type CronSchedule =
  | { type: 'daily'; time: string }       // "HH:MM"，每天固定时刻
  | { type: 'hourly' }                     // 每小时整点
  | { type: 'interval'; ms: number };      // 每 N 毫秒（接收 s/m/h 单位、内部 ms 表示）

type ParseScheduleResult =
  | { ok: true; schedule: CronSchedule }
  | { ok: false; reason: 'invalid_daily_time' | 'invalid_interval' | 'fallback_hourly' };

/** 纯解析、0 audit 副作用。
 * 格式：'hourly' | 'daily:HH:MM' | 'interval:N[smh]'
 *
 * 单位:
 * - 's' = seconds (`interval:30s` → ms=30_000)
 * - 'm' = minutes (`interval:5m` → ms=300_000)
 * - 'h' = hours (`interval:6h` → ms=21_600_000)
 *
 * phase 1216 (r131 B): suffix 严格 enforce、防 phase 793 起 silent drift 复发
 * Phase 28 Step C: 拆 audit 到 thin wrapper (parseSchedule)
 */
function parseScheduleRaw(s: string): ParseScheduleResult {
  if (s === 'hourly') return { ok: true, schedule: { type: 'hourly' } };
  if (s.startsWith('daily:')) {
    const [hh, mm] = s.slice(6).split(':').map(Number);
    if (isNaN(hh) || isNaN(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
      return { ok: false, reason: 'invalid_daily_time' };
    }
    return { ok: true, schedule: { type: 'daily', time: s.slice(6) } };
  }
  if (s.startsWith('interval:')) {
    const match = s.slice(9).match(/^(\d+)([smh])$/);
    if (!match) {
      return { ok: false, reason: 'invalid_interval' };
    }
    const value = parseInt(match[1], 10);
    if (value <= 0) {
      return { ok: false, reason: 'invalid_interval' };
    }
    const multiplier = { s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as 's' | 'm' | 'h'];
    return { ok: true, schedule: { type: 'interval', ms: value * multiplier } };
  }
  return { ok: false, reason: 'fallback_hourly' };
}

/** 将配置字符串解析为 CronSchedule（backward-compat thin wrapper，含 audit）。
 * parseScheduleRaw 是模块内部纯解析 core，仅由本 wrapper 调用；模块外一律经本公开 wrapper 获得解析 + audit 语义。
 */
export function parseSchedule(s: string, sink?: CronEventSink): CronSchedule | null {
  const r = parseScheduleRaw(s);
  if (r.ok) return r.schedule;
  switch (r.reason) {
    case 'invalid_daily_time':
    case 'invalid_interval':
      sink?.write(CRON_AUDIT_EVENTS.PARSE_INVALID, `input=${s}`, `reason=${r.reason}`);
      return null;
    case 'fallback_hourly':
      sink?.write(CRON_AUDIT_EVENTS.PARSE_FALLBACK, `input=${s}`, 'fallback=hourly');
      return { type: 'hourly' };
    default: {
      const _exhaustive: never = r.reason;
      return _exhaustive;
    }
  }
}

export interface CronJob {
  name: string;
  enabled: boolean;
  schedule: CronSchedule | null;
  handler: (signal?: AbortSignal) => Promise<void>;
  /** Per-job timeout: handler 超过此值后 audit + 强制清 running 让下 tick 重试 / undefined 不包 race / 兼容旧 jobs */
  timeoutMs?: number;
}

/** Narrow config slice used by cron job factories; avoids L5 → L6 reverse type import. */
export interface CronJobGlobalConfig<JobName extends string> {
  cron: {
    jobs: Record<JobName, { enabled: boolean; schedule: string }>;
  };
}

export interface CronStopFailure {
  readonly stage: string;
  readonly error: string;
  readonly workRef?: string;
}

export interface CronStopObservation {
  readonly observedAt: string;
  readonly work: 'active' | 'quiesced' | 'unknown';
  readonly pending: readonly string[];
  readonly failures: readonly CronStopFailure[];
  /** Cron 不伪造业务持久任务；业务恢复仍由 handler 自有 artifact 负责。 */
  readonly recoveryRefs: readonly string[];
}

export interface CronStopHandle {
  snapshot(): CronStopObservation;
  /** 只在真实 handler、错误记录和 runner 收尾结束后完成，不受 stop() 的观察期限影响。 */
  readonly completion: Promise<CronStopObservation>;
}

/**
 * Cron handler timeout 后视为 stuck 的 tick 阈值.
 * Derivation: timeout 后 10 ticks（≈ 10s @ 1s cron tick）仍 cancelling 视为 handler 永挂;
 * 触发 fail-loud audit + 释 inflight slot 给后续 schedule.
 * 配 CRON_TICK_INTERVAL_MS=1000、总 stuck detection budget = CANCELLING_STUCK_TICKS × tick_ms ≈ 10s.
 */
const CANCELLING_STUCK_TICKS = 10;

interface CronWork {
  readonly job: string;
  readonly runKey: string;
  readonly ref: string;
  readonly startTs: number;
  readonly failures: CronStopFailure[];
  handlerPromise: Promise<void> | null;
  controller: AbortController | null;
  timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  timeoutFiredAt: number;
  timedOut: boolean;
  stopObservationExpired: boolean;
  done: boolean;
  unknown: boolean;
}

interface CronStopState {
  readonly works: readonly CronWork[];
  readonly failures: CronStopFailure[];
  readonly handle: CronStopHandle;
  readonly resolveCompletion: (observation: CronStopObservation) => void;
  remaining: number;
  finalObservation: CronStopObservation | null;
}

/**
 * Cron 调度器、**stateless** 设计（D4 显式豁免、详 `design/modules/l2a_cron.md §4`）。
 *
 * 所有运行时状态（`lastRunKey`、`running`、`cancelling`、`cancellingTicks`、
 * `inflightWork`、`_initialScanDone` 等）在**进程内存**、**0 磁盘 artifact**。
 *
 * Daemon 重启行为：
 * - `lastRunKey` 重置 → 重启时刻跨 daily 目标的 job 会重新触发（去重靠新累积 lastRunKey）
 * - `_initialScanDone` 重置 → F5 startup-scan guard 仅在进程生命周期内有效
 *
 * **Handler 必须 idempotent 的契约**：cross-restart 安全靠 handler 自身幂等性
 * + 各 job 自治 cooldown（如 dream `.random-dream-state.json`、`.deep-dream-state.json`）
 * 兜底。框架不在 runner 层提供 cross-restart dedup。
 *
 * D4 豁免理由（详 design）：(a) jobs 设计为幂等 (b) cron 重启场景罕见
 * (c) 落盘 lastRunKey 引入 fs 依赖收益不抵成本。
 */
export class CronRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** phase 545: 防 stop 二次调用重 drain 30s（与 Runtime._stopped phase 522 同模式）*/
  private _stopped = false;
  private lastRunKey = new Map<string, string>(); // jobName → runKey
  private running = new Set<string>();            // 防止同一 job 重叠执行
  private cancelling = new Set<string>();         // timeout 已发但 handler 真 settle 前的二态
  private cancellingTicks = new Map<string, number>(); // job → tick 计数（cancelling 期间）
  // 先登记 CronWork，再调用 handler；raw Promise 与 runner 收尾共用同一槽。
  private inflightWork = new Map<string, CronWork>();
  private stopState: CronStopState | null = null;
  // 登记失败时 handler 尚未启动，槽无法进入 inflightWork；失败仍须由后续 stop 观察。
  private unaffiliatedFailures: CronStopFailure[] = [];
  // phase 946 (audit-2026-05-15 gap.7): AbortController for handler cooperative cancellation
  private abortController = new AbortController();
  // phase 1232 r132 C: per-job AbortController for真 abort on timeout / stuck
  private _activeAbortControllers = new Map<string, AbortController>();
  // F5: per-job initial scan guard to prevent daily double-fire on daemon restart
  private _initialScanDone = new Set<string>();
  // Phase 1073: cancelling 期间超过 stuck 阈值仍未 settle 的 job 标记为 degraded，
  // 在 handler 真实 settle 后仍阻塞同名后续调度，防止并发写相同资源。
  private stuckJobs = new Set<string>();

  constructor(
    private readonly jobs: CronJob[],
    private readonly sink: CronEventSink,
  ) {}

  /** 启动调度器，tickIntervalMs 决定检查粒度（默认 1 秒）；关闭请求后永久封闭。 */
  start(tickIntervalMs = CRON_TICK_INTERVAL_MS): void {
    if (this._stopped || this.timer) return;
    this.timer = setInterval(() => this.tick(), tickIntervalMs);
    this.sink.write(CRON_AUDIT_EVENTS.RUNNER_STARTED, `jobs=${this.jobs.length}`);
  }

  /** 同步封闭准入并公布唯一完成句柄；这里不等待任何 handler。 */
  requestStop(): CronStopHandle {
    if (this.stopState) return this.stopState.handle;
    this._stopped = true;

    const requestFailures: CronStopFailure[] = [];
    if (this.timer) {
      try {
        clearInterval(this.timer);
      } catch (error) {
        requestFailures.push({ stage: 'timer_clear', error: formatErr(error) });
      }
      this.timer = null;
    }

    const works = [...this.inflightWork.values()];
    let resolveCompletion!: (observation: CronStopObservation) => void;
    const completion = new Promise<CronStopObservation>(resolve => {
      resolveCompletion = resolve;
    });
    let state!: CronStopState;
    const handle: CronStopHandle = {
      snapshot: () => this.snapshotStop(state),
      completion,
    };
    state = {
      works,
      failures: requestFailures,
      handle,
      resolveCompletion,
      remaining: works.filter(work => !work.done).length,
      finalObservation: null,
    };
    // 必须在 abort 触发任何同步重入前发布同一 handle。
    this.stopState = state;

    try {
      this.abortController.abort();
    } catch (error) {
      // silent: shared abort failure is retained in the stop observation.
      this.recordFailure('shared_abort', error);
    }
    for (const [jobName, controller] of this._activeAbortControllers) {
      const work = works.find(candidate => candidate.job === jobName && !candidate.done);
      try {
        controller.abort();
      } catch (error) {
        // silent: handler abort failure is retained with its work reference.
        this.recordFailure('handler_abort', error, work);
      }
    }

    if (state.remaining === 0) this.completeStop(state);
    return handle;
  }

  /** 有界观察同一次 requestStop；到期只返回快照，不解除真实 handler 的持有。 */
  async stop(drainTimeoutMs = 30_000): Promise<CronStopObservation> {
    const handle = this.requestStop();
    const current = handle.snapshot();
    if (current.work !== 'active') return current;

    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>(resolve => {
      drainTimer = setTimeout(() => resolve('timeout'), drainTimeoutMs);
    });
    let winner: CronStopObservation | 'timeout';
    try {
      winner = await Promise.race([handle.completion, timeoutPromise]);
    } finally {
      if (drainTimer !== undefined) clearTimeout(drainTimer);
    }
    if (winner !== 'timeout') return winner;

    const state = this.stopState;
    if (state) {
      for (const work of state.works) {
        if (!work.done) work.stopObservationExpired = true;
      }
    }
    this.writeAudit(
      CRON_AUDIT_EVENTS.RUNNER_DRAIN_TIMEOUT,
      [`running=${[...this.running].join(',')}`, `timeout_ms=${drainTimeoutMs}`],
      undefined,
      'drain_timeout_audit',
    );
    this.writeAudit(
      CRON_AUDIT_EVENTS.RUNNER_STOP_OBSERVATION,
      this.observationColumns(handle.snapshot(), 'drain_timeout'),
      undefined,
      'stop_observation_audit',
    );
    // 若观察事件自身失败，返回结果也必须包含该失败。
    return handle.snapshot();
  }

  /**
   * @internal Test entry + production setInterval 内部调用入口；外部 caller 不应直接调用。
   * 供测试用：手动触发一次检查（test 模拟 setInterval tick）
   */
  tick(): void {
    if (this._stopped) return;
    const now = new Date();
    // Phase 1073: cancelling 中 job tick 计数仅用于 stuck 检测 + audit。
    // 关键：cancelling 不再因 tick 计数被删除；只有 handler Promise 真实 settle
    // （fulfilled 或 rejected）后，settle 回调才会清理 cancelling。在 settle 前，
    // 同名 job 因 cancelling.has(job) 被跳过，避免旧 handler 与新 handler 并发。
    for (const name of this.cancelling) {
      const ticks = (this.cancellingTicks.get(name) ?? 0) + 1;
      this.cancellingTicks.set(name, ticks);
      if (ticks >= CANCELLING_STUCK_TICKS && !this.stuckJobs.has(name)) {
        const job = this.jobs.find(j => j.name === name);
        this.sink.write(CRON_AUDIT_EVENTS.HANDLER_STUCK,
          `job=${name}`,
          `ticks=${ticks}`,
          `timeout_ms=${job?.timeoutMs ?? 'unknown'}`,
        );
        this.stuckJobs.add(name);
      }
    }
    for (const job of this.jobs) {
      // A handler can synchronously request session shutdown. Recheck admission
      // for every job so the next job cannot escape the already-published handle.
      if (this._stopped) break;
      if (!job.enabled) continue;
      if (job.schedule === null) continue; // invalid schedule — skip registration (G3)
      if (this.running.has(job.name) || this.cancelling.has(job.name) || this.stuckJobs.has(job.name)) continue; // 上次还没跑完 / cancelling 中 / 已 degraded，跳过
      // F5: daily first-tick guard — skip if daemon started before target time
      if (job.schedule.type === 'daily' && !this._initialScanDone.has(job.name)) {
        const [h, m] = job.schedule.time.split(':').map(Number);
        const targetMin = h * 60 + m;
        const nowMin = now.getHours() * 60 + now.getMinutes();
        this._initialScanDone.add(job.name);
        if (nowMin < targetMin) continue; // skip until target time
      }
      const key = this.computeRunKey(now, job.schedule);
      if (this.lastRunKey.get(job.name) === key) continue;
      this.lastRunKey.set(job.name, key);
      this.running.add(job.name);

      const work: CronWork = {
        job: job.name,
        runKey: key,
        ref: `job=${job.name};run_key=${key}`,
        startTs: Date.now(),
        failures: [],
        handlerPromise: null,
        controller: null,
        timeoutTimer: undefined,
        timeoutFiredAt: 0,
        timedOut: false,
        stopObservationExpired: false,
        done: false,
        unknown: false,
      };
      try {
        // 强制顺序：槽先对 requestStop 可见，再创建 controller / 调用 handler。
        this.inflightWork.set(work.ref, work);
      } catch (registrationError) {
        this.recordFailure('handler_registration', registrationError, work);
        this.writeAudit(
          CRON_AUDIT_EVENTS.JOB_ERROR,
          [`job=${job.name}`, `run_key=${key}`, `error=${formatErr(registrationError)}`, 'context=registration'],
          work,
          'job_error_audit',
        );
        this.attemptWork(work, 'handler_registration_cleanup', () => {
          this.running.delete(job.name);
        });
        work.done = true;
        this.unaffiliatedFailures.push(...work.failures);
        continue;
      }

      let handlerPromise: Promise<void>;
      try {
        const jobController = new AbortController();
        work.controller = jobController;
        this._activeAbortControllers.set(job.name, jobController);
        handlerPromise = job.handler(jobController.signal);
        work.handlerPromise = handlerPromise;
      } catch (syncErr) {
        // 同步 throw 与异步 reject 进入同一真实完成槽，且立即挂 rejection handler。
        handlerPromise = Promise.reject(syncErr);
        work.handlerPromise = handlerPromise;
      }

      if (job.timeoutMs !== undefined) {
        const timeoutMs = job.timeoutMs;
        try {
          work.timeoutTimer = setTimeout(() => this.onJobTimeout(work, timeoutMs), timeoutMs);
        } catch (timerError) {
          // silent: timer setup failure is retained with the handler work observation.
          this.recordFailure('handler_timeout_timer', timerError, work);
        }
      }

      // 不用 catch().finally() 制造无人观察的新 rejected Promise；完成由 settleWork 统一交付。
      handlerPromise.then(
        () => this.settleWork(work, false),
        error => this.settleWork(work, true, error),
      );
    }
  }

  private onJobTimeout(work: CronWork, timeoutMs: number): void {
    if (work.done || work.timedOut) return;
    work.timedOut = true;
    work.timeoutFiredAt = Date.now();
    this.writeAudit(
      CRON_AUDIT_EVENTS.HANDLER_TIMEOUT,
      [`job=${work.job}`, `run_key=${work.runKey}`, `timeout_ms=${timeoutMs}`],
      work,
      'handler_timeout_audit',
    );
    // 保留既有 timeout/cancelling 策略；这里的每个失败都不能阻断其余清理。
    this.attemptWork(work, 'timeout_running_cleanup', () => {
      this.running.delete(work.job);
    });
    this.attemptWork(work, 'timeout_cancelling_mark', () => {
      this.cancelling.add(work.job);
    });
    this.attemptWork(work, 'timeout_cancelling_ticks_mark', () => {
      this.cancellingTicks.set(work.job, 0);
    });
    const controller = this._activeAbortControllers.get(work.job);
    if (!controller) return;
    try {
      controller.abort();
      this.writeAudit(
        CRON_AUDIT_EVENTS.HANDLER_ABORTED,
        [`job=${work.job}`, `run_key=${work.runKey}`, 'context=timeout'],
        work,
        'handler_abort_audit',
      );
    } catch (error) {
      // silent: timeout abort failure is retained with the handler work observation.
      this.recordFailure('timeout_abort', error, work);
    }
  }

  /** raw handler settle 只是输入；完成槽还覆盖错误记录、controller 与状态清理。 */
  private settleWork(work: CronWork, failed: boolean, error?: unknown): void {
    if (work.done) return;
    if (work.timeoutTimer !== undefined) {
      this.attemptWork(work, 'handler_timeout_timer_cleanup', () => {
        if (work.timeoutTimer !== undefined) clearTimeout(work.timeoutTimer);
      });
      work.timeoutTimer = undefined;
    }

    if (failed) {
      this.recordFailure('handler', error, work);
      const columns = [
        `job=${work.job}`,
        `run_key=${work.runKey}`,
        `error=${formatErr(error)}`,
      ];
      if (work.timedOut) columns.push('context=late_after_timeout');
      this.writeAudit(CRON_AUDIT_EVENTS.JOB_ERROR, columns, work, 'job_error_audit');
    } else if (work.timedOut) {
      this.writeAudit(
        CRON_AUDIT_EVENTS.JOB_LATE_SETTLED,
        [`job=${work.job}`, `run_key=${work.runKey}`, `late_settle_ms=${Date.now() - work.timeoutFiredAt}`],
        work,
        'job_late_settled_audit',
      );
    }

    this.attemptWork(work, 'running_cleanup', () => {
      this.running.delete(work.job);
    });
    this.attemptWork(work, 'controller_cleanup', () => {
      this._activeAbortControllers.delete(work.job);
    });
    if (work.timedOut) {
      this.attemptWork(work, 'cancelling_cleanup', () => {
        this.cancelling.delete(work.job);
      });
      this.attemptWork(work, 'cancelling_ticks_cleanup', () => {
        this.cancellingTicks.delete(work.job);
      });
      let recovered = false;
      this.attemptWork(work, 'stuck_cleanup', () => {
        if (this.stuckJobs.has(work.job)) {
          this.stuckJobs.delete(work.job);
          recovered = true;
        }
      });
      if (recovered) {
        this.writeAudit(
          CRON_AUDIT_EVENTS.HANDLER_RECOVERED_AFTER_STUCK,
          [`job=${work.job}`, `run_key=${work.runKey}`],
          work,
          'handler_recovered_audit',
        );
      }
    }

    // 只有上述 runner 收尾全部结束后才从活动持有中注销。
    work.done = true;
    try {
      this.inflightWork.delete(work.ref);
    } catch (cleanupError) {
      // silent: inflight cleanup failure is retained and marks the work unknown.
      work.unknown = true;
      this.recordFailure('inflight_cleanup', cleanupError, work);
    }

    if (work.stopObservationExpired) {
      const lateColumns = [
        `job=${work.job}`,
        `run_key=${work.runKey}`,
        `outcome=${failed ? 'err' : 'settled'}`,
      ];
      if (failed) lateColumns.push(`error=${formatErr(error)}`);
      else lateColumns.push(`elapsed_ms=${Date.now() - work.startTs}`);
      this.writeAudit(
        CRON_AUDIT_EVENTS.RUNNER_DRAIN_LATE_SETTLE,
        lateColumns,
        work,
        'drain_late_settle_audit',
      );
      const state = this.stopState;
      if (state) {
        this.writeAudit(
          CRON_AUDIT_EVENTS.RUNNER_STOP_LATE_STATE,
          this.observationColumns(this.buildObservation(state), 'late_settle'),
          work,
          'stop_late_state_audit',
        );
      }
    }
    this.onWorkDone(work);
  }

  private onWorkDone(work: CronWork): void {
    const state = this.stopState;
    if (!state || state.finalObservation || !state.works.includes(work)) return;
    state.remaining -= 1;
    if (state.remaining === 0) this.completeStop(state);
  }

  private completeStop(state: CronStopState): void {
    if (state.finalObservation || state.remaining !== 0) return;
    this.writeAudit(CRON_AUDIT_EVENTS.RUNNER_STOPPED, [`jobs=${this.jobs.length}`], undefined, 'stop_audit');
    this.writeAudit(
      CRON_AUDIT_EVENTS.RUNNER_STOP_OBSERVATION,
      this.observationColumns(this.buildObservation(state), 'completion'),
      undefined,
      'stop_observation_audit',
    );
    // 完成观察自身的 sink 失败也进入最终交付。
    state.finalObservation = this.buildObservation(state);
    state.resolveCompletion(state.finalObservation);
  }

  private snapshotStop(state: CronStopState): CronStopObservation {
    return state.finalObservation
      ? this.cloneObservation(state.finalObservation)
      : this.buildObservation(state);
  }

  private buildObservation(state: CronStopState): CronStopObservation {
    const pending = state.works
      .filter(work => !work.done || work.unknown)
      .map(work => work.ref);
    const failures = [
      ...this.unaffiliatedFailures,
      ...state.failures,
      ...state.works.flatMap(work => work.failures),
    ];
    const hasActive = state.works.some(work => !work.done);
    const hasUnknown = state.works.some(work => work.unknown);
    return {
      observedAt: new Date().toISOString(),
      work: hasActive ? 'active' : hasUnknown ? 'unknown' : 'quiesced',
      pending,
      failures: failures.map(failure => ({ ...failure })),
      recoveryRefs: [],
    };
  }

  private cloneObservation(observation: CronStopObservation): CronStopObservation {
    return {
      ...observation,
      pending: [...observation.pending],
      failures: observation.failures.map(failure => ({ ...failure })),
      recoveryRefs: [...observation.recoveryRefs],
    };
  }

  private observationColumns(observation: CronStopObservation, reason: string): string[] {
    return [
      `observed_at=${observation.observedAt}`,
      `work=${observation.work}`,
      `pending=${observation.pending.join(',')}`,
      `reason=${reason}`,
      ...observation.failures.map(failure =>
        `failure=${failure.stage}:${failure.error}${failure.workRef ? `:${failure.workRef}` : ''}`
      ),
    ];
  }

  private writeAudit(
    event: CronAuditEvent,
    columns: string[],
    work: CronWork | undefined,
    failureStage: string,
  ): void {
    try {
      this.sink.write(event, ...columns);
    } catch (error) {
      // silent: audit sink failure is retained in the cron stop observation.
      this.recordFailure(failureStage, error, work);
    }
  }

  private recordFailure(stage: string, error: unknown, work?: CronWork): void {
    const failure: CronStopFailure = {
      stage,
      error: formatErr(error),
      ...(work ? { workRef: work.ref } : {}),
    };
    if (work) work.failures.push(failure);
    else if (this.stopState) this.stopState.failures.push(failure);
    else this.unaffiliatedFailures.push(failure);
  }

  private attemptWork(work: CronWork, stage: string, action: () => void): void {
    try {
      action();
    } catch (error) {
      // silent: cleanup failure is retained with the handler work observation.
      this.recordFailure(stage, error, work);
    }
  }

  private computeRunKey(now: Date, schedule: CronSchedule): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    const date = now.toISOString().slice(0, 10); // "YYYY-MM-DD"
    switch (schedule.type) {
      case 'daily': {
        const [h, m] = schedule.time.split(':').map(Number);
        // 当前时间 >= 目标时刻 → 今日 key；否则 pending
        const nowMin = now.getHours() * 60 + now.getMinutes();
        const targetMin = h * 60 + m;
        return nowMin >= targetMin ? date : `${date}-pending`;
      }
      case 'hourly':
        return `${date}T${pad(now.getHours())}`;
      case 'interval': {
        const startOfDay = new Date(now);
        startOfDay.setHours(0, 0, 0, 0);
        const elapsedMs = now.getTime() - startOfDay.getTime();
        const block = Math.floor(elapsedMs / schedule.ms);
        return `${date}-${block}`;
      }
      default: {
        // phase 364 D1 (review-2026-06-13): exhaustive 守 CronSchedule variant
        const _exhaustive: never = schedule;
        throw new Error(`computeRunKey: unhandled CronSchedule variant: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }
}

/**
 * 构造并启动 CronRunner（phase 1445 Step D 裁定②：start 内化进工厂）。
 * `tickMs` 经工厂参数传入（默认 `CRON_TICK_INTERVAL_MS`）、工厂内自动 `start(tickMs)`；
 * `start()` 幂等（重复调用不建第二个 timer）；`stop()` 是有界观察，`requestStop()` 交付真实完成。
 */
export function createCronRunner(jobs: CronJob[], sink: CronEventSink, tickMs = CRON_TICK_INTERVAL_MS): CronRunner {
  const runner = new CronRunner(jobs, sink);
  runner.start(tickMs);
  return runner;
}
