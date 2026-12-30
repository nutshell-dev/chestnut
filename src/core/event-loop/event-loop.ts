/**
 * @module L5.EventLoop
 * @layer L5 服务层
 * @depends L2.AuditLog, L2.Stream, L2.Messaging, L4.ContextManager, L4.Runtime
 * @consumers L6.Daemon
 *
 * 事件驱动的轮次调度服务。在 daemon（进程生命周期）和 runtime（轮次执行）之间
 * 承担编排职责：消息到达、轮次失败、上下文超限等事件到达后，
 * 决定下一步调度什么动作。
 */

import { hostPath } from '../../foundation/fs/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { sleep, systemClock } from '../../foundation/clock/index.js';
import type { TurnResult } from '../runtime/index.js';
import type { TraceId } from '../../foundation/audit/index.js';
import { STREAM_EVENT_NAMES, type StreamEvent, type StreamWriter } from '../../foundation/stream/index.js';
import { makeTraceId, type AuditLog } from '../../foundation/audit/index.js';
import { STATUS_SUBDIR } from '../../foundation/process-manager/index.js';
import {
  INBOX_FALLBACK_TIMEOUT_MS_DEFAULT,
  EXECUTION_INACTIVITY_TIMEOUT_MS,
  EXECUTION_RECOVERY_MESSAGE_TYPE,
  EXECUTION_RECOVERY_DELIVERY_META_KEY,
  CONTEXT_TRIM_RETRY_MAX,
  INTERRUPT_RECOVERY_DELAY_MS,
  UNKNOWN_ERROR_RECOVERY_DELAY_MS,
  CONTEXT_TRIM_RETRY_INITIAL_DELAY_MS,
  CONTEXT_TRIM_RETRY_MAX_DELAY_MS,
  LLM_REQUEST_BLOCKED_STATE_FILE,
  REACT_CHAIN_MAX_ITERATIONS,
} from './constants.js';
import { EVENTLOOP_AUDIT_EVENTS, LOOP_INTERRUPT_CAUSES, LOOP_ITERATION_TYPES } from './audit-events.js';
import { dispatchError, isAgentLoopCrashError } from './error-handlers.js';
import { dedupeReinjectedInboxMessages } from './inbox-dedupe.js';
import { createStreamCallbacks } from './stream-callbacks.js';
import { waitForInbox, type InboxWaitResult } from './inbox-watcher.js';
import {
  isContextExceededError,
  LLMRecoveryWaitRequiredError,
} from '../../foundation/llm-orchestrator/index.js';
import type {
  LLMRecoveryFacts,
  LLMRecoverySchedule,
} from '../../foundation/llm-orchestrator/index.js';
import { newUuid, randomHex } from '../../foundation/node-utils/index.js';
import type { InboxHandle } from '../../foundation/messaging/index.js';
import { PendingViewError, createInboxReader, writeInboxAsync } from '../../foundation/messaging/index.js';
import {
  createExecutionRecoveryController,
  createExecutionRecoveryStore,
  type ExecutionRecoveryController,
  type ExecutionRecoveryDeliveryOutcome,
  type ExecutionRecoveryDeliveryRequest,
  type ExecutionRecoveryStore,
  type PendingExecutionResume,
} from './execution-recovery.js';
import type { LLMRequestBlockedState, LLMRequestGateDecision, EventLoopOptions, EventLoopRuntime, EventLoopExecutionRecoveryDeps, EventLoopStreamCallbacks, EventLoopTurnStateSink, LlmGateReleaseFact, LlmGateReleaseBaseline, InterruptTargets } from './types.js';
import type { PreparedInboxBatch, PreparedInboxEntry } from '../runtime/index.js';
import { ContextInputMeasurementError, type ReactiveTrimOutcome } from '../context_manager/index.js';
import { writeHostStderr } from '../../foundation/process-exec/index.js';
import { InterruptSettlement, type InterruptSettlementRuntime } from './interrupt-settlement.js';

/**
 * Phase 1869 (Step C): 合并分组内「最新一条」——按 message.timestamp 比较
 * （非法/缺失按 0），平局保留先遇到者（稳定、不依赖目录顺序之外的随机性）。
 */
function newestRecoveryEntry(entries: PreparedInboxEntry[]): PreparedInboxEntry {
  return entries.reduce((newest, entry) => {
    const t = new Date(entry.message.timestamp).getTime() || 0;
    const tNewest = new Date(newest.message.timestamp).getTime() || 0;
    return t > tNewest ? entry : newest;
  });
}

export class EventLoop {
  private runtime: EventLoopRuntime;
  private clawId: string;
  private audit: AuditLog;
  private loopFs: FileSystem;
  private agentFs: FileSystem;
  private inboxClawRoot: string;
  private fallbackTimeoutMs: number;
  private streamWriter?: StreamWriter;
  private turnState?: EventLoopTurnStateSink;
  private onBatchComplete?: () => Promise<void>;
  private rootFs: FileSystem;
  private interruptSettlement?: InterruptSettlement;
  private interruptTargets?: InterruptTargets;
  private activeInterrupt?: { readonly target: TraceId; readonly cancel: AbortController };

  private stopped = false;

  /**
   * Phase 1827: 本次进程启动标识（每轮随事实重送；owner 幂等记账，只有它判是否已接受）。
   * 同 boot 不重建 token——重建会让 owner 误判为新启动。
   */
  private readonly startupId = `boot-${newUuid()}`;
  /** 控制消息单独成批时暂存已应用修订，随下一次真实 invocation 提交 owner。 */
  private configurationRevision?: string;
  // Phase 1826: context trim 后的有界重试（EventLoop 自有的上下文语义，纯内存预算）
  private contextTrimRetryCount = 0;
  private readonly interruptRecoveryDelayMs: number;
  private readonly unknownErrorRecoveryDelayMs: number;
  private readonly contextTrimRetryInitialDelayMs: number;
  private readonly contextTrimRetryMaxDelayMs: number;
  private contextTrimRetryDelayMs: number;

  // Phase 1154 Step E: LLM-request blocked state (generalized from context-only gate)
  private llmRequestBlocked?: LLMRequestBlockedState;
  private waitAbortController?: AbortController;

  // Phase 1396 Step E: 执行停滞恢复（record store / resume enqueue 归 EventLoop 自有）
  // Phase 1841: record 按实例归属——写本 claw agentFs；旧 root 共享目录仅只读继承。
  private executionRecovery?: ExecutionRecoveryController;
  private executionRecoveryDeps?: EventLoopExecutionRecoveryDeps;
  /**
   * Phase 1869 (Step C): 合并判定用 record 读面（同一 store 实例，无第二写端）——
   * drain 后重复提醒分组时读「当前义务 delivery id」。
   */
  private executionRecoveryStore?: ExecutionRecoveryStore;
  /** processTurn 执行中为 true（observe 只挂在 idle 路径，此字段为未来挂载点保真） */
  private turnInFlight = false;

  constructor(options: EventLoopOptions) {
    this.runtime = options.runtime;
    this.clawId = options.clawId;
    this.audit = options.audit;
    this.loopFs = options.fsFactory(hostPath.join(options.agentDir, '..'));
    this.agentFs = options.fsFactory(options.agentDir);
    this.rootFs = this._resolveRootFs(options.fsFactory, options.agentDir);
    this.inboxClawRoot = options.inbox.clawRoot;
    this.fallbackTimeoutMs = options.inbox.fallbackTimeoutMs ?? INBOX_FALLBACK_TIMEOUT_MS_DEFAULT;
    this.streamWriter = options.streamWriter;
    this.turnState = options.turnState;
    this.onBatchComplete = options.onBatchComplete;
    this.interruptTargets = options.interruptTargets;
    if (options.interruptTargets) {
      const runtime = options.runtime;
      if (
        typeof runtime.ensureInterruptedInputs !== 'function'
        || typeof runtime.ackInterruptedInput !== 'function'
        || typeof runtime.peekPendingInterruptControlIds !== 'function'
      ) {
        throw new Error('interruptTargets requires the complete Runtime interrupt settlement capability');
      }
      this.interruptSettlement = new InterruptSettlement({
        targets: options.interruptTargets,
        runtime: runtime as InterruptSettlementRuntime,
        reader: createInboxReader(this.agentFs, this.audit, '.'),
        wait: () => this._waitForInterruptSettlementRetry(),
        shouldStop: () => this.stopped,
        onError: (target, stage, error) => {
          this.audit.write(
            EVENTLOOP_AUDIT_EVENTS.FATAL,
            'context=interrupt_settlement',
            `target=${target}`,
            `stage=${stage}`,
            `error=${formatErr(error)}`,
          );
        },
      });
    }
    this.interruptRecoveryDelayMs =
      options.recoveryDelays?.interruptRecoveryDelayMs ?? INTERRUPT_RECOVERY_DELAY_MS;
    this.unknownErrorRecoveryDelayMs =
      options.recoveryDelays?.unknownErrorRecoveryDelayMs ?? UNKNOWN_ERROR_RECOVERY_DELAY_MS;
    this.contextTrimRetryInitialDelayMs =
      options.recoveryDelays?.contextTrimRetryInitialDelayMs ?? CONTEXT_TRIM_RETRY_INITIAL_DELAY_MS;
    this.contextTrimRetryMaxDelayMs =
      options.recoveryDelays?.contextTrimRetryMaxDelayMs ?? CONTEXT_TRIM_RETRY_MAX_DELAY_MS;
    this.contextTrimRetryDelayMs = this.contextTrimRetryInitialDelayMs;
    if (options.executionRecovery) {
      this.executionRecoveryDeps = options.executionRecovery;
      // Phase 1841: 实例本地记录（agentFs）；phase 1890 Step D 起旧 root 共享基线
      // 继承面删除（存量废弃）——本地缺失即首次观察。
      this.executionRecoveryStore = createExecutionRecoveryStore({ agentFs: this.agentFs, audit: this.audit });
      this.executionRecovery = createExecutionRecoveryController({
        store: this.executionRecoveryStore,
        audit: this.audit,
        timeoutMs: options.executionRecovery.timeoutMs ?? EXECUTION_INACTIVITY_TIMEOUT_MS,
        // Phase 1842: 真实 owner 投递适配（查询→写→查询确认），生产绑定不变。
        deliverResume: (request) => this._deliverExecutionResume(request),
        // Phase 1843: 新登记前的 owner pending 查询适配（只读 peek，精确三要素）。
        findPendingResume: (contractId) => this._findPendingExecutionResume(contractId),
        // 只读 owner schedule 用于停滞提醒抑制；不涉及 invocation admission。
        inspectLlmRecoverySchedule: async () => options.executionRecovery?.inspectLlmRecoverySchedule?.(),
      });
    }
  }

  /**
   * 启动时恢复：
   * 1. 加载/校验本模块的 blocked state（trim 类 reason），按 phase 1778 启动探测
   *    语义清除一次（启动 = 干预信号）；
   * 2. 消费 clean-stop marker（一次性；不再跳过任何 LLM 恢复状态）；
   * 3. Phase 1826：作为旧 owner 导出旧 LLM 恢复状态、由 owner 幂等导入
   *    （provider 类旧 blocked 同批交接；旧文件原文保留为迁移证据）。
   */
  async initialize(): Promise<void> {
    this.audit.write(EVENTLOOP_AUDIT_EVENTS.ITERATION, `context=initialize`, `claw_id=${this.clawId}`);
    await this._loadLlmRequestBlockedState();
    // phase 1778: 启动 = 干预信号——存在 blocked 时放行一次探测（清除后首轮
    // drain 正常执行；失败由失败路径按新代码分类重建 blocked/waiting）。
    // 理由：blocked 释放条件只有 fingerprint 变——同 provider 换 key 不在
    // fingerprint 组成里、手动重启也不构成释放，用户手动操作（改 key/重启/
    // 等配额恢复）后系统必须有机会验证，而非只能删状态文件或发新消息。
    // 循环风险已论证：probe 失败 → blocked/waiting 重建，daemon 不崩，
    // watchdog 不会因 LLM 失败重启 → 无循环。
    if (this.llmRequestBlocked) {
      const previous = this.llmRequestBlocked;
      let cleared = false;
      try {
        this._clearLlmRequestBlockedState();
        cleared = true;
      } catch {
        // silent: 清除失败已由 _clearLlmRequestBlockedState 内部 FATAL 审计暴露——
        // fail-closed 保留 blocked（文件与内存均未被清），首轮 gate 仍 fail-closed。
      }
      if (cleared) {
        // 独立事件（非 CONTEXT_BLOCKED_RELEASED）：启动探测与 fingerprint 变化释放
        // 可区分；无 new fingerprint 列——清除后首轮按当前事实 drain。
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_STARTUP_PROBE,
          `old=${previous.requestFingerprint}`,
          `reason=${previous.reason}`,
        );
      }
    }
    const consumeMarker = (fs: FileSystem): boolean => {
      try {
        if (!fs.existsSync('clean-stop')) return false;
        fs.deleteSync('clean-stop');
        return true;
      } catch {
        return false;  // marker 读删失败 best-effort（缺 marker 仅次启动 spurious warn，现状语义保留）
      }
    };
    // P1-11: per-claw marker（<agentDir>/clean-stop）优先，全局 marker（<root>/clean-stop）兜底。
    // 原 loopFs=fsFactory(join(agentDir,'..')) 对 claw 解析到 claws/ 目录，与 marker 实写位置均不匹配。
    consumeMarker(this.agentFs);   // per-claw
    consumeMarker(this.rootFs);    // global
    // Phase 1826: clean-stop 不再清除已决定的 LLM 恢复等待（旧「跳过加载」特例移除）；
    // marker 的一次性消费语义本身保留（watchdog 另行读取不受影响）。
    // phase 1890 Step D：旧 owner 恢复文件 adopt 链删除（存量废弃）。
  }

  /**
   * 执行一轮事件循环：blocked gate → drain/chain；invocation 等待时回队并执行 owner 安排。
   *
   * Phase 1154 Step E: 只有 fingerprint 变化或从未 blocked 时才进入 drain+chain；
   * trim 类 no_progress/policy_conflict 会持久化 blocked state，后续 tick 在 drain 前 fail-closed。
   */
  async run(): Promise<void> {
    this.stopped = false;
    this.waitAbortController = new AbortController();

    try {
      // Accepted stop inputs are settled before recovery observation and every gate.
      if (!(await this._recoverInterruptedInputs())) return;
      await this._cleanupInterruptControls();
      // Phase 1396 Step E: idle tick 起点做停滞观察（resume/retry/task 在途时自愈逻辑内部跳过）。
      await this._observeExecutionRecovery();
      const gate = await this._checkLlmRequestGate();
      if (gate.kind === 'blocked' || gate.kind === 'indeterminate') {
        this.audit.write(
          gate.kind === 'blocked'
            ? EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_GATE
            : EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_PEEK_FAILED,
          `fingerprint=${this.llmRequestBlocked?.requestFingerprint ?? ''}`,
        );
        await this._waitInboxObserved(this.fallbackTimeoutMs, this.waitAbortController.signal);
        return;
      }
      if (gate.kind === 'released') {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_RELEASED,
          `old=${gate.previous.requestFingerprint}`,
          `new=${gate.fingerprint}`,
          ...this._llmGateReleaseAuditFacts(gate.releaseFact),
        );
      }

      // Phase 1826: 空工作不烧准入（用户干预权留给真消息）。
      if (!(await this._hasPendingWork())) {
        await this._waitInboxObserved(
          this.fallbackTimeoutMs,
          this.waitAbortController.signal,
          () => this._hasPendingWork(),
        );
        return;
      }

      await this._runOpenChain(gate.fingerprint);
    } catch (err) {
      // EventLoop-level unexpected error
      await this._dispatchError(err);
    } finally {
      this.waitAbortController = undefined;
    }
  }

  private async _recoverInterruptedInputs(): Promise<boolean> {
    return this.interruptSettlement ? this.interruptSettlement.recoverPending() : true;
  }

  private async _cleanupInterruptControls(): Promise<void> {
    await this.interruptSettlement?.cleanupControls();
  }

  /** Abortable bounded retry: shutdown leaves durable interrupt recovery for the next start. */
  private async _waitForInterruptSettlementRetry(): Promise<void> {
    await this._sleep(Math.max(1, this.interruptRecoveryDelayMs), this.waitAbortController?.signal);
  }

  /**
   * 每批 drain 前收集 opaque facts；读取失败时等待重读，不以空集合继续。
   * admission 已收窄到 owner 的每次 LLM invocation，本方法不创建 turn 级句柄。
   */
  private async _collectRecoveryFacts(): Promise<LLMRecoveryFacts | undefined> {
    while (!this.stopped) {
      let configRevision: string | undefined;
      try {
        const controls = await this.runtime.consumePendingControls();
        if (controls?.configRevision !== undefined) {
          this.configurationRevision = controls.configRevision;
        }
        configRevision = this.configurationRevision;
        if (controls && controls.consumed > 0) {
          this.audit.write(
            EVENTLOOP_AUDIT_EVENTS.ITERATION,
            `type=recovery_controls`,
            `consumed=${controls.consumed}`,
          );
        }
      } catch (error) {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.FATAL,
          `context=consumePendingControls`,
          `reason=${formatErr(error)}`,
        );
        if (!(await this._waitForFactsRetry())) return undefined;
        continue;
      }

      let userIds: string[] = [];
      try {
        const facts = await this.runtime.peekPendingInterventionFacts();
        userIds = facts?.userIds ?? [];
      } catch (error) {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.FATAL,
          `context=peekPendingInterventionFacts`,
          `reason=${formatErr(error)}`,
        );
        if (!(await this._waitForFactsRetry())) return undefined;
        continue;
      }

      return {
        interventionIds: userIds,
        ...(configRevision !== undefined ? { configurationRevision: configRevision } : {}),
        startupId: this.startupId,
      };
    }
    return undefined;
  }

  /** 事实读取失败/本批被拒后的可中断等待：不空转、不消费来源。 */
  private async _waitForFactsRetry(): Promise<boolean> {
    if (this.stopped) return false;
    const signal = this.waitAbortController?.signal;
    await this._waitInboxObserved(this.fallbackTimeoutMs, signal);
    return !this.stopped;
  }

  /** Phase 1826: 执行 owner 安排——等到 deadline/新 inbox/abort（不重算策略）。 */
  private async _waitOnSchedule(
    schedule: LLMRecoverySchedule,
  ): Promise<'recheck' | 'stopped'> {
    const signal = this.waitAbortController?.signal;
    if (schedule.kind === 'ready') return 'recheck';

    if (schedule.kind === 'on_change') {
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.ITERATION,
        `type=recovery_wait`,
        `schedule=on_change`,
        `revision=${schedule.revision}`,
      );
      await this._waitInboxObserved(this.fallbackTimeoutMs, signal);
      return this.stopped ? 'stopped' : 'recheck';
    }

    const remainingMs = Date.parse(schedule.resumeAt) - Date.now();
    if (remainingMs <= 0) return 'recheck';
    this.audit.write(
      EVENTLOOP_AUDIT_EVENTS.ITERATION,
      `type=recovery_wait`,
      `schedule=at`,
      `revision=${schedule.revision}`,
      `remaining_ms=${remainingMs}`,
    );
    const waitOutcome = await Promise.race([
      this._sleep(remainingMs, signal),
      waitForInbox(this.loopFs, this.audit, this.inboxClawRoot, remainingMs, signal),
    ]);
    // Phase 1958 Step D: sleep 分支结果为 undefined；watcher 分支的观察失败显式留证
    if (waitOutcome !== undefined) this._auditInboxWaitOutcome(waitOutcome);
    return this.stopped ? 'stopped' : 'recheck';
  }

  /** Phase 2058 Step D: provider 失败后直接消费 owner 安排；typed waiting 仅作准入竞态 fallback。 */
  private async _waitForScheduledLlmRecovery(): Promise<void> {
    const schedule = await this.executionRecoveryDeps?.inspectLlmRecoverySchedule?.();
    if (schedule) await this._waitOnSchedule(schedule);
  }

  /** Phase 1826: 是否有可工作的 pending 事实（普通/控制消息任一）。 */
  private async _hasPendingWork(): Promise<boolean> {
    try {
      const facts = await this.runtime.peekPendingTurnFacts();
      return facts.addressed.length > 0 || facts.controls.length > 0;
    } catch (error) {
      if (error instanceof PendingViewError) {
        // peek 不完整：保守按「有工作」处理，让后续 gate/drain 路径暴露问题。
        return true;
      }
      throw error;
    }
  }

  /**
   * 中断当前 turn。daemon-loop 在 interrupt watcher 触发时调用。
   */
  abort(): void {
    this.stopped = true;
    this.waitAbortController?.abort();
    this.runtime.abort();
  }

  /**
   * Phase 2476 Step J: notify only the matching in-flight target. The protected
   * stop/archive query is synchronous and read-only; failures never authorize cancel.
   */
  signalInterrupt(target: TraceId): void {
    const active = this.activeInterrupt;
    if (!active || active.target !== target || active.cancel.signal.aborted) return;
    try {
      if (this.interruptTargets?.accepted(target)) active.cancel.abort({ type: 'user' });
    } catch (error) {
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.FATAL,
        'context=interrupt_signal',
        `target=${target}`,
        `error=${formatErr(error)}`,
      );
    }
  }

  private async _handleFailedTurn(
    result: TurnResult,
    addressedHandles: InboxHandle[],
    failedRequestFingerprint: string,
  ): Promise<void> {
    if (result.status !== 'failed') return;
    // context_exceeded（含 SDK regex 检测路径）优先于 recovery_required 阻断：
    // 该失败经 trim 有界重试恢复，不进入 blocked。
    const contextExceeded = isContextExceededError(result.error);
    // Phase 1956 Step E：recovery_required（Runtime step 结算判定：事务损坏 /
    // 结果交付失败 / 未知系统错误）——消息回 pending 并保留原因，进入 blocked
    // 阻断自动重试；EventLoop 不自行重算错误类别，等待人工/新事实释放 gate。
    if (result.stepSettlement === 'recovery_required' && !contextExceeded) {
      const detail = formatErr(result.error);
      await this.runtime.nackHandles(addressedHandles, detail, 'recovery_required');
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.ITERATION,
        `type=turn_recovery_required`,
        `fingerprint=${failedRequestFingerprint}`,
      );
      await this._enterLlmRequestBlocked({
        version: 2,
        reason: 'recovery_required',
        requestFingerprint: failedRequestFingerprint,
        detail,
        blockedAt: new Date().toISOString(),
      });
      return;
    }
    if (isAgentLoopCrashError(result.error)) {
      // phase 1121 Step B: process failure 不再 mutate Contract；直接 ack 破热循环，
      // 错误调度 / fatal audit 由 _dispatchError 负责。
      await this.runtime.ackHandles(addressedHandles, 'agent_loop_crash');
    } else {
      // Phase 1956 Step E：nack path 表达真实结算——step 已落盘保留（只丢当前
      // step）不是整轮 rollback；缺省 settlement 为 pre-turn/旧 store 语义。
      const nackPath = result.stepSettlement === 'failed_step_discarded'
        ? 'failed_step_discarded'
        : 'rollback';
      await this.runtime.nackHandles(addressedHandles, formatErr(result.error), nackPath);
    }
    if (contextExceeded) {
      await this._handleContextExceeded(result.error, failedRequestFingerprint);
      return;
    }
    // Phase 1944 Step B: provider/LLM 类失败的恢复安排由 owner（LLMOrchestrator）在
    // scoped 调用内唯一记录并持久化，处置事实经 TurnResult.failureDisposition 透传；
    // EventLoop 只做消息处置（上方 nack/ack）与调度观察，不重算 provider 策略。
    if (result.failureDisposition === 'provider_recovery_scheduled') {
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.ITERATION,
        `type=llm_failure_deferred`,
        `owner=llm-orchestrator`,
        // fingerprint 仅用于 EventLoop 失败处置关联；invocation requestKey 由 owner 派生。
        // recovery-state 磁盘 activeAdmission.requestKey（turn 外无 trace_id 可用）。
        `fingerprint=${failedRequestFingerprint}`,
      );
      await this._waitForScheduledLlmRecovery();
      return;
    }
    await this._dispatchError(result.error);
  }


  private async _blockInputMeasurement(
    error: ContextInputMeasurementError,
    requestFingerprint: string,
  ): Promise<void> {
    await this._enterLlmRequestBlocked({
      version: 2,
      reason: 'recovery_required',
      requestFingerprint,
      detail: `context input measurement unavailable: ${error.reason}`,
      blockedAt: new Date().toISOString(),
    });
    this._emitStreamEvent({
      ts: Date.now(),
      type: STREAM_EVENT_NAMES.CONTEXT_TRIM_BLOCKED,
      reason: 'recovery_required',
      detail: error.reason,
    });
    this._resetContextTrimRetryState();
  }

  /**
   * Phase 1153 Step D: route reactive trim outcome with bounded retry.
   * - If retry budget already exhausted, block the current failed request before another trim.
   * - target_reached/progress (and actually persisted) → bounded retry with backoff.
   * - not_applicable → preserve/dispatch the original failure; reset retry without blocking.
   * - no_progress/policy_conflict → blocked state; retry state reset; no cooldown loop.
   */
  private async _handleContextExceeded(
    error: unknown,
    failedRequestFingerprint: string,
  ): Promise<void> {
    if (this.contextTrimRetryCount >= CONTEXT_TRIM_RETRY_MAX) {
      const attempts = this.contextTrimRetryCount;
      await this._enterLlmRequestBlocked({
        version: 2,
        reason: 'retry_exhausted',
        requestFingerprint: failedRequestFingerprint,
        attempts,
        maxAttempts: CONTEXT_TRIM_RETRY_MAX,
        blockedAt: new Date().toISOString(),
      });
      this._emitStreamEvent({
        ts: Date.now(),
        type: STREAM_EVENT_NAMES.CONTEXT_TRIM_BLOCKED,
        reason: 'retry_exhausted',
        attempts,
        maxAttempts: CONTEXT_TRIM_RETRY_MAX,
      });
      this._resetContextTrimRetryState();
      return;
    }

    let outcome: ReactiveTrimOutcome;
    try {
      outcome = await this.runtime.reactiveTrim(error);
    } catch (trimError) {
      if (!(trimError instanceof ContextInputMeasurementError)) throw trimError;
      await this._blockInputMeasurement(trimError, failedRequestFingerprint);
      return;
    }
    switch (outcome.status) {
      case 'target_reached':
      case 'progress':
        if (!outcome.archived || outcome.after >= outcome.before) {
          throw new Error(`invalid persisted trim outcome: ${outcome.status}`);
        }
        await this._scheduleContextTrimRetry(error, outcome);
        return;
      case 'not_applicable':
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.ITERATION,
          'type=context_trim_not_applicable',
          `reason=${outcome.reason}`,
          `before=${outcome.before}`,
          `primary_window=${outcome.primaryWindow}`,
          `trigger_ratio=${outcome.triggerRatio}`,
          `trigger_tokens=${outcome.triggerTokens}`,
        );
        this._resetContextTrimRetryState();
        await this._dispatchError(error);
        return;
      case 'no_progress':
      case 'policy_conflict':
        await this._enterLlmRequestBlocked({
          version: 2,
          reason: outcome.status,
          requestFingerprint: failedRequestFingerprint,
          before: outcome.before,
          after: outcome.after,
          blockedAt: new Date().toISOString(),
        });
        this._emitStreamEvent({
          ts: Date.now(),
          type: STREAM_EVENT_NAMES.CONTEXT_TRIM_BLOCKED,
          reason: outcome.status,
          before: outcome.before,
          after: outcome.after,
          attempts: this.contextTrimRetryCount,
          maxAttempts: CONTEXT_TRIM_RETRY_MAX,
        });
        this._resetContextTrimRetryState();
        return;
      default: {
        const exhaustive: never = outcome;
        throw new Error(`Unhandled trim outcome: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  /**
   * Phase 1978: context trim 状态的结构化 stream 事实（viewport 分流 retry/blocked 展示）。
   * 只在 trim 路径发；普通错误路径不经此方法。streamWriter 缺席时静默（测试/无 stream 场景）。
   */
  private _emitStreamEvent(event: StreamEvent): void {
    if (!this.streamWriter) return;
    const traceId = this.runtime.getCurrentTraceId();
    this.streamWriter.write(traceId ? { ...event, trace_id: traceId } : event);
  }

  /** Phase 1826: trim 后有界重试（EventLoop 自有预算；不写 LLM 恢复状态）。 */
  private async _scheduleContextTrimRetry(
    error: unknown,
    outcome: { before: number; after: number },
  ): Promise<void> {
    this.contextTrimRetryCount++;
    this.audit.write(
      EVENTLOOP_AUDIT_EVENTS.LLM_RETRY,
      `attempt=${this.contextTrimRetryCount}`,
      `max=${CONTEXT_TRIM_RETRY_MAX}`,
      `delay_ms=${this.contextTrimRetryDelayMs}`,
      `error=${(error as Error).message}`,
    );
    // Phase 1978: 结构化 retry 状态（viewport 据此显示非终局提示）；audit 原事实保留。
    this._emitStreamEvent({
      ts: Date.now(),
      type: STREAM_EVENT_NAMES.CONTEXT_TRIM_RETRY_SCHEDULED,
      attempt: this.contextTrimRetryCount,
      maxAttempts: CONTEXT_TRIM_RETRY_MAX,
      delayMs: this.contextTrimRetryDelayMs,
      before: outcome.before,
      after: outcome.after,
    });
    await this._sleep(this.contextTrimRetryDelayMs, this.waitAbortController?.signal);
    this.contextTrimRetryDelayMs = Math.min(
      this.contextTrimRetryDelayMs * 2,
      this.contextTrimRetryMaxDelayMs,
    );
  }

  private _sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return sleep(systemClock, Math.max(0, ms), { signal }).catch((err) => {
      if (!signal?.aborted) throw err;
    });
  }

  /**
   * Phase 1958 Step D: inbox 等待的统一出口 —— 消费 typed InboxWaitResult 全部分支；
   * 观察失败（observation_failed）显式 FATAL 留证后按原控制流继续（不折叠为正常
   * idle），new_file/timeout/aborted 无需额外动作。
   */
  private async _waitInboxObserved(
    timeoutMs: number,
    signal?: AbortSignal,
    hasPendingWork?: () => Promise<boolean>,
  ): Promise<void> {
    const outcome = await waitForInbox(
      this.loopFs,
      this.audit,
      this.inboxClawRoot,
      timeoutMs,
      signal,
      hasPendingWork,
    );
    this._auditInboxWaitOutcome(outcome);
  }

  /** 观察失败显式留证（保留 context 与原始 reason）；其余分支为正常路径。 */
  private _auditInboxWaitOutcome(outcome: InboxWaitResult): void {
    if (outcome.kind !== 'observation_failed') return;
    this.audit.write(
      EVENTLOOP_AUDIT_EVENTS.FATAL,
      `context=inbox_observation`,
      `watch_context=${outcome.context}`,
      `reason=${outcome.error}`,
    );
  }

  /**
   * Phase 1153 Step C: pre-drain gate.
   * - No blocked state → open with current fingerprint.
   * - Blocked fingerprint unchanged → blocked (fail-closed, wait for inbox).
   * - Blocked fingerprint changed → released (clear state, proceed once).
   * - Peek failure → indeterminate (fail-closed, wait for inbox).
   */
  private async _checkLlmRequestGate(): Promise<LLMRequestGateDecision> {
    if (!this.llmRequestBlocked) {
      return { kind: 'open', fingerprint: await this.runtime.computeTurnRequestFingerprint() };
    }
    if (this.llmRequestBlocked.pendingRelease) {
      return this._releaseLlmRequestGate();
    }
    try {
      let facts: LlmGateReleaseBaseline | undefined;
      if (this.runtime.peekLlmGateFacts) {
        // pending reload 不是释放事实；先在 blocked 路径应用，再读取已提交 revision。
        const controls = await this.runtime.consumePendingControls();
        if (controls.configRevision !== undefined) this.configurationRevision = controls.configRevision;
        facts = await this.runtime.peekLlmGateFacts();
        if (!this.llmRequestBlocked.releaseBaseline) {
          const previous = this.llmRequestBlocked;
          const withBaseline: LLMRequestBlockedState = {
            ...previous,
            releaseBaseline: {
              ...(facts.configurationRevision !== undefined ? { configurationRevision: facts.configurationRevision } : {}),
              userMessageIds: [...facts.userMessageIds],
              providerHealth: facts.providerHealth.map(fact => ({ ...fact })),
            },
          };
          this.llmRequestBlocked = withBaseline;
          try {
            this._writeLlmRequestBlockedState(withBaseline);
          } catch (error) {
            this.llmRequestBlocked = previous;
            throw error;
          }
        }
      }

      const fingerprint = await this.runtime.computeTurnRequestFingerprint();
      const baseline = this.llmRequestBlocked.releaseBaseline;
      const releaseFact = baseline && facts ? this._findLlmGateReleaseFact(baseline, facts) : undefined;
      if (releaseFact) return this._releaseLlmRequestGate(releaseFact, fingerprint);
      if (fingerprint === this.llmRequestBlocked.requestFingerprint) {
        return { kind: 'blocked', state: this.llmRequestBlocked };
      }
      // 既有 session/tools/普通 pending 变化仍由 fingerprint 释放；typed fact 优先且带原因。
      const previous = this._clearLlmRequestBlockedState();
      return { kind: 'released', previous, fingerprint };
    } catch (error) {
      if (error instanceof PendingViewError) {
        return { kind: 'indeterminate', error };
      }
      throw error;
    }
  }

  private _findLlmGateReleaseFact(
    baseline: LlmGateReleaseBaseline,
    current: LlmGateReleaseBaseline,
  ): LlmGateReleaseFact | undefined {
    if (current.configurationRevision !== undefined
      && current.configurationRevision !== baseline.configurationRevision) {
      return { kind: 'config_applied', revision: current.configurationRevision };
    }
    for (const health of current.providerHealth) {
      const previous = baseline.providerHealth.find(fact => fact.providerId === health.providerId);
      if (previous && health.epoch > previous.epoch && health.healthKey !== previous.healthKey) {
        return { kind: 'provider_health_changed', providerId: health.providerId, epoch: health.epoch };
      }
    }
    const previousMessageIds = new Set(baseline.userMessageIds);
    const messageId = current.userMessageIds.find(id => !previousMessageIds.has(id));
    return messageId === undefined ? undefined : { kind: 'new_user_message', messageId };
  }

  private _releaseLlmRequestGate(
    fact?: LlmGateReleaseFact,
    fingerprint?: string,
  ): LLMRequestGateDecision {
    const blocked = this.llmRequestBlocked;
    if (!blocked) throw new Error('LLM request blocked state is not set');
    const releaseFact = fact ?? blocked.pendingRelease?.fact;
    if (!releaseFact) throw new Error('LLM gate release fact is required');
    const pendingRelease = blocked.pendingRelease ?? {
      fact: releaseFact,
      fingerprint: fingerprint ?? blocked.requestFingerprint,
    };
    if (!blocked.pendingRelease) {
      const pending: LLMRequestBlockedState = { ...blocked, pendingRelease };
      this.llmRequestBlocked = pending;
      try {
        this._writeLlmRequestBlockedState(pending);
      } catch (error) {
        // 未落盘的 fact 不能在下一 tick 被当成已提交事实放行。
        this.llmRequestBlocked = blocked;
        throw error;
      }
    }
    const previous = this._clearLlmRequestBlockedState();
    return {
      kind: 'released',
      previous,
      fingerprint: pendingRelease.fingerprint,
      releaseFact: pendingRelease.fact,
    };
  }

  private _llmGateReleaseAuditFacts(fact: LlmGateReleaseFact | undefined): string[] {
    if (!fact) return ['reason=request_fingerprint_changed'];
    if (fact.kind === 'config_applied') return [`reason=${fact.kind}`, `revision=${fact.revision}`];
    if (fact.kind === 'provider_health_changed') {
      return [`reason=${fact.kind}`, `provider_id=${fact.providerId}`, `epoch=${fact.epoch}`];
    }
    return [`reason=${fact.kind}`, `message_id=${fact.messageId}`];
  }

  /**
   * Phase 1158 Step C: drain 后单批处理的 disposition guard。
   * 从 handles 取得到 ack/nack 完成之间，任何 unexpected error 均选择一次 nack
   * 并记录 recovery audit，再进入既有错误调度。
   *
   * Phase 1847: 批次句柄自 prepareInbox 返回起归 EventLoop 处置；格式化（首阶段
   * inbox_format）与后续失败均在本 guard 内回队一次。进入 format 前及 format
   * 成功后检查 stopped：尚未调用 processTurn 时选择 nack 全批
   * （reason='interrupted_before_injection', path='before_injection'）并返回
   * break，不将未执行消息 ack 为完成。
   *
   * Phase 1967 Step B: 预算边界——format 返回 selected/deferred 后先把 deferred
   * 经 deferHandles 回 pending（不计 delivery_attempts）；defer 失败 → 已选+
   * 失败句柄回队并中止本轮。此后 disposition 只作用于 selected；defer 前的
   * 失败仍回队全批。
   */
  private async _processDrainedBatch(args: {
    prepared: PreparedInboxBatch;
    turnFingerprint: string;
    recoveryFacts: LLMRecoveryFacts;
    wrappedCallbacks?: EventLoopStreamCallbacks;
  }): Promise<'continue' | 'break' | 'failed'> {
    type PostDrainStage =
      | 'inbox_format'
      | 'inbox_recheck'
      | 'system_prompt'
      | 'session_messages'
      | 'proactive_trim'
      | 'interrupt_open'
      | 'turn_start_callback'
      | 'process_turn'
      | 'turn_result';

    // Phase 1967 Step B: allHandles = prepare 领取的全批；defer 成功后 disposition
    // 切换为 selected（deferred 已安全回 pending，不再被本轮 ack/nack）。
    const allHandles = args.prepared.entries.map(e => e.handle);
    let dispositionHandles = allHandles;
    let dispositionSelected = false;
    let stage: PostDrainStage = 'inbox_format';
    try {
      // Phase 1847: format 前中断 —— 未注入消息回队，不 ack 为完成
      if (this.stopped) {
        dispositionSelected = true;
        await this.runtime.nackHandles(allHandles, 'interrupted_before_injection', 'before_injection');
        return 'break';
      }
      let formatted = await this.runtime.formatPreparedInbox(args.prepared);
      // Phase 1967 Step B: 预算未选消息 defer 回 pending（不 ack/nack、不计
      // delivery_attempts）；defer 失败 → 已选+失败句柄回队并中止本轮，不继续注入。
      const deferredHandles = formatted.deferred.map(e => e.handle);
      if (deferredHandles.length > 0) {
        const failedDefers = await this.runtime.deferHandles(deferredHandles, 'budget_deferred');
        if (failedDefers.length > 0) {
          dispositionSelected = true;
          await this.runtime.nackHandles(
            [...formatted.selected.map(e => e.handle), ...failedDefers],
            'budget_defer_failed',
            'post_drain_failure',
          );
          return 'break';
        }
      }
      let addressedHandles = formatted.selected.map(e => e.handle);
      dispositionHandles = addressedHandles;
      // Phase 1847: format 成功后、processTurn 前中断 —— 同上回队
      if (this.stopped) {
        dispositionSelected = true;
        await this.runtime.nackHandles(addressedHandles, 'interrupted_before_injection', 'before_injection');
        return 'break';
      }
      stage = 'system_prompt';
      const systemPrompt = await this.runtime.getSystemPrompt();
      const tools = this.runtime.getToolsForLLM();
      stage = 'session_messages';
      const sessionMessages = await this.runtime.getMessages();
      // Phase 1955 Step C：同一 inbox 消息在失败 turn 已持久化于 dialog（checkpoint 保留）
      // 时，重投递不得再次注入成重复 user message——按稳定 inboxId 去重。
      const injected = dedupeReinjectedInboxMessages(sessionMessages, formatted.injected);
      const dedupedCount = formatted.injected.length - injected.length;
      if (dedupedCount > 0) {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.ITERATION,
          `type=resume_injected_deduped`,
          `count=${dedupedCount}`,
        );
      }
      stage = 'proactive_trim';
      const trimmedMessages = await this.runtime.proactiveTrimIfNeeded(
        [...sessionMessages, ...injected], systemPrompt, tools,
      );
      // Phase 2151 B4: the last asynchronous gate before processTurn re-reads the
      // owner terminal fact. Remove any newly stale inbox input from the already
      // trimmed final array as well as from callback/disposition projections.
      let messages = trimmedMessages;
      if (this.runtime.recheckFormattedInbox) {
        stage = 'inbox_recheck';
        const rechecked = await this.runtime.recheckFormattedInbox(formatted);
        const keptIds = new Set(rechecked.selected.map(e => e.message.id));
        const removedIds = new Set(
          formatted.selected.map(e => e.message.id).filter(id => !keptIds.has(id)),
        );
        formatted = rechecked;
        addressedHandles = formatted.selected.map(e => e.handle);
        dispositionHandles = addressedHandles;
        if (removedIds.size > 0) {
          messages = trimmedMessages.filter(message =>
            !message.inboxId || !removedIds.has(message.inboxId));
        }
      }
      // Phase 2476 Step D：最终 selected 为空时不发布可中断目标。
      if (formatted.selected.length === 0) return 'continue';
      const traceId = makeTraceId(randomHex(8));
      const wrappedCallbacks = args.wrappedCallbacks;
      let terminalPublished = false;
      const turnCallbacks: EventLoopStreamCallbacks | undefined = wrappedCallbacks
        ? {
            ...wrappedCallbacks,
            onTurnEnd: () => {
              terminalPublished = true;
              wrappedCallbacks.onTurnEnd?.(traceId);
            },
            onTurnError: (error) => {
              terminalPublished = true;
              wrappedCallbacks.onTurnError?.(error, traceId);
            },
            onTurnInterrupted: (cause, message) => {
              terminalPublished = true;
              wrappedCallbacks.onTurnInterrupted?.(cause, message, traceId);
            },
          }
        : undefined;

      let result!: TurnResult;
      let outcomeError: unknown;
      let hasOutcomeError = false;
      let stoppedBeforeExecution = false;
      if (this.interruptSettlement) {
        // The controller belongs to this target only and exists before open is published.
        const active = { target: traceId, cancel: new AbortController() } as const;
        this.activeInterrupt = active;
        try {
          // Open is the last operation before turn_start. Once it succeeds, every
          // outcome (including callback failure and early stop) waits for close.
          stage = 'interrupt_open';
          const encodedSelection = await this.interruptSettlement.open(traceId, formatted, messages);
          try {
            stage = 'turn_start_callback';
            args.wrappedCallbacks?.onTurnStart?.(formatted.sources, traceId);
            this._publishTurnState('turnStart', traceId);
            if (this.stopped) {
              stoppedBeforeExecution = true;
            } else {
              stage = 'process_turn';
              this.turnInFlight = true;
              try {
                result = await this.runtime.processTurn(
                  messages, systemPrompt, tools, turnCallbacks, traceId, args.recoveryFacts,
                  { signal: active.cancel.signal, recheck: () => this.signalInterrupt(traceId) },
                );
              } catch (error) {
                // silent: 原 outcome 在 close 后按决定审计或重抛，此处不能抢先处置。
                outcomeError = error;
                hasOutcomeError = true;
              } finally {
                this.turnInFlight = false;
                this._publishTurnState('turnFinish');
              }
            }
          } catch (error) {
            // silent: 回调/提前停止失败同属原 outcome，close 前不得进入旧 catch。
            outcomeError = error;
            hasOutcomeError = true;
          }

          const decision = await this.interruptSettlement.close(traceId);
          if (decision === 'stopped') return 'break';
          if (decision === 'accepted') {
            if (hasOutcomeError || (!stoppedBeforeExecution && result.status === 'failed')) {
              this.audit.write(
                EVENTLOOP_AUDIT_EVENTS.FATAL,
                'context=interrupt_accepted_outcome',
                `trace_id=${traceId}`,
                `error=${formatErr(hasOutcomeError ? outcomeError : result.error)}`,
              );
            }
            const settled = await this.interruptSettlement.settle(
              traceId,
              encodedSelection,
              formatted.selected.map(entry => ({ id: entry.message.id, handle: entry.handle })),
            );
            if (!settled) return 'break';
            if (!terminalPublished) {
              try {
                turnCallbacks?.onTurnInterrupted?.(LOOP_INTERRUPT_CAUSES.user_interrupt);
              } catch (error) {
                // Terminal projection is isolated from the already accepted input disposition.
                try {
                  this.audit.write(
                    EVENTLOOP_AUDIT_EVENTS.FATAL,
                    'context=interrupt_terminal_fallback',
                    `trace_id=${traceId}`,
                    `error=${formatErr(error)}`,
                  );
                } catch (auditError) {
                  writeHostStderr(`[event-loop] interrupt terminal audit failed: ${formatErr(auditError)}\n`); // console: terminal and audit both failed; stderr is the last evidence surface
                }
              }
            }
            return 'break';
          }
          // Only a durable ended decision restores the original outcome path.
          if (hasOutcomeError) throw outcomeError;
          if (stoppedBeforeExecution) {
            dispositionSelected = true;
            await this.runtime.nackHandles(addressedHandles, 'interrupted_before_injection', 'before_injection');
            return 'break';
          }
        } finally {
          if (this.activeInterrupt === active) this.activeInterrupt = undefined;
        }
      } else {
        stage = 'turn_start_callback';
        args.wrappedCallbacks?.onTurnStart?.(formatted.sources, traceId);
        // Phase 2135 Step B：turn_start 发布成功后标记 active；sink 故障不阻断业务。
        this._publishTurnState('turnStart', traceId);
        stage = 'process_turn';
        this.turnInFlight = true;
        const running = this.runtime.processTurn(
          messages, systemPrompt, tools, turnCallbacks, traceId, args.recoveryFacts,
        );
        result = await running.finally(() => {
          this.turnInFlight = false;
          this._publishTurnState('turnFinish');
        });
      }
      stage = 'turn_result';

      if (result.status === 'success') {
        dispositionSelected = true;
        await this.runtime.ackHandles(addressedHandles, 'normal_turn_end');
        this._resetContextTrimRetryState();
        return 'continue';
      }
      if (result.status === 'interrupted') {
        dispositionSelected = true;
        if (result.cause === 'idle_timeout') {
          await this.runtime.nackHandles(addressedHandles, result.cause, 'graceful_interrupt');
        } else {
          await this.runtime.ackHandles(addressedHandles, 'graceful_interrupt');
        }
        return 'break';
      }
      dispositionSelected = true;
      await this._handleFailedTurn(result, addressedHandles, args.turnFingerprint);
      return 'failed';
    } catch (error) {
      if (error instanceof LLMRecoveryWaitRequiredError) {
        if (!dispositionSelected) {
          dispositionSelected = true;
          // typed 等待不是业务失败；先把当前 disposition 来源回队，再执行 owner 安排。
          await this.runtime.nackHandles(dispositionHandles, 'llm_recovery_wait', 'llm_recovery_wait');
        }
        if (!error.factsAccepted) {
          // 另一 invocation 持活跃句柄：ready 也不能立即重试，等待其结束或新事实。
          return (await this._waitForFactsRetry()) ? 'continue' : 'break';
        }
        const outcome = await this._waitOnSchedule(error.schedule);
        return outcome === 'stopped' ? 'break' : 'continue';
      }
      if (!dispositionSelected) {
        dispositionSelected = true;
        // Phase 1967 Step B: defer 前出错回队全批；defer 成功后只回队 selected
        // （deferred 已在 pending，不重复结算）。
        await this.runtime.nackHandles(
          dispositionHandles,
          formatErr(error),
          'post_drain_failure',
        );
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.POST_DRAIN_FAILURE_RECOVERED,
          `stage=${stage}`,
          `handles=${dispositionHandles.length}`,
          `error=${formatErr(error)}`,
        );
      }
      if (stage === 'proactive_trim' && error instanceof ContextInputMeasurementError) {
        await this._blockInputMeasurement(error, args.turnFingerprint);
        return 'failed';
      }
      // Phase 1944 Step B: disposition 事实由 Runtime 转发 LLM owner 结论；
      // EventLoop 此处只留调度观察（消息已 nack 回队），不自行分类 provider 错误。
      const postDrainDisposition = this.runtime.getLLMFailureDisposition(error);
      if (postDrainDisposition === 'provider_recovery_scheduled') {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.ITERATION,
          `type=llm_failure_deferred`,
          `stage=${stage}`,
          `owner=llm-orchestrator`,
          `fingerprint=${args.turnFingerprint}`,
        );
        await this._waitForScheduledLlmRecovery();
      } else {
        await this._dispatchError(error);
      }
      return 'failed';
    }
  }

  /**
   * Phase 1153 Step C: open-chain execution with per-iteration gate.
   * Each chain iteration recomputes the gate and binds the fingerprint to that
   * turn's failure handling; the run-entry fingerprint is never reused across turns.
   *
   * Phase 1158 Step C: post-drain pipeline 移入 _processDrainedBatch，由 disposition
   * flag 保证任何 unexpected error 只选择一次 ack/nack。
   */
  private async _runOpenChain(
    entryFingerprint: string,
  ): Promise<'completed' | 'failed' | 'idle'> {
    if (!(await this._recoverInterruptedInputs())) return 'idle';
    await this._cleanupInterruptControls();
    const streamCallbacks = this.streamWriter
      ? createStreamCallbacks(this.streamWriter, this.runtime)
      : undefined;
    // 无 streamWriter 也保留 turn-state terminal 收束；stream 写抛错时 finally 仍收束。
    const wrappedCallbacks: EventLoopStreamCallbacks | undefined = streamCallbacks || this.turnState
      ? {
          ...streamCallbacks,
          onTurnEnd: (traceId) => {
            try { streamCallbacks?.onTurnEnd?.(traceId); } finally { this._publishTurnState('turnEnd'); }
          },
          onTurnError: (error, traceId) => {
            try { streamCallbacks?.onTurnError?.(error, traceId); } finally { this._publishTurnState('turnError'); }
          },
          onTurnInterrupted: (cause, message, traceId) => {
            try { streamCallbacks?.onTurnInterrupted?.(cause, message, traceId); } finally { this._publishTurnState('turnInterrupted'); }
          },
        }
      : undefined;

    let chainIters = 0;
    let chainTotal = 0;
    let firstInjected = 0;
    let turnFingerprint = entryFingerprint;
    let sawFailure = false;

    while (!this.stopped) {
      if (chainIters > 0) {
        if (!(await this._recoverInterruptedInputs())) {
          return sawFailure ? 'failed' : 'completed';
        }
        await this._cleanupInterruptControls();
        const gate = await this._checkLlmRequestGate();
        if (gate.kind === 'blocked' || gate.kind === 'indeterminate') {
          this.audit.write(
            gate.kind === 'blocked'
              ? EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_GATE
              : EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_PEEK_FAILED,
            `fingerprint=${this.llmRequestBlocked?.requestFingerprint ?? ''}`,
          );
          await this._waitInboxObserved(this.fallbackTimeoutMs, this.waitAbortController?.signal);
          return sawFailure ? 'failed' : 'completed';
        }
        if (gate.kind === 'released') {
          this.audit.write(
            EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_RELEASED,
            `old=${gate.previous.requestFingerprint}`,
            `new=${gate.fingerprint}`,
            ...this._llmGateReleaseAuditFacts(gate.releaseFact),
          );
        }
        turnFingerprint = gate.fingerprint;
      }

      const recoveryFacts = await this._collectRecoveryFacts();
      if (!recoveryFacts) break;
      // Phase 1847: 原始批次交接 —— 先取未格式化消息/句柄（句柄自此归 EventLoop），
      // 格式化在 _processDrainedBatch 的 disposition guard 内执行。
      const prepared = await this.runtime.prepareInbox();
      if (prepared.entries.length === 0) break;
      // Phase 1869 (Step C): 进入 turn 前的同契约重复提醒系统侧合并。
      const effective = await this._mergeDuplicateRecoveryReminders(prepared);

      if (chainIters === 0) {
        firstInjected = effective.entries.length;
      }
      chainTotal += effective.entries.length;
      chainIters++;

      const action = await this._processDrainedBatch({
        prepared: effective,
        turnFingerprint,
        recoveryFacts,
        wrappedCallbacks,
      });
      if (action === 'failed') {
        sawFailure = true;
        break;
      }
      if (action === 'break') break;

      if (chainIters >= REACT_CHAIN_MAX_ITERATIONS) {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.ITERATION,
          `type=${LOOP_ITERATION_TYPES.chain_limited}`,
          `injected=${firstInjected}`,
          `chain_total=${chainTotal}`,
        );
        break;
      }
    }

    if (chainIters > 0) {
      if (chainIters < REACT_CHAIN_MAX_ITERATIONS) {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.ITERATION,
          `type=${LOOP_ITERATION_TYPES.chain}`,
          `injected=${firstInjected}`,
          `chain_total=${chainTotal}`,
        );
      }
      await this.onBatchComplete?.();
      return sawFailure ? 'failed' : 'completed';
    }

    await this._waitInboxObserved(this.fallbackTimeoutMs, this.waitAbortController?.signal);
    return 'idle';
  }

  /** turn-state 是旁路持久事实：写失败只审计，绝不改变 turn 业务控制流。 */
  private _publishTurnState(
    operation: keyof EventLoopTurnStateSink,
    traceId?: Parameters<EventLoopTurnStateSink['turnStart']>[0],
  ): void {
    if (!this.turnState) return;
    try {
      if (operation === 'turnStart') this.turnState.turnStart(traceId);
      else this.turnState[operation]();
    } catch (error) {
      try {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.TURN_STATE_WRITE_FAILED,
          `operation=${operation}`,
          `reason=${formatErr(error)}`,
        );
      } catch (auditError) {
        // 旁路事实与审计均不得阻断 turn；stderr 保留二次失败证据。
        writeHostStderr(`[event-loop] turn-state audit failed: ${formatErr(auditError)}\n`); // console: audit 通道二次失败，stderr 是最后留证面
      }
    }
  }

  private async _dispatchError(err: unknown): Promise<void> {
    await dispatchError(err, {
      audit: this.audit,
      signal: this.waitAbortController?.signal,
      interruptRecoveryDelayMs: this.interruptRecoveryDelayMs,
      unknownErrorRecoveryDelayMs: this.unknownErrorRecoveryDelayMs,
    });
  }

  /**
   * Phase 1396 Step E: 每 tick 起点观察执行停滞。observe 失败不阻断主循环
   * （audit 后继续），恢复失败不能拖垮正常调度。
   */
  private async _observeExecutionRecovery(): Promise<void> {
    if (!this.executionRecovery || !this.executionRecoveryDeps) return;
    try {
      const probe = await this.executionRecoveryDeps.probeActivity();
      // active contract 存在但无持久 activity 事实可判 → 跳过（probe 组装方应以
      // contract 创建时间兜底；仍 null 说明事实源不可用，不得用内存 timer 代替）。
      if (probe.activeContractId && probe.lastActivityAt === null) return;
      await this.executionRecovery.observe({
        activeContractId: probe.activeContractId,
        lastActivityAt: probe.lastActivityAt ?? 0,
        lastToolCallAt: probe.lastToolCallAt ?? 0,
        turnInFlight: this.turnInFlight,
        // turn 在途只由 EventLoop 自身观察，不从 L2b admission 反推 agent 工作。
        retryInFlight: this.turnInFlight,
        asyncTaskInFlight: (await this.executionRecoveryDeps.isAsyncTaskInFlight?.()) ?? false,
      });
    } catch (err) {
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.FATAL,
        `context=executionRecovery`,
        `reason=${formatErr(err)}`,
      );
    }
  }

  /**
   * Phase 1842: 执行恢复交付义务的真实 owner 适配。
   * 自恢复 resume 只走自身 inbox（高优消息，正常 drain 消费），不直接调 Runtime
   * reentrant API。恢复消息不产生 stream LLM output，不会被 probe 误判为业务 progress。
   *
   * 顺序不可交换（先查→未命中才写→写后再查）：
   * - 以冻结的稳定 delivery.id 经 metadata 关联键查询 owner 消息存在证据
   *   （pending/inflight/done 任一即确认——已被消费也算投递证据；failed/
   *   misrouted 按 owner 显式语义不扫，不算确认来源）；
   * - 查询失败（非缺失）不能当 absent，直接 pending 返回，绝不写；
   * - 写抛错（包括「已提交后抛错」）不在当次立刻再写，留给下一 observe 查询调和；
   * - 只消费 findByExtraMeta 的存在事实，不从文件名推身份（owner 生成的文件名
   *   含另一个 UUID），也不把查询结果误当完整消息内容。
   * protected 只为真实类型化测试子类调用，不是面向上层模块的配置/端口。
   */
  protected async _deliverExecutionResume(
    request: ExecutionRecoveryDeliveryRequest,
  ): Promise<ExecutionRecoveryDeliveryOutcome> {
    const { delivery } = request;
    // reader 用实际注入的 pending 路径推导 inbox baseDir（按实际注入路径，不硬编码
    // 另一个 inbox）；每次调用创建只读 reader 句柄，路径依赖固定。只 findByExtraMeta，
    // 不 init/drain/ack。done 不设时间截止（includeDoneWithinMs: Infinity）。
    const reader = createInboxReader(this.agentFs, this.audit, this.inboxClawRoot);
    const query = () =>
      reader.findByExtraMeta(EXECUTION_RECOVERY_DELIVERY_META_KEY, delivery.id, {
        includeDoneWithinMs: Infinity,
      });

    let before: Awaited<ReturnType<typeof query>>;
    try {
      before = await query();
    } catch (error) {
      // 结构化 outcome 暴露原 error（DP-2），由 controller 审计 stage/error。
      return { error, kind: 'pending', stage: 'query_before' };
    }
    if (before) return { kind: 'confirmed' };

    try {
      await writeInboxAsync(this.agentFs, this.inboxClawRoot, {
        id: delivery.id,
        type: EXECUTION_RECOVERY_MESSAGE_TYPE,
        from: this.clawId,
        to: '',
        priority: 'high',
        content: delivery.body,
        timestamp: new Date(delivery.scheduledAt).toISOString(),
        metadata: {
          contract_id: request.contractId,
          [EXECUTION_RECOVERY_DELIVERY_META_KEY]: delivery.id,
        },
      }, this.audit);
    } catch (error) {
      // 结构化 outcome 暴露原 error（包括「已提交后抛错」），不在当次立刻再写。
      return { error, kind: 'pending', stage: 'write' };
    }

    let after: Awaited<ReturnType<typeof query>>;
    try {
      after = await query();
    } catch (error) {
      // 结构化 outcome 暴露原 error，不能 false confirmed。
      return { error, kind: 'pending', stage: 'query_after' };
    }
    return after
      ? { kind: 'confirmed' }
      : {
          kind: 'pending',
          stage: 'query_after',
          error: new Error('execution recovery message not observed after write'),
        };
  }

  /**
   * Phase 1843: 新登记前只读查询本 claw 是否已有同契约执行提醒。
   * 精确三要素匹配：type=execution_recovery、from=本 claw、
   * metadata.contract_id=当前选中契约（不能只按 contract_id——其他系统消息也用；
   * 不按 delivery 关联 ID——旧 epoch/1842 前提醒没有该字段）。消息年龄、正文、
   * priority、是否具有 1842 metadata 均不影响匹配。仅 peek，无 init/drain/ack/
   * cleanup；owner 异常原样传播给 controller，不在适配层 catch 折空。
   * Phase 1869 (Step C): 事实面从 pending 单视图扩为未结算双位置
   * （peekUnsettled = pending + inflight）——reconcile degraded 残留的 inflight
   * 提醒同样构成抑制事实，不再以 pending-only 推出全队列唯一；命中总数入审计。
   * 使用实际注入的 pending 路径推导 inbox baseDir，不硬编码默认 inbox。
   * protected 只为真实类型化测试子类调用，不是面向上层模块的配置/端口。
   */
  protected async _findPendingExecutionResume(contractId: string): Promise<PendingExecutionResume> {
    const reader = createInboxReader(this.agentFs, this.audit, this.inboxClawRoot);
    const hits = await reader.peekUnsettled({
      type: EXECUTION_RECOVERY_MESSAGE_TYPE,
      from: this.clawId,
      contractId,
    });
    const first = hits[0];
    return first ? { kind: 'present', messageId: first.id, count: hits.length } : { kind: 'absent' };
  }

  /**
   * Phase 1869 (Step C): drain 领取后、进入 turn 前的同契约重复提醒合并
   * （2026-09-20 用户拍板合并协议：重复提醒是系统窗口机制的记账，系统侧
   * 合并、agent 只收一条）。
   *
   * 分组：本批 type=execution_recovery 且 from=本 claw 的消息按
   * metadata.contract_id 分组；每组单条不受影响（即唯一唤醒机会）。
   * 交付优先级（每组至多交付一条）：① metadata 的 delivery_id 命中本 claw
   * record 当前义务者；② 无命中（legacy 无 id / record 无义务）→ 组内最新
   * 一条（timestamp）。判定所需事实不足（无 record / 读取失败退化批次内规则）
   * 审计留证、不静默。
   * 合并处置（其余每条）：ack 到 done/（正文保留、不删除、不召回）+ 独立审计
   * （contract/merged_id/kept_id/location）。跨契约、其他 message type 完全不
   * 受影响；合并的是重复积压，不是提醒节奏节流。
   */
  private async _mergeDuplicateRecoveryReminders(
    prepared: PreparedInboxBatch,
  ): Promise<PreparedInboxBatch> {
    const groups = new Map<string, PreparedInboxEntry[]>();
    for (const entry of prepared.entries) {
      const message = entry.message;
      if (message.type !== EXECUTION_RECOVERY_MESSAGE_TYPE) continue;
      if (message.from !== this.clawId) continue;
      const contractId = message.metadata?.contract_id;
      if (typeof contractId !== 'string' || contractId.length === 0) continue;
      const group = groups.get(contractId);
      if (group) {
        group.push(entry);
      } else {
        groups.set(contractId, [entry]);
      }
    }

    const mergedEntries: PreparedInboxEntry[] = [];
    for (const [contractId, entries] of groups) {
      if (entries.length < 2) continue;
      const obligationId = this._currentRecoveryObligationId(contractId);
      const keeper =
        (obligationId !== undefined
          ? entries.find(e => e.message.metadata?.[EXECUTION_RECOVERY_DELIVERY_META_KEY] === obligationId)
          : undefined) ?? newestRecoveryEntry(entries);
      for (const entry of entries) {
        if (entry === keeper) continue;
        mergedEntries.push(entry);
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.EXECUTION_RECOVERY_DUPLICATE_MERGED,
          `contract=${contractId}`,
          `merged_id=${entry.message.id}`,
          `kept_id=${keeper.message.id}`,
          `location=inflight`,
        );
      }
    }
    if (mergedEntries.length === 0) return prepared;

    const mergedSet = new Set(mergedEntries);
    const keptEntries = prepared.entries.filter(e => !mergedSet.has(e));
    // ack 到 done/（原文留存、不删除）。ack 失败由 Runtime 逐条审计
    // （INBOX_ACK_FAILED），消息留在 inflight/，重启 reconcile 回队、下轮重判（幂等）。
    await this.runtime.ackHandles(mergedEntries.map(e => e.handle), 'duplicate_merged');
    return { entries: keptEntries };
  }

  /**
   * Phase 1869 (Step C): 读本 claw 当前 recovery 义务身份（合并判定用，同一
   * store 实例、无第二写端）。记录缺失（含未注入 recovery 的测试装配）→
   * undefined，退化为批次内规则；读取/解析失败 → FATAL 审计 + undefined
   * （事实不足显式留证，不静默、不阻断交付）。
   */
  private _currentRecoveryObligationId(contractId: string): string | undefined {
    if (!this.executionRecoveryStore) return undefined;
    try {
      return this.executionRecoveryStore.load(contractId)?.delivery?.id;
    } catch (error) {
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.FATAL,
        `context=duplicateMergeRecordRead`,
        `contract=${contractId}`,
        `error=${formatErr(error)}`,
      );
      return undefined;
    }
  }

  /** Phase 1826: trim 重试预算（纯内存，EventLoop 自有语义）。 */
  private _resetContextTrimRetryState(): void {
    this.contextTrimRetryCount = 0;
    this.contextTrimRetryDelayMs = this.contextTrimRetryInitialDelayMs;
  }

  /**
   * Phase 1154 Step E: load and validate LLM-request blocked state.
   * 只认现行 v2 文件（`llm-request-blocked-state.json`）；phase 1890 Step D 起
   * legacy v1（`context-blocked-state.json`）回退与 provider 类阻断 adopt 交接删除
   * （存量废弃）——provider 类 reason 按非法 schema fail-closed。
   * Invalid schema/version/reason/fingerprint → audit fatal and fail-closed (throw).
   */
  private async _loadLlmRequestBlockedState(): Promise<void> {
    let raw: string | undefined;

    try {
      raw = this.agentFs.readSync(hostPath.join(STATUS_SUBDIR, LLM_REQUEST_BLOCKED_STATE_FILE));
    } catch (e) {
      if (!isFileNotFound(e)) {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.FATAL,
          `context=loadLlmRequestBlockedState`,
          `reason=read_failed`,
          `file=v2`,
          `error=${formatErr(e)}`,
        );
        throw new Error(`Failed to load LLM request blocked state: ${formatErr(e)}`);
      }
      raw = undefined;
    }

    if (raw === undefined) return;

    let saved: unknown;
    try {
      saved = JSON.parse(raw);
    } catch (e) {
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.FATAL,
        `context=loadLlmRequestBlockedState`,
        `reason=parse_failed`,
        `file=v2`,
        `error=${formatErr(e)}`,
      );
      throw new Error(`Failed to parse LLM request blocked state: ${formatErr(e)}`);
    }

    if (!this._isValidLlmRequestBlockedState(saved)) {
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.FATAL,
        `context=loadLlmRequestBlockedState`,
        `reason=schema_invalid`,
        `file=v2`,
        `actual=${JSON.stringify(saved)}`,
      );
      throw new Error('Invalid LLM request blocked state schema');
    }

    this.llmRequestBlocked = saved;
  }

  private _isValidLlmRequestBlockedState(saved: unknown): saved is LLMRequestBlockedState {
    if (typeof saved !== 'object' || saved === null) return false;
    const s = saved as Record<string, unknown>;
    if (s.version !== 2) return false;
    if (typeof s.requestFingerprint !== 'string' || s.requestFingerprint.length === 0) return false;
    if (typeof s.blockedAt !== 'string') return false;
    if (s.releaseBaseline !== undefined && !this._isValidLlmGateReleaseBaseline(s.releaseBaseline)) return false;
    if (s.pendingRelease !== undefined) {
      if (typeof s.pendingRelease !== 'object' || s.pendingRelease === null) return false;
      const pending = s.pendingRelease as Record<string, unknown>;
      if (typeof pending.fingerprint !== 'string' || pending.fingerprint.length === 0
        || !this._isValidLlmGateReleaseFact(pending.fact)) return false;
    }

    if (s.reason === 'no_progress' || s.reason === 'policy_conflict') {
      if (typeof s.before !== 'number' || typeof s.after !== 'number') return false;
      return true;
    }

    if (s.reason === 'retry_exhausted') {
      if (typeof s.attempts !== 'number' || typeof s.maxAttempts !== 'number') return false;
      return true;
    }

    // Phase 1956 Step E：recovery_required blocked（detail 为阻断原因证据）。
    if (s.reason === 'recovery_required') {
      return typeof s.detail === 'string';
    }

    // provider 类 reason（invalid_request / permanent_provider_error）归 owner
    // （phase 1826）；phase 1890 Step D 起此处不再接受（按 schema_invalid fail-closed）。
    return false;
  }

  private _isValidLlmGateReleaseBaseline(value: unknown): value is LlmGateReleaseBaseline {
    if (typeof value !== 'object' || value === null) return false;
    const baseline = value as Record<string, unknown>;
    if (baseline.configurationRevision !== undefined && typeof baseline.configurationRevision !== 'string') return false;
    if (!Array.isArray(baseline.userMessageIds)
      || !baseline.userMessageIds.every(id => typeof id === 'string' && id.length > 0)) return false;
    return Array.isArray(baseline.providerHealth) && baseline.providerHealth.every(item => {
      if (typeof item !== 'object' || item === null) return false;
      const fact = item as Record<string, unknown>;
      return typeof fact.providerId === 'string' && fact.providerId.length > 0
        && typeof fact.epoch === 'number' && Number.isInteger(fact.epoch) && fact.epoch >= 0
        && typeof fact.healthKey === 'string' && fact.healthKey.length > 0;
    });
  }

  private _isValidLlmGateReleaseFact(value: unknown): value is LlmGateReleaseFact {
    if (typeof value !== 'object' || value === null) return false;
    const fact = value as Record<string, unknown>;
    if (fact.kind === 'config_applied') return typeof fact.revision === 'string' && fact.revision.length > 0;
    if (fact.kind === 'provider_health_changed') {
      return typeof fact.providerId === 'string' && fact.providerId.length > 0
        && typeof fact.epoch === 'number' && Number.isInteger(fact.epoch) && fact.epoch >= 0;
    }
    return fact.kind === 'new_user_message' && typeof fact.messageId === 'string' && fact.messageId.length > 0;
  }

  /**
   * Phase 1154 Step E: enter LLM-request blocked state atomically.
   * Memory is set first (fail-closed for current process), then persisted.
   * Only emit CONTEXT_BLOCKED after atomic write succeeds; otherwise keep the
   * in-memory gate and throw so the caller cannot report success.
   */
  private async _enterLlmRequestBlocked(state: LLMRequestBlockedState): Promise<void> {
    let persisted = state;
    if (this.runtime.peekLlmGateFacts && !state.releaseBaseline) {
      try {
        const facts = await this.runtime.peekLlmGateFacts();
        persisted = {
          ...state,
          releaseBaseline: {
            ...(facts.configurationRevision !== undefined ? { configurationRevision: facts.configurationRevision } : {}),
            userMessageIds: [...facts.userMessageIds],
            providerHealth: facts.providerHealth.map(fact => ({ ...fact })),
          },
        };
      } catch (error) {
        // 基线不可读时仍先持久 blocked；后续 typed release 不得猜测缺失基线。
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.FATAL,
          'context=readLlmGateReleaseBaseline',
          `reason=${formatErr(error)}`,
        );
      }
    }
    this.llmRequestBlocked = persisted;
    this._writeLlmRequestBlockedState(persisted);
    this.audit.write(
      EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED,
      `reason=${persisted.reason}`,
      `fingerprint=${persisted.requestFingerprint}`,
    );
  }

  private _writeLlmRequestBlockedState(state: LLMRequestBlockedState): void {
    try {
      this.agentFs.ensureDirSync(STATUS_SUBDIR);
      this.agentFs.writeAtomicSync(
        hostPath.join(STATUS_SUBDIR, LLM_REQUEST_BLOCKED_STATE_FILE),
        JSON.stringify(state),
      );
    } catch (error) {
      this.audit.write(
        EVENTLOOP_AUDIT_EVENTS.FATAL,
        `context=saveLlmRequestBlockedState`,
        `reason=${formatErr(error)}`,
      );
      throw error;
    }
  }

  /**
   * Phase 1154 Step E: clear persisted blocked state before clearing memory.
   * Returns the previous state. Throws on non-ENOENT deletion errors so the
   * caller cannot report released while the persisted gate remains.
   */
  private _clearLlmRequestBlockedState(): LLMRequestBlockedState {
    const previous = this.llmRequestBlocked;
    if (!previous) {
      throw new Error('LLM request blocked state is not set');
    }

    try {
      this.agentFs.deleteSync(hostPath.join(STATUS_SUBDIR, LLM_REQUEST_BLOCKED_STATE_FILE));
    } catch (error) {
      if (!isFileNotFound(error)) {
        this.audit.write(
          EVENTLOOP_AUDIT_EVENTS.FATAL,
          `context=clearLlmRequestBlockedState`,
          `reason=${formatErr(error)}`,
        );
        throw error;
      }
    }

    this.llmRequestBlocked = undefined;
    return previous;
  }

  /**
   * P1-11: 从 agentDir 解析 chestnut root 目录。
   * agentDir 形态：<root>/motion（motion）或 <root>/claws/<id>（claw）。
   * 避免 motion 字面，按路径形状判断。
   */
  private _resolveRootFs(
    fsFactory: (baseDir: string) => FileSystem,
    agentDir: string,
  ): FileSystem {
    // 用 hostPath.resolveFrom 而非 path.dirname 避免 no-clawdir-path-anti-pattern。
    const parentDir = hostPath.resolveFrom(agentDir, '..');
    const rootDir = hostPath.basename(parentDir) === 'claws'
      ? hostPath.resolveFrom(parentDir, '..')
      : parentDir;
    return fsFactory(rootDir);
  }
}
