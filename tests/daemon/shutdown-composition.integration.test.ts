/**
 * Phase 2257 Step L: S11-S18 through the real daemon driver/coordinator.
 * Process exit is a stub. The daemonCommand case uses real signal registrations,
 * real disk audit, and real Assembly/Runtime owners without module mocks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import {
  createDisassemblySession,
  type SessionDisposal,
} from '../../src/assembly/disassemble.js';
import { AssemblyConstructionError } from '../../src/assembly/construction-failure.js';
import {
  createAssemblyRollback,
  quiescedAssemblyRollbackWork,
} from '../../src/assembly/rollback.js';
import type {
  AssemblyDisposeOutcome,
  AssembleConfig,
  Instances,
} from '../../src/assembly/index.js';
import {
  Runtime,
  type RuntimeDependencies,
  type RuntimeStopObservation,
} from '../../src/core/runtime/index.js';
import { EventLoop } from '../../src/core/event-loop/index.js';
import { CronRunner } from '../../src/foundation/cron/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import type { Watcher } from '../../src/foundation/file-watcher/index.js';
import { StreamWriter } from '../../src/foundation/stream/index.js';
import {
  createSystemAudit,
  type ConfirmedAuditLog,
} from '../../src/foundation/audit/index.js';
import {
  createAgentProcessManager,
  PROCESS_GENERATION_ENV,
} from '../../src/foundation/process-manager/index.js';
import { getClawDir } from '../../src/foundation/claw-identity/index.js';
import {
  createShutdownCoordinator,
  decodeDaemonShutdownSummary,
  type ShutdownResult,
} from '../../src/daemon/shutdown.js';
import {
  startDaemonLoop,
  type DriverHandle,
} from '../../src/daemon/daemon-loop.js';
import { createDaemonCommand, _resetDaemonSignalHandlers } from '../../src/daemon/daemon.js';
import { DAEMON_AUDIT_EVENTS } from '../../src/daemon/audit-events.js';
import {
  createDaemonTurnStateStore,
  readDaemonTurnState,
  DAEMON_TURN_STATE_FILE,
} from '../../src/daemon/turn-state.js';
import { makeRuntimeDeps } from '../helpers/runtime-deps.js';
import { createMockLLMConfig } from '../core/_runtime-test-helpers.js';
import { makeAudit } from '../helpers/audit.js';
import { buildTestGlobalConfig } from '../helpers/global-config.js';
import { getClawConfigSchema } from '../../src/assembly/config/compose-config.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

/** Controlled fake-timer deadline; the final owner completion remains separate. */
const DEADLINE_MS = 50;
/** Existing fatal retries total 1s + 2s; this test adds no recovery budget. */
const FATAL_BACKOFF_MS = 3_000;
/** Production signal/crash budgets retained by the real daemonCommand contract. */
const NORMAL_SHUTDOWN_BUDGET_MS = 30_000;
const FATAL_SHUTDOWN_BUDGET_MS = 5_000;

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

function confirmedAudit(options: {
  readonly throwFinal?: Error;
  readonly throwDispose?: Error;
} = {}) {
  const errors: string[] = [];
  const write = vi.fn<ConfirmedAuditLog['write']>((type, ..._cols) => {
    if (type === DAEMON_AUDIT_EVENTS.SHUTDOWN_FINAL_OBSERVATION) {
      if (options.throwFinal) throw options.throwFinal;
      return { kind: 'durable' };
    }
    return { kind: 'durable' };
  });
  const disposeWithOutcome = vi.fn<ConfirmedAuditLog['disposeWithOutcome']>(() => {
    if (options.throwDispose) throw options.throwDispose;
    return { observations: [] };
  });
  const audit: ConfirmedAuditLog = {
    __brand: 'AuditLog',
    write,
    disposeWithOutcome,
    preview: value => value,
    message: value => value,
    summary: value => value,
    artifact: () => [],
    loss: () => [],
  };
  return {
    audit,
    errors,
    reportError: (message: string) => { errors.push(message); },
  };
}

function runtimeObservation(
  work: RuntimeStopObservation['work'],
  recoveryRefs: readonly string[] = [],
): RuntimeStopObservation {
  return {
    observedAt: new Date().toISOString(),
    work,
    pending: work === 'quiesced' ? [] : ['runtime:accepted-work'],
    failures: [],
    recoveryRefs: [...recoveryRefs],
    dialogJoin: 'none' as const,
    tasks: {
      observedAt: new Date().toISOString(),
      phase: work === 'quiesced' ? 'quiesced' : work === 'unknown' ? 'unknown' : 'draining',
      work, pending: work === 'quiesced' ? [] : ['runtime:accepted-work'], failures: [], recoveryRefs: [],
    },
    contractClose: { alreadyClosed: false, failures: [] },
    llm: { resource: 'llm' as const, state: 'held' as const },
  };
}

function controlledSession(options: {
  readonly work?: 'active' | 'quiesced' | 'unknown';
  readonly recoveryRefs?: readonly string[];
} = {}) {
  const initialWork = options.work ?? 'quiesced';
  let current = runtimeObservation(initialWork, options.recoveryRefs);
  const completion = deferred<ReturnType<typeof runtimeObservation>>();
  if (initialWork !== 'active') completion.resolve(current);
  const runtime = {
    requestStop: vi.fn(() => ({
      snapshot: () => current,
      completion: completion.promise.then(observation => {
        current = observation;
        return observation;
      }),
    })),
    stop: vi.fn(async () => ({
      ...current,
      llm: current.work === 'quiesced'
        ? { resource: 'llm' as const, state: 'closed' as const }
        : { resource: 'llm' as const, state: 'held' as const },
      kind: current.work === 'quiesced' ? 'complete' as const : 'blocked' as const,
    })),
  };
  const streamWriter = { close: vi.fn() };
  const session = createDisassemblySession({ runtime, streamWriter, auditWriter: { write: vi.fn() } });
  const release = (): void => {
    current = runtimeObservation('quiesced', options.recoveryRefs);
    completion.resolve(current);
  };
  workReleases.push(release);
  return { session, runtime, streamWriter, release };
}

const roots: string[] = [];
const driverCleanups: Array<() => Promise<void>> = [];
const sessionCleanups: SessionDisposal[] = [];
const workReleases: Array<() => void> = [];

afterEach(async () => {
  for (const release of workReleases.splice(0)) release();
  for (const cleanup of driverCleanups.splice(0)) await cleanup();
  await Promise.all(sessionCleanups.splice(0).map(session => session.dispose('test_cleanup')));
  _resetDaemonSignalHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(cleanupTempDir));
});

async function createRealDriver(options: {
  readonly fatal?: boolean;
  readonly holdRun?: boolean;
  readonly failOnRelease?: boolean;
  readonly holdClose?: boolean;
  readonly closeFailure?: Error;
} = {}) {
  const agentDir = await createTrackedTempDir('phase2257-daemon-driver-');
  roots.push(agentDir);
  const audit = makeAudit();
  const llmConfig = createMockLLMConfig();
  const deps = await makeRuntimeDeps({
    clawDir: agentDir, clawId: 'driver-claw', llmConfig, auditOverride: audit.audit,
  });
  const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });
  const runtime = new Runtime({
    clawId: 'driver-claw', clawDir: agentDir, llmConfig, idleTimeoutMs: 0,
    dependencies: { ...deps, fsFactory },
  });
  const eventLoop = new EventLoop({
    runtime,
    fsFactory,
    agentDir,
    clawId: 'driver-claw',
    audit: audit.audit,
    inbox: { clawRoot: agentDir },
  });
  const runGate = deferred<void>();
  const runStarted = deferred<void>();
  const run = vi.spyOn(eventLoop, 'run').mockImplementation(async () => {
    runStarted.resolve();
    if (options.fatal) throw new Error('S12 event loop failure');
    if (options.holdRun) await runGate.promise;
    if (options.failOnRelease) throw new Error('S15 late handler failure');
  });
  const abort = vi.spyOn(eventLoop, 'abort').mockImplementation(() => {});
  const closeGate = deferred<void>();
  const closeStarted = deferred<void>();
  const close = vi.fn(async () => {
    closeStarted.resolve();
    if (options.holdClose) await closeGate.promise;
    if (options.closeFailure) throw options.closeFailure;
  });
  let active = true;
  const watcher: Watcher = {
    close,
    isActive: () => active,
    getPath: () => agentDir,
  };
  let driver!: DriverHandle;
  const fatalResults: ShutdownResult[] = [];
  const fatalRequests: Array<() => Promise<void>> = [];
  driver = startDaemonLoop({
    fsFactory,
    eventLoop,
    agentDir,
    clawId: 'driver-claw',
    label: '[phase2257 integration]',
    audit: audit.audit,
    createWatcher: () => watcher,
    ...(options.fatal ? {
      onFatalExhausted: async () => {
        for (const request of fatalRequests) await request();
      },
    } : {}),
  });
  driverCleanups.push(async () => {
    driver.requestStop();
    runGate.resolve();
    closeGate.resolve();
    await driver.promise;
  });
  return {
    driver,
    audit,
    run,
    abort,
    close,
    runGate,
    runStarted: runStarted.promise,
    closeGate,
    closeStarted: closeStarted.promise,
    fatalResults,
    fatalRequests,
  };
}

function coordinatorFor(options: {
  readonly session: SessionDisposal;
  readonly audit: ConfirmedAuditLog;
  readonly driver?: DriverHandle | null;
  readonly reportError?: (message: string) => void;
}) {
  sessionCleanups.push(options.session);
  return createShutdownCoordinator({
    instances: {
      ...options.session,
      auditWriter: options.audit,
    },
    driver: () => options.driver ?? null,
    generation: 'phase2257-generation',
    exit: async () => ({ kind: 'published' }),
    reportError: options.reportError,
    shutdownId: `shutdown-${randomTestId++}`,
  });
}
let randomTestId = 0;

async function expectPending(completion: Promise<unknown>): Promise<void> {
  let settled = false;
  void completion.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
}

async function flushMicrotasks(count = 20): Promise<void> {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}


describe('Phase 2257 Step L daemon shutdown acceptance (S11-S18)', () => {
  it('S11: EventLoop.run completion is insufficient; final session release waits for driver finally', async () => {
    const driver = await createRealDriver({ holdRun: true, holdClose: true });
    await driver.runStarted;
    const session = controlledSession();
    const audit = confirmedAudit();
    const finalDispose = vi.spyOn(session.session, 'dispose');
    const coordinator = coordinatorFor({
      session: session.session, audit: audit.audit, driver: driver.driver, reportError: audit.reportError,
    });

    const handle = coordinator.request('S11', { kind: 'deadline', timeoutMs: NORMAL_SHUTDOWN_BUDGET_MS });
    expect(handle.snapshot().driver.work).toBe('active');
    expect(session.runtime.requestStop).toHaveBeenCalledTimes(1);
    expect(finalDispose).not.toHaveBeenCalled();

    driver.runGate.resolve();
    await driver.closeStarted;
    expect(driver.close).toHaveBeenCalledTimes(1);
    expect(handle.snapshot().driver.work).toBe('active');
    expect(handle.snapshot().driver.pending).toEqual([
      expect.stringMatching(/^eventloop_iteration:\d+$/),
    ]);
    expect(finalDispose).not.toHaveBeenCalled();
    expect(session.runtime.stop).not.toHaveBeenCalled();

    driver.closeGate.resolve();
    const result = await handle.completion;
    expect(result.summary).toMatchObject({ state: 'completed' });
    expect(result.summary.driver).toMatchObject({ work: 'quiesced', pending: [] });
    expect(finalDispose).toHaveBeenCalledTimes(1);
    expect(session.runtime.stop).toHaveBeenCalledTimes(1);
    expect(session.streamWriter.close).toHaveBeenCalledTimes(1);
    expect(driver.run).toHaveBeenCalledTimes(1);
  });

  it('PM02: real coordinator summary retains the original watcher close failure', async () => {
    const closeFailure = new Error('PM02 coordinator watcher close failed');
    const driver = await createRealDriver({ holdRun: true, closeFailure });
    await driver.runStarted;
    const session = controlledSession();
    const audit = confirmedAudit();
    const coordinator = coordinatorFor({
      session: session.session, audit: audit.audit, driver: driver.driver, reportError: audit.reportError,
    });

    const handle = coordinator.request('PM02', { kind: 'existing_unbounded' });
    driver.runGate.resolve();
    const result = await handle.completion;

    const workRef = expect.stringMatching(/^eventloop_iteration:\d+$/);
    const originalFailure = {
      stage: 'interrupt_watcher_cleanup', error: closeFailure.message, workRef,
    };
    expect(result.summary.driver).toMatchObject({
      phase: 'completed',
      work: 'unknown',
      pending: [workRef],
      failures: [originalFailure],
    });
    expect(result.summary.failures).toContainEqual(originalFailure);
    expect(driver.close).toHaveBeenCalledTimes(1);
    expect(session.runtime.stop).not.toHaveBeenCalled();
  });

  it('S12: fatal callback awaits the same coordinator without self-wait or exhausting the process deadline', async () => {
    vi.useFakeTimers();
    const driver = await createRealDriver({ fatal: true });
    const session = controlledSession();
    const audit = confirmedAudit();
    const coordinator = coordinatorFor({
      session: session.session, audit: audit.audit, driver: driver.driver, reportError: audit.reportError,
    });
    driver.fatalRequests.push(async () => {
      const result = await coordinator.request(
        'loop_fatal_exhausted', { kind: 'deadline', timeoutMs: FATAL_SHUTDOWN_BUDGET_MS },
      ).completion;
      driver.fatalResults.push(result);
    });

    await vi.advanceTimersByTimeAsync(FATAL_BACKOFF_MS);
    await driver.driver.promise;
    expect(driver.run).toHaveBeenCalledTimes(3);
    expect(driver.fatalResults).toHaveLength(1);
    expect(driver.fatalResults[0]?.summary).toMatchObject({
      state: 'completed', firstCause: 'loop_fatal_exhausted',
      driver: { work: 'quiesced', pending: [] },
    });
    expect(session.runtime.stop).toHaveBeenCalledTimes(1);
    expect(audit.errors).toEqual([]);
  });

  it('S13: daemon deadline persists pending/unknown/held facts while real owners continue afterward', async () => {
    vi.useFakeTimers();
    const driver = await createRealDriver({ holdRun: true });
    await driver.runStarted;
    const session = controlledSession({ work: 'unknown', recoveryRefs: ['runtime:artifact:S13'] });
    const audit = confirmedAudit();
    const finalDispose = vi.spyOn(session.session, 'dispose');
    const coordinator = coordinatorFor({
      session: session.session, audit: audit.audit, driver: driver.driver, reportError: audit.reportError,
    });

    const handle = coordinator.request('S13', { kind: 'deadline', timeoutMs: DEADLINE_MS });
    const initial = handle.snapshot();
    expect(initial.driver.work).toBe('active');
    expect(initial.session).toMatchObject({ work: 'unknown' });
    expect(initial.session?.pending).toContain('runtime:accepted-work');
    expect(initial.resources).toContainEqual({ resource: 'llm', state: 'held' });
    await expectPending(handle.completion);

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    const result = await handle.completion;
    expect(result.summary).toMatchObject({ state: 'deadline' });
    expect(result.summary.pending).toEqual(expect.arrayContaining([
      expect.stringMatching(/^eventloop_iteration:\d+$/), 'runtime:accepted-work',
    ]));
    expect(result.summary.owners.find(owner => owner.owner === 'runtime')?.recoveryRefs)
      .toContain('runtime:artifact:S13');
    expect(result.summary.resources).toEqual(expect.arrayContaining([
      { resource: 'llm', state: 'held' }, { resource: 'stream', state: 'held' },
    ]));
    expect(result.summary.persistence).toContainEqual(expect.objectContaining({
      stage: 'driver_observation', kind: 'durable',
    }));
    expect(result.finalWrite.outcome).toEqual({ kind: 'durable' });
    expect(session.runtime.stop).not.toHaveBeenCalled();
    expect(finalDispose).not.toHaveBeenCalled();

    driver.runGate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(finalDispose).toHaveBeenCalledTimes(1);
    expect(session.runtime.stop).not.toHaveBeenCalled();
    expect(session.streamWriter.close).not.toHaveBeenCalled();
    expect(handle.snapshot()).toBe(result.summary);
  });

  it('S14: final summary write and flush failures are explicit and never replace the primary failure', async () => {
    const primary = new Error('S14 primary post-assemble failure');
    const writeFailure = new Error('S14 summary append failed');
    const flushFailure = new Error('S14 audit flush failed');
    const session = controlledSession();
    const audit = confirmedAudit({ throwFinal: writeFailure, throwDispose: flushFailure });
    const coordinator = coordinatorFor({
      session: session.session, audit: audit.audit, reportError: audit.reportError,
    });
    coordinator.recordFailure('post_assemble:runtime', primary);

    const result = await coordinator.request('S14', { kind: 'existing_unbounded' }).completion;
    expect(result.summary.failures).toContainEqual({
      stage: 'post_assemble:runtime', error: primary.message,
    });
    expect(result.finalWrite.outcome).toMatchObject({ kind: 'threw', error: writeFailure });
    expect(result.auditDispose).toMatchObject({ kind: 'threw', error: flushFailure });
    expect(result.summary.driver.phase).toBe('not_started');
    expect(audit.errors.join('\n')).toContain(writeFailure.message);
    expect(audit.errors.join('\n')).toContain(flushFailure.message);
  });

  it('S15: late handler failure after deadline is consumed without clearing handles or unhandled rejection', async () => {
    vi.useFakeTimers();
    const driver = await createRealDriver({ holdRun: true, failOnRelease: true });
    await driver.runStarted;
    const session = controlledSession({ work: 'active' });
    const audit = confirmedAudit();
    const coordinator = coordinatorFor({
      session: session.session, audit: audit.audit, driver: driver.driver, reportError: audit.reportError,
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const handle = coordinator.request('S15', { kind: 'deadline', timeoutMs: DEADLINE_MS });
      await vi.advanceTimersByTimeAsync(DEADLINE_MS);
      const deadline = await handle.completion;
      expect(deadline.summary.state).toBe('deadline');
      expect(deadline.summary.driver.work).toBe('active');
      expect(session.runtime.stop).not.toHaveBeenCalled();

      // The real run spy rejects after the outer wait has ended. Driver error
      // handling, watcher finally and session completion still consume it.
      driver.runGate.resolve();
      session.release();
      await vi.advanceTimersByTimeAsync(0);
      await driver.driver.promise;
      await flushMicrotasks();
      expect(session.streamWriter.close).toHaveBeenCalledTimes(1);
      expect(driver.audit.events.some(event =>
        event[0] === DAEMON_AUDIT_EVENTS.LOOP_FATAL
        && event.includes('error=S15 late handler failure'))).toBe(true);
      expect(unhandled).toEqual([]);
      expect(driver.run).toHaveBeenCalledTimes(1);
      expect(driver.close).toHaveBeenCalledTimes(1);
      expect(handle.snapshot()).toBe(deadline.summary);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('S16: partial construction distinguishes not-created resources and retains primary/secondary failures', async () => {
    const cronHandler = deferred<void>();
    const handlerStarted = deferred<void>();
    const cron = new CronRunner([{
      name: 'partial-construction', enabled: true, schedule: { type: 'hourly' },
      handler: async () => { handlerStarted.resolve(); await cronHandler.promise; },
    }], makeAudit().audit);
    cron.tick();
    await handlerStarted.promise;
    const rollback = createAssemblyRollback(vi.fn());
    const llmClose = vi.fn(async () => { throw new Error('S16 secondary LLM release failure'); });
    const independentClose = vi.fn();
    rollback.register('gateway', {
      created: false,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: { kind: 'owner', resource: 'gateway' },
      dependsOn: [],
    });
    rollback.register('cron', {
      created: true,
      requestWorkStop: () => cron.requestStop(),
      release: { kind: 'owner', resource: 'cron' },
      dependsOn: [],
    });
    rollback.register('llm', {
      created: true,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: {
        kind: 'close', resource: 'llm',
        close: async () => {
          await llmClose();
          return { resource: { resource: 'llm', state: 'closed' as const }, failures: [] };
        },
      },
      dependsOn: ['cron'],
    });
    rollback.register('audit', {
      created: true,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: {
        kind: 'close', resource: 'audit',
        close: () => {
          independentClose();
          return { resource: { resource: 'audit', state: 'closed' as const }, failures: [] };
        },
      },
      dependsOn: [],
    });
    workReleases.push(cronHandler.resolve);
    const constructionCause = new Error('S16 primary construction failure');
    const construction = new AssemblyConstructionError(constructionCause, rollback.run());
    const audit = confirmedAudit();
    const session: SessionDisposal = {
      requestDispose: vi.fn(() => construction.cleanup),
      dispose: vi.fn(async (): Promise<AssemblyDisposeOutcome> => {
        const observation = await construction.cleanup.completion;
        return {
          ...observation,
          kind: observation.work !== 'quiesced'
            ? 'blocked'
            : observation.failures.length > 0 ? 'partial_failure' : 'complete',
        };
      }),
    };
    const coordinator = coordinatorFor({ session, audit: audit.audit, reportError: audit.reportError });
    coordinator.recordFailure('assembly:construction', construction.cause);

    const handle = coordinator.request('S16', { kind: 'existing_unbounded' });
    expect(construction.cause).toBe(constructionCause);
    expect(handle.snapshot().failures).toContainEqual({
      stage: 'assembly:construction', error: constructionCause.message,
    });
    expect(handle.snapshot().session?.resources).toEqual(expect.arrayContaining([
      { resource: 'gateway', state: 'not_created' }, { resource: 'llm', state: 'held' },
    ]));
    expect(llmClose).not.toHaveBeenCalled();
    await expectPending(handle.completion);

    cronHandler.resolve();
    const result = await handle.completion;
    expect(llmClose).toHaveBeenCalledTimes(1);
    expect(independentClose).toHaveBeenCalledTimes(1);
    expect(result.summary.session).toMatchObject({ kind: 'partial_failure', work: 'quiesced' });
    expect(result.summary.failures).toEqual(expect.arrayContaining([
      { stage: 'assembly:construction', error: constructionCause.message },
      expect.objectContaining({ stage: 'llm:release', error: 'S16 secondary LLM release failure' }),
    ]));
    expect(result.summary.resources).toContainEqual({ resource: 'audit', state: 'closed' });
  });

  it('S18: next startup decodes the real summary and uses owner APIs to recover a real disk artifact', async () => {
    const root = await createTrackedTempDir('phase2257-next-startup-');
    roots.push(root);
    const fs = new NodeFileSystem({ baseDir: root });
    const owner = createDaemonTurnStateStore({ fs, clawId: 'recovery-claw', daemonPid: process.pid });
    owner.turnStart();
    expect(readDaemonTurnState(fs)).toMatchObject({
      kind: 'ok', fact: { phase: 'active', clawId: 'recovery-claw', daemonPid: process.pid },
    });
    const session = controlledSession({
      work: 'unknown', recoveryRefs: [`daemon:${DAEMON_TURN_STATE_FILE}`],
    });
    const audit = createSystemAudit(fs, root);
    const coordinator = coordinatorFor({ session: session.session, audit });
    const result = await coordinator.request('S18', { kind: 'existing_unbounded' }).completion;
    expect(result.summary.session).toMatchObject({ kind: 'blocked', work: 'unknown' });

    const finalLine = fs.readSync('audit.tsv').split('\n').find(line =>
      line.includes(`\t${DAEMON_AUDIT_EVENTS.SHUTDOWN_FINAL_OBSERVATION}\t`));
    const summaryColumn = finalLine?.split('\t').find(column => column.startsWith('summary='));
    if (!summaryColumn) throw new Error('real shutdown summary was not persisted to audit.tsv');
    const decoded = decodeDaemonShutdownSummary(summaryColumn.slice('summary='.length));
    expect(decoded.kind).toBe('ok');
    if (decoded.kind !== 'ok') throw new Error('expected a valid owner navigation summary');
    expect(decoded.summary.owners.find(item => item.owner === 'runtime')?.recoveryRefs)
      .toContain(`daemon:${DAEMON_TURN_STATE_FILE}`);

    // Recovery is performed by a fresh real owner store against the artifact
    // produced above, not by writing an expected JSON fixture and reading it back.
    const nextOwner = createDaemonTurnStateStore({ fs, clawId: 'recovery-claw', daemonPid: process.pid });
    expect(nextOwner.reconcileIdle()).toMatchObject({ kind: 'ok', fact: { phase: 'active' } });
    expect(readDaemonTurnState(fs)).toMatchObject({ kind: 'ok', fact: { phase: 'idle', revision: 2 } });
    expect(decodeDaemonShutdownSummary('')).toMatchObject({ kind: 'unknown' });
    expect(decodeDaemonShutdownSummary('{broken')).toMatchObject({ kind: 'unknown' });

    fs.writeAtomicSync(DAEMON_TURN_STATE_FILE, '{broken');
    expect(readDaemonTurnState(fs)).toMatchObject({ kind: 'corrupt' });
    expect(decodeDaemonShutdownSummary('{}')).toMatchObject({ kind: 'unknown' });
  });

  it('S17: real daemonCommand signal/crash reentry keeps the first budget and never starts new work', async () => {
    const root = await createTrackedTempDir('phase2257-daemon-command-');
    roots.push(root);
    vi.stubEnv('CHESTNUT_ROOT', root);
    vi.stubEnv(PROCESS_GENERATION_ENV, 'phase2257-command-generation');
    const clawDir = getClawDir('shutdown-entry');
    const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });
    const audit = createSystemAudit(fsFactory(clawDir), clawDir);
    const llmConfig = createMockLLMConfig();
    const deps = await makeRuntimeDeps({
      clawDir, clawId: 'shutdown-entry', llmConfig, auditOverride: audit,
    });
    const runtime = new Runtime({
      clawId: 'shutdown-entry', clawDir, llmConfig, idleTimeoutMs: 0,
      dependencies: { ...deps, fsFactory } satisfies RuntimeDependencies,
    });
    const streamWriter = new StreamWriter(deps.systemFs, audit);
    const eventLoop = new EventLoop({
      runtime,
      fsFactory,
      agentDir: clawDir,
      clawId: 'shutdown-entry',
      audit,
      inbox: { clawRoot: clawDir },
      streamWriter,
    });
    const runGate = deferred<void>();
    const run = vi.spyOn(eventLoop, 'run').mockImplementation(() => runGate.promise);
    const abort = vi.spyOn(eventLoop, 'abort').mockImplementation(() => {});
    const processManager = createAgentProcessManager({ fsFactory, baseDir: clawDir }, audit);
    const activate = vi.spyOn(processManager, 'activateChildGeneration').mockResolvedValue({
      kind: 'activated',
      record: {
        schema_version: 1,
        generation_id: 'phase2257-command-generation',
        daemon_dir: path.join(clawDir, 'daemon'),
        parent_pid: process.pid,
        created_at: new Date().toISOString(),
      },
    });
    const retire = vi.spyOn(processManager, 'retireGeneration').mockReturnValue({ kind: 'retired' });
    vi.spyOn(deps.snapshot, 'commit').mockResolvedValue({ ok: true, value: undefined });
    const session = createDisassemblySession({ runtime, streamWriter, auditWriter: audit });
    const requestDispose = vi.spyOn(session, 'requestDispose');
    const runtimeStop = vi.spyOn(runtime, 'stop');
    const instances: Instances = {
      runtime,
      eventLoop,
      streamWriter,
      snapshot: deps.snapshot,
      processManager,
      auditWriter: audit,
      requestDispose: session.requestDispose,
      dispose: session.dispose,
    };
    const exits: Array<number | string | null | undefined> = [];
    vi.spyOn(process, 'exit').mockImplementation(code => {
      exits.push(code);
      return undefined as never;
    });
    _resetDaemonSignalHandlers();
    let assembledConfig: AssembleConfig | undefined;
    const daemonCommand = createDaemonCommand({
      fsFactory,
      rootConfig: {
        loadGlobal: () => buildTestGlobalConfig(),
        loadClaw: () => getClawConfigSchema().parse({
          name: 'shutdown-entry',
          max_steps: 10,
          tool_profile: 'full',
          subagent_max_steps: 5,
          max_concurrent_tasks: 3,
        }),
      },
      assemble: async config => {
        assembledConfig = config;
        return instances;
      },
      childAdmission: {
        register: async () => ({
          kind: 'registered' as const,
          generationId: 'shutdown-generation',
          identityDigest: 'test-digest',
          evidenceId: 'test-arrival',
        }),
      },
      auditEvents: {
        assembleFailed: 'assemble_failed',
        preRuntimeFailed: DAEMON_AUDIT_EVENTS.PRE_RUNTIME_FAILED,
        daemonStart: DAEMON_AUDIT_EVENTS.DAEMON_START,
        daemonCrash: DAEMON_AUDIT_EVENTS.DAEMON_CRASH,
      },
    });

    const running = daemonCommand('shutdown-entry');
    await vi.waitFor(() => {
      expect(assembledConfig).toMatchObject({ identity: 'claw', clawId: 'shutdown-entry', clawDir });
      expect(run).toHaveBeenCalledTimes(1);
      expect(process.listeners('SIGTERM').length).toBeGreaterThan(0);
    });
    const sigterm = process.listeners('SIGTERM').at(-1);
    const crash = process.listeners('uncaughtException').at(-1);
    if (!sigterm || !crash) throw new Error('daemonCommand did not install real host handlers');
    driverCleanups.push(async () => {
      if (exits.length === 0) sigterm('SIGTERM');
      runGate.resolve();
      await running;
    });

    sigterm('SIGTERM');
    sigterm('SIGTERM');
    crash(new Error('S17 crash continuation'));
    await Promise.resolve();
    expect(requestDispose).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(runtimeStop).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([]);

    runGate.resolve();
    await running;
    await vi.waitFor(() => { expect(exits).toEqual([0]); });
    expect(runtimeStop).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledTimes(1);
    // Phase 2280 E05: the live process publishes an exit input; it never retires itself.
    expect(retire).not.toHaveBeenCalled();
    expect(exits).toEqual([0]);

    const rawAudit = deps.systemFs.readSync('audit.tsv');
    const finalLine = rawAudit.split('\n').find(line =>
      line.includes(`\t${DAEMON_AUDIT_EVENTS.SHUTDOWN_FINAL_OBSERVATION}\t`));
    if (!finalLine) throw new Error('real daemonCommand did not persist its final summary');
    const summaryColumn = finalLine.split('\t').find(column => column.startsWith('summary='));
    const decoded = decodeDaemonShutdownSummary(String(summaryColumn).slice('summary='.length));
    expect(decoded.kind).toBe('ok');
    if (decoded.kind !== 'ok') throw new Error('real daemonCommand summary is not decodable');
    expect(decoded.summary).toMatchObject({
      state: 'completed',
      firstCause: 'SIGTERM',
      causes: ['SIGTERM', 'SIGTERM', 'uncaughtException'],
      budget: { kind: 'deadline', timeoutMs: NORMAL_SHUTDOWN_BUDGET_MS },
      driver: { work: 'quiesced', pending: [] },
    });
    expect(rawAudit).toContain(DAEMON_AUDIT_EVENTS.SHUTDOWN_REENTRY_SUPPRESSED);
  });
});
