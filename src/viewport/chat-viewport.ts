/**
 * Chat Viewport - tail stream.jsonl 并渲染 TUI
 * motion 和 claw 共用
 *
 * Thin orchestration: composes 5 sub-files for turn tracking, event handling,
 * claw panel, display, and init/crash handling.
 */

import * as path from 'path';
import { formatErr } from "../foundation/node-utils/index.js";
import { createLauncherUiSemantics, isUiActionEnabled } from '../cli-protocol/index.js';

import { createDirContext } from '../foundation/audit/index.js';
import { createProcessManagerForCLI } from '../foundation/process-manager/index.js';
import { subscribeHostFatalErrors, subscribeHostSignals } from '../foundation/process-exec/index.js';

import {
  createDaemonLifecycleMonitor,
  describeLifecycleStatus,
} from './chat-viewport-daemon-liveness.js';
import {  DEFAULT_TERMINAL_WIDTH  } from './terminal-text.js';
import type { AuditLog } from '../foundation/audit/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import { VIEWPORT_AUDIT_EVENTS } from './viewport-audit-events.js';
import { isFileNotFound } from '../foundation/fs/index.js';
import { createStreamReader, STREAM_FILE } from '../foundation/stream/index.js';
import { createViewportObservability } from './chat-viewport-observability.js';
import { createScrollbackPreservingTerminal } from './chat-viewport-terminal.js';
import { CLAWS_DIR } from '../foundation/claw-identity/index.js';
import { getViewportChestnutRoot } from './chat-viewport-utils.js';
import type { ClawId } from '../foundation/claw-identity/index.js';
import {
  createClawTopology,
  createInternalSystemMotionAccess,
  MOTION_CLAW_ID,
  resolveClawDaemonDir,
} from '../core/claw-topology/index.js';
import type { ClawLocation } from '../core/claw-topology/index.js';
import { resolveViewportRoots } from './viewport-identity.js';
import { submitInterruptTarget } from '../daemon/index.js';


import { submitUserMessage } from './chat-viewport-utils.js';
import { findRecentTurnStartOffset } from '../foundation/stream/index.js';
import { type ClawTrack } from './chat-viewport-claw-line.js';
import { createMainTurnUI, type MainTurnUIController } from './main-turn-ui.js';
import { createTaskEventHandler } from './chat-viewport-task-events.js';
import { createTaskStatusBar } from './chat-viewport-task-status-bar.js';
import { createClawManager } from './chat-viewport-claw-manager.js';
import { createViewportCommands, type ViewportCommand, type ThinkingMode } from './chat-viewport-commands.js';
import { createTuiInputHandler, type ShutdownReason } from './chat-viewport-input.js';
import {
  createDraftCheckpointReporter,
  createDraftEditorChangeHandler,
  createDraftPersistenceScheduler,
  loadViewportDraft,
} from './chat-viewport-draft.js';

import { createTurnTracker } from './chat-viewport-turn-tracker.js';
import { recoverMotionTurnState } from './chat-viewport-turn-recovery.js';
import { createDisplay } from './chat-viewport-display.js';
import { createClawPanel, createRescanClawsDir } from './chat-viewport-claw-panel.js';
import { createEventHandler, type TaskWatch } from './chat-viewport-event-handler.js';
import type { CliStreamEvent } from './stream-event-types.js';
import { initOwnStateFromHistory, createUncaughtHandler } from './chat-viewport-init.js';
import { createDaemonEnsureController, type DaemonEnsureController } from './chat-viewport-daemon-ensure.js';
import { type TaskId, readShortTaskId, adoptLegacyShortTaskId } from '../core/async-task-system/index.js';


/**
 * Interrupt 信号触发后 cleanup 总 budget（ms）.
 * Derivation: 5s 给 async shutdown（stream stop + audit flush + fs sync）足够时长 /
 * < user-perceptible hard kill delay (≈ 10s) / 平衡 graceful 与 force exit.
 */
const INTERRUPT_CLEANUP_TIMEOUT_MS = 5000;

/** chat-viewport 命令进程 crash log 文件（logs/ multi-owner subdir 内 cli/chat-viewport own 子树）*/
const CHAT_CRASH_LOG_FILE = 'logs/chat-crash.log';

/**
 * phase 31 P2.4: ChatViewportOptions 按 role 拆 ISP align。
 */

interface ViewportIdentity {
  clawId: ClawId;          // 实例身份（daemon 路径/liveness 用；Phase 1997 Step B）
  location: ClawLocation;  // 磁盘位置事实；isMotion 唯一判据 = location.kind
  label: string;           // 显示名，如 'motion' 或 'claw-search'；不作身份判据
}

interface ViewportDisplayOptions {
  showRecapStream?: boolean;   // 复盘子代理 stream，默认 false
  showSystemMessages?: boolean;   // system message，默认 false
  showContractEvents?: boolean;   // contract 子任务完成信息，默认 true
  trimOutputNewlines?: boolean;   // LLM 输出首尾换行清理，默认 true
  /** phase 142: 用户输入超此字符数 → 落盘 inbox/attachments/。默认 VIEWPORT_USER_INPUT_INLINE_MAX_CHARS_DEFAULT (2000)。 */
  userInputInlineMaxChars?: number;
}

interface ViewportLifecycle {
  /**
   * 调用方提供的 daemon 保障能力（Phase 1936 Step C：推荐 ProcessManager
   * `ensureRunning`）。Phase 1936 Step B 起由 viewport 在可见宿主（TUI）建立
   * 后以受控后台 task 运行；rejection 不再阻断 viewport 构造/清理，typed
   * 失败经系统消息 + audit 可观察（chat-viewport-daemon-ensure.ts）。
   */
  ensureDaemon?: () => Promise<void>;  // 调用方提供：检查 daemon 是否运行，没运行就启动
}

interface ViewportInfra {
  audit: AuditLog; // audit sink for createWatcher
  fsFactory: (baseDir: string) => FileSystem;
}

export type ChatViewportOptions = ViewportIdentity & ViewportDisplayOptions & ViewportLifecycle & ViewportInfra;

export type { TurnTracker } from './chat-viewport-types.js';

// phase 426 Step C (review medium): slash-command quote-aware tokenizer
// 支持 "..." / '...'、连续空格折叠、未闭引号宽松（剩余当 token、不抛）。
// 不支持 escape \" (首版最简、按需扩)。
function tokenizeSlashArgs(s: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const c of s) {
    if (quote) {
      if (c === quote) { quote = null; continue; }
      current += c;
    } else if (c === '"' || c === "'") {
      quote = c as '"' | "'";
    } else if (/\s/.test(c)) {
      if (current) { tokens.push(current); current = ''; }
    } else {
      current += c;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

export async function runChatViewport(options: ChatViewportOptions): Promise<void> {
  const uiSemantics = createLauncherUiSemantics();
  // Phase 1997 Step B: identity/路径由 typed location 推导；label 只作显示名
  const { agentDir, chestnutRoot, isMotion } = resolveViewportRoots(options.location);
  const baseDir = getViewportChestnutRoot();
  const pm = createProcessManagerForCLI({ fsFactory: options.fsFactory, baseDir });
  // Phase 1936 Step B: daemon 保障不再在 TUI 构造前 await——viewport 先可见，
  // ensureDaemon 后置为受控后台 task（见 tui.start() 之后的 daemonEnsure 装配）。

  const { fs } = createDirContext({ fsFactory: options.fsFactory }, agentDir);
  const showSystemMessages = options.showSystemMessages ?? false;
  const showContractEvents = options.showContractEvents ?? true;
  const trimOutputNewlines = options.trimOutputNewlines ?? true;

  const { TUI, Text, Editor, EditorKeybindingsManager, setEditorKeybindings, ProcessTerminal } = await import('@mariozechner/pi-tui');

  // 移除 Ctrl+C 从 Editor 的 selectCancel，让 TUI listener 处理
  setEditorKeybindings(new EditorKeybindingsManager({
    selectCancel: 'escape',  // 只绑 ESC
  }));

  const streamPath = path.join(agentDir, STREAM_FILE);

  // Phase 1155 Step C: observability 必须先于 terminal adapter 构造，
  // 避免 onSuppress 闭包捕获未初始化的引用。
  const observability = createViewportObservability({ audit: options.audit });

  // Phase 1155 Step C: viewport Terminal 适配器，过滤 CSI 3J 以保留 scrollback。
  const rawTerminal = new ProcessTerminal();
  const terminal = createScrollbackPreservingTerminal({
    inner: rawTerminal,
    onSuppress: (count) => observability.recordScrollbackClearSuppressed(count),
    // phase 1874 Step D: 宿主交互诊断面（输入类计数 / 全屏清除计数）
    onInput: (counts) => observability.recordHostInput(counts),
    onScreenClear: (count) => observability.recordScreenReset(count),
    // phase 1942 Step B: 终端写出帧证据（字节/hash/整帧；不含正文）
    onWrite: (sample) => observability.recordTerminalWrite(sample),
  });
  const tui = new TUI(terminal);

  // Editor 主题 — chat-viewport 不用 autocomplete，全部 identity 函数
  const editorTheme = {
    borderColor: (s: string) => s,
    selectList: {
      selectedPrefix: (s: string) => s,
      selectedText:   (s: string) => s,
      description:    (s: string) => s,
      scrollInfo:     (s: string) => s,
      noMatch:        (s: string) => s,
    },
  };

  // 单一输出区域（永久内容 + 流式后缀合并显示，消除组件间距）
  const outputText = new Text(`[${options.label}] Watching daemon activity...`, 0, 0);

  // 状态栏追踪
  let thinkingMode: ThinkingMode = 'full';

  // --- 命令注册表 ---
  const commandRegistry = new Map<string, ViewportCommand>();
  const registerCmd = (cmd: ViewportCommand) => commandRegistry.set(cmd.name, cmd);

  // 提前声明 — 防 TDZ
  let mainUI: MainTurnUIController;
  // Phase 1936 Step B: daemon 保障后台 task（tui.start() 后装配）；
  // onSubmit 闭包引用，声明必须先于 onSubmit 定义。
  let daemonEnsure: DaemonEnsureController | null = null;

  const spawnText = new Text('', 0, 0);
  const shadowText = new Text('', 0, 0);
  const migratedExecText = new Text('', 0, 0);
  const attachedClawBar = new Text('', 0, 0);

  // task-status-bar wiring
  let taskBarUpdateScheduled = false;
  const taskStatusBar = createTaskStatusBar({
    updateRender: () => {
      if (taskBarUpdateScheduled) return;
      taskBarUpdateScheduled = true;
      process.nextTick(() => {
        taskBarUpdateScheduled = false;
        const cols = process.stdout.columns ?? DEFAULT_TERMINAL_WIDTH;
        displayWithHolder.refreshStatusTexts(cols);
        tui.requestRender();
      });
    },
  });

  // 输入组件
  const editor = new Editor(tui, editorTheme);

  // Motion viewport：各 claw 步数追踪；isMotion 由 location.kind 得出（Phase 1997 Step B）
  const clawsDir = isMotion ? path.join(chestnutRoot, CLAWS_DIR) : '';
  const clawsFs = isMotion && clawsDir ? createDirContext({ fsFactory: options.fsFactory }, clawsDir).fs : fs;
  // Phase 1997 Step B: topology 用 chestnut root 的 FS（与 claw-list 同一坐标），
  // motionDir 传相对 MOTION_CLAW_ID（topology 内部 path.join(chestnutRoot, motionDir)），
  // 不再传绝对 agentDir（消除 double-prefix / absolute-path 拒绝）。
  const chestnutFs = options.fsFactory(chestnutRoot);
  const clawTopology = createClawTopology({ fs: chestnutFs, chestnutRoot, sink: options.audit, motionDir: MOTION_CLAW_ID });
  const clawTrackMap = new Map<string, ClawTrack>();

  const clawPanel = createClawPanel({ attachedClawBar, requestRender: () => tui.requestRender() });

  // Display 使用 mutable holder pattern 让后续赋值的 mainUI 可被 display 读取
  const mainUIHolder: { ref?: MainTurnUIController } = {};
  const displayWithHolder = createDisplay({
    label: options.label,
    outputText,
    tui,
    observability,
    get mainUI() { return mainUIHolder.ref; },
    updateClawPanel: clawPanel.updateClawPanel,
    clawTrackMap,
    spawnText,
    shadowText,
    migratedExecText,
    taskStatusBar,
  } as Parameters<typeof createDisplay>[0]);

  mainUI = createMainTurnUI({
    appendOutput: displayWithHolder.appendOutput,
    updateDisplay: displayWithHolder.updateDisplay,
    flushDisplay: displayWithHolder.flushDisplay,
    trimOutputNewlines,
    getThinkingMode: () => thinkingMode,
    audit: options.audit,
    observability,
  });
  mainUIHolder.ref = mainUI;

  const draftLoad = loadViewportDraft(fs, options.audit);
  if (draftLoad.kind === 'restored') {
    editor.setText(draftLoad.text);
    displayWithHolder.appendOutput(
      '\x1b[33m',
      `[draft restored: ${draftLoad.text.length} chars]`,
      true,
    );
  } else if (draftLoad.kind === 'quarantined') {
    displayWithHolder.appendOutput(
      '\x1b[31m',
      `[warning] unreadable draft preserved as ${draftLoad.path}`,
      true,
    );
  }
  const draftScheduler = createDraftPersistenceScheduler(fs, options.audit);
  const reportDraftCheckpoint = createDraftCheckpointReporter({
    audit: options.audit,
    appendOutput: displayWithHolder.appendOutput,
    requestRender: () => tui.requestRender(),
  });
  editor.onChange = createDraftEditorChangeHandler(
    draftScheduler,
    draftLoad.kind === 'restored' ? draftLoad.text : '',
    reportDraftCheckpoint,
  );

  // Single turn tracker instance shared across the viewport
  const turnTracker = createTurnTracker({ mainUI, INTERRUPT_CLEANUP_TIMEOUT_MS });
  // motion 只消费 daemon 固定事实；必须在下方 streamReader.start 前完成恢复。
  if (isMotion) recoverMotionTurnState({ fs, clawId: options.clawId, turnTracker, audit: options.audit });

  // Task stream watching (for dispatch/spawn subagent progress)
  const taskWatchMap = new Map<string, TaskWatch>();

  const stopTaskWatch = async (taskId: TaskId) => {
    const tw = taskWatchMap.get(taskId);
    if (!tw) return;
    await tw.streamReader?.stop();
    taskWatchMap.delete(taskId);
    // phase 1401 Bug C: stale-sweep / shutdown 路径必须与 turn_end happy path 对称清 UI track。
    // turn_end 走 chat-viewport-task-events.ts:44-45 updateTrack(turn_end) → 内部 removeTrack；
    // 但 stopTaskWatch 之前不清 UI track → shadowTracks/spawnTracks 残留 `⊙ ()` 渲染永不清。
    // removeTrack 是 idempotent（taskStatusBar:93-98 findIndex 找不到 silent return）。
    taskStatusBar.removeTrack(taskId);
  };

  const _taskEventHandler = createTaskEventHandler({
    stopTaskWatch,
    taskStatusBar,
    audit: options.audit,
  });
  // phase 367 step A: per-task lazy stale check 替原 60s setInterval sweep
  // 每个 task event 到达时检 tw.lastEventMs 是否过 TASK_STALE_TIMEOUT_MS、过则 cleanup
  // 替代:
  //   - taskSweepInterval (60s 全扫) → 内联 lazy check
  const TASK_STALE_TIMEOUT_MS = 30 * 60 * 1000;
  const handleTaskEvent = (taskId: TaskId, ev: unknown): void => {
    const tw = taskWatchMap.get(taskId);
    if (tw) {
      const now = Date.now();
      const idleMs = now - tw.lastEventMs;
      if (idleMs > TASK_STALE_TIMEOUT_MS) {
        // task 已 stale: cleanup 而非 process event (phase 1401 Bug B: 5min 太短 → 30min)
        stopTaskWatch(readShortTaskId(taskId) ?? adoptLegacyShortTaskId(taskId)).catch(err =>
          // phase 702: 拆 taskId + reason 为两 col、与 phase 690-695 同模式
          options.audit.write(
            VIEWPORT_AUDIT_EVENTS.TASK_WATCH_STOP_FAILED,
            `taskId=${taskId}`,
            `reason=${formatErr(err)}`,
          )
        );
        try {
          options.audit.write(
            VIEWPORT_AUDIT_EVENTS.TASK_STREAM_STALE_CLEANUP,
            `taskId=${taskId}`,
            `idle_ms=${idleMs}`,
          );
        } catch { /* silent: audit self-failure tolerated */ }
        return;
      }
    }
    _taskEventHandler(taskId, ev as Parameters<typeof _taskEventHandler>[1]);
  };

  const handleEvent = createEventHandler({
    turnTracker,
    mainUI,
    sink: displayWithHolder.descriptorSink,
    resolvePending: displayWithHolder.resolvePending,
    showSystemMessages,
    showContractEvents,
    agentDir,
    label: options.label,
    audit: options.audit,
    observability,
    taskWatchMap,
    handleTaskEvent,
    stopTaskWatch,
    taskStatusBar,
    // Phase 1992: thinking mode 归 MainTurnUI deps 消费；event handler 不再读 mode
    fsFactory: options.fsFactory,
  });

  // tail stream.jsonl
  // reader 返诚实化协议基础 StreamEvent（ts+type、payload unknown）——入口一处断言为 CLI 汇总判别联合（phase 1321）
  const streamReader = createStreamReader(fs, STREAM_FILE, (ev) => mainUI.withScope('main', () => handleEvent(ev as CliStreamEvent)), options.audit, { persistent: false });
  const recentTurnOffset = findRecentTurnStartOffset(fs, STREAM_FILE);
  try {
    streamReader.start(recentTurnOffset);
  } catch (err) {
    // declared field 装配端兑现 per phase 1325 / existing VIEWPORT_AUDIT_EVENTS.STREAM_READER_START_FAILED
    options.audit.write(
      VIEWPORT_AUDIT_EVENTS.STREAM_READER_START_FAILED,
      `reason=${formatErr(err)}`,
      `offset=${recentTurnOffset}`,
    );
    mainUI.withScope('main', () => {
      // fallback render — let user know stream tail unavailable but viewport survives
      // `} as any`: synthetic system_message event 不在 ChatViewportEvent union (fallback-only literal / phase 1382 audit-trail B-3 ratify)
      handleEvent({ type: 'system_message', text: 'Stream reader 启动失败，部分实时更新功能受限。Audit log 已记录。' } as any);
    });
  }

  const clawManager = createClawManager({
    fs: clawsFs, pm, audit: options.audit, isMotion, clawTopology, clawTrackMap,
    updateClawPanel: clawPanel.updateClawPanel,
  });

  // 周期性 rescan clawsDir — 检测新 claw 创建 + 已存在 claw 内 contract 创建
  // 为什么不用 chokidar recursive watcher（per c39d3273 / phase 742）：
  //   - macOS FSEvents 对 nested newly-created dirs (深 3 层) 不稳定
  //   - chokidar awaitWriteFinish 对 dir events 行为 inconsistent
  //   - polling 每 2s 重扫 / 简洁可靠 / 与 viewport TUI 业务节奏 align（user 不期待 < 2s 响应）
  // 历史：phase 361 改事件驱动 depth=0 watcher → 漏 nested contract addDir → clawBar 不显示新 claw
  //       phase 738 加 recursive: true → phase 739 因 EMFILE 退回 → phase 742 反向回归 polling
  let clawScanInterval: NodeJS.Timeout | null = null;
  const scheduleClawPanelUpdate = (): void => {
    clawPanel.updateClawPanel(clawTrackMap);
  };
  let rescanClawsDirFn: (() => Promise<void>) | null = null;
  if (isMotion && clawsDir) {
    rescanClawsDirFn = createRescanClawsDir({
      fsFactory: options.fsFactory, clawTopology, clawTrackMap, clawManager,
      audit: options.audit, agentDir, updateClawPanel: clawPanel.updateClawPanel,
      pm,
    });
    // initial 同步
    clawManager.refreshAllClawStatus();
    await rescanClawsDirFn();
    // Step B: 同步 materialize 首帧，保证 tui.start() 前 clawBar 文本已写入
    clawPanel.materializeNow(clawTrackMap);
    clawScanInterval = setInterval(() => {
      clawManager.refreshAllClawStatus();
      void rescanClawsDirFn?.();
      scheduleClawPanelUpdate();
    }, 2000);
  }

  // 周期性刷新 task status bar texts，确保 migratedExec 时间标签在无输出事件时也更新
  const STATUS_BAR_REFRESH_MS = 30_000;
  const statusBarRefreshInterval = setInterval(() => {
    const cols = process.stdout.columns ?? DEFAULT_TERMINAL_WIDTH;
    displayWithHolder.refreshStatusTexts(cols);
    tui.requestRender();
  }, STATUS_BAR_REFRESH_MS);
  statusBarRefreshInterval.unref();

  // Phase 2280 C05: derive daemon status from the PM lifecycle projection.
  // Transitions re-render; a recovered generation can become ready again and
  // an unknown/stopped state never becomes a healthy claim.
  let daemonDead = false;
  let lastLifecycleKey = '';
  const onDaemonLifecycle = (view: Parameters<typeof describeLifecycleStatus>[0]): void => {
    const presentation = describeLifecycleStatus(view);
    if (presentation.key !== lastLifecycleKey) {
      lastLifecycleKey = presentation.key;
      displayWithHolder.appendOutput(presentation.color, presentation.text, true);
      if (presentation.key === 'recovering' && !daemonDead) {
        daemonDead = true;
        turnTracker.abort();
        observability.recordShutdown('daemon_dead');
      }
      if (presentation.key === 'ready') daemonDead = false;
      tui.requestRender();
    }
  };
  const daemonLivenessWatcher = createDaemonLifecycleMonitor({
    pm,
    daemonDir: resolveClawDaemonDir(getViewportChestnutRoot(), 
      options.clawId,
      createInternalSystemMotionAccess('read'),
    ),
    onObservation: onDaemonLifecycle,
    onError: (err) => process.stderr.write(`[viewport] daemon lifecycle monitor error: ${err.message}\n`),
  });

  // Stale task stream cleanup: phase 367 改 per-task lazy check (handleTaskEvent 内 inline 上方)
  // phase 1401 Bug B: 30min stale timeout 业务 threshold 不动；sweep 周期 setInterval 删（事件驱动 lazy 替）

  // --- 注册 slash 命令 ---
  for (const cmd of createViewportCommands({
    isMotion, clawTopology, clawTrackMap, fs,
    mainUI, clawManager,
    getThinkingMode: () => thinkingMode,
    setThinkingMode: (m) => { thinkingMode = m; },
    getRegistry: () => commandRegistry,
  })) {
    registerCmd(cmd);
  }

  // 输入提交处理
  editor.onSubmit = async (text: string) => {
    draftScheduler.flush('submit');
    const trimmed = text.trim();
    if (!isUiActionEnabled(uiSemantics.actions['chat.send'], { 'composer.nonempty': trimmed.length > 0 })) {
      editor.setText('');
      tui.requestRender();
      return;
    }

    if (trimmed === 'exit' || trimmed === 'quit') {
      editor.setText('');
      draftScheduler.flush('exit');
      resolveExit();
      return;
    }

    // slash 命令（仅匹配 /word 格式，/path/with/slashes 不触发）
    const cmdMatch = trimmed.match(/^\/([a-zA-Z_][\w-]*)(?:\s+(.*))?$/);
    if (cmdMatch) {
      const name = cmdMatch[1];
      const rawTail = (cmdMatch[2] ?? '').trim();
      const args = rawTail ? tokenizeSlashArgs(rawTail) : [];
      const cmd = commandRegistry.get(name);
      if (cmd) {
        try {
          const result = await cmd.execute(args);
          for (const d of result.descriptors) {
            displayWithHolder.descriptorSink.emit(d);
          }
        } catch (err) {
          const msg = formatErr(err);
          try {
            options.audit.write(VIEWPORT_AUDIT_EVENTS.COMMAND_ERROR, `name=${name}`, `reason=${msg}`);
          } catch { /* audit self-failure tolerated */ }
          displayWithHolder.appendOutput('\x1b[31m', `[error] /${name} failed: ${msg}`, true);
        }
      } else {
        displayWithHolder.appendOutput('\x1b[31m', `[unknown command: /${name}]  type /help for available commands`);
      }
      editor.setText('');
      tui.requestRender();
      return;
    }

    // Phase 1936 Step B: daemon 保障失败（终态）时输入不得静默丢失——
    // 不写 inbox（无消费者）、文本回填编辑器，与既有提交失败路径同语义；
    // pending（启动中）期间 inbox 写入持久、daemon ready 后消费，保持既有 pending 语义。
    if (daemonEnsure?.state() === 'failed') {
      editor.setText(trimmed);
      displayWithHolder.appendOutput('\x1b[31m', '[error] daemon 未运行（启动失败），消息未发送；文本已保留供重试。', true);
      tui.requestRender();
      return;
    }

    // 写入 inbox（phase 1874 Step C: draft 提交序——提交前保全 pending 草稿、
    // 写入成功才清草稿；失败草稿保留 + 编辑器回填供重试）
    const outcome = submitUserMessage(
      {
        agentDir,
        fs,
        audit: options.audit,
        fsFactory: options.fsFactory,
        userInputInlineMaxChars: options.userInputInlineMaxChars,  // undefined 时 writeUserChat 走默认 VIEWPORT_USER_INPUT_INLINE_MAX_CHARS_DEFAULT
      },
      trimmed,
    );
    if (outcome.ok) {
      displayWithHolder.appendOutput('\x1b[32m', `> ${trimmed} (pending)`, true);
      editor.setText('');
      editor.addToHistory(trimmed);
    } else {
      // 失败：磁盘草稿已保留 pending 副本；编辑器回填文本供直接重试
      editor.setText(trimmed);
      displayWithHolder.appendOutput('\x1b[31m', `[error] failed to send message: ${outcome.error} (retry or check disk / permissions)`, true);
    }
    tui.requestRender();
  };

  // Ctrl+C / Ctrl+D 退出
  let resolveExit: () => void;
  const exitPromise = new Promise<void>(r => { resolveExit = r; });
  let shutdownReason: ShutdownReason = 'user_quit';

  tui.addInputListener(createTuiInputHandler({
    audit: options.audit, turnTracker, mainUI, editor,
    submitInterruptTarget: traceId => submitInterruptTarget({
      fs,
      clawId: options.clawId,
      traceId,
    }),
    requestRender: () => tui.requestRender(),
    resolveExit: () => {
      draftScheduler.flush('exit');
      resolveExit();
    },
    setShutdownReason: (r) => { shutdownReason = r; },
  }));

  // RESIZE 监听：终端尺寸变化时重渲染
  const onResize = displayWithHolder.onResize;
  process.stdout.on('resize', onResize);

  tui.addChild(outputText);
  tui.addChild(migratedExecText);   // Phase 833: migrated exec（spawn/shadow 之上）
  tui.addChild(spawnText);          // 顶层
  tui.addChild(shadowText);         // 中层
  tui.addChild(attachedClawBar);    // 下层
  tui.addChild(editor);
  tui.setFocus(editor);

  // 防御层：任何未捕获异常先还原终端，防止 terminal emulator 因 raw mode 未还原而闪退
  const crashLogPath = path.join(agentDir, CHAT_CRASH_LOG_FILE);
  const uncaughtHandler = createUncaughtHandler({
    agentDir,
    fs,
    fsFactory: options.fsFactory,
    tui,
    crashLogPath,
    audit: options.audit,
    flushDraft: () => draftScheduler.flush('error'),
  });
  const unsubscribeFatalErrors = subscribeHostFatalErrors({ onUncaughtException: uncaughtHandler, onUnhandledRejection: uncaughtHandler });

  initOwnStateFromHistory({ isMotion, fs, fsFactory: options.fsFactory, streamPath, turnTracker, audit: options.audit });

  // 旧 PID 校正仅限非 motion；motion 已由 turn-state + heartbeat 完成 fail-closed 校验。
  if (!isMotion && turnTracker.isActive()) {
    try {
      const liveness = pm.liveness(resolveClawDaemonDir(getViewportChestnutRoot(), options.clawId));
      if (liveness.kind === 'dead' || liveness.kind === 'absent') {
        turnTracker.forceReset();
      }
      // alive 保留 active turn；malformed/probe_unavailable/spawning/io_error → unknown 保留，不 reset。
    } catch (e) {
      if (!isFileNotFound(e)) {
        process.stderr.write(`[viewport] turn tracker PID read failed: ${(e as Error).message}\n`);
      }
      // uncertain state: don't forceReset, only audit above
    }
  }

  tui.start();

  // Phase 1936 Step B: viewport 先可见——daemon 保障在可见宿主建立后作为受控
  // 后台 task 运行；pending/ready/failed 经系统消息 + audit 可观察，rejection
  // 不阻断构造/清理。退出路径不阻塞等待 settled（BOOT_DEADLINE_MS=30s 远超
  // 可感知退出延迟；持久证据归 ProcessManager audit）。
  if (options.ensureDaemon) {
    daemonEnsure = createDaemonEnsureController({
      label: options.label,
      ensureDaemon: options.ensureDaemon,
      audit: options.audit,
      appendOutput: displayWithHolder.appendOutput,
      requestRender: () => tui.requestRender(),
    });
  }

  // Phase 1148 Step B: 关闭 terminal focus-events 以隔离 Apple Terminal buffer corruption。
  // 不再写 DECSET 1004、不再消费 ESC[I/O、不再随窗口焦点切换 editor/null focus。
  // 初始 editor focus 保留，键盘输入与提交能力不变。

  // clawsDir rescan + refreshAllClawStatus 由上方 clawScanInterval 2s polling 驱动（phase 742）

  // 兜底：SIGINT / SIGTERM 退出（SIGTERM 供 chestnut stop kill viewport process）
  const unsubscribeSignals = subscribeHostSignals(['SIGINT', 'SIGTERM'], () => {
    draftScheduler.flush('exit');
    resolveExit();
  });

  try {
    await exitPromise;
  } finally {
    draftScheduler.flush('dispose');
    // 清理（即使 exitPromise reject 也跑全 cleanup / 防 fd leak）
    turnTracker.destroy();
    process.stdout.off('resize', onResize);
    unsubscribeSignals();
    unsubscribeFatalErrors();
    mainUI.flushThinking();
    mainUI.flushStreaming();
    mainUI.clearPreview();
    mainUI.enterPhase('idle');
    displayWithHolder.flushDisplay();
    tui.flush();
    observability.recordShutdown(shutdownReason);
    if (clawScanInterval) clearInterval(clawScanInterval);
    clearInterval(statusBarRefreshInterval);
    await daemonLivenessWatcher.close().catch(() => { /* silent: cleanup */ });
    // phase 367: taskSweepInterval 删、改 per-task lazy check (handleTaskEvent inline)
    await streamReader.stop();
    await clawManager.closeAll();
    await Promise.all(
      Array.from(taskWatchMap.values())
        .map(tw => tw.streamReader?.stop())
        .filter((p): p is Promise<void> => p !== undefined)
    );
    taskWatchMap.clear();
    // Phase 1148 Step B: focus-events 已禁用，cleanup 不再写 DECSET 1004 disable。
    tui.stop();
    await terminal.drainInput();
    process.stdin.pause();
  }
}
