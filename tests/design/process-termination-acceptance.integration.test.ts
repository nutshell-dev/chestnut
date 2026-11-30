import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { archiveRoot, sealRoot } from '../../scripts/process-termination-acceptance.mjs';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/index.js';
import { cleanupTempDirSync, createScopedTempDirSync } from '../utils/temp.js';
import {
  TEST_SHA,
  FULL_TEST_RUN_SCRIPT,
  createCompleteEvidence,
  readJsonFile,
  refreshFilesManifestEntry,
  shaOf,
  writeJsonFile,
} from './process-termination-acceptance.fixtures.js';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/process-termination-acceptance.mjs');
const CI_SCRIPT = path.join(REPO_ROOT, 'scripts/process-termination-ci.sh');
const VERIFY_TIMEOUT_MS = 60_000;
const roots: Array<{ dir: string; retention: { complete(): void } }> = [];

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

function scopedDir(prefix: string): { dir: string; retention: { complete(): void } } {
  const scoped = createScopedTempDirSync(prefix);
  roots.push({ dir: scoped.dir, retention: scoped.retention });
  return scoped;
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

afterEach(() => {
  for (const item of roots.splice(0)) {
    try { item.retention.complete(); } catch { /* scope already completed */ }
    cleanupTempDirSync(item.dir);
  }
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
    const extract = scopedDir('acceptance-tar-extract-').dir;
    const unpack = spawnSync('tar', ['-xf', tarPath, '-C', extract], { encoding: 'utf8' });
    expect(unpack.status).toBe(0);
    const verified = runVerify(extract);
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.parsed?.ok).toBe(true);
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
