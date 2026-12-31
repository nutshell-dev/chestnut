import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { watch as chokidarWatch } from 'chokidar';
import { createWatcher, WatcherCallbackError } from '../../src/foundation/file-watcher/index.js';
import { waitFor } from '../helpers/wait-for.js';

class FakeChokidarWatcher extends EventEmitter {
  close = vi.fn(() => Promise.resolve());
}

let fakeWatcherInstance: FakeChokidarWatcher;

vi.mock('chokidar', () => ({
  watch: vi.fn((watchPath: string) => {
    fakeWatcherInstance = new FakeChokidarWatcher();
    if (watchPath.includes('\0')) {
      queueMicrotask(() => fakeWatcherInstance.emit('error', new Error('path contains null byte')));
    } else {
      queueMicrotask(() => fakeWatcherInstance.emit('ready'));
    }
    return fakeWatcherInstance;
  }),
}));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('FileWatcher', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('fw-test-');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  const MOCK_EVENT_PROPAGATION_BUDGET_MS = 500;

  interface EventBuffer<T> {
    arr: T[];
    push(item: T): void;
    awaitN(n: number, timeoutMs?: number): Promise<void>;
  }

  function makeEventBuffer<T>(): EventBuffer<T> {
    const arr: T[] = [];
    const subs: Array<{ n: number; resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];
    return {
      arr,
      push: (item: T) => {
        arr.push(item);
        for (let i = subs.length - 1; i >= 0; i--) {
          if (arr.length >= subs[i].n) {
            clearTimeout(subs[i].timer);
            subs[i].resolve();
            subs.splice(i, 1);
          }
        }
      },
      awaitN: (n: number, timeoutMs = MOCK_EVENT_PROPAGATION_BUDGET_MS) => {
        if (arr.length >= n) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = subs.findIndex(s => s.timer === timer);
            if (idx !== -1) subs.splice(idx, 1);
            reject(new Error(`awaitN timeout: got ${arr.length}/${n}`));
          }, timeoutMs);
          subs.push({ n, resolve, reject, timer });
        });
      },
    };
  }

  function waitForReady<T>(setupWatcher: (onReady: () => void) => T): Promise<T> {
    return new Promise((resolve) => {
      let watcher: T;
      const onReady = () => resolve(watcher);
      watcher = setupWatcher(onReady);
    });
  }

  // @verifies FW-EDGE
  it('delivers every supported native event with its concrete path and optional stats', async () => {
    const events = makeEventBuffer<{ type: string; path: string; size?: number }>();
    const watcher = await waitForReady((onReady) =>
      createWatcher('/fake/path', ev => events.push({
        type: ev.type,
        path: ev.path,
        ...(ev.stats ? { size: ev.stats.size } : {}),
      }), { stability: 'immediate', onReady }),
    );

    const cases = [
      ['add', '/fake/path/a.txt', { size: 5, mtime: new Date() }],
      ['change', '/fake/path/b.txt', { size: 8, mtime: new Date() }],
      ['unlink', '/fake/path/c.txt', undefined],
      ['addDir', '/fake/path/open-T', undefined],
      ['unlinkDir', '/fake/path/stop-T', undefined],
    ] as const;
    for (const [type, eventPath, stats] of cases) {
      fakeWatcherInstance.emit('all', type, eventPath, stats);
    }
    await events.awaitN(5);

    expect(events.arr).toEqual([
      { type: 'add', path: '/fake/path/a.txt', size: 5 },
      { type: 'change', path: '/fake/path/b.txt', size: 8 },
      { type: 'unlink', path: '/fake/path/c.txt' },
      { type: 'addDir', path: '/fake/path/open-T' },
      { type: 'unlinkDir', path: '/fake/path/stop-T' },
    ]);
    await watcher.close();
  });

  // @verifies FW-ERROR
  it('callback error triggers onError(err, "callback") and a later event still delivers', async () => {
    const errors = makeEventBuffer<{ err: Error; context: string }>();
    const callbackTicks = makeEventBuffer<number>();
    let callCount = 0;
    const callbackCause = new Error('callback boom');
    const watcher = await waitForReady((onReady) =>
      createWatcher('/fake/path/watch.txt', () => {
        callCount++;
        callbackTicks.push(callCount);
        if (callCount === 1) throw callbackCause;
      }, {
        stability: 'immediate',
        onReady,
        onError: (err, context) => errors.push({ err, context }),
      }),
    );

    fakeWatcherInstance.emit('all', 'add', '/fake/path/watch.txt', { size: 5, mtime: new Date() });
    await errors.awaitN(1);
    fakeWatcherInstance.emit('all', 'change', '/fake/path/watch.txt', { size: 6, mtime: new Date() });
    await callbackTicks.awaitN(2);

    expect(errors.arr).toHaveLength(1);
    expect(errors.arr[0]?.context).toBe('callback');
    const failure = errors.arr[0]?.err;
    expect(failure).toBeInstanceOf(WatcherCallbackError);
    expect(failure?.cause).toBe(callbackCause);
    expect((failure as WatcherCallbackError).event).toEqual({
      type: 'add',
      path: '/fake/path/watch.txt',
      stability: 'immediate',
    });
    expect(failure?.message).toContain('FileWatcher callback');
    expect(failure?.message).toContain('/fake/path/watch.txt');
    expect(failure?.message).toContain('callback boom');
    expect(watcher.isActive()).toBe(true);
    await watcher.close();
  });

  it.each([
    { mode: 'sync throw', callback: () => { throw new Error('primary'); } },
    { mode: 'async rejection', callback: async () => { throw new Error('primary'); } },
  ])('callback $mode without onError is observable and preserves watcher lifecycle', async ({ callback }) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const watcher = createWatcher('/fake/watch.txt', callback, { stability: 'immediate' });

    fakeWatcherInstance.emit('all', 'change', '/fake/watch.txt', { size: 1, mtime: new Date() });
    await waitFor(() => consoleError.mock.calls.length === 1);

    const output = String(consoleError.mock.calls[0]?.[0]);
    expect(output).toContain('[file-watcher] callback failure: FileWatcher callback');
    expect(output).toContain('"path":"/fake/watch.txt"');
    expect(output).toContain('primary');
    expect(watcher.isActive()).toBe(true);
    await watcher.close();
    expect(watcher.isActive()).toBe(false);
    await expect(watcher.close()).resolves.toBeUndefined();
  });

  // @verifies FW-ERROR
  it('reports each native callback failure once without an escalation strategy, then continues', async () => {
    const errors = makeEventBuffer<{ err: Error; context: string }>();
    const delivered = makeEventBuffer<string>();
    let callCount = 0;
    const watcher = createWatcher('/fake/path', ev => {
      callCount++;
      if (callCount <= 6) {
        if (callCount % 2 === 0) return Promise.reject(new Error(`failure-${callCount}`));
        throw new Error(`failure-${callCount}`);
      }
      delivered.push(ev.path);
    }, {
      stability: 'immediate',
      onError: (err, context) => errors.push({ err, context }),
    });

    for (let index = 1; index <= 6; index++) {
      fakeWatcherInstance.emit('all', 'change', `/fake/path/${index}.txt`);
    }
    await errors.awaitN(6);
    fakeWatcherInstance.emit('all', 'change', '/fake/path/success.txt');
    await delivered.awaitN(1);

    expect(errors.arr.every(entry => entry.err instanceof WatcherCallbackError)).toBe(true);
    expect(errors.arr.map(entry => (entry.err.cause as Error).message).sort()).toEqual(
      Array.from({ length: 6 }, (_, index) => `failure-${index + 1}`).sort(),
    );
    expect(errors.arr.map(entry => (entry.err as WatcherCallbackError).event.path).sort()).toEqual(
      Array.from({ length: 6 }, (_, index) => `/fake/path/${index + 1}.txt`).sort(),
    );
    expect(errors.arr.every(entry => entry.context === 'callback')).toBe(true);
    expect(delivered.arr).toEqual(['/fake/path/success.txt']);
    expect(watcher.isActive()).toBe(true);
    await watcher.close();
  });

  it('onReady error triggers onError(err, "ready")', async () => {
    const errors = makeEventBuffer<{ err: Error; context: string }>();
    const watcher = createWatcher(path.join(tmpDir, 'watch.txt'), () => {}, {
      stability: 'immediate',
      onReady: () => { throw new Error('ready boom'); },
      onError: (err, context) => errors.push({ err, context }),
    });

    await errors.awaitN(1);
    expect(errors.arr).toEqual([{ err: new Error('ready boom'), context: 'ready' }]);
    await watcher.close();
  });

  it('chokidar error triggers onError(err, "watch")', async () => {
    const errors: { err: Error; context: string }[] = [];
    let firstErrorResolve!: () => void;
    const firstErrorP = new Promise<void>((resolve) => { firstErrorResolve = resolve; });
    const watcher = createWatcher(path.join(tmpDir, 'invalid\0path.txt'), () => {}, {
      stability: 'immediate',
      onError: (err, context) => {
        errors.push({ err, context });
        if (errors.length === 1) firstErrorResolve();
      },
    });

    await firstErrorP;
    expect(errors.some(entry => entry.context === 'watch')).toBe(true);
    expect(watcher.isActive()).toBe(false);
    await watcher.close();
  });

  it('ready error with a throwing onError preserves primary and secondary failures', async () => {
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const errors: { err: Error; context: string }[] = [];
    const watcher = createWatcher(path.join(tmpDir, 'watch.txt'), () => {}, {
      stability: 'immediate',
      onReady: () => { throw new Error('ready primary'); },
      onError: (err, context) => {
        errors.push({ err, context });
        throw new Error('ready sink');
      },
    });

    await waitFor(() => stderrWrite.mock.calls.length === 1);
    const fallback = String(stderrWrite.mock.calls[0]?.[0]);
    expect(fallback).toContain('context=ready');
    expect(fallback).toContain('sink=ready sink');
    expect(fallback).toContain('primary=ready primary');
    expect(errors).toEqual([{ err: expect.any(Error), context: 'ready' }]);
    await watcher.close();
  });

  it('watch error with a throwing onError preserves context and separates health from release', async () => {
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const watcher = createWatcher('/fake/watch.txt', () => {}, {
      stability: 'immediate',
      onError: () => { throw new Error('watch sink'); },
    });

    fakeWatcherInstance.emit('error', new Error('watch primary'));

    expect(watcher.isActive()).toBe(false);
    const fallback = String(stderrWrite.mock.calls[0]?.[0]);
    expect(fallback).toContain('context=watch');
    expect(fallback).toContain('sink=watch sink');
    expect(fallback).toContain('primary=watch primary');
    await watcher.close();
    expect(fakeWatcherInstance.close).toHaveBeenCalledTimes(1);
  });

  // @verifies FW-BASE
  it.each(['immediate', 'stable'] as const)('%s mode installs no generic polling timer and silence creates no event or error', async stability => {
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const callback = vi.fn();
    const onError = vi.fn();
    const watcher = createWatcher(path.join(tmpDir, 'missing-interrupt'), callback, {
      stability,
      onError,
    });

    await Promise.resolve();
    expect(setSpy).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    await watcher.close();
  });

  it('stable mode configures chokidar with the 100ms/50ms stability window', async () => {
    vi.mocked(chokidarWatch).mockClear();
    const watcher = createWatcher('/fake/watch.txt', () => {}, { stability: 'stable' });

    expect(vi.mocked(chokidarWatch)).toHaveBeenCalledWith('/fake/watch.txt', expect.objectContaining({
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
    }));
    await watcher.close();
  });

  it('immediate mode disables write stabilization and default mode is stable', async () => {
    vi.mocked(chokidarWatch).mockClear();
    const immediate = createWatcher('/fake/immediate.txt', () => {}, { stability: 'immediate' });
    expect(vi.mocked(chokidarWatch)).toHaveBeenLastCalledWith('/fake/immediate.txt', expect.objectContaining({
      awaitWriteFinish: false,
    }));
    await immediate.close();

    const defaulted = createWatcher('/fake/default.txt', () => {});
    expect(vi.mocked(chokidarWatch)).toHaveBeenLastCalledWith('/fake/default.txt', expect.objectContaining({
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
    }));
    await defaulted.close();
  });

  // @verifies FW-CLOSE
  it('fatal error disables subscription but close releases the underlying watcher exactly once', async () => {
    const errors: Error[] = [];
    const watcher = createWatcher('/fake/watch.txt', () => {}, {
      stability: 'immediate',
      onError: (err, context) => {
        if (context === 'watch') errors.push(err);
      },
    });

    fakeWatcherInstance.emit('error', new Error('watch failed'));
    expect(watcher.isActive()).toBe(false);
    const first = watcher.close();
    const second = watcher.close();
    await Promise.all([first, second]);

    expect(errors.map(err => err.message)).toContain('watch failed');
    expect(fakeWatcherInstance.close).toHaveBeenCalledTimes(1);
  });

  it('concurrent close callers observe the same underlying rejection', async () => {
    const closeError = new Error('close failed');
    const watcher = createWatcher('/fake/watch.txt', () => {});
    fakeWatcherInstance.close.mockRejectedValueOnce(closeError);

    const first = watcher.close();
    const second = watcher.close();
    const firstRejection = expect(first).rejects.toBe(closeError);
    const secondRejection = expect(second).rejects.toBe(closeError);
    expect(first).toBe(second);
    await Promise.all([firstRejection, secondRejection]);
    expect(fakeWatcherInstance.close).toHaveBeenCalledTimes(1);
  });

  it('concurrent close callers share a synchronous close failure', async () => {
    const closeError = new Error('sync close failed');
    const watcher = createWatcher('/fake/watch.txt', () => {});
    fakeWatcherInstance.close.mockImplementationOnce(() => { throw closeError; });

    const first = watcher.close();
    const second = watcher.close();
    expect(first).toBe(second);
    await expect(first).rejects.toBe(closeError);
    await expect(second).rejects.toBe(closeError);
    expect(fakeWatcherInstance.close).toHaveBeenCalledTimes(1);
  });

  // @verifies FW-CONTEXT
  it.each([
    { stability: undefined, effective: 'stable' },
    { stability: 'stable', effective: 'stable' },
    { stability: 'immediate', effective: 'immediate' },
  ] as const)('captures immutable event facts for $effective callbacks sharing one frozen cause', async ({ stability, effective }) => {
    const shared = Object.freeze(new Error('shared callback cause'));
    const errors = makeEventBuffer<{ err: Error; context: string }>();
    const watcher = createWatcher('/fake/root', ev => {
      ev.type = 'unlink';
      ev.path = '/tampered/by-callback.txt';
      throw shared;
    }, {
      ...(stability ? { stability } : {}),
      onError: (err, context) => errors.push({ err, context }),
    });

    fakeWatcherInstance.emit('all', 'add', '/fake/root/a.txt');
    fakeWatcherInstance.emit('all', 'change', '/fake/root/b.txt');
    await errors.awaitN(2);

    expect(errors.arr).toHaveLength(2);
    const expected = [
      { type: 'add', path: '/fake/root/a.txt', stability: effective },
      { type: 'change', path: '/fake/root/b.txt', stability: effective },
    ];
    errors.arr.forEach((entry, index) => {
      expect(entry.context).toBe('callback');
      expect(entry.err).toBeInstanceOf(WatcherCallbackError);
      expect(entry.err.cause).toBe(shared);
      const callbackError = entry.err as WatcherCallbackError;
      expect(callbackError.event).toEqual(expected[index]);
      expect(Object.isFrozen(callbackError.event)).toBe(true);
      expect(callbackError.message).toContain(JSON.stringify(expected[index]));
      expect(callbackError.message).toContain('shared callback cause');
      expect(callbackError.message).not.toContain('/tampered/by-callback.txt');
    });
    await watcher.close();
  });

  // @verifies FW-CONTEXT FW-CLOSE
  it('keeps reverse async failures attached to their own events, including rejection after close', async () => {
    const first = deferred();
    const second = deferred();
    const firstCause = new Error('first cause');
    const secondCause = 'non-Error second cause';
    const errors = makeEventBuffer<{ err: Error; context: string }>();
    const watcher = createWatcher('/fake/root', ev => {
      return ev.path.endsWith('first.txt') ? first.promise : second.promise;
    }, {
      stability: 'immediate',
      onError: (err, context) => errors.push({ err, context }),
    });

    fakeWatcherInstance.emit('all', 'change', '/fake/root/first.txt');
    fakeWatcherInstance.emit('all', 'add', '/fake/root/second.txt');
    await watcher.close();
    second.reject(secondCause);
    await errors.awaitN(1);
    first.reject(firstCause);
    await errors.awaitN(2);

    const secondFailure = errors.arr[0]?.err as WatcherCallbackError;
    const firstFailure = errors.arr[1]?.err as WatcherCallbackError;
    expect(secondFailure).toBeInstanceOf(WatcherCallbackError);
    expect(secondFailure.event).toEqual({
      type: 'add', path: '/fake/root/second.txt', stability: 'immediate',
    });
    expect(secondFailure.cause).toBe(secondCause);
    expect(secondFailure.message).toContain('non-Error second cause');
    expect(firstFailure).toBeInstanceOf(WatcherCallbackError);
    expect(firstFailure.event).toEqual({
      type: 'change', path: '/fake/root/first.txt', stability: 'immediate',
    });
    expect(firstFailure.cause).toBe(firstCause);
  });

  // @verifies FW-ERROR FW-CONTEXT
  it('retains the wrapper, sink failure and stderr failure when every callback error report fails', async () => {
    const callbackCause = new Error('callback primary');
    const sinkCause = new Error('callback sink');
    const stderrCause = new Error('stderr unavailable');
    const reported: Error[] = [];
    let queuedFailure: (() => void) | undefined;
    vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(callback => {
      queuedFailure = callback;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => { throw stderrCause; });
    const watcher = createWatcher('/fake/root', () => { throw callbackCause; }, {
      stability: 'immediate',
      onError: error => {
        reported.push(error);
        throw sinkCause;
      },
    });

    fakeWatcherInstance.emit('all', 'change', '/fake/root/child.txt');

    expect(reported).toHaveLength(1);
    expect(reported[0]).toBeInstanceOf(WatcherCallbackError);
    expect(reported[0]?.cause).toBe(callbackCause);
    expect(queuedFailure).toBeDefined();
    let aggregate: unknown;
    try {
      queuedFailure?.();
    } catch (error) {
      aggregate = error;
    }
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect((aggregate as AggregateError).errors).toEqual([reported[0], sinkCause, stderrCause]);
    expect((aggregate as AggregateError).cause).toBe(reported[0]);
    await watcher.close();
  });

  // @verifies FW-CLOSE
  it('close blocks new all/ready delivery immediately but retains an in-flight callback rejection', async () => {
    const callbackStarted = deferred();
    const callbackFailure = deferred();
    const errors = makeEventBuffer<{ err: Error; context: string }>();
    const callback = vi.fn(() => {
      callbackStarted.resolve();
      return callbackFailure.promise;
    });
    const onReady = vi.fn();
    const watcher = createWatcher('/fake/watch.txt', callback, {
      stability: 'immediate',
      onReady,
      onError: (err, context) => errors.push({ err, context }),
    });

    fakeWatcherInstance.emit('all', 'change', '/fake/before-close.txt');
    await callbackStarted.promise;
    onReady.mockClear();
    const closing = watcher.close();
    fakeWatcherInstance.emit('all', 'change', '/fake/after-close-start.txt');
    fakeWatcherInstance.emit('ready');
    await closing;
    fakeWatcherInstance.emit('all', 'change', '/fake/after-close.txt');
    fakeWatcherInstance.emit('ready');

    expect(callback).toHaveBeenCalledTimes(1);
    expect(onReady).not.toHaveBeenCalled();
    const rejection = new Error('late callback rejection');
    callbackFailure.reject(rejection);
    await errors.awaitN(1);
    expect(errors.arr).toHaveLength(1);
    expect(errors.arr[0]?.context).toBe('callback');
    expect(errors.arr[0]?.err).toBeInstanceOf(WatcherCallbackError);
    expect(errors.arr[0]?.err.cause).toBe(rejection);
    expect((errors.arr[0]?.err as WatcherCallbackError).event).toEqual({
      type: 'change',
      path: '/fake/before-close.txt',
      stability: 'immediate',
    });
  });
});
