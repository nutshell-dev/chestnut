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
  WORKSPACE_FILES,
  WORKSPACE_FIXTURE_CASES,
  WORKSPACE_ISOLATION_JOB,
  acceptanceExit,
  archiveRoot,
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
  FULL_PROJECTS,
  FULL_SCOPE_FILES,
  FULL_TEST_RUN_SCRIPT,
  actionRecords,
  archiveRecords,
  readJsonFile as readFixtureJson,
  refreshFilesManifestEntry,
  refreshFixtureArchiveEntry,
  workspaceFixturePaths,
  writeJsonFile as writeFixtureJson,
  writeScope,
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
    const skipFile = options.fullSkip === 'target'
      ? DIRECTED_FILES[0]
      : 'tests/other/unrelated-suite.test.ts';
    writeFixtureJson(path.join(root, 'full', 'report.json'), fixtureFullReport(options.fullSkip));
    writeScope(root, 'full', [...FULL_SCOPE_FILES, skipFile], FULL_PROJECTS);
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

function fakeScope({ suite, outDir }: { suite: 'directed' | 'workspace' | 'full'; outDir: string }) {
  const files = suite === 'directed'
    ? DIRECTED_FILES.map(file => ({ file: `/repo/${file}`, projectName: 'fast' }))
    : suite === 'workspace'
      ? WORKSPACE_FILES.map(file => ({ file: `/repo/${file}`, projectName: 'integration-process' }))
      : [{ file: '/repo/tests/foundation/process-exec/termination-state.test.ts', projectName: 'fast' }];
  writeFixtureJson(path.join(outDir, 'scope-files.json'), files);
  const cleanStream = () => ({
    receivedBytes: 0, persistedBytes: 0, forwardedBytes: 0,
    fileClosed: true, forwardSettled: true,
  });
  return {
    ok: true,
    files,
    projects: suite === 'full'
      ? ['fast', 'resource', 'isolated', 'arch-compile', 'integration-process', 'integration-io']
      : suite === 'workspace' ? ['integration-process'] : null,
    result: {
      schemaVersion: SCHEMA_VERSION,
      suite,
      state: 'finished',
      childCode: 0,
      childSignal: null,
      evidenceErrors: [],
      streamDelivery: { stdout: cleanStream(), stderr: cleanStream() },
      startedAt: '2026-11-29T00:00:00.000Z',
      endedAt: '2026-11-29T00:00:01.000Z',
      command: [],
    },
  };
}

function makeRunCwd(): string {
  const cwd = createTrackedTempDirSync('acceptance-cwd-');
  roots.push(cwd);
  fs.mkdirSync(path.join(cwd, 'dist'));
  fs.writeFileSync(path.join(cwd, 'dist', 'index.js'), 'x');
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(cwd, 'package.json'));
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

function syncStreamDelivery(root: string): void {
  const runFile = runResultPath(root);
  const run = readFixtureJson(runFile) as Record<string, any>;
  for (const name of ['stdout', 'stderr']) {
    const size = fs.statSync(path.join(root, 'directed', `${name}.log`)).size;
    run.streamDelivery[name] = {
      receivedBytes: size,
      persistedBytes: size,
      forwardedBytes: size,
      fileClosed: true,
      forwardSettled: true,
    };
  }
  writeFixtureJson(runFile, run);
}

function actionFile(root: string): string {
  return path.join(root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl');
}

function actionLines(root: string): string[] {
  return fs.readFileSync(actionFile(root), 'utf8').split('\n').filter(Boolean);
}

function writeActionLines(root: string, lines: string[]): void {
  fs.writeFileSync(actionFile(root), `${lines.join('\n')}\n`);
}

interface EncodedActionNode {
  id?: number;
  type?: string;
  properties: Array<Record<string, any>>;
}

function encodedActionRecord(line: string): Record<string, any> {
  return JSON.parse(line) as Record<string, any>;
}

function appendEncodedProperty(
  parsed: Record<string, any>,
  containerKey: string | null,
  property: Record<string, any>,
): void {
  const root = parsed.facts[0] as EncodedActionNode;
  const target = containerKey === null
    ? root
    : (root.properties.find(item => item.key === containerKey)?.descriptor.value as EncodedActionNode);
  target.properties.push(property);
}

function danglingRefProperty(id: number): Record<string, any> {
  return {
    key: 'dangling', enumerable: false, configurable: true,
    descriptor: { kind: 'data', writable: true, value: { type: 'ref', id } },
  };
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
    fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(cwd, 'package.json'));
    const captured: Array<Record<string, unknown>> = [];

    const directed = await runSuite({
      suite: 'directed',
      out: path.join(outParent, 'directed'),
      cwd,
      env: {},
      spawnImpl: fakeSpawn(captured),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      collectScopeImpl: fakeScope,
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
      env: { CHESTNUT_KEEP_TEST_TMP: '1', CHESTNUT_ISOLATION_JOB: 'leak' },
      spawnImpl: fakeSpawn(captured),
      collectContextImpl: () => fakeContext('linux'),
      collectSourceImpl: cleanSource,
      collectScopeImpl: fakeScope,
    });
    expect(full.exitCode).toBe(0);
    expect(full.result.keepTestTmp).toBe(false);
    const fullCall = captured[1] as { args: string[]; options: { env: Record<string, string> } };
    expect(fullCall.args).toContain('test:run');
    expect(fullCall.options.env.CHESTNUT_KEEP_TEST_TMP).toBeUndefined();
    expect(fullCall.options.env.CHESTNUT_ISOLATION_JOB).toBeUndefined();

    const workspaceOut = path.join(outParent, 'workspace');
    const workspace = await runSuite({
      suite: 'workspace',
      out: workspaceOut,
      cwd,
      env: { CHESTNUT_ISOLATION_JOB: 'wrong', CHESTNUT_TEST_EVIDENCE_DIR: '/outside' },
      spawnImpl: fakeSpawn(captured),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      collectScopeImpl: fakeScope,
    });
    expect(workspace.exitCode, JSON.stringify(workspace.result.evidenceErrors)).toBe(0);
    expect(workspace.result.workspace).toEqual({
      project: 'integration-process',
      isolationJob: 'process-workspace-isolation',
      evidenceDir: 'fixtures',
      files: [...WORKSPACE_FILES],
    });
    const workspaceCall = captured[2] as { args: string[]; options: { env: Record<string, string> } };
    expect(workspaceCall.args).toEqual(expect.arrayContaining([
      '--project=integration-process', ...WORKSPACE_FILES,
    ]));
    expect(workspaceCall.options.env.CHESTNUT_ISOLATION_JOB).toBe('process-workspace-isolation');
    expect(workspaceCall.options.env.CHESTNUT_TEST_EVIDENCE_DIR)
      .toBe(path.join(workspaceOut, 'fixtures'));
    expect(fs.existsSync(path.join(workspaceOut, 'fixtures'))).toBe(true);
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
      collectScopeImpl: fakeScope,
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
      collectScopeImpl: fakeScope,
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
      collectScopeImpl: fakeScope,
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
      collectScopeImpl: fakeScope,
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
      collectScopeImpl: fakeScope,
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
      collectScopeImpl: fakeScope,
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
      collectScopeImpl: fakeScope,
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
      collectScopeImpl: fakeScope,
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
    const line = fs.readFileSync(actionFile, 'utf8').trim().split('\n').at(-1)!;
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
    expect(JSON.stringify(verified.errors)).toContain('child exit');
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
    expect(JSON.stringify(missingResult.errors)).toContain('owned fixture');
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
    expect(JSON.stringify(verified.errors)).toContain('keep flag');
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

  it('D3-01 rejects a full report with zero executed tests', () => {
    const root = stageRoot({ linux: true });
    writeFixtureJson(path.join(root, 'full', 'report.json'), {
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numFailedTestSuites: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      success: true,
      testResults: [],
    });
    const { sealed, verified } = sealAndVerify(root, 'Linux');
    expect(sealed.ok).toBe(true);
    expect(verified.ok).toBe(false);
    expect(verified.errors.some(error => error.check === 'report')).toBe(true);
  });

  it('D3-02 rejects missing, extra and duplicate collected/report entries', () => {
    const missing = stageRoot({ linux: true });
    const fullReportFile = path.join(missing, 'full', 'report.json');
    const report = readFixtureJson(fullReportFile) as Record<string, any>;
    report.testResults = report.testResults.slice(1);
    report.numTotalTests -= 1;
    report.numPassedTests -= 1;
    writeFixtureJson(fullReportFile, report);
    expect(sealAndVerify(missing, 'Linux').verified.errors.some(error => error.check === 'report')).toBe(true);

    const extra = stageRoot({ linux: true });
    const extraReportFile = path.join(extra, 'full', 'report.json');
    const extraReport = readFixtureJson(extraReportFile) as Record<string, any>;
    extraReport.testResults.push({
      name: `/repo/${FULL_SCOPE_FILES[0]}.similar.test.ts`,
      status: 'passed',
      message: '',
      assertionResults: [{ fullName: 'similar passes', status: 'passed', failureMessages: [] }],
    });
    extraReport.numTotalTests += 1;
    extraReport.numPassedTests += 1;
    writeFixtureJson(extraReportFile, extraReport);
    expect(sealAndVerify(extra, 'Linux').verified.errors.some(error => error.check === 'report')).toBe(true);

    const duplicate = stageRoot();
    const scopeFile = path.join(duplicate, 'directed', 'scope-files.json');
    const scope = JSON.parse(fs.readFileSync(scopeFile, 'utf8')) as Array<Record<string, unknown>>;
    scope.push(scope[0]);
    writeFixtureJson(scopeFile, scope);
    expect(sealAndVerify(duplicate).verified.errors.some(error => error.check === 'scope')).toBe(true);
  });

  it('D3-03 and D3-04 reject empty assertions, count mismatches and unknown statuses', () => {
    const empty = stageRoot();
    const emptyReportFile = path.join(empty, 'directed', 'report.json');
    const emptyReport = readFixtureJson(emptyReportFile) as Record<string, any>;
    emptyReport.testResults[0].assertionResults = [];
    writeFixtureJson(emptyReportFile, emptyReport);
    expect(sealAndVerify(empty).verified.errors.some(error => error.check === 'report')).toBe(true);

    const countMismatch = stageRoot();
    const countFile = path.join(countMismatch, 'directed', 'report.json');
    const countReport = readFixtureJson(countFile) as Record<string, any>;
    countReport.numPassedTests -= 1;
    writeFixtureJson(countFile, countReport);
    expect(sealAndVerify(countMismatch).verified.errors.some(error => error.check === 'report')).toBe(true);

    const unknown = stageRoot();
    const unknownFile = path.join(unknown, 'directed', 'report.json');
    const unknownReport = readFixtureJson(unknownFile) as Record<string, any>;
    unknownReport.testResults[0].assertionResults[0].status = 'unknown-status';
    writeFixtureJson(unknownFile, unknownReport);
    expect(sealAndVerify(unknown).verified.errors.some(error => error.check === 'report')).toBe(true);

    const fileFailed = stageRoot();
    const fileFailedReportFile = path.join(fileFailed, 'directed', 'report.json');
    const fileFailedReport = readFixtureJson(fileFailedReportFile) as Record<string, any>;
    fileFailedReport.testResults[0].status = 'failed';
    writeFixtureJson(fileFailedReportFile, fileFailedReport);
    expect(sealAndVerify(fileFailed).verified.errors.some(error => error.check === 'report')).toBe(true);
  });

  it('D3-05 accepts describe-level suite counts that differ from file counts', () => {
    const root = stageRoot();
    const reportFile = path.join(root, 'directed', 'report.json');
    const report = readFixtureJson(reportFile) as Record<string, any>;
    report.numTotalTestSuites = 40;
    writeFixtureJson(reportFile, report);
    const { sealed, verified } = sealAndVerify(root);
    expect(sealed.ok).toBe(true);
    expect(verified.ok).toBe(true);
  });

  it('D3-06 rejects extra actions after cleanup or multiple JSONL files', () => {
    const extraAction = stageRoot();
    const extraCleanup = {
      cleanup: { kind: 'confirmed_gone', retentionState: 'completed', evidenceErrors: [] },
    };
    fs.appendFileSync(
      actionFile(extraAction),
      `${JSON.stringify(encodeProcessEvidence(0, [extraCleanup]))}\n`,
    );
    const extraResult = sealAndVerify(extraAction);
    expect(extraResult.sealed.ok).toBe(true);
    expect(extraResult.verified.ok).toBe(false);
    expect(extraResult.verified.errors.some(error => error.check === 'actions')).toBe(true);

    const mixed = stageRoot();
    const secondDir = path.join(path.dirname(actionFile(mixed)), 'second');
    fs.mkdirSync(secondDir, { recursive: true });
    fs.writeFileSync(
      path.join(secondDir, 'termination-steps.jsonl'),
      fs.readFileSync(actionFile(mixed)),
    );
    const mixedResult = sealAndVerify(mixed);
    expect(mixedResult.sealed.ok).toBe(true);
    expect(mixedResult.verified.ok).toBe(false);
    expect(mixedResult.verified.errors.some(error => error.check === 'actions')).toBe(true);
  });

  it('D3-07 rejects missing, duplicate and non-completed stdout terminal facts', () => {
    const missing = stageRoot();
    const missingStdout = path.join(missing, 'directed', 'stdout.log');
    const lines = fs.readFileSync(missingStdout, 'utf8').split('\n').filter(Boolean);
    fs.writeFileSync(missingStdout, `${lines.slice(0, -1).join('\n')}\n`);
    syncStreamDelivery(missing);
    const missingResult = sealAndVerify(missing);
    expect(missingResult.verified.ok).toBe(false);
    expect(missingResult.verified.errors.some(error => error.check === 'actions')).toBe(true);

    const duplicate = stageRoot();
    const duplicateStdout = path.join(duplicate, 'directed', 'stdout.log');
    const duplicateLines = fs.readFileSync(duplicateStdout, 'utf8').split('\n').filter(Boolean);
    fs.appendFileSync(duplicateStdout, `${duplicateLines.at(-1)}\n`);
    syncStreamDelivery(duplicate);
    expect(sealAndVerify(duplicate).verified.errors.some(error => error.check === 'actions')).toBe(true);

    const pending = stageRoot();
    const records = actionRecords();
    const badFinal = encodeProcessEvidence(0, [{
      fixture: archiveRecords(records),
      cleanup: { ...records.cleanup, retentionState: 'pending_completion' },
    }]);
    const pendingStdout = path.join(pending, 'directed', 'stdout.log');
    const pendingLines = fs.readFileSync(pendingStdout, 'utf8').split('\n').filter(Boolean);
    pendingLines[pendingLines.length - 1] = JSON.stringify(badFinal);
    fs.writeFileSync(pendingStdout, `${pendingLines.join('\n')}\n`);
    syncStreamDelivery(pending);
    expect(sealAndVerify(pending).verified.errors.some(error => error.check === 'actions')).toBe(true);
  });

  it('D3-08 rejects a single differing observation evidence between JSONL and stdout fact', () => {
    const root = stageRoot();
    const records = actionRecords();
    const observations = records.cleanup.observations as Array<Record<string, unknown>>;
    observations[0] = {
      ...observations[0],
      observation: {
        ...(observations[0].observation as Record<string, unknown>),
        evidence: { version: 1, atMs: 0, facts: [{ marker: 'D3-08-DIFFERENT' }] },
      },
    };
    const archive = archiveRecords(records);
    fs.writeFileSync(
      actionFile(root),
      `${archive.map(record => JSON.stringify(encodeProcessEvidence(0, [record]))).join('\n')}\n`,
    );
    const { sealed, verified } = sealAndVerify(root);
    expect(sealed.ok).toBe(true);
    expect(verified.ok).toBe(false);
    expect(verified.errors.some(error => error.check === 'actions')).toBe(true);
  });

  it('D3-10 rejects multi-fact, unresolved-ref and unknown action records', () => {
    const multi = stageRoot();
    fs.appendFileSync(actionFile(multi), `${JSON.stringify({ version: 1, facts: [{}, {}] })}\n`);
    expect(sealAndVerify(multi).verified.errors.some(error => error.check === 'actions-parse')).toBe(true);

    const ref = stageRoot();
    fs.appendFileSync(actionFile(ref), `${JSON.stringify({ version: 1, facts: [{ type: 'ref', id: 999 }] })}\n`);
    expect(sealAndVerify(ref).verified.errors.some(error => error.check === 'actions-parse')).toBe(true);

    const unknown = stageRoot();
    fs.appendFileSync(
      actionFile(unknown),
      `${JSON.stringify(encodeProcessEvidence(0, [{ unknownRecord: true }]))}\n`,
    );
    expect(sealAndVerify(unknown).verified.errors.some(error => error.check === 'actions-parse')).toBe(true);
  });

  it('D5-01 requires the directed suite and keeps full optional outside Linux', () => {
    const mac = stageRoot();
    const macResult = sealAndVerify(mac);
    expect(macResult.sealed.ok).toBe(true);
    expect(macResult.verified.ok).toBe(true);
    expect(macResult.verified.errors.some(error => error.check === 'required-suite')).toBe(false);
    expect(macResult.verified.diagnostics).toEqual([]);

    const linux = stageRoot({ linux: true });
    const linuxResult = sealAndVerify(linux, 'Linux');
    expect(linuxResult.sealed.ok).toBe(true);
    expect(linuxResult.verified.ok).toBe(true);
    expect(linuxResult.verified.errors.some(error => error.check === 'required-suite')).toBe(false);

    const unsupported = verifyRoot({ root: mac, sha: SHA, platform: 'windows', nodeMajor: '22' });
    expect(unsupported.ok).toBe(false);
    expect(unsupported.errors.some(error => error.check === 'platform')).toBe(true);
  });

  it('D5-02 rejects a root whose directed suite was moved aside despite retained actions', () => {
    const root = stageRoot({ linux: true });
    const originalBytes = fs.readFileSync(actionFile(root));
    const retained = path.join(root, 'retained-directed-raw');
    fs.renameSync(path.join(root, 'directed'), retained);
    const sealed = sealRoot(root);
    expect(sealed.ok).toBe(true);
    const verified = verifyRoot({ root, sha: SHA, platform: 'Linux', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    const required = verified.errors.find(error => error.check === 'required-suite' && error.suite === 'directed');
    expect(required).toBeDefined();
    expect(JSON.stringify(required)).toContain('missing-or-not-present');
    expect(verified.errors.some(error => error.check === 'actions')).toBe(true);
    expect(verified.errors.some(error => error.check === 'full')).toBe(false);
    expect(verified.diagnostics).toEqual(expect.arrayContaining([{
      path: 'retained-directed-raw/host-temp/chestnut-run-fixture/scope/termination-steps.jsonl',
      code: 'outside-directed-scope',
    }]));
    const retainedAction = path.join(
      retained, 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl',
    );
    expect(fs.readFileSync(retainedAction)).toEqual(originalBytes);
  });

  it('D5-03 rejects missing originals and a null run-result snapshot', () => {
    const missingOriginal = stageRoot();
    fs.rmSync(path.join(missingOriginal, 'directed', 'report.json'));
    const sealed = sealRoot(missingOriginal);
    expect(sealed.ok).toBe(false);
    const missingResult = verifyRoot({ root: missingOriginal, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(missingResult.ok).toBe(false);
    const reportError = missingResult.errors.find(error => error.check === 'report');
    expect(JSON.stringify(reportError)).toContain('directed/report.json');

    const nullRunResult = stageRoot();
    expect(sealRoot(nullRunResult).ok).toBe(true);
    const metadata = readFixtureJson(path.join(nullRunResult, 'metadata.json')) as Record<string, any>;
    metadata.suites.directed.runResult = null;
    writeFixtureJson(path.join(nullRunResult, 'metadata.json'), metadata);
    refreshFilesManifestEntry(nullRunResult, 'metadata.json');
    const nullResult = verifyRoot({ root: nullRunResult, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(nullResult.ok).toBe(false);
    const snapshotError = nullResult.errors.find(error => error.check === 'run-result' && error.suite === 'directed');
    expect(snapshotError).toBeDefined();
    expect(snapshotError?.error).toContain('snapshot missing');
  });

  it('D5-04 keeps directed scan and parse causes even with good records elsewhere', () => {
    const parseRoot = stageRoot();
    const outside = path.join(parseRoot, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.copyFileSync(actionFile(parseRoot), path.join(outside, 'termination-steps.jsonl'));
    fs.appendFileSync(actionFile(parseRoot), '{"broken":\n');
    const parseResult = sealAndVerify(parseRoot);
    expect(parseResult.sealed.ok).toBe(true);
    expect(parseResult.verified.ok).toBe(false);
    const parseError = parseResult.verified.errors.find(error => error.check === 'actions-parse');
    expect(JSON.stringify(parseError)).toContain('termination-steps.jsonl');
    expect(JSON.stringify(parseError)).toContain('line');
    expect(parseResult.verified.checks.find(check => check.name === 'actions')?.ok).toBe(false);
    expect(parseResult.verified.diagnostics).toEqual(expect.arrayContaining([{
      path: 'outside/termination-steps.jsonl',
      code: 'outside-directed-scope',
    }]));

    const scanRoot = stageRoot();
    const locked = path.join(scanRoot, 'directed', 'host-temp', 'locked-dir');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'secret'), 'x');
    fs.chmodSync(locked, 0o000);
    try {
      const scanResult = sealAndVerify(scanRoot);
      expect(scanResult.verified.ok).toBe(false);
      const scanError = scanResult.verified.errors.find(
        error => error.check === 'actions' && error.path === 'directed/host-temp/locked-dir',
      );
      expect(scanError?.cause?.code).toBe('EACCES');
      expect(scanResult.verified.checks.find(check => check.name === 'actions')?.ok).toBe(false);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  it('D5-05 reports outside action artifacts without treating them as this run', () => {
    const root = stageRoot();
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.copyFileSync(actionFile(root), path.join(outside, 'termination-steps.jsonl'));
    const { sealed, verified } = sealAndVerify(root);
    expect(sealed.ok).toBe(true);
    expect(verified.errors).toEqual([]);
    expect(verified.ok).toBe(true);
    expect(verified.diagnostics).toEqual([{
      path: 'outside/termination-steps.jsonl',
      code: 'outside-directed-scope',
    }]);
  });

  it('D6-01 accepts encoder-produced shared, cyclic, error, symbol and scalar graphs', () => {
    let getterCalls = 0;
    const shared = { marker: 'shared' };
    const cycle: Record<string, unknown> = { shared };
    cycle.self = cycle;
    const accessorHost: Record<string, unknown> = {};
    Object.defineProperty(accessorHost, 'deferred', {
      enumerable: true,
      get() { getterCalls += 1; return 'executed'; },
    });
    const symbol = Symbol('owned-symbol');
    const withSymbols = { [symbol]: shared, alias: symbol };
    const inner = new TypeError('inner');
    const error = new Error('outer');
    (error as unknown as Record<string, unknown>).cause = inner;
    const aggregate = new AggregateError([error, shared], 'bundle');
    const encoded = encodeProcessEvidence(0, [{
      sharedA: shared, sharedB: shared, cycle, accessorHost, withSymbols,
      error, aggregate, bytes: Buffer.from('hello'), absent: undefined,
      nan: Number.NaN, big: 42n, signed: -7n, sym: symbol,
    }]);
    const decoded = decodeEvidenceRecord(JSON.stringify(encoded)) as Record<string, any>;
    expect(getterCalls).toBe(0);
    expect(decoded.sharedA).toBe(decoded.sharedB);
    expect(decoded.cycle.self).toBe(decoded.cycle);
    expect(decoded.accessorHost.deferred).toEqual({ $type: 'accessor' });
    expect(decoded.withSymbols['[symbol:owned-symbol]']).toBe(decoded.sharedA);
    expect(decoded.withSymbols.alias).toBe('[symbol:owned-symbol]');
    expect(decoded.error.$type).toBe('Error');
    expect(decoded.error.cause.$type).toBe('TypeError');
    expect(decoded.aggregate.$type).toBe('AggregateError');
    expect(decoded.aggregate.errors).toContain(decoded.error);
    expect(decoded.bytes).toEqual({ $type: 'Buffer', bytesBase64: Buffer.from('hello').toString('base64') });
    expect(Object.prototype.hasOwnProperty.call(decoded, 'absent')).toBe(true);
    expect(decoded.absent).toBeUndefined();
    expect(Number.isNaN(decoded.nan)).toBe(true);
    expect(decoded.big).toBe('42');
    expect(decoded.signed).toBe('-7');
    expect(decoded.sym).toBe('[symbol:owned-symbol]');
  });

  it('D6-02 rejects dangling refs at the top level and inside step/cleanup nodes', () => {
    const cases: Array<[string, string | null]> = [
      ['top-level', null],
      ['step', 'step'],
      ['cleanup', 'cleanup'],
    ];
    for (const [label, containerKey] of cases) {
      const root = stageRoot();
      const lines = actionLines(root);
      const index = containerKey === null ? 0 : lines.findIndex(line => (
        encodedActionRecord(line).facts[0] as EncodedActionNode
      ).properties.some(property => property.key === containerKey));
      expect(index, label).toBeGreaterThanOrEqual(0);
      const parsed = encodedActionRecord(lines[index]);
      appendEncodedProperty(parsed, containerKey, danglingRefProperty(424242));
      lines[index] = JSON.stringify(parsed);
      writeActionLines(root, lines);
      const { sealed, verified } = sealAndVerify(root);
      expect(sealed.ok, label).toBe(true);
      expect(verified.ok, label).toBe(false);
      const error = verified.errors.find(item => item.check === 'actions-parse');
      expect(error?.code, label).toBe('missing_ref');
      expect(error?.referencedId, label).toBe(424242);
      expect(String(error?.nodePath), label).toContain('facts[0]');
    }
  });

  it('D6-03 rejects duplicate ids, unknown tags/descriptors and non-symbol key refs', () => {
    const duplicate = stageRoot();
    const duplicateLines = actionLines(duplicate);
    const duplicateParsed = encodedActionRecord(duplicateLines[0]);
    appendEncodedProperty(duplicateParsed, null, {
      key: 'duplicate', enumerable: false, configurable: true,
      descriptor: {
        kind: 'data', writable: true,
        value: JSON.parse(JSON.stringify(duplicateParsed.facts[0])),
      },
    });
    duplicateLines[0] = JSON.stringify(duplicateParsed);
    writeActionLines(duplicate, duplicateLines);
    const duplicateResult = sealAndVerify(duplicate);
    expect(duplicateResult.verified.ok).toBe(false);
    const duplicateError = duplicateResult.verified.errors.find(item => item.check === 'actions-parse');
    expect(duplicateError?.code).toBe('duplicate_id');
    expect(duplicateError?.nodeId).toBe(0);

    const unknownTag = stageRoot();
    const unknownLines = actionLines(unknownTag);
    const unknownParsed = encodedActionRecord(unknownLines[0]);
    appendEncodedProperty(unknownParsed, null, {
      key: 'map', enumerable: false, configurable: true,
      descriptor: { kind: 'data', writable: true, value: { type: 'Map', id: 77, properties: [] } },
    });
    unknownLines[0] = JSON.stringify(unknownParsed);
    writeActionLines(unknownTag, unknownLines);
    const unknownResult = sealAndVerify(unknownTag);
    expect(unknownResult.verified.errors.find(item => item.check === 'actions-parse')?.code)
      .toBe('unknown_node');

    const badDescriptor = stageRoot();
    const descriptorLines = actionLines(badDescriptor);
    const descriptorParsed = encodedActionRecord(descriptorLines[0]);
    descriptorParsed.facts[0].properties[0].descriptor.kind = 'mystery';
    descriptorLines[0] = JSON.stringify(descriptorParsed);
    writeActionLines(badDescriptor, descriptorLines);
    const descriptorResult = sealAndVerify(badDescriptor);
    const descriptorError = descriptorResult.verified.errors.find(item => item.check === 'actions-parse');
    expect(descriptorError?.code).toBe('invalid_shape');
    expect(String(descriptorError?.nodePath)).toContain('.descriptor');

    const nodeKey = stageRoot();
    const nodeKeyLines = actionLines(nodeKey);
    const nodeKeyParsed = encodedActionRecord(nodeKeyLines[0]);
    appendEncodedProperty(nodeKeyParsed, null, {
      key: { type: 'ref', id: 0 }, enumerable: false, configurable: true,
      descriptor: { kind: 'data', writable: true, value: 1 },
    });
    nodeKeyLines[0] = JSON.stringify(nodeKeyParsed);
    writeActionLines(nodeKey, nodeKeyLines);
    const nodeKeyResult = sealAndVerify(nodeKey);
    const nodeKeyError = nodeKeyResult.verified.errors.find(item => item.check === 'actions-parse');
    expect(nodeKeyError?.code).toBe('invalid_shape');
    expect(nodeKeyError?.referencedId).toBe(0);

    expect(() => decodeEvidenceRecord('{"version":2,"atMs":0,"facts":[null]}'))
      .toThrow(/invalid_shape/);
    expect(() => decodeEvidenceRecord('{"version":1,"atMs":0,"facts":[{"type":"ref","id":9}]}'))
      .toThrow(/missing_ref/);
  });

  it('D6-04 keeps a bad stdout evidence candidate before a good terminal fact', () => {
    const root = stageRoot();
    const stdoutPath = path.join(root, 'directed', 'stdout.log');
    const stdoutLines = fs.readFileSync(stdoutPath, 'utf8').split('\n').filter(Boolean);
    const goodFinal = stdoutLines.at(-1)!;
    const badParsed = JSON.parse(goodFinal) as Record<string, any>;
    appendEncodedProperty(badParsed, null, danglingRefProperty(424243));
    fs.writeFileSync(stdoutPath, `reporter: passed\n${JSON.stringify(badParsed)}\n${goodFinal}\n`);
    syncStreamDelivery(root);
    const { sealed, verified } = sealAndVerify(root);
    expect(sealed.ok).toBe(true);
    expect(verified.ok).toBe(false);
    const error = verified.errors.find(item => item.check === 'stdout-evidence-parse');
    expect(error).toMatchObject({
      file: 'directed/stdout.log',
      line: 2,
      code: 'missing_ref',
      referencedId: 424243,
    });
    expect(verified.checks.find(check => check.name === 'actions')?.ok).toBe(false);
  });

  it('D6-05 rejects the N2 case where JSONL and stdout share one damaged ref', () => {
    const root = stageRoot();
    const lines = actionLines(root);
    const stepParsed = encodedActionRecord(lines[1]);
    appendEncodedProperty(stepParsed, 'step', danglingRefProperty(5150));
    lines[1] = JSON.stringify(stepParsed);
    writeActionLines(root, lines);
    const stdoutPath = path.join(root, 'directed', 'stdout.log');
    const stdoutLines = fs.readFileSync(stdoutPath, 'utf8').split('\n').filter(Boolean);
    const finalParsed = JSON.parse(stdoutLines.at(-1)!) as Record<string, any>;
    appendEncodedProperty(finalParsed, null, danglingRefProperty(5150));
    fs.writeFileSync(stdoutPath, `reporter: passed\n${JSON.stringify(finalParsed)}\n`);
    syncStreamDelivery(root);
    const { sealed, verified } = sealAndVerify(root);
    expect(sealed.ok).toBe(true);
    expect(verified.ok).toBe(false);
    expect(verified.errors.some(
      item => item.check === 'actions-parse' && item.code === 'missing_ref' && item.referencedId === 5150,
    )).toBe(true);
    expect(() => decodeEvidenceRecord(JSON.stringify(finalParsed))).toThrow(/missing_ref/);
  });

  it('D7-01 blocks scope and tests after a build-before publication failure', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const eio = Object.assign(new Error('build-before EIO'), { code: 'EIO' });
    const scopeCalls = vi.fn(fakeScope as never);
    const testSpawn = vi.fn();
    const io = baseRunIo({
      writeFileSync: (file: string, data: string) => {
        if (String(file).endsWith('build-before.json')) throw eio;
        fs.writeFileSync(file, data);
      },
    });
    const { exitCode, result } = await runSuite({
      suite: 'directed', out, cwd, env: {}, spawnImpl: testSpawn,
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      collectScopeImpl: scopeCalls,
      io,
    });
    expect(exitCode).toBe(1);
    expect(scopeCalls).not.toHaveBeenCalled();
    expect(testSpawn).not.toHaveBeenCalled();
    expect(result.state).toBe('not_started');
    expect(result.childCode).toBeNull();
    expect(result.childSignal).toBeNull();
    expect(result.scope).toBeNull();
    const persisted = readFixtureJson(path.join(out, 'run-result.json')) as Record<string, any>;
    const writeError = persisted.evidenceErrors.find((entry: any) => entry.label === 'build-before-write');
    expect(writeError?.error?.code).toBe('EIO');
    expect(JSON.stringify(writeError)).toContain('build-before EIO');
  });

  it('D7-02 blocks execution when the initial run-result or host-temp creation fails', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const eio = Object.assign(new Error('initial run-result EIO'), { code: 'EIO' });
    let runResultWrites = 0;
    const scopeCalls = vi.fn(fakeScope as never);
    const testSpawn = vi.fn();
    const io = baseRunIo({
      writeFileSync: (file: string, data: string) => {
        if (String(file).endsWith('run-result.json') && ++runResultWrites === 1) throw eio;
        fs.writeFileSync(file, data);
      },
    });
    const initial = await runSuite({
      suite: 'directed', out, cwd, env: {}, spawnImpl: testSpawn,
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      collectScopeImpl: scopeCalls,
      io,
    });
    expect(initial.exitCode).toBe(1);
    expect(scopeCalls).not.toHaveBeenCalled();
    expect(testSpawn).not.toHaveBeenCalled();
    expect(initial.result.state).toBe('not_started');
    const persisted = readFixtureJson(path.join(out, 'run-result.json')) as Record<string, any>;
    expect(persisted.evidenceErrors.some(
      (entry: any) => entry.label === 'run-result-write' && entry.error?.code === 'EIO',
    )).toBe(true);

    const hostCwd = makeRunCwd();
    const hostOut = makeOutDir();
    const mkdirError = Object.assign(new Error('host-temp EACCES'), { code: 'EACCES' });
    const hostScope = vi.fn(fakeScope as never);
    const hostSpawn = vi.fn();
    const host = await runSuite({
      suite: 'directed', out: hostOut, cwd: hostCwd, env: {}, spawnImpl: hostSpawn,
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      collectScopeImpl: hostScope,
      io: baseRunIo({
        mkdirSync: (dir: string) => {
          if (String(dir).endsWith('host-temp')) throw mkdirError;
          fs.mkdirSync(dir, { recursive: true });
        },
      }),
    });
    expect(host.exitCode).toBe(1);
    expect(hostScope).not.toHaveBeenCalled();
    expect(hostSpawn).not.toHaveBeenCalled();
    expect(host.result.state).toBe('not_started');
    expect(JSON.stringify(host.result.evidenceErrors)).toContain('host-temp EACCES');
  });

  it('D7-03 keeps scope facts but does not spawn tests when scope-result publication fails', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const eio = Object.assign(new Error('scope-result EIO'), { code: 'EIO' });
    const calls: Array<{ args: string[] }> = [];
    const spawnImpl = (_command: string, args: string[]) => {
      calls.push({ args });
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      process.nextTick(() => {
        if (args.includes('list')) {
          fs.writeFileSync(path.join(out, 'scope-files.json'), JSON.stringify(
            DIRECTED_FILES.map(file => ({ file: `/repo/${file}`, projectName: 'fast' })),
          ));
        }
        child.emit('close', 0, null);
      });
      return child;
    };
    const { exitCode, result } = await runSuite({
      suite: 'directed', out, cwd, env: {}, spawnImpl,
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      io: baseRunIo({
        writeFileSync: (file: string, data: string) => {
          if (String(file).endsWith('scope-result.json')) throw eio;
          fs.writeFileSync(file, data);
        },
      }),
    });
    expect(exitCode).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain('list');
    expect(result.scope?.ok).toBe(false);
    expect(result.scope?.fileCount).toBe(DIRECTED_FILES.length);
    expect(result.state).toBe('not_started');
    expect(fs.existsSync(path.join(out, 'scope.stdout.log'))).toBe(true);
    expect(JSON.stringify(result.evidenceErrors)).toContain('scope-result EIO');
  });

  it('D7-04 keeps preflight and final publication causes separately', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const preflightError = Object.assign(new Error('preflight EIO'), { code: 'EIO' });
    const finalError = Object.assign(new Error('final run-result EIO'), { code: 'EIO' });
    let runResultWrites = 0;
    const scopeCalls = vi.fn(fakeScope as never);
    const testSpawn = vi.fn();
    const io = baseRunIo({
      writeFileSync: (file: string, data: string) => {
        const target = String(file);
        if (target.endsWith('build-before.json')) throw preflightError;
        if (target.endsWith('run-result.json') && ++runResultWrites === 2) throw finalError;
        fs.writeFileSync(file, data);
      },
    });
    const { exitCode, result } = await runSuite({
      suite: 'directed', out, cwd, env: {}, spawnImpl: testSpawn,
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      collectScopeImpl: scopeCalls,
      io,
    });
    expect(exitCode).toBe(1);
    expect(scopeCalls).not.toHaveBeenCalled();
    expect(testSpawn).not.toHaveBeenCalled();
    const serialized = JSON.stringify(result.evidenceErrors);
    expect(serialized).toContain('preflight EIO');
    expect(serialized).toContain('final run-result EIO');
  });

  it('D7-05 keeps one scope and one test spawn in the normal chain', async () => {
    const cwd = makeRunCwd();
    const out = makeOutDir();
    const scopeCalls = vi.fn(fakeScope as never);
    const spawns: Array<Record<string, unknown>> = [];
    const { exitCode } = await runSuite({
      suite: 'directed', out, cwd, env: {}, spawnImpl: fakeSpawn(spawns),
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      collectScopeImpl: scopeCalls,
      io: baseRunIo(),
    });
    expect(exitCode).toBe(0);
    expect(scopeCalls).toHaveBeenCalledTimes(1);
    expect(spawns).toHaveLength(1);
  });

  it('D8-01 accepts the exact full selection and whitespace-only variation', async () => {
    const variants: Array<[string, string]> = [
      ['exact', FULL_TEST_RUN_SCRIPT],
      ['whitespace', `  ${FULL_TEST_RUN_SCRIPT.split(' ').join('   ')}\n`],
    ];
    for (const [label, script] of variants) {
      const cwd = makeRunCwd();
      const packagePath = path.join(cwd, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as Record<string, any>;
      pkg.scripts['test:run'] = script;
      const packageBytes = Buffer.from(`${JSON.stringify(pkg, null, 2)}\n`);
      fs.writeFileSync(packagePath, packageBytes);
      const out = makeOutDir();
      const scopeCalls = vi.fn(fakeScope as never);
      const spawns: Array<Record<string, unknown>> = [];
      const { exitCode, result } = await runSuite({
        suite: 'full', out, cwd, env: {}, spawnImpl: fakeSpawn(spawns),
        collectContextImpl: () => fakeContext('linux'),
        collectSourceImpl: cleanSource,
        collectScopeImpl: scopeCalls,
        io: baseRunIo(),
      });
      expect(exitCode, label).toBe(0);
      expect(scopeCalls, label).toHaveBeenCalledTimes(1);
      expect(spawns, label).toHaveLength(1);
      expect(fs.readFileSync(path.join(out, 'package-before.json')), label).toEqual(packageBytes);
      expect(fs.readFileSync(path.join(out, 'package-after.json')), label).toEqual(packageBytes);
      const run = readFixtureJson(path.join(out, 'run-result.json')) as Record<string, any>;
      expect(run.testRun.script, label).toBe(script);
      expect(run.testRun.packageJson.beforeSha256, label)
        .toBe(run.testRun.packageJson.afterSha256);
      expect(result.testRun?.packageJson?.beforeSha256, label)
        .toBe(shaOf(packageBytes.toString('utf8')));
    }
  });

  it('D8-02 blocks unsupported selection options and records the original script', async () => {
    const variants: Array<[string, string]> = [
      ['testNamePattern', `${FULL_TEST_RUN_SCRIPT} --testNamePattern=owned`],
      ['exclude', `${FULL_TEST_RUN_SCRIPT} --exclude=tests/a.test.ts`],
      ['file-argument', `${FULL_TEST_RUN_SCRIPT} tests/foo.test.ts`],
      ['shard', `${FULL_TEST_RUN_SCRIPT} --shard=1/2`],
      ['shell-chain', `${FULL_TEST_RUN_SCRIPT} && echo done`],
      ['env-assignment', `FOO=1 ${FULL_TEST_RUN_SCRIPT}`],
      ['duplicate-project', `${FULL_TEST_RUN_SCRIPT} --project=fast`],
      ['reordered-project', FULL_TEST_RUN_SCRIPT.replace(
        '--project=fast --project=resource', '--project=resource --project=fast',
      )],
    ];
    for (const [label, script] of variants) {
      const cwd = makeRunCwd();
      const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as Record<string, any>;
      pkg.scripts['test:run'] = script;
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify(pkg));
      const out = makeOutDir();
      const scopeCalls = vi.fn(fakeScope as never);
      const testSpawn = vi.fn();
      const { exitCode, result } = await runSuite({
        suite: 'full', out, cwd, env: {}, spawnImpl: testSpawn,
        collectContextImpl: () => fakeContext('linux'),
        collectSourceImpl: cleanSource,
        collectScopeImpl: scopeCalls,
        io: baseRunIo(),
      });
      expect(exitCode, label).toBe(1);
      expect(scopeCalls, label).not.toHaveBeenCalled();
      expect(testSpawn, label).not.toHaveBeenCalled();
      expect(result.state, label).toBe('not_started');
      const selectionError = result.evidenceErrors.find(entry => entry.label === 'selection_unsupported');
      expect(selectionError, label).toBeDefined();
      expect(JSON.stringify(selectionError), label).toContain(script);
      expect(result.testRun?.script, label).toBe(script);
    }
  });

  it('D8-03 blocks the test spawn when the package changes during scope', async () => {
    const cwd = makeRunCwd();
    const packagePath = path.join(cwd, 'package.json');
    const scopeCalls = vi.fn((options: never) => {
      const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as Record<string, any>;
      pkg.scripts['test:run'] = `${FULL_TEST_RUN_SCRIPT} --testNamePattern=late`;
      fs.writeFileSync(packagePath, JSON.stringify(pkg));
      return (fakeScope as (value: never) => unknown)(options);
    });
    const out = makeOutDir();
    const testSpawn = vi.fn();
    const { exitCode, result } = await runSuite({
      suite: 'full', out, cwd, env: {}, spawnImpl: testSpawn,
      collectContextImpl: () => fakeContext('linux'),
      collectSourceImpl: cleanSource,
      collectScopeImpl: scopeCalls,
      io: baseRunIo(),
    });
    expect(exitCode).toBe(1);
    expect(testSpawn).not.toHaveBeenCalled();
    expect(result.state).toBe('not_started');
    expect(result.childCode).toBeNull();
    expect(result.evidenceErrors.some(entry => entry.label === 'selection_changed_before_test')).toBe(true);
    expect(result.evidenceErrors.some(entry => entry.label === 'selection_changed_after_test')).toBe(true);
    expect(result.testRun?.packageJson?.beforeSha256)
      .not.toBe(result.testRun?.packageJson?.afterSha256);
  });

  it('D8-04 keeps the real child result but fails when the package changes after scope', async () => {
    const cwd = makeRunCwd();
    const packagePath = path.join(cwd, 'package.json');
    const spawns: Array<Record<string, unknown>> = [];
    const baseSpawn = fakeSpawn(spawns);
    const spawnImpl = (command: string, args: string[], options: Record<string, unknown>) => {
      const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as Record<string, any>;
      pkg.scripts['test:run'] = `${FULL_TEST_RUN_SCRIPT} --testNamePattern=late`;
      fs.writeFileSync(packagePath, JSON.stringify(pkg));
      return baseSpawn(command, args, options);
    };
    const out = makeOutDir();
    const { exitCode, result } = await runSuite({
      suite: 'full', out, cwd, env: {}, spawnImpl,
      collectContextImpl: () => fakeContext('linux'),
      collectSourceImpl: cleanSource,
      collectScopeImpl: fakeScope,
      io: baseRunIo(),
    });
    expect(exitCode).toBe(1);
    expect(spawns).toHaveLength(1);
    expect(result.state).toBe('finished');
    expect(result.childCode).toBe(0);
    expect(result.evidenceErrors.some(entry => entry.label === 'selection_changed_before_test')).toBe(false);
    expect(result.evidenceErrors.some(entry => entry.label === 'selection_changed_after_test')).toBe(true);
    expect(result.testRun?.packageJson?.beforeSha256)
      .not.toBe(result.testRun?.packageJson?.afterSha256);
  });

  it('D8-05 rejects self-consistent package originals with an unsupported selection', () => {
    const root = stageRoot({ linux: true });
    const tamperedScript = `${FULL_TEST_RUN_SCRIPT} --testNamePattern=owned`;
    const tamperedText = `${JSON.stringify({
      name: 'chestnut-acceptance-fixture',
      private: true,
      scripts: { 'test:run': tamperedScript },
    }, null, 2)}\n`;
    fs.writeFileSync(path.join(root, 'full', 'package-before.json'), tamperedText);
    fs.writeFileSync(path.join(root, 'full', 'package-after.json'), tamperedText);
    mutateJson(path.join(root, 'full', 'run-result.json'), value => {
      const testRun = value.testRun as Record<string, any>;
      testRun.script = tamperedScript;
      testRun.packageJson.beforeSha256 = shaOf(tamperedText);
      testRun.packageJson.afterSha256 = shaOf(tamperedText);
    });
    mutateJson(path.join(root, 'full', 'scope-result.json'), value => {
      const selection = value.selection as Record<string, any>;
      selection.script = tamperedScript;
      selection.packageJsonSha256 = shaOf(tamperedText);
    });
    const { sealed, verified } = sealAndVerify(root, 'Linux');
    expect(sealed.ok).toBe(true);
    expect(verified.ok).toBe(false);
    const error = verified.errors.find(item => item.check === 'selection');
    expect(JSON.stringify(error)).toContain('unsupported test:run shape');
  });

  it('D8-06 rejects package hash, script and scope-selection mismatches', () => {
    const hashMismatch = stageRoot({ linux: true });
    const otherText = `${JSON.stringify({
      name: 'other-fixture',
      private: true,
      scripts: { 'test:run': FULL_TEST_RUN_SCRIPT },
    }, null, 2)}\n`;
    fs.writeFileSync(path.join(hashMismatch, 'full', 'package-after.json'), otherText);
    const hashResult = sealAndVerify(hashMismatch, 'Linux');
    expect(hashResult.verified.ok).toBe(false);
    expect(hashResult.verified.errors.some(
      item => item.check === 'selection' && item.error.includes('package-after.json'),
    )).toBe(true);

    const scopeMismatch = stageRoot({ linux: true });
    mutateJson(path.join(scopeMismatch, 'full', 'scope-result.json'), value => {
      const selection = value.selection as Record<string, any>;
      selection.script = `${FULL_TEST_RUN_SCRIPT} --exclude=none`;
    });
    const scopeResult = sealAndVerify(scopeMismatch, 'Linux');
    expect(scopeResult.verified.ok).toBe(false);
    expect(scopeResult.verified.errors.some(
      item => item.check === 'scope' && item.error.includes('scope selection mismatch'),
    )).toBe(true);

    const changedDuringRun = stageRoot({ linux: true });
    mutateJson(path.join(changedDuringRun, 'full', 'run-result.json'), value => {
      const testRun = value.testRun as Record<string, any>;
      testRun.packageJson.afterSha256 = shaOf('other-bytes');
    });
    const changedResult = sealAndVerify(changedDuringRun, 'Linux');
    expect(changedResult.verified.ok).toBe(false);
    expect(changedResult.verified.errors.some(
      item => item.check === 'selection' && item.error.includes('changed during acceptance'),
    )).toBe(true);
  });

  it('D8-NR1 rejects commands that diverge from the fixed run and scope commands', () => {
    const runExtra = stageRoot({ linux: true });
    mutateJson(path.join(runExtra, 'full', 'run-result.json'), value => {
      (value.command as string[]).push('--testNamePattern=unreviewed');
    });
    const runResult = sealAndVerify(runExtra, 'Linux');
    expect(runResult.sealed.ok).toBe(true);
    expect(runResult.verified.ok).toBe(false);
    expect(runResult.verified.errors.some(
      item => item.check === 'full' && item.error.includes('fixed run command'),
    )).toBe(true);

    const scopeExtra = stageRoot({ linux: true });
    mutateJson(path.join(scopeExtra, 'full', 'scope-result.json'), value => {
      (value.command as string[]).push('--testNamePattern=unreviewed');
    });
    const scopeResult = sealAndVerify(scopeExtra, 'Linux');
    expect(scopeResult.sealed.ok).toBe(true);
    expect(scopeResult.verified.ok).toBe(false);
    expect(scopeResult.verified.errors.some(
      item => item.check === 'scope' && item.error.includes('fixed command'),
    )).toBe(true);

    const argv0 = stageRoot({ linux: true });
    mutateJson(path.join(argv0, 'full', 'run-result.json'), value => {
      (value.command as string[])[0] = 'unreviewed-command';
    });
    const argvResult = sealAndVerify(argv0, 'Linux');
    expect(argvResult.sealed.ok).toBe(true);
    expect(argvResult.verified.ok).toBe(false);
    expect(argvResult.verified.errors.some(
      item => item.check === 'full' && item.error.includes('fixed run command'),
    )).toBe(true);

    const directedScope = stageRoot();
    mutateJson(path.join(directedScope, 'directed', 'scope-result.json'), value => {
      (value.command as string[]).push('--exclude=tests/a.test.ts');
    });
    const directedResult = sealAndVerify(directedScope);
    expect(directedResult.sealed.ok).toBe(true);
    expect(directedResult.verified.ok).toBe(false);
    expect(directedResult.verified.errors.some(
      item => item.check === 'scope' && item.error.includes('fixed command'),
    )).toBe(true);
  });

  it('D3-11 does not spawn tests when collection or test:run selection is invalid', async () => {
    const cwd = makeRunCwd();
    const packageFile = path.join(cwd, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as { scripts: Record<string, string> };
    pkg.scripts['test:run'] = 'vitest run --config .config/vitest.config.ts --project=fast';
    fs.writeFileSync(packageFile, JSON.stringify(pkg));
    const spawnImpl = vi.fn();
    const out = makeOutDir();
    const failedSelection = await runSuite({
      suite: 'full', out, cwd, env: {}, spawnImpl,
      collectContextImpl: () => fakeContext('linux'),
      collectSourceImpl: cleanSource,
      collectScopeImpl: fakeScope,
      io: baseRunIo(),
    });
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(failedSelection.exitCode).toBe(1);
    expect(JSON.stringify(failedSelection.result.evidenceErrors))
      .toContain('unsupported test:run shape');
    expect(JSON.stringify(failedSelection.result.evidenceErrors))
      .toContain('--project=fast');

    const scopeCwd = makeRunCwd();
    const scopeOut = makeOutDir();
    const testSpawn = vi.fn();
    const failedScope = await runSuite({
      suite: 'directed', out: scopeOut, cwd: scopeCwd, env: {}, spawnImpl: testSpawn,
      collectContextImpl: () => fakeContext(),
      collectSourceImpl: cleanSource,
      collectScopeImpl: () => ({
        ok: false,
        files: [],
        projects: null,
        result: {
          evidenceErrors: [{ label: 'D3-11', error: 'scope collection failed' }],
          streamDelivery: {
            stdout: { receivedBytes: 0, persistedBytes: 0, forwardedBytes: 0, fileClosed: true, forwardSettled: true },
            stderr: { receivedBytes: 0, persistedBytes: 0, forwardedBytes: 0, fileClosed: true, forwardSettled: true },
          },
        },
      }),
      io: baseRunIo(),
    });
    expect(testSpawn).not.toHaveBeenCalled();
    expect(failedScope.exitCode).toBe(1);
    expect(JSON.stringify(failedScope.result.evidenceErrors)).toContain('scope collection failed');
  });

  it('D4-04 rejects incomplete or contradictory stage-status facts', () => {
    const mutations: Array<[string, (status: Record<string, any>) => void]> = [
      ['stage not finished', status => { status.stages.install.state = 'started'; }],
      ['missing command', status => { status.stages.static.commands.pop(); }],
      ['child exit non-zero', status => { status.stages.install.commands[0].childExitCode = 1; }],
      ['log exit non-zero', status => { status.stages.build.commands[0].logExitCode = 1; }],
      ['stage errors', status => { status.stages.tooling.errors = [{ label: 'D4-04' }]; }],
      ['invalid time', status => { status.stages.tooling.commands[0].endedAt = 'not-a-time'; }],
      ['argv mismatch', status => { status.stages.static.commands[0].command.pop(); }],
      ['missing stage', status => { delete status.stages.build; }],
    ];
    for (const [label, mutate] of mutations) {
      const root = stageRoot();
      const statusFile = path.join(root, 'stage-status.json');
      const status = readFixtureJson(statusFile) as Record<string, any>;
      mutate(status);
      writeFixtureJson(statusFile, status);
      const { sealed, verified } = sealAndVerify(root);
      expect(sealed.ok, label).toBe(true);
      expect(verified.ok, label).toBe(false);
      expect(verified.errors.some(error => error.check === 'stage-status'), label).toBe(true);
    }
  });

  function archiveFixtureRoot() {
    const root = createTrackedTempDirSync('archive-root-');
    roots.push(root);
    fs.mkdirSync(path.join(root, '.hidden'));
    fs.writeFileSync(path.join(root, '.hidden', 'raw.jsonl'), 'hidden\n');
    fs.mkdirSync(path.join(root, 'empty-dir'));
    fs.writeFileSync(path.join(root, 'top.txt'), 'top\n');
    return root;
  }

  function archiveTransport() {
    const transport = createTrackedTempDirSync('archive-transport-');
    roots.push(transport);
    return transport;
  }

  function fakeTar(mutate?: (args: string[]) => void) {
    return (command: string, args: string[]) => {
      mutate?.(args);
      fs.writeFileSync(args[1], Buffer.from('synthetic-tar'));
      return { status: 0, signal: null, stdout: '', stderr: '' };
    };
  }

  it('D4-05 archives hidden files and empty directories with a stable digest', () => {
    const root = archiveFixtureRoot();
    const transport = archiveTransport();
    const result = archiveRoot({ root, out: transport, spawnSyncImpl: fakeTar() });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(transport, 'evidence.tar'))).toBe(true);
    expect(fs.readFileSync(path.join(transport, 'evidence.tar.sha256'), 'utf8'))
      .toMatch(/^[a-f0-9]{64}  evidence\.tar\n$/);
    const resultJson = readFixtureJson(path.join(transport, 'archive-result.json')) as Record<string, any>;
    expect(resultJson.entries).toBeGreaterThan(0);
    const list = fs.readFileSync(path.join(transport, 'archive-files.nul'), 'utf8')
      .split('\0').filter(Boolean);
    expect(list).toContain('.hidden/raw.jsonl');
    expect(list).toContain('empty-dir');
  });

  it('D4-06 rejects tar failures, source changes and digest write failures', () => {
    const failedRoot = archiveFixtureRoot();
    const failedTransport = archiveTransport();
    const failed = archiveRoot({
      root: failedRoot,
      out: failedTransport,
      spawnSyncImpl: () => ({ status: 7, signal: null, stdout: '', stderr: 'tar failed' }),
    });
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed.errors)).toContain('tar failed');
    expect(fs.existsSync(path.join(failedTransport, 'evidence.tar.sha256'))).toBe(false);

    const changedRoot = archiveFixtureRoot();
    const changedTransport = archiveTransport();
    const changed = archiveRoot({
      root: changedRoot,
      out: changedTransport,
      spawnSyncImpl: fakeTar(() => {
        fs.writeFileSync(path.join(changedRoot, 'top.txt'), 'changed during tar\n');
      }),
    });
    expect(changed.ok).toBe(false);
    expect(JSON.stringify(changed.errors)).toContain('archive-unstable');

    const digestRoot = archiveFixtureRoot();
    const digestTransport = archiveTransport();
    const digest = archiveRoot({
      root: digestRoot,
      out: digestTransport,
      spawnSyncImpl: fakeTar(),
      writeFileSyncImpl: (file: string, data: string) => {
        if (String(file).endsWith('.sha256')) throw new Error('digest write failed');
        fs.writeFileSync(file, data);
      },
    });
    expect(digest.ok).toBe(false);
    expect(JSON.stringify(digest.errors)).toContain('digest write failed');

    const overlap = archiveRoot({
      root: digestRoot,
      out: path.join(digestRoot, 'transport'),
      spawnSyncImpl: fakeTar(),
    });
    expect(overlap.ok).toBe(false);
  });

  it('D4-07 retains link/special facts and refuses incomplete archives', () => {
    const root = archiveFixtureRoot();
    const linkTarget = path.join(createTrackedTempDirSync('acceptance-link-target-'), 'external-target');
    roots.push(path.dirname(linkTarget));
    fs.writeFileSync(linkTarget, 'outside');
    fs.symlinkSync(linkTarget, path.join(root, 'outside-link'));
    const transport = archiveTransport();
    const result = archiveRoot({ root, out: transport, spawnSyncImpl: fakeTar() });
    expect(result.ok).toBe(false);
    const resultJson = readFixtureJson(path.join(transport, 'archive-result.json')) as Record<string, any>;
    expect(JSON.stringify(resultJson.excluded)).toContain('symlink');
    expect(JSON.stringify(resultJson.excluded)).toContain('outside-link');
    expect(fs.readFileSync(linkTarget, 'utf8')).toBe('outside');
  });

  it('D9-01 archives safe entries and digests a partial package with a link', () => {
    const root = archiveFixtureRoot();
    const targetDir = createTrackedTempDirSync('acceptance-link-target-');
    roots.push(targetDir);
    const linkTarget = path.join(targetDir, 'external-target');
    fs.writeFileSync(linkTarget, 'outside');
    fs.symlinkSync(linkTarget, path.join(root, 'outside-link'));
    const transport = archiveTransport();
    const tarArgs: string[][] = [];
    const result = archiveRoot({
      root,
      out: transport,
      spawnSyncImpl: (command: string, args: string[]) => {
        tarArgs.push(args);
        fs.writeFileSync(args[1], Buffer.from('synthetic-tar'));
        return { status: 0, signal: null, stdout: 'tar-out', stderr: 'tar-err' };
      },
    });
    expect(result.ok).toBe(false);
    expect(result.result.archiveState).toBe('partial');
    expect(fs.readFileSync(path.join(transport, 'evidence.tar'), 'utf8')).toBe('synthetic-tar');
    expect(result.result.sha256).toBe(shaOf('synthetic-tar'));
    expect(result.result.bytes).toBe('synthetic-tar'.length);
    const digest = fs.readFileSync(path.join(transport, 'evidence.tar.sha256'), 'utf8').trim();
    expect(digest).toBe(`${shaOf('synthetic-tar')}  evidence.tar`);
    expect(fs.readFileSync(path.join(transport, 'tar.stdout.log'), 'utf8')).toBe('tar-out');
    expect(fs.readFileSync(path.join(transport, 'tar.stderr.log'), 'utf8')).toBe('tar-err');
    const resultJson = readFixtureJson(path.join(transport, 'archive-result.json')) as Record<string, any>;
    expect(resultJson.archiveState).toBe('partial');
    expect(resultJson.excluded).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'outside-link', type: 'symlink', target: linkTarget }),
    ]));
    expect(JSON.stringify(resultJson.safeEntries)).toContain('top.txt');
    expect(JSON.stringify(resultJson.safeEntries)).not.toContain('outside-link');
    expect(JSON.stringify(resultJson.errors)).toContain('outside-link');
    const list = fs.readFileSync(path.join(transport, 'archive-files.nul'), 'utf8')
      .split('\0').filter(Boolean);
    expect(list).toContain('top.txt');
    expect(list).toContain('.hidden/raw.jsonl');
    expect(list).not.toContain('outside-link');
    expect(tarArgs).toHaveLength(1);
    expect(fs.readFileSync(linkTarget, 'utf8')).toBe('outside');
  });

  it('D9-02 still archives safe files when one entry is unreadable', () => {
    const root = archiveFixtureRoot();
    const secret = path.join(root, 'secret.txt');
    fs.writeFileSync(secret, 'secret');
    fs.chmodSync(secret, 0o000);
    const linkTarget = path.join(createTrackedTempDirSync('acceptance-link-target-'), 'target');
    roots.push(path.dirname(linkTarget));
    fs.writeFileSync(linkTarget, 'outside');
    fs.symlinkSync(linkTarget, path.join(root, 'outside-link'));
    const transport = archiveTransport();
    let tarCalls = 0;
    try {
      const result = archiveRoot({
        root,
        out: transport,
        spawnSyncImpl: (_command: string, args: string[]) => {
          tarCalls += 1;
          fs.writeFileSync(args[1], Buffer.from('partial-tar'));
          return { status: 0, signal: null, stdout: '', stderr: '' };
        },
      });
      expect(result.ok).toBe(false);
      expect(result.result.archiveState).toBe('partial');
      expect(tarCalls).toBe(1);
      expect(result.result.sha256).toBe(shaOf('partial-tar'));
      const list = fs.readFileSync(path.join(transport, 'archive-files.nul'), 'utf8')
        .split('\0').filter(Boolean);
      expect(list).toContain('top.txt');
      expect(list).not.toContain('secret.txt');
      expect(JSON.stringify(result.result.errors)).toContain('secret.txt');
      expect(JSON.stringify(result.result.excluded)).toContain('outside-link');
      expect(fs.readFileSync(linkTarget, 'utf8')).toBe('outside');
    } finally {
      fs.chmodSync(secret, 0o644);
    }
  });

  it('D9-03 does not start tar when the root or entry list cannot be established', () => {
    const listRoot = archiveFixtureRoot();
    const listTransport = archiveTransport();
    let listTarCalls = 0;
    const listFailure = archiveRoot({
      root: listRoot,
      out: listTransport,
      spawnSyncImpl: () => { listTarCalls += 1; return { status: 0, signal: null }; },
      writeFileSyncImpl: (file: string, data: string) => {
        if (String(file).endsWith('archive-files.nul')) throw new Error('list write failed');
        fs.writeFileSync(file, data);
      },
    });
    expect(listFailure.ok).toBe(false);
    expect(listFailure.result.archiveState).toBe('not_created');
    expect(listTarCalls).toBe(0);
    expect(JSON.stringify(listFailure.result.blocking)).toContain('list write failed');
    expect(fs.existsSync(path.join(listTransport, 'evidence.tar'))).toBe(false);

    const rootDir = archiveFixtureRoot();
    const transport = archiveTransport();
    let rootTarCalls = 0;
    fs.chmodSync(rootDir, 0o000);
    try {
      const unreadable = archiveRoot({
        root: rootDir,
        out: transport,
        spawnSyncImpl: () => { rootTarCalls += 1; return { status: 0, signal: null }; },
      });
      expect(unreadable.ok).toBe(false);
      expect(unreadable.result.archiveState).toBe('not_created');
      expect(rootTarCalls).toBe(0);
      expect(JSON.stringify(unreadable.result.blocking)).toContain('archive-root');
      expect(JSON.stringify(unreadable.result.blocking)).toContain('EACCES');
    } finally {
      fs.chmodSync(rootDir, 0o755);
    }
  });

  it('D9-04 keeps delivery errors separate from a successful tar', () => {
    const unstableRoot = archiveFixtureRoot();
    const unstableTransport = archiveTransport();
    const unstable = archiveRoot({
      root: unstableRoot,
      out: unstableTransport,
      spawnSyncImpl: (_command: string, args: string[]) => {
        fs.writeFileSync(args[1], Buffer.from('unstable-tar'));
        fs.writeFileSync(path.join(unstableRoot, 'top.txt'), 'changed during tar\n');
        return { status: 0, signal: null, stdout: '', stderr: '' };
      },
    });
    expect(unstable.ok).toBe(false);
    expect(unstable.result.archiveState).toBe('partial');
    expect(unstable.result.sha256).toBe(shaOf('unstable-tar'));
    expect(JSON.stringify(unstable.result.errors)).toContain('archive-unstable');

    const lateErrorRoot = archiveFixtureRoot();
    const lateErrorTransport = archiveTransport();
    const lateSecret = path.join(lateErrorRoot, 'late-secret.txt');
    const lateError = archiveRoot({
      root: lateErrorRoot,
      out: lateErrorTransport,
      spawnSyncImpl: (_command: string, args: string[]) => {
        fs.writeFileSync(args[1], Buffer.from('late-error-tar'));
        fs.writeFileSync(lateSecret, 'secret');
        fs.chmodSync(lateSecret, 0o000);
        return { status: 0, signal: null, stdout: '', stderr: '' };
      },
    });
    try {
      expect(lateError.result.archiveState).toBe('partial');
      expect(JSON.stringify(lateError.result.errors)).toContain('late-secret.txt');
      expect(lateError.result.sha256).toBe(shaOf('late-error-tar'));
    } finally {
      fs.chmodSync(lateSecret, 0o644);
    }

    const logRoot = archiveFixtureRoot();
    const logTransport = archiveTransport();
    const logFailure = archiveRoot({
      root: logRoot,
      out: logTransport,
      spawnSyncImpl: (_command: string, args: string[]) => {
        fs.writeFileSync(args[1], Buffer.from('log-tar'));
        return { status: 0, signal: null, stdout: 'out', stderr: 'err' };
      },
      writeFileSyncImpl: (file: string, data: string) => {
        if (String(file).endsWith('tar.stdout.log')) throw new Error('tar log write failed');
        fs.writeFileSync(file, data);
      },
    });
    expect(logFailure.ok).toBe(false);
    expect(logFailure.result.archiveState).toBe('partial');
    expect(JSON.stringify(logFailure.result.errors)).toContain('tar log write failed');
    expect(logFailure.result.sha256).toBe(shaOf('log-tar'));

    const resultRoot = archiveFixtureRoot();
    const resultTransport = archiveTransport();
    const resultFailure = archiveRoot({
      root: resultRoot,
      out: resultTransport,
      spawnSyncImpl: (_command: string, args: string[]) => {
        fs.writeFileSync(args[1], Buffer.from('result-tar'));
        return { status: 0, signal: null, stdout: '', stderr: '' };
      },
      writeFileSyncImpl: (file: string, data: string) => {
        if (String(file).endsWith('archive-result.json')) throw new Error('result write failed');
        fs.writeFileSync(file, data);
      },
    });
    expect(resultFailure.ok).toBe(false);
    expect(resultFailure.result.archiveState).toBe('partial');
    expect(JSON.stringify(resultFailure.result.errors)).toContain('result write failed');
    expect(fs.existsSync(path.join(resultTransport, 'archive-result.json'))).toBe(false);
    expect(fs.existsSync(path.join(resultTransport, 'evidence.tar.sha256'))).toBe(true);

    const digestRoot = archiveFixtureRoot();
    const digestTransport = archiveTransport();
    const digestFailure = archiveRoot({
      root: digestRoot,
      out: digestTransport,
      spawnSyncImpl: (_command: string, args: string[]) => {
        fs.writeFileSync(args[1], Buffer.from('digest-tar'));
        return { status: 0, signal: null, stdout: '', stderr: '' };
      },
      writeFileSyncImpl: (file: string, data: string) => {
        if (String(file).endsWith('.sha256')) throw new Error('digest write failed');
        fs.writeFileSync(file, data);
      },
    });
    expect(digestFailure.result.archiveState).toBe('partial');
    expect(JSON.stringify(digestFailure.result.errors)).toContain('digest write failed');
    expect(digestFailure.result.sha256).toBe(shaOf('digest-tar'));
  });

  it('D9-NR2 persists tar stdout/stderr logs as original bytes', () => {
    const root = archiveFixtureRoot();
    const transport = archiveTransport();
    const rawStdout = Buffer.from([0x61, 0xff, 0x00, 0xfe, 0x0a]);
    const rawStderr = Buffer.from([0x62, 0x80, 0x0a]);
    const result = archiveRoot({
      root,
      out: transport,
      spawnSyncImpl: (_command: string, args: string[]) => {
        fs.writeFileSync(args[1], Buffer.from('raw-tar'));
        return { status: 0, signal: null, stdout: rawStdout, stderr: rawStderr };
      },
    });
    expect(result.ok).toBe(true);
    expect(result.result.archiveState).toBe('complete');
    expect(fs.readFileSync(path.join(transport, 'tar.stdout.log'))).toEqual(rawStdout);
    expect(fs.readFileSync(path.join(transport, 'tar.stderr.log'))).toEqual(rawStderr);

    const failedRoot = archiveFixtureRoot();
    const failedTransport = archiveTransport();
    const failed = archiveRoot({
      root: failedRoot,
      out: failedTransport,
      spawnSyncImpl: () => ({
        status: 7,
        signal: null,
        stdout: Buffer.from([0x61, 0xff]),
        stderr: Buffer.from([0x62, 0xff, 0x0a]),
      }),
    });
    expect(failed.result.archiveState).toBe('not_created');
    const exitError = failed.result.errors.find(entry => entry.label === 'tar-exit');
    expect(exitError).toMatchObject({ stdoutBytes: 2, stderrBytes: 3 });
    expect(fs.readFileSync(path.join(failedTransport, 'tar.stdout.log')))
      .toEqual(Buffer.from([0x61, 0xff]));
    expect(fs.readFileSync(path.join(failedTransport, 'tar.stderr.log')))
      .toEqual(Buffer.from([0x62, 0xff, 0x0a]));
  });

  it('E08-W1 requires the workspace suite and its exact case ids on every platform', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    expect(verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' }).errors).toEqual([]);

    const missing = stageRoot();
    fs.rmSync(path.join(missing, 'workspace'), { recursive: true, force: true });
    expect(sealRoot(missing).ok).toBe(true);
    const missingResult = verifyRoot({ root: missing, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(missingResult.ok).toBe(false);
    expect(JSON.stringify(missingResult.errors)).toContain('requires the workspace suite');
  });

  it('E08-W2 rejects a pending required case with recomputed integrity digests', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    const reportPath = path.join(root, 'workspace', 'report.json');
    const report = readFixtureJson(reportPath) as Record<string, any>;
    report.testResults[1].assertionResults[0].status = 'pending';
    report.numPassedTests -= 1;
    report.numPendingTests += 1;
    writeFixtureJson(reportPath, report);
    refreshFilesManifestEntry(root, 'workspace/report.json');
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('required case T18');
    expect(JSON.stringify(verified.errors)).toContain('non-passed');
    expect(JSON.stringify(verified.errors)).not.toContain('tampered file');
  });

  it('E08-W3 rejects a report that renamed away a required case id', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    const reportPath = path.join(root, 'workspace', 'report.json');
    const report = readFixtureJson(reportPath) as Record<string, any>;
    report.testResults[0].assertionResults[0].fullName = 'two real workspaces without ids';
    writeFixtureJson(reportPath, report);
    refreshFilesManifestEntry(root, 'workspace/report.json');
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('required case T01');
    expect(JSON.stringify(verified.errors)).toContain('required case T26');
  });

  it('E08-W4 rejects an unauthorized observer signal inside the fixture archive', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    const paths = workspaceFixturePaths(root, 'T02-T25');
    const ledgerPath = path.join(paths.archiveDir, 'files', 'process-sentinel-observations.jsonl');
    const observation = JSON.parse(fs.readFileSync(ledgerPath, 'utf8').trim()) as Record<string, any>;
    observation.signals[0].approved = false;
    fs.writeFileSync(ledgerPath, `${JSON.stringify(observation)}\n`);
    refreshFixtureArchiveEntry(root, paths.fixtureId, 'files/process-sentinel-observations.jsonl');
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('unauthorized sentinel signal');
  });

  it('E08-W5 rejects fixture errors even when every target is finally gone', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    const paths = workspaceFixturePaths(root, 'T02-T25');
    const report = readFixtureJson(paths.reportPath) as Record<string, any>;
    report.errors = [{ name: 'Error', message: 'masked by final gone' }];
    writeFixtureJson(paths.reportPath, report);
    refreshFilesManifestEntry(root, 'workspace/fixtures/T02-T25-fixture-report.json');
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('terminal fixture facts not complete');
  });

  it('E08-W6 rejects an unresolved fixture target and a foreign archive path', () => {
    const unresolved = stageRoot();
    expect(sealRoot(unresolved).ok).toBe(true);
    const unresolvedPaths = workspaceFixturePaths(unresolved, 'T03');
    const unresolvedReport = readFixtureJson(unresolvedPaths.reportPath) as Record<string, any>;
    unresolvedReport.targets[0].outcome = 'unknown';
    writeFixtureJson(unresolvedPaths.reportPath, unresolvedReport);
    refreshFilesManifestEntry(unresolved, 'workspace/fixtures/T03-fixture-report.json');
    const unresolvedResult = verifyRoot({ root: unresolved, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(JSON.stringify(unresolvedResult.errors)).toContain('target not confirmed gone');

    const foreign = stageRoot();
    expect(sealRoot(foreign).ok).toBe(true);
    const foreignPaths = workspaceFixturePaths(foreign, 'T03');
    const foreignReport = readFixtureJson(foreignPaths.reportPath) as Record<string, any>;
    foreignReport.archiveDir = path.join(foreign, 'workspace', 'fixtures', 'foreign');
    writeFixtureJson(foreignPaths.reportPath, foreignReport);
    refreshFilesManifestEntry(foreign, 'workspace/fixtures/T03-fixture-report.json');
    const foreignResult = verifyRoot({ root: foreign, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(JSON.stringify(foreignResult.errors)).toContain('archiveDir mismatch');
  });

  it('2287 C preserves identity and path semantics across repeated relocation', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    const metadataPath = path.join(root, 'metadata.json');
    const metadata = readFixtureJson(metadataPath) as Record<string, unknown>;
    const moved = `${root} relocated'`;
    fs.renameSync(root, moved);
    roots[roots.indexOf(root)] = moved;
    expect(fs.existsSync(root)).toBe(false);
    expect(readFixtureJson(path.join(moved, 'metadata.json'))).toEqual(metadata);
    expect(verifyRoot({ root: moved, sha: SHA, platform: 'macOS', nodeMajor: '22' }).errors).toEqual([]);

    const movedAgain = `${moved} again`;
    fs.renameSync(moved, movedAgain);
    roots[roots.indexOf(moved)] = movedAgain;
    expect(verifyRoot({ root: movedAgain, sha: SHA, platform: 'macOS', nodeMajor: '22' }).errors).toEqual([]);
  });

  it('2287 C rejects absent and non-absolute recorded roots without a cwd fallback', () => {
    for (const value of [undefined, 'relative/root', '/recorded\0root']) {
      const root = stageRoot();
      expect(sealRoot(root).ok).toBe(true);
      const metadataPath = path.join(root, 'metadata.json');
      const metadata = readFixtureJson(metadataPath) as Record<string, any>;
      if (value === undefined) delete metadata.root;
      else metadata.root = value;
      writeFixtureJson(metadataPath, metadata);
      refreshFilesManifestEntry(root, 'metadata.json');
      const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
      expect(verified.ok).toBe(false);
      expect(JSON.stringify(verified.errors)).toContain('recorded root must be an absolute POSIX path');
    }
  });

  it('E08-W7 rejects a missing fixture case and missing isolation job facts', () => {
    const missing = stageRoot();
    expect(sealRoot(missing).ok).toBe(true);
    const paths = workspaceFixturePaths(missing, 'T18');
    const report = readFixtureJson(paths.reportPath) as Record<string, any>;
    report.fixtureId = 'X18-fixture';
    writeFixtureJson(paths.reportPath, report);
    refreshFilesManifestEntry(missing, 'workspace/fixtures/T18-fixture-report.json');
    const missingResult = verifyRoot({ root: missing, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(JSON.stringify(missingResult.errors)).toContain('missing fixture report for T18');

    const noJob = stageRoot();
    expect(sealRoot(noJob).ok).toBe(true);
    const runPath = path.join(noJob, 'workspace', 'run-result.json');
    const run = readFixtureJson(runPath) as Record<string, any>;
    run.workspace.isolationJob = '';
    writeFixtureJson(runPath, run);
    const metadataPath = path.join(noJob, 'metadata.json');
    const metadata = readFixtureJson(metadataPath) as Record<string, any>;
    metadata.suites.workspace.runResult.workspace.isolationJob = '';
    writeFixtureJson(metadataPath, metadata);
    refreshFilesManifestEntry(noJob, 'workspace/run-result.json');
    refreshFilesManifestEntry(noJob, 'metadata.json');
    const noJobResult = verifyRoot({ root: noJob, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(JSON.stringify(noJobResult.errors)).toContain('isolation job environment');
    expect(JSON.stringify(noJobResult.errors)).not.toContain('metadata-original-mismatch');
  });

  it('E08-W8 rejects scope project drift, delivery errors and archive tampering', () => {
    const scope = stageRoot();
    expect(sealRoot(scope).ok).toBe(true);
    const scopePath = path.join(scope, 'workspace', 'scope-files.json');
    const files = readFixtureJson(scopePath) as Array<Record<string, any>>;
    files[0].projectName = 'fast';
    writeFixtureJson(scopePath, files);
    refreshFilesManifestEntry(scope, 'workspace/scope-files.json');
    const scopeResult = verifyRoot({ root: scope, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(JSON.stringify(scopeResult.errors)).toContain('projectName');

    const delivery = stageRoot();
    expect(sealRoot(delivery).ok).toBe(true);
    const deliveryPaths = workspaceFixturePaths(delivery, 'T18');
    fs.appendFileSync(
      deliveryPaths.deliveryPath,
      `${JSON.stringify({ recordedAt: '2026-11-29T00:00:02.000Z', action: 'archive', outcome: 'failed', error: { name: 'Error' } })}\n`,
    );
    refreshFilesManifestEntry(delivery, 'workspace/fixtures/T18-fixture-delivery.jsonl');
    const deliveryResult = verifyRoot({ root: delivery, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(JSON.stringify(deliveryResult.errors)).toContain('delivery ledger contains errors');

    const tampered = stageRoot();
    expect(sealRoot(tampered).ok).toBe(true);
    const tamperedPaths = workspaceFixturePaths(tampered, 'T18');
    fs.appendFileSync(path.join(tamperedPaths.archiveDir, 'sources/ws/.chestnut/audit.tsv'), 'tampered\n');
    refreshFilesManifestEntry(tampered, 'workspace/fixtures/T18-fixture/sources/ws/.chestnut/audit.tsv');
    const tamperedResult = verifyRoot({ root: tampered, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(JSON.stringify(tamperedResult.errors)).toContain('archived file invalid');
  });

  it('E08-W9 rejects history-only schema v2 evidence', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    const metadataPath = path.join(root, 'metadata.json');
    const metadata = readFixtureJson(metadataPath) as Record<string, any>;
    metadata.schemaVersion = 2;
    writeFixtureJson(metadataPath, metadata);
    const filesPath = path.join(root, 'files.json');
    const files = readFixtureJson(filesPath) as Record<string, any>;
    files.schemaVersion = 2;
    writeFixtureJson(filesPath, files);
    refreshFilesManifestEntry(root, 'metadata.json');
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('history-only');
  });

  it('E08-W11 rejects a trimmed sealed workspace scope even with valid hashes', () => {
    const root = stageRoot();
    expect(sealRoot(root).ok).toBe(true);
    const metadataPath = path.join(root, 'metadata.json');
    const metadata = readFixtureJson(metadataPath) as Record<string, any>;
    metadata.suites.workspace.expectedScope = [WORKSPACE_FILES[0]];
    writeFixtureJson(metadataPath, metadata);
    refreshFilesManifestEntry(root, 'metadata.json');
    const verified = verifyRoot({ root, sha: SHA, platform: 'macOS', nodeMajor: '22' });
    expect(verified.ok).toBe(false);
    expect(JSON.stringify(verified.errors)).toContain('sealed scope does not match');
  });

  it('E08-W10 keeps the implementation-sourced fixture case list aligned', () => {
    const ids = WORKSPACE_FIXTURE_CASES.map(item => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(WORKSPACE_FILES).toHaveLength(2);
    expect(ids).toContain('T32-absent');
    expect(ids).toContain('T32-superseded');
    expect(ids).toContain('T32-malformed');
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
    expect(serialized).toContain('scripts/process-termination-ci.sh');
    expect(serialized).toContain('Archive acceptance evidence');
    expect(serialized).toContain('termination-transport');
    expect(serialized).not.toContain('continue-on-error');
    const steps = job?.steps as Array<Record<string, unknown>>;
    for (const name of ['Seal evidence', 'Verify delivered evidence', 'Archive acceptance evidence', 'Upload acceptance evidence']) {
      const step = steps.find(item => item.name === name);
      expect(step?.if, name).toBe('always()'.includes(String(step?.if)) ? step?.if : '${{ always() }}');
    }
    const ciScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts/process-termination-ci.sh'), 'utf8');
    expect(ciScript).toContain('tests/design/process-termination-acceptance.integration.test.ts');
    expect(ciScript).toContain('pnpm run typecheck');
    expect(ciScript).toContain('pnpm run lint:arch');
    expect(ciScript).toContain('pnpm run lint:lint');
  });
});
