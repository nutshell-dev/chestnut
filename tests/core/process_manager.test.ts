/**
 * ProcessManager 测试 - 进程管理核心逻辑（Phase 1204 Step E：generation 权威；phase 1773 liveness typed union）
 *
 * 测试通过 public API 进行，不直接调用 private 方法
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { testClawDaemonDir, testMotionDaemonDir } from '../helpers/daemon-dir.js';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

// Mock child_process so findProcessesSyncForCli tests can control pgrep behavior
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
import { ProcessListUnavailable } from '../../src/foundation/process-exec/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { createTempDir, cleanupTempDir } from '../utils/temp.js';
import { makeAudit } from '../helpers/audit.js';
import { spawnSync, spawn } from 'child_process';  // phase 273: hoist 5 dyn imports (vi.mock above hoisted by vitest)
import { DEAD_PID } from '../helpers/dead-pid.js';
import { makeFakeSpawnedChild } from '../helpers/fake-spawned-child.js';
import { writeActiveGenerationSync } from '../helpers/generation-fixtures.js';
import { seedOwnerIntent, ownerProgress, ownerComplete } from '../helpers/process-owner.js';
import { makeProcessRefCaptureForTest } from '../helpers/process-ref-inspector.js';
import { ProcessSpawnConflictError } from '../../src/foundation/process-manager/index.js';
import type { ProcessTargetObservation } from '../../src/foundation/process-exec/index.js';

const aliveObservation = (): ProcessTargetObservation => ({
  kind: 'alive', evidence: { version: 1, atMs: 0, facts: [] },
});
const liveProcessManager = (fs: FileSystem, audit: ReturnType<typeof makeAudit>['audit']) =>
  new ProcessManager(fs, audit, undefined, undefined, aliveObservation);

describe('ProcessManager', () => {
  let tempDir: string;
  let nodeFs: FileSystem;

  beforeEach(async () => {
    tempDir = await createTempDir();
    nodeFs = createNoFsyncFileSystem(tempDir);
    // 重装 vi.mock factory default（restoreAllMocks 后 chained mockImplementation 失效）
    vi.mocked(spawnSync).mockImplementation(() =>
      ({ status: 1, stdout: Buffer.from(''), stderr: Buffer.from('') }) as ReturnType<typeof import('child_process').spawnSync>
    );
    vi.mocked(spawn).mockImplementation(() => makeFakeSpawnedChild(process.pid) as unknown as ReturnType<typeof import('child_process').spawn>);
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
    vi.restoreAllMocks();
  });

  describe('dirResolver - 默认路径', () => {
    it('should use claws/{id} active generation as default path', async () => {
      const { audit } = makeAudit();
      const pm = liveProcessManager(nodeFs, audit);
      const daemonDir = testClawDaemonDir(tempDir, 'test-claw');

      writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: process.pid });

      expect(pm.liveness(daemonDir).kind).toBe('alive');
    });

    it('should return false when no active generation exists', () => {
      const { audit } = makeAudit();
      const pm = new ProcessManager(nodeFs, audit);
      expect(pm.liveness(testClawDaemonDir(tempDir, 'nonexistent')).kind).toBe('absent');
    });
  });

  // phase 694: 撤"dirResolver - 自定义路径"测试 — PM 不再持 resolver、
  // motion-vs-claw 拓扑映射归 L4 ClawTopology.resolveClawDaemonDir、PM 仅 take dir
  describe('motion daemonDir (caller-resolved)', () => {
    it('PM 直 take motion daemonDir、不区分 motion vs claw', async () => {
      const { audit } = makeAudit();
      const pm = liveProcessManager(nodeFs, audit);
      const motionDir = testMotionDaemonDir(tempDir);
      writeActiveGenerationSync(motionDir, { generationId: 'gen-motion', pid: process.pid });

      expect(pm.liveness(motionDir).kind).toBe('alive');
    });
  });

  describe('liveness - 进程检测', () => {
    it('should return true for current process PID', async () => {
      const { audit } = makeAudit();
      const pm = liveProcessManager(nodeFs, audit);
      const daemonDir = testClawDaemonDir(tempDir, 'live-claw');
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-live', pid: process.pid });

      expect(pm.liveness(daemonDir).kind).toBe('alive');
    });

    it('should return false and not clean stale generation for dead process (phase 879 M#1)', async () => {
      const { audit } = makeAudit();
      const pm = new ProcessManager(nodeFs, audit);
      const daemonDir = testClawDaemonDir(tempDir, 'dead-claw');
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-dead', pid: DEAD_PID });

      expect(pm.liveness(daemonDir).kind).toBe('dead');

      // M#1 probe ≠ delete：liveness/isAlive 不清理 stale generation、留到 stop/recovery 显式路径
      expect(fsSync.existsSync(path.join(daemonDir, 'status', 'process', 'active', 'generation.json'))).toBe(true);
    });

    it('should return false for malformed active generation', async () => {
      const { audit } = makeAudit();
      const pm = new ProcessManager(nodeFs, audit);
      const daemonDir = testClawDaemonDir(tempDir, 'invalid-claw');
      const activeDir = path.join(daemonDir, 'status', 'process', 'active');
      await fs.mkdir(activeDir, { recursive: true });
      await fs.writeFile(path.join(activeDir, 'generation.json'), 'not-json', 'utf-8');

      expect(pm.liveness(daemonDir).kind).toBe('malformed');
    });
  });

  describe('stop - 停止进程', () => {
    function ownerManager(audit: ReturnType<typeof makeAudit>['audit']) {
      return new ProcessManager(
        nodeFs,
        audit,
        (pid: number) => makeProcessRefCaptureForTest(pid, 'Tue Nov 10 13:27:59 2026'),
        undefined,
        undefined,
        undefined,
        undefined,
        () => ownerProgress(),
        async () => ownerComplete('gone'),
        async () => {},
      );
    }

    it('should return not_running when no active generation exists', async () => {
      const { audit } = makeAudit();
      const daemonDir = testClawDaemonDir(tempDir, 'nonexistent');
      nodeFs.ensureDirSync(daemonDir);
      seedOwnerIntent({ fs: nodeFs, audit }, daemonDir, 'stopped');
      const pm = ownerManager(audit);
      const result = await pm.stop(daemonDir);
      expect(result).toEqual({ kind: 'not_running' });
    });

    it('should retire the frozen active generation for a gone process', async () => {
      const { audit } = makeAudit();
      const daemonDir = testClawDaemonDir(tempDir, 'stale-claw');
      nodeFs.ensureDirSync(daemonDir);
      seedOwnerIntent({ fs: nodeFs, audit }, daemonDir, 'stopped');
      const generationId = 'gen-stale';
      writeActiveGenerationSync(daemonDir, { generationId, pid: DEAD_PID });
      const pm = ownerManager(audit);

      const result = await pm.stop(daemonDir);
      expect(result).toEqual({ kind: 'stopped', pid: DEAD_PID, via: 'confirmed_gone' });

      // active generation 应被 retired
      expect(fsSync.existsSync(path.join(daemonDir, 'status', 'process', 'active', 'generation.json'))).toBe(false);
      expect(fsSync.existsSync(path.join(daemonDir, 'status', 'process', 'retired', generationId))).toBe(true);
    });
  });

  describe('spawn - generation conflict', () => {
    function ownerManager(audit: ReturnType<typeof makeAudit>['audit']) {
      return new ProcessManager(
        nodeFs,
        audit,
        (pid: number) => makeProcessRefCaptureForTest(pid, 'Tue Nov 10 13:27:59 2026'),
        undefined,
        aliveObservation,
      );
    }

    it('should throw an active-owner conflict when the generation is alive', async () => {
      const { audit } = makeAudit();
      const pm = ownerManager(audit);
      const daemonDir = testClawDaemonDir(tempDir, 'existing-claw');
      const logFile = path.join(daemonDir, 'logs', 'daemon.log');
      nodeFs.ensureDirSync(daemonDir);
      seedOwnerIntent({ fs: nodeFs, audit }, daemonDir, 'running');
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-existing', pid: process.pid });

      const error = await pm.spawn(daemonDir, {
        command: 'node',
        args: ['/fake/daemon-entry.js', 'existing-claw'],
        logFile,
      }).catch(err => err);
      expect(error).toBeInstanceOf(ProcessSpawnConflictError);
      expect(error.reason).toBe('active_owner');
      expect(error.generationId).toBe('gen-existing');
    });

    it('should include the claw directory in the conflict', async () => {
      const { audit } = makeAudit();
      const pm = ownerManager(audit);
      const daemonDir = testClawDaemonDir(tempDir, 'busy-claw');
      const logFile = path.join(daemonDir, 'logs', 'daemon.log');
      nodeFs.ensureDirSync(daemonDir);
      seedOwnerIntent({ fs: nodeFs, audit }, daemonDir, 'running');
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-busy', pid: process.pid });

      try {
        await pm.spawn(daemonDir, {
          command: 'node',
          args: ['/fake/daemon-entry.js', 'busy-claw'],
          logFile,
        });
        expect.fail('should have thrown');
      } catch (err: any) {
        expect(err.message).toContain('busy-claw');
        expect(err.message).toContain('active_owner');
      }
    });
  });

  describe('findProcessesSyncForCli', () => {
    it('should throw ProcessListUnavailable when spawnSync throws (e.g. ENOENT)', async () => {
      const { audit } = makeAudit();
      const pm = new ProcessManager(nodeFs, audit);
      vi.mocked(spawnSync).mockImplementation(() => {
        const err = Object.assign(new Error('ENOENT: pgrep not found'), { code: 'ENOENT' });
        throw err;
      });

      expect(() => pm.findProcessesSyncForCli('test-pattern')).toThrow(ProcessListUnavailable);
    });

    it('should throw ProcessListUnavailable when pgrep exits with non-0/non-1 status', async () => {
      const { audit } = makeAudit();
      const pm = new ProcessManager(nodeFs, audit);
      vi.mocked(spawnSync).mockImplementation(() => ({
        status: 2,
        stdout: Buffer.from(''),
        stderr: Buffer.from('invalid regex'),
      }) as ReturnType<typeof import('child_process').spawnSync>);

      expect(() => pm.findProcessesSyncForCli('test-pattern')).toThrow(ProcessListUnavailable);
    });

    it('should return empty array when pgrep exits 1 (no match)', async () => {
      const { audit } = makeAudit();
      const pm = new ProcessManager(nodeFs, audit);
      vi.mocked(spawnSync).mockClear();
      vi.mocked(spawnSync)
        // Capability probe: pgrep executed successfully, with no probe match.
        .mockReturnValueOnce({ status: 1, stdout: '', stderr: '' } as any)
        .mockReturnValueOnce({
          status: 0,
          stdout: `${process.pid} node self\n`,
          stderr: '',
        } as any)
        // Actual query: status 1 is the successful no-match result.
        .mockReturnValueOnce({ status: 1, stdout: '', stderr: '' } as any);

      expect(pm.findProcessesSyncForCli('test-pattern')).toEqual([]);
      expect(spawnSync).toHaveBeenCalledTimes(3);
    });
  });
});
