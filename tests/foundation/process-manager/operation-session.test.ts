import fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeDaemonDir, type DaemonDir } from '../../../src/foundation/process-manager/index.js';
import {
  acquireOperationSession,
  completeOperationSession,
  verifyOperationSession,
} from '../../../src/foundation/process-manager/operation-session.js';
import {
  getOperationClaimPath,
  getOperationCompletionPath,
  publishClaimRecord,
  readOperationRecord,
  type OperationClaimRecord,
} from '../../../src/foundation/process-manager/operation-records.js';
import { getOperationsDir, getResourceStatePath } from '../../../src/foundation/process-manager/paths.js';
import * as pmBarrel from '../../../src/foundation/process-manager/index.js';
import { createTrackedTempDirSync, untrackTempDir } from '../../utils/temp.js';

const ACTOR_A = 'process-ref-actor-a';
const ACTOR_B = 'process-ref-actor-b';
const ACTOR_C = 'process-ref-actor-c';
const CREATED_AT = '2026-11-29T00:00:00.000Z';
const roots: string[] = [];

interface Workspace {
  readonly root: string;
  readonly fs: NodeFileSystem;
  readonly daemonDir: DaemonDir;
}

function workspace(label: string): Workspace {
  const root = createTrackedTempDirSync(`operation-session-${label}-`);
  roots.push(root);
  const daemonDirPath = path.join(root, 'daemon');
  fs.mkdirSync(daemonDirPath, { recursive: true });
  return { root, fs: new NodeFileSystem({ baseDir: root }), daemonDir: makeDaemonDir(daemonDirPath) };
}

function acquire(
  workspace: Workspace,
  requestId: string,
  actorRef: string,
  extras: {
    takeover?: { kind: 'gone'; actorRef: string; evidenceId: string };
    legacyWritersGone?: { kind: 'gone'; evidenceId: string };
    fs?: NodeFileSystem;
  } = {},
) {
  return acquireOperationSession(extras.fs ?? workspace.fs, workspace.daemonDir, {
    requestId,
    actorRef,
    sourceEvidence: { suite: 'operation-session' },
    ...(extras.takeover !== undefined ? { takeover: extras.takeover } : {}),
    ...(extras.legacyWritersGone !== undefined
      ? { legacyWritersGone: extras.legacyWritersGone }
      : {}),
  });
}

function heldOrThrow(
  result: ReturnType<typeof acquire>,
): Extract<ReturnType<typeof acquire>, { kind: 'held' }> {
  expect(result.kind).toBe('held');
  if (result.kind !== 'held') throw new Error('expected a held session');
  return result;
}

function resourceIncarnation(workspace: Workspace): string {
  const parsed = JSON.parse(workspace.fs.readSync(getResourceStatePath(workspace.daemonDir)));
  return parsed.incarnationId;
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    fs.rmSync(root, { recursive: true, force: true });
    untrackTempDir(root);
  }
});

describe('phase 2280 E03: recoverable PM operation session', () => {
  // @verifies ProcessManager-RESOURCE-IDENTITY
  it('binds one stable incarnation and admits sequential requests with continuous sequences', () => {
    const first = workspace('sequential');
    const requestOne = heldOrThrow(acquire(first, 'req-1', ACTOR_A));
    expect(requestOne.recovered).toBe(false);
    expect(requestOne.authority.seq).toBe(1);
    expect(requestOne.authority.epoch).toBe(0);
    expect(requestOne.authority.resourceId).toBe(resourceIncarnation(first));

    expect(verifyOperationSession(first.fs, first.daemonDir, requestOne.authority, {
      actorRef: ACTOR_A,
    })).toMatchObject({ kind: 'held' });
    expect(completeOperationSession(first.fs, first.daemonDir, requestOne.authority, {
      actorRef: ACTOR_A,
      evidenceId: 'step-1-durable',
    })).toMatchObject({ kind: 'completed' });

    const requestTwo = heldOrThrow(acquire(first, 'req-2', ACTOR_B));
    expect(requestTwo.recovered).toBe(false);
    expect(requestTwo.authority.seq).toBe(2);
    expect(requestTwo.authority.resourceId).toBe(requestOne.authority.resourceId);
    expect(completeOperationSession(first.fs, first.daemonDir, requestTwo.authority, {
      actorRef: ACTOR_B,
      evidenceId: 'step-2-durable',
    })).toMatchObject({ kind: 'completed' });

    const second = workspace('other-resource');
    const other = heldOrThrow(acquire(second, 'req-1', ACTOR_C));
    expect(other.authority.seq).toBe(1);
    expect(other.authority.resourceId).not.toBe(requestOne.authority.resourceId);
  });

  // @verifies ProcessManager-SESSION-RECOVERY
  it('resumes the unfinished request and keeps a different request locked', () => {
    const ws = workspace('resume');
    const first = heldOrThrow(acquire(ws, 'req-1', ACTOR_A));

    const resumed = heldOrThrow(acquire(ws, 'req-1', ACTOR_A));
    expect(resumed.recovered).toBe(true);
    expect(resumed.authority.seq).toBe(first.authority.seq);
    expect(resumed.authority.epoch).toBe(first.authority.epoch);

    const blocked = acquire(ws, 'req-2', ACTOR_B);
    expect(blocked).toMatchObject({ kind: 'blocked' });
    if (blocked.kind === 'blocked') {
      expect(blocked.evidence.stage).toBe('records');
      expect(blocked.evidence.evidenceId).toContain('operation-unfinished:1:req-1');
    }

    expect(completeOperationSession(ws.fs, ws.daemonDir, first.authority, {
      actorRef: ACTOR_A,
      evidenceId: 'req-1-complete',
    })).toMatchObject({ kind: 'completed' });
    expect(heldOrThrow(acquire(ws, 'req-2', ACTOR_B)).authority.seq).toBe(2);
  });

  // @verifies ProcessManager-SESSION-RECOVERY
  it('keeps the next request locked when the completion cannot be published', () => {
    const ws = workspace('completion-link');
    const first = heldOrThrow(acquire(ws, 'req-1', ACTOR_A));

    class CompletionLinkFaultFs extends NodeFileSystem {
      override linkExclusiveSync(from: string, to: string): void {
        if (String(to).includes(`${path.sep}completions${path.sep}`)) {
          throw Object.assign(new Error('synthetic completion link failure'), { code: 'EIO' });
        }
        super.linkExclusiveSync(from, to);
      }
    }
    const failed = completeOperationSession(
      new CompletionLinkFaultFs({ baseDir: ws.root }),
      ws.daemonDir,
      first.authority,
      { actorRef: ACTOR_A, evidenceId: 'req-1-complete' },
    );
    expect(failed).toMatchObject({ kind: 'blocked' });
    if (failed.kind !== 'blocked') return;
    expect(failed.evidence.stage).toBe('completion');
    expect(failed.evidence.evidenceId).toContain('completion-blocked:publish');
    expect(String(failed.evidence.cause)).toContain('synthetic completion link failure');
    expect(ws.fs.existsSync(getOperationCompletionPath(getOperationsDir(ws.daemonDir), 1))).toBe(false);

    const stillLocked = acquire(ws, 'req-2', ACTOR_B);
    expect(stillLocked).toMatchObject({ kind: 'blocked' });
    if (stillLocked.kind === 'blocked') {
      expect(stillLocked.evidence.evidenceId).toContain('operation-unfinished:1:req-1');
    }

    const resumed = heldOrThrow(acquire(ws, 'req-1', ACTOR_A));
    expect(resumed.recovered).toBe(true);
    expect(completeOperationSession(ws.fs, ws.daemonDir, resumed.authority, {
      actorRef: ACTOR_A,
      evidenceId: 'req-1-complete',
    })).toMatchObject({ kind: 'completed' });
    expect(heldOrThrow(acquire(ws, 'req-2', ACTOR_B)).authority.seq).toBe(2);
  });

  // @verifies ProcessManager-SESSION-RECOVERY
  it('blocks a visible completion whose durability is unknown until a later sync confirms it', () => {
    const ws = workspace('completion-sync');
    const first = heldOrThrow(acquire(ws, 'req-1', ACTOR_A));
    const completionPath = getOperationCompletionPath(getOperationsDir(ws.daemonDir), 1);

    class CompletionSyncFaultFs extends NodeFileSystem {
      override syncSync(target: string): void {
        if (String(target).includes(`${path.sep}completions`)) {
          throw Object.assign(new Error('synthetic completion fsync failure'), { code: 'EIO' });
        }
        super.syncSync(target);
      }
    }
    const failed = completeOperationSession(
      new CompletionSyncFaultFs({ baseDir: ws.root }),
      ws.daemonDir,
      first.authority,
      { actorRef: ACTOR_A, evidenceId: 'req-1-complete' },
    );
    expect(failed).toMatchObject({ kind: 'blocked' });
    if (failed.kind !== 'blocked') return;
    expect(failed.evidence.evidenceId).toContain('completion-blocked:sync');
    expect(String(failed.evidence.cause)).toContain('synthetic completion fsync failure');
    expect(ws.fs.existsSync(completionPath)).toBe(true);
    const visibleBytes = ws.fs.readSync(completionPath);

    const unconfirmed = acquire(ws, 'req-2', ACTOR_B, {
      fs: new CompletionSyncFaultFs({ baseDir: ws.root }),
    });
    expect(unconfirmed).toMatchObject({ kind: 'blocked' });
    if (unconfirmed.kind === 'blocked') {
      expect(unconfirmed.evidence.stage).toBe('records');
      expect(unconfirmed.evidence.evidenceId).toContain('completion-not-durable');
    }

    expect(heldOrThrow(acquire(ws, 'req-2', ACTOR_B)).authority.seq).toBe(2);
    expect(ws.fs.readSync(completionPath)).toBe(visibleBytes);
  });

  // @verifies ProcessManager-OPERATION-CLAIM
  it('does not take over a live or unknown holder and preserves the original claim', () => {
    const ws = workspace('no-takeover');
    const first = heldOrThrow(acquire(ws, 'req-1', ACTOR_A));
    const claimPath = getOperationClaimPath(getOperationsDir(ws.daemonDir), 1);
    const originalClaim = ws.fs.readSync(claimPath);

    const foreign = acquire(ws, 'req-1', ACTOR_B);
    expect(foreign).toMatchObject({ kind: 'blocked' });
    if (foreign.kind === 'blocked') expect(foreign.evidence.stage).toBe('authority');

    const wrongHolder = acquire(ws, 'req-1', ACTOR_B, {
      takeover: { kind: 'gone', actorRef: ACTOR_C, evidenceId: 'gone-c' },
    });
    expect(wrongHolder).toMatchObject({ kind: 'blocked' });
    if (wrongHolder.kind === 'blocked') {
      expect(wrongHolder.evidence.evidenceId).toContain('takeover-holder-mismatch');
    }
    expect(ws.fs.readSync(claimPath)).toBe(originalClaim);
    expect(verifyOperationSession(ws.fs, ws.daemonDir, first.authority, {
      actorRef: ACTOR_A,
    })).toMatchObject({ kind: 'held' });
  });

  // @verifies ProcessManager-OPERATION-CLAIM
  it('takes over only with gone evidence and rejects the stale holder afterwards', () => {
    const ws = workspace('takeover');
    const first = heldOrThrow(acquire(ws, 'req-1', ACTOR_A));

    const taken = heldOrThrow(acquire(ws, 'req-1', ACTOR_B, {
      takeover: { kind: 'gone', actorRef: ACTOR_A, evidenceId: 'gone-actor-a' },
    }));
    expect(taken.recovered).toBe(true);
    expect(taken.authority.seq).toBe(1);
    expect(taken.authority.epoch).toBe(1);

    expect(verifyOperationSession(ws.fs, ws.daemonDir, first.authority, {
      actorRef: ACTOR_A,
    })).toMatchObject({ kind: 'blocked' });
    expect(completeOperationSession(ws.fs, ws.daemonDir, first.authority, {
      actorRef: ACTOR_A,
      evidenceId: 'stale-completion',
    })).toMatchObject({ kind: 'blocked' });

    expect(completeOperationSession(ws.fs, ws.daemonDir, taken.authority, {
      actorRef: ACTOR_B,
      evidenceId: 'recovered-completion',
    })).toMatchObject({ kind: 'completed' });
    expect(heldOrThrow(acquire(ws, 'req-2', ACTOR_C)).authority.seq).toBe(2);
  });

  // @verifies ProcessManager-RESOURCE-IDENTITY
  it('blocks a copied resource root before reusing its records', () => {
    const ws = workspace('copied');
    const first = heldOrThrow(acquire(ws, 'req-1', ACTOR_A));
    expect(completeOperationSession(ws.fs, ws.daemonDir, first.authority, {
      actorRef: ACTOR_A,
      evidenceId: 'copy-source-complete',
    })).toMatchObject({ kind: 'completed' });

    const copyPath = path.join(ws.root, 'copied-daemon');
    fs.cpSync(path.join(ws.root, 'daemon'), copyPath, { recursive: true });
    const copiedDir = makeDaemonDir(copyPath);
    const resourceBytes = fs.readFileSync(getResourceStatePath(copiedDir), 'utf8');

    const blocked = acquireOperationSession(ws.fs, copiedDir, {
      requestId: 'req-copy',
      actorRef: ACTOR_B,
      sourceEvidence: { suite: 'operation-session' },
    });
    expect(blocked).toMatchObject({ kind: 'blocked' });
    if (blocked.kind === 'blocked') {
      expect(blocked.evidence.stage).toBe('resource');
      expect(blocked.evidence.evidenceId).toContain('resource-path-mismatch');
    }
    expect(fs.readFileSync(getResourceStatePath(copiedDir), 'utf8')).toBe(resourceBytes);
  });

  // @verifies ProcessManager-RESOURCE-IDENTITY
  it('requires gone evidence before initializing over legacy process facts', () => {
    const ws = workspace('legacy');
    const statusDir = path.join(ws.daemonDir, 'status', 'process');
    fs.mkdirSync(statusDir, { recursive: true });
    const legacyPath = path.join(statusDir, 'run-intent.json');
    fs.writeFileSync(legacyPath, '{"legacy":true}', 'utf8');

    const blocked = acquire(ws, 'req-1', ACTOR_A);
    expect(blocked).toMatchObject({ kind: 'blocked' });
    if (blocked.kind === 'blocked') {
      expect(blocked.evidence.stage).toBe('resource');
      expect(blocked.evidence.evidenceId).toContain('legacy-writers-unproven');
    }
    expect(ws.fs.existsSync(getResourceStatePath(ws.daemonDir))).toBe(false);
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe('{"legacy":true}');

    const initialized = heldOrThrow(acquire(ws, 'req-1', ACTOR_A, {
      legacyWritersGone: { kind: 'gone', evidenceId: 'legacy-writers-gone' },
    }));
    expect(initialized.recovered).toBe(false);
    const resource = JSON.parse(ws.fs.readSync(getResourceStatePath(ws.daemonDir)));
    expect(resource.sourceEvidence).toMatchObject({
      legacyWritersGone: { kind: 'gone', evidenceId: 'legacy-writers-gone' },
    });
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe('{"legacy":true}');
  });

  // @verifies ProcessManager-RESOURCE-IDENTITY
  it('blocks an unsupported resource schema without overwriting the file', () => {
    const ws = workspace('schema');
    const resourcePath = getResourceStatePath(ws.daemonDir);
    fs.mkdirSync(path.dirname(resourcePath), { recursive: true });
    const unknown = JSON.stringify({
      version: 3,
      incarnationId: 'future-incarnation',
      canonicalDaemonDir: fs.realpathSync(ws.daemonDir),
      createdAt: CREATED_AT,
      sourceEvidence: null,
    }, null, 2);
    fs.writeFileSync(resourcePath, unknown, 'utf8');

    const blocked = acquire(ws, 'req-1', ACTOR_A);
    expect(blocked).toMatchObject({ kind: 'blocked' });
    if (blocked.kind === 'blocked') {
      expect(blocked.evidence.stage).toBe('resource');
      expect(blocked.evidence.evidenceId).toContain('resource-schema');
    }
    expect(ws.fs.readSync(resourcePath)).toBe(unknown);
  });

  // @verifies ProcessManager-SESSION-RECOVERY
  it('blocks a claim sequence gap without overwriting the visible claims', () => {
    const ws = workspace('claim-gap');
    const opsDir = getOperationsDir(ws.daemonDir);
    const claim = (sequence: number, previousCompletionDigest: string | null): OperationClaimRecord => ({
      version: 1,
      kind: 'claim',
      requestId: `legacy-request-${sequence}`,
      sequence,
      epoch: 0,
      actorRef: ACTOR_A,
      previousCompletionDigest,
      createdAt: CREATED_AT,
    });
    expect(publishClaimRecord(ws.fs, opsDir, claim(1, null)).kind).toBe('durable');
    expect(publishClaimRecord(ws.fs, opsDir, claim(3, 'sha256:deadbeef')).kind).toBe('durable');
    const firstBytes = ws.fs.readSync(getOperationClaimPath(opsDir, 1));
    const thirdBytes = ws.fs.readSync(getOperationClaimPath(opsDir, 3));

    const blocked = acquire(ws, 'req-new', ACTOR_B, {
      legacyWritersGone: { kind: 'gone', evidenceId: 'legacy-writers-gone' },
    });
    expect(blocked).toMatchObject({ kind: 'blocked' });
    if (blocked.kind === 'blocked') {
      expect(blocked.evidence.stage).toBe('records');
      expect(blocked.evidence.evidenceId).toContain('sequence-gap');
    }
    expect(ws.fs.readSync(getOperationClaimPath(opsDir, 1))).toBe(firstBytes);
    expect(ws.fs.readSync(getOperationClaimPath(opsDir, 3))).toBe(thirdBytes);
    expect(readOperationRecord(ws.fs, getOperationClaimPath(opsDir, 3)).kind).toBe('ok');
  });

  // @verifies ProcessManager-PORT-BOUNDARY
  it('keeps private session types out of the PM barrel', () => {
    expect('acquireOperationSession' in pmBarrel).toBe(false);
    expect('verifyOperationSession' in pmBarrel).toBe(false);
    expect('completeOperationSession' in pmBarrel).toBe(false);
    expect('mintHeldOperation' in pmBarrel).toBe(false);
    expect('ensureResourceState' in pmBarrel).toBe(false);
    expect('confirmOperationRecordDurable' in pmBarrel).toBe(false);
  });
});
