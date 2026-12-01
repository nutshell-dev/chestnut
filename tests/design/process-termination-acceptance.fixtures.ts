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
  expectedRunCommand,
  expectedScopeCommand,
  WORKSPACE_FILES,
  WORKSPACE_FIXTURE_CASES,
  WORKSPACE_ISOLATION_JOB,
  WORKSPACE_PROJECT,
  WORKSPACE_REQUIRED_CASES,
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
    repoRoot: '/repo',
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

export function suiteLogs(suite: 'directed' | 'workspace' | 'full') {
  return {
    stdout: `${suite} stdout\n`,
    stderr: `${suite} stderr\n`,
  };
}

export function runResultFor(
  suite: 'directed' | 'workspace' | 'full',
  platform: 'linux' | 'darwin',
  logs: { stdout: string; stderr: string } = suiteLogs(suite),
) {
  return {
    schemaVersion: SCHEMA_VERSION,
    suite,
    outDir: `/evidence/${suite}`,
    command: expectedRunCommand(suite, `/evidence/${suite}`),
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
    testRun: suite === 'full'
      ? {
          script: FULL_TEST_RUN_SCRIPT,
          projects: [...FULL_PROJECTS],
          packageJson: {
            path: 'package.json',
            beforeSha256: shaOf(FULL_PACKAGE_TEXT),
            afterSha256: shaOf(FULL_PACKAGE_TEXT),
          },
        }
      : null,
    evidenceErrors: [],
    workspace: suite === 'workspace'
      ? {
          project: WORKSPACE_PROJECT,
          isolationJob: WORKSPACE_ISOLATION_JOB,
          evidenceDir: 'fixtures',
          files: [...WORKSPACE_FILES],
        }
      : null,
    context: baseContext(platform),
  };
}

const WORKSPACE_CASE_NAMES: Readonly<Record<string, string>> = {
  'tests/cli/process-workspace-isolation.integration.test.ts': [
    'T01-T26 V05 two real workspaces via actual CLI',
    'T05 V05 new workspace beside existing',
    'T03 owned retired recovery',
    'T02-T25 foreign lookalike',
    'T06 T07 T08 T10 spawning handoff (controlled owner, real OS)',
    'T19-T20 stopped and restart',
    'T09-T15-T16 resume from durable prepared checkpoint (controlled owner, real OS)',
  ].join('\n'),
  'tests/watchdog/process-owner-recovery.integration.test.ts': [
    'T18 external TERM',
    'T29-T30 watchdog ownership',
    'T32 loop authority loss: absent',
    'T32 loop authority loss: superseded',
    'T32 loop authority loss: malformed',
  ].join('\n'),
};

export function workspaceReport(
  status: 'passed' | 'pending' = 'passed',
  missingId?: string,
) {
  const results = WORKSPACE_FILES.map(file => {
    const names = (WORKSPACE_CASE_NAMES[file] ?? '').split('\n');
    const assertionResults = names
      .filter(name => missingId === undefined || !name.includes(missingId))
      .map(name => ({
        fullName: name,
        status: status === 'pending' && name.includes('T18') ? 'pending' : status,
        failureMessages: [],
      }));
    const passed = assertionResults.filter(assertion => assertion.status === 'passed').length;
    return {
      name: `/repo/${file}`,
      status: 'passed',
      message: '',
      assertionResults,
      passed,
    };
  });
  const assertions = results.flatMap(result => result.assertionResults);
  return {
    numTotalTests: assertions.length,
    numPassedTests: assertions.filter(assertion => assertion.status === 'passed').length,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    numTotalTestSuites: results.length,
    numPendingTests: assertions.filter(assertion => assertion.status === 'pending').length,
    numTodoTests: 0,
    success: true,
    testResults: results.map(({ passed: _passed, ...result }) => result),
  };
}

function fixtureSha256(buffer: Buffer): string {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
}

function writeArchiveFile(archiveDir: string, relative: string, content: string): void {
  const full = path.join(archiveDir, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** One complete synthetic fixture archive/report/delivery for workspace verify tests. */
export function writeWorkspaceFixtureEvidence(root: string, recordedRoot = root): void {
  const evidenceDir = path.join(root, 'workspace', 'fixtures');
  const recordedEvidenceDir = path.join(recordedRoot, 'workspace', 'fixtures');
  fs.mkdirSync(evidenceDir, { recursive: true });
  for (const expected of WORKSPACE_FIXTURE_CASES) {
    const fixtureId = `${expected.id}-fixture`;
    const archiveDir = path.join(evidenceDir, fixtureId);
    const recordedArchiveDir = path.join(recordedEvidenceDir, fixtureId);
    const refCount = expected.id === 'T01-T26-V05' ? 2 : 1;
    const refs = Array.from({ length: refCount }, (_value, index) => `fixture-ref-${expected.id}-${index}`);
    const actions = [];
    for (const [index, ref] of refs.entries()) {
      actions.push({
        version: 1,
        recordedAt: '2026-11-29T00:00:00.000Z',
        runId: fixtureId,
        action: 'capture_child',
        target: { kind: 'process', processRef: ref, pid: 4000 + index },
        outcome: 'captured',
      });
      actions.push({
        version: 1,
        recordedAt: '2026-11-29T00:00:00.000Z',
        runId: fixtureId,
        action: 'authorized_signal',
        target: { kind: 'process', processRef: ref, pid: 4000 + index },
        outcome: 'authorized',
        evidence: { signal: 'SIGTERM' },
      });
      actions.push({
        version: 1,
        recordedAt: '2026-11-29T00:00:00.000Z',
        runId: fixtureId,
        action: 'authorized_signal',
        target: { kind: 'process', processRef: ref, pid: 4000 + index },
        outcome: 'sent',
        evidence: { signal: 'SIGTERM' },
      });
      actions.push({
        version: 1,
        recordedAt: '2026-11-29T00:00:00.000Z',
        runId: fixtureId,
        action: 'authorized_signal',
        target: { kind: 'process', processRef: ref, pid: 4000 + index },
        outcome: 'confirmed_gone',
        evidence: { signal: 'SIGTERM' },
      });
    }
    if (expected.cli) {
      actions.push({
        version: 1,
        recordedAt: '2026-11-29T00:00:00.000Z',
        runId: fixtureId,
        action: 'cli_invocation',
        target: { kind: 'workspace', root: '/repo/ws-a' },
        outcome: 'exit:0',
        evidence: { args: ['motion', 'daemon'] },
      });
    }
    if (expected.twoWorkspaces) {
      actions.push({
        version: 1,
        recordedAt: '2026-11-29T00:00:00.000Z',
        runId: fixtureId,
        action: 'cli_invocation',
        target: { kind: 'workspace', root: '/repo/ws-b' },
        outcome: 'exit:0',
        evidence: { args: ['motion', 'stop'] },
      });
    }
    writeArchiveFile(archiveDir, 'files/process-actions.jsonl', `${actions.map(action => JSON.stringify(action)).join('\n')}\n`);
    writeArchiveFile(archiveDir, 'files/manifest.json', JSON.stringify({
      invocationId: fixtureId,
      pid: 4000,
      worktree: '/repo',
      startedAt: '2026-11-29T00:00:00.000Z',
      runRoot: archiveDir,
    }));
    const validGeneration = (generationId: string) => JSON.stringify({
      schema_version: 1,
      generation_id: generationId,
      daemon_dir: '/repo/ws/.chestnut/motion',
      parent_pid: 4000,
      created_at: '2026-11-29T00:00:00.000Z',
    });
    const validIntent = JSON.stringify({
      schema_version: 1,
      kind: 'run_intent',
      revision: 2,
      mode: 'stopped',
      request_id: 'request-1',
      target_generation_id: 'gen-1',
      updated_at: '2026-11-29T00:00:00.000Z',
    });
    const sourceFiles: Array<[string, string]> = [
      ['sources/ws/.chestnut/motion/status/run-intent.json', validIntent],
      ['sources/ws/.chestnut/motion/status/process/active/generation.json', validGeneration('gen-1')],
      ['sources/ws/.chestnut/motion/status/process/active/pid.json', JSON.stringify({
        schema_version: 1,
        generation_id: 'gen-1',
        pid: 4000,
        process_ref: refs[0],
        created_at: '2026-11-29T00:00:00.000Z',
      })],
    ];
    if (expected.twoWorkspaces) {
      sourceFiles.push([
        'sources/ws-b/.chestnut/motion/status/process/active/pid.json',
        JSON.stringify({
          schema_version: 1,
          generation_id: 'gen-b',
          pid: 4001,
          process_ref: refs[1] ?? refs[0],
          created_at: '2026-11-29T00:00:00.000Z',
        }),
      ]);
    }
    if (expected.retired) {
      sourceFiles.push([
        'sources/ws-b/.chestnut/motion/status/process/retired/gen-0/generation.json',
        validGeneration('gen-0'),
      ]);
    }
    if (expected.inbox) {
      sourceFiles.push(['sources/ws/.chestnut/motion/inbox/done/user-1.md', 'message\n']);
    }
    if (expected.cli) {
      sourceFiles.push(['sources/ws/.chestnut/audit.tsv', 'audit\n']);
    }
    if (expected.watchdog) {
      sourceFiles.push(['sources/ws/.chestnut/watchdog/active/owner.json', JSON.stringify({ attempt_id: 'watchdog' })]);
    }
    for (const [relative, content] of sourceFiles) writeArchiveFile(archiveDir, relative, content);
    if (expected.sentinel) {
      const observation = {
        version: 1,
        recordedAt: '2026-11-29T00:00:00.000Z',
        runId: fixtureId,
        sentinelId: `${expected.id}-lookalike`,
        processRef: refs[0],
        heartbeatSequence: 3,
        signals: [{ signal: 'SIGTERM', approved: true, source: 'fixture-owner' }],
      };
      writeArchiveFile(
        archiveDir,
        'files/process-sentinel-observations.jsonl',
        `${JSON.stringify(observation)}\n`,
      );
    }
    const manifestFiles = [];
    const walk = (relativeDir: string): void => {
      for (const entry of fs.readdirSync(path.join(archiveDir, relativeDir), { withFileTypes: true })) {
        const relative = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(relative);
        } else if (entry.isFile() && relative !== 'fixture-manifest.json') {
          const content = fs.readFileSync(path.join(archiveDir, relative));
          manifestFiles.push({ path: relative, sha256: fixtureSha256(content), size: content.length });
        }
      }
    };
    walk('');
    writeJsonFile(path.join(archiveDir, 'fixture-manifest.json'), {
      version: 1,
      fixtureId,
      archivedAt: '2026-11-29T00:00:00.000Z',
      files: manifestFiles,
    });
    const targets = refs.map((ref, index) => ({
      id: `target-${index}`,
      pid: 4000 + index,
      processRef: ref,
      outcome: 'gone',
    }));
    writeJsonFile(path.join(evidenceDir, `${fixtureId}-report.json`), {
      fixtureId,
      closedAt: '2026-11-29T00:00:01.000Z',
      targets,
      archive: 'durable',
      archiveDir: recordedArchiveDir,
      retention: 'ok',
      removedSource: true,
      errors: [],
    });
    const delivery = [
      { recordedAt: '2026-11-29T00:00:00.000Z', action: 'archive', target: { kind: 'workspace', root: recordedArchiveDir }, outcome: 'durable' },
      { recordedAt: '2026-11-29T00:00:00.000Z', action: 'retention', target: { kind: 'workspace', root: recordedArchiveDir }, outcome: 'ok' },
      { recordedAt: '2026-11-29T00:00:00.000Z', action: 'remove_source', target: { kind: 'workspace', root: recordedArchiveDir }, outcome: 'removed' },
    ];
    fs.writeFileSync(
      path.join(evidenceDir, `${fixtureId}-delivery.jsonl`),
      `${delivery.map(item => JSON.stringify(item)).join('\n')}\n`,
    );
  }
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
          failureMessages: [],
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
    numFailedTestSuites: 0,
    numTotalTestSuites: 9,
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
    numFailedTestSuites: 0,
    numTotalTestSuites: results.length,
    numPendingTests: skip === 'none' ? 0 : 1,
    numTodoTests: 0,
    success: true,
    testResults: results,
  };
}

export interface ActionRecords {
  ownership: { pid: number; startedAtMs: number };
  steps: Array<Record<string, unknown>>;
  cleanup: Record<string, unknown>;
}

export function actionRecords(): ActionRecords {
  return {
    ownership: { pid: 4242, startedAtMs: 1 },
    steps: [
      { kind: 'progress', checkpoint: 'checkpoint-1', next: { kind: 'advance' }, evidence: TEST_EVIDENCE },
      { kind: 'complete', outcome: 'gone', checkpoint: 'checkpoint-2', evidence: TEST_EVIDENCE },
    ],
    cleanup: {
      kind: 'confirmed_gone',
      retentionState: 'pending_completion',
      attempts: [{ signal: 'SIGKILL', sent: true }],
      observations: [{
        atMs: 1,
        kind: 'gone',
        reason: 'absent',
        observation: { kind: 'gone', reason: 'absent', evidence: TEST_EVIDENCE },
      }],
      evidenceErrors: [],
    },
  };
}

export function completedCleanup(pending: Record<string, unknown>): Record<string, unknown> {
  return { ...pending, retentionState: 'completed' };
}

export function archiveRecords(records: ActionRecords): Array<Record<string, unknown>> {
  return [
    { ownership: records.ownership },
    ...records.steps.map(step => ({ step })),
    { cleanup: records.cleanup },
  ];
}

export function directedStdout(records: ActionRecords): string {
  const finalFact = encodeProcessEvidence(0, [{
    fixture: archiveRecords(records),
    cleanup: completedCleanup(records.cleanup),
  }]);
  return `reporter: passed\n${JSON.stringify(finalFact)}\n`;
}

export function writeHostEvidence(root: string, records: ActionRecords = actionRecords()): void {
  const scope = path.join(root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope');
  fs.mkdirSync(scope, { recursive: true });
  fs.writeFileSync(path.join(scope, 'manifest.json'), JSON.stringify({ runRoot: scope }));
  const lines = archiveRecords(records)
    .map(record => JSON.stringify(encodeProcessEvidence(0, [record])))
    .join('\n');
  fs.writeFileSync(path.join(scope, 'termination-steps.jsonl'), `${lines}\n`);
}

export function writeScope(
  root: string,
  suite: 'directed' | 'workspace' | 'full',
  files: string[],
  projects: string[] | null,
): void {
  fs.mkdirSync(path.join(root, suite), { recursive: true });
  const scopeFiles = files.map(file => ({
    file: `/repo/${file}`,
    projectName: suite === 'workspace' ? WORKSPACE_PROJECT : 'fast',
  }));
  writeJsonFile(path.join(root, suite, 'scope-files.json'), scopeFiles);
  const stdout = `scope ${suite}\n`;
  const stderr = `scope ${suite} stderr\n`;
  fs.writeFileSync(path.join(root, suite, 'scope.stdout.log'), stdout);
  fs.writeFileSync(path.join(root, suite, 'scope.stderr.log'), stderr);
  writeJsonFile(path.join(root, suite, 'scope-result.json'), {
    schemaVersion: SCHEMA_VERSION,
    suite,
    command: expectedScopeCommand(suite, `/evidence/${suite}`, projects),
    projects,
    selection: suite === 'full'
      ? {
          script: FULL_TEST_RUN_SCRIPT,
          projects,
          packageJsonSha256: shaOf(FULL_PACKAGE_TEXT),
        }
      : null,
    state: 'finished',
    startedAt: '2026-11-29T00:00:00.000Z',
    endedAt: '2026-11-29T00:00:01.000Z',
    childCode: 0,
    childSignal: null,
    streamDelivery: {
      stdout: streamDeliveryFor(Buffer.byteLength(stdout)),
      stderr: streamDeliveryFor(Buffer.byteLength(stderr)),
    },
    evidenceErrors: [],
    filesPath: 'scope-files.json',
  });
}

export function fullReportFor(files: string[]) {
  const results = files.map(file => ({
    name: `/repo/${file}`,
    status: 'passed',
    message: '',
    assertionResults: [{ fullName: `${file} passes`, status: 'passed', failureMessages: [] }],
  }));
  return {
    numTotalTests: results.length,
    numPassedTests: results.length,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    numTotalTestSuites: results.length,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
    testResults: results,
  };
}

export const FULL_SCOPE_FILES = ['tests/foundation/process-exec/termination-state.test.ts'];
export const FULL_PROJECTS = [
  'fast', 'resource', 'isolated', 'arch-compile', 'integration-process', 'integration-io',
];
export const FULL_TEST_RUN_SCRIPT = 'vitest run --config .config/vitest.config.ts '
  + FULL_PROJECTS.map(project => `--project=${project}`).join(' ');
export const FULL_PACKAGE_TEXT = `${JSON.stringify({
  name: 'chestnut-acceptance-fixture',
  private: true,
  scripts: { 'test:run': FULL_TEST_RUN_SCRIPT },
}, null, 2)}\n`;

export const STAGE_COMMANDS = {
  install: [['pnpm', 'install', '--frozen-lockfile']],
  build: [['pnpm', 'run', 'build']],
  static: [
    ['pnpm', 'run', 'typecheck'],
    ['pnpm', 'run', 'lint:arch'],
    ['pnpm', 'run', 'lint:lint'],
  ],
  tooling: [[
    'pnpm', 'exec', 'vitest', 'run', '--config', '.config/vitest.config.ts',
    'tests/design/process-termination-acceptance.test.ts',
    'tests/design/process-termination-acceptance.integration.test.ts',
    '--reporter=default',
  ]],
  workspace: [[
    'node', 'scripts/process-termination-acceptance.mjs', 'run',
    '--suite', 'workspace', '--out', '<root>/workspace',
  ]],
} as const;

export function stageStatusFixture(root: string) {
  const stages: Record<string, unknown> = {};
  for (const [name, commands] of Object.entries(STAGE_COMMANDS)) {
    stages[name] = {
      state: 'finished',
      commands: commands.map(command => ({
        command: command.map(arg => arg === '<root>/workspace'
          ? path.join(root, 'workspace')
          : arg),
        state: 'finished',
        startedAt: '2026-11-29T00:00:00.000Z',
        endedAt: '2026-11-29T00:00:01.000Z',
        childExitCode: 0,
        logExitCode: 0,
      })),
      errors: [],
    };
  }
  return { schemaVersion: SCHEMA_VERSION, stages };
}

export function writeStageStatus(root: string): void {
  writeJsonFile(path.join(root, 'stage-status.json'), stageStatusFixture(root));
}

export function writePresteps(root: string): void {
  for (const name of PRESTEP_NAMES) {
    fs.writeFileSync(path.join(root, `${name}.log`), `${name} output\n`);
    fs.writeFileSync(path.join(root, `${name}.exit-code`), '0\n');
  }
  fs.writeFileSync(path.join(root, 'workspace.log'), 'workspace output\n');
  fs.writeFileSync(path.join(root, 'workspace.exit-code'), '0\n');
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
  const records = actionRecords();
  const suites: Array<'directed' | 'workspace' | 'full'> = platform === 'linux'
    ? ['directed', 'workspace', 'full']
    : ['directed', 'workspace'];
  for (const suite of suites) {
    const dir = path.join(root, suite);
    fs.mkdirSync(dir, { recursive: true });
    const logs = suite === 'directed'
      ? { stdout: directedStdout(records), stderr: 'directed stderr\n' }
      : suite === 'workspace'
        ? { stdout: 'workspace stdout\n', stderr: 'workspace stderr\n' }
        : { stdout: 'full stdout\n', stderr: 'full stderr\n' };
    const run = runResultFor(suite, platform, logs);
    writeJsonFile(path.join(dir, 'run-result.json'), run);
    if (suite === 'full') {
      fs.writeFileSync(path.join(dir, 'package-before.json'), FULL_PACKAGE_TEXT);
      fs.writeFileSync(path.join(dir, 'package-after.json'), FULL_PACKAGE_TEXT);
    }
    writeJsonFile(
      path.join(dir, 'report.json'),
      suite === 'directed'
        ? directedReport()
        : suite === 'workspace' ? workspaceReport() : fullReportFor(FULL_SCOPE_FILES),
    );
    fs.writeFileSync(path.join(dir, 'stdout.log'), logs.stdout);
    fs.writeFileSync(path.join(dir, 'stderr.log'), logs.stderr);
    writeJsonFile(path.join(dir, 'build-before.json'), distManifest('same'));
    writeJsonFile(path.join(dir, 'build-after.json'), distManifest('same'));
    writeScope(
      root,
      suite,
      suite === 'directed'
        ? [...DIRECTED_FILES]
        : suite === 'workspace' ? [...WORKSPACE_FILES] : FULL_SCOPE_FILES,
      suite === 'full' ? FULL_PROJECTS : suite === 'workspace' ? [WORKSPACE_PROJECT] : null,
    );
  }
  writeWorkspaceFixtureEvidence(root);
  if (options.actions !== false) writeHostEvidence(root, records);
  if (options.presteps !== false) {
    writePresteps(root);
    writeStageStatus(root);
  }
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

/**
 * Re-hash one file inside a fixture archive in both the fixture manifest and
 * the outer sealed files manifest, so only the intended semantic check fails.
 */
export function refreshFixtureArchiveEntry(
  root: string,
  fixtureId: string,
  relative: string,
): void {
  const innerRelative = path.join('workspace', 'fixtures', fixtureId, relative).split(path.sep).join('/');
  const archiveDir = path.join(root, 'workspace', 'fixtures', fixtureId);
  const full = path.join(archiveDir, relative);
  const content = fs.readFileSync(full);
  const manifestPath = path.join(archiveDir, 'fixture-manifest.json');
  const manifest = readJsonFile(manifestPath) as {
    files: Array<Record<string, unknown>>;
    [key: string]: unknown;
  };
  const entry = manifest.files.find(item => item.path === relative);
  if (entry === undefined) throw new Error(`fixture manifest entry not found: ${relative}`);
  entry.size = content.length;
  entry.sha256 = fixtureSha256(content);
  writeJsonFile(manifestPath, manifest);
  refreshFilesManifestEntry(root, innerRelative);
  refreshFilesManifestEntry(root, path.join('workspace', 'fixtures', fixtureId, 'fixture-manifest.json')
    .split(path.sep).join('/'));
}

export function workspaceFixturePaths(root: string, caseId: string) {
  const evidenceDir = path.join(root, 'workspace', 'fixtures');
  const fixtureId = `${caseId}-fixture`;
  return {
    fixtureId,
    evidenceDir,
    archiveDir: path.join(evidenceDir, fixtureId),
    reportPath: path.join(evidenceDir, `${fixtureId}-report.json`),
    deliveryPath: path.join(evidenceDir, `${fixtureId}-delivery.jsonl`),
  };
}
