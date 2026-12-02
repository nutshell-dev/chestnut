/**
 * Phase 2296 Step C: per-task short mutation queue.
 *
 * Proves same-id serialization, different-id independence, release on error,
 * recursive-acquisition rejection and result propagation.
 */
import { describe, it, expect } from 'vitest';
import { TaskMutationQueue } from '../../../src/core/async-task-system/task-mutation-queue.js';

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const TICK_YIELD_MS = 0;

async function tick(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, TICK_YIELD_MS));
}

describe('Phase 2296 Step C: TaskMutationQueue', () => {
  it('serializes the same task in acquisition order', async () => {
    const queue = new TaskMutationQueue();
    const order: string[] = [];
    const gate = deferred();
    const first = queue.run('task-a', async () => {
      order.push('first-start');
      await gate.promise;
      order.push('first-end');
    });
    const second = queue.run('task-a', async () => {
      order.push('second');
    });
    await tick();
    expect(order).toEqual(['first-start']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-start', 'first-end', 'second']);
  });

  it('lets different tasks proceed independently', async () => {
    const queue = new TaskMutationQueue();
    const gate = deferred();
    const order: string[] = [];
    const blocked = queue.run('task-a', async () => {
      order.push('a-start');
      await gate.promise;
      order.push('a-end');
    });
    const independent = queue.run('task-b', async () => {
      order.push('b');
    });
    await independent;
    expect(order).toEqual(['a-start', 'b']);
    gate.resolve();
    await blocked;
    expect(order).toEqual(['a-start', 'b', 'a-end']);
  });

  it('releases the task after a rejected action', async () => {
    const queue = new TaskMutationQueue();
    await expect(queue.run('task-a', async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(queue.isHeld('task-a')).toBe(false);
    await expect(queue.run('task-a', async () => 42)).resolves.toBe(42);
  });

  it('rejects recursive acquisition for the same id instead of deadlocking', async () => {
    const queue = new TaskMutationQueue();
    await expect(queue.run('task-a', () => queue.run('task-a', async () => undefined)))
      .rejects.toThrow(/recursive acquisition/);
    expect(queue.isHeld('task-a')).toBe(false);
  });

  it('propagates the action result and exposes only currently held ids', async () => {
    const queue = new TaskMutationQueue();
    const gate = deferred();
    const running = queue.run('task-a', async () => {
      expect(queue.heldTaskIds).toContain('task-a');
      await gate.promise;
      return 'value';
    });
    await tick();
    expect(queue.heldTaskIds).toEqual(['task-a']);
    gate.resolve();
    await expect(running).resolves.toBe('value');
    expect(queue.heldTaskIds).toEqual([]);
  });

  it('keeps many tasks independent under contention', async () => {
    const queue = new TaskMutationQueue();
    const seen: string[] = [];
    await Promise.all(Array.from({ length: 20 }, (_, i) => queue.run(`task-${i}`, async () => {
      seen.push(`start-${i}`);
      await tick();
      seen.push(`end-${i}`);
    })));
    for (let i = 0; i < 20; i++) {
      expect(seen.indexOf(`start-${i}`)).toBeLessThan(seen.indexOf(`end-${i}`));
    }
    expect(queue.heldTaskIds).toEqual([]);
  });
});
