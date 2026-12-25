import type { Clock, ScheduleOptions, TimerHandle } from '../../src/foundation/clock/types.js';
import { assertNonNegativeFiniteMs } from '../../src/foundation/clock/validation.js';

interface ManualClockInitial {
  readonly wallMs?: number;
  readonly monotonicMs?: number;
}

interface ManualTimer {
  readonly dueMonotonicMs: number;
  readonly seq: number;
  readonly callback: () => void;
  readonly keepAlive: boolean;
}

/** Deterministic Clock implementation for tests. */
export class ManualClock implements Clock {
  private wall: number;
  private monotonic: number;
  private nextSeq = 0;
  private readonly timers = new Map<number, ManualTimer>();

  public constructor(initial: ManualClockInitial = {}) {
    this.wall = initial.wallMs ?? 1_700_000_000_000;
    this.monotonic = initial.monotonicMs ?? 0;
  }

  public nowMs(): number {
    return this.wall;
  }

  public monotonicMs(): number {
    return this.monotonic;
  }

  public scheduleAfter(
    delayMs: number,
    callback: () => void,
    options?: ScheduleOptions,
  ): TimerHandle {
    assertNonNegativeFiniteMs(delayMs, 'delayMs');
    const seq = this.nextSeq++;
    this.timers.set(seq, {
      dueMonotonicMs: this.monotonic + delayMs,
      seq,
      callback,
      keepAlive: options?.keepAlive ?? true,
    });

    let active = true;
    return {
      cancel: (): void => {
        if (!active) return;
        active = false;
        this.timers.delete(seq);
      },
    };
  }

  public advanceBy(deltaMs: number): void {
    assertNonNegativeFiniteMs(deltaMs, 'deltaMs');
    const target = this.monotonic + deltaMs;

    while (true) {
      const next = this.nextTimerDueAtOrBefore(target);
      if (!next) break;
      this.advanceTo(next.dueMonotonicMs);
      this.timers.delete(next.seq);
      next.callback();
    }

    this.advanceTo(target);
  }

  public setWallTime(epochMs: number): void {
    if (!Number.isFinite(epochMs)) {
      throw new RangeError(`epochMs must be a finite number, got ${String(epochMs)}`);
    }
    this.wall = epochMs;
  }

  public pendingCount(): number {
    return this.timers.size;
  }

  public pendingKeepAliveCount(): number {
    let count = 0;
    for (const timer of this.timers.values()) {
      if (timer.keepAlive) count++;
    }
    return count;
  }

  private nextTimerDueAtOrBefore(target: number): ManualTimer | undefined {
    let next: ManualTimer | undefined;
    for (const timer of this.timers.values()) {
      if (timer.dueMonotonicMs > target) continue;
      if (
        !next ||
        timer.dueMonotonicMs < next.dueMonotonicMs ||
        (timer.dueMonotonicMs === next.dueMonotonicMs && timer.seq < next.seq)
      ) {
        next = timer;
      }
    }
    return next;
  }

  private advanceTo(target: number): void {
    this.wall += target - this.monotonic;
    this.monotonic = target;
  }
}

export function createManualClock(initial: ManualClockInitial = {}): ManualClock {
  return new ManualClock(initial);
}
