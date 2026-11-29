import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sealRoot } from '../../scripts/process-termination-acceptance.mjs';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/index.js';
import { cleanupTempDirSync, createScopedTempDirSync } from '../utils/temp.js';
import {
  TEST_SHA,
  createCompleteEvidence,
  readJsonFile,
  refreshFilesManifestEntry,
  writeJsonFile,
} from './process-termination-acceptance.fixtures.js';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/process-termination-acceptance.mjs');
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
