/**
 * daemon-loop dedicated unit test (phase 1157 / r127 H fork)
 *
 * 覆盖: waitForInbox timeout + watcher + error paths,
 *       startDaemonLoop lifecycle (stop resolves + prevents further ticks),
 *       EventLoop delegation (daemon-loop 只负责进程级生命周期，不再直接调度 turn)。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fsNative from 'fs';
import * as path from 'path';
import { startDaemonLoop } from '../../src/daemon/daemon-loop.js';
import {
  DAEMON_HEARTBEAT_FILE,
  readDaemonHeartbeat,
} from '../../src/daemon/heartbeat-fact.js';
import { DAEMON_AUDIT_EVENTS } from '../../src/daemon/audit-events.js';
import { waitForInbox } from '../../src/core/event-loop/inbox-watcher.js';
import { EventLoop } from '../../src/core/event-loop/index.js';
import { EVENTLOOP_AUDIT_EVENTS } from '../../src/core/event-loop/audit-events.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/types.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import type { Runtime, TurnResult } from '../../src/core/runtime/index.js';
import type { Watcher, WatchEvent } from '../../src/foundation/file-watcher/index.js';
import { MESSAGING_AUDIT_EVENTS } from '../../src/foundation/messaging/audit-events.js';
import { llmProviderCall } from '../../src/foundation/llm-provider/index.js';
const { LLMContextExceededError } = llmProviderCall;
import type { ToolDefinition } from '../../src/foundation/llm-provider/types.js';
import type { Message } from '../../src/foundation/dialog-store/index.js';
import type { InboxHandle, InboxMessage } from '../../src/foundation/messaging/types.js';
import { makeAudit, waitForNthAuditEvent } from '../helpers/audit.js';
import { createTrackedTempDirSync, cleanupTempDirSync } from '../utils/temp.js';



/**
 * 给 chokidar watcher 完成内部 fs.watch 注册 / ready 触发的 budget.
 * Derivation: chokidar typical ready ≤ 20ms / ×2.5 safety = 50ms.
 */
const WATCHER_SETUP_BUDGET_MS = 50;

describe('daemon-loop dedicated unit (phase 1157 / r127 H fork)', () => {
  let agentDir: string;
  let inboxPendingDir: string;
  const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

  beforeEach(() => {
    agentDir = createTrackedTempDirSync('daemon-loop-test-');
    inboxPendingDir = path.join(agentDir, 'inbox', 'pending');
    fsNative.mkdirSync(inboxPendingDir, { recursive: true });
    fsNative.mkdirSync(path.join(agentDir, 'contract', 'active'), { recursive: true });
  });

  afterEach(() => {
    cleanupTempDirSync(agentDir);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function createMockAudit(): AuditLog & { entries: [string, ...(string | number)[]][] } {
    const entries: [string, ...(string | number)[]][] = [];
    return {
      entries,
      write: (type: string, ...cols: (string | number)[]) => {
        entries.push([type, ...cols]);
      },
    };
  }

  // --------------------------------------------------------------------------
  // waitForInbox
  // --------------------------------------------------------------------------

  describe('waitForInbox', () => {
    it('反向 1：空 inbox 时 timeout 兜底 resolve（typed outcome = timeout）', async () => {
      const fs = new NodeFileSystem({ baseDir: path.join(agentDir, '..') });
      const audit = createMockAudit();
      const TIMEOUT_MS = 100;

      const outcome = await waitForInbox(fs, audit, agentDir, TIMEOUT_MS);
      // 干净 timeout：不得误报为观察失败
      expect(outcome).toEqual({ kind: 'timeout' });
    });

    it('反向 2：inbox 出现 file 时 watcher 触发提前 resolve（typed outcome = new_file）', async () => {
      const fs = new NodeFileSystem({ baseDir: path.join(agentDir, '..') });
      const audit = createMockAudit();
      const TIMEOUT_MS = 5000;

      const promise = waitForInbox(fs, audit, agentDir, TIMEOUT_MS);

      await new Promise(r => setTimeout(r, WATCHER_SETUP_BUDGET_MS));
      fsNative.writeFileSync(path.join(inboxPendingDir, 'test.md'), '# hello');

      const outcome = await promise;
      expect(outcome).toEqual({ kind: 'new_file' });
    });

    it('反向 3：fs.ensureDirSync 抛错时 audit 记录 + typed observation_failed(init)', async () => {
      const audit = createMockAudit();
      const mockFs = {
        ensureDirSync: vi.fn(() => {
          throw new Error('ensureDir failed');
        }),
        resolve: vi.fn((p: string) => p),
        // Phase 1958 Step D: snapshot 先行——提供正常空 list，让失败点落在 init
        listSync: vi.fn().mockReturnValue([]),
      } as unknown as FileSystem;

      const outcome = await waitForInbox(mockFs, audit, agentDir, 50);

      // 观察失败显式返回（不折叠为正常 resolve）
      expect(outcome).toEqual({
        kind: 'observation_failed',
        error: expect.stringContaining('ensureDir failed'),
        context: 'init',
      });
      expect(audit.entries.length).toBeGreaterThanOrEqual(1);
      expect(audit.entries[0][0]).toBe(MESSAGING_AUDIT_EVENTS.INBOX_WATCHER_FAILED);
      const cols = audit.entries[0].slice(1) as string[];
      expect(cols.some(c => c.includes('ensureDir failed'))).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // startDaemonLoop lifecycle
  // --------------------------------------------------------------------------

  describe('startDaemonLoop', () => {
    interface FakeWatcher extends Watcher {
      close: ReturnType<typeof vi.fn>;
      _setCallback: (cb: (event: WatchEvent) => void) => void;
      _trigger: (event: WatchEvent) => void;
    }

    function createFakeWatcher(): FakeWatcher {
      let callback: ((event: WatchEvent) => void) | undefined;
      return {
        close: vi.fn(() => Promise.resolve()),
        isActive: vi.fn(() => true),
        getPath: vi.fn((p: string) => p),
        _setCallback: (cb: (event: WatchEvent) => void) => { callback = cb; },
        _trigger: (event: WatchEvent) => { callback?.(event); },
      } as unknown as FakeWatcher;
    }

    it('stop() 后 promise resolve + 不再起新 tick', async () => {
      const audit = createMockAudit();
      const fakeWatcher = createFakeWatcher();
      let markRunEntered!: () => void;
      let releaseRun!: () => void;
      const runEntered = new Promise<void>(r => { markRunEntered = r; });
      const run = vi.fn().mockImplementation(() => {
        markRunEntered();
        return new Promise<void>(r => { releaseRun = r; });
      });
      const abort = vi.fn(() => { releaseRun?.(); });
      const onFatalExhausted = vi.fn().mockResolvedValue(undefined);
      const eventLoop = { run, abort } as unknown as EventLoop;

      const { promise, stop } = startDaemonLoop({
        fsFactory,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        createWatcher: () => fakeWatcher,
        onFatalExhausted,
      });

      await runEntered;
      stop();
      await promise;

      expect(run).toHaveBeenCalledTimes(1);
      expect(abort).toHaveBeenCalledTimes(1);
      expect(fakeWatcher.close).not.toHaveBeenCalled();
      expect(onFatalExhausted).not.toHaveBeenCalled();
    });

    it('旧空 interrupt 文件仅审计保留，不触发 abort 或删除', async () => {
      const audit = createMockAudit();
      const fakeWatcher = createFakeWatcher();
      let markRunEntered!: () => void;
      let releaseRun: (() => void) | undefined;
      const runEntered = new Promise<void>(r => { markRunEntered = r; });
      const run = vi.fn().mockImplementation(() => {
        markRunEntered();
        return new Promise<void>(r => { releaseRun = r; });
      });
      const abort = vi.fn();
      const eventLoop = { run, abort } as unknown as EventLoop;
      const legacyPath = path.join(agentDir, 'interrupt');
      fsNative.writeFileSync(legacyPath, '');

      const { promise, stop } = startDaemonLoop({
        fsFactory,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        createWatcher: (_path, callback) => {
          fakeWatcher._setCallback(callback);
          return fakeWatcher;
        },
        onFatalExhausted: vi.fn().mockResolvedValue(undefined),
      });

      await runEntered;
      fakeWatcher._trigger({ type: 'add', path: legacyPath });
      expect(abort).not.toHaveBeenCalled();
      expect(fsNative.readFileSync(legacyPath, 'utf8')).toBe('');
      expect(audit.entries).toContainEqual([
        DAEMON_AUDIT_EVENTS.LEGACY_INTERRUPT_FILE_RETAINED,
        'kind=file',
        'action=retained',
        'reason=missing_target_identity',
      ]);

      stop();
      releaseRun!();
      await promise;
      expect(abort).toHaveBeenCalledTimes(1); // normal driver stop only
      expect(fakeWatcher.close).not.toHaveBeenCalled();
    });

    it('新目录事件只 signal 已受理的当前 trace，不走旧 abort', async () => {
      const audit = createMockAudit();
      const fakeWatcher = createFakeWatcher();
      const traceId = '0123456789abcdef' as never;
      let markRunEntered!: () => void;
      let releaseRun: (() => void) | undefined;
      const runEntered = new Promise<void>(r => { markRunEntered = r; });
      const run = vi.fn().mockImplementation(() => {
        markRunEntered();
        return new Promise<void>(r => { releaseRun = r; });
      });
      const abort = vi.fn();
      const signalInterrupt = vi.fn();
      const eventLoop = { run, abort, signalInterrupt } as unknown as EventLoop;

      const { promise, stop } = startDaemonLoop({
        fsFactory,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        createWatcher: (_path, callback) => {
          fakeWatcher._setCallback(callback);
          return fakeWatcher;
        },
        interrupts: {
          targets: {
            pendingOpens: vi.fn(async () => []),
            stoppedTargets: vi.fn(async () => []),
            archiveSettled: vi.fn(async () => {}),
            accepted: vi.fn(() => true),
          },
          delivery: { reconcile: vi.fn(async () => []) },
          currentTarget: () => traceId,
        } as never,
        onFatalExhausted: vi.fn().mockResolvedValue(undefined),
      });

      await runEntered;
      fakeWatcher._trigger({
        type: 'addDir',
        path: path.join(agentDir, 'system', 'interrupts', 'stop-0123456789abcdef'),
      });
      expect(signalInterrupt).toHaveBeenCalledWith(traceId);
      expect(abort).not.toHaveBeenCalled();

      stop();
      releaseRun!();
      await promise;
      expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    });

    it('Phase 2153 B2：启动与 60 秒 tick 写 v2 heartbeat，复用注入的 activation identity', async () => {
      const now = 1_800_000_000_000;
      vi.useFakeTimers();
      vi.setSystemTime(now);
      const audit = createMockAudit();
      const fakeWatcher = createFakeWatcher();
      let releaseRun: (() => void) | undefined;
      const eventLoop = {
        run: vi.fn(() => new Promise<void>(resolve => { releaseRun = resolve; })),
        abort: vi.fn(),
      } as unknown as EventLoop;
      const heartbeatIdentity = { generationId: 'generation-a', startTime: 'start-a' };
      const { promise, stop } = startDaemonLoop({
        fsFactory,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        heartbeatIdentity,
        createWatcher: () => fakeWatcher,
        onFatalExhausted: vi.fn().mockResolvedValue(undefined),
      });

      try {
        const startup = readDaemonHeartbeat(fsFactory(agentDir));
        expect(startup).toEqual({
          kind: 'ok',
          fact: {
            schema_version: 2,
            ts: now,
            pid: process.pid,
            generation_id: heartbeatIdentity.generationId,
            start_time: heartbeatIdentity.startTime,
          },
        });

        await vi.advanceTimersByTimeAsync(60_000);
        const tick = readDaemonHeartbeat(fsFactory(agentDir));
        expect(tick.kind).toBe('ok');
        if (tick.kind === 'ok') expect(tick.fact.ts).toBe(now + 60_000);
      } finally {
        stop();
        releaseRun?.();
        await promise;
      }
    });

    it('Phase 2153 B2：activation identity 缺失 → 启动写失败审计，不产生 heartbeat', async () => {
      const audit = createMockAudit();
      const fakeWatcher = createFakeWatcher();
      let releaseRun: (() => void) | undefined;
      const eventLoop = {
        run: vi.fn(() => new Promise<void>(resolve => { releaseRun = resolve; })),
        abort: vi.fn(),
      } as unknown as EventLoop;
      const { promise, stop } = startDaemonLoop({
        fsFactory,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        createWatcher: () => fakeWatcher,
        onFatalExhausted: vi.fn().mockResolvedValue(undefined),
      });

      try {
        expect(readDaemonHeartbeat(fsFactory(agentDir)).kind).toBe('missing');
        expect(audit.entries).toContainEqual([
          DAEMON_AUDIT_EVENTS.HEARTBEAT_WRITE_FAILED,
          'error=daemon heartbeat identity unavailable',
        ]);
      } finally {
        stop();
        releaseRun?.();
        await promise;
      }
    });

    it('Phase 2153 B2：atomic write failure → HEARTBEAT_WRITE_FAILED，业务 loop 继续', async () => {
      const audit = createMockAudit();
      const fakeWatcher = createFakeWatcher();
      let releaseRun: (() => void) | undefined;
      const eventLoop = {
        run: vi.fn(() => new Promise<void>(resolve => { releaseRun = resolve; })),
        abort: vi.fn(),
      } as unknown as EventLoop;
      const failingFsFactory = (dir: string): FileSystem => {
        const base = fsFactory(dir);
        if (path.resolve(dir) !== path.resolve(agentDir)) return base;
        return new Proxy(base, {
          get(target, prop) {
            if (prop === 'writeAtomicSync') {
              return (file: string, contents: string) => {
                if (file === DAEMON_HEARTBEAT_FILE) throw new Error('injected heartbeat write failure');
                return target.writeAtomicSync(file, contents);
              };
            }
            const value = Reflect.get(target, prop);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }) as FileSystem;
      };
      const { promise, stop } = startDaemonLoop({
        fsFactory: failingFsFactory,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        heartbeatIdentity: { generationId: 'generation-a', startTime: 'start-a' },
        createWatcher: () => fakeWatcher,
        onFatalExhausted: vi.fn().mockResolvedValue(undefined),
      });

      try {
        await vi.waitFor(() => expect(eventLoop.run).toHaveBeenCalled());
        expect(audit.entries).toContainEqual([
          DAEMON_AUDIT_EVENTS.HEARTBEAT_WRITE_FAILED,
          'error=injected heartbeat write failure',
        ]);
      } finally {
        stop();
        releaseRun?.();
        await promise;
      }
    });

    it('phase 1838: 多 tick 仅一条启动通知；查询失败记 RETRY 且 EventLoop 仍驱动、下 tick 恢复', async () => {
      fsNative.mkdirSync(path.join(agentDir, 'contract', 'active', 'c-live'), { recursive: true });
      const audit = createMockAudit();
      const fakeWatcher = createFakeWatcher();

      // agentFs 代理：首次 inbox 异步 list（reader 查询）注入一次性 EIO
      let listFailures = 1;
      const fsFactoryProxy = (dir: string): FileSystem => {
        const base = new NodeFileSystem({ baseDir: dir });
        if (path.resolve(dir) !== path.resolve(agentDir)) return base;
        return new Proxy(base, {
          get(target, prop) {
            if (prop === 'list') {
              return async (p: string, opts?: unknown) => {
                if (listFailures > 0 && String(p).includes('inbox')) {
                  listFailures--;
                  throw Object.assign(new Error('EIO injected list'), { code: 'EIO' });
                }
                return (target.list as (p: string, o?: unknown) => Promise<unknown>).call(target, p, opts);
              };
            }
            const v = Reflect.get(target, prop);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as FileSystem;
      };

      // EventLoop 显式屏障：run 逐一放行，不靠短 sleep 猜 tick 时序
      const runGates: Array<() => void> = [];
      const run = vi.fn().mockImplementation(() => new Promise<void>(r => { runGates.push(r); }));
      const eventLoop = { run, abort: vi.fn() } as unknown as EventLoop;

      const { promise, stop } = startDaemonLoop({
        fsFactory: fsFactoryProxy,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        createWatcher: () => fakeWatcher,
        onFatalExhausted: vi.fn().mockResolvedValue(undefined),
      });

      try {
        // tick1：deliver pre-query 失败 → STARTUP_CHECK_RETRY、不盲发；run 仍被调用（EventLoop 得到驱动）
        await vi.waitFor(() => expect(runGates.length).toBe(1));
        const retries = audit.entries.filter(e => e[0] === DAEMON_AUDIT_EVENTS.STARTUP_CHECK_RETRY);
        expect(retries.length).toBe(1);
        expect(retries[0]!.join(' ')).toContain('stage=notify');
        expect(retries[0]!.join(' ')).toContain('op=pre-query');
        expect(fsNative.readdirSync(inboxPendingDir).filter(f => f.endsWith('.md')).length).toBe(0);

        runGates[0]!();  // 放行 tick1 → tick2：查询恢复、真实投递一条
        await vi.waitFor(() => expect(runGates.length).toBe(2));
        expect(fsNative.readdirSync(inboxPendingDir).filter(f => f.endsWith('.md')).length).toBe(1);

        runGates[1]!();  // 放行 tick2 → tick3：fired latch、不再投递
        await vi.waitFor(() => expect(runGates.length).toBe(3));
        expect(fsNative.readdirSync(inboxPendingDir).filter(f => f.endsWith('.md')).length).toBe(1);
        expect(audit.entries.filter(e => e[0] === DAEMON_AUDIT_EVENTS.STARTUP_CHECK_RETRY).length).toBe(1);
      } finally {
        stop();
        runGates.forEach(g => g());
        await promise;
      }
    });

    it('phase 1838: 查询 await 中 stop——进行中的投递允许完成、promise 结束、不再驱动 EventLoop', async () => {
      fsNative.mkdirSync(path.join(agentDir, 'contract', 'active', 'c-live'), { recursive: true });
      const audit = createMockAudit();
      const fakeWatcher = createFakeWatcher();

      // agentFs 代理：首次 inbox 异步 list 挂起（屏障），释放后透传
      let release: (() => void) | null = null;
      let hangArmed = true;
      let hangEntered = false;
      const hangBarrier = new Promise<void>(r => { release = r; });
      const fsFactoryProxy = (dir: string): FileSystem => {
        const base = new NodeFileSystem({ baseDir: dir });
        if (path.resolve(dir) !== path.resolve(agentDir)) return base;
        return new Proxy(base, {
          get(target, prop) {
            if (prop === 'list') {
              return async (p: string, opts?: unknown) => {
                if (hangArmed && String(p).includes('inbox')) {
                  hangArmed = false;
                  hangEntered = true;
                  await hangBarrier;
                }
                return (target.list as (p: string, o?: unknown) => Promise<unknown>).call(target, p, opts);
              };
            }
            const v = Reflect.get(target, prop);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as FileSystem;
      };

      const run = vi.fn().mockImplementation(async () => { /* 不应到达 */ });
      const eventLoop = { run, abort: vi.fn() } as unknown as EventLoop;

      const { promise, stop } = startDaemonLoop({
        fsFactory: fsFactoryProxy,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        createWatcher: () => fakeWatcher,
        onFatalExhausted: vi.fn().mockResolvedValue(undefined),
      });

      // deliver 正在 pre-query await → stop → 释放查询
      await vi.waitFor(() => expect(hangEntered).toBe(true));
      stop();
      release!();
      await promise;

      // await 结束后不再启动 watcher/EventLoop 段
      expect(run).not.toHaveBeenCalled();
      expect(fakeWatcher.close).not.toHaveBeenCalled();
      // 进行中的投递允许完成：消息真实落盘
      expect(fsNative.readdirSync(inboxPendingDir).filter(f => f.endsWith('.md')).length).toBe(1);
    });

    it('daemon 连续 blocked outer ticks 不会重复 drain/ack/nack/LLM', async () => {
      const { audit, events, emitter } = makeAudit();
      const ctxErr = new LLMContextExceededError('test-provider', 400, 'context length exceeded');
      const processTurn = vi.fn().mockResolvedValue({ status: 'failed', error: ctxErr } as TurnResult);
      const nackHandles = vi.fn().mockResolvedValue(undefined);
      const ackHandles = vi.fn().mockResolvedValue(undefined);
      const reactiveTrim = vi.fn().mockResolvedValue({
        status: 'no_progress',
        before: 1000,
        after: 1000,
        reason: 'already_within_target',
        newMessages: [],
        archived: false,
      });

      let prepareCall = 0;
      const runtime = {
        // Phase 1847: prepare 返回原消息/同一 handles 的原批次，format 返回原注入内容
        prepareInbox: vi.fn().mockImplementation(async () => {
          prepareCall++;
          if (prepareCall === 1) {
            return {
              entries: [{
                message: { id: 'm-1', type: 'user_chat' } as unknown as InboxMessage,
                handle: 'handle-1' as unknown as InboxHandle,
              }],
            };
          }
          return { entries: [] };
        }),
        formatPreparedInbox: vi.fn().mockResolvedValue({
          injected: [{ role: 'user', content: 'hi' } as Message],
          sources: [{ text: 'hi', type: 'user_chat' }],
          count: 1,
          infos: [] as InboxMessage[],
          // Phase 1967 Step B: 无预算场景 mock = 全选（selected=entries、无 deferred）
          selected: [{
            message: { id: 'm-1', type: 'user_chat' } as unknown as InboxMessage,
            handle: 'handle-1' as unknown as InboxHandle,
          }],
          deferred: [],
          oversizedAlone: false,
        }),
        getSystemPrompt: vi.fn().mockResolvedValue('sys'),
        getToolsForLLM: vi.fn().mockReturnValue([] as ToolDefinition[]),
        getMessages: vi.fn().mockResolvedValue([] as Message[]),
        proactiveTrimIfNeeded: vi.fn().mockImplementation((m: Message[]) => m),
        processTurn,
        ackHandles,
        nackHandles,
        reactiveTrim,
        abort: vi.fn(),
        computeTurnRequestFingerprint: vi.fn().mockResolvedValue('fp'),
        peekPendingTurnFacts: vi.fn().mockResolvedValue({ addressed: [{ id: 'pending-1' } as InboxMessage], controls: [] }),
        peekPendingInterventionFacts: vi.fn().mockResolvedValue({ userIds: [] }),
        consumePendingControls: vi.fn().mockResolvedValue({ consumed: 0 }),
      } as unknown as Runtime;

      const eventLoop = new EventLoop({
        runtime: runtime as Runtime,
        fsFactory,
        agentDir,
        clawId: 'test-claw',
        audit,
        inbox: { clawRoot: agentDir, fallbackTimeoutMs: 30 },
      });
      const fakeWatcher = createFakeWatcher();

      // 受测事实是第二次 CONTEXT_BLOCKED_GATE 事件，不是经过多少墙钟毫秒；
      // 订阅必须在 startDaemonLoop 之前建立，避免第二个事件在订阅前发生。
      const secondBlockedTick = waitForNthAuditEvent(
        emitter,
        EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_GATE,
        2,
      );

      const { promise, stop } = startDaemonLoop({
        fsFactory,
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit,
        createWatcher: () => fakeWatcher,
        onFatalExhausted: vi.fn().mockResolvedValue(undefined),
      });

      // finally 必要：helper timeout、断言前异常或 daemon 异常都不得遗留运行句柄。
      try {
        await secondBlockedTick;
      } finally {
        stop();
        await promise;
      }

      expect(processTurn).toHaveBeenCalledTimes(1);
      expect(runtime.prepareInbox).toHaveBeenCalledTimes(1);
      expect(nackHandles).toHaveBeenCalledTimes(1);
      expect(ackHandles).not.toHaveBeenCalled();
      expect(
        events.filter(e => e[0] === EVENTLOOP_AUDIT_EVENTS.CONTEXT_BLOCKED_GATE).length,
      ).toBeGreaterThanOrEqual(2);
    });
  });
});
