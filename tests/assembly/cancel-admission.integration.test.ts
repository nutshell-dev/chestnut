/**
 * Phase 2262 Step I: real Assembly -> Contract job -> Cron composition.
 * ProcessManager is a controlled capability only; no user daemon is probed,
 * stopped, spawned or restarted. Other Assembly cron jobs are disabled so each
 * tick selects the production executor-supervisor descriptor exclusively.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMotionAddons } from '../../src/assembly/motion-addons.js';
import { createAssemblyRollback } from '../../src/assembly/rollback.js';
import type { CoreInfraOutput } from '../../src/assembly/core-infrastructure.js';
import { assembleConfigApplication } from '../../src/assembly/llm-orchestrator-config.js';
import { snapshotLLMDurableConfig } from '../../src/core/llm-configuration/index.js';
import type { BusinessSysOutput } from '../../src/assembly/business-systems.js';
import { createClawTopology } from '../../src/core/claw-topology/topology.js';
import { CONTRACT_ACTIVE_DIR } from '../../src/core/contract/dirs.js';
import {
  EXECUTOR_SUPERVISOR_CRON_TIMEOUT_MS,
} from '../../src/core/contract/jobs/executor-supervisor/index.js';
import { EXECUTOR_SUPERVISOR_AUDIT_EVENTS as EV } from '../../src/core/contract/jobs/executor-supervisor/audit-events.js';
import {
  SUPERVISOR_RECOVERY_STATE_FILE,
  type SupervisorRecoveryState,
} from '../../src/core/contract/jobs/executor-supervisor/recovery-state.js';
import { CRON_AUDIT_EVENTS } from '../../src/foundation/cron/audit-events.js';
import { CronRunner, type CronJob } from '../../src/foundation/cron/runner.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import type {
  DaemonDir,
  EnsureRunningOutcome,
  ProcessManager,
  SpawnOptions,
  StopProcessOutcome,
} from '../../src/foundation/process-manager/index.js';
import { createToolRegistry } from '../../src/foundation/tools/index.js';
import type { Runtime } from '../../src/core/runtime/index.js';
import { aliveLiveness, absentLiveness } from '../helpers/liveness-fixtures.js';
import { buildTestGlobalConfig } from '../helpers/global-config.js';
import { createTrackedTempDirSync } from '../utils/temp.js';

function llmApplication(fs: FileSystem) {
  const raw = {
    primary: {
      entry_id: '7f0b9273-38f2-4d5b-9f82-4a32853d228e',
      provider_id: 'custom:anthropic',
      api_format: 'anthropic',
      auth_profile: 'api_key',
      api_key: 'unused',
      model: 'mock',
      base_url: 'https://provider.example.test',
    },
    retry_attempts: 1,
    retry_delay_ms: 0,
  } as const;
  const global = buildTestGlobalConfig({ llm: raw });
  const snapshot = snapshotLLMDurableConfig({
    ...global,
    raw,
    revision: { id: '1', revision: 1 },
  });
  return assembleConfigApplication(snapshot, {
    events: { emit: () => {} },
    providerFactory: { create: () => { throw new Error('unused'); } },
    lifecycle: { mode: 'durable', fs },
  });
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type SupervisorProcessPorts = Pick<
  ProcessManager,
  'liveness' | 'stop' | 'ensureRunning' | 'requestRunMode' | 'inspectLifecycle' | 'stopGeneration'
>;

interface AuditRecord {
  readonly event: string;
  readonly cols: string[];
}

interface Gate {
  readonly started: Deferred<void>;
  readonly release: Deferred<void>;
}

interface FixtureOptions {
  readonly clawIds?: readonly string[];
  readonly recoveryStates?: Readonly<Record<string, SupervisorRecoveryState>>;
  readonly liveness?: SupervisorProcessPorts['liveness'];
  readonly stop?: SupervisorProcessPorts['stop'];
  readonly ensureRunning?: SupervisorProcessPorts['ensureRunning'];
  readonly requestRunMode?: SupervisorProcessPorts['requestRunMode'];
  readonly inspectLifecycle?: SupervisorProcessPorts['inspectLifecycle'];
  readonly stopGeneration?: SupervisorProcessPorts['stopGeneration'];
  readonly loadGate?: Gate;
  readonly clearGate?: Gate;
  readonly writeError?: { readonly clawId: string; readonly error: Error };
  readonly clearError?: { readonly clawId: string; readonly error: Error };
  readonly auditError?: { readonly event: string; readonly clawId: string; readonly error: Error };
  readonly onAudit?: (event: string, cols: readonly string[]) => void;
  readonly heartbeatTs?: number;
  readonly onHeartbeatRead?: () => void;
}

function recoveryState(status: SupervisorRecoveryState['status'], nextAttemptAt = 0): SupervisorRecoveryState {
  return {
    schema_version: 1,
    claw_id: 'clawA',
    intent: 'restart',
    attempt: 2,
    first_failed_at: 0,
    last_failed_at: 0,
    next_attempt_at: nextAttemptAt,
    circuit: 'closed',
    last_error: 'previous controlled failure',
    status,
  };
}

const fixtures: Array<Awaited<ReturnType<typeof createAssemblyFixture>>> = [];
let previousRoot: string | undefined;

beforeEach(() => {
  previousRoot = process.env.CHESTNUT_ROOT;
});

afterEach(async () => {
  vi.useRealTimers();
  for (const fixture of fixtures.splice(0)) {
    for (const release of fixture.cleanup.splice(0)) release();
    await fixture.addons.cronRunner?.requestStop().completion;
    await fixture.addons.gateway?.stop();
    await fixture.addons.disposeContractSystems?.();
    fs.rmSync(fixture.workspaceDir, { recursive: true, force: true });
  }
  if (previousRoot === undefined) delete process.env.CHESTNUT_ROOT;
  else process.env.CHESTNUT_ROOT = previousRoot;
  vi.restoreAllMocks();
});

async function createAssemblyFixture(options: FixtureOptions = {}) {
  const workspaceDir = createTrackedTempDirSync('phase2262-assembly-cancel-');
  process.env.CHESTNUT_ROOT = workspaceDir;
  const chestnutRoot = path.join(workspaceDir, '.chestnut');
  const motionDir = path.join(chestnutRoot, 'motion');
  const clawsRoot = path.join(chestnutRoot, 'claws');
  const clawIds = options.clawIds ?? ['clawA'];
  fs.mkdirSync(motionDir, { recursive: true });
  for (const clawId of clawIds) {
    const active = path.join(clawsRoot, clawId, CONTRACT_ACTIVE_DIR, 'contract-1');
    fs.mkdirSync(active, { recursive: true });
    fs.writeFileSync(path.join(active, 'contract.yaml'), `title: ${clawId}\n`);
    const state = options.recoveryStates?.[clawId];
    if (state) {
      const statePath = path.join(clawsRoot, clawId, SUPERVISOR_RECOVERY_STATE_FILE);
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({ ...state, claw_id: clawId }, null, 2));
    }
  }

  const fsFactory = (baseDir: string): FileSystem => {
    const nodeFs = new NodeFileSystem({ baseDir });
    const clawId = path.dirname(baseDir) === clawsRoot ? path.basename(baseDir) : undefined;
    if (clawId === undefined) return nodeFs;

    const read = nodeFs.read.bind(nodeFs);
    nodeFs.read = async relativePath => {
      if (relativePath === SUPERVISOR_RECOVERY_STATE_FILE && options.loadGate) {
        options.loadGate.started.resolve();
        await options.loadGate.release.promise;
      }
      return read(relativePath);
    };
    const writeAtomic = nodeFs.writeAtomic.bind(nodeFs);
    nodeFs.writeAtomic = async (relativePath, content) => {
      if (relativePath === SUPERVISOR_RECOVERY_STATE_FILE && options.writeError?.clawId === clawId) {
        throw options.writeError.error;
      }
      return writeAtomic(relativePath, content);
    };
    const deleteFile = nodeFs.delete.bind(nodeFs);
    nodeFs.delete = async relativePath => {
      if (relativePath === SUPERVISOR_RECOVERY_STATE_FILE) {
        if (options.clearGate) {
          options.clearGate.started.resolve();
          await options.clearGate.release.promise;
        }
        if (options.clearError?.clawId === clawId) throw options.clearError.error;
      }
      return deleteFile(relativePath);
    };
    return nodeFs;
  };

  const audits: AuditRecord[] = [];
  const auditWriter = {
    write: vi.fn((event: string, ...cols: (string | number)[]) => {
      const strings = cols.map(String);
      audits.push({ event, cols: strings });
      if (
        options.auditError?.event === event
        && strings.includes(`claw=${options.auditError.clawId}`)
      ) throw options.auditError.error;
      options.onAudit?.(event, strings);
    }),
  };
  const spawnInputs: Array<{ clawId: string; agentDir: string; chestnutRoot: string }> = [];
  const processManager: SupervisorProcessPorts = {
    liveness: options.liveness ?? vi.fn(() => absentLiveness()),
    stop: options.stop ?? vi.fn(async (): Promise<StopProcessOutcome> => ({
      kind: 'stopped', pid: 4242, via: 'sigterm',
    })),
    ensureRunning: options.ensureRunning ?? vi.fn(async (): Promise<EnsureRunningOutcome> => ({
      kind: 'spawned', pid: 4343,
    })),
    // Phase 2280 C02: explicit first demand commits running before ensure.
    requestRunMode: options.requestRunMode ?? vi.fn(async () => ({
      kind: 'committed' as const,
      requestId: 'request-1',
      intent: { revision: 1, mode: 'running' as const, requestId: 'request-1' },
      targetGenerationId: null,
      evidenceId: 'intent:1',
    })),
    // No generation id keeps the legacy stop fallback for these composition
    // tests; the dedicated bindings test covers exact-generation replacement.
    inspectLifecycle: options.inspectLifecycle ?? vi.fn(() => ({
      observedAt: new Date().toISOString(),
      revision: 1,
      intent: {
        kind: 'known' as const,
        value: { revision: 1, mode: 'running' as const, requestId: 'request-1' },
      },
      process: { kind: 'ready' as const, evidenceId: 'ready:test' },
      admission: { kind: 'waiting' as const, evidenceId: 'intent:1:running' },
    })),
    stopGeneration: options.stopGeneration ?? vi.fn(async (): Promise<StopProcessOutcome> => ({
      kind: 'stopped', pid: 4242, via: 'sigterm',
    })),
  } as unknown as SupervisorProcessPorts;
  const topology = createClawTopology({
    fs: fsFactory(chestnutRoot),
    chestnutRoot,
    motionDir: 'motion',
  });
  const core = {
    systemFs: fsFactory(motionDir),
    parentFs: fsFactory(chestnutRoot),
    auditWriter,
    llmApplication: llmApplication(fsFactory(motionDir)),
    llm: {},
    toolTimeoutMs: 30_000, // time-fixture: CoreInfraOutput payload, not an independent wait budget
    toolRegistry: createToolRegistry(),
    fsFactory,
    processManager,
    topology,
    chestnutRoot,
  } as unknown as CoreInfraOutput;
  const taskSystem = {
    requestShutdown: vi.fn(),
    schedule: vi.fn(),
  };
  const business = {
    inboxReader: {},
    taskSystem,
    prepareSubagentInput: vi.fn(),
    selfInbox: {},
  } as unknown as BusinessSysOutput;
  const runtime = { abort: vi.fn() } as unknown as Runtime;
  const captured: { jobs?: CronJob[] } = {};
  vi.spyOn(CronRunner.prototype, 'start').mockImplementation(function (this: CronRunner) {
    captured.jobs = (this as unknown as { jobs: CronJob[] }).jobs;
  });
  const globalConfig = buildTestGlobalConfig({
    cron: { enabled: true, tick_interval_ms: 60_000 },
    motion: { heartbeat_interval_ms: 0 },
  });
  const staleTimeout = globalConfig.cron.jobs.executor_supervisor.heartbeat_stale_timeout_ms;
  const heartbeatTs = options.heartbeatTs ?? (Date.now() - staleTimeout - 1);
  const addons = await createMotionAddons({
    core,
    business,
    runtime,
    config: {
      identity: 'motion',
      clawId: 'motion',
      clawDir: motionDir,
      executorDaemonProtocol: {
        createSpawnOptions: (input: { clawId: string; agentDir: string; chestnutRoot: string }): SpawnOptions => {
          spawnInputs.push(input);
          return {
            command: 'controlled-node',
            args: ['controlled-daemon.js'],
            logFile: path.join(motionDir, 'controlled-executor.log'),
          };
        },
        readHeartbeat: () => {
          options.onHeartbeatRead?.();
          return {
            kind: 'ok' as const,
            ts: heartbeatTs,
            pid: 4242,
            generationId: 'generation',
            startTime: 'start',
          };
        },
      },
      globalConfig,
    },
    streamWriter: {} as never,
    snapshot: {} as never,
    rollback: createAssemblyRollback(() => {}),
  });
  const supervisor = captured.jobs?.find(job => job.name === 'executor-supervisor');
  if (!addons.cronRunner || !supervisor) throw new Error('Assembly did not create executor-supervisor Cron job');
  for (const job of captured.jobs ?? []) job.enabled = job === supervisor;

  const fixture = {
    workspaceDir,
    chestnutRoot,
    motionDir,
    clawsRoot,
    addons,
    runner: addons.cronRunner,
    supervisor,
    processManager,
    taskSystem,
    runtime,
    audits,
    spawnInputs,
    heartbeatTs,
    staleTimeout,
    cleanup: [] as Array<() => void>,
  };
  if (options.loadGate) fixture.cleanup.push(() => options.loadGate!.release.resolve());
  if (options.clearGate) fixture.cleanup.push(() => options.clearGate!.release.resolve());
  fixtures.push(fixture);
  return fixture;
}

function staleLiveness(): SupervisorProcessPorts['liveness'] {
  return vi.fn(() => aliveLiveness(4242, 'start', 'generation'));
}

describe('Phase 2262 Step I: Assembly cancel-admission composition', () => {
  it('S06: real Assembly Cron consumes independent PM ports without restart/no-op bypass', async () => {
    const ensured = deferred<void>();
    const fixture = await createAssemblyFixture({
      onAudit: event => { if (event === EV.ENSURED) ensured.resolve(); },
    });

    fixture.runner.tick();
    await ensured.promise;
    expect(await fixture.runner.requestStop().completion).toMatchObject({
      work: 'quiesced', pending: [], failures: [],
    });

    expect(vi.mocked(fixture.processManager.stop)).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.processManager.ensureRunning)).toHaveBeenCalledTimes(1);
    expect('restartDaemon' in fixture.processManager).toBe(false);
    expect('restart' in fixture.processManager).toBe(false);
    expect(fixture.spawnInputs).toEqual([{
      clawId: 'clawA',
      agentDir: path.join(fixture.clawsRoot, 'clawA'),
      chestnutRoot: fixture.chestnutRoot,
    }]);
    expect(vi.mocked(fixture.processManager.ensureRunning).mock.calls[0]).toEqual([
      path.join(fixture.clawsRoot, 'clawA'),
      {
        command: 'controlled-node',
        args: ['controlled-daemon.js'],
        logFile: path.join(fixture.motionDir, 'controlled-executor.log'),
      },
    ]);
  });

  it.each([
    { branch: 'stale', makeLiveness: staleLiveness },
    { branch: 'absent', makeLiveness: () => vi.fn(() => absentLiveness()) },
  ])('S02: $branch recovery.load await + real Cron stop admits no new PM action', async ({ makeLiveness }) => {
    const loadGate = { started: deferred<void>(), release: deferred<void>() };
    const fixture = await createAssemblyFixture({
      liveness: makeLiveness(),
      loadGate,
    });

    fixture.runner.tick();
    await loadGate.started.promise;
    const handle = fixture.runner.requestStop();
    expect(handle.snapshot()).toMatchObject({
      work: 'active',
      pending: [expect.stringContaining('job=executor-supervisor;run_key=')],
    });

    loadGate.release.resolve();
    expect(await handle.completion).toMatchObject({ work: 'quiesced', pending: [], failures: [] });
    expect(vi.mocked(fixture.processManager.liveness)).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.processManager.stop)).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.processManager.ensureRunning)).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'real clock', advance: undefined },
    { label: 'fixed clock', advance: 0 },
    { label: 'read advances 1ms', advance: 1 },
  ])('S04: $label cancellation after controlled stop still finishes ensure and durable recovery settlement', async ({ advance }) => {
    let clockNow = 1_800_000_000_000;
    if (advance !== undefined) vi.spyOn(Date, 'now').mockImplementation(() => clockNow);
    const onHeartbeatRead = vi.fn(() => { if (advance !== undefined) clockNow += advance; });
    const stopResult = deferred<StopProcessOutcome>();
    const stopStarted = deferred<void>();
    const ensureResult = deferred<EnsureRunningOutcome>();
    const ensureStarted = deferred<void>();
    const clearGate = { started: deferred<void>(), release: deferred<void>() };
    const stop: SupervisorProcessPorts['stop'] = vi.fn(async () => {
      stopStarted.resolve();
      return stopResult.promise;
    });
    const ensureRunning: SupervisorProcessPorts['ensureRunning'] = vi.fn(async () => {
      ensureStarted.resolve();
      return ensureResult.promise;
    });
    const fixture = await createAssemblyFixture({
      liveness: staleLiveness(),
      onHeartbeatRead,
      stop,
      ensureRunning,
      clearGate,
      recoveryStates: { clawA: recoveryState('retrying') },
    });
    fixture.cleanup.push(
      () => stopResult.resolve({ kind: 'stopped', pid: 4242, via: 'sigterm' }),
      () => ensureResult.resolve({ kind: 'spawned', pid: 4343 }),
    );

    fixture.runner.tick();
    // Fail at the wrong branch instead of waiting for a stop that cannot happen.
    const firstGate = await Promise.race([
      stopStarted.promise.then(() => 'stop'),
      clearGate.started.promise.then(() => 'clear'),
    ]);
    expect(firstGate).toBe('stop');
    expect(onHeartbeatRead).toHaveBeenCalledTimes(1);
    if (advance !== undefined) expect(clockNow).toBe(1_800_000_000_000 + advance);
    const staleAudit = fixture.audits.find(record => record.event === EV.HEARTBEAT_STALE);
    expect(staleAudit).toBeDefined();
    const observedAt = Number(staleAudit!.cols.find(col => col.startsWith('observed_at='))!.split('=')[1]);
    expect(observedAt - fixture.heartbeatTs).toBeGreaterThan(fixture.staleTimeout);
    expect(staleAudit!.cols).toEqual(expect.arrayContaining([
      `heartbeat_ts=${fixture.heartbeatTs}`, `stale_timeout_ms=${fixture.staleTimeout}`,
    ]));
    const handle = fixture.runner.requestStop();
    expect(vi.mocked(fixture.processManager.ensureRunning)).not.toHaveBeenCalled();

    stopResult.resolve({ kind: 'stopped', pid: 4242, via: 'sigterm' });
    await ensureStarted.promise;
    expect(handle.snapshot().work).toBe('active');
    ensureResult.resolve({ kind: 'spawned', pid: 4343 });
    await clearGate.started.promise;

    const statePath = path.join(fixture.clawsRoot, 'clawA', SUPERVISOR_RECOVERY_STATE_FILE);
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8'))).toMatchObject({
      claw_id: 'clawA', attempt: 2, status: 'action_succeeded',
    });
    expect(handle.snapshot().work).toBe('active');

    clearGate.release.resolve();
    expect(await handle.completion).toMatchObject({ work: 'quiesced', pending: [], failures: [] });
    expect(fs.existsSync(statePath)).toBe(false);
    expect(vi.mocked(fixture.processManager.stop)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fixture.processManager.ensureRunning)).toHaveBeenCalledTimes(1);
  });

  it('S04 healthy boundary: matching live heartbeat clears recovery without stop or ensure', async () => {
    let clockNow = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clockNow);
    const staleTimeout = buildTestGlobalConfig().cron.jobs.executor_supervisor.heartbeat_stale_timeout_ms;
    const clearGate = { started: deferred<void>(), release: deferred<void>() };
    const onHeartbeatRead = vi.fn(() => { clockNow += 1; });
    const fixture = await createAssemblyFixture({
      liveness: staleLiveness(),
      heartbeatTs: clockNow - staleTimeout,
      onHeartbeatRead,
      clearGate,
      recoveryStates: { clawA: recoveryState('retrying') },
    });
    fixture.runner.tick();
    await clearGate.started.promise;
    expect(onHeartbeatRead).toHaveBeenCalledTimes(1);
    expect(clockNow).toBe(1_800_000_000_001);
    expect(fixture.processManager.stop).not.toHaveBeenCalled();
    expect(fixture.processManager.stopGeneration).not.toHaveBeenCalled();
    expect(fixture.processManager.ensureRunning).not.toHaveBeenCalled();
    expect(fixture.audits.some(record => record.event === EV.HEARTBEAT_STALE)).toBe(false);
    const statePath = path.join(fixture.clawsRoot, 'clawA', SUPERVISOR_RECOVERY_STATE_FILE);
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8'))).toMatchObject({ status: 'retrying', attempt: 2 });
    const handle = fixture.runner.requestStop();
    expect(handle.snapshot().work).toBe('active');
    clearGate.release.resolve();
    expect(await handle.completion).toMatchObject({ work: 'quiesced', pending: [], failures: [] });
    expect(fs.existsSync(statePath)).toBe(false);
    expect(fixture.audits).toContainEqual(expect.objectContaining({
      event: EV.RECOVERY_CLEARED,
      cols: expect.arrayContaining(['reason=observed_healthy']),
    }));
  });

  it('S07: real Cron retains multi-claw action/storage/audit/clear failures after all admitted work settles', async () => {
    const actionError = new Error('assembly action original');
    const storageError = new Error('assembly storage original');
    const auditError = new Error('assembly audit original');
    const clearError = new Error('assembly clear original');
    const otherEnsure = deferred<EnsureRunningOutcome>();
    const otherStarted = deferred<void>();
    let otherFinished = false;
    const ensureRunning: SupervisorProcessPorts['ensureRunning'] = vi.fn(async (daemonDir: DaemonDir) => {
      if (path.basename(daemonDir) === 'clawA') throw actionError;
      otherStarted.resolve();
      const outcome = await otherEnsure.promise;
      otherFinished = true;
      return outcome;
    });
    const fixture = await createAssemblyFixture({
      clawIds: ['clawA', 'clawB'],
      ensureRunning,
      recoveryStates: { clawB: { ...recoveryState('retrying'), claw_id: 'clawB', intent: 'ensure' } },
      writeError: { clawId: 'clawA', error: storageError },
      clearError: { clawId: 'clawB', error: clearError },
      auditError: { event: EV.START_FAILED, clawId: 'clawA', error: auditError },
    });
    fixture.cleanup.push(() => otherEnsure.resolve({ kind: 'spawned', pid: 4545 }));

    fixture.runner.tick();
    await otherStarted.promise;
    const handle = fixture.runner.requestStop();
    expect(otherFinished).toBe(false);
    otherEnsure.resolve({ kind: 'spawned', pid: 4545 });
    const final = await handle.completion;

    expect(final).toMatchObject({ work: 'quiesced', pending: [] });
    expect(otherFinished).toBe(true);
    const failure = final.failures.find(candidate => candidate.stage === 'handler');
    for (const text of [
      actionError.message,
      storageError.message,
      auditError.message,
      clearError.message,
      'stage=ensure',
      'stage=recovery.save',
      'stage=recovery.clear',
      `audit.${EV.START_FAILED}`,
      'owner=Contract',
    ]) expect(failure?.error).toContain(text);
    const cronError = fixture.audits.find(record => record.event === CRON_AUDIT_EVENTS.JOB_ERROR);
    expect(cronError?.cols.join(' ')).toContain(actionError.message);
    expect(cronError?.cols.join(' ')).toContain(storageError.message);
    expect(cronError?.cols.join(' ')).toContain(auditError.message);
    expect(cronError?.cols.join(' ')).toContain(clearError.message);
    expect(vi.mocked(fixture.processManager.ensureRunning)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fixture.processManager.stop)).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(
      path.join(fixture.clawsRoot, 'clawB', SUPERVISOR_RECOVERY_STATE_FILE),
      'utf8',
    ))).toMatchObject({ claw_id: 'clawB', status: 'action_succeeded' });
  });

  it('S18: job-local timeout gates new actions without shutting down ATS or Runtime', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00.000Z') });
    const loadGate = { started: deferred<void>(), release: deferred<void>() };
    const lateSettled = deferred<void>();
    const fixture = await createAssemblyFixture({
      liveness: staleLiveness(),
      loadGate,
      onAudit: event => { if (event === CRON_AUDIT_EVENTS.JOB_LATE_SETTLED) lateSettled.resolve(); },
    });

    fixture.runner.tick();
    await loadGate.started.promise;
    await vi.advanceTimersByTimeAsync(EXECUTOR_SUPERVISOR_CRON_TIMEOUT_MS);
    expect(fixture.audits).toContainEqual(expect.objectContaining({
      event: CRON_AUDIT_EVENTS.HANDLER_TIMEOUT,
      cols: expect.arrayContaining([`timeout_ms=${EXECUTOR_SUPERVISOR_CRON_TIMEOUT_MS}`]),
    }));
    expect(fixture.taskSystem.requestShutdown).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.runtime.abort)).not.toHaveBeenCalled();

    loadGate.release.resolve();
    await lateSettled.promise;
    expect(vi.mocked(fixture.processManager.liveness)).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.processManager.stop)).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.processManager.ensureRunning)).not.toHaveBeenCalled();
    expect(await fixture.runner.requestStop().completion).toMatchObject({
      work: 'quiesced', pending: [], failures: [],
    });
    expect(fixture.taskSystem.requestShutdown).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.runtime.abort)).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'retrying' as const, observedEvent: EV.RECOVERY_DEFERRED },
    { status: 'action_succeeded' as const, observedEvent: EV.RECOVERY_CLEARED },
  ])('S18: full Motion-addons stop rereads $status recovery without replaying a completed action', async ({
    status,
    observedEvent,
  }) => {
    const observed = deferred<void>();
    const fixture = await createAssemblyFixture({
      liveness: staleLiveness(),
      recoveryStates: {
        clawA: recoveryState(status, status === 'retrying' ? Number.MAX_SAFE_INTEGER : 0),
      },
      onAudit: event => { if (event === observedEvent) observed.resolve(); },
    });

    fixture.runner.tick();
    await observed.promise;
    const cronFinal = await fixture.runner.requestStop().completion;
    const gatewayFinal = await fixture.addons.gateway!.stop();
    const contractsFinal = await fixture.addons.disposeContractSystems!();

    expect(cronFinal).toMatchObject({ work: 'quiesced', pending: [], failures: [] });
    expect(gatewayFinal).toMatchObject({ work: 'quiesced', pending: [] });
    expect(contractsFinal).toEqual({ kind: 'complete' });
    expect(vi.mocked(fixture.processManager.liveness)).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.processManager.stop)).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.processManager.ensureRunning)).not.toHaveBeenCalled();
    const statePath = path.join(fixture.clawsRoot, 'clawA', SUPERVISOR_RECOVERY_STATE_FILE);
    if (status === 'retrying') {
      expect(JSON.parse(fs.readFileSync(statePath, 'utf8'))).toMatchObject({ status: 'retrying' });
    } else {
      expect(fs.existsSync(statePath)).toBe(false);
      expect(fixture.audits).toContainEqual(expect.objectContaining({
        event: EV.RECOVERY_CLEARED,
        cols: expect.arrayContaining(['reason=pending_clear', 'attempt=2']),
      }));
    }

    fixture.runner.tick();
    expect(vi.mocked(fixture.processManager.stop)).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.processManager.ensureRunning)).not.toHaveBeenCalled();
  });
});
