import fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext, DaemonDir } from '../../../src/foundation/process-manager/types.js';
import type { ProcessRef } from '../../../src/foundation/process-exec/index.js';
import {
  newProcessGeneration,
  prepareGeneration,
  commitSpawning,
  writeChildPid,
  inspectActive,
  inspectSpawning,
  getSpawningDir,
  retireGeneration,
  type ProcessGenerationRecord,
} from '../../../src/foundation/process-manager/generation.js';
import {
  registerChildArrival,
  readChildArrival,
  childIdentityDigest,
} from '../../../src/foundation/process-manager/child-admission.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const CHILD_PID = 5210;
const REF_A = 'child-ref-alpha' as unknown as ProcessRef;
const REF_B = 'child-ref-beta' as unknown as ProcessRef;

describe('phase 2280 B03: child arrival admission', () => {
  let tempDir: string;
  let nodeFs: NodeFileSystem;
  let daemonDir: DaemonDir;
  let ctx: ProcessManagerContext;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('child-admission-');
    nodeFs = new NodeFileSystem({ baseDir: tempDir });
    daemonDir = testClawDaemonDir(tempDir, 'claw-a');
    const { audit } = makeAudit();
    ctx = { fs: nodeFs, audit };
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  async function makeSpawning(generationId = 'gen-child', pid = CHILD_PID): Promise<ProcessGenerationRecord> {
    const record = newProcessGeneration(ctx, daemonDir);
    record.generation_id = generationId;
    prepareGeneration(ctx, record);
    const committed = commitSpawning(ctx, record);
    expect(committed.kind).toBe('committed');
    const child = await writeChildPid(ctx, record, pid);
    expect(child.kind).toBe('written');
    return record;
  }

  it('rejects a child without an explicit generation, identity, or spawning winner', async () => {
    expect(await registerChildArrival(ctx, daemonDir, {
      generationId: undefined,
      pid: CHILD_PID,
      processRef: REF_A,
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
      processRef: REF_A,
    })).toMatchObject({ kind: 'rejected', stage: 'generation_id_mismatch' });
  });

  it('rejects a generation that is no longer spawning instead of creating a fresh slot', async () => {
    const record = await makeSpawning();
    expect(retireGeneration(ctx, daemonDir, { generationId: record.generation_id }, 'stopped', 'spawning').kind)
      .toBe('retired');
    const outcome = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: REF_A,
    });
    expect(outcome).toMatchObject({ kind: 'rejected', stage: 'spawning_not_found' });
    expect(inspectSpawning(ctx, daemonDir).status).toBe('none');
    expect(inspectActive(ctx, daemonDir).status).toBe('none');
  });

  it('is idempotent for one identity and blocks a conflicting identity', async () => {
    const record = await makeSpawning();
    const first = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: REF_A,
    });
    expect(first).toMatchObject({ kind: 'registered', generationId: record.generation_id });
    if (first.kind !== 'registered') return;

    const repeat = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: REF_A,
    });
    expect(repeat).toEqual(first);

    const conflict = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: REF_B,
    });
    expect(conflict).toMatchObject({ kind: 'blocked', stage: 'conflict' });

    const arrival = readChildArrival(ctx, daemonDir, record.generation_id, childIdentityDigest(REF_A));
    expect(arrival.kind).toBe('ok');
    if (arrival.kind !== 'ok') return;
    expect(arrival.record.processRef).toBe(REF_A);
    expect(arrival.record.pid).toBe(CHILD_PID);
  });

  it('keeps the arrival visible while the parent handoff stays unresolved', async () => {
    const record = await makeSpawning();
    const registered = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef: REF_A,
    });
    expect(registered.kind).toBe('registered');

    // The arrival alone never activates or replaces the spawning slot.
    expect(inspectSpawning(ctx, daemonDir)).toMatchObject({
      status: 'ok',
      record: { generation_id: record.generation_id },
    });
    expect(inspectActive(ctx, daemonDir).status).toBe('none');

    const arrivalDir = path.dirname(
      path.join(
        daemonDir,
        'status',
        'process',
        'arrivals',
        record.generation_id,
        `${childIdentityDigest(REF_A)}.json`,
      ),
    );
    expect(fs.readdirSync(arrivalDir)).toEqual([`${childIdentityDigest(REF_A)}.json`]);
    expect(fs.existsSync(getSpawningDir(daemonDir))).toBe(true);
  });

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
      processRef: REF_A,
    });
    expect(outcome).toMatchObject({ kind: 'blocked', stage: 'arrival_write' });
    expect(inspectActive(ctx, daemonDir).status).toBe('none');
  });
});
