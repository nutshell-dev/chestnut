import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext, SpawnOptions } from '../../../src/foundation/process-manager/types.js';
import { ProcessRunIntentUnknownError } from '../../../src/foundation/process-manager/types.js';
import { ProcessManager } from '../../../src/foundation/process-manager/index.js';
import {
  readRunIntent,
  requestRunMode,
  stopGeneration,
} from '../../../src/foundation/process-manager/run-intent.js';
import { getRunIntentPath } from '../../../src/foundation/process-manager/paths.js';
import { ensureResourceState } from '../../../src/foundation/process-manager/resource-state.js';
import {
  GENERATION_FILE,
  PID_FILE,
  READY_FILE,
  getActiveDir,
  getRetiredDirFor,
  getSpawningDir,
  retireGeneration,
} from '../../../src/foundation/process-manager/generation.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

async function writeActiveGeneration(nodeFs: NodeFileSystem, daemonDir: string, generationId: string, pid: number): Promise<void> {
  const dir = getActiveDir(daemonDir);
  await nodeFs.ensureDir(dir);
  const generation = {
    schema_version: 1,
    generation_id: generationId,
    daemon_dir: daemonDir,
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

interface RunIntentEnv {
  readonly tempDir: string;
  readonly nodeFs: NodeFileSystem;
  readonly ctx: ProcessManagerContext;
  readonly pm: ProcessManager;
  readonly daemonDir: ReturnType<typeof testClawDaemonDir>;
  writeActiveGeneration(generationId: string, pid: number): Promise<void>;
}

async function withRunIntentEnv<T>(run: (env: RunIntentEnv) => Promise<T>): Promise<T> {
  const tempDir = await createTrackedTempDir('run-intent-data-');
  const auditDir = await createTrackedTempDir('run-intent-audit-');
  const audit: ConfirmedAuditLog = createAuditWriter(new NodeFileSystem({ baseDir: auditDir }), 'audit.tsv', null);
  try {
    const nodeFs = new NodeFileSystem({ baseDir: tempDir });
    const pm = new ProcessManager(nodeFs, audit);
    const ctx: ProcessManagerContext = { fs: nodeFs, audit };
    const daemonDir = testClawDaemonDir(tempDir, 'claw-intent');
    await nodeFs.ensureDir(daemonDir);
    expect(ensureResourceState(nodeFs, daemonDir, {
      sourceEvidence: { suite: 'run-intent' },
    })).toMatchObject({ kind: 'ready' });
    return await run({
      tempDir, nodeFs, ctx, pm, daemonDir,
      writeActiveGeneration: (generationId, pid) => writeActiveGeneration(nodeFs, daemonDir, generationId, pid),
    });
  } finally {
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every((o) => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  }
}

function spawnOptions(tempDir: string): SpawnOptions {
  return {
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    logFile: path.join(tempDir, 'ensure-running.log'),
  };
}

describe.concurrent('phase 2280 C01: PM run intent', () => {
  // @verifies ProcessManager-RUN-INTENT
  it('commits explicit start/stop revisions and reads them back', async () => {
    await withRunIntentEnv(async ({ nodeFs, ctx, daemonDir }) => {
      const start = await requestRunMode(ctx, daemonDir, 'running');
      expect(start).toMatchObject({ kind: 'committed', intent: { revision: 1, mode: 'running' } });
      expect(readRunIntent(ctx, daemonDir)).toMatchObject({
        kind: 'known',
        value: { revision: 1, mode: 'running' },
      });

      const stop = await requestRunMode(ctx, daemonDir, 'stopped');
      expect(stop).toMatchObject({ kind: 'committed', intent: { revision: 2, mode: 'stopped' } });
      const third = await requestRunMode(ctx, daemonDir, 'running');
      expect(third).toMatchObject({ kind: 'committed', intent: { revision: 3, mode: 'running' } });
      expect(nodeFs.existsSync(getRunIntentPath(daemonDir))).toBe(true);
    });
  });

  // @verifies ProcessManager-RUN-INTENT
  it('initializes only never_requested and never overwrites an existing stopped intent', async () => {
    await withRunIntentEnv(async ({ ctx, daemonDir }) => {
      const initial = await requestRunMode(ctx, daemonDir, 'running', { onlyIf: 'never_requested' });
      expect(initial).toMatchObject({ kind: 'committed', intent: { revision: 1, mode: 'running' } });

      await requestRunMode(ctx, daemonDir, 'stopped');
      const conditional = await requestRunMode(ctx, daemonDir, 'running', {
        onlyIf: 'never_requested',
      });
      expect(conditional).toMatchObject({
        kind: 'unchanged',
        intent: { kind: 'known', value: { revision: 2, mode: 'stopped' } },
      });
      expect(readRunIntent(ctx, daemonDir)).toMatchObject({
        kind: 'known',
        value: { revision: 2, mode: 'stopped' },
      });
    });
  });

  // @verifies ProcessManager-RUN-INTENT
  it('does not bump the revision when the condition fails', async () => {
    await withRunIntentEnv(async ({ ctx, daemonDir }) => {
      await requestRunMode(ctx, daemonDir, 'stopped');
      const before = readRunIntent(ctx, daemonDir);
      await requestRunMode(ctx, daemonDir, 'running', { onlyIf: 'never_requested' });
      expect(readRunIntent(ctx, daemonDir)).toEqual(before);
    });
  });

  // @verifies ProcessManager-RUN-INTENT
  it('blocks unknown intent state and leaves its bytes untouched', async () => {
    await withRunIntentEnv(async ({ nodeFs, ctx, daemonDir }) => {
      const intentPath = getRunIntentPath(daemonDir);
      nodeFs.ensureDirSync(path.dirname(intentPath));
      nodeFs.writeAtomicSync(intentPath, '{broken');
      const before = nodeFs.readSync(intentPath);

      const receipt = await requestRunMode(ctx, daemonDir, 'running');
      expect(receipt).toMatchObject({ kind: 'blocked' });
      expect(nodeFs.readSync(intentPath)).toBe(before);
      expect(readRunIntent(ctx, daemonDir)).toMatchObject({ kind: 'unknown' });
    });
  });

  // @verifies ProcessManager-RUN-INTENT
  it('ensureRunning suppresses background start under a stopped intent and leaves bytes untouched', async () => {
    await withRunIntentEnv(async ({ nodeFs, pm, daemonDir, tempDir }) => {
      const stopped = await pm.requestRunMode(daemonDir, 'stopped');
      expect(stopped).toMatchObject({ kind: 'committed', intent: { revision: 1, mode: 'stopped' } });
      const intentPath = getRunIntentPath(daemonDir);
      const intentBytesBefore = nodeFs.readSync(intentPath);

      const outcome = await pm.ensureRunning(daemonDir, spawnOptions(tempDir));
      expect(outcome).toEqual({ kind: 'suppressed', revision: 1, reason: 'stopped' });
      expect(nodeFs.readSync(intentPath)).toBe(intentBytesBefore);
      expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
      expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(false);
    });
  });

  // @verifies ProcessManager-RUN-INTENT
  it('ensureRunning throws ProcessRunIntentUnknownError on a corrupt intent and never overwrites bytes', async () => {
    await withRunIntentEnv(async ({ nodeFs, pm, daemonDir }) => {
      const intentPath = getRunIntentPath(daemonDir);
      nodeFs.ensureDirSync(path.dirname(intentPath));
      nodeFs.writeAtomicSync(intentPath, '{broken');
      const intentBytesBefore = nodeFs.readSync(intentPath);

      await expect(pm.ensureRunning(daemonDir, spawnOptions(path.dirname(intentPath)))).rejects.toBeInstanceOf(
        ProcessRunIntentUnknownError,
      );
      expect(nodeFs.readSync(intentPath)).toBe(intentBytesBefore);
      expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
      expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(false);
    });
  });

  it('rejects a stale stop revision or generation without retiring anything', async () => {
    await withRunIntentEnv(async ({ nodeFs, ctx, daemonDir, writeActiveGeneration }) => {
      await writeActiveGeneration('gen-current', 424242);
      const running = await requestRunMode(ctx, daemonDir, 'running');
      expect(running).toMatchObject({ kind: 'committed', intent: { revision: 1 } });
      const refreshed = await requestRunMode(ctx, daemonDir, 'running');
      expect(refreshed).toMatchObject({ kind: 'committed', intent: { revision: 2 } });

      const staleRevision = await stopGeneration(ctx, daemonDir, {
        expectedGeneration: 'gen-current',
        expectedIntentRevision: 1,
        cause: 'requested_stop',
      });
      expect(staleRevision).toMatchObject({ kind: 'failed', stage: 'target_lookup' });
      expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(true);

      const staleGeneration = await stopGeneration(ctx, daemonDir, {
        expectedGeneration: 'gen-other',
        expectedIntentRevision: 2,
        cause: 'requested_stop',
      });
      expect(staleGeneration).toMatchObject({ kind: 'failed', stage: 'target_lookup' });
      expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(true);
    });
  });

  it('keeps a stopped intent when the process is already absent', async () => {
    await withRunIntentEnv(async ({ ctx, daemonDir }) => {
      const stopped = await requestRunMode(ctx, daemonDir, 'stopped');
      expect(stopped).toMatchObject({ kind: 'committed', intent: { revision: 1, mode: 'stopped' } });

      const result = await stopGeneration(ctx, daemonDir, {
        expectedGeneration: 'missing-generation',
        expectedIntentRevision: 1,
        cause: 'requested_stop',
      });
      expect(result).toEqual({ kind: 'not_running' });
      expect(readRunIntent(ctx, daemonDir)).toMatchObject({
        kind: 'known',
        value: { revision: 1, mode: 'stopped' },
      });
    });
  });

  // @verifies ProcessManager-RUN-INTENT
  it('recovers the original request after the last completion failure (R4)', async () => {
    await withRunIntentEnv(async ({ tempDir, ctx, daemonDir }) => {
      class CompletionLinkFaultFs extends NodeFileSystem {
        override linkExclusiveSync(from: string, to: string): void {
          if (String(to).includes(`${path.sep}completions${path.sep}`)) {
            throw Object.assign(new Error('synthetic completion link failure'), { code: 'EIO' });
          }
          super.linkExclusiveSync(from, to);
        }
      }
      const faultyCtx: ProcessManagerContext = {
        ...ctx,
        fs: new CompletionLinkFaultFs({ baseDir: tempDir }),
      };
      const first = await requestRunMode(faultyCtx, daemonDir, 'running');
      expect(first).toMatchObject({
        kind: 'blocked',
        visibleIntent: { revision: 1, mode: 'running' },
      });
      if (first.kind === 'blocked') expect(String(first.cause)).toContain('EIO');

      const next = await requestRunMode(ctx, daemonDir, 'stopped');
      expect(next).toMatchObject({ kind: 'committed', intent: { revision: 2, mode: 'stopped' } });
      expect(readRunIntent(ctx, daemonDir)).toMatchObject({
        kind: 'known',
        value: { revision: 2, mode: 'stopped' },
      });
    });
  });

  // @verifies ProcessManager-RUN-INTENT
  it('recovers an intent whose durability was unknown without duplicating the revision (R4)', async () => {
    await withRunIntentEnv(async ({ tempDir, ctx, daemonDir }) => {
      class IntentUnknownFs extends NodeFileSystem {
        override writeAtomicSync(relativePath: string, content: string) {
          const result = super.writeAtomicSync(relativePath, content);
          if (String(relativePath).includes('run-intent.json')) {
            return {
              kind: 'committed_durability_unknown' as const,
              error: Object.assign(new Error('synthetic intent fsync failure'), { code: 'EIO' }),
            };
          }
          return result;
        }
      }
      const faultyCtx: ProcessManagerContext = {
        ...ctx,
        fs: new IntentUnknownFs({ baseDir: tempDir }),
      };
      const first = await requestRunMode(faultyCtx, daemonDir, 'running');
      expect(first).toMatchObject({ kind: 'pending', visibleIntent: { revision: 1 } });
      if (first.kind === 'pending') expect(String(first.cause)).toContain('EIO');

      const next = await requestRunMode(ctx, daemonDir, 'running');
      expect(next).toMatchObject({ kind: 'committed', intent: { revision: 2 } });
      expect(readRunIntent(ctx, daemonDir)).toMatchObject({
        kind: 'known',
        value: { revision: 2, mode: 'running' },
      });
    });
  });

  it('never redirects an old stop to a newly spawning generation (R3)', async () => {
    await withRunIntentEnv(async ({ nodeFs, ctx, daemonDir, writeActiveGeneration }) => {
      await writeActiveGeneration('gen-old', 515151);
      const stopped = await requestRunMode(ctx, daemonDir, 'stopped');
      expect(stopped).toMatchObject({
        kind: 'committed',
        intent: { revision: 1, mode: 'stopped' },
        targetGenerationId: 'gen-old',
      });
      expect(retireGeneration(ctx, daemonDir, { generationId: 'gen-old' }, 'stopped', 'active').kind)
        .toBe('retired');
      const spawningDir = getSpawningDir(daemonDir);
      nodeFs.ensureDirSync(spawningDir);
      nodeFs.writeAtomicSync(path.join(spawningDir, GENERATION_FILE), JSON.stringify({
        schema_version: 1,
        generation_id: 'gen-new',
        daemon_dir: daemonDir,
        parent_pid: process.pid,
        created_at: new Date().toISOString(),
      }));
      const spawningBytes = nodeFs.readSync(path.join(spawningDir, GENERATION_FILE));
      const intentBytes = nodeFs.readSync(getRunIntentPath(daemonDir));

      const outcome = await stopGeneration(ctx, daemonDir, {
        expectedGeneration: 'gen-old',
        expectedIntentRevision: 1,
        cause: 'requested_stop',
      });
      expect(outcome).toEqual({ kind: 'not_running' });
      expect(nodeFs.readSync(path.join(spawningDir, GENERATION_FILE))).toBe(spawningBytes);
      expect(nodeFs.readSync(getRunIntentPath(daemonDir))).toBe(intentBytes);
      expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, 'gen-new'))).toBe(false);
    });
  });

  it('rejects an old stop when the intent revision advanced for the same generation (R3)', async () => {
    await withRunIntentEnv(async ({ nodeFs, ctx, daemonDir, writeActiveGeneration }) => {
      await writeActiveGeneration('gen-same', 525252);
      await requestRunMode(ctx, daemonDir, 'stopped');
      await requestRunMode(ctx, daemonDir, 'running');

      const outcome = await stopGeneration(ctx, daemonDir, {
        expectedGeneration: 'gen-same',
        expectedIntentRevision: 1,
        cause: 'requested_stop',
      });
      expect(outcome).toMatchObject({ kind: 'failed', stage: 'target_lookup' });
      expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(true);
      expect(readRunIntent(ctx, daemonDir)).toMatchObject({
        kind: 'known',
        value: { revision: 2, mode: 'running' },
      });
    });
  });
});
