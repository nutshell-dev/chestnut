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

function stageRoot(options: StageOptions = {}): string {
  const root = createTrackedTempDirSync('acceptance-root-');
  roots.push(root);
  const platform = options.linux ? 'linux' : 'darwin';
  const suites: Array<'directed' | 'full'> = options.linux ? ['directed', 'full'] : ['directed'];
  for (const suite of suites) {
    const dir = path.join(root, suite);
    fs.mkdirSync(dir, { recursive: true });
    const overrides = suite === 'directed'
      ? { childCode: options.childCode ?? 0, keepTestTmp: true }
      : { keepTestTmp: options.keepFull === true };
    writeJson(path.join(dir, 'run-result.json'), runResult(suite, platform, overrides, {
      git: { head: SHA, tree: TREE, trackedStatus: options.trackedStatus ?? '' },
      ...(suite === 'full' && options.mixedRunId
        ? { github: { ...runResult('full', platform).context.github, runId: 'other-run' } }
        : {}),
    }));
    writeJson(
      path.join(dir, 'report.json'),
      suite === 'directed'
        ? directedReport(options.fixtureStatus ?? 'passed')
        : fullReport(options.fullSkip ?? 'none'),
    );
    fs.writeFileSync(path.join(dir, 'stdout.log'), `${suite} stdout\n`);
    fs.writeFileSync(path.join(dir, 'stderr.log'), `${suite} stderr\n`);
    writeJson(path.join(dir, 'build-before.json'), distManifest('same'));
    writeJson(
      path.join(dir, 'build-after.json'),
      distManifest(suite === 'directed' ? (options.buildAfter ?? 'same') : 'same'),
    );
  }
  if (options.actions !== false) writeHostEvidence(root);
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
    });
    expect(directed.exitCode).toBe(0);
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
    });
    expect(full.exitCode).toBe(0);
    expect(full.result.keepTestTmp).toBe(false);
    const fullCall = captured[1] as { args: string[]; options: { env: Record<string, string> } };
    expect(fullCall.args).toContain('test:run');
    expect(fullCall.options.env.CHESTNUT_KEEP_TEST_TMP).toBeUndefined();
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
