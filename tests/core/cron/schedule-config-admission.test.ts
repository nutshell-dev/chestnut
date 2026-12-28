import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import {
  CronRunner,
  cronConfigSchema,
  parseSchedule,
  type CronJob,
} from '../../../src/foundation/cron/index.js';

/**
 * Phase 2313 Step C: real config schema → public parser → runner admission.
 *
 * The schema is consumed through its public export; its output is never
 * replaced with a hand-written schedule. Fake timers keep every clock read
 * inside the local test lifecycle.
 */

function makeSink() {
  return { write: vi.fn() };
}

async function settleMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('cron schedule config admission (phase 2313 Step C)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 11, 6, 10, 0, 0) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // @verifies Cron-SCHEMA
  it('P06: the composed config schema still rejects extra, empty and fractional daily forms', () => {
    for (const schedule of ['daily:06:00:99', 'daily::', 'daily:06:0.5']) {
      const result = cronConfigSchema.safeParse({ jobs: { dream_trigger: { schedule } } });
      expect(result.success, schedule).toBe(false);
    }
    const control = cronConfigSchema.safeParse({ jobs: { dream_trigger: { schedule: 'daily:6:00' } } });
    expect(control.success).toBe(true);
  });

  // @verifies Cron-SCHEMA
  it.each([
    { schedule: 'daily:24:00', reason: 'invalid_daily_time' },
    { schedule: 'interval:0s', reason: 'invalid_interval' },
    { schedule: `interval:${'9'.repeat(400)}s`, reason: 'invalid_interval' },
  ])('P07: schema-accepted $schedule parses to null and never reaches the handler', async ({ schedule, reason }) => {
    const config = cronConfigSchema.parse({ jobs: { dream_trigger: { schedule } } });
    const scheduleText = config.jobs.dream_trigger.schedule;
    const sink = makeSink();

    const parsed = parseSchedule(scheduleText, sink);
    expect(parsed).toBeNull();
    expect(sink.write).toHaveBeenCalledTimes(1);
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.PARSE_INVALID,
      `input=${scheduleText}`,
      `reason=${reason}`,
    );

    const handler = vi.fn(async () => {});
    const job: CronJob = { name: 'dream-trigger', enabled: true, schedule: parsed, handler };
    const runner = new CronRunner([job], sink);
    try {
      runner.tick();
      await settleMicrotasks();
      vi.setSystemTime(new Date(2026, 11, 6, 10, 1, 0));
      runner.tick();
      await settleMicrotasks();
      expect(handler).toHaveBeenCalledTimes(0);
      expect(sink.write).toHaveBeenCalledTimes(1);
    } finally {
      await runner.requestStop().completion;
    }
  });

  // @verifies Cron-SCHEMA
  it('P08a: every default job schedule parses and the default daily does not run before its target', async () => {
    const config = cronConfigSchema.parse({});
    const entries = Object.entries(config.jobs);
    expect(entries).toHaveLength(6);
    for (const [name, jobConfig] of entries) {
      expect(parseSchedule(jobConfig.schedule), name).not.toBeNull();
    }

    const dailySchedule = parseSchedule(config.jobs.dream_trigger.schedule);
    expect(dailySchedule).not.toBeNull();
    const handler = vi.fn(async () => {});
    const job: CronJob = { name: 'dream-trigger', enabled: true, schedule: dailySchedule, handler };
    const runner = new CronRunner([job], makeSink());
    try {
      vi.setSystemTime(new Date(2026, 11, 6, 3, 59, 0));
      runner.tick();
      await settleMicrotasks();
      expect(handler).toHaveBeenCalledTimes(0);

      vi.setSystemTime(new Date(2026, 11, 6, 4, 0, 0));
      runner.tick();
      await settleMicrotasks();
      expect(handler).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date(2026, 11, 6, 4, 1, 0));
      runner.tick();
      await settleMicrotasks();
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await runner.requestStop().completion;
    }
  });

  it('P08b: the default one-second interval runs once per adjacent block', async () => {
    const config = cronConfigSchema.parse({});
    const intervalSchedule = parseSchedule(config.jobs.contract_observer.schedule);
    expect(intervalSchedule).not.toBeNull();
    const handler = vi.fn(async () => {});
    const job: CronJob = { name: 'contract-observer', enabled: true, schedule: intervalSchedule, handler };
    const runner = new CronRunner([job], makeSink());
    try {
      vi.setSystemTime(new Date(2026, 11, 6, 10, 0, 0, 0));
      runner.tick();
      await settleMicrotasks();
      expect(handler).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date(2026, 11, 6, 10, 0, 0, 999));
      runner.tick();
      await settleMicrotasks();
      expect(handler).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date(2026, 11, 6, 10, 0, 1, 0));
      runner.tick();
      await settleMicrotasks();
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      await runner.requestStop().completion;
    }
  });
});
