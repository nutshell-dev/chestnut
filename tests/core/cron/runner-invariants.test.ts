/**
 * runner invariants — mechanical merge of the following source files
 * (no assertion logic changed):
 *  - runner-stop-drain.test.ts
 *  - runner-stop-drain-timer-cleanup.test.ts
 *  - runner-drain-late-settle.test.ts
 *  - runner-abort-signal.test.ts
 *  - runner-handler-stuck.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CronRunner,
  CRON_TICK_INTERVAL_MS,
  parseSchedule,
  type CronJob,
} from '../../../src/foundation/cron/index.js';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import { CRON_STOP_DRAIN_TIMEOUT_MS } from '../../../src/foundation/cron/constants.js';

function makeMockSink() {
  return { write: vi.fn() };
}

function auditCalls(sink: ReturnType<typeof makeMockSink>, event: string) {
  return sink.write.mock.calls.filter(call => call[0] === event);
}

function parsedInterval(spec: string): NonNullable<CronJob['schedule']> {
  const schedule = parseSchedule(spec);
  expect(schedule).not.toBeNull();
  if (schedule === null) throw new Error(`expected valid schedule: ${spec}`);
  return schedule;
}

const FIXED_LOCAL_TIME = new Date(2026, 3, 21, 10, 30, 0);
const NEXT_INTERVAL_BLOCK_TIME = new Date(2026, 3, 21, 10, 31, 0);
const STUCK_THRESHOLD_TICKS = 10;

describe('runner-stop-drain', () => {
  describe('CronRunner.stop drain (phase 793 / P0.22)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: FIXED_LOCAL_TIME });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // @verifies Cron-DRAIN
    it('drains inflight handlers before resolving stop', async () => {
      let handlerResolved = false;
      let releaseHandler!: () => void;
      const slowHandler = () => new Promise<void>(resolve => {
        releaseHandler = () => {
          handlerResolved = true;
          resolve();
        };
      });

      const sink = makeMockSink();
      const runner = new CronRunner([{
        name: 'slow', enabled: true,
        schedule: { type: 'hourly' },
        handler: slowHandler,
      }], sink);

      runner.start();
      runner.tick();

      const stopPromise = runner.stop();
      let stopSettled = false;
      void stopPromise.then(() => {
        stopSettled = true;
      });

      // drain timer 已安装，工作尚未结束且 stop 观察未提前完成
      expect(handlerResolved).toBe(false);
      expect(stopSettled).toBe(false);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      releaseHandler();
      const obs = await stopPromise;

      expect(handlerResolved).toBe(true);
      expect(stopSettled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(obs).toMatchObject({ work: 'quiesced', pending: [] });
    });

    // @verifies Cron-DRAIN
    it('drains with cap timeout when handler exceeds cap', async () => {
      let releaseHandler!: () => void;
      const hangingHandler = () => new Promise<void>(resolve => {
        releaseHandler = resolve;
      });

      const sink = makeMockSink();
      const runner = new CronRunner([{
        name: 'hang', enabled: true,
        schedule: { type: 'hourly' },
        handler: hangingHandler,
      }], sink);

      runner.start();
      runner.tick();

      const stopPromise = runner.stop();
      await vi.advanceTimersByTimeAsync(CRON_STOP_DRAIN_TIMEOUT_MS);
      const expired = await stopPromise;

      expect(expired).toMatchObject({
        work: 'active',
        pending: [expect.stringContaining('job=hang;run_key=')],
      });
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_DRAIN_TIMEOUT)).toHaveLength(1);
      const drainObservations = auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_STOP_OBSERVATION)
        .filter(call => call.includes('reason=drain_timeout'));
      expect(drainObservations).toHaveLength(1);
      expect(drainObservations[0]).toContain('work=active');
      expect(vi.getTimerCount()).toBe(0);

      releaseHandler();
      const final = await runner.requestStop().completion;
      expect(final).toMatchObject({ work: 'quiesced', pending: [] });
    });
  });
});

describe('runner-stop-drain-timer-cleanup', () => {
  describe('CronRunner.stop() drain timer cleanup (phase 872 / new.P1.1)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: FIXED_LOCAL_TIME });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // @verifies Cron-DRAIN
    it('drain-timeout path still emits audit + clears timer', async () => {
      let releaseHandler!: () => void;
      const hangingHandler = () => new Promise<void>(resolve => {
        releaseHandler = resolve;
      });

      const sink = makeMockSink();
      const runner = new CronRunner([{
        name: 'hang',
        enabled: true,
        schedule: parsedInterval('interval:1m'),
        handler: hangingHandler,
      }], sink);

      runner.start();
      runner.tick();

      const stopPromise = runner.stop();
      await vi.advanceTimersByTimeAsync(CRON_STOP_DRAIN_TIMEOUT_MS);
      const expired = await stopPromise;

      expect(expired).toMatchObject({
        work: 'active',
        pending: [expect.stringContaining('job=hang;run_key=')],
      });
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_DRAIN_TIMEOUT)).toHaveLength(1);
      const drainObservations = auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_STOP_OBSERVATION)
        .filter(call => call.includes('reason=drain_timeout'));
      expect(drainObservations).toHaveLength(1);
      expect(drainObservations[0]).toContain('work=active');
      expect(vi.getTimerCount()).toBe(0);

      releaseHandler();
      const final = await runner.requestStop().completion;
      expect(final).toMatchObject({ work: 'quiesced', pending: [] });
    });

    // @verifies Cron-DRAIN
    it('no inflight handlers — drain block skipped, no timer created', async () => {
      const sink = makeMockSink();
      const runner = new CronRunner([{
        name: 'idle',
        enabled: true,
        schedule: parsedInterval('interval:1m'),
        handler: () => Promise.resolve(),
      }], sink);

      const obs = await runner.stop();

      expect(obs).toMatchObject({ work: 'quiesced', pending: [] });
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('runner-drain-late-settle', () => {
  describe('CronRunner.stop drain late-settle audit (phase 867)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: FIXED_LOCAL_TIME });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // @verifies Cron-LATE
    it('emits RUNNER_DRAIN_LATE_SETTLE settled when stuck handler eventually resolves', async () => {
      let resolveHandler!: () => void;
      const handlerPromise = new Promise<void>(resolve => { resolveHandler = resolve; });

      const sink = makeMockSink();
      const runner = new CronRunner([{
        name: 'stuck-job',
        enabled: true,
        schedule: parsedInterval('interval:1m'),
        handler: () => handlerPromise,
      }], sink);

      runner.start();
      runner.tick();

      const stopPromise = runner.stop();
      const handle = runner.requestStop();
      await vi.advanceTimersByTimeAsync(CRON_STOP_DRAIN_TIMEOUT_MS);
      const expired = await stopPromise;

      expect(expired).toMatchObject({
        work: 'active',
        pending: [expect.stringContaining('job=stuck-job;run_key=')],
      });
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_DRAIN_TIMEOUT)).toHaveLength(1);

      resolveHandler();
      const final = await handle.completion;
      expect(final).toMatchObject({ work: 'quiesced', pending: [] });

      const lateSettleCalls = auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_DRAIN_LATE_SETTLE);
      expect(lateSettleCalls).toHaveLength(1);
      expect(lateSettleCalls[0]).toEqual([
        CRON_AUDIT_EVENTS.RUNNER_DRAIN_LATE_SETTLE,
        'job=stuck-job',
        expect.stringMatching(/^run_key=/),
        'outcome=settled',
        expect.stringMatching(/^elapsed_ms=/),
      ]);
      expect(lateSettleCalls[0]![2]).not.toContain('NaN');

      const lateStates = auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_STOP_LATE_STATE);
      expect(lateStates).toHaveLength(1);
      expect(lateStates[0]).toContain('work=quiesced');
      expect(lateStates[0]).toContain('reason=late_settle');
      expect(vi.getTimerCount()).toBe(0);
    });

    // @verifies Cron-LATE
    it('emits RUNNER_DRAIN_LATE_SETTLE err when stuck handler eventually rejects', async () => {
      let rejectHandler!: (err: Error) => void;
      const handlerPromise = new Promise<void>((_, reject) => { rejectHandler = reject; });

      const sink = makeMockSink();
      const runner = new CronRunner([{
        name: 'stuck-error-job',
        enabled: true,
        schedule: parsedInterval('interval:1m'),
        handler: () => handlerPromise,
      }], sink);

      runner.start();
      runner.tick();

      const stopPromise = runner.stop();
      const handle = runner.requestStop();
      await vi.advanceTimersByTimeAsync(CRON_STOP_DRAIN_TIMEOUT_MS);
      const expired = await stopPromise;

      expect(expired).toMatchObject({
        work: 'active',
        pending: [expect.stringContaining('job=stuck-error-job;run_key=')],
      });

      rejectHandler(new Error('late fail'));
      const final = await handle.completion;
      expect(final).toMatchObject({ work: 'quiesced', pending: [] });

      const lateSettleCalls = auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_DRAIN_LATE_SETTLE);
      expect(lateSettleCalls).toHaveLength(1);
      expect(lateSettleCalls[0]).toEqual([
        CRON_AUDIT_EVENTS.RUNNER_DRAIN_LATE_SETTLE,
        'job=stuck-error-job',
        expect.stringMatching(/^run_key=/),
        'outcome=err',
        'error=late fail',
      ]);
      expect(lateSettleCalls[0]![2]).not.toContain('NaN');

      const lateStates = auditCalls(sink, CRON_AUDIT_EVENTS.RUNNER_STOP_LATE_STATE);
      expect(lateStates).toHaveLength(1);
      expect(lateStates[0]).toContain('work=quiesced');
      expect(lateStates[0]).toContain('reason=late_settle');
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('runner-abort-signal', () => {
  describe('phase 946: cron handler AbortSignal propagation', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: new Date(2026, 5, 25, 10, 0, 0) });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // @verifies Cron-STOP
    it('stop() abort signal → handler signal.aborted = true', async () => {
      const observed: { aborted: boolean | null } = { aborted: null };
      let handlerPromiseResolve: (() => void) | undefined;
      const handlerPromise = new Promise<void>(resolve => {
        handlerPromiseResolve = resolve;
      });
      let handlerInvokedResolve!: () => void;
      const handlerInvoked = new Promise<void>((r) => { handlerInvokedResolve = r; });

      const job: CronJob = {
        name: 'test-abort',
        enabled: true,
        schedule: { type: 'hourly' },
        handler: async (signal) => {
          observed.aborted = signal?.aborted ?? null;
          signal?.addEventListener('abort', () => {
            observed.aborted = true;
          });
          handlerInvokedResolve();
          await handlerPromise;
        },
      };

      const sink = makeMockSink();
      const runner = new CronRunner([job], sink);
      runner.start();

      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);
      await handlerInvoked;
      expect(observed.aborted).toBe(false);

      const stopPromise = runner.stop();
      await vi.advanceTimersByTimeAsync(CRON_STOP_DRAIN_TIMEOUT_MS);
      handlerPromiseResolve!();
      await stopPromise;
      await runner.requestStop().completion;
      expect(observed.aborted).toBe(true);
    });

    // @verifies Cron-STOP
    it('stop() drain 实际 < cap timeout（signal aborted → handler early settle）', async () => {
      let started = false;
      let startedResolve!: () => void;
      const startedP = new Promise<void>((r) => { startedResolve = r; });
      const job: CronJob = {
        name: 'test-early',
        enabled: true,
        schedule: { type: 'hourly' },
        handler: async (signal) => {
          started = true;
          startedResolve();
          await new Promise<void>((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        },
      };
      const sink = makeMockSink();
      const runner = new CronRunner([job], sink);
      runner.start();

      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);
      await startedP;

      const startFakeMs = vi.getMockedSystemTime()?.getTime() ?? 0;
      await runner.stop();
      const endFakeMs = vi.getMockedSystemTime()?.getTime() ?? 0;
      const fakeElapsed = endFakeMs - startFakeMs;

      expect(fakeElapsed).toBeLessThan(CRON_TICK_INTERVAL_MS);
      expect(started).toBe(true);
    });

    // @verifies Cron-STOP
    it('backward compat: handler 不接 signal 0 break', async () => {
      let ran = false;
      let ranResolve!: () => void;
      const ranP = new Promise<void>((r) => { ranResolve = r; });
      const job: CronJob = {
        name: 'test-legacy',
        enabled: true,
        schedule: { type: 'hourly' },
        handler: async () => {
          ran = true;
          ranResolve();
        },
      };
      const sink = makeMockSink();
      const runner = new CronRunner([job], sink);
      runner.start();

      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);
      await ranP;
      await runner.stop();
      expect(ran).toBe(true);
    });
  });
});

describe('runner-handler-stuck', () => {
  describe('CronRunner — handler stuck watchdog (P1.14)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: FIXED_LOCAL_TIME });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    // @verifies Cron-STUCK
    // @verifies Cron-NO-OVERLAP
    it('handler 永挂 + timeout + N ticks 后 audit HANDLER_STUCK 并标记 degraded，跨周期仍阻塞同名 job', async () => {
      const sink = makeMockSink();
      const stuckHandler = vi.fn(() => new Promise<void>(() => {}));
      const job: CronJob = {
        name: 'stuck-job',
        enabled: true,
        schedule: parsedInterval('interval:1m'),
        handler: stuckHandler,
        timeoutMs: CRON_TICK_INTERVAL_MS,
      };
      const runner = new CronRunner([job], sink);

      runner.tick();
      expect(stuckHandler).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);

      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(1);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)[0]).toEqual([
        CRON_AUDIT_EVENTS.HANDLER_TIMEOUT,
        'job=stuck-job',
        expect.stringMatching(/^run_key=/),
        `timeout_ms=${CRON_TICK_INTERVAL_MS}`,
      ]);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_ABORTED)).toHaveLength(1);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_ABORTED)[0]).toContain('context=timeout');

      for (let i = 0; i < STUCK_THRESHOLD_TICKS; i++) {
        runner.tick();
      }

      const stuckAudits = auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_STUCK);
      expect(stuckAudits.length).toBe(1);
      expect(stuckAudits[0]).toContain('job=stuck-job');
      expect(stuckAudits[0]).toContain(`ticks=${STUCK_THRESHOLD_TICKS}`);
      expect(stuckAudits[0]).toContain(`timeout_ms=${CRON_TICK_INTERVAL_MS}`);

      // stuck 后同周期与下一 interval block 均不重入
      runner.tick();
      vi.setSystemTime(NEXT_INTERVAL_BLOCK_TIME);
      runner.tick();
      expect(stuckHandler).toHaveBeenCalledTimes(1);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_STUCK)).toHaveLength(1);
    });

    // @verifies Cron-NORMAL
    it('handler 正常 settle 不触发 stuck watchdog', async () => {
      const sink = makeMockSink();
      let capturedSignal: AbortSignal | undefined;
      const okHandler = vi.fn(async (signal?: AbortSignal) => {
        capturedSignal = signal;
      });
      const job: CronJob = {
        name: 'ok-job',
        enabled: true,
        schedule: parsedInterval('interval:1m'),
        handler: okHandler,
        timeoutMs: CRON_TICK_INTERVAL_MS,
      };
      const runner = new CronRunner([job], sink);

      runner.tick();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS * 2);

      for (let i = 0; i < 15; i++) runner.tick();

      expect(okHandler).toHaveBeenCalledTimes(1);
      expect(capturedSignal?.aborted).toBe(false);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(0);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_ABORTED)).toHaveLength(0);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_STUCK)).toHaveLength(0);
    });

    // @verifies Cron-STUCK
    it('handler late-settle 在 stuck audit 之前 不触发 stuck', async () => {
      let resolveFn: () => void = () => {};
      const sink = makeMockSink();
      const lateHandler = vi.fn(() => new Promise<void>((r) => { resolveFn = r; }));
      const job: CronJob = {
        name: 'late-job',
        enabled: true,
        schedule: parsedInterval('interval:1m'),
        handler: lateHandler,
        timeoutMs: CRON_TICK_INTERVAL_MS,
      };
      const runner = new CronRunner([job], sink);

      runner.tick();
      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(1);

      for (let i = 0; i < 8; i++) {
        runner.tick();
      }

      resolveFn();
      await vi.advanceTimersByTimeAsync(0);

      for (let i = 0; i < 5; i++) {
        runner.tick();
      }

      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_STUCK)).toHaveLength(0);
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.JOB_ERROR)).toHaveLength(0);

      // 真实 settle 后自然换到下一 interval block 可再次调度
      vi.setSystemTime(NEXT_INTERVAL_BLOCK_TIME);
      runner.tick();
      expect(lateHandler).toHaveBeenCalledTimes(2);
      resolveFn();
      await vi.advanceTimersByTimeAsync(0);
    });

    // @verifies Cron-STUCK
    it('handler late-settle 在 stuck audit 之后 报告恢复并允许再次调度', async () => {
      let resolveFn: () => void = () => {};
      const sink = makeMockSink();
      const lateHandler = vi.fn(() => new Promise<void>((r) => { resolveFn = r; }));
      const job: CronJob = {
        name: 'recover-job',
        enabled: true,
        schedule: parsedInterval('interval:1m'),
        handler: lateHandler,
        timeoutMs: CRON_TICK_INTERVAL_MS,
      };
      const runner = new CronRunner([job], sink);

      runner.tick();
      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);

      for (let i = 0; i < 12; i++) {
        runner.tick();
      }
      expect(auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_STUCK)).toHaveLength(1);

      resolveFn();
      await vi.advanceTimersByTimeAsync(0);

      const recoveredAudits = auditCalls(sink, CRON_AUDIT_EVENTS.HANDLER_RECOVERED_AFTER_STUCK);
      expect(recoveredAudits.length).toBe(1);
      expect(recoveredAudits[0]).toContain('job=recover-job');
      const runKeyCol = recoveredAudits[0]!.find(col => String(col).startsWith('run_key='));
      expect(runKeyCol).toBeDefined();
      expect(String(runKeyCol)).not.toContain('NaN');

      // 自然换到下一 interval block 后公开调度准入恢复，无需手删内部键
      vi.setSystemTime(NEXT_INTERVAL_BLOCK_TIME);
      runner.tick();
      expect(lateHandler).toHaveBeenCalledTimes(2);
      resolveFn();
      await vi.advanceTimersByTimeAsync(0);
    });
  });
});
