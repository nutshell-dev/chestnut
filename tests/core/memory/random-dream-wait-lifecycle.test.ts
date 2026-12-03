import { fixtureCompletionGate } from './completion-gate-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForTaskResult } from '../../../src/core/memory/random-dream.js';
import { MEMORY_AUDIT_EVENTS } from '../../../src/core/memory/audit-events.js';
import { makeMockAudit } from '../../helpers/audit.js';

function trackAbortListeners(signal: AbortSignal) {
  let active = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'abort') active++;
    add(type, listener, options);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    if (type === 'abort') active--;
    remove(type, listener, options);
  }) as typeof signal.removeEventListener;
  return () => active;
}

describe('waitForTaskResult resource lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('wakes on abort without a full pulse and releases its timer/listener', async () => {
    const controller = new AbortController();
    const activeListeners = trackAbortListeners(controller.signal);
    const motionFs = { existsSync: vi.fn(() => false), readSync: vi.fn() };
    const timerBaseline = vi.getTimerCount();

    const waiting = waitForTaskResult(
      fixtureCompletionGate(motionFs as never), 'task-1', 10_000, 30_000, makeMockAudit(), false, controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(activeListeners()).toBe(1);
    expect(vi.getTimerCount()).toBe(timerBaseline + 1);

    controller.abort(new Error('stop waiting'));
    const outcome = await waiting;

    expect(outcome.kind).toBe('cancelled');
    expect(activeListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(timerBaseline);
  });

  it('keeps listener/timer counts bounded over multiple polls and cleans up on completion', async () => {
    const controller = new AbortController();
    const activeListeners = trackAbortListeners(controller.signal);
    let checks = 0;
    const motionFs = {
      existsSync: vi.fn(() => ++checks > 2),
      readSync: vi.fn(() => 'completed bytes'),
    };
    const timerBaseline = vi.getTimerCount();

    const waiting = waitForTaskResult(
      fixtureCompletionGate(motionFs as never), 'task-1', 1000, 10, makeMockAudit(), false, controller.signal,
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(activeListeners()).toBe(1);
    expect(vi.getTimerCount()).toBe(timerBaseline + 1);
    await vi.advanceTimersByTimeAsync(10);

    await expect(waiting).resolves.toEqual({ kind: 'completed', content: 'completed bytes' });
    expect(activeListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(timerBaseline);
  });

  it('uses the remaining deadline instead of overshooting by a full pulse', async () => {
    const controller = new AbortController();
    const activeListeners = trackAbortListeners(controller.signal);
    const motionFs = { existsSync: vi.fn(() => false), readSync: vi.fn() };
    const timerBaseline = vi.getTimerCount();
    let settled = false;

    const waiting = waitForTaskResult(
      fixtureCompletionGate(motionFs as never), 'task-1', 25, 100, makeMockAudit(), false, controller.signal,
    );
    void waiting.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(24);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(waiting).resolves.toMatchObject({ kind: 'timed_out' });
    expect(activeListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(timerBaseline);
  });

  it('cleans up the last pulse before a read failure escapes', async () => {
    const controller = new AbortController();
    const activeListeners = trackAbortListeners(controller.signal);
    const error = new Error('read failed');
    let checks = 0;
    const motionFs = {
      existsSync: vi.fn(() => ++checks > 1),
      readSync: vi.fn(() => { throw error; }),
    };
    const timerBaseline = vi.getTimerCount();

    const waiting = waitForTaskResult(
      fixtureCompletionGate(motionFs as never), 'task-1', 1000, 10, makeMockAudit(), false, controller.signal,
    );
    const rejection = expect(waiting).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(10);

    await rejection;
    expect(activeListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(timerBaseline);
  });

  it('cleans up an aborted pulse when the cancellation audit itself throws', async () => {
    const controller = new AbortController();
    const activeListeners = trackAbortListeners(controller.signal);
    const error = new Error('audit failed');
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation(event => {
      if (event === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_WARNING) throw error;
    });
    const motionFs = { existsSync: vi.fn(() => false), readSync: vi.fn() };
    const timerBaseline = vi.getTimerCount();

    const waiting = waitForTaskResult(
      fixtureCompletionGate(motionFs as never), 'task-1', 1000, 100, audit, false, controller.signal,
    );
    controller.abort(new Error('stop'));

    await expect(waiting).rejects.toBe(error);
    expect(activeListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(timerBaseline);
  });

  it('does not allocate resources at the pre-aborted registration boundary', async () => {
    const controller = new AbortController();
    controller.abort();
    const activeListeners = trackAbortListeners(controller.signal);
    const timerBaseline = vi.getTimerCount();

    const outcome = await waitForTaskResult(
      fixtureCompletionGate({ existsSync: vi.fn(() => false) } as never),
      'task-1', 1000, 100, makeMockAudit(), false, controller.signal,
    );

    expect(outcome.kind).toBe('cancelled');
    expect(activeListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(timerBaseline);
  });
});
