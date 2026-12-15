import fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { makeProcessRefCaptureForTest } from '../helpers/process-ref-inspector.js';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/process-evidence.js';
import type { ProcessEvidence } from '../../src/foundation/process-exec/index.js';
import type {
  TerminationCheckpoint,
  TerminationStep,
} from '../../src/foundation/process-exec/index.js';
import { stopWatchdog } from '../../src/watchdog/watchdog-control.js';
import { sweepOrphanWatchdogs } from '../../src/watchdog/orphan-sweep.js';
import {
  getWatchdogRequestPath,
  getWatchdogStepPath,
  getWatchdogTargetPath,
  readWatchdogRecord,
  readWatchdogSteps,
} from '../../src/watchdog/disposition-records.js';
import { createTrackedTempDirSync, untrackTempDir } from '../utils/temp.js';

const PID = 9101;
const ATTEMPT_ID = 'watchdog-attempt-1';
const OWNER_TOKEN = 'watchdog-owner-token';
const TIMING = { graceMs: 10, confirmMs: 10, pollIntervalMs: 1 };

const mocks = vi.hoisted(() => ({
  chestnutRoot: '',
  watchdogPid: null as number | null,
  ownerInspection: { kind: 'none' } as unknown,
}));

vi.mock('../../src/foundation/claw-identity/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/index.js')>();
  return {
    ...actual,
    getChestnutRoot: () => mocks.chestnutRoot,
    getNamedSubrootDir: (name: string) => path.join(mocks.chestnutRoot, name),
  };
});

vi.mock('../../src/watchdog/watchdog-pid.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/watchdog/watchdog-pid.js')>();
  return {
    ...actual,
    inspectWatchdogOwner: () => mocks.ownerInspection,
    getWatchdogPid: () => mocks.watchdogPid,
  };
});

let tempRoot: string | undefined;

function fsFactory(dir: string): FileSystem {
  return createNoFsyncFileSystem(dir);
}

function evidence(tag: string): ProcessEvidence {
  return encodeProcessEvidence(Date.now(), [{ operation: 'test', outcome: tag }]);
}

function progress(checkpoint: string): TerminationStep {
  return {
    kind: 'progress',
    checkpoint: checkpoint as TerminationCheckpoint,
    next: { kind: 'advance' },
    evidence: evidence(checkpoint),
  };
}

function completeGone(): TerminationStep {
  return {
    kind: 'complete',
    checkpoint: 'cp-2' as TerminationCheckpoint,
    outcome: 'gone',
    evidence: evidence('gone'),
  };
}

function aliveProbe() {
  return { inspectProcessRef: vi.fn(() => ({ kind: 'alive' as const, evidence: evidence('alive') })) };
}

function ownerRecord(schema: 1 | 2, processRef: string): Record<string, unknown> {
  return schema === 2
    ? {
        schema_version: 2,
        attempt_id: ATTEMPT_ID,
        owner_token: OWNER_TOKEN,
        pid: PID,
        workspace_root: tempRoot,
        created_at: '2026-11-29T00:00:00.000Z',
        process_ref: processRef,
      }
    : {
        schema_version: 1,
        attempt_id: ATTEMPT_ID,
        owner_token: OWNER_TOKEN,
        pid: PID,
        workspace_root: tempRoot,
        created_at: '2026-11-29T00:00:00.000Z',
        process_start_time: 'Tue Nov 10 13:27:59 2026',
      };
}

function aliveInspection(owner: Record<string, unknown>, capturedRef: string) {
  return {
    kind: 'alive',
    pid: PID,
    source: 'active',
    workspaceRoot: tempRoot,
    owner,
    decoded: { kind: 'decoded', value: capturedRef },
    observation: { kind: 'alive', evidence: evidence('owner-alive') },
  };
}

function writeOwnershipRecord(
  chestnutRoot: string,
  generation: 'candidates' | 'retired',
  attemptId: string,
  record: Record<string, unknown>,
): void {
  const dir = path.join(chestnutRoot, 'watchdog', generation, attemptId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify(record), 'utf8');
}

beforeEach(() => {
  tempRoot = createTrackedTempDirSync('watchdog-owned-');
  mocks.chestnutRoot = path.join(tempRoot, '.chestnut');
  fs.mkdirSync(mocks.chestnutRoot, { recursive: true });
  mocks.watchdogPid = null;
  mocks.ownerInspection = { kind: 'none' };
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (tempRoot !== undefined) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    untrackTempDir(tempRoot);
  }
  tempRoot = undefined;
});

describe('phase 2280 B08: watchdog owned disposition', () => {
  it('stops the recorded owner through its full ProcessRef and keeps step records', async () => {
    const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    const owner = ownerRecord(2, captured.value);
    mocks.ownerInspection = aliveInspection(owner, captured.value);
    const begin = vi.fn((ref: string) => {
      expect(ref).toBe(captured.value);
      return progress('cp-1');
    });
    const advance = vi.fn(async () => completeGone());

    const outcome = await stopWatchdog(fsFactory, {
      dispositionAdapters: {
        begin,
        advance,
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    });

    expect(outcome).toMatchObject({ kind: 'stopped', pid: PID });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);

    const chestnutFs = createNoFsyncFileSystem(mocks.chestnutRoot);
    const requestId = `stop-${ATTEMPT_ID}`;
    const request = readWatchdogRecord(chestnutFs, getWatchdogRequestPath(requestId));
    expect(request.kind).toBe('ok');
    const target = readWatchdogRecord(
      chestnutFs,
      getWatchdogTargetPath(requestId, ATTEMPT_ID, 'attempt-1'),
    );
    expect(target.kind).toBe('ok');
    if (target.kind !== 'ok') return;
    expect(target.record).toMatchObject({
      kind: 'target',
      processRef: captured.value,
      watchdogGenerationId: ATTEMPT_ID,
    });
    const steps = readWatchdogSteps(chestnutFs, requestId, ATTEMPT_ID, 'attempt-1');
    expect(steps.kind).toBe('ok');
    if (steps.kind !== 'ok') return;
    expect(steps.steps.map(step => step.record.returnKind)).toEqual(['progress', 'complete']);
    expect(fs.existsSync(path.join(
      mocks.chestnutRoot,
      getWatchdogStepPath(requestId, ATTEMPT_ID, 'attempt-1', 2),
    ))).toBe(true);
  });

  it('refuses a legacy live owner without signalling', async () => {
    const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    mocks.ownerInspection = aliveInspection(ownerRecord(1, captured.value), captured.value);
    const begin = vi.fn();

    const outcome = await stopWatchdog(fsFactory, {
      dispositionAdapters: { begin, inspectDeps: aliveProbe() },
    });

    expect(outcome.kind).toBe('indeterminate');
    expect(begin).not.toHaveBeenCalled();
  });

  it('sweeps only owner-record candidates and excludes the current owner', async () => {
    const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    writeOwnershipRecord(mocks.chestnutRoot, 'retired', ATTEMPT_ID, ownerRecord(2, captured.value));
    const begin = vi.fn(() => progress('cp-1'));
    const advance = vi.fn(async () => completeGone());

    const result = await sweepOrphanWatchdogs(fsFactory, {}, {
      dispositionAdapters: {
        begin,
        advance,
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    });

    expect(result).toMatchObject({ kind: 'clear', killed: [PID], skipped: [], failures: [] });
    expect(begin).toHaveBeenCalledTimes(1);

    mocks.watchdogPid = PID;
    const kept = await sweepOrphanWatchdogs(fsFactory, {}, {
      dispositionAdapters: { begin: vi.fn(), inspectDeps: aliveProbe() },
    });
    expect(kept).toMatchObject({ kind: 'clear', killed: [], skipped: [PID] });
  });

  it('treats an in-flight candidate as the legitimate owner and a legacy record as unverified', async () => {
    const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    writeOwnershipRecord(mocks.chestnutRoot, 'candidates', 'inflight-attempt', {
      ...ownerRecord(2, captured.value),
      attempt_id: 'inflight-attempt',
    });
    const inFlight = await sweepOrphanWatchdogs(fsFactory, {}, {
      dispositionAdapters: { begin: vi.fn(), inspectDeps: aliveProbe() },
    });
    expect(inFlight).toMatchObject({ kind: 'clear', killed: [], skipped: [PID] });

    writeOwnershipRecord(mocks.chestnutRoot, 'retired', 'legacy-attempt', {
      ...ownerRecord(1, captured.value),
      attempt_id: 'legacy-attempt',
    });
    const legacy = await sweepOrphanWatchdogs(fsFactory, {}, {
      dispositionAdapters: { begin: vi.fn(), inspectDeps: aliveProbe() },
    });
    expect(legacy).toMatchObject({ kind: 'blocked', killed: [] });
    expect(legacy.failures[0]).toMatchObject({ pid: PID, stage: 'observe' });
  });

  it('resumes an interrupted stop through the original request without republishing', async () => {
    const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    const owner = ownerRecord(2, captured.value);
    mocks.ownerInspection = aliveInspection(owner, captured.value);
    const begin = vi.fn(() => progress('cp-1'));
    const interrupted = vi.fn(async () => { throw new Error('synthetic interruption'); });

    await expect(stopWatchdog(fsFactory, {
      dispositionAdapters: {
        begin,
        advance: interrupted,
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    })).rejects.toThrow('synthetic interruption');

    const chestnutFs = createNoFsyncFileSystem(mocks.chestnutRoot);
    const requestId = `stop-${ATTEMPT_ID}`;
    const requestPath = getWatchdogRequestPath(requestId);
    const targetPath = getWatchdogTargetPath(requestId, ATTEMPT_ID, 'attempt-1');
    const originalRequest = chestnutFs.readSync(requestPath);
    const originalTarget = chestnutFs.readSync(targetPath);

    const recover = vi.fn(async () => completeGone());
    const secondBegin = vi.fn();
    const outcome = await stopWatchdog(fsFactory, {
      dispositionAdapters: {
        begin: secondBegin,
        advance: recover,
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    });

    expect(outcome).toMatchObject({ kind: 'stopped', pid: PID });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(secondBegin).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledWith({ kind: 'recover', stored: 'cp-1' });
    expect(chestnutFs.readSync(requestPath)).toBe(originalRequest);
    expect(chestnutFs.readSync(targetPath)).toBe(originalTarget);

    const terminalAdvance = vi.fn();
    const again = await stopWatchdog(fsFactory, {
      dispositionAdapters: {
        begin: vi.fn(),
        advance: terminalAdvance,
        inspectDeps: aliveProbe(),
      },
    });
    expect(again).toMatchObject({ kind: 'stopped', pid: PID });
    expect(terminalAdvance).not.toHaveBeenCalled();
  });

  it('resumes an interrupted sweep through the same request and keeps the outcome', async () => {
    const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    writeOwnershipRecord(mocks.chestnutRoot, 'retired', ATTEMPT_ID, ownerRecord(2, captured.value));
    const begin = vi.fn(() => progress('cp-1'));
    const interrupted = vi.fn(async () => { throw new Error('synthetic interruption'); });

    await expect(sweepOrphanWatchdogs(fsFactory, {}, {
      dispositionAdapters: {
        begin,
        advance: interrupted,
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    })).rejects.toThrow('synthetic interruption');

    const chestnutFs = createNoFsyncFileSystem(mocks.chestnutRoot);
    const requestId = `sweep-${ATTEMPT_ID}`;
    const requestPath = getWatchdogRequestPath(requestId);
    const originalRequest = chestnutFs.readSync(requestPath);

    const recover = vi.fn(async () => completeGone());
    const secondBegin = vi.fn();
    const result = await sweepOrphanWatchdogs(fsFactory, {}, {
      dispositionAdapters: {
        begin: secondBegin,
        advance: recover,
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    });

    expect(result).toMatchObject({ kind: 'clear', killed: [PID], failures: [] });
    expect(secondBegin).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(chestnutFs.readSync(requestPath)).toBe(originalRequest);
  });

  it('keeps the old request blocked when the owner ref changes before the next step', async () => {
    const refA = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
    const refB = makeProcessRefCaptureForTest(PID + 1, 'Tue Nov 10 13:28:30 2026');
    mocks.ownerInspection = aliveInspection(ownerRecord(2, refA.value), refA.value);
    const begin = vi.fn(() => progress('cp-1'));
    const interrupted = vi.fn(async () => { throw new Error('synthetic interruption'); });

    await expect(stopWatchdog(fsFactory, {
      dispositionAdapters: {
        begin,
        advance: interrupted,
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    })).rejects.toThrow('synthetic interruption');

    const chestnutFs = createNoFsyncFileSystem(mocks.chestnutRoot);
    const requestId = `stop-${ATTEMPT_ID}`;
    const requestPath = getWatchdogRequestPath(requestId);
    const targetPath = getWatchdogTargetPath(requestId, ATTEMPT_ID, 'attempt-1');
    const originalRequest = chestnutFs.readSync(requestPath);
    const originalTarget = chestnutFs.readSync(targetPath);

    const replacementOwner = { ...ownerRecord(2, refB.value), pid: PID + 1 };
    mocks.ownerInspection = {
      kind: 'alive',
      pid: PID + 1,
      source: 'active',
      workspaceRoot: tempRoot,
      owner: replacementOwner,
      decoded: { kind: 'decoded', value: refB.value },
      observation: { kind: 'alive', evidence: evidence('replacement-alive') },
    };
    const advance = vi.fn();
    const blocked = await stopWatchdog(fsFactory, {
      dispositionAdapters: { begin: vi.fn(), advance, inspectDeps: aliveProbe() },
    });

    expect(blocked.kind).toBe('indeterminate');
    expect(blocked.receipt?.kind).toBe('blocked');
    if (blocked.receipt?.kind === 'blocked') {
      expect(blocked.receipt.evidenceId).toContain('target_identity_conflict:process_ref');
    }
    expect(advance).not.toHaveBeenCalled();
    expect(chestnutFs.readSync(requestPath)).toBe(originalRequest);
    expect(chestnutFs.readSync(targetPath)).toBe(originalTarget);
  });
});
