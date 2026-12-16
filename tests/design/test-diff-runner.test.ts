import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import fs, { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// The production runner is plain ESM so Node can execute it without a TS loader.
// @ts-expect-error No declaration file is intentionally emitted for this CLI module.
import { parseNameStatus, resolveMergeScope, runDiff } from '../../scripts/test-diff.mjs';
// @ts-expect-error No declaration file is intentionally emitted for this CLI module.
import { supplementalSelection } from '../../scripts/test-diff-rules.mjs';
import {
  cleanupTempDirSync,
  createScopedTempDirSync,
  createTrackedTempDirSync,
  untrackTempDir,
} from '../utils/temp.js';
import { runChildProcess } from '../utils/child-process.js';
import { getHostTmpDir, getRunRoot } from '../utils/run-root.js';

const INVARIANTS = 'tests/design/invariants.test.ts';
const INTEGRATION_PROJECTS = ['integration-process', 'integration-io'];
const VITEST_MODULE = fileURLToPath(import.meta.resolve('vitest'));
const VITEST_CLI = path.resolve(path.dirname(VITEST_MODULE), '../vitest.mjs');
// The outer test also owns fixture setup, Git operations and receipt checks.
const FULL_LANE_SUBPROCESS_TIMEOUT_MS = 15_000;
const FULL_LANE_TEST_TIMEOUT_MS = 20_000;
const TIMING_CLI_PROCESS_MS = 3 * FULL_LANE_SUBPROCESS_TIMEOUT_MS;
const TIMING_CLI_RUNNER_MS = TIMING_CLI_PROCESS_MS
  + FULL_LANE_TEST_TIMEOUT_MS - FULL_LANE_SUBPROCESS_TIMEOUT_MS;
const TEST_DIFF_RUNNER = fileURLToPath(new URL('../../scripts/test-diff.mjs', import.meta.url));
const tempDirs: string[] = [];
let baseTemplateRepoDir: string | undefined;
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Diff Runner Test',
  GIT_AUTHOR_EMAIL: 'diff-runner@example.test',
  GIT_COMMITTER_NAME: 'Diff Runner Test',
  GIT_COMMITTER_EMAIL: 'diff-runner@example.test',
};

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) cleanupTempDirSync(tempDir);
});

function git(cwd: string, ...args: string[]): string {
  // 测试侧构造临时 diff 仓夹具无需物理刷盘，关闭 fsync 加速夹具建库。
  const result = spawnSync('git', ['-c', 'core.fsync=none', ...args], {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function head(cwd: string, ref = 'HEAD'): string {
  return git(cwd, 'rev-parse', ref);
}

function commitFile(cwd: string, file: string, content: string, message = `change ${file}`): string {
  const absolute = path.join(cwd, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-m', message);
  return head(cwd);
}

function getBaseTemplateRepoDir(): string {
  if (baseTemplateRepoDir === undefined) {
    const parent = getRunRoot() ?? getHostTmpDir();
    const root = fs.mkdtempSync(path.join(parent, 'test-diff-base-template-'));
    process.once('exit', () => {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort exit cleanup */ }
    });
    const repo = path.join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '--initial-branch=main');
    git(repo, 'config', 'commit.gpgsign', 'false');
    commitFile(repo, 'README.md', 'base\n', 'base');
    baseTemplateRepoDir = repo;
  }
  return baseTemplateRepoDir;
}

function createRepository(): string {
  const tempDir = createTrackedTempDirSync('test-diff-runner-');
  tempDirs.push(tempDir);
  const cwd = path.join(tempDir, 'repo');
  fs.cpSync(getBaseTemplateRepoDir(), cwd, { recursive: true });
  return cwd;
}

function createFeatureCommit(cwd: string, file: string, content = `${file}\n`): { base: string; head: string } {
  const base = head(cwd);
  git(cwd, 'checkout', '-b', 'feature');
  commitFile(cwd, file, content);
  return { base, head: head(cwd) };
}

function createFastForwardMerge(): { cwd: string; before: string; after: string } {
  const cwd = createRepository();
  const before = head(cwd);
  git(cwd, 'checkout', '-b', 'feature');
  commitFile(cwd, 'first.txt', 'first\n');
  const after = commitFile(cwd, 'second.txt', 'second\n');
  git(cwd, 'checkout', 'main');
  git(cwd, 'merge', '--ff-only', 'feature');
  return { cwd, before, after };
}

function createOrdinaryMerge(): {
  cwd: string;
  initial: string;
  before: string;
  after: string;
  feature: string;
} {
  const cwd = createRepository();
  const initial = head(cwd);
  git(cwd, 'checkout', '-b', 'feature');
  const feature = commitFile(cwd, 'feature.txt', 'feature\n');
  git(cwd, 'checkout', 'main');
  const before = commitFile(cwd, 'main.txt', 'main\n');
  git(cwd, 'merge', '--no-ff', 'feature', '-m', 'merge feature');
  return { cwd, initial, before, after: head(cwd), feature };
}

interface GraphEntry {
  file: string;
  projectName: string;
}

interface TimingStage {
  name: 'inputs' | 'selection' | 'build' | 'execution' | 'cleanup';
  state: 'returned' | 'threw';
  durationMs: number;
  laneIndex?: number;
  kind?: 'files' | 'project' | 'full';
  projectName?: string;
}

interface TimingReceipt {
  schemaVersion: 1;
  clock: 'monotonic';
  totalMs: number;
  stages: TimingStage[];
}

function expectTiming(timing: TimingReceipt, names: TimingStage['name'][], thrown: number[] = []) {
  expect(timing.schemaVersion).toBe(1);
  expect(timing.clock).toBe('monotonic');
  expect(timing.stages.map(stage => stage.name)).toEqual(names);
  for (const [index, stage] of timing.stages.entries()) {
    expect(stage.state).toBe(thrown.includes(index) ? 'threw' : 'returned');
    expect(Number.isFinite(stage.durationMs)).toBe(true);
    expect(stage.durationMs).toBeGreaterThanOrEqual(0);
  }
  expect(Number.isFinite(timing.totalMs)).toBe(true);
  expect(timing.totalMs).toBeGreaterThanOrEqual(
    timing.stages.reduce((sum, stage) => sum + stage.durationMs, 0),
  );
}

interface HarnessOptions {
  graph?: GraphEntry[];
  listStatus?: number;
  malformedList?: boolean;
  spawnError?: boolean;
  spawnThrow?: boolean;
  buildStatus?: number;
  testStatus?: number;
  testStatuses?: number[];
  reporterFiles?: string[];
  reporterPassed?: number;
  omitReporter?: boolean;
  malformedReporter?: boolean;
}

interface ProcessResult {
  status: number | null;
  stdout: string | Buffer;
  stderr: string | Buffer;
  error?: Error;
}

type Spawn = (command: string, args: string[], options: SpawnSyncOptions) => ProcessResult;

function processResult(status: number): ProcessResult {
  return {
    status,
    stdout: '',
    stderr: status === 0 ? '' : `fake pnpm exited ${status}`,
  };
}

function requiredOption(args: string[], prefix: string): string {
  const argument = args.find(arg => arg.startsWith(prefix));
  if (!argument) throw new Error(`Missing ${prefix} in fake pnpm invocation: ${args.join(' ')}`);
  return argument.slice(prefix.length);
}

function createProcessHarness(cwd: string, options: HarnessOptions = {}): {
  commands: string[];
  spawn: Spawn;
  now: () => number;
} {
  const commands: string[] = [];
  let clock = 0;
  let testIndex = 0;
  const spawn: Spawn = (command, args, spawnOptions) => {
    if (command === 'git') {
      clock += 1;
      return spawnSync(command, args, spawnOptions);
    }
    if (command !== 'pnpm') throw new Error(`Unexpected process: ${command}`);
    commands.push(['pnpm', ...args].join(' '));

    if (args[0] === 'exec' && args[1] === 'vitest' && args[2] === 'list') {
      clock += 11;
      if (options.spawnThrow) throw new Error('fake pnpm spawn threw');
      if (options.spawnError) {
        return { ...processResult(1), error: new Error('fake pnpm spawn error') };
      }
      if (options.listStatus !== undefined) return processResult(options.listStatus);
      const outputFile = requiredOption(args, '--json=');
      if (options.malformedList) {
        writeFileSync(outputFile, '{not-json');
        return processResult(0);
      }
      const graph = (options.graph ?? []).map(item => ({
        file: path.resolve(cwd, item.file),
        projectName: item.projectName,
      }));
      writeFileSync(outputFile, JSON.stringify(graph));
      return processResult(0);
    }
    if (args[0] === 'run' && args[1] === 'build') {
      clock += 13;
      return processResult(options.buildStatus ?? 0);
    }

    const isFull = args[0] === 'run' && args[1] === 'test:preflight';
    const isSelectedRun = args[0] === 'exec' && args[1] === 'vitest' && args[2] === 'run';
    if (!isFull && !isSelectedRun) throw new Error(`Unexpected fake pnpm invocation: ${args.join(' ')}`);

    clock += 17;
    const outputFile = requiredOption(args, '--outputFile=');
    if (options.malformedReporter) {
      writeFileSync(outputFile, '{not-json');
    } else if (!options.omitReporter) {
      const selectedFiles = args.filter(arg => arg.startsWith('./')).map(arg => arg.slice(2));
      const files = options.reporterFiles ?? (selectedFiles.length > 0 ? selectedFiles : [INVARIANTS]);
      const passed = options.reporterPassed ?? 1;
      const total = Math.max(1, passed);
      writeFileSync(outputFile, JSON.stringify({
        numPassedTests: passed,
        numFailedTests: 0,
        numPendingTests: passed === 0 ? total : 0,
        numTodoTests: 0,
        numTotalTests: total,
        success: true,
        testResults: files.map(file => ({ name: path.resolve(cwd, file) })),
      }));
    }
    const status = options.testStatuses?.[testIndex] ?? options.testStatus ?? 0;
    testIndex += 1;
    return processResult(status);
  };
  return { commands, spawn, now: () => clock };
}

function executeDiff(cwd: string, harness: ReturnType<typeof createProcessHarness>) {
  return runDiff({
    cwd,
    env: GIT_ENV,
    spawn: harness.spawn,
    tempRoot: path.dirname(cwd),
    now: harness.now,
  });
}

function testCommands(commands: string[]): string[] {
  return commands.filter(command => (
    command.startsWith('pnpm exec vitest run') || command.startsWith('pnpm run test:preflight')
  ));
}

function createRealFullLaneFixture(): string {
  const cwd = realpathSync(createRepository());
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

describe('supplemental differential-test selection', () => {
  it('keeps repository invariants selected for the phase 2244 new vi.mock watchdog counterexample', () => {
    const changed = 'tests/watchdog/new-vi-mock.test.ts';
    expect(supplementalSelection([changed])).toMatchObject({
      files: [INVARIANTS],
      projects: [],
      build: false,
      full: false,
      evidence: [{ rule: 'repository-invariants', paths: [changed], files: [INVARIANTS] }],
    });
  });

  it.each(['src/watchdog.ts', 'dist/watchdog.js'])('selects integration projects and builds for %s', file => {
    expect(supplementalSelection([file])).toMatchObject({
      projects: INTEGRATION_PROJECTS,
      build: true,
      full: false,
    });
  });

  it.each([
    ['configuration', '.config/vitest.config.ts'],
    ['fixture', 'tests/fixtures/watchdog.json'],
    ['unknown non-documentation', 'tools/unknown.yaml'],
  ])('requires full validation for %s changes', (_label, file) => {
    expect(supplementalSelection([file])).toMatchObject({ full: true, build: true });
  });

  it('retains deleted paths and both sides of renamed paths as rule evidence', () => {
    const changes = parseNameStatus(Buffer.from(
      'D\0tests/watchdog/removed.test.ts\0R100\0src/old.ts\0src/new.ts\0',
    ), 'committed');
    const rules = supplementalSelection(changes.flatMap((change: { paths: string[] }) => change.paths));
    expect(rules.files).toEqual([INVARIANTS]);
    expect(rules.projects).toEqual(INTEGRATION_PROJECTS);
    expect(rules.evidence).toContainEqual({
      rule: 'repository-invariants',
      paths: ['tests/watchdog/removed.test.ts', 'src/old.ts', 'src/new.ts'],
      files: [INVARIANTS],
    });
    expect(rules.evidence).toContainEqual({
      rule: 'runtime-or-build-input',
      paths: ['src/old.ts', 'src/new.ts'],
      projects: INTEGRATION_PROJECTS,
      build: true,
    });
  });
});

describe('NUL-delimited Git name-status parsing', () => {
  it('parses deletions and renames without dropping either pathname', () => {
    expect(parseNameStatus(Buffer.from(
      'D\0tests/design/deleted.test.ts\0R087\0tests/design/old.test.ts\0tests/design/new.test.ts\0',
    ), 'committed')).toEqual([
      { source: 'committed', status: 'D', paths: ['tests/design/deleted.test.ts'] },
      {
        source: 'committed',
        status: 'R087',
        oldPath: 'tests/design/old.test.ts',
        newPath: 'tests/design/new.test.ts',
        paths: ['tests/design/old.test.ts', 'tests/design/new.test.ts'],
      },
    ]);
  });
});

describe('post-merge scope resolution with real Git repositories', () => {
  it('covers every commit in a multi-commit fast-forward, not just the final parent', () => {
    const { cwd, before, after } = createFastForwardMerge();
    expect(head(cwd, 'HEAD^')).not.toBe(before);
    expect(resolveMergeScope({ cwd, env: GIT_ENV })).toEqual({ base: before, head: after });
    expect(git(cwd, 'diff', '--name-only', before, after).split('\n')).toEqual([
      'first.txt',
      'second.txt',
    ]);
  });

  it('accepts a fast-forward whose new tip is itself a merge commit', () => {
    const cwd = createRepository();
    const before = head(cwd);
    git(cwd, 'checkout', '-b', 'feature');
    commitFile(cwd, 'first.txt', 'first\n');
    git(cwd, 'checkout', '-b', 'side');
    commitFile(cwd, 'side.txt', 'side\n');
    git(cwd, 'checkout', 'feature');
    git(cwd, 'merge', '--no-ff', 'side', '-m', 'merge side into feature');
    const after = head(cwd);
    git(cwd, 'checkout', 'main');
    git(cwd, 'merge', '--ff-only', 'feature');

    expect(head(cwd, 'HEAD^1')).not.toBe(before);
    expect(resolveMergeScope({ cwd, env: GIT_ENV })).toEqual({ base: before, head: after });
    expect(git(cwd, 'diff', '--name-only', before, after).split('\n')).toEqual([
      'first.txt',
      'side.txt',
    ]);
  });

  it('uses ORIG_HEAD through the actual merged HEAD for an ordinary merge', () => {
    const { cwd, before, after, feature } = createOrdinaryMerge();
    expect(head(cwd, 'HEAD^1')).toBe(before);
    expect(head(cwd, 'HEAD^2')).toBe(feature);
    expect(resolveMergeScope({ cwd, env: GIT_ENV })).toEqual({ base: before, head: after });
    expect(git(cwd, 'diff', '--name-only', before, after)).toBe('feature.txt');
  });

  it('rejects squash merges instead of inventing a merged-tree scope', () => {
    const cwd = createRepository();
    expect(() => resolveMergeScope({ cwd, env: GIT_ENV, hookKind: '1' })).toThrow(
      'squash merge has no merged HEAD',
    );
  });

  it('rejects tracked and untracked dirt after a merge', () => {
    const { cwd } = createFastForwardMerge();
    writeFileSync(path.join(cwd, 'README.md'), 'dirty\n');
    expect(() => resolveMergeScope({ cwd, env: GIT_ENV })).toThrow('tracked or untracked changes');

    git(cwd, 'restore', '--source=HEAD', '--', 'README.md');
    writeFileSync(path.join(cwd, 'untracked.txt'), 'dirty\n');
    expect(() => resolveMergeScope({ cwd, env: GIT_ENV })).toThrow('tracked or untracked changes');
  });

  it('rejects ORIG_HEAD when it does not match the previous HEAD reflog entry', () => {
    const { cwd, initial } = createOrdinaryMerge();
    git(cwd, 'update-ref', 'ORIG_HEAD', initial);
    expect(() => resolveMergeScope({ cwd, env: GIT_ENV })).toThrow(
      'ORIG_HEAD does not match the previous HEAD reflog entry',
    );
  });
});

describe('differential runner with real Git and fake pnpm processes', () => {
  it('returns input timing without creating a temporary directory when there are no changes', () => {
    const cwd = createRepository();
    const harness = createProcessHarness(cwd);
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('no-changes');
    expectTiming(receipt.timing, ['inputs']);
    expect(receipt.timing.stages[0].durationMs).toBe(8);
    expect(receipt.timing.totalMs).toBe(8);
    expect(harness.commands).toEqual([]);
  });

  it('uses main as the default baseline and passes the resolved commit to Vitest list', () => {
    const cwd = createRepository();
    const { base, head: after } = createFeatureCommit(cwd, 'docs/default-base.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: INVARIANTS, projectName: 'fast' }],
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt).toMatchObject({
      outcome: 'passed',
      baseRef: 'main',
      base,
      head: after,
    });
    expect(harness.commands[0]).toContain(`--changed=${base}`);
    expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup']);
    expect(receipt.timing.stages[2]).toMatchObject({ laneIndex: 0, kind: 'files', projectName: 'fast' });
    expect(receipt.timing.stages.map((stage: TimingStage) => stage.durationMs)).toEqual([8, 11, 17, 0]);
    expect(receipt.timing.totalMs).toBe(36);
    expect(testCommands(harness.commands)).toHaveLength(1);
  });

  it('leaves a non-empty change with zero selected tests unverified', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'README.md', 'documentation only\n');
    const harness = createProcessHarness(cwd);
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('unverified');
    expect(receipt.changes.length).toBeGreaterThan(0);
    expect(receipt.reason).toContain('selected no tests');
    expect(receipt.executions).toEqual([]);
    expect(harness.commands).toHaveLength(1);
    expect(testCommands(harness.commands)).toEqual([]);
    expectTiming(receipt.timing, ['inputs', 'selection', 'cleanup']);
    expect(receipt.timing.totalMs).toBe(19);
  });

  it('actually schedules and verifies invariants when the phase 2244 watchdog change has an empty graph', () => {
    const cwd = createRepository();
    createFeatureCommit(
      cwd,
      'tests/watchdog/new-vi-mock.test.ts',
      "import { vi } from 'vitest';\nvi.mock('node:fs');\n",
    );
    const harness = createProcessHarness(cwd, { graph: [] });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('passed');
    expect(receipt.graphSelection).toEqual([]);
    expect(receipt.explicitRules.files).toEqual([INVARIANTS]);
    expect(receipt.lanes).toEqual([expect.objectContaining({
      kind: 'files',
      projectName: 'fast',
      files: [INVARIANTS],
    })]);
    expect(receipt.executions).toHaveLength(1);
    expect(receipt.executions[0].execution.command).toContain(`./${INVARIANTS}`);
    expect(receipt.executions[0].execution.report.files).toEqual([path.resolve(cwd, INVARIANTS)]);
    expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup']);
  });

  it('runs the build before integration lanes selected by a src change', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'src/watchdog.ts', 'export const watchdog = true;\n');
    const harness = createProcessHarness(cwd);
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('passed');
    expect(receipt.build).toEqual({ command: 'pnpm run build', exitCode: 0 });
    const buildIndex = harness.commands.indexOf('pnpm run build');
    const integrationIndex = harness.commands.findIndex(command => (
      command.includes('--project=integration-process')
    ));
    expect(buildIndex).toBeGreaterThanOrEqual(0);
    expect(integrationIndex).toBeGreaterThanOrEqual(0);
    expect(buildIndex).toBeLessThan(integrationIndex);
    expectTiming(receipt.timing, [
      'inputs', 'selection', 'build', 'execution', 'execution', 'execution', 'cleanup',
    ]);
    expect(receipt.timing.stages.slice(3, 6)).toEqual([
      expect.objectContaining({ laneIndex: 0, kind: 'files', projectName: 'fast' }),
      expect.objectContaining({ laneIndex: 1, kind: 'project', projectName: 'integration-process' }),
      expect.objectContaining({ laneIndex: 2, kind: 'project', projectName: 'integration-io' }),
    ]);
    expect(receipt.timing.stages.map((stage: TimingStage) => stage.durationMs)).toEqual([
      8, 11, 13, 17, 17, 17, 0,
    ]);
    expect(receipt.timing.totalMs).toBe(83);
  });

  it('does not run selected tests after a build failure', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'src/watchdog.ts', 'export const watchdog = true;\n');
    const harness = createProcessHarness(cwd, { buildStatus: 1 });
    const receipt = executeDiff(cwd, harness);
    expect(receipt).toMatchObject({
      outcome: 'failed',
      build: { command: 'pnpm run build', exitCode: 1 },
      executions: [],
    });
    expect(receipt.reason).toContain('Build failed');
    expect(testCommands(harness.commands)).toEqual([]);
    expectTiming(receipt.timing, ['inputs', 'selection', 'build', 'cleanup']);
    expect(receipt.timing.totalMs).toBe(32);
  });

  it('does not turn a nonzero selected-test execution into a green receipt', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/execution.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: 'tests/design/selected.test.ts', projectName: 'fast' }],
      testStatus: 1,
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.reason).toBe('Selected tests failed');
    expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup']);
  });

  it('fails verification when the JSON reporter creates no output file', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/missing-reporter.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: 'tests/design/selected.test.ts', projectName: 'fast' }],
      omitReporter: true,
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.reason).toContain('did not create an output file');
    expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup']);
  });

  it('keeps execution timing when the reporter JSON is malformed', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/invalid-reporter.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: 'tests/design/selected.test.ts', projectName: 'fast' }],
      malformedReporter: true,
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.reason).toContain('Cannot parse Vitest reporter JSON');
    expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup']);
  });

  it('does not accept a reporter receipt that omits a selected file', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/missing-file.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: 'tests/design/selected.test.ts', projectName: 'fast' }],
      reporterFiles: [INVARIANTS],
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('unverified');
    expect(receipt.reason).toContain('tests/design/selected.test.ts');
    expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup']);
  });

  it('does not accept a successful execution with zero passed tests', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/zero-passed.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: 'tests/design/selected.test.ts', projectName: 'fast' }],
      reporterPassed: 0,
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('unverified');
    expect(receipt.reason).toBe('Selected lane executed zero tests');
    expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup']);
  });

  it('executes exactly one full lane and verifies every required file', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, '.config/vitest.config.ts', 'export default {};\n');
    const requiredFiles = [
      'tests/design/a.test.ts',
      'tests/design/b.test.ts',
      INVARIANTS,
    ];
    const harness = createProcessHarness(cwd, {
      graph: [
        { file: 'tests/design/a.test.ts', projectName: 'fast' },
        { file: 'tests/design/b.test.ts', projectName: 'integration-io' },
      ],
      reporterFiles: requiredFiles,
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('passed');
    expect(receipt.lanes).toEqual([expect.objectContaining({
      kind: 'full',
      command: 'test:preflight',
      requiredFiles,
    })]);
    expect(testCommands(harness.commands)).toHaveLength(1);
    expect(testCommands(harness.commands)[0]).toMatch(/^pnpm run test:preflight /);
    expect(receipt.executions).toHaveLength(1);
    expect(receipt.executions[0].execution.report.files).toEqual(
      requiredFiles.map(file => path.resolve(cwd, file)),
    );
    expectTiming(receipt.timing, ['inputs', 'selection', 'build', 'execution', 'cleanup']);
    expect(receipt.timing.stages[3]).toMatchObject({ laneIndex: 0, kind: 'full' });
    expect(receipt.timing.stages[3].projectName).toBeUndefined();
  });

  it('times the full fallback without inventing project metadata', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/argument-fallback.md');
    const longFile = `tests/design/${'a'.repeat(24_100)}.test.ts`;
    const harness = createProcessHarness(cwd, {
      graph: [{ file: longFile, projectName: 'fast' }],
      reporterFiles: [longFile],
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('passed');
    expect(receipt.lanes[0]).toMatchObject({
      kind: 'full', reason: 'selection-arguments-too-long', requiredFiles: [longFile],
    });
    expectTiming(receipt.timing, ['inputs', 'selection', 'build', 'execution', 'cleanup']);
    expect(receipt.timing.stages[3]).toMatchObject({ laneIndex: 0, kind: 'full' });
    expect(receipt.timing.stages[3].projectName).toBeUndefined();
  });

  it('rejects a full-lane receipt that omits one of requiredFiles', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, '.config/vitest.config.ts', 'export default {};\n');
    const harness = createProcessHarness(cwd, {
      graph: [
        { file: 'tests/design/a.test.ts', projectName: 'fast' },
        { file: 'tests/design/b.test.ts', projectName: 'integration-io' },
      ],
      reporterFiles: ['tests/design/a.test.ts', INVARIANTS],
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('unverified');
    expect(receipt.reason).toContain('Reporter did not record selected files: tests/design/b.test.ts');
    expect(testCommands(harness.commands)).toHaveLength(1);
    expect(testCommands(harness.commands)[0]).toMatch(/^pnpm run test:preflight /);
    expectTiming(receipt.timing, ['inputs', 'selection', 'build', 'execution', 'cleanup']);
  });

  it('rejects an unresolvable explicit baseline before invoking Vitest', () => {
    const cwd = createRepository();
    const harness = createProcessHarness(cwd);
    const receipt = runDiff({
      cwd, env: GIT_ENV, spawn: harness.spawn, base: 'missing-base', now: harness.now,
    });
    expect(receipt.outcome).toBe('unverified');
    expect(receipt.reason).toContain('missing-base');
    expect(harness.commands).toEqual([]);
    expectTiming(receipt.timing, ['inputs'], [0]);
  });

  it.each([
    ['a nonzero list exit', { listStatus: 1 }],
    ['malformed list JSON', { malformedList: true }],
    ['a spawn error', { spawnError: true }],
    ['a direct spawn throw', { spawnThrow: true }],
  ])('does not run tests after %s', (_label, options) => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'tests/watchdog/new-vi-mock.test.ts');
    const harness = createProcessHarness(cwd, options);
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('unverified');
    expect(testCommands(harness.commands)).toEqual([]);
    expectTiming(receipt.timing, ['inputs', 'selection', 'cleanup'], [1]);
  });

  it('feeds untracked paths into explicit rules even when HEAD equals main', () => {
    const cwd = createRepository();
    const untracked = 'tests/watchdog/untracked-vi-mock.test.ts';
    mkdirSync(path.dirname(path.join(cwd, untracked)), { recursive: true });
    writeFileSync(path.join(cwd, untracked), "import { vi } from 'vitest';\nvi.mock('node:fs');\n");
    const harness = createProcessHarness(cwd);
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('passed');
    expect(receipt.changes).toContainEqual({ source: 'untracked', status: '??', paths: [untracked] });
    expect(receipt.explicitRules.files).toEqual([INVARIANTS]);
    expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup']);
  });

  it('rejects dirty merge verification without invoking the selection process', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'src/watchdog.ts');
    writeFileSync(path.join(cwd, 'untracked.txt'), 'dirty\n');
    const harness = createProcessHarness(cwd);
    const receipt = runDiff({
      cwd,
      env: GIT_ENV,
      spawn: harness.spawn,
      mergeVerification: true,
      now: harness.now,
    });
    expect(receipt.outcome).toBe('unverified');
    expect(receipt.reason).toContain('requires a clean');
    expect(harness.commands).toEqual([]);
    expectTiming(receipt.timing, ['inputs'], [0]);
  });

  it('stops timing lanes after a later lane fails', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'src/watchdog.ts', 'export const watchdog = true;\n');
    const harness = createProcessHarness(cwd, { testStatuses: [0, 1] });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.reason).toBe('Selected tests failed');
    expect(receipt.executions).toHaveLength(2);
    expectTiming(receipt.timing, [
      'inputs', 'selection', 'build', 'execution', 'execution', 'cleanup',
    ]);
    expect(receipt.timing.stages.slice(3, 5)).toEqual([
      expect.objectContaining({ laneIndex: 0, projectName: 'fast' }),
      expect.objectContaining({ laneIndex: 1, projectName: 'integration-process' }),
    ]);
    expect(testCommands(harness.commands)).toHaveLength(2);
  });

  it('records a temporary-directory creation failure without a cleanup stage', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/temp-create-failure.md');
    const harness = createProcessHarness(cwd);
    const originalMkdtempSync = fs.mkdtempSync;
    const spy = vi.spyOn(fs, 'mkdtempSync').mockImplementation(prefix => {
      if (String(prefix).includes('chestnut-test-diff-')) {
        throw new Error('temporary directory creation failed');
      }
      return originalMkdtempSync(prefix);
    });
    try {
      const receipt = executeDiff(cwd, harness);
      expect(receipt.outcome).toBe('unverified');
      expect(receipt.reason).toBe('temporary directory creation failed');
      expectTiming(receipt.timing, ['inputs', 'selection'], [1]);
      expect(harness.commands).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('returns cleanup timing and failure details after otherwise passing tests', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/cleanup-failure.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: INVARIANTS, projectName: 'fast' }],
    });
    const originalRmSync = fs.rmSync;
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (String(target).includes('chestnut-test-diff-')) {
        throw Object.assign(new Error('cleanup generic failure'), { code: 'EACCES' });
      }
      return originalRmSync(target, options);
    });
    try {
      const receipt = executeDiff(cwd, harness);
      expect(receipt.outcome).toBe('failed');
      expect(receipt.reason).toBe('Temporary directory cleanup failed after verification');
      expect(receipt.cleanupFailure).toMatchObject({
        error: 'cleanup generic failure', code: 'EACCES',
      });
      expect(fs.existsSync(receipt.cleanupFailure.path)).toBe(true);
      expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup'], [3]);
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves a test failure when cleanup also fails', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/double-failure.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: INVARIANTS, projectName: 'fast' }],
      testStatus: 1,
    });
    const originalRmSync = fs.rmSync;
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (String(target).includes('chestnut-test-diff-')) {
        throw Object.assign(new Error('cleanup generic failure'), { code: 'EACCES' });
      }
      return originalRmSync(target, options);
    });
    try {
      const receipt = executeDiff(cwd, harness);
      expect(receipt.outcome).toBe('failed');
      expect(receipt.reason).toBe('Selected tests failed');
      expect(receipt.executions).toHaveLength(1);
      expect(receipt.cleanupFailure).toMatchObject({
        error: 'cleanup generic failure', code: 'EACCES',
      });
      expect(fs.existsSync(receipt.cleanupFailure.path)).toBe(true);
      expectTiming(receipt.timing, ['inputs', 'selection', 'execution', 'cleanup'], [3]);
    } finally {
      spy.mockRestore();
    }
  });

  it('builds before a dependency-graph integration lane even without an explicit integration rule', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/integration-selection.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: 'tests/cli/daemon.test.ts', projectName: 'integration-process' }],
    });
    const receipt = executeDiff(cwd, harness);
    expect(receipt.outcome).toBe('passed');
    expect(receipt.build.exitCode).toBe(0);
    expect(harness.commands.indexOf('pnpm run build')).toBeLessThan(
      harness.commands.findIndex(command => command.startsWith('pnpm exec vitest run')),
    );
    expectTiming(receipt.timing, ['inputs', 'selection', 'build', 'execution', 'cleanup']);
    expect(receipt.timing.stages[3]).toMatchObject({
      laneIndex: 0, kind: 'files', projectName: 'integration-process',
    });
  });
});

async function executeRealTimingCli(
  options: { failTest?: boolean; failCleanup?: boolean },
  signal: AbortSignal,
) {
  const { dir, retention } = createScopedTempDirSync('diff-timing-cli-');
  try {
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
    if (signal.aborted) throw signal.reason;
    fs.rmSync(dir, { recursive: true, force: true });
    untrackTempDir(dir);
    retention.complete();
    return receipt;
  } catch (error) {
    try {
      retention.retain({ code: 'diff_timing_cli_failed', error });
    } catch (recordError) {
      throw new AggregateError([error, recordError], 'timing CLI failure and retention failure');
    }
    throw error;
  }
}

describe('full-lane reporter arguments with real pnpm and Vitest', () => {
  it('creates and consumes a JSON receipt through the real Node CLI', async context => {
    const receipt = await executeRealTimingCli({}, context.signal);
    expect(receipt.outcome).toBe('passed');
    expect(receipt.executions[0].execution.exitCode).toBe(0);
  }, TIMING_CLI_RUNNER_MS);

  it('keeps test and cleanup failures visible in the real CLI receipt', async context => {
    const receipt = await executeRealTimingCli({ failTest: true, failCleanup: true }, context.signal);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.reason).toBe('Selected tests failed');
    expect(receipt.cleanupFailure.code).toBe('EACCES');
  }, TIMING_CLI_RUNNER_MS);

  it('rejects a zero-exit full lane when the old separator suppresses the JSON receipt', () => {
    const cwd = createRealFullLaneFixture();
    const receipt = executeRealFullLane(cwd, true);

    expect(receipt).toMatchObject({
      outcome: 'failed',
      reason: 'Vitest JSON reporter did not create an output file',
      executions: [{ outcome: 'failed', execution: { exitCode: 0 } }],
    });
  }, FULL_LANE_TEST_TIMEOUT_MS);
});
