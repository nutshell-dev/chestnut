import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import { CronRunner, parseSchedule, type CronJob } from '../../../src/foundation/cron/index.js';

/**
 * Phase 2313 Step B: daily today-admission and local-calendar period.
 *
 * Every clock value is supplied through vi.setSystemTime with a local Date
 * constructor; the process TZ selects the calendar interpretation. No wall
 * clock is read and no timer sleep is used.
 */

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Flush the already-resolved handler promise through settleWork before the next tick. */
async function settleMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function tickAt(runner: CronRunner, when: Date): Promise<void> {
  vi.setSystemTime(when);
  runner.tick();
  await settleMicrotasks();
}

function dailyJob(name: string, time: string, handler: CronJob['handler']): CronJob {
  const schedule = parseSchedule(`daily:${time}`);
  if (schedule === null) throw new Error(`test setup: daily:${time} must parse`);
  return { name, enabled: true, schedule, handler };
}

function makeSink() {
  return { write: vi.fn() };
}

/** Stop the runner in every test path, including assertion failures, before timers reset. */
async function stopRunner(runner: CronRunner | undefined): Promise<void> {
  if (!runner) return;
  await runner.requestStop().completion;
}

describe('CronRunner daily admission (local calendar)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 11, 6, 5, 0, 0) });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('D01: every tick before the local target performs zero handler calls', async () => {
    const handler = vi.fn(async () => {});
    const sink = makeSink();
    const runner = new CronRunner([dailyJob('daily-d01', '06:00', handler)], sink);
    try {
      await tickAt(runner, new Date(2026, 11, 6, 5, 0, 0));
      await tickAt(runner, new Date(2026, 11, 6, 5, 1, 0));
      await tickAt(runner, new Date(2026, 11, 6, 5, 59, 59));
      expect(handler).toHaveBeenCalledTimes(0);
    } finally {
      await stopRunner(runner);
    }
  });

  it('D02: reaches target once and does not repeat later the same local day (UTC day boundary included)', async () => {
    const handler = vi.fn(async () => {});
    const sink = makeSink();
    const runner = new CronRunner([dailyJob('daily-d02', '06:00', handler)], sink);
    try {
      await tickAt(runner, new Date(2026, 11, 6, 5, 0, 0));
      await tickAt(runner, new Date(2026, 11, 6, 5, 1, 0));
      await tickAt(runner, new Date(2026, 11, 6, 5, 59, 59));
      expect(handler).toHaveBeenCalledTimes(0);
      await tickAt(runner, new Date(2026, 11, 6, 6, 0, 0));
      expect(handler).toHaveBeenCalledTimes(1);
      await tickAt(runner, new Date(2026, 11, 6, 6, 0, 1));
      await tickAt(runner, new Date(2026, 11, 6, 6, 10, 0));
      await tickAt(runner, new Date(2026, 11, 6, 8, 0, 0));
      await tickAt(runner, new Date(2026, 11, 6, 23, 59, 0));
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await stopRunner(runner);
    }
  });

  it('D03: previous-day completion does not admit the next day before its target', async () => {
    const handler = vi.fn(async () => {});
    const sink = makeSink();
    const runner = new CronRunner([dailyJob('daily-d03', '06:00', handler)], sink);
    try {
      await tickAt(runner, new Date(2026, 11, 5, 10, 0, 0));
      expect(handler).toHaveBeenCalledTimes(1);
      await tickAt(runner, new Date(2026, 11, 6, 0, 0, 0));
      expect(handler).toHaveBeenCalledTimes(1);
      await tickAt(runner, new Date(2026, 11, 6, 5, 0, 0));
      expect(handler).toHaveBeenCalledTimes(1);
      await tickAt(runner, new Date(2026, 11, 6, 5, 59, 59));
      expect(handler).toHaveBeenCalledTimes(1);
      await tickAt(runner, new Date(2026, 11, 6, 6, 0, 0));
      expect(handler).toHaveBeenCalledTimes(2);
      await tickAt(runner, new Date(2026, 11, 6, 8, 0, 0));
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      await stopRunner(runner);
    }
  });

  it('D04: late first tick runs once and a fresh runner keeps the documented restart semantics', async () => {
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    const sink = makeSink();
    const firstRunner = new CronRunner([dailyJob('daily-d04', '06:00', first)], sink);
    let secondRunner: CronRunner | undefined;
    try {
      await tickAt(firstRunner, new Date(2026, 11, 6, 10, 0, 0));
      expect(first).toHaveBeenCalledTimes(1);

      secondRunner = new CronRunner([dailyJob('daily-d04', '06:00', second)], sink);
      await tickAt(secondRunner, new Date(2026, 11, 6, 10, 0, 30));
      expect(second).toHaveBeenCalledTimes(1);
    } finally {
      await stopRunner(secondRunner);
      await stopRunner(firstRunner);
    }
  });

  it('D05: month boundary admits the next local day exactly once', async () => {
    const handler = vi.fn(async () => {});
    const sink = makeSink();
    const runner = new CronRunner([dailyJob('daily-d05', '00:00', handler)], sink);
    try {
      await tickAt(runner, new Date(2026, 0, 31, 23, 59, 0));
      expect(handler).toHaveBeenCalledTimes(1);
      await tickAt(runner, new Date(2026, 1, 1, 0, 0, 0));
      expect(handler).toHaveBeenCalledTimes(2);
      await tickAt(runner, new Date(2026, 1, 1, 0, 1, 0));
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      await stopRunner(runner);
    }
  });

  it('D06: a late-night target does not admit the following local day before its target', async () => {
    const handler = vi.fn(async () => {});
    const sink = makeSink();
    const runner = new CronRunner([dailyJob('daily-d06', '23:59', handler)], sink);
    try {
      await tickAt(runner, new Date(2026, 11, 6, 23, 58, 59));
      expect(handler).toHaveBeenCalledTimes(0);
      await tickAt(runner, new Date(2026, 11, 6, 23, 59, 0));
      expect(handler).toHaveBeenCalledTimes(1);
      await tickAt(runner, new Date(2026, 11, 7, 0, 0, 0));
      expect(handler).toHaveBeenCalledTimes(1);
      await tickAt(runner, new Date(2026, 11, 7, 23, 59, 0));
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      await stopRunner(runner);
    }
  });

  it('D07: a still-running handler blocks the next target and releases the day after it settles', async () => {
    const gate = deferred();
    const handler = vi.fn(() => gate.promise);
    const sink = makeSink();
    const runner = new CronRunner([dailyJob('daily-d07', '06:00', handler)], sink);
    try {
      await tickAt(runner, new Date(2026, 11, 6, 6, 0, 0));
      expect(handler).toHaveBeenCalledTimes(1);

      await tickAt(runner, new Date(2026, 11, 7, 6, 0, 0));
      expect(handler).toHaveBeenCalledTimes(1);

      gate.resolve();
      await gate.promise;
      await settleMicrotasks();

      await tickAt(runner, new Date(2026, 11, 7, 6, 0, 1));
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve();
      await stopRunner(runner);
    }
  });

  it('D08a: disabled daily job stays closed before target admission', async () => {
    const handler = vi.fn(async () => {});
    const sink = makeSink();
    const job: CronJob = { ...dailyJob('daily-d08-disabled', '06:00', handler), enabled: false };
    const runner = new CronRunner([job], sink);
    try {
      await tickAt(runner, new Date(2026, 11, 6, 7, 0, 0));
      expect(handler).toHaveBeenCalledTimes(0);
    } finally {
      await stopRunner(runner);
    }
  });

  it('D08b: null schedule stays closed before target admission', async () => {
    const handler = vi.fn(async () => {});
    const sink = makeSink();
    const job: CronJob = { name: 'daily-d08-null', enabled: true, schedule: null, handler };
    const runner = new CronRunner([job], sink);
    try {
      await tickAt(runner, new Date(2026, 11, 6, 7, 0, 0));
      expect(handler).toHaveBeenCalledTimes(0);
    } finally {
      await stopRunner(runner);
    }
  });

  it('D08c: requestStop closes daily admission for the following tick', async () => {
    const handler = vi.fn(async () => {});
    const sink = makeSink();
    const runner = new CronRunner([dailyJob('daily-d08-stopped', '06:00', handler)], sink);
    try {
      runner.requestStop();
      await tickAt(runner, new Date(2026, 11, 6, 7, 0, 0));
      expect(handler).toHaveBeenCalledTimes(0);
    } finally {
      await stopRunner(runner);
    }
  });

  it('D09: a rejected daily handler is not retried the same day and runs again at the next target', async () => {
    const handler = vi.fn(async () => {
      throw new Error('boom');
    });
    const sink = makeSink();
    const runner = new CronRunner([dailyJob('daily-d09', '00:00', handler)], sink);
    try {
      await tickAt(runner, new Date(2026, 11, 7, 0, 0, 0));
      expect(handler).toHaveBeenCalledTimes(1);

      const firstError = sink.write.mock.calls.find(
        (call: unknown[]) => call[0] === CRON_AUDIT_EVENTS.JOB_ERROR,
      );
      expect(firstError).toBeTruthy();
      expect(firstError!.slice(1)).toEqual(expect.arrayContaining([
        'job=daily-d09',
        'error=boom',
        expect.stringMatching(/^run_key=2026-12-07$/),
      ]));

      await tickAt(runner, new Date(2026, 11, 7, 0, 1, 0));
      expect(handler).toHaveBeenCalledTimes(1);

      await tickAt(runner, new Date(2026, 11, 8, 0, 0, 0));
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      await stopRunner(runner);
    }
  });
});
