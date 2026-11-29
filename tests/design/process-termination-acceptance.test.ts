import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/index.js';
import {
  DIRECTED_FILES,
  OWNED_FIXTURE_FILE,
  OWNED_FIXTURE_TEST,
  SCHEMA_VERSION,
  acceptanceExit,
  decodeEvidenceRecord,
  runSuite,
  sealRoot,
  verifyRoot,
} from '../../scripts/process-termination-acceptance.mjs';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../utils/temp.js';
import {
  createCompleteEvidence,
  directedReport as fixtureDirectedReport,
  distManifest as fixtureDistManifest,
  fullReport as fixtureFullReport,
  readJsonFile as readFixtureJson,
  refreshFilesManifestEntry,
  writeJsonFile as writeFixtureJson,
} from './process-termination-acceptance.fixtures.js';

const SHA = '956ef0ba3d720c73eb8ccca4cfe78d9e6cea87e3';
const TREE = 'a'.repeat(40);
const RUN_ID = '7001';
const RUN_ATTEMPT = '1';
const NODE_VERSION = 'v22.22.1';
const EVIDENCE = { version: 1 as const, atMs: 0, facts: [] };
const REPO_ROOT = path.resolve(__dirname, '../..');
const roots: string[] = [];

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function shaOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function distManifest(label: string) {
  return {
    schemaVersion: SCHEMA_VERSION,
    capturedAt: '2026-11-29T00:00:00.000Z',
    exists: true,
    entries: [{ path: 'index.js', type: 'file', size: 4, sha256: shaOf(`dist-${label}`) }],
    errors: [],
  };
}

function runResult(
  suite: 'directed' | 'full',
  platform: 'linux' | 'darwin',
  overrides: Record<string, unknown> = {},
  contextOverrides: Record<string, unknown> = {},
) {
  return {
    schemaVersion: SCHEMA_VERSION,
    suite,
    outDir: `/evidence/${suite}`,
    command: suite === 'directed'
      ? ['pnpm', 'exec', 'vitest', 'run', '--config', '.config/vitest.config.ts',
        ...DIRECTED_FILES, '--reporter=default', '--reporter=json',
        `--outputFile.json=/evidence/${suite}/report.json`]
      : ['pnpm', 'test:run', '--reporter=default', '--reporter=json',
        `--outputFile.json=/evidence/${suite}/report.json`],
    keepTestTmp: suite === 'directed',
    hostTempDir: `/evidence/${suite}/host-temp`,
    startedAt: '2026-11-29T00:00:00.000Z',
    endedAt: '2026-11-29T00:00:01.000Z',
    childCode: 0,
    childSignal: null,
    evidenceErrors: [],
    ...overrides,
    context: {
      git: { head: SHA, tree: TREE, trackedStatus: '' },
      environment: { platform, arch: platform === 'linux' ? 'x64' : 'arm64', release: 'test', type: platform, osVersion: 'test' },
      github: {
        sha: SHA,
        runId: RUN_ID,
        runAttempt: RUN_ATTEMPT,
        workflow: 'Process termination acceptance',
        job: 'acceptance',
        runnerOs: platform === 'linux' ? 'Linux' : 'macOS',
        runnerArch: platform === 'linux' ? 'X64' : 'ARM64',
        runnerEnvironment: 'github-hosted',
        imageOs: null,
      },
      versions: { node: NODE_VERSION, pnpm: '10.28.1', vitest: '4.1.11' },
      lockfile: { path: 'pnpm-lock.yaml', sha256: shaOf('lockfile') },
      errors: [],
      ...contextOverrides,
    },
  };
}

function directedReport(fixtureStatus: 'passed' | 'pending' | 'missing' = 'passed') {
  const results = DIRECTED_FILES.map(file => {
    const isFixture = file === OWNED_FIXTURE_FILE;
    const assertionResults = isFixture && fixtureStatus === 'missing'
      ? []
      : [{
          fullName: isFixture
            ? `stepwise termination with an owned fixture ${OWNED_FIXTURE_TEST}`
            : `${file} passes`,
          status: isFixture ? fixtureStatus : 'passed',
        }];
    return { name: `/repo/${file}`, assertionResults };
  });
  return {
    numTotalTests: DIRECTED_FILES.length,
    numPassedTests: fixtureStatus === 'passed' ? DIRECTED_FILES.length : DIRECTED_FILES.length - 1,
    numFailedTests: 0,
    numPendingTests: fixtureStatus === 'pending' ? 1 : 0,
    numTodoTests: 0,
    success: true,
    testResults: results,
  };
}

function fullReport(skip: 'none' | 'unrelated' | 'target' = 'none') {
  const results = [{
    name: '/repo/tests/foundation/process-exec/termination-state.test.ts',
    assertionResults: [{ fullName: 'state passes', status: 'passed' }],
  }];
  if (skip !== 'none') {
    const file = skip === 'target'
      ? DIRECTED_FILES[0]
      : 'tests/other/unrelated-suite.test.ts';
    results.push({
      name: `/repo/${file}`,
      assertionResults: [{ fullName: 'skipped case', status: 'pending' }],
    });
  }
  return {
    numTotalTests: results.length,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: skip === 'none' ? 0 : 1,
    numTodoTests: 0,
    success: true,
    testResults: results,
  };
}

function writeHostEvidence(root: string): void {
  const scope = path.join(root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope');
  fs.mkdirSync(scope, { recursive: true });
  fs.writeFileSync(path.join(scope, 'manifest.json'), JSON.stringify({ runRoot: scope }));
  const records = [
    { ownership: { pid: 4242, startedAtMs: 1 } },
    { step: { kind: 'complete', outcome: 'gone', checkpoint: 'checkpoint-1', evidence: EVIDENCE } },
    {
      cleanup: {
        kind: 'confirmed_gone',
        retentionState: 'pending_completion',
        attempts: [{ signal: 'SIGKILL', sent: true }],
        observations: [],
        evidenceErrors: [],
      },
    },
  ];
  fs.writeFileSync(
    path.join(scope, 'termination-steps.jsonl'),
    `${records.map(record => JSON.stringify(encodeProcessEvidence(0, [record]))).join('\n')}\n`,
  );
}

interface StageOptions {
  linux?: boolean;
  fixtureStatus?: 'passed' | 'pending' | 'missing';
  childCode?: number;
  actions?: boolean;
  buildAfter?: 'same' | 'changed';
  keepFull?: boolean;
  mixedRunId?: boolean;
  trackedStatus?: string;
  fullSkip?: 'none' | 'unrelated' | 'target';
}

function mutateJson(file: string, mutate: (value: Record<string, unknown>) => void): void {
  const value = readFixtureJson(file) as Record<string, unknown>;
  mutate(value);
  writeFixtureJson(file, value);
}

function stageRoot(options: StageOptions = {}): string {
  const root = createTrackedTempDirSync('acceptance-root-');
  roots.push(root);
  const platform = options.linux ? 'linux' : 'darwin';
  createCompleteEvidence(root, platform, { actions: options.actions !== false });
  if (options.fixtureStatus !== undefined && options.fixtureStatus !== 'passed') {
    writeFixtureJson(path.join(root, 'directed', 'report.json'), fixtureDirectedReport(options.fixtureStatus));
  }
  if (options.childCode !== undefined && options.childCode !== 0) {
    mutateJson(path.join(root, 'directed', 'run-result.json'), value => { value.childCode = options.childCode; });
  }
  if (options.buildAfter === 'changed') {
    writeFixtureJson(path.join(root, 'directed', 'build-after.json'), fixtureDistManifest('changed'));
  }
  if (options.keepFull === true) {
    mutateJson(path.join(root, 'full', 'run-result.json'), value => { value.keepTestTmp = true; });
  }
  if (options.mixedRunId === true) {
    mutateJson(path.join(root, 'full', 'run-result.json'), value => {
      const context = value.context as Record<string, unknown>;
      const github = context.github as Record<string, unknown>;
      github.runId = 'other-run';
    });
  }
  if (options.trackedStatus !== undefined) {
    for (const suite of options.linux ? ['directed', 'full'] : ['directed']) {
      mutateJson(path.join(root, suite, 'run-result.json'), value => {
        const context = value.context as Record<string, unknown>;
        const git = context.git as Record<string, unknown>;
        git.trackedStatus = options.trackedStatus;
        const after = value.sourceAfter as Record<string, unknown>;
        after.trackedStatus = options.trackedStatus;
      });
    }
  }
  if (options.fullSkip !== undefined && options.fullSkip !== 'none') {
    writeFixtureJson(path.join(root, 'full', 'report.json'), fixtureFullReport(options.fullSkip));
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) cleanupTempDirSync(root);
});

function fakeContext(platform: 'linux' | 'darwin' = 'darwin') {
  return {
    git: { head: SHA, tree: TREE, trackedStatus: '' },
    environment: { platform, arch: 'x64', release: 'test', type: platform, osVersion: 'test' },
    github: {
      sha: SHA,
      runId: RUN_ID,
      runAttempt: RUN_ATTEMPT,
      workflow: 'Process termination acceptance',
      job: 'acceptance',
      runnerOs: platform === 'linux' ? 'Linux' : 'macOS',
      runnerArch: 'X64',
      runnerEnvironment: 'github-hosted',
      imageOs: null,
    },
    versions: { node: NODE_VERSION, pnpm: '10.28.1', vitest: '4.1.11' },
    lockfile: { path: 'pnpm-lock.yaml', sha256: shaOf('lockfile') },
    errors: [],
  };
}

function fakeSpawn(captured: Array<Record<string, unknown>>, code = 0) {
  return (command: string, args: string[], options: Record<string, unknown>) => {
    captured.push({ command, args, options });
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from('child stdout\n'));
      child.stderr.emit('data', Buffer.from('child stderr\n'));
      child.emit('close', code, null);
    });
    return child;
  };
}

function cleanSource() {
  return { ...fakeContext().git, errors: [] };
}

function makeRunCwd(): string {
  const cwd = createTrackedTempDirSync('acceptance-cwd-');
  roots.push(cwd);
  fs.mkdirSync(path.join(cwd, 'dist'));
  fs.writeFileSync(path.join(cwd, 'dist', 'index.js'), 'x');
  return cwd;
}

function makeOutDir(): string {
  const parent = createTrackedTempDirSync('acceptance-run-');
  roots.push(parent);
  return path.join(parent, 'out');
}

interface ControlledPlan {
  stdout?: Buffer[];
  stderr?: Buffer[];
  code?: number | null;
  signal?: string | null;
}

function controlledChild(
  plan: ControlledPlan,
  spawns: Array<Record<string, unknown>>,
) {
  return (command: string, args: string[], options: Record<string, unknown>) => {
    spawns.push({ command, args, options });
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => {
      for (const chunk of plan.stdout ?? []) child.stdout.emit('data', chunk);
      for (const chunk of plan.stderr ?? []) child.stderr.emit('data', chunk);
      child.emit('close', plan.code ?? 0, plan.signal ?? null);
    });
    return child;
  };
}

function memoryTarget(options: {
  write?: (chunk: Buffer, cb: (error?: Error) => void, target: EventEmitter) => boolean | void;
} = {}) {
  const target = new EventEmitter() as EventEmitter & {
    bytes: Buffer[];
    write: (chunk: Buffer, cb?: (error?: Error) => void) => boolean;
  };
  target.bytes = [];
  target.write = (chunk, cb) => {
    target.bytes.push(Buffer.from(chunk));
    if (options.write) {
      const result = options.write(chunk, cb ?? (() => undefined), target);
      return result === undefined ? true : result;
    }
    if (cb) cb();
    return true;
  };
  return target;
}

function baseRunIo(overrides: Record<string, unknown> = {}) {
  return {
    stdout: memoryTarget(),
    stderr: memoryTarget(),
    ...overrides,
  };
}

function sealAndVerify(
  root: string,
  platform: 'macOS' | 'Linux' = 'macOS',
  nodeMajor = '22',
) {
  const sealed = sealRoot(root);
  const verified = verifyRoot({ root, sha: SHA, platform, nodeMajor });
  return { sealed, verified };
}

function runResultPath(root: string, suite: 'directed' | 'full' = 'directed'): string {
  return path.join(root, suite, 'run-result.json');
}

function actionFile(root: string): string {
  return path.join(root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl');
}

describe('process termination acceptance evidence', () => {
  it('composes child and evidence failures without hiding either', () => {
    expect(acceptanceExit({ childCode: 0, childSignal: null, evidenceErrors: [], verificationErrors: [] })).toBe(0);
    expect(acceptanceExit({ childCode: 2, childSignal: null, evidenceErrors: [], verificationErrors: [] })).toBe(2);
    expect(acceptanceExit({ childCode: null, childSignal: null, evidenceErrors: [], verificationErrors: [] })).toBe(1);
    expect(acceptanceExit({ childCode: 0, childSignal: 'SIGTERM', evidenceErrors: [], verificationErrors: [] })).toBe(1);
    expect(acceptanceExit({ childCode: 0, childSignal: null, evidenceErrors: [new Error('write')], verificationErrors: [] })).toBe(1);
    expect(acceptanceExit({ childCode: 0, childSignal: null, evidenceErrors: [], verificationErrors: [new Error('verify')] })).toBe(1);
  });

  it('runs suites without real processes and records env, logs and exit facts', async () => {
    const outParent = createTrackedTempDirSync('acceptance-run-');
    roots.push(outParent);
    const cwd = createTrackedTempDirSync('acceptance-cwd-');
    roots.push(cwd);
    fs.mkdirSync(path.join(cwd, 'dist'));
    fs.writeFileSync(path.join(cwd, 'dist', 'index.js'), 'x');
    const captured: Array<Record<string, unknown>> = [];

    const directed = await runSuite({
      suite: 'directed',
      out: path.join(outParent, 'directed'),
      cwd,
      env: {},
      spawnImpl: fakeSpawn(captured),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
    });
    expect(directed.exitCode, JSON.stringify({ errors: directed.result.evidenceErrors, delivery: directed.result.streamDelivery })).toBe(0);
    expect(directed.result.childCode).toBe(0);
    expect(directed.result.keepTestTmp).toBe(true);
    const directedCall = captured[0] as { args: string[]; options: { env: Record<string, string> } };
    expect(directedCall.args).toEqual(expect.arrayContaining(DIRECTED_FILES));
    expect(directedCall.options.env.CHESTNUT_HOST_TMPDIR).toBe(path.join(outParent, 'directed', 'host-temp'));
    expect(directedCall.options.env.CHESTNUT_KEEP_TEST_TMP).toBe('1');
    expect(fs.readFileSync(path.join(outParent, 'directed', 'stdout.log'), 'utf8')).toContain('child stdout');
    expect(fs.readFileSync(path.join(outParent, 'directed', 'stderr.log'), 'utf8')).toContain('child stderr');

    const full = await runSuite({
      suite: 'full',
      out: path.join(outParent, 'full'),
      cwd,
      env: { CHESTNUT_KEEP_TEST_TMP: '1' },
      spawnImpl: fakeSpawn(captured),
      collectContextImpl: () => fakeContext('linux'),
      collectSourceImpl: cleanSource,
    });
    expect(full.exitCode).toBe(0);
    expect(full.result.keepTestTmp).toBe(false);
    const fullCall = captured[1] as { args: string[]; options: { env: Record<string, string> } };
    expect(fullCall.args).toContain('test:run');
    expect(fullCall.options.env.CHESTNUT_KEEP_TEST_TMP).toBeUndefined();
  });

  it('D1-01 persists short writes until the full chunk is delivered', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const spawns: Array<Record<string, unknown>> = [];
    const io = baseRunIo({
      writeSync: (fd: number, buffer: Buffer, offset: number, length: number) =>
        fs.writeSync(fd, buffer, offset, Math.min(2, length)),
    });
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out,
      cwd,
      env: {},
      spawnImpl: controlledChild({ stdout: [Buffer.from('0123456789abcdef')] }, spawns),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      io,
    });
    expect(exitCode).toBe(0);
    expect(fs.readFileSync(path.join(out, 'stdout.log'))).toEqual(Buffer.from('0123456789abcdef'));
    expect((io.stdout as { bytes: Buffer[] }).bytes.toString()).toBe('0123456789abcdef');
    expect(result.streamDelivery.stdout).toMatchObject({
      receivedBytes: 16, persistedBytes: 16, forwardedBytes: 16,
      fileClosed: true, forwardSettled: true,
    });
  });

  it('D1-02 keeps short persisted bytes, full forwarding and the original write error', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const io = baseRunIo({
      writeSync: (() => {
        let calls = 0;
        return (fd: number, buffer: Buffer, offset: number, length: number) => {
          calls += 1;
          if (calls === 1) return fs.writeSync(fd, buffer, offset, Math.min(2, length));
          throw Object.assign(new Error('EIO short write'), { code: 'EIO' });
        };
      })(),
    });
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out,
      cwd,
      env: {},
      spawnImpl: controlledChild({ stdout: [Buffer.from('0123456789abcdef')] }, []),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      io,
    });
    expect(exitCode).toBe(1);
    expect(result.childCode).toBe(0);
    expect(result.streamDelivery.stdout).toMatchObject({
      receivedBytes: 16, persistedBytes: 2, forwardedBytes: 16,
    });
    expect(JSON.stringify(result.evidenceErrors)).toContain('EIO short write');
    expect(fs.readFileSync(path.join(out, 'stdout.log'))).toEqual(Buffer.from('01'));
  });

  it('D1-03 fails a zero-progress write without hanging', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const io = baseRunIo({ writeSync: () => 0 });
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out,
      cwd,
      env: {},
      spawnImpl: controlledChild({ stdout: [Buffer.from('blocked')] }, []),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      io,
    });
    expect(exitCode).toBe(1);
    expect(result.streamDelivery.stdout.persistedBytes).toBe(0);
    expect(JSON.stringify(result.evidenceErrors)).toContain('invalid write progress');
  });

  it('D1-04 does not spawn when a log cannot open and keeps both original errors', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    const openError = Object.assign(new Error('stderr open failed'), { code: 'EIO' });
    const closeError = Object.assign(new Error('stdout close failed'), { code: 'EIO' });
    const spawnImpl = vi.fn();
    const io = baseRunIo({
      openSync: (file: string, flags: string) => {
        if (String(file).endsWith('stderr.log')) throw openError;
        return realOpen(file, flags);
      },
      closeSync: (fd: number) => {
        realClose(fd);
        throw closeError;
      },
    });
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out,
      cwd,
      env: {},
      spawnImpl,
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      io,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(exitCode).toBe(1);
    expect(result.state).toBe('not_started');
    expect(JSON.stringify(result.evidenceErrors)).toContain('stderr open failed');
    expect(JSON.stringify(result.evidenceErrors)).toContain('stdout close failed');
  });

  it('D1-05 waits for a backpressured forward callback without duplicating chunks', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const delivered: number[] = [];
    const stdout = memoryTarget({
      write: (chunk, cb) => {
        process.nextTick(() => {
          delivered.push(chunk.length);
          cb();
        });
        return false;
      },
    });
    const io = { stdout, stderr: memoryTarget() };
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out,
      cwd,
      env: {},
      spawnImpl: controlledChild({ stdout: [Buffer.from('0123456789abcdef')] }, []),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      io,
    });
    expect(exitCode).toBe(0);
    expect(delivered).toEqual([16]);
    expect(stdout.bytes.toString()).toBe('0123456789abcdef');
    expect(result.streamDelivery.stdout.forwardedBytes).toBe(16);
    expect(result.streamDelivery.stdout.forwardSettled).toBe(true);
  });

  it('D1-06 records callback, event and sync forward errors with the independent child code', async () => {
    const variants = [
      (_chunk: Buffer, cb: (error?: Error) => void) => { process.nextTick(() => cb(Object.assign(new Error('forward callback failed'), { code: 'EIO' }))); return true; },
      (_chunk: Buffer, _cb: (error?: Error) => void, target: EventEmitter) => { process.nextTick(() => target.emit('error', Object.assign(new Error('forward async failed'), { code: 'EIO' }))); return true; },
      () => { throw Object.assign(new Error('forward sync failed'), { code: 'EIO' }); },
    ];
    for (const writeImpl of variants) {
      const cwd = makeRunCwd();
      const out = makeOutDir();
      const stdout = memoryTarget({ write: writeImpl });
      const io = { stdout, stderr: memoryTarget() };
      const { exitCode, result } = await runSuite({
        suite: 'directed',
        out,
        cwd,
        env: {},
        spawnImpl: controlledChild({ stdout: [Buffer.from('payload')] }, []),
        collectContextImpl: () => fakeContext(),
        collectSourceImpl: cleanSource,
        io,
      });
      expect(exitCode).toBe(1);
      expect(result.childCode).toBe(0);
      expect(JSON.stringify(result.evidenceErrors)).toMatch(/forward (callback|async|sync) failed/);
    }
  });

  it('D1-07 keeps stdout/stderr byte streams separate with UTF-8 chunks', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const stdoutChunks = [Buffer.from('甲'), Buffer.from('乙'), Buffer.from('abc')];
    const stderrChunks = [Buffer.from('错误')];
    const io = baseRunIo();
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out,
      cwd,
      env: {},
      spawnImpl: controlledChild({ stdout: stdoutChunks, stderr: stderrChunks }, []),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      io,
    });
    expect(exitCode).toBe(0);
    expect(fs.readFileSync(path.join(out, 'stdout.log'))).toEqual(Buffer.concat(stdoutChunks));
    expect(fs.readFileSync(path.join(out, 'stderr.log'))).toEqual(Buffer.concat(stderrChunks));
    expect(result.streamDelivery.stdout.receivedBytes).toBe(Buffer.concat(stdoutChunks).length);
    expect(result.streamDelivery.stderr.receivedBytes).toBe(Buffer.concat(stderrChunks).length);
  });

  it('D1-08 delivers the final run-result write failure in the returned result', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    let runResultWrites = 0;
    const io = baseRunIo({
      writeFileSync: (file: string, data: string) => {
        if (String(file).endsWith('run-result.json')) {
          runResultWrites += 1;
          if (runResultWrites === 2) {
            throw Object.assign(new Error('final run-result write failed'), { code: 'EIO' });
          }
        }
        fs.writeFileSync(file, data);
      },
    });
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out,
      cwd,
      env: {},
      spawnImpl: controlledChild({ stdout: [Buffer.from('ok')] }, []),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      io,
    });
    expect(exitCode).toBe(1);
    expect(JSON.stringify(result.evidenceErrors)).toContain('final run-result write failed');
    const persisted = JSON.parse(fs.readFileSync(path.join(out, 'run-result.json'), 'utf8')) as { state: string };
    expect(persisted.state).toBe('not_started');
  });

  it('D1-09 rejects HEAD or tracked-source changes during the run', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const after = {
      head: 'b'.repeat(40), tree: TREE, trackedStatus: ' M src/changed.ts', errors: [],
    };
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out,
      cwd,
      env: {},
      spawnImpl: controlledChild({ stdout: [Buffer.from('ok')] }, []),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: () => after,
      io: baseRunIo(),
    });
    expect(exitCode).toBe(1);
    expect(result.sourceAfter.head).toBe(after.head);
    expect(result.sourceAfter.trackedStatus).toBe(after.trackedStatus);
    expect(JSON.stringify(result.evidenceErrors)).toContain('source-changed');
    expect(JSON.stringify(result.evidenceErrors)).toContain('tracked-source-changes');
  });

  it('verifies a minimal macOS directed delivery and decodes its actions', () => {
    const root = stageRoot();
    const sealed = sealRoot(root);
    expect(sealed.ok).toBe(true);
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.errors).toEqual([]);
    expect(verified.ok).toBe(true);
    expect(verified.fullSkips).toEqual([]);
    const actionFile = path.join(root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl');
    const line = fs.readFileSync(actionFile, 'utf8').trim().split('\n')[2]!;
    const decoded = decodeEvidenceRecord(line);
    expect(decoded.cleanup.kind).toBe('confirmed_gone');
    expect(decoded.cleanup.retentionState).toBe('pending_completion');
  });

  it('requires and verifies the Linux full suite', () => {
    const root = stageRoot({ linux: true });
    expect(sealRoot(root).ok).toBe(true);
    const verified = verifyRoot({ root, sha: SHA, platform: 'Linux', nodeMajor: '22' });
    expect(verified.errors).toEqual([]);
    expect(verified.ok).toBe(true);
  });

  it('rejects a missing report before and after sealing', () => {
    const root = stageRoot();
    fs.rmSync(path.join(root, 'directed', 'report.json'));
    const sealed = sealRoot(root);
    expect(sealed.ok).toBe(false);
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('report.json');
  });

  it('rejects missing action JSONL evidence', () => {
    const root = stageRoot({ actions: false });
    expect(sealRoot(root).ok).toBe(true);
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(verified.errors.some(error => error.check === 'actions')).toBe(true);
  });

  it('rejects a green report that disagrees with a non-zero child exit', () => {
    const root = stageRoot({ childCode: 1 });
    expect(sealRoot(root).ok).toBe(true);
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('report success disagrees');
  });

  it('rejects skipped or uncollected owned fixture evidence', () => {
    const skipped = stageRoot({ fixtureStatus: 'pending' });
    expect(sealRoot(skipped).ok).toBe(true);
    const skippedResult = verifyRoot({ root: skipped, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(skippedResult.ok).toBe(false);
    expect(JSON.stringify(skippedResult.errors)).toContain('owned fixture');

    const missing = stageRoot({ fixtureStatus: 'missing' });
    expect(sealRoot(missing).ok).toBe(true);
    const missingResult = verifyRoot({ root: missing, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(missingResult.ok).toBe(false);
    expect(JSON.stringify(missingResult.errors)).toContain('not collected');
  });

  it('rejects SHA, platform and Node identity mismatches', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    expect(verifyRoot({ root, sha: 'f'.repeat(40), platform: 'macOS', nodeMajor: '22' }).ok).toBe(false);
    expect(verifyRoot({ root, sha: SHA, platform: 'Linux', nodeMajor: '22' }).ok).toBe(false);
    expect(verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '24' }).ok).toBe(false);
  });

  it('rejects dist changes between build-before and build-after', () => {
    const root = stageRoot({ buildAfter: 'changed' });
    const sealed = sealRoot(root);
    expect(sealed.ok).toBe(true);
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(verified.errors.some(error => error.check === 'build')).toBe(true);
  });

  it('fails when only the final files.json write fails', () => {
    const root = stageRoot();
    const sealed = sealRoot(root, {
      writeFileSyncImpl: (file, data) => {
        if (String(file).endsWith('files.json')) throw new Error('final files write failed');
        fs.writeFileSync(file, data);
      },
    });
    expect(sealed.ok).toBe(false);
    expect(JSON.stringify(sealed.errors)).toContain('final files write failed');
    expect(verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' }).ok).toBe(false);
  });

  it('detects tampered, deleted and unregistered delivered files', () => {
    const tampered = stageRoot();
    expect(sealRoot(tampered).ok).toBe(true);
    fs.appendFileSync(path.join(tampered, 'directed', 'stdout.log'), 'tampered\n');
    const tamperedResult = verifyRoot({ root: tampered, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(tamperedResult.ok).toBe(false);
    expect(JSON.stringify(tamperedResult.errors)).toContain('tampered file');

    const deleted = stageRoot();
    expect(sealRoot(deleted).ok).toBe(true);
    fs.rmSync(path.join(deleted, 'directed', 'stderr.log'));
    const deletedResult = verifyRoot({ root: deleted, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(deletedResult.ok).toBe(false);
    expect(JSON.stringify(deletedResult.errors)).toContain('missing delivered file');

    const extra = stageRoot();
    expect(sealRoot(extra).ok).toBe(true);
    fs.writeFileSync(path.join(extra, 'extra.txt'), 'extra');
    const extraResult = verifyRoot({ root: extra, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(extraResult.ok).toBe(false);
    expect(JSON.stringify(extraResult.errors)).toContain('unregistered delivered file');
  });

  it('refuses to overwrite an already sealed attempt', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    const second = sealRoot(root);
    expect(second.ok).toBe(false);
    expect(JSON.stringify(second.errors)).toContain('already contains metadata.json/files.json');
  });

  it('rejects mixed run identities across suites', () => {
    const root = stageRoot({ linux: true, mixedRunId: true });
    const sealed = sealRoot(root);
    expect(sealed.ok).toBe(false);
    expect(JSON.stringify(sealed.errors)).toContain('identity-mismatch');
    expect(verifyRoot({ root, sha: SHA, platform: 'Linux', nodeMajor: '22' }).ok).toBe(false);
  });

  it('rejects a full suite that inherited the keep flag', () => {
    const root = stageRoot({ linux: true, keepFull: true });
    expect(sealRoot(root).ok).toBe(true);
    const verified = verifyRoot({ root, sha: SHA, platform: 'Linux', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('KEEP_TEST_TMP');
  });

  it('lists unrelated full skips but rejects target skips', () => {
    const unrelated = stageRoot({ linux: true, fullSkip: 'unrelated' });
    expect(sealRoot(unrelated).ok).toBe(true);
    const unrelatedResult = verifyRoot({ root: unrelated, sha: SHA, platform: 'Linux', nodeMajor: '22' });
    expect(unrelatedResult.ok).toBe(true);
    expect(unrelatedResult.fullSkips).toHaveLength(1);

    const target = stageRoot({ linux: true, fullSkip: 'target' });
    expect(sealRoot(target).ok).toBe(true);
    const targetResult = verifyRoot({ root: target, sha: SHA, platform: 'Linux', nodeMajor: '22' });
    expect(targetResult.ok).toBe(false);
    expect(JSON.stringify(targetResult.errors)).toContain('target skip');
  });

  it('D2-01 rejects recorded evidence errors from run, context and sourceAfter', () => {
    const variants: Array<[string, (run: Record<string, any>) => void, string]> = [
      ['evidenceErrors', run => {
        run.evidenceErrors = [{ label: 'D2-01', error: { message: 'run marker' } }];
      }, 'run-evidence'],
      ['context.errors', run => {
        run.context.errors = [{ label: 'D2-01', error: 'context marker' }];
      }, 'identity'],
      ['sourceAfter.errors', run => {
        run.sourceAfter.errors = [{ label: 'D2-01', error: 'after marker' }];
      }, 'identity-after'],
    ];
    for (const [name, mutate, check] of variants) {
      const root = stageRoot();
      const run = readFixtureJson(runResultPath(root)) as Record<string, any>;
      mutate(run);
      writeFixtureJson(runResultPath(root), run);
      const { sealed, verified } = sealAndVerify(root);
      expect(sealed.ok, name).toBe(true);
      expect(verified.ok, name).toBe(false);
      expect(JSON.stringify(verified.errors), name).toContain('marker');
      expect(verified.errors.some(error => error.check === check), name).toBe(true);
    }
  });

  it('D2-02 rejects missing or wrongly typed required error arrays', () => {
    const mutations: Array<[string, (run: Record<string, any>) => void]> = [
      ['missing evidenceErrors', run => { delete run.evidenceErrors; }],
      ['null evidenceErrors', run => { run.evidenceErrors = null; }],
      ['string context.errors', run => { run.context.errors = 'not-an-array'; }],
      ['object sourceAfter.errors', run => { run.sourceAfter.errors = {}; }],
    ];
    for (const [name, mutate] of mutations) {
      const root = stageRoot();
      const run = readFixtureJson(runResultPath(root)) as Record<string, any>;
      mutate(run);
      writeFixtureJson(runResultPath(root), run);
      const { sealed, verified } = sealAndVerify(root);
      expect(sealed.ok, name).toBe(true);
      expect(verified.ok, name).toBe(false);
      expect(JSON.stringify(verified.errors), name).toContain('must be an array');
    }
  });

  it('D2-03 reports a malformed action line with file, line and parse error', () => {
    const root = stageRoot();
    fs.appendFileSync(actionFile(root), '{"broken":\n');
    const { sealed, verified } = sealAndVerify(root);
    expect(sealed.ok).toBe(true);
    expect(verified.ok).toBe(false);
    const parseError = verified.errors.find(error => error.check === 'actions-parse');
    expect(parseError).toBeDefined();
    expect(JSON.stringify(parseError)).toContain('termination-steps.jsonl');
    expect(JSON.stringify(parseError)).toContain('line');
  });

  it('D2-04 rejects every malformed prestep log/exit-code combination', () => {
    const names = ['install', 'build', 'static', 'tooling'];
    const mutations: Array<[string, (root: string, name: string) => void, boolean]> = [
      ['missing log', (root, name) => { fs.rmSync(path.join(root, `${name}.log`)); }, false],
      ['missing exit-code', (root, name) => { fs.rmSync(path.join(root, `${name}.exit-code`)); }, false],
      ['garbage exit-code', (root, name) => { fs.writeFileSync(path.join(root, `${name}.exit-code`), '0garbage\n'); }, true],
      ['nonzero exit-code', (root, name) => { fs.writeFileSync(path.join(root, `${name}.exit-code`), '1\n'); }, true],
    ];
    for (const name of names) {
      for (const [label, mutate, sealShouldPass] of mutations) {
        const root = stageRoot();
        mutate(root, name);
        const { sealed, verified } = sealAndVerify(root);
        expect(sealed.ok, `${name} ${label}`).toBe(sealShouldPass);
        expect(verified.ok, `${name} ${label}`).toBe(false);
        expect(JSON.stringify(verified.errors), `${name} ${label}`).toContain(name);
      }
    }
  });

  it('D2-05 rejects metadata/original snapshot mismatches in both directions', () => {
    const originalChanged = stageRoot();
    expect(sealRoot(originalChanged).ok).toBe(true);
    const run = readFixtureJson(runResultPath(originalChanged)) as Record<string, any>;
    run.outDir = '/evidence/other';
    writeFixtureJson(runResultPath(originalChanged), run);
    refreshFilesManifestEntry(originalChanged, 'directed/run-result.json');
    const originalVerified = verifyRoot({ root: originalChanged, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(originalVerified.ok).toBe(false);
    expect(originalVerified.errors.some(error => error.check === 'metadata-original-mismatch')).toBe(true);

    const copyChanged = stageRoot();
    expect(sealRoot(copyChanged).ok).toBe(true);
    const metadata = readFixtureJson(path.join(copyChanged, 'metadata.json')) as Record<string, any>;
    metadata.suites.directed.runResult.outDir = '/evidence/other';
    writeFixtureJson(path.join(copyChanged, 'metadata.json'), metadata);
    refreshFilesManifestEntry(copyChanged, 'metadata.json');
    const copyVerified = verifyRoot({ root: copyChanged, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(copyVerified.ok).toBe(false);
    expect(copyVerified.errors.some(error => error.check === 'metadata-original-mismatch')).toBe(true);
  });

  it('D2-06 rejects build errors, empty entries, missing cli.js and intermediate changes', () => {
    const buildMutations: Array<[string, (root: string) => void]> = [
      ['errors', root => {
        const file = path.join(root, 'directed', 'build-before.json');
        const manifest = readFixtureJson(file) as Record<string, any>;
        manifest.errors = [{ label: 'D2-06' }];
        writeFixtureJson(file, manifest);
      }],
      ['empty entries', root => {
        const file = path.join(root, 'directed', 'build-before.json');
        const manifest = readFixtureJson(file) as Record<string, any>;
        manifest.entries = [];
        writeFixtureJson(file, manifest);
      }],
      ['missing cli.js', root => {
        const file = path.join(root, 'directed', 'build-before.json');
        const manifest = readFixtureJson(file) as Record<string, any>;
        manifest.entries = (manifest.entries as Array<Record<string, unknown>>)
          .filter(entry => entry.path !== 'cli.js');
        writeFixtureJson(file, manifest);
      }],
    ];
    for (const [label, mutate] of buildMutations) {
      const root = stageRoot();
      mutate(root);
      const { sealed, verified } = sealAndVerify(root);
      expect(sealed.ok, label).toBe(true);
      expect(verified.ok, label).toBe(false);
      expect(verified.errors.some(error => error.check === 'build'), label).toBe(true);
    }

    const middle = stageRoot({ linux: true });
    writeFixtureJson(
      path.join(middle, 'directed', 'build-after.json'),
      fixtureDistManifest('changed'),
    );
    const { sealed, verified } = sealAndVerify(middle, 'Linux');
    expect(sealed.ok).toBe(true);
    expect(verified.ok).toBe(false);
    expect(verified.errors.some(error => error.check === 'build')).toBe(true);
  });

  it('D2-07 rejects stream size and closure inconsistencies', () => {
    const sizeRoot = stageRoot();
    fs.appendFileSync(path.join(sizeRoot, 'directed', 'stdout.log'), 'x');
    const sizeResult = sealAndVerify(sizeRoot);
    expect(sizeResult.sealed.ok).toBe(true);
    expect(sizeResult.verified.ok).toBe(false);
    expect(sizeResult.verified.errors.some(error => error.check === 'stream-size')).toBe(true);

    const closedRoot = stageRoot();
    const run = readFixtureJson(runResultPath(closedRoot)) as Record<string, any>;
    run.streamDelivery.stdout.fileClosed = false;
    writeFixtureJson(runResultPath(closedRoot), run);
    const closedResult = sealAndVerify(closedRoot);
    expect(closedResult.sealed.ok).toBe(true);
    expect(closedResult.verified.ok).toBe(false);
    expect(closedResult.verified.errors.some(error => error.check === 'stream-delivery')).toBe(true);
  });

  it('D2-08 fails seal on unwritable metadata/files and unreadable walk entries', () => {
    const metadataRoot = stageRoot();
    const metadataSealed = sealRoot(metadataRoot, {
      writeFileSyncImpl: (file: string, data: string) => {
        if (String(file).endsWith('metadata.json')) throw new Error('metadata write failed');
        fs.writeFileSync(file, data);
      },
    });
    expect(metadataSealed.ok).toBe(false);
    expect(JSON.stringify(metadataSealed.errors)).toContain('metadata write failed');
    expect(fs.existsSync(path.join(metadataRoot, 'directed', 'stdout.log'))).toBe(true);

    const filesRoot = stageRoot();
    const filesSealed = sealRoot(filesRoot, {
      writeFileSyncImpl: (file: string, data: string) => {
        if (String(file).endsWith('files.json')) throw new Error('files write failed');
        fs.writeFileSync(file, data);
      },
    });
    expect(filesSealed.ok).toBe(false);
    expect(JSON.stringify(filesSealed.errors)).toContain('files write failed');
    expect(fs.existsSync(path.join(filesRoot, 'directed', 'stdout.log'))).toBe(true);

    const walkRoot = stageRoot();
    const unreadable = path.join(walkRoot, 'unreadable.bin');
    fs.writeFileSync(unreadable, 'secret');
    fs.chmodSync(unreadable, 0o000);
    try {
      const walkSealed = sealRoot(walkRoot);
      expect(walkSealed.ok).toBe(false);
      expect(JSON.stringify(walkSealed.errors)).toContain('unreadable.bin');
    } finally {
      fs.chmodSync(unreadable, 0o644);
    }
  });

  it('keeps the acceptance workflow matrix and archive contract', () => {
    const workflowPath = path.join(REPO_ROOT, '.github/workflows/process-termination-acceptance.yml');
    const workflow = loadYaml(fs.readFileSync(workflowPath, 'utf8')) as {
      on?: Record<string, unknown>;
      permissions?: Record<string, string>;
      jobs?: { acceptance?: { 'runs-on'?: string; strategy?: { 'fail-fast'?: boolean; matrix?: { include?: unknown[] } }; steps?: unknown[] } };
    };
    const job = workflow.jobs?.acceptance;
    expect(job?.strategy?.matrix?.include).toHaveLength(3);
    expect(job?.strategy?.['fail-fast']).toBe(false);
    expect(job?.['runs-on']).toBe('${{ matrix.os }}');
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    expect(workflow.permissions?.contents).toBe('read');
    const serialized = JSON.stringify(workflow);
    expect(serialized).toContain('actions/upload-artifact@v4');
    expect(serialized).toContain('if-no-files-found');
    expect(serialized).toContain('retention-days');
    expect(serialized).toContain('cancel-in-progress');
  });
});
