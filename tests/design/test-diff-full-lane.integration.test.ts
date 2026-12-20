import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs, { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// The production runner is plain ESM so Node can execute it without a TS loader.
// @ts-expect-error No declaration file is intentionally emitted for this CLI module.
import { runDiff } from '../../scripts/test-diff.mjs';
import { runChildProcess } from '../utils/child-process.js';
import { cleanupTempDir, createScopedTempDirSync, getTrackedDirs } from '../utils/temp.js';
import {
  INVARIANTS,
  GIT_ENV,
  git,
  head,
  commitFile,
  createFeatureCommit,
  expectTiming,
  createProcessHarness,
  type Spawn,
} from './test-diff-fixture.js';

const VITEST_MODULE = fileURLToPath(import.meta.resolve('vitest'));
const VITEST_CLI = path.resolve(path.dirname(VITEST_MODULE), '../vitest.mjs');
// The outer test also owns fixture setup, Git operations and receipt checks.
const FULL_LANE_SUBPROCESS_TIMEOUT_MS = 15_000;
const FULL_LANE_TEST_TIMEOUT_MS = 20_000;
const TIMING_CLI_PROCESS_MS = 3 * FULL_LANE_SUBPROCESS_TIMEOUT_MS;
const TIMING_CLI_RUNNER_MS = TIMING_CLI_PROCESS_MS
  + FULL_LANE_TEST_TIMEOUT_MS - FULL_LANE_SUBPROCESS_TIMEOUT_MS;
const TEST_DIFF_RUNNER = fileURLToPath(new URL('../../scripts/test-diff.mjs', import.meta.url));

async function withLane(signal: AbortSignal, exercise: (dir: string) => Promise<void>) {
  signal.throwIfAborted();
  const { dir, retention } = createScopedTempDirSync('diff-timing-cli-');
  try {
    await exercise(dir);
    signal.throwIfAborted();
    retention.complete();
    await cleanupTempDir(dir);
    if (fs.existsSync(dir) || getTrackedDirs().has(dir)) {
      throw new Error('diff fixture not released ' + dir);
    }
  } catch (error) {
    try {
      retention.retain({ code: 'diff_timing_cli_failed', error });
    } catch (recordError) {
      throw new AggregateError([error, recordError], 'diff fixture retention failed at ' + dir, {
        cause: error,
      });
    }
    throw error;
  }
}

function initLaneRepo(dir: string): string {
  const cwd = path.join(realpathSync(dir), 'repo');
  mkdirSync(cwd);
  git(cwd, 'init', '--initial-branch=main');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  commitFile(cwd, 'README.md', 'base\n', 'base');
  return cwd;
}

function createRealFullLaneFixture(dir: string): string {
  const cwd = initLaneRepo(dir);
  commitFile(cwd, 'package.json', `${JSON.stringify({
    private: true,
    type: 'module',
    scripts: { 'test:preflight': `node ${JSON.stringify(VITEST_CLI)} run` },
  }, null, 2)}\n`, 'fixture package');
  commitFile(cwd, INVARIANTS, [
    `import { expect, it } from ${JSON.stringify(VITEST_MODULE)};`,
    "it('runs through the real pnpm and Vitest path', () => { expect(1).toBe(1); });",
    '',
  ].join('\n'), 'fixture test');
  createFeatureCommit(cwd, '.config/vitest.config.ts', [
    "export default { test: { include: ['tests/**/*.test.ts'] } };",
    '',
  ].join('\n'));
  return cwd;
}

function executeRealFullLane(cwd: string, injectOldSeparator = false) {
  const harness = createProcessHarness(cwd, {
    graph: [{ file: INVARIANTS, projectName: 'fast' }],
  });
  const spawn: Spawn = (command, args, options) => {
    if (command === 'pnpm' && args[0] === 'run' && args[1] === 'test:preflight') {
      const invoked = injectOldSeparator ? [...args.slice(0, 2), '--', ...args.slice(2)] : args;
      return spawnSync(command, invoked, { ...options, timeout: FULL_LANE_SUBPROCESS_TIMEOUT_MS });
    }
    return harness.spawn(command, args, options);
  };
  return runDiff({ cwd, env: GIT_ENV, spawn, tempRoot: path.dirname(cwd) });
}

async function executeRealTimingCli(
  options: { failTest?: boolean; failCleanup?: boolean },
  signal: AbortSignal,
  dir: string,
) {
  const cwd = path.join(dir, 'repo');
  const temp = path.join(dir, 'temp');
  mkdirSync(cwd);
  mkdirSync(temp);
  git(cwd, 'init', '--initial-branch=main');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  commitFile(cwd, 'README.md', 'base\n', 'base');
  const base = head(cwd);
  mkdirSync(path.join(cwd, 'node_modules/.bin'), { recursive: true });
  fs.symlinkSync(VITEST_CLI, path.join(cwd, 'node_modules/.bin/vitest'));
  fs.appendFileSync(path.join(cwd, '.git/info/exclude'), '\nnode_modules\n');
  git(cwd, 'checkout', '-b', 'feature');
  commitFile(cwd, 'package.json', `${JSON.stringify({
    private: true,
    type: 'module',
    scripts: {
      build: 'node -e "process.exit(0)"',
      'test:preflight': `node ${JSON.stringify(VITEST_CLI)} run --config .config/vitest.config.ts`,
    },
  }, null, 2)}\n`, 'fixture package');
  commitFile(cwd, '.config/vitest.config.ts', [
    "export default { test: { name: 'fast', include: ['tests/**/*.test.ts'], maxWorkers: 1, fileParallelism: false } };",
    '',
  ].join('\n'), 'fixture config');
  commitFile(cwd, INVARIANTS, [
    `import { expect, it } from ${JSON.stringify(VITEST_MODULE)};`,
    `it('runs through the real Node CLI', () => { expect(${options.failTest ? 0 : 1}).toBe(1); });`,
    '',
  ].join('\n'), 'fixture test');

  let preload: string | undefined;
  if (options.failCleanup) {
    preload = path.join(dir, 'cleanup-inject.mjs');
    writeFileSync(preload, [
      "import fs from 'node:fs';",
      'const original = fs.rmSync;',
      'fs.rmSync = function (file, options) {',
      `  if (String(file).startsWith(${JSON.stringify(path.join(temp, 'chestnut-test-diff-'))})) {`,
      "    throw Object.assign(new Error('cleanup generic failure'), { code: 'EACCES' });",
      '  }',
      '  return original(file, options);',
      '};',
      '',
    ].join('\n'));
  }
  const result = await runChildProcess(process.execPath, [
    TEST_DIFF_RUNNER, '--base', base, '--head', 'HEAD',
  ], {
    cwd,
    env: {
      ...GIT_ENV,
      TMPDIR: temp,
      pnpm_config_verify_deps_before_run: 'false',
      ...(preload ? { NODE_OPTIONS: `--import=${JSON.stringify(preload)}` } : {}),
    },
    timeoutMs: TIMING_CLI_PROCESS_MS,
    signal,
  });
  expect(result.status).toBe(options.failTest || options.failCleanup ? 1 : 0);
  expect(result.error).toBeUndefined();
  expect(result.errors).toEqual([]);
  expect(result.outputTruncated).toBe(false);
  expect(result.directChild.state).toBe('exited');
  expect(result.stdio).toBe('closed');
  const receipt = JSON.parse(result.stdout);
  expect(receipt.outcome).toBe(options.failTest || options.failCleanup ? 'failed' : 'passed');
  expectTiming(receipt.timing, ['inputs', 'selection', 'build', 'execution', 'cleanup'],
    options.failCleanup ? [4] : []);
  expect(receipt.executions[0].execution.command).not.toContain('--');
  expect(receipt.executions[0].execution.report.files).toEqual([
    path.join(realpathSync(cwd), INVARIANTS),
  ]);
  if (options.failTest) {
    expect(receipt.reason).toBe('Selected tests failed');
    expect(receipt.executions[0].outcome).toBe('failed');
  } else {
    expect(receipt.executions[0].execution.report).toMatchObject({ passed: 1, total: 1 });
  }
  if (options.failCleanup) {
    expect(receipt.cleanupFailure).toMatchObject({
      error: 'cleanup generic failure', code: 'EACCES',
    });
    expect(fs.existsSync(receipt.cleanupFailure.path)).toBe(true);
  }
  signal.throwIfAborted();
  return receipt;
}

describe('full-lane reporter arguments with real pnpm and Vitest', () => {
  it('creates and consumes a JSON receipt through the real Node CLI', context =>
    withLane(context.signal, async dir => {
      const receipt = await executeRealTimingCli({}, context.signal, dir);
      expect(receipt.outcome).toBe('passed');
      expect(receipt.executions[0].execution.exitCode).toBe(0);
    }), TIMING_CLI_RUNNER_MS);

  it('keeps test and cleanup failures visible in the real CLI receipt', context =>
    withLane(context.signal, async dir => {
      const receipt = await executeRealTimingCli({ failTest: true, failCleanup: true }, context.signal, dir);
      expect(receipt.outcome).toBe('failed');
      expect(receipt.reason).toBe('Selected tests failed');
      expect(receipt.cleanupFailure.code).toBe('EACCES');
    }), TIMING_CLI_RUNNER_MS);

  it('rejects a zero-exit full lane when the old separator suppresses the JSON receipt', context =>
    withLane(context.signal, async dir => {
      const cwd = createRealFullLaneFixture(dir);
      context.signal.throwIfAborted();
      const receipt = executeRealFullLane(cwd, true);
      context.signal.throwIfAborted();
      expect(receipt).toMatchObject({
        outcome: 'failed',
        reason: 'Vitest JSON reporter did not create an output file',
        executions: [{ outcome: 'failed', execution: { exitCode: 0 } }],
      });
    }), FULL_LANE_TEST_TIMEOUT_MS);
});
