import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import {
  CronRunner,
  createCronRunner,
  parseSchedule,
  CRON_TICK_INTERVAL_MS,
  type CronJob,
} from '../../../src/foundation/cron/index.js';

type CronEventSink = NonNullable<Parameters<typeof createCronRunner>[1]>;

// mock helper
function makeMockSink() {
  return { write: vi.fn() };
}

describe('CronRunner', () => {
  let sink: ReturnType<typeof makeMockSink> & CronEventSink;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 3, 21, 10, 30, 0) });
    sink = makeMockSink();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // @verifies Cron-START
  it('createCronRunner 工厂内自动 start（phase 1445 Step D 裁定②：调用方不再显式 start）', async () => {
    const customTickMs = CRON_TICK_INTERVAL_MS * 2;
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler: vi.fn(async () => {}) };
    const runner = createCronRunner([job], sink, customTickMs);
    // tickMs 经工厂参数透传到 start
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), customTickMs);
    expect(sink.write).toHaveBeenCalledWith(CRON_AUDIT_EVENTS.RUNNER_STARTED, 'jobs=1');
    await runner.stop();
  });

  // @verifies Cron-START
  it('createCronRunner 默认 tickMs = CRON_TICK_INTERVAL_MS', async () => {
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler: vi.fn(async () => {}) };
    const runner = createCronRunner([job], sink);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), CRON_TICK_INTERVAL_MS);
    await runner.stop();
  });

  // @verifies Cron-START
  it('start is idempotent（重复调 timer 唯一）', async () => {
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler: vi.fn(async () => {}) };
    const runner = new CronRunner([job], sink);
    runner.start();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    runner.start();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  // @verifies Cron-LIFECYCLE-EVENTS
  it('start() writes cron_runner_started audit', async () => {
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler: vi.fn(async () => {}) };
    const runner = new CronRunner([job], sink);
    runner.start();
    expect(sink.write).toHaveBeenCalledWith(CRON_AUDIT_EVENTS.RUNNER_STARTED, 'jobs=1');
    await runner.stop();

    const jobs2: CronJob[] = [
      { name: 'test-a', enabled: true, schedule: { type: 'hourly' }, handler: vi.fn(async () => {}) },
      { name: 'test-b', enabled: true, schedule: { type: 'daily', time: '06:00' }, handler: vi.fn(async () => {}) },
    ];
    const runner2 = new CronRunner(jobs2, sink);
    runner2.start();
    expect(sink.write).toHaveBeenCalledWith(CRON_AUDIT_EVENTS.RUNNER_STARTED, 'jobs=2');
    await runner2.stop();
  });

  // @verifies Cron-LIFECYCLE-EVENTS
  it('stop() writes cron_runner_stopped audit', async () => {
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler: vi.fn(async () => {}) };
    const runner = new CronRunner([job], sink);
    runner.start();
    sink.write.mockClear();
    await runner.stop();
    expect(sink.write).toHaveBeenCalledWith(CRON_AUDIT_EVENTS.RUNNER_STOPPED, 'jobs=1');

    const jobs2: CronJob[] = [
      { name: 'test-a', enabled: true, schedule: { type: 'hourly' }, handler: vi.fn(async () => {}) },
      { name: 'test-b', enabled: true, schedule: { type: 'daily', time: '06:00' }, handler: vi.fn(async () => {}) },
    ];
    const runner2 = new CronRunner(jobs2, sink);
    runner2.start();
    sink.write.mockClear();
    await runner2.stop();
    expect(sink.write).toHaveBeenCalledWith(CRON_AUDIT_EVENTS.RUNNER_STOPPED, 'jobs=2');
  });

  // @verifies Cron-ELIGIBLE
  it('stop clears timer; subsequent tick no-op', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler };
    const runner = new CronRunner([job], sink);
    runner.start();
    await runner.stop();
    vi.advanceTimersByTime(5 * CRON_TICK_INTERVAL_MS);
    expect(handler).not.toHaveBeenCalled();
  });

  it('tick triggers enabled job', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler };
    const runner = new CronRunner([job], sink);
    runner.tick();
    expect(handler).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
  });

  // @verifies Cron-ELIGIBLE
  it('tick skips disabled job', () => {
    const handler = vi.fn();
    const job: CronJob = { name: 'test', enabled: false, schedule: { type: 'hourly' }, handler };
    const runner = new CronRunner([job], sink);
    runner.tick();
    expect(handler).not.toHaveBeenCalled();
  });

  // @verifies Cron-NO-OVERLAP
  it('tick prevents concurrent handler execution (running guard)', async () => {
    let resolveFn: () => void;
    const handler = vi.fn(() => new Promise<void>((r) => { resolveFn = r; }));
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler };
    const runner = new CronRunner([job], sink);
    runner.tick();
    // handler 未 resolve，running.has('test') = true
    // 强制跨 key（advance 到下小时）
    vi.setSystemTime(new Date(2026, 3, 21, 11, 30, 0));
    runner.tick();
    expect(handler).toHaveBeenCalledTimes(1); // 仍然只调一次
    resolveFn!();
    await vi.runAllTicks();
    await runner.stop();
  });

  it('handler error → cron_job_error audit (no console.error)', async () => {
    const handler = vi.fn().mockRejectedValue(new Error('boom'));
    const job: CronJob = { name: 'failing', enabled: true, schedule: { type: 'hourly' }, handler };
    const runner = new CronRunner([job], sink);
    runner.tick();
    await vi.runAllTicks();
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.JOB_ERROR,
      'job=failing',
      expect.stringContaining('run_key='),
      'error=boom',
    );
  });

  // 同周期去重对照（固定在本地 10:30 非跨 UTC 午夜窗口；Cron-HOUR 留待跨 UTC 日界产品偏差解决后绑定）。
  it('computeRunKey: hourly format', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    const job: CronJob = { name: 'test', enabled: true, schedule: { type: 'hourly' }, handler };
    const runner = new CronRunner([job], sink);
    try {
      vi.setSystemTime(new Date(2026, 3, 21, 10, 30, 0));
      runner.tick();
      expect(handler).toHaveBeenCalledTimes(1);
      await vi.runAllTicks();
      // 已完成前提下，同一小时区块内再次 tick 不重跑
      vi.setSystemTime(new Date(2026, 3, 21, 10, 45, 0));
      runner.tick();
      expect(handler).toHaveBeenCalledTimes(1);
      // 下一小时新区块正例
      vi.setSystemTime(new Date(2026, 3, 21, 11, 30, 0));
      runner.tick();
      expect(handler).toHaveBeenCalledTimes(2); // 新小时 key
      await vi.runAllTicks();
    } finally {
      await runner.stop();
    }
  });

  // 同周期去重对照（30 分钟区块；Cron-HOUR 留待跨 UTC 日界产品偏差解决后绑定）。
  it('computeRunKey: interval block', async () => {
    const schedule = parseSchedule('interval:30m')!;
    const handler = vi.fn().mockResolvedValue(undefined);
    const job: CronJob = { name: 'test', enabled: true, schedule, handler };
    const runner = new CronRunner([job], sink);
    try {
      vi.setSystemTime(new Date(2026, 3, 21, 10, 30, 0));
      runner.tick();
      expect(handler).toHaveBeenCalledTimes(1);
      await vi.runAllTicks();
      // 已完成前提下，同一 30 分钟区块内再次 tick 不重跑
      vi.setSystemTime(new Date(2026, 3, 21, 10, 45, 0));
      runner.tick();
      expect(handler).toHaveBeenCalledTimes(1);
      // 下一 30 分钟区块正例
      vi.setSystemTime(new Date(2026, 3, 21, 11, 0, 0));
      runner.tick();
      expect(handler).toHaveBeenCalledTimes(2);
      await vi.runAllTicks();
    } finally {
      await runner.stop();
    }
  });

  it('handler timeout 后 background settle → emit JOB_LATE_SETTLED 含 job + run_key + late_settle_ms', async () => {
    let resolveHandler: () => void;
    const handler = vi.fn(() => new Promise<void>((r) => { resolveHandler = r; }));
    const job: CronJob = { name: 'slow', enabled: true, schedule: { type: 'hourly' }, handler, timeoutMs: CRON_TICK_INTERVAL_MS };
    const runner = new CronRunner([job], sink);
    runner.tick();
    expect(handler).toHaveBeenCalledTimes(1);

    // advance  past timeout → HANDLER_TIMEOUT
    vi.advanceTimersByTime(CRON_TICK_INTERVAL_MS);
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.HANDLER_TIMEOUT,
      'job=slow',
      expect.stringContaining('run_key='),
      `timeout_ms=${CRON_TICK_INTERVAL_MS}`,
    );

    // background settle → JOB_LATE_SETTLED
    resolveHandler!();
    await vi.runAllTicks();

    const lateSettledCall = sink.write.mock.calls.find((c: any[]) =>
      c[0] === CRON_AUDIT_EVENTS.JOB_LATE_SETTLED
    );
    expect(lateSettledCall).toBeTruthy();
    expect(lateSettledCall![1]).toBe('job=slow');
    expect(lateSettledCall![2]).toMatch(/^run_key=/);
    expect(lateSettledCall![3]).toMatch(/^late_settle_ms=\d+$/);
  });

  it('handler timeout 后 background error → emit JOB_ERROR context=late_after_timeout', async () => {
    let rejectHandler: (e: Error) => void;
    const handler = vi.fn(() => new Promise<void>((_, r) => { rejectHandler = r; }));
    const job: CronJob = { name: 'failing-late', enabled: true, schedule: { type: 'hourly' }, handler, timeoutMs: CRON_TICK_INTERVAL_MS };
    const runner = new CronRunner([job], sink);
    runner.tick();

    vi.advanceTimersByTime(CRON_TICK_INTERVAL_MS);
    rejectHandler!(new Error('late boom'));
    await vi.runAllTicks();

    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.JOB_ERROR,
      'job=failing-late',
      expect.stringContaining('run_key='),
      'error=late boom',
      'context=late_after_timeout',
    );
  });
});
