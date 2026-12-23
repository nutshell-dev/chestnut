import fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { makeProcessRefCaptureForTest } from '../../helpers/process-ref-inspector.js';
import { encodeProcessEvidence } from '../../../src/foundation/process-exec/process-evidence.js';
import {
  makeDaemonDir,
  type DaemonDir,
  type ProcessManagerContext,
} from '../../../src/foundation/process-manager/index.js';
import {
  executeLifecycleAction,
  type LifecycleReceipt,
} from '../../../src/foundation/process-manager/lifecycle-actions.js';
import type {
  LifecycleAction,
  TerminationCheckpoint,
} from '../../../src/foundation/process-manager/operation-types.js';
import type { TerminationStep } from '../../../src/foundation/process-exec/index.js';
import {
  getOperationActionResultPath,
  getOperationStepPath,
  getOperationTargetPath,
  readOperationRecord,
} from '../../../src/foundation/process-manager/operation-records.js';
import {
  commitSpawning,
  getActiveDir,
  getRetiredDirFor,
  getSpawningDir,
  GENERATION_FILE,
  newProcessGeneration,
  PID_FILE,
  prepareGeneration,
  retireGeneration,
  writeChildPid,
} from '../../../src/foundation/process-manager/generation.js';
import { getOperationsDir, getRunIntentPath } from '../../../src/foundation/process-manager/paths.js';
import { ensureResourceState } from '../../../src/foundation/process-manager/resource-state.js';
import * as pmBarrel from '../../../src/foundation/process-manager/index.js';
import { createTrackedTempDirSync, untrackTempDir } from '../../utils/temp.js';

const ACTOR_A = 'process-ref-a';
const ACTOR_B = 'process-ref-b';

interface Workspace {
  readonly root: string;
  readonly fs: NodeFileSystem;
  readonly daemonDir: DaemonDir;
  readonly ctx: ProcessManagerContext;
}

async function withWorkspace<T>(label: string, run: (ws: Workspace) => Promise<T>): Promise<T> {
  const root = createTrackedTempDirSync(`lifecycle-actions-${label}-`);
  try {
    const daemonDirPath = path.join(root, 'daemon');
    fs.mkdirSync(daemonDirPath, { recursive: true });
    const nodeFs = new NodeFileSystem({ baseDir: root });
    const { audit } = makeAudit();
    const daemonDir = makeDaemonDir(daemonDirPath);
    // Production initializes the resource identity before creating any generation;
    // tests mirror that ordering so pre-seeded generations are not "legacy" facts.
    expect(ensureResourceState(nodeFs, daemonDir, {
      sourceEvidence: { suite: 'lifecycle-actions' },
    })).toMatchObject({ kind: 'ready' });
    return await run({ root, fs: nodeFs, daemonDir, ctx: { fs: nodeFs, audit } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    untrackTempDir(root);
  }
}

function withFs(ws: Workspace, fsImpl: NodeFileSystem): ProcessManagerContext {
  return { ...ws.ctx, fs: fsImpl };
}

function evidence(tag: string) {
  return encodeProcessEvidence(Date.now(), [{ operation: 'test', outcome: tag }]);
}

function aliveProbe() {
  return vi.fn(() => ({ kind: 'alive' as const, evidence: evidence('alive') }));
}

function goneProbe() {
  return vi.fn(() => ({
    kind: 'gone' as const,
    reason: 'absent' as const,
    evidence: evidence('gone'),
  }));
}

const stopAdapters = (calls?: { begin: number; advance: number }) => ({
  begin: vi.fn(() => {
    if (calls) calls.begin += 1;
    return {
      kind: 'progress' as const,
      checkpoint: 'cp-1' as TerminationCheckpoint,
      next: { kind: 'advance' as const },
      evidence: evidence('cp-1'),
    } satisfies TerminationStep;
  }),
  advance: vi.fn(async () => {
    if (calls) calls.advance += 1;
    return {
      kind: 'complete' as const,
      checkpoint: 'cp-2' as TerminationCheckpoint,
      outcome: 'gone' as const,
      evidence: evidence('gone'),
    } satisfies TerminationStep;
  }),
  sleep: async () => {},
});

function run(
  ctx: ProcessManagerContext,
  ws: Workspace,
  requestId: string,
  actorRef: string,
  action: LifecycleAction,
  adapters?: Parameters<typeof executeLifecycleAction>[4],
): Promise<LifecycleReceipt> {
  return executeLifecycleAction(ctx, ws.daemonDir, {
    requestId,
    actorRef,
    sourceEvidence: { suite: 'lifecycle-actions' },
  }, action, adapters);
}

async function writeActiveGeneration(
  ws: Workspace,
  generationId: string,
  pid: number,
  processRef?: string,
): Promise<void> {
  const dir = getActiveDir(ws.daemonDir);
  await fsPromises.mkdir(dir, { recursive: true });
  await fsPromises.writeFile(path.join(dir, GENERATION_FILE), JSON.stringify({
    schema_version: 1,
    generation_id: generationId,
    daemon_dir: ws.daemonDir,
    parent_pid: process.pid,
    created_at: '2026-11-29T00:00:00.000Z',
  }), 'utf8');
  await fsPromises.writeFile(path.join(dir, PID_FILE), JSON.stringify({
    schema_version: 1,
    generation_id: generationId,
    pid,
    ...(processRef !== undefined ? { process_ref: processRef } : {}),
    created_at: '2026-11-29T00:00:00.000Z',
  }), 'utf8');
}

async function createSpawningGeneration(
  ctx: ProcessManagerContext,
  ws: Workspace,
  generationId: string,
  pid: number,
): Promise<void> {
  const record = newProcessGeneration(ctx, ws.daemonDir);
  record.generation_id = generationId;
  prepareGeneration(ctx, record);
  expect(commitSpawning(ctx, record).kind).toBe('committed');
  expect((await writeChildPid(ctx, record, pid)).kind).toBe('written');
}

function intentBytes(ws: Workspace): string | undefined {
  try {
    return ws.fs.readSync(getRunIntentPath(ws.daemonDir));
  } catch {
    // silent: an absent intent is represented by undefined.
    return undefined;
  }
}

describe.concurrent('phase 2280 E04: durable lifecycle actions', () => {
  it('commits the intent once, re-enters idempotently and never overwrites a stopped intent', async () => {
    await withWorkspace('intent', async ws => {
      const first = await run(ws.ctx, ws, 'req-intent-1', ACTOR_A, {
        kind: 'set_intent', mode: 'running',
      });
      expect(first).toMatchObject({
        receiptKind: 'committed',
        actionKind: 'set_intent',
        intent: { revision: 1, mode: 'running', targetGenerationId: null },
      });
      const originalBytes = ws.fs.readSync(getRunIntentPath(ws.daemonDir));
      expect(ws.fs.existsSync(getOperationActionResultPath(getOperationsDir(ws.daemonDir), 'req-intent-1')))
        .toBe(true);

      const replay = await run(ws.ctx, ws, 'req-intent-1', ACTOR_A, {
        kind: 'set_intent', mode: 'running',
      });
      expect(replay).toMatchObject({ receiptKind: 'committed', intent: { revision: 1 } });
      expect(ws.fs.readSync(getRunIntentPath(ws.daemonDir))).toBe(originalBytes);

      const stopped = await run(ws.ctx, ws, 'req-intent-2', ACTOR_B, {
        kind: 'set_intent', mode: 'stopped',
      });
      expect(stopped).toMatchObject({
        receiptKind: 'committed',
        intent: { revision: 2, mode: 'stopped' },
      });

      const stoppedBytes = ws.fs.readSync(getRunIntentPath(ws.daemonDir));
      const unchanged = await run(ws.ctx, ws, 'req-intent-3', ACTOR_A, {
        kind: 'set_intent', mode: 'running', onlyIf: 'never_requested',
      });
      expect(unchanged).toMatchObject({
        receiptKind: 'unchanged',
        intent: { revision: 2, mode: 'stopped' },
      });
      expect(ws.fs.readSync(getRunIntentPath(ws.daemonDir))).toBe(stoppedBytes);

      const next = await run(ws.ctx, ws, 'req-intent-4', ACTOR_B, {
        kind: 'set_intent', mode: 'running',
      });
      expect(next).toMatchObject({ receiptKind: 'committed', intent: { revision: 3 } });

    });
  });

  it('reports an intent whose durability is unknown and completes it only after confirmation', async () => {
    await withWorkspace('intent-sync', async ws => {
      class IntentSyncUnknownFs extends NodeFileSystem {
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
      const pending = await run(
        withFs(ws, new IntentSyncUnknownFs({ baseDir: ws.root })),
        ws,
        'req-sync-1',
        ACTOR_A,
        { kind: 'set_intent', mode: 'running' },
      );
      expect(pending).toMatchObject({
        receiptKind: 'pending',
        intent: { revision: 1, mode: 'running' },
      });
      expect(String(pending.causeText)).toContain('EIO');
      expect(intentBytes(ws)).toBeDefined();

      const locked = await run(ws.ctx, ws, 'req-sync-2', ACTOR_B, {
        kind: 'set_intent', mode: 'stopped',
      });
      expect(locked).toMatchObject({ receiptKind: 'blocked' });
      expect(locked.evidenceId).toContain('operation-unfinished');

      const committed = await run(ws.ctx, ws, 'req-sync-1', ACTOR_A, {
        kind: 'set_intent', mode: 'running',
      });
      expect(committed).toMatchObject({ receiptKind: 'committed', intent: { revision: 1 } });
      const parsed = JSON.parse(ws.fs.readSync(getRunIntentPath(ws.daemonDir)));
      expect(parsed.revision).toBe(1);

    });
  });

  it('keeps the next request locked when the last completion write fails', async () => {
    await withWorkspace('completion', async ws => {
      class CompletionLinkFaultFs extends NodeFileSystem {
        override linkExclusiveSync(from: string, to: string): void {
          if (String(to).includes(`${path.sep}completions${path.sep}`)) {
            throw Object.assign(new Error('synthetic completion link failure'), { code: 'EIO' });
          }
          super.linkExclusiveSync(from, to);
        }
      }
      const blocked = await run(
        withFs(ws, new CompletionLinkFaultFs({ baseDir: ws.root })),
        ws,
        'req-completion-1',
        ACTOR_A,
        { kind: 'set_intent', mode: 'running' },
      );
      expect(blocked).toMatchObject({
        receiptKind: 'blocked',
        intent: { revision: 1, mode: 'running' },
      });
      expect(String(blocked.causeText)).toContain('EIO');

      const locked = await run(ws.ctx, ws, 'req-completion-2', ACTOR_B, {
        kind: 'set_intent', mode: 'running',
      });
      expect(locked).toMatchObject({ receiptKind: 'blocked' });
      expect(locked.evidenceId).toContain('operation-unfinished');

      const recovered = await run(ws.ctx, ws, 'req-completion-1', ACTOR_A, {
        kind: 'set_intent', mode: 'running',
      });
      expect(recovered).toMatchObject({ receiptKind: 'committed', intent: { revision: 1 } });
      const parsed = JSON.parse(ws.fs.readSync(getRunIntentPath(ws.daemonDir)));
      expect(parsed.revision).toBe(1);

    });
  });

  it('stops only the frozen generation and records the exact target steps', async () => {
    await withWorkspace('stop', async ws => {
      const ref = makeProcessRefCaptureForTest(6101, 'Tue Nov 10 13:27:59 2026').value;
      await writeActiveGeneration(ws, 'gen-old', 6101, ref);
      expect(await run(ws.ctx, ws, 'req-stop-intent', ACTOR_A, {
        kind: 'set_intent', mode: 'stopped',
      })).toMatchObject({
        receiptKind: 'committed',
        intent: { revision: 1, mode: 'stopped', targetGenerationId: 'gen-old' },
      });

      const calls = { begin: 0, advance: 0 };
      const outcome = await run(ws.ctx, ws, 'req-stop-1', ACTOR_A, {
        kind: 'stop_generation',
        generationId: 'gen-old',
        intentRevision: 1,
        cause: 'requested_stop',
      }, stopAdapters(calls));
      expect(outcome).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'stop', result: 'gone' },
      });
      expect(calls).toEqual({ begin: 1, advance: 1 });
      const opsDir = getOperationsDir(ws.daemonDir);
      expect(ws.fs.existsSync(getOperationStepPath(opsDir, 'req-stop-1', 'gen-old', 'attempt-1', 2)))
        .toBe(true);
      expect(readOperationRecord(ws.fs, getOperationTargetPath(opsDir, 'req-stop-1', 'gen-old', 'attempt-1'))
        .kind).toBe('ok');

      const advanced = await run(ws.ctx, ws, 'req-stop-2', ACTOR_B, {
        kind: 'set_intent', mode: 'running',
      });
      expect(advanced).toMatchObject({ receiptKind: 'committed', intent: { revision: 2 } });

      const staleCalls = { begin: 0, advance: 0 };
      const stale = await run(ws.ctx, ws, 'req-stop-3', ACTOR_A, {
        kind: 'stop_generation',
        generationId: 'gen-old',
        intentRevision: 1,
        cause: 'requested_stop',
      }, stopAdapters(staleCalls));
      expect(stale).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'stop', result: 'stale' },
      });
      expect(staleCalls).toEqual({ begin: 0, advance: 0 });

    });
  });

  it('never redirects an old stop to a newly spawning generation', async () => {
    await withWorkspace('old-stop', async ws => {
      const ref = makeProcessRefCaptureForTest(6201, 'Tue Nov 10 13:27:59 2026').value;
      await writeActiveGeneration(ws, 'gen-old', 6201, ref);
      expect(await run(ws.ctx, ws, 'req-old-intent', ACTOR_A, {
        kind: 'set_intent', mode: 'stopped',
      })).toMatchObject({ receiptKind: 'committed', intent: { revision: 1 } });
      expect(retireGeneration(ws.ctx, ws.daemonDir, { generationId: 'gen-old' }, 'stopped', 'active').kind)
        .toBe('retired');
      const spawningDir = getSpawningDir(ws.daemonDir);
      await fsPromises.mkdir(spawningDir, { recursive: true });
      await fsPromises.writeFile(path.join(spawningDir, GENERATION_FILE), JSON.stringify({
        schema_version: 1,
        generation_id: 'gen-new',
        daemon_dir: ws.daemonDir,
        parent_pid: process.pid,
        created_at: '2026-11-29T00:00:00.000Z',
      }), 'utf8');
      const newGenerationBytes = fs.readFileSync(path.join(spawningDir, GENERATION_FILE), 'utf8');
      const intentBefore = intentBytes(ws);

      const calls = { begin: 0, advance: 0 };
      const outcome = await run(ws.ctx, ws, 'req-old-stop', ACTOR_B, {
        kind: 'stop_generation',
        generationId: 'gen-old',
        intentRevision: 1,
        cause: 'requested_stop',
      }, stopAdapters(calls));
      expect(outcome).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'stop', result: 'already_gone' },
      });
      expect(calls).toEqual({ begin: 0, advance: 0 });
      expect(fs.readFileSync(path.join(spawningDir, GENERATION_FILE), 'utf8')).toBe(newGenerationBytes);
      expect(intentBytes(ws)).toBe(intentBefore);

    });
  });

  it('treats a null target as no generation instead of stopping the current one', async () => {
    await withWorkspace('stop-null', async ws => {
      expect(await run(ws.ctx, ws, 'req-null-intent', ACTOR_A, {
        kind: 'set_intent', mode: 'stopped',
      })).toMatchObject({
        receiptKind: 'committed',
        intent: { revision: 1, targetGenerationId: null },
      });
      const calls = { begin: 0, advance: 0 };
      const outcome = await run(ws.ctx, ws, 'req-null-stop', ACTOR_A, {
        kind: 'stop_generation',
        generationId: null,
        intentRevision: 1,
        cause: 'requested_stop',
      }, stopAdapters(calls));
      expect(outcome).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'stop', result: 'no_target' },
      });
      expect(calls).toEqual({ begin: 0, advance: 0 });

    });
  });

  it('records the spawn handoff and recovers without repeating the OS spawn', async () => {
    await withWorkspace('spawn', async ws => {
      const spawnDetached = vi.fn(async () => ({ kind: 'spawned' as const, pid: 6301 }));
      const ctx: ProcessManagerContext = { ...ws.ctx, spawnDetached };
      expect(await run(ctx, ws, 'req-spawn-intent', ACTOR_A, {
        kind: 'set_intent', mode: 'running',
      })).toMatchObject({ receiptKind: 'committed', intent: { revision: 1, mode: 'running' } });

      const action: LifecycleAction = {
        kind: 'spawn',
        generationId: null,
        intentRevision: 1,
        options: {
          command: 'node',
          args: ['/fake/daemon-entry.js'],
          logFile: path.join(ws.daemonDir, 'logs', 'daemon.log'),
        },
      };
      const spawned = await run(ctx, ws, 'req-spawn-1', ACTOR_A, action);
      expect(spawned).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'spawn', pid: 6301 },
      });
      expect(spawnDetached).toHaveBeenCalledTimes(1);
      const spawnPid = JSON.parse(fs.readFileSync(
        path.join(getSpawningDir(ws.daemonDir), PID_FILE), 'utf8',
      ));
      expect(spawnPid.pid).toBe(6301);

      const replay = await run(ctx, ws, 'req-spawn-1', ACTOR_A, action);
      expect(replay).toMatchObject({ receiptKind: 'completed', outcome: { kind: 'spawn', pid: 6301 } });
      expect(spawnDetached).toHaveBeenCalledTimes(1);

    });
  });

  it('recovers a spawn whose OS result write was interrupted without a second spawn', async () => {
    await withWorkspace('spawn-result', async ws => {
      const spawnDetached = vi.fn(async () => ({ kind: 'spawned' as const, pid: 6401 }));
      const ctx: ProcessManagerContext = { ...ws.ctx, spawnDetached };
      class SpawnResultLinkFaultFs extends NodeFileSystem {
        override linkExclusiveSync(from: string, to: string): void {
          if (String(to).includes(`${path.sep}spawn_os${path.sep}result.json`)) {
            throw Object.assign(new Error('synthetic spawn result link failure'), { code: 'EIO' });
          }
          super.linkExclusiveSync(from, to);
        }
      }
      expect(await run(ctx, ws, 'req-sr-intent', ACTOR_A, {
        kind: 'set_intent', mode: 'running',
      })).toMatchObject({ receiptKind: 'committed' });
      const action: LifecycleAction = {
        kind: 'spawn',
        generationId: null,
        intentRevision: 1,
        options: {
          command: 'node',
          args: ['/fake/daemon-entry.js'],
          logFile: path.join(ws.daemonDir, 'logs', 'daemon.log'),
        },
      };
      const interrupted = await run(
        { ...ctx, fs: new SpawnResultLinkFaultFs({ baseDir: ws.root }) },
        ws, 'req-spawn-2', ACTOR_A, action,
      );
      expect(interrupted).toMatchObject({ receiptKind: 'blocked' });
      expect(spawnDetached).toHaveBeenCalledTimes(1);

      const recovered = await run(ctx, ws, 'req-spawn-2', ACTOR_A, action);
      expect(recovered).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'spawn', pid: 6401 },
      });
      expect(spawnDetached).toHaveBeenCalledTimes(1);

    });
  });

  it('keeps a prepared spawn without persisted identity unresolved and never spawns again', async () => {
    await withWorkspace('spawn-prepared', async ws => {
      const spawnDetached = vi.fn(async () => {
        throw new Error('synthetic spawn interruption');
      });
      class SpawnResultLinkFaultFs extends NodeFileSystem {
        override linkExclusiveSync(from: string, to: string): void {
          if (String(to).includes(`${path.sep}spawn_os${path.sep}result.json`)) {
            throw Object.assign(new Error('synthetic spawn result link failure'), { code: 'EIO' });
          }
          super.linkExclusiveSync(from, to);
        }
      }
      expect(await run({ ...ws.ctx, spawnDetached }, ws, 'req-sp-prepared-intent', ACTOR_A, {
        kind: 'set_intent', mode: 'running',
      })).toMatchObject({ receiptKind: 'committed' });
      const action: LifecycleAction = {
        kind: 'spawn',
        generationId: null,
        intentRevision: 1,
        options: {
          command: 'node',
          args: ['/fake/daemon-entry.js'],
          logFile: path.join(ws.daemonDir, 'logs', 'daemon.log'),
        },
      };
      const interrupted = await run(
        { ...ws.ctx, fs: new SpawnResultLinkFaultFs({ baseDir: ws.root }), spawnDetached },
        ws, 'req-spawn-prepared', ACTOR_A, action,
      );
      expect(interrupted).toMatchObject({ receiptKind: 'blocked' });
      expect(spawnDetached).toHaveBeenCalledTimes(1);

      const replaySpawn = vi.fn(async () => ({ kind: 'spawned' as const, pid: 6501 }));
      const replay = await run(
        { ...ws.ctx, spawnDetached: replaySpawn },
        ws, 'req-spawn-prepared', ACTOR_A, action,
      );
      expect(replay).toMatchObject({ receiptKind: 'blocked' });
      expect(replay.evidenceId).toContain('spawn_handoff_unresolved');
      expect(replaySpawn).not.toHaveBeenCalled();

    });
  });

  it('activates, retires and updates facts only for the frozen generation', async () => {
    await withWorkspace('generations', async ws => {
      const ctx: ProcessManagerContext = { ...ws.ctx, inspectProcessRef: aliveProbe() };
      await createSpawningGeneration(ctx, ws, 'gen-active', 6601);
      expect(await run(ctx, ws, 'req-gen-intent', ACTOR_A, {
        kind: 'set_intent', mode: 'running',
      })).toMatchObject({ receiptKind: 'committed', intent: { revision: 1, mode: 'running' } });

      const activated = await run(ctx, ws, 'req-activate', ACTOR_A, {
        kind: 'activate', generationId: 'gen-active', intentRevision: 1,
      });
      expect(activated).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'activate', generationId: 'gen-active' },
      });
      expect(fs.existsSync(path.join(getActiveDir(ws.daemonDir), GENERATION_FILE))).toBe(true);

      const factAction: LifecycleAction = {
        kind: 'update_fact', generationId: 'gen-active', intentRevision: 1, fact: '{"ready":true}',
      };
      expect(await run(ctx, ws, 'req-fact', ACTOR_A, factAction)).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'fact', result: 'written' },
      });
      const factBytes = fs.readFileSync(path.join(getActiveDir(ws.daemonDir), 'business.json'), 'utf8');
      expect(factBytes).toBe('{"ready":true}');
      expect(await run(ctx, ws, 'req-fact-replay', ACTOR_B, factAction)).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'fact', result: 'already_applied' },
      });
      expect(fs.readFileSync(path.join(getActiveDir(ws.daemonDir), 'business.json'), 'utf8'))
        .toBe(factBytes);

      const goneCtx: ProcessManagerContext = { ...ws.ctx, inspectProcessRef: goneProbe() };
      expect(await run(goneCtx, ws, 'req-retire', ACTOR_A, {
        kind: 'retire', generationId: 'gen-active', intentRevision: 1,
      })).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'retire', result: 'retired' },
      });
      expect(fs.existsSync(getRetiredDirFor(ws.daemonDir, 'gen-active'))).toBe(true);

      expect(await run(ctx, ws, 'req-retire-again', ACTOR_B, {
        kind: 'retire', generationId: 'gen-active', intentRevision: 1,
      })).toMatchObject({
        receiptKind: 'completed',
        outcome: { kind: 'retire', result: 'already_retired' },
      });

    });
  });

  it('keeps lifecycle action types and entrypoints out of the PM barrel', () => {
    expect('executeLifecycleAction' in pmBarrel).toBe(false);
    expect('LifecycleAction' in pmBarrel).toBe(false);
    expect('HeldOperation' in pmBarrel).toBe(false);
  });
});
