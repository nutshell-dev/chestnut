import fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  checkOperationAuthority,
  claimOperation,
  completeOperation,
  takeoverOperation,
  type GoneEvidence,
} from '../../../src/foundation/process-manager/operation-authority.js';
import {
  digestOperationRecord,
  getOperationClaimPath,
  getOperationCompletionPath,
  readOperationRecord,
} from '../../../src/foundation/process-manager/operation-records.js';
import { createTrackedTempDirSync, untrackTempDir } from '../../utils/temp.js';

const REQUEST_ID = 'req-alpha';
const ACTOR_A = 'actor-a';
const ACTOR_B = 'actor-b';
const ACTOR_C = 'actor-c';
const roots: string[] = [];

function workspace(): { fs: NodeFileSystem; opsDir: string } {
  const root = createTrackedTempDirSync('operation-authority-');
  roots.push(root);
  return { fs: new NodeFileSystem({ baseDir: root }), opsDir: path.join(root, 'operations') };
}

function claim(
  fileSystem: NodeFileSystem,
  opsDir: string,
  actorRef: string,
  sequence: number,
  previousCompletionDigest: string | null = null,
) {
  return claimOperation(fileSystem, opsDir, {
    requestId: REQUEST_ID,
    sequence,
    actorRef,
    previousCompletionDigest,
  });
}

function gone(actorRef: string, evidenceId: string): GoneEvidence {
  return { kind: 'gone', actorRef, evidenceId };
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    fs.rmSync(root, { recursive: true, force: true });
    untrackTempDir(root);
  }
});

describe('PM lifecycle operation authority', () => {
  it('never overwrites a claim held by another actor for the same sequence', () => {
    const { fs: fileSystem, opsDir } = workspace();
    const first = claim(fileSystem, opsDir, ACTOR_A, 1);
    expect(first.kind).toBe('claimed');
    if (first.kind !== 'claimed') return;
    const claimPath = getOperationClaimPath(opsDir, 1);
    const originalBytes = fileSystem.readSync(claimPath);

    expect(claim(fileSystem, opsDir, ACTOR_B, 1)).toEqual({
      kind: 'lost',
      evidenceId: `claim:${claimPath}`,
    });
    expect(fileSystem.readSync(claimPath)).toBe(originalBytes);
    expect(claim(fileSystem, opsDir, ACTOR_A, 1).kind).toBe('claimed');
    expect(checkOperationAuthority(fileSystem, opsDir, {
      authority: first.authority,
      actorRef: ACTOR_A,
    })).toMatchObject({ kind: 'held' });
    expect(checkOperationAuthority(fileSystem, opsDir, {
      authority: first.authority,
      actorRef: ACTOR_B,
    })).toMatchObject({ kind: 'foreign' });
  });

  it('unlocks the next sequence only after the previous completion is durable and cited', () => {
    const { fs: fileSystem, opsDir } = workspace();
    const first = claim(fileSystem, opsDir, ACTOR_A, 1);
    expect(first.kind).toBe('claimed');
    if (first.kind !== 'claimed') return;

    expect(claim(fileSystem, opsDir, ACTOR_B, 2)).toMatchObject({ kind: 'blocked', stage: 'prepare' });
    expect(claim(fileSystem, opsDir, ACTOR_B, 2, digestOperationRecord('not-yet-completed')))
      .toMatchObject({ kind: 'blocked', stage: 'prepare' });

    expect(completeOperation(fileSystem, opsDir, {
      authority: first.authority,
      actorRef: ACTOR_A,
      evidenceId: 'step-1-durable',
    })).toEqual({
      kind: 'completed',
      evidenceId: `completion:${getOperationCompletionPath(opsDir, 1)}`,
    });
    const completionDigest = digestOperationRecord(
      fileSystem.readSync(getOperationCompletionPath(opsDir, 1)),
    );

    expect(claim(fileSystem, opsDir, ACTOR_B, 2, completionDigest).kind).toBe('claimed');
    expect(claim(fileSystem, opsDir, ACTOR_C, 3)).toMatchObject({ kind: 'blocked', stage: 'prepare' });
  });

  it('moves authority to a new epoch only on gone evidence and rejects the stale holder', () => {
    const { fs: fileSystem, opsDir } = workspace();
    const first = claim(fileSystem, opsDir, ACTOR_A, 1);
    expect(first.kind).toBe('claimed');
    if (first.kind !== 'claimed') return;

    const takeover = takeoverOperation(fileSystem, opsDir, {
      requestId: REQUEST_ID,
      sequence: 1,
      actorRef: ACTOR_B,
      previousActor: gone(ACTOR_A, 'gone-evidence-a'),
    });
    expect(takeover.kind).toBe('taken_over');
    if (takeover.kind !== 'taken_over') return;
    expect(takeover.authority.epoch).toBe(1);

    expect(checkOperationAuthority(fileSystem, opsDir, {
      authority: first.authority,
      actorRef: ACTOR_A,
    }).kind).toBe('foreign');
    expect(completeOperation(fileSystem, opsDir, {
      authority: first.authority,
      actorRef: ACTOR_A,
      evidenceId: 'stale-completion',
    }).kind).toBe('lost');
    expect(checkOperationAuthority(fileSystem, opsDir, {
      authority: takeover.authority,
      actorRef: ACTOR_B,
    }).kind).toBe('held');
    expect(completeOperation(fileSystem, opsDir, {
      authority: takeover.authority,
      actorRef: ACTOR_B,
      evidenceId: 'recovered-completion',
    }).kind).toBe('completed');
  });

  it('admits only a single winner per recovery epoch', () => {
    const { fs: fileSystem, opsDir } = workspace();
    expect(claim(fileSystem, opsDir, ACTOR_A, 1).kind).toBe('claimed');

    const first = takeoverOperation(fileSystem, opsDir, {
      requestId: REQUEST_ID,
      sequence: 1,
      actorRef: ACTOR_B,
      previousActor: gone(ACTOR_A, 'gone-a'),
    });
    expect(first.kind).toBe('taken_over');

    expect(takeoverOperation(fileSystem, opsDir, {
      requestId: REQUEST_ID,
      sequence: 1,
      actorRef: ACTOR_C,
      previousActor: gone(ACTOR_A, 'gone-a'),
    })).toMatchObject({ kind: 'blocked', stage: 'prepare' });

    const second = takeoverOperation(fileSystem, opsDir, {
      requestId: REQUEST_ID,
      sequence: 1,
      actorRef: ACTOR_C,
      previousActor: gone(ACTOR_B, 'gone-b'),
    });
    expect(second).toMatchObject({ kind: 'taken_over' });
    if (first.kind !== 'taken_over' || second.kind !== 'taken_over') return;
    expect(second.authority.epoch).toBe(2);
    expect(checkOperationAuthority(fileSystem, opsDir, {
      authority: first.authority,
      actorRef: ACTOR_B,
    }).kind).toBe('foreign');
    expect(checkOperationAuthority(fileSystem, opsDir, {
      authority: second.authority,
      actorRef: ACTOR_C,
    }).kind).toBe('held');
  });

  it('cannot express a takeover from alive or unknown observations', () => {
    const { fs: fileSystem, opsDir } = workspace();
    expect(claim(fileSystem, opsDir, ACTOR_A, 1).kind).toBe('claimed');

    // @ts-expect-error alive is not gone evidence and cannot authorize a takeover
    const alive: GoneEvidence = { kind: 'alive', actorRef: ACTOR_A, evidenceId: 'alive-a' };
    expect(takeoverOperation(fileSystem, opsDir, {
      requestId: REQUEST_ID,
      sequence: 1,
      actorRef: ACTOR_B,
      previousActor: alive,
    })).toMatchObject({ kind: 'blocked', stage: 'prepare' });

    expect(takeoverOperation(fileSystem, opsDir, {
      requestId: REQUEST_ID,
      sequence: 1,
      actorRef: ACTOR_B,
      previousActor: gone(ACTOR_C, 'gone-other'),
    })).toMatchObject({ kind: 'blocked', stage: 'prepare' });
  });

  it('keeps unknown claim state explicit instead of guessing a fresh authority', () => {
    const { fs: fileSystem, opsDir } = workspace();
    const claimPath = getOperationClaimPath(opsDir, 1);
    fs.mkdirSync(path.dirname(claimPath), { recursive: true });
    fs.writeFileSync(claimPath, '{broken', 'utf8');

    expect(claim(fileSystem, opsDir, ACTOR_A, 1)).toMatchObject({
      kind: 'blocked',
      stage: 'prepare',
    });
    expect(takeoverOperation(fileSystem, opsDir, {
      requestId: REQUEST_ID,
      sequence: 1,
      actorRef: ACTOR_B,
      previousActor: gone(ACTOR_A, 'gone-a'),
    })).toMatchObject({ kind: 'blocked', stage: 'prepare' });
    expect(readOperationRecord(fileSystem, claimPath).kind).toBe('malformed');
    expect(fs.readFileSync(claimPath, 'utf8')).toBe('{broken');
  });
});
