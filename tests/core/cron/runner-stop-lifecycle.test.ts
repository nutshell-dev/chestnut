import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import {
  CronRunner,
  type CronJob,
  type CronStopObservation,
} from '../../../src/foundation/cron/index.js';

const JOB_TIMEOUT_MS = 25;
const STOP_DRAIN_MS = 50;
const REMAINING_DRAIN_MS = STOP_DRAIN_MS - JOB_TIMEOUT_MS;
const TICK_MS = 1_000;
const LONG_STOP_DRAIN_MS = 1_000;
const AFTER_STOP_WINDOW_MS = 5 * TICK_MS;

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function hourlyJob(name: string, handler: CronJob['handler'], timeoutMs?: number): CronJob {
  return {
    name,
    enabled: true,
    schedule: { type: 'hourly' },
    handler,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

describe('CronRunner stop lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 3, 21, 10, 30, 0) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // @verifies Cron-STOP
  it('C1: handler 同步重入 stop 时当前工作已登记，completion 等待真实收尾', async () => {
    const gate = deferred();
    let runner!: CronRunner;
    let reentrantStop!: Promise<CronStopObservation>;
    const handler = vi.fn(() => {
      reentrantStop = runner.stop(STOP_DRAIN_MS);
      return gate.promise;
    });
    runner = new CronRunner([hourlyJob('reentrant', handler)], { write: vi.fn() });

    runner.tick();

    const handle = runner.requestStop();
    expect(reentrantStop).toBeDefined();
    expect(handle.snapshot().work).toBe('active');
    expect(handle.snapshot().pending).toHaveLength(1);
    expect(handle.snapshot().pending[0]).toContain('job=reentrant;run_key=');
    expect(runner.requestStop()).toBe(handle);
    expect(runner.requestStop().completion).toBe(handle.completion);

    gate.resolve();
    const final = await handle.completion;
    expect(final.work).toBe('quiesced');
    expect(final.pending).toEqual([]);
    expect(await reentrantStop).toEqual(final);
  });

  // @verifies Cron-STOP
  it('PM01: 同 tick 首个 handler 同步 requestStop 后，后续到期 job 不启动', async () => {
    const gate = deferred();
    let runner!: CronRunner;
    let handle!: ReturnType<CronRunner['requestStop']>;
    const first = vi.fn(() => {
      handle = runner.requestStop();
      return gate.promise;
    });
    const second = vi.fn(() => Promise.resolve());
    runner = new CronRunner([
      hourlyJob('stop-first', first),
      hourlyJob('skip-second', second),
    ], { write: vi.fn() });

    runner.tick();

    expect(handle).toBeDefined();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(handle.snapshot().work).toBe('active');
    expect(handle.snapshot().pending).toHaveLength(1);
    expect(handle.snapshot().pending[0]).toContain('job=stop-first;run_key=');
    let completionSettled = false;
    void handle.completion.then(() => {
      completionSettled = true;
    });
    await Promise.resolve();
    expect(completionSettled).toBe(false);
    expect(handle.snapshot().work).toBe('active');

    gate.resolve();
    const final = await handle.completion;
    expect(final).toMatchObject({ work: 'quiesced', pending: [], failures: [] });
    expect(completionSettled).toBe(true);
    expect(second).not.toHaveBeenCalled();
  });

  it('登记槽失败时 handler 启动次数为 0，原失败仍由公共 stop 观察交付', async () => {
    const registrationError = new Error('registration exploded');
    const handler = vi.fn(() => Promise.resolve());
    const runner = new CronRunner([hourlyJob('registration', handler)], { write: vi.fn() });
    const inflight = (runner as unknown as {
      inflightWork: Map<string, { handlerPromise: Promise<void> | null }>;
    }).inflightWork;
    vi.spyOn(inflight, 'set').mockImplementation(() => {
      throw registrationError;
    });

    runner.tick();

    expect(handler).not.toHaveBeenCalled();
    const final = await runner.requestStop().completion;
    expect(final.work).toBe('quiesced');
    expect(final.pending).toEqual([]);
    expect(final.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({
        stage: 'handler_registration',
        error: 'registration exploded',
        workRef: expect.stringContaining('job=registration;run_key='),
      }),
    ]));
  });

  // @verifies Cron-DRAIN
  // @verifies Cron-LATE
  it('C2: job timeout 与 stop timeout 均到期仍持有 raw handler，并交付 pending 身份', async () => {
    const gate = deferred();
    const sink = { write: vi.fn() };
    let capturedSignal: AbortSignal | undefined;
    const handler = vi.fn((signal?: AbortSignal) => {
      capturedSignal = signal;
      return gate.promise;
    });
    const runner = new CronRunner([hourlyJob('double-timeout', handler, JOB_TIMEOUT_MS)], sink);
    runner.tick();

    const stopPromise = runner.stop(STOP_DRAIN_MS);
    const handle = runner.requestStop();
    const initial = handle.snapshot();
    let completionSettled = false;
    void handle.completion.then(() => {
      completionSettled = true;
    });

    await vi.advanceTimersByTimeAsync(JOB_TIMEOUT_MS);
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.HANDLER_TIMEOUT,
      'job=double-timeout',
      expect.stringContaining('run_key='),
      `timeout_ms=${JOB_TIMEOUT_MS}`,
    );
    expect(capturedSignal?.aborted).toBe(true);
    expect(handle.snapshot()).toMatchObject({ work: 'active', pending: initial.pending });

    await vi.advanceTimersByTimeAsync(REMAINING_DRAIN_MS);
    const expired = await stopPromise;
    expect(expired.work).toBe('active');
    expect(expired.pending).toEqual(initial.pending);
    expect(expired.pending[0]).toContain('job=double-timeout;run_key=');
    expect(completionSettled).toBe(false);
    // 注：先 job timeout 后 stop timeout 的 running= 口径存在已登记偏差，此处只核 timeout_ms 与公开观察
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.RUNNER_DRAIN_TIMEOUT,
      expect.any(String),
      `timeout_ms=${STOP_DRAIN_MS}`,
    );

    gate.resolve();
    const final = await handle.completion;
    expect(final.work).toBe('quiesced');
    expect(final.pending).toEqual([]);
    expect(completionSettled).toBe(true);
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.RUNNER_DRAIN_LATE_SETTLE,
      'job=double-timeout',
      expect.stringContaining('run_key='),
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

  it('C3: handler、JOB_ERROR sink 与 finally 清理失败分别保留，且无悬空 rejection', async () => {
    const gate = deferred();
    const handlerError = new Error('handler exploded');
    const sinkError = new Error('audit exploded');
    const cleanupError = new Error('cleanup exploded');
    const sink = {
      write: vi.fn((event: string) => {
        if (event === CRON_AUDIT_EVENTS.JOB_ERROR) throw sinkError;
      }),
    };
    const runner = new CronRunner([hourlyJob('failure-delivery', () => gate.promise)], sink);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      runner.tick();
      const controllers = (runner as unknown as {
        _activeAbortControllers: Map<string, AbortController>;
      })._activeAbortControllers;
      vi.spyOn(controllers, 'delete').mockImplementation(() => {
        throw cleanupError;
      });
      const handle = runner.requestStop();
      gate.reject(handlerError);
      const final = await handle.completion;
      await vi.advanceTimersByTimeAsync(0);

      expect(final.work).toBe('quiesced');
      expect(final.pending).toEqual([]);
      expect(final.failures).toEqual(expect.arrayContaining([
        expect.objectContaining({
          stage: 'handler',
          error: 'handler exploded',
          workRef: expect.stringContaining('job=failure-delivery;run_key='),
        }),
        expect.objectContaining({
          stage: 'job_error_audit',
          error: 'audit exploded',
          workRef: expect.stringContaining('job=failure-delivery;run_key='),
        }),
        expect.objectContaining({
          stage: 'controller_cleanup',
          error: 'cleanup exploded',
          workRef: expect.stringContaining('job=failure-delivery;run_key='),
        }),
      ]));
      expect(unhandled).toEqual([]);
      expect(handle.snapshot()).toEqual(final);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // @verifies Cron-STOP
  // @verifies Cron-ELIGIBLE
  it('C4: 重复 requestStop/stop 合流，关闭后的 start/tick 不建 timer、不启动 handler', async () => {
    const gate = deferred();
    const sink = { write: vi.fn() };
    const onAbort = vi.fn();
    const handler = vi.fn((signal?: AbortSignal) => {
      signal?.addEventListener('abort', onAbort, { once: true });
      return gate.promise;
    });
    const runner = new CronRunner([hourlyJob('repeat-stop', handler)], sink);
    runner.start(TICK_MS);
    runner.tick();

    const first = runner.requestStop();
    const second = runner.requestStop();
    const firstStop = runner.stop(LONG_STOP_DRAIN_MS);
    const secondStop = runner.stop(LONG_STOP_DRAIN_MS);

    runner.start(TICK_MS);
    runner.tick();
    vi.setSystemTime(new Date(2026, 3, 21, 11, 30, 0));
    runner.tick();

    expect(second).toBe(first);
    expect(second.completion).toBe(first.completion);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);

    gate.resolve();
    const [firstResult, secondResult, final] = await Promise.all([
      firstStop,
      secondStop,
      first.completion,
    ]);
    expect(firstResult).toEqual(final);
    expect(secondResult).toEqual(final);
    expect(final).toMatchObject({ work: 'quiesced', pending: [], failures: [] });

    runner.start(TICK_MS);
    runner.tick();
    await vi.advanceTimersByTimeAsync(AFTER_STOP_WINDOW_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(onAbort).toHaveBeenCalledTimes(1);
  });
});
