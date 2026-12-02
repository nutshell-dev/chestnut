/**
 * Phase 2296 Step R3: per-task short mutation queue.
 *
 * Proves same-id serialization including a second external call that arrives
 * after the first action already started, different-id independence, release
 * on error, ordered three-call queuing and result propagation. The old
 * "recursive acquisition must throw" test is replaced: recursion is a call
 * structure constraint, not something this queue detects at runtime.
 */
import { describe, it, expect } from 'vitest';
import { TaskMutationQueue } from '../../../src/core/async-task-system/task-mutation-queue.js';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const TICK_YIELD_MS = 0;

async function tick(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, TICK_YIELD_MS));
}

describe('Phase 2296 Step R3: TaskMutationQueue', () => {
  it('R3-01 queues a second external same-id call that arrives after the first action entered', async () => {
    const queue = new TaskMutationQueue();
    const order: string[] = [];
    const entered = deferred();
    const release = deferred();
    let secondState: 'pending' | 'resolved' | 'rejected' = 'pending';

    const first = queue.run('task-a', async () => {
      order.push('first-start');
      entered.resolve();
      await release.promise;
      order.push('first-end');
      return 'first';
    });
    await entered.promise;

    const second = queue.run('task-a', async () => {
      order.push('second');
      return 'second';
    });
    second.then(() => { secondState = 'resolved'; }, () => { secondState = 'rejected'; });
    await tick();

    expect(order).toEqual(['first-start']);
    expect(secondState).toBe('pending');
    expect(queue.heldTaskIds).toEqual(['task-a']);

    release.resolve();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(order).toEqual(['first-start', 'first-end', 'second']);
    expect(queue.heldTaskIds).toEqual([]);
  });

  it('R3-02 releases queued eligibility after the first action throws its original error', async () => {
    const queue = new TaskMutationQueue();
    const entered = deferred();
    const release = deferred();
    const original = new Error('first failed');
    let secondRuns = 0;
    let secondState: 'pending' | 'resolved' | 'rejected' = 'pending';

    const first = queue.run('task-a', async () => {
      entered.resolve();
      await release.promise;
      throw original;
    });
    await entered.promise;
    const second = queue.run('task-a', async () => {
      secondRuns += 1;
      return 'second';
    });
    second.then(() => { secondState = 'resolved'; }, () => { secondState = 'rejected'; });
    await tick();
    expect(secondState).toBe('pending');

    release.resolve();
    await expect(first).rejects.toBe(original);
    await expect(second).resolves.toBe('second');
    expect(secondRuns).toBe(1);
    expect(queue.heldTaskIds).toEqual([]);
    await expect(queue.run('task-a', async () => 42)).resolves.toBe(42);
  });

  it('R3-03 lets another id proceed while the first id is held by its own gate', async () => {
    const queue = new TaskMutationQueue();
    const entered = deferred();
    const gate = deferred();
    const order: string[] = [];
    let aSettled = false;

    const a = queue.run('task-a', async () => {
      order.push('a-start');
      entered.resolve();
      await gate.promise;
      order.push('a-end');
      return 'a';
    });
    a.then(() => { aSettled = true; }, () => { aSettled = true; });
    await entered.promise;

    const b = queue.run('task-b', async () => {
      order.push('b');
      return 'b';
    });
    await expect(b).resolves.toBe('b');
    await tick();
    expect(aSettled).toBe(false);
    expect(order).toEqual(['a-start', 'b']);

    gate.resolve();
    await expect(a).resolves.toBe('a');
    expect(order).toEqual(['a-start', 'b', 'a-end']);
    expect(queue.heldTaskIds).toEqual([]);
  });

  it('R3-04 queues three same-id calls in registration order with at most one active action', async () => {
    const queue = new TaskMutationQueue();
    const order: string[] = [];
    const entered = [deferred(), deferred(), deferred()];
    const release = [deferred(), deferred(), deferred()];
    let active = 0;
    let maxActive = 0;

    const action = (index: number) => async (): Promise<string> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`${index}-start`);
      entered[index].resolve();
      await release[index].promise;
      order.push(`${index}-end`);
      active -= 1;
      return `value-${index}`;
    };

    const first = queue.run('task-a', action(0));
    await entered[0].promise;
    const second = queue.run('task-a', action(1));
    await tick();
    const third = queue.run('task-a', action(2));
    await tick();
    expect(order).toEqual(['0-start']);

    release[0].resolve();
    await entered[1].promise;
    expect(order).toEqual(['0-start', '0-end', '1-start']);
    release[1].resolve();
    await entered[2].promise;
    expect(order).toEqual(['0-start', '0-end', '1-start', '1-end', '2-start']);
    release[2].resolve();

    await expect(Promise.all([first, second, third])).resolves.toEqual(['value-0', 'value-1', 'value-2']);
    expect(order).toEqual(['0-start', '0-end', '1-start', '1-end', '2-start', '2-end']);
    expect(maxActive).toBe(1);
    expect(queue.heldTaskIds).toEqual([]);
    await expect(queue.run('task-a', async () => 'no-residual')).resolves.toBe('no-residual');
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
