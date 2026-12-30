/**
 * Phase 2257 Step G: startDaemonLoop 的在途工作完成观察。
 *
 * 全部用例经真实 startDaemonLoop 公共入口，FS 使用 NodeFileSystem（仅在需要时
 * 代理异步查询），watcher/EventLoop/heartbeat 由显式 deferred 控制交错。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  startDaemonLoop,
  type DriverStopObservation,
} from '../../src/daemon/daemon-loop.js';
import { DAEMON_AUDIT_EVENTS } from '../../src/daemon/audit-events.js';
import type { EventLoop } from '../../src/core/event-loop/index.js';
import type { Heartbeat } from '../../src/core/heartbeat/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { Watcher } from '../../src/foundation/file-watcher/index.js';
import { makeAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTempDir } from '../utils/temp.js';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function controlledEventLoop(runImpl: () => Promise<void>, abortImpl: () => void = () => {}) {
  const run = vi.fn(runImpl);
  const abort = vi.fn(abortImpl);
  // startDaemonLoop 只消费 EventLoop 的公开 run/abort 面；不伪造其业务实现。
  const eventLoop = { run, abort } as unknown as EventLoop;
  return { eventLoop, run, abort };
}

function controlledWatcher(closeImpl: () => Promise<void> = async () => {}) {
  const close = vi.fn(closeImpl);
  const watcher: Watcher = {
    close,
    isActive: () => true,
    getPath: () => 'interrupt',
  };
  return { watcher, close };
}

async function expectCompletionPending(completion: Promise<unknown>): Promise<void> {
  let settled = false;
  void completion.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await Promise.resolve();
  expect(settled).toBe(false);
}

describe('Phase 2257 Step G: daemon driver stop work', () => {
  let agentDir: string;
  let pendingDir: string;

  beforeEach(async () => {
    agentDir = await createTempDir('daemon-driver-stop-');
    pendingDir = path.join(agentDir, 'inbox', 'pending');
    await fs.mkdir(pendingDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await cleanupTempDir(agentDir);
  });

  const nodeFsFactory = (dir: string): FileSystem => new NodeFileSystem({ baseDir: dir });

  function startWith(eventLoop: EventLoop, watcher: Watcher, audit = makeAudit().audit) {
    return startDaemonLoop({
      fsFactory: nodeFsFactory,
      eventLoop,
      agentDir,
      clawId: 'test-claw',
      label: '[test daemon]',
      audit,
      createWatcher: () => watcher,
      legacyWatcherLifecycle: true,
    });
  }

  it('G1: completion 覆盖 run 与返回后的 watcher finally，停止后不开新轮', async () => {
    const runGate = deferred();
    const runStarted = deferred();
    const closeGate = deferred();
    const closeStarted = deferred();
    const loop = controlledEventLoop(() => {
      runStarted.resolve();
      return runGate.promise;
    });
    const watcher = controlledWatcher(() => {
      closeStarted.resolve();
      return closeGate.promise;
    });
    const driver = startWith(loop.eventLoop, watcher.watcher);
    await runStarted.promise;

    const stop = driver.requestStop();
    expect(stop.snapshot()).toMatchObject({
      work: 'active',
      pending: [expect.stringMatching(/^eventloop_iteration:\d+$/)],
      failures: [],
    });
    expect(loop.abort).toHaveBeenCalledTimes(1);
    await expectCompletionPending(stop.completion);

    runGate.resolve();
    await closeStarted.promise;
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(stop.snapshot()).toMatchObject({
      work: 'active',
      pending: [expect.stringMatching(/^eventloop_iteration:\d+$/)],
    });
    await expectCompletionPending(stop.completion);

    closeGate.resolve();
    await expect(stop.completion).resolves.toMatchObject({
      work: 'quiesced',
      pending: [],
      failures: [],
    });
    await driver.promise;
    expect(loop.run).toHaveBeenCalledTimes(1);
    expect(watcher.close).toHaveBeenCalledTimes(1);
  });

  it('G2: fatal 控制回调可直接 await requestStop.completion，不等待包含自身的 promise', async () => {
    vi.useFakeTimers();
    const loop = controlledEventLoop(async () => {
      throw new Error('loop crash');
    });
    const watcher = controlledWatcher();
    let driver!: ReturnType<typeof startDaemonLoop>;
    let callbackObservation: DriverStopObservation | undefined;
    const onFatalExhausted = vi.fn(async () => {
      callbackObservation = await driver.requestStop().completion;
    });
    driver = startDaemonLoop({
      fsFactory: nodeFsFactory,
      eventLoop: loop.eventLoop,
      agentDir,
      clawId: 'test-claw',
      label: '[test daemon]',
      audit: makeAudit().audit,
      createWatcher: () => watcher.watcher,
      legacyWatcherLifecycle: true,
      onFatalExhausted,
    });

    // 仅推进既有 fatal backoff（1s + 2s）；没有 shutdown 外部期限或兜底 resolve。
    await vi.advanceTimersByTimeAsync(3_000);
    await driver.promise;

    expect(loop.run).toHaveBeenCalledTimes(3);
    expect(onFatalExhausted).toHaveBeenCalledWith({ consecutive: 3 });
    expect(callbackObservation).toMatchObject({
      work: 'quiesced',
      pending: [],
      failures: [],
    });
    expect(loop.abort).toHaveBeenCalledTimes(1);
    expect(watcher.close).toHaveBeenCalledTimes(3);
  });

  it('G3: startup delivery 查询 await 中停止，当前投递完成但不进入 heartbeat/run', async () => {
    await fs.mkdir(path.join(agentDir, 'contract', 'active', 'c-live'), { recursive: true });
    const queryGate = deferred();
    const queryStarted = deferred();
    let armQueryGate = true;
    const fsFactory = (dir: string): FileSystem => {
      const base = nodeFsFactory(dir);
      if (path.resolve(dir) !== path.resolve(agentDir)) return base;
      return new Proxy(base, {
        get(target, property) {
          if (property === 'list') {
            return async (...args: Parameters<FileSystem['list']>) => {
              if (armQueryGate && args[0].includes('inbox')) {
                armQueryGate = false;
                queryStarted.resolve();
                await queryGate.promise;
              }
              return target.list(...args);
            };
          }
          const value: unknown = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const loop = controlledEventLoop(async () => {});
    const watcher = controlledWatcher();
    const createWatcher = vi.fn(() => watcher.watcher);
    const heartbeat = {
      isDue: vi.fn(() => true),
      fire: vi.fn(async () => {}),
    } as unknown as Heartbeat;
    const driver = startDaemonLoop({
      fsFactory,
      eventLoop: loop.eventLoop,
      agentDir,
      clawId: 'test-claw',
      label: '[test daemon]',
      audit: makeAudit().audit,
      createWatcher,
      motion: { heartbeat },
    });
    await queryStarted.promise;

    const stop = driver.requestStop();
    expect(stop.snapshot()).toMatchObject({
      work: 'active',
      pending: ['startup_delivery:1'],
    });
    await expectCompletionPending(stop.completion);
    queryGate.resolve();

    await expect(stop.completion).resolves.toMatchObject({ work: 'quiesced', pending: [] });
    await driver.promise;
    expect((await fs.readdir(pendingDir)).filter(file => file.endsWith('.md'))).toHaveLength(1);
    expect(heartbeat.isDue).not.toHaveBeenCalled();
    expect(heartbeat.fire).not.toHaveBeenCalled();
    expect(loop.run).not.toHaveBeenCalled();
    expect(createWatcher).not.toHaveBeenCalled();
  });

  it('G3: heartbeat.fire await 中停止，完成当前 fire 后不创建 watcher 或运行 EventLoop', async () => {
    const fireGate = deferred();
    const fireStarted = deferred();
    const loop = controlledEventLoop(async () => {});
    const watcher = controlledWatcher();
    const createWatcher = vi.fn(() => watcher.watcher);
    const heartbeat = {
      isDue: vi.fn(() => true),
      fire: vi.fn(() => {
        fireStarted.resolve();
        return fireGate.promise;
      }),
    } as unknown as Heartbeat;
    const driver = startDaemonLoop({
      fsFactory: nodeFsFactory,
      eventLoop: loop.eventLoop,
      agentDir,
      clawId: 'test-claw',
      label: '[test daemon]',
      audit: makeAudit().audit,
      createWatcher,
      motion: { heartbeat },
    });
    await fireStarted.promise;

    const stop = driver.requestStop();
    expect(stop.snapshot()).toMatchObject({
      work: 'active',
      pending: [expect.stringMatching(/^heartbeat:\d+$/)],
    });
    await expectCompletionPending(stop.completion);
    fireGate.resolve();

    await expect(stop.completion).resolves.toMatchObject({ work: 'quiesced', pending: [] });
    await driver.promise;
    expect(heartbeat.isDue).toHaveBeenCalledTimes(1);
    expect(heartbeat.fire).toHaveBeenCalledTimes(1);
    expect(loop.run).not.toHaveBeenCalled();
    expect(createWatcher).not.toHaveBeenCalled();
  });

  it('G4: abort/fatal 日志同步 throw 均保留，仍清 timer/watcher，关闭后无 timer 写入', async () => {
    vi.useFakeTimers();
    const runGate = deferred();
    const runStarted = deferred();
    const closeStarted = deferred();
    const loop = controlledEventLoop(
      () => {
        runStarted.resolve();
        return runGate.promise;
      },
      () => { throw new Error('abort sync failed'); },
    );
    const watcher = controlledWatcher(() => {
      closeStarted.resolve();
      return Promise.resolve();
    });
    const auditContext = makeAudit();
    const originalWrite = auditContext.audit.write;
    const auditWrite = vi.spyOn(auditContext.audit, 'write').mockImplementation((type, ...cols) => {
      if (
        type === DAEMON_AUDIT_EVENTS.LOOP_FATAL
        && cols.includes('reason=eventloop_crash')
      ) {
        throw new Error('fatal audit sync failed');
      }
      originalWrite(type, ...cols);
    });
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const driver = startWith(loop.eventLoop, watcher.watcher, auditContext.audit);
    await runStarted.promise;

    const stop = driver.requestStop();
    expect(loop.abort).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(stop.snapshot().failures).toContainEqual({
      stage: 'eventloop_abort',
      error: 'abort sync failed',
    });
    await expectCompletionPending(stop.completion);

    runGate.reject(new Error('run failed'));
    await closeStarted.promise;
    const observation = await stop.completion;
    await driver.promise;

    expect(observation).toMatchObject({
      work: 'unknown',
      pending: ['eventloop_abort'],
    });
    expect(observation.failures).toEqual(expect.arrayContaining([
      { stage: 'eventloop_abort', error: 'abort sync failed' },
      {
        stage: 'eventloop_fatal_audit',
        error: 'fatal audit sync failed',
        workRef: expect.stringMatching(/^eventloop_iteration:\d+$/),
      },
    ]));
    expect(auditWrite.mock.calls.some(([, ...cols]) =>
      cols.includes('reason=eventloop_crash') && cols.includes('error=run failed'))).toBe(true);
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(loop.run).toHaveBeenCalledTimes(1);

    const writesAtCompletion = auditWrite.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(auditWrite).toHaveBeenCalledTimes(writesAtCompletion);
  });

  it.each([
    { entry: 'cleanup' as const, auditThrows: false },
    { entry: 'cleanup' as const, auditThrows: true },
    { entry: 'error' as const, auditThrows: false },
    { entry: 'error' as const, auditThrows: true },
  ])('PM02: $entry close rejection retains close/audit failures (auditThrows=$auditThrows)', async ({ entry, auditThrows }) => {
    const runGate = deferred();
    const runStarted = deferred();
    const runFailure = new Error(`PM02 ${entry} run failed`);
    const closeFailure = new Error(`PM02 ${entry} watcher close failed`);
    const auditFailure = new Error(`PM02 ${entry} close audit failed`);
    const loop = controlledEventLoop(() => {
      runStarted.resolve();
      return runGate.promise;
    });
    let closeCalls = 0;
    const watcher = controlledWatcher(() => {
      closeCalls += 1;
      if (entry === 'error' && closeCalls === 1) {
        // A run rejection normally closes in finally. Reach the legacy error
        // fallback with the watcher still installed, then reject its close.
        throw new Error('PM02 cleanup adapter failed');
      }
      return Promise.reject(closeFailure);
    });
    const auditContext = makeAudit();
    const originalWrite = auditContext.audit.write;
    const auditWrite = vi.spyOn(auditContext.audit, 'write').mockImplementation((type, ...cols) => {
      if (
        auditThrows
        && type === DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED
        && cols.includes(`context=${entry}`)
      ) {
        throw auditFailure;
      }
      originalWrite(type, ...cols);
    });
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const driver = startWith(loop.eventLoop, watcher.watcher, auditContext.audit);
    await runStarted.promise;

    const stop = driver.requestStop();
    if (entry === 'cleanup') runGate.resolve();
    else runGate.reject(runFailure);
    const observation = await stop.completion;
    await driver.promise;

    const stage = `interrupt_watcher_${entry}` as const;
    const workRef = expect.stringMatching(/^eventloop_iteration:\d+$/);
    expect(observation).toMatchObject({
      work: 'unknown',
      pending: [workRef],
    });
    expect(observation.failures).toEqual([
      { stage, error: closeFailure.message, workRef },
      ...(auditThrows
        ? [{ stage: `${stage}_audit`, error: auditFailure.message, workRef }]
        : []),
    ]);
    expect(auditWrite).toHaveBeenCalledWith(
      DAEMON_AUDIT_EVENTS.LOOP_INTERRUPT_WATCHER_CLOSE_FAILED,
      `context=${entry}`,
      `reason=${closeFailure.message}`,
    );
    expect(watcher.close).toHaveBeenCalledTimes(entry === 'error' ? 2 : 1);
    expect(loop.run).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    if (entry === 'error') {
      // A close-audit secondary failure does not skip the remaining fatal path.
      expect(auditWrite.mock.calls.some(([type, ...cols]) =>
        type === DAEMON_AUDIT_EVENTS.LOOP_FATAL
        && cols.includes('reason=eventloop_crash'))).toBe(true);
    }
  });
});
