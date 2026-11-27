/**
 * @module L6.Daemon
 * @layer L6 进程边界（Daemon 事件循环）
 * @depends L1.FileSystem, L2.AuditLog, L2.FileWatcher, L5.EventLoop
 * @consumers L6.Daemon
 * @contract design/modules/l6_daemon.md
 *
 * 通用 daemon 事件循环 — motion 和 claw 共用。
 * 进程级职责：心跳、interrupt watcher、启动检查。
 * 轮次调度逻辑全部委托 L5.EventLoop。
 */

import * as path from 'path';
import { formatErr } from "../foundation/node-utils/index.js";
import type { FileSystem } from '../foundation/fs/index.js';
import type { AuditLog } from '../foundation/audit/index.js';
import { createHourlyHeartbeatAccumulator } from '../foundation/audit/index.js';
import { DAEMON_AUDIT_EVENTS } from './audit-events.js';
import { createInterruptWatcher } from './interrupt-watcher.js';
import {
  DAEMON_STATE_DIR,
  STARTUP_CHECK_TS_FILE,
  MAX_LOOP_FATAL_RESTARTS,
  LOOP_FATAL_BACKOFF_INITIAL_MS,
  LOOP_FATAL_BACKOFF_MAX_MS,
} from './constants.js';
import { writeDaemonHeartbeat } from './heartbeat-fact.js';
import type { DaemonTurnStateStore } from './turn-state.js';
import type { Watcher, WatcherFactory } from '../foundation/file-watcher/index.js';
import type { Heartbeat } from '../core/heartbeat/index.js';
import { notifyInbox, createInboxReader } from '../foundation/messaging/index.js';
import { classifyStartupCheckCooldown, startupCheckEnvironmentEligible } from './startup-check.js';
import { startupCheckMessage } from '../templates/messages/index.js';
import {
  INTERRUPT_POLL_MAX_ERRORS,
  INTERRUPT_POLL_RECOVERY_BACKOFF_MS,
  INTERRUPT_POLL_WARN_EVERY,
} from './constants.js';
import type { EventLoop } from '../core/event-loop/index.js';

/** motion 专用扩展（claw daemon 整体省略此组） */
interface DaemonMotionExtensions {
  heartbeat?: Heartbeat;
}

/**
 * phase 1794: startup check typed delivery outcome（daemon-owned）。
 * 仅 timestamp 持久化与 inbox 投递均确认才 `fired`；任一阶段失败返回
 * `pending_retry`（stage + 原始 error 证据），下 tick 重试——不再以进程
 * boolean 作先行锁抑制重试。`not_eligible` 保留原 once-per-process 语义。
 */
export type StartupCheckOutcome =
  | { kind: 'fired'; timestampMs: number }
  | { kind: 'not_eligible' }
  | { kind: 'pending_retry'; stage: 'timestamp' | 'notify'; error: string };

export interface StartupCheckDeliveryDeps {
  agentFs: FileSystem;
  clawFs: FileSystem;
  agentDir: string;
  audit: AuditLog;
}

/**
 * phase 1838: startup check 投递确认——以本次消息的真实记录为准。
 *
 * - 关联身份 = 已成功写入的 `startup_check_ts`（`String(tsCommittedMs)`），经 Messaging
 *   `createInboxReader(...).findByExtraMeta('startup_check_ts', ...)` 扫
 *   pending/inflight/done（Infinity 窗口）确认；不猜文件名、不读 envelope id。
 * - timestamp 已提交但 notify 未确认时保留 tsCommittedMs：下 tick 只重试 notify，
 *   不重写 timestamp（防 cooldown 基线漂移）；重试 bypass eligibility 重评估
 *   （startup_check_ts 刚提交、cooldown 必未过，重评估会把 pending_retry 误判为 not_eligible）。
 * - notifyInbox 内部 best-effort 不抛出（INBOX_WRITE_FAILED 已由其 audit）——
 *   投递结论只靠写后查询：命中才 fired；查询抛错 = 未知 → pending_retry，
 *   既不盲发也不误 fired。
 * - `firedOutcome` 是已确认磁盘消息的进程内派生缓存（不是先行成功锁）；
 *   未确认前失败/移动/failed 均不视为成功证据，允许重发。
 * - reader 只读：不 init（避免 reconcile inflight）、不 drain/ack。
 */
export function createStartupCheckDelivery(deps: StartupCheckDeliveryDeps): {
  deliver: () => Promise<StartupCheckOutcome>;
} {
  const { agentFs, clawFs, agentDir, audit } = deps;
  let tsCommittedMs: number | null = null;
  let firedOutcome: Extract<StartupCheckOutcome, { kind: 'fired' }> | null = null;
  const reader = createInboxReader(agentFs, audit, '.');

  /** owner 查询适配：命中/未命中/未知（I/O 错误保留 owner 原始错误，不冒充结论）。 */
  type LookupResult = { kind: 'present' } | { kind: 'absent' } | { kind: 'unknown'; error: string };
  const lookup = async (ts: number): Promise<LookupResult> => {
    try {
      const hit = await reader.findByExtraMeta(
        'startup_check_ts',
        String(ts),
        { includeDoneWithinMs: Number.POSITIVE_INFINITY },
      );
      return hit ? { kind: 'present' } : { kind: 'absent' };
    } catch (err) {
      return { kind: 'unknown', error: formatErr(err) };
    }
  };

  const retry = (op: string, ts: number, error: string): StartupCheckOutcome => ({
    kind: 'pending_retry',
    stage: 'notify',
    error: `op=${op} startup_check_ts=${ts} ${error}`,
  });

  const deliver = async (): Promise<StartupCheckOutcome> => {
    if (firedOutcome !== null) return firedOutcome;
    if (tsCommittedMs === null) {
      if (!startupCheckEnvironmentEligible(agentFs, audit)) return { kind: 'not_eligible' };
      const cooldown = classifyStartupCheckCooldown(agentFs, audit);
      if (cooldown.kind === 'fresh') {
        // phase 1873 Step H（daemon-startup-check-nonatomic-delivery）：fresh ts 须经
        // 消息证据调和——上一进程若崩溃于「ts 已提交、消息未投递」，重启不得被 cooldown
        // 静默压制。证据存在 → 正常压制（已投递）；缺失 → 视为未完成投递 → 重投递。
        const evidence = await lookup(cooldown.ts);
        if (evidence.kind === 'unknown') return retry('cooldown-evidence', cooldown.ts, evidence.error);
        if (evidence.kind === 'present') return { kind: 'not_eligible' };
        audit.write(
          DAEMON_AUDIT_EVENTS.STARTUP_CHECK_TS_WITHOUT_DELIVERY,
          `startup_check_ts=${cooldown.ts}`,
          `reason=timestamp_without_delivery`,
        );
        // 复用既有 ts 作关联身份 → 后续 pre/post 查询与投递确认幂等（不重复写消息）。
        tsCommittedMs = cooldown.ts;
      } else {
        const tsMs = Date.now();
        try {
          // phase 1873 Step G: 状态归 daemon-owned 路径（原写 PM status/）。
          agentFs.ensureDirSync(DAEMON_STATE_DIR);
          agentFs.writeAtomicSync(path.join(DAEMON_STATE_DIR, STARTUP_CHECK_TS_FILE), String(tsMs));
        } catch (err) {
          return { kind: 'pending_retry', stage: 'timestamp', error: formatErr(err) };
        }
        tsCommittedMs = tsMs;
      }
    }
    const ts = tsCommittedMs;

    // 当前关联值已命中（含上轮写盘后抛错 / 消息已移 inflight/done）→ 确认不重发
    const before = await lookup(ts);
    if (before.kind === 'unknown') return retry('pre-query', ts, before.error);
    if (before.kind === 'present') {
      firedOutcome = { kind: 'fired', timestampMs: ts };
      return firedOutcome;
    }

    notifyInbox(clawFs, {
      clawRoot: agentDir,
      type: 'startup_check',
      source: 'daemon',
      priority: 'high',
      body: startupCheckMessage(),
      metadata: { startup_check_ts: String(ts) },
    }, audit);

    // post-condition：真实记录确认投递（notifyInbox 不抛出、只能靠证据核实）
    const after = await lookup(ts);
    if (after.kind === 'unknown') return retry('post-query', ts, after.error);
    if (after.kind === 'absent') {
      return retry('post-query', ts, 'startup_check message absent after notifyInbox');
    }
    firedOutcome = { kind: 'fired', timestampMs: ts };
    return firedOutcome;
  };

  return { deliver };
}

export interface DriverStopFailure {
  readonly stage: string;
  readonly error: string;
  readonly workRef?: string;
}

/** A non-I/O snapshot of work owned by the daemon driver, excluding its fatal control callback. */
export interface DriverStopObservation {
  readonly observedAt: string;
  readonly work: 'active' | 'quiesced' | 'unknown';
  readonly pending: readonly string[];
  readonly failures: readonly DriverStopFailure[];
  readonly recoveryRefs: readonly string[];
}

export interface DriverStopHandle {
  snapshot(): DriverStopObservation;
  /** Resolves only after accepted driver calls and their finally/error handling have finished. */
  readonly completion: Promise<DriverStopObservation>;
}

export interface DriverHandle {
  readonly promise: Promise<void>;
  stop(): void;
  requestStop(): DriverStopHandle;
}

interface DaemonLoopOptions {
  // 核心驱动
  fsFactory: (baseDir: string) => FileSystem;
  eventLoop: EventLoop;
  agentDir: string;          // agent root directory (listens for interrupt signals)
  clawId: string;            // agent identifier (kebab-case)
  label: string;             // log prefix, e.g. '[motion daemon]' or '[daemon]'
  audit: AuditLog;           // audit sink
  /**
   * phase 1873 Step I: fatal 恢复预算耗尽时的收束回调（daemon 注入 =
   * gracefulShutdown + audit flush + exit(1)）；缺省 process.exit(1)。
   */
  onFatalExhausted?: (info: { consecutive: number }) => Promise<void>;

  // motion 专用扩展（claw 整体省略）
  motion?: DaemonMotionExtensions;
  /** Phase 2135 Step B：liveness 成功时刷新长 turn 的持久状态新鲜度。 */
  turnState?: Pick<DaemonTurnStateStore, 'refreshActive'>;
  /** 与 generation activation 同一次 capture 的身份；缺失时心跳写失败并审计。 */
  heartbeatIdentity?: { generationId: string; startTime: string };

  /** watcher factory。测试可注入 fake 避免真实 chokidar。默认 createWatcher。 */
  createWatcher?: WatcherFactory;
}

/**
 * Run the daemon event loop.
 * Returns a promise and a stop function.
 */
export function startDaemonLoop(options: DaemonLoopOptions): DriverHandle {
  const { fsFactory, eventLoop, agentDir, audit, motion, createWatcher, onFatalExhausted } = options;
  const heartbeat = motion?.heartbeat;
  const agentFs = fsFactory(agentDir);
  let stopped = false;
  let stopping = false;
  // phase 1794: 两阶段提交——双成功才置 fired；not_eligible 保留原 once-per-process
  // 语义（单独 latch）；pending_retry 不置任何 latch、下 tick 重试。
  let startupFired = false;
  let startupChecked = false;
  const startupDelivery = createStartupCheckDelivery({
    agentFs,
    clawFs: fsFactory(path.join(agentDir, '..')),
    agentDir,
    audit,
  });
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  // phase 1873 Step I: fatal 恢复退避 timer/resolver（stop 可中断等待）
  let fatalBackoffTimer: ReturnType<typeof setTimeout> | null = null;
  let fatalBackoffResolve: (() => void) | null = null;

  // Phase 2257 Step G: register every accepted owner call before invoking it. The
  // fatal control callback deliberately runs outside these slots so it can join
  // this completion without waiting for the loop promise that contains itself.
  const activeWork = new Map<string, string>();
  const unknownWork = new Set<string>();
  const workFailures: DriverStopFailure[] = [];
  let workSequence = 0;
  let stopState: {
    readonly handle: DriverStopHandle;
    readonly resolveCompletion: (observation: DriverStopObservation) => void;
    finalObservation: DriverStopObservation | null;
  } | null = null;

  const snapshot = (): DriverStopObservation => ({
    observedAt: new Date().toISOString(),
    work: activeWork.size > 0 ? 'active' : unknownWork.size > 0 ? 'unknown' : 'quiesced',
    pending: [...activeWork.keys(), ...unknownWork],
    failures: workFailures.map(failure => ({ ...failure })),
    recoveryRefs: [],
  });

  const maybeComplete = (): void => {
    if (!stopState || stopState.finalObservation || activeWork.size > 0) return;
    stopState.finalObservation = snapshot();
    stopState.resolveCompletion(stopState.finalObservation);
  };

  const recordFailure = (
    stage: string,
    error: unknown,
    workRef?: string,
    unknownRef?: string,
  ): void => {
    workFailures.push({ stage, error: formatErr(error), ...(workRef ? { workRef } : {}) });
    if (unknownRef) unknownWork.add(unknownRef);
  };

  const writeAuditObserved = (
    stage: string,
    workRef: string | undefined,
    type: string,
    ...cols: (string | number)[]
  ): void => {
    try {
      audit.write(type, ...cols);
    } catch (error) {
      // silent: audit failure is retained in the driver stop observation.
      recordFailure(stage, error, workRef);
    }
  };

  const observeWatcherCloseFailure = (
    stage: 'interrupt_watcher_disable' | 'interrupt_watcher_cleanup' | 'interrupt_watcher_error',
    workRef: string,
    closeError: unknown,
  ): void => {
    // close() rejecting does not prove that the underlying resource was released.
    // Keep the original close error and the uncertain owner state; a subsequent
    // audit failure is recorded independently by writeAuditObserved.
    recordFailure(stage, closeError, workRef, workRef);
  };

  const trackWork = async <T>(
    stage: string,
    operation: (workRef: string) => Promise<T>,
  ): Promise<T> => {
    const workRef = `${stage}:${++workSequence}`;
    try {
      // Registration is intentionally before operation(), including synchronous starts.
      activeWork.set(workRef, stage);
    } catch (error) {
      recordFailure(`${stage}_registration`, error, workRef, workRef);
      throw error;
    }
    try {
      return await operation(workRef);
    } catch (error) {
      // An escaping owner error leaves dependency use uncertain. Handled EventLoop
      // fatals are recorded inside their slot and do not take this unknown path.
      recordFailure(stage, error, workRef, workRef);
      throw error;
    } finally {
      activeWork.delete(workRef);
      maybeComplete();
    }
  };

  // phase 1154 r+ derive: 60s liveness 心跳（B + 心跳混合方案）
  const LIVENESS_HEARTBEAT_MS = 60_000;
  const hourlyHeartbeat = createHourlyHeartbeatAccumulator({
    onHourly: (tickCount, elapsedMs) => {
      audit.write(
        DAEMON_AUDIT_EVENTS.LIVENESS_HOURLY,
        `ticks=${tickCount}`,
        `elapsed_ms=${elapsedMs}`,
        `uptime_s=${Math.round(process.uptime())}`,
      );
    },
  });
  // phase 1878 Step B: liveness tick 同时落盘心跳事实（daemon-owned 协议面，
  // 供 Watchdog 判 alive-but-loop-stale）；写失败 audit 不阻断 daemon。
  const writeHeartbeatFact = () => {
    try {
      writeDaemonHeartbeat(agentFs, Date.now(), options.heartbeatIdentity);
      try {
        options.turnState?.refreshActive();
      } catch (refreshErr) {
        audit.write(
          DAEMON_AUDIT_EVENTS.TURN_STATE_REFRESH_FAILED,
          `error=${formatErr(refreshErr)}`,
        );
      }
    } catch (err) {
      audit.write(
        DAEMON_AUDIT_EVENTS.HEARTBEAT_WRITE_FAILED,
        `error=${formatErr(err)}`,
      );
    }
  };
  let livenessTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
    // Even if clearInterval itself fails, a stopped/closed driver must not write audit.
    if (stopping) return;
    audit.write(
      DAEMON_AUDIT_EVENTS.LIVENESS_HEARTBEAT,
      `pid=${process.pid}`,
      `uptime_s=${Math.round(process.uptime())}`,
    );
    if (stopping) return;
    writeHeartbeatFact();
    if (stopping) return;
    hourlyHeartbeat.tick();
  }, LIVENESS_HEARTBEAT_MS);
  livenessTimer.unref(); // 不阻 event loop 退出
  // 启动即写一次心跳事实：首个 setInterval tick 在 60s 后才触发，提前落盘使
  // Watchdog 在 daemon 新启动后立即看到 fresh 心跳（不依赖首个 tick 窗口）。
  writeHeartbeatFact();

  const attemptStopAction = (stage: string, action: () => void): void => {
    try {
      action();
    } catch (error) {
      // silent: stop-action failure is retained and marks its stage unknown.
      // A failed synchronous request cannot prove that its target stopped.
      recordFailure(stage, error, undefined, stage);
    }
  };

  const clearLiveness = (stage: string): void => {
    const timer = livenessTimer;
    livenessTimer = null;
    if (timer) attemptStopAction(stage, () => clearInterval(timer));
  };

  const clearRecoveryTimer = (stage: string): void => {
    const timer = recoveryTimer;
    recoveryTimer = null;
    if (timer) attemptStopAction(stage, () => clearTimeout(timer));
  };

  const requestStop = (): DriverStopHandle => {
    if (stopState) return stopState.handle;
    stopping = true;
    stopped = true;

    let resolveCompletion!: (observation: DriverStopObservation) => void;
    const completion = new Promise<DriverStopObservation>(resolve => {
      resolveCompletion = resolve;
    });
    const handle: DriverStopHandle = { snapshot, completion };
    // Publish before abort/cleanup so every synchronous reentrant caller joins it.
    stopState = { handle, resolveCompletion, finalObservation: null };

    attemptStopAction('eventloop_abort', () => eventLoop.abort());
    clearLiveness('liveness_clear');
    clearRecoveryTimer('recovery_timer_clear');
    const backoffTimer = fatalBackoffTimer;
    fatalBackoffTimer = null;
    if (backoffTimer) {
      attemptStopAction('fatal_backoff_timer_clear', () => clearTimeout(backoffTimer));
    }
    const resolveBackoff = fatalBackoffResolve;
    fatalBackoffResolve = null;
    if (resolveBackoff) attemptStopAction('fatal_backoff_resolve', resolveBackoff);

    maybeComplete();
    return handle;
  };

  const stop = (): void => {
    requestStop();
  };

  const waitFatalBackoff = (ms: number): Promise<void> => {
    if (stopped) return Promise.resolve();
    return new Promise<void>((resolve) => {
      fatalBackoffResolve = resolve;
      fatalBackoffTimer = setTimeout(() => {
        fatalBackoffTimer = null;
        fatalBackoffResolve = null;
        resolve();
      }, ms);
    });
  };

  // phase 1873 Step I: 连续 fatal 计数（成功 run 归零）；达上限 → 显式退出交 Watchdog。
  let consecutiveFatal = 0;

  const promise = (async () => {
    while (!stopped) {
      // phase 1794: Startup 两阶段投递——typed outcome；失败阶段留证据、下 tick 重试
      // phase 1838: deliver 异步——以真实消息记录确认 fired；查询未知 = pending_retry
      if (!startupFired && !startupChecked) {
        const delivery = await trackWork('startup_delivery', () => startupDelivery.deliver());
        if (delivery.kind === 'fired') {
          startupFired = true;
        } else if (delivery.kind === 'not_eligible') {
          startupChecked = true;
        } else {
          audit.write(
            DAEMON_AUDIT_EVENTS.STARTUP_CHECK_RETRY,
            `stage=${delivery.stage}`,
            `error=${delivery.error}`,
          );
        }
      }

      // phase 1838: stop 不打断已开始的本轮投递，但 await 结束后不得再启动
      // Heartbeat / 新一轮 EventLoop 驱动
      if (stopped) break;

      // Heartbeat check (moved into daemon loop to avoid setInterval race conditions)
      if (stopped) break;
      if (heartbeat?.isDue()) {
        await trackWork('heartbeat', () => heartbeat.fire());
      }
      if (stopped) break;

      let interruptWatcher: Watcher | null = null;

      if (recoveryTimer) {
        clearTimeout(recoveryTimer);
        recoveryTimer = null;
      }

      let fatalExhausted = false;
      await trackWork('eventloop_iteration', async workRef => {
      try {
        // Event-driven interrupt watcher (phase 361: 替原 setInterval polling)
        let interruptErrCount = 0;
        const onInterrupt = (): void => {
          eventLoop.abort();
          interruptErrCount = 0;
        };
        const onInterruptError = (err: Error): void => {
          interruptErrCount++;
          // phase 123: per-WARN_EVERY audit emit (DP「不丢弃静默」)
          if (interruptErrCount % INTERRUPT_POLL_WARN_EVERY === 0) {
            audit.write(
              DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_POLLER_ERROR,
              `error_count=${interruptErrCount}`,
              `last_error=${formatErr(err)}`,
            );
          }
          if (interruptErrCount >= INTERRUPT_POLL_MAX_ERRORS) {
            audit.write(DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_POLLER_DISABLED, `error_count=${interruptErrCount}`, `last_error=${formatErr(err)}`);
            const closingWatcher = interruptWatcher;
            if (closingWatcher) {
              void trackWork('interrupt_watcher_disable', async disableWorkRef => {
                try {
                  await closingWatcher.close();
                } catch (closeErr) {
                  observeWatcherCloseFailure('interrupt_watcher_disable', disableWorkRef, closeErr);
                  writeAuditObserved(
                    'interrupt_watcher_disable_audit',
                    disableWorkRef,
                    DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED,
                    `context=disable`,
                    `reason=${formatErr(closeErr)}`,
                  );
                }
              }).catch(() => {
                // silent: trackWork retains registration and unexpected adapter failures.
              });
            }
            interruptWatcher = null;
            // phase 229: DP「中断可恢复」+ DP「系统能自己做的就自己做好」delayed retry recovery
            // phase 1072: wrap recovery in try/catch + bounded exponential backoff + cancel on stop.
            const MAX_RECOVERY_RETRIES = 5;
            const INITIAL_BACKOFF = INTERRUPT_POLL_RECOVERY_BACKOFF_MS;
            const MAX_BACKOFF = 5 * 60 * 1000;
            let recoveryFailures = 0;
            let backoff = INITIAL_BACKOFF;

            const tryRecover = () => {
              if (stopping) return;
              try {
                interruptErrCount = 0;
                audit.write(DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_POLLER_RECOVERY_ATTEMPT, `backoff_ms=${backoff}`);
                interruptWatcher = createInterruptWatcher({
                  agentFs, agentDir, onInterrupt, onError: onInterruptError, createWatcher, audit,
                });
                audit.write(DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_POLLER_RECOVERED);
                backoff = INITIAL_BACKOFF;
                recoveryFailures = 0;
              } catch (err) {
                recoveryFailures++;
                audit.write(
                  DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_POLLER_RECOVERY_FAILED,
                  `attempt=${recoveryFailures}`,
                  `reason=${formatErr(err)}`,
                );
                if (recoveryFailures < MAX_RECOVERY_RETRIES && !stopping) {
                  backoff = Math.min(backoff * 2, MAX_BACKOFF);
                  recoveryTimer = setTimeout(tryRecover, backoff);
                }
              }
            };
            recoveryTimer = setTimeout(tryRecover, backoff);
          }
        };

        interruptWatcher = createInterruptWatcher({
          agentFs, agentDir, onInterrupt, onError: onInterruptError, createWatcher, audit,
        });

        try {
          // 核心变更：委托 EventLoop 处理所有调度逻辑
          await eventLoop.run();
          // phase 1873 Step I: 一次正常返回（本 tick 未被 fatal 中断）→ 恢复预算归零
          consecutiveFatal = 0;
        } finally {
          if (interruptWatcher) {
            // cleanup path; close 失败不影响 finally 后续，但次失败必须留证（phase 1952 Step B）
            await interruptWatcher.close().catch((closeErr: unknown) => {
              observeWatcherCloseFailure('interrupt_watcher_cleanup', workRef, closeErr);
              writeAuditObserved(
                'interrupt_watcher_cleanup_audit',
                workRef,
                DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED,
                `context=cleanup`,
                `reason=${formatErr(closeErr)}`,
              );
            });
            interruptWatcher = null;
          }
        }
      } catch (err) {
        // 只处理进程级错误（EventLoop 自身异常）
        // 不再做 LLM 错误分类和 retry 决策
        if (interruptWatcher) {
          // error path; close 失败不影响 dispatchError，但次失败必须留证（phase 1952 Step B）
          await interruptWatcher.close().catch((closeErr: unknown) => {
            observeWatcherCloseFailure('interrupt_watcher_error', workRef, closeErr);
            writeAuditObserved(
              'interrupt_watcher_error_audit',
              workRef,
              DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED,
              `context=error`,
              `reason=${formatErr(closeErr)}`,
            );
          });
          interruptWatcher = null;
        }
        // phase 1873 Step I（daemon-loop-fatal-unbounded-retry）：fatal 恢复有界——
        // 连续计数 + 指数退避（可被 stop 中断）；达上限 → 显式退出交 Watchdog 接管
        // （不再无退避紧循环）。单次 fatal 的既有「恢复」语义不变。
        consecutiveFatal++;
        const delayMs = Math.min(
          LOOP_FATAL_BACKOFF_INITIAL_MS * 2 ** (consecutiveFatal - 1),
          LOOP_FATAL_BACKOFF_MAX_MS,
        );
        writeAuditObserved(
          'eventloop_fatal_audit',
          workRef,
          DAEMON_AUDIT_EVENTS.LOOP_FATAL,
          `reason=eventloop_crash`,
          `consecutive=${consecutiveFatal}`,
          `backoff_ms=${delayMs}`,
          `error=${formatErr(err)}`,
        );
        if (consecutiveFatal >= MAX_LOOP_FATAL_RESTARTS) {
          writeAuditObserved(
            'eventloop_fatal_budget_audit',
            workRef,
            DAEMON_AUDIT_EVENTS.LOOP_FATAL,
            `reason=restart_budget_exhausted`,
            `consecutive=${consecutiveFatal}`,
          );
          fatalExhausted = true;
          return;
        }
        await waitFatalBackoff(delayMs);
      }
      });
      if (fatalExhausted) {
        // The owner work slot has fully closed before this control callback starts,
        // so a callback that awaits requestStop().completion cannot self-wait.
        if (onFatalExhausted) {
          await onFatalExhausted({ consecutive: consecutiveFatal });
          return;
        }
        process.exit(1);
      }
    }
    clearLiveness('loop_final_liveness_clear');
  })();

  return { promise, stop, requestStop };
}
