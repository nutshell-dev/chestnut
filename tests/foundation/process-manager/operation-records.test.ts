import fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  digestOperationRecord,
  getOperationFinalPath,
  getOperationRequestPath,
  getOperationStepPath,
  getOperationTargetPath,
  publishFinalRecord,
  publishRequestRecord,
  publishStepRecord,
  publishTargetRecord,
  readOperationRecord,
  readOperationRecovery,
  type OperationFinalRecord,
  type OperationRequestRecord,
  type OperationResourceIdentity,
  type OperationStepRecord,
  type OperationTargetRecord,
} from '../../../src/foundation/process-manager/operation-records.js';
import { createTrackedTempDirSync, untrackTempDir } from '../../utils/temp.js';

const CREATED_AT = '2026-11-29T00:00:00.000Z';
const REQUEST_ID = 'req-alpha';
const TARGET_A = 'target-alpha';
const TARGET_B = 'target-beta';
const ATTEMPT_ID = 'attempt-1';
const roots: string[] = [];

function workspace(): { fs: NodeFileSystem; root: string; opsDir: string } {
  const root = createTrackedTempDirSync('operation-records-');
  roots.push(root);
  return { fs: new NodeFileSystem({ baseDir: root }), root, opsDir: path.join(root, 'operations') };
}

function resource(root: string): OperationResourceIdentity {
  return { daemonDir: path.join(root, 'daemon'), incarnationId: 'incarnation-1' };
}

function requestRecord(root: string, overrides: Partial<OperationRequestRecord> = {}): OperationRequestRecord {
  return {
    version: 1,
    kind: 'request',
    requestId: REQUEST_ID,
    resource: resource(root),
    generationId: 'generation-1',
    actorRef: 'actor-cli',
    cause: 'requested_stop',
    previousIntentRevision: 2,
    targets: [TARGET_A, TARGET_B],
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function targetRecord(
  root: string,
  targetId: string,
  overrides: Partial<OperationTargetRecord> = {},
): OperationTargetRecord {
  return {
    version: 1,
    kind: 'target',
    requestId: REQUEST_ID,
    targetId,
    attemptId: ATTEMPT_ID,
    resource: resource(root),
    targetRef: `ref-${targetId}`,
    targetGenerationId: 'generation-1',
    ownership: { kind: 'owned', evidenceId: `ownership-${targetId}` },
    authorization: { decision: 'allowed', evidenceId: `authorization-${targetId}` },
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function stepRecord(
  root: string,
  seq: number,
  previousDigest: string | null,
  overrides: Partial<OperationStepRecord> = {},
): OperationStepRecord {
  return {
    version: 1,
    kind: 'step',
    requestId: REQUEST_ID,
    targetId: TARGET_A,
    attemptId: ATTEMPT_ID,
    seq,
    resource: resource(root),
    returnKind: 'progress',
    checkpoint: `{"phase":"prepared_term","seq":${seq}}`,
    evidence: { atMs: seq, facts: [{ operation: 'signal', outcome: 'sent' }] },
    l1Result: { visible: true, durability: 'durable' },
    previousDigest,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function finalRecord(
  root: string,
  outcome: 'complete' | 'blocked',
  summary: string,
): OperationFinalRecord {
  return {
    version: 1,
    kind: 'final',
    requestId: REQUEST_ID,
    resource: resource(root),
    outcome,
    summary,
    targets: [{ targetId: TARGET_A, outcome: 'gone', evidenceId: 'final-evidence-a' }],
    createdAt: CREATED_AT,
  };
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    fs.rmSync(root, { recursive: true, force: true });
    untrackTempDir(root);
  }
});

describe('PM operation record publication', () => {
  // @verifies ProcessManager-OPERATION-HISTORY
  it('publishes requests durably and rejects invalid or out-of-order facts before visibility', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    const request = requestRecord(root);
    expect(publishRequestRecord(fileSystem, opsDir, request)).toEqual({
      kind: 'durable',
      recordId: getOperationRequestPath(opsDir, REQUEST_ID),
    });
    expect(fs.existsSync(getOperationRequestPath(opsDir, REQUEST_ID))).toBe(true);

    const invalidTarget = {
      ...targetRecord(root, TARGET_A),
      targetRef: '',
    } as unknown as OperationTargetRecord;
    expect(publishTargetRecord(fileSystem, opsDir, invalidTarget)).toMatchObject({
      kind: 'blocked',
      stage: 'prepare',
      visible: false,
    });
    expect(fs.existsSync(getOperationTargetPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID))).toBe(false);

    const outOfOrder = stepRecord(root, 2, digestOperationRecord('missing previous record'));
    expect(publishStepRecord(fileSystem, opsDir, outOfOrder)).toMatchObject({
      kind: 'blocked',
      stage: 'prepare',
      visible: false,
    });
    expect(fs.existsSync(getOperationStepPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, 2))).toBe(false);
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('treats identical bytes as idempotent and different bytes as a typed conflict', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    const finalPath = getOperationFinalPath(opsDir, REQUEST_ID);
    const first = finalRecord(root, 'complete', 'all targets disposed');

    expect(publishFinalRecord(fileSystem, opsDir, first)).toEqual({ kind: 'durable', recordId: finalPath });
    const originalBytes = fileSystem.readSync(finalPath);
    expect(publishFinalRecord(fileSystem, opsDir, finalRecord(root, 'complete', 'all targets disposed')))
      .toEqual({ kind: 'existing_same', recordId: finalPath });
    expect(fileSystem.readSync(finalPath)).toBe(originalBytes);

    const conflicting = publishFinalRecord(fileSystem, opsDir, finalRecord(root, 'blocked', 'different summary'));
    expect(conflicting).toMatchObject({ kind: 'blocked', stage: 'publish', visible: true });
    expect(fileSystem.readSync(finalPath)).toBe(originalBytes);
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('reports a visible but non-durable publication when the directory sync fails', () => {
    class SyncFaultFs extends NodeFileSystem {
      override syncSync(_relativePath: string): void {
        throw Object.assign(new Error('synthetic directory fsync failure'), { code: 'EIO' });
      }
    }
    const { root, opsDir } = workspace();
    const faulty = new SyncFaultFs({ baseDir: root });
    const finalPath = getOperationFinalPath(opsDir, REQUEST_ID);

    const result = publishFinalRecord(faulty, opsDir, finalRecord(root, 'complete', 'visible before sync failure'));
    expect(result).toMatchObject({ kind: 'blocked', stage: 'sync', visible: true });
    expect(fs.existsSync(finalPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(finalPath, 'utf8'))).toMatchObject({
      kind: 'final',
      outcome: 'complete',
      summary: 'visible before sync failure',
    });
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('keeps per-target and per-step facts distinct when they share the same sink error', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    expect(publishRequestRecord(fileSystem, opsDir, requestRecord(root)).kind).toBe('durable');

    const sharedEvidenceId = 'sink-error-shared';
    expect(publishTargetRecord(fileSystem, opsDir, targetRecord(root, TARGET_A, {
      ownership: { kind: 'unknown', evidenceId: sharedEvidenceId },
    })).kind).toBe('durable');
    expect(publishTargetRecord(fileSystem, opsDir, targetRecord(root, TARGET_B, {
      ownership: { kind: 'unknown', evidenceId: sharedEvidenceId },
    })).kind).toBe('durable');
    expect(publishStepRecord(fileSystem, opsDir, stepRecord(root, 1, null, {
      checkpoint: '{"phase":"prepared_term"}',
      returnKind: 'progress',
    })).kind).toBe('durable');

    const blockedTargetB = {
      ...targetRecord(root, TARGET_B, { attemptId: 'attempt-2' }),
      authorization: { decision: 'maybe', evidenceId: 'bad-authorization' },
    } as unknown as OperationTargetRecord;
    expect(publishTargetRecord(fileSystem, opsDir, blockedTargetB)).toMatchObject({
      kind: 'blocked',
      stage: 'prepare',
      visible: false,
    });

    const recovery = readOperationRecovery(fileSystem, opsDir, REQUEST_ID);
    expect(recovery.kind).toBe('ok');
    if (recovery.kind !== 'ok') return;
    expect(recovery.targets).toHaveLength(2);
    const targetA = recovery.targets.find(target => target.targetId === TARGET_A);
    const targetB = recovery.targets.find(target => target.targetId === TARGET_B);
    expect(targetA?.attempts).toHaveLength(1);
    expect(targetB?.attempts).toHaveLength(1);
    expect(targetA?.attempts[0].target.ownership.evidenceId).toBe(sharedEvidenceId);
    expect(targetB?.attempts[0].target.ownership.evidenceId).toBe(sharedEvidenceId);
    expect(targetA?.attempts[0].steps).toHaveLength(1);
    expect(targetB?.attempts[0].steps).toHaveLength(0);
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('rebuilds a recovery summary with returned and unknown step facts plus the final fact', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    expect(publishRequestRecord(fileSystem, opsDir, requestRecord(root)).kind).toBe('durable');
    expect(publishTargetRecord(fileSystem, opsDir, targetRecord(root, TARGET_A)).kind).toBe('durable');

    const first = stepRecord(root, 1, null, {
      returnKind: 'progress',
      checkpoint: '{"phase":"prepared_term"}',
      l1Result: { visible: true, durability: 'durable' },
    });
    expect(publishStepRecord(fileSystem, opsDir, first).kind).toBe('durable');
    const firstPath = getOperationStepPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, 1);
    const firstDigest = digestOperationRecord(fileSystem.readSync(firstPath));

    const second = stepRecord(root, 2, firstDigest, {
      returnKind: 'blocked',
      checkpoint: '{"phase":"prepared_term","pending":"unknown"}',
      evidence: { reason: 'sender_died_before_return' },
      l1Result: { visible: true, durability: 'unknown' },
    });
    expect(publishStepRecord(fileSystem, opsDir, second).kind).toBe('durable');

    expect(publishFinalRecord(fileSystem, opsDir, finalRecord(root, 'blocked', 'one target unknown')).kind)
      .toBe('durable');

    const recovery = readOperationRecovery(fileSystem, opsDir, REQUEST_ID);
    expect(recovery.kind).toBe('ok');
    if (recovery.kind !== 'ok') return;
    const steps = recovery.targets.find(target => target.targetId === TARGET_A)?.attempts[0].steps ?? [];
    expect(steps.map(step => step.record.seq)).toEqual([1, 2]);
    expect(steps[0].record.l1Result).toEqual({ visible: true, durability: 'durable' });
    expect(steps[1].record.l1Result).toEqual({ visible: true, durability: 'unknown' });
    expect(steps[0].digest).toBe(firstDigest);
    expect(steps[1].record.previousDigest).toBe(firstDigest);
    expect(recovery.final?.summary).toBe('one target unknown');
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('surfaces malformed records instead of treating them as absent', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    expect(publishRequestRecord(fileSystem, opsDir, requestRecord(root)).kind).toBe('durable');
    const targetPath = getOperationTargetPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, '{broken', 'utf8');

    const recovery = readOperationRecovery(fileSystem, opsDir, REQUEST_ID);
    expect(recovery.kind).toBe('malformed');
    if (recovery.kind !== 'malformed') return;
    expect(recovery.record).toBe(targetPath);
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('rejects a target or step bound to another resource incarnation', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    expect(publishRequestRecord(fileSystem, opsDir, requestRecord(root)).kind).toBe('durable');
    const otherResource: OperationResourceIdentity = {
      daemonDir: resource(root).daemonDir,
      incarnationId: 'incarnation-other',
    };
    const targetPath = getOperationTargetPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID);
    expect(publishTargetRecord(fileSystem, opsDir,
      targetRecord(root, TARGET_A, { resource: otherResource })).kind).toBe('durable');
    const targetRecovery = readOperationRecovery(fileSystem, opsDir, REQUEST_ID);
    expect(targetRecovery).toMatchObject({ kind: 'malformed', record: targetPath });

    const second = workspace();
    expect(publishRequestRecord(second.fs, second.opsDir, requestRecord(second.root)).kind).toBe('durable');
    expect(publishTargetRecord(second.fs, second.opsDir, targetRecord(second.root, TARGET_A)).kind)
      .toBe('durable');
    const stepPath = getOperationStepPath(second.opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, 1);
    expect(publishStepRecord(second.fs, second.opsDir,
      stepRecord(second.root, 1, null, { resource: otherResource })).kind).toBe('durable');
    const stepRecovery = readOperationRecovery(second.fs, second.opsDir, REQUEST_ID);
    expect(stepRecovery).toMatchObject({ kind: 'malformed', record: stepPath });
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('blocks a step sequence gap during recovery and keeps the surviving records', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    expect(publishRequestRecord(fileSystem, opsDir, requestRecord(root)).kind).toBe('durable');
    expect(publishTargetRecord(fileSystem, opsDir, targetRecord(root, TARGET_A)).kind).toBe('durable');
    const publish = (seq: number, previousDigest: string | null): string => {
      expect(publishStepRecord(fileSystem, opsDir, stepRecord(root, seq, previousDigest)).kind)
        .toBe('durable');
      return digestOperationRecord(fileSystem.readSync(
        getOperationStepPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, seq),
      ));
    };
    const firstDigest = publish(1, null);
    const secondDigest = publish(2, firstDigest);
    publish(3, secondDigest);
    const secondPath = getOperationStepPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, 2);
    const thirdPath = getOperationStepPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, 3);
    fs.unlinkSync(secondPath);
    const firstBytes = fileSystem.readSync(
      getOperationStepPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, 1),
    );
    const thirdBytes = fileSystem.readSync(thirdPath);

    const recovery = readOperationRecovery(fileSystem, opsDir, REQUEST_ID);
    expect(recovery).toMatchObject({ kind: 'malformed', record: thirdPath });
    expect(fileSystem.readSync(
      getOperationStepPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, 1),
    )).toBe(firstBytes);
    expect(fileSystem.readSync(thirdPath)).toBe(thirdBytes);
    expect(readOperationRecord(fileSystem, thirdPath).kind).toBe('ok');
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('classifies an unexpected step directory entry as malformed', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    expect(publishRequestRecord(fileSystem, opsDir, requestRecord(root)).kind).toBe('durable');
    expect(publishTargetRecord(fileSystem, opsDir, targetRecord(root, TARGET_A)).kind).toBe('durable');
    expect(publishStepRecord(fileSystem, opsDir, stepRecord(root, 1, null)).kind).toBe('durable');
    const stepsDir = path.dirname(getOperationStepPath(opsDir, REQUEST_ID, TARGET_A, ATTEMPT_ID, 1));
    const strayPath = path.join(stepsDir, 'notes.txt');
    fs.writeFileSync(strayPath, 'stray', 'utf8');

    const recovery = readOperationRecovery(fileSystem, opsDir, REQUEST_ID);
    expect(recovery).toMatchObject({ kind: 'malformed', record: strayPath });
    expect(fileSystem.readSync(strayPath)).toBe('stray');
  });

  // @verifies ProcessManager-OPERATION-HISTORY
  it('rejects an unsupported record version without overwriting it', () => {
    const { fs: fileSystem, root, opsDir } = workspace();
    const requestPath = getOperationRequestPath(opsDir, REQUEST_ID);
    fs.mkdirSync(path.dirname(requestPath), { recursive: true });
    const future = JSON.stringify({ ...requestRecord(root), version: 2 }, null, 2);
    fs.writeFileSync(requestPath, future, 'utf8');

    const recovery = readOperationRecovery(fileSystem, opsDir, REQUEST_ID);
    expect(recovery).toMatchObject({ kind: 'malformed', record: requestPath });
    if (recovery.kind !== 'malformed') return;
    expect(String(recovery.cause)).toContain('version');
    expect(fileSystem.readSync(requestPath)).toBe(future);
  });
});
