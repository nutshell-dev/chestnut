import { readFile, readdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatcherFactory, WatchEvent } from '../../src/foundation/file-watcher/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from './test-timeouts.js';
import { waitForAnyFile, waitForCompleteFile } from './wait-for-file.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    readdir: vi.fn(actual.readdir),
  };
});

type PollingKind = 'CompleteFile' | 'AnyFile';
type TrackedOutcome<T> =
  | { kind: 'success'; value: T }
  | { kind: 'failure'; error: unknown };

const POLLING_KINDS: readonly PollingKind[] = ['CompleteFile', 'AnyFile'];
const FAKE_TIMEOUT_MS = 20; // fake timer 立即推进；20ms 足以设置独立 timeout 与 interval 顺序。
const TIMEOUT_POLL_MARGIN_MS = 100; // poll 晚于 timeout 100ms，推进 timeout 时不会发起真实 IO。
const NO_WATCHER_POLL_MS = 10; // event-loop tick 1–5ms ×2，避免真实轮询测试 busy-spin。
const REPEATED_POLL_WINDOWS = 3; // 推进三个旧轮询窗口即可证明 interval 已撤销。

interface PollingWatchHarness {
  factory: WatcherFactory;
  emit(event: WatchEvent): void;
  closeCalls(): number;
  created: Promise<void>;
  closeStarted: Promise<void>;
  resolveClose(): void;
  rejectClose(error: unknown): void;
}

function createPollingWatchHarness(options: { syncCloseError?: unknown } = {}): PollingWatchHarness {
  let callback: ((event: WatchEvent) => void) | undefined;
  let closeCount = 0;
  let notifyCreated!: () => void;
  let notifyCloseStarted!: () => void;
  let finishClose!: () => void;
  let failClose!: (error: unknown) => void;

  const created = new Promise<void>((resolve) => { notifyCreated = resolve; });
  const closeStarted = new Promise<void>((resolve) => { notifyCloseStarted = resolve; });
  const closePromise = new Promise<void>((resolve, reject) => {
    finishClose = resolve;
    failClose = reject;
  });
  closePromise.catch(() => { /* handled by the wait helper */ });

  return {
    factory: (watchPath, nextCallback) => {
      callback = nextCallback;
      notifyCreated();
      return {
        close: () => {
          closeCount++;
          notifyCloseStarted();
          if ('syncCloseError' in options) throw options.syncCloseError;
          return closePromise;
        },
        isActive: () => true,
        getPath: () => watchPath,
      };
    },
    emit: (event) => {
      if (!callback) throw new Error('watcher callback was not registered');
      callback(event);
    },
    closeCalls: () => closeCount,
    created,
    closeStarted,
    resolveClose: () => finishClose(),
    rejectClose: (error) => failClose(error),
  };
}

function startPollingWait(
  kind: PollingKind,
  root: string,
  watcherFactory?: WatcherFactory,
  timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS,
  pollIntervalMs = NO_WATCHER_POLL_MS,
): Promise<string> {
  if (kind === 'CompleteFile') {
    return waitForCompleteFile(path.join(root, 'complete.txt'), /complete/, timeoutMs, {
      watcherFactory,
      pollIntervalMs,
    });
  }
  return waitForAnyFile(root, (filename) => filename === 'match.txt', timeoutMs, {
    watcherFactory,
    pollIntervalMs,
  });
}

function matchingEvent(kind: PollingKind, root: string): WatchEvent {
  return {
    type: 'add',
    path: path.join(root, kind === 'CompleteFile' ? 'complete.txt' : 'match.txt'),
  };
}

async function createMatchingFile(kind: PollingKind, root: string): Promise<string> {
  if (kind === 'CompleteFile') {
    await writeFile(path.join(root, 'complete.txt'), 'complete');
    return 'complete';
  }
  await writeFile(path.join(root, 'match.txt'), 'matched');
  return 'match.txt';
}

function trackSettlement<T>(promise: Promise<T>): {
  result: Promise<TrackedOutcome<T>>;
  isSettled(): boolean;
} {
  let settled = false;
  return {
    result: promise.then(
      (value): TrackedOutcome<T> => {
        settled = true;
        return { kind: 'success', value };
      },
      (error: unknown): TrackedOutcome<T> => {
        settled = true;
        return { kind: 'failure', error };
      },
    ),
    isSettled: () => settled,
  };
}

function expectFailure(outcome: TrackedOutcome<string>): unknown {
  expect(outcome.kind).toBe('failure');
  if (outcome.kind !== 'failure') throw new Error('expected wait to reject');
  return outcome.error;
}

function createGate(): { promise: Promise<void>; release(): void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}


describe('polling watcher close barrier and error fidelity', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('wf-polling-');
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readFile).mockReset().mockImplementation(actual.readFile);
    vi.mocked(readdir).mockReset().mockImplementation(actual.readdir);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await cleanupTempDir(tempDir);
  });

  for (const kind of POLLING_KINDS) {
    it(`C01 ${kind}: initial match returns without constructing a watcher`, async () => {
      const expected = await createMatchingFile(kind, tempDir);
      const factory: WatcherFactory = vi.fn(() => {
        throw new Error('initial match must not construct a watcher');
      });

      await expect(startPollingWait(kind, tempDir, factory)).resolves.toBe(expected);
      expect(factory).not.toHaveBeenCalled();
    });

    for (const delayedInitial of [false, true]) {
      it(`C01 ${kind}: polling succeeds without a watcher or close; delayed initial=${delayedInitial}`, async () => {
        const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
        const gate = () => {
          let release!: () => void;
          const promise = new Promise<void>(resolve => { release = resolve; });
          return { promise, release };
        };
        const initialGates = Array.from({ length: delayedInitial ? (kind === 'AnyFile' ? 2 : 1) : 0 }, () => ({ entered: gate(), released: gate() }));
        let readIndex = 0;
        const beforeRead = async () => {
          const initial = initialGates[readIndex++];
          if (initial) {
            initial.entered.release();
            await initial.released.promise;
          }
        };
        if (kind === 'CompleteFile') vi.mocked(readFile).mockImplementation(async (...args) => {
          await beforeRead();
          return Reflect.apply(actual.readFile, undefined, args);
        });
        else vi.mocked(readdir).mockImplementation(async (...args) => {
          await beforeRead();
          return Reflect.apply(actual.readdir, undefined, args);
        });
        const pollingStarted = gate();
        let registered = false;
        const nativeInterval = globalThis.setInterval;
        const nativeTimeout = globalThis.setTimeout;
        const intervals: Array<ReturnType<typeof setInterval>> = [];
        const deadlines: Array<ReturnType<typeof setTimeout>> = [];
        const intervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation((callback, delay, ...args) => {
          const handle = nativeInterval(callback, delay, ...args);
          if (delay === NO_WATCHER_POLL_MS) {
            intervals.push(handle);
            registered = true;
            pollingStarted.release();
          }
          return handle;
        });
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
          const handle = nativeTimeout(callback, delay, ...args);
          if (delay === WAIT_FOR_DEFAULT_BUDGET_MS) deadlines.push(handle);
          return handle;
        });
        const tracked = trackSettlement(startPollingWait(kind, tempDir));
        const settled = tracked.result.then(outcome => ({ stage: 'settled' as const, outcome }));
        const failures: unknown[] = [];
        let resultAsserted = false;
        try {
          for (const initial of initialGates) {
            const first = await Promise.race([
              initial.entered.promise.then(() => ({ stage: 'initial-read' as const })), settled,
            ]);
            expect(first).toEqual({ stage: 'initial-read' });
            expect(registered).toBe(false);
            expect(tracked.isSettled()).toBe(false);
            expect(await actual.readdir(tempDir)).toEqual([]);
            initial.released.release();
          }
          const stage = await Promise.race([
            pollingStarted.promise.then(() => ({ stage: 'polling' as const })), settled,
          ]);
          expect(stage).toEqual({ stage: 'polling' });
          expect(registered).toBe(true);
          expect(tracked.isSettled()).toBe(false);
          const expected = await createMatchingFile(kind, tempDir);
          const outcome = await tracked.result;
          resultAsserted = true;
          expect(outcome).toEqual({ kind: 'success', value: expected });
        } catch (error) {
          failures.push(error);
        } finally {
          for (const initial of initialGates) initial.released.release();
          try {
            const finalOutcome = await tracked.result;
            if (!resultAsserted && finalOutcome.kind === 'failure') failures.push(finalOutcome.error);
          } catch (error) {
            failures.push(error);
          } finally {
            const releases = [
              ...intervals.map(handle => () => clearInterval(handle)),
              ...deadlines.map(handle => () => clearTimeout(handle)),
              () => intervalSpy.mockRestore(),
              () => timeoutSpy.mockRestore(),
            ];
            for (const release of releases) {
              try { release(); } catch (error) { failures.push(error); }
            }
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'C01 body and cleanup failures');
      });
    }

    it(`C02 ${kind}: a matching result stays pending until close resolves`, async () => {
      const harness = createPollingWatchHarness();
      const tracked = trackSettlement(startPollingWait(kind, tempDir, harness.factory));
      try {
        await harness.created;
        const expected = await createMatchingFile(kind, tempDir);
        harness.emit(matchingEvent(kind, tempDir));
        await harness.closeStarted;
        await Promise.resolve();
        await Promise.resolve();

        expect(tracked.isSettled()).toBe(false);
        expect(harness.closeCalls()).toBe(1);

        harness.resolveClose();
        const outcome = await tracked.result;
        expect(outcome).toEqual({ kind: 'success', value: expected });
        expect(harness.closeCalls()).toBe(1);
      } finally {
        harness.resolveClose();
      }
    });

    for (const closeMode of ['reject', 'throw'] as const) {
      it(`C03 ${kind}: close ${closeMode} rejects with the identical close error`, async () => {
        const closeError = new Error(`${kind} close ${closeMode} failed`);
        const harness = createPollingWatchHarness(
          closeMode === 'throw' ? { syncCloseError: closeError } : {},
        );
        const tracked = trackSettlement(startPollingWait(kind, tempDir, harness.factory));
        try {
          await harness.created;
          await createMatchingFile(kind, tempDir);
          harness.emit(matchingEvent(kind, tempDir));
          await harness.closeStarted;

          expect(tracked.isSettled()).toBe(false);
          if (closeMode === 'reject') harness.rejectClose(closeError);

          expect(expectFailure(await tracked.result)).toBe(closeError);
          expect(harness.closeCalls()).toBe(1);
        } finally {
          harness.resolveClose();
        }
      });
    }
  }

  for (const kind of POLLING_KINDS) {
    for (const closeMode of ['resolve', 'reject'] as const) {
      it(`C04/C05 ${kind}: timeout waits for close ${closeMode} and preserves every failure`, async () => {
        vi.useFakeTimers();
        const closeError = new Error(`${kind} timeout close failure`);
        const harness = createPollingWatchHarness();
        const tracked = trackSettlement(startPollingWait(
          kind,
          tempDir,
          harness.factory,
          FAKE_TIMEOUT_MS,
          FAKE_TIMEOUT_MS + TIMEOUT_POLL_MARGIN_MS,
        ));

        try {
          await harness.created;
          await vi.advanceTimersByTimeAsync(FAKE_TIMEOUT_MS);
          await harness.closeStarted;
          expect(tracked.isSettled()).toBe(false);
          expect(harness.closeCalls()).toBe(1);

          if (closeMode === 'resolve') harness.resolveClose();
          else harness.rejectClose(closeError);

          const rejection = expectFailure(await tracked.result);
          if (closeMode === 'resolve') {
            expect(rejection).toBeInstanceOf(Error);
            expect((rejection as Error).message).toContain(`waitFor${kind} timeout`);
            expect((rejection as Error).message).toContain(`${FAKE_TIMEOUT_MS}ms`);
          } else {
            expect(rejection).toBeInstanceOf(AggregateError);
            const errors = (rejection as AggregateError).errors;
            expect(errors).toHaveLength(2);
            expect(errors[0]).toBeInstanceOf(Error);
            expect(errors[0].message).toContain(`waitFor${kind} timeout`);
            expect(errors[1]).toBe(closeError);
          }
        } finally {
          harness.resolveClose();
          vi.clearAllTimers();
          vi.useRealTimers();
        }
      });
    }

    for (const closeMode of ['resolve', 'reject'] as const) {
      it(`C06 ${kind}: non-ENOENT read failure with close ${closeMode} retains original identity`, async () => {
        const readError = new Error(`${kind} injected read failure`);
        const closeError = new Error(`${kind} read and close failure`);
        const harness = createPollingWatchHarness();
        const tracked = trackSettlement(startPollingWait(kind, tempDir, harness.factory));

        try {
          await harness.created;
          if (kind === 'CompleteFile') vi.mocked(readFile).mockRejectedValueOnce(readError);
          else vi.mocked(readdir).mockRejectedValueOnce(readError);
          harness.emit(matchingEvent(kind, tempDir));
          await harness.closeStarted;
          expect(tracked.isSettled()).toBe(false);

          if (closeMode === 'resolve') harness.resolveClose();
          else harness.rejectClose(closeError);

          const rejection = expectFailure(await tracked.result);
          if (closeMode === 'resolve') {
            expect(rejection).toBe(readError);
          } else {
            expect(rejection).toBeInstanceOf(AggregateError);
            const errors = (rejection as AggregateError).errors;
            expect(errors).toHaveLength(2);
            expect(errors[0]).toBe(readError);
            expect(errors[1]).toBe(closeError);
          }
        } finally {
          harness.resolveClose();
        }
      });
    }

    for (const readError of ['non-Error read rejection', null] as const) {
      it(`C06 ${kind}: ${String(readError)} read rejection remains a failure, not a string result`, async () => {
        const harness = createPollingWatchHarness();
        const tracked = trackSettlement(startPollingWait(kind, tempDir, harness.factory));

        try {
          await harness.created;
          if (kind === 'CompleteFile') vi.mocked(readFile).mockRejectedValueOnce(readError);
          else vi.mocked(readdir).mockRejectedValueOnce(readError);
          harness.emit(matchingEvent(kind, tempDir));
          await harness.closeStarted;
          harness.resolveClose();

          expect(expectFailure(await tracked.result)).toBe(readError);
          expect(harness.closeCalls()).toBe(1);
        } finally {
          harness.resolveClose();
        }
      });
    }
  }

  for (const kind of POLLING_KINDS) {
    for (const readError of ['initial non-Error rejection', null] as const) {
      it(`C06 ${kind}: initial ${String(readError)} is rethrown without watcher construction`, async () => {
        if (kind === 'CompleteFile') vi.mocked(readFile).mockRejectedValueOnce(readError);
        else vi.mocked(readdir).mockRejectedValueOnce(readError);
        const factory: WatcherFactory = vi.fn(() => {
          throw new Error('initial failure must not construct a watcher');
        });
        const tracked = trackSettlement(startPollingWait(kind, tempDir, factory));

        expect(expectFailure(await tracked.result)).toBe(readError);
        expect(factory).not.toHaveBeenCalled();
      });
    }
  }

  for (const kind of POLLING_KINDS) {
    it(`C06 ${kind}: ENOENT remains non-settling and a later real match succeeds`, async () => {
      const harness = createPollingWatchHarness();
      const tracked = trackSettlement(startPollingWait(kind, tempDir, harness.factory));

      try {
        await harness.created;
        if (kind === 'CompleteFile') {
          vi.mocked(readFile).mockRejectedValueOnce({ code: 'ENOENT' });
        } else {
          vi.mocked(readdir).mockRejectedValueOnce({ code: 'ENOENT' });
        }
        harness.emit(matchingEvent(kind, tempDir));
        await Promise.resolve();
        await Promise.resolve();

        expect(tracked.isSettled()).toBe(false);
        expect(harness.closeCalls()).toBe(0);

        const expected = await createMatchingFile(kind, tempDir);
        harness.emit(matchingEvent(kind, tempDir));
        await harness.closeStarted;
        harness.resolveClose();

        expect(await tracked.result).toEqual({ kind: 'success', value: expected });
        expect(harness.closeCalls()).toBe(1);
      } finally {
        harness.resolveClose();
      }
    });

    it(`C07 ${kind}: repeated events and old poll windows do not read or close again`, async () => {
      vi.useFakeTimers();
      const harness = createPollingWatchHarness();
      const tracked = trackSettlement(startPollingWait(
        kind,
        tempDir,
        harness.factory,
        WAIT_FOR_DEFAULT_BUDGET_MS,
        NO_WATCHER_POLL_MS,
      ));

      try {
        await harness.created;
        const expected = await createMatchingFile(kind, tempDir);
        harness.emit(matchingEvent(kind, tempDir));
        await harness.closeStarted;
        const ioMock = kind === 'CompleteFile' ? vi.mocked(readFile) : vi.mocked(readdir);
        const callCountAfterWinner = ioMock.mock.calls.length;

        harness.emit(matchingEvent(kind, tempDir));
        harness.emit(matchingEvent(kind, tempDir));
        await vi.advanceTimersByTimeAsync(NO_WATCHER_POLL_MS * REPEATED_POLL_WINDOWS);

        expect(ioMock.mock.calls.length).toBe(callCountAfterWinner);
        expect(harness.closeCalls()).toBe(1);
        expect(tracked.isSettled()).toBe(false);

        harness.resolveClose();
        expect(await tracked.result).toEqual({ kind: 'success', value: expected });

        harness.emit(matchingEvent(kind, tempDir));
        await vi.advanceTimersByTimeAsync(NO_WATCHER_POLL_MS * REPEATED_POLL_WINDOWS);
        expect(ioMock.mock.calls.length).toBe(callCountAfterWinner);
        expect(harness.closeCalls()).toBe(1);
      } finally {
        harness.resolveClose();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    it(`C08 ${kind}: overlapping events and polls keep reads single-flight`, async () => {
      vi.useFakeTimers();
      const harness = createPollingWatchHarness();
      const tracked = trackSettlement(startPollingWait(kind, tempDir, harness.factory));
      const readStarted = createGate();
      const readReleased = createGate();
      let activeReads = 0;
      let maxActiveReads = 0;

      try {
        await harness.created;
        const awaitReadRelease = async () => {
          activeReads++;
          maxActiveReads = Math.max(maxActiveReads, activeReads);
          readStarted.release();
          try {
            await readReleased.promise;
          } finally {
            activeReads--;
          }
        };
        if (kind === 'CompleteFile') {
          vi.mocked(readFile).mockImplementation(async () => {
            await awaitReadRelease();
            return 'complete';
          });
        } else {
          vi.mocked(readdir).mockImplementation(async () => {
            await awaitReadRelease();
            return ['match.txt'];
          });
        }
        const ioMock = kind === 'CompleteFile' ? vi.mocked(readFile) : vi.mocked(readdir);

        harness.emit(matchingEvent(kind, tempDir));
        await readStarted.promise;
        const callCountAfterFirstRead = ioMock.mock.calls.length;
        harness.emit(matchingEvent(kind, tempDir));
        harness.emit(matchingEvent(kind, tempDir));
        await vi.advanceTimersByTimeAsync(NO_WATCHER_POLL_MS * REPEATED_POLL_WINDOWS);

        expect(maxActiveReads).toBe(1);
        expect(ioMock.mock.calls.length).toBe(callCountAfterFirstRead);
        expect(harness.closeCalls()).toBe(0);
        expect(tracked.isSettled()).toBe(false);

        readReleased.release();
        await harness.closeStarted;
        harness.resolveClose();
        expect(await tracked.result).toEqual({
          kind: 'success',
          value: kind === 'CompleteFile' ? 'complete' : 'match.txt',
        });
        expect(ioMock.mock.calls.length).toBe(callCountAfterFirstRead);
        expect(harness.closeCalls()).toBe(1);
      } finally {
        readReleased.release();
        harness.resolveClose();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    it(`C09 ${kind}: timeout drains an in-flight read and retains its late error`, async () => {
      const realSetImmediate = globalThis.setImmediate;
      vi.useFakeTimers();
      const readError = new Error(`${kind} late EIO`);
      const harness = createPollingWatchHarness();
      const tracked = trackSettlement(startPollingWait(
        kind,
        tempDir,
        harness.factory,
        FAKE_TIMEOUT_MS,
        FAKE_TIMEOUT_MS + TIMEOUT_POLL_MARGIN_MS,
      ));
      const readStarted = createGate();
      const readReleased = createGate();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);

      try {
        await harness.created;
        if (kind === 'CompleteFile') {
          vi.mocked(readFile).mockImplementation(async () => {
            readStarted.release();
            await readReleased.promise;
            throw readError;
          });
        } else {
          vi.mocked(readdir).mockImplementation(async () => {
            readStarted.release();
            await readReleased.promise;
            throw readError;
          });
        }

        harness.emit(matchingEvent(kind, tempDir));
        await readStarted.promise;
        await vi.advanceTimersByTimeAsync(FAKE_TIMEOUT_MS);
        expect(tracked.isSettled()).toBe(false);
        expect(harness.closeCalls()).toBe(0);

        readReleased.release();
        await harness.closeStarted;
        expect(tracked.isSettled()).toBe(false);
        expect(harness.closeCalls()).toBe(1);
        harness.resolveClose();

        const rejection = expectFailure(await tracked.result);
        expect(rejection).toBeInstanceOf(AggregateError);
        const errors = (rejection as AggregateError).errors;
        expect(errors).toHaveLength(2);
        expect(errors[0]).toBeInstanceOf(Error);
        expect((errors[0] as Error).message).toContain(`waitFor${kind} timeout`);
        expect(errors[1]).toBe(readError);

        await new Promise<void>((resolve) => { realSetImmediate(resolve); });
        expect(unhandled).toEqual([]);
      } finally {
        readReleased.release();
        harness.resolveClose();
        process.off('unhandledRejection', onUnhandled);
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

  }
});
