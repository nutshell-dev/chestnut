/**
 * Spawn invariants — Phase 1204 Step E：
 *  - spawn 走 candidate → spawning 目录提交；lock/pidfile 已删除
 *  - child PID 写入 generation 的 spawning/pid.json（existing-generation 语义）
 *  - 死亡检测直探 child PID（l1IsAlive），不再经 pidfile probe
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import { randomUUID } from 'crypto';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { spawnProcess } from '../../../src/foundation/process-manager/spawn.js';
import { makeAudit } from '../../helpers/audit.js';
import { FAKE_LIVE_PID } from '../../helpers/test-pids.js';
import { DEAD_PID } from '../../helpers/dead-pid.js';
import { installLegacyProcessRefInspector } from '../../helpers/process-ref-inspector.js';
import { ownerComplete, ownerProgress, seedOwnerIntent } from '../../helpers/process-owner.js';
import { PROCESS_MANAGER_AUDIT_EVENTS } from '../../../src/foundation/process-manager/audit-events.js';
import { ProcessGenerationStateError, ProcessSpawnConflictError } from '../../../src/foundation/process-manager/index.js';
import { ProcessOrphanCleanupError } from '../../../src/foundation/process-manager/types.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import { ProcessListUnavailable } from '../../../src/foundation/process-exec/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import {
  GENERATION_FILE,
  PID_FILE,
  FAILURE_FILE,
  getActiveDir,
  getSpawningDir,
  getRetiredDirFor,
  getCandidateDir,
  PROCESS_GENERATION_ENV,
} from '../../../src/foundation/process-manager/generation.js';

// Mock constants to eliminate sleep delays
vi.mock('../../../src/foundation/process-manager/constants.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DAEMON_SHUTDOWN_GRACE_MS: 0, SPAWN_POLL_INTERVAL_MS: 10 };
});

// phase 1779: orphan cleanup 故障注入——findProcessesDetailedAsync 经 hoisted impl 可控。
// 默认确定性空列表（无 orphan）：phase 1779 后 enumerate 是 fail-closed spawn gate，
// call-through 真实 pgrep 会让无 pgrep/受限环境下全部 happy-path 用例以
// ProcessListUnavailable 误失败（2026-09-07 验证事故）。需要真实枚举的用例
// 显式置 undefined（call-through 真实实现）。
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



function spawnWithIntent(
  ctx: ProcessManagerContext,
  daemonDir: ReturnType<typeof testClawDaemonDir>,
  options: Parameters<typeof spawnProcess>[2],
): Promise<number> {
  seedOwnerIntent(ctx, daemonDir);
  return spawnProcess(ctx, daemonDir, options);
}

function defaultCtx(
  nodeFs: FileSystem,
  audit: ProcessManagerContext['audit'],
  overrides: Partial<ProcessManagerContext> = {},
): ProcessManagerContext {
  return installLegacyProcessRefInspector({
    fs: nodeFs,
    audit,
    isReady: () => true,
    l1IsAlive: vi.fn().mockReturnValue(true),
    spawnDetached: vi.fn().mockResolvedValue({ kind: 'spawned', pid: process.pid }),
    getProcessStartTime: vi.fn().mockReturnValue(undefined),
    beginTermination: vi.fn(() => ownerProgress()),
    advanceTermination: vi.fn(async () => ownerComplete('gone')),
    sleep: async () => {},
    ...overrides,
  });
}

describe('spawn', () => {
  describe('spawn generation commit fail-closed', () => {
    let tempDir: string;
    let nodeFs: FileSystem;

    beforeEach(async () => {
      vi.restoreAllMocks();
      tempDir = await createTrackedTempDir('spawn-gen-');
      await fs.mkdir(tempDir, { recursive: true });
      nodeFs = createNoFsyncFileSystem(tempDir);
      vi.clearAllMocks();
    });

    afterEach(async () => {
      await cleanupTempDir(tempDir);
    });

    it('throws ProcessGenerationStateError when spawning generation is malformed', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'spawn-malformed';
      const daemonDir = testClawDaemonDir(tempDir, clawId);
      await fs.mkdir(getSpawningDir(daemonDir), { recursive: true });
      await fs.writeFile(path.join(getSpawningDir(daemonDir), GENERATION_FILE), '{not json', 'utf-8');

      const ctx = defaultCtx(nodeFs, audit);

      const err = await spawnWithIntent(ctx, daemonDir, {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      }).catch((e) => e);

      // Phase 1235: malformed 是 generation state failure，不是合法 spawn 竞争
      expect(err).toBeInstanceOf(ProcessGenerationStateError);
      expect(err).not.toBeInstanceOf(ProcessSpawnConflictError);
      expect(err.location).toBe('spawning');
      expect(err.operation).toBe('inspect');
      expect(err.cause).toBeDefined();

      expect(ctx.spawnDetached).not.toHaveBeenCalled();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_MALFORMED);
    });

    it('throws ProcessGenerationStateError(active+inspect) when active generation is malformed', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'spawn-malformed-active';
      const daemonDir = testClawDaemonDir(tempDir, clawId);
      await fs.mkdir(getActiveDir(daemonDir), { recursive: true });
      await fs.writeFile(path.join(getActiveDir(daemonDir), GENERATION_FILE), '{not json', 'utf-8');

      const ctx = defaultCtx(nodeFs, audit);

      const err = await spawnWithIntent(ctx, daemonDir, {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      }).catch((e) => e);

      expect(err).toBeInstanceOf(ProcessGenerationStateError);
      expect(err).not.toBeInstanceOf(ProcessSpawnConflictError);
      expect(err.location).toBe('active');
      expect(err.operation).toBe('inspect');
      expect(err.cause).toBeDefined();

      expect(ctx.spawnDetached).not.toHaveBeenCalled();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_MALFORMED);
    });

    it('throws ProcessGenerationStateError(spawning+commit) when commit re-reads malformed spawning', async () => {
      const { audit } = makeAudit();
      const clawId = 'spawn-malformed-commit';
      const daemonDir = testClawDaemonDir(tempDir, clawId);

      // 模拟并发：precheck 通过（无 spawning），另一进程在 move 前留下 malformed spawning
      let moveCallCount = 0;
      const moveDirSync = nodeFs.moveDirSync.bind(nodeFs);
      vi.spyOn(nodeFs, 'moveDirSync').mockImplementation((src: string, dest: string) => {
        if (src.includes('/candidates/')) {
          moveCallCount++;
          if (moveCallCount === 1) {
            const spawning = getSpawningDir(daemonDir);
            fsSync.mkdirSync(spawning, { recursive: true });
            fsSync.writeFileSync(path.join(spawning, GENERATION_FILE), '{not json', 'utf-8');
            const err = new Error('ENOTEMPTY') as NodeJS.ErrnoException;
            err.code = 'ENOTEMPTY';
            throw err;
          }
        }
        return moveDirSync(src, dest);
      });

      const ctx = defaultCtx(nodeFs, audit);

      const err = await spawnWithIntent(ctx, daemonDir, {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      }).catch((e) => e);

      expect(err).toBeInstanceOf(ProcessGenerationStateError);
      expect(err).not.toBeInstanceOf(ProcessSpawnConflictError);
      expect(err.location).toBe('spawning');
      expect(err.operation).toBe('commit');
      expect(err.cause).toBeDefined();

      expect(ctx.spawnDetached).not.toHaveBeenCalled();
    });

  });

  /**
   * spawn poll child-died fast-fail
   *
   * 反向 2 项：
   * 1. child 半途死 → fast-fail throw "died during boot"
   * 2. isReady eventually true → happy path + 0 throw
   */
  describe('spawn-fast-fail-child-died', () => {
    let tempDir: string;
    let nodeFs: FileSystem;

    beforeEach(async () => {
      vi.restoreAllMocks();
      tempDir = await createTrackedTempDir('spawn-fast-fail-');
      await fs.mkdir(tempDir, { recursive: true });
      nodeFs = createNoFsyncFileSystem(tempDir);
      vi.clearAllMocks();
    });

    afterEach(async () => {
      await cleanupTempDir(tempDir);
    });

    it('反向 1：child 半途死 → fast-fail throw "died during boot"', async () => {
      const { audit } = makeAudit();
      const clawId = 'test-claw-die';

      const ctx = defaultCtx(nodeFs, audit, {
        isReady: () => false,
        // 模拟 child 在 boot 期间死掉；死亡检测直探 child PID
        l1IsAlive: vi.fn().mockReturnValue(false),
      });

      await expect(
        spawnWithIntent(ctx, testClawDaemonDir(tempDir, clawId), {
          command: 'node',
          args: ['/fake/daemon-entry.js', clawId],
          logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
        }),
      ).rejects.toThrow(/died during boot/);
    });

    it('反向 2：isReady eventually true → happy path + 0 throw', async () => {
      const { audit } = makeAudit();
      const clawId = 'test-claw-ready';

      let readyCallCount = 0;
      const ctx = defaultCtx(nodeFs, audit, {
        isReady: () => {
          readyCallCount++;
          return readyCallCount >= 3;
        },
      });

      const result = await spawnWithIntent(ctx, testClawDaemonDir(tempDir, clawId), {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      });

      expect(result).toBe(process.pid);
    });
  });

  /**
   * spawn event-driven readiness（phase 1317）
   */
  describe('spawn-event-driven-readiness', () => {
    let tempDir: string;
    let nodeFs: FileSystem;

    beforeEach(async () => {
      vi.restoreAllMocks();
      tempDir = await createTrackedTempDir('spawn-event-driven-');
      await fs.mkdir(tempDir, { recursive: true });
      nodeFs = createNoFsyncFileSystem(tempDir);
      vi.clearAllMocks();
    });

    afterEach(async () => {
      await cleanupTempDir(tempDir);
    });

    it('slow ready (many polls) → spawn resolves with pid / no deadline timeout', async () => {
      const SLOW_READY_VIRTUAL_ADVANCE_MS = 1_500;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const { audit } = makeAudit();
        const clawId = 'slow-boot-claw';

        let readyCallCount = 0;
        let notifyFirstReady!: () => void;
        const firstReady = new Promise<void>((resolve) => { notifyFirstReady = resolve; });
        const ctx = defaultCtx(nodeFs, audit, {
          isReady: () => {
            readyCallCount++;
            if (readyCallCount === 1) notifyFirstReady();
            return readyCallCount >= 100;
          },
        });

        const resultPromise = spawnWithIntent(ctx, testClawDaemonDir(tempDir, clawId), {
          command: 'node',
          args: ['/fake/daemon-entry.js', clawId],
          logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
        });
        // Spawn setup contains several real async filesystem turns; wait for the
        // readiness loop itself instead of guessing when its first poll is armed.
        await firstReady;
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(SLOW_READY_VIRTUAL_ADVANCE_MS);
        const result = await resultPromise;

        expect(result).toBe(process.pid);
        expect(readyCallCount).toBeGreaterThanOrEqual(100);
      } finally {
        vi.useRealTimers();
      }
    });

    it('l1IsAlive false → fast-fail throw "died during boot"', async () => {
      const { audit } = makeAudit();
      const clawId = 'crash-claw';

      const ctx = defaultCtx(nodeFs, audit, {
        isReady: () => false,
        l1IsAlive: vi.fn().mockReturnValue(false),
      });

      await expect(
        spawnWithIntent(ctx, testClawDaemonDir(tempDir, clawId), {
          command: 'node',
          args: ['/fake/daemon-entry.js', clawId],
          logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
        }),
      ).rejects.toThrow(/died during boot/);
    });

    it('ban PROCESS_SPAWN_CONFIRM_MS in src/ and tests/ (excluding this file)', () => {
      const hits: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
            continue;
          }
          if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name === 'spawn-invariants.test.ts') {
            continue;
          }
          const lines = fsSync.readFileSync(full, 'utf8').split('\n');
          lines.forEach((line, index) => {
            if (line.includes('PROCESS_SPAWN_CONFIRM_MS')) {
              hits.push(`${path.relative(process.cwd(), full)}:${index + 1}:${line.trim()}`);
            }
          });
        }
      };
      walk(path.join(process.cwd(), 'src'));
      walk(path.join(process.cwd(), 'tests'));
      expect(hits.join('\n'), `Forbidden PROCESS_SPAWN_CONFIRM_MS reference:\n${hits.join('\n')}`).toBe('');
    });
  });

  /**
   * spawn duration metric（phase 1148 / C.3）
   */
  describe('spawn-duration-metric', () => {
    let tempDir: string;
    let nodeFs: FileSystem;

    beforeEach(async () => {
      vi.restoreAllMocks();
      tempDir = await createTrackedTempDir('spawn-duration-');
      await fs.mkdir(tempDir, { recursive: true });
      nodeFs = createNoFsyncFileSystem(tempDir);
      vi.clearAllMocks();
    });

    afterEach(async () => {
      await cleanupTempDir(tempDir);
    });

    it('反向 1：PROCESS_SPAWNED emit 含 duration_ms 非 0 col', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'test-claw';
      const ctx = defaultCtx(nodeFs, audit, { isReady: () => true });

      await spawnWithIntent(ctx, testClawDaemonDir(tempDir, clawId), {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      });

      const spawnedEvents = events.filter(
        (e) => e[0] === PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_SPAWNED,
      );
      expect(spawnedEvents).toHaveLength(1);
      const durationCol = spawnedEvents[0].find((c) => typeof c === 'string' && c.startsWith('duration_ms='));
      expect(durationCol).toBeDefined();
      const durationMs = parseInt(String(durationCol).split('=')[1], 10);
      expect(durationMs).toBeGreaterThanOrEqual(0);
    });

    it('反向 2：PROCESS_SPAWN_FAILED emit 含 duration_ms 反映 fail timing', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const { audit, events } = makeAudit();
        const clawId = 'test-claw';

        const ctx = defaultCtx(nodeFs, audit, {
          isReady: () => false,
          l1IsAlive: vi.fn().mockReturnValue(false),
        });

        const start = Date.now();
        await expect(
          spawnWithIntent(ctx, testClawDaemonDir(tempDir, clawId), {
            command: 'node',
            args: ['/fake/daemon-entry.js', clawId],
            logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
          }),
        ).rejects.toThrow(/died during boot/);
        const elapsed = Date.now() - start;

        const failedEvents = events.filter(
          (e) => e[0] === PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_SPAWN_FAILED,
        );
        expect(failedEvents).toHaveLength(1);
        const durationCol = failedEvents[0].find((c) => typeof c === 'string' && c.startsWith('duration_ms='));
        expect(durationCol).toBeDefined();
        const durationMs = parseInt(String(durationCol).split('=')[1], 10);
        expect(durationMs).toBe(elapsed);
      } finally {
        vi.useRealTimers();
      }
    });

    it('反向 3：duration_ms 单调性（mock isReady delay 200ms）', async () => {
      const EXPECTED_ACCUMULATED_DURATION_MS = 210;
      const MONOTONIC_READY_VIRTUAL_ADVANCE_MS = 300;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const { audit, events } = makeAudit();
        const clawId = 'test-claw';

        let readyCallCount = 0;
        let notifyFirstReady!: () => void;
        const firstReady = new Promise<void>((resolve) => { notifyFirstReady = resolve; });
        const ctx = defaultCtx(nodeFs, audit, {
          isReady: () => {
            readyCallCount++;
            if (readyCallCount === 1) notifyFirstReady();
            return readyCallCount >= 22;
          },
        });

        const spawnPromise = spawnWithIntent(ctx, testClawDaemonDir(tempDir, clawId), {
          command: 'node',
          args: ['/fake/daemon-entry.js', clawId],
          logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
        });
        await firstReady;
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(MONOTONIC_READY_VIRTUAL_ADVANCE_MS);
        await spawnPromise;

        const spawnedEvents = events.filter(
          (e) => e[0] === PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_SPAWNED,
        );
        expect(spawnedEvents).toHaveLength(1);
        const durationCol = spawnedEvents[0].find((c) => typeof c === 'string' && c.startsWith('duration_ms='));
        expect(durationCol).toBeDefined();
        const durationMs = parseInt(String(durationCol).split('=')[1], 10);
        expect(durationMs).toBe(EXPECTED_ACCUMULATED_DURATION_MS);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /**
   * Phase 1204 Step B 新增：generation 目录提交与 child env
   */
  describe('spawn-generation-commit', () => {
    let tempDir: string;
    let nodeFs: FileSystem;

    beforeEach(async () => {
      vi.restoreAllMocks();
      tempDir = await createTrackedTempDir('spawn-gen-commit-');
      await fs.mkdir(tempDir, { recursive: true });
      nodeFs = createNoFsyncFileSystem(tempDir);
      vi.clearAllMocks();
    });

    afterEach(async () => {
      await cleanupTempDir(tempDir);
    });

    it('commits candidate → spawning and writes generation pid.json', async () => {
      const { audit } = makeAudit();
      const clawId = 'gen-commit';
      const daemonDir = testClawDaemonDir(tempDir, clawId);
      const ctx = defaultCtx(nodeFs, audit, { isReady: () => true });

      const pid = await spawnWithIntent(ctx, daemonDir, {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      });
      expect(pid).toBe(process.pid);

      const spawningDir = getSpawningDir(daemonDir);
      expect(nodeFs.existsSync(path.join(spawningDir, GENERATION_FILE))).toBe(true);
      const pidRecord = JSON.parse(nodeFs.readSync(path.join(spawningDir, PID_FILE)));
      expect(pidRecord.pid).toBe(process.pid);
      expect(pidRecord.generation_id).toBeDefined();

      // Step E：legacy status/pid artifact 已删除
      const legacyPidFile = path.join(tempDir, 'claws', clawId, 'status', 'pid');
      expect(fsSync.existsSync(legacyPidFile)).toBe(false);

      // candidate 目录已整体 move 走
      const candidateDirs = await fs.readdir(path.join(daemonDir, 'status', 'process', 'candidates'));
      expect(candidateDirs).toHaveLength(0);
    });

    it('passes only caller authorization plus the generated identity to L1', async () => {
      const { audit } = makeAudit();
      const clawId = 'gen-env';
      const daemonDir = testClawDaemonDir(tempDir, clawId);
      const spawnDetached = vi.fn().mockResolvedValue({ kind: 'spawned', pid: process.pid });
      const ctx = defaultCtx(nodeFs, audit, { isReady: () => true, spawnDetached });
      const secretKey = 'PHASE2146_PM_UNAUTHORIZED_SECRET';
      const previousSecret = process.env[secretKey];
      const previousGeneration = process.env[PROCESS_GENERATION_ENV];
      process.env[secretKey] = 'do-not-inherit';
      process.env[PROCESS_GENERATION_ENV] = 'host-generation-must-not-win';

      try {
        await spawnWithIntent(ctx, daemonDir, {
          command: 'node',
          args: ['/fake/daemon-entry.js', clawId],
          logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
          env: { CHESTNUT_ROOT: '/caller-root', CALLER_AUTHORIZED: 'yes' },
        });

        const generationId = JSON.parse(nodeFs.readSync(path.join(getSpawningDir(daemonDir), GENERATION_FILE))).generation_id;
        expect(spawnDetached).toHaveBeenCalledTimes(1);
        expect(spawnDetached.mock.calls[0][2].env).toEqual({
          CHESTNUT_ROOT: '/caller-root',
          CALLER_AUTHORIZED: 'yes',
          [PROCESS_GENERATION_ENV]: generationId,
        });
      } finally {
        if (previousSecret === undefined) delete process.env[secretKey];
        else process.env[secretKey] = previousSecret;
        if (previousGeneration === undefined) delete process.env[PROCESS_GENERATION_ENV];
        else process.env[PROCESS_GENERATION_ENV] = previousGeneration;
      }
    });

    it('precheck rejects a foreign spawning generation with typed conflict', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'gen-foreign';
      const daemonDir = testClawDaemonDir(tempDir, clawId);
      const foreignGeneration = 'gen-foreign-id';
      await fs.mkdir(getSpawningDir(daemonDir), { recursive: true });
      await fs.writeFile(
        path.join(getSpawningDir(daemonDir), GENERATION_FILE),
        JSON.stringify({
          schema_version: 1,
          generation_id: foreignGeneration,
          daemon_dir: daemonDir,
          parent_pid: 9999,
          created_at: new Date().toISOString(),
        }),
        'utf-8',
      );

      const ctx = defaultCtx(nodeFs, audit);

      const err = await spawnWithIntent(ctx, daemonDir, {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      }).catch((e) => e);

      // Phase 1235: 合法竞争 = spawn conflict(spawn_in_progress) + 磁盘 winner generation ID
      expect(err).toBeInstanceOf(ProcessSpawnConflictError);
      expect(err.reason).toBe('spawn_in_progress');
      expect(err.generationId).toBe(foreignGeneration);

      expect(ctx.spawnDetached).not.toHaveBeenCalled();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_COMMIT_LOST);
    });

    it('commit race collision re-reads winner and loses without overwrite', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'gen-race';
      const daemonDir = testClawDaemonDir(tempDir, clawId);
      const foreignGeneration = 'gen-winner';

      // 模拟并发：precheck 后另一进程先 commit，本进程 move 时 collision
      let moveCallCount = 0;
      const moveDirSync = nodeFs.moveDirSync.bind(nodeFs);
      vi.spyOn(nodeFs, 'moveDirSync').mockImplementation((src: string, dest: string) => {
        if (src.includes('/candidates/')) {
          moveCallCount++;
          if (moveCallCount === 1) {
            // 伪造 winner 已占 spawning
            const spawning = getSpawningDir(daemonDir);
            fsSync.mkdirSync(spawning, { recursive: true });
            fsSync.writeFileSync(
              path.join(spawning, GENERATION_FILE),
              JSON.stringify({
                schema_version: 1,
                generation_id: foreignGeneration,
                daemon_dir: daemonDir,
                parent_pid: 9999,
                created_at: new Date().toISOString(),
              }, null, 2),
              'utf-8',
            );
            const err = new Error('ENOTEMPTY') as NodeJS.ErrnoException;
            err.code = 'ENOTEMPTY';
            throw err;
          }
        }
        return moveDirSync(src, dest);
      });

      const ctx = defaultCtx(nodeFs, audit);

      const err = await spawnWithIntent(ctx, daemonDir, {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      }).catch((e) => e);

      // Phase 1235: commit 输 foreign generation = spawn conflict(commit_lost) + winner ID
      expect(err).toBeInstanceOf(ProcessSpawnConflictError);
      expect(err.reason).toBe('commit_lost');
      expect(err.generationId).toBe(foreignGeneration);

      expect(ctx.spawnDetached).not.toHaveBeenCalled();
      const spawningRecord = JSON.parse(nodeFs.readSync(path.join(getSpawningDir(daemonDir), GENERATION_FILE)));
      expect(spawningRecord.generation_id).toBe(foreignGeneration);
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_COMMIT_LOST);
    });
  });

  /**
   * Phase 1204 Step B 新增：spawn 失败处置（无孤儿、无悬空 spawning）
   */
  describe('spawn-failure-disposition', () => {
    let tempDir: string;
    let nodeFs: FileSystem;

    beforeEach(async () => {
      vi.restoreAllMocks();
      tempDir = await createTrackedTempDir('spawn-fail-disp-');
      await fs.mkdir(tempDir, { recursive: true });
      nodeFs = createNoFsyncFileSystem(tempDir);
      vi.clearAllMocks();
    });

    afterEach(async () => {
      await cleanupTempDir(tempDir);
    });

    it('retires spawning generation with failure fact when child dies during boot', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'fail-disposition';
      const daemonDir = testClawDaemonDir(tempDir, clawId);
      const ctx = defaultCtx(nodeFs, audit, {
        isReady: () => false,
        l1IsAlive: vi.fn().mockReturnValue(false),
      });

      await expect(
        spawnWithIntent(ctx, daemonDir, {
          command: 'node',
          args: ['/fake/daemon-entry.js', clawId],
          logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
        }),
      ).rejects.toThrow(/died during boot/);

      expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
      // 查找 retired 目录
      const retiredRoot = path.join(daemonDir, 'status', 'process', 'retired');
      const retiredEntries = await fs.readdir(retiredRoot);
      expect(retiredEntries).toHaveLength(1);
      const retiredDir = path.join(retiredRoot, retiredEntries[0]);
      const failure = JSON.parse(nodeFs.readSync(path.join(retiredDir, FAILURE_FILE)));
      expect(failure.reason).toContain('died during boot');
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_SPAWN_FAILED);
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_FAILED);
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_RETIRED);
    });


  });

  /**
   * phase 1779: orphan cleanup failure spawn gate——
   * process list 不可用 / SIGTERM 失败 / 存活复核失败均不 spawn；
   * 仅 clear / not_needed 放行；blocked 保留 stage + 原始 error + 候选 pid evidence。
   */
  describe('orphan-cleanup-spawn-gate (phase 1779)', () => {
    let tempDir: string;
    let nodeFs: FileSystem;

    beforeEach(async () => {
      vi.restoreAllMocks();
      tempDir = await createTrackedTempDir('spawn-orphan-gate-');
      await fs.mkdir(tempDir, { recursive: true });
      nodeFs = createNoFsyncFileSystem(tempDir);
      vi.clearAllMocks();
      orphanFind.impl = () => [];  // 默认无 orphan
    });

    afterEach(async () => {
      orphanFind.impl = () => [];  // 恢复默认（确定性空列表）
      await cleanupTempDir(tempDir);
    });

    function gateCtx(
      audit: ProcessManagerContext['audit'],
      overrides: Partial<ProcessManagerContext> = {},
    ): ProcessManagerContext {
      // kill 一律 mock：绝不向真实进程发信号
      return defaultCtx(nodeFs, audit, { kill: vi.fn(), ...overrides });
    }

    function gateOpts(clawId: string) {
      return {
        command: 'node',
        args: ['/fake/daemon-entry.js', clawId],
        logFile: path.join(tempDir, 'claws', clawId, 'logs', 'daemon.log'),
      };
    }

    it('blocked owner disposition → ProcessOrphanCleanupError(verify) + 0 spawn', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'orphan-disposition-blocked';
      const daemonDir = testClawDaemonDir(tempDir, clawId);

      const ctx = gateCtx(audit, {
        reconcileOrphans: async () => ({
          kind: 'blocked',
          requestId: 'request-blocked',
          summary: 'owned targets incomplete: orphan=unknown',
          targets: [{ generationId: 'orphan', outcome: 'unknown', evidenceId: 'step_blocked' }],
        }),
      });
      const err = await spawnWithIntent(ctx, daemonDir, gateOpts(clawId)).catch((e) => e);

      expect(err).toBeInstanceOf(ProcessOrphanCleanupError);
      expect(err.stage).toBe('verify');
      expect(err.pids).toEqual([]);
      expect(ctx.spawnDetached).not.toHaveBeenCalled();
      const blocked = events.find((e) => e[0] === PROCESS_MANAGER_AUDIT_EVENTS.ORPHAN_CLEANUP_BLOCKED);
      expect(blocked).toBeDefined();
      expect(blocked).toContain('stage=verify');
    });

    it('blocked owner disposition keeps the summary and blocks every later step', async () => {
      const { audit } = makeAudit();
      const clawId = 'orphan-disposition-survived';
      const daemonDir = testClawDaemonDir(tempDir, clawId);

      const ctx = gateCtx(audit, {
        reconcileOrphans: async () => ({
          kind: 'blocked',
          requestId: 'request-survived',
          summary: 'owned targets incomplete: orphan=still_alive',
          targets: [{ generationId: 'orphan', outcome: 'still_alive', evidenceId: 'step_survived' }],
        }),
      });
      const err = await spawnWithIntent(ctx, daemonDir, gateOpts(clawId)).catch((e) => e);

      expect(err).toBeInstanceOf(ProcessOrphanCleanupError);
      expect(err.stage).toBe('verify');
      expect(String(err.cause)).toContain('still_alive');
      expect(ctx.spawnDetached).not.toHaveBeenCalled();
      expect(ctx.kill).not.toHaveBeenCalled();
    });

    it('complete owner disposition clears the gate and spawns', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'orphan-disposition-clear';
      const daemonDir = testClawDaemonDir(tempDir, clawId);

      const ctx = gateCtx(audit, {
        reconcileOrphans: async () => ({
          kind: 'complete',
          requestId: 'request-clear',
          summary: 'disposed 1 owned target(s)',
          targets: [{ generationId: 'orphan', outcome: 'gone', evidenceId: 'step_gone' }],
        }),
      });
      const pid = await spawnWithIntent(ctx, daemonDir, gateOpts(clawId));

      expect(pid).toBe(process.pid);
      expect(ctx.spawnDetached).toHaveBeenCalledTimes(1);
      expect(events.map((e) => e[0])).not.toContain(PROCESS_MANAGER_AUDIT_EVENTS.ORPHAN_CLEANUP_BLOCKED);
    });

    it('无 orphan（not_needed）→ 正常 spawn、无 blocked audit', async () => {
      const { audit, events } = makeAudit();
      const clawId = 'orphan-none';
      const daemonDir = testClawDaemonDir(tempDir, clawId);

      const ctx = gateCtx(audit);
      const pid = await spawnWithIntent(ctx, daemonDir, gateOpts(clawId));

      expect(pid).toBe(process.pid);
      expect(ctx.kill).not.toHaveBeenCalled();
      expect(ctx.spawnDetached).toHaveBeenCalledTimes(1);
      expect(events.map((e) => e[0])).not.toContain(PROCESS_MANAGER_AUDIT_EVENTS.ORPHAN_CLEANUP_BLOCKED);
    });
  });
});
