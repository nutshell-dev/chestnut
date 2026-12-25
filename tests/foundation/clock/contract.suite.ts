import { describe, expect, it, vi } from 'vitest';
import { scheduleInterval, sleep } from '../../../src/foundation/clock/index.js';
import type { Clock, TimerHandle } from '../../../src/foundation/clock/index.js';

interface ClockContractContext {
  readonly clock: Clock;
  readonly advance?: (ms: number) => void;
}

export function runClockContractSuite(
  name: string,
  setup: () => ClockContractContext,
): void {
  const advance = async (context: ClockContractContext, ms: number): Promise<void> => {
    if (context.advance) {
      context.advance(ms);
      await Promise.resolve();
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, ms + 15));
  };

  describe(`${name} Clock contract`, () => {
    it('provides wall time and a non-decreasing monotonic time source', () => {
      const { clock } = setup();
      expect(Number.isFinite(clock.nowMs())).toBe(true);
      expect(clock.nowMs()).toBeGreaterThan(0);
      const first = clock.monotonicMs();
      expect(Number.isFinite(first)).toBe(true);
      expect(clock.monotonicMs()).toBeGreaterThanOrEqual(first);
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1])(
      'rejects invalid one-shot and sleep delays synchronously: %s',
      (delayMs) => {
        const { clock } = setup();
        expect(() => clock.scheduleAfter(delayMs, () => undefined)).toThrow(RangeError);
        expect(() => sleep(clock, delayMs)).toThrow(RangeError);
      },
    );

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0])(
      'rejects invalid interval delays synchronously: %s',
      (intervalMs) => {
        const { clock } = setup();
        expect(() => scheduleInterval(clock, intervalMs, () => undefined)).toThrow(RangeError);
      },
    );

    it('fires a zero-delay one-shot once and allows cancellation after firing', async () => {
      const context = setup();
      let calls = 0;
      const handle = context.clock.scheduleAfter(0, () => calls++);
      await advance(context, 0);
      expect(calls).toBe(1);
      expect(() => {
        handle.cancel();
        handle.cancel();
      }).not.toThrow();
      await advance(context, 5);
      expect(calls).toBe(1);
    });

    it('cancels a pending one-shot idempotently', async () => {
      const context = setup();
      let calls = 0;
      const handle = context.clock.scheduleAfter(5, () => calls++);
      handle.cancel();
      handle.cancel();
      await advance(context, 5);
      expect(calls).toBe(0);
    });

    it('accepts keepAlive false for both firing and cancellation', async () => {
      const context = setup();
      let fired = 0;
      let cancelled = 0;
      context.clock.scheduleAfter(0, () => fired++, { keepAlive: false });
      const handle = context.clock.scheduleAfter(5, () => cancelled++, { keepAlive: false });
      handle.cancel();
      await advance(context, 5);
      expect(fired).toBe(1);
      expect(cancelled).toBe(0);
    });

    it('resolves sleep when the delay expires', async () => {
      const context = setup();
      const waiting = sleep(context.clock, 5);
      await advance(context, 5);
      await expect(waiting).resolves.toBeUndefined();
    });

    it('rejects pre-aborted sleep with the exact reason', async () => {
      const { clock } = setup();
      const controller = new AbortController();
      const reason = { sentinel: 'pre-aborted' };
      controller.abort(reason);
      await expect(sleep(clock, 5, { signal: controller.signal })).rejects.toBe(reason);
    });

    it('cancels an in-flight sleep with the exact abort reason', async () => {
      const context = setup();
      const controller = new AbortController();
      const reason = { sentinel: 'mid-flight' };
      const waiting = sleep(context.clock, 5, { signal: controller.signal });
      controller.abort(reason);
      await expect(waiting).rejects.toBe(reason);
      await advance(context, 5);
    });

    it('repeats interval callbacks until externally cancelled', async () => {
      const context = setup();
      let calls = 0;
      const handle = scheduleInterval(context.clock, 10, () => calls++);
      if (context.advance) {
        context.advance(35);
        expect(calls).toBe(3);
      } else {
        await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
      }
      handle.cancel();
      handle.cancel();
      const stoppedAt = calls;
      await advance(context, 35);
      expect(calls).toBe(stoppedAt);
    });

    it('honors interval cancellation from inside the callback', async () => {
      const context = setup();
      let calls = 0;
      let handle: TimerHandle | undefined;
      handle = scheduleInterval(context.clock, 10, () => {
        calls++;
        handle?.cancel();
      });
      if (!context.advance) {
        await vi.waitFor(() => expect(calls).toBe(1));
      }
      await advance(context, 35);
      expect(calls).toBe(1);
    });
  });
}
