import { makeTestAgentAccess, makeTestConfirmedAudit, makeTestPermissionChecker } from '../helpers/agent-access.js';
/**
 * Phase 2257 Step L: S01-S10 cumulative acceptance through real public owners.
 * Only supplier/FS/Transport/execution boundaries are gated; no private work map
 * is populated or inspected by these tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { createDisassemblySession } from '../../src/assembly/disassemble.js';
import { createContractSystemCacheLifecycle } from '../../src/assembly/contract-system-cache-lifecycle.js';
import type { ContractBridgeCloseable } from '../../src/assembly/contract-bridge-dispose.js';
import { ASSEMBLY_AUDIT_EVENTS } from '../../src/assembly/audit-events.js';
import { Runtime, type RuntimeDependencies } from '../../src/core/runtime/index.js';
import { AsyncTaskSystem } from '../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../src/core/async-task-system/short-id-index.js';
import {
  makeFullTaskId,
  makeShortTaskId,
  type SubAgentTask,
  type TaskExecutionIdentity,
  type TaskExecutionPort,
  type TaskExecutionRef,
  type TaskExecutionView,
  type TaskSourceOutcome,
} from '../../src/core/async-task-system/index.js';
import { ContractSystem } from '../../src/core/contract/manager.js';
import { CONTRACT_AUDIT_EVENTS } from '../../src/core/contract/audit-events.js';
import type { VerifierExecutionRef } from '../../src/core/contract/types.js';
import type { SubagentFinalOutcome } from '../../src/core/subagent/index.js';
import { createGateway, type GatewayInput } from '../../src/core/gateway/index.js';
import { CronRunner, type CronJob } from '../../src/foundation/cron/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createWatcher as createFileWatcher, type WatcherFactory } from '../../src/foundation/file-watcher/index.js';
import type { StreamReader } from '../../src/foundation/stream/index.js';
import type { Connection, Transport } from '../../src/foundation/transport/index.js';
import type { TransportErrorEvent } from '../../src/foundation/transport/types.js';
import { ToolRegistryImpl } from '../../src/foundation/tools/registry.js';
import { makeRuntimeDeps } from '../helpers/runtime-deps.js';
import { createMockLLMConfig } from '../core/_runtime-test-helpers.js';
import { makeAudit } from '../helpers/audit.js';
import { makeContractYaml } from '../helpers/contract-yaml.js';
import { makeExecContext } from '../helpers/exec-context.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../helpers/test-timeouts.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

/** Immediate bounded observation only; tests separately await the unbounded owner completion. */
const BOUNDED_OBSERVATION_MS = 1;
/** Fixture execution budget only; no shutdown path waits for this business timeout. */
const TASK_WORK_BUDGET_MS = 30_000;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function taskFixture(): SubAgentTask {
  const id = randomUUID();
  return {
    kind: 'subagent',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    intent: 'Phase 2257 S01-S10 admitted execution',
    timeoutMs: TASK_WORK_BUDGET_MS,
    maxSteps: 1,
    parentClawId: 'parent',
    createdAt: new Date().toISOString(),
    executionInput: { schema_version: 1, input: { kind: 'shutdown-acceptance' } },
  };
}

function taskOutcome(identity: TaskExecutionIdentity): TaskSourceOutcome {
  return { identity, kind: 'completed', content: 'accepted work completed', recovery: 'none' };
}

function controlledExecution() {
  const completion = deferred<TaskSourceOutcome>();
  const started = deferred<void>();
  let identity: TaskExecutionIdentity = {
    runId: 'not-started', attemptId: 'not-started', resultDir: 'tasks/queues/results/not-started',
  };
  let view: TaskExecutionView = { identity, sequence: 0, state: 'running' };
  const listeners = new Set<(next: TaskExecutionView) => void>();
  void completion.promise.then(outcome => {
    view = { identity, sequence: 1, state: 'settled', outcome };
    for (const listener of listeners) listener(view);
  }, () => {
    view = { identity, sequence: 1, state: 'recovery_required' };
    for (const listener of listeners) listener(view);
  });
  const ref: TaskExecutionRef = {
    identity,
    completion: completion.promise,
    read: async () => view,
    observe: listener => {
      listeners.add(listener);
      listener(view);
      return () => { listeners.delete(listener); };
    },
    requestStop: vi.fn(async () => ({
      accepted: true, state: 'stopping' as const, persisted: true, durable: true,
    })),
  };
  const start: TaskExecutionPort['start'] = vi.fn(async request => {
    identity = { runId: request.runId, attemptId: `${request.runId}-attempt`, resultDir: request.resultDir };
    view = { identity, sequence: 0, state: 'running' };
    Object.assign(ref, { identity });
    started.resolve();
    return ref;
  });
  const port: TaskExecutionPort = {
    start,
    open: vi.fn(async () => { throw new Error('unexpected execution open'); }),
    resume: vi.fn(async () => { throw new Error('unexpected execution resume'); }),
    inspectRecoveryReadiness: vi.fn(),
  };
  return {
    port,
    start,
    started: started.promise,
    ref,
    release: () => { completion.resolve(taskOutcome(identity)); },
  };
}

class ControlledReader implements StreamReader {
  readonly stopped = deferred<void>();
  readonly start = vi.fn();
  readonly stop = vi.fn(() => this.stopped.promise);
  readonly isActive = vi.fn(() => true);
}

class ControlledTransport implements Transport {
  readonly closed = deferred<void>();
  readonly close = vi.fn(() => this.closed.promise);
  readonly listen = vi.fn(async () => undefined);
  readonly send = vi.fn(() => true);
  readonly broadcast = vi.fn(() => ({ failed: [] }));
  readonly connections = new Map<string, Connection>();
  private readonly connectCallbacks: Array<(conn: Connection) => void> = [];
  private readonly disconnectCallbacks: Array<(conn: Connection, reason?: Error) => void> = [];
  private readonly messageCallbacks: Array<(conn: Connection, data: string) => void> = [];
  private readonly errorCallbacks: Array<(event: TransportErrorEvent) => void> = [];

  getConnections(): Connection[] { return [...this.connections.values()]; }
  onConnect(callback: (conn: Connection) => void): () => void {
    this.connectCallbacks.push(callback);
    return () => { this.connectCallbacks.splice(this.connectCallbacks.indexOf(callback), 1); };
  }
  onDisconnect(callback: (conn: Connection, reason?: Error) => void): () => void {
    this.disconnectCallbacks.push(callback);
    return () => { this.disconnectCallbacks.splice(this.disconnectCallbacks.indexOf(callback), 1); };
  }
  onMessage(callback: (conn: Connection, data: string) => void): () => void {
    this.messageCallbacks.push(callback);
    return () => { this.messageCallbacks.splice(this.messageCallbacks.indexOf(callback), 1); };
  }
  onTransportError(callback: (event: TransportErrorEvent) => void): () => void {
    this.errorCallbacks.push(callback);
    return () => { this.errorCallbacks.splice(this.errorCallbacks.indexOf(callback), 1); };
  }
  connect(conn: Connection): void {
    this.connections.set(conn.id, conn);
    for (const callback of [...this.connectCallbacks]) callback(conn);
  }
  message(conn: Connection, data: string): void {
    for (const callback of [...this.messageCallbacks]) callback(conn, data);
  }
}

async function controlledGateway(audit: GatewayInput['audit'], interrupt = vi.fn()) {
  const reader = new ControlledReader();
  const transport = new ControlledTransport();
  const input: GatewayInput = { streamFactory: () => reader, transport, interrupt, audit };
  const gateway = await createGateway(input);
  return {
    gateway,
    reader,
    transport,
    interrupt,
    release: () => { reader.stopped.resolve(); transport.closed.resolve(); },
  };
}

interface AssemblyFixtureOptions {
  readonly motion?: boolean;
  readonly cache?: boolean;
  readonly watcherCloseGate?: boolean;
  readonly activeVerifier?: boolean;
  readonly extraCronJobs?: readonly CronJob[];
}

const roots: string[] = [];
const fixtures: Array<{
  readonly releaseAdmittedWork: () => void;
  readonly cleanupGates: Array<() => void>;
  readonly session: ReturnType<typeof createDisassemblySession>;
}> = [];

afterEach(async () => {
  for (const fixture of fixtures) {
    fixture.releaseAdmittedWork();
    for (const release of fixture.cleanupGates) release();
  }
  await Promise.all(fixtures.splice(0).map(fixture => fixture.session.dispose('test_cleanup')));
  await Promise.all(roots.splice(0).map(cleanupTempDir));
  vi.restoreAllMocks();
});

async function createAssemblyFixture(options: AssemblyFixtureOptions = {}) {
  const root = await createTrackedTempDir('phase2257-assembly-shutdown-');
  roots.push(root);
  const clawDir = path.join(root, 'claws', options.motion ? 'motion' : 'ordinary-claw');
  const audit = makeAudit();
  const llmConfig = createMockLLMConfig();
  const deps = await makeRuntimeDeps({
    clawDir, clawId: options.motion ? 'motion' : 'ordinary-claw', llmConfig, auditOverride: audit.audit,
  });
  const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

  const verifierIdentity = {
    runId: 'phase2257-verifier', attemptId: 'phase2257-verifier-attempt', resultDir: 'tasks/sync/phase2257-verifier',
  };
  const verifierCompletion = deferred<SubagentFinalOutcome>();
  const verifierStarted = deferred<void>();
  const verifierRef: VerifierExecutionRef = { identity: verifierIdentity, completion: verifierCompletion.promise };
  const runVerifier = vi.fn(async (): Promise<VerifierExecutionRef> => {
    verifierStarted.resolve();
    return verifierRef;
  });
  const contractRegistry = new ToolRegistryImpl();
  const contractManager = new ContractSystem({
      access: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
    clawDir,
    clawId: options.motion ? 'motion' : 'ordinary-claw',
    fs: deps.systemFs,
    audit: audit.audit,
    llm: deps.llm,
    toolRegistry: contractRegistry,
    fsFactory,
    runVerifier,
    deliverCancellation: async () => {},
    notifyClaw: vi.fn(),
  });

  const execution = controlledExecution();
  const watcherClose = deferred<void>();
  const watcherCloseStarted = deferred<void>();
  const createWatcher: WatcherFactory = (...args) => {
    const watcher = createFileWatcher(...args);
    return {
      ...watcher,
      close: vi.fn(async () => {
        watcherCloseStarted.resolve();
        if (options.watcherCloseGate) await watcherClose.promise;
        await watcher.close();
      }),
    };
  };
  const taskSystem = new AsyncTaskSystem(clawDir, deps.systemFs, {
    auditWriter: audit.audit,
    execution: execution.port,
    deliverySink: { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) },
    contractManager,
    registry: new ToolRegistryImpl(),
    shortIdIndex: new InMemoryShortIdIndex(),
    fsFactory,
    createWatcher,
  });
  const dependencies: RuntimeDependencies = {
      access: makeTestAgentAccess(),
      confirmedAuditWriter: makeTestConfirmedAudit(),
      access: makeTestAgentAccess(),
      confirmedAuditWriter: makeTestConfirmedAudit(),
    ...deps,
    contractManager,
    taskSystem,
    fsFactory,
  };
  const runtime = new Runtime({
    clawId: options.motion ? 'motion' : 'ordinary-claw',
    clawDir,
    llmConfig,
    idleTimeoutMs: 0,
    dependencies,
  });
  await runtime.initialize();

  const cronHandler = deferred<void>();
  const cronHandlerStarted = deferred<void>();
  const handler = vi.fn(async () => {
    cronHandlerStarted.resolve();
    await cronHandler.promise;
  });
  const cronRunner = options.motion
    ? new CronRunner([
        { name: 'phase2257', enabled: true, schedule: { type: 'hourly' }, handler },
        ...(options.extraCronJobs ?? []),
      ], audit.audit)
    : undefined;
  const gatewayFixture = options.motion ? await controlledGateway(audit.audit) : undefined;
  const cache = options.cache || options.motion
    ? createContractSystemCacheLifecycle({
        readerCache: { clawId: options.motion ? 'motion' : 'ordinary-claw', clear: vi.fn(async () => {}) },
      })
    : undefined;
  const streamWriter = { close: vi.fn() };
  const session = createDisassemblySession({
    runtime,
    streamWriter,
    auditWriter: audit.audit,
    ...(cronRunner ? { cronRunner } : {}),
    ...(gatewayFixture ? { gateway: gatewayFixture.gateway } : {}),
    ...(cache ? { contractSystemCache: cache } : {}),
  });

  const contractId = await contractManager.create(makeContractYaml({
    title: 'Phase 2257 shutdown acceptance',
    goal: 'Keep complete owner processing ahead of shared release',
    subtasks: [{ id: 't1', description: 'accepted verification' }],
    verification: options.activeVerifier
      ? [{ subtask_id: 't1', type: 'llm', prompt_file: 'verification/t1.prompt.txt' }]
      : [],
  }));
  if (options.activeVerifier) {
    await deps.systemFs.writeAtomic(
      `contract/active/${contractId}/verification/t1.prompt.txt`, 'Verify {{evidence}}',
    );
  }

  const fixture = {
    root,
    clawDir,
    audit,
    deps,
    runtime,
    taskSystem,
    execution,
    contractManager,
    contractRegistry,
    contractId,
    cronRunner,
    handler,
    cronHandler,
    cronHandlerStarted: cronHandlerStarted.promise,
    gatewayFixture,
    cache,
    streamWriter,
    session,
    watcherClose,
    watcherCloseStarted: watcherCloseStarted.promise,
    runVerifier,
    verifierStarted: verifierStarted.promise,
    cleanupGates: [] as Array<() => void>,
    releaseAdmittedWork: () => {
      execution.release();
      cronHandler.resolve();
      watcherClose.resolve();
      gatewayFixture?.release();
      verifierCompletion.resolve({
        identity: verifierIdentity,
        kind: 'completed',
        content: 'passed',
        recovery: 'none',
        artifacts: [],
        degraded: [],
        persistence: { executionDir: verifierIdentity.resultDir, outcome: {
          path: `${verifierIdentity.resultDir}/outcome.json`, kind: 'durable', persisted: true, durable: true,
        }, events: [], stops: [] },
        rawResult: { text: 'passed', capturedResult: { passed: true, reason: 'ok' } },
      });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

async function admitTask(fixture: Awaited<ReturnType<typeof createAssemblyFixture>>): Promise<SubAgentTask> {
  const task = taskFixture();
  const { id, shortId: _shortId, createdAt, ...payload } = task;
  await fixture.taskSystem.schedulePrepared('subagent', { id, createdAt, payload });
  await fixture.taskSystem.startDispatch();
  await fixture.execution.started;
  expect(fixture.execution.start).toHaveBeenCalledTimes(1);
  return task;
}

async function admitVerifier(fixture: Awaited<ReturnType<typeof createAssemblyFixture>>): Promise<void> {
  await fixture.contractManager.createSubmitSubtaskTool().execute(
    { subtask: 't1', evidence: 'accepted before shutdown' },
    makeExecContext({
      clawDir: fixture.clawDir,
      workspaceDir: path.join(fixture.clawDir, 'clawspace'),
      syncDir: path.join(fixture.clawDir, 'tasks', 'sync'),
      fs: fixture.deps.systemFs,
      llm: fixture.deps.llm,
      registry: fixture.contractRegistry,
    }),
  );
  await fixture.verifierStarted;
  expect(fixture.runVerifier).toHaveBeenCalledTimes(1);
}

async function expectPending(completion: Promise<unknown>): Promise<void> {
  let settled = false;
  void completion.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
}

describe('Phase 2257 Step L assembly shutdown acceptance (S01-S10)', () => {
  it('S01: bridge close gate keeps dependencies while every owner stops and admitted work settles', async () => {
    const fixture = await createAssemblyFixture({ motion: true });
    const task = await admitTask(fixture);
    fixture.cronRunner!.tick();
    await fixture.cronHandlerStarted;
    await fixture.deps.systemFs.writeAtomic(
      'inbox/pending/accepted.md',
      `---\nid: accepted\ntype: user_chat\nfrom: motion\npriority: normal\ntimestamp: ${new Date().toISOString()}\n---\n\naccepted\n`,
    );
    const prepared = await fixture.runtime.prepareInbox();
    const bridgeClose = deferred<Awaited<ReturnType<ContractBridgeCloseable['close']>>>();
    const bridgeCloseStarted = deferred<void>();
    const bridge = {
      close: vi.fn(() => { bridgeCloseStarted.resolve(); return bridgeClose.promise; }),
    };
    fixture.cleanupGates.push(() => { bridgeClose.resolve({ failures: [] }); });
    await fixture.cache!.forClaw('claw-cache').create(async () => bridge);
    const cronRequest = vi.spyOn(fixture.cronRunner!, 'requestStop');
    const gatewayRequest = vi.spyOn(fixture.gatewayFixture!.gateway, 'requestStop');
    const runtimeRequest = vi.spyOn(fixture.runtime, 'requestStop');
    const llmClose = vi.spyOn(fixture.deps.llm, 'close');

    const work = fixture.session.requestDispose('S01');
    const final = fixture.session.dispose('S01');
    await bridgeCloseStarted.promise;
    expect(cronRequest).toHaveBeenCalledTimes(1);
    expect(gatewayRequest).toHaveBeenCalledTimes(1);
    expect(runtimeRequest).toHaveBeenCalledTimes(1);
    expect(work.snapshot().pending).toEqual(expect.arrayContaining([
      task.id,
      expect.stringContaining('job=phase2257;run_key='),
      'streamReader',
      'instance:1:claw-cache',
    ]));
    await expectPending(final);
    expect(llmClose).not.toHaveBeenCalled();
    expect(fixture.streamWriter.close).not.toHaveBeenCalled();

    // New admission is closed, while claimed inbox disposition remains legal.
    await expect(fixture.runtime.processTurn([], 'new turn', [])).rejects.toThrow('Runtime is stopping');
    await expect(fixture.runtime.prepareInbox()).rejects.toThrow('Runtime is stopping');
    fixture.cronRunner!.tick();
    fixture.gatewayFixture!.transport.connect({ id: 'late-s01', connectedAt: 1 });
    fixture.gatewayFixture!.transport.message(
      { id: 'late-s01', connectedAt: 1 }, JSON.stringify({ type: 'interrupt', reason: 'user' }),
    );
    expect(fixture.handler).toHaveBeenCalledTimes(1);
    expect(fixture.gatewayFixture!.interrupt).not.toHaveBeenCalled();
    await fixture.runtime.ackHandles(prepared.entries.map(entry => entry.handle), 's01_accepted_cleanup');

    fixture.releaseAdmittedWork();
    bridgeClose.resolve({ failures: [] });
    const outcome = await final;
    expect(outcome).toMatchObject({ kind: 'complete', work: 'quiesced', pending: [] });
    expect(bridge.close).toHaveBeenCalledTimes(1);
    expect(llmClose).toHaveBeenCalledTimes(1);
    expect(fixture.streamWriter.close).toHaveBeenCalledTimes(1);
  });

  it('S02: an admitted createReader factory joins shutdown and its late instance closes exactly once', async () => {
    const fixture = await createAssemblyFixture({ cache: true });
    const factoryGate = deferred<ContractBridgeCloseable>();
    const closeGate = deferred<Awaited<ReturnType<ContractBridgeCloseable['close']>>>();
    const late = { close: vi.fn(() => closeGate.promise) };
    fixture.cleanupGates.push(() => { factoryGate.resolve(late); closeGate.resolve({ failures: [] }); });
    const creating = fixture.cache!.forClaw('late-claw').create(() => factoryGate.promise);
    const work = fixture.session.requestDispose('S02');
    const final = fixture.session.dispose('S02');
    const rejectedFactory = vi.fn(async (): Promise<ContractBridgeCloseable> => late);

    await expect(fixture.cache!.forClaw('new-claw').create(rejectedFactory)).rejects.toThrow('closing');
    expect(rejectedFactory).not.toHaveBeenCalled();
    expect(work.snapshot().pending).toContain('factory:1:late-claw');
    await expectPending(final);
    expect(late.close).not.toHaveBeenCalled();

    factoryGate.resolve(late);
    expect(await creating).toBe(late);
    await vi.waitFor(
      () => { expect(late.close).toHaveBeenCalledTimes(1); },
      { timeout: WAIT_FOR_DEFAULT_BUDGET_MS },
    );
    await expectPending(final);
    closeGate.resolve({ failures: [] });
    expect((await final).resources).toContainEqual({ resource: 'contract_system_cache', state: 'closed' });
    expect(late.close).toHaveBeenCalledTimes(1);
  });

  it('S03: dialog, ATS, Contract and LLM gates all hold reentrant final stop until real completion', async () => {
    const fixture = await createAssemblyFixture({ activeVerifier: true });
    const dialogWrite = deferred<void>();
    const dialogStarted = deferred<void>();
    const originalWriteAtomic = fixture.deps.systemFs.writeAtomic.bind(fixture.deps.systemFs);
    let gateDialog = true;
    vi.spyOn(fixture.deps.systemFs, 'writeAtomic').mockImplementation(async (filePath, content) => {
      if (gateDialog && filePath.startsWith('dialog/')) {
        gateDialog = false;
        dialogStarted.resolve();
        await dialogWrite.promise;
      }
      return originalWriteAtomic(filePath, content);
    });
    fixture.cleanupGates.push(dialogWrite.resolve);
    const turn = fixture.runtime.processTurn([{ role: 'user', content: 'accepted turn' }], 'S03', []);
    await dialogStarted.promise;
    const task = await admitTask(fixture);
    await admitVerifier(fixture);
    const llmClose = deferred<void>();
    const llmCloseStarted = deferred<void>();
    const close = vi.spyOn(fixture.deps.llm, 'close').mockImplementation(async () => {
      llmCloseStarted.resolve();
      await llmClose.promise;
    });
    fixture.cleanupGates.push(llmClose.resolve);

    const work = fixture.session.requestDispose('S03');
    const first = fixture.session.dispose('S03');
    const second = fixture.session.dispose('reentrant-S03');
    expect(second).toBe(first);
    expect(work.snapshot().pending).toEqual(expect.arrayContaining([
      'dialog', 'contract_close', task.id,
    ]));
    await expectPending(first);
    expect(close).not.toHaveBeenCalled();

    dialogWrite.resolve();
    await turn;
    fixture.execution.release();
    await fixture.verifierStarted;
    fixture.releaseAdmittedWork();
    await llmCloseStarted.promise;
    await expectPending(first);
    expect(close).toHaveBeenCalledTimes(1);

    llmClose.resolve();
    const firstOutcome = await first;
    expect(await second).toBe(firstOutcome);
    expect(firstOutcome).toMatchObject({ kind: 'complete', work: 'quiesced', pending: [] });
    expect(close).toHaveBeenCalledTimes(1);
    expect(fixture.streamWriter.close).toHaveBeenCalledTimes(1);
  });

  it('S04: LLM.close failure survives repeated Assembly/Runtime stop without a cached converged result', async () => {
    const fixture = await createAssemblyFixture();
    const closeError = new Error('S04 original LLM close failure');
    const close = vi.spyOn(fixture.deps.llm, 'close').mockRejectedValue(closeError);

    const first = fixture.session.dispose('S04');
    const second = fixture.session.dispose('S04-reentry');
    expect(second).toBe(first);
    const outcome = await first;
    expect(await fixture.runtime.stop()).toMatchObject({ kind: 'partial_failure' });
    expect(outcome).toMatchObject({
      kind: 'partial_failure',
      work: 'quiesced',
      resources: expect.arrayContaining([
        { resource: 'llm', state: 'failed', error: expect.stringContaining(closeError.message) },
      ]),
    });
    expect(outcome.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'runtime:llm_close', error: expect.stringContaining(closeError.message) }),
    ]));
    expect(close).toHaveBeenCalledTimes(1);
    expect(fixture.streamWriter.close).toHaveBeenCalledTimes(1);
  });

  it('S05: ATS watcher.close gate joins Runtime reentry and never projects already_shutting_down as complete', async () => {
    const fixture = await createAssemblyFixture({ watcherCloseGate: true });
    const task = await admitTask(fixture);
    const llmClose = vi.spyOn(fixture.deps.llm, 'close');
    const ats = fixture.taskSystem.requestShutdown();
    const work = fixture.session.requestDispose('S05');
    const final = fixture.session.dispose('S05');
    expect(fixture.taskSystem.requestShutdown()).toBe(ats);
    await fixture.watcherCloseStarted;
    expect(ats.snapshot()).toMatchObject({ work: 'active', pending: expect.arrayContaining([task.id]) });
    expect(work.snapshot().owners.find(owner => owner.owner === 'runtime')).toMatchObject({ work: 'active' });
    await expectPending(final);
    expect(llmClose).not.toHaveBeenCalled();
    expect(fixture.streamWriter.close).not.toHaveBeenCalled();

    fixture.watcherClose.resolve();
    fixture.execution.release();
    const outcome = await final;
    expect(outcome.kind).toBe('complete');
    expect(outcome.owners.find(owner => owner.owner === 'runtime')).toMatchObject({ work: 'quiesced', pending: [] });
    expect(fixture.streamWriter.close).toHaveBeenCalledTimes(1);
  });

  it('S06: bounded ATS observation retains execution identity and keeps LLM/Stream open for late settlement', async () => {
    const fixture = await createAssemblyFixture();
    const task = await admitTask(fixture);
    const close = vi.spyOn(fixture.deps.llm, 'close');

    const bounded = await fixture.taskSystem.shutdown(BOUNDED_OBSERVATION_MS);
    expect(bounded).toMatchObject({ kind: 'timed_out', pending: [task.id] });
    const final = fixture.session.dispose('S06');
    const snapshot = fixture.session.requestDispose('S06').snapshot();
    expect(snapshot.owners.find(owner => owner.owner === 'runtime')).toMatchObject({
      work: 'active', pending: expect.arrayContaining([task.id]),
    });
    await expectPending(final);
    expect(close).not.toHaveBeenCalled();
    expect(fixture.streamWriter.close).not.toHaveBeenCalled();

    fixture.execution.release();
    const outcome = await final;
    expect(outcome).toMatchObject({ kind: 'complete', work: 'quiesced', pending: [] });
    expect(close).toHaveBeenCalledTimes(1);
    expect(fixture.streamWriter.close).toHaveBeenCalledTimes(1);
  });

  it('S07: real Cron handler outlives drain deadline and its dependencies remain held until late completion', async () => {
    const fixture = await createAssemblyFixture({ motion: true });
    fixture.cronRunner!.tick();
    await fixture.cronHandlerStarted;
    const close = vi.spyOn(fixture.deps.llm, 'close');

    const bounded = await fixture.cronRunner!.stop(BOUNDED_OBSERVATION_MS);
    expect(bounded.work).toBe('active');
    expect(bounded.pending[0]).toContain('job=phase2257;run_key=');
    const final = fixture.session.dispose('S07');
    const pending = fixture.session.requestDispose('S07').snapshot();
    expect(pending.owners.find(owner => owner.owner === 'cron')).toMatchObject({
      work: 'active', pending: bounded.pending,
    });
    await expectPending(final);
    expect(close).not.toHaveBeenCalled();
    expect(fixture.streamWriter.close).not.toHaveBeenCalled();

    fixture.cronHandler.resolve();
    fixture.gatewayFixture!.release();
    const outcome = await final;
    expect(outcome).toMatchObject({ kind: 'complete', work: 'quiesced', pending: [] });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('PM01: synchronous session disposal in the first Cron handler blocks the next job and final resource close', async () => {
    const secondHandler = vi.fn(async () => {});
    const fixture = await createAssemblyFixture({
      motion: true,
      extraCronJobs: [{
        name: 'phase2257-second', enabled: true, schedule: { type: 'hourly' }, handler: secondHandler,
      }],
    });
    const runtimeStop = vi.spyOn(fixture.runtime, 'stop');
    let final!: ReturnType<typeof fixture.session.dispose>;
    fixture.handler.mockImplementationOnce(() => {
      final = fixture.session.dispose('PM01');
      return fixture.cronHandler.promise;
    });
    // Keep Gateway from becoming an independent reason for finalization to remain pending.
    fixture.gatewayFixture!.release();

    fixture.cronRunner!.tick();

    const work = fixture.session.requestDispose('PM01');
    const cron = work.snapshot().owners.find(owner => owner.owner === 'cron');
    expect(cron).toMatchObject({ work: 'active' });
    expect(cron?.pending).toHaveLength(1);
    expect(cron?.pending[0]).toContain('job=phase2257;run_key=');
    expect(fixture.handler).toHaveBeenCalledTimes(1);
    expect(secondHandler).not.toHaveBeenCalled();
    await expectPending(final);
    expect(runtimeStop).not.toHaveBeenCalled();
    expect(fixture.streamWriter.close).not.toHaveBeenCalled();

    fixture.cronHandler.resolve();
    const outcome = await final;
    expect(outcome).toMatchObject({ kind: 'complete', work: 'quiesced', pending: [] });
    expect(runtimeStop).toHaveBeenCalledTimes(1);
    expect(fixture.streamWriter.close).toHaveBeenCalledTimes(1);
    expect(secondHandler).not.toHaveBeenCalled();
  });

  it('S08: connect/message/interrupt during Gateway reader.stop cause no new business and reentry closes once', async () => {
    const fixture = await createAssemblyFixture({ motion: true });
    const admitted = { id: 's08-admitted', connectedAt: 1 };
    const client = { id: 's08-late', connectedAt: 2 };
    const close = vi.spyOn(fixture.deps.llm, 'close');
    const gateway = fixture.gatewayFixture!;
    let reentrantStop: unknown;
    gateway.interrupt.mockImplementation(() => {
      reentrantStop = fixture.session.requestDispose('S08-callback-reentry');
    });
    gateway.transport.connect(admitted);
    gateway.transport.message(admitted, JSON.stringify({ type: 'interrupt', reason: 'user' }));
    expect(reentrantStop).toBeDefined();
    expect(gateway.interrupt).toHaveBeenCalledTimes(1);
    const final = fixture.session.dispose('S08');

    gateway.transport.connect(client);
    gateway.transport.message(client, JSON.stringify({ type: 'interrupt', reason: 'user' }));
    expect(gateway.interrupt).toHaveBeenCalledTimes(1);
    expect(gateway.transport.close).toHaveBeenCalledTimes(1);
    await expect(fixture.gatewayFixture!.gateway.start()).rejects.toThrow(/closing|closed/);
    await expectPending(final);
    expect(close).not.toHaveBeenCalled();

    gateway.release();
    const outcome = await final;
    expect(outcome).toMatchObject({ kind: 'complete', work: 'quiesced' });
    expect(outcome.owners.find(owner => owner.owner === 'gateway')).toMatchObject({ work: 'quiesced', failures: [] });
    expect(gateway.reader.stop).toHaveBeenCalledTimes(1);
    expect(gateway.transport.close).toHaveBeenCalledTimes(1);
    expect(await gateway.gateway.stop()).toMatchObject({ work: 'quiesced' });
    expect(gateway.reader.stop).toHaveBeenCalledTimes(1);
  });

  it('S09: synchronous request throw and audit sink throw preserve both failures without skipping other owners', async () => {
    const fixture = await createAssemblyFixture({ motion: true });
    const requestError = new Error('S09 cron request failed');
    const auditError = new Error('S09 assembly audit failed');
    vi.spyOn(fixture.cronRunner!, 'requestStop').mockImplementation(() => { throw requestError; });
    const originalWrite = fixture.audit.audit.write.bind(fixture.audit.audit);
    vi.spyOn(fixture.audit.audit, 'write').mockImplementation((type, ...cols) => {
      if (type === ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_REQUESTED && cols.includes('owner=gateway')) {
        throw auditError;
      }
      originalWrite(type, ...cols);
    });
    const runtimeRequest = vi.spyOn(fixture.runtime, 'requestStop');
    const gatewayRequest = vi.spyOn(fixture.gatewayFixture!.gateway, 'requestStop');

    const final = fixture.session.dispose('S09');
    fixture.gatewayFixture!.release();
    const outcome = await final;
    expect(runtimeRequest).toHaveBeenCalledTimes(1);
    expect(gatewayRequest).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ kind: 'blocked', work: 'unknown' });
    expect(outcome.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'cron:request', error: requestError.message }),
      expect.objectContaining({
        stage: `audit:${ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_REQUESTED}`,
        error: auditError.message,
      }),
    ]));
    expect(outcome.resources).toEqual(expect.arrayContaining([
      { resource: 'llm', state: 'held' }, { resource: 'stream', state: 'held' },
    ]));
  });

  it('S10: Runtime pending, Contract failures and fulfilled cache failures retain separate identities and facts', async () => {
    const fixture = await createAssemblyFixture({ cache: true });
    const task = await admitTask(fixture);
    const cacheFailure = 'S10 fulfilled cache failure';
    const bridge = { close: vi.fn(async () => ({ failures: [cacheFailure] })) };
    await fixture.cache!.forClaw('cache-claw').create(async () => bridge);
    const contractFailure = new Error('S10 contract close audit failed');
    const originalWrite = fixture.audit.audit.write.bind(fixture.audit.audit);
    vi.spyOn(fixture.audit.audit, 'write').mockImplementation((type, ...cols) => {
      if (type === CONTRACT_AUDIT_EVENTS.CONTRACT_SYSTEM_CLOSED) throw contractFailure;
      originalWrite(type, ...cols);
    });
    const close = vi.spyOn(fixture.deps.llm, 'close');

    const final = fixture.session.dispose('S10');
    await vi.waitFor(() => {
      const current = fixture.session.requestDispose('S10').snapshot();
      expect(current.owners.find(owner => owner.owner === 'contract_system_cache')?.failures)
        .toContainEqual(expect.objectContaining({
          stage: 'close', error: cacheFailure, workRef: 'instance:1:cache-claw',
        }));
      expect(current.owners.find(owner => owner.owner === 'runtime')?.failures)
        .toContainEqual(expect.objectContaining({
          stage: 'contract_close', error: expect.stringContaining(contractFailure.message),
        }));
    }, { timeout: WAIT_FOR_DEFAULT_BUDGET_MS });
    expect(fixture.session.requestDispose('S10').snapshot().pending).toContain(task.id);
    await expectPending(final);
    expect(close).not.toHaveBeenCalled();
    expect(fixture.streamWriter.close).not.toHaveBeenCalled();

    fixture.execution.release();
    const outcome = await final;
    expect(outcome).toMatchObject({ kind: 'partial_failure', work: 'quiesced', pending: [] });
    expect(outcome.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({
        stage: 'runtime:contract_close', error: expect.stringContaining(contractFailure.message), workRef: 'failure[0]',
      }),
      expect.objectContaining({
        stage: 'contract_system_cache:close', error: cacheFailure, workRef: 'instance:1:cache-claw',
      }),
    ]));
    expect(bridge.close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fixture.streamWriter.close).toHaveBeenCalledTimes(1);
  });
});
