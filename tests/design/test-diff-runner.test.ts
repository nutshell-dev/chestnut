import { afterEach, describe, expect, it, vi } from 'vitest';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
// The production runner is plain ESM so Node can execute it without a TS loader.
// @ts-expect-error No declaration file is intentionally emitted for this CLI module.
import { parseNameStatus, resolveMergeScope, runDiff } from '../../scripts/test-diff.mjs';
// @ts-expect-error No declaration file is intentionally emitted for this CLI module.
import { supplementalSelection } from '../../scripts/test-diff-rules.mjs';
import {
  cleanupTempDirSync,
  createTrackedTempDirSync,
} from '../utils/temp.js';
import { getHostTmpDir, getRunRoot } from '../utils/run-root.js';
import {
  INVARIANTS,
  GIT_ENV,
  git,
  head,
  commitFile,
  createFeatureCommit,
  expectTiming,
  createProcessHarness,
} from './test-diff-fixture.js';

const INTEGRATION_PROJECTS = ['integration-process', 'integration-io'];
const tempDirs: string[] = [];
let baseTemplateRepoDir: string | undefined;
afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) cleanupTempDirSync(tempDir);
});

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

  it('preserves failed assertion details in the receipt report', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/assertion-failure.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: 'tests/design/selected.test.ts', projectName: 'fast' }],
      testStatus: 1,
    });
    const file = path.resolve(cwd, 'tests/design/selected.test.ts');
    const baseSpawn = harness.spawn;
    const receipt = runDiff({
      cwd,
      env: GIT_ENV,
      tempRoot: path.dirname(cwd),
      now: harness.now,
      spawn: (command, args, options) => {
        const result = baseSpawn(command, args, options);
        const outputArg = args.find(arg => arg.startsWith('--outputFile='));
        if (outputArg && args.includes('run') && !args.includes('list')) {
          writeFileSync(outputArg.slice('--outputFile='.length), JSON.stringify({
            numPassedTests: 0,
            numFailedTests: 1,
            numPendingTests: 0,
            numTodoTests: 0,
            numTotalTests: 1,
            success: false,
            testResults: [{
              name: file,
              status: 'failed',
              assertionResults: [{
                fullName: 'suite > failing case',
                title: 'failing case',
                status: 'failed',
                failureMessages: ['AssertionError: expected 1 to be 2'],
              }],
            }],
          }));
        }
        return result;
      },
    });
    expect(receipt.outcome).toBe('failed');
    expect(receipt.executions[0].execution.report.failures).toEqual([
      {
        file,
        test: 'suite > failing case',
        messages: ['AssertionError: expected 1 to be 2'],
      },
    ]);
  });

  it('preserves suite-level failure messages when no assertion failed', () => {
    const cwd = createRepository();
    createFeatureCommit(cwd, 'docs/suite-failure.md');
    const harness = createProcessHarness(cwd, {
      graph: [{ file: 'tests/design/selected.test.ts', projectName: 'fast' }],
      testStatus: 1,
    });
    const file = path.resolve(cwd, 'tests/design/selected.test.ts');
    const baseSpawn = harness.spawn;
    const receipt = runDiff({
      cwd,
      env: GIT_ENV,
      tempRoot: path.dirname(cwd),
      now: harness.now,
      spawn: (command, args, options) => {
        const result = baseSpawn(command, args, options);
        const outputArg = args.find(arg => arg.startsWith('--outputFile='));
        if (outputArg && args.includes('run') && !args.includes('list')) {
          writeFileSync(outputArg.slice('--outputFile='.length), JSON.stringify({
            numPassedTests: 0,
            numFailedTests: 0,
            numPendingTests: 0,
            numTodoTests: 0,
            numTotalTests: 0,
            success: false,
            testResults: [{
              name: file,
              status: 'failed',
              message: 'SyntaxError: import failed',
              assertionResults: [],
            }],
          }));
        }
        return result;
      },
    });
    expect(receipt.outcome).toBe('failed');
    expect(receipt.executions[0].execution.report.failures).toEqual([
      {
        file,
        test: '(suite)',
        messages: ['SyntaxError: import failed'],
      },
    ]);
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
