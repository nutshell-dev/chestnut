import fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  archiveFixtureEvidence,
  archiveRunEvidence,
  assertNoUnauthorizedSentinelSignals,
  EVIDENCE_METADATA,
  finalizeRunRoot,
  PROCESS_ACTION_LEDGER,
  recordProcessAction,
  recordSentinelObservation,
  SENTINEL_LEDGER,
  unauthorizedSentinelSignals,
  type TestRunIdentity,
} from './process-action-evidence.js';
import { createTrackedTempDirSync, untrackTempDir } from './temp.js';

const roots: string[] = [];

function makeRoot(label: string): string {
  const root = createTrackedTempDirSync(label);
  roots.push(root);
  return root;
}

function identityFor(runRoot: string): TestRunIdentity {
  const identity: TestRunIdentity = {
    invocationId: randomUUID(),
    pid: process.pid,
    worktree: process.cwd(),
    startedAt: new Date().toISOString(),
    runRoot,
  };
  fs.writeFileSync(path.join(runRoot, 'manifest.json'), JSON.stringify(identity));
  return identity;
}

function readLedger(archiveDir: string, fileName: string): Record<string, unknown>[] {
  return fs.readFileSync(path.join(archiveDir, fileName), 'utf8')
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    fs.rmSync(root, { recursive: true, force: true });
    untrackTempDir(root);
  }
});

describe('process action evidence archive', () => {
  it('keeps source, dist, run and per-target facts for a successful action set', () => {
    const runRoot = makeRoot('evidence-run-');
    const evidenceRoot = makeRoot('evidence-out-');
    const identity = identityFor(runRoot);
    const sharedError = new Error('generic termination failure');

    recordProcessAction(identity, {
      action: 'terminate',
      target: { kind: 'process', processRef: 'ref-alpha', pid: 111 },
      outcome: 'failed',
      error: sharedError,
    });
    recordProcessAction(identity, {
      action: 'terminate',
      target: { kind: 'process', processRef: 'ref-beta', pid: 222 },
      outcome: 'failed',
      error: sharedError,
    });

    const archived = archiveRunEvidence(identity, { evidenceRoot });
    expect(archived.kind).toBe('durable');
    if (archived.kind !== 'durable') return;

    const metadata = JSON.parse(
      fs.readFileSync(path.join(archived.archiveDir, EVIDENCE_METADATA), 'utf8'),
    ) as Record<string, any>;
    expect(metadata.run.invocationId).toBe(identity.invocationId);
    expect(metadata.run.runRoot).toBe(runRoot);
    expect(metadata.source.kind).toBe('known');
    expect(metadata.source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(metadata.dist.kind).toBe('known');
    expect(metadata.dist.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fs.existsSync(path.join(archived.archiveDir, 'manifest.json'))).toBe(true);

    const rows = readLedger(archived.archiveDir, PROCESS_ACTION_LEDGER);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      version: 1,
      runId: identity.invocationId,
      action: 'terminate',
      target: { kind: 'process', processRef: 'ref-alpha', pid: 111 },
      outcome: 'failed',
      error: { name: 'Error', message: 'generic termination failure' },
    });
    expect(rows[1]).toMatchObject({
      target: { kind: 'process', processRef: 'ref-beta', pid: 222 },
      error: { name: 'Error', message: 'generic termination failure' },
    });
    expect(rows[0].recordedAt).not.toBeUndefined();
    expect(rows[1].recordedAt).not.toBeUndefined();
  });

  it('does not remove the run root when the archive is blocked', () => {
    const runRoot = makeRoot('evidence-blocked-run-');
    const blockerRoot = makeRoot('evidence-blocked-out-');
    const blocker = path.join(blockerRoot, 'not-a-directory');
    fs.writeFileSync(blocker, 'occupied');
    const identity = identityFor(runRoot);
    recordProcessAction(identity, {
      action: 'signal',
      target: { kind: 'process', processRef: 'ref-gamma', pid: 333 },
      outcome: 'sent',
    });

    let removed = false;
    const blocked = finalizeRunRoot(identity, () => { removed = true; }, { evidenceRoot: blocker });
    expect(blocked.kind).toBe('blocked');
    expect(removed).toBe(false);
    expect(fs.existsSync(runRoot)).toBe(true);
    expect(fs.readFileSync(path.join(runRoot, PROCESS_ACTION_LEDGER), 'utf8')).toContain('ref-gamma');

    const successfulRemoval = finalizeRunRoot(identity, () => {
      removed = true;
      fs.rmSync(runRoot, { recursive: true, force: true });
    }, { evidenceRoot: blockerRoot });
    expect(successfulRemoval.kind).toBe('durable');
    expect(removed).toBe(true);
    expect(fs.existsSync(runRoot)).toBe(false);
  });

  it('encodes error causes and aggregate members losslessly', () => {
    const runRoot = makeRoot('evidence-error-run-');
    const evidenceRoot = makeRoot('evidence-error-out-');
    const identity = identityFor(runRoot);
    const aggregate = new AggregateError(
      [new Error('inner member failure')],
      'aggregate boom',
      { cause: new Error('root cause failure') },
    );

    recordProcessAction(identity, {
      action: 'terminate',
      target: { kind: 'process', processRef: 'ref-lossless', pid: 444 },
      outcome: 'failed',
      error: aggregate,
    });

    const archived = archiveRunEvidence(identity, { evidenceRoot });
    expect(archived.kind).toBe('durable');
    if (archived.kind !== 'durable') return;
    const [row] = readLedger(archived.archiveDir, PROCESS_ACTION_LEDGER);
    expect(row.error).toMatchObject({
      name: 'AggregateError',
      message: 'aggregate boom',
      evidence: { version: 1 },
    });
    const encoded = JSON.stringify(row.error);
    expect(encoded).toContain('root cause failure');
    expect(encoded).toContain('inner member failure');
  });

  it('archives raw fixture trees with per-file hashes and blocks on an unwritable root', () => {
    const tempRoot = makeRoot('fixture-tree-');
    const evidenceRoot = path.join(tempRoot, 'evidence');
    const workspace = path.join(tempRoot, 'workspace');
    fs.mkdirSync(path.join(workspace, '.chestnut', 'operations'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.chestnut', 'operations', 'claim.json'), '{"claim":1}', 'utf8');
    fs.writeFileSync(path.join(workspace, 'daemon.log'), 'daemon', 'utf8');

    const archived = archiveFixtureEvidence({
      fixtureId: 'fixture-hash',
      evidenceRoot,
      sources: [{ label: 'workspace', root: workspace }],
    });
    expect(archived.kind).toBe('durable');
    if (archived.kind !== 'durable') return;
    const manifest = JSON.parse(fs.readFileSync(archived.manifestPath, 'utf8')) as {
      files: { path: string; sha256: string; size: number }[];
    };
    expect(manifest.files.map(entry => entry.path).sort()).toEqual([
      'sources/workspace/.chestnut/operations/claim.json',
      'sources/workspace/daemon.log',
    ]);
    for (const entry of manifest.files) {
      const absolute = path.join(archived.archiveDir, entry.path);
      expect(fs.statSync(absolute).size).toBe(entry.size);
      expect(fs.readFileSync(absolute, 'utf8')).toContain(
        entry.path.endsWith('claim.json') ? 'claim' : 'daemon',
      );
    }

    const occupant = path.join(tempRoot, 'occupied');
    fs.writeFileSync(occupant, 'file', 'utf8');
    const blocked = archiveFixtureEvidence({
      fixtureId: 'fixture-blocked',
      evidenceRoot: occupant,
      sources: [{ label: 'workspace', root: workspace }],
    });
    expect(blocked.kind).toBe('blocked');
    if (blocked.kind !== 'blocked') return;
    expect(blocked.stage).toBe('write');
    expect(blocked.error).toBeInstanceOf(Error);
  });

  it('archives sentinel observations and rejects unauthorized signals', () => {
    const runRoot = makeRoot('evidence-sentinel-run-');
    const evidenceRoot = makeRoot('evidence-sentinel-out-');
    const identity = identityFor(runRoot);
    const observation = {
      sentinelId: 'sentinel-a',
      processRef: 'sentinel-ref-a',
      heartbeatSequence: 7,
      signals: [
        { signal: 'SIGTERM', approved: true, source: 'owner' },
        { signal: 'SIGKILL', approved: false, source: 'unknown' },
      ],
    };
    recordSentinelObservation(identity, observation);

    const unauthorized = unauthorizedSentinelSignals(observation);
    expect(unauthorized).toEqual([{ signal: 'SIGKILL', approved: false, source: 'unknown' }]);
    expect(() => assertNoUnauthorizedSentinelSignals(observation)).toThrow(/SIGKILL/);
    expect(() => assertNoUnauthorizedSentinelSignals({
      ...observation,
      signals: [{ signal: 'SIGTERM', approved: true }],
    })).not.toThrow();

    const archived = archiveRunEvidence(identity, { evidenceRoot });
    expect(archived.kind).toBe('durable');
    if (archived.kind !== 'durable') return;
    const rows = readLedger(archived.archiveDir, SENTINEL_LEDGER);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      runId: identity.invocationId,
      sentinelId: 'sentinel-a',
      processRef: 'sentinel-ref-a',
      heartbeatSequence: 7,
    });
    expect(rows[0].signals).toEqual(observation.signals);
  });

  it('removes the run root without an archive when no process action occurred', () => {
    const runRoot = makeRoot('evidence-empty-run-');
    const identity = identityFor(runRoot);
    let removed = false;
    const archived = finalizeRunRoot(identity, () => {
      removed = true;
      fs.rmSync(runRoot, { recursive: true, force: true });
    });
    expect(archived.kind).toBe('not_applicable');
    expect(removed).toBe(true);
    expect(fs.existsSync(runRoot)).toBe(false);
  });
});
