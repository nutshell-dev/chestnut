/**
 * Single-source synthetic acceptance evidence for the phase 2279 tooling tests.
 *
 * This module performs no I/O at import time and contains no test declarations.
 * Both the unit tests and the real-CLI integration tests build the same complete
 * positive root here, then mutate one fact at a time before sealing.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/index.js';
import {
  DIRECTED_FILES,
  OWNED_FIXTURE_FILE,
  OWNED_FIXTURE_TEST,
  SCHEMA_VERSION,
} from '../../scripts/process-termination-acceptance.mjs';

export const TEST_SHA = '956ef0ba3d720c73eb8ccca4cfe78d9e6cea87e3';
export const TEST_TREE = 'a'.repeat(40);
export const TEST_RUN_ID = '7001';
export const TEST_RUN_ATTEMPT = '1';
export const TEST_NODE = 'v22.22.1';
export const TEST_EVIDENCE = { version: 1 as const, atMs: 0, facts: [] };
export const PRESTEP_NAMES = ['install', 'build', 'static', 'tooling'] as const;
export type PrestepName = typeof PRESTEP_NAMES[number];

export function shaOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJsonFile(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

export function distManifest(label: string) {
  return {
    schemaVersion: SCHEMA_VERSION,
    capturedAt: '2026-11-29T00:00:00.000Z',
    exists: true,
    entries: [
      { path: 'cli.js', type: 'file', size: 4, sha256: shaOf(`dist-cli-${label}`) },
      { path: 'index.js', type: 'file', size: 4, sha256: shaOf(`dist-index-${label}`) },
    ],
    errors: [],
  };
}

export function baseContext(platform: 'linux' | 'darwin') {
  return {
    git: { head: TEST_SHA, tree: TEST_TREE, trackedStatus: '' },
    environment: {
      platform,
      arch: platform === 'linux' ? 'x64' : 'arm64',
      release: 'test',
      type: platform,
      osVersion: 'test',
    },
    github: {
      sha: TEST_SHA,
      runId: TEST_RUN_ID,
      runAttempt: TEST_RUN_ATTEMPT,
      workflow: 'Process termination acceptance',
      workflowRef: null,
      workflowSha: null,
      job: 'acceptance',
      runnerOs: platform === 'linux' ? 'Linux' : 'macOS',
      runnerArch: platform === 'linux' ? 'X64' : 'ARM64',
      runnerEnvironment: 'github-hosted',
      imageOs: null,
    },
    versions: { node: TEST_NODE, pnpm: '10.28.1', vitest: '4.1.11' },
    lockfile: { path: 'pnpm-lock.yaml', sha256: shaOf('lockfile') },
    errors: [],
  };
}

export function streamDeliveryFor(bytes: number) {
  return {
    receivedBytes: bytes,
    persistedBytes: bytes,
    forwardedBytes: bytes,
    fileClosed: true,
    forwardSettled: true,
  };
}

export function suiteLogs(suite: 'directed' | 'full') {
  return {
    stdout: `${suite} stdout\n`,
    stderr: `${suite} stderr\n`,
  };
}

export function runResultFor(suite: 'directed' | 'full', platform: 'linux' | 'darwin') {
  const logs = suiteLogs(suite);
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
    state: 'finished',
    childCode: 0,
    childSignal: null,
    streamDelivery: {
      stdout: streamDeliveryFor(Buffer.byteLength(logs.stdout)),
      stderr: streamDeliveryFor(Buffer.byteLength(logs.stderr)),
    },
    sourceAfter: {
      head: TEST_SHA,
      tree: TEST_TREE,
      trackedStatus: '',
      errors: [],
    },
    evidenceErrors: [],
    context: baseContext(platform),
  };
}

export function directedReport(fixtureStatus: 'passed' | 'pending' | 'missing' = 'passed') {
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
    return {
      name: `/repo/${file}`,
      status: 'passed',
      message: '',
      assertionResults,
    };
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

export function fullReport(skip: 'none' | 'unrelated' | 'target' = 'none') {
  const results: Array<Record<string, unknown>> = [{
    name: '/repo/tests/foundation/process-exec/termination-state.test.ts',
    status: 'passed',
    message: '',
    assertionResults: [{ fullName: 'state passes', status: 'passed', failureMessages: [] }],
  }];
  if (skip !== 'none') {
    const file = skip === 'target'
      ? DIRECTED_FILES[0]
      : 'tests/other/unrelated-suite.test.ts';
    results.push({
      name: `/repo/${file}`,
      status: 'passed',
      message: '',
      assertionResults: [{ fullName: 'skipped case', status: 'pending', failureMessages: [] }],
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

export function writeHostEvidence(root: string): void {
  const scope = path.join(root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope');
  fs.mkdirSync(scope, { recursive: true });
  fs.writeFileSync(path.join(scope, 'manifest.json'), JSON.stringify({ runRoot: scope }));
  const records = [
    { ownership: { pid: 4242, startedAtMs: 1 } },
    { step: { kind: 'complete', outcome: 'gone', checkpoint: 'checkpoint-1', evidence: TEST_EVIDENCE } },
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

export function writePresteps(root: string): void {
  for (const name of PRESTEP_NAMES) {
    fs.writeFileSync(path.join(root, `${name}.log`), `${name} output\n`);
    fs.writeFileSync(path.join(root, `${name}.exit-code`), '0\n');
  }
}

export interface CompleteEvidenceOptions {
  linux?: boolean;
  actions?: boolean;
  presteps?: boolean;
}

export function createCompleteEvidence(
  root: string,
  platform: 'linux' | 'darwin',
  options: CompleteEvidenceOptions = {},
): void {
  fs.mkdirSync(root, { recursive: true });
  const suites: Array<'directed' | 'full'> = platform === 'linux' ? ['directed', 'full'] : ['directed'];
  for (const suite of suites) {
    const dir = path.join(root, suite);
    fs.mkdirSync(dir, { recursive: true });
    const logs = suiteLogs(suite);
    writeJsonFile(path.join(dir, 'run-result.json'), runResultFor(suite, platform));
    writeJsonFile(
      path.join(dir, 'report.json'),
      suite === 'directed' ? directedReport() : fullReport(),
    );
    fs.writeFileSync(path.join(dir, 'stdout.log'), logs.stdout);
    fs.writeFileSync(path.join(dir, 'stderr.log'), logs.stderr);
    writeJsonFile(path.join(dir, 'build-before.json'), distManifest('same'));
    writeJsonFile(path.join(dir, 'build-after.json'), distManifest('same'));
  }
  if (options.actions !== false) writeHostEvidence(root);
  if (options.presteps !== false) writePresteps(root);
  if (options.linux === true && platform !== 'linux') {
    throw new Error('linux option requires linux platform');
  }
}

/**
 * Re-hash one delivered file in files.json after a semantic test mutation so
 * that the integrity check stays green and the intended semantic check runs.
 */
export function refreshFilesManifestEntry(root: string, relative: string): void {
  const filesPath = path.join(root, 'files.json');
  const manifest = readJsonFile(filesPath) as {
    entries: Array<Record<string, unknown>>;
    [key: string]: unknown;
  };
  const full = path.join(root, relative);
  const content = fs.readFileSync(full);
  const entry = manifest.entries.find(item => item.path === relative);
  if (entry === undefined) throw new Error(`manifest entry not found: ${relative}`);
  entry.size = content.length;
  entry.sha256 = createHash('sha256').update(content).digest('hex');
  writeJsonFile(filesPath, manifest);
}
