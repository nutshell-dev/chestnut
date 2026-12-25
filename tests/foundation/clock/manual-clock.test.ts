import { describe, expect, it } from 'vitest';
import { scheduleInterval, sleep } from '../../../src/foundation/clock/index.js';
import { createManualClock } from '../../helpers/manual-clock.js';
import { runClockContractSuite } from './contract.suite.js';

runClockContractSuite('ManualClock', () => {
  const clock = createManualClock();
  return { clock, advance: (ms: number) => clock.advanceBy(ms) };
});

describe('ManualClock deterministic controls', () => {
  it('keeps monotonic time and relative timers independent of wall-clock jumps', () => {
    const clock = createManualClock({ wallMs: 1_000, monotonicMs: 20 });
    let fired = 0;
    clock.scheduleAfter(10, () => fired++);
    clock.setWallTime(50_000);
    expect(clock.nowMs()).toBe(50_000);
    expect(clock.monotonicMs()).toBe(20);
    clock.advanceBy(9);
    expect(fired).toBe(0);
    clock.setWallTime(-5_000);
    clock.advanceBy(1);
    expect(fired).toBe(1);
    expect(clock.monotonicMs()).toBe(30);
    expect(clock.nowMs()).toBe(-4_999);
  });

  it('runs same-time timers in FIFO order including nested scheduling', () => {
    const clock = createManualClock();
    const order: string[] = [];
    clock.scheduleAfter(10, () => {
      order.push('first');
      clock.scheduleAfter(0, () => order.push('nested'));
    });
    clock.scheduleAfter(10, () => order.push('second'));
    clock.advanceBy(10);
    expect(order).toEqual(['first', 'second', 'nested']);
    expect(clock.pendingCount()).toBe(0);
  });

  it('registers no timer for pre-aborted sleep and cleans up mid-flight abort', async () => {
    const clock = createManualClock();
    const preAborted = new AbortController();
    const preReason = { kind: 'pre' };
    preAborted.abort(preReason);
    await expect(sleep(clock, 10, { signal: preAborted.signal })).rejects.toBe(preReason);
    expect(clock.pendingCount()).toBe(0);

    const controller = new AbortController();
    const reason = { kind: 'mid' };
    const waiting = sleep(clock, 10, { signal: controller.signal });
    expect(clock.pendingCount()).toBe(1);
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(clock.pendingCount()).toBe(0);
  });

  it('propagates interval callback exceptions', () => {
    const clock = createManualClock();
    const error = new Error('interval failed');
    const handle = scheduleInterval(clock, 10, () => {
      throw error;
    });
    expect(() => clock.advanceBy(10)).toThrow(error);
    handle.cancel();
  });

  it('tracks active keep-alive timers', () => {
    const clock = createManualClock();
    const background = clock.scheduleAfter(10, () => undefined, { keepAlive: false });
    const foreground = clock.scheduleAfter(10, () => undefined);
    expect(clock.pendingCount()).toBe(2);
    expect(clock.pendingKeepAliveCount()).toBe(1);
    background.cancel();
    expect(clock.pendingCount()).toBe(1);
    expect(clock.pendingKeepAliveCount()).toBe(1);
    foreground.cancel();
    expect(clock.pendingKeepAliveCount()).toBe(0);
  });
});
