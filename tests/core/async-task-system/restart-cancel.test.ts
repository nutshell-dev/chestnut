/**
 * Phase 2302 Step D: ATS restart cancellation binding and automatic recovery.
 * The execution port is a controlled external owner; ATS owns the intent,
 * target, rechecks and terminal consumption. start/resume must stay at zero.
 */
import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { createMockWatcherFactory } from '../../helpers/task-system.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { readCancelTarget } from '../../../src/core/async-task-system/cancel-target.js';
import {
  CANCELLATION_BACKOFF_BASE_MS,
  nextBackoffMs,
  readLatestCancellationObservation,
} from '../../../src/core/async-task-system/cancellation-recovery.js';
import { persistCancelIntent } from '../../../src/core/async-task-system/cancel-intent.js';
import { persistLLMWait } from '../../../src/core/async-task-system/llm-wait-state.js';
const RESTART_TASK_TIMEOUT_MS = 30_000; // Fixture task budget; cancellation timing is driven by barriers/rechecks, not this value.
const CANCEL_WAIT_BUDGET_MS = 8_000; // Covers the injected cancellation recheck cadence plus observer flush under load.
const CANCEL_TEST_TIMEOUT_MS = 20_000; // Covers two/three cancellation attempts plus completion/delivery.
const CANCEL_TEST_SHORT_TIMEOUT_MS = 15_000; // Covers a single cancellation attempt plus completion/delivery.
const TEST_CANCELLATION_BACKOFF_BASE_MS = 20; // Injected fast recheck base replacing the production 1s default.
const TEST_CANCELLATION_BACKOFF_MIN_INTERVAL_MS = 10; // Lower bound on the 20ms recheck interval.

import { makeFullTaskId, type FullTaskId, type SubAgentTask, type TaskExecutionIdentity, type TaskExecutionPort, type TaskExecutionRef, type TaskSourceOutcome, type TaskStopObservation } from '../../../src/core/async-task-system/types.js';

function identityFor(taskId: string, attemptId = 'attempt-original'): TaskExecutionIdentity {
  return { runId: taskId, resultDir: `tasks/queues/results/${taskId}`, attemptId };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

interface PortState {
  readonly identity: TaskExecutionIdentity;
  outcome?: TaskSourceOutcome;
  readonly stopCalls: Array<{ requestId: string; identity: TaskExecutionIdentity; reason: unknown }>;
  readonly queryCalls: Array<{ requestId: string; identity: TaskExecutionIdentity }>;
  holdFirstStop?: Promise<void>;
}

function portFor(state: PortState) {
  const start = vi.fn();
  const resume = vi.fn();
  const open = vi.fn(async (query: { runId: string; resultDir: string }) => ({
    kind: 'found' as const,
    runId: query.runId,
    resultDir: query.resultDir,
    identity: state.identity,
    view: { identity: state.identity, sequence: 1, state: state.outcome ? 'settled' as const : 'running' as const,
      ...(state.outcome ? { outcome: state.outcome } : {}) },
    ref: {
      identity: state.identity,
      read: async () => ({ identity: state.identity, sequence: 1, state: state.outcome ? 'settled' as const : 'running' as const,
        ...(state.outcome ? { outcome: state.outcome } : {}) }),
      observe: () => () => {},
    },
    owner: state.outcome ? 'settled' as const : 'gone' as const,
  }));
  const requestStop = vi.fn(async (request: { requestId: string; identity: TaskExecutionIdentity; reason: unknown }): Promise<TaskStopObservation> => {
    state.stopCalls.push(request);
    if (state.holdFirstStop && state.stopCalls.length === 1) await state.holdFirstStop;
    if (state.outcome) {
      return {
        kind: 'settled', identity: request.identity, requestId: request.requestId,
        outcome: state.outcome, durability: { path: 'test', persisted: true, durable: true },
      };
    }
    return {
      kind: 'requested', identity: request.identity, requestId: request.requestId,
      durability: { path: 'test', persisted: true, durable: true },
    };
  });
  const queryStop = vi.fn(async (query: { requestId: string; identity: TaskExecutionIdentity }): Promise<TaskStopObservation> => {
    state.queryCalls.push(query);
    if (state.outcome) {
      return {
        kind: 'settled', identity: query.identity, requestId: query.requestId,
        outcome: state.outcome, durability: { path: 'test', persisted: true, durable: true },
      };
    }
    return { kind: 'requested', identity: query.identity, requestId: query.requestId };
  });
  const execution: TaskExecutionPort = {
    start, resume, open, requestStop, queryStop,
    inspectRecoveryReadiness: vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'controlled owner' })),
  };
  return { execution, start, resume, open, requestStop, queryStop };
}

function waitForCancel<T>(callback: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(callback, { timeout: CANCEL_WAIT_BUDGET_MS });
}

async function withSetup<T>(tag: string, run: (f: {
  root: string;
  fs: NoFsyncFileSystem;
  audit: ReturnType<typeof makeMockAudit>;
  index: InMemoryShortIdIndex;
  makeOwner: (port: TaskExecutionPort) => AsyncTaskSystem;
}) => Promise<T>): Promise<T> {
  const root = await createTrackedTempDir(`phase2302-restart-cancel-${tag}-`);
  const owners: AsyncTaskSystem[] = [];
  try {
    const fs = new NoFsyncFileSystem({ baseDir: root });
    const audit = makeMockAudit();
    const index = new InMemoryShortIdIndex();
    const makeOwner = (port: TaskExecutionPort): AsyncTaskSystem => {
      const owner = new AsyncTaskSystem(root, fs, {
        auditWriter: audit,
        shortIdIndex: index,
        registry: new ToolRegistryImpl(),
        fsFactory: () => fs,
        execution: port,
        cancellationBackoffBaseMs: TEST_CANCELLATION_BACKOFF_BASE_MS,
        createWatcher: createMockWatcherFactory(fs).factory,
        writeInboxAsync: vi.fn(async () => undefined),
      });
      owners.push(owner);
      return owner;
    };
    return await run({ root, fs, audit, index, makeOwner });
  } finally {
    await Promise.all(owners.map(o => o.requestShutdown().completion.catch(() => { /* silent: test cleanup */ })));
    await cleanupTempDir(root);
  }
}

function payload(overrides: Partial<SubAgentTask> = {}): Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'> {
  return {
    kind: 'subagent',
    intent: 'restart cancel fixture',
    parentClawId: 'motion',
    timeoutMs: RESTART_TASK_TIMEOUT_MS,
    executionInput: { schema_version: 1, input: { kind: 'fixture' } },
    ...overrides,
  } as Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>;
}

async function seed(owner: AsyncTaskSystem, fs: NoFsyncFileSystem, options: {
  taskOverrides?: Partial<SubAgentTask>;
  identity?: TaskExecutionIdentity;
  link?: 'valid' | 'corrupt' | 'absent';
  target?: boolean;
  wait?: boolean;
  cancel?: boolean;
} = {}) {
  const short = await owner.schedule('subagent', payload(options.taskOverrides));
  const id = owner.resolveFullTaskId(short) as FullTaskId;
  await fs.move(`tasks/queues/pending/${id}.json`, `tasks/queues/running/${id}.json`);
  const identity = options.identity ?? identityFor(id);
  if ((options.link ?? 'valid') === 'valid') {
    await fs.writeAtomic(
      `tasks/queues/results/${id}/execution-link.json`,
      JSON.stringify({ schema_version: 1, ...identity }),
    );
  } else if (options.link === 'corrupt') {
    await fs.writeAtomic(`tasks/queues/results/${id}/execution-link.json`, '{not-json');
  }
  if (options.wait === true) {
    await persistLLMWait(fs, `tasks/queues/results/${id}`, {
      orchestratorInstance: 'fixture', recordedAt: Date.now(), nextProbeAt: Date.now(),
      expiresAt: Date.now() + 60_000, reason: 'waiting',
    });
  }
  if (options.cancel !== false) await persistCancelIntent(fs, id, 'running');
  if (options.target === true) {
    const { persistCancelTarget } = await import('../../../src/core/async-task-system/cancel-target.js');
    await persistCancelTarget(fs, {
      version: 1, kind: 'ats_cancel_target', taskId: id, requestId: randomUUID(),
      identity, reason: 'caller_requested', boundAt: new Date().toISOString(),
    });
  }
  return { id, identity };
}

describe.concurrent('Phase 2302 Step D restart cancellation', () => {
  it('uses the single-source production default cancellation backoff base', () => {
    expect(CANCELLATION_BACKOFF_BASE_MS).toBe(1_000);
    expect(nextBackoffMs(0)).toBe(1_000);
    expect(nextBackoffMs(1)).toBe(2_000);
  });

  it('P12: restart binds the linked attempt once, requests the same UUID, and only settles on the real outcome', async () => {
    await withSetup('p12', async f => {
    const seedOwner = f.makeOwner(portFor({ identity: identityFor('pending'), stopCalls: [], queryCalls: [] }).execution);
    await seedOwner.initialize();
    const { id, identity } = await seed(seedOwner, f.fs);
    await seedOwner.requestShutdown().completion;

    const state: PortState = { identity, stopCalls: [], queryCalls: [] };
    const port = portFor(state);
    const restarted = f.makeOwner(port.execution);
    await restarted.initialize();
    await waitForCancel(() => expect(port.requestStop).toHaveBeenCalledTimes(1));
    const target = await readCancelTarget(f.fs, id);
    expect(target.kind).toBe('ok');
    if (target.kind !== 'ok') throw new Error('target not bound');
    expect(target.target.identity).toEqual(identity);
    expect(state.stopCalls[0]).toMatchObject({ identity, requestId: target.target.requestId });
    expect(port.start).not.toHaveBeenCalled();
    expect(port.resume).not.toHaveBeenCalled();
    expect(await f.fs.exists(`tasks/queues/running/${id}.json`)).toBe(true);
    expect(await readTaskCompletionRecord(f.fs, id)).toBeUndefined();

    state.outcome = {
      identity, kind: 'interrupted', content: 'original-owner-result',
      cause: { name: 'ExternalAbortError' }, recovery: 'none',
    };
    await waitForCancel(async () => expect(await readTaskCompletionRecord(f.fs, id)).toBeDefined());
    const record = await readTaskCompletionRecord(f.fs, id);
    expect(record).toMatchObject({
      terminal: 'failed', disposition: 'cancelled', result: { content: 'original-owner-result', is_error: true },
    });
    expect(state.stopCalls.every(call => call.requestId === target.target.requestId)).toBe(true);
    expect(port.start).not.toHaveBeenCalled();
    expect(port.resume).not.toHaveBeenCalled();
    expect(await f.fs.exists(`tasks/queues/results/${id}/execution/attempts/2/claim.json`)).toBe(false);
    const observation = await readLatestCancellationObservation(f.fs, id);
    expect(observation.kind).toBe('ok');
    if (observation.kind === 'ok') expect(observation.record.state).toBe('settled');
    });
  }, CANCEL_TEST_TIMEOUT_MS);

  it('P12: a persisted target survives restart and keeps its request UUID and attempt', async () => {
    await withSetup('p12-target', async f => {
    const seedOwner = f.makeOwner(portFor({ identity: identityFor('x'), stopCalls: [], queryCalls: [] }).execution);
    await seedOwner.initialize();
    const { id, identity } = await seed(seedOwner, f.fs, { target: true });
    await seedOwner.requestShutdown().completion;
    const before = await readCancelTarget(f.fs, id);
    if (before.kind !== 'ok') throw new Error('target missing');
    const state: PortState = {
      identity, stopCalls: [], queryCalls: [],
      outcome: { identity, kind: 'completed', content: 'natural after target', recovery: 'none' },
    };
    const port = portFor(state);
    const restarted = f.makeOwner(port.execution);
    await restarted.initialize();
    await waitForCancel(() => expect(port.requestStop).toHaveBeenCalled());
    expect(state.stopCalls[0]?.requestId).toBe(before.target.requestId);
    await waitForCancel(async () => expect(await readTaskCompletionRecord(f.fs, id)).toBeDefined());
    const record = await readTaskCompletionRecord(f.fs, id);
    expect(record).toMatchObject({ terminal: 'done', disposition: 'returned', result: { content: 'natural after target' } });
    expect(port.start).not.toHaveBeenCalled();
    });
  }, CANCEL_TEST_SHORT_TIMEOUT_MS);

  it('P13/P14: an existing terminal authority wins and no stop is requested', async () => {
    await withSetup('p14', async f => {
    const state: PortState = { identity: identityFor('x'), stopCalls: [], queryCalls: [] };
    const seedOwner = f.makeOwner(portFor(state).execution);
    await seedOwner.initialize();
    const { id, identity } = await seed(seedOwner, f.fs, { cancel: false });
    state.identity = identity;
    const seededPort = portFor(state);
    // Commit a natural terminal result through the production completion owner.
    const committed = f.makeOwner(seededPort.execution);
    await committed.initialize();
    const task = JSON.parse(await f.fs.read(`tasks/queues/running/${id}.json`)) as SubAgentTask;
    const receipt = await (committed as unknown as {
      completionOwner: { completeLocked: (t: SubAgentTask, r: { content: string; isError: boolean }, o: unknown) => Promise<{ kind: string }> };
    }).completionOwner.completeLocked(task, { content: 'terminal-before-cancel', isError: false },
      { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    expect(receipt.kind).toBe('committed');
    await persistCancelIntent(f.fs, id, 'running');
    await seedOwner.requestShutdown().completion;
    await committed.requestShutdown().completion;

    const after: PortState = { identity, stopCalls: [], queryCalls: [] };
    const port = portFor(after);
    const restarted = f.makeOwner(port.execution);
    await restarted.initialize();
    await restarted.startDispatch();
    // Draining held work proves any scheduled cancellation scan actually ran.
    await restarted.requestShutdown().completion;
    expect(port.requestStop).not.toHaveBeenCalled();
    expect(await readTaskCompletionRecord(f.fs, id)).toMatchObject({
      terminal: 'done', disposition: 'returned', result: { content: 'terminal-before-cancel' },
    });
    });
  }, CANCEL_TEST_SHORT_TIMEOUT_MS);

  it('P15: an interrupted outcome is cancelled with the original body and post-processed exactly once', async () => {
    await withSetup('p15', async f => {
    let processorCalls = 0;
    const state: PortState = { identity: identityFor('x'), stopCalls: [], queryCalls: [] };
    const seedOwner = f.makeOwner(portFor(state).execution);
    seedOwner.addPostProcessor('cancel-fixture', async input => {
      processorCalls += 1;
      return { content: `${input.content}|processed`, isError: input.sourceIsError, metadata: { processed: 1 } };
    });
    await seedOwner.initialize();
    const { id, identity } = await seed(seedOwner, f.fs, { taskOverrides: { postProcessor: 'cancel-fixture' } });
    state.identity = identity;
    await seedOwner.requestShutdown().completion;

    const after: PortState = {
      identity, stopCalls: [], queryCalls: [],
      outcome: {
        identity, kind: 'interrupted', content: 'original body',
        cause: { name: 'ExternalAbortError', code: 'caller_requested' }, recovery: 'none',
      },
    };
    const port = portFor(after);
    const restarted = f.makeOwner(port.execution);
    restarted.addPostProcessor('cancel-fixture', async input => {
      processorCalls += 1;
      return { content: `${input.content}|processed`, isError: input.sourceIsError, metadata: { processed: 1 } };
    });
    await restarted.initialize();
    await waitForCancel(async () => expect(await readTaskCompletionRecord(f.fs, id)).toBeDefined());
    const record = await readTaskCompletionRecord(f.fs, id);
    expect(record).toMatchObject({
      terminal: 'failed', disposition: 'cancelled',
      result: { content: 'original body|processed', is_error: true, metadata: { processed: 1 } },
    });
    expect(processorCalls).toBe(1);
    await restarted.cancelDetailed(id).catch(() => undefined);
    expect(processorCalls).toBe(1);
    expect(await readTaskCompletionRecord(f.fs, id)).toEqual(record);
    });
  }, CANCEL_TEST_TIMEOUT_MS);

  it('R3-02: a settled outcome with a mismatched attempt identity is never consumed', async () => {
    await withSetup('r3-02', async f => {
    const state: PortState = { identity: identityFor('r3-02'), stopCalls: [], queryCalls: [] };
    const seedOwner = f.makeOwner(portFor(state).execution);
    await seedOwner.initialize();
    const { id, identity } = await seed(seedOwner, f.fs, {});
    state.identity = identity;
    await seedOwner.requestShutdown().completion;

    const wrong = { ...identity, attemptId: `${identity.attemptId}-wrong` };
    const after: PortState = {
      identity, stopCalls: [], queryCalls: [],
      outcome: { identity: wrong, kind: 'interrupted', content: 'must not be consumed', recovery: 'none' },
    };
    const restarted = f.makeOwner(portFor(after).execution);
    await restarted.initialize();
    await waitForCancel(async () => {
      const observation = await readLatestCancellationObservation(f.fs, id);
      expect(observation).toMatchObject({ kind: 'ok', record: { state: 'conflict' } });
    });
    expect(await readTaskCompletionRecord(f.fs, id)).toBeUndefined();
    expect(after.stopCalls).toHaveLength(1);
    await restarted.requestShutdown().completion;
    });
  }, CANCEL_TEST_TIMEOUT_MS);

  it('P16/P17: missing or corrupt link stays unconfirmed without a fabricated cancellation', async () => {
    await withSetup('p17', async f => {
    const state: PortState = { identity: identityFor('missing'), stopCalls: [], queryCalls: [] };
    const seedOwner = f.makeOwner(portFor(state).execution);
    await seedOwner.initialize();
    const missing = await seed(seedOwner, f.fs, { link: 'absent' });
    await seedOwner.requestShutdown().completion;
    await withSetup('p17-corrupt', async f2 => {
      const corruptOwner = f2.makeOwner(portFor({ identity: identityFor('corrupt'), stopCalls: [], queryCalls: [] }).execution);
      await corruptOwner.initialize();
      const corrupt = await seed(corruptOwner, f2.fs, { link: 'corrupt' });
      await corruptOwner.requestShutdown().completion;

      const port = portFor({ identity: missing.identity, stopCalls: [], queryCalls: [] });
      (port.open as unknown as { mockImplementation: (fn: () => Promise<unknown>) => void }).mockImplementation(async () => ({
        kind: 'not_found', runId: missing.id, resultDir: `tasks/queues/results/${missing.id}`,
      }));
      const restarted = f.makeOwner(port.execution);
      await restarted.initialize();
      await waitForCancel(async () => {
        const observation = await readLatestCancellationObservation(f.fs, missing.id);
        expect(observation.kind).toBe('ok');
      });
      const observation = await readLatestCancellationObservation(f.fs, missing.id);
      expect(observation.kind === 'ok' ? observation.record.state : '').toBe('unconfirmed');
      expect(await readTaskCompletionRecord(f.fs, missing.id)).toBeUndefined();
      expect(await f.fs.exists(`tasks/queues/running/${missing.id}.json`)).toBe(true);
      expect(port.start).not.toHaveBeenCalled();
      expect(port.resume).not.toHaveBeenCalled();

      const corruptRestarted = f2.makeOwner(portFor({ identity: corrupt.identity, stopCalls: [], queryCalls: [] }).execution);
      await corruptRestarted.initialize();
      await waitForCancel(async () => {
        const observed = await readLatestCancellationObservation(f2.fs, corrupt.id);
        expect(observed.kind).toBe('ok');
      });
      const corruptObservation = await readLatestCancellationObservation(f2.fs, corrupt.id);
      expect(corruptObservation.kind === 'ok' ? corruptObservation.record.state : '').toBe('unconfirmed');
      expect(await readTaskCompletionRecord(f2.fs, corrupt.id)).toBeUndefined();
    });
    });
  }, CANCEL_TEST_TIMEOUT_MS);

  it('P16: rechecks advance on the timer, repeated wake is coalesced, and a bad task does not block a good one', async () => {
    await withSetup('p16', async f => {
    const state: PortState = { identity: identityFor('x'), stopCalls: [], queryCalls: [] };
    const seedOwner = f.makeOwner(portFor(state).execution);
    await seedOwner.initialize();
    const { id, identity } = await seed(seedOwner, f.fs);
    state.identity = identity;
    const badId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    await f.fs.writeAtomic(`tasks/queues/running/${badId}.json`, JSON.stringify({
      kind: 'tool', id: badId, shortId: badId.slice(0, 8), toolName: 'exec', args: {},
      parentClawDir: '/tmp/claw', parentClawId: 'motion', createdAt: '2026-12-02T00:00:00.000Z',
      isIdempotent: false, maxRetries: 0, retryCount: 0, completionProtocol: 2, deliveryMode: 'inbox',
    }));
    await persistCancelIntent(f.fs, badId, 'running');
    await seedOwner.requestShutdown().completion;

    const times: number[] = [];
    const after: PortState = { identity, stopCalls: [], queryCalls: [] };
    const port = portFor(after);
    (port.requestStop as unknown as { mockImplementation: (fn: (request: { requestId: string; identity: TaskExecutionIdentity; reason: unknown }) => Promise<TaskStopObservation>) => void })
      .mockImplementation(async request => {
        times.push(Date.now());
        after.stopCalls.push(request);
        if (times.length >= 2) {
          after.outcome = { identity, kind: 'completed', content: 'timer advanced once', recovery: 'none' };
        }
        if (after.outcome) {
          return {
            kind: 'settled', identity, requestId: request.requestId,
            outcome: after.outcome, durability: { path: 'test', persisted: true, durable: true },
          };
        }
        return { kind: 'requested', identity, requestId: request.requestId };
      });
    const restarted = f.makeOwner(port.execution);
    await restarted.initialize();
    // Repeated external wakes must not bypass the injected persisted recheck cadence.
    await Promise.all([restarted.cancelDetailed(id), restarted.cancelDetailed(id), restarted.cancelDetailed(id)]);
    await waitForCancel(async () => expect(await readTaskCompletionRecord(f.fs, id)).toBeDefined());
    expect(await readTaskCompletionRecord(f.fs, id)).toMatchObject({ result: { content: 'timer advanced once' } });
    expect(times.length).toBeGreaterThanOrEqual(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(TEST_CANCELLATION_BACKOFF_MIN_INTERVAL_MS);
    expect(await f.fs.exists(`tasks/queues/running/${badId}.json`)).toBe(true);
    expect(await readTaskCompletionRecord(f.fs, badId)).toBeUndefined();
    expect(port.start).not.toHaveBeenCalled();
    expect(port.resume).not.toHaveBeenCalled();
    });
  }, CANCEL_TEST_TIMEOUT_MS);

  it('P17: a waiting task with an existing attempt uses the real outcome, never cancelledWhileWaiting', async () => {
    await withSetup('p17-wait', async f => {
    const state: PortState = { identity: identityFor('x'), stopCalls: [], queryCalls: [] };
    const seedOwner = f.makeOwner(portFor(state).execution);
    await seedOwner.initialize();
    const { id, identity } = await seed(seedOwner, f.fs, { wait: true });
    state.identity = identity;
    await seedOwner.requestShutdown().completion;

    const after: PortState = {
      identity, stopCalls: [], queryCalls: [],
      outcome: { identity, kind: 'failed', content: 'real failed outcome', recovery: 'shared_dependency' },
    };
    const port = portFor(after);
    const restarted = f.makeOwner(port.execution);
    await restarted.initialize();
    await waitForCancel(async () => expect(await readTaskCompletionRecord(f.fs, id)).toBeDefined());
    const record = await readTaskCompletionRecord(f.fs, id);
    expect(record?.result.content).toBe('real failed outcome');
    expect(record?.result.content).not.toContain('Task cancelled while waiting');
    });
  }, CANCEL_TEST_TIMEOUT_MS);
});
