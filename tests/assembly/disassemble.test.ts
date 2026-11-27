import { describe, expect, it, vi } from 'vitest';
import { createDisassemblySession } from '../../src/assembly/disassemble.js';
import { ASSEMBLY_AUDIT_EVENTS } from '../../src/assembly/audit-events.js';
import type {
  RuntimeStopObservation,
  RuntimeStopOutcome,
} from '../../src/core/runtime/index.js';
import type { AssemblyWorkFailure } from '../../src/assembly/types.js';
import type {
  CacheCloseCompletion,
  CacheCloseObservation,
} from '../../src/assembly/contract-system-cache-lifecycle.js';

interface WorkObservation {
  readonly observedAt: string;
  readonly work: 'active' | 'quiesced' | 'unknown';
  readonly pending: readonly string[];
  readonly failures: readonly AssemblyWorkFailure[];
  readonly recoveryRefs: readonly string[];
}

function work(overrides: Partial<WorkObservation> = {}): WorkObservation {
  return {
    observedAt: '2026-11-27T00:00:00.000Z',
    work: 'quiesced',
    pending: [],
    failures: [],
    recoveryRefs: [],
    ...overrides,
  };
}

function runtimeWork(overrides: Partial<RuntimeStopObservation> = {}): RuntimeStopObservation {
  return {
    ...work(),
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
    ...overrides,
  };
}

function runtimeOutcome(overrides: Partial<RuntimeStopOutcome> = {}): RuntimeStopOutcome {
  return {
    ...runtimeWork(overrides),
    llm: { resource: 'llm', state: 'closed' },
    kind: 'complete',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function handle<T extends WorkObservation>(observation: T) {
  return { snapshot: vi.fn(() => observation), completion: Promise.resolve(observation) };
}

function cacheCompletion(
  result: CacheCloseCompletion['result'],
  failures: CacheCloseCompletion['failures'] = [],
): CacheCloseCompletion {
  return {
    ...work(),
    work: 'quiesced',
    failures,
    result,
  };
}

function makeFixture() {
  const runtimeRequest = runtimeWork();
  const runtimeFinal = runtimeOutcome();
  const cacheResult = cacheCompletion({ kind: 'complete' });
  const resources = {
    cronRunner: { requestStop: vi.fn(() => handle(work())) },
    gateway: { requestStop: vi.fn(() => handle(work())) },
    runtime: {
      requestStop: vi.fn(() => handle(runtimeRequest)),
      stop: vi.fn(async () => runtimeFinal),
    },
    contractSystemCache: {
      requestClose: vi.fn(() => ({
        snapshot: (): CacheCloseObservation => cacheResult,
        completion: Promise.resolve(cacheResult),
      })),
    },
    streamWriter: { close: vi.fn() },
    auditWriter: { write: vi.fn() },
  };
  return { resources };
}

async function flushMicrotasks(count = 4): Promise<void> {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

describe('Phase 2257 H: assembly shutdown session', () => {
  it('H1: cache active 时其他 owner 已同步收到请求，work completion 等真实 gate', async () => {
    const { resources } = makeFixture();
    const cacheGate = deferred<CacheCloseCompletion>();
    const activeCache: CacheCloseObservation = {
      ...work(),
      work: 'active',
      pending: ['factory:1:claw-a'],
      result: null,
    };
    resources.contractSystemCache.requestClose.mockReturnValue({
      snapshot: () => activeCache,
      completion: cacheGate.promise,
    });
    const session = createDisassemblySession(resources);

    const stop = session.requestDispose('SIGTERM');

    expect(resources.cronRunner.requestStop).toHaveBeenCalledTimes(1);
    expect(resources.gateway.requestStop).toHaveBeenCalledTimes(1);
    expect(resources.runtime.requestStop).toHaveBeenCalledTimes(1);
    expect(resources.contractSystemCache.requestClose).toHaveBeenCalledTimes(1);
    expect(resources.runtime.stop).not.toHaveBeenCalled();
    expect(stop.snapshot().work).toBe('active');
    expect(stop.snapshot().owners.find(owner => owner.owner === 'contract_system_cache')?.pending)
      .toEqual(['factory:1:claw-a']);

    let completed = false;
    void stop.completion.then(() => { completed = true; });
    await flushMicrotasks();
    expect(completed).toBe(false);

    cacheGate.resolve(cacheCompletion({ kind: 'complete' }));
    expect((await stop.completion).work).toBe('quiesced');
    expect(resources.auditWriter.write).toHaveBeenCalledWith(
      ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_COMPLETED,
      'owner=contract_system_cache',
      'phase=completion',
      expect.any(String),
      'work=quiesced',
      'pending=[]',
      'failures=[]',
    );
    const outcome = await session.dispose('SIGTERM');
    expect(outcome.kind).toBe('complete');
    expect(resources.runtime.stop).toHaveBeenCalledTimes(1);
    expect(resources.streamWriter.close).toHaveBeenCalledTimes(1);
  });

  it('H2: Cron unknown 交付 blocked，LLM/Stream 保持 held', async () => {
    const { resources } = makeFixture();
    resources.cronRunner.requestStop.mockReturnValue(handle(work({
      work: 'unknown',
      pending: ['job:memory'],
      failures: [{ stage: 'handler_completion', error: 'handler observation lost', workRef: 'job:memory' }],
    })));
    const session = createDisassemblySession(resources);

    const outcome = await session.dispose('SIGTERM');

    expect(outcome.kind).toBe('blocked');
    expect(outcome.work).toBe('unknown');
    expect(resources.runtime.stop).not.toHaveBeenCalled();
    expect(resources.streamWriter.close).not.toHaveBeenCalled();
    expect(outcome.resources).toEqual(expect.arrayContaining([
      { resource: 'llm', state: 'held' },
      { resource: 'stream', state: 'held' },
    ]));
    expect(outcome.failures).toContainEqual({
      stage: 'cron:handler_completion',
      error: 'handler observation lost',
      workRef: 'job:memory',
    });
  });

  it('H2: Runtime active 时最终 Promise 不提前返回，迟到 unknown 仍阻止释放', async () => {
    const { resources } = makeFixture();
    const runtimeGate = deferred<RuntimeStopObservation>();
    const activeRuntime = runtimeWork({ work: 'active', pending: ['tasks'] });
    resources.runtime.requestStop.mockReturnValue({
      snapshot: () => activeRuntime,
      completion: runtimeGate.promise,
    });
    const session = createDisassemblySession(resources);

    let settled = false;
    const final = session.dispose('SIGINT').then(outcome => {
      settled = true;
      return outcome;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);
    expect(resources.runtime.stop).not.toHaveBeenCalled();
    expect(resources.streamWriter.close).not.toHaveBeenCalled();

    runtimeGate.resolve(runtimeWork({
      work: 'unknown',
      pending: ['tasks'],
      failures: [{ stage: 'tasks_completion', error: 'ATS completion rejected' }],
    }));
    const outcome = await final;
    expect(outcome.kind).toBe('blocked');
    expect(resources.runtime.stop).not.toHaveBeenCalled();
    expect(resources.streamWriter.close).not.toHaveBeenCalled();
  });

  it('H3: 单个同步 throw 与 audit throw 分别保留，余下请求不中断', async () => {
    const { resources } = makeFixture();
    const requestError = new Error('cron request boom');
    const auditError = new Error('audit request boom');
    resources.cronRunner.requestStop.mockImplementation(() => { throw requestError; });
    resources.auditWriter.write.mockImplementation((type: string, ...cols: (string | number)[]) => {
      if (type === ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_REQUESTED && cols.includes('owner=cron')) {
        throw auditError;
      }
    });
    const session = createDisassemblySession(resources);

    const stop = session.requestDispose('SIGTERM');

    expect(resources.gateway.requestStop).toHaveBeenCalledTimes(1);
    expect(resources.runtime.requestStop).toHaveBeenCalledTimes(1);
    expect(resources.contractSystemCache.requestClose).toHaveBeenCalledTimes(1);
    const outcome = await session.dispose('SIGTERM');
    expect(outcome.kind).toBe('blocked');
    expect(outcome.failures).toContainEqual({ stage: 'cron:request', error: 'cron request boom' });
    expect(outcome.failures).toContainEqual({
      stage: `audit:${ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_REQUESTED}`,
      error: 'audit request boom',
    });
    expect(stop.snapshot().owners.find(owner => owner.owner === 'cron')?.failures)
      .toContainEqual({ stage: 'request', error: 'cron request boom' });
  });

  it('H4: Runtime/cache fulfilled failures 逐项进入 partial_failure，LLM 失败不阻止 Stream 收尾', async () => {
    const { resources } = makeFixture();
    resources.runtime.requestStop.mockReturnValue(handle(runtimeWork({
      failures: [{ stage: 'dialog_join', error: 'dialog result failed', workRef: 'dialog:7' }],
    })));
    resources.runtime.stop.mockResolvedValue(runtimeOutcome({
      kind: 'partial_failure',
      failures: [{ stage: 'llm_close', error: 'provider close failed' }],
      llm: { resource: 'llm', state: 'failed', error: 'provider close failed' },
    }));
    const cacheResult = cacheCompletion(
      { kind: 'partial_failure', failures: [{ clawId: 'claw-a', error: 'contract close failed' }] },
      [{ stage: 'close', error: 'contract close failed', clawId: 'claw-a', workRef: 'instance:1:claw-a' }],
    );
    resources.contractSystemCache.requestClose.mockReturnValue({
      snapshot: () => cacheResult,
      completion: Promise.resolve(cacheResult),
    });
    const session = createDisassemblySession(resources);

    const outcome = await session.dispose('SIGTERM');

    expect(outcome.kind).toBe('partial_failure');
    expect(outcome.failures).toEqual(expect.arrayContaining([
      { stage: 'runtime:dialog_join', error: 'dialog result failed', workRef: 'dialog:7' },
      { stage: 'runtime:llm_close', error: 'provider close failed' },
      {
        stage: 'contract_system_cache:close',
        error: 'contract close failed',
        workRef: 'instance:1:claw-a',
      },
    ]));
    expect(outcome.resources).toEqual(expect.arrayContaining([
      { resource: 'llm', state: 'failed', error: 'provider close failed' },
      { resource: 'stream', state: 'closed' },
      { resource: 'contract_system_cache', state: 'failed' },
    ]));
    expect(resources.runtime.stop).toHaveBeenCalledTimes(1);
    expect(resources.streamWriter.close).toHaveBeenCalledTimes(1);
    expect(resources.auditWriter.write).toHaveBeenCalledWith(
      ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_STEP_FAILED,
      'step=dispose_contract_systems',
      'result=partial_failure',
      'failure=claw-a:contract close failed',
    );
  });

  it('H5: request/dispose 重入返回同一句柄与 Promise，close 不重复', async () => {
    const { resources } = makeFixture();
    let session!: ReturnType<typeof createDisassemblySession>;
    let reentrantDispose: Promise<unknown> | undefined;
    resources.cronRunner.requestStop.mockImplementation(() => {
      reentrantDispose = session.dispose('reentrant');
      return handle(work());
    });
    session = createDisassemblySession(resources);

    const firstRequest = session.requestDispose('SIGTERM');
    const secondRequest = session.requestDispose('other');
    const firstDispose = session.dispose('SIGTERM');
    const secondDispose = session.dispose('other');

    expect(reentrantDispose).toBe(firstDispose);
    expect(secondRequest).toBe(firstRequest);
    expect(secondRequest.completion).toBe(firstRequest.completion);
    expect(secondDispose).toBe(firstDispose);
    const firstOutcome = await firstDispose;
    expect(await secondDispose).toBe(firstOutcome);
    expect(await session.dispose('after')).toBe(firstOutcome);
    expect(resources.cronRunner.requestStop).toHaveBeenCalledTimes(1);
    expect(resources.gateway.requestStop).toHaveBeenCalledTimes(1);
    expect(resources.runtime.requestStop).toHaveBeenCalledTimes(1);
    expect(resources.contractSystemCache.requestClose).toHaveBeenCalledTimes(1);
    expect(resources.runtime.stop).toHaveBeenCalledTimes(1);
    expect(resources.streamWriter.close).toHaveBeenCalledTimes(1);
    expect(resources.auditWriter.write.mock.calls.filter(
      call => call[0] === ASSEMBLY_AUDIT_EVENTS.DAEMON_STOP,
    )).toEqual([[ASSEMBLY_AUDIT_EVENTS.DAEMON_STOP, 'signal=sigterm']]);
  });

  it('缺省可选 cache 显式为 not_created，不伪造 owner completion', async () => {
    const { resources } = makeFixture();
    const session = createDisassemblySession({
      runtime: resources.runtime,
      streamWriter: resources.streamWriter,
      auditWriter: resources.auditWriter,
    });

    const stop = session.requestDispose('claw-stop');
    expect(stop.snapshot().owners.map(owner => owner.owner)).toEqual(['runtime']);
    expect(stop.snapshot().resources).toContainEqual({
      resource: 'contract_system_cache',
      state: 'not_created',
    });
    const outcome = await session.dispose('claw-stop');
    expect(outcome.kind).toBe('complete');
    expect(outcome.owners).toHaveLength(1);
  });

  it('completion rejection 转为该 owner unknown，原 rejection 不被吞掉', async () => {
    const { resources } = makeFixture();
    const rejection = Promise.reject(new Error('cache completion rejected'));
    resources.contractSystemCache.requestClose.mockReturnValue({
      snapshot: () => ({
        ...work(),
        work: 'active',
        pending: ['factory:1:claw-a'],
        result: null,
      }),
      completion: rejection,
    });
    const session = createDisassemblySession(resources);

    const outcome = await session.dispose('SIGTERM');

    expect(outcome.kind).toBe('blocked');
    expect(outcome.failures).toContainEqual({
      stage: 'contract_system_cache:completion',
      error: 'cache completion rejected',
    });
    expect(resources.runtime.stop).not.toHaveBeenCalled();
    expect(resources.streamWriter.close).not.toHaveBeenCalled();
  });
});
