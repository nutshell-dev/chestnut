import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { createMockWatcherFactory } from '../../helpers/task-system.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { persistCancelIntent } from '../../../src/core/async-task-system/cancel-intent.js';
import { persistCancelTarget } from '../../../src/core/async-task-system/cancel-target.js';
import { makeFullTaskId, type FullTaskId, type TaskExecutionIdentity, type TaskExecutionPort, type TaskStopObservation } from '../../../src/core/async-task-system/types.js';

const TASK_ID = '901ac804-e29b-41d4-a716-446655440004';
const TASK_TIMEOUT_MS = 60_000; // Fixture task budget; deadline recovery assertions are call-count based.
const R1_WAIT_BUDGET_MS = 6_000; // Covers the driver's 1s retry cadence plus fs flush.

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

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await cleanupTempDir(roots.pop()!);
});

async function fixture(tag: string) {
  const root = await createTrackedTempDir(`cancellation-deadline-${tag}-`);
  roots.push(root);
  const fs = new NodeFileSystem({ baseDir: root });
  const audit = makeMockAudit();
  const index = new InMemoryShortIdIndex();
  const makeOwner = (port: TaskExecutionPort) => new AsyncTaskSystem(root, fs, {
    auditWriter: audit, shortIdIndex: index, registry: new ToolRegistryImpl(),
    fsFactory: () => fs, execution: port, createWatcher: createMockWatcherFactory(fs).factory,
    writeInboxAsync: vi.fn(async () => undefined),
  });
  return { root, fs, audit, makeOwner };
}

async function seedTask(owner: AsyncTaskSystem, fs: NodeFileSystem, identity: TaskExecutionIdentity) {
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

async function tick(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

describe('Phase 2302 Step R1 cancellation deadline recovery', () => {
  it('R1-01/R1-02: wake before the saved deadline does not call the owner; expiry calls exactly once', async () => {
    const f = await fixture('r1-01');
    const identity: TaskExecutionIdentity = { runId: TASK_ID, resultDir: `tasks/queues/results/${TASK_ID}`, attemptId: 'attempt-r1' };
    const state: PortState = { identity, stopCalls: [], queryCalls: [] };
    const port = portFor(state);
    const owner = f.makeOwner(port);
    await owner.initialize();
    const id = await seedTask(owner, f.fs, identity);
    await owner.cancelDetailed(id);
    await vi.waitFor(() => expect(state.stopCalls).toHaveLength(1), { timeout: R1_WAIT_BUDGET_MS });
    await owner.cancelDetailed(id);
    await owner.cancelDetailed(id);
    await tick();
    expect(state.stopCalls).toHaveLength(1);
    await vi.waitFor(() => expect(state.stopCalls).toHaveLength(2), { timeout: R1_WAIT_BUDGET_MS });
    await owner.requestShutdown().completion;
  });

  it('R1-03: a fresh ATS restores the saved nextAt and retry ordinal from disk', async () => {
    const f = await fixture('r1-03');
    const identity: TaskExecutionIdentity = { runId: TASK_ID, resultDir: `tasks/queues/results/${TASK_ID}`, attemptId: 'attempt-r1' };
    const state: PortState = { identity, stopCalls: [], queryCalls: [] };
    const first = f.makeOwner(portFor(state));
    await first.initialize();
    const id = await seedTask(first, f.fs, identity);
    await first.cancelDetailed(id);
    await vi.waitFor(() => expect(state.stopCalls).toHaveLength(1), { timeout: R1_WAIT_BUDGET_MS });
    await first.requestShutdown().completion;

    const restarted = f.makeOwner(portFor(state));
    await restarted.initialize();
    await tick();
    expect(state.stopCalls).toHaveLength(1);
    await vi.waitFor(() => expect(state.stopCalls).toHaveLength(2), { timeout: R1_WAIT_BUDGET_MS });
    await restarted.requestShutdown().completion;
  });

  it('R1-09: a legacy v1 observation nextAt is still honored without rewriting the file', async () => {
    const f = await fixture('r1-09');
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
      observedAtMs: Date.now() - 1_000, nextAtMs: Date.now() + 500,
    }, null, 2);
    await f.fs.writeAtomic(legacyPath, legacy);
    const before = await f.fs.read(legacyPath);
    await owner.requestShutdown().completion;

    const restarted = f.makeOwner(portFor(state));
    await restarted.initialize();
    await tick();
    expect(state.stopCalls).toHaveLength(0);
    await vi.waitFor(() => expect(state.stopCalls).toHaveLength(1), { timeout: R1_WAIT_BUDGET_MS });
    expect(await f.fs.read(legacyPath)).toBe(before);
    await restarted.requestShutdown().completion;
  });
});
