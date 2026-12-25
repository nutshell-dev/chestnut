import fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeProcessRefCaptureForTest } from '../helpers/process-ref-inspector.js';
import type { ProcessEvidence } from '../../src/foundation/process-exec/index.js';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/process-evidence.js';
import type {
  TerminationCheckpoint,
  TerminationStep,
} from '../../src/foundation/process-exec/index.js';
import {
  digestWatchdogRecord,
  getWatchdogFinalPath,
  getWatchdogRequestPath,
  getWatchdogStepPath,
  getWatchdogTargetPath,
  publishWatchdogRecord,
  readWatchdogRecord,
  readWatchdogSteps,
  type WatchdogDispositionFinalRecord,
  type WatchdogDispositionRequestRecord,
} from '../../src/watchdog/disposition-records.js';
import { driveWatchdogDisposition } from '../../src/watchdog/disposition.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { WAIT_FOR_DEFAULT_POLL_MS } from '../helpers/test-timeouts.js';

const TIMING = { graceMs: 10, confirmMs: 10, pollIntervalMs: 1 };
const WORKSPACE_ROOT = '/workspace/root';
const GENERATION_ID = 'watchdog-gen-1';
const ACTOR_REF = 'watchdog-owner-ref';
const REQUEST_ID = 'watchdog-request-1';
const TARGET_ID = 'watchdog-target-1';
const ATTEMPT_ID = 'attempt-1';
const PID = 7301;

let tempDir: string | undefined;

function evidence(tag: string): ProcessEvidence {
  return encodeProcessEvidence(Date.now(), [{ operation: 'test', outcome: tag }]);
}

function probeDeps(kind: 'alive' | 'gone') {
  return {
    inspectProcessRef: vi.fn(() => kind === 'alive'
      ? { kind: 'alive' as const, evidence: evidence('probe-alive') }
      : { kind: 'gone' as const, reason: 'absent' as const, evidence: evidence('probe-gone') }),
  };
}

function requestRecord(): WatchdogDispositionRequestRecord {
  return {
    version: 1,
    kind: 'request',
    requestId: REQUEST_ID,
    workspaceRoot: WORKSPACE_ROOT,
    watchdogGenerationId: GENERATION_ID,
    actorRef: ACTOR_REF,
    cause: 'user_stop',
    targetIds: [TARGET_ID],
    createdAt: '2026-11-29T00:00:00.000Z',
  };
}

function finalRecord(summary: string): WatchdogDispositionFinalRecord {
  return {
    version: 1,
    kind: 'final',
    requestId: REQUEST_ID,
    workspaceRoot: WORKSPACE_ROOT,
    watchdogGenerationId: GENERATION_ID,
    outcome: 'complete',
    summary,
    targets: [{ targetId: TARGET_ID, outcome: 'gone', evidenceId: 'evidence-final' }],
    createdAt: '2026-11-29T00:00:00.000Z',
  };
}

function progress(
  checkpoint: string,
  next: { kind: 'advance' } | { kind: 'wait'; atMs: number },
): TerminationStep {
  return {
    kind: 'progress',
    checkpoint: checkpoint as TerminationCheckpoint,
    next,
    evidence: evidence(checkpoint),
  };
}

function complete(checkpoint: string, outcome: 'gone' | 'still_alive'): TerminationStep {
  return {
    kind: 'complete',
    checkpoint: checkpoint as TerminationCheckpoint,
    outcome,
    evidence: evidence(outcome),
  };
}

function targetInput(refInput: unknown) {
  return {
    requestId: REQUEST_ID,
    targetId: TARGET_ID,
    attemptId: ATTEMPT_ID,
    workspaceRoot: WORKSPACE_ROOT,
    watchdogGenerationId: GENERATION_ID,
    actorRef: ACTOR_REF,
    cause: 'user_stop',
    pid: PID,
    processRefInput: refInput,
    timing: TIMING,
  };
}

beforeEach(async () => {
  tempDir = await createTrackedTempDir('watchdog-disposition-');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (tempDir !== undefined) await cleanupTempDir(tempDir);
  tempDir = undefined;
});

describe('phase 2280 B07: watchdog disposition records', () => {
  it('publishes immutable owner facts with typed idempotency and conflict', () => {
    const fileSystem = new NodeFileSystem({ baseDir: tempDir! });
    const requestPath = getWatchdogRequestPath(REQUEST_ID);
    expect(publishWatchdogRecord(fileSystem, requestPath, requestRecord()))
      .toEqual({ kind: 'durable', recordId: requestPath });
    const original = fileSystem.readSync(requestPath);
    expect(publishWatchdogRecord(fileSystem, requestPath, requestRecord()))
      .toEqual({ kind: 'existing_same', recordId: requestPath });
    expect(fileSystem.readSync(requestPath)).toBe(original);

    const conflicting = publishWatchdogRecord(fileSystem, requestPath, {
      ...requestRecord(),
      cause: 'different_cause',
    });
    expect(conflicting).toMatchObject({ kind: 'blocked', stage: 'publish', visible: true });
    expect(fileSystem.readSync(requestPath)).toBe(original);

    const read = readWatchdogRecord(fileSystem, requestPath);
    expect(read.kind).toBe('ok');
    if (read.kind !== 'ok') return;
    expect(read.record).toMatchObject({ kind: 'request', workspaceRoot: WORKSPACE_ROOT });
  });

  it('reports a visible but non-durable record when the directory sync fails', () => {
    class SyncFaultFs extends NodeFileSystem {
      override syncSync(_path: string): void {
        throw Object.assign(new Error('synthetic directory fsync failure'), { code: 'EIO' });
      }
    }
    const faulty = new SyncFaultFs({ baseDir: tempDir! });
    const finalPath = getWatchdogFinalPath(REQUEST_ID);
    expect(publishWatchdogRecord(faulty, finalPath, finalRecord('visible before sync failure')))
      .toMatchObject({ kind: 'blocked', stage: 'sync', visible: true });
    expect(fs.existsSync(path.join(tempDir!, finalPath))).toBe(true);
  });

  it('drives one step at a time with the full opaque ProcessRef and persisted digests', async () => {
    const fileSystem = new NodeFileSystem({ baseDir: tempDir! });
    const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    const begin = vi.fn((ref: string) => {
      expect(ref).toBe(captured.value);
      return progress('cp-1', { kind: 'advance' });
    });
    const advance = vi.fn()
      .mockResolvedValueOnce(progress('cp-2', { kind: 'wait', atMs: Date.now() + WAIT_FOR_DEFAULT_POLL_MS }))
      .mockResolvedValueOnce(complete('cp-3', 'gone'));
    const sleep = vi.fn(async () => {});

    const receipt = await driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      { begin, advance, sleep, inspectDeps: probeDeps('alive') },
    );

    expect(receipt).toMatchObject({ kind: 'complete', outcome: 'gone', steps: 3 });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);

    const target = readWatchdogRecord(
      fileSystem,
      getWatchdogTargetPath(REQUEST_ID, TARGET_ID, ATTEMPT_ID),
    );
    expect(target.kind).toBe('ok');
    if (target.kind !== 'ok') return;
    expect(target.record).toMatchObject({
      kind: 'target',
      processRef: captured.value,
      watchdogGenerationId: GENERATION_ID,
      workspaceRoot: WORKSPACE_ROOT,
    });

    const steps = readWatchdogSteps(fileSystem, REQUEST_ID, TARGET_ID, ATTEMPT_ID);
    expect(steps.kind).toBe('ok');
    if (steps.kind !== 'ok') return;
    expect(steps.steps.map(step => step.record.seq)).toEqual([1, 2, 3]);
    expect(steps.steps.map(step => step.record.returnKind)).toEqual(['progress', 'progress', 'complete']);
    expect(steps.steps[0].record.previousDigest).toBeNull();
    expect(steps.steps[1].record.previousDigest).toBe(steps.steps[0].digest);
    expect(steps.steps[2].record.previousDigest).toBe(steps.steps[1].digest);
    expect(steps.steps.every(step => step.record.watchdogGenerationId === GENERATION_ID)).toBe(true);
    expect(fs.existsSync(path.join(tempDir!, getWatchdogFinalPath(REQUEST_ID)))).toBe(true);
  });

  it('retains a non-alive owner observation without inventing an action', async () => {
    const fileSystem = new NodeFileSystem({ baseDir: tempDir! });
    const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    const begin = vi.fn();
    const receipt = await driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      { begin, inspectDeps: probeDeps('gone') },
    );
    expect(receipt).toMatchObject({ kind: 'retained', observation: 'gone' });
    expect(begin).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempDir!, getWatchdogRequestPath(REQUEST_ID)))).toBe(false);
  });

  it('refuses a bare pid identity and stops on step-record publication failure', async () => {
    const bare = new NodeFileSystem({ baseDir: tempDir! });
    const advance = vi.fn(async () => complete('cp-2', 'gone'));
    const bareReceipt = await driveWatchdogDisposition(
      bare,
      targetInput({ version: 0, pid: PID }),
      { advance, inspectDeps: probeDeps('alive') },
    );
    expect(bareReceipt.kind).toBe('blocked');
    expect(advance).not.toHaveBeenCalled();

    class StepLinkFaultFs extends NodeFileSystem {
      override linkExclusiveSync(from: string, to: string): void {
        if (String(to).includes(`${path.sep}steps${path.sep}`)) {
          throw new Error('synthetic watchdog step publish failure');
        }
        super.linkExclusiveSync(from, to);
      }
    }
    const faulty = new StepLinkFaultFs({ baseDir: tempDir! });
    const captured = makeProcessRefCaptureForTest(7302, 'Tue Nov 10 13:28:00 2026');
    const faultAdvance = vi.fn(async () => complete('cp-2', 'gone'));
    const faultReceipt = await driveWatchdogDisposition(
      faulty,
      {
        ...targetInput(captured.value),
        requestId: 'watchdog-request-2',
        targetId: 'watchdog-target-2',
        pid: 7302,
      },
      {
        begin: () => progress('cp-1', { kind: 'advance' }),
        advance: faultAdvance,
        inspectDeps: probeDeps('alive'),
      },
    );
    expect(faultReceipt).toMatchObject({ kind: 'blocked', stage: 'records' });
    expect(faultAdvance).not.toHaveBeenCalled();
  });

  it('resumes the persisted request and target after an interruption without a second begin', async () => {
    const fileSystem = new NodeFileSystem({ baseDir: tempDir! });
    const captured = makeProcessRefCaptureForTest(7401, 'Tue Nov 10 13:27:59 2026');
    const begin = vi.fn(() => progress('cp-1', { kind: 'advance' }));
    const interrupted = vi.fn(async () => { throw new Error('synthetic interruption'); });

    await expect(driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      { begin, advance: interrupted, sleep: async () => {}, inspectDeps: probeDeps('alive') },
    )).rejects.toThrow('synthetic interruption');

    const requestPath = getWatchdogRequestPath(REQUEST_ID);
    const targetPath = getWatchdogTargetPath(REQUEST_ID, TARGET_ID, ATTEMPT_ID);
    const stepPath = getWatchdogStepPath(REQUEST_ID, TARGET_ID, ATTEMPT_ID, 1);
    const originalRequest = fileSystem.readSync(requestPath);
    const originalTarget = fileSystem.readSync(targetPath);
    const originalStep = fileSystem.readSync(stepPath);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T12:00:00.000Z'));
    const recover = vi.fn(async () => complete('cp-2', 'gone'));
    const secondBegin = vi.fn();
    const resumed = await driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      { begin: secondBegin, advance: recover, sleep: async () => {}, inspectDeps: probeDeps('alive') },
    );

    expect(resumed).toMatchObject({ kind: 'complete', outcome: 'gone', steps: 2 });
    expect(secondBegin).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledWith({ kind: 'recover', stored: 'cp-1' });
    expect(fileSystem.readSync(requestPath)).toBe(originalRequest);
    expect(fileSystem.readSync(targetPath)).toBe(originalTarget);
    expect(fileSystem.readSync(stepPath)).toBe(originalStep);

    const terminalBegin = vi.fn();
    const terminalAdvance = vi.fn();
    const again = await driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      {
        begin: terminalBegin,
        advance: terminalAdvance,
        sleep: async () => {},
        inspectDeps: probeDeps('alive'),
      },
    );
    expect(again).toMatchObject({ kind: 'complete', outcome: 'gone' });
    expect(terminalBegin).not.toHaveBeenCalled();
    expect(terminalAdvance).not.toHaveBeenCalled();
  });

  it('blocks a reused request id for a different action and preserves the original records', async () => {
    const fileSystem = new NodeFileSystem({ baseDir: tempDir! });
    const captured = makeProcessRefCaptureForTest(7411, 'Tue Nov 10 13:27:59 2026');
    const completedOnce = await driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      {
        begin: () => progress('cp-1', { kind: 'advance' }),
        advance: async () => complete('cp-2', 'gone'),
        sleep: async () => {},
        inspectDeps: probeDeps('alive'),
      },
    );
    expect(completedOnce.kind).toBe('complete');

    const requestPath = getWatchdogRequestPath(REQUEST_ID);
    const originalRequest = fileSystem.readSync(requestPath);
    const begin = vi.fn();
    const advance = vi.fn();
    const conflicting = await driveWatchdogDisposition(
      fileSystem,
      { ...targetInput(captured.value), cause: 'orphan_sweep' },
      { begin, advance, sleep: async () => {}, inspectDeps: probeDeps('alive') },
    );

    expect(conflicting).toMatchObject({ kind: 'blocked', stage: 'records' });
    expect(conflicting.evidenceId).toContain('request_identity_conflict:cause');
    expect(begin).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(fileSystem.readSync(requestPath)).toBe(originalRequest);
  });

  it('blocks a step chain with a missing seq and keeps every surviving record', async () => {
    const fileSystem = new NodeFileSystem({ baseDir: tempDir! });
    const publishStep = (seq: number, previousDigest: string | null) => {
      const stepPath = getWatchdogStepPath(REQUEST_ID, TARGET_ID, ATTEMPT_ID, seq);
      const result = publishWatchdogRecord(fileSystem, stepPath, {
        version: 1,
        kind: 'step',
        requestId: REQUEST_ID,
        targetId: TARGET_ID,
        attemptId: ATTEMPT_ID,
        seq,
        workspaceRoot: WORKSPACE_ROOT,
        watchdogGenerationId: GENERATION_ID,
        returnKind: 'progress',
        checkpoint: `cp-${seq}`,
        evidence: evidence(`cp-${seq}`),
        previousDigest,
        createdAt: '2026-11-29T00:00:00.000Z',
      });
      expect(result.kind).toBe('durable');
      return { path: stepPath, content: fileSystem.readSync(stepPath) };
    };
    const first = publishStep(1, null);
    const second = publishStep(2, digestWatchdogRecord(first.content));
    const third = publishStep(3, digestWatchdogRecord(second.content));
    fileSystem.deleteSync(second.path);

    const captured = makeProcessRefCaptureForTest(7412, 'Tue Nov 10 13:27:59 2026');
    const begin = vi.fn();
    const advance = vi.fn();
    const receipt = await driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      { begin, advance, sleep: async () => {}, inspectDeps: probeDeps('alive') },
    );

    expect(receipt).toMatchObject({ kind: 'blocked', stage: 'records' });
    expect(receipt.evidenceId).toContain('step_records_malformed');
    expect(begin).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(fileSystem.readSync(first.path)).toBe(first.content);
    expect(fileSystem.readSync(third.path)).toBe(third.content);
  });

  it('blocks a broken previous-digest chain without rewriting the records', async () => {
    const fileSystem = new NodeFileSystem({ baseDir: tempDir! });
    const firstPath = getWatchdogStepPath(REQUEST_ID, TARGET_ID, ATTEMPT_ID, 1);
    const secondPath = getWatchdogStepPath(REQUEST_ID, TARGET_ID, ATTEMPT_ID, 2);
    const base = {
      version: 1 as const,
      kind: 'step' as const,
      requestId: REQUEST_ID,
      targetId: TARGET_ID,
      attemptId: ATTEMPT_ID,
      workspaceRoot: WORKSPACE_ROOT,
      watchdogGenerationId: GENERATION_ID,
      returnKind: 'progress' as const,
      evidence: evidence('cp'),
      createdAt: '2026-11-29T00:00:00.000Z',
    };
    expect(publishWatchdogRecord(fileSystem, firstPath, {
      ...base, seq: 1, checkpoint: 'cp-1', previousDigest: null,
    }).kind).toBe('durable');
    expect(publishWatchdogRecord(fileSystem, secondPath, {
      ...base, seq: 2, checkpoint: 'cp-2', previousDigest: 'sha256:deadbeef',
    }).kind).toBe('durable');
    const firstContent = fileSystem.readSync(firstPath);
    const secondContent = fileSystem.readSync(secondPath);

    const captured = makeProcessRefCaptureForTest(7413, 'Tue Nov 10 13:27:59 2026');
    const begin = vi.fn();
    const advance = vi.fn();
    const receipt = await driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      { begin, advance, sleep: async () => {}, inspectDeps: probeDeps('alive') },
    );

    expect(receipt).toMatchObject({ kind: 'blocked', stage: 'records' });
    expect(receipt.evidenceId).toContain('step_records_malformed');
    expect(begin).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(fileSystem.readSync(firstPath)).toBe(firstContent);
    expect(fileSystem.readSync(secondPath)).toBe(secondContent);
  });

  it('blocks on durability-unknown originals and later resumes only the original operation', async () => {
    const fileSystem = new NodeFileSystem({ baseDir: tempDir! });
    const captured = makeProcessRefCaptureForTest(7414, 'Tue Nov 10 13:27:59 2026');
    await expect(driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      {
        begin: () => progress('cp-1', { kind: 'advance' }),
        advance: async () => { throw new Error('synthetic interruption'); },
        sleep: async () => {},
        inspectDeps: probeDeps('alive'),
      },
    )).rejects.toThrow('synthetic interruption');

    class SyncFaultFs extends NodeFileSystem {
      override syncSync(_path: string): void {
        throw Object.assign(new Error('synthetic directory fsync failure'), { code: 'EIO' });
      }
    }
    const faulty = new SyncFaultFs({ baseDir: tempDir! });
    const blockedBegin = vi.fn();
    const blockedAdvance = vi.fn();
    const blocked = await driveWatchdogDisposition(
      faulty,
      targetInput(captured.value),
      {
        begin: blockedBegin,
        advance: blockedAdvance,
        sleep: async () => {},
        inspectDeps: probeDeps('alive'),
      },
    );

    expect(blocked).toMatchObject({ kind: 'blocked', stage: 'records' });
    expect(blocked.evidenceId).toContain('request_record_not_durable');
    expect(blockedBegin).not.toHaveBeenCalled();
    expect(blockedAdvance).not.toHaveBeenCalled();

    const recover = vi.fn(async () => complete('cp-2', 'gone'));
    const secondBegin = vi.fn();
    const resumed = await driveWatchdogDisposition(
      fileSystem,
      targetInput(captured.value),
      {
        begin: secondBegin,
        advance: recover,
        sleep: async () => {},
        inspectDeps: probeDeps('alive'),
      },
    );
    expect(resumed.kind).toBe('complete');
    expect(secondBegin).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledTimes(1);
  });
});
