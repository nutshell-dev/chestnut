import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import {
  readRunIntent,
  requestRunMode,
  stopGeneration,
} from '../../../src/foundation/process-manager/run-intent.js';
import { getRunIntentPath } from '../../../src/foundation/process-manager/paths.js';
import {
  GENERATION_FILE,
  PID_FILE,
  READY_FILE,
  getActiveDir,
} from '../../../src/foundation/process-manager/generation.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

let tempDir: string | undefined;
let nodeFs: NodeFileSystem;
let ctx: ProcessManagerContext;
const daemonDir = () => testClawDaemonDir(tempDir!, 'claw-intent');

async function writeActiveGeneration(generationId: string, pid: number): Promise<void> {
  const dir = getActiveDir(daemonDir());
  await nodeFs.ensureDir(dir);
  const generation = {
    schema_version: 1,
    generation_id: generationId,
    daemon_dir: daemonDir(),
    parent_pid: process.pid,
    created_at: new Date().toISOString(),
  };
  const pidRecord = {
    schema_version: 1,
    generation_id: generationId,
    pid,
    created_at: new Date().toISOString(),
  };
  await nodeFs.writeAtomic(path.join(dir, GENERATION_FILE), JSON.stringify(generation));
  await nodeFs.writeAtomic(path.join(dir, PID_FILE), JSON.stringify(pidRecord));
  await nodeFs.writeAtomic(path.join(dir, READY_FILE), JSON.stringify(pidRecord));
}

beforeEach(async () => {
  tempDir = await createTrackedTempDir('run-intent-');
  nodeFs = new NodeFileSystem({ baseDir: tempDir });
  const { audit } = makeAudit();
  ctx = { fs: nodeFs, audit };
});

afterEach(async () => {
  if (tempDir !== undefined) await cleanupTempDir(tempDir);
  tempDir = undefined;
});

describe('phase 2280 C01: PM run intent', () => {
  it('commits explicit start/stop revisions and reads them back', async () => {
    const start = await requestRunMode(ctx, daemonDir(), 'running');
    expect(start).toMatchObject({ kind: 'committed', intent: { revision: 1, mode: 'running' } });
    expect(readRunIntent(ctx, daemonDir())).toMatchObject({
      kind: 'known',
      value: { revision: 1, mode: 'running' },
    });

    const stop = await requestRunMode(ctx, daemonDir(), 'stopped');
    expect(stop).toMatchObject({ kind: 'committed', intent: { revision: 2, mode: 'stopped' } });
    const third = await requestRunMode(ctx, daemonDir(), 'running');
    expect(third).toMatchObject({ kind: 'committed', intent: { revision: 3, mode: 'running' } });
  });

  it('initializes only never_requested and never overwrites an existing stopped intent', async () => {
    const initial = await requestRunMode(ctx, daemonDir(), 'running', { onlyIf: 'never_requested' });
    expect(initial).toMatchObject({ kind: 'committed', intent: { revision: 1, mode: 'running' } });

    await requestRunMode(ctx, daemonDir(), 'stopped');
    const conditional = await requestRunMode(ctx, daemonDir(), 'running', {
      onlyIf: 'never_requested',
    });
    expect(conditional).toMatchObject({
      kind: 'unchanged',
      intent: { kind: 'known', value: { revision: 2, mode: 'stopped' } },
    });
    expect(readRunIntent(ctx, daemonDir())).toMatchObject({
      kind: 'known',
      value: { revision: 2, mode: 'stopped' },
    });
  });

  it('does not bump the revision when the condition fails', async () => {
    await requestRunMode(ctx, daemonDir(), 'stopped');
    const before = readRunIntent(ctx, daemonDir());
    await requestRunMode(ctx, daemonDir(), 'running', { onlyIf: 'never_requested' });
    expect(readRunIntent(ctx, daemonDir())).toEqual(before);
  });

  it('blocks unknown intent state and leaves its bytes untouched', async () => {
    const intentPath = getRunIntentPath(daemonDir());
    nodeFs.ensureDirSync(path.dirname(intentPath));
    nodeFs.writeAtomicSync(intentPath, '{broken');
    const before = nodeFs.readSync(intentPath);

    const receipt = await requestRunMode(ctx, daemonDir(), 'running');
    expect(receipt).toMatchObject({ kind: 'blocked' });
    expect(nodeFs.readSync(intentPath)).toBe(before);
    expect(readRunIntent(ctx, daemonDir())).toMatchObject({ kind: 'unknown' });
  });

  it('rejects a stale stop revision or generation without retiring anything', async () => {
    await writeActiveGeneration('gen-current', 424242);
    const running = await requestRunMode(ctx, daemonDir(), 'running');
    expect(running).toMatchObject({ kind: 'committed', intent: { revision: 1 } });
    const refreshed = await requestRunMode(ctx, daemonDir(), 'running');
    expect(refreshed).toMatchObject({ kind: 'committed', intent: { revision: 2 } });

    const staleRevision = await stopGeneration(ctx, daemonDir(), {
      expectedGeneration: 'gen-current',
      expectedIntentRevision: 1,
      cause: 'requested_stop',
    });
    expect(staleRevision).toMatchObject({ kind: 'failed', stage: 'target_lookup' });
    expect(nodeFs.existsSync(getActiveDir(daemonDir()))).toBe(true);

    const staleGeneration = await stopGeneration(ctx, daemonDir(), {
      expectedGeneration: 'gen-other',
      expectedIntentRevision: 2,
      cause: 'requested_stop',
    });
    expect(staleGeneration).toMatchObject({ kind: 'failed', stage: 'target_lookup' });
    expect(nodeFs.existsSync(getActiveDir(daemonDir()))).toBe(true);
  });

  it('keeps a stopped intent when the process is already absent', async () => {
    const stopped = await requestRunMode(ctx, daemonDir(), 'stopped');
    expect(stopped).toMatchObject({ kind: 'committed', intent: { revision: 1, mode: 'stopped' } });

    const result = await stopGeneration(ctx, daemonDir(), {
      expectedGeneration: 'missing-generation',
      expectedIntentRevision: 1,
      cause: 'requested_stop',
    });
    expect(result).toEqual({ kind: 'not_running' });
    expect(readRunIntent(ctx, daemonDir())).toMatchObject({
      kind: 'known',
      value: { revision: 1, mode: 'stopped' },
    });
  });
});
