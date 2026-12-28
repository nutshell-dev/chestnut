import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import { CronRunner, CRON_TICK_INTERVAL_MS, type CronJob } from '../../../src/foundation/cron/index.js';
import { CRON_STOP_DRAIN_TIMEOUT_MS } from '../../../src/foundation/cron/constants.js';

function makeMockSink() {
  return { write: vi.fn() };
}

function auditCalls(sink: ReturnType<typeof makeMockSink>, event: string) {
  return sink.write.mock.calls.filter(call => call[0] === event);
}

describe('CronRunner timeout escalation', () => {
  let sink: ReturnType<typeof makeMockSink>;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 3, 21, 10, 30, 0) });
    sink = makeMockSink();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // @verifies Cron-ABORT
  // @verifies Cron-NO-OVERLAP
  it('handler 永挂 → timeout escalate 真 abort，跨小时 tick 仍不重入', async () => {
    let capturedSignal: AbortSignal | undefined;
    const handler = vi.fn((signal?: AbortSignal) => {
      capturedSignal = signal;
      return new Promise<void>(() => {});
    });
    const job: CronJob = {
      name: 'hang',
      enabled: true,
      schedule: { type: 'hourly' },
      handler,
      timeoutMs: CRON_TICK_INTERVAL_MS,
    };
    const runner = new CronRunner([job], sink);
    runner.tick();
    expect(handler).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);

    expect(capturedSignal?.aborted).toBe(true);
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.HANDLER_TIMEOUT,
      'job=hang',
      expect.stringMatching(/^run_key=/),
      `timeout_ms=${CRON_TICK_INTERVAL_MS}`,
    );
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.HANDLER_ABORTED,
      'job=hang',
      expect.stringMatching(/^run_key=/),
      'context=timeout',
    );

    // 跨小时新周期 key 仍被未真实结束的 raw handler 阻塞
    vi.setSystemTime(new Date(2026, 3, 21, 11, 30, 0));
    runner.tick();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  // @verifies Cron-ISOLATE
  it('handler 异步 reject 只记自身 JOB_ERROR，同 tick 后续任务仍正常执行', async () => {
    const thrower = vi.fn(async () => {
      throw new Error('test');
    });
    const peer = vi.fn(async () => {});
    const runner = new CronRunner([
      {
        name: 'thrower',
        enabled: true,
        schedule: { type: 'hourly' },
        handler: thrower,
        timeoutMs: CRON_TICK_INTERVAL_MS,
      },
      {
        name: 'peer',
        enabled: true,
        schedule: { type: 'hourly' },
        handler: peer,
      },
    ], sink);

    runner.tick();
    await vi.advanceTimersByTimeAsync(0);

    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.JOB_ERROR,
      'job=thrower',
      expect.stringMatching(/^run_key=/),
      'error=test',
    );
    expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(0);
    expect(thrower).toHaveBeenCalledTimes(1);
    expect(peer).toHaveBeenCalledTimes(1);

    // 同小时再 tick：失败任务不补偿重试，peer 也不重复触发
    runner.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(thrower).toHaveBeenCalledTimes(1);
    expect(peer).toHaveBeenCalledTimes(1);
  });

  // @verifies Cron-NORMAL
  it('配置 timeoutMs 正常完成后跨过原期限零超时、零取消', async () => {
    let capturedSignal: AbortSignal | undefined;
    const handler = vi.fn(async (signal?: AbortSignal) => {
      capturedSignal = signal;
    });
    const job: CronJob = {
      name: 'normal-bounded',
      enabled: true,
      schedule: { type: 'hourly' },
      handler,
      timeoutMs: CRON_TICK_INTERVAL_MS,
    };
    const runner = new CronRunner([job], sink);
    runner.tick();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS * 2);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);
    expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(0);
    expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_ABORTED)).toHaveLength(0);
  });

  // @verifies Cron-NORMAL
  it('undefined timeoutMs 走原路径 regression', async () => {
    let releaseLegacy: (() => void) | undefined;
    const handler = vi.fn(() => new Promise<void>(r => {
      releaseLegacy = r;
    }));
    const job: CronJob = {
      name: 'legacy',
      enabled: true,
      schedule: { type: 'hourly' },
      handler,
    };
    const runner = new CronRunner([job], sink);
    runner.tick();

    // 未传 timeoutMs 时即使跨过常规 tick 也不安装误触发的超时 timer
    await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);
    expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(0);
    expect(handler).toHaveBeenCalledTimes(1);

    releaseLegacy!();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date(2026, 3, 21, 11, 30, 0));
    runner.tick();
    expect(handler).toHaveBeenCalledTimes(2);
    releaseLegacy!();
    await vi.advanceTimersByTimeAsync(0);
    expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(0);
  });

  // @verifies Cron-TIMEOUT-SETTLEMENT
  it('timeout 后迟到失败写 late_after_timeout、迟到成功写 JOB_LATE_SETTLED，settle 后下一周期恢复调度', async () => {
    let rejectLate!: (err: Error) => void;
    let resolveLateOk!: () => void;
    let lateRejCalls = 0;
    let lateOkCalls = 0;
    const lateRejHandler = vi.fn(() => {
      lateRejCalls += 1;
      return lateRejCalls === 1
        ? new Promise<void>((_, reject) => { rejectLate = reject; })
        : Promise.resolve();
    });
    const lateOkHandler = vi.fn(() => {
      lateOkCalls += 1;
      return lateOkCalls === 1
        ? new Promise<void>((resolve) => { resolveLateOk = resolve; })
        : Promise.resolve();
    });
    const runner = new CronRunner([
      {
        name: 'late-rej',
        enabled: true,
        schedule: { type: 'hourly' },
        handler: lateRejHandler,
        timeoutMs: CRON_TICK_INTERVAL_MS,
      },
      {
        name: 'late-ok',
        enabled: true,
        schedule: { type: 'hourly' },
        handler: lateOkHandler,
        timeoutMs: CRON_TICK_INTERVAL_MS,
      },
    ], sink);
    runner.tick();

    await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);
    expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(2);

    rejectLate(new Error('late-boom'));
    resolveLateOk();
    await vi.advanceTimersByTimeAsync(0);

    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.JOB_ERROR,
      'job=late-rej',
      expect.stringMatching(/^run_key=/),
      'error=late-boom',
      'context=late_after_timeout',
    );
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.JOB_LATE_SETTLED,
      'job=late-ok',
      expect.stringMatching(/^run_key=/),
      expect.stringMatching(/^late_settle_ms=/),
    );

    vi.setSystemTime(new Date(2026, 3, 21, 11, 30, 0));
    runner.tick();
    expect(lateRejHandler).toHaveBeenCalledTimes(2);
    expect(lateOkHandler).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);
    const final = await runner.stop();
    expect(final).toMatchObject({ work: 'quiesced', pending: [] });
  });
});

describe('CronRunner stop timeout keeps job timeout state', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 3, 21, 10, 30, 0) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // @verifies Cron-LATE
  // @verifies Cron-DRAIN
  it('stop 观察先到期不解除工作，后续 job timeout 仍进入 cancelling 并可迟到收尾', async () => {
    let resolveHandler!: () => void;
    const handlerPromise = new Promise<void>(resolve => {
      resolveHandler = resolve;
    });
    const job: CronJob = {
      name: 'bounded-stop',
      enabled: true,
      schedule: { type: 'hourly' },
      handler: () => handlerPromise,
      timeoutMs: CRON_STOP_DRAIN_TIMEOUT_MS * 2,
    };
    const sink = makeMockSink();
    const runner = new CronRunner([job], sink);

    runner.tick();
    const stopPromise = runner.stop();
    const handle = runner.requestStop();
    await vi.advanceTimersByTimeAsync(CRON_STOP_DRAIN_TIMEOUT_MS);
    expect(await stopPromise).toMatchObject({
      work: 'active',
      pending: [expect.stringContaining('job=bounded-stop;run_key=')],
    });

    // stop 观察到期后未解除真实工作：继续推进到 job timeoutMs 仍发超时与取消
    await vi.advanceTimersByTimeAsync(CRON_STOP_DRAIN_TIMEOUT_MS);
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.HANDLER_TIMEOUT,
      'job=bounded-stop',
      expect.stringMatching(/^run_key=/),
      `timeout_ms=${CRON_STOP_DRAIN_TIMEOUT_MS * 2}`,
    );
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.HANDLER_ABORTED,
      'job=bounded-stop',
      expect.stringMatching(/^run_key=/),
      'context=timeout',
    );
    expect(handle.snapshot().work).toBe('active');

    resolveHandler();
    expect(await handle.completion).toMatchObject({ work: 'quiesced', pending: [] });
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.JOB_LATE_SETTLED,
      'job=bounded-stop',
      expect.stringMatching(/^run_key=/),
      expect.stringMatching(/^late_settle_ms=/),
    );
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.RUNNER_DRAIN_LATE_SETTLE,
      'job=bounded-stop',
      expect.stringMatching(/^run_key=/),
      'outcome=settled',
      expect.stringMatching(/^elapsed_ms=/),
    );
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.RUNNER_STOP_LATE_STATE,
      expect.stringContaining('observed_at='),
      'work=quiesced',
      'pending=',
      'reason=late_settle',
    );
  });
});
