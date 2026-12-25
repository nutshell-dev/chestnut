/** @module L1.Clock */
import type { Clock, ScheduleOptions, TimerHandle } from './types.js';
import { assertNonNegativeFiniteMs, MAX_SINGLE_TIMER_DELAY_MS } from './validation.js';

interface RawTimerHandle {
  unref?: () => void;
}

export interface SegmentedClockRuntime {
  nowMs(): number;
  monotonicMs(): number;
  setTimeout(callback: () => void, delayMs: number): RawTimerHandle;
  clearTimeout(handle: RawTimerHandle): void;
}

export function createSegmentedClock(
  runtime: SegmentedClockRuntime,
  maxSingleDelayMs: number = MAX_SINGLE_TIMER_DELAY_MS,
): Clock {
  let lastMonotonic = runtime.monotonicMs();
  return {
    nowMs(): number {
      return runtime.nowMs();
    },
    monotonicMs(): number {
      const current = runtime.monotonicMs();
      if (current > lastMonotonic) lastMonotonic = current;
      return lastMonotonic;
    },
    scheduleAfter(delayMs: number, callback: () => void, options?: ScheduleOptions): TimerHandle {
      assertNonNegativeFiniteMs(delayMs, 'delayMs');
      const keepAlive = options?.keepAlive ?? true;
      let cancelled = false;
      let remaining = delayMs;
      let currentHandle: RawTimerHandle | null = null;

      const arm = (): void => {
        if (cancelled) return;
        const slice = Math.min(remaining, maxSingleDelayMs);
        remaining -= slice;
        const handle = runtime.setTimeout(() => {
          currentHandle = null;
          if (cancelled) return;
          if (remaining > 0) {
            arm();
            return;
          }
          callback();
        }, slice);
        if (!keepAlive) handle.unref?.();
        currentHandle = handle;
      };

      arm();

      return {
        cancel(): void {
          if (cancelled) return;
          cancelled = true;
          if (currentHandle !== null) {
            const handle = currentHandle;
            currentHandle = null;
            runtime.clearTimeout(handle);
          }
        },
      };
    },
  };
}

const hostRuntime: SegmentedClockRuntime = {
  nowMs: () => Date.now(),
  monotonicMs: () => performance.now(),
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createSystemClock(): Clock {
  return createSegmentedClock(hostRuntime, MAX_SINGLE_TIMER_DELAY_MS);
}

export const systemClock: Clock = createSystemClock();
