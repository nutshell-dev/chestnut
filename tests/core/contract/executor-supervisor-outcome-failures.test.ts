import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { CronRunner } from '../../../src/foundation/cron/runner.js';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import { createExecutorSupervisorJob } from '../../../src/core/contract/jobs/executor-supervisor/index.js';
import { runExecutorSupervisorTick } from '../../../src/core/contract/jobs/executor-supervisor/tick.js';
import { EXECUTOR_SUPERVISOR_AUDIT_EVENTS as EV } from '../../../src/core/contract/jobs/executor-supervisor/audit-events.js';
import type {
  SupervisorRecoveryLoad,
  SupervisorRecoveryState,
  SupervisorRecoveryStore,
} from '../../../src/core/contract/jobs/executor-supervisor/recovery-state.js';
import type { ExecutorSupervisorDeps } from '../../../src/core/contract/jobs/executor-supervisor/types.js';
import { CONTRACT_ACTIVE_DIR } from '../../../src/core/contract/dirs.js';
import { makeClawId, type ClawId } from '../../../src/foundation/claw-identity/index.js';
import { absentLiveness, aliveLiveness } from '../../helpers/liveness-fixtures.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';

const NOW = 1_800_000_000_000;
const JOB_CONFIG = {
  cron: { jobs: { executor_supervisor: { enabled: true, schedule: 'interval:30s' } } },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function previousState(): SupervisorRecoveryState {
  return {
    schema_version: 1,
    claw_id: 'clawA',
    intent: 'restart',
    attempt: 2,
    first_failed_at: NOW - 60_000,
    last_failed_at: NOW - 60_000,
    next_attempt_at: NOW,
    circuit: 'closed',
    last_error: 'old failure',
    status: 'retrying',
  };
}

describe('Phase 2262 Step B/D: executor-supervisor outcomes and failures', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = createTrackedTempDirSync('executor-supervisor-outcome-');
    for (const clawId of ['clawA', 'clawB']) {
      const active = path.join(rootDir, 'claws', clawId, CONTRACT_ACTIVE_DIR, 'contract-1');
      fs.mkdirSync(active, { recursive: true });
      fs.writeFileSync(path.join(active, 'contract.yaml'), 'title: outcome\n');
    }
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeDeps(overrides: Partial<ExecutorSupervisorDeps> = {}) {
    const audits: Array<{ event: string; cols: string[] }> = [];
    const save = vi.fn(async () => ({ kind: 'durable' as const }));
    const clear = vi.fn(async () => ({ kind: 'cleared' as const }));
    const stopDaemon = vi.fn(async () => ({
      kind: 'failed' as const,
      stage: 'signal' as const,
      reason: 'kill EPERM',
      error: new Error('stop detail'),
    }));
    const ensureDaemon = vi.fn(async () => ({ kind: 'spawned' as const, pid: 4343 }));
    const deps: ExecutorSupervisorDeps = {
      clawTopology: {
        enumerate: () => [makeClawId('clawA')],
        resolve: (clawId: ClawId) => ({ kind: 'local', clawDir: path.join(rootDir, 'claws', clawId as string) }),
      },
      motionClawId: makeClawId('motion'),
      fsFactory: baseDir => new NodeFileSystem({ baseDir }),
      recoveryStateFactory: () => ({
        load: async (): Promise<SupervisorRecoveryLoad> => ({ kind: 'missing' }),
        save,
        clear,
      }),
      audit: { write: (event: string, ...cols: (string | number)[]) => {
        audits.push({ event, cols: cols.map(String) });
      } },
      liveness: () => aliveLiveness(4242, 'start', 'generation'),
      stopDaemon,
      ensureDaemon,
      readHeartbeat: () => ({
        kind: 'ok', ts: NOW - 180_001, pid: 4242,
        generationId: 'generation', startTime: 'start',
      }),
      heartbeatStaleTimeoutMs: 180_000,
      now: () => NOW,
      ...overrides,
    };
    return { deps, audits, save, clear, stopDaemon, ensureDaemon };
  }

  function previousStore(overrides: Partial<SupervisorRecoveryStore> = {}): SupervisorRecoveryStore {
    return {
      load: async () => ({ kind: 'scheduled', state: previousState() }),
      save: async () => ({ kind: 'durable' }),
      clear: async () => ({ kind: 'cleared' }),
      ...overrides,
    };
  }

  it('B1/B2: stop 返回前 ensure=0；typed failed 正常返回后 ensure=1 且保留 stop 事实', async () => {
    const stopping = deferred<Awaited<ReturnType<ExecutorSupervisorDeps['stopDaemon']>>>();
    const stopDaemon = vi.fn(() => stopping.promise);
    const { deps, audits, ensureDaemon } = makeDeps({ stopDaemon });
    const tick = runExecutorSupervisorTick(deps);
    await vi.waitFor(() => expect(stopDaemon).toHaveBeenCalledTimes(1));
    expect(ensureDaemon).not.toHaveBeenCalled();

    stopping.resolve({ kind: 'failed', stage: 'signal', reason: 'kill EPERM', error: 'raw stop' });
    await expect(tick).resolves.toBeUndefined();
    expect(ensureDaemon).toHaveBeenCalledTimes(1);
    expect(audits.find(a => a.event === EV.RESTARTED)?.cols).toEqual(expect.arrayContaining([
      'stop_outcome=failed', 'stop_stage=signal', 'stop_reason=kill EPERM', 'stop_error=raw stop',
      'outcome=spawned',
    ]));
  });

  it('B2/D1: stop rejection 不 ensure；ensure rejection 不覆盖此前 stop typed failed', async () => {
    const stopError = new Error('stop exploded');
    const stopped = makeDeps({ stopDaemon: async () => { throw stopError; } });
    await expect(runExecutorSupervisorTick(stopped.deps)).resolves.toBeUndefined();
    expect(stopped.ensureDaemon).not.toHaveBeenCalled();
    expect(stopped.save).toHaveBeenCalledWith(expect.objectContaining({ last_error: 'stop exploded' }));

    const ensureError = new Error('ensure exploded');
    const ensured = makeDeps({ ensureDaemon: async () => { throw ensureError; } });
    await expect(runExecutorSupervisorTick(ensured.deps)).resolves.toBeUndefined();
    expect(ensured.stopDaemon).toHaveBeenCalledTimes(1);
    expect(ensured.save).toHaveBeenCalledWith(expect.objectContaining({
      last_error: expect.stringMatching(/stop_stage=signal.*ensure exploded/),
    }));
    expect(ensured.audits.find(a => a.event === EV.RESTART_FAILED)?.cols).toEqual(expect.arrayContaining([
      'stop_outcome=failed', 'stop_stage=signal', 'stop_reason=kill EPERM',
    ]));
  });

  it('D2: 成功动作后的 audit 抛错不生成 retry，也不跳过成功屏障与 clear', async () => {
    const auditError = new Error('audit unavailable');
    const stopError = new Error('stop original unavailable');
    const stopDaemon = vi.fn(async () => ({
      kind: 'failed' as const,
      stage: 'signal' as const,
      reason: 'kill EPERM',
      error: stopError,
    }));
    const { deps, save, clear, ensureDaemon, audits } = makeDeps({
      stopDaemon,
      recoveryStateFactory: () => previousStore({ save, clear }),
      audit: { write: (event: string) => {
        if (event === EV.RESTARTED) throw auditError;
      } },
    });
    await expect(runExecutorSupervisorTick(deps)).rejects.toMatchObject({
      errors: expect.arrayContaining([stopError, auditError]),
      message: expect.stringMatching(/restart\.stop .*stop_stage=signal.*stop original unavailable/),
    });
    expect(stopDaemon).toHaveBeenCalledTimes(1);
    expect(ensureDaemon).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ status: 'action_succeeded', attempt: 2 }));
    expect(clear).toHaveBeenCalledTimes(1);
    expect(audits.some(a => a.event === EV.RESTART_FAILED)).toBe(false);
  });

  it('D3: committed_* 的 degraded audit 抛错仍按已提交事实 clear', async () => {
    const auditError = new Error('degraded audit failed');
    const durabilityError = Object.assign(new Error('dir fsync failed'), { code: 'EIO' });
    const { deps, clear, save } = makeDeps({
      recoveryStateFactory: () => previousStore({
        save: async () => ({ kind: 'committed_durability_unknown', error: durabilityError }),
        clear,
      }),
      audit: { write: (event: string) => {
        if (event === EV.RECOVERY_STATE_WRITE_DEGRADED) throw auditError;
      } },
    });
    await expect(runExecutorSupervisorTick(deps)).rejects.toMatchObject({
      errors: expect.arrayContaining([durabilityError, auditError]),
      message: expect.stringMatching(/recovery\.save\.committed_durability_unknown.*dir fsync failed/),
    });
    expect(save).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('D3: rename 前 save 失败不伪造成功屏障，动作与审计事实分别交付', async () => {
    const storageError = new Error('rename failed');
    const auditError = new Error('success audit failed');
    const { deps, clear } = makeDeps({
      recoveryStateFactory: () => previousStore({ save: async () => { throw storageError; } }),
      audit: { write: (event: string) => {
        if (event === EV.RESTARTED) throw auditError;
      } },
    });
    await expect(runExecutorSupervisorTick(deps)).rejects.toMatchObject({
      errors: expect.arrayContaining([storageError, auditError]),
      message: expect.stringMatching(/recovery\.save.*rename failed/),
    });
    expect(clear).not.toHaveBeenCalled();
  });

  it('D3: clear 成功后的 audit 抛错不误报 clear 失败，也不重放动作', async () => {
    const auditError = new Error('clear audit failed');
    let loaded = true;
    const clear = vi.fn(async () => {
      loaded = false;
      return { kind: 'cleared' as const };
    });
    const { deps, stopDaemon, ensureDaemon } = makeDeps({
      recoveryStateFactory: () => ({
        load: async (): Promise<SupervisorRecoveryLoad> => loaded
          ? { kind: 'scheduled', state: { ...previousState(), status: 'action_succeeded' } }
          : { kind: 'missing' },
        save: async () => ({ kind: 'durable' }),
        clear,
      }),
      audit: { write: (event: string) => {
        if (event === EV.RECOVERY_CLEARED) throw auditError;
      } },
    });
    await expect(runExecutorSupervisorTick(deps)).rejects.toMatchObject({
      errors: [auditError],
      message: expect.not.stringContaining('stage=recovery.clear '),
    });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();

    await expect(runExecutorSupervisorTick({
      ...deps,
      audit: { write: vi.fn() },
      readHeartbeat: () => ({
        kind: 'ok', ts: NOW, pid: 4242, generationId: 'generation', startTime: 'start',
      }),
    })).resolves.toBeUndefined();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();
  });

  it('D5: 动作/存储/审计原错同时保留 causes 与逐项可读 message，其他 claw 完成', async () => {
    const actionError = new Error('action original');
    const storageError = new Error('storage original');
    const auditError = new Error('audit original');
    const otherEnsure = deferred<{ kind: 'spawned'; pid: number }>();
    const otherStarted = deferred<void>();
    const ensureDaemon = vi.fn(async (rawId: string) => {
      if (rawId === 'clawA') throw actionError;
      otherStarted.resolve();
      return otherEnsure.promise;
    });
    const { deps } = makeDeps({
      clawTopology: {
        enumerate: () => [makeClawId('clawA'), makeClawId('clawB')],
        resolve: (clawId: ClawId) => ({ kind: 'local', clawDir: path.join(rootDir, 'claws', clawId as string) }),
      },
      liveness: () => absentLiveness(),
      ensureDaemon,
      recoveryStateFactory: (_fs, rawId) => ({
        load: async (): Promise<SupervisorRecoveryLoad> => ({ kind: 'missing' }),
        save: async () => {
          if (rawId === 'clawA') throw storageError;
          return { kind: 'durable' };
        },
        clear: async () => ({ kind: 'cleared' }),
      }),
      audit: { write: (event: string, ...cols: (string | number)[]) => {
        if (event === EV.START_FAILED && cols.includes('claw=clawA')) throw auditError;
      } },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const tick = runExecutorSupervisorTick(deps);
      await otherStarted.promise;
      otherEnsure.resolve({ kind: 'spawned', pid: 4545 });
      const rejection = await tick.then(
        () => { throw new Error('expected aggregate rejection'); },
        (error: unknown) => error,
      );
      expect(rejection).toBeInstanceOf(AggregateError);
      const aggregate = rejection as AggregateError;
      expect(aggregate.errors).toEqual(expect.arrayContaining([actionError, storageError, auditError]));
      expect(aggregate.message).toContain('stage=ensure');
      expect(aggregate.message).toContain('stage=recovery.save');
      expect(aggregate.message).toContain(`audit.${EV.START_FAILED}`);
      expect(aggregate.message).toContain('action original');
      expect(aggregate.message).toContain('storage original');
      expect(aggregate.message).toContain('audit original');
      expect(ensureDaemon).toHaveBeenCalledWith('clawB');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('D1/D3/D5: 真实 Cron 分别投影 stop、durability 与审计原错', async () => {
    const stopError = new Error('STOP_ORIGINAL_EPERM');
    const durabilityError = new Error('DURABILITY_ORIGINAL_EIO');
    const stopAuditError = new Error('STOP_AUDIT_UNAVAILABLE');
    const durabilityAuditError = new Error('DURABILITY_AUDIT_UNAVAILABLE');
    const stopDaemon = vi.fn(async () => ({
      kind: 'failed' as const,
      stage: 'signal' as const,
      reason: 'kill EPERM',
      error: stopError,
    }));
    const save = vi.fn(async () => ({
      kind: 'committed_durability_unknown' as const,
      error: durabilityError,
    }));
    const clear = vi.fn(async () => ({ kind: 'cleared' as const }));
    const { deps, ensureDaemon } = makeDeps({
      stopDaemon,
      recoveryStateFactory: () => previousStore({ save, clear }),
      audit: { write: (event: string) => {
        if (event === EV.RESTARTED) throw stopAuditError;
        if (event === EV.RECOVERY_STATE_WRITE_DEGRADED) throw durabilityAuditError;
      } },
    });
    const cronAudits: Array<{ event: string; cols: string[] }> = [];
    const runner = new CronRunner(
      [createExecutorSupervisorJob(deps, JOB_CONFIG)],
      { write: (event: string, ...cols: (string | number)[]) => {
        cronAudits.push({ event, cols: cols.map(String) });
      } },
    );

    runner.tick();
    await vi.waitFor(() => {
      expect(cronAudits.some(a => a.event === CRON_AUDIT_EVENTS.JOB_ERROR)).toBe(true);
    });

    const projected = cronAudits.find(a => a.event === CRON_AUDIT_EVENTS.JOB_ERROR)?.cols.join(' ') ?? '';
    for (const error of [stopError, durabilityError, stopAuditError, durabilityAuditError]) {
      expect(projected).toContain(error.message);
    }
    expect(projected).toContain('stop_stage=signal');
    expect(projected).toContain('stage=recovery.save.committed_durability_unknown');
    expect(stopDaemon).toHaveBeenCalledOnce();
    expect(ensureDaemon).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ status: 'action_succeeded' }));
    expect(clear).toHaveBeenCalledOnce();
  });

  it('D4/D5: 真实 Cron 消费 allSettled 聚合拒绝并等待另一 claw 收尾', async () => {
    const actionError = new Error('cron action original');
    const storageError = new Error('cron storage original');
    const auditError = new Error('cron audit original');
    const otherEnsure = deferred<{ kind: 'spawned'; pid: number }>();
    const otherStarted = deferred<void>();
    let otherFinished = false;
    const { deps } = makeDeps({
      clawTopology: {
        enumerate: () => [makeClawId('clawA'), makeClawId('clawB')],
        resolve: (clawId: ClawId) => ({ kind: 'local', clawDir: path.join(rootDir, 'claws', clawId as string) }),
      },
      liveness: () => absentLiveness(),
      ensureDaemon: async rawId => {
        if (rawId === 'clawA') throw actionError;
        otherStarted.resolve();
        const result = await otherEnsure.promise;
        otherFinished = true;
        return result;
      },
      recoveryStateFactory: (_fs, rawId) => ({
        load: async (): Promise<SupervisorRecoveryLoad> => ({ kind: 'missing' }),
        save: async () => {
          if (rawId === 'clawA') throw storageError;
          return { kind: 'durable' };
        },
        clear: async () => ({ kind: 'cleared' }),
      }),
      audit: { write: (event: string, ...cols: (string | number)[]) => {
        if (event === EV.START_FAILED && cols.includes('claw=clawA')) throw auditError;
      } },
    });
    const cronAudits: Array<{ event: string; cols: string[] }> = [];
    const runner = new CronRunner(
      [createExecutorSupervisorJob(deps, JOB_CONFIG)],
      { write: (event: string, ...cols: (string | number)[]) => {
        cronAudits.push({ event, cols: cols.map(String) });
      } },
    );

    runner.tick();
    await otherStarted.promise;
    const handle = runner.requestStop();
    expect(otherFinished).toBe(false);
    otherEnsure.resolve({ kind: 'spawned', pid: 4545 });
    const final = await handle.completion;

    expect(final.work).toBe('quiesced');
    expect(final.pending).toEqual([]);
    expect(otherFinished).toBe(true);
    expect(final.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'handler', error: expect.stringContaining('cron action original') }),
    ]));
    const jobError = cronAudits.find(a => a.event === CRON_AUDIT_EVENTS.JOB_ERROR);
    expect(jobError?.cols.join(' ')).toContain('cron action original');
    expect(jobError?.cols.join(' ')).toContain('cron storage original');
    expect(jobError?.cols.join(' ')).toContain('cron audit original');
    expect(jobError?.cols.join(' ')).toContain('owner=Contract');
    expect(jobError?.cols.join(' ')).toContain('stage=recovery.save');
  });
});
