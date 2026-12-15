/**
 * stop.ts — owner-session stop contract (phase 2280 E05).
 *
 * The public stop resolves the current owner only to freeze a target, then
 * disposes it stepwise inside one claim session. These tests never signal a real
 * process: L1 begin/advance are constructor-fixed fakes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fsPromises from 'fs/promises';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { stopProcess } from '../../../src/foundation/process-manager/stop.js';
import { makeAudit } from '../../helpers/audit.js';
import { PROCESS_MANAGER_AUDIT_EVENTS } from '../../../src/foundation/process-manager/audit-events.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import {
  ownerBlocked,
  ownerComplete,
  ownerProgress,
  primeIntent,
} from '../../helpers/process-owner.js';
import {
  GENERATION_FILE,
  PID_FILE,
  READY_FILE,
  getActiveDir,
  getRetiredDirFor,
  getStopIntentsDir,
  getSpawningDir,
} from '../../../src/foundation/process-manager/generation.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import { makeProcessRefCaptureForTest } from '../../helpers/process-ref-inspector.js';

const PID = 518001;

async function writeGeneration(
  daemonDir: string,
  source: 'spawning' | 'active',
  generationId: string,
  pid?: number,
): Promise<void> {
  const dir = source === 'spawning' ? getSpawningDir(daemonDir) : getActiveDir(daemonDir);
  await fsPromises.mkdir(dir, { recursive: true });
  const ref = pid !== undefined
    ? makeProcessRefCaptureForTest(pid, 'Tue Nov 10 13:27:59 2026').value
    : undefined;
  const record = {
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
    ...(ref !== undefined ? { process_ref: ref } : {}),
    created_at: new Date().toISOString(),
  };
  await fsPromises.writeFile(path.join(dir, GENERATION_FILE), JSON.stringify(record), 'utf-8');
  if (pid !== undefined) {
    await fsPromises.writeFile(path.join(dir, PID_FILE), JSON.stringify(pidRecord), 'utf-8');
    if (source === 'active') {
      await fsPromises.writeFile(path.join(dir, READY_FILE), JSON.stringify(pidRecord), 'utf-8');
    }
  }
}

interface Fixture {
  readonly ctx: ProcessManagerContext;
  readonly auditEvents: Array<[string, ...(string | number)[]]>;
}

function makeCtx(baseDir: string, seams: Partial<ProcessManagerContext>): Fixture {
  const { audit, events } = makeAudit();
  return {
    ctx: { fs: createNoFsyncFileSystem(baseDir), audit, ...seams },
    auditEvents: events as Array<[string, ...(string | number)[]]>,
  };
}

describe('stopProcess owner-session contract (phase 2280 E05)', () => {
  let tempDir: string;
  let nodeFs: FileSystem;
  let daemonDir: ReturnType<typeof testClawDaemonDir>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    tempDir = await createTrackedTempDir('stop-owner-');
    nodeFs = createNoFsyncFileSystem(tempDir);
    daemonDir = testClawDaemonDir(tempDir, 'claw-stop');
    await fsPromises.mkdir(daemonDir, { recursive: true });
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('disposes the frozen active generation stepwise and retires it', async () => {
    const begin = vi.fn(() => ownerProgress());
    const advance = vi.fn(async () => ownerComplete('gone'));
    const { ctx, auditEvents } = makeCtx(tempDir, {
      beginTermination: begin,
      advanceTermination: advance,
      sleep: async () => {},
    });
    await primeIntent(ctx, daemonDir, 'stopped');
    await writeGeneration(daemonDir, 'active', 'gen-active', PID);

    const outcome = await stopProcess(ctx, daemonDir);
    expect(outcome).toEqual({ kind: 'stopped', pid: PID, via: 'confirmed_gone' });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);
    expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, 'gen-active'))).toBe(true);
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(false);
    const stopped = auditEvents.find(([type]) => type === PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_STOPPED);
    expect(stopped).toEqual(expect.arrayContaining([
      `pid=${PID}`,
      'via=confirmed_gone',
      'from=active',
    ]));
  });

  it('records an immutable stop intent for a spawning generation without signalling', async () => {
    const begin = vi.fn(() => ownerProgress());
    const advance = vi.fn(async () => ownerComplete('gone'));
    const { ctx } = makeCtx(tempDir, { beginTermination: begin, advanceTermination: advance });
    await primeIntent(ctx, daemonDir, 'stopped');
    await writeGeneration(daemonDir, 'spawning', 'gen-spawning');

    const outcome = await stopProcess(ctx, daemonDir);
    expect(outcome).toEqual({ kind: 'intent_recorded' });
    expect(begin).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(true);
    expect(await fsPromises.readdir(getStopIntentsDir(daemonDir))).toHaveLength(1);
  });

  it('returns not_running when no generation exists and never signals', async () => {
    const begin = vi.fn(() => ownerProgress());
    const advance = vi.fn(async () => ownerComplete('gone'));
    const { ctx } = makeCtx(tempDir, { beginTermination: begin, advanceTermination: advance });
    await primeIntent(ctx, daemonDir, 'stopped');

    await expect(stopProcess(ctx, daemonDir)).resolves.toEqual({ kind: 'not_running' });
    expect(begin).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
  });

  it('fails closed when no explicit run intent exists', async () => {
    await writeGeneration(daemonDir, 'active', 'gen-active', PID);
    const begin = vi.fn(() => ownerProgress());
    const { ctx } = makeCtx(tempDir, { beginTermination: begin });

    const outcome = await stopProcess(ctx, daemonDir);
    expect(outcome).toMatchObject({ kind: 'failed', stage: 'target_lookup' });
    expect(begin).not.toHaveBeenCalled();
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(true);
  });

  it('freezes the revision observed at request time', async () => {
    // Stale expected-generation/revision rejection belongs to the explicit
    // stopGeneration contract (run-intent R3 tests). The stop-current capability
    // freezes the revision it observes and disposes that exact generation.
    const begin = vi.fn(() => ownerProgress());
    const advance = vi.fn(async () => ownerComplete('gone'));
    const { ctx } = makeCtx(tempDir, {
      beginTermination: begin,
      advanceTermination: advance,
      sleep: async () => {},
    });
    await primeIntent(ctx, daemonDir, 'stopped');
    await writeGeneration(daemonDir, 'active', 'gen-active', PID);
    const revision = await primeIntent(ctx, daemonDir, 'running');

    const outcome = await stopProcess(ctx, daemonDir);
    expect(revision).toBe(2);
    expect(outcome).toEqual({ kind: 'stopped', pid: PID, via: 'confirmed_gone' });
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it('reports a surviving process without retiring the generation', async () => {
    const { ctx } = makeCtx(tempDir, {
      beginTermination: vi.fn(() => ownerProgress()),
      advanceTermination: vi.fn(async () => ownerComplete('still_alive')),
      sleep: async () => {},
    });
    await primeIntent(ctx, daemonDir, 'stopped');
    await writeGeneration(daemonDir, 'active', 'gen-alive', PID);

    const outcome = await stopProcess(ctx, daemonDir);
    expect(outcome).toMatchObject({ kind: 'failed', stage: 'survived_sigkill' });
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(true);
    expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, 'gen-alive'))).toBe(false);
  });

  it('keeps the generation when the L1 step cannot verify identity', async () => {
    const { ctx } = makeCtx(tempDir, {
      beginTermination: vi.fn(() => ownerProgress()),
      advanceTermination: vi.fn(async () => ownerBlocked()),
      sleep: async () => {},
    });
    await primeIntent(ctx, daemonDir, 'stopped');
    await writeGeneration(daemonDir, 'active', 'gen-unknown', PID);

    const outcome = await stopProcess(ctx, daemonDir);
    expect(outcome).toMatchObject({ kind: 'failed', stage: 'target_lookup' });
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(true);
    expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, 'gen-unknown'))).toBe(false);
  });

  it('treats an already-retired target as not running', async () => {
    const begin = vi.fn(() => ownerProgress());
    const { ctx } = makeCtx(tempDir, { beginTermination: begin });
    await primeIntent(ctx, daemonDir, 'stopped');
    await fsPromises.mkdir(getRetiredDirFor(daemonDir, 'gen-gone'), { recursive: true });

    await expect(stopProcess(ctx, daemonDir)).resolves.toEqual({ kind: 'not_running' });
    expect(begin).not.toHaveBeenCalled();
  });

  it('is idempotent: a second stop after retirement signals nothing', async () => {
    const begin = vi.fn(() => ownerProgress());
    const advance = vi.fn(async () => ownerComplete('gone'));
    const { ctx } = makeCtx(tempDir, { beginTermination: begin, advanceTermination: advance, sleep: async () => {} });
    await primeIntent(ctx, daemonDir, 'stopped');
    await writeGeneration(daemonDir, 'active', 'gen-once', PID);

    await expect(stopProcess(ctx, daemonDir)).resolves.toEqual({
      kind: 'stopped', pid: PID, via: 'confirmed_gone',
    });
    begin.mockClear();
    advance.mockClear();
    await expect(stopProcess(ctx, daemonDir)).resolves.toEqual({ kind: 'not_running' });
    expect(begin).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
  });
});
