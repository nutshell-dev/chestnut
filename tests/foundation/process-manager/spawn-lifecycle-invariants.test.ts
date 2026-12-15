/**
 * spawn lifecycle invariants — owner-session contract (phase 2280 E05).
 *
 * Spawn requires a durable running intent; the OS handoff is persisted before
 * the session completes, readiness is awaited only after authority is released,
 * and failed boots are disposed through the same stepwise stop/retire actions.
 * No real child process is started: spawnDetached and L1 termination are fakes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fsPromises from 'fs/promises';
import { randomUUID } from 'crypto';

import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { spawnProcess } from '../../../src/foundation/process-manager/spawn.js';
import {
  ProcessOwnedActionError,
  ProcessOrphanCleanupError,
  ProcessSpawnConflictError,
} from '../../../src/foundation/process-manager/index.js';
import { PROCESS_MANAGER_AUDIT_EVENTS } from '../../../src/foundation/process-manager/audit-events.js';
import { writeActiveGenerationSync } from '../../helpers/generation-fixtures.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import { FAKE_LIVE_PID } from '../../helpers/test-pids.js';
import {
  installLegacyProcessRefInspector,
  makeProcessRefCaptureForTest,
} from '../../helpers/process-ref-inspector.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import {
  GENERATION_FILE,
  PID_FILE,
  getActiveDir,
  getRetiredDirFor,
  getSpawningDir,
  inspectSpawningPid,
} from '../../../src/foundation/process-manager/generation.js';
import {
  ownerComplete,
  ownerProgress,
  primeIntent,
} from '../../helpers/process-owner.js';

vi.mock('../../../src/foundation/process-manager/constants.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DAEMON_SHUTDOWN_GRACE_MS: 0, SPAWN_POLL_INTERVAL_MS: 10 };
});

const orphanFind = vi.hoisted(() => ({
  impl: (() => []) as undefined | (() => Array<{ pid: number; command: string }>),
}));
vi.mock('../../../src/foundation/process-manager/find.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/foundation/process-manager/find.js')>();
  return {
    ...actual,
    findProcessesDetailedAsync: async (...args: Parameters<typeof actual.findProcessesDetailedAsync>) =>
      orphanFind.impl ? orphanFind.impl() : actual.findProcessesDetailedAsync(...args),
  };
});

describe('spawn lifecycle invariants (phase 2280 E05)', () => {
  let tempDir: string;
  let nodeFs: FileSystem;

  beforeEach(async () => {
    vi.restoreAllMocks();
    tempDir = await createTrackedTempDir('spawn-inv-');
    await fsPromises.mkdir(tempDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tempDir);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  interface CtxOverrides extends Partial<ProcessManagerContext> {
    getProcessStartTime?: (pid: number) => Parameters<typeof makeProcessRefCaptureForTest>[1];
    l1IsAlive?: ReturnType<typeof vi.fn>;
  }

  function makeCtx(overrides: CtxOverrides = {}): ProcessManagerContext {
    const legacyStartTime = overrides.getProcessStartTime;
    return installLegacyProcessRefInspector({
      captureProcessRef: (pid: number) => makeProcessRefCaptureForTest(pid, legacyStartTime?.(pid)),
      fs: nodeFs,
      audit: makeAudit().audit,
      isReady: () => true,
      l1IsAlive: vi.fn().mockReturnValue(true),
      kill: vi.fn(),
      spawnDetached: vi.fn().mockResolvedValue({ kind: 'spawned', pid: FAKE_LIVE_PID }),
      getProcessStartTime: vi.fn().mockReturnValue(undefined),
      beginTermination: vi.fn(() => ownerProgress()),
      advanceTermination: vi.fn(async () => ownerComplete('gone')),
      sleep: async () => {},
      ...overrides,
    });
  }

  function options(clawId: string) {
    return {
      command: 'node',
      args: ['/fake/daemon-entry.js', clawId],
      logFile: path.join(testClawDaemonDir(tempDir, clawId), 'logs', 'daemon.log'),
    };
  }

  async function preparedDir(clawId: string) {
    const daemonDir = testClawDaemonDir(tempDir, clawId);
    nodeFs.ensureDirSync(daemonDir);
    return daemonDir;
  }

  it('rejects a live active owner with the frozen winner generation and never spawns', async () => {
    const clawId = `test-claw-live-active-${randomUUID()}`;
    const daemonDir = await preparedDir(clawId);
    const ctx = makeCtx({ l1IsAlive: vi.fn().mockReturnValue(true) });
    await primeIntent(ctx, daemonDir, 'running');
    writeActiveGenerationSync(daemonDir, { generationId: 'gen-live-owner', pid: FAKE_LIVE_PID });

    const error = await spawnProcess(ctx, daemonDir, options(clawId)).catch(e => e);
    expect(error).toBeInstanceOf(ProcessSpawnConflictError);
    expect(error.reason).toBe('active_owner');
    expect(error.generationId).toBe('gen-live-owner');
    expect(ctx.spawnDetached).not.toHaveBeenCalled();
  });

  it('spawns after the handoff, persists the child identity, and reports readiness', async () => {
    const clawId = `test-claw-spawn-${randomUUID()}`;
    const daemonDir = await preparedDir(clawId);
    const ctx = makeCtx();
    await primeIntent(ctx, daemonDir, 'running');

    const pid = await spawnProcess(ctx, daemonDir, options(clawId));
    expect(pid).toBe(FAKE_LIVE_PID);
    expect(ctx.spawnDetached).toHaveBeenCalledTimes(1);
    const pidFact = inspectSpawningPid(ctx, daemonDir);
    expect(pidFact).toMatchObject({ status: 'ok' });
    expect(pidFact.status === 'ok' && pidFact.record.pid).toBe(FAKE_LIVE_PID);
    expect(nodeFs.existsSync(path.join(daemonDir, 'lock'))).toBe(false);
  });

  it('refuses to spawn without an explicit running intent', async () => {
    const clawId = `test-claw-no-intent-${randomUUID()}`;
    const daemonDir = await preparedDir(clawId);
    const ctx = makeCtx();

    await expect(spawnProcess(ctx, daemonDir, options(clawId))).rejects.toThrow(
      /requires a running run intent/,
    );
    expect(ctx.spawnDetached).not.toHaveBeenCalled();
  });

  it('disposes a child that dies during boot through stepwise stop and retire', async () => {
    const clawId = `test-claw-boot-died-${randomUUID()}`;
    const daemonDir = await preparedDir(clawId);
    const begin = vi.fn(() => ownerProgress());
    const advance = vi.fn(async () => ownerComplete('gone'));
    const ctx = makeCtx({
      isReady: () => false,
      l1IsAlive: vi.fn().mockReturnValue(false),
      beginTermination: begin,
      advanceTermination: advance,
    });
    await primeIntent(ctx, daemonDir, 'running');

    await expect(spawnProcess(ctx, daemonDir, options(clawId))).rejects.toThrow(/died during boot/);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);
    const retired = await fsPromises.readdir(path.join(daemonDir, 'status', 'process', 'retired'),
      { withFileTypes: true });
    expect(retired.filter(entry => entry.isDirectory()).length).toBe(1);
    const retiredName = retired.find(entry => entry.isDirectory())!.name;
    const retiredDir = getRetiredDirFor(daemonDir, retiredName);
    expect(nodeFs.existsSync(path.join(retiredDir, 'failure.json'))).toBe(true);
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(false);
    expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
  });

  it('keeps the generation unresolved when the child handoff PID cannot be persisted', async () => {
    const clawId = `test-claw-pid-write-${randomUUID()}`;
    const daemonDir = await preparedDir(clawId);
    const ctx = makeCtx();
    await primeIntent(ctx, daemonDir, 'running');
    const writeAtomicExisting = nodeFs.writeAtomicExisting.bind(nodeFs);
    vi.spyOn(nodeFs, 'writeAtomicExisting').mockImplementation(async (file, content) => {
      if (file.endsWith(path.join('spawning', PID_FILE))) {
        throw new Error('pid fact write failed');
      }
      return writeAtomicExisting(file, content);
    });

    const error = await spawnProcess(ctx, daemonDir, options(clawId)).catch(e => e);
    expect(error).toBeInstanceOf(ProcessOwnedActionError);
    expect(error.evidenceId).toContain('spawn_handoff_unresolved');
    expect(nodeFs.existsSync(path.join(getSpawningDir(daemonDir), GENERATION_FILE))).toBe(true);
  });

  it('rejects spawn when orphan cleanup cannot prove the old processes gone', async () => {
    const clawId = `test-claw-cleanup-blocked-${randomUUID()}`;
    const daemonDir = await preparedDir(clawId);
    const ctx = makeCtx({
      reconcileOrphans: async () => ({
        kind: 'blocked',
        requestId: 'cleanup-request',
        summary: 'legacy owner identity cannot drive a stepwise disposition',
        targets: [{ generationId: 'legacy-owner', outcome: 'unknown', evidenceId: 'legacy' }],
      }),
    });
    await primeIntent(ctx, daemonDir, 'running');

    const error = await spawnProcess(ctx, daemonDir, options(clawId)).catch(e => e);
    expect(error).toBeInstanceOf(ProcessOrphanCleanupError);
    expect(ctx.spawnDetached).not.toHaveBeenCalled();
  });

  it('does not abort a fresh spawn for a stop intent bound to a previous generation', async () => {
    const clawId = `test-claw-old-marker-${randomUUID()}`;
    const daemonDir = await preparedDir(clawId);
    const ctx = makeCtx();
    await primeIntent(ctx, daemonDir, 'running');
    const intentsDir = path.join(daemonDir, 'status', 'process', 'stop-intents', 'gen-previous');
    await fsPromises.mkdir(intentsDir, { recursive: true });
    await fsPromises.writeFile(path.join(intentsDir, 'intent.json'), JSON.stringify({
      schema_version: 1,
      request_id: 'old-request',
      generation_id: 'gen-previous',
      source: 'spawning',
      created_at: new Date().toISOString(),
    }), 'utf8');

    await expect(spawnProcess(ctx, daemonDir, options(clawId))).resolves.toBe(FAKE_LIVE_PID);
    expect(ctx.spawnDetached).toHaveBeenCalledTimes(1);
  });
});
