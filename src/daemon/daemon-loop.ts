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
import { isFileNotFound, type FileSystem } from '../foundation/fs/index.js';
import type { AuditLog, TraceId } from '../foundation/audit/index.js';
import { createHourlyHeartbeatAccumulator, makeTraceId } from '../foundation/audit/index.js';
import { DAEMON_AUDIT_EVENTS } from './audit-events.js';
import { createInterruptTargetWatcher } from './interrupt-watcher.js';
import {
  DAEMON_STATE_DIR,
  STARTUP_CHECK_TS_FILE,
  MAX_LOOP_FATAL_RESTARTS,
  LOOP_FATAL_BACKOFF_INITIAL_MS,
  LOOP_FATAL_BACKOFF_MAX_MS,
  INTERRUPT_TARGET_RECHECK_MS,
  INTERRUPT_DELIVERY_BACKOFF_INITIAL_MS,
  INTERRUPT_DELIVERY_BACKOFF_MAX_MS,
  INTERRUPT_TARGET_WATCHER_BACKOFF_INITIAL_MS,
  INTERRUPT_TARGET_WATCHER_BACKOFF_MAX_MS,
} from './constants.js';
import { writeDaemonHeartbeat } from './heartbeat-fact.js';
import type { DaemonTurnStateStore } from './turn-state.js';
import type { Watcher, WatcherFactory } from '../foundation/file-watcher/index.js';
import type { Heartbeat } from '../core/heartbeat/index.js';
import { notifyInbox, createInboxReader } from '../foundation/messaging/index.js';
import { classifyStartupCheckCooldown, startupCheckEnvironmentEligible } from './startup-check.js';
import { startupCheckMessage } from '../templates/messages/index.js';
import type { EventLoop } from '../core/event-loop/index.js';
import type { InterruptDelivery } from './interrupt-delivery.js';
import type { InterruptTargetStore } from './interrupt-target.js';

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

interface RunningDriver extends DriverHandle {
  /** Wake the existing interrupt reconciliation after a durable target decision. */
  wakeInterruptDelivery(): void;
}

export interface DaemonInterruptRuntime {
  readonly targets: InterruptTargetStore;
  readonly delivery: InterruptDelivery;
  /** Runtime's current trace; rechecks never enumerate other targets. */
  readonly currentTarget: () => TraceId | undefined;
  readonly processGenerationId?: string;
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

  /** Step K is explicitly optional for legacy narrow test construction. */
  interrupts?: DaemonInterruptRuntime;
  /**
   * Legacy narrow driver fixtures retain per-iteration watcher ownership and
   * close-failure observations. This compatibility watcher is passive: it never
   * restores the removed untargeted delete/abort cancellation path.
   */
  legacyWatcherLifecycle?: boolean;
  /** watcher factory。测试可注入 fake 避免真实 chokidar。默认 createWatcher。 */
  createWatcher?: WatcherFactory;
}

/**
 * Run the daemon event loop.
 * Returns a promise and a stop function.
 */
export function startDaemonLoop(options: DaemonLoopOptions): RunningDriver {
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

  const auditLegacyInterruptFile = (workRef?: string): void => {
    try {
      const stat = agentFs.statSync('interrupt', { followSymlinks: false });
      writeAuditObserved(
        'legacy_interrupt_audit',
        workRef,
        DAEMON_AUDIT_EVENTS.LEGACY_INTERRUPT_FILE_RETAINED,
        `kind=${stat.isDirectory ? 'directory' : 'file'}`,
        'action=retained',
        'reason=missing_target_identity',
      );
    } catch (error) {
      if (!isFileNotFound(error)) {
        writeAuditObserved(
          'legacy_interrupt_audit',
          workRef,
          DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
          'stage=legacy_file_scan',
          'action=retained',
          `error=${formatErr(error)}`,
        );
      }
    }
  };

  const observeWatcherCloseFailure = (
    stage:
      | 'interrupt_watcher_disable'
      | 'interrupt_watcher_cleanup'
      | 'interrupt_watcher_error'
      | 'interrupt_target_watcher_cleanup',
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

  // Phase 2476 Step K/L: one protected target watcher and one independent
  // delivery worker. Untargeted legacy files never enter the cancellation path.
  const interrupts = options.interrupts;
  let targetWatcher: Watcher | null = null;
  let targetWatcherGeneration = 0;
  let targetWatcherRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let targetWatcherBackoff = INTERRUPT_TARGET_WATCHER_BACKOFF_INITIAL_MS;
  let targetRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  let deliveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let deliveryBackoff = INTERRUPT_DELIVERY_BACKOFF_INITIAL_MS;
  let deliveryRunning = false;
  let deliveryAgain = false;
  let deliveryActive: Promise<void> | null = null;
  let finishInterruptRuntime: () => void = () => undefined;
  let interruptRuntimePromise: Promise<void> = Promise.resolve();
  const acceptedAuditTargets = new Set<string>();
  const signaledTargets = new Set<string>();

  const auditInterrupt = (
    type: string,
    target: string,
    stage: string,
    workRef: string | undefined,
    ...cols: (string | number)[]
  ): void => {
    writeAuditObserved(
      `interrupt_${stage}_audit`,
      workRef,
      type,
      `event_id=${target ? `interrupt-${target}` : ''}`,
      `trace_id=${target}`,
      `claw_id=${options.clawId}`,
      `generation=${interrupts?.processGenerationId ?? 'unknown'}`,
      `stage=${stage}`,
      ...cols,
    );
  };

  const signalTarget = (traceId: TraceId, stage: string, workRef?: string): boolean => {
    if (!interrupts || signaledTargets.has(traceId)) return false;
    let newlyAccepted = false;
    try {
      if (!interrupts.targets.accepted(traceId)) return false;
      newlyAccepted = !acceptedAuditTargets.has(traceId);
      if (newlyAccepted) {
        acceptedAuditTargets.add(traceId);
        auditInterrupt(DAEMON_AUDIT_EVENTS.INTERRUPT_ACCEPTED, traceId, stage, workRef);
      }
      // This is the only cancellation handoff. Delivery runs independently and
      // cannot delay or manufacture this signal.
      eventLoop.signalInterrupt(traceId);
      signaledTargets.add(traceId);
      auditInterrupt(DAEMON_AUDIT_EVENTS.INTERRUPT_SIGNAL, traceId, stage, workRef);
    } catch (error) {
      auditInterrupt(
        DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
        traceId,
        stage,
        workRef,
        `error=${formatErr(error)}`,
      );
    }
    return newlyAccepted;
  };

  const signalCurrentTarget = (stage: string): boolean => {
    if (!interrupts) return false;
    try {
      const current = interrupts.currentTarget();
      return current ? signalTarget(current, stage) : false;
    } catch (error) {
      auditInterrupt(
        DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
        '',
        stage,
        undefined,
        `error=${formatErr(error)}`,
      );
      return false;
    }
  };

  const scanStoppedTargets = async (stage: string, workRef?: string): Promise<void> => {
    if (!interrupts) return;
    const stops = await interrupts.targets.stoppedTargets();
    for (const target of stops) signalTarget(makeTraceId(target.traceId), stage, workRef);
  };

  const waitForDelivery = async (): Promise<void> => {
    while (deliveryActive) await deliveryActive;
  };

  const startDelivery = (): void => {
    if (!interrupts || stopping || deliveryRunning || deliveryRetryTimer) return;
    deliveryRunning = true;
    deliveryAgain = false;
    const active = trackWork('interrupt_delivery', async workRef => {
      let retryError: string | undefined;
      try {
        const outcomes = await interrupts.delivery.reconcile();
        for (const outcome of outcomes) {
          if (outcome.kind === 'delivered') {
            auditInterrupt(
              DAEMON_AUDIT_EVENTS.INTERRUPT_DELIVERY,
              outcome.target,
              'delivery',
              workRef,
              `location=${outcome.location}`,
            );
          } else if (outcome.kind === 'in_flight') {
            deliveryAgain = true;
          } else {
            retryError ??= `${outcome.target}: ${outcome.kind}: ${outcome.error ?? 'unknown'}`;
            auditInterrupt(
              DAEMON_AUDIT_EVENTS.INTERRUPT_RETRY,
              outcome.target,
              'delivery',
              workRef,
              `error=${outcome.error ?? outcome.kind}`,
            );
          }
        }
        if (retryError === undefined) {
          await interrupts.targets.archiveSettled();
          deliveryBackoff = INTERRUPT_DELIVERY_BACKOFF_INITIAL_MS;
        }
      } catch (error) {
        retryError = formatErr(error);
        auditInterrupt(
          DAEMON_AUDIT_EVENTS.INTERRUPT_RETRY,
          '',
          'delivery',
          workRef,
          `error=${retryError}`,
        );
      } finally {
        deliveryRunning = false;
        if (retryError !== undefined) {
          if (!stopping) {
            const delay = deliveryBackoff;
            deliveryBackoff = Math.min(
              deliveryBackoff * 2,
              INTERRUPT_DELIVERY_BACKOFF_MAX_MS,
            );
            deliveryRetryTimer = setTimeout(() => {
              deliveryRetryTimer = null;
              startDelivery();
            }, delay);
            deliveryRetryTimer.unref();
          }
        } else if (deliveryAgain && !stopping) {
          startDelivery();
        }
      }
    }).catch(error => {
      // trackWork retains unexpected adapter failures; keep the driver alive and
      // preserve a structured K audit without starting an unbounded retry loop.
      auditInterrupt(
        DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
        '',
        'delivery_work',
        undefined,
        `error=${formatErr(error)}`,
      );
    });
    deliveryActive = active;
    void active.finally(() => {
      if (deliveryActive === active) deliveryActive = null;
    });
  };

  const wakeDelivery = (): void => {
    if (!interrupts || stopping) return;
    if (deliveryRunning) {
      deliveryAgain = true;
      return;
    }
    // A scheduled failure retry owns its original deadline; frequent ordinary
    // events neither clear nor postpone it.
    if (deliveryRetryTimer) return;
    startDelivery();
  };

  const handleTargetWake = (): void => {
    signalCurrentTarget('notify');
    wakeDelivery();
  };

  const scheduleTargetWatcherRecovery = (): void => {
    if (!interrupts || stopping || targetWatcherRecoveryTimer) return;
    const delay = targetWatcherBackoff;
    targetWatcherBackoff = Math.min(
      targetWatcherBackoff * 2,
      INTERRUPT_TARGET_WATCHER_BACKOFF_MAX_MS,
    );
    targetWatcherRecoveryTimer = setTimeout(() => {
      targetWatcherRecoveryTimer = null;
      installTargetWatcher();
      if (targetWatcher && !stopping) {
        void trackWork('interrupt_target_recovery_scan', async workRef => {
          try {
            await scanStoppedTargets('watcher_recovery', workRef);
            handleTargetWake();
          } catch (error) {
            auditInterrupt(
              DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
              '',
              'watcher_recovery',
              workRef,
              `error=${formatErr(error)}`,
            );
          }
        }).catch(() => {
          // silent: trackWork retains unexpected failures in the driver stop observation.
        });
      }
    }, delay);
    targetWatcherRecoveryTimer.unref();
  };

  const disableTargetWatcher = (error: unknown): void => {
    auditInterrupt(
      DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
      '',
      'watcher',
      undefined,
      `error=${formatErr(error)}`,
    );
    const closing = targetWatcher;
    targetWatcher = null;
    if (closing) {
      void trackWork('interrupt_watcher_disable', async workRef => {
        try {
          await closing.close();
        } catch (closeError) {
          observeWatcherCloseFailure('interrupt_watcher_disable', workRef, closeError);
          writeAuditObserved(
            'interrupt_target_watcher_disable_audit',
            workRef,
            DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED,
            'context=target_disable',
            `reason=${formatErr(closeError)}`,
          );
        }
      }).catch(() => {
        // silent: trackWork retains unexpected close adapter failures in the stop observation.
      });
    }
    scheduleTargetWatcherRecovery();
  };

  function installTargetWatcher(): void {
    if (!interrupts || stopping || targetWatcher) return;
    const generation = ++targetWatcherGeneration;
    let installed: Watcher | null = null;
    let installing = true;
    let pendingWake = false;
    let pendingError: unknown;
    let hasPendingError = false;
    const isCurrent = (): boolean => !stopping
      && targetWatcherGeneration === generation
      && targetWatcher !== null
      && targetWatcher === installed;
    const onTargets = (): void => {
      if (installing) {
        pendingWake = true;
        return;
      }
      if (isCurrent()) handleTargetWake();
    };
    const onError = (error: unknown): void => {
      if (installing) {
        if (!hasPendingError) {
          pendingError = error;
          hasPendingError = true;
        }
        return;
      }
      if (isCurrent()) disableTargetWatcher(error);
    };
    try {
      agentFs.ensureDirSync('system/interrupts');
      installed = createInterruptTargetWatcher({
        agentDir,
        createWatcher,
        onTargets,
        onError,
      });
      targetWatcher = installed;
      installing = false;
      targetWatcherBackoff = INTERRUPT_TARGET_WATCHER_BACKOFF_INITIAL_MS;
      if (hasPendingError) disableTargetWatcher(pendingError);
      else if (pendingWake) handleTargetWake();
    } catch (error) {
      installing = false;
      if (targetWatcher === installed) targetWatcher = null;
      auditInterrupt(
        DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
        '',
        'watcher_install',
        undefined,
        `error=${formatErr(error)}`,
      );
      scheduleTargetWatcherRecovery();
    }
  }

  const reconcileInterruptStartup = async (workRef: string): Promise<void> => {
    if (!interrupts) return;
    // Install first, then scan. No startup cleanup deletes or synthesizes targets.
    installTargetWatcher();
    try {
      const opens = await interrupts.targets.pendingOpens();
      for (const target of opens) {
        try {
          const decision = await interrupts.targets.close(target.traceId);
          if (decision === 'accepted') {
            signalTarget(makeTraceId(target.traceId), 'startup_close', workRef);
          } else {
            auditInterrupt(
              decision === 'ended' ? DAEMON_AUDIT_EVENTS.INTERRUPT_END : DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
              target.traceId,
              'startup_close',
              workRef,
              ...(decision === 'unknown' ? ['error=close decision unknown'] : []),
            );
          }
        } catch (error) {
          auditInterrupt(
            DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
            target.traceId,
            'startup_close',
            workRef,
            `error=${formatErr(error)}`,
          );
        }
      }
      await scanStoppedTargets('startup_scan', workRef);
    } catch (error) {
      auditInterrupt(
        DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
        '',
        'startup_scan',
        workRef,
        `error=${formatErr(error)}`,
      );
    }
    wakeDelivery();
  };

  const startTargetRecheck = (): void => {
    if (!interrupts || stopping || targetRecheckTimer) return;
    const recheck = (): void => {
      targetRecheckTimer = null;
      if (stopping) return;
      // Only the current T is read on this bounded-interval fallback. No inbox
      // enumeration, archive history scan, or delivery work blocks this hot path.
      if (signalCurrentTarget('recheck')) wakeDelivery();
      targetRecheckTimer = setTimeout(recheck, INTERRUPT_TARGET_RECHECK_MS);
      targetRecheckTimer.unref();
    };
    targetRecheckTimer = setTimeout(recheck, INTERRUPT_TARGET_RECHECK_MS);
    targetRecheckTimer.unref();
  };

  const stopTargetRecheck = (): void => {
    const timer = targetRecheckTimer;
    targetRecheckTimer = null;
    if (timer) attemptStopAction('interrupt_recheck_clear', () => clearTimeout(timer));
  };

  const clearInterruptTimers = (): void => {
    for (const timer of [targetWatcherRecoveryTimer, targetRecheckTimer, deliveryRetryTimer]) {
      if (timer) attemptStopAction('interrupt_timer_clear', () => clearTimeout(timer));
    }
    targetWatcherRecoveryTimer = null;
    targetRecheckTimer = null;
    deliveryRetryTimer = null;
  };

  if (interrupts) {
    interruptRuntimePromise = trackWork('interrupt_runtime', async workRef => {
      await new Promise<void>(resolve => { finishInterruptRuntime = resolve; });
      clearInterruptTimers();
      await waitForDelivery();
      const closing = targetWatcher;
      targetWatcher = null;
      if (closing) {
        try {
          await closing.close();
        } catch (error) {
          observeWatcherCloseFailure('interrupt_target_watcher_cleanup', workRef, error);
          writeAuditObserved(
            'interrupt_target_watcher_cleanup_audit',
            workRef,
            DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED,
            'context=target_cleanup',
            `reason=${formatErr(error)}`,
          );
        }
      }
    }).catch(error => {
      auditInterrupt(
        DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
        '',
        'runtime_cleanup',
        undefined,
        `error=${formatErr(error)}`,
      );
    });
  }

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
    clearInterruptTimers();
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
    try {
    if (!stopped) auditLegacyInterruptFile();
    if (interrupts && !stopped) {
      await trackWork('interrupt_startup', reconcileInterruptStartup);
    }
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

      let fatalExhausted = false;
      let legacyIterationWatcher: Watcher | null = null;
      await trackWork('eventloop_iteration', async workRef => {
      try {
        if (options.legacyWatcherLifecycle) {
          legacyIterationWatcher = createInterruptTargetWatcher({
            agentDir,
            createWatcher,
            onTargets: () => {},
            onError: error => {
              writeAuditObserved(
                'legacy_interrupt_watcher_audit',
                workRef,
                DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
                'stage=legacy_watcher',
                `error=${formatErr(error)}`,
              );
            },
          });
        }
        startTargetRecheck();
        try {
          // 核心变更：委托 EventLoop 处理所有调度逻辑
          await eventLoop.run();
          // phase 1873 Step I: 一次正常返回（本 tick 未被 fatal 中断）→ 恢复预算归零
          consecutiveFatal = 0;
        } finally {
          stopTargetRecheck();
          if (legacyIterationWatcher) {
            await legacyIterationWatcher.close().catch((closeError: unknown) => {
              observeWatcherCloseFailure('interrupt_watcher_cleanup', workRef, closeError);
              writeAuditObserved(
                'interrupt_watcher_cleanup_audit',
                workRef,
                DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED,
                'context=cleanup',
                `reason=${formatErr(closeError)}`,
              );
            });
            legacyIterationWatcher = null;
          }
        }
      } catch (err) {
        if (legacyIterationWatcher) {
          await legacyIterationWatcher.close().catch((closeError: unknown) => {
            observeWatcherCloseFailure('interrupt_watcher_error', workRef, closeError);
            writeAuditObserved(
              'interrupt_watcher_error_audit',
              workRef,
              DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED,
              'context=error',
              `reason=${formatErr(closeError)}`,
            );
          });
          legacyIterationWatcher = null;
        }
        // 只处理进程级错误（EventLoop 自身异常）
        // 不再做 LLM 错误分类和 retry 决策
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
    } finally {
      clearInterruptTimers();
      finishInterruptRuntime();
      await interruptRuntimePromise;
      clearLiveness('loop_final_liveness_clear');
    }
  })();

  return { promise, stop, requestStop, wakeInterruptDelivery: wakeDelivery };
}
