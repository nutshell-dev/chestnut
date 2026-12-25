import { describe, expect, it, vi } from 'vitest';
import { createSystemClock, sleep, systemClock } from '../../../src/foundation/clock/index.js';
import {
  createSegmentedClock,
  type SegmentedClockRuntime,
} from '../../../src/foundation/clock/system-clock.js';
import { runClockContractSuite } from './contract.suite.js';

runClockContractSuite('systemClock', () => ({ clock: systemClock }));

describe('createSegmentedClock', () => {
  function fakeRuntime(initialMonotonic = 0): {
    runtime: SegmentedClockRuntime;
    timers: Array<{ callback: () => void; delayMs: number; handle: { unref: ReturnType<typeof vi.fn> } }>;
    clearTimeout: ReturnType<typeof vi.fn>;
    setMonotonic: (value: number) => void;
  } {
    let monotonic = initialMonotonic;
    const timers: Array<{
      callback: () => void;
      delayMs: number;
      handle: { unref: ReturnType<typeof vi.fn> };
    }> = [];
    const clearTimeout = vi.fn();
    const runtime: SegmentedClockRuntime = {
      nowMs: () => 1_700_000_000_000,
      monotonicMs: () => monotonic,
      setTimeout: (callback, delayMs) => {
        const handle = { unref: vi.fn() };
        timers.push({ callback, delayMs, handle });
        return handle;
      },
      clearTimeout,
    };
    return {
      runtime,
      timers,
      clearTimeout,
      setMonotonic: (value: number) => {
        monotonic = value;
      },
    };
  }

  it('transparently splits long delays into exact consecutive segments', () => {
    const { runtime, timers } = fakeRuntime();
    const clock = createSegmentedClock(runtime, 10);
    const callback = vi.fn();
    clock.scheduleAfter(25, callback, { keepAlive: false });

    expect(timers.map((timer) => timer.delayMs)).toEqual([10]);
    timers[0].callback();
    expect(callback).not.toHaveBeenCalled();
    expect(timers.map((timer) => timer.delayMs)).toEqual([10, 10]);
    timers[1].callback();
    expect(callback).not.toHaveBeenCalled();
    expect(timers.map((timer) => timer.delayMs)).toEqual([10, 10, 5]);
    timers[2].callback();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(timers.every((timer) => timer.handle.unref.mock.calls.length === 1)).toBe(true);
  });

  it('cancels the current segment without renewing or firing', () => {
    const { runtime, timers, clearTimeout } = fakeRuntime();
    const clock = createSegmentedClock(runtime, 10);
    const callback = vi.fn();
    const handle = clock.scheduleAfter(25, callback);
    timers[0].callback();
    handle.cancel();
    handle.cancel();

    expect(clearTimeout).toHaveBeenCalledTimes(1);
    expect(clearTimeout).toHaveBeenCalledWith(timers[1].handle);
    timers[1].callback();
    expect(timers).toHaveLength(2);
    expect(callback).not.toHaveBeenCalled();
  });

  it('never exposes a monotonic reading lower than a previous reading', () => {
    const { runtime, setMonotonic } = fakeRuntime(10);
    const clock = createSegmentedClock(runtime);
    setMonotonic(5);
    expect(clock.monotonicMs()).toBe(10);
    setMonotonic(8);
    expect(clock.monotonicMs()).toBe(10);
    setMonotonic(12);
    expect(clock.monotonicMs()).toBe(12);
  });
});

describe('sleep abort listener cleanup', () => {
  it('does not schedule for a pre-aborted signal', async () => {
    const clock = createSystemClock();
    const schedule = vi.spyOn(clock, 'scheduleAfter');
    const controller = new AbortController();
    const reason = { sentinel: 'pre' };
    controller.abort(reason);
    await expect(sleep(clock, 0, { signal: controller.signal })).rejects.toBe(reason);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('removes the abort listener after normal completion', async () => {
    const clock = createSystemClock();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await sleep(clock, 0, { signal: controller.signal });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0][0]).toBe('abort');
  });

  it('uses a once-only abort listener for mid-flight cancellation', async () => {
    const clock = createSystemClock();
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const reason = { sentinel: 'mid' };
    const waiting = sleep(clock, 60_000, { signal: controller.signal });
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][0]).toBe('abort');
    expect(add.mock.calls[0][2]).toEqual({ once: true });
  });
});
