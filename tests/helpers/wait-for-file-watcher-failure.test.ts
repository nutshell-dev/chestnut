import { access, writeFile, rm } from 'node:fs/promises';
import { writeFileSync, rmSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  waitForAnyFile,
  waitForCompleteFile,
  waitForPathExists,
  waitForPathGone,
} from './wait-for-file.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from './test-timeouts.js';
import type {
  WatcherErrorContext,
  WatcherFactory,
  WatchEvent,
} from '../../src/foundation/file-watcher/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';

interface WatchHarness {
  factory: WatcherFactory;
  emitError(error: Error, context?: WatcherErrorContext): void;
  emit(event: WatchEvent): void;
  emitReady(): void;
  releaseClose(error?: Error): void;
  closeCalls(): number;
  created: Promise<void>;
  closeStarted: Promise<void>;
}

function createWatchHarness(harnessOptions: { syncCloseError?: unknown } = {}): WatchHarness {
  let callback: ((event: WatchEvent) => void) | undefined;
  let onError: ((error: Error, context: WatcherErrorContext) => void) | undefined;
  let onReady: (() => void) | undefined;
  let closeCount = 0;
  let finishClose: ((error?: Error) => void) | undefined;
  let resolveCreated: (() => void) | undefined;
  let notifyCloseStarted: (() => void) | undefined;

  const closePromise = new Promise<void>((resolve, reject) => {
    finishClose = (error) => (error ? reject(error) : resolve());
  });
  closePromise.catch(() => { /* handled by consumer */ });

  const created = new Promise<void>((resolve) => {
    resolveCreated = resolve;
  });
  const closeStarted = new Promise<void>((resolve) => {
    notifyCloseStarted = resolve;
  });

  return {
    factory: (_watchPath, nextCallback, watcherOptions) => {
      callback = nextCallback;
      onError = watcherOptions?.onError;
      onReady = watcherOptions?.onReady;
      resolveCreated?.();
      return {
        close: () => {
          closeCount++;
          notifyCloseStarted?.();
          if ('syncCloseError' in harnessOptions) throw harnessOptions.syncCloseError;
          return closePromise;
        },
        isActive: () => true,
        getPath: () => _watchPath,
      };
    },
    emitError: (error, context = 'watch') => {
      if (!onError) throw new Error('onError was not registered');
      onError(error, context);
    },
    emit: (event) => {
      if (!callback) throw new Error('callback was not registered');
      callback(event);
    },
    emitReady: () => {
      if (onReady) onReady();
    },
    releaseClose: (error) => {
      if (!finishClose) throw new Error('close deferred was not initialized');
      finishClose(error);
    },
    closeCalls: () => closeCount,
    created,
    closeStarted,
  };
}

describe('waitForPathExists watcher fatal barrier', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('wf-exists-');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('rejects with watch error only after close resolves (Exists)', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'missing.txt');
    const watchError = new Error('watch failed');

    const promise = waitForPathExists(targetPath, 5000, { watcherFactory: harness.factory });
    await harness.created;

    let settled = false;
    let rejection: unknown;
    const observed = promise.then(
      () => {
        settled = true;
      },
      (err) => {
        settled = true;
        rejection = err;
      },
    );

    harness.emitError(watchError, 'watch');

    // Before close is released, the promise must still be pending.
    await Promise.resolve();
    await Promise.resolve();
    expect(settledOrPending(settled)).toBe('pending');
    expect(harness.closeCalls()).toBe(1);

    harness.releaseClose();
    await observed;

    expect(settled).toBe(true);
    expect(rejection).toBe(watchError);
    expect(harness.closeCalls()).toBe(1);
  });

  it('cancellation waits for watcher close and keeps both errors', async () => {
    const harness = createWatchHarness();
    const controller = new AbortController();
    const cause = new Error('owner stopped');
    const closing = new Error('close failed');
    let settled = false;
    const result = waitForPathExists(
      path.join(tempDir, 'missing'),
      WAIT_FOR_DEFAULT_BUDGET_MS,
      { watcherFactory: harness.factory, signal: controller.signal },
    ).then(
      () => { throw new Error('unexpected success'); },
      (error) => {
        settled = true;
        return error;
      },
    );
    await harness.created;

    controller.abort(cause);
    await Promise.resolve();
    expect(settled).toBe(false);
    harness.releaseClose(closing);

    const error = await result;
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors[0]).toBe(cause);
    expect((error as AggregateError).errors[1]).toBe(closing);
    expect(harness.closeCalls()).toBe(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('pre-cancellation rejects existing targets without watching or creating parents', async () => {
    const harness = createWatchHarness();
    const controller = new AbortController();
    const cause = Object.assign(new Error('already stopped'), { code: 'ENOENT' });
    const factory = vi.fn(harness.factory);
    const targetPath = path.join(tempDir, 'already.txt');
    const missingParent = path.join(tempDir, 'not-created');
    await writeFile(targetPath, 'x');
    controller.abort(cause);

    await expect(waitForPathExists(targetPath, 5000, {
      watcherFactory: factory,
      signal: controller.signal,
    })).rejects.toBe(cause);
    await expect(waitForPathExists(path.join(missingParent, 'missing.txt'), 5000, {
      watcherFactory: factory,
      signal: controller.signal,
    })).rejects.toBe(cause);

    expect(factory).not.toHaveBeenCalled();
    await expect(access(missingParent)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('construction-time cancellation closes a returned watcher and ignores a late add', async () => {
    const harness = createWatchHarness();
    const controller = new AbortController();
    const cause = new Error('stopped during construction');
    const targetPath = path.join(tempDir, 'appears.txt');
    let settled = false;
    const factory: WatcherFactory = (watchPath, callback, options) => {
      controller.abort(cause);
      return harness.factory(watchPath, callback, options);
    };
    const result = waitForPathExists(targetPath, 5000, {
      watcherFactory: factory,
      signal: controller.signal,
    }).then(
      () => { throw new Error('unexpected success'); },
      (error) => {
        settled = true;
        return error;
      },
    );
    await harness.created;

    await writeFile(targetPath, 'ready');
    harness.emit({ type: 'add', path: targetPath });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(harness.closeCalls()).toBe(1);
    harness.releaseClose();

    expect(await result).toBe(cause);
    expect(harness.closeCalls()).toBe(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('construction-time cancellation and factory throw keep both errors', async () => {
    const controller = new AbortController();
    const cause = new Error('stopped during construction');
    const factoryError = new Error('factory failed');
    let notifyFactoryEntered!: () => void;
    const factoryEntered = new Promise<void>((resolve) => {
      notifyFactoryEntered = resolve;
    });
    const factory: WatcherFactory = () => {
      controller.abort(cause);
      notifyFactoryEntered();
      throw factoryError;
    };
    const observed = rejectionOf(waitForPathExists(path.join(tempDir, 'missing'), 5000, {
      watcherFactory: factory,
      signal: controller.signal,
    }));
    await factoryEntered;

    const error = await observed;
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([cause, factoryError]);
    expect((error as AggregateError).errors[0]).toBe(cause);
    expect((error as AggregateError).errors[1]).toBe(factoryError);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('success remains successful when aborted afterwards and removes its listener', async () => {
    const harness = createWatchHarness();
    const controller = new AbortController();
    const targetPath = path.join(tempDir, 'appears.txt');
    let settled = false;
    const promise = waitForPathExists(targetPath, 5000, {
      watcherFactory: harness.factory,
      signal: controller.signal,
    }).then(() => {
      settled = true;
    });
    await harness.created;

    await writeFile(targetPath, 'ready');
    harness.emit({ type: 'add', path: targetPath });
    await harness.closeStarted;
    controller.abort(new Error('late stop'));
    await Promise.resolve();
    expect(settled).toBe(false);
    harness.releaseClose();
    await promise;

    expect(harness.closeCalls()).toBe(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('timeout removes its abort listener', async () => {
    const harness = createWatchHarness();
    const controller = new AbortController();
    const observed = rejectionOf(waitForPathExists(path.join(tempDir, 'missing'), 0, {
      watcherFactory: harness.factory,
      signal: controller.signal,
    }));
    await harness.created;
    harness.releaseClose();

    const error = await observed;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('waitForPathExists timeout');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('watch failure removes its abort listener', async () => {
    const harness = createWatchHarness();
    const controller = new AbortController();
    const watchError = new Error('watch failed');
    const observed = rejectionOf(waitForPathExists(path.join(tempDir, 'missing'), 5000, {
      watcherFactory: harness.factory,
      signal: controller.signal,
    }));
    await harness.created;

    harness.emitError(watchError);
    harness.releaseClose();

    expect(await observed).toBe(watchError);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('factory failure removes its abort listener', async () => {
    const controller = new AbortController();
    const factoryError = new Error('factory failed');
    const factory: WatcherFactory = () => { throw factoryError; };

    const error = await rejectionOf(waitForPathExists(path.join(tempDir, 'missing'), 5000, {
      watcherFactory: factory,
      signal: controller.signal,
    }));

    expect(error).toBe(factoryError);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('waitForPathGone watcher fatal barrier', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('wf-gone-');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('rejects with watch error only after close resolves (Gone)', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'present.txt');
    await writeFile(targetPath, 'x');
    const watchError = new Error('watch failed');

    const promise = waitForPathGone(targetPath, 5000, { watcherFactory: harness.factory });
    await harness.created;

    let settled = false;
    let rejection: unknown;
    const observed = promise.then(
      () => {
        settled = true;
      },
      (err) => {
        settled = true;
        rejection = err;
      },
    );

    harness.emitError(watchError, 'watch');

    await Promise.resolve();
    await Promise.resolve();
    expect(settledOrPending(settled)).toBe('pending');
    expect(harness.closeCalls()).toBe(1);

    harness.releaseClose();
    await observed;

    expect(settled).toBe(true);
    expect(rejection).toBe(watchError);
    expect(harness.closeCalls()).toBe(1);
  });
});

describe('watch barrier cleanup outcome matrix', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('wf-matrix-');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('Exists success + close failure rejects with cleanup error', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'appears.txt');
    const closeError = new Error('close failed');

    const promise = waitForPathExists(targetPath, 5000, { watcherFactory: harness.factory });
    await harness.created;

    harness.emitReady();
    // simulate the file actually appearing on disk before emitting event
    await writeFile(targetPath, 'data');
    harness.emit({ type: 'add', path: targetPath });

    // Release close with failure
    harness.releaseClose(closeError);

    await expect(promise).rejects.toBe(closeError);
    expect(harness.closeCalls()).toBe(1);
  });

  it('fatal watch + close both fail rejects AggregateError with ordered errors', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'missing.txt');
    const watchError = new Error('watch failed');
    const closeError = new Error('close failed');

    const promise = waitForPathExists(targetPath, 5000, { watcherFactory: harness.factory });
    await harness.created;

    harness.emitError(watchError, 'watch');
    harness.releaseClose(closeError);

    await promise.then(
      () => {
        throw new Error('expected promise to reject');
      },
      (err) => {
        expect(err).toBeInstanceOf(AggregateError);
        const agg = err as AggregateError;
        expect(agg.errors).toHaveLength(2);
        expect(agg.errors[0]).toBe(watchError);
        expect(agg.errors[1]).toBe(closeError);
      },
    );
    expect(harness.closeCalls()).toBe(1);
  });

  it('first winner wins: fatal then another event does not change outcome', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'missing.txt');
    const watchError = new Error('watch failed');
    const secondError = new Error('second watch error');

    const promise = waitForPathExists(targetPath, 5000, { watcherFactory: harness.factory });
    await harness.created;

    harness.emitError(watchError, 'watch');
    harness.emitError(secondError, 'watch');
    harness.emit({ type: 'add', path: targetPath });
    harness.releaseClose();

    await expect(promise).rejects.toBe(watchError);
    expect(harness.closeCalls()).toBe(1);
  });

  it('fallback_limit_reset context does not settle; subsequent watch error does', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'missing.txt');
    const recoverable = new Error('fallback limit reset');
    const watchError = new Error('watch failed');

    const promise = waitForPathExists(targetPath, 5000, { watcherFactory: harness.factory });
    await harness.created;

    harness.emitError(recoverable, 'fallback_limit_reset');

    let settled = false;
    promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(settledOrPending(settled)).toBe('pending');
    expect(harness.closeCalls()).toBe(0);

    harness.emitError(watchError, 'watch');
    harness.releaseClose();

    await expect(promise).rejects.toBe(watchError);
    expect(harness.closeCalls()).toBe(1);
  });

  it('factory synchronously emits onError before returning handle: close still called once', async () => {
    let closeCount = 0;
    let finishClose: ((error?: Error) => void) | undefined;
    let factoryCalled: (() => void) | undefined;
    const factoryCreated = new Promise<void>((resolve) => {
      factoryCalled = resolve;
    });
    const closePromise = new Promise<void>((resolve, reject) => {
      finishClose = (error) => (error ? reject(error) : resolve());
    });
    const watchError = new Error('watch failed at construction');
    const targetPath = path.join(tempDir, 'missing.txt');

    const factory: WatcherFactory = (_watchPath, _callback, options) => {
      options?.onError?.(watchError, 'watch');
      factoryCalled?.();
      return {
        close: () => {
          closeCount++;
          return closePromise;
        },
        isActive: () => true,
        getPath: () => _watchPath,
      };
    };

    const promise = waitForPathExists(targetPath, 5000, { watcherFactory: factory });
    await factoryCreated;
    await Promise.resolve();
    await Promise.resolve();
    expect(closeCount).toBe(1);

    finishClose?.();
    await expect(promise).rejects.toBe(watchError);
    expect(closeCount).toBe(1);
  });
});

describe('watch barrier normal behavior', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('wf-normal-');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('Exists: resolves after add event and close completes', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'appears.txt');

    const promise = waitForPathExists(targetPath, 5000, { watcherFactory: harness.factory });
    await harness.created;

    await writeFile(targetPath, 'data');
    harness.emit({ type: 'add', path: targetPath });
    harness.releaseClose();

    await promise;
    expect(harness.closeCalls()).toBe(1);
  });

  it('Gone: resolves after unlink event and close completes', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'disappears.txt');
    await writeFile(targetPath, 'x');

    const promise = waitForPathGone(targetPath, 5000, { watcherFactory: harness.factory });
    await harness.created;

    await rm(targetPath, { force: true });
    harness.emit({ type: 'unlink', path: targetPath });
    harness.releaseClose();

    await promise;
    expect(harness.closeCalls()).toBe(1);
  });

  it('Exists: initial check returns immediately without calling factory or close', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'already.txt');
    await writeFile(targetPath, 'x');

    const factory = vi.fn(harness.factory);
    await waitForPathExists(targetPath, 5000, { watcherFactory: factory });
    expect(factory).not.toHaveBeenCalled();
    expect(harness.closeCalls()).toBe(0);
  });

  it('Gone: initial check returns immediately without calling factory or close', async () => {
    const harness = createWatchHarness();
    const targetPath = path.join(tempDir, 'already-gone.txt');

    const factory = vi.fn(harness.factory);
    await waitForPathGone(targetPath, 5000, { watcherFactory: factory });
    expect(factory).not.toHaveBeenCalled();
    expect(harness.closeCalls()).toBe(0);
  });
});

function settledOrPending(settled: boolean): 'settled' | 'pending' {
  return settled ? 'settled' : 'pending';
}


type PathWaitKind = 'Exists' | 'Gone';
type WaitKind = PathWaitKind | 'CompleteFile' | 'AnyFile';

const WAIT_KINDS: readonly WaitKind[] = ['CompleteFile', 'AnyFile', 'Exists', 'Gone'];
const PATH_WAIT_KINDS: readonly PathWaitKind[] = ['Exists', 'Gone'];
const CONTROLLED_MICROTASK_DRAIN_LIMIT = 8; // 足够执行一次终结；有界 drain 防止缺陷变体占死 worker。
const INDEPENDENT_TIMER_DELAY_MS = 0; // time-fixture: fake timer 立即推进，验证失败收束后事件循环仍可用。

function startWait(kind: WaitKind, root: string, watcherFactory: WatcherFactory): Promise<unknown> {
  switch (kind) {
    case 'CompleteFile':
      return waitForCompleteFile(path.join(root, 'missing.txt'), /complete/, WAIT_FOR_DEFAULT_BUDGET_MS, {
        watcherFactory,
      });
    case 'AnyFile':
      return waitForAnyFile(root, (filename) => filename.endsWith('.txt'), WAIT_FOR_DEFAULT_BUDGET_MS, {
        watcherFactory,
      });
    case 'Exists':
      return waitForPathExists(path.join(root, 'missing.txt'), WAIT_FOR_DEFAULT_BUDGET_MS, {
        watcherFactory,
      });
    case 'Gone':
      return waitForPathGone(path.join(root, 'present.txt'), WAIT_FOR_DEFAULT_BUDGET_MS, {
        watcherFactory,
      });
  }
}

function pathTarget(root: string, kind: PathWaitKind): string {
  return path.join(root, kind === 'Exists' ? 'missing.txt' : 'present.txt');
}

async function prepareGoneTarget(kind: WaitKind, root: string): Promise<void> {
  if (kind === 'Gone') await writeFile(pathTarget(root, kind), 'present');
}

async function emitPathSuccess(kind: PathWaitKind, targetPath: string, harness: WatchHarness): Promise<void> {
  if (kind === 'Exists') {
    await writeFile(targetPath, 'ready');
    harness.emit({ type: 'add', path: targetPath });
  } else {
    await rm(targetPath, { force: true });
    harness.emit({ type: 'unlink', path: targetPath });
  }
}

function drainControlledMicrotasks(queue: Array<() => void>): number {
  let drained = 0;
  while (queue.length > 0 && drained < CONTROLLED_MICROTASK_DRAIN_LIMIT) {
    queue.shift()?.();
    drained++;
  }
  return drained;
}

function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => { throw new Error('expected wait to reject'); },
    (error: unknown) => error,
  );
}

describe('watcher construction failure lifecycle', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('wf-construction-');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  for (const kind of WAIT_KINDS) {
    it(`B01/B05 ${kind}: factory throw rejects identically, clears timers, and leaves timers usable`, async () => {
      vi.useFakeTimers();
      const factoryError = new Error(`${kind} factory failed`);
      let factoryCalls = 0;
      let notifyFactoryEntered!: () => void;
      const factoryEntered = new Promise<void>((resolve) => {
        notifyFactoryEntered = resolve;
      });
      const factory: WatcherFactory = () => {
        factoryCalls++;
        notifyFactoryEntered();
        throw factoryError;
      };

      try {
        await prepareGoneTarget(kind, tempDir);
        const initialTimerCount = vi.getTimerCount();
        const observed = rejectionOf(startWait(kind, tempDir, factory));
        await factoryEntered;

        expect(await observed).toBe(factoryError);
        expect(factoryCalls).toBe(1);
        expect(vi.getTimerCount()).toBe(initialTimerCount);

        let independentTimerRan = false;
        setTimeout(() => { independentTimerRan = true; }, INDEPENDENT_TIMER_DELAY_MS);
        await vi.advanceTimersByTimeAsync(0);
        expect(independentTimerRan).toBe(true);
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });
  }

  for (const kind of PATH_WAIT_KINDS) {
    it(`B02/B05 ${kind}: synchronous onError then factory throw preserves both errors without microtask retries`, async () => {
      vi.useFakeTimers();
      const microtasks: Array<() => void> = [];
      const queueSpy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
        microtasks.push(callback);
      });
      const watchError = new Error(`${kind} synchronous watch failure`);
      const factoryError = new Error(`${kind} factory failure after onError`);
      let notifyFactoryEntered!: () => void;
      const factoryEntered = new Promise<void>((resolve) => {
        notifyFactoryEntered = resolve;
      });
      const factory: WatcherFactory = (_watchPath, _callback, options) => {
        options?.onError?.(watchError, 'watch');
        notifyFactoryEntered();
        throw factoryError;
      };

      try {
        await prepareGoneTarget(kind, tempDir);
        const observed = rejectionOf(startWait(kind, tempDir, factory));
        await factoryEntered;
        drainControlledMicrotasks(microtasks);
        expect(microtasks).toHaveLength(0);
        queueSpy.mockRestore();

        const rejection = await observed;
        expect(rejection).toBeInstanceOf(AggregateError);
        expect((rejection as AggregateError).errors).toEqual([watchError, factoryError]);
        expect((rejection as AggregateError).errors[0]).toBe(watchError);
        expect((rejection as AggregateError).errors[1]).toBe(factoryError);
        expect(vi.getTimerCount()).toBe(0);

        let nativeMicrotaskRan = false;
        queueMicrotask(() => { nativeMicrotaskRan = true; });
        await Promise.resolve();
        expect(nativeMicrotaskRan).toBe(true);
      } finally {
        microtasks.length = 0;
        queueSpy.mockRestore();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    it(`B03/B05 ${kind}: synchronous onReady success cannot overwrite a later factory failure`, async () => {
      vi.useFakeTimers();
      const microtasks: Array<() => void> = [];
      const queueSpy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
        microtasks.push(callback);
      });
      const factoryError = new Error(`${kind} factory failure after onReady`);
      const invisibleClose = vi.fn().mockResolvedValue(undefined);
      const invisibleWatcher = {
        close: invisibleClose,
        isActive: () => true,
        getPath: () => 'unreturned watcher',
      };
      let notifyFactoryEntered!: () => void;
      const factoryEntered = new Promise<void>((resolve) => {
        notifyFactoryEntered = resolve;
      });
      const targetPath = pathTarget(tempDir, kind);
      const factory: WatcherFactory = (_watchPath, _callback, options) => {
        if (!invisibleWatcher.isActive()) throw new Error('inactive invisible watcher fixture');
        if (kind === 'Exists') writeFileSync(targetPath, 'ready');
        else rmSync(targetPath, { force: true });
        options?.onReady?.();
        notifyFactoryEntered();
        throw factoryError;
      };

      try {
        await prepareGoneTarget(kind, tempDir);
        const observed = rejectionOf(startWait(kind, tempDir, factory));
        await factoryEntered;
        await Promise.resolve();
        await Promise.resolve();
        drainControlledMicrotasks(microtasks);
        expect(microtasks).toHaveLength(0);
        queueSpy.mockRestore();

        expect(await observed).toBe(factoryError);
        expect(invisibleClose).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        microtasks.length = 0;
        queueSpy.mockRestore();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });
  }
});


describe('B06 Path close synchronous and asynchronous failure identity', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('wf-close-failure-');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  for (const kind of PATH_WAIT_KINDS) {
    for (const closeMode of ['throw', 'reject'] as const) {
      for (const hasPrimaryError of [false, true]) {
        it(`${kind}: ${closeMode} close error is ${hasPrimaryError ? 'aggregated after the watch error' : 'preserved alone'}`, async () => {
          const closeError = new Error(`${kind} close ${closeMode} failure`);
          const watchError = new Error(`${kind} primary watch failure`);
          const harness = createWatchHarness(
            closeMode === 'throw' ? { syncCloseError: closeError } : {},
          );
          const targetPath = pathTarget(tempDir, kind);
          await prepareGoneTarget(kind, tempDir);

          const observed = rejectionOf(
            startWait(kind, tempDir, harness.factory),
          );
          try {
            await harness.created;
            if (hasPrimaryError) harness.emitError(watchError);
            else await emitPathSuccess(kind, targetPath, harness);
            if (closeMode === 'reject') harness.releaseClose(closeError);

            const rejection = await observed;
            if (hasPrimaryError) {
              expect(rejection).toBeInstanceOf(AggregateError);
              expect((rejection as AggregateError).errors).toHaveLength(2);
              expect((rejection as AggregateError).errors[0]).toBe(watchError);
              expect((rejection as AggregateError).errors[1]).toBe(closeError);
            } else {
              expect(rejection).toBe(closeError);
            }
            expect(harness.closeCalls()).toBe(1);
          } finally {
            harness.releaseClose();
          }
        });
      }
    }
  }
});
