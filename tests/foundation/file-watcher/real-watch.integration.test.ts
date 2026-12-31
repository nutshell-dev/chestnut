import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWatcher,
  WatcherCallbackError,
  type WatchEvent,
  type Watcher,
} from '../../../src/foundation/file-watcher/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

// Real OS fs.watch / FSEvents delivery budget: 50x the 100ms stable window to stay flake-free under CI load.
const REAL_WATCH_EVENT_TIMEOUT_MS = 5_000;
// Per-append settle probe window after close(): 10 iterations * 50ms = 500ms.
const AFTER_CLOSE_PROBE_SETTLE_MS = 50;
// Maximum delay from observing the first append to starting the second. This keeps
// the regression inside the former 50ms native-coalescing reproduction window.
const TRAILING_APPEND_GAP_MS = 50;
// A short quiet period after ready must not manufacture an absent-path event.
const ABSENT_SILENCE_PROBE_MS = 100;
// Below chokidar's 100ms stability threshold: the second chunk must join the same stable write.
const STABLE_SEGMENT_GAP_MS = 25;

type WatcherOptions = NonNullable<Parameters<typeof createWatcher>[2]>;

async function createReadyWatcher(
  watchers: Watcher[],
  watchedPath: string,
  callback: (evt: WatchEvent) => void,
  options: Omit<WatcherOptions, 'onReady'> = {},
): Promise<Watcher> {
  let markReady!: () => void;
  const ready = new Promise<void>(resolve => { markReady = resolve; });
  const handle = createWatcher(watchedPath, callback, { ...options, onReady: markReady });
  watchers.push(handle);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('timed out waiting for watcher ready')), REAL_WATCH_EVENT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  return handle;
}

function waitForEvent(
  predicate: (evt: WatchEvent) => boolean,
  subscribe: (listener: (evt: WatchEvent) => void) => () => void,
  timeoutMs = REAL_WATCH_EVENT_TIMEOUT_MS,
): Promise<WatchEvent> {
  return new Promise((resolve, reject) => {
    let unsubscribe = (): void => {};
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`timed out waiting for watch event (${timeoutMs}ms)`));
    }, timeoutMs);
    unsubscribe = subscribe((evt) => {
      if (predicate(evt)) {
        clearTimeout(timer);
        unsubscribe();
        resolve(evt);
      }
    });
  });
}

describe('FileWatcher real OS integration (FW-OS)', () => {
  const dirs: string[] = [];
  const watchers: Watcher[] = [];

  afterEach(async () => {
    while (watchers.length > 0) {
      await watchers.pop()!.close();
    }
    while (dirs.length > 0) {
      await cleanupTempDir(dirs.pop()!);
    }
  });

  it('delivers real file changes on an existing file and stops emitting after close', async () => {
    const dir = await fs.realpath(await createTrackedTempDir('fw-real-'));
    dirs.push(dir);
    const targetFile = path.join(dir, 'watched.log');
    await fs.writeFile(targetFile, 'initial\n', 'utf8');

    const listeners = new Set<(evt: WatchEvent) => void>();
    const received: WatchEvent[] = [];
    let closed = false;
    let notifyAfterCloseEvent!: (err: Error) => void;
    const afterCloseEventP = new Promise<never>((_, reject) => {
      notifyAfterCloseEvent = reject;
    });
    let markReady!: () => void;
    const readyP = new Promise<void>((resolve) => { markReady = resolve; });

    const watcher = createWatcher(
      targetFile,
      (evt) => {
        received.push(evt);
        if (closed) notifyAfterCloseEvent(new Error('FileWatcher delivered event after close'));
        for (const fn of listeners) fn(evt);
      },
      {
        stability: 'immediate',
        persistent: false,
        onReady: () => markReady(),
      },
    );
    watchers.push(watcher);
    expect(watcher.isActive()).toBe(true);
    expect(watcher.getPath()).toBe(targetFile);

    await readyP;
    const changeP = waitForEvent(
      (evt) => evt.type === 'change' && path.resolve(evt.path) === path.resolve(targetFile),
      (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    );
    await fs.appendFile(targetFile, 'second-line\n', 'utf8');
    const changeEvt = await changeP;
    expect(changeEvt.type).toBe('change');

    await watcher.close();
    expect(watcher.isActive()).toBe(false);
    await expect(watcher.close()).resolves.toBeUndefined();

    closed = true;
    const countAfterClose = received.length;
    for (let i = 0; i < 10; i++) {
      await fs.appendFile(targetFile, `after-close-${i}\n`, 'utf8');
      await Promise.race([
        afterCloseEventP,
        new Promise<void>((resolve) => setTimeout(resolve, AFTER_CLOSE_PROBE_SETTLE_MS)),
      ]);
    }
    expect(received).toHaveLength(countAfterClose);
  });

  // @verifies FW-OS FW-EDGE
  it('delivers a trailing append after the first append was already observed', async () => {
    const dir = await fs.realpath(await createTrackedTempDir('fw-trailing-'));
    dirs.push(dir);
    const targetFile = path.join(dir, 'watched.log');
    await fs.writeFile(targetFile, '', 'utf8');
    const listeners = new Set<(evt: WatchEvent) => void>();
    const failures: Error[] = [];
    await createReadyWatcher(watchers, targetFile, evt => {
      for (const fn of listeners) fn(evt);
    }, {
      stability: 'immediate',
      persistent: false,
      onError: error => { failures.push(error); },
    });

    const firstLine = 'first\n';
    const finalLine = 'last-line-with-a-different-length\n';
    const firstSize = Buffer.byteLength(firstLine);
    const finalSize = firstSize + Buffer.byteLength(finalLine);
    const subscribe = (fn: (evt: WatchEvent) => void): (() => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    const firstEvent = waitForEvent(
      evt => evt.type === 'change' && evt.stats?.size === firstSize,
      subscribe,
    );
    const finalEvent = waitForEvent(
      evt => evt.type === 'change' && evt.stats?.size === finalSize,
      subscribe,
    );

    await fs.appendFile(targetFile, firstLine, 'utf8');
    await firstEvent;
    const firstDeliveredAt = performance.now();
    const secondWriteStarted = performance.now();
    expect(secondWriteStarted - firstDeliveredAt).toBeLessThan(TRAILING_APPEND_GAP_MS);
    await fs.appendFile(targetFile, finalLine, 'utf8');

    const trailing = await finalEvent;
    expect(trailing.stats?.size).toBe(finalSize);
    expect(await fs.readFile(targetFile, 'utf8')).toBe(firstLine + finalLine);
    expect(failures).toEqual([]);
  });

  it('keeps watching the path after atomic replacement and delivers a later append', async () => {
    const dir = await fs.realpath(await createTrackedTempDir('fw-replace-'));
    dirs.push(dir);
    const targetFile = path.join(dir, 'watched.log');
    const replacement = path.join(dir, 'replacement.tmp');
    await fs.writeFile(targetFile, '', 'utf8');
    await fs.writeFile(replacement, '', 'utf8');
    const listeners = new Set<(evt: WatchEvent) => void>();
    const failures: Error[] = [];
    await createReadyWatcher(watchers, targetFile, evt => {
      for (const fn of listeners) fn(evt);
    }, {
      stability: 'immediate',
      persistent: false,
      onError: error => { failures.push(error); },
    });
    const subscribe = (fn: (evt: WatchEvent) => void): (() => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };

    const replaced = waitForEvent(
      evt => (evt.type === 'add' || evt.type === 'change') &&
        path.resolve(evt.path) === path.resolve(targetFile) && evt.stats?.size === 0,
      subscribe,
    );
    await fs.rename(replacement, targetFile);
    await replaced;

    const appendedLine = 'after-replacement\n';
    const appended = waitForEvent(
      evt => evt.type === 'change' && path.resolve(evt.path) === path.resolve(targetFile) &&
        evt.stats?.size === Buffer.byteLength(appendedLine),
      subscribe,
    );
    await fs.appendFile(targetFile, appendedLine, 'utf8');
    await appended;

    expect(await fs.readFile(targetFile, 'utf8')).toBe(appendedLine);
    expect(failures).toEqual([]);
  });

  it('delivers first creation after ready on an initially absent path', async () => {
    const dir = await fs.realpath(await createTrackedTempDir('fw-absent-'));
    dirs.push(dir);
    const targetFile = path.join(dir, 'created-after-ready.log');
    const listeners = new Set<(evt: WatchEvent) => void>();
    const received: WatchEvent[] = [];
    const failures: Error[] = [];
    await createReadyWatcher(watchers, targetFile, evt => {
      received.push(evt);
      for (const fn of listeners) fn(evt);
    }, {
      stability: 'immediate',
      persistent: false,
      onError: error => { failures.push(error); },
    });

    await new Promise<void>(resolve => setTimeout(resolve, ABSENT_SILENCE_PROBE_MS));
    expect(received).toEqual([]);
    const added = waitForEvent(
      evt => evt.type === 'add' && path.resolve(evt.path) === path.resolve(targetFile) &&
        evt.stats?.size === Buffer.byteLength('created\n'),
      fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    );
    await fs.writeFile(targetFile, 'created\n', 'utf8');
    await added;
    expect(failures).toEqual([]);
  });

  it('delivers add event for a new file inside a watched directory in stable mode', async () => {
    const dir = await fs.realpath(await createTrackedTempDir('fw-dir-'));
    dirs.push(dir);
    const createdFile = path.join(dir, 'new-entry.txt');

    const listeners = new Set<(evt: WatchEvent) => void>();
    let markReady!: () => void;
    const readyP = new Promise<void>((resolve) => { markReady = resolve; });

    const watcher = createWatcher(
      dir,
      (evt) => {
        for (const fn of listeners) fn(evt);
      },
      {
        stability: 'stable',
        persistent: false,
        onReady: () => markReady(),
      },
    );
    watchers.push(watcher);

    await readyP;
    const addP = waitForEvent(
      (evt) => evt.type === 'add' && path.basename(evt.path) === 'new-entry.txt',
      (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    );
    await fs.writeFile(createdFile, 'hello-', 'utf8');
    await new Promise<void>(resolve => setTimeout(resolve, STABLE_SEGMENT_GAP_MS));
    await fs.appendFile(createdFile, 'stable\n', 'utf8');
    const addEvt = await addP;
    expect(addEvt.type).toBe('add');
    expect(path.basename(addEvt.path)).toBe('new-entry.txt');
    expect(addEvt.stats?.size).toBe(Buffer.byteLength('hello-stable\n'));
    expect(await fs.readFile(createdFile, 'utf8')).toBe('hello-stable\n');

    await watcher.close();
    expect(watcher.isActive()).toBe(false);
  });

  it('reports the concrete renamed directory in recursive immediate mode', async () => {
    const dir = await fs.realpath(await createTrackedTempDir('fw-recursive-'));
    dirs.push(dir);
    const openDir = path.join(dir, 'open-T');
    const stopDir = path.join(dir, 'stop-T');
    await fs.mkdir(openDir);
    const listeners = new Set<(evt: WatchEvent) => void>();
    await createReadyWatcher(watchers, dir, evt => {
      for (const fn of listeners) fn(evt);
    }, {
      recursive: true,
      stability: 'immediate',
      persistent: false,
    });

    const renamed = waitForEvent(
      evt => evt.type === 'addDir' && path.resolve(evt.path) === path.resolve(stopDir),
      fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    );
    await fs.rename(openDir, stopDir);
    expect((await renamed).path).toBe(stopDir);
  });

  it('reports task.json rather than only its parent in non-recursive immediate mode', async () => {
    const dir = await fs.realpath(await createTrackedTempDir('fw-task-file-'));
    dirs.push(dir);
    const temporary = path.join(dir, 'task.json.tmp');
    const taskFile = path.join(dir, 'task.json');
    await fs.writeFile(temporary, '{}\n', 'utf8');
    const listeners = new Set<(evt: WatchEvent) => void>();
    await createReadyWatcher(watchers, dir, evt => {
      for (const fn of listeners) fn(evt);
    }, {
      recursive: false,
      stability: 'immediate',
      persistent: false,
    });

    const added = waitForEvent(
      evt => evt.type === 'add' && path.resolve(evt.path) === path.resolve(taskFile),
      fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    );
    await fs.rename(temporary, taskFile);
    expect((await added).path).toBe(taskFile);
  });

  // @verifies FW-CONTEXT FW-ERROR FW-OS
  it('reports a real child path on callback failure and delivers a later change', async () => {
    const dir = await fs.realpath(await createTrackedTempDir('fw-callback-context-'));
    dirs.push(dir);
    const firstFile = path.join(dir, 'first.txt');
    const secondFile = path.join(dir, 'second.txt');
    const cause = new Error('real child callback failure');
    const failures: Array<{ error: Error; context: string }> = [];
    const listeners = new Set<(evt: WatchEvent) => void>();
    let failed = false;
    await createReadyWatcher(watchers, dir, evt => {
      if (!failed && evt.type === 'add' && path.resolve(evt.path) === path.resolve(firstFile)) {
        failed = true;
        throw cause;
      }
      for (const fn of listeners) fn(evt);
    }, {
      stability: 'immediate',
      persistent: false,
      onError: (error, context) => { failures.push({ error, context }); },
    });

    await fs.writeFile(firstFile, 'first\n', 'utf8');
    await expect.poll(() => failures.length).toBe(1);
    const failure = failures[0];
    expect(failure?.context).toBe('callback');
    expect(failure?.error).toBeInstanceOf(WatcherCallbackError);
    expect(failure?.error.cause).toBe(cause);
    expect((failure?.error as WatcherCallbackError).event).toEqual({
      type: 'add',
      path: firstFile,
      stability: 'immediate',
    });

    const second = waitForEvent(
      evt => evt.type === 'add' && path.resolve(evt.path) === path.resolve(secondFile),
      fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    );
    await fs.writeFile(secondFile, 'second\n', 'utf8');
    expect((await second).path).toBe(secondFile);
    expect(failures).toHaveLength(1);
  });
});
