/**
 * ProcessManager 单元测试（Phase 1204 Step E：generation 权威；phase 1773 liveness typed union）
 *
 * 测试可隔离的纯逻辑单元（不涉及真实子进程启动）
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { testClawDaemonDir, testMotionDaemonDir } from '../helpers/daemon-dir.js';
import * as fs from 'fs';
import * as path from 'path';
import { createTempDir, cleanupTempDir } from '../utils/temp.js';
import { ProcessManager, ProcessSpawnConflictError } from '../../src/foundation/process-manager/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { DEAD_PID } from '../helpers/dead-pid.js';
import { writeActiveGenerationSync } from '../helpers/generation-fixtures.js';
import type { ProcessRef, ProcessTargetObservation } from '../../src/foundation/process-exec/index.js';
import { makeProcessRefCaptureForTest } from '../helpers/process-ref-inspector.js';
import { ownerComplete } from '../helpers/process-owner.js';

const aliveObservation: ProcessTargetObservation = {
  kind: 'alive', evidence: { version: 1, atMs: 0, facts: [] },
};

describe('ProcessManager', () => {
  let tempDir: string;
  let fsInstance: NodeFileSystem;
  let processManager: ProcessManager;
  let audit: { write: (...args: any[]) => void };
  let auditEvents: Array<[string, ...any[]]>;

  beforeEach(async () => {
    tempDir = await createTempDir();
    fsInstance = new NodeFileSystem({ baseDir: tempDir });
    auditEvents = [];
    audit = {
      write: (...args: any[]) => auditEvents.push(args as [string, ...any[]]),
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    };
    processManager = new ProcessManager(fsInstance, audit);
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  describe('isAlive', () => {
    it('should return false when no active generation exists', () => {
      const result = processManager.liveness(testClawDaemonDir(tempDir, 'nonexistent-claw'));
      expect(result.kind).toBe('absent');
    });

    it('should return false when active generation is malformed', () => {
      const daemonDir = testClawDaemonDir(tempDir, 'malformed-claw');
      const activeDir = path.join(daemonDir, 'status', 'process', 'active');
      fs.mkdirSync(activeDir, { recursive: true });
      fs.writeFileSync(path.join(activeDir, 'generation.json'), 'not-a-number');

      const result = processManager.liveness(daemonDir);
      expect(result.kind).toBe('malformed');
    });

    it('should return false when active pid record is missing', () => {
      const daemonDir = testClawDaemonDir(tempDir, 'no-pid-claw');
      const activeDir = path.join(daemonDir, 'status', 'process', 'active');
      fs.mkdirSync(activeDir, { recursive: true });
      fs.writeFileSync(
        path.join(activeDir, 'generation.json'),
        JSON.stringify({ schema_version: 1, generation_id: 'gen-1', daemon_dir: daemonDir, parent_pid: process.pid, created_at: new Date().toISOString() }),
      );

      const result = processManager.liveness(daemonDir);
      expect(result.kind).toBe('absent');
    });
  });

  describe('stop', () => {
    it('should return not_running with an explicit intent and no active generation', async () => {
      const daemonDir = testClawDaemonDir(tempDir, 'nonexistent-claw');
      fs.mkdirSync(daemonDir, { recursive: true });
      await expect(processManager.requestRunMode(daemonDir, 'stopped')).resolves.toMatchObject({ kind: 'committed' });
      const result = await processManager.stop(daemonDir);
      expect(result).toEqual({ kind: 'not_running' });
    });

    it('fails closed when no explicit intent exists', async () => {
      const result = await processManager.stop(testClawDaemonDir(tempDir, 'no-intent'));
      expect(result).toMatchObject({ kind: 'failed', stage: 'target_lookup' });
    });

    it('probe 不删 stale generation（phase 879 M#1 单一职责）', async () => {
      const daemonDir = testClawDaemonDir(tempDir, 'test-claw');
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: DEAD_PID });

      expect(processManager.liveness(daemonDir).kind).toBe('dead');

      // generation 文件不应被 probe 清理（M#1 probe ≠ delete）
      expect(fs.existsSync(path.join(daemonDir, 'status', 'process', 'active', 'generation.json'))).toBe(true);
    });

    it('stop 通过 owner 步骤确认 gone 后退役同一 active generation', async () => {
      const daemonDir = testClawDaemonDir(tempDir, 'test-claw-2');
      const begin = vi.fn((ref: ProcessRef) => {
        expect(ref).toBe(makeProcessRefCaptureForTest(DEAD_PID).value);
        return ownerComplete('gone');
      });
      const advance = vi.fn(async () => ownerComplete('gone'));
      const kill = vi.fn();
      processManager = new ProcessManager(fsInstance, audit,
        pid => makeProcessRefCaptureForTest(pid), undefined, () => aliveObservation,
        kill, undefined, begin, advance);
      fs.mkdirSync(daemonDir, { recursive: true });
      await expect(processManager.requestRunMode(daemonDir, 'stopped')).resolves.toMatchObject({ kind: 'committed' });
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-2', pid: DEAD_PID });

      const result = await processManager.stop(daemonDir);
      expect(result).toEqual({ kind: 'stopped', pid: DEAD_PID, via: 'confirmed_gone' });
      expect(begin).toHaveBeenCalledTimes(1);
      expect(advance).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();

      // active generation 应该被 stop 处置到 retired
      expect(fs.existsSync(path.join(daemonDir, 'status', 'process', 'active', 'generation.json'))).toBe(false);
      expect(fs.existsSync(path.join(daemonDir, 'status', 'process', 'retired', 'gen-2', 'generation.json'))).toBe(true);
    });
  });

  describe('dirResolver', () => {
    it('should use default path (claws/{id}) when no resolver provided', () => {
      const daemonDir = testClawDaemonDir(tempDir, 'test-claw');
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: 12345 });

      const result = processManager.liveness(daemonDir);
      expect(result.kind).toBe('dead');
    });

    it('should read motion daemonDir when caller resolves path', () => {
      const motionDir = testMotionDaemonDir(tempDir);
      writeActiveGenerationSync(motionDir, { generationId: 'gen-motion', pid: 12345 });

      const result = processManager.liveness(motionDir);
      expect(result.kind).toBe('dead');
    });

    it('should read claw daemonDir when caller resolves path', () => {
      const daemonDir = testClawDaemonDir(tempDir, 'test-claw');
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: 12345 });

      const result = processManager.liveness(daemonDir);
      expect(result.kind).toBe('dead');
    });
  });

  describe('liveness edge cases', () => {
    it('malformed active generation → kind malformed + file generation.json', () => {
      const daemonDir = testClawDaemonDir(tempDir, 'bad-gen-claw');
      const activeDir = path.join(daemonDir, 'status', 'process', 'active');
      fs.mkdirSync(activeDir, { recursive: true });
      fs.writeFileSync(path.join(activeDir, 'generation.json'), 'not-json');

      const result = processManager.liveness(daemonDir);
      expect(result.kind).toBe('malformed');
      if (result.kind === 'malformed') {
        expect(result.file).toBe('generation.json');
        expect(result.evidence).toBeDefined();
      }
    });

    it('missing active generation → absent missing_active', () => {
      const result = processManager.liveness(testClawDaemonDir(tempDir, 'no-gen-claw'));
      expect(result).toEqual({ kind: 'absent', reason: 'missing_active' });
    });
  });

  describe('isAlive with live process', () => {
    it('should return alive kind with current process pid when active generation points to current process', () => {
      const daemonDir = testClawDaemonDir(tempDir, 'live-claw');
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-live', pid: process.pid });

      processManager = new ProcessManager(fsInstance, audit, undefined, undefined, () => aliveObservation);
      const result = processManager.liveness(daemonDir);
      expect(result.kind).toBe('alive');
      if (result.kind === 'alive') {
        expect(result.pid).toBe(process.pid);
      }
    });
  });

  describe('spawn', () => {
    it('should throw a typed spawn conflict when active generation is alive', async () => {
      const daemonDir = testClawDaemonDir(tempDir, 'existing-claw');
      processManager = new ProcessManager(fsInstance, audit, undefined, undefined, () => aliveObservation);
      fs.mkdirSync(daemonDir, { recursive: true });
      await expect(processManager.requestRunMode(daemonDir, 'running')).resolves.toMatchObject({ kind: 'committed' });
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-existing', pid: process.pid });

      await expect(
        processManager.spawn(daemonDir, {
          command: 'node',
          args: ['/fake/daemon-entry.js', 'existing-claw'],
          logFile: path.join(tempDir, 'claws', 'existing-claw', 'logs', 'daemon.log'),
          env: { ...process.env },
        })
      ).rejects.toBeInstanceOf(ProcessSpawnConflictError);
    });

    it('should identify the active owner and generation in the spawn conflict', async () => {
      const daemonDir = testClawDaemonDir(tempDir, 'busy-claw');
      processManager = new ProcessManager(fsInstance, audit, undefined, undefined, () => aliveObservation);
      fs.mkdirSync(daemonDir, { recursive: true });
      await expect(processManager.requestRunMode(daemonDir, 'running')).resolves.toMatchObject({ kind: 'committed' });
      writeActiveGenerationSync(daemonDir, { generationId: 'gen-busy', pid: process.pid });

      try {
        await processManager.spawn(daemonDir, {
          command: 'node',
          args: ['/fake/daemon-entry.js', 'busy-claw'],
          logFile: path.join(tempDir, 'claws', 'busy-claw', 'logs', 'daemon.log'),
          env: { ...process.env },
        });
        expect.fail('should have thrown');
      } catch (err: any) {
        expect(err).toBeInstanceOf(ProcessSpawnConflictError);
        expect(err).toMatchObject({ daemonDir, reason: 'active_owner', generationId: 'gen-busy' });
        expect(err.message).toContain('busy-claw');
        expect(err.message).toContain('active_owner');
        expect(err.message).toContain('gen-busy');
      }
    });
  });
});
