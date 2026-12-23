import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDisassemblySession } from '../../src/assembly/disassemble.js';
import type {
  AssemblyDisposeOutcome,
  AssemblyStopObservation,
} from '../../src/assembly/index.js';
import type {
  AuditWriteOutcome,
  ConfirmedAuditLog,
} from '../../src/foundation/audit/index.js';
import type { RuntimeStopObservation, RuntimeStopOutcome } from '../../src/core/runtime/index.js';
import type { EventLoop } from '../../src/core/event-loop/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { Watcher, WatcherFactory } from '../../src/foundation/file-watcher/index.js';
import {
  createShutdownCoordinator,
  decodeDaemonShutdownSummary,
  type ShutdownBudget,
} from '../../src/daemon/shutdown.js';
import { startDaemonLoop, type DriverStopObservation } from '../../src/daemon/daemon-loop.js';
import { DAEMON_TURN_STATE_FILE, readDaemonTurnState } from '../../src/daemon/turn-state.js';
import {
  DAEMON_CRASH_SHUTDOWN_DEADLINE_MS,
  DAEMON_SHUTDOWN_DEADLINE_MS,
} from '../../src/daemon/constants.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function driverWork(work: DriverStopObservation['work'] = 'quiesced'): DriverStopObservation {
  return {
    observedAt: '2026-11-27T00:00:00.000Z',
    work,
    pending: work === 'quiesced' ? [] : ['driver:eventloop_iteration'],
    failures: [],
    recoveryRefs: [],
  };
}

function sessionWork(): AssemblyStopObservation {
  return {
    observedAt: '2026-11-27T00:00:00.000Z',
    work: 'quiesced',
    pending: [],
    owners: [],
    resources: [{ resource: 'llm', state: 'held' }],
    failures: [],
  };
}

function auditFixture(finalOutcomes: AuditWriteOutcome[] = []) {
  const entries: [string, ...(string | number)[]][] = [];
  const errors: string[] = [];
  const write = vi.fn<ConfirmedAuditLog['write']>((type, ...cols) => {
    entries.push([type, ...cols]);
    return type === 'daemon_shutdown_final_observation'
      ? finalOutcomes.shift() ?? { kind: 'durable' }
      : { kind: 'durable' };
  });
  const disposeWithOutcome = vi.fn<ConfirmedAuditLog['disposeWithOutcome']>(() => ({ observations: [] }));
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
  return { audit, entries, errors, write, disposeWithOutcome };
}

function sessionFixture() {
  const requested = sessionWork();
  const final: AssemblyDisposeOutcome = {
    ...requested,
    resources: [{ resource: 'llm', state: 'closed' }],
    kind: 'complete',
  };
  return {
    requestDispose: vi.fn(() => ({ snapshot: () => requested, completion: Promise.resolve(requested) })),
    dispose: vi.fn(async () => final),
  };
}

function driverFixture() {
  const completion = deferred<DriverStopObservation>();
  let current = driverWork('active');
  const requestStop = vi.fn(() => ({
    snapshot: () => current,
    completion: completion.promise,
  }));
  return {
    driver: {
      promise: Promise.resolve(),
      stop: vi.fn(),
      requestStop,
    },
    requestStop,
    complete(work = driverWork()) {
      current = work;
      completion.resolve(work);
    },
  };
}

function coordinatorFixture(options: {
  finalOutcomes?: AuditWriteOutcome[];
  budget?: ShutdownBudget;
} = {}) {
  const audit = auditFixture(options.finalOutcomes);
  const driver = driverFixture();
  const session = sessionFixture();
  const errors: string[] = [];
  const exit = vi.fn(async () => ({ kind: 'published' }));
  const coordinator = createShutdownCoordinator({
    instances: { ...session, auditWriter: audit.audit },
    driver: () => driver.driver,
    generation: 'generation-j',
    exit,
    reportError: message => { errors.push(message); },
    shutdownId: 'shutdown-j',
  });
  return { audit, driver, session, errors, exit, coordinator };
}

async function flushMicrotasks(count = 8): Promise<void> {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

function runtimeWork(): RuntimeStopObservation {
  return {
    observedAt: '2026-11-27T00:00:00.000Z',
    work: 'quiesced',
    pending: [],
    failures: [],
    recoveryRefs: [],
    dialogJoin: 'none',
    tasks: {
      observedAt: '2026-11-27T00:00:00.000Z',
      phase: 'quiesced',
      work: 'quiesced',
      pending: [],
      failures: [],
      recoveryRefs: [],
    },
    contractClose: { alreadyClosed: false, failures: [] },
    llm: { resource: 'llm', state: 'held' },
  };
}

function runtimeOutcome(): RuntimeStopOutcome {
  return { ...runtimeWork(), llm: { resource: 'llm', state: 'closed' }, kind: 'complete' };
}

function realSessionFixture(runtimeCompletion?: Promise<RuntimeStopObservation>) {
  const pending: RuntimeStopObservation = runtimeCompletion === undefined
    ? runtimeWork()
    : { ...runtimeWork(), work: 'active', pending: ['runtime:accepted-work'] };
  let current = pending;
  const runtime = {
    requestStop: vi.fn(() => ({
      snapshot: () => current,
      completion: (runtimeCompletion ?? Promise.resolve(current)).then(observation => {
        current = observation;
        return observation;
      }),
    })),
    stop: vi.fn(async () => runtimeOutcome()),
  };
  const streamWriter = { close: vi.fn() };
  const session = createDisassemblySession({
    runtime,
    streamWriter,
    auditWriter: { write: vi.fn() },
  });
  return { session, runtime, streamWriter };
}

describe('Phase 2257 J: daemon shutdown composition', () => {
  it('J1: signal/crash/fatal reentry joins one fixed budget and one final dispose', async () => {
    const fixture = coordinatorFixture();
    const first = fixture.coordinator.request('SIGTERM', { kind: 'deadline', timeoutMs: DAEMON_SHUTDOWN_DEADLINE_MS });
    const second = fixture.coordinator.request('uncaughtException', { kind: 'deadline', timeoutMs: DAEMON_CRASH_SHUTDOWN_DEADLINE_MS });
    const third = fixture.coordinator.request('loop_fatal_exhausted', { kind: 'deadline', timeoutMs: DAEMON_CRASH_SHUTDOWN_DEADLINE_MS });

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(first.snapshot().budget).toMatchObject({ kind: 'deadline', timeoutMs: DAEMON_SHUTDOWN_DEADLINE_MS });
    expect(first.snapshot().causes).toEqual(['SIGTERM', 'uncaughtException', 'loop_fatal_exhausted']);
    expect(fixture.driver.requestStop).toHaveBeenCalledTimes(1);
    expect(fixture.audit.entries.filter(entry => entry[0] === 'daemon_shutdown_started')).toHaveLength(1);
    expect(fixture.session.requestDispose).toHaveBeenCalledTimes(1);
    expect(fixture.session.dispose).not.toHaveBeenCalled();

    fixture.driver.complete();
    const results = await Promise.all([first.completion, second.completion, third.completion]);
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
    expect(fixture.session.dispose).toHaveBeenCalledTimes(1);
    expect(fixture.exit).toHaveBeenCalledTimes(1);
    expect(fixture.audit.disposeWithOutcome).toHaveBeenCalledTimes(1);
  });

  it('J2: real assembly requests session work immediately but waits for driver finally before final release', async () => {
    const audit = auditFixture();
    const driver = driverFixture();
    const real = realSessionFixture();
    const coordinator = createShutdownCoordinator({
      instances: { ...real.session, auditWriter: audit.audit },
      driver: () => driver.driver,
      generation: 'generation-j2',
      exit: async () => undefined,
      reportError: () => { throw new Error('unexpected persistence error'); },
    });

    const handle = coordinator.request('SIGTERM', { kind: 'deadline', timeoutMs: DAEMON_SHUTDOWN_DEADLINE_MS });
    await flushMicrotasks();
    expect(real.runtime.requestStop).toHaveBeenCalledTimes(1);
    expect(real.runtime.stop).not.toHaveBeenCalled();
    expect(real.streamWriter.close).not.toHaveBeenCalled();

    driver.complete();
    const result = await handle.completion;
    expect(result.summary.driver.work).toBe('quiesced');
    expect(real.runtime.stop).toHaveBeenCalledTimes(1);
    expect(real.streamWriter.close).toHaveBeenCalledTimes(1);
    expect(result.summary.session).toMatchObject({ kind: 'complete' });
  });

  it.each([30_000, 5_000])('J3: %sms deadline retains pending/held facts and late completion is consumed', async timeoutMs => {
    vi.useFakeTimers();
    try {
      const audit = auditFixture();
      const driver = driverFixture();
      const runtimeCompletion = deferred<RuntimeStopObservation>();
      const real = realSessionFixture(runtimeCompletion.promise);
      const errors: string[] = [];
      const coordinator = createShutdownCoordinator({
        instances: { ...real.session, auditWriter: audit.audit },
        driver: () => driver.driver,
        generation: 'generation-j3',
        exit: async () => undefined,
        reportError: message => { errors.push(message); },
      });

      const handle = coordinator.request('SIGTERM', { kind: 'deadline', timeoutMs });
      driver.complete();
      await vi.advanceTimersByTimeAsync(timeoutMs);
      const result = await handle.completion;
      expect(result.summary.state).toBe('deadline');
      expect(result.summary.pending).toEqual(expect.arrayContaining(['runtime:accepted-work']));
      expect(result.summary.resources).toContainEqual({ resource: 'llm', state: 'held' });
      expect(real.runtime.stop).not.toHaveBeenCalled();
      expect(real.streamWriter.close).not.toHaveBeenCalled();

      runtimeCompletion.resolve(runtimeWork());
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
      expect(real.runtime.stop).toHaveBeenCalledTimes(1);
      expect(real.streamWriter.close).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);
      expect(handle.snapshot()).toBe(result.summary);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { outcome: { kind: 'durable' } as AuditWriteOutcome, expected: 'append+sync confirmed' },
    {
      outcome: {
        kind: 'committed_with_retention_failure',
        path: '/audit.tsv', row: 'row-j', error: new Error('rotation failed'),
        failures: [{ stage: 'size_rotation', path: '/audit.tsv', error: new Error('rotation failed') }],
      } as AuditWriteOutcome,
      expected: 'row durable',
    },
    {
      outcome: {
        kind: 'committed_platform_limited', path: '/audit.tsv', row: 'row-j', error: new Error('sync failed'),
      } as AuditWriteOutcome,
      expected: 'sync unconfirmed',
    },
    {
      outcome: {
        kind: 'pending_fallback', path: '/audit.tsv', row: 'row-j', error: new Error('append failed'),
      } as AuditWriteOutcome,
      expected: 'fallback pending',
    },
  ])('J4: consumes final write $outcome.kind without losing the original close failure', async ({ outcome, expected }) => {
    const fixture = coordinatorFixture({ finalOutcomes: [outcome] });
    fixture.coordinator.recordFailure('post_assemble:runtime', new Error('original init failure'));
    const handle = fixture.coordinator.request('post_assemble_failure:runtime', { kind: 'existing_unbounded' });
    fixture.driver.complete();
    const result = await handle.completion;

    expect(result.finalWrite.outcome).toBe(outcome);
    expect(result.summary.failures).toContainEqual({
      stage: 'post_assemble:runtime', error: 'original init failure',
    });
    if (outcome.kind === 'durable') expect(fixture.errors).toEqual([]);
    else expect(fixture.errors.join('\n')).toContain(expected);
    if (outcome.kind === 'committed_with_retention_failure') {
      expect(result.finalWrite.outcome.kind).toBe('committed_with_retention_failure');
      expect(fixture.errors.join('\n')).toContain('rotation failed');
    }
  });

  it('J4: disposeWithOutcome throw is reported and does not reject shutdown completion', async () => {
    const fixture = coordinatorFixture();
    fixture.audit.disposeWithOutcome.mockImplementation(() => { throw new Error('flush boom'); });
    const handle = fixture.coordinator.request('SIGTERM', { kind: 'deadline', timeoutMs: DAEMON_CRASH_SHUTDOWN_DEADLINE_MS });
    fixture.driver.complete();
    const result = await handle.completion;
    expect(result.auditDispose).toMatchObject({ kind: 'threw' });
    expect(fixture.errors.join('\n')).toContain('flush boom');
    expect(result.summary.firstCause).toBe('SIGTERM');
  });

  it('J5: real driver fatal callback joins without waiting for its own loop promise or its 5s deadline', async () => {
    vi.useFakeTimers();
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    const agentDir = path.join(os.tmpdir(), `daemon-shutdown-j5-${randomUUID()}`);
    fs.mkdirSync(path.join(agentDir, 'inbox', 'pending'), { recursive: true });
    try {
      const audit = auditFixture();
      const session = sessionFixture();
      let driver: ReturnType<typeof startDaemonLoop> | null = null;
      let fatalResult: unknown;
      const coordinator = createShutdownCoordinator({
        instances: { ...session, auditWriter: audit.audit },
        driver: () => driver,
        generation: 'generation-j5',
        exit: async () => undefined,
      });
      const eventLoop = {
        run: vi.fn(async () => { throw new Error('fatal'); }),
        abort: vi.fn(),
      } as unknown as EventLoop;
      const watcher: Watcher = {
        close: vi.fn(async () => {}),
        isActive: () => true,
        getPath: () => agentDir,
      };
      driver = startDaemonLoop({
        fsFactory: baseDir => new NodeFileSystem({ baseDir }),
        eventLoop,
        agentDir,
        clawId: 'test-claw',
        label: '[test daemon]',
        audit: audit.audit,
        createWatcher: (() => watcher) as WatcherFactory,
        onFatalExhausted: async () => {
          fatalResult = await coordinator.request('loop_fatal_exhausted', { kind: 'deadline', timeoutMs: DAEMON_CRASH_SHUTDOWN_DEADLINE_MS }).completion;
        },
      });
      await vi.advanceTimersByTimeAsync(3_000);
      await driver.promise;
      expect(fatalResult).toMatchObject({ summary: { state: 'completed', firstCause: 'loop_fatal_exhausted' } });
      expect(session.dispose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it('J6: next-process summary decode keeps owner recovery refs; missing/corrupt evidence stays unknown', async () => {
    const audit = auditFixture();
    const driver = driverFixture();
    const unknownOwner: AssemblyDisposeOutcome = {
      observedAt: '2026-11-27T00:00:00.000Z',
      kind: 'blocked',
      work: 'unknown',
      pending: ['runtime:turn-7'],
      owners: [{
        owner: 'runtime', phase: 'completion', observedAt: '2026-11-27T00:00:00.000Z',
        work: 'unknown', pending: ['runtime:turn-7'], failures: [], recoveryRefs: ['runtime:artifact:turn-7'],
      }],
      resources: [{ resource: 'llm', state: 'held' }],
      failures: [],
    };
    const session = {
      requestDispose: vi.fn(() => {
        const requested: AssemblyStopObservation = unknownOwner;
        return { snapshot: () => requested, completion: Promise.resolve(requested) };
      }),
      dispose: vi.fn(async () => unknownOwner),
    };
    const coordinator = createShutdownCoordinator({
      instances: { ...session, auditWriter: audit.audit },
      driver: () => driver.driver,
      generation: 'generation-j6',
      exit: async () => undefined,
    });
    const handle = coordinator.request('SIGTERM', { kind: 'deadline', timeoutMs: DAEMON_CRASH_SHUTDOWN_DEADLINE_MS });
    driver.complete();
    const result = await handle.completion;

    const finalEntry = audit.entries.find(entry => entry[0] === 'daemon_shutdown_final_observation');
    const summaryColumn = finalEntry?.find(col => typeof col === 'string' && col.startsWith('summary='));
    expect(summaryColumn).toBeDefined();
    const decoded = decodeDaemonShutdownSummary(String(summaryColumn).slice('summary='.length));
    expect(decoded).toMatchObject({ kind: 'ok' });
    if (decoded.kind === 'ok') {
      expect(decoded.summary.owners.find(owner => owner.owner === 'runtime')?.recoveryRefs)
        .toContain('runtime:artifact:turn-7');
      expect(decoded.summary.session).toMatchObject({ kind: 'blocked', work: 'unknown' });
    }
    expect(decodeDaemonShutdownSummary('')).toMatchObject({ kind: 'unknown' });
    expect(decodeDaemonShutdownSummary('{broken')).toMatchObject({ kind: 'unknown' });
    expect(decodeDaemonShutdownSummary('{}')).toMatchObject({ kind: 'unknown' });
    expect(decodeDaemonShutdownSummary(JSON.stringify({ ...result.summary, owners: [null] })))
      .toMatchObject({ kind: 'unknown' });

    // Owner artifacts are read through their real owner API, not through the
    // navigation summary. Missing/corrupt artifacts cannot mint a terminal state.
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    const artifactDir = path.join(os.tmpdir(), `daemon-shutdown-j6-${randomUUID()}`);
    fs.mkdirSync(artifactDir, { recursive: true });
    try {
      const artifactFs = new NodeFileSystem({ baseDir: artifactDir });
      expect(readDaemonTurnState(artifactFs)).toEqual({ kind: 'missing' });
      artifactFs.writeAtomicSync(DAEMON_TURN_STATE_FILE, '{broken');
      expect(readDaemonTurnState(artifactFs)).toMatchObject({ kind: 'corrupt' });
      expect(result.summary.session).toMatchObject({ kind: 'blocked', work: 'unknown' });
    } finally {
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
  });
});
