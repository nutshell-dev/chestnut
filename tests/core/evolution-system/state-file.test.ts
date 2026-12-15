import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

import { EvolutionSystem } from '../../../src/core/evolution-system/system.js';
import type { MotionReviewContext } from '../../../src/core/evolution-system/system.js';
import { RetrospectiveStore } from '../../../src/core/evolution-system/retrospective-store.js';
import {
  CLAIMS_DIR,
  READY_DIR,
  DISPATCHING_DIR,
  SUBMITTED_DIR,
} from '../../../src/core/evolution-system/retrospective-store.js';
import { RETRO_AUDIT_EVENTS } from '../../../src/core/evolution-system/retro-audit-events.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { RETRO_SUBAGENT_TIMEOUT_MS_DEFAULT } from '../../../src/core/evolution-system/index.js';
import { makeContractId } from '../../../src/core/contract/types.js';
import {
  deriveShortIdFromTaskId,
  TASKS_QUEUES_PENDING_DIR,
} from '../../../src/core/async-task-system/index.js';
import { decodeSubagentInput } from '../../../src/core/subagent/index.js';
import { prepareRetroInputForTest } from './execution-input-fixture.js';

const CUSTOM_RETRO_SUBAGENT_TIMEOUT_MS = 5 * 60_000; // Five minutes exercises an explicit non-default budget.

const { mockSkillVersions } = vi.hoisted(() => {
  const format = vi.fn().mockReturnValue('No skills loaded');
  return {
    // Phase 1919 Step B：retro 摘要读 SkillVersions 固定版本（registry 工厂注入退役）
    mockSkillVersions: { formatPublishedForContext: format },
  };
});

const { mockSchedulePrepared } = vi.hoisted(() => ({
  mockSchedulePrepared: vi.fn().mockResolvedValue({ taskId: 'mock-task-id', disposition: 'created' }),
}));

interface TestFixtures {
  tmpBase: string;
  motionDir: string;
  motionFs: FileSystem;
  clawsBaseDir: string;
  contractId: string;
  ctx: MotionReviewContext;
  evolutionSystem: EvolutionSystem;
  mockAudit: { write: ReturnType<typeof vi.fn> };
  store: RetrospectiveStore;
}

async function setupFixtures(overrides?: {
  retroSubagentTimeoutMs?: number;
}): Promise<TestFixtures> {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const tmpBase = path.join(os.tmpdir(), `phase1206-state-${randomUUID()}`);
  const motionDir = path.join(tmpBase, 'motion');
  const clawsBaseDir = path.join(tmpBase, 'claws');
  const targetClaw = 'claw-a';
  const contractId = makeContractId('c-' + randomUUID());

  const motionFs = createNoFsyncFileSystem(motionDir);
  const mockAudit = {
    write: vi.fn(),
    preview: vi.fn((s: string) => s),
    message: vi.fn((s: string) => s),
    summary: vi.fn((s: string) => s),
  };

  const evolutionSystem = new EvolutionSystem({
    fs: motionFs,
    audit: mockAudit as any,
    taskSystem: { schedulePrepared: mockSchedulePrepared } as any,
    prepareSubagentInput: prepareRetroInputForTest,
    contractManager: {} as any,
    retroSubagentTimeoutMs: overrides?.retroSubagentTimeoutMs,
    skillVersions: mockSkillVersions as any,
  });

  const store = new RetrospectiveStore({ fs: motionFs, audit: mockAudit as any });

  const ctx: MotionReviewContext = {
    motionFs,
    motionBaseDir: motionDir,
    motionAudit: { write: vi.fn() } as any,
    clawsBaseDir,
    clawFsFactory: (clawDir: string) => createNoFsyncFileSystem(clawDir),
    clawContractManagerFactory: vi.fn().mockReturnValue({
      readContractYamlRaw: vi.fn().mockResolvedValue(`contract_id: ${contractId}\nintent: test`),
      getProgress: vi.fn().mockResolvedValue({ completed_at: new Date().toISOString() }),
    }),
  };

  return { tmpBase, motionDir, motionFs, clawsBaseDir, contractId, ctx, evolutionSystem, mockAudit, store };
}

async function cleanupFixtures(tmpBase: string) {
  await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
}

/**
 * Phase 2291：用同一磁盘夹具构造全新 NodeFileSystem/EvolutionSystem，
 * 模拟进程重启后只依据持久 row/claim 的恢复路径。
 */
function makeFreshSystem(fixtures: TestFixtures, motionFs: FileSystem) {
  const ctx: MotionReviewContext = { ...fixtures.ctx, motionFs };
  const evolutionSystem = new EvolutionSystem({
    fs: motionFs,
    audit: fixtures.mockAudit as any,
    taskSystem: { schedulePrepared: mockSchedulePrepared } as any,
    prepareSubagentInput: prepareRetroInputForTest,
    contractManager: {} as any,
    skillVersions: mockSkillVersions as any,
  });
  return { evolutionSystem, ctx };
}

function faultOf(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe('EvolutionSystem disk-state dispatch', () => {
  let fixtures: TestFixtures;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockSchedulePrepared.mockResolvedValue({ taskId: 'mock-task-id', disposition: 'created' });
  });

  afterEach(async () => {
    if (fixtures?.tmpBase) {
      await cleanupFixtures(fixtures.tmpBase);
    }
  });

  it('notifyContractCompleted returns missing_work_item when no ready row exists', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem } = fixtures;

    const result = await evolutionSystem.notifyContractCompleted(contractId, ctx);

    expect(result.status).toBe('missing_work_item');
    expect(mockSchedulePrepared).not.toHaveBeenCalled();
  });

  it('registering a ready row then notifyContractCompleted returns submitted and schedules the task', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, store, motionFs } = fixtures;

    await store.ensure({ contractId, targetExecutorId: 'claw-a' });

    const result = await evolutionSystem.notifyContractCompleted(contractId, ctx);

    expect(result.status).toBe('submitted');
    expect(result.taskId).toBe('mock-task-id');
    expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);
    expect(mockSchedulePrepared).toHaveBeenCalledWith(
      'subagent',
      expect.objectContaining({
        id: expect.any(String),
        createdAt: expect.any(String),
        payload: expect.objectContaining({ kind: 'subagent' }),
      }),
    );
    const prepared = mockSchedulePrepared.mock.calls[0][1];
    expect(prepared.payload.executionInput.schema_version).toBe(1);
    const executionInput = decodeSubagentInput(prepared.payload.executionInput.input);
    expect(executionInput.prompt).toBe(prepared.payload.intent);
    expect(executionInput.budget.timeoutMs).toBe(prepared.payload.timeoutMs);
    expect(executionInput.systemPrompt).toMatchObject({
      kind: 'template',
      parameters: { callerClawId: 'motion' },
    });

    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${READY_DIR}/${contractId}.json`)).toBe(false);
  });

  it('replays a persisted ready prepared payload without rebuilding execution input', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, store, motionFs } = fixtures;
    const committed = await store.ensure({ contractId, targetExecutorId: 'claw-a' });
    const persistedPayload = {
      kind: 'subagent',
      mode: 'standard',
      intent: 'persisted prompt and skill summary',
      correlation: { source: 'retro', ref: contractId },
      timeoutMs: 123_000, // time-fixture: bounded persisted task payload for replay
      parentClawId: 'motion',
      originClawId: 'motion',
      toolProfile: 'subagent',
      systemPrompt: 'persisted legacy system prompt',
    };
    await motionFs.writeAtomic(
      `${TASKS_QUEUES_PENDING_DIR}/${committed.taskId}.json`,
      JSON.stringify({
        ...persistedPayload,
        id: committed.taskId,
        shortId: deriveShortIdFromTaskId(committed.taskId),
        createdAt: committed.createdAt,
      }, null, 2),
    );
    mockSkillVersions.formatPublishedForContext.mockClear();

    const result = await evolutionSystem.notifyContractCompleted(contractId, ctx);

    expect(result.status).toBe('submitted');
    expect(mockSchedulePrepared).toHaveBeenCalledExactlyOnceWith('subagent', {
      id: committed.taskId,
      createdAt: committed.createdAt,
      payload: persistedPayload,
    });
    expect(mockSkillVersions.formatPublishedForContext).not.toHaveBeenCalled();
    expect(ctx.clawContractManagerFactory).not.toHaveBeenCalled();
  });

  it('calling notifyContractCompleted twice returns already_submitted the second time without scheduling twice', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, store } = fixtures;

    await store.ensure({ contractId, targetExecutorId: 'claw-a' });

    const first = await evolutionSystem.notifyContractCompleted(contractId, ctx);
    expect(first.status).toBe('submitted');
    expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);

    const second = await evolutionSystem.notifyContractCompleted(contractId, ctx);
    expect(second.status).toBe('already_submitted');
    expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);
  });

  describe('notifyContractCompleted disk-state mapping', () => {
    it('submitted is returned directly', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, store } = fixtures;

      await store.ensure({ contractId, targetExecutorId: 'claw-a' });

      const result = await evolutionSystem.notifyContractCompleted(contractId, ctx);
      expect(result.status).toBe('submitted');
      expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);
    });

    it('already_submitted is returned directly', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, store } = fixtures;

      await store.ensure({ contractId, targetExecutorId: 'claw-a' });
      await evolutionSystem.notifyContractCompleted(contractId, ctx);

      const result = await evolutionSystem.notifyContractCompleted(contractId, ctx);
      expect(result.status).toBe('already_submitted');
    });

    it('missing work item is returned directly', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem } = fixtures;

      const result = await evolutionSystem.notifyContractCompleted(contractId, ctx);
      expect(result.status).toBe('missing_work_item');
    });
  });

  describe('Phase 1396 Step M: observeContractCompleted', () => {
    it('fresh observation → v2 row committed then dispatched; exactly one task id', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs } = fixtures;

      const result = await evolutionSystem.observeContractCompleted(
        { contractId, executorId: 'claw-a' as any },
        ctx,
      );

      expect(result.status).toBe('submitted');
      expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);

      const onDisk = JSON.parse(await motionFs.read(`${SUBMITTED_DIR}/${contractId}.json`));
      expect(onDisk).toMatchObject({
        schema_version: 2,
        contract_id: contractId,
        target_executor_id: 'claw-a',
      });
      expect(onDisk).not.toHaveProperty('mode');
      expect(onDisk).not.toHaveProperty('shadow_task_id');
      // work item task_id 与派发 task 一致（唯一身份）
      expect(onDisk.task_id).toBe(mockSchedulePrepared.mock.calls[0][1].id);
    });

    it('duplicate observation is absorbed idempotently (already_submitted, no second dispatch)', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem } = fixtures;

      const first = await evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx);
      expect(first.status).toBe('submitted');

      const second = await evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx);
      expect(second.status).toMatch(/already|busy|submitted/);
      expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);
    });

    it('conflicting executor on duplicate observation rejects + conflict audit, no dispatch, bytes unchanged', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, mockAudit, motionFs } = fixtures;

      await evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx);
      mockSchedulePrepared.mockClear();

      const submittedPath = `${SUBMITTED_DIR}/${contractId}.json`;
      const claimPath = `${CLAIMS_DIR}/${contractId}.json`;
      const before = {
        submitted: await motionFs.read(submittedPath),
        claim: await motionFs.read(claimPath),
      };

      await expect(
        evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-b' as any }, ctx),
      ).rejects.toThrow(`Retrospective registration conflict for ${contractId}`);
      expect(mockSchedulePrepared).not.toHaveBeenCalled();
      expect(mockAudit.write.mock.calls).toContainEqual(
        expect.arrayContaining([RETRO_AUDIT_EVENTS.RETRO_STORE_REGISTRATION_CONFLICT]),
      );
      expect(mockAudit.write.mock.calls).toContainEqual(
        expect.arrayContaining([RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED, 'state=observe']),
      );
      // 原 claim/row 全字节不变，冲突观察不删不写既有身份事实。
      expect(await motionFs.read(submittedPath)).toBe(before.submitted);
      expect(await motionFs.read(claimPath)).toBe(before.claim);
      expect(await motionFs.exists(`${READY_DIR}/${contractId}.json`)).toBe(false);
    });

    it('crash after row commit before dispatch → re-observation dispatches the same durable row', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, store } = fixtures;

      // 模拟崩溃点：row 已提交（ready）、尚未派发 —— 由 store 直写复现。
      const committed = await store.ensure({ contractId, targetExecutorId: 'claw-a' });

      const result = await evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx);
      expect(result.status).toBe('submitted');
      expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);
      // 同一 durable row：task id 不变
      expect(mockSchedulePrepared.mock.calls[0][1].id).toBe(committed.taskId);
    });

    it('dispatch failure keeps dispatching row + stable taskId; retry resubmits and succeeds once', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs, mockAudit } = fixtures;

      mockSchedulePrepared.mockImplementation(async (_kind: string, prepared: { id: string }) => ({
        taskId: prepared.id,
        disposition: 'created',
      }));
      mockSchedulePrepared.mockRejectedValueOnce(new Error('scheduler down'));
      const first = await evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx);
      expect(first.status).toBe('accepted_for_recovery');
      expect(first.detail).toContain('scheduler down');
      expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(true);
      expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(false);
      const dispatchingRow = JSON.parse(await motionFs.read(`${DISPATCHING_DIR}/${contractId}.json`));
      expect((first as { taskId: string }).taskId).toBe(dispatchingRow.task_id);
      // accepted 不伪造 submitted，也不写 submitted 审计。
      expect(mockAudit.write.mock.calls).toContainEqual(
        expect.arrayContaining([RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED, 'state=dispatching']),
      );
      expect(mockAudit.write.mock.calls.some(
        call => call[0] === RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED,
      )).toBe(false);

      const second = await evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx);
      expect(second.status).toBe('submitted');
      expect((second as { taskId: string }).taskId).toBe(dispatchingRow.task_id);
      expect(mockSchedulePrepared).toHaveBeenCalledTimes(2);
      expect(mockSchedulePrepared.mock.calls[1][1].id).toBe(dispatchingRow.task_id);
      expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
      expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(false);
    });
  });

  describe('Phase 2291 Step B: durable receive-result boundary', () => {
    for (const code of ['EACCES', 'EIO'] as const) {
      it(`B01 rejects the original ensureDir ${code} with no claim/row/task and no success confirmation`, async () => {
        fixtures = await setupFixtures();
        const { contractId, ctx, evolutionSystem, motionFs, mockAudit } = fixtures;
        const fault = faultOf(code, `injected ensureDir ${code}`);
        const ensureDirSpy = vi.spyOn(motionFs, 'ensureDir').mockRejectedValueOnce(fault);

        await expect(
          evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx),
        ).rejects.toBe(fault);

        expect(ensureDirSpy).toHaveBeenCalled();
        expect(await motionFs.exists(`${READY_DIR}/${contractId}.json`)).toBe(false);
        expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(false);
        expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(false);
        expect(await motionFs.exists(`${CLAIMS_DIR}/${contractId}.json`)).toBe(false);
        expect(mockSchedulePrepared).not.toHaveBeenCalled();
        const entry = mockAudit.write.mock.calls.find(
          call => call[0] === RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        );
        expect(entry).toEqual(expect.arrayContaining([
          'contractId=' + contractId,
          'state=observe',
          expect.stringContaining(`[${code}]`),
          expect.stringContaining(`injected ensureDir ${code}`),
        ]));

        // 撤除故障：同一实例重观察收敛，证明失败没有留下身份/row。
        const retried = await evolutionSystem.observeContractCompleted(
          { contractId, executorId: 'claw-a' as any },
          ctx,
        );
        expect(retried.status).toBe('submitted');
        expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);
        expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
        ensureDirSpy.mockRestore();
      });
    }

    it('B02 first ready writeExclusive failure keeps the claim and a new System recovers the same task identity', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs, motionDir } = fixtures;
      const readyPath = `${READY_DIR}/${contractId}.json`;
      const claimPath = `${CLAIMS_DIR}/${contractId}.json`;
      const fault = faultOf('EACCES', 'injected ready-row EACCES');
      const originalWriteExclusive = motionFs.writeExclusive.bind(motionFs);
      const writeSpy = vi.spyOn(motionFs, 'writeExclusive').mockImplementation(async (p, content) => {
        if (p === readyPath) throw fault;
        return originalWriteExclusive(p, content);
      });

      await expect(
        evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx),
      ).rejects.toBe(fault);

      expect(await motionFs.exists(claimPath)).toBe(true);
      expect(await motionFs.exists(readyPath)).toBe(false);
      expect(mockSchedulePrepared).not.toHaveBeenCalled();
      const claimBytes = await motionFs.read(claimPath);
      const claim = JSON.parse(claimBytes);
      writeSpy.mockRestore();

      // 新 NodeFileSystem/EvolutionSystem 只读取原磁盘事实，采用 claim 中的原 task id。
      const recoveredFs = createNoFsyncFileSystem(motionDir);
      const recovered = makeFreshSystem(fixtures, recoveredFs);
      const first = await recovered.evolutionSystem.observeContractCompleted(
        { contractId, executorId: 'claw-a' as any },
        recovered.ctx,
      );
      expect(first.status).toBe('submitted');
      expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);
      expect(mockSchedulePrepared.mock.calls[0][1].id).toBe(claim.task_id);
      const submitted = JSON.parse(await recoveredFs.read(`${SUBMITTED_DIR}/${contractId}.json`));
      expect(submitted.task_id).toBe(claim.task_id);
      // 原 claim 字节未被恢复重写。
      expect(await recoveredFs.read(claimPath)).toBe(claimBytes);

      const again = await recovered.evolutionSystem.observeContractCompleted(
        { contractId, executorId: 'claw-a' as any },
        recovered.ctx,
      );
      expect(again.status).toBe('already_submitted');
      expect(mockSchedulePrepared).toHaveBeenCalledTimes(1);
    });

    it('B04 rejects work_item_lost_after_ensure when the row disappears between ensure and beginDispatch', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs, mockAudit } = fixtures;
      const readyPath = `${READY_DIR}/${contractId}.json`;
      const originalEnsure = RetrospectiveStore.prototype.ensure;
      let hideReady = false;
      const ensureSpy = vi.spyOn(RetrospectiveStore.prototype, 'ensure').mockImplementation(
        async function (this: RetrospectiveStore, input: any) {
          const result = await originalEnsure.call(this, input);
          // 防御分支注入：真实 ensure 成功后，让 beginDispatch 的查询看不到已存在的 ready row。
          hideReady = true;
          return result;
        },
      );
      const originalExists = motionFs.exists.bind(motionFs);
      const existsSpy = vi.spyOn(motionFs, 'exists').mockImplementation(
        async (candidate: string) => (hideReady && candidate === readyPath ? false : originalExists(candidate)),
      );

      await expect(
        evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx),
      ).rejects.toThrow(`work_item_lost_after_ensure: contractId=${contractId}`);

      expect(mockSchedulePrepared).not.toHaveBeenCalled();
      expect(await motionFs.read(readyPath)).toBeTruthy();
      expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(false);
      expect(mockAudit.write.mock.calls).toContainEqual(expect.arrayContaining([
        RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT,
        `contractId=${contractId}`,
        'state=ready',
        'reason=row_disappeared_after_ensure',
      ]));
      ensureSpy.mockRestore();
      existsSpy.mockRestore();
    });

    it('B04 rejects dispatching_row_lost when the acquired dispatching row is unreadable', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs, mockAudit } = fixtures;
      const dispatchingPath = `${DISPATCHING_DIR}/${contractId}.json`;
      const originalRead = motionFs.read.bind(motionFs);
      const readSpy = vi.spyOn(motionFs, 'read').mockImplementation(async (p: string) => {
        if (p === dispatchingPath) throw faultOf('ENOENT', 'injected dispatching ENOENT');
        return originalRead(p);
      });

      await expect(
        evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx),
      ).rejects.toThrow(`dispatching_row_lost: contractId=${contractId}`);

      readSpy.mockRestore();
      expect(await motionFs.exists(dispatchingPath)).toBe(true);
      expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(false);
      expect(mockSchedulePrepared).not.toHaveBeenCalled();
      expect(mockAudit.write.mock.calls).toContainEqual(expect.arrayContaining([
        RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT,
        `contractId=${contractId}`,
        'state=dispatching',
        'reason=row_disappeared_after_acquire',
      ]));
    });

    it('B05 propagates an unknown beginDispatch I/O error without accepted_for_recovery', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs, mockAudit } = fixtures;
      const readyPath = `${READY_DIR}/${contractId}.json`;
      const fault = faultOf('EIO', 'injected beginDispatch EIO');
      const originalEnsure = RetrospectiveStore.prototype.ensure;
      let armed = false;
      const ensureSpy = vi.spyOn(RetrospectiveStore.prototype, 'ensure').mockImplementation(
        async function (this: RetrospectiveStore, input: any) {
          const result = await originalEnsure.call(this, input);
          armed = true;
          return result;
        },
      );
      const originalExists = motionFs.exists.bind(motionFs);
      const existsSpy = vi.spyOn(motionFs, 'exists').mockImplementation(async (candidate: string) => {
        if (armed && candidate === readyPath) throw fault;
        return originalExists(candidate);
      });

      await expect(
        evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx),
      ).rejects.toBe(fault);

      ensureSpy.mockRestore();
      existsSpy.mockRestore();
      expect(await motionFs.exists(readyPath)).toBe(true);
      expect(await motionFs.exists(`${CLAIMS_DIR}/${contractId}.json`)).toBe(true);
      expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(false);
      expect(mockSchedulePrepared).not.toHaveBeenCalled();
      // 未进入 accepted 边界：observe 没有写 dispatching 失败审计。
      expect(mockAudit.write.mock.calls.some(
        call => call[0] === RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED &&
          call.some((col: unknown) => col === 'state=dispatching'),
      )).toBe(false);
    });

    it('B05 propagates an unknown readDispatching error without entering the submit catch', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs, mockAudit } = fixtures;
      const fault = faultOf('EIO', 'injected readDispatching EIO');
      const readSpy = vi.spyOn(RetrospectiveStore.prototype, 'readDispatching')
        .mockRejectedValueOnce(fault);

      await expect(
        evolutionSystem.observeContractCompleted({ contractId, executorId: 'claw-a' as any }, ctx),
      ).rejects.toBe(fault);

      readSpy.mockRestore();
      expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(true);
      expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(false);
      expect(await motionFs.exists(`${CLAIMS_DIR}/${contractId}.json`)).toBe(true);
      expect(mockSchedulePrepared).not.toHaveBeenCalled();
      expect(mockAudit.write.mock.calls.some(
        call => call[0] === RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED &&
          call.some((col: unknown) => col === 'state=dispatching'),
      )).toBe(false);
    });

    it('B06 prepare failure is accepted_for_recovery with the dispatching row task id and no fake submitted', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs, mockAudit } = fixtures;
      const prepareFault = new Error('prepare boom');
      (ctx.clawContractManagerFactory as any).mockReturnValueOnce({
        readContractYamlRaw: vi.fn().mockRejectedValue(prepareFault),
        getProgress: vi.fn().mockResolvedValue({ completed_at: new Date().toISOString() }),
      });

      const result = await evolutionSystem.observeContractCompleted(
        { contractId, executorId: 'claw-a' as any },
        ctx,
      );

      expect(result.status).toBe('accepted_for_recovery');
      expect(result.detail).toContain('prepare boom');
      const dispatchingRow = JSON.parse(await motionFs.read(`${DISPATCHING_DIR}/${contractId}.json`));
      expect((result as { taskId: string }).taskId).toBe(dispatchingRow.task_id);
      expect(mockSchedulePrepared).not.toHaveBeenCalled();
      expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(false);
      expect(mockAudit.write.mock.calls).toContainEqual(expect.arrayContaining([
        RETRO_AUDIT_EVENTS.YAML_FAILED,
        `contractId=${contractId}`,
      ]));
      expect(mockAudit.write.mock.calls).toContainEqual(expect.arrayContaining([
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        `contractId=${contractId}`,
        'state=dispatching',
        expect.stringContaining('prepare boom'),
      ]));
    });

    it('B06 markSubmitted move failure is accepted_for_recovery; row stays dispatching and retry converges', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, motionFs, mockAudit } = fixtures;
      const dispatchingPath = `${DISPATCHING_DIR}/${contractId}.json`;
      const submittedPath = `${SUBMITTED_DIR}/${contractId}.json`;
      const fault = faultOf('EACCES', 'injected markSubmitted EACCES');
      const originalMove = motionFs.move.bind(motionFs);
      const moveSpy = vi.spyOn(motionFs, 'move').mockImplementation(async (from: string, to: string) => {
        if (from === dispatchingPath && to === submittedPath) throw fault;
        return originalMove(from, to);
      });
      mockSchedulePrepared.mockImplementation(async (_kind: string, prepared: { id: string }) => ({
        taskId: prepared.id,
        disposition: 'created',
      }));

      const result = await evolutionSystem.observeContractCompleted(
        { contractId, executorId: 'claw-a' as any },
        ctx,
      );
      expect(result.status).toBe('accepted_for_recovery');
      expect(result.detail).toContain('[EACCES]');
      expect(result.detail).toContain('injected markSubmitted EACCES');
      const dispatchingRow = JSON.parse(await motionFs.read(dispatchingPath));
      expect((result as { taskId: string }).taskId).toBe(dispatchingRow.task_id);
      expect(await motionFs.exists(submittedPath)).toBe(false);
      expect(mockAudit.write.mock.calls.some(
        call => call[0] === RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED,
      )).toBe(false);
      expect(mockAudit.write.mock.calls).toContainEqual(expect.arrayContaining([
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        `contractId=${contractId}`,
        'state=dispatching',
        expect.stringContaining('[EACCES]'),
      ]));

      moveSpy.mockRestore();
      const retry = await evolutionSystem.observeContractCompleted(
        { contractId, executorId: 'claw-a' as any },
        ctx,
      );
      expect(retry.status).toBe('submitted');
      expect((retry as { taskId: string }).taskId).toBe(dispatchingRow.task_id);
      expect(mockSchedulePrepared).toHaveBeenCalledTimes(2);
      const submitted = JSON.parse(await motionFs.read(submittedPath));
      expect(submitted.task_id).toBe(dispatchingRow.task_id);
    });
  });

  describe('retroSubagentTimeoutMs payload passthrough', () => {
    it('uses the default timeout when undefined', async () => {
      fixtures = await setupFixtures();
      const { contractId, ctx, evolutionSystem, store } = fixtures;

      await store.ensure({ contractId, targetExecutorId: 'claw-a' });
      await evolutionSystem.notifyContractCompleted(contractId, ctx);

      const prepared = mockSchedulePrepared.mock.calls[0][1];
      expect(prepared.payload.timeoutMs).toBe(RETRO_SUBAGENT_TIMEOUT_MS_DEFAULT);
    });

    it('override value is passed through', async () => {
      fixtures = await setupFixtures({ retroSubagentTimeoutMs: CUSTOM_RETRO_SUBAGENT_TIMEOUT_MS });
      const { contractId, ctx, evolutionSystem, store } = fixtures;

      await store.ensure({ contractId, targetExecutorId: 'claw-a' });
      await evolutionSystem.notifyContractCompleted(contractId, ctx);

      const prepared = mockSchedulePrepared.mock.calls[0][1];
      expect(prepared.payload.timeoutMs).toBe(CUSTOM_RETRO_SUBAGENT_TIMEOUT_MS);
      expect(prepared.payload.executionInput.input.budget.timeoutMs).toBe(CUSTOM_RETRO_SUBAGENT_TIMEOUT_MS);
    });
  });
});
