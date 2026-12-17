import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { statSync } from 'node:fs';

import { EvolutionSystem } from '../../../src/core/evolution-system/system.js';
import type { MotionReviewContext } from '../../../src/core/evolution-system/system.js';
import { RetrospectiveStore } from '../../../src/core/evolution-system/retrospective-store.js';
import { READY_DIR, DISPATCHING_DIR, SUBMITTED_DIR } from '../../../src/core/evolution-system/retrospective-store.js';
import { RETRO_AUDIT_EVENTS } from '../../../src/core/evolution-system/retro-audit-events.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { makeContractId } from '../../../src/core/contract/types.js';
import { makeFullTaskId, type FullTaskId } from '../../../src/core/async-task-system/types.js';
import { createTestTaskSystem } from '../../helpers/task-system.js';
import {
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_CLAIMS_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import { buildRetroSubagentPayload } from '../../../src/core/evolution-system/retro-scheduler.js';
import { prepareRetroInputForTest } from './execution-input-fixture.js';

const { mockSkillVersions } = vi.hoisted(() => {
  const format = vi.fn().mockReturnValue('No skills loaded');
  return {
    // Phase 1919 Step B：retro 摘要读 SkillVersions 固定版本（registry 工厂注入退役）
    mockSkillVersions: { formatPublishedForContext: format },
  };
});

interface TestFixtures {
  taskSystem: ReturnType<typeof createTestTaskSystem>;
  tmpBase: string;
  motionDir: string;
  motionFs: FileSystem;
  clawsBaseDir: string;
  targetClawDir: string;
  contractId: string;
  ctx: MotionReviewContext;
  evolutionSystem: EvolutionSystem;
  mockAudit: { write: ReturnType<typeof vi.fn> };
  store: RetrospectiveStore;
}

async function setupFixtures(): Promise<TestFixtures> {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const tmpBase = path.join(os.tmpdir(), `phase1206-recovery-${randomUUID()}`);
  const motionDir = path.join(tmpBase, 'motion');
  const clawsBaseDir = path.join(tmpBase, 'claws');
  const targetClaw = 'claw-a';
  const targetClawDir = path.join(clawsBaseDir, targetClaw);
  const contractId = makeContractId('c-' + randomUUID());

  await fs.mkdir(motionDir, { recursive: true });
  await fs.mkdir(path.join(targetClawDir, 'contract', 'active', contractId), { recursive: true });

  const contractYamlPath = path.join(targetClawDir, 'contract', 'active', contractId, 'contract.yaml');
  await fs.writeFile(contractYamlPath, `contract_id: ${contractId}\nintent: test`);
  const progressPath = path.join(targetClawDir, 'contract', 'active', contractId, 'progress.json');
  await fs.writeFile(
    progressPath,
    JSON.stringify({
      schema_version: 1,
      contract_id: contractId,
      status: 'completed',
      subtasks: {},
      completed_at: new Date().toISOString(),
    }),
  );

  const motionFs = createNoFsyncFileSystem(motionDir);
  const mockAudit = {
    write: vi.fn(),
    preview: vi.fn((s: string) => s),
    message: vi.fn((s: string) => s),
    summary: vi.fn((s: string) => s),
  };

  const auditWriter = mockAudit as any;
  const taskSystem = createTestTaskSystem(motionDir, motionFs, auditWriter);

  await taskSystem.initialize();

  const evolutionSystem = new EvolutionSystem({
    fs: motionFs,
    audit: auditWriter,
    taskSystem,
    prepareSubagentInput: prepareRetroInputForTest,
    contractManager: {} as any,
    skillVersions: mockSkillVersions as any,
  });

  const store = new RetrospectiveStore({ fs: motionFs, audit: auditWriter });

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

  return { taskSystem, tmpBase, motionDir, motionFs, clawsBaseDir, targetClawDir, contractId, ctx, evolutionSystem, mockAudit, store };
}

async function cleanupFixtures(tmpBase: string) {
  await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
}

function writeDispatchingRow(
  motionFs: FileSystem,
  contractId: string,
  taskId: FullTaskId,
  createdAt: string,
  targetClaw = 'claw-a',
): Promise<void> {
  const row = {
    schema_version: 1,
    contract_id: contractId,
    task_id: taskId,
    target_claw: targetClaw,
    created_at: createdAt,
    mode: 'shadow',
  };
  return motionFs.writeAtomic(`${DISPATCHING_DIR}/${contractId}.json`, JSON.stringify(row, null, 2));
}

function writeSubmittedRow(
  motionFs: FileSystem,
  contractId: string,
  taskId: FullTaskId,
  createdAt: string,
  targetClaw = 'claw-a',
): Promise<void> {
  const row = {
    schema_version: 1,
    contract_id: contractId,
    task_id: taskId,
    target_claw: targetClaw,
    created_at: createdAt,
    mode: 'shadow',
  };
  return motionFs.writeAtomic(`${SUBMITTED_DIR}/${contractId}.json`, JSON.stringify(row, null, 2));
}

describe('EvolutionSystem recovery crash matrix (Phase 1206 Step E)', () => {
  let fixtures: TestFixtures;
  const dirs = [
    TASKS_QUEUES_PENDING_DIR,
    TASKS_QUEUES_RUNNING_DIR,
    TASKS_QUEUES_DONE_DIR,
    TASKS_QUEUES_FAILED_DIR,
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (fixtures?.tmpBase) {
      await fixtures.taskSystem.requestShutdown().completion;
      await cleanupFixtures(fixtures.tmpBase);
    }
  });

  it('A: ready row + contract completed → notifyContractCompleted submits', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, store, motionFs } = fixtures;

    await store.ensure({ contractId, targetExecutorId: 'claw-a' });

    const result = await evolutionSystem.notifyContractCompleted(contractId, ctx);

    expect(result.status).toBe('submitted');
    expect(result.taskId).toBeTruthy();
    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${READY_DIR}/${contractId}.json`)).toBe(false);
  });

  it('B: dispatching row + task absent → recoverRetrospectives recovers to submitted', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, motionFs } = fixtures;

    const taskId = makeFullTaskId('00000000-0000-0000-0000-000000000001');
    const createdAt = new Date().toISOString();
    await writeDispatchingRow(motionFs, contractId, taskId, createdAt);

    const result = await evolutionSystem.recoverRetrospectives(ctx);

    expect(result.recovered).toBe(1);
    expect(result.failed).toBe(0);
    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(false);
    expect(await motionFs.exists(`${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`)).toBe(true);
  });

  it.each(dirs)('C: dispatching row + task in %s → recover returns submitted via existing identity', async (dir) => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, motionFs, motionAudit } = fixtures;

    const taskId = makeFullTaskId('00000000-0000-0000-0000-000000000002');
    const createdAt = new Date().toISOString();
    await writeDispatchingRow(motionFs, contractId, taskId, createdAt);

    // Build the exact payload that submitDispatching will produce.
    const payload = await buildRetroSubagentPayload({
      targetClaw: 'claw-a',
      contractId,
      contractYaml: `contract_id: ${contractId}\nintent: test`,
      motionFs,
      audit: motionAudit as any,
      skillVersions: mockSkillVersions as any,
      prepareSubagentInput: prepareRetroInputForTest,
    });

    const taskFile = {
      ...payload,
      id: taskId,
      shortId: taskId.slice(0, 8),
      createdAt,
    };
    await motionFs.ensureDir(dir);
    await motionFs.writeAtomic(`${dir}/${taskId}.json`, JSON.stringify(taskFile, null, 2));

    const taskPath = path.join(motionDirFor(fixtures), dir, taskId + '.json');
    const past = new Date('2001-01-01T00:00:00Z');
    await fs.utimes(taskPath, past, past);
    const beforeStat = statSync(taskPath);
    expect(beforeStat.mtimeMs).toBe(past.getTime());
    const bytes = await fs.readFile(taskPath);
    expect(JSON.parse(bytes.toString('utf8')).id).toBe(taskId);
    const result = await evolutionSystem.recoverRetrospectives(ctx);
    expect(result.recovered).toBe(1);
    expect(result.failed).toBe(0);
    expect(await motionFs.exists(SUBMITTED_DIR + '/' + contractId + '.json')).toBe(true);
    expect(await motionFs.exists(DISPATCHING_DIR + '/' + contractId + '.json')).toBe(false);
    expect(await fs.readFile(taskPath)).toEqual(bytes);
    expect(statSync(taskPath).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it('D: submitted row exists → recoverRetrospectives does not schedule again', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, motionFs } = fixtures;

    const taskId = makeFullTaskId('00000000-0000-0000-0000-000000000003');
    const createdAt = new Date().toISOString();
    await writeSubmittedRow(motionFs, contractId, taskId, createdAt);

    const result = await evolutionSystem.recoverRetrospectives(ctx);

    expect(result.recovered).toBe(0);
    expect(result.driven).toBe(0);
    expect(result.failed).toBe(0);
    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`)).toBe(false);
  });

  it('B: schedule failure keeps dispatching row and second recovery succeeds', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, motionFs } = fixtures;

    const taskId = makeFullTaskId('00000000-0000-0000-0000-000000000004');
    const createdAt = new Date().toISOString();
    await writeDispatchingRow(motionFs, contractId, taskId, createdAt);

    // Inject a schedule failure on the first call.
    const originalSchedulePrepared = (evolutionSystem as any).deps.taskSystem.schedulePrepared.bind((evolutionSystem as any).deps.taskSystem);
    let calls = 0;
    (evolutionSystem as any).deps.taskSystem.schedulePrepared = async (...args: any[]) => {
      calls++;
      if (calls === 1) throw new Error('injected schedule failure');
      return originalSchedulePrepared(...args);
    };

    const first = await evolutionSystem.recoverRetrospectives(ctx);
    expect(first.recovered).toBe(0);
    expect(first.failed).toBe(1);
    expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(false);

    const second = await evolutionSystem.recoverRetrospectives(ctx);
    expect(second.recovered).toBe(1);
    expect(second.failed).toBe(0);
    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(false);
    const persisted = JSON.parse(await motionFs.read(`${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`));
    expect(persisted.id).toBe(taskId);
    expect(persisted.executionInput.schema_version).toBe(1);
  });

  it('B/C: markSubmitted failure keeps dispatching row and second recovery succeeds', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, motionFs } = fixtures;

    const taskId = makeFullTaskId('00000000-0000-0000-0000-000000000005');
    const createdAt = new Date().toISOString();
    await writeDispatchingRow(motionFs, contractId, taskId, createdAt);

    // Inject a markSubmitted failure on the first call.
    const store = (evolutionSystem as any).store;
    const originalMarkSubmitted = store.markSubmitted.bind(store);
    let calls = 0;
    store.markSubmitted = async (id: string) => {
      calls++;
      if (calls === 1) throw new Error('injected markSubmitted failure');
      return originalMarkSubmitted(id);
    };

    const first = await evolutionSystem.recoverRetrospectives(ctx);
    expect(first.recovered).toBe(0);
    expect(first.failed).toBe(1);
    expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(false);

    const taskPath = `${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`;
    const claimPath = `${TASKS_QUEUES_CLAIMS_DIR}/${taskId}.json`;
    const taskBeforeReplay = await motionFs.read(taskPath);
    const claimBeforeReplay = await motionFs.read(claimPath);
    const { id: _id, shortId: _shortId, createdAt: replayCreatedAt, ...originalPayload } = JSON.parse(taskBeforeReplay);
    const taskSystem = (evolutionSystem as any).deps.taskSystem;
    await expect(taskSystem.schedulePrepared('subagent', {
      id: taskId,
      createdAt: replayCreatedAt,
      payload: { ...originalPayload, intent: 'same identity, different payload' },
    })).rejects.toThrow(`Prepared task identity conflict for ${taskId}`);
    expect(await motionFs.read(taskPath)).toBe(taskBeforeReplay);
    expect(await motionFs.read(claimPath)).toBe(claimBeforeReplay);

    // A restart must not feed new template/skill data into the committed input.
    mockSkillVersions.formatPublishedForContext.mockClear().mockReturnValue('new skill summary');
    const second = await evolutionSystem.recoverRetrospectives(ctx);
    expect(second.recovered).toBe(1);
    expect(second.failed).toBe(0);
    expect(mockSkillVersions.formatPublishedForContext).not.toHaveBeenCalled();
    expect(await motionFs.read(taskPath)).toBe(taskBeforeReplay);
    expect(await motionFs.read(claimPath)).toBe(claimBeforeReplay);
    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${DISPATCHING_DIR}/${contractId}.json`)).toBe(false);
  });

  it('one item failure does not block another and failed counter is exact', async () => {
    fixtures = await setupFixtures();
    const { contractId, ctx, evolutionSystem, motionFs } = fixtures;

    const okTaskId = makeFullTaskId('00000000-0000-0000-0000-000000000006');
    const failTaskId = makeFullTaskId('00000000-0000-0000-0000-000000000007');
    const createdAt = new Date().toISOString();

    await writeDispatchingRow(motionFs, contractId, okTaskId, createdAt);
    await writeDispatchingRow(motionFs, makeContractId('fail-contract'), failTaskId, createdAt);

    // Make the fail-contract row break during prepared build (missing yaml).
    (evolutionSystem as any).deps.taskSystem.schedulePrepared = async (_kind: string, prepared: any) => {
      if (prepared.id === failTaskId) throw new Error('injected per-item failure');
      return { taskId: prepared.id, disposition: 'created' };
    };

    const result = await evolutionSystem.recoverRetrospectives(ctx);

    expect(result.recovered).toBe(1);
    expect(result.failed).toBe(1);
    expect(await motionFs.exists(`${SUBMITTED_DIR}/${contractId}.json`)).toBe(true);
    expect(await motionFs.exists(`${DISPATCHING_DIR}/${makeContractId('fail-contract')}.json`)).toBe(true);
  });
});

function motionDirFor(fixtures: TestFixtures): string {
  return fixtures.motionDir;
}
