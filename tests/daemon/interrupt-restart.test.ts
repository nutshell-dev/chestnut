/** Phase 2476 Step K: startup reconciliation, notification fallback and driver join. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startDaemonLoop, type DriverHandle } from '../../src/daemon/daemon-loop.js';
import { createInterruptTargetStore, DAEMON_INTERRUPTS_DIR } from '../../src/daemon/interrupt-target.js';
import type { InterruptDelivery } from '../../src/daemon/interrupt-delivery.js';
import { DAEMON_AUDIT_EVENTS } from '../../src/daemon/audit-events.js';
import { INTERRUPT_TARGET_RECHECK_MS } from '../../src/daemon/constants.js';
import type { EventLoop } from '../../src/core/event-loop/index.js';
import { makeTraceId, type TraceId } from '../../src/foundation/audit/index.js';
import { NodeFileSystem, type FileSystem } from '../../src/foundation/fs/index.js';
import type { Watcher, WatchEvent } from '../../src/foundation/file-watcher/index.js';
import { makeAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface Harness {
  readonly driver: DriverHandle;
  readonly runStarted: Promise<void>;
  readonly releaseRun: () => void;
  readonly signalInterrupt: ReturnType<typeof vi.fn>;
  readonly watcherEvents: Map<string, (event: WatchEvent) => void>;
  readonly watcherReady: Map<string, () => void>;
  readonly audit: ReturnType<typeof makeAudit>;
}

describe('Phase 2476 Step K daemon interrupt restart wiring', () => {
  let agentDir: string;
  let agentFs: FileSystem;
  const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });

  beforeEach(async () => {
    agentDir = await createTrackedTempDir('interrupt-restart-');
    agentFs = fsFactory(agentDir);
    fs.mkdirSync(path.join(agentDir, 'inbox', 'pending'), { recursive: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await cleanupTempDir(agentDir);
  });

  function targets() {
    return createInterruptTargetStore({ fs: agentFs, clawId: 'claw-a', now: () => 1 });
  }

  function start(options: {
    readonly targetStore?: ReturnType<typeof targets>;
    readonly delivery?: InterruptDelivery;
    readonly currentTarget?: () => TraceId | undefined;
    readonly closeTargetWatcher?: () => Promise<void>;
    readonly readyDuringInstall?: boolean;
  } = {}): Harness {
    const targetStore = options.targetStore ?? targets();
    const delivery = options.delivery ?? { reconcile: vi.fn(async () => []) };
    const runGate = deferred();
    const runStarted = deferred();
    const signalInterrupt = vi.fn();
    const eventLoop = {
      run: vi.fn(() => { runStarted.resolve(); return runGate.promise; }),
      abort: vi.fn(() => runGate.resolve()),
      signalInterrupt,
    } as unknown as EventLoop;
    const watcherEvents = new Map<string, (event: WatchEvent) => void>();
    const watcherReady = new Map<string, () => void>();
    const audit = makeAudit();
    const driver = startDaemonLoop({
      fsFactory,
      eventLoop,
      agentDir,
      clawId: 'claw-a',
      label: '[interrupt restart test]',
      audit: audit.audit,
      createWatcher: (watchPath, callback, watcherOptions) => {
        watcherEvents.set(watchPath, callback);
        if (watcherOptions?.onReady) watcherReady.set(watchPath, watcherOptions.onReady);
        const targetPath = path.join(agentDir, DAEMON_INTERRUPTS_DIR);
        if (options.readyDuringInstall) watcherOptions?.onReady?.();
        return {
          close: watchPath === targetPath && options.closeTargetWatcher
            ? options.closeTargetWatcher
            : vi.fn(async () => {}),
          isActive: () => true,
          getPath: () => watchPath,
        } as Watcher;
      },
      interrupts: {
        targets: targetStore,
        delivery,
        currentTarget: options.currentTarget ?? (() => undefined),
        processGenerationId: 'generation-k',
      },
    });
    return {
      driver,
      runStarted: runStarted.promise,
      releaseRun: runGate.resolve,
      signalInterrupt,
      watcherEvents,
      watcherReady,
      audit,
    };
  }

  async function finish(harness: Harness): Promise<void> {
    harness.driver.requestStop();
    harness.releaseRun();
    await harness.driver.promise;
  }

  it('启动先关旧 open，再进入普通 run；结束记录不被清理成 stop', async () => {
    const store = targets();
    const traceId = makeTraceId('0000000000000001');
    await store.open(traceId, 'v1:old');
    const harness = start({ targetStore: store });
    await harness.runStarted;
    try {
      expect(fs.existsSync(path.join(agentDir, DAEMON_INTERRUPTS_DIR, `end-${traceId}`))).toBe(true);
      expect(fs.existsSync(path.join(agentDir, DAEMON_INTERRUPTS_DIR, `open-${traceId}`))).toBe(false);
      expect(fs.existsSync(path.join(agentDir, DAEMON_INTERRUPTS_DIR, `stop-${traceId}`))).toBe(false);
      expect(harness.audit.events.some(event =>
        event[0] === DAEMON_AUDIT_EVENTS.INTERRUPT_END && event.includes(`trace_id=${traceId}`))).toBe(true);
    } finally {
      await finish(harness);
    }
  });

  it('旧 stop 在补投阻塞前先通知匹配目标，stop 等待在途补投结束', async () => {
    const store = targets();
    const traceId = makeTraceId('0000000000000002');
    await store.open(traceId, 'v1:selected');
    await store.submit(traceId);
    const deliveryEntered = deferred();
    const deliveryRelease = deferred();
    const delivery: InterruptDelivery = {
      reconcile: vi.fn(async () => {
        deliveryEntered.resolve();
        await deliveryRelease.promise;
        return [];
      }),
    };
    const harness = start({
      targetStore: store,
      delivery,
      currentTarget: () => traceId,
    });
    await deliveryEntered.promise;
    try {
      expect(harness.signalInterrupt).toHaveBeenCalledWith(traceId);
      const stop = harness.driver.requestStop();
      expect(stop.snapshot().pending).toEqual(expect.arrayContaining([
        expect.stringMatching(/^interrupt_delivery:\d+$/),
        expect.stringMatching(/^interrupt_runtime:\d+$/),
      ]));
      deliveryRelease.resolve();
      harness.releaseRun();
      await expect(stop.completion).resolves.toMatchObject({ work: 'quiesced', pending: [] });
      await harness.driver.promise;
    } finally {
      deliveryRelease.resolve();
      await finish(harness);
    }
  });

  it('ready 在安装后唤醒一次真实补投，不需要目录变化', async () => {
    const store = targets();
    const traceId = makeTraceId('0000000000000004');
    const delivery: InterruptDelivery = { reconcile: vi.fn(async () => []) };
    const harness = start({ targetStore: store, delivery, currentTarget: () => traceId });
    await harness.runStarted;
    try {
      await expect.poll(() => delivery.reconcile.mock.calls.length).toBe(1);
      await store.open(traceId, 'v1:selected');
      await store.submit(traceId);
      const before = delivery.reconcile.mock.calls.length;
      harness.watcherReady.get(path.join(agentDir, DAEMON_INTERRUPTS_DIR))?.();
      await expect.poll(() => delivery.reconcile.mock.calls.length).toBe(before + 1);
      expect(harness.signalInterrupt).toHaveBeenCalledTimes(1);
      expect(harness.signalInterrupt).toHaveBeenCalledWith(traceId);
    } finally {
      await finish(harness);
    }
  });

  it('同步 ready 延迟到句柄安装后，关停后的旧 ready 不再唤醒', async () => {
    const delivery: InterruptDelivery = { reconcile: vi.fn(async () => []) };
    const harness = start({ delivery, readyDuringInstall: true });
    await harness.runStarted;
    const ready = harness.watcherReady.get(path.join(agentDir, DAEMON_INTERRUPTS_DIR));
    expect(ready).toBeDefined();
    await expect.poll(() => delivery.reconcile.mock.calls.length).toBeGreaterThan(0);
    await finish(harness);
    const afterStop = delivery.reconcile.mock.calls.length;
    ready?.();
    await Promise.resolve();
    expect(delivery.reconcile).toHaveBeenCalledTimes(afterStop);
  });

  it('监听未通知时按有界间隔只重查当前 T，首次受理同时唤醒补投且不空转', async () => {
    vi.useFakeTimers();
    const store = targets();
    const traceId = makeTraceId('0000000000000003');
    let current: TraceId | undefined;
    const delivery: InterruptDelivery = { reconcile: vi.fn(async () => []) };
    const harness = start({ targetStore: store, delivery, currentTarget: () => current });
    await harness.runStarted;
    try {
      await store.open(traceId, 'v1:selected');
      await store.submit(traceId);
      current = traceId;
      expect(harness.signalInterrupt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(INTERRUPT_TARGET_RECHECK_MS);
      expect(harness.signalInterrupt).toHaveBeenCalledTimes(1);
      expect(harness.signalInterrupt).toHaveBeenCalledWith(traceId);
      expect(delivery.reconcile).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(INTERRUPT_TARGET_RECHECK_MS * 5);
      expect(harness.signalInterrupt).toHaveBeenCalledTimes(1);
      expect(delivery.reconcile).toHaveBeenCalledTimes(2);
    } finally {
      await finish(harness);
    }
  });

  it('首次取消发送失败仍留下受理并补投，下次重查可重试取消', async () => {
    vi.useFakeTimers();
    const store = targets();
    const traceId = makeTraceId('0000000000000005');
    const delivery: InterruptDelivery = { reconcile: vi.fn(async () => []) };
    const harness = start({ targetStore: store, delivery, currentTarget: () => traceId });
    await harness.runStarted;
    harness.signalInterrupt.mockImplementationOnce(() => { throw new Error('signal boom'); });
    try {
      await store.open(traceId, 'v1:selected');
      await store.submit(traceId);
      await vi.advanceTimersByTimeAsync(INTERRUPT_TARGET_RECHECK_MS);
      expect(harness.signalInterrupt).toHaveBeenCalledTimes(1);
      expect(delivery.reconcile).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(INTERRUPT_TARGET_RECHECK_MS);
      expect(harness.signalInterrupt).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(INTERRUPT_TARGET_RECHECK_MS * 3);
      expect(harness.signalInterrupt).toHaveBeenCalledTimes(2);
      expect(delivery.reconcile).toHaveBeenCalledTimes(2);
    } finally {
      await finish(harness);
    }
  });

  it('目标 watcher.close 失败由 driver 留证，关停后没有迟到重建', async () => {
    vi.useFakeTimers();
    const closeFailure = new Error('target close boom');
    const harness = start({ closeTargetWatcher: async () => { throw closeFailure; } });
    await harness.runStarted;
    const stop = harness.driver.requestStop();
    harness.releaseRun();
    await harness.driver.promise;
    const observation = await stop.completion;
    expect(observation.work).toBe('unknown');
    expect(observation.failures).toContainEqual({
      stage: 'interrupt_target_watcher_cleanup',
      error: closeFailure.message,
      workRef: expect.stringMatching(/^interrupt_runtime:\d+$/),
    });
    expect(harness.audit.events.some(event =>
      event[0] === DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED
      && event.includes('context=target_cleanup'))).toBe(true);
    const writes = harness.audit.events.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(harness.audit.events).toHaveLength(writes);
  });
});
