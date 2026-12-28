/**
 * handler invariants — mechanical merge of the following source files
 * (no assertion logic changed):
 *  - handler-sync-throw.test.ts
 *  - handler-signal-cascade-invariant.test.ts
 *  - handler-real-abort.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CronRunner, CRON_TICK_INTERVAL_MS, type CronJob } from '../../../src/foundation/cron/index.js';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import * as path from 'path';
import { fileURLToPath } from 'node:url';

describe('handler-sync-throw', () => {
  describe('CronRunner handler sync throw', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: new Date(2026, 3, 21, 10, 30, 0) });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    // @verifies Cron-ISOLATE
    it('handler sync throw 转 reject 写 JOB_ERROR，且同 tick 后续任务仍执行、同周期不重试', async () => {
      const handler = vi.fn(() => {
        throw new Error('sync');
      });
      const sibling = vi.fn(async () => {});
      const sink = { write: vi.fn() };
      const runner = new CronRunner([
        {
          name: 'sync-throw',
          enabled: true,
          schedule: { type: 'hourly' },
          handler,
        },
        {
          name: 'sibling',
          enabled: true,
          schedule: { type: 'hourly' },
          handler: sibling,
        },
      ], sink);

      runner.tick();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(sibling).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(sink.write).toHaveBeenCalledWith(
        CRON_AUDIT_EVENTS.JOB_ERROR,
        'job=sync-throw',
        expect.stringMatching(/^run_key=/),
        'error=sync',
      );

      runner.tick();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(sibling).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date(2026, 3, 21, 11, 30, 0));
      runner.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(sibling).toHaveBeenCalledTimes(2);

      const final = await runner.stop();
      expect(final).toMatchObject({ work: 'quiesced', pending: [] });
    });
  });
});

describe('handler-signal-cascade-invariant', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, '../../..');

  /**
   * cron handler signal cascade invariant (phase 1266 r135 B fork)
   *
   * #1 NEW handler arrow without signal param ratchet 已迁 ESLint custom rule
   * `chestnut-custom/no-cron-handler-without-signal` (phase 423).
   *
   * 本 file 仅留 positive presence checks #2 + #3:
   *   #2 runXxx fn opts interface contains `signal?: AbortSignal`
   *   #3 dream-trigger handler wires signal
   */
  describe('cron handler signal cascade positive checks (phase 423 缩 vitest)', () => {
    it('all cron jobs runXxx fn must accept signal in opts type', () => {
      // phase 697 Step A: cron 物理迁 src/core/cron/ → src/foundation/cron/
      const jobsDir = path.join(repoRoot, 'src', 'foundation', 'cron', 'jobs');
      const contractJobsDir = path.join(repoRoot, 'src', 'core', 'contract', 'jobs');

      const jobFiles = [
        ...(existsSync(jobsDir) ? readdirSync(jobsDir) : [])
          .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
          .map(f => path.join(jobsDir, f)),
        ...readdirSync(contractJobsDir)
          .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
          .map(f => path.join(contractJobsDir, f)),
      ];

      const violations: string[] = [];

      for (const filePath of jobFiles) {
        const src = readFileSync(filePath, 'utf-8');
        const fileName = path.basename(filePath);

        // Skip files that don't export a runXxx function or Options interface
        const hasRunFn = /export\s+(async\s+)?function\s+run\w+\s*\(/.test(src);
        if (!hasRunFn) continue;

        // Check that the Options interface contains signal?: AbortSignal
        if (!/signal\?\s*:\s*AbortSignal/.test(src)) {
          violations.push(fileName);
        }
      }

      expect(
        violations,
        `Missing signal?: AbortSignal in opts interface for: ${violations.join(', ')}`,
      ).toEqual([]);
    });

  });
});

describe('handler-real-abort', () => {
  /**
   * Phase 1232 r132 C: per-job AbortController + 真 abort verify
   *
   * 反向证明：
   *   1. timeout 触发后 controller.abort() 真 fire (signal.aborted === true)
   *   2. stuck watchdog 路径后 handler 未真实结束前跨周期仍不重入
   *   3. late settle 后下一小时可自然再次调度
   *   4. normal complete 后下一小时可自然再次调度
   */

  function makeMockSink() {
    return { write: vi.fn() };
  }

  describe('cron handler real abort (phase 1232 r132 C)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: new Date(2026, 5, 25, 10, 0, 0) });
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    // @verifies Cron-ABORT
    it('timeout 路径真 abort signal + audit HANDLER_ABORTED context=timeout', async () => {
      const sink = makeMockSink();
      let capturedSignal: AbortSignal | undefined;
      let overTimeoutRelease!: () => void;
      const slowHandler = vi.fn(async (signal?: AbortSignal) => {
        capturedSignal = signal;
        await new Promise<void>(r => { overTimeoutRelease = r; });
      });
      const job: CronJob = {
        name: 'slow-job',
        enabled: true,
        schedule: { type: 'hourly' },
        timeoutMs: CRON_TICK_INTERVAL_MS,
        handler: slowHandler,
      };
      const runner = new CronRunner([job], sink);
      runner.tick();
      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);

      expect(capturedSignal?.aborted).toBe(true);
      expect(sink.write).toHaveBeenCalledWith(
        CRON_AUDIT_EVENTS.HANDLER_TIMEOUT,
        'job=slow-job',
        expect.stringMatching(/^run_key=/),
        `timeout_ms=${CRON_TICK_INTERVAL_MS}`,
      );
      expect(sink.write).toHaveBeenCalledWith(
        CRON_AUDIT_EVENTS.HANDLER_ABORTED,
        'job=slow-job',
        expect.stringMatching(/^run_key=/),
        'context=timeout',
      );

      // 取消请求不等于终止证明：未真实 settle 前跨小时 tick 仍不重入
      vi.setSystemTime(new Date(2026, 5, 25, 11, 0, 0));
      runner.tick();
      expect(slowHandler).toHaveBeenCalledTimes(1);

      overTimeoutRelease();
      const final = await runner.stop();
      expect(final).toMatchObject({ work: 'quiesced', pending: [] });
    });

    it('stuck watchdog 路径 audit HANDLER_STUCK + 未 settle 前跨周期仍阻塞', async () => {
      const sink = makeMockSink();
      const stuckHandler = vi.fn(() => new Promise<void>(() => {}));
      const job: CronJob = {
        name: 'stuck-job',
        enabled: true,
        schedule: { type: 'hourly' },
        timeoutMs: CRON_TICK_INTERVAL_MS,
        handler: stuckHandler,
      };
      const runner = new CronRunner([job], sink);
      runner.tick();
      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);
      for (let i = 0; i < 12; i++) runner.tick();

      const stuckEvents = sink.write.mock.calls.filter(
        call => call[0] === CRON_AUDIT_EVENTS.HANDLER_STUCK
      );
      expect(stuckEvents).toHaveLength(1);
      expect(stuckEvents[0]).toContain('job=stuck-job');
      expect(stuckEvents[0]).toContain(`timeout_ms=${CRON_TICK_INTERVAL_MS}`);

      vi.setSystemTime(new Date(2026, 5, 25, 11, 0, 0));
      runner.tick();
      expect(stuckHandler).toHaveBeenCalledTimes(1);

      const snapshot = runner.requestStop().snapshot();
      expect(snapshot.work).toBe('active');
      expect(snapshot.pending[0]).toContain('job=stuck-job;run_key=');
    });

    it('late settle 路径真实收尾后下一小时自然恢复调度', async () => {
      const sink = makeMockSink();
      let resolveHandler: () => void = () => {};
      const lateHandler = vi.fn(() => new Promise<void>(r => { resolveHandler = r; }));
      const job: CronJob = {
        name: 'late-job',
        enabled: true,
        schedule: { type: 'hourly' },
        timeoutMs: CRON_TICK_INTERVAL_MS,
        handler: lateHandler,
      };
      const runner = new CronRunner([job], sink);
      runner.tick();
      await vi.advanceTimersByTimeAsync(CRON_TICK_INTERVAL_MS);
      resolveHandler();
      await vi.advanceTimersByTimeAsync(0);

      expect(sink.write).toHaveBeenCalledWith(
        CRON_AUDIT_EVENTS.JOB_LATE_SETTLED,
        'job=late-job',
        expect.stringMatching(/^run_key=/),
        expect.stringMatching(/^late_settle_ms=/),
      );

      vi.setSystemTime(new Date(2026, 5, 25, 11, 0, 0));
      runner.tick();
      expect(lateHandler).toHaveBeenCalledTimes(2);
      resolveHandler();
      await vi.advanceTimersByTimeAsync(0);
      const final = await runner.stop();
      expect(final).toMatchObject({ work: 'quiesced', pending: [] });
    });

    it('normal complete 路径真实收尾后下一小时自然恢复调度', async () => {
      const sink = makeMockSink();
      let releaseFast: () => void = () => {};
      const fastHandler = vi.fn(() => new Promise<void>(r => { releaseFast = r; }));
      const job: CronJob = {
        name: 'fast-job',
        enabled: true,
        schedule: { type: 'hourly' },
        handler: fastHandler,
      };
      const runner = new CronRunner([job], sink);
      runner.tick();
      releaseFast();
      await vi.advanceTimersByTimeAsync(0);

      vi.setSystemTime(new Date(2026, 5, 25, 11, 0, 0));
      runner.tick();
      expect(fastHandler).toHaveBeenCalledTimes(2);
      releaseFast();
      await vi.advanceTimersByTimeAsync(0);
      const final = await runner.stop();
      expect(final).toMatchObject({ work: 'quiesced', pending: [] });
      expect(sink.write.mock.calls.filter(call => call[0] === CRON_AUDIT_EVENTS.HANDLER_TIMEOUT)).toHaveLength(0);
    });
  });
});
