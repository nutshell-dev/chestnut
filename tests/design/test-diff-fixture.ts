import { expect } from 'vitest';
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const INVARIANTS = 'tests/design/invariants.test.ts';

export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Diff Runner Test',
  GIT_AUTHOR_EMAIL: 'diff-runner@example.test',
  GIT_COMMITTER_NAME: 'Diff Runner Test',
  GIT_COMMITTER_EMAIL: 'diff-runner@example.test',
};

export function git(cwd: string, ...args: string[]): string {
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

export function head(cwd: string, ref = 'HEAD'): string {
  return git(cwd, 'rev-parse', ref);
}

export function commitFile(cwd: string, file: string, content: string, message = `change ${file}`): string {
  const absolute = path.join(cwd, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-m', message);
  return head(cwd);
}

export function createFeatureCommit(cwd: string, file: string, content = `${file}\n`): { base: string; head: string } {
  const base = head(cwd);
  git(cwd, 'checkout', '-b', 'feature');
  commitFile(cwd, file, content);
  return { base, head: head(cwd) };
}

interface GraphEntry {
  file: string;
  projectName: string;
}

export interface TimingStage {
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

export function expectTiming(timing: TimingReceipt, names: TimingStage['name'][], thrown: number[] = []) {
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

export type Spawn = (command: string, args: string[], options: SpawnSyncOptions) => ProcessResult;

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

export function createProcessHarness(cwd: string, options: HarnessOptions = {}): {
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
