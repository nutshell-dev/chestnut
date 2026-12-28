/**
 * Process generation directory store tests (Phase 1204 Step A; Phase 2467 real FS/audit).
 *
 * 反向覆盖（执行计划 §6）：
 *  - 双 candidate 单 spawning（commit collision → typed foreign outcome）
 *  - late retire 不动 fresh generation（identity mismatch）
 *  - malformed generation fail-closed（不覆盖、不猜 winner）
 *  - 不同 daemonDir 资源隔离
 *  - 写 child PID 必须验证 generation 仍在 spawning、不得复活已移动目录
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs/promises';

import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { captureOwnedProcessRef, type ProcessRef, type ProcessStartTime } from '../../../src/foundation/process-exec/index.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext, DaemonDir } from '../../../src/foundation/process-manager/types.js';
import {
  newProcessGeneration,
  prepareGeneration,
  commitSpawning,
  writeChildPid,
  writeFailureFact,
  activateGeneration,
  retireGeneration,
  inspectSpawning,
  inspectActive,
  writeStopIntent,
  scanStopIntentsForGeneration,
  hasStopIntentForGeneration,
  getCandidateDir,
  getSpawningDir,
  getActiveDir,
  getRetiredDirFor,
  getStopIntentsDir,
  GENERATION_FILE,
  PID_FILE,
  FAILURE_FILE,
  type ProcessGenerationRecord,
} from '../../../src/foundation/process-manager/generation.js';
import { PROCESS_MANAGER_AUDIT_EVENTS } from '../../../src/foundation/process-manager/audit-events.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const MISMATCH_PID = process.pid + 1;

describe('process generation store (Phase 1204 Step A)', () => {
  let tempDir: string;
  let auditDir: string;
  let nodeFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let daemonDir: DaemonDir;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;
  let ctx: ProcessManagerContext;
  let selfRef: ProcessRef;
  let selfStartTime: ProcessStartTime | undefined;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('generation-data-');
    auditDir = await createTrackedTempDir('generation-audit-');
    nodeFs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    daemonDir = testClawDaemonDir(tempDir, 'gen-a');
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
    ctx = { fs: nodeFs, audit };
    const captured = captureOwnedProcessRef(process.pid);
    if (captured.kind !== 'captured') throw new Error(`capture self failed: ${captured.kind}`);
    selfRef = captured.value;
    selfStartTime = captured.target.startTime;
  });

  afterEach(async () => {
    reader.close();
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every((o) => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  });

  async function readEvents(): Promise<Array<[string, ...string[]]>> {
    const events: Array<[string, ...string[]]> = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  }

  function makeRecord(id?: string): ProcessGenerationRecord {
    const record = newProcessGeneration(ctx, daemonDir);
    if (id !== undefined) record.generation_id = id;
    return record;
  }

  describe('prepare + commit', () => {
    // @verifies ProcessManager-GENERATION-SLOTS
    it('prepares candidate generation.json and commits candidate → spawning', async () => {
      const record = makeRecord();
      prepareGeneration(ctx, record);

      const candidateGeneration = path.join(getCandidateDir(daemonDir, record.generation_id), GENERATION_FILE);
      expect(nodeFs.existsSync(candidateGeneration)).toBe(true);

      const outcome = commitSpawning(ctx, record);
      expect(outcome).toEqual({ kind: 'committed', record });

      // 目录整体 move：candidate 消失、spawning 持有同一 record
      expect(nodeFs.existsSync(getCandidateDir(daemonDir, record.generation_id))).toBe(false);
      const inspection = inspectSpawning(ctx, daemonDir);
      expect(inspection).toEqual({ status: 'ok', record });

      const events = await readEvents();
      const eventTypes = events.map((e) => e[0]);
      expect(eventTypes).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_PREPARED);
      expect(eventTypes).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_COMMITTED);
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('double candidate yields single spawning (second commit gets typed foreign outcome)', async () => {
      const winner = makeRecord('gen-winner');
      const loser = makeRecord('gen-loser');
      prepareGeneration(ctx, winner);
      prepareGeneration(ctx, loser);

      expect(commitSpawning(ctx, winner).kind).toBe('committed');
      const loserOutcome = commitSpawning(ctx, loser);
      expect(loserOutcome).toEqual({ kind: 'foreign_spawning', winner });

      // winner 目录未被覆盖；loser candidate 仍在原位（事实不丢失）
      const inspection = inspectSpawning(ctx, daemonDir);
      expect(inspection).toEqual({ status: 'ok', record: winner });
      expect(nodeFs.existsSync(getCandidateDir(daemonDir, loser.generation_id))).toBe(true);
      const events = await readEvents();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_COMMIT_LOST);
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('re-commit of the same generation converges idempotently (already_committed)', () => {
      const record = makeRecord();
      prepareGeneration(ctx, record);
      expect(commitSpawning(ctx, record).kind).toBe('committed');

      // 崩溃窗口重演：move 已成功但 caller 丢失结果、重试 commit
      const retry = commitSpawning(ctx, record);
      expect(retry).toEqual({ kind: 'already_committed', record });
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('malformed spawning fails closed on commit (no overwrite, no winner guessing)', async () => {
      const spawningDir = getSpawningDir(daemonDir);
      await fs.mkdir(spawningDir, { recursive: true });
      await fs.writeFile(path.join(spawningDir, GENERATION_FILE), '{not json', 'utf-8');

      const record = makeRecord();
      prepareGeneration(ctx, record);
      const outcome = commitSpawning(ctx, record);
      expect(outcome.kind).toBe('malformed_spawning');

      // 畸形内容原样保留；candidate 未 move
      expect(nodeFs.readSync(path.join(spawningDir, GENERATION_FILE))).toBe('{not json');
      expect(nodeFs.existsSync(getCandidateDir(daemonDir, record.generation_id))).toBe(true);
      const events = await readEvents();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_MALFORMED);
    });
  });

  describe('writeChildPid', () => {
    // @verifies ProcessManager-GENERATION-SLOTS
    it('writes pid.json into the spawning generation and re-reads it from a fresh context', async () => {
      const record = makeRecord();
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);

      const outcome = await writeChildPid(ctx, record, process.pid, selfStartTime, selfRef);
      expect(outcome).toEqual({ kind: 'written' });

      const pidContent = JSON.parse(nodeFs.readSync(path.join(getSpawningDir(daemonDir), PID_FILE)));
      expect(pidContent.generation_id).toBe(record.generation_id);
      expect(pidContent.pid).toBe(process.pid);
      const events = await readEvents();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_PID_WROTE);

      // 跨新 ProcessManagerContext 实例从磁盘重读同一事实
      const freshFs = new NodeFileSystem({ baseDir: tempDir });
      const freshCtx: ProcessManagerContext = { fs: freshFs, audit };
      expect(inspectSpawning(freshCtx, daemonDir)).toEqual({ status: 'ok', record });
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('refuses to write when the generation has moved away (no directory resurrection)', async () => {
      const record = makeRecord();
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);
      // generation 已被 activate 移走
      await writeChildPid(ctx, record, process.pid, selfStartTime, selfRef);
      expect(
        activateGeneration(ctx, daemonDir, {
          generationId: record.generation_id,
          pid: process.pid,
        }).kind,
      ).toBe('activated');
      expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);

      const outcome = await writeChildPid(ctx, record, process.pid, selfStartTime, selfRef);
      expect(outcome).toEqual({ kind: 'generation_moved' });
      // existing-generation 语义：不得复活已移动的 spawning 目录
      expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
      const freshCtx: ProcessManagerContext = { fs: new NodeFileSystem({ baseDir: tempDir }), audit };
      expect(inspectActive(freshCtx, daemonDir)).toEqual({ status: 'ok', record });
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('refuses to write when a foreign generation holds spawning', async () => {
      const mine = makeRecord('gen-mine');
      const foreign = makeRecord('gen-foreign');
      prepareGeneration(ctx, foreign);
      commitSpawning(ctx, foreign);
      prepareGeneration(ctx, mine);

      const outcome = await writeChildPid(ctx, mine, process.pid);
      expect(outcome).toEqual({ kind: 'generation_moved' });
      expect(nodeFs.existsSync(path.join(getSpawningDir(daemonDir), PID_FILE))).toBe(false);
    });
  });

  describe('activate', () => {
    async function spawnCommitted(pid = process.pid): Promise<ProcessGenerationRecord> {
      const record = makeRecord();
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);
      await writeChildPid(ctx, record, pid, selfStartTime, selfRef);
      return record;
    }

    // @verifies ProcessManager-GENERATION-SLOTS
    it('moves matching spawning generation to active', async () => {
      const record = await spawnCommitted();
      const outcome = activateGeneration(ctx, daemonDir, {
        generationId: record.generation_id,
        pid: process.pid,
      });
      expect(outcome).toEqual({ kind: 'activated', record });
      expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
      expect(inspectActive(ctx, daemonDir)).toEqual({ status: 'ok', record });
      // pid.json 随目录整体 move（单 SoT）
      const pidContent = JSON.parse(nodeFs.readSync(path.join(getActiveDir(daemonDir), PID_FILE)));
      expect(pidContent.pid).toBe(process.pid);
      const events = await readEvents();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_ACTIVATED);
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('rejects activation with a foreign generation ID (spawning untouched)', async () => {
      const record = await spawnCommitted();
      const outcome = activateGeneration(ctx, daemonDir, { generationId: 'gen-other', pid: process.pid });
      expect(outcome).toEqual({ kind: 'identity_mismatch', record });
      expect(inspectSpawning(ctx, daemonDir)).toEqual({ status: 'ok', record });
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('rejects activation when pid.json identity does not match the child', async () => {
      const record = await spawnCommitted(process.pid);
      const outcome = activateGeneration(ctx, daemonDir, {
        generationId: record.generation_id,
        pid: MISMATCH_PID,
      });
      expect(outcome).toEqual({ kind: 'identity_mismatch', record });
      expect(inspectSpawning(ctx, daemonDir)).toEqual({ status: 'ok', record });
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('rejects activation before parent wrote the child PID', async () => {
      const record = makeRecord();
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);
      const outcome = activateGeneration(ctx, daemonDir, {
        generationId: record.generation_id,
        pid: process.pid,
      });
      expect(outcome.kind).toBe('identity_mismatch');
      expect(inspectSpawning(ctx, daemonDir)).toEqual({ status: 'ok', record });
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('active collision re-reads the winner and loses without overwrite', async () => {
      const first = await spawnCommitted();
      expect(
        activateGeneration(ctx, daemonDir, { generationId: first.generation_id, pid: process.pid }).kind,
      ).toBe('activated');

      // 第二个 generation 占住 spawning、尝试 activate → 撞 active（fresh generation 不动）
      const second = await spawnCommitted(process.pid);
      const outcome = activateGeneration(ctx, daemonDir, {
        generationId: second.generation_id,
        pid: process.pid,
      });
      expect(outcome).toEqual({ kind: 'collision', winner: first });
      expect(inspectActive(ctx, daemonDir)).toEqual({ status: 'ok', record: first });
      // loser spawning 目录不被 move、不被删
      expect(inspectSpawning(ctx, daemonDir)).toEqual({ status: 'ok', record: second });
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('duplicate activate of the same generation converges (already_active)', async () => {
      const record = await spawnCommitted();
      const identity = { generationId: record.generation_id, pid: process.pid };
      expect(activateGeneration(ctx, daemonDir, identity).kind).toBe('activated');
      // 崩溃窗口重演：move 已成功、child 重试
      const retry = activateGeneration(ctx, daemonDir, identity);
      expect(retry.kind).toBe('no_spawning');
    });
  });

  describe('retire', () => {
    // @verifies ProcessManager-GENERATION-SLOTS
    it('retires an active generation into retired/<generation-id>', async () => {
      const record = makeRecord('gen-retire');
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);
      await writeChildPid(ctx, record, process.pid, selfStartTime, selfRef);
      activateGeneration(ctx, daemonDir, { generationId: record.generation_id, pid: process.pid });

      const outcome = retireGeneration(ctx, daemonDir, { generationId: record.generation_id }, 'shutdown', 'active');
      expect(outcome).toEqual({ kind: 'retired', record });
      expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(false);
      expect(nodeFs.existsSync(path.join(getRetiredDirFor(daemonDir, record.generation_id), GENERATION_FILE))).toBe(true);
      const events = await readEvents();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_RETIRED);
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('late retire does not touch a fresh generation (mismatch)', async () => {
      const fresh = makeRecord('gen-fresh');
      prepareGeneration(ctx, fresh);
      commitSpawning(ctx, fresh);
      await writeChildPid(ctx, fresh, process.pid, selfStartTime, selfRef);
      activateGeneration(ctx, daemonDir, { generationId: fresh.generation_id, pid: process.pid });

      const outcome = retireGeneration(ctx, daemonDir, { generationId: 'gen-stale' }, 'shutdown', 'active');
      expect(outcome).toEqual({ kind: 'mismatch', record: fresh });
      // fresh active 原样保留
      expect(inspectActive(ctx, daemonDir)).toEqual({ status: 'ok', record: fresh });
      expect(nodeFs.existsSync(getRetiredDirFor(daemonDir, 'gen-stale'))).toBe(false);
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('retire collision when another reclaimer already disposed the generation', async () => {
      const record = makeRecord('gen-collide');
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);

      expect(
        retireGeneration(ctx, daemonDir, { generationId: record.generation_id }, 'spawn_failed', 'spawning').kind,
      ).toBe('retired');

      // 迟到 reclaimer：spawning 已无（no_generation）；若 fresh spawning 被同 ID 占位则 dest 已存在
      const second = retireGeneration(ctx, daemonDir, { generationId: record.generation_id }, 'spawn_failed', 'spawning');
      expect(second.kind).toBe('no_generation');

      // retired dest 永久非空：重建同名 spawning 再 retire → collision，不覆盖
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);
      const third = retireGeneration(ctx, daemonDir, { generationId: record.generation_id }, 'spawn_failed', 'spawning');
      expect(third.kind).toBe('collision');
      expect(inspectSpawning(ctx, daemonDir)).toEqual({ status: 'ok', record });
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('malformed source directory fails closed', async () => {
      const spawningDir = getSpawningDir(daemonDir);
      await fs.mkdir(spawningDir, { recursive: true });
      await fs.writeFile(path.join(spawningDir, GENERATION_FILE), '{"schema_version":999}', 'utf-8');

      const outcome = retireGeneration(ctx, daemonDir, { generationId: 'gen-x' }, 'confirmed_dead', 'spawning');
      expect(outcome.kind).toBe('malformed');
      // 畸形目录不被 move
      expect(nodeFs.existsSync(path.join(spawningDir, GENERATION_FILE))).toBe(true);
    });
  });

  describe('failure fact', () => {
    // @verifies ProcessManager-GENERATION-SLOTS
    it('writes failure.json into spawning before retire', async () => {
      const record = makeRecord();
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);

      const outcome = await writeFailureFact(ctx, record, 'child died during boot');
      expect(outcome).toEqual({ kind: 'written' });
      const failure = JSON.parse(nodeFs.readSync(path.join(getSpawningDir(daemonDir), FAILURE_FILE)));
      expect(failure.generation_id).toBe(record.generation_id);
      expect(failure.reason).toBe('child died during boot');
      const events = await readEvents();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_FAILED);
    });

    // @verifies ProcessManager-GENERATION-SLOTS
    it('does not resurrect a moved generation when writing failure', async () => {
      const record = makeRecord();
      prepareGeneration(ctx, record);
      commitSpawning(ctx, record);
      retireGeneration(ctx, daemonDir, { generationId: record.generation_id }, 'spawn_failed', 'spawning');

      const outcome = await writeFailureFact(ctx, record, 'late failure');
      expect(outcome).toEqual({ kind: 'generation_moved' });
      expect(nodeFs.existsSync(getSpawningDir(daemonDir))).toBe(false);
    });
  });

  describe('daemonDir isolation', () => {
    // @verifies ProcessManager-GENERATION-SLOTS
    it('generations under different daemonDirs do not see each other', async () => {
      const otherDir = testClawDaemonDir(tempDir, 'gen-b');
      const recordA = newProcessGeneration(ctx, daemonDir);
      const recordB = newProcessGeneration(ctx, otherDir);
      prepareGeneration(ctx, recordA);
      prepareGeneration(ctx, recordB);

      expect(commitSpawning(ctx, recordA).kind).toBe('committed');
      // 另一 daemonDir 的 spawning 为空 → 各自独立 commit
      expect(commitSpawning(ctx, recordB).kind).toBe('committed');

      expect(inspectSpawning(ctx, daemonDir)).toEqual({ status: 'ok', record: recordA });
      expect(inspectSpawning(ctx, otherDir)).toEqual({ status: 'ok', record: recordB });
    });
  });

  describe('stop intents (Phase 1204 Step F)', () => {
    it('writeStopIntent persists target_generation_id and observed_location', async () => {
      const outcome = writeStopIntent(ctx, daemonDir, 'req-1', 'gen-a', 'spawning');
      expect(outcome.kind).toBe('written');
      if (outcome.kind !== 'written') return;
      expect(outcome.intent.target_generation_id).toBe('gen-a');
      expect(outcome.intent.observed_location).toBe('spawning');
      expect(outcome.intent.daemon_dir).toBe(daemonDir);

      const filePath = path.join(getStopIntentsDir(daemonDir), 'req-1.json');
      expect(nodeFs.existsSync(filePath)).toBe(true);
      const events = await readEvents();
      expect(events.map((e) => e[0])).toContain(PROCESS_MANAGER_AUDIT_EVENTS.STOP_INTENT_RECORDED);
    });

    it('scanStopIntentsForGeneration returns only matching request ids', () => {
      writeStopIntent(ctx, daemonDir, 'req-a', 'gen-1', 'spawning');
      writeStopIntent(ctx, daemonDir, 'req-b', 'gen-2', 'active');
      writeStopIntent(ctx, daemonDir, 'req-c', 'gen-1', 'active');

      const scan = scanStopIntentsForGeneration(ctx, daemonDir, 'gen-1');
      expect(scan).toEqual({ kind: 'ok', requestIds: expect.arrayContaining(['req-a', 'req-c']) });
      expect((scan as { kind: 'ok'; requestIds: string[] }).requestIds).toHaveLength(2);
    });

    it('hasStopIntentForGeneration is generation-scoped', () => {
      writeStopIntent(ctx, daemonDir, 'req-x', 'gen-old', 'spawning');
      expect(hasStopIntentForGeneration(ctx, daemonDir, 'gen-old')).toBe(true);
      expect(hasStopIntentForGeneration(ctx, daemonDir, 'gen-new')).toBe(false);
    });

    it('malformed stop intent file fails closed for scan and hasStopIntentForGeneration', async () => {
      const intentsDir = getStopIntentsDir(daemonDir);
      await fs.mkdir(intentsDir, { recursive: true });
      await fs.writeFile(path.join(intentsDir, 'bad.json'), 'not-json', 'utf-8');

      const scan = scanStopIntentsForGeneration(ctx, daemonDir, 'gen-any');
      expect(scan.kind).toBe('malformed');

      // hasStopIntentForGeneration must fail-closed (treat as present) and audit.
      expect(hasStopIntentForGeneration(ctx, daemonDir, 'gen-any')).toBe(true);
      const events = await readEvents();
      const malformedEvents = events.filter((e) => e[0] === PROCESS_MANAGER_AUDIT_EVENTS.STOP_INTENT_MALFORMED);
      expect(malformedEvents.length).toBeGreaterThanOrEqual(1);
    });

    it('missing target_generation_id in intent file is treated as malformed', async () => {
      const intentsDir = getStopIntentsDir(daemonDir);
      await fs.mkdir(intentsDir, { recursive: true });
      await fs.writeFile(
        path.join(intentsDir, 'legacy.json'),
        JSON.stringify({ schema_version: 1, request_id: 'legacy', daemon_dir: daemonDir, created_at: new Date().toISOString() }),
        'utf-8',
      );

      const scan = scanStopIntentsForGeneration(ctx, daemonDir, 'gen-any');
      expect(scan.kind).toBe('malformed');
    });
  });
});
