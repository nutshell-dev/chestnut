/**
 * Phase 2280 E06: owned workspace fixture keeps actions/evidence on success and
 * failure, only disposes this case's captured refs, and deletes sources only
 * after a durable verified archive.
 */
import fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOwnedWorkspaceFixture,
  type CapturedFixtureChild,
} from './owned-workspace-fixture.js';
import { sha256File } from '../utils/process-action-evidence.js';
import { createTrackedTempDirSync, untrackTempDir } from '../utils/temp.js';

const roots: string[] = [];

function makeRoot(label: string): string {
  const root = createTrackedTempDirSync(label);
  roots.push(root);
  return root;
}

function makeWorkspace(root: string, label: string, files: Record<string, string>): string {
  const workspace = path.join(root, label);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(workspace, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return workspace;
}

interface LandedFixture {
  readonly fixture: ReturnType<typeof createOwnedWorkspaceFixture>;
  readonly caseRoot: string;
  readonly evidenceRoot: string;
  readonly wsA: string;
  readonly wsB: string;
}

function land(label: string): LandedFixture {
  const root = makeRoot(label);
  const caseRoot = path.join(root, 'case');
  const evidenceRoot = path.join(root, 'evidence');
  const wsA = makeWorkspace(caseRoot, 'ws-a', {
    '.chestnut/run-intent.json': '{"revision":1}',
    'logs/daemon.log': 'daemon-a',
  });
  const wsB = makeWorkspace(caseRoot, 'ws-b', {
    '.chestnut/operations/claims/1.json': '{"claim":1}',
    'logs/daemon.log': 'daemon-b',
  });
  const fixture = createOwnedWorkspaceFixture({
    fixtureId: label,
    caseRoot,
    workspaces: [{ label: 'ws-a', root: wsA }, { label: 'ws-b', root: wsB }],
    evidenceRoot,
  });
  return { fixture, caseRoot, evidenceRoot, wsA, wsB };
}

function ledgerRows(ledgerPath: string): Record<string, unknown>[] {
  return fs.readFileSync(ledgerPath, 'utf8')
    .split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, unknown>);
}

function reportOf(evidenceRoot: string, fixtureId: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(
    path.join(evidenceRoot, `${fixtureId}-report.json`), 'utf8',
  )) as Record<string, unknown>;
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    fs.rmSync(root, { recursive: true, force: true });
    untrackTempDir(root);
  }
});

describe('owned workspace fixture', () => {
  it('archives both raw workspaces with hashes before deleting the source', async () => {
    const { fixture, caseRoot, evidenceRoot, wsA, wsB } = land('case-ok');
    const originalA = sha256File(path.join(wsA, 'logs/daemon.log'));
    const childA = fixture.captureChild({
      label: 'daemon-a', pid: 6101, processRef: 'ref-a', argv: ['node', 'daemon'], cwd: wsA,
    });
    fixture.captureChild({
      label: 'daemon-b', pid: 6102, processRef: 'ref-b', argv: ['node', 'daemon'], cwd: wsB,
    });
    const observe = vi.fn(() => 'gone' as const);

    const close = await fixture.close({ stop: async () => {}, observe, retention: () => {} });
    expect(close).toEqual({ kind: 'complete', evidenceRoot });
    expect(fs.existsSync(caseRoot)).toBe(false);

    const archiveDir = path.join(evidenceRoot, 'case-ok');
    const manifest = JSON.parse(fs.readFileSync(
      path.join(archiveDir, 'fixture-manifest.json'), 'utf8',
    )) as { files: { path: string; sha256: string; size: number }[] };
    const paths = manifest.files.map(entry => entry.path);
    expect(paths).toEqual(expect.arrayContaining([
      'sources/ws-a/logs/daemon.log',
      'sources/ws-b/logs/daemon.log',
      'files/process-actions.jsonl',
      'files/manifest.json',
    ]));
    expect(manifest.files.find(entry => entry.path === 'sources/ws-a/logs/daemon.log')?.sha256)
      .toBe(originalA);
    for (const entry of manifest.files) {
      expect(sha256File(path.join(archiveDir, entry.path))).toBe(entry.sha256);
    }

    const report = reportOf(evidenceRoot, 'case-ok');
    expect(report).toMatchObject({ archive: 'durable' });
    expect(report.removedSource).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.targets).toEqual([
      expect.objectContaining({ id: childA.id, outcome: 'gone' }),
      expect.objectContaining({ pid: 6102, outcome: 'gone' }),
    ]);
    const rows = ledgerRows(path.join(archiveDir, 'files/process-actions.jsonl'));
    expect(rows.map(row => row.action)).toEqual(expect.arrayContaining([
      'capture_child', 'stop', 'observe',
    ]));
    const delivery = fs.readFileSync(path.join(evidenceRoot, 'case-ok-delivery.jsonl'), 'utf8')
      .split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(delivery.map(row => row.action)).toEqual(['archive', 'retention', 'remove_source']);
    expect(delivery[2]).toMatchObject({ outcome: 'removed' });
  });

  it('retains the source and original error when the archive is blocked', async () => {
    const { fixture, caseRoot, evidenceRoot } = land('case-archive-fail');
    fixture.captureChild({
      label: 'daemon', pid: 6201, processRef: 'ref-a', argv: ['node'], cwd: caseRoot,
    });
    const archiveError = Object.assign(new Error('synthetic archive fsync failure'), { code: 'EIO' });

    const close = await fixture.close({
      stop: async () => {},
      observe: () => 'gone',
      archive: () => ({ kind: 'blocked', stage: 'sync', error: archiveError }),
      retention: () => {},
    });

    expect(close.kind).toBe('retained');
    if (close.kind !== 'retained') return;
    expect(close.errors).toContain(archiveError);
    expect(fs.existsSync(caseRoot)).toBe(true);
    expect(fs.existsSync(path.join(caseRoot, 'process-actions.jsonl'))).toBe(true);
    expect(reportOf(evidenceRoot, 'case-archive-fail')).toMatchObject({ archive: 'blocked' });
  });

  it('never kills by bare PID and locates an uncaptured target in the ledger', async () => {
    const { fixture, caseRoot } = land('case-no-ref');
    fixture.captureChild({
      label: 'unverified', pid: 6301, processRef: null, argv: ['node'], cwd: caseRoot,
    });
    const disposeOwned = vi.fn(async () => 'gone' as const);

    const close = await fixture.close({
      stop: async () => {},
      observe: () => 'unknown',
      disposeOwned,
      retention: () => {},
    });

    expect(close.kind).toBe('retained');
    if (close.kind !== 'retained') return;
    expect(disposeOwned).not.toHaveBeenCalled();
    expect(close.errors.some(error =>
      error instanceof Error && /pid-only disposal is refused/.test(error.message))).toBe(true);
    expect(fs.existsSync(caseRoot)).toBe(true);
    const rows = ledgerRows(path.join(caseRoot, 'process-actions.jsonl'));
    expect(rows.find(row => row.action === 'capture_child')).toMatchObject({ outcome: 'capture_failed' });
    expect(rows.some(row => row.action === 'dispose_refused')).toBe(true);
    expect(rows.some(row => typeof row.action === 'string' && /kill/.test(row.action))).toBe(false);
  });

  it('fails the case when an independent observer saw an unauthorized signal', async () => {
    const { fixture, caseRoot } = land('case-sentinel');
    fixture.captureChild({
      label: 'daemon', pid: 6401, processRef: 'ref-a', argv: ['node'], cwd: caseRoot,
    });

    const close = await fixture.close({
      stop: async () => {},
      observe: () => 'gone',
      sentinels: [{
        version: 1,
        recordedAt: new Date().toISOString(),
        runId: 'case-sentinel',
        sentinelId: 'sentinel-a',
        processRef: 'sentinel-ref-a',
        heartbeatSequence: 3,
        signals: [{ signal: 'SIGKILL', approved: false, source: 'unknown' }],
      }],
      retention: () => {},
    });

    expect(close.kind).toBe('retained');
    if (close.kind !== 'retained') return;
    expect(close.errors.some(error =>
      error instanceof Error && /unauthorized signals: SIGKILL/.test(error.message))).toBe(true);
    expect(fs.existsSync(caseRoot)).toBe(true);
  });

  it('retains the source when retention fails even though the archive is durable', async () => {
    const { fixture, caseRoot } = land('case-retention');
    fixture.captureChild({
      label: 'daemon', pid: 6501, processRef: 'ref-a', argv: ['node'], cwd: caseRoot,
    });

    const close = await fixture.close({
      stop: async () => {},
      observe: () => 'gone',
      retention: () => { throw new Error('retention boom'); },
    });

    expect(close.kind).toBe('retained');
    if (close.kind !== 'retained') return;
    expect(fs.existsSync(caseRoot)).toBe(true);
    expect(close.errors.some(error =>
      error instanceof Error && /retention boom/.test(error.message))).toBe(true);
  });

  it('retains failure evidence when deleting the source fails after archiving', async () => {
    const { fixture, caseRoot, evidenceRoot } = land('case-delete-fail');
    fixture.captureChild({
      label: 'daemon', pid: 6601, processRef: 'ref-a', argv: ['node'], cwd: caseRoot,
    });
    const deleteError = Object.assign(new Error('denied'), { code: 'EACCES' });

    const close = await fixture.close({
      stop: async () => {},
      observe: () => 'gone',
      retention: () => {},
      remove: () => { throw deleteError; },
    });

    expect(close.kind).toBe('retained');
    if (close.kind !== 'retained') return;
    expect(close.errors).toContain(deleteError);
    expect(fs.existsSync(caseRoot)).toBe(true);
    expect(fs.existsSync(path.join(evidenceRoot, 'case-delete-fail', 'fixture-manifest.json')))
      .toBe(true);
  });

  it('retains the parent delivery when only the final report write fails', async () => {
    const { fixture, caseRoot, evidenceRoot } = land('case-report-fail');
    fixture.captureChild({
      label: 'daemon', pid: 6701, processRef: 'ref-a', argv: ['node'], cwd: caseRoot,
    });
    const reportError = Object.assign(new Error('report write boom'), { code: 'EIO' });

    const close = await fixture.close({
      stop: async () => {},
      observe: () => 'gone',
      retention: () => {},
      writeReport: () => { throw reportError; },
    });

    expect(close.kind).toBe('retained');
    if (close.kind !== 'retained') return;
    expect(close.errors).toContain(reportError);
    // Archive is durable and was verified before the report failure; the
    // earlier evidence remains intact.
    expect(fs.existsSync(path.join(evidenceRoot, 'case-report-fail', 'fixture-manifest.json')))
      .toBe(true);
    expect(fs.existsSync(caseRoot)).toBe(false);
  });
});
