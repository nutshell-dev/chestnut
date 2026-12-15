/**
 * ProcessManager.spawn() Phase 19 路径测试
 *
 * 覆盖的新路径：
 * - pgrep orphan scan 使用 daemon-entry.js 模式
 * - 找到孤儿进程 → SIGTERM
 * - stale 空 PID 文件 → 警告后继续
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { testClawDaemonDir, testMotionDaemonDir } from '../helpers/daemon-dir.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';

// Mock constants to eliminate sleep delays in spawn()
// Mirror stop-race.test.ts:24-27 pattern — mock the correct constants module
// so DAEMON_SHUTDOWN_GRACE_MS used in spawn.ts:52 is overridden to 0.
vi.mock('../../src/foundation/process-manager/constants.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DAEMON_SHUTDOWN_GRACE_MS: 0 };
});

const orphanQuery = vi.hoisted(() => ({
  calls: [] as string[],
  impl: (() => []) as () => Array<{ pid: number; command: string }>,
}));
vi.mock('../../src/foundation/process-manager/find.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/process-manager/find.js')>();
  return {
    ...actual,
    findProcessesDetailedAsync: async (
      _ctx: unknown,
      pattern: string,
    ) => {
      orphanQuery.calls.push(pattern);
      return orphanQuery.impl();
    },
  };
});

// Mock child_process so spawn() doesn't actually start a node process
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawnSync: vi.fn().mockImplementation(() => {
      // Default: pgrep finds nothing (exit code 1 = no match)
      return { status: 1, stdout: '', stderr: '' };
    }),
    spawn: vi.fn().mockImplementation(() => makeFakeSpawnedChild(process.pid)),
  };
});

import { ProcessManager } from '../../src/foundation/process-manager/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { makeAudit } from '../helpers/audit.js';
import { spawnSync, spawn } from 'child_process';  // phase 274: hoist 4 dyn imports (vi.mock above hoisted)
import { makeFakeSpawnedChild } from '../helpers/fake-spawned-child.js';
import { seedOwnerIntent } from '../helpers/process-owner.js';
import { makeProcessRefCaptureForTest } from '../helpers/process-ref-inspector.js';

let tempDir: string;
let nodeFs: FileSystem;

beforeEach(async () => {
  tempDir = await createTrackedTempDir('pm-spawn-p19-');
  nodeFs = createNoFsyncFileSystem(tempDir);
  vi.clearAllMocks();
  orphanQuery.calls = [];
  orphanQuery.impl = () => [];
  // Mock isReady so spawn poll passes without a real daemon writing ready marker
  vi.spyOn(ProcessManager.prototype, 'isReady').mockReturnValue(true);
  // Restore default: pgrep no match
  vi.mocked(spawnSync).mockReturnValue({ status: 1, stdout: '', stderr: '' } as any);
  vi.mocked(spawn).mockImplementation(() => makeFakeSpawnedChild(process.pid) as any);
});

afterEach(async () => {
  await cleanupTempDir(tempDir);
  vi.restoreAllMocks();
});

describe('ProcessManager.spawn() - Phase 19 daemon-entry.js', () => {
  it('does not scan host argv for orphan cleanup', async () => {
    const { audit } = makeAudit();
    const pm = new ProcessManager(
      nodeFs,
      audit,
      (pid: number) => makeProcessRefCaptureForTest(pid, 'Tue Nov 10 13:27:59 2026'),
    );
    const clawId = 'p19-claw';
    const daemonDir = testClawDaemonDir(tempDir, clawId);
    const logFile = path.join(daemonDir, 'logs', 'daemon.log');
    await fs.mkdir(daemonDir, { recursive: true });
    seedOwnerIntent({ fs: nodeFs, audit }, daemonDir);

    await pm.spawn(daemonDir, {
      command: 'node',
      args: ['/fake/daemon-entry.js', clawId],
      logFile,
    });

    // Phase 2280 B05/B08: candidates come from owner records, never argv scans.
    expect(orphanQuery.calls).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('does not signal an argv-matching host process outside its owner records', async () => {
    const unrelatedPid = 99991;
    const clawId = 'orphan-claw';

    orphanQuery.impl = () => [{ pid: unrelatedPid, command: `node /fake/daemon-entry.js ${clawId}` }];
    vi.mocked(spawn).mockImplementation(() => makeFakeSpawnedChild(process.pid) as any);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    const { audit } = makeAudit();
    const pm = new ProcessManager(
      nodeFs,
      audit,
      (pid: number) => makeProcessRefCaptureForTest(pid, 'Tue Nov 10 13:27:59 2026'),
    );
    const daemonDir = testClawDaemonDir(tempDir, clawId);
    const logFile = path.join(daemonDir, 'logs', 'daemon.log');
    await fs.mkdir(daemonDir, { recursive: true });
    seedOwnerIntent({ fs: nodeFs, audit }, daemonDir);

    await pm.spawn(daemonDir, {
      command: 'node',
      args: ['/fake/daemon-entry.js', clawId],
      logFile,
    });

    expect(killSpy).not.toHaveBeenCalledWith(unrelatedPid, 'SIGTERM');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('ignores stale empty legacy PID file and spawns successfully', async () => {
    vi.mocked(spawnSync).mockReturnValue({ status: 1, stdout: '', stderr: '' } as any);
    vi.mocked(spawn).mockImplementation(() => makeFakeSpawnedChild(process.pid) as any);

    const clawId = 'stale-empty-claw';
    const statusDir = path.join(tempDir, 'claws', clawId, 'status');
    await fs.mkdir(statusDir, { recursive: true });
    // Pre-create empty legacy PID file
    await fs.writeFile(path.join(statusDir, 'pid'), '', 'utf-8');

    const { audit } = makeAudit();
    const pm = new ProcessManager(
      nodeFs,
      audit,
      (pid: number) => makeProcessRefCaptureForTest(pid, 'Tue Nov 10 13:27:59 2026'),
    );
    const clawDir = path.join(tempDir, 'claws', clawId);
    const logFile = path.join(clawDir, 'logs', 'daemon.log');

    const daemonDir = testClawDaemonDir(tempDir, clawId);
    seedOwnerIntent({ fs: nodeFs, audit }, daemonDir);
    const result = await pm.spawn(daemonDir, {
      command: 'node',
      args: ['/fake/daemon-entry.js', clawId],
      logFile,
    });

    expect(result).toBe(process.pid);
  });
});
