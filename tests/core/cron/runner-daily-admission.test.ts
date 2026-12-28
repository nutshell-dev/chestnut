import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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

const execFileAsync = promisify(execFile);

/**
 * vitest fast project 运行在 `pool: 'threads'`（且 `isolate: false`）worker 线程中；实测 Node 22
 * worker 内运行时改写 `process.env.TZ` 不会刷新线程 C 时区缓存。为保证按真实时区与 tzdata 计算
 * `getHours()/getDate()`，在固定 `TZ` 环境变量的独立 Node 主进程子进程中直接加载 runner.ts 执行。
 */
async function runDailyScenarioInTimezone(
  tz: string,
  dailyTime: string,
  isoTicks: readonly string[],
): Promise<{ counts: number[]; utcDates: string[] }> {
  const runnerUrl = new URL('../../../src/foundation/cron/runner.ts', import.meta.url).href;
  const script = `
import { registerHooks } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith('file://')) {
      const tsPath = fileURLToPath(new URL(specifier, context.parentURL)).replace(/\\.js$/, '.ts');
      if (existsSync(tsPath)) return { url: pathToFileURL(tsPath).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/src/')) {
      const source = readFileSync(fileURLToPath(url), 'utf8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: fileURLToPath(url),
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { CronRunner, parseSchedule } = await import(${JSON.stringify(runnerUrl)});
const RealDate = Date;
let currentMs = RealDate.parse('2026-01-01T00:00:00Z');
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length === 0 ? [currentMs] : args)); }
  static now() { return currentMs; }
};
let calls = 0;
const schedule = parseSchedule('daily:' + ${JSON.stringify(dailyTime)});
const runner = new CronRunner(
  [{ name: 'tz-daily', enabled: true, schedule, handler: async () => { calls += 1; } }],
  { write() {} },
);
const counts = [];
const utcDates = [];
try {
  for (const iso of ${JSON.stringify(isoTicks)}) {
    currentMs = RealDate.parse(iso);
    runner.tick();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    counts.push(calls);
    utcDates.push(new RealDate(currentMs).toISOString().slice(0, 10));
  }
} finally {
  await runner.requestStop().completion;
}
process.stdout.write(JSON.stringify({ counts, utcDates }));
`;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: tz },
  });
  return JSON.parse(stdout) as { counts: number[]; utcDates: string[] };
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
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // @verifies Cron-DAY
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

  // @verifies Cron-DAY
  it('D02: reaches target once and does not repeat later the same local day (UTC day boundary included)', async () => {
    // Asia/Shanghai 06:00 = UTC 前一日 22:00、08:00 = UTC 当日 00:00，确保真实跨过 UTC 日界。
    const { counts, utcDates } = await runDailyScenarioInTimezone('Asia/Shanghai', '06:00', [
      '2026-12-05T21:00:00Z', // 本地 12-06 05:00（UTC 12-05）
      '2026-12-05T21:01:00Z', // 本地 12-06 05:01
      '2026-12-05T21:59:59Z', // 本地 12-06 05:59:59
      '2026-12-05T22:00:00Z', // 本地 12-06 06:00（UTC 仍为 12-05）
      '2026-12-05T22:00:01Z', // 本地 12-06 06:00:01
      '2026-12-05T22:10:00Z', // 本地 12-06 06:10
      '2026-12-06T00:00:00Z', // 本地 12-06 08:00（UTC 已进入 12-06，跨 UTC 日界）
      '2026-12-06T15:59:00Z', // 本地 12-06 23:59
    ]);
    expect(utcDates[3]).toBe('2026-12-05');
    expect(utcDates[6]).toBe('2026-12-06');
    expect(counts).toEqual([0, 0, 0, 1, 1, 1, 1, 1]);
  });

  // @verifies Cron-DAY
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

  // @verifies Cron-DAY
  // @verifies Cron-RESTART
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

  // @verifies Cron-DAY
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

  // @verifies Cron-DAY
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

  // @verifies Cron-NO-OVERLAP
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

  // @verifies Cron-ELIGIBLE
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

  // @verifies Cron-ELIGIBLE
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

  // @verifies Cron-ELIGIBLE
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

  // @verifies Cron-DAY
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

  // @verifies Cron-DST
  it('D10a: DST spring-forward skips target hour and runs on the first eligible tick after the jump', async () => {
    // 2026-03-08 纽约 02:00 EST 跳至 03:00 EDT：02:30 当日不存在。
    const { counts } = await runDailyScenarioInTimezone('America/New_York', '02:30', [
      '2026-03-08T06:59:00Z', // 本地 01:59 EST
      '2026-03-08T07:00:00Z', // 本地 03:00 EDT（跳变后首个合格时刻）
      '2026-03-08T07:01:00Z', // 本地 03:01 EDT
      '2026-03-09T06:30:00Z', // 次日 02:30 EDT
    ]);
    expect(counts).toEqual([0, 1, 1, 2]);
  });

  // @verifies Cron-DST
  it('D10b: DST fall-back repeated hour belongs to the same local day and does not double-fire', async () => {
    // 2026-11-01 纽约 01:00 EDT 回拨至 01:00 EST：01:30 出现两次。
    const { counts } = await runDailyScenarioInTimezone('America/New_York', '01:30', [
      '2026-11-01T05:29:00Z', // 首次 01:29 EDT
      '2026-11-01T05:30:00Z', // 首次 01:30 EDT
      '2026-11-01T06:30:00Z', // 回拨后第二次 01:30 EST
      '2026-11-02T06:30:00Z', // 次日 01:30 EST
    ]);
    expect(counts).toEqual([0, 1, 1, 2]);
  });
});
