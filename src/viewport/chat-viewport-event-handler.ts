/**
 * Stream event dispatch (big switch)
 * What: handles all stream.jsonl event types and routes to appropriate UI/state updates
 * When: each event from the main or task stream reader
 * Why: event source schema changes independently of display or turn tracking logic
 */

import * as path from 'path';
import { formatErr } from "../foundation/node-utils/index.js";
import { createDirContext } from '../foundation/audit/index.js';
import { createStreamReader, STREAM_FILE } from '../foundation/stream/index.js';
import { TASKS_QUEUES_RESULTS_DIR, readShortTaskId, adoptLegacyShortTaskId } from '../core/async-task-system/index.js';
import { VIEWPORT_AUDIT_EVENTS } from './viewport-audit-events.js';

import type { StreamReader } from '../foundation/stream/index.js';
import type { CliStreamEvent } from './stream-event-types.js';
import type { AuditLog } from '../foundation/audit/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import type { TurnTracker } from './chat-viewport-types.js';
import type { MainTurnUIController } from './main-turn-ui.js';
import type { createViewportObservability } from './chat-viewport-observability.js';
import { type TaskId, makeFullTaskId, deriveShortIdFromTaskId } from '../core/async-task-system/index.js';
import type { DescriptorSink } from './viewport-render-descriptor.js';
import { formatIsoClock } from './time.js';
import { formatRecoveryErrorClass } from './recovery-display.js';


export interface TaskWatch {
  taskKind: string;
  silent: boolean;
  fileSize: number;
  leftover: string;
  streamReader: StreamReader | null;
  lastEventMs: number;
}

/**
 * phase 31 P2.4: EventHandlerDeps 按 role 拆 ISP align。
 */

interface TurnLifecycleRole {
  turnTracker: TurnTracker;
  mainUI: MainTurnUIController;
}

interface DisplayRenderRole {
  sink: DescriptorSink;
}

interface InboxFilterRole {
  showSystemMessages: boolean;
  showContractEvents: boolean;
  label: string;
}

interface TaskWatchRole {
  agentDir: string;
  fsFactory: (baseDir: string) => FileSystem;
  taskWatchMap: Map<string, TaskWatch>;
  handleTaskEvent: (taskId: TaskId, ev: unknown) => void;
  stopTaskWatch: (taskId: TaskId) => Promise<void>;
  taskStatusBar: {
    addTrack(taskId: TaskId, taskKind: string): void;
    addMigratedExec(track: { taskId: TaskId; command: string; startedAt: number }): void;
    removeMigratedExec(taskId: TaskId): void;
  };
}

interface ObservabilityRole {
  audit: AuditLog;
  observability: ReturnType<typeof createViewportObservability>;
}

interface PendingResolutionRole {
  resolvePending: (count: number) => void;
}

// Phase 1992: thinking display mode 归 MainTurnUI 消费（deps.getThinkingMode），
// event handler 只发语义 block、不读 mode、不构造 ANSI。
export type EventHandlerDeps = TurnLifecycleRole & DisplayRenderRole & InboxFilterRole & TaskWatchRole & ObservabilityRole & PendingResolutionRole;

export function createEventHandler(deps: EventHandlerDeps) {
  // phase 1277: 连续失败序列中 ALL_FAILED 只报第一次；成功 turn（turn_end）重置。
  let allFailedReported = false;
  return function handleEvent(event: CliStreamEvent): void {
    deps.observability.recordEvent(event.type);
    switch (event.type) {
      case 'turn_start': {
        deps.turnTracker.begin(event.trace_id);
        deps.mainUI.flushThinking();
        deps.mainUI.flushStreaming();
        deps.mainUI.enterPhase('idle');
        deps.mainUI.clearPreview();
        const srcs = event.sources;
        const userCount = srcs?.filter(s => s.type === 'user_chat' || s.type === 'user_inbox_message').length ?? 0;
        deps.resolvePending(userCount);
        if (deps.showSystemMessages && srcs && srcs.length > 0) {
          // phase 436: user_chat + user_inbox_message 都属于用户意图来源；
          // 其余来源（heartbeat、task_result、contract_* 等）才作为系统消息展示。
          const sysParts = srcs
            .filter(s => s.type !== 'user_chat' && s.type !== 'user_inbox_message')
            .map(s => s.text);
          if (sysParts.length > 0) {
            deps.sink.emit({ kind: 'text-line', color: '\x1b[33m', text: `> ${sysParts.join(' | ')}` });
          }
        }
        break;
      }

      case 'llm_start':
        deps.turnTracker.llmStart(event.trace_id);
        deps.mainUI.flushThinking();
        deps.mainUI.flushStreaming();
        deps.mainUI.enterPhase('waiting_llm');
        deps.mainUI.clearPreview();
        break;

      case 'thinking_delta': {
        deps.mainUI.enterPhase('waiting_llm');   // idempotent — spinner 继续转
        const thinkingBuf = deps.mainUI.appendToThinking(event.delta);
        // Phase 1992: 语义 block 直发；mode 判断/缩进/dim 全归 MainTurnUI renderer
        deps.mainUI.setPreview({ kind: 'thinking', text: thinkingBuf });
        break;
      }

      case 'text_delta': {
        deps.mainUI.flushThinking();
        deps.mainUI.enterPhase('streaming_text');
        const streamBuf = deps.mainUI.appendToBuffer(event.delta);
        deps.mainUI.setPreview({ kind: 'text', text: streamBuf, streaming: true });
        break;
      }

      case 'text_end': {
        deps.mainUI.enterPhase('streaming_text');
        const streamBuf = deps.mainUI.appendToBuffer('');
        if (!streamBuf) break;
        const clean = streamBuf.endsWith('▋') ? streamBuf.slice(0, -1) : streamBuf;
        deps.mainUI.setPreview({ kind: 'text', text: clean, streaming: false });
        deps.mainUI.flushDisplay?.();
        break;
      }

      case 'send_content_delta': {
        // No flushStreaming() here: per-delta flush would commit each
        // streamed fragment as its own finished line (phase 1273). Turn-start
        // and llm-start already flush stale text residue before the reply
        // stream; the accumulated buffer is flushed once at send_content_end.
        deps.mainUI.enterPhase('streaming_text');
        const streamBuf = deps.mainUI.appendToBuffer(event.delta);
        deps.mainUI.setPreview({ kind: 'send-content', text: streamBuf, streaming: true });
        break;
      }

      case 'send_content_end': {
        deps.mainUI.flushStreamingNormal();
        deps.mainUI.clearPreview();
        deps.mainUI.flushDisplay?.();
        break;
      }

      case 'tool_call': {
        deps.mainUI.flushThinking();
        deps.mainUI.flushStreaming();
        const toolName = String(event.name ?? '');
        const displayName = toolName;
        deps.sink.emit({ kind: 'text-line', color: '\x1b[36m', text: `⚙ ${displayName}` });
        deps.mainUI.enterPhase('running_tool', event.name);
        deps.mainUI.clearPreview();
        break;
      }

      case 'tool_result': {
        deps.mainUI.flushThinking();
        deps.mainUI.flushStreaming();
        deps.mainUI.enterPhase('idle');
        const icon = event.success ? '✓' : '✗';
        const step = event.step ?? '?';
        const maxSteps = event.maxSteps ?? '?';
        deps.mainUI.clearPreview();
        deps.sink.emit({
          kind: 'text-line',
          color: '\x1b[2m',
          text: `  ${icon} [${step}/${maxSteps}] ${event.summary}`,
        });
        break;
      }

      case 'turn_end': {
        const ended = deps.turnTracker.end(event.trace_id);
        // Only an explicitly stale trace is suppressed. Legacy terminal events
        // without identity keep their display semantics; the tracker still
        // refuses to reset a different visible target.
        if (event.trace_id !== undefined && ended === false) break;
        // Cursor disappearance signals completion; no extra separator needed
        // phase 1277: 成功 turn 重置 ALL_FAILED 去重标记（失败轮次无 turn_end）。
        allFailedReported = false;
        break;
      }

      case 'turn_interrupted': {
        const interruptSrc = deps.turnTracker.getInterruptSource();
        if (!deps.turnTracker.interrupted(event.trace_id)) break;
        const msg = event.message;
        const display = typeof msg === 'string' ? msg
          : interruptSrc === 'esc' ? 'Interrupted (Esc)' : 'Interrupted';
        deps.sink.emit({
          kind: 'text-line', color: '\x1b[33m', text: display });
        deps.mainUI.flushDisplay?.();
        break;
      }

      case 'turn_error': {
        const aborted = deps.turnTracker.abort(event.trace_id);
        if (event.trace_id !== undefined && aborted === false) break;
        const errorMsg = event.error;
        const errStr = typeof errorMsg === 'string' ? errorMsg : String(errorMsg);
        // Phase 1978: context exceeded 是可恢复态（EventLoop 随后 trim + 有界重试），
        // 由 context_trim_retry_scheduled / context_trim_blocked 结构化事件负责展示；
        // 不显示红色终局行。普通错误仍走下方既有红行/去重。
        if (errStr.startsWith('[LLM_CONTEXT_EXCEEDED]')) break;
        // phase 1277: 连续失败序列只报第一次 ALL_FAILED（后续轮次是重复确认，
        // 由 provider_failed + 等待行表达）。识别按 error 前缀
        // （产生端 turn_error 的 error 以 [LLM_ALL_PROVIDERS_FAILED] 开头）。
        const isAllFailed = errStr.startsWith('[LLM_ALL_PROVIDERS_FAILED]');
        if (isAllFailed && allFailedReported) break;
        if (isAllFailed) allFailedReported = true;
        deps.sink.emit({ kind: 'text-line', color: '\x1b[31m', text: `✗ Error: ${errStr}` });
        break;
      }

      case 'provider_info': {
        const providerName = event.name;
        const providerModel = event.model;
        const isFallback = event.isFallback;
        const fallbackNote = isFallback ? ' \x1b[38;5;214m(fallback)\x1b[0m' : '';
        deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text: `Model: ${providerModel} · ${providerName}${fallbackNote}` });
        break;
      }

      case 'provider_attempt_failed': {
        // phase 1276: provider 内部重试推进（attempt 1/3、2/3…）不呈现给用户；
        // 渲染端静默、audit（handleEvent 开头 recordEvent）保留。用户可见的
        // provider 失败信息由 provider_failed case 承担（挂了 + 原因）。
        break;
      }

      case 'llm_retry_waiting': {
        // Phase 1268 Step D: EventLoop-owned turn retry/cooldown 调度行。
        // CLI 只渲染 owner 结构化字段，不解析 error 文本、不自行决定调度。
        const stage = event.stage;
        const action = event.action;
        // phase 1276: gated 与 scheduled 表达同一等待（scheduled 已带 resume 锚点），去重。
        if (action === 'gated') break;
        const attempt = typeof event.attempt === 'number' ? event.attempt : '?';
        const maxAttempts = typeof event.maxAttempts === 'number' ? event.maxAttempts : '?';
        const delaySec = typeof event.delayMs === 'number' ? Math.round(event.delayMs / 1000) : '?';
        const resumeClock = formatIsoClock(event.resumeAt);
        const classLabel = formatRecoveryErrorClass(event.errorClass);
        // Phase 1274: 行首 ⟳（retry/cooldown 调度符号）；[时间][label] 前缀删除。
        // Phase 1276: scheduled retry 行带 resume 绝对时钟锚点（相对 in Xs + 绝对双表达，
        // 到点无动静即可判断卡住）。
        const prefix = '⟳';
        let text: string;
        if (action === 'released') {
          text = `${prefix} \x1b[2mllm ${stage ?? 'retry'} wait released (request changed)`;
        } else if (stage === 'cooldown') {
          text = `${prefix} \x1b[2m${classLabel} cooldown; probe at ${resumeClock}`;
        } else {
          text = `${prefix} \x1b[2mturn retry ${attempt}/${maxAttempts} in ${delaySec}s，resume at ${resumeClock}`;
        }
        deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text });
        break;
      }

      case 'context_trim_retry_scheduled': {
        // Phase 1978: 可恢复超限（非终局）——黄色中性提示，等待窗口内用户可见。
        const delaySec = Math.round(event.delayMs / 1000);
        deps.sink.emit({
          kind: 'text-line',
          color: '\x1b[33m',
          text: `⟳ Context exceeded; trimming and retrying (${event.attempt}/${event.maxAttempts}, ${delaySec}s)…`,
        });
        break;
      }

      case 'context_trim_blocked': {
        // Phase 1978: trim 后仍超限 = 明确终局（blocked），与 retry 区分。
        deps.sink.emit({
          kind: 'text-line',
          color: '\x1b[38;5;214m',
          text: `⏸ Context still over limit after trim; request blocked (reason=${event.reason})`,
        });
        break;
      }

      case 'legacy_config_ignored': {
        deps.sink.emit({
          kind: 'text-line',
          color: '\x1b[33m',
          text: `⚠ LLM config ${event.field} is ignored (${event.reason}); received failureThreshold=${event.value.failureThreshold}, resetTimeoutMs=${event.value.resetTimeoutMs}`,
        });
        break;
      }

      case 'recovery_scheduled': {
        // Phase 1826: owner（LLMOrchestrator）唯一发布的恢复安排。
        // CLI 只渲染结构化字段（穷尽分类），不重算策略、不解析 error 文本。
        const classLabel = formatRecoveryErrorClass(event.errorClass);
        const resumeClock = formatIsoClock(event.resumeAt);
        const text = event.scheduleKind === 'ready'
          ? `⟳ \x1b[2mllm ${classLabel}; ready`
          : event.scheduleKind === 'on_change'
            ? `⟳ \x1b[2mllm ${classLabel}; waiting for intervention or config change`
            : `⟳ \x1b[2m${classLabel} recovery; next attempt at ${resumeClock}`;
        deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text });
        break;
      }

      case 'recovery_ready': {
        // 恢复就绪：后续调用正常，无需打扰用户（审计保留）。
        break;
      }

      case 'recovery_attempt_admitted': {
        // 进入一次尝试：由后续 turn 输出体现，不单独成行。
        break;
      }

      case 'recovery_attempt_finished': {
        // 结算事件：结果由 turn 输出/失败事件体现，不单独成行。
        break;
      }

      case 'recovery_facts_accepted': {
        // phase 1827: 事实接受证据（完整新事实）——恢复尝试由 turn 输出体现，不单独成行；audit 保留。
        break;
      }

      case 'recovery_state_write_failed': {
        // owner 状态写失败 = 恢复安排降级为内存态，必须可见。
        deps.sink.emit({
          kind: 'text-line',
          color: '\x1b[38;5;203m',
          text: `✗ \x1b[2mllm recovery state write failed (${event.context})`,
        });
        break;
      }

      case 'recovery_state_write_degraded': {
        // rename 已提交但目录耐久性未知/受平台限制：保留已提交事实并显式提示降级。
        deps.sink.emit({
          kind: 'text-line',
          color: '\x1b[38;5;214m',
          text: `⚠ \x1b[2mllm recovery state durability degraded (${event.context}: ${event.durability})`,
        });
        break;
      }

      case 'instance_state_write_failed': {
        deps.sink.emit({
          kind: 'text-line',
          color: '\x1b[38;5;203m',
          text: `✗ \x1b[2mllm instance state write failed (${event.context})`,
        });
        break;
      }

      case 'instance_state_write_degraded': {
        deps.sink.emit({
          kind: 'text-line',
          color: '\x1b[38;5;214m',
          text: `⚠ \x1b[2mllm instance state durability degraded (${event.context}: ${event.durability})`,
        });
        break;
      }

      case 'breaker_opened': {
        // phase 1276: breaker 调度是系统内部事件，不呈现给用户；audit 保留。
        break;
      }

      case 'fallback_switched': {
        const from = event.from;
        const to = event.to;
        const reason = event.reason;
        deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text: `\x1b[38;5;214m→\x1b[0m \x1b[2mswitched from ${from} to ${to} (${reason})` });
        break;
      }

      case 'provider_exhausted': {
        const providerName = event.provider;
        const errorMsg = event.error;
        const errStr = typeof errorMsg === 'string' ? errorMsg : String(errorMsg);
        deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text: `\x1b[38;5;203m✗\x1b[0m \x1b[2m${providerName} exhausted retries (${errStr})` });
        break;
      }

      case 'provider_failed': {
        const providerName = event.provider;
        const providerModel = event.model;
        const errorMsg = event.error;
        const errStr = typeof errorMsg === 'string' ? errorMsg : String(errorMsg);
        deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text: `\x1b[38;5;203m✗\x1b[0m \x1b[2m${providerModel} · ${providerName} failed: ${errStr}` });
        break;
      }

      case 'system_notify': {
        deps.mainUI.flushThinking();
        deps.mainUI.flushStreaming();
        deps.mainUI.enterPhase('idle');
        deps.mainUI.clearPreview();
        // system_notify 宽松契约（StreamEventMap: { subtype: string; [key: string]: unknown }）——
        // 除 subtype 外其余字段类型 unknown，统一断言为可选字段对象后访问；断言保留（不可删）
        const notify = event as {
          subtype: string;
          clawId?: string;
          subtaskId?: string;
          title?: string;
          subtaskCount?: number;
          completedCount?: number;
          subtaskTotal?: number;
          feedback?: string;
          error?: string;
          message?: string;
        };
        const sub = notify.subtype;
        const claw = notify.clawId ?? '';
        const subtaskId = notify.subtaskId;
        if (sub === 'contract_created') {
          if (!claw || claw === deps.label) break;  // 隐藏自己的契约通知
          const title = notify.title ?? '';
          const count = notify.subtaskCount ?? 0;
          if (deps.showContractEvents) deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text: `  ✓ [contract] "${title}" created for ${claw} (${count} subtasks)` });
        } else if (sub === 'subtask_completed') {
          if (!claw || claw === deps.label) break;  // 隐藏自己的契约通知
          const completed = notify.completedCount;
          const total = notify.subtaskTotal;
          const progress = completed != null && total != null ? `, ${completed} of ${total}` : '';
          // phase 1405: force-accept 区分显示、让用户看见质量信号（DP「用户可观察」）
          const forceAccepted = event.force_accepted === true;
          if (deps.showContractEvents) {
            const line = forceAccepted
              ? `  ⚠ [contract] ${subtaskId} force-accepted${progress} (${claw})`
              : `  ✓ [contract] ${subtaskId} passed${progress} (${claw})`;
            deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text: line });
          }
        } else if (sub === 'verification_failed') {
          if (!claw || claw === deps.label) break;  // 隐藏自己的契约通知
          const fb = notify.feedback ?? '';
          if (deps.showContractEvents) deps.sink.emit({ kind: 'text-line', color: '\x1b[2m', text: `  ✗ [contract] ${subtaskId} failed: ${fb} (${claw})` });
        } else if (sub === 'dev_warning') {
          // phase 8: dev-attention 阈值警告（informational only / 不可 motion action / 供 developer 参考）
          // 来源：cron audit-size-monitor / 等
          const msg = notify.message ?? '';
          deps.sink.emit({ kind: 'text-line', color: '\x1b[33m', text: `  ⚠ [dev] ${msg} (informational only, no action)` });
        }
        break;
      }

      case 'task_started': {
        const rawTaskId = event.taskId;
        const fullTaskId = event.fullTaskId ?? rawTaskId;
        const taskKind = event.taskKind ?? 'spawn_subagent';
        // Phase 537 — defensive guard against malformed stream events (D7+D11)
        // Phase 849: taskId is the shortId; fullTaskId is the persistence key.
        const taskId = typeof rawTaskId === 'string' && rawTaskId.length === 36
          ? deriveShortIdFromTaskId(makeFullTaskId(rawTaskId))
          : rawTaskId;
        if (
          typeof taskId !== 'string' || taskId === '' || taskId === '.' || taskId.startsWith('.') ||
          taskId.includes('/') || taskId.includes('..') ||
          typeof fullTaskId !== 'string' || fullTaskId === '' || fullTaskId.includes('/') || fullTaskId.includes('..')
        ) {
          try {
            deps.audit.write(VIEWPORT_AUDIT_EVENTS.INVALID_TASK_ID, `taskId=${JSON.stringify(taskId)}`, `fullTaskId=${JSON.stringify(fullTaskId)}`);
          } catch { /* audit self-failure tolerated */ }
          break;
        }
        // Phase 833: migrated exec tasks have no per-task stream reader; render
        // them in a dedicated viewport area instead.
        if (taskKind === 'exec_migrated') {
          deps.taskStatusBar.addMigratedExec({
            taskId: readShortTaskId(taskId) ?? adoptLegacyShortTaskId(taskId),
            command: event.command ?? 'exec',
            startedAt: event.startedAt ?? Date.now(),
          });
          break;
        }
        const basePath = path.join(deps.agentDir, TASKS_QUEUES_RESULTS_DIR, fullTaskId);
        const { fs: taskFs } = createDirContext({ fsFactory: deps.fsFactory }, basePath);
        const taskReader = createStreamReader(taskFs, STREAM_FILE, (ev) => {
          const tw = deps.taskWatchMap.get(taskId);
          if (tw) tw.lastEventMs = Date.now();
          deps.mainUI.withScope('task', () => deps.handleTaskEvent(readShortTaskId(taskId) ?? adoptLegacyShortTaskId(taskId), ev));
        }, deps.audit, { persistent: true });
        try {
          // phase 1401 Bug A: 从 0 catch-up，避免漏 reader 启动前 shadow 已写的
          // task_attempt_start / turn_start / llm_start（race 23ms 内三连）。
          // 这些早期事件不到达 viewport 时 lastEventMs 不更新，stale-sweep
          // 会在长 LLM 首调 5min 后误杀 — 完整推理见 coding plan/phase1401。
          taskReader.start(0);
        } catch (err) {
          try {
            deps.audit.write(VIEWPORT_AUDIT_EVENTS.STREAM_READER_START_FAILED, `taskId=${taskId}`, `fullTaskId=${fullTaskId}`, `reason=${formatErr(err)}`);
          } catch { /* audit self-failure tolerated */ }
          break;   // phase 1217 r131 C.3 fix: 不 register stale TaskWatch with failed streamReader
        }
        const tw: TaskWatch = {
          taskKind,
          silent: event.silent ?? false,
          fileSize: 0, leftover: '', streamReader: taskReader,
          lastEventMs: Date.now(),
        };
        deps.taskWatchMap.set(taskId, tw);
        if (!tw.silent) {
          deps.taskStatusBar.addTrack(readShortTaskId(taskId) ?? adoptLegacyShortTaskId(taskId), taskKind);
        }
        break;
      }

      case 'task_completed': {
        const rawTaskId = event.taskId;
        if (typeof rawTaskId !== 'string' || rawTaskId === '') break;
        const taskId = rawTaskId.length === 36
          ? deriveShortIdFromTaskId(makeFullTaskId(rawTaskId))
          : rawTaskId;
        const shortTaskId = readShortTaskId(taskId) ?? adoptLegacyShortTaskId(taskId);
        deps.taskStatusBar.removeMigratedExec(shortTaskId);
        if (deps.taskWatchMap.has(shortTaskId)) {
          void deps.stopTaskWatch(shortTaskId).catch((err) => {
            deps.audit.write(
              VIEWPORT_AUDIT_EVENTS.TASK_WATCH_STOP_FAILED,
              `taskId=${shortTaskId}`,
              `reason=${formatErr(err)}`,
            );
          });
        }
        break;
      }

      // 非消费类型显式声明：保持原 default 的 UNKNOWN audit 可观测性
      case 'tool_use_input':
      case 'provider_failover':
      case 'retry_scheduled':
      case 'breaker_half_open': case 'breaker_closed':
      case 'healthcheck_failed': case 'stream_reset': case 'stream_parse_error':
      case 'tool_arg_parse_error': case 'idle_failover_triggered':
      case 'stream_idle_probe_attempted': case 'stream_idle_probe_succeeded':
      case 'context_exceeded_failover': case 'context_exceeded_throwthrough':
      case 'permanent_skip_retry':
      case 'hedge_started': case 'hedge_primary_recovered': case 'hedge_primary_post_first_chunk_failure':
      case 'hedge_fallback_committed': case 'hedge_primary_succeeded_after_race_lost':
      case 'all_providers_context_exceeded': case 'race_loser_cleaned':
      case 'sdk_client_cache_hit': case 'sdk_client_cache_miss': case 'provider_close_failed':case 'call_invocation_started': case 'call_attempt_result': case 'call_selection': case 'call_audit_write_failed': case 'probe_target_selected': case 'probe_result': case 'input_measurement':
      case 'session_boundary':
      case 'daemon_started': case 'task_attempt_start': {
        try {
          deps.audit.write(VIEWPORT_AUDIT_EVENTS.UNKNOWN_EVENT, `type=${event.type}`);
        } catch { /* audit self-failure tolerated */ }
        break;
      }

      default: {
        const _exhaustive: never = event;
        void _exhaustive;
      }
    }
  };
}
