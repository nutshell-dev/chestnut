import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { CronRunner } from '../../../src/foundation/cron/runner.js';
import { createExecutorSupervisorJob } from '../../../src/core/contract/jobs/executor-supervisor/index.js';
import { runExecutorSupervisorTick } from '../../../src/core/contract/jobs/executor-supervisor/tick.js';
import {
  type SupervisorRecoveryLoad,
  type SupervisorRecoveryState,
  type SupervisorRecoveryStore,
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

function recoveryState(status: SupervisorRecoveryState['status'] = 'retrying'): SupervisorRecoveryState {
  return {
    schema_version: 1,
    claw_id: 'clawA',
    intent: 'restart',
    attempt: 1,
    first_failed_at: NOW - 60_000,
    last_failed_at: NOW - 60_000,
    next_attempt_at: NOW,
    circuit: 'closed',
    last_error: 'previous failure',
    status,
  };
}

describe('Phase 2262 Step C: executor-supervisor cancel admission', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = createTrackedTempDirSync('executor-supervisor-cancel-');
    const active = path.join(rootDir, 'claws', 'clawA', CONTRACT_ACTIVE_DIR, 'contract-1');
    fs.mkdirSync(active, { recursive: true });
    fs.writeFileSync(path.join(active, 'contract.yaml'), 'title: cancel\n');
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeDeps(overrides: Partial<ExecutorSupervisorDeps> = {}) {
    const load = vi.fn(async (): Promise<SupervisorRecoveryLoad> => ({ kind: 'missing' }));
    const save = vi.fn(async () => ({ kind: 'durable' as const }));
    const clear = vi.fn(async () => ({ kind: 'cleared' as const }));
    const store: SupervisorRecoveryStore = { load, save, clear };
    const stopDaemon = vi.fn(async () => ({ kind: 'stopped' as const, pid: 4242, via: 'sigterm' as const }));
    const ensureDaemon = vi.fn(async () => ({ kind: 'spawned' as const, pid: 4343 }));
    const deps: ExecutorSupervisorDeps = {
      clawTopology: {
        enumerate: () => [makeClawId('clawA')],
        resolve: (clawId: ClawId) => ({ kind: 'local', clawDir: path.join(rootDir, 'claws', clawId as string) }),
      },
      motionClawId: makeClawId('motion'),
      fsFactory: baseDir => new NodeFileSystem({ baseDir }),
      recoveryStateFactory: () => store,
      audit: { write: vi.fn() },
      liveness: () => absentLiveness(),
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
    return { deps, store, load, save, clear, stopDaemon, ensureDaemon };
  }

  it('C1: 入口预取消不 enumerate/load/动作，也不消耗 attempt', async () => {
    const controller = new AbortController();
    controller.abort();
    const enumerate = vi.fn(() => [makeClawId('clawA')]);
    const { deps, load, stopDaemon, ensureDaemon, save } = makeDeps({ signal: controller.signal });
    deps.clawTopology.enumerate = enumerate;

    await expect(runExecutorSupervisorTick(deps)).resolves.toBeUndefined();

    expect(enumerate).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each<SupervisorRecoveryLoad>([
    { kind: 'missing' },
    { kind: 'scheduled', state: recoveryState() },
  ])('C2: 真实 Cron 在 load 等待中取消后不启动新动作并保持到 handler 收尾', async loaded => {
    const loading = deferred<SupervisorRecoveryLoad>();
    const save = vi.fn(async () => ({ kind: 'durable' as const }));
    const { deps, stopDaemon, ensureDaemon } = makeDeps({
      recoveryStateFactory: () => ({
        load: () => loading.promise,
        save,
        clear: async () => ({ kind: 'cleared' }),
      }),
    });
    const runner = new CronRunner([createExecutorSupervisorJob(deps, JOB_CONFIG)], { write: vi.fn() });

    runner.tick();
    const handle = runner.requestStop();
    expect(handle.snapshot()).toMatchObject({ work: 'active' });
    expect(handle.snapshot().pending[0]).toContain('job=executor-supervisor');

    loading.resolve(loaded);
    expect(await handle.completion).toMatchObject({ work: 'quiesced', pending: [], failures: [] });
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('C3a: liveness 同步取消后独立 ensure 不启动', async () => {
    const controller = new AbortController();
    const { deps, stopDaemon, ensureDaemon, save } = makeDeps({
      signal: controller.signal,
      liveness: () => {
        controller.abort();
        return absentLiveness();
      },
    });
    await runExecutorSupervisorTick(deps);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('C3b: heartbeat 同步取消后 restart 不启动', async () => {
    const controller = new AbortController();
    const { deps, stopDaemon, ensureDaemon } = makeDeps({
      signal: controller.signal,
      liveness: () => aliveLiveness(4242, 'start', 'generation'),
      readHeartbeat: () => {
        controller.abort();
        return {
          kind: 'ok', ts: NOW - 180_001, pid: 4242,
          generationId: 'generation', startTime: 'start',
        };
      },
    });
    await runExecutorSupervisorTick(deps);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();
  });

  it('C3c: 最后一条 stale audit 同步取消后 stop 不启动', async () => {
    const controller = new AbortController();
    const { deps, stopDaemon, ensureDaemon } = makeDeps({
      signal: controller.signal,
      liveness: () => aliveLiveness(4242, 'start', 'generation'),
      audit: { write: () => controller.abort() },
    });
    await runExecutorSupervisorTick(deps);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();
  });

  it('C4: stop 已调用后取消仍顺序完成 ensure 与 recovery 结算，Cron 持续持有', async () => {
    const stopResult = deferred<{ kind: 'stopped'; pid: number; via: 'sigterm' }>();
    const stopStarted = deferred<void>();
    const ensureResult = deferred<{ kind: 'spawned'; pid: number }>();
    const ensureStarted = deferred<void>();
    const ensureDaemon = vi.fn(async () => {
      ensureStarted.resolve();
      return ensureResult.promise;
    });
    const { deps, save, clear } = makeDeps({
      liveness: () => aliveLiveness(4242, 'start', 'generation'),
      recoveryStateFactory: () => ({
        load: async () => ({ kind: 'scheduled', state: recoveryState() }),
        save,
        clear,
      }),
      stopDaemon: async () => {
        stopStarted.resolve();
        return stopResult.promise;
      },
      ensureDaemon,
    });
    const runner = new CronRunner([createExecutorSupervisorJob(deps, JOB_CONFIG)], { write: vi.fn() });

    runner.tick();
    await stopStarted.promise;
    const handle = runner.requestStop();
    expect(ensureDaemon).not.toHaveBeenCalled();

    stopResult.resolve({ kind: 'stopped', pid: 4242, via: 'sigterm' });
    await ensureStarted.promise;
    expect(ensureDaemon).toHaveBeenCalledTimes(1);
    expect(handle.snapshot().work).toBe('active');
    expect(save).not.toHaveBeenCalled();

    ensureResult.resolve({ kind: 'spawned', pid: 4343 });
    expect(await handle.completion).toMatchObject({ work: 'quiesced', pending: [], failures: [] });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ status: 'action_succeeded' }));
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('C5: load 后取消仍清理成功屏障；clear 失败交付且下一 tick 不重放', async () => {
    const controller = new AbortController();
    const loading = deferred<SupervisorRecoveryLoad>();
    const clearError = new Error('clear denied');
    const liveness = vi.fn(() => absentLiveness());
    const clear = vi.fn()
      .mockRejectedValueOnce(clearError)
      .mockResolvedValueOnce({ kind: 'cleared' as const });
    let load = () => loading.promise;
    const { deps, stopDaemon, ensureDaemon } = makeDeps({
      signal: controller.signal,
      liveness,
      recoveryStateFactory: () => ({
        load: () => load(),
        save: async () => ({ kind: 'durable' }),
        clear,
      }),
    });

    const first = runExecutorSupervisorTick(deps);
    controller.abort();
    loading.resolve({ kind: 'scheduled', state: recoveryState('action_succeeded') });
    await expect(first).rejects.toMatchObject({
      errors: [clearError],
      message: expect.stringContaining('stage=recovery.clear'),
    });
    expect(liveness).not.toHaveBeenCalled();
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();

    load = async () => ({ kind: 'scheduled', state: recoveryState('action_succeeded') });
    await expect(runExecutorSupervisorTick({ ...deps, signal: undefined })).resolves.toBeUndefined();
    expect(clear).toHaveBeenCalledTimes(2);
    expect(liveness).not.toHaveBeenCalled();
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(ensureDaemon).not.toHaveBeenCalled();
  });
});
