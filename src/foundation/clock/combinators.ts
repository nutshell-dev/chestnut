/** @module L1.Clock */
import type { Clock, ScheduleOptions, SleepOptions, TimerHandle } from './types.js';
import { assertNonNegativeFiniteMs, assertPositiveFiniteMs } from './validation.js';

/**
 * Wait for a finite non-negative delay on the given clock, with optional AbortSignal cancellation.
 * - Rejects invalid delayMs synchronously (RangeError) without registering any timer.
 * - If signal is already aborted, returns a rejected Promise with signal.reason without registering any timer.
 * - On mid-flight abort, cancels the timer and removes the abort listener, rejecting with signal.reason.
 */
export function sleep(
  clock: Clock,
  delayMs: number,
  options?: SleepOptions,
): Promise<void> {
  assertNonNegativeFiniteMs(delayMs, 'delayMs');
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let handle: TimerHandle | null = null;

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      handle?.cancel();
      handle = null;
      reject(signal?.reason);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    handle = clock.scheduleAfter(
      delayMs,
      () => {
        if (settled) return;
        settled = true;
        handle = null;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      },
      options?.keepAlive !== undefined ? { keepAlive: options.keepAlive } : undefined,
    );
  });
}

/**
 * Repeatedly invoke a synchronous callback with a fixed positive interval on the given clock.
 * Schedules the next occurrence only after the current callback completes, preventing overlap
 * and honoring cancellation triggered inside or outside the callback. Callback exceptions are
 * never swallowed.
 */
export function scheduleInterval(
  clock: Clock,
  intervalMs: number,
  callback: () => void,
  options?: ScheduleOptions,
): TimerHandle {
  assertPositiveFiniteMs(intervalMs, 'intervalMs');
  let cancelled = false;
  let currentHandle: TimerHandle | null = null;

  const arm = (): void => {
    if (cancelled) return;
    currentHandle = clock.scheduleAfter(
      intervalMs,
      () => {
        currentHandle = null;
        if (cancelled) return;
        try {
          callback();
        } finally {
          if (!cancelled) arm();
        }
      },
      options,
    );
  };

  arm();

  return {
    cancel(): void {
      if (cancelled) return;
      cancelled = true;
      currentHandle?.cancel();
      currentHandle = null;
    },
  };
}
