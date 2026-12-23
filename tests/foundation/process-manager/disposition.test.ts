import * as path from 'node:path';
import * as fsPromises from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { WAIT_FOR_DEFAULT_POLL_MS } from '../../helpers/test-timeouts.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import { makeProcessRefCaptureForTest } from '../../helpers/process-ref-inspector.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import type { ProcessEvidence } from '../../../src/foundation/process-exec/index.js';
import { encodeProcessEvidence } from '../../../src/foundation/process-exec/process-evidence.js';
import type {
  TerminationCheckpoint,
  TerminationStep,
} from '../../../src/foundation/process-exec/termination-step.js';
import {
  collectOwnedDispositionTargets,
  reconcileOwnedProcesses,
} from '../../../src/foundation/process-manager/disposition.js';
import {
  newProcessGeneration,
  prepareGeneration,
  commitSpawning,
  writeChildPid,
  retireGeneration,
  GENERATION_FILE,
  PID_FILE,
  READY_FILE,
  getActiveDir,
  getRetiredDirFor,
} from '../../../src/foundation/process-manager/generation.js';
import {
  getOperationRequestPath,
  getOperationStepPath,
  readOperationRecovery,
} from '../../../src/foundation/process-manager/operation-records.js';
import { getOperationsDir } from '../../../src/foundation/process-manager/paths.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { ensureResourceState } from '../../../src/foundation/process-manager/resource-state.js';

const TIMING = { graceMs: 10, confirmMs: 10, pollIntervalMs: 1 };

function evidence(tag: string): ProcessEvidence {
  return encodeProcessEvidence(Date.now(), [{ operation: 'test', outcome: tag }]);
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

interface Workspace {
  readonly tempDir: string;
  readonly nodeFs: FileSystem;
  readonly daemonDir: ReturnType<typeof testClawDaemonDir>;
  readonly ctx: ProcessManagerContext;
}

let current: Workspace | undefined;

async function makeWorkspace(label: string): Promise<Workspace> {
  const tempDir = await createTrackedTempDir(`disposition-${label}-`);
  const nodeFs = createNoFsyncFileSystem(tempDir);
  const daemonDir = testClawDaemonDir(tempDir, label);
  const { audit } = makeAudit();
  nodeFs.ensureDirSync(daemonDir);
  expect(ensureResourceState(nodeFs, daemonDir, {
    sourceEvidence: { suite: 'disposition' },
  })).toMatchObject({ kind: 'ready' });
  const workspace = { tempDir, nodeFs, daemonDir, ctx: { fs: nodeFs, audit } };
  current = workspace;
  return workspace;
}

async function retireOwnedGeneration(
  workspace: Workspace,
  generationId: string,
  pid: number,
  processRef?: string,
): Promise<void> {
  const record = newProcessGeneration(workspace.ctx, workspace.daemonDir);
  record.generation_id = generationId;
  prepareGeneration(workspace.ctx, record);
  expect(commitSpawning(workspace.ctx, record).kind).toBe('committed');
  const child = await writeChildPid(
    workspace.ctx,
    record,
    pid,
    undefined,
    processRef as never,
  );
  expect(child.kind).toBe('written');
  expect(retireGeneration(
    workspace.ctx,
    workspace.daemonDir,
    { generationId },
    'stopped',
    'spawning',
  ).kind).toBe('retired');
}

async function writeActiveGeneration(
  workspace: Workspace,
  generationId: string,
  pid: number,
): Promise<void> {
  const dir = getActiveDir(workspace.daemonDir);
  await fsPromises.mkdir(dir, { recursive: true });
  const record = {
    schema_version: 1,
    generation_id: generationId,
    daemon_dir: workspace.daemonDir,
    parent_pid: process.pid,
    created_at: new Date().toISOString(),
  };
  await fsPromises.writeFile(path.join(dir, GENERATION_FILE), JSON.stringify(record), 'utf8');
  const pidRecord = {
    schema_version: 1,
    generation_id: generationId,
    pid,
    created_at: new Date().toISOString(),
  };
  await fsPromises.writeFile(path.join(dir, PID_FILE), JSON.stringify(pidRecord), 'utf8');
  await fsPromises.writeFile(path.join(dir, READY_FILE), JSON.stringify(pidRecord), 'utf8');
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (current !== undefined) await cleanupTempDir(current.tempDir);
  current = undefined;
});

describe('phase 2280 B05: owned disposition', () => {
  it('selects only this resource generation records and never a spawning competitor', async () => {
    const workspace = await makeWorkspace('selection');
    const refA = makeProcessRefCaptureForTest(4101, 'Tue Nov 10 13:27:59 2026').value;
    await retireOwnedGeneration(workspace, 'gen-retired-a', 4101, refA);
    await retireOwnedGeneration(workspace, 'gen-retired-legacy', 4102);

    const record = newProcessGeneration(workspace.ctx, workspace.daemonDir);
    record.generation_id = 'gen-spawning';
    prepareGeneration(workspace.ctx, record);
    expect(commitSpawning(workspace.ctx, record).kind).toBe('committed');
    expect((await writeChildPid(workspace.ctx, record, 4103)).kind).toBe('written');

    const retired = collectOwnedDispositionTargets(workspace.ctx, workspace.daemonDir, 'retired');
    expect(retired.targets.map(target => target.generationId).sort())
      .toEqual(['gen-retired-a', 'gen-retired-legacy']);
    expect(retired.targets.every(target => target.location === 'retired')).toBe(true);
    expect(retired.problems).toEqual([]);

    await writeActiveGeneration(workspace, 'gen-active', 4104);
    const all = collectOwnedDispositionTargets(workspace.ctx, workspace.daemonDir, 'all');
    expect(all.targets.some(target => target.generationId === 'gen-active')).toBe(true);
    expect(all.targets.some(target => target.generationId === 'gen-spawning')).toBe(false);
  });

  it('persists one record per technical step and follows the returned wait', async () => {
    const workspace = await makeWorkspace('stepwise');
    const ref = makeProcessRefCaptureForTest(4201, 'Tue Nov 10 13:27:59 2026').value;
    await retireOwnedGeneration(workspace, 'gen-stepwise', 4201, ref);

    const begin = vi.fn(() => progress('cp-1', { kind: 'advance' }));
    const advance = vi.fn()
      .mockResolvedValueOnce({
        kind: 'progress',
        checkpoint: 'cp-2' as TerminationCheckpoint,
        next: { kind: 'wait' as const, atMs: Date.now() + WAIT_FOR_DEFAULT_POLL_MS },
        evidence: evidence('wait'),
      })
      .mockResolvedValueOnce(complete('cp-3', 'gone'));
    const sleep = vi.fn(async () => {});

    const receipt = await reconcileOwnedProcesses(workspace.ctx, workspace.daemonDir, {
      cause: 'requested_stop',
      timing: TIMING,
      adapters: { begin, advance, sleep, now: () => Date.now() },
    });

    expect(receipt.kind).toBe('complete');
    expect(receipt.targets).toEqual([{
      generationId: 'gen-stepwise',
      outcome: 'gone',
      evidenceId: expect.stringContaining('step:'),
    }]);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);

    const opsDir = getOperationsDir(workspace.daemonDir);
    const recovery = readOperationRecovery(workspace.nodeFs, opsDir, receipt.requestId);
    expect(recovery.kind).toBe('ok');
    if (recovery.kind !== 'ok') return;
    expect(workspace.nodeFs.existsSync(getOperationRequestPath(opsDir, receipt.requestId))).toBe(true);
    const attempt = recovery.targets[0].attempts[0];
    expect(attempt.steps.map(step => step.record.seq)).toEqual([1, 2, 3]);
    expect(attempt.steps.map(step => step.record.returnKind)).toEqual(['progress', 'progress', 'complete']);
    expect(attempt.steps[0].record.previousDigest).toBeNull();
    expect(attempt.steps[1].record.previousDigest).toBe(attempt.steps[0].digest);
    expect(attempt.steps[2].record.previousDigest).toBe(attempt.steps[1].digest);
    expect(recovery.final).toMatchObject({ outcome: 'complete' });
  });

  it('stops driving a target when a step record cannot be published', async () => {
    class StepPublishFaultFs extends NodeFileSystem {
      override linkExclusiveSync(from: string, to: string): void {
        if (String(to).includes(`${path.sep}steps${path.sep}`)) {
          throw new Error('synthetic step publish failure');
        }
        super.linkExclusiveSync(from, to);
      }
    }
    const workspace = await makeWorkspace('publish-fail');
    const faultyFs = new StepPublishFaultFs({ baseDir: workspace.tempDir });
    const faultyCtx: ProcessManagerContext = { ...workspace.ctx, fs: faultyFs };
    const ref = makeProcessRefCaptureForTest(4301, 'Tue Nov 10 13:27:59 2026').value;
    await retireOwnedGeneration(workspace, 'gen-publish-fail', 4301, ref);

    const begin = vi.fn(() => progress('cp-1', { kind: 'advance' }));
    const advance = vi.fn(async () => complete('cp-2', 'gone'));

    const receipt = await reconcileOwnedProcesses(faultyCtx, workspace.daemonDir, {
      cause: 'spawn_cleanup',
      timing: TIMING,
      selection: 'retired',
      adapters: { begin, advance, sleep: async () => {}, now: () => Date.now() },
    });

    expect(receipt.kind).toBe('blocked');
    expect(receipt.targets[0]).toMatchObject({
      generationId: 'gen-publish-fail',
      outcome: 'unknown',
    });
    expect(receipt.targets[0].evidenceId).toContain('step_record_blocked');
    expect(advance).not.toHaveBeenCalled();
    expect(workspace.nodeFs.existsSync(
      getOperationStepPath(getOperationsDir(workspace.daemonDir), receipt.requestId, 'gen-publish-fail', 'attempt-1', 1),
    )).toBe(false);
  });

  it('reports a blocked L1 step as unknown instead of success', async () => {
    const workspace = await makeWorkspace('blocked-step');
    const ref = makeProcessRefCaptureForTest(4401, 'Tue Nov 10 13:27:59 2026').value;
    await retireOwnedGeneration(workspace, 'gen-blocked', 4401, ref);

    const advance = vi.fn(async () => ({
      kind: 'blocked' as const,
      checkpoint: 'cp-2' as TerminationCheckpoint,
      reason: 'identity_unverifiable' as const,
      evidence: evidence('blocked'),
    }));
    const receipt = await reconcileOwnedProcesses(workspace.ctx, workspace.daemonDir, {
      cause: 'requested_stop',
      timing: TIMING,
      adapters: {
        begin: () => progress('cp-1', { kind: 'advance' }),
        advance,
        sleep: async () => {},
      },
    });

    expect(receipt.kind).toBe('blocked');
    expect(receipt.targets[0]).toMatchObject({ outcome: 'unknown' });
    expect(receipt.targets[0].evidenceId).toContain('identity_unverifiable');
    expect(readOperationRecovery(workspace.nodeFs, getOperationsDir(workspace.daemonDir), receipt.requestId))
      .toMatchObject({ kind: 'ok', final: { outcome: 'blocked' } });
  });

  it('keeps per-target outcomes distinct when a sibling target is still alive', async () => {
    const workspace = await makeWorkspace('partial');
    const refA = makeProcessRefCaptureForTest(4501, 'Tue Nov 10 13:27:59 2026').value;
    const refB = makeProcessRefCaptureForTest(4502, 'Tue Nov 10 13:28:00 2026').value;
    await retireOwnedGeneration(workspace, 'gen-gone', 4501, refA);
    await retireOwnedGeneration(workspace, 'gen-alive', 4502, refB);

    const receipt = await reconcileOwnedProcesses(workspace.ctx, workspace.daemonDir, {
      cause: 'requested_stop',
      timing: TIMING,
      adapters: {
        begin: ref => progress(String(ref).includes('4502') ? 'alive' : 'gone', { kind: 'advance' }),
        advance: async input => {
          const checkpoint = input.kind === 'continue' ? String(input.checkpoint) : '';
          return complete('cp-2', checkpoint.includes('alive') ? 'still_alive' : 'gone');
        },
        sleep: async () => {},
      },
    });

    expect(receipt.kind).toBe('blocked');
    expect(receipt.targets).toHaveLength(2);
    expect(receipt.targets.find(target => target.generationId === 'gen-gone'))
      .toMatchObject({ outcome: 'gone' });
    expect(receipt.targets.find(target => target.generationId === 'gen-alive'))
      .toMatchObject({ outcome: 'still_alive' });
    expect(new Set(receipt.targets.map(target => target.evidenceId)).size).toBe(2);
  });

  it('excludes the active owner when the spawn-cleanup selection is retired', async () => {
    const workspace = await makeWorkspace('retired-only');
    await writeActiveGeneration(workspace, 'gen-active', 4601);
    const receipt = await reconcileOwnedProcesses(workspace.ctx, workspace.daemonDir, {
      cause: 'spawn_cleanup',
      selection: 'retired',
      timing: TIMING,
    });
    expect(receipt).toMatchObject({ kind: 'complete', targets: [], summary: 'no owned targets' });
    expect(workspace.nodeFs.existsSync(getOperationRequestPath(
      getOperationsDir(workspace.daemonDir),
      receipt.requestId,
    ))).toBe(false);
    expect(workspace.nodeFs.existsSync(getRetiredDirFor(workspace.daemonDir, 'gen-active'))).toBe(false);
  });

  it.each([
    ['EACCES', 'permission denied'],
    ['EIO', 'synthetic io failure'],
    ['ENOTDIR', 'not a directory'],
  ] as const)('blocks on candidate list failure %s and preserves the original source and error', async (code, message) => {
    const workspace = await makeWorkspace(`candidate-${code.toLowerCase()}`);
    class ListFaultFs extends NodeFileSystem {
      override listSync(
        target: string,
        options?: Parameters<NodeFileSystem['listSync']>[1],
      ): ReturnType<NodeFileSystem['listSync']> {
        if (String(target).includes(`${path.sep}retired`)) {
          throw Object.assign(new Error(message), {
            code,
            path: String(target),
          });
        }
        return super.listSync(target, options);
      }
    }
    const faultFs = new ListFaultFs({ baseDir: workspace.tempDir });
    const begin = vi.fn();
    const receipt = await reconcileOwnedProcesses(
      { fs: faultFs, audit: workspace.ctx.audit },
      workspace.daemonDir,
      {
        cause: 'spawn_cleanup',
        selection: 'retired',
        adapters: { begin },
      },
    );

    expect(receipt.kind).toBe('blocked');
    expect(receipt.targets).toEqual([]);
    expect(receipt.problems).toHaveLength(1);
    expect(receipt.problems?.[0]).toMatchObject({
      reason: 'list_failed',
      source: expect.stringContaining('retired'),
      evidenceId: expect.stringContaining('candidate:'),
    });
    expect(JSON.stringify(receipt.problems?.[0].evidence)).toContain(code);
    expect(begin).not.toHaveBeenCalled();
  });

  it('treats a missing resource identity/root as unknown instead of an empty candidate set', async () => {
    const workspace = await makeWorkspace('root-missing');
    await fsPromises.rm(workspace.daemonDir, { recursive: true, force: true });
    const begin = vi.fn();
    const receipt = await reconcileOwnedProcesses(workspace.ctx, workspace.daemonDir, {
      cause: 'requested_stop',
      adapters: { begin },
    });

    expect(receipt.kind).toBe('blocked');
    expect(receipt.problems).toHaveLength(1);
    expect(receipt.problems?.[0]).toMatchObject({
      reason: 'resource_missing',
      source: workspace.daemonDir,
    });
    expect(receipt.targets).toEqual([]);
    expect(begin).not.toHaveBeenCalled();

    // The candidate collector keeps its own root guard for direct callers.
    const collected = collectOwnedDispositionTargets(workspace.ctx, workspace.daemonDir, 'all');
    expect(collected.problems[0]).toMatchObject({ reason: 'root_missing' });
  });

  it('reports a retired path that is not a directory as unknown', async () => {
    const workspace = await makeWorkspace('retired-file');
    const retiredRoot = path.dirname(getRetiredDirFor(workspace.daemonDir, 'placeholder'));
    await fsPromises.mkdir(path.dirname(retiredRoot), { recursive: true });
    await fsPromises.writeFile(retiredRoot, 'not a directory', 'utf8');

    const begin = vi.fn();
    const receipt = await reconcileOwnedProcesses(workspace.ctx, workspace.daemonDir, {
      cause: 'spawn_cleanup',
      selection: 'retired',
      adapters: { begin },
    });

    expect(receipt.kind).toBe('blocked');
    expect(receipt.problems?.[0]).toMatchObject({
      reason: 'retired_not_directory',
      source: retiredRoot,
    });
    expect(begin).not.toHaveBeenCalled();
  });

  it('reports an unreadable pid fact as unknown without sending a signal', async () => {
    const workspace = await makeWorkspace('pid-malformed');
    const ref = makeProcessRefCaptureForTest(4801, 'Tue Nov 10 13:27:59 2026').value;
    await retireOwnedGeneration(workspace, 'gen-bad-pid', 4801, ref);
    const pidPath = path.join(getRetiredDirFor(workspace.daemonDir, 'gen-bad-pid'), PID_FILE);
    await fsPromises.writeFile(pidPath, '{not-json', 'utf8');

    const begin = vi.fn();
    const receipt = await reconcileOwnedProcesses(workspace.ctx, workspace.daemonDir, {
      cause: 'spawn_cleanup',
      selection: 'retired',
      adapters: { begin },
    });

    expect(receipt.kind).toBe('blocked');
    expect(receipt.problems?.[0]).toMatchObject({ reason: 'pid_read_failed', source: pidPath });
    expect(JSON.stringify(receipt.problems?.[0].evidence)).toContain('parse_failed');
    expect(receipt.targets).toEqual([]);
    expect(begin).not.toHaveBeenCalled();
    expect(workspace.nodeFs.readSync(pidPath)).toBe('{not-json');
  });

  it('keeps a valid target untouched while another generation read fails with EIO', async () => {
    const workspace = await makeWorkspace('candidate-eio-partial');
    const ref = makeProcessRefCaptureForTest(4751, 'Tue Nov 10 13:27:59 2026').value;
    await retireOwnedGeneration(workspace, 'gen-valid-a', 4751, ref);
    const validPidPath = path.join(
      getRetiredDirFor(workspace.daemonDir, 'gen-valid-a'),
      PID_FILE,
    );
    const beforeBytes = workspace.nodeFs.readSync(validPidPath);

    const brokenDir = getRetiredDirFor(workspace.daemonDir, 'gen-broken-b');
    await fsPromises.mkdir(brokenDir, { recursive: true });
    await fsPromises.writeFile(path.join(brokenDir, GENERATION_FILE), '{}', 'utf8');

    class GenerationReadFaultFs extends NodeFileSystem {
      override readSync(relativePath: string): string {
        if (String(relativePath).includes('gen-broken-b')
          && String(relativePath).endsWith(GENERATION_FILE)) {
          throw Object.assign(new Error('synthetic EIO'), {
            code: 'EIO',
            path: String(relativePath),
          });
        }
        return super.readSync(relativePath);
      }
    }
    const faultFs = new GenerationReadFaultFs({ baseDir: workspace.tempDir });
    const begin = vi.fn();
    const receipt = await reconcileOwnedProcesses(
      { fs: faultFs, audit: workspace.ctx.audit },
      workspace.daemonDir,
      { cause: 'spawn_cleanup', selection: 'retired', adapters: { begin } },
    );

    expect(receipt.kind).toBe('blocked');
    expect(receipt.problems?.[0]).toMatchObject({
      reason: 'generation_read_failed',
      source: expect.stringContaining('gen-broken-b'),
    });
    expect(JSON.stringify(receipt.problems?.[0].evidence)).toContain('EIO');
    expect(receipt.targets.find(target => target.generationId === 'gen-valid-a'))
      .toMatchObject({ outcome: 'unknown', evidenceId: expect.stringContaining('not_started') });
    expect(begin).not.toHaveBeenCalled();
    expect(workspace.nodeFs.readSync(validPidPath)).toBe(beforeBytes);
  });

  it('keeps a valid target untouched while another candidate is malformed', async () => {
    const workspace = await makeWorkspace('candidate-partial');
    const ref = makeProcessRefCaptureForTest(4701, 'Tue Nov 10 13:27:59 2026').value;
    await retireOwnedGeneration(workspace, 'gen-valid', 4701, ref);
    const validPidPath = path.join(
      getRetiredDirFor(workspace.daemonDir, 'gen-valid'),
      PID_FILE,
    );
    const beforeBytes = workspace.nodeFs.readSync(validPidPath);

    const brokenDir = getRetiredDirFor(workspace.daemonDir, 'gen-broken');
    await fsPromises.mkdir(brokenDir, { recursive: true });

    const begin = vi.fn();
    const receipt = await reconcileOwnedProcesses(workspace.ctx, workspace.daemonDir, {
      cause: 'spawn_cleanup',
      selection: 'retired',
      adapters: { begin },
    });

    expect(receipt.kind).toBe('blocked');
    expect(receipt.problems?.[0]).toMatchObject({
      reason: 'generation_malformed',
      source: expect.stringContaining('gen-broken'),
    });
    expect(receipt.targets.find(target => target.generationId === 'gen-valid'))
      .toMatchObject({ outcome: 'unknown', evidenceId: expect.stringContaining('not_started') });
    expect(begin).not.toHaveBeenCalled();
    expect(workspace.nodeFs.readSync(validPidPath)).toBe(beforeBytes);
  });
});
