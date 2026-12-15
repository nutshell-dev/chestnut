import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import {
  RESULT_ENVELOPE_FILE,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import {
  makeFullTaskId,
  makeShortTaskId,
  type DeliverySink,
  type SubAgentTask,
  type TaskExecutionIdentity,
  type TaskExecutionPort,
  type TaskExecutionRef,
  type TaskExecutionView,
  type TaskSourceOutcome,
} from '../../../src/core/async-task-system/types.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { WatcherFactory } from '../../../src/foundation/file-watcher/index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { createMockWatcherFactory } from '../../helpers/task-system.js';
import { makeAudit } from '../../helpers/audit.js';
import { waitFor } from '../../helpers/wait-for.js';
import { createTempDir } from '../../utils/temp.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Fixture business timeout; shutdown tests never wait for this budget. */
const TASK_WORK_BUDGET_MS = 30_000;

function makeTask(): SubAgentTask {
  const rawId = randomUUID();
  return {
    kind: 'subagent',
    id: makeFullTaskId(rawId),
    shortId: makeShortTaskId(rawId.slice(0, 8)),
    intent: 'shutdown lifecycle interleaving',
    timeoutMs: TASK_WORK_BUDGET_MS,
    maxSteps: 2,
    parentClawId: 'parent',
    createdAt: new Date().toISOString(),
    executionInput: { schema_version: 1, input: { kind: 'test-input' } },
  };
}

function sourceOutcome(identity: TaskExecutionIdentity): TaskSourceOutcome {
  return { identity, kind: 'completed', content: 'ok', recovery: 'none' };
}

function makeRef(identity: TaskExecutionIdentity, completion: Promise<TaskSourceOutcome>) {
  let view: TaskExecutionView = { identity, sequence: 0, state: 'running' };
  const listeners = new Set<(view: TaskExecutionView) => void>();
  void completion.then(
    outcome => {
      view = { identity, sequence: 1, state: 'settled', outcome };
      for (const listener of listeners) listener(view);
    },
    () => {
      view = { identity, sequence: 1, state: 'recovery_required' };
      for (const listener of listeners) listener(view);
    },
  );
  const ref: TaskExecutionRef = {
    identity,
    completion,
    read: async () => view,
    observe: listener => {
      listeners.add(listener);
      listener(view);
      return () => { listeners.delete(listener); };
    },
    requestStop: vi.fn(async () => ({
      accepted: true,
      state: 'stopping' as const,
      persisted: true,
      durable: true,
    })),
  };
  return ref;
}

const roots: string[] = [];
const systems: AsyncTaskSystem[] = [];

afterEach(async () => {
  // Bounded teardown only observes; each scenario explicitly releases its gates
  // and awaits the real completion before checking final facts.
  await Promise.all(systems.splice(0).map(system => system.shutdown(1)));
  while (roots.length > 0) {
    const { rmSync } = await import('node:fs');
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

interface SystemOptions {
  readonly execution: TaskExecutionPort;
  readonly deliverySink?: DeliverySink;
  readonly createWatcher?: WatcherFactory;
  readonly prepareLegacyInput?: (declaration: {
    readonly prompt: string;
    readonly budget: { readonly timeoutMs: number };
  }) => unknown | Promise<unknown>;
  readonly fs?: FileSystem;
  readonly createFs?: (root: string) => FileSystem;
  readonly writeInboxAsync?: import('../../../src/core/async-task-system/result-delivery-types.js').WriteInboxAsync;
}

async function makeSystem(options: SystemOptions) {
  const root = await createTempDir('ats-shutdown-lifecycle-');
  roots.push(root);
  const fs = options.fs ?? options.createFs?.(root) ?? new NoFsyncFileSystem({ baseDir: root });
  const audit = makeAudit();
  const system = new AsyncTaskSystem(root, fs, {
    auditWriter: audit.audit,
    shortIdIndex: new InMemoryShortIdIndex(),
    registry: new ToolRegistryImpl(),
    fsFactory: () => fs,
    execution: options.execution,
    deliverySink: options.deliverySink ?? { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) },
    createWatcher: options.createWatcher ?? createMockWatcherFactory(fs).factory,
    ...(options.prepareLegacyInput ? { prepareLegacyInput: options.prepareLegacyInput } : {}),
    writeInboxAsync: options.writeInboxAsync,
  });
  systems.push(system);
  return { root, fs, system, events: audit.events };
}

async function scheduleRealTask(system: AsyncTaskSystem, task: SubAgentTask): Promise<void> {
  const { id, shortId: _shortId, createdAt, ...payload } = task;
  await system.schedulePrepared('subagent', { id, createdAt, payload });
}

async function startRealTask(
  system: AsyncTaskSystem,
  task: SubAgentTask,
  start: ReturnType<typeof vi.fn>,
): Promise<void> {
  await system.initialize();
  await scheduleRealTask(system, task);
  await system.startDispatch();
  await waitFor(() => start.mock.calls.length === 1);
}

describe('Phase 2257 Step B: ATS shutdown work ownership', () => {
  it('B1: blocked watcher.close joins the same handle after immediate execution stop requests', async () => {
    const task = makeTask();
    const completion = deferred<TaskSourceOutcome>();
    const identity: TaskExecutionIdentity = {
      runId: task.id,
      attemptId: 'attempt-b1',
      resultDir: `tasks/queues/results/${task.id}`,
    };
    const ref = makeRef(identity, completion.promise);
    const start = vi.fn(async () => ref);
    const closeGate = deferred();
    const close = vi.fn(() => closeGate.promise);
    let active = true;
    const createWatcher: WatcherFactory = watchPath => ({
      close,
      isActive: () => active,
      getPath: () => watchPath,
    });
    const { system } = await makeSystem({ execution: { start, open: vi.fn(), resume: vi.fn(), inspectRecoveryReadiness: vi.fn() }, createWatcher });
    await startRealTask(system, task, start);

    const handle = system.requestShutdown();
    expect(system.requestShutdown()).toBe(handle);
    expect(close).toHaveBeenCalledTimes(1);
    expect(ref.requestStop).toHaveBeenCalledTimes(1);
    let completed = false;
    void handle.completion.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(handle.snapshot()).toMatchObject({ work: 'active' });

    active = false;
    closeGate.resolve();
    completion.resolve(sourceOutcome(identity));
    expect(await handle.completion).toMatchObject({ work: 'quiesced', pending: [] });
  });

  it('B2: prepared scheduling cannot bypass shutdown admission, and new admission has zero writes', async () => {
    let prepareCalls = 0;
    let executorStarts = 0;
    const execution: TaskExecutionPort = {
      start: vi.fn(async () => { executorStarts += 1; throw new Error('must not start'); }),
      open: vi.fn(),
      resume: vi.fn(), inspectRecoveryReadiness: vi.fn(),
    };
    const { system, fs } = await makeSystem({
      execution,
      prepareLegacyInput: async () => {
        prepareCalls += 1;
        throw new Error('new prepared scheduling must not invoke legacy preparation');
      },
    });
    await system.initialize();
    const task = makeTask();
    const { id: _id, shortId: _shortId, createdAt: _createdAt, ...payload } = task;
    const handle = system.requestShutdown();

    await expect(system.schedule('subagent', payload)).rejects.toThrow(/stopping/);
    await expect(system.schedule('subagent', payload)).rejects.toThrow(/stopping/);
    expect(prepareCalls).toBe(0);
    expect(executorStarts).toBe(0);
    expect(await fs.list('tasks/queues/pending', { includeDirs: false })).toEqual([]);
    expect(await handle.completion).toMatchObject({ work: 'quiesced', pending: [] });
  });


  it('B3: shutdown after the queue move keeps the running artifact and records execution-not-started recovery', async () => {
    const task = makeTask();
    const moveStarted = deferred();
    const releaseMove = deferred();
    const pendingPath = `${TASKS_QUEUES_PENDING_DIR}/${task.id}.json`;
    const runningPath = `${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`;
    class MoveGateFs extends NoFsyncFileSystem {
      override async move(from: string, to: string): Promise<void> {
        if (from === pendingPath && to === runningPath) {
          moveStarted.resolve();
          await releaseMove.promise;
        }
        return super.move(from, to);
      }
    }

    const start = vi.fn(async () => { throw new Error('executor must not start'); });
    const { system, fs, events } = await makeSystem({
      createFs: root => new MoveGateFs({ baseDir: root }),
      execution: { start, open: vi.fn(), resume: vi.fn(), inspectRecoveryReadiness: vi.fn() },
    });
    await system.initialize();
    await scheduleRealTask(system, task);

    const starting = system.startDispatch();
    await moveStarted.promise;
    const handle = system.requestShutdown();
    releaseMove.resolve();
    await starting;

    const observation = await handle.completion;
    expect(start).toHaveBeenCalledTimes(0);
    expect(await fs.exists(pendingPath)).toBe(false);
    expect(await fs.exists(runningPath)).toBe(true);
    expect(JSON.parse(await fs.read(runningPath))).toMatchObject(task);
    expect(JSON.parse(await fs.read(runningPath))).toMatchObject({
      completionProtocol: 2,
      deliveryMode: 'inbox',
    });
    expect(observation).toMatchObject({
      work: 'quiesced',
      pending: [],
      recoveryRefs: [task.id],
    });
    expect(events.some(event =>
      event[0] === TASK_AUDIT_EVENTS.SHUTDOWN_PENDING
      && event.includes(`recovery_ref=${task.id}`)
      && event.includes('reason=executor_not_started_shutdown_recovery_required')
    )).toBe(true);
  });

  it('B4: result persistence does not complete shutdown while finally is pending; failure stays a retry reference', async () => {
    const task = makeTask();
    const completion = deferred<TaskSourceOutcome>();
    const identity: TaskExecutionIdentity = {
      runId: task.id,
      attemptId: 'attempt-b4',
      resultDir: `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`,
    };
    const ref = makeRef(identity, completion.promise);
    const start = vi.fn(async () => ref);
    const finallyStarted = deferred();
    const releaseFinally = deferred();
    const finallyError = new Error('injected terminal persistence failure');
    const runningPath = `${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`;
    class FinallyGateFs extends NoFsyncFileSystem {
      override async writeAtomic(path: string, content: string) {
        const terminalWrite = path.endsWith(`/${RESULT_ENVELOPE_FILE}`);
        if (terminalWrite) {
          finallyStarted.resolve();
          await releaseFinally.promise;
          throw finallyError;
        }
        return super.writeAtomic(path, content);
      }
    }

    const { system, fs } = await makeSystem({
      createFs: root => new FinallyGateFs({ baseDir: root }),
      execution: { start, open: vi.fn(), resume: vi.fn(), inspectRecoveryReadiness: vi.fn() },
    });
    await startRealTask(system, task, start);
    completion.resolve(sourceOutcome(identity));
    await finallyStarted.promise;

    const handle = system.requestShutdown();
    let completed = false;
    void handle.completion.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(handle.snapshot()).toMatchObject({ work: 'active' });
    expect(handle.snapshot().pending).toContain(task.id);
    const envelopePath = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}/${RESULT_ENVELOPE_FILE}`;
    // The v2 record write is the gated persistence step; it is not visible
    // until the gate releases, and shutdown must not claim quiescence yet.
    expect(await fs.exists(envelopePath)).toBe(false);

    releaseFinally.resolve();
    const observation = await handle.completion;
    expect(observation.work).toBe('unknown');
    expect(observation.pending).toContain(`completion:${task.id}`);
    expect(observation.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'completion_shutdown_flush' }),
    ]));
    // The original result exists only in owner memory while persistence fails.
    expect(await fs.exists(runningPath)).toBe(true);
    expect(await fs.exists(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
    expect(await fs.exists(envelopePath)).toBe(false);
  });

  it('B5: a late execution failure after observation timeout remains observable without an unhandled rejection', async () => {
    const task = makeTask();
    const completion = deferred<TaskSourceOutcome>();
    const identity: TaskExecutionIdentity = {
      runId: task.id,
      attemptId: 'attempt-b5',
      resultDir: `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`,
    };
    const ref = makeRef(identity, completion.promise);
    const start = vi.fn(async () => ref);
    const { system } = await makeSystem({
      execution: { start, open: vi.fn(), resume: vi.fn(), inspectRecoveryReadiness: vi.fn() },
    });
    await startRealTask(system, task, start);

    const handle = system.requestShutdown();
    const first = await system.shutdown(1);
    expect(first).toMatchObject({
      kind: 'timed_out',
      pending: [task.id],
      terminal: [],
      failures: [],
    });
    expect(handle.snapshot()).toMatchObject({ work: 'active', failures: [] });
    expect(handle.snapshot().pending).toContain(task.id);

    // A bounded observer neither completes the operation nor clears its work table.
    const second = await system.shutdown(1);
    expect(second).toMatchObject({ kind: 'timed_out', pending: [task.id], terminal: [] });
    expect(handle.snapshot().pending).toContain(task.id);
    expect(ref.requestStop).toHaveBeenCalledTimes(1);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const lateError = new Error('late execution failure after timeout');
      completion.reject(lateError);
      const observation = await handle.completion;
      await new Promise<void>(resolve => { setImmediate(resolve); });

      expect(unhandled).toEqual([]);
      expect(observation).toMatchObject({ work: 'quiesced', pending: [] });
      expect(observation.failures).toEqual([
        expect.objectContaining({
          stage: 'execution',
          workRef: task.id,
          error: expect.stringContaining(lateError.message),
        }),
      ]);
      expect(handle.snapshot().failures).toEqual(observation.failures);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});


describe('Phase 2296 Step E: delivery driver shutdown wiring', () => {
  it('closes delivery admission and reports actual pending IO', async () => {
    const { publishDeliveryPacket } = await import('../../../src/core/async-task-system/delivery-packet-store.js');
    const { buildDeliveryInboxMessage } = await import('../../../src/core/async-task-system/delivery-message.js');
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn(() => blocked);
    const { fs, system } = await makeSystem({
      execution: { start: vi.fn(), open: vi.fn(), resume: vi.fn(), inspectRecoveryReadiness: vi.fn() } as unknown as TaskExecutionPort,
      writeInboxAsync: send,
    });
    const packetId = '550e8401-e29b-41d4-a716-446655440999';
    const at = new Date().toISOString();
    await publishDeliveryPacket(fs, { version: 1, packetId, createdAt: at,
      members: [{ taskId: packetId as never, resultSha256: 'fixture-hash' }],
      message: buildDeliveryInboxMessage({ packetId, parentClawId: 'motion', priority: 'normal', createdAt: at, content: '{}' }) });
    await system.initialize();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const handle = system.requestShutdown();
    try {
      expect((await system.shutdown(20)).kind).toBe('timed_out');
      expect(handle.snapshot().pending).toContain(`delivery:${packetId}`);
    } finally { release(); }
    expect((await handle.completion).work).toBe('quiesced');
  });
});
