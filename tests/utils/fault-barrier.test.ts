import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem, type FileSystem } from '../../src/foundation/fs/index.js';
import { cleanupTempDir, createTrackedTempDir } from './temp.js';
import { createTestBarrier, wrapFileSystemFaults } from './fault-barrier.js';

let root: string;
let base: FileSystem;

beforeEach(async () => {
  root = await createTrackedTempDir('fault-barrier-');
  base = new NodeFileSystem({ baseDir: root });
  await base.writeAtomic('file.txt', 'real-content');
});

afterEach(async () => {
  vi.useRealTimers();
  await cleanupTempDir(root);
});

describe('wrapFileSystemFaults', () => {
  it('passes unmatched calls through to the real FileSystem', async () => {
    const wrapped = wrapFileSystemFaults(base, [{
      id: 'other-file-only',
      method: 'read',
      match: args => args[0] === 'other.txt',
      error: new Error('must not fire'),
    }]);

    await expect(wrapped.fs.read('file.txt')).resolves.toBe('real-content');
    expect(wrapped.hits('other-file-only')).toBe(0);
  });

  it('throws the injected error on a match and records the hit', async () => {
    const injected = new Error('injected read failure');
    const wrapped = wrapFileSystemFaults(base, [{
      id: 'read-file',
      method: 'read',
      match: args => args[0] === 'file.txt',
      error: injected,
    }]);

    await expect((async () => wrapped.fs.read('file.txt'))()).rejects.toBe(injected);
    expect(wrapped.hits('read-file')).toBe(1);
    wrapped.assertAllTriggered();
    await expect(wrapped.fs.read('file.txt')).resolves.toBe('real-content');
  });

  it('fails closed when a prearmed rule never matches', () => {
    const wrapped = wrapFileSystemFaults(base, [{
      id: 'never-matched-rule',
      method: 'delete',
      match: () => false,
      error: new Error('unused'),
    }]);

    expect(() => wrapped.assertAllTriggered()).toThrow(/never-matched-rule/);
  });

  it('supports asynchronous pre-call barriers without changing the result', async () => {
    const barrier = createTestBarrier();
    const wrapped = wrapFileSystemFaults(base, [{
      id: 'before-read',
      method: 'read',
      before: async () => {
        barrier.arrive();
        await barrier.waitUntilReached();
        barrier.release();
      },
    }]);

    await expect(wrapped.fs.read('file.txt')).resolves.toBe('real-content');
    wrapped.assertAllTriggered();
    expect(barrier.reached()).toBe(true);
  });
});

describe('createTestBarrier', () => {
  it('releases only after both parties arrive', async () => {
    const barrier = createTestBarrier(2);
    barrier.arrive();
    const waiting = barrier.waitUntilReached();
    expect(barrier.reached()).toBe(false);
    expect(() => barrier.release()).toThrow(/1\/2/);

    barrier.arrive();
    await waiting;
    expect(barrier.arrivals()).toBe(2);
    expect(barrier.reached()).toBe(true);
    expect(() => barrier.release()).not.toThrow();
    barrier.assertReached();
  });

  it('times out with arrival evidence and clears its timer', async () => {
    vi.useFakeTimers();
    const barrier = createTestBarrier(2, 100);
    barrier.arrive();
    const waiting = barrier.waitUntilReached();
    const assertion = expect(waiting).rejects.toThrow(/1\/2 arrived/);

    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });
});
