import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWatcher,
  type WatchEvent,
  type Watcher,
} from '../../../src/foundation/file-watcher/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

// Real OS fs.watch / FSEvents delivery budget: 50x the 100ms stable window to stay flake-free under CI load.
const REAL_WATCH_EVENT_TIMEOUT_MS = 5_000;
// Immediate-mode fallback poll cadence used when verifying real file append delivery.
const REAL_WATCH_FALLBACK_POLL_MS = 50;
// Per-append settle probe window after close(): 10 iterations * 50ms = 500ms >= 10x fallback poll cadence.
const AFTER_CLOSE_PROBE_SETTLE_MS = 50;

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
        fallbackPollMs: REAL_WATCH_FALLBACK_POLL_MS,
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
    await fs.writeFile(createdFile, 'hello-stable\n', 'utf8');
    const addEvt = await addP;
    expect(addEvt.type).toBe('add');
    expect(path.basename(addEvt.path)).toBe('new-entry.txt');

    await watcher.close();
    expect(watcher.isActive()).toBe(false);
  });
});
