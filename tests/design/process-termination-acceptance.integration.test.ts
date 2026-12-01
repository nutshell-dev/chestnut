import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DIRECTED_FILES,
  archiveRoot,
  runSuite,
  sealRoot,
} from '../../scripts/process-termination-acceptance.mjs';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/index.js';
import { cleanupTempDirSync, createScopedTempDirSync } from '../utils/temp.js';
import {
  TEST_SHA,
  TEST_TREE,
  FULL_SCOPE_FILES,
  FULL_TEST_RUN_SCRIPT,
  actionRecords,
  archiveRecords,
  baseContext,
  createCompleteEvidence,
  directedReport,
  directedStdout,
  fullReportFor,
  readJsonFile,
  refreshFilesManifestEntry,
  shaOf,
  writeJsonFile,
} from './process-termination-acceptance.fixtures.js';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/process-termination-acceptance.mjs');
const CI_SCRIPT = path.join(REPO_ROOT, 'scripts/process-termination-ci.sh');
const VERIFY_TIMEOUT_MS = 60_000;
type ScopedRootEntry = {
  dir: string;
  retention: ReturnType<typeof createScopedTempDirSync>['retention'];
  preserve?: { code: string; evidence?: unknown };
};
const roots: ScopedRootEntry[] = [];

function scopedRoot(platform: 'linux' | 'darwin' = 'linux'): string {
  const scoped = createScopedTempDirSync('acceptance-integration-');
  roots.push({ dir: scoped.dir, retention: scoped.retention });
  createCompleteEvidence(scoped.dir, platform);
  return scoped.dir;
}

function runVerify(
  root: string,
  { platform = 'Linux', nodeMajor = '22' }: { platform?: string; nodeMajor?: string } = {},
) {
  const result = spawnSync(
    process.execPath,
    [SCRIPT, 'verify', '--root', root, '--sha', TEST_SHA,
      '--platform', platform, '--node-major', nodeMajor],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: VERIFY_TIMEOUT_MS },
  );
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  return { status: result.status, signal: result.signal, parsed, stdout: result.stdout, stderr: result.stderr };
}

function scopedDir(prefix: string): ScopedRootEntry {
  const scoped = createScopedTempDirSync(prefix);
  roots.push(scoped);
  return scoped;
}

function snapshotAllRegularFileHashes(root: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const visit = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) {
        snapshot[child] = createHash('sha256').update(fs.readFileSync(path.join(root, child))).digest('hex');
      }
    }
  };
  visit('');
  return snapshot;
}

function preserveDelivery(dir: string, code: string, evidence?: unknown): void {
  const entry = roots.find(item => item.dir === dir);
  if (entry === undefined) throw new Error(`unknown scoped root: ${dir}`);
  entry.preserve = { code, evidence };
}

function finalizeScopedRoots(failed: boolean, failureErrors?: unknown): void {
  for (const item of roots.splice(0)) {
    if (failed) {
      item.retention.retain({ code: 'test_failed', error: failureErrors });
    } else if (item.preserve !== undefined) {
      item.retention.retain(item.preserve);
    } else {
      item.retention.complete();
    }
    cleanupTempDirSync(item.dir);
  }
}

function makeFakeNodeBin(): string {
  const bin = scopedDir('acceptance-node-bin-').dir;
  const fakeNode = path.join(bin, 'node');
  fs.writeFileSync(fakeNode, [
    '#!/usr/bin/env bash',
    `if [ "\${1:-}" = "--input-type=module" ]; then exec "${process.execPath}" "$@"; fi`,
    'printf "fake-node %s\\n" "$*"',
    'exit "${FAKE_WORKSPACE_EXIT:-0}"',
    '',
  ].join('\n'));
  fs.chmodSync(fakeNode, 0o755);
  return bin;
}

function makeFakeBin(): string {
  const bin = scopedDir('acceptance-bin-').dir;
  const pnpm = path.join(bin, 'pnpm');
  fs.writeFileSync(pnpm, [
    '#!/usr/bin/env bash',
    'printf "fake-pnpm %s\\n" "$*"',
    'if [ -n "${FAKE_STATIC_TYPECHECK_FAIL:-}" ] && [[ "$*" == *typecheck* ]]; then exit 7; fi',
    'exit "${FAKE_PNPM_EXIT:-0}"',
    '',
  ].join('\n'));
  const tee = path.join(bin, 'tee');
  fs.writeFileSync(tee, [
    '#!/usr/bin/env bash',
    'log=""',
    'for arg in "$@"; do log="$arg"; done',
    'cat >> "$log"',
    'exit "${FAKE_TEE_EXIT:-0}"',
    '',
  ].join('\n'));
  fs.chmodSync(pnpm, 0o755);
  fs.chmodSync(tee, 0o755);
  return bin;
}

function ciEnv(bin: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
    ...extra,
  };
}

function runCi(action: string, root: string, env: NodeJS.ProcessEnv, extraArgs: string[] = []) {
  return spawnSync(
    'bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', CI_SCRIPT, action, root, ...extraArgs],
    { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: VERIFY_TIMEOUT_MS },
  );
}

function initStage(root: string, transport: string, env: NodeJS.ProcessEnv) {
  return runCi('init', root, env, [transport]);
}

const WORKER = path.join(REPO_ROOT, 'tests/fixtures/process-termination-acceptance-worker.mjs');

function subCwd(value: unknown, cwd: string): unknown {
  return JSON.parse(JSON.stringify(value).split('/repo/').join(`${cwd}/`)) as unknown;
}

function actionsTextFor(records: ReturnType<typeof actionRecords>): string {
  return `${archiveRecords(records)
    .map(record => JSON.stringify(encodeProcessEvidence(0, [record])))
    .join('\n')}\n`;
}

function roundtripCwd(): string {
  const cwd = scopedDir('acceptance-worker-cwd-').dir;
  fs.mkdirSync(path.join(cwd, 'dist'));
  fs.writeFileSync(path.join(cwd, 'dist', 'index.js'), 'x');
  fs.writeFileSync(path.join(cwd, 'dist', 'cli.js'), 'x');
  fs.writeFileSync(path.join(cwd, 'package.json'), `${JSON.stringify({
    name: 'acceptance-worker-fixture',
    private: true,
    scripts: { 'test:run': FULL_TEST_RUN_SCRIPT },
  }, null, 2)}\n`);
  return cwd;
}

function workerSample(
  suite: 'directed' | 'full',
  cwd: string,
  records: ReturnType<typeof actionRecords>,
  overrides: Record<string, unknown> = {},
) {
  const base = suite === 'directed' ? {
    suite,
    scopeFiles: DIRECTED_FILES.map(file => ({ file: `${cwd}/${file}`, projectName: 'fast' })),
    report: subCwd(directedReport(), cwd),
    actionsText: actionsTextFor(records),
    stdoutText: `\u001b[32mreporter: passed\u001b[0m\n${directedStdout(records).split('\n')[1]}\n`,
    stderrText: 'directed stderr\n',
    childExitCode: 0,
  } : {
    suite,
    scopeFiles: FULL_SCOPE_FILES.map(file => ({ file: `${cwd}/${file}`, projectName: 'fast' })),
    report: subCwd(fullReportFor(FULL_SCOPE_FILES), cwd),
    stdoutText: 'full stdout\n',
    stderrText: 'full stderr\n',
    childExitCode: 0,
  };
  return { ...base, ...overrides };
}

function workerSpawn(samplePath: string, calls: Array<{ args: string[] }>) {
  return (command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ args });
    return spawn(process.execPath, [WORKER, samplePath, ...args], options);
  };
}

function runStages(root: string, transport: string): void {
  const bin = makeFakeBin();
  expect(initStage(root, transport, ciEnv(bin)).status).toBe(0);
  for (const stage of ['install', 'build', 'static', 'tooling']) {
    const result = runCi(stage, root, ciEnv(bin));
    expect(result.status, `${stage}: ${result.stderr}`).toBe(0);
  }
}

interface RoundtripOptions {
  platform?: 'linux' | 'darwin';
  overrides?: { directed?: Record<string, unknown>; full?: Record<string, unknown> };
  mutateBeforeSeal?: (root: string) => void;
}

async function buildRoundtrip(options: RoundtripOptions = {}) {
  const platform = options.platform ?? 'linux';
  const root = scopedDir('acceptance-worker-root-').dir;
  const stageTransport = scopedDir('acceptance-worker-stage-transport-').dir;
  runStages(root, stageTransport);
  const cwd = roundtripCwd();
  const records = actionRecords();
  const suites: Array<'directed' | 'full'> = platform === 'linux' ? ['directed', 'full'] : ['directed'];
  for (const suite of suites) {
    const sample = workerSample(suite, cwd, records, options.overrides?.[suite] ?? {});
    const sampleDir = scopedDir('acceptance-worker-sample-').dir;
    const samplePath = path.join(sampleDir, 'sample.json');
    fs.writeFileSync(samplePath, JSON.stringify(sample));
    const calls: Array<{ args: string[] }> = [];
    const { exitCode, result } = await runSuite({
      suite,
      out: path.join(root, suite),
      cwd,
      env: {},
      spawnImpl: workerSpawn(samplePath, calls),
      collectContextImpl: () => baseContext(platform),
      collectSourceImpl: () => ({ head: TEST_SHA, tree: TEST_TREE, trackedStatus: '', errors: [] }),
      io: {},
    });
    expect(exitCode, `${platform} ${suite} exit`).toBe(0);
    expect(calls, `${platform} ${suite} calls`).toHaveLength(2);
    expect(calls[0].args, `${platform} ${suite} scope`).toContain('list');
    expect(result.state).toBe('finished');
    expect(result.testRun === null, `${suite} testRun`).toBe(suite === 'directed');
  }
  options.mutateBeforeSeal?.(root);
  return { root, cwd, platform };
}

function assertTarMembers(tarPath: string, safeEntries: Array<Record<string, any>>): void {
  const listing = spawnSync('tar', ['-tf', tarPath], { encoding: 'utf8' });
  expect(listing.status).toBe(0);
  const names = listing.stdout.split('\n').filter(Boolean).map(name => name.replace(/\/$/, ''));
  expect(new Set(names).size).toBe(names.length);
  expect([...names].sort()).toEqual(safeEntries.map(entry => entry.path).sort());
  const verbose = spawnSync('tar', ['-tvf', tarPath], { encoding: 'utf8' });
  expect(verbose.status).toBe(0);
  const verboseLines = verbose.stdout.split('\n').filter(Boolean);
  expect(verboseLines).toHaveLength(safeEntries.length);
  for (const line of verboseLines) {
    const fields = line.trim().split(/\s+/);
    const name = fields.at(-1)!.replace(/\/$/, '');
    const entry = safeEntries.find(item => item.path === name);
    expect(entry, name).toBeDefined();
    const type = fields[0].startsWith('d') ? 'dir'
      : fields[0].startsWith('-') ? 'file'
        : 'other';
    expect(type, name).toBe(entry?.type);
  }
}

function archiveExtractVerify(root: string, platform: 'Linux' | 'macOS') {
  const transport = scopedDir('acceptance-worker-archive-').dir;
  const archive = archiveRoot({ root, out: transport });
  expect(archive.ok).toBe(true);
  expect(archive.result.archiveState).toBe('complete');
  const tarPath = path.join(transport, 'evidence.tar');
  assertTarMembers(tarPath, archive.result.safeEntries);
  const extract = scopedDir('acceptance-worker-extract-').dir;
  const unpack = spawnSync('tar', ['-xf', tarPath, '-C', extract]);
  expect(unpack.status).toBe(0);
  const relocated = runVerify(extract, { platform });
  return { archive, transport, extract, relocated };
}

afterEach(context => {
  finalizeScopedRoots(
    context.task.result?.state === 'fail',
    context.task.result?.errors,
  );
});

describe('process termination acceptance real verify CLI', () => {
  it('accepts a complete synthetic Linux delivery through the real CLI', () => {
    const root = scopedRoot('linux');
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status, result.stderr).toBe(0);
    expect(result.parsed?.ok).toBe(true);
  });

  it('accepts a complete synthetic macOS directed delivery through the real CLI', () => {
    const root = scopedRoot('darwin');
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root, { platform: 'macOS' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.parsed?.ok).toBe(true);
  });

  it('D5-06 rejects a root whose directed suite was moved aside through the real CLI', () => {
    const root = scopedRoot('linux');
    const action = path.join(
      root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl',
    );
    const original = fs.readFileSync(action);
    const retained = path.join(root, 'retained-directed-raw');
    fs.renameSync(path.join(root, 'directed'), retained);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('required-suite');
    expect(JSON.stringify(result.parsed?.errors)).toContain('"suite":"directed"');
    expect(JSON.stringify(result.parsed?.diagnostics)).toContain('retained-directed-raw/host-temp');
    expect(JSON.stringify(result.parsed?.diagnostics)).toContain('outside-directed-scope');
    expect(fs.readFileSync(path.join(
      retained, 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl',
    ))).toEqual(original);
  });

  it('D5-07 reports outside action artifacts while accepting the complete run', () => {
    const root = scopedRoot('darwin');
    const action = path.join(
      root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl',
    );
    fs.mkdirSync(path.join(root, 'outside'), { recursive: true });
    fs.copyFileSync(action, path.join(root, 'outside', 'termination-steps.jsonl'));
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root, { platform: 'macOS' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.parsed?.ok).toBe(true);
    expect(JSON.stringify(result.parsed?.diagnostics)).toContain('outside/termination-steps.jsonl');
    expect(JSON.stringify(result.parsed?.diagnostics)).toContain('outside-directed-scope');
  });

  it('D6-06 rejects a nested dangling evidence ref through the real CLI', () => {
    const root = scopedRoot();
    const action = path.join(
      root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl',
    );
    const lines = fs.readFileSync(action, 'utf8').split('\n').filter(Boolean);
    const parsed = JSON.parse(lines[1]) as Record<string, any>;
    const stepNode = parsed.facts[0].properties
      .find((property: Record<string, any>) => property.key === 'step').descriptor.value;
    stepNode.properties.push({
      key: 'dangling', enumerable: false, configurable: true,
      descriptor: { kind: 'data', writable: true, value: { type: 'ref', id: 990099 } },
    });
    lines[1] = JSON.stringify(parsed);
    fs.writeFileSync(action, `${lines.join('\n')}\n`);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    const serialized = JSON.stringify(result.parsed?.errors);
    expect(serialized).toContain('missing_ref');
    expect(serialized).toContain('990099');
    expect(serialized).toContain('facts[0]');
  });

  it('D8-07 rejects self-consistent unsupported package originals through the real CLI', () => {
    const root = scopedRoot('linux');
    const tamperedScript = `${FULL_TEST_RUN_SCRIPT} --testNamePattern=owned`;
    const tamperedText = `${JSON.stringify({
      name: 'chestnut-acceptance-fixture',
      private: true,
      scripts: { 'test:run': tamperedScript },
    }, null, 2)}\n`;
    fs.writeFileSync(path.join(root, 'full', 'package-before.json'), tamperedText);
    fs.writeFileSync(path.join(root, 'full', 'package-after.json'), tamperedText);
    const runFile = path.join(root, 'full', 'run-result.json');
    const run = readJsonFile(runFile) as Record<string, any>;
    run.testRun.script = tamperedScript;
    run.testRun.packageJson.beforeSha256 = shaOf(tamperedText);
    run.testRun.packageJson.afterSha256 = shaOf(tamperedText);
    writeJsonFile(runFile, run);
    const scopeFile = path.join(root, 'full', 'scope-result.json');
    const scope = readJsonFile(scopeFile) as Record<string, any>;
    scope.selection.script = tamperedScript;
    scope.selection.packageJsonSha256 = shaOf(tamperedText);
    writeJsonFile(scopeFile, scope);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('unsupported test:run shape');
  });

  it('D8-08 rejects a package-after hash mismatch through the real CLI', () => {
    const root = scopedRoot('linux');
    const otherText = `${JSON.stringify({
      name: 'other-fixture',
      private: true,
      scripts: { 'test:run': FULL_TEST_RUN_SCRIPT },
    }, null, 2)}\n`;
    fs.writeFileSync(path.join(root, 'full', 'package-after.json'), otherText);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('package-after.json');
  });

  it('D8-NR1 rejects command and selection divergence through the real CLI', () => {
    const probes: Array<[string, (root: string) => void, string]> = [
      ['run-extra-arg', root => {
        const file = path.join(root, 'full', 'run-result.json');
        const run = readJsonFile(file) as Record<string, any>;
        run.command.push('--testNamePattern=unreviewed');
        writeJsonFile(file, run);
      }, 'fixed run command'],
      ['scope-extra-arg', root => {
        const file = path.join(root, 'full', 'scope-result.json');
        const scope = readJsonFile(file) as Record<string, any>;
        scope.command.push('--testNamePattern=unreviewed');
        writeJsonFile(file, scope);
      }, 'fixed command'],
      ['run-argv0', root => {
        const file = path.join(root, 'full', 'run-result.json');
        const run = readJsonFile(file) as Record<string, any>;
        run.command[0] = 'unreviewed-command';
        writeJsonFile(file, run);
      }, 'fixed run command'],
    ];
    for (const [label, mutate, expected] of probes) {
      const root = scopedRoot('linux');
      mutate(root);
      expect(sealRoot(root).ok, label).toBe(true);
      const result = runVerify(root);
      expect(result.status, label).toBe(1);
      expect(JSON.stringify(result.parsed?.errors), label).toContain(expected);
    }
  });

  it('rejects recorded evidence errors through the real CLI', () => {
    const root = scopedRoot();
    const runFile = path.join(root, 'directed', 'run-result.json');
    const run = readJsonFile(runFile) as Record<string, unknown>;
    run.evidenceErrors = [{ label: 'D2-CLI', error: { message: 'synthetic evidence failure' } }];
    writeJsonFile(runFile, run);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('synthetic evidence failure');
    expect(JSON.stringify(result.parsed?.errors)).toContain('run-evidence');
  });

  it('rejects a malformed action line through the real CLI', () => {
    const root = scopedRoot();
    const action = path.join(
      root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl',
    );
    fs.appendFileSync(action, '{"broken":\n');
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('actions-parse');
  });

  it('rejects a missing prestep log through the real CLI', () => {
    const root = scopedRoot();
    fs.rmSync(path.join(root, 'install.log'));
    expect(sealRoot(root).ok).toBe(false);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('install');
  });

  it('rejects a stream size mismatch through the real CLI', () => {
    const root = scopedRoot();
    fs.appendFileSync(path.join(root, 'directed', 'stdout.log'), 'x');
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('stream-size');
  });

  it('rejects a metadata snapshot mismatch through the real CLI', () => {
    const root = scopedRoot();
    expect(sealRoot(root).ok).toBe(true);
    const runFile = path.join(root, 'directed', 'run-result.json');
    const run = readJsonFile(runFile) as Record<string, unknown>;
    run.outDir = '/evidence/other';
    writeJsonFile(runFile, run);
    refreshFilesManifestEntry(root, 'directed/run-result.json');
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('metadata-original-mismatch');
  });

  it('rejects a full report with zero tests through the real CLI', () => {
    const root = scopedRoot('linux');
    writeJsonFile(path.join(root, 'full', 'report.json'), {
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numFailedTestSuites: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      success: true,
      testResults: [],
    });
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('report');
  });

  it('rejects a report/scope mismatch through the real CLI', () => {
    const root = scopedRoot();
    const reportFile = path.join(root, 'directed', 'report.json');
    const report = readJsonFile(reportFile) as Record<string, any>;
    report.testResults = report.testResults.slice(1);
    report.numTotalTests -= 1;
    report.numPassedTests -= 1;
    writeJsonFile(reportFile, report);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('report files differ');
  });

  it('rejects empty assertions and count mismatches through the real CLI', () => {
    const empty = scopedRoot();
    const emptyFile = path.join(empty, 'directed', 'report.json');
    const emptyReport = readJsonFile(emptyFile) as Record<string, any>;
    emptyReport.testResults[0].assertionResults = [];
    writeJsonFile(emptyFile, emptyReport);
    expect(sealRoot(empty).ok).toBe(true);
    expect(runVerify(empty).status).toBe(1);

    const counts = scopedRoot();
    const countsFile = path.join(counts, 'directed', 'report.json');
    const countsReport = readJsonFile(countsFile) as Record<string, any>;
    countsReport.numPassedTests -= 1;
    writeJsonFile(countsFile, countsReport);
    expect(sealRoot(counts).ok).toBe(true);
    const result = runVerify(counts);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('counts disagree');
  });

  it('rejects a missing stdout terminal fact through the real CLI', () => {
    const root = scopedRoot();
    const stdoutPath = path.join(root, 'directed', 'stdout.log');
    const lines = fs.readFileSync(stdoutPath, 'utf8').split('\n').filter(Boolean);
    fs.writeFileSync(stdoutPath, `${lines.slice(0, -1).join('\n')}\n`);
    const runFile = path.join(root, 'directed', 'run-result.json');
    const run = readJsonFile(runFile) as Record<string, any>;
    const size = fs.statSync(stdoutPath).size;
    run.streamDelivery.stdout = {
      receivedBytes: size, persistedBytes: size, forwardedBytes: size,
      fileClosed: true, forwardSettled: true,
    };
    writeJsonFile(runFile, run);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('stdout terminal fact');
  });

  it('rejects an extra action after cleanup through the real CLI', () => {
    const root = scopedRoot();
    const action = path.join(
      root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl',
    );
    const extra = { cleanup: { kind: 'confirmed_gone', retentionState: 'completed', evidenceErrors: [] } };
    fs.appendFileSync(action, `${JSON.stringify(encodeProcessEvidence(0, [extra]))}\n`);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('cleanup');
  });

  it('rejects an action line with two facts through the real CLI', () => {
    const root = scopedRoot();
    const action = path.join(
      root, 'directed', 'host-temp', 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl',
    );
    fs.appendFileSync(action, `${JSON.stringify({ version: 1, facts: [{}, {}] })}\n`);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('actions-parse');
  });

  it('E08-I1 rejects a workspace required case after digest recomputation', () => {
    const root = scopedRoot('linux');
    expect(sealRoot(root).ok).toBe(true);
    const reportPath = path.join(root, 'workspace', 'report.json');
    const report = readJsonFile(reportPath) as Record<string, any>;
    report.testResults[1].assertionResults[0].status = 'pending';
    report.numPassedTests -= 1;
    report.numPendingTests += 1;
    writeJsonFile(reportPath, report);
    refreshFilesManifestEntry(root, 'workspace/report.json');
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('required case T18');
    expect(JSON.stringify(result.parsed?.errors)).not.toContain('tampered file');
  });

  it('E08-I2 delivers workspace stage child and log exit codes', () => {
    const root = scopedDir('acceptance-workspace-stage-').dir;
    const transport = scopedDir('acceptance-workspace-transport-').dir;
    const bin = makeFakeBin();
    expect(initStage(root, transport, ciEnv(bin)).status).toBe(0);
    const fakeNode = makeFakeNodeBin();
    const failing = {
      ...ciEnv(bin),
      PATH: `${fakeNode}:${bin}:${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      FAKE_WORKSPACE_EXIT: '5',
    };
    const result = runCi('workspace', root, failing);
    expect(result.status).toBe(1);
    const status = readJsonFile(path.join(root, 'stage-status.json')) as Record<string, any>;
    expect(status.stages.workspace.state).toBe('finished');
    expect(status.stages.workspace.commands).toHaveLength(1);
    expect(status.stages.workspace.commands[0].childExitCode).toBe(5);
    expect(status.stages.workspace.commands[0].logExitCode).toBe(0);
    expect(status.stages.workspace.commands[0].command.at(-1))
      .toBe(path.join(root, 'workspace'));
    expect(fs.readFileSync(path.join(root, 'workspace.exit-code'), 'utf8').trim()).toBe('1');
    expect(fs.readFileSync(path.join(root, 'workspace.log'), 'utf8')).toContain('fake-node');
  });

  it('D4-01 records a real bash-e child failure and still finishes the stage status', () => {
    const root = scopedDir('acceptance-stage-').dir;
    const transport = scopedDir('acceptance-stage-transport-').dir;
    const bin = makeFakeBin();
    expect(initStage(root, transport, ciEnv(bin)).status).toBe(0);
    const result = runCi('install', root, ciEnv(bin, { FAKE_PNPM_EXIT: '7' }));
    expect(result.status).toBe(1);
    const status = readJsonFile(path.join(root, 'stage-status.json')) as Record<string, any>;
    expect(status.stages.install.state).toBe('finished');
    expect(status.stages.install.commands[0].childExitCode).toBe(7);
    expect(status.stages.install.commands[0].logExitCode).toBe(0);
    expect(fs.readFileSync(path.join(root, 'install.exit-code'), 'utf8').trim()).toBe('1');
    expect(fs.readFileSync(path.join(root, 'install.log'), 'utf8')).toContain('fake-pnpm');
  });

  it('D4-02 keeps a tee failure separate from a successful child', () => {
    const root = scopedDir('acceptance-stage-').dir;
    const transport = scopedDir('acceptance-stage-transport-').dir;
    const bin = makeFakeBin();
    expect(initStage(root, transport, ciEnv(bin)).status).toBe(0);
    const result = runCi('build', root, ciEnv(bin, { FAKE_TEE_EXIT: '9' }));
    expect(result.status).toBe(1);
    const status = readJsonFile(path.join(root, 'stage-status.json')) as Record<string, any>;
    expect(status.stages.build.commands[0].childExitCode).toBe(0);
    expect(status.stages.build.commands[0].logExitCode).toBe(9);
    expect(fs.readFileSync(path.join(root, 'build.exit-code'), 'utf8').trim()).toBe('1');
  });

  it('D4-03 runs all static commands even when the first one fails', () => {
    const root = scopedDir('acceptance-stage-').dir;
    const transport = scopedDir('acceptance-stage-transport-').dir;
    const bin = makeFakeBin();
    expect(initStage(root, transport, ciEnv(bin)).status).toBe(0);
    const result = runCi('static', root, ciEnv(bin, { FAKE_STATIC_TYPECHECK_FAIL: '1' }));
    expect(result.status).toBe(1);
    const status = readJsonFile(path.join(root, 'stage-status.json')) as Record<string, any>;
    expect(status.stages.static.commands).toHaveLength(3);
    expect(status.stages.static.commands.map((command: any) => command.childExitCode))
      .toEqual([7, 0, 0]);
    expect(fs.readFileSync(path.join(root, 'static.log'), 'utf8')).toContain('lint:arch');
    expect(fs.readFileSync(path.join(root, 'static.log'), 'utf8')).toContain('lint:lint');
    expect(fs.readFileSync(path.join(root, 'static.exit-code'), 'utf8').trim()).toBe('1');
  });

  it('D4-04 rejects a root that only ran init', () => {
    const root = scopedDir('acceptance-stage-').dir;
    const transport = scopedDir('acceptance-stage-transport-').dir;
    const bin = makeFakeBin();
    expect(initStage(root, transport, ciEnv(bin)).status).toBe(0);
    const sealed = sealRoot(root);
    expect(sealed.ok).toBe(false);
    const verified = runVerify(root);
    expect(verified.status).toBe(1);
    expect(JSON.stringify(verified.parsed?.errors)).toContain('stage-status');
  });

  it('D4-05/D4-09 archives hidden files and verifies after extraction', () => {
    const root = scopedDir('acceptance-tar-').dir;
    createCompleteEvidence(root, 'linux');
    fs.mkdirSync(path.join(root, '.hidden'));
    fs.writeFileSync(path.join(root, '.hidden', 'raw.jsonl'), 'hidden evidence\n');
    fs.mkdirSync(path.join(root, 'empty-dir'));
    expect(sealRoot(root).ok).toBe(true);
    const before = snapshotAllRegularFileHashes(root);
    expect(runVerify(root).status).toBe(0);
    const transport = scopedDir('acceptance-tar-transport-').dir;
    const archive = archiveRoot({ root, out: transport });
    expect(archive.ok).toBe(true);
    expect(archive.result.archiveState).toBe('complete');
    expect(archive.result.errors).toEqual([]);
    const tarPath = path.join(transport, 'evidence.tar');
    const listing = spawnSync('tar', ['-tf', tarPath], { encoding: 'utf8' });
    expect(listing.status).toBe(0);
    expect(listing.stdout).toContain('.hidden/raw.jsonl');
    expect(listing.stdout).toContain('empty-dir');
    const extract = scopedDir("acceptance-tar-extract-' ").dir;
    const unpack = spawnSync('tar', ['-xf', tarPath, '-C', extract], { encoding: 'utf8' });
    expect(unpack.status).toBe(0);
    expect(snapshotAllRegularFileHashes(extract)).toEqual(before);
    const verified = runVerify(extract);
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.parsed?.ok).toBe(true);

    const retainedParent = scopedDir('acceptance-tar-original-owner-').dir;
    fs.renameSync(root, path.join(retainedParent, 'unreadable-original-root'));
    expect(fs.existsSync(root)).toBe(false);
    expect(runVerify(extract).status).toBe(0);
    const second = archiveExtractVerify(extract, 'Linux');
    expect(second.relocated.status, second.relocated.stderr).toBe(0);
    expect(snapshotAllRegularFileHashes(second.extract)).toEqual(before);
  });

  it('2287 C rejects a foreign recorded root with the same path suffix', () => {
    const root = scopedRoot('linux');
    const reportPath = path.join(root, 'workspace', 'fixtures', 'T03-fixture-report.json');
    const report = readJsonFile(reportPath) as Record<string, any>;
    report.archiveDir = `${root}-foreign/workspace/fixtures/T03-fixture`;
    writeJsonFile(reportPath, report);
    expect(sealRoot(root).ok).toBe(true);
    const verified = runVerify(root);
    expect(verified.status).toBe(1);
    expect(JSON.stringify(verified.parsed?.errors)).toContain('archiveDir mismatch');
  });

  it('2287 C rejects missing, relative, NUL and wrong metadata roots through the CLI', () => {
    const cases: Array<{ name: string; root: (root: string) => unknown; expected: string }> = [
      { name: 'missing', root: () => undefined, expected: 'recorded root must be an absolute POSIX path' },
      { name: 'relative', root: () => 'relative/root', expected: 'recorded root must be an absolute POSIX path' },
      { name: 'NUL', root: () => '/recorded\0root', expected: 'recorded root must be an absolute POSIX path' },
      { name: 'wrong', root: root => `${root}-wrong`, expected: 'workspace command 0 argv mismatch' },
    ];
    for (const item of cases) {
      const root = scopedRoot('linux');
      expect(sealRoot(root).ok).toBe(true);
      const metadataPath = path.join(root, 'metadata.json');
      const metadata = readJsonFile(metadataPath) as Record<string, any>;
      if (item.name === 'missing') delete metadata.root;
      else metadata.root = item.root(root);
      writeJsonFile(metadataPath, metadata);
      refreshFilesManifestEntry(root, 'metadata.json');
      const verified = runVerify(root);
      expect(verified.status, item.name).toBe(1);
      expect(JSON.stringify(verified.parsed?.errors), item.name).toContain(item.expected);
    }
  });

  it('2287 C still rejects missing and corrupted fixture files after relocation', () => {
    const missingRoot = scopedRoot('linux');
    expect(sealRoot(missingRoot).ok).toBe(true);
    const missing = archiveExtractVerify(missingRoot, 'Linux');
    expect(missing.relocated.status).toBe(0);
    const relative = 'workspace/fixtures/T18-fixture/files/process-actions.jsonl';
    fs.rmSync(path.join(missing.extract, relative));
    const missingResult = runVerify(missing.extract);
    expect(missingResult.status).toBe(1);
    expect(JSON.stringify(missingResult.parsed?.errors)).toContain(relative);
    expect(JSON.stringify(missingResult.parsed?.errors)).toContain('archived file invalid');

    const corruptRoot = scopedRoot('linux');
    expect(sealRoot(corruptRoot).ok).toBe(true);
    const corrupt = archiveExtractVerify(corruptRoot, 'Linux');
    expect(corrupt.relocated.status).toBe(0);
    fs.appendFileSync(path.join(corrupt.extract, relative), 'corruption\n');
    const corruptResult = runVerify(corrupt.extract);
    expect(corruptResult.status).toBe(1);
    expect(JSON.stringify(corruptResult.parsed?.errors)).toContain('archived file invalid');
    expect(JSON.stringify(corruptResult.parsed?.errors)).toContain('tampered file');
  });

  it('2287 C rejects an unsafe fixtureId without reading outside the package', () => {
    const root = scopedRoot('linux');
    expect(sealRoot(root).ok).toBe(true);
    const reportPath = path.join(root, 'workspace', 'fixtures', 'T03-fixture-report.json');
    const report = readJsonFile(reportPath) as Record<string, any>;
    report.fixtureId = 'T03-../../../../outside';
    writeJsonFile(reportPath, report);
    refreshFilesManifestEntry(root, 'workspace/fixtures/T03-fixture-report.json');
    const verified = runVerify(root);
    expect(verified.status).toBe(1);
    expect(JSON.stringify(verified.parsed?.errors)).toContain('unsafe fixtureId');
    expect(fs.existsSync(path.join(root, 'workspace', 'outside'))).toBe(false);
  });

  it('D9-05 delivers a partial tar with safe files through the real archive CLI', () => {
    const root = scopedDir('acceptance-partial-').dir;
    createCompleteEvidence(root, 'linux');
    fs.writeFileSync(path.join(root, 'notes.log'), 'normal log entry\n');
    const targetDir = scopedDir('acceptance-partial-target-').dir;
    const linkTarget = path.join(targetDir, 'external-target');
    fs.writeFileSync(linkTarget, 'outside');
    fs.symlinkSync(linkTarget, path.join(root, 'outside-link'));
    const transport = scopedDir('acceptance-partial-transport-').dir;
    const result = spawnSync(
      process.execPath,
      [SCRIPT, 'archive', '--root', root, '--out', transport],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: VERIFY_TIMEOUT_MS },
    );
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout) as Record<string, any>;
    expect(parsed.archiveState).toBe('partial');
    expect(JSON.stringify(parsed.excluded)).toContain('outside-link');
    expect(JSON.stringify(parsed.excluded)).toContain(linkTarget);
    const tarPath = path.join(transport, 'evidence.tar');
    expect(fs.existsSync(tarPath)).toBe(true);
    const tarBytes = fs.readFileSync(tarPath);
    expect(parsed.sha256).toBe(createHash('sha256').update(tarBytes).digest('hex'));
    expect(parsed.bytes).toBe(tarBytes.length);
    const listing = spawnSync('tar', ['-tf', tarPath], { encoding: 'utf8' });
    expect(listing.status).toBe(0);
    expect(listing.stdout).toContain('notes.log');
    expect(listing.stdout).not.toContain('outside-link');
    const extract = scopedDir('acceptance-partial-extract-').dir;
    const unpack = spawnSync('tar', ['-xf', tarPath, '-C', extract]);
    expect(unpack.status).toBe(0);
    expect(fs.readFileSync(path.join(extract, 'notes.log'), 'utf8')).toBe('normal log entry\n');
    expect(fs.readFileSync(linkTarget, 'utf8')).toBe('outside');
    preserveDelivery(root, 'partial_archive_source', { case: 'D9-05' });
    preserveDelivery(transport, 'partial_archive_transport', { case: 'D9-05' });
    preserveDelivery(extract, 'partial_archive_extract', { case: 'D9-05' });
  });

  it('D9-NR2 keeps non-UTF-8 tar log bytes through a real child process', () => {
    const root = scopedDir('acceptance-rawlog-').dir;
    createCompleteEvidence(root, 'linux');
    const transport = scopedDir('acceptance-rawlog-transport-').dir;
    const script = [
      'const fs = require("node:fs");',
      'fs.writeFileSync(process.argv[1], "raw-tar");',
      'process.stdout.write(Buffer.from([0x61, 0xff, 0x00, 0xfe, 0x0a]));',
      'process.stderr.write(Buffer.from([0x62, 0x80, 0x0a]));',
    ].join('');
    const result = archiveRoot({
      root,
      out: transport,
      spawnSyncImpl: (_command: string, args: string[], options: Record<string, any>) => spawnSync(
        process.execPath,
        ['-e', script, args[1]],
        { env: options.env },
      ),
    });
    expect(result.ok).toBe(true);
    expect(result.result.archiveState).toBe('complete');
    expect(fs.readFileSync(path.join(transport, 'tar.stdout.log')))
      .toEqual(Buffer.from([0x61, 0xff, 0x00, 0xfe, 0x0a]));
    expect(fs.readFileSync(path.join(transport, 'tar.stderr.log')))
      .toEqual(Buffer.from([0x62, 0x80, 0x0a]));
  });

  it('D10-00 keeps the worker fixture outside the test entrypoints', async () => {
    expect(WORKER.endsWith('.test.ts')).toBe(false);
    const source = fs.readFileSync(WORKER, 'utf8');
    expect(source).not.toContain('src/foundation');
    expect(source).toContain('CHESTNUT_HOST_TMPDIR');
    const imported = await import(pathToFileURL(WORKER).href) as Record<string, unknown>;
    expect(imported).toBeDefined();
  });

  it('D10-NR4 retains evidence on failure and propagates completion errors', () => {
    const okRoot = scopedDir('acceptance-retention-ok-');
    finalizeScopedRoots(false);
    expect(fs.existsSync(okRoot.dir)).toBe(false);

    const failedRoot = scopedDir('acceptance-retention-failed-');
    fs.writeFileSync(path.join(failedRoot.dir, 'marker.txt'), 'evidence');
    finalizeScopedRoots(true, [new Error('synthetic test failure')]);
    expect(fs.existsSync(failedRoot.dir)).toBe(true);
    expect(fs.existsSync(path.join(failedRoot.dir, 'marker.txt'))).toBe(true);
    const record = fs.readFileSync(
      path.join(failedRoot.retention.runRoot, 'test-resource-failures.jsonl'),
      'utf8',
    );
    expect(record).toContain('test_failed');
    expect(record).toContain('synthetic test failure');
    fs.rmSync(failedRoot.dir, { recursive: true, force: true });

    const fakeRoot = {
      dir: path.join(failedRoot.retention.runRoot, 'unused-complete-failure'),
      retention: {
        ...failedRoot.retention,
        retain: () => undefined,
        complete: () => { throw new Error('completion registration failed'); },
      },
    } as ScopedRootEntry;
    roots.push(fakeRoot);
    expect(() => finalizeScopedRoots(false)).toThrow('completion registration failed');
  });

  it('D10-01 completes the Linux worker roundtrip and verifies after relocation', async () => {
    const { root } = await buildRoundtrip({ platform: 'linux' });
    expect(fs.existsSync(path.join(root, 'full', 'package-before.json'))).toBe(true);
    expect(sealRoot(root).ok).toBe(true);
    const verified = runVerify(root);
    expect(verified.status, JSON.stringify(verified.parsed?.errors)).toBe(0);
    expect(verified.parsed?.ok).toBe(true);
    const { archive, relocated } = archiveExtractVerify(root, 'Linux');
    expect(archive.result.errors).toEqual([]);
    expect(relocated.status, relocated.stderr).toBe(0);
    expect(relocated.parsed?.ok).toBe(true);
  });

  it('D10-02 completes the macOS worker roundtrip with directed only', async () => {
    const { root } = await buildRoundtrip({ platform: 'darwin' });
    expect(fs.existsSync(path.join(root, 'full'))).toBe(false);
    expect(sealRoot(root).ok).toBe(true);
    const verified = runVerify(root, { platform: 'macOS' });
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.parsed?.ok).toBe(true);
    const { relocated } = archiveExtractVerify(root, 'macOS');
    expect(relocated.status, relocated.stderr).toBe(0);
    expect(relocated.parsed?.ok).toBe(true);
  });

  it('D10-03 keeps failing after relocation when directed is missing', async () => {
    const { root } = await buildRoundtrip({
      platform: 'linux',
      mutateBeforeSeal: dir => fs.renameSync(
        path.join(dir, 'directed'), path.join(dir, 'retained-directed-raw'),
      ),
    });
    expect(sealRoot(root).ok).toBe(true);
    const before = runVerify(root);
    expect(before.status).toBe(1);
    expect(JSON.stringify(before.parsed?.errors)).toContain('required-suite');
    const transport = scopedDir('acceptance-worker-partial-archive-').dir;
    const archive = archiveRoot({ root, out: transport });
    expect(archive.result.archiveState).toBe('complete');
    const tarPath = path.join(transport, 'evidence.tar');
    assertTarMembers(tarPath, archive.result.safeEntries);
    const extract = scopedDir('acceptance-worker-extract-').dir;
    const unpack = spawnSync('tar', ['-xf', tarPath, '-C', extract]);
    expect(unpack.status).toBe(0);
    const relocated = runVerify(extract);
    expect(relocated.status).toBe(1);
    expect(JSON.stringify(relocated.parsed?.errors)).toContain('required-suite');
    preserveDelivery(root, 'incomplete_delivery', { case: 'D10-03' });
    preserveDelivery(transport, 'incomplete_delivery_transport', { case: 'D10-03' });
    preserveDelivery(extract, 'incomplete_delivery_relocated', { case: 'D10-03' });
  });

  it('D10-04 rejects a worker-produced nested dangling ref with self-consistent hashes', async () => {
    const records = actionRecords();
    const lines = actionsTextFor(records).split('\n').filter(Boolean);
    const stepIndex = lines.findIndex(line => (JSON.parse(line).facts[0].properties as Array<Record<string, any>>)
      .some(property => property.key === 'step'));
    const stepParsed = JSON.parse(lines[stepIndex]) as Record<string, any>;
    const stepNode = stepParsed.facts[0].properties
      .find((property: Record<string, any>) => property.key === 'step').descriptor.value;
    stepNode.properties.push({
      key: 'dangling', enumerable: false, configurable: true,
      descriptor: { kind: 'data', writable: true, value: { type: 'ref', id: 991199 } },
    });
    lines[stepIndex] = JSON.stringify(stepParsed);
    const finalParsed = JSON.parse(directedStdout(records).split('\n')[1]) as Record<string, any>;
    finalParsed.facts[0].properties.push({
      key: 'dangling', enumerable: false, configurable: true,
      descriptor: { kind: 'data', writable: true, value: { type: 'ref', id: 991199 } },
    });
    const { root } = await buildRoundtrip({
      platform: 'linux',
      overrides: {
        directed: {
          actionsText: `${lines.join('\n')}\n`,
          stdoutText: `reporter: passed\n${JSON.stringify(finalParsed)}\n`,
        },
      },
    });
    expect(sealRoot(root).ok).toBe(true);
    const verified = runVerify(root);
    expect(verified.status).toBe(1);
    const serialized = JSON.stringify(verified.parsed?.errors);
    expect(serialized).toContain('missing_ref');
    expect(serialized).toContain('991199');
    expect(serialized).toContain('facts[0]');
    expect(serialized).not.toContain('tampered file');
    const { transport, extract, relocated } = archiveExtractVerify(root, 'Linux');
    expect(relocated.status).toBe(1);
    const relocatedErrors = JSON.stringify(relocated.parsed?.errors);
    expect(relocatedErrors).toContain('missing_ref');
    expect(relocatedErrors).toContain('991199');
    preserveDelivery(root, 'incomplete_delivery', { case: 'D10-04' });
    preserveDelivery(transport, 'incomplete_delivery_transport', { case: 'D10-04' });
    preserveDelivery(extract, 'incomplete_delivery_relocated', { case: 'D10-04' });
  });

  it('D10-05 blocks every worker call when preflight publication fails', async () => {
    const cwd = roundtripCwd();
    const root = scopedDir('acceptance-worker-preflight-').dir;
    let calls = 0;
    const eio = Object.assign(new Error('build-before EIO'), { code: 'EIO' });
    const { exitCode, result } = await runSuite({
      suite: 'directed',
      out: path.join(root, 'directed'),
      cwd,
      env: {},
      spawnImpl: () => { calls += 1; throw new Error('worker must not spawn'); },
      collectContextImpl: () => baseContext('linux'),
      collectSourceImpl: () => ({ head: TEST_SHA, tree: TEST_TREE, trackedStatus: '', errors: [] }),
      io: {
        writeFileSync: (file: string, data: string) => {
          if (String(file).endsWith('build-before.json')) throw eio;
          fs.writeFileSync(file, data);
        },
      },
    });
    expect(exitCode).toBe(1);
    expect(calls).toBe(0);
    expect(result.state).toBe('not_started');
    expect(result.childCode).toBeNull();
    expect(result.childSignal).toBeNull();
    expect(result.scope).toBeNull();
    expect(fs.existsSync(path.join(root, 'directed', 'report.json'))).toBe(false);
    const persisted = readJsonFile(path.join(root, 'directed', 'run-result.json')) as Record<string, any>;
    expect(JSON.stringify(result.evidenceErrors)).toContain('build-before EIO');
    expect(JSON.stringify(persisted.evidenceErrors)).toContain('build-before EIO');
    expect(persisted.state).toBe('not_started');
    expect(persisted.scope).toBeNull();
    preserveDelivery(root, 'incomplete_delivery', { case: 'D10-05' });
  });

  it('D10-06 blocks the worker for an unsupported full selection', async () => {
    const cwd = roundtripCwd();
    const packagePath = path.join(cwd, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as Record<string, any>;
    const unsupported = `${FULL_TEST_RUN_SCRIPT} --testNamePattern=owned`;
    pkg.scripts['test:run'] = unsupported;
    fs.writeFileSync(packagePath, JSON.stringify(pkg));
    const root = scopedDir('acceptance-worker-selection-').dir;
    let calls = 0;
    const { exitCode, result } = await runSuite({
      suite: 'full',
      out: path.join(root, 'full'),
      cwd,
      env: {},
      spawnImpl: () => { calls += 1; throw new Error('worker must not spawn'); },
      collectContextImpl: () => baseContext('linux'),
      collectSourceImpl: () => ({ head: TEST_SHA, tree: TEST_TREE, trackedStatus: '', errors: [] }),
      io: {},
    });
    expect(exitCode).toBe(1);
    expect(calls).toBe(0);
    expect(result.state).toBe('not_started');
    expect(result.scope).toBeNull();
    expect(fs.existsSync(path.join(root, 'full', 'report.json'))).toBe(false);
    const selectionError = result.evidenceErrors.find(entry => entry.label === 'selection_unsupported');
    expect(selectionError).toBeDefined();
    expect(JSON.stringify(selectionError)).toContain(unsupported);
    const persisted = readJsonFile(path.join(root, 'full', 'run-result.json')) as Record<string, any>;
    expect(persisted.state).toBe('not_started');
    expect(JSON.stringify(persisted.evidenceErrors)).toContain('selection_unsupported');
    expect(JSON.stringify(persisted.evidenceErrors)).toContain(unsupported);
    preserveDelivery(root, 'incomplete_delivery', { case: 'D10-06' });
  });

  it('D10-07 archives safe originals but fails verification after relocation', async () => {
    const { root } = await buildRoundtrip({
      platform: 'linux',
      mutateBeforeSeal: dir => {
        fs.writeFileSync(path.join(dir, 'notes.log'), 'normal log entry\n');
        const targetDir = scopedDir('acceptance-worker-link-target-').dir;
        const linkTarget = path.join(targetDir, 'external-target');
        fs.writeFileSync(linkTarget, 'outside');
        fs.symlinkSync(linkTarget, path.join(dir, 'outside-link'));
      },
    });
    const sealed = sealRoot(root);
    expect(sealed.ok).toBe(true);
    const originalVerify = runVerify(root);
    expect(originalVerify.status, originalVerify.stderr).toBe(0);
    const transport = scopedDir('acceptance-worker-link-transport-').dir;
    const cli = spawnSync(
      process.execPath,
      [SCRIPT, 'archive', '--root', root, '--out', transport],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: VERIFY_TIMEOUT_MS },
    );
    expect(cli.status).toBe(1);
    const parsed = JSON.parse(cli.stdout) as Record<string, any>;
    expect(parsed.archiveState).toBe('partial');
    expect(JSON.stringify(parsed.errors)).toContain('outside-link');
    const tarPath = path.join(transport, 'evidence.tar');
    assertTarMembers(tarPath, parsed.safeEntries);
    const listed = spawnSync('tar', ['-tf', tarPath], { encoding: 'utf8' });
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain('notes.log');
    expect(listed.stdout).not.toContain('outside-link');
    const extract = scopedDir('acceptance-worker-link-extract-').dir;
    const unpack = spawnSync('tar', ['-xf', tarPath, '-C', extract]);
    expect(unpack.status).toBe(0);
    expect(fs.readFileSync(path.join(extract, 'notes.log'), 'utf8')).toBe('normal log entry\n');
    const relocated = runVerify(extract);
    expect(relocated.status).toBe(1);
    expect(JSON.stringify(relocated.parsed?.errors)).toContain('outside-link');
    preserveDelivery(root, 'partial_archive_source', { case: 'D10-07' });
    preserveDelivery(transport, 'partial_archive_transport', { case: 'D10-07' });
    preserveDelivery(extract, 'partial_archive_extract', { case: 'D10-07' });
  });

  it('D10-08 fails final verification when the worker omits the terminal fact', async () => {
    const { root } = await buildRoundtrip({
      platform: 'linux',
      overrides: { directed: { stdoutText: 'reporter: passed\n' } },
    });
    expect(sealRoot(root).ok).toBe(true);
    const verified = runVerify(root);
    expect(verified.status).toBe(1);
    expect(JSON.stringify(verified.parsed?.errors)).toContain('stdout terminal fact');
    const { transport, extract, relocated } = archiveExtractVerify(root, 'Linux');
    expect(relocated.status).toBe(1);
    expect(JSON.stringify(relocated.parsed?.errors)).toContain('stdout terminal fact');
    preserveDelivery(root, 'incomplete_delivery', { case: 'D10-08' });
    preserveDelivery(transport, 'incomplete_delivery_transport', { case: 'D10-08' });
    preserveDelivery(extract, 'incomplete_delivery_relocated', { case: 'D10-08' });
  });

  it('D10-09 fails final verification for a zero-test full report', async () => {
    const zeroReport = {
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numFailedTestSuites: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      success: true,
      testResults: [],
    };
    const { root } = await buildRoundtrip({
      platform: 'linux',
      overrides: { full: { report: zeroReport } },
    });
    expect(sealRoot(root).ok).toBe(true);
    const verified = runVerify(root);
    expect(verified.status).toBe(1);
    expect(JSON.stringify(verified.parsed?.errors)).toContain('report');
    const { transport, extract, relocated } = archiveExtractVerify(root, 'Linux');
    expect(relocated.status).toBe(1);
    expect(JSON.stringify(relocated.parsed?.errors)).toContain('report');
    preserveDelivery(root, 'incomplete_delivery', { case: 'D10-09' });
    preserveDelivery(transport, 'incomplete_delivery_transport', { case: 'D10-09' });
    preserveDelivery(extract, 'incomplete_delivery_relocated', { case: 'D10-09' });
  });

  it('rejects a build manifest without cli.js through the real CLI', () => {
    const root = scopedRoot();
    const file = path.join(root, 'directed', 'build-before.json');
    const manifest = readJsonFile(file) as Record<string, unknown>;
    manifest.entries = (manifest.entries as Array<Record<string, unknown>>)
      .filter(entry => entry.path !== 'cli.js');
    writeJsonFile(file, manifest);
    expect(sealRoot(root).ok).toBe(true);
    const result = runVerify(root);
    expect(result.status).toBe(1);
    expect(JSON.stringify(result.parsed?.errors)).toContain('cli.js');
  });
});
