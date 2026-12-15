/**
 * Stop relocation race (phase 2280 E05).
 *
 * The frozen generation may move from spawning to active while the stepwise
 * termination is in progress. Retirement must follow the exact generation id to
 * whichever owned slot holds it and must never touch a different generation.
 * Real OS subprocess scenarios live in the E07 acceptance matrix.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'node:path';
import * as fsPromises from 'node:fs/promises';

import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { stopProcess } from '../../../src/foundation/process-manager/stop.js';
import {
  newProcessGeneration,
  prepareGeneration,
  commitSpawning,
  writeChildPid,
  inspectRetiredGeneration,
  getSpawningDir,
  getActiveDir,
  getRetiredDirFor,
} from '../../../src/foundation/process-manager/generation.js';
import {
  getOperationFinalPath,
  getOperationRequestPath,
  readOperationRecord,
} from '../../../src/foundation/process-manager/operation-records.js';
import { getOperationsDir } from '../../../src/foundation/process-manager/paths.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { ownerComplete, ownerProgress, primeIntent } from '../../helpers/process-owner.js';
import { makeProcessRefCaptureForTest } from '../../helpers/process-ref-inspector.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';

const CHILD_PID = 523100;

describe('stop relocation race (phase 2280 E05)', () => {
  let tempDir: string;
  let nodeFs: FileSystem;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('stop-relocate-');
    await fsPromises.mkdir(tempDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tempDir);
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('retires the frozen generation from active after relocation during stop', async () => {
    const { audit } = makeAudit();
    const daemonDir = testClawDaemonDir(tempDir, 'stop-relocate');
    nodeFs.ensureDirSync(daemonDir);
    await primeIntent({ fs: nodeFs, audit }, daemonDir, 'stopped');

    const ref = makeProcessRefCaptureForTest(CHILD_PID, 'Tue Nov 10 13:27:59 2026').value;
    const record = newProcessGeneration({ fs: nodeFs, audit }, daemonDir);
    const generationId = record.generation_id;
    prepareGeneration({ fs: nodeFs, audit }, record);
    expect(commitSpawning({ fs: nodeFs, audit }, record).kind).toBe('committed');
    expect((await writeChildPid({ fs: nodeFs, audit }, record, CHILD_PID, undefined, ref)).kind)
      .toBe('written');

    // The child activates while the termination step is in progress.
    const advance = vi.fn(async () => {
      await fsPromises.rename(getSpawningDir(daemonDir), getActiveDir(daemonDir));
      return ownerComplete('gone');
    });
    const ctx: ProcessManagerContext = {
      fs: nodeFs,
      audit,
      beginTermination: vi.fn(() => ownerProgress()),
      advanceTermination: advance,
      sleep: async () => {},
    };

    const result = await stopProcess(ctx, daemonDir);
    expect(result).toEqual({ kind: 'stopped', pid: CHILD_PID, via: 'confirmed_gone' });
    expect(advance).toHaveBeenCalledTimes(1);
    expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(false);
    const retired = inspectRetiredGeneration({ fs: nodeFs, audit }, daemonDir, generationId);
    expect(retired.status).toBe('ok');
    expect(retired.status === 'ok' && retired.record.generation_id).toBe(generationId);
    expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, generationId))).toBe(true);

    // The owner journal is the stop evidence; no legacy stop-results sidecars.
    const opsDir = getOperationsDir(daemonDir);
    const requestIds = await fsPromises.readdir(path.join(opsDir, 'requests'));
    const stopRequestId = requestIds.find(id => {
      const read = readOperationRecord(nodeFs, getOperationRequestPath(opsDir, id));
      return read.kind === 'ok' && read.record.kind === 'request'
        && read.record.action?.kind === 'stop_generation'
        && read.record.action.generationId === generationId;
    });
    expect(stopRequestId).toBeDefined();
    const finalRead = readOperationRecord(nodeFs, getOperationFinalPath(opsDir, stopRequestId!));
    expect(finalRead.kind).toBe('ok');
    if (finalRead.kind !== 'ok' || finalRead.record.kind !== 'final') throw new Error('missing final');
    expect(finalRead.record.outcome).toBe('complete');
    expect(finalRead.record.targets).toEqual([
      expect.objectContaining({ targetId: generationId, outcome: 'gone' }),
    ]);
  });
});
