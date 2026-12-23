import { describe, expect, it, vi } from 'vitest';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { createMockWatcherFactory } from '../../helpers/task-system.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { persistCancelIntent } from '../../../src/core/async-task-system/cancel-intent.js';
import { persistCancelTarget } from '../../../src/core/async-task-system/cancel-target.js';
import {
  CANCELLATION_BACKOFF_BASE_MS,
  cancellationAttemptsDir,
  publishCancellationObservation,
  readLatestCancellationObservation,
} from '../../../src/core/async-task-system/cancellation-recovery.js';
import { activateQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';
import { createHash } from 'node:crypto';
import { makeFullTaskId, type FullTaskId, type TaskExecutionIdentity, type TaskExecutionPort, type TaskStopObservation } from '../../../src/core/async-task-system/types.js';

const TASK_ID = '901ac804-e29b-41d4-a716-446655440004';
const TASK_TIMEOUT_MS = 60_000; // Fixture task budget; deadline recovery assertions are call-count based.
const LEGACY_V1_DEADLINE_OFFSET_MS = 500; // time-fixture: persisted v1 nextAt offset
const FIXTURE_RETRY_DELAY_1_MS = 1_000; // time-fixture: persisted retryDelay round-trip, not a wait budget
const FIXTURE_RETRY_DELAY_2_MS = 2_000; // time-fixture: persisted retryDelay round-trip, not a wait budget
const FIXTURE_RETRY_DELAY_4_MS = 4_000; // time-fixture: persisted retryDelay round-trip, not a wait budget

interface PortState {
  readonly identity: TaskExecutionIdentity;
  readonly stopCalls: number[];
  readonly queryCalls: number[];
}

function portFor(state: PortState) {
  return {
    start: vi.fn(async () => { throw new Error('start forbidden'); }),
    resume: vi.fn(async () => { throw new Error('resume forbidden'); }),
    inspectRecoveryReadiness: vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'fixture' })),
    open: vi.fn(async (query: { runId: string; resultDir: string }) => ({
      kind: 'found' as const, runId: query.runId, resultDir: query.resultDir,
      identity: state.identity,
      view: { identity: state.identity, sequence: 1, state: 'running' as const },
      ref: {
        identity: state.identity,
        read: async () => ({ identity: state.identity, sequence: 1, state: 'running' as const }),
        observe: () => () => {},
      },
      owner: 'alive' as const,
    })),
    requestStop: vi.fn(async (request: { requestId: string; identity: TaskExecutionIdentity }): Promise<TaskStopObservation> => {
      state.stopCalls.push(Date.now());
      return { kind: 'requested', identity: request.identity, requestId: request.requestId };
    }),
    queryStop: vi.fn(async (query: { requestId: string; identity: TaskExecutionIdentity }): Promise<TaskStopObservation> => {
      state.queryCalls.push(Date.now());
      return { kind: 'requested', identity: query.identity, requestId: query.requestId };
    }),
  } as unknown as TaskExecutionPort;
}

async function withTempRoot<T>(prefix: string, run: (root: string) => Promise<T>): Promise<T> {
  const root = await createTrackedTempDir(prefix);
  try {
    return await run(root);
  } finally {
    await cleanupTempDir(root);
  }
}

const FAKE_TIMER_TARGETS: NonNullable<Parameters<typeof vi.useFakeTimers>[0]>['toFake'] = [
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'Date',
  'performance',
];

async function drainCancelDriver(owner: AsyncTaskSystem): Promise<void> {
  const driver = (owner as unknown as {
    cancellationDriver: { whenIdle(): Promise<void> };
  }).cancellationDriver;
  await driver.whenIdle();
}

async function advanceAndDrain(owner: AsyncTaskSystem, ms: number): Promise<void> {
  await drainCancelDriver(owner);
  await vi.advanceTimersByTimeAsync(ms);
  await drainCancelDriver(owner);
}

async function withFixture<T>(tag: string, run: (f: {
  root: string;
  fs: NoFsyncFileSystem;
  audit: ReturnType<typeof makeMockAudit>;
  makeOwner: (port: TaskExecutionPort) => AsyncTaskSystem;
}) => Promise<T>): Promise<T> {
  const root = await createTrackedTempDir(`cancellation-deadline-${tag}-`);
  const owners: AsyncTaskSystem[] = [];
  vi.useFakeTimers({ toFake: FAKE_TIMER_TARGETS });
  try {
    const fs = new NoFsyncFileSystem({ baseDir: root });
    const audit = makeMockAudit();
    const index = new InMemoryShortIdIndex();
    const makeOwner = (port: TaskExecutionPort): AsyncTaskSystem => {
      const owner = new AsyncTaskSystem(root, fs, {
        auditWriter: audit, shortIdIndex: index, registry: new ToolRegistryImpl(),
        fsFactory: () => fs, execution: port,
        createWatcher: createMockWatcherFactory(fs).factory,
        writeInboxAsync: vi.fn(async () => undefined),
      });
      owners.push(owner);
      return owner;
    };
    return await run({ root, fs, audit, makeOwner });
  } finally {
    await Promise.all(owners.map(o => o.requestShutdown().completion.catch(() => { /* silent: test cleanup */ })));
    vi.useRealTimers();
    await cleanupTempDir(root);
  }
}

async function seedTask(owner: AsyncTaskSystem, fs: NoFsyncFileSystem, identity: TaskExecutionIdentity) {
  const short = await owner.schedule('subagent', {
    kind: 'subagent', intent: 'deadline recovery', parentClawId: 'motion',
    timeoutMs: TASK_TIMEOUT_MS,
    executionInput: { schema_version: 1, input: { kind: 'fixture' } },
  });
  const id = owner.resolveFullTaskId(short) as FullTaskId;
  Object.assign(identity, { runId: id, resultDir: `tasks/queues/results/${id}` });
  await fs.move(`tasks/queues/pending/${id}.json`, `tasks/queues/running/${id}.json`);
  await fs.writeAtomic(`tasks/queues/results/${id}/execution-link.json`, JSON.stringify({ schema_version: 1, ...identity }));
  await persistCancelIntent(fs, id, 'running');
  return id;
}

describe('Phase 2302 Step R1 cancellation deadline recovery', () => {
  it('keeps the production default cancellation backoff base at 1s', () => {
    expect(CANCELLATION_BACKOFF_BASE_MS).toBe(1_000);
  });

  it('R1-01/R1-02: wake before the saved deadline does not call the owner; expiry calls exactly once', async () => {
    await withFixture('r1-01', async f => {
      const identity: TaskExecutionIdentity = { runId: TASK_ID, resultDir: `tasks/queues/results/${TASK_ID}`, attemptId: 'attempt-r1' };
      const state: PortState = { identity, stopCalls: [], queryCalls: [] };
      const port = portFor(state);
      const owner = f.makeOwner(port);
      await owner.initialize();
      const id = await seedTask(owner, f.fs, identity);
      await owner.cancelDetailed(id);
      await advanceAndDrain(owner, 0);
      expect(state.stopCalls).toHaveLength(1);
      await owner.cancelDetailed(id);
      await owner.cancelDetailed(id);
      await advanceAndDrain(owner, CANCELLATION_BACKOFF_BASE_MS - 1);
      expect(state.stopCalls).toHaveLength(1);
      await advanceAndDrain(owner, 1);
      expect(state.stopCalls).toHaveLength(2);
      await owner.requestShutdown().completion;
    });
  });

  it('R1-03: a fresh ATS restores the saved nextAt and retry ordinal from disk', async () => {
    await withFixture('r1-03', async f => {
      const identity: TaskExecutionIdentity = { runId: TASK_ID, resultDir: `tasks/queues/results/${TASK_ID}`, attemptId: 'attempt-r1' };
      const state: PortState = { identity, stopCalls: [], queryCalls: [] };
      const first = f.makeOwner(portFor(state));
      await first.initialize();
      const id = await seedTask(first, f.fs, identity);
      await first.cancelDetailed(id);
      await advanceAndDrain(first, 0);
      expect(state.stopCalls).toHaveLength(1);
      await first.requestShutdown().completion;

      const restarted = f.makeOwner(portFor(state));
      await restarted.initialize();
      await advanceAndDrain(restarted, CANCELLATION_BACKOFF_BASE_MS - 1);
      expect(state.stopCalls).toHaveLength(1);
      await advanceAndDrain(restarted, 1);
      expect(state.stopCalls).toHaveLength(2);
      await restarted.requestShutdown().completion;
    });
  });

  it('F01: conflicting/malformed observations are unknown and never call the owner', async () => {
    await withFixture('f01', async f => {
      const identity: TaskExecutionIdentity = { runId: TASK_ID, resultDir: `tasks/queues/results/${TASK_ID}`, attemptId: 'attempt-f01' };
      const state: PortState = { identity, stopCalls: [], queryCalls: [] };
      const first = f.makeOwner(portFor(state));
      await first.initialize();
      const id = await seedTask(first, f.fs, identity);
      await first.requestShutdown().completion;
      state.stopCalls.length = 0;

      const directory = cancellationAttemptsDir(id);
      const base = { schema_version: 2 as const, kind: 'ats_cancellation_observation' as const, taskId: id,
        requestId: 'req-f01', attemptId: identity.attemptId, observedAtMs: Date.now(), nextAtMs: Date.now() + 60_000,
        retryOrdinal: 1, retryDelayMs: FIXTURE_RETRY_DELAY_1_MS, stage: 'requested' };
      await f.fs.writeAtomic(`${directory}/00000001-a.json`, JSON.stringify({ ...base, sequence: 1, state: 'requested' }));
      await f.fs.writeAtomic(`${directory}/00000001-b.json`, JSON.stringify({ ...base, sequence: 1, state: 'applied' }));
      expect(await readLatestCancellationObservation(f.fs, id)).toMatchObject({ kind: 'unknown' });

      const restarted = f.makeOwner(portFor(state));
      await restarted.initialize();
      await advanceAndDrain(restarted, 0);
      expect(state.stopCalls).toHaveLength(0);
      await restarted.requestShutdown().completion;
    });

    await withFixture('f01-malformed', async other => {
      const otherIdentity: TaskExecutionIdentity = { runId: TASK_ID, resultDir: `tasks/queues/results/${TASK_ID}`, attemptId: 'attempt-f01b' };
      const otherState: PortState = { identity: otherIdentity, stopCalls: [], queryCalls: [] };
      const otherOwner = other.makeOwner(portFor(otherState));
      await otherOwner.initialize();
      const otherId = await seedTask(otherOwner, other.fs, otherIdentity);
      await otherOwner.requestShutdown().completion;
      otherState.stopCalls.length = 0;
      await other.fs.writeAtomic(`${cancellationAttemptsDir(otherId)}/bad.json`, '{not-json');
      expect(await readLatestCancellationObservation(other.fs, otherId)).toMatchObject({ kind: 'unknown' });
      const otherRestarted = other.makeOwner(portFor(otherState));
      await otherRestarted.initialize();
      await advanceAndDrain(otherRestarted, 0);
      expect(otherState.stopCalls).toHaveLength(0);
      await otherRestarted.requestShutdown().completion;
    });
  });

  it('S3-01: a publication gate failure keeps the fixed candidate path and cause', async () => {
    await withTempRoot('cancellation-s3-01-', async root => {
      class GateFaultFs extends NoFsyncFileSystem {
        failProtocol = true;
        override async read(recordPath: string): Promise<string> {
          if (this.failProtocol && recordPath === 'tasks/queues/protocol.json') {
            throw Object.assign(new Error('injected observation gate EIO'), { code: 'EIO' });
          }
          return super.read(recordPath);
        }
      }
      const fs = new GateFaultFs({ baseDir: root });
      fs.failProtocol = false;
      await activateQueueProtocol(fs, 3);
      fs.failProtocol = true;
      const record = {
        schema_version: 2 as const, kind: 'ats_cancellation_observation' as const, taskId: TASK_ID,
        requestId: 'req-s3', attemptId: 'attempt-s3', state: 'requested' as const,
        observedAtMs: Date.now(), nextAtMs: Date.now() + 60_000,
        sequence: 1, retryOrdinal: 0, retryDelayMs: FIXTURE_RETRY_DELAY_1_MS, stage: 'requesting',
      };
      const held = await publishCancellationObservation(fs, record);
      expect(held.kind).toBe('held');
      if (held.kind !== 'held') throw new Error('expected held');
      expect(held.path).toContain('cancellation-attempts');
      expect(held.cause).toMatchObject({ reason: 'unreadable', cause: { code: 'EIO' } });
      fs.failProtocol = false;
      expect(await publishCancellationObservation(fs, record, { path: held.path })).toMatchObject({
        kind: 'confirmed', path: held.path,
      });
    });
  });

  it('T3-01: requesting and result phases keep separate fixed facts', async () => {
    await withTempRoot('cancellation-t3-phase-', async root => {
      const fs = new NoFsyncFileSystem({ baseDir: root });
      await activateQueueProtocol(fs, 3);
      const directory = cancellationAttemptsDir(TASK_ID);
      const base = {
        schema_version: 2 as const, kind: 'ats_cancellation_observation' as const, taskId: TASK_ID,
        requestId: 'req-t3', attemptId: 'attempt-t3', state: 'unknown' as const,
        observedAtMs: Date.now(), nextAtMs: Date.now() + 60_000,
        retryOrdinal: 0, retryDelayMs: FIXTURE_RETRY_DELAY_1_MS,
      };
      const requesting = { ...base, sequence: 1, stage: 'requesting', reason: 'stop_request_inflight' };
      const result = { ...base, sequence: 2, stage: 'result', state: 'requested' as const, retryOrdinal: 1 };
      const first = await publishCancellationObservation(fs, requesting);
      const second = await publishCancellationObservation(fs, result);
      expect(first.kind).toBe('confirmed');
      expect(second.kind).toBe('confirmed');
      const read = await readLatestCancellationObservation(fs, TASK_ID);
      expect(read).toMatchObject({ kind: 'ok' });
      if (read.kind !== 'ok') throw new Error('expected ok');
      expect(read.record).toMatchObject({ sequence: 2, stage: 'result', retryOrdinal: 1 });
      const entries = await fs.list(directory, { includeDirs: false });
      expect(entries.filter(entry => entry.name.endsWith('.json'))).toHaveLength(2);
    });
  });

  it('F02: a visible but unconfirmed observation retries the same path and bytes', async () => {
    await withTempRoot('cancellation-f02-', async root => {
      class FaultSyncFs extends NoFsyncFileSystem {
        failTargetSync = true;
        override syncSync(recordPath: string): void {
          if (this.failTargetSync && recordPath.includes('cancellation-attempts')
              && recordPath.endsWith('.json') && !recordPath.includes('.staging')) {
            this.failTargetSync = false;
            throw new Error('injected observation confirm failure');
          }
          super.syncSync(recordPath);
        }
      }
      const fs = new FaultSyncFs({ baseDir: root });
      await activateQueueProtocol(fs, 3);
      const record = {
        schema_version: 2 as const, kind: 'ats_cancellation_observation' as const, taskId: TASK_ID,
        requestId: 'req-f02', attemptId: 'attempt-f02', state: 'requested' as const,
        observedAtMs: Date.now(), nextAtMs: Date.now() + 60_000,
        sequence: 1, retryOrdinal: 0, retryDelayMs: FIXTURE_RETRY_DELAY_1_MS, stage: 'requested',
      };
      const first = await publishCancellationObservation(fs, record);
      expect(first.kind).toBe('held');
      if (first.kind !== 'held') throw new Error('expected held');
      const before = await fs.read(first.path);
      const hash = createHash('sha256').update(before).digest('hex');
      const second = await publishCancellationObservation(fs, record, { path: first.path });
      expect(second).toMatchObject({ kind: 'confirmed', path: first.path });
      const after = await fs.read(first.path);
      expect(createHash('sha256').update(after).digest('hex')).toBe(hash);
      const entries = await fs.list(cancellationAttemptsDir(TASK_ID), { includeDirs: false });
      expect(entries.filter(entry => entry.name.endsWith('.json'))).toHaveLength(1);
    });
  });

  it('F04: v1 readings are conservative and a later v2 record keeps the basis paths', async () => {
    await withFixture('f04', async f => {
      const directory = cancellationAttemptsDir(TASK_ID);
      const base = { schema_version: 1 as const, kind: 'ats_cancellation_observation' as const, taskId: TASK_ID,
        requestId: 'req-f04', attemptId: 'attempt-f04', state: 'requested' as const, observedAtMs: Date.now() };
      const paths = [`${directory}/v1-a.json`, `${directory}/v1-b.json`, `${directory}/v1-c.json`];
      await f.fs.writeAtomic(paths[0], JSON.stringify({ ...base, nextAtMs: Date.now() + 100 }));
      await f.fs.writeAtomic(paths[1], JSON.stringify({ ...base, nextAtMs: Date.now() + 500 }));
      await f.fs.writeAtomic(paths[2], JSON.stringify({ ...base, nextAtMs: Date.now() + 200 }));
      const before = await Promise.all(paths.map(file => f.fs.read(file)));
      const v1 = await readLatestCancellationObservation(f.fs, TASK_ID);
      expect(v1.kind).toBe('ok');
      if (v1.kind !== 'ok') throw new Error('expected ok');
      expect(v1.record.nextAtMs).toBeGreaterThan(Date.now() + 300);

      await f.fs.writeAtomic(`${directory}/00000005-v2.json`, JSON.stringify({
        schema_version: 2, kind: 'ats_cancellation_observation', taskId: TASK_ID,
        requestId: 'req-f04', attemptId: 'attempt-f04', state: 'requested',
        observedAtMs: Date.now(), nextAtMs: Date.now() + 1_000,
        sequence: 5, retryOrdinal: 2, retryDelayMs: FIXTURE_RETRY_DELAY_4_MS, stage: 'requested',
      }));
      const v2 = await readLatestCancellationObservation(f.fs, TASK_ID);
      expect(v2).toMatchObject({ kind: 'ok' });
      if (v2.kind !== 'ok') throw new Error('expected ok');
      expect(v2.record.sequence).toBe(5);
      expect(v2.basisPaths).toEqual(expect.arrayContaining(paths));
      expect(await Promise.all(paths.map(file => f.fs.read(file)))).toEqual(before);
    });
  });

  it('R3-03: result observations persist the next round ordinal without jumping rounds', async () => {
    await withFixture('r3-03', async f => {
      const directory = cancellationAttemptsDir(TASK_ID);
      const base = {
        schema_version: 2 as const, kind: 'ats_cancellation_observation' as const, taskId: TASK_ID,
        requestId: 'req-r3', attemptId: 'attempt-r3', state: 'requested' as const,
        observedAtMs: Date.now(), stage: 'result',
      };
      for (const entry of [
        { sequence: 1, retryOrdinal: 1, retryDelayMs: FIXTURE_RETRY_DELAY_1_MS },
        { sequence: 2, retryOrdinal: 2, retryDelayMs: FIXTURE_RETRY_DELAY_2_MS },
        { sequence: 3, retryOrdinal: 3, retryDelayMs: FIXTURE_RETRY_DELAY_4_MS },
      ]) {
        await f.fs.writeAtomic(`${directory}/0000000${entry.sequence}-r.json`, JSON.stringify({
          ...base, nextAtMs: Date.now() + entry.retryDelayMs, ...entry,
        }));
      }
      const read = await readLatestCancellationObservation(f.fs, TASK_ID);
      expect(read).toMatchObject({ kind: 'ok' });
      if (read.kind !== 'ok') throw new Error('expected ok');
      expect(read.record).toMatchObject({ sequence: 3, retryOrdinal: 3, retryDelayMs: FIXTURE_RETRY_DELAY_4_MS });
    });
  });

  it('R3-04: bad stage and unpaired request/attempt are unknown, never silently repaired', async () => {
    await withFixture('r3-04', async f => {
      const directory = cancellationAttemptsDir(TASK_ID);
      const base = {
        schema_version: 2 as const, kind: 'ats_cancellation_observation' as const, taskId: TASK_ID,
        observedAtMs: Date.now(), sequence: 1, retryOrdinal: 0, retryDelayMs: FIXTURE_RETRY_DELAY_1_MS,
        nextAtMs: Date.now() + 60_000, state: 'requested' as const, requestId: 'req-r3', attemptId: 'attempt-r3',
      };
      await f.fs.writeAtomic(`${directory}/00000001-bad-stage.json`, JSON.stringify({ ...base, stage: 'bogus' }));
      expect(await readLatestCancellationObservation(f.fs, TASK_ID)).toMatchObject({ kind: 'unknown' });

      await f.fs.delete(`${directory}/00000001-bad-stage.json`);
      await f.fs.writeAtomic(`${directory}/00000001-unpaired.json`, JSON.stringify({ ...base, stage: 'requested', attemptId: undefined }));
      expect(await readLatestCancellationObservation(f.fs, TASK_ID)).toMatchObject({ kind: 'unknown' });
    });
  });

  it('F06: retry ordinal and delay restore from the highest sequence without regression', async () => {
    await withFixture('f06', async f => {
      const directory = cancellationAttemptsDir(TASK_ID);
      for (const entry of [
        { sequence: 1, retryOrdinal: 0, retryDelayMs: FIXTURE_RETRY_DELAY_1_MS },
        { sequence: 2, retryOrdinal: 1, retryDelayMs: FIXTURE_RETRY_DELAY_2_MS },
        { sequence: 4, retryOrdinal: 2, retryDelayMs: FIXTURE_RETRY_DELAY_4_MS },
      ]) {
        await f.fs.writeAtomic(`${directory}/0000000${entry.sequence}-x.json`, JSON.stringify({
          schema_version: 2, kind: 'ats_cancellation_observation', taskId: TASK_ID,
          requestId: 'req-f06', attemptId: 'attempt-f06', state: 'requested',
          observedAtMs: Date.now(), nextAtMs: Date.now() + 60_000,
          ...entry, stage: 'requested',
        }));
      }
      const read = await readLatestCancellationObservation(f.fs, TASK_ID);
      expect(read).toMatchObject({ kind: 'ok' });
      if (read.kind !== 'ok') throw new Error('expected ok');
      expect(read.record).toMatchObject({ sequence: 4, retryOrdinal: 2, retryDelayMs: FIXTURE_RETRY_DELAY_4_MS });
    });
  });

  it('R1-09: a legacy v1 observation nextAt is still honored without rewriting the file', async () => {
    await withFixture('r1-09', async f => {
      const identity: TaskExecutionIdentity = { runId: TASK_ID, resultDir: `tasks/queues/results/${TASK_ID}`, attemptId: 'attempt-r1' };
      const state: PortState = { identity, stopCalls: [], queryCalls: [] };
      const owner = f.makeOwner(portFor(state));
      await owner.initialize();
      const id = await seedTask(owner, f.fs, identity);
      const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      await persistCancelTarget(f.fs, {
        version: 1, kind: 'ats_cancel_target', taskId: id, requestId,
        identity, reason: 'caller_requested', boundAt: new Date().toISOString(),
      });
      const legacyPath = `tasks/queues/results/${id}/cancellation-attempts/legacy-v1.json`;
      const legacy = JSON.stringify({
        schema_version: 1, kind: 'ats_cancellation_observation', taskId: id,
        requestId, attemptId: identity.attemptId, state: 'requested',
        observedAtMs: Date.now() - 1_000, nextAtMs: Date.now() + LEGACY_V1_DEADLINE_OFFSET_MS,
      }, null, 2);
      await f.fs.writeAtomic(legacyPath, legacy);
      const before = await f.fs.read(legacyPath);
      await owner.requestShutdown().completion;

      const restarted = f.makeOwner(portFor(state));
      await restarted.initialize();
      await advanceAndDrain(restarted, LEGACY_V1_DEADLINE_OFFSET_MS - 1);
      expect(state.stopCalls).toHaveLength(0);
      await advanceAndDrain(restarted, 1);
      expect(state.stopCalls).toHaveLength(1);
      expect(await f.fs.read(legacyPath)).toBe(before);
      await restarted.requestShutdown().completion;
    });
  });
});
