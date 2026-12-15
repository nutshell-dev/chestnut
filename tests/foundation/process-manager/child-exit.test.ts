import * as path from 'node:path';
import * as fsPromises from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import { FAKE_LIVE_PID } from '../../helpers/test-pids.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import type { ProcessRef } from '../../../src/foundation/process-exec/index.js';
import { encodeProcessEvidence } from '../../../src/foundation/process-exec/process-evidence.js';
import {
  publishChildExit,
  readChildExits,
} from '../../../src/foundation/process-manager/child-exit.js';
import { claimOperation } from '../../../src/foundation/process-manager/operation-authority.js';
import { stopProcess } from '../../../src/foundation/process-manager/stop.js';
import {
  GENERATION_FILE,
  PID_FILE,
  READY_FILE,
  getActiveDir,
  getRetiredDirFor,
} from '../../../src/foundation/process-manager/generation.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { installLegacyProcessRefInspector } from '../../helpers/process-ref-inspector.js';
import { ownerComplete, ownerProgress, primeIntent } from '../../helpers/process-owner.js';

const GENERATION_ID = 'gen-exit';
const EXIT_REF = 'child-ref-exit' as unknown as ProcessRef;

interface Workspace {
  readonly tempDir: string;
  readonly nodeFs: FileSystem;
  readonly daemonDir: ReturnType<typeof testClawDaemonDir>;
  readonly ctx: ProcessManagerContext;
  readonly events: readonly string[];
  readonly audit: ReturnType<typeof makeAudit>['audit'];
}

let workspaces: Workspace[] = [];

async function makeWorkspace(label: string): Promise<Workspace> {
  const tempDir = await createTrackedTempDir(`child-exit-${label}-`);
  const nodeFs = createNoFsyncFileSystem(tempDir);
  const daemonDir = testClawDaemonDir(tempDir, label);
  const { audit, events } = makeAudit();
  const ctx: ProcessManagerContext = { fs: nodeFs, audit };
  const workspace: Workspace = { tempDir, nodeFs, daemonDir, ctx, events, audit };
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

function exitFact(cause = 'sigterm', unfinished: readonly string[] = ['session:pending']) {
  return {
    generationId: GENERATION_ID,
    processRef: EXIT_REF,
    cause,
    requestedAt: '2026-11-29T00:00:00.000Z',
    unfinishedEvidenceIds: unfinished,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  const current = workspaces;
  workspaces = [];
  for (const workspace of current) await cleanupTempDir(workspace.tempDir);
});

describe('phase 2280 B04: child exit facts', () => {
  it('publishes idempotently and blocks a conflicting exit fact', async () => {
    const { ctx, daemonDir } = await makeWorkspace('publish');
    const first = await publishChildExit(ctx, daemonDir, exitFact());
    expect(first).toMatchObject({ kind: 'published', generationId: GENERATION_ID });
    const repeat = await publishChildExit(ctx, daemonDir, {
      ...exitFact(),
      requestedAt: '2026-11-29T00:00:05.000Z',
    });
    expect(repeat).toEqual(first);

    const conflict = await publishChildExit(ctx, daemonDir, exitFact('uncaughtException'));
    expect(conflict).toMatchObject({ kind: 'blocked', stage: 'conflict' });

    const exits = readChildExits(ctx, daemonDir, GENERATION_ID);
    expect(exits.kind).toBe('ok');
    if (exits.kind !== 'ok') return;
    expect(exits.facts).toHaveLength(1);
    expect(exits.facts[0].cause).toBe('sigterm');
    expect(exits.facts[0].unfinishedEvidenceIds).toEqual(['session:pending']);
  });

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

    const published = await publishChildExit(ctx, daemonDir, exitFact());
    expect(published.kind).toBe('published');
    expect(nodeFs.readSync(path.join(opsDir, 'claims', '1.json'))).toBe(claimBytes);
  });

  it('does not affect another generation slot or revive a retired one', async () => {
    const { ctx, daemonDir, nodeFs } = await makeWorkspace('isolation');
    await writeActiveGeneration(daemonDir, 'gen-current', FAKE_LIVE_PID);
    const published = await publishChildExit(ctx, daemonDir, {
      ...exitFact(),
      generationId: 'gen-old',
    });
    expect(published.kind).toBe('published');
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(true);
    expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, 'gen-old'))).toBe(false);
    expect(readChildExits(ctx, daemonDir, 'gen-current').kind).toBe('none');
  });

  it('is consumed by stop as evidence but never replaces the technical gone observation', async () => {
    const workspace = await makeWorkspace('stop-consumes');
    const { daemonDir, nodeFs, audit, events } = workspace;
    // Production establishes the resource + stopped intent before any generation.
    await primeIntent(workspace.ctx, daemonDir, 'stopped');
    await writeActiveGeneration(daemonDir, GENERATION_ID, FAKE_LIVE_PID);
    const published = await publishChildExit(workspace.ctx, daemonDir, exitFact());
    expect(published.kind).toBe('published');

    const begin = vi.fn(() => ownerProgress());
    const advance = vi.fn(async () => ownerComplete('gone'));
    const ctx = installLegacyProcessRefInspector({
      fs: nodeFs,
      audit,
      l1IsAlive: () => true,
      beginTermination: begin,
      advanceTermination: advance,
      sleep: async () => {},
    });

    const result = await stopProcess(ctx, daemonDir);
    expect(result).toEqual({ kind: 'stopped', pid: FAKE_LIVE_PID, via: 'confirmed_gone' });
    // The exit input is evidence only; L1 steps still drive the technical gone.
    expect(begin).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);
    expect(events.some(event => event.includes('child_exit_facts=1'))).toBe(true);
    expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, GENERATION_ID))).toBe(true);
  });
});

beforeEach(() => {
  workspaces = [];
});
