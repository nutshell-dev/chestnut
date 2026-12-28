import * as path from 'node:path';
import * as fsPromises from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import { FAKE_LIVE_PID } from '../../helpers/test-pids.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import { captureOwnedProcessRef, type ProcessRef } from '../../../src/foundation/process-exec/index.js';
import {
  publishChildExit,
  readChildExits,
} from '../../../src/foundation/process-manager/child-exit.js';
import { claimOperation } from '../../../src/foundation/process-manager/operation-authority.js';
import { stopProcess } from '../../../src/foundation/process-manager/stop.js';
import { requestRunMode } from '../../../src/foundation/process-manager/run-intent.js';
import { getRunIntentPath } from '../../../src/foundation/process-manager/paths.js';
import {
  GENERATION_FILE,
  PID_FILE,
  READY_FILE,
  getActiveDir,
  getRetiredDirFor,
  getSpawningDir,
} from '../../../src/foundation/process-manager/generation.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { ownerComplete, ownerProgress, primeIntent } from '../../helpers/process-owner.js';

const GENERATION_ID = 'gen-exit';

interface Workspace {
  readonly tempDir: string;
  readonly auditDir: string;
  readonly nodeFs: NodeFileSystem;
  readonly auditFs: NodeFileSystem;
  readonly daemonDir: ReturnType<typeof testClawDaemonDir>;
  readonly ctx: ProcessManagerContext;
  readonly audit: ConfirmedAuditLog;
  readonly reader: AuditReader;
}

let workspaces: Workspace[] = [];

async function makeWorkspace(label: string): Promise<Workspace> {
  const tempDir = await createTrackedTempDir(`child-exit-${label}-data-`);
  const auditDir = await createTrackedTempDir(`child-exit-${label}-audit-`);
  const nodeFs = new NodeFileSystem({ baseDir: tempDir });
  const auditFs = new NodeFileSystem({ baseDir: auditDir });
  const daemonDir = testClawDaemonDir(tempDir, label);
  const audit = createAuditWriter(auditFs, 'audit.tsv', null);
  const reader = createAuditReader(auditFs, 'audit.tsv');
  const ctx: ProcessManagerContext = { fs: nodeFs, audit };
  const workspace: Workspace = { tempDir, auditDir, nodeFs, auditFs, daemonDir, ctx, audit, reader };
  workspaces.push(workspace);
  return workspace;
}

async function writeActiveGeneration(
  daemonDir: string,
  generationId: string,
  pid: number,
): Promise<void> {
  const dir = getActiveDir(daemonDir);
  await fsPromises.mkdir(dir, { recursive: true });
  const record = {
    schema_version: 1,
    generation_id: generationId,
    daemon_dir: daemonDir,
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

function selfProcessRef(): ProcessRef {
  const captured = captureOwnedProcessRef(process.pid);
  if (captured.kind !== 'captured') throw new Error(`capture self failed: ${captured.kind}`);
  return captured.value;
}

function exitFact(processRef: ProcessRef, cause = 'sigterm', unfinished: readonly string[] = ['session:pending']) {
  return {
    generationId: GENERATION_ID,
    processRef,
    cause,
    requestedAt: '2026-11-29T00:00:00.000Z',
    unfinishedEvidenceIds: unfinished,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  const current = workspaces;
  workspaces = [];
  for (const workspace of current) {
    workspace.reader.close();
    const outcome = workspace.audit.disposeWithOutcome();
    expect(outcome.observations.every((o) => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(workspace.tempDir);
    await cleanupTempDir(workspace.auditDir);
  }
});

describe('phase 2280 B04: child exit facts', () => {
  // @verifies ProcessManager-CHILD-FACTS
  it('publishes idempotently and blocks a conflicting exit fact without overwriting bytes', async () => {
    const { ctx, daemonDir, nodeFs } = await makeWorkspace('publish');
    const ref = selfProcessRef();
    const first = await publishChildExit(ctx, daemonDir, exitFact(ref));
    expect(first).toMatchObject({ kind: 'published', generationId: GENERATION_ID });
    if (first.kind !== 'published') return;

    const exitsDir = path.join(daemonDir, 'status', 'process', 'exits', GENERATION_ID);
    const exitFile = path.join(exitsDir, `${first.identityDigest}.json`);
    const originalBytes = nodeFs.readSync(exitFile);

    const repeat = await publishChildExit(ctx, daemonDir, {
      ...exitFact(ref),
      requestedAt: '2026-11-29T00:00:05.000Z',
    });
    expect(repeat).toEqual(first);
    expect(nodeFs.readSync(exitFile)).toBe(originalBytes);

    const conflict = await publishChildExit(ctx, daemonDir, exitFact(ref, 'uncaughtException'));
    expect(conflict).toMatchObject({ kind: 'blocked', stage: 'conflict' });
    expect(nodeFs.readSync(exitFile)).toBe(originalBytes);

    const exits = readChildExits(ctx, daemonDir, GENERATION_ID);
    expect(exits.kind).toBe('ok');
    if (exits.kind !== 'ok') return;
    expect(exits.facts).toHaveLength(1);
    expect(exits.facts[0].cause).toBe('sigterm');
    expect(exits.facts[0].unfinishedEvidenceIds).toEqual(['session:pending']);
  });

  // @verifies ProcessManager-CHILD-FACTS
  it('publishes without taking or waiting for the terminator operation authority', async () => {
    const { ctx, daemonDir, nodeFs } = await makeWorkspace('no-authority');
    const opsDir = path.join(daemonDir, 'status', 'process', 'operations');
    const claim = claimOperation(nodeFs, opsDir, {
      requestId: 'req-terminator',
      sequence: 1,
      actorRef: 'terminator',
      previousCompletionDigest: null,
    });
    expect(claim.kind).toBe('claimed');
    const claimBytes = nodeFs.readSync(path.join(opsDir, 'claims', '1.json'));

    const published = await publishChildExit(ctx, daemonDir, exitFact(selfProcessRef()));
    expect(published.kind).toBe('published');
    expect(nodeFs.readSync(path.join(opsDir, 'claims', '1.json'))).toBe(claimBytes);
  });

  // @verifies ProcessManager-CHILD-FACTS
  it('never rewrites run-intent.json bytes or generation slots when publishing exit facts', async () => {
    const { ctx, daemonDir, nodeFs } = await makeWorkspace('intent-untouched');
    nodeFs.ensureDirSync(daemonDir);
    expect((await requestRunMode(ctx, daemonDir, 'running')).kind).toBe('committed');
    await writeActiveGeneration(daemonDir, 'gen-current', process.pid);
    const genPath = path.join(getActiveDir(daemonDir), GENERATION_FILE);
    const pidPath = path.join(getActiveDir(daemonDir), PID_FILE);
    const genBytesBefore = nodeFs.readSync(genPath);
    const pidBytesBefore = nodeFs.readSync(pidPath);
    const intentPath = getRunIntentPath(daemonDir);
    const ref = selfProcessRef();

    for (const mode of ['running', 'stopped'] as const) {
      const committed = await requestRunMode(ctx, daemonDir, mode);
      expect(committed.kind).toBe('committed');
      const intentBytesBefore = nodeFs.readSync(intentPath);

      const published = await publishChildExit(ctx, daemonDir, {
        ...exitFact(ref),
        generationId: GENERATION_ID,
      });
      expect(published.kind).toBe('published');
      expect(nodeFs.readSync(intentPath)).toBe(intentBytesBefore);
    }

    expect(nodeFs.readSync(genPath)).toBe(genBytesBefore);
    expect(nodeFs.readSync(pidPath)).toBe(pidBytesBefore);
    expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
    expect(readChildExits(ctx, daemonDir, GENERATION_ID).kind).toBe('ok');
  });

  // @verifies ProcessManager-CHILD-FACTS
  it('does not affect another generation slot or revive a retired one', async () => {
    const { ctx, daemonDir, nodeFs } = await makeWorkspace('isolation');
    await writeActiveGeneration(daemonDir, 'gen-current', process.pid);
    const activeGenPath = path.join(getActiveDir(daemonDir), GENERATION_FILE);
    const activeGenBytes = nodeFs.readSync(activeGenPath);

    const published = await publishChildExit(ctx, daemonDir, {
      ...exitFact(selfProcessRef()),
      generationId: 'gen-old',
    });
    expect(published.kind).toBe('published');
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(true);
    expect(nodeFs.readSync(activeGenPath)).toBe(activeGenBytes);
    expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, 'gen-old'))).toBe(false);
    expect(readChildExits(ctx, daemonDir, 'gen-current').kind).toBe('none');
  });

  it('is consumed by stop as evidence but never replaces the technical gone observation', async () => {
    const workspace = await makeWorkspace('stop-consumes');
    const { daemonDir, nodeFs } = workspace;
    // Production establishes the resource + stopped intent before any generation.
    await primeIntent(workspace.ctx, daemonDir, 'stopped');
    await writeActiveGeneration(daemonDir, GENERATION_ID, FAKE_LIVE_PID);
    const published = await publishChildExit(workspace.ctx, daemonDir, exitFact(selfProcessRef()));
    expect(published.kind).toBe('published');

    const begin = vi.fn(() => ownerProgress());
    const advance = vi.fn(async () => ownerComplete('gone'));
    const ctx: ProcessManagerContext = {
      ...workspace.ctx,
      beginTermination: begin,
      advanceTermination: advance,
      sleep: async () => {},
    };

    const result = await stopProcess(ctx, daemonDir);
    expect(result).toEqual({ kind: 'stopped', pid: FAKE_LIVE_PID, via: 'confirmed_gone' });
    // The exit input is evidence only; L1 steps still drive the technical gone.
    expect(begin).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);
    const rows: Array<[string, ...string[]]> = [];
    for await (const rec of workspace.reader.read()) rows.push([rec.type, ...rec.cols]);
    expect(rows.some(([, ...cols]) => cols.includes('child_exit_facts=1'))).toBe(true);
    expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, GENERATION_ID))).toBe(true);
  });
});

beforeEach(() => {
  workspaces = [];
});
