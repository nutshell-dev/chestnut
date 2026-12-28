import fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext, DaemonDir } from '../../../src/foundation/process-manager/types.js';
import { captureOwnedProcessRef, type ProcessRef } from '../../../src/foundation/process-exec/index.js';
import {
  newProcessGeneration,
  prepareGeneration,
  commitSpawning,
  writeChildPid,
  inspectActive,
  inspectSpawning,
  getSpawningDir,
  getActiveDir,
  GENERATION_FILE,
  retireGeneration,
  type ProcessGenerationRecord,
} from '../../../src/foundation/process-manager/generation.js';
import {
  registerChildArrival,
  readChildArrival,
  getChildArrivalPath,
  childIdentityDigest,
} from '../../../src/foundation/process-manager/child-admission.js';
import { requestRunMode } from '../../../src/foundation/process-manager/run-intent.js';
import { getRunIntentPath } from '../../../src/foundation/process-manager/paths.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const CHILD_PID = process.pid;
const OTHER_START_TIME = 'Mon Jan  1 00:00:00 2001';

describe('phase 2280 B03: child arrival admission', () => {
  let tempDir: string;
  let auditDir: string;
  let nodeFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;
  let daemonDir: DaemonDir;
  let ctx: ProcessManagerContext;
  let refA: ProcessRef;
  let refB: ProcessRef;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('child-admission-data-');
    auditDir = await createTrackedTempDir('child-admission-audit-');
    nodeFs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    daemonDir = testClawDaemonDir(tempDir, 'claw-a');
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
    ctx = { fs: nodeFs, audit };

    const captured = captureOwnedProcessRef(process.pid);
    if (captured.kind !== 'captured') throw new Error(`capture self failed: ${captured.kind}`);
    refA = captured.value;
    const tampered = { ...(JSON.parse(captured.value) as Record<string, unknown>), startTime: OTHER_START_TIME };
    refB = JSON.stringify(tampered) as ProcessRef;
    expect(refA).not.toBe(refB);
  });

  afterEach(async () => {
    reader.close();
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every((o) => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  });

  async function makeSpawning(generationId = 'gen-child', pid = CHILD_PID): Promise<ProcessGenerationRecord> {
    const record = newProcessGeneration(ctx, daemonDir);
    record.generation_id = generationId;
    prepareGeneration(ctx, record);
    const committed = commitSpawning(ctx, record);
    expect(committed.kind).toBe('committed');
    const child = await writeChildPid(ctx, record, pid, undefined, refA);
    expect(child.kind).toBe('written');
    return record;
  }

  // @verifies ProcessManager-CHILD-FACTS
  it('rejects a child without an explicit generation, identity, or spawning winner', async () => {
    expect(await registerChildArrival(ctx, daemonDir, {
      generationId: undefined,
      pid: CHILD_PID,
      processRef: refA,
    })).toMatchObject({ kind: 'rejected', stage: 'generation_missing' });

    const record = await makeSpawning();
    expect(await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: undefined,
    })).toMatchObject({ kind: 'rejected', stage: 'identity_missing' });

    expect(await registerChildArrival(ctx, daemonDir, {
      generationId: 'other-generation',
      pid: CHILD_PID,
      processRef: refA,
    })).toMatchObject({ kind: 'rejected', stage: 'generation_id_mismatch' });
  });

  // @verifies ProcessManager-CHILD-FACTS
  it('rejects a generation that is no longer spawning instead of creating a fresh slot', async () => {
    const record = await makeSpawning();
    expect(retireGeneration(ctx, daemonDir, { generationId: record.generation_id }, 'stopped', 'spawning').kind)
      .toBe('retired');
    const outcome = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: refA,
    });
    expect(outcome).toMatchObject({ kind: 'rejected', stage: 'spawning_not_found' });
    expect(inspectSpawning(ctx, daemonDir).status).toBe('none');
    expect(inspectActive(ctx, daemonDir).status).toBe('none');
  });

  // @verifies ProcessManager-CHILD-FACTS
  it('is idempotent for one identity and blocks a conflicting identity without overwriting bytes', async () => {
    const record = await makeSpawning();
    const first = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: refA,
    });
    expect(first).toMatchObject({ kind: 'registered', generationId: record.generation_id });
    if (first.kind !== 'registered') return;

    const arrivalPath = getChildArrivalPath(daemonDir, record.generation_id, first.identityDigest);
    const originalBytes = nodeFs.readSync(arrivalPath);

    const repeat = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: refA,
    });
    expect(repeat).toEqual(first);
    expect(nodeFs.readSync(arrivalPath)).toBe(originalBytes);

    const conflict = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: refB,
    });
    expect(conflict).toMatchObject({ kind: 'blocked', stage: 'conflict' });
    expect(nodeFs.readSync(arrivalPath)).toBe(originalBytes);

    const arrival = readChildArrival(ctx, daemonDir, record.generation_id, childIdentityDigest(refA));
    expect(arrival.kind).toBe('ok');
    if (arrival.kind !== 'ok') return;
    expect(arrival.record.processRef).toBe(refA);
    expect(arrival.record.pid).toBe(CHILD_PID);
  });

  // @verifies ProcessManager-CHILD-FACTS
  it('keeps the arrival visible while never mutating spawning, active, or run-intent.json', async () => {
    nodeFs.ensureDirSync(daemonDir);
    expect((await requestRunMode(ctx, daemonDir, 'running')).kind).toBe('committed');
    const record = await makeSpawning();
    const spawningPath = path.join(getSpawningDir(daemonDir), GENERATION_FILE);
    const spawningBytesBefore = nodeFs.readSync(spawningPath);
    const intentBytesBefore = nodeFs.readSync(getRunIntentPath(daemonDir));

    const registered = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: refA,
    });
    expect(registered.kind).toBe('registered');

    // The arrival alone never activates or replaces the spawning slot, nor rewrites run intent.
    expect(inspectSpawning(ctx, daemonDir)).toMatchObject({
      status: 'ok',
      record: { generation_id: record.generation_id },
    });
    expect(nodeFs.readSync(spawningPath)).toBe(spawningBytesBefore);
    expect(nodeFs.readSync(getRunIntentPath(daemonDir))).toBe(intentBytesBefore);
    expect(inspectActive(ctx, daemonDir).status).toBe('none');
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(false);

    const arrivalDir = path.dirname(
      getChildArrivalPath(daemonDir, record.generation_id, childIdentityDigest(refA)),
    );
    expect(fs.readdirSync(arrivalDir)).toEqual([`${childIdentityDigest(refA)}.json`]);
    expect(fs.existsSync(getSpawningDir(daemonDir))).toBe(true);
  });

  // @verifies ProcessManager-CHILD-FACTS
  it('reports a disk failure as a blocked arrival without creating a child slot', async () => {
    class WriteFaultFs extends NodeFileSystem {
      override writeExclusiveSync(): void {
        throw Object.assign(new Error('synthetic arrival write failure'), { code: 'EIO' });
      }
    }
    const record = await makeSpawning();
    const faultyCtx: ProcessManagerContext = { fs: new WriteFaultFs({ baseDir: tempDir }), audit: ctx.audit };
    const outcome = await registerChildArrival(faultyCtx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: refA,
    });
    expect(outcome).toMatchObject({ kind: 'blocked', stage: 'arrival_write' });
    expect(inspectActive(ctx, daemonDir).status).toBe('none');
    expect(readChildArrival(ctx, daemonDir, record.generation_id, childIdentityDigest(refA)).kind).toBe('none');
  });
});
