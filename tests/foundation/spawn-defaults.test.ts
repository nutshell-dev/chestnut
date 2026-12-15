/**
 * ProcessManager spawn 默认参数和环境变量测试
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { testClawDaemonDir, testMotionDaemonDir } from '../helpers/daemon-dir.js';
import * as fs from 'fs';
import * as path from 'path';
import { createTempDir, cleanupTempDirSync } from '../utils/temp.js';
import { ProcessManager, ProcessRunIntentNotRunningError } from '../../src/foundation/process-manager/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { makeAudit } from '../helpers/audit.js';
import { FAKE_LIVE_PID } from '../helpers/test-pids.js';
import { makeProcessRefCaptureForTest } from '../helpers/process-ref-inspector.js';

// Mock child_process
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn(),
    // phase 1779: 不在 factory 里定实现——afterEach 的 restoreAllMocks 会 reset
    // vi.fn()（mockRestore = 清空 mockReturnValue），统一在 beforeEach 里重设。
    spawnSync: vi.fn(),
  };
});

vi.mock('../../src/foundation/process-manager/find.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/process-manager/find.js')>();
  return {
    ...actual,
    // The detached child double is not a pgrep/ps process. Keep host-query
    // behavior in ProcessExec tests and make this PM test deterministic.
    findProcessesDetailedAsync: async () => [],
  };
});

import { spawn, spawnSync } from 'child_process';
import { makeFakeSpawnedChild } from '../helpers/fake-spawned-child.js';

describe('ProcessManager - spawn defaults', () => {
  let tempDir: string;
  let nodeFs: FileSystem;

  function makeManager(): ProcessManager {
    const { audit } = makeAudit();
    // The child is a double; actor/child identity observations must use the
    // same fixed test backend rather than querying a host PID with this number.
    return new ProcessManager(nodeFs, audit, pid => makeProcessRefCaptureForTest(pid),
      undefined, () => ({ kind: 'alive', evidence: { version: 1, atMs: 0, facts: [] } }));
  }

  beforeEach(async () => {
    tempDir = await createTempDir();
    nodeFs = createNoFsyncFileSystem(tempDir);

    // Setup mock process（phase 1763: spawnDetached 提交点由 'spawn' 事件定义，
    // double 需自动交付 spawn 事件，见 makeFakeSpawnedChild）
    vi.mocked(spawn).mockImplementation(function () { return makeFakeSpawnedChild(FAKE_LIVE_PID) as any; });

    // phase 1779: pgrep 语义化 mock（exit 1 = 无匹配）——orphan enumerate 走真
    // findByPatternSyncForCli；若 mock 被 reset 成 undefined，findByPatternSyncForCli 会抛
    // ProcessListUnavailable，新 fail-closed gate 将阻断 spawn（旧 best-effort
    // 降级会静默吞掉，恰好掩盖了 restoreAllMocks 的副作用）。
    vi.mocked(spawnSync).mockReturnValue({ stdout: '', stderr: '', status: 1 });

    // Mock ready to skip the spawn convergence wait. Liveness uses the fixed
    // ProcessRef backend installed by makeManager().
    vi.spyOn(ProcessManager.prototype, 'isReady').mockReturnValue(true);
  });

  afterEach(() => {
    // phase 1897: vitest 4 的 restoreAllMocks 只 restore spy（不再清 vi.fn() 调用状态）
    // → 显式 clear，防 spawn/spawnSync 模块 mock 的 calls 跨测试累积。
    vi.clearAllMocks();
    vi.restoreAllMocks();
    cleanupTempDirSync(tempDir);
  });

  describe('spawn with SpawnOptions', () => {
    it('should use provided args for regular claw', async () => {
      const pm = makeManager();
      const clawDir = path.join(tempDir, 'claws', 'test-claw');
      const logFile = path.join(clawDir, 'logs', 'daemon.log');
      const customArgs = ['/path/to/daemon-entry.js', 'test-claw'];

      // Pre-create logs dir to avoid ENOENT
      fs.mkdirSync(path.join(clawDir, 'logs'), { recursive: true });

      const daemonDir = testClawDaemonDir(tempDir, 'test-claw');
      await expect(pm.requestRunMode(daemonDir, 'running')).resolves.toMatchObject({ kind: 'committed' });
      await pm.spawn(daemonDir, {
        command: 'node',
        args: customArgs,
        logFile,
        env: { ...process.env },
      });

      const spawnCall = vi.mocked(spawn).mock.calls[0];
      const args = spawnCall[1] as string[];

      expect(args[0]).toContain('daemon-entry');
      expect(args[1]).toBe('test-claw');
    });

    it('should use provided args for motion', async () => {
      const pm = makeManager();
      const motionDir = path.join(tempDir, 'motion');
      const logFile = path.join(motionDir, 'logs', 'daemon.log');
      const customArgs = ['/path/to/daemon-entry.js', 'motion'];

      // Pre-create logs dir
      fs.mkdirSync(path.join(motionDir, 'logs'), { recursive: true });

      const daemonDir = testMotionDaemonDir(tempDir);
      await expect(pm.requestRunMode(daemonDir, 'running')).resolves.toMatchObject({ kind: 'committed' });
      await pm.spawn(daemonDir, {
        command: 'node',
        args: customArgs,
        logFile,
        env: { ...process.env },
      });

      const spawnCall = vi.mocked(spawn).mock.calls[0];
      const args = spawnCall[1] as string[];

      expect(args[0]).toContain('daemon-entry');
      expect(args[1]).toBe('motion');
    });

    it('should pass custom args when provided', async () => {
      const pm = makeManager();
      const clawDir = path.join(tempDir, 'claws', 'custom-claw');
      const logFile = path.join(clawDir, 'logs', 'daemon.log');
      const customArgs = ['/custom/cli.js', 'custom', 'command'];

      // Pre-create logs dir
      fs.mkdirSync(path.join(clawDir, 'logs'), { recursive: true });

      const daemonDir = testClawDaemonDir(tempDir, 'custom-claw');
      await expect(pm.requestRunMode(daemonDir, 'running')).resolves.toMatchObject({ kind: 'committed' });
      await pm.spawn(daemonDir, {
        command: 'node',
        args: customArgs,
        logFile,
        env: { ...process.env },
      });

      const spawnCall = vi.mocked(spawn).mock.calls[0];
      const args = spawnCall[1] as string[];

      expect(args).toEqual(customArgs);
    });
  });

  describe('spawn environment', () => {
    it('should pass env from SpawnOptions', async () => {
      const pm = makeManager();
      const clawDir = path.join(tempDir, 'claws', 'env-claw');
      const logFile = path.join(clawDir, 'logs', 'daemon.log');

      // Pre-create logs dir
      fs.mkdirSync(path.join(clawDir, 'logs'), { recursive: true });

      // phase 346 B1 (review-2026-06-13): spawnDetached 现 allowlist-scrub env、
      // 非 allowlist key（如自定 CUSTOM_VAR）会被 strip；用 CHESTNUT_ 前缀的 key
      // （在 prefix 允许集）测真透传。
      const customEnv = { ...process.env, CHESTNUT_TEST_VAR: 'custom-value' };

      const daemonDir = testClawDaemonDir(tempDir, 'env-claw');
      await expect(pm.requestRunMode(daemonDir, 'running')).resolves.toMatchObject({ kind: 'committed' });
      await pm.spawn(daemonDir, {
        command: 'node',
        args: ['/path/to/daemon-entry.js', 'env-claw'],
        logFile,
        env: customEnv,
      });

      const spawnCall = vi.mocked(spawn).mock.calls[0];
      const options = spawnCall[2] as any;

      // 仅检 CHESTNUT_TEST_VAR 透传，不再 toMatchObject(customEnv)（含非 allowlist key）
      expect(options.env).toHaveProperty('CHESTNUT_TEST_VAR', 'custom-value');
    });

    it('phase 346 B1: scrubs non-allowlist parent env vars when env not provided', async () => {
      const pm = makeManager();
      const clawDir = path.join(tempDir, 'claws', 'inherit-claw');
      const logFile = path.join(clawDir, 'logs', 'daemon.log');

      // Pre-create logs dir
      fs.mkdirSync(path.join(clawDir, 'logs'), { recursive: true });

      // phase 346 B1 (review-2026-06-13): 任意 user-set parent env 不在 allowlist
      // 内 → 被 scrub 掉、不入子进程 env。allowlist 内的 PATH 仍透传。
      const prevValue = process.env.TEST_INHERITANCE;
      const daemonDir = testClawDaemonDir(tempDir, 'inherit-claw');
      await expect(pm.requestRunMode(daemonDir, 'running')).resolves.toMatchObject({ kind: 'committed' });
      process.env.TEST_INHERITANCE = 'test-value';
      try {
        await pm.spawn(daemonDir, {
          command: 'node',
          args: ['/path/to/daemon-entry.js', 'inherit-claw'],
          logFile,
        });

        const spawnCall = vi.mocked(spawn).mock.calls[0];
        const options = spawnCall[2] as any;

        // TEST_INHERITANCE 不在 allowlist → 被 strip
        expect(options.env).not.toHaveProperty('TEST_INHERITANCE');
        // PATH 在 system base allowlist → 透传
        expect(options.env).toHaveProperty('PATH');
      } finally {
        if (prevValue === undefined) delete process.env.TEST_INHERITANCE;
        else process.env.TEST_INHERITANCE = prevValue;
      }
    });
  });

  it('rejects spawn without an explicit running intent before creating a child', async () => {
    const pm = makeManager();
    const daemonDir = testClawDaemonDir(tempDir, 'no-intent');
    await expect(pm.spawn(daemonDir, {
      command: 'node', args: ['/fake/daemon-entry.js'],
      logFile: path.join(daemonDir, 'logs', 'daemon.log'),
    })).rejects.toBeInstanceOf(ProcessRunIntentNotRunningError);
    expect(spawn).not.toHaveBeenCalled();
  });
});
