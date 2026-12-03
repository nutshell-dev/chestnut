import { createSubagentExecutionStore } from '../../../src/core/subagent/index.js';
import { testProcessCapability } from '../../helpers/test-process-capability.js';
import { createMemoryCompletionGate } from '../../../src/assembly/motion-addons.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import {
  AsyncTaskSystem,
  createStandardDeliverySink,
  PersistentShortIdIndex,
  TASKS_QUEUES_DONE_DIR,
  readTaskCompletionRecord,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  type FullTaskId,
  type ShortTaskId,
} from '../../../src/core/async-task-system/index.js';
import {
  createClawTopology,
  makeClawNotifyTargetResolver,
  MOTION_CLAW_ID,
} from '../../../src/core/claw-topology/index.js';
import { runRandomDream, type RandomDreamOptions } from '../../../src/core/memory/random-dream.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createClawNotifier, createInboxReader } from '../../../src/foundation/messaging/index.js';
import { makeMockAudit } from '../../helpers/audit.js';
import {
  createMockWatcherFactory,
  makeTaskExecutionStub,
  makeTestRegistry,
} from '../../helpers/task-system.js';
import { cleanupTempDir, createTempDir } from '../../utils/temp.js';
import { prepareRandomDreamInputFixture } from './random-dream-prepare-fixture.js';

const CONTRACT_ID = 'contract-phase2262-memory';
const DREAM_BODY = '真实 ATS 结果中的跨轮次洞见';
const DREAM_RESULT = `[DREAM_OUTPUT contract_id="${CONTRACT_ID}"]${DREAM_BODY}[/DREAM_OUTPUT]`;
const DEFAULT_DREAM_TIMEOUT_MS = 60 * 60 * 1000;

interface DreamStateSnapshot {
  completedContractIds: string[];
  pendingLateSettle?: Array<{
    taskId: string;
    fullTaskId?: string;
    scheduledAt: number;
    expectedTimeoutAt: number;
    contractIds: string[];
  }>;
  pendingNotifications?: Array<{
    deliveryId: string;
    taskId: string;
    lateSettleFullTaskId?: string;
    outputPath: string;
    outputCount: number;
    completedContractIds: string[];
  }>;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

async function readState(root: string): Promise<DreamStateSnapshot> {
  return JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
}

function readDreamNotices(motionDir: string): string[] {
  const notices: string[] = [];
  for (const location of ['pending', 'inflight', 'done']) {
    const dir = path.join(motionDir, 'inbox', location);
    if (!fsSync.existsSync(dir)) continue;
    for (const name of fsSync.readdirSync(dir).filter(entry => entry.endsWith('.md'))) {
      const content = fsSync.readFileSync(path.join(dir, name), 'utf8');
      if (content.includes('type: random_dream_completed')) notices.push(content);
    }
  }
  return notices;
}

const fixtures: Array<{ root: string; taskSystem: AsyncTaskSystem }> = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()!;
    await fixture.taskSystem.shutdown(1000);
    await cleanupTempDir(fixture.root);
  }
  vi.restoreAllMocks();
});

async function createFixture() {
  const root = await createTempDir('chestnut-phase2262-memory-');
  const motionDir = path.join(root, 'motion');
  await fs.mkdir(path.join(motionDir, 'inbox', 'pending'), { recursive: true });
  await fs.mkdir(path.join(root, 'claws', 'claw-1', 'contract', 'archive', CONTRACT_ID), { recursive: true });

  const rootFs = new NodeFileSystem({ baseDir: root });
  const motionFs = new NodeFileSystem({ baseDir: motionDir });
  const audit = makeMockAudit();
  const shortIdIndex = new PersistentShortIdIndex(motionFs);
  const execution = makeTaskExecutionStub(async identity => {
    const location = { runId: identity.runId, resultDir: identity.resultDir };
    const store = createSubagentExecutionStore({ fs: motionFs, resultDir: identity.resultDir, process: testProcessCapability() });
    const input = await store.prepareInput(location, { kind: 'fixture' });
    const claimed = await store.claimAttempt({ location, inputDigest: input.document.inputDigest,
      ordinal: 1, parentAttemptId: null, startBasis: 'start' });
    if (claimed.kind !== 'claimed') throw new Error('execution fixture claim failed');
    Object.assign(identity, { attemptId: claimed.claim.attemptId });
    return { identity, kind: 'completed', content: DREAM_RESULT, recovery: 'none' };
  });
  const taskSystem = new AsyncTaskSystem(motionDir, motionFs, {
    auditWriter: audit,
    shortIdIndex,
    registry: makeTestRegistry(),
    fsFactory: baseDir => new NodeFileSystem({ baseDir }),
    execution,
    deliverySink: createStandardDeliverySink(),
    createWatcher: createMockWatcherFactory(motionFs).factory,
  });
  fixtures.push({ root, taskSystem });
  await taskSystem.initialize();

  return { root, motionDir, rootFs, motionFs, audit, shortIdIndex, execution, taskSystem };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function makeMemoryOwner(
  fixture: Fixture,
  deps: {
    fs?: NodeFileSystem;
    motionFs?: NodeFileSystem;
    shortIdIndex?: PersistentShortIdIndex;
  } = {},
) {
  const rootFs = deps.fs ?? new NodeFileSystem({ baseDir: fixture.root });
  const motionFs = deps.motionFs ?? new NodeFileSystem({ baseDir: fixture.motionDir });
  const shortIdIndex = deps.shortIdIndex ?? fixture.shortIdIndex;
  const notifyMotion = vi.fn(async (message: Parameters<RandomDreamOptions['notifyMotion']>[0]) => {
    await createClawNotifier({
      fs: rootFs,
      audit: fixture.audit,
      resolveTarget: makeClawNotifyTargetResolver(fixture.root),
    }).notifyAsync(MOTION_CLAW_ID, message);
  });
  const opts: RandomDreamOptions = {
    clawTopology: createClawTopology({ fs: rootFs, chestnutRoot: fixture.root, motionDir: fixture.motionDir }),
    motionDir: fixture.motionDir,
    taskSystem: fixture.taskSystem,
    prepareSubagentInput: prepareRandomDreamInputFixture,
    fs: rootFs,
    motionFs,
    completionGate: createMemoryCompletionGate(motionFs),
    audit: fixture.audit,
    notifyMotion,
    shortIdIndex,
  };
  return { opts, fs: rootFs, motionFs, shortIdIndex, notifyMotion };
}

function reloadMemoryOwner(fixture: Fixture) {
  const motionFs = new NodeFileSystem({ baseDir: fixture.motionDir });
  const shortIdIndex = new PersistentShortIdIndex(motionFs);
  shortIdIndex.load();
  if (shortIdIndex.needsRebuild) {
    shortIdIndex.rebuildFromDisk(motionFs);
    shortIdIndex.save();
  }
  return makeMemoryOwner(fixture, { motionFs, shortIdIndex });
}

async function admitThenCancelDuringScheduleReturn(fixture: Fixture) {
  const controller = new AbortController();
  const admitted = deferred<ShortTaskId>();
  const releaseScheduleReturn = deferred();
  const originalSchedule = fixture.taskSystem.schedule.bind(fixture.taskSystem);
  const schedule = vi.spyOn(fixture.taskSystem, 'schedule').mockImplementation(async (kind, payload) => {
    // Hold only the public return after the real ATS task and index are durable.
    const taskId = await originalSchedule(kind, payload);
    admitted.resolve(taskId);
    await releaseScheduleReturn.promise;
    return taskId;
  });
  const cancel = vi.spyOn(fixture.taskSystem, 'cancel');
  const cancelDetailed = vi.spyOn(fixture.taskSystem, 'cancelDetailed');
  const owner = makeMemoryOwner(fixture);

  let settled = false;
  const running = runRandomDream({ ...owner.opts, signal: controller.signal })
    .then(() => { settled = true; });
  const taskId = await admitted.promise;
  const fullTaskId = fixture.shortIdIndex.resolve(taskId);
  if (!fullTaskId) throw new Error(`real ATS index did not resolve ${taskId}`);

  try {
    const pendingTask = JSON.parse(await fixture.motionFs.read(
      `${TASKS_QUEUES_PENDING_DIR}/${fullTaskId}.json`,
    )) as { id: string; shortId: string; timeoutMs: number };
    expect(pendingTask).toMatchObject({ id: fullTaskId, shortId: taskId, timeoutMs: DEFAULT_DREAM_TIMEOUT_MS });
    expect(JSON.parse(await fixture.motionFs.read('tasks/queues/short-id-map.json'))).toEqual({
      [taskId]: fullTaskId,
    });
    expect(fsSync.existsSync(path.join(fixture.root, '.random-dream-state.json'))).toBe(false);

    controller.abort(new Error('controlled Memory cancellation'));
    expect(settled).toBe(false);
  } finally {
    releaseScheduleReturn.resolve();
  }
  await running;

  const pending = (await readState(fixture.root)).pendingLateSettle;
  expect(pending).toHaveLength(1);
  expect(pending![0]).toMatchObject({ taskId, fullTaskId, contractIds: [CONTRACT_ID] });
  expect(pending![0].expectedTimeoutAt - pending![0].scheduledAt).toBe(DEFAULT_DREAM_TIMEOUT_MS);
  expect(schedule).toHaveBeenCalledTimes(1);
  expect(cancel).not.toHaveBeenCalled();
  expect(cancelDetailed).not.toHaveBeenCalled();
  expect(fixture.execution.start).not.toHaveBeenCalled();

  return { taskId, fullTaskId, schedule, cancel, cancelDetailed };
}

describe('Phase 2262 I Memory cancellation admission composition', () => {
  it('S12: a cancelled schedule return still persists the real ATS identity and Memory pending once', async () => {
    const fixture = await createFixture();
    const admitted = await admitThenCancelDuringScheduleReturn(fixture);

    // A fresh Memory owner reads the same pending association and does not resubmit.
    const recovered = reloadMemoryOwner(fixture);
    expect(recovered.shortIdIndex.resolve(admitted.taskId)).toBe(admitted.fullTaskId);
    await runRandomDream(recovered.opts);

    expect(admitted.schedule).toHaveBeenCalledTimes(1);
    expect(admitted.cancel).not.toHaveBeenCalled();
    expect(admitted.cancelDetailed).not.toHaveBeenCalled();
    expect(recovered.notifyMotion).not.toHaveBeenCalled();
    expect((await readState(fixture.root)).pendingLateSettle).toHaveLength(1);
    expect(await fixture.motionFs.exists(
      `${TASKS_QUEUES_PENDING_DIR}/${admitted.fullTaskId}.json`,
    )).toBe(true);
  });

  it('S17: real ATS delivery late-settles once and a reconstructed owner dedups the sent notification', async () => {
    const fixture = await createFixture();
    const admitted = await admitThenCancelDuringScheduleReturn(fixture);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${admitted.fullTaskId}`;

    // Memory never cancelled ATS. Its ordinary dispatcher and standard result
    // delivery now project the controlled runner outcome through the real path.
    await fixture.taskSystem.startDispatch();
    await vi.waitFor(async () => {
      expect(await fixture.motionFs.exists(`${resultDir}/result.txt`)).toBe(true);
      expect(await fixture.motionFs.exists(
        `${TASKS_QUEUES_DONE_DIR}/${admitted.fullTaskId}.json`,
      )).toBe(true);
    });
    expect(fixture.execution.start).toHaveBeenCalledTimes(1);
    expect(await fixture.motionFs.read(`${resultDir}/result.txt`)).toBe(DREAM_RESULT);
    // R1: the authoritative completion is the v2 record, not the legacy sent marker.
    expect(await readTaskCompletionRecord(fixture.motionFs, admitted.fullTaskId)).toMatchObject({
      schema_version: 2,
      terminal: 'done',
      disposition: 'returned',
      result: { content: DREAM_RESULT },
    });
    expect(readDreamNotices(fixture.motionDir)).toHaveLength(0);
    await fixture.taskSystem.shutdown(1000);

    const firstRecovery = reloadMemoryOwner(fixture);
    const originalStateWrite = firstRecovery.fs.writeAtomicSync.bind(firstRecovery.fs);
    let confirmationFailureInjected = false;
    vi.spyOn(firstRecovery.fs, 'writeAtomicSync').mockImplementation((file, content) => {
      if (file === '.random-dream-state.json') {
        const state = JSON.parse(content) as DreamStateSnapshot;
        if (!confirmationFailureInjected
          && state.pendingLateSettle?.length === 0
          && state.pendingNotifications?.length === 0
          && state.completedContractIds.includes(CONTRACT_ID)) {
          confirmationFailureInjected = true;
          throw new Error('controlled post-notify confirmation failure');
        }
      }
      return originalStateWrite(file, content);
    });

    await expect(runRandomDream(firstRecovery.opts)).rejects.toThrow(
      /owner=Memory.*stage=state_write.*controlled post-notify confirmation failure/,
    );

    const deliveryId = `random-dream:${admitted.fullTaskId}`;
    const unconfirmed = await readState(fixture.root);
    expect(unconfirmed.pendingLateSettle).toEqual([]);
    expect(unconfirmed.pendingNotifications).toHaveLength(1);
    expect(unconfirmed.pendingNotifications![0]).toMatchObject({
      deliveryId,
      taskId: admitted.taskId,
      lateSettleFullTaskId: admitted.fullTaskId,
      outputPath: `memory/dream-outputs/${admitted.fullTaskId}.txt`,
      outputCount: 1,
      completedContractIds: [CONTRACT_ID],
    });
    expect(firstRecovery.notifyMotion).toHaveBeenCalledTimes(1);
    expect(await firstRecovery.motionFs.read(
      `memory/dream-outputs/${admitted.fullTaskId}.txt`,
    )).toBe(DREAM_BODY);
    const noticesAfterSend = readDreamNotices(fixture.motionDir);
    expect(noticesAfterSend).toHaveLength(1);
    expect(noticesAfterSend[0]).toContain(admitted.taskId);
    expect(noticesAfterSend[0]).toContain(admitted.fullTaskId);

    // Reconstruct every Memory filesystem/index owner from disk. The pending
    // outbox is confirmed by the existing real Messaging delivery, not resent.
    const secondRecovery = reloadMemoryOwner(fixture);
    expect(secondRecovery.shortIdIndex.resolve(admitted.taskId)).toBe(admitted.fullTaskId);
    await runRandomDream(secondRecovery.opts);

    expect(secondRecovery.notifyMotion).not.toHaveBeenCalled();
    expect(firstRecovery.notifyMotion).toHaveBeenCalledTimes(1);
    expect(admitted.schedule).toHaveBeenCalledTimes(1);
    expect(admitted.cancel).not.toHaveBeenCalled();
    expect(admitted.cancelDetailed).not.toHaveBeenCalled();
    expect(readDreamNotices(fixture.motionDir)).toEqual(noticesAfterSend);
    await expect(createInboxReader(secondRecovery.motionFs, fixture.audit, '.').findByExtraMeta(
      'delivery_id', deliveryId, { includeDoneWithinMs: Number.POSITIVE_INFINITY },
    )).resolves.not.toBeNull();
    expect(await readState(fixture.root)).toMatchObject({
      completedContractIds: [CONTRACT_ID],
      pendingLateSettle: [],
      pendingNotifications: [],
    });
    expect(await fixture.motionFs.exists(
      `${TASKS_QUEUES_PENDING_DIR}/${admitted.fullTaskId}.json`,
    )).toBe(false);
    expect(await fixture.motionFs.exists(
      `${TASKS_QUEUES_RUNNING_DIR}/${admitted.fullTaskId}.json`,
    )).toBe(false);
    expect(await fixture.motionFs.exists(
      `${TASKS_QUEUES_FAILED_DIR}/${admitted.fullTaskId}.json`,
    )).toBe(false);
    expect(await fixture.motionFs.exists(
      `${TASKS_QUEUES_DONE_DIR}/${admitted.fullTaskId}.json`,
    )).toBe(true);
  });
});
