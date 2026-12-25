/** @module L1.Clock */

export interface TimerHandle {
  /** Idempotently cancel this scheduled timer and release its underlying handle. */
  cancel(): void;
}

export interface ScheduleOptions {
  /**
   * Whether the active timer keeps the host process alive until it fires or is cancelled.
   * Defaults to true. Set to false for background housekeeping timers.
   */
  readonly keepAlive?: boolean;
}

export interface SleepOptions extends ScheduleOptions {
  readonly signal?: AbortSignal;
}

/**
 * Minimal orthogonal L1 clock contract: wall time, monotonic time, and one-shot relative delay.
 * Higher-level combinators (sleep, scheduleInterval) compose on top of this interface so
 * real host clocks and deterministic test clocks share identical cancellation and interval behavior.
 */
export interface Clock {
  /** Current wall-clock epoch time in milliseconds (may jump on system clock adjustments). */
  nowMs(): number;
  /** Monotonic elapsed time in milliseconds (never decreases). */
  monotonicMs(): number;
  /** Schedule a one-shot callback after a finite non-negative delay in milliseconds. */
  scheduleAfter(delayMs: number, callback: () => void, options?: ScheduleOptions): TimerHandle;
}
