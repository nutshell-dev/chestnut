/**
 * Phase 2257 Step E: admitted ContractSystem factories and late instances join
 * one reentrant close operation. No module mocks: every interleave passes through
 * the real Assembly-private create/requestClose entry points.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createContractSystemCacheLifecycle,
  type CacheFactoryRegistration,
  type ContractSystemCacheLifecycle,
} from '../../src/assembly/contract-system-cache-lifecycle.js';
import {
  closeBridgeContractSystems,
  type ContractBridgeCloseable,
} from '../../src/assembly/contract-bridge-dispose.js';

type CloseOutcome = Awaited<ReturnType<ContractBridgeCloseable['close']>>;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function closeable(close: () => Promise<CloseOutcome>) {
  return { close: vi.fn(close) };
}

function makeLifecycle(onFactoryRegistered?: (registration: CacheFactoryRegistration) => void) {
  const clear = vi.fn(async (): Promise<void> => {});
  const cache = createContractSystemCacheLifecycle({
    readerCache: { clawId: 'motion', clear },
    onFactoryRegistered,
  });
  return { cache, clear };
}

async function expectActive(isSettled: () => boolean) {
  await Promise.resolve();
  await Promise.resolve();
  expect(isSettled()).toBe(false);
}

describe('Phase 2257 Step E: ContractSystem cache lifecycle', () => {
  it('E1: factory await 后请求 close，拒绝新工厂且等待迟到实例 close', async () => {
    const { cache, clear } = makeLifecycle();
    const factoryGate = deferred<ContractBridgeCloseable>();
    const closeGate = deferred<CloseOutcome>();
    const closeStarted = deferred<void>();
    const late = closeable(() => {
      closeStarted.resolve();
      return closeGate.promise;
    });
    const factory = vi.fn(() => factoryGate.promise);
    const creating = cache.forClaw('claw-late').create(factory);
    expect(factory).toHaveBeenCalledTimes(1);

    const handle = cache.requestClose();
    let completed = false;
    void handle.completion.then(() => {
      completed = true;
    });
    const rejectedFactory = vi.fn(async (): Promise<ContractBridgeCloseable> => {
      throw new Error('must not start');
    });
    await expect(cache.forClaw('claw-new').create(rejectedFactory))
      .rejects.toThrow('ContractSystem cache is closing');
    expect(rejectedFactory).not.toHaveBeenCalled();
    expect(handle.snapshot()).toMatchObject({
      work: 'active',
      pending: ['factory:1:claw-late'],
      result: null,
    });
    await expectActive(() => completed);
    expect(late.close).not.toHaveBeenCalled();

    factoryGate.resolve(late);
    expect(await creating).toBe(late);
    await closeStarted.promise;
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(completed).toBe(false);
    expect(clear).not.toHaveBeenCalled();

    closeGate.resolve({ failures: [] });
    const final = await handle.completion;
    expect(final).toMatchObject({
      work: 'quiesced',
      pending: [],
      failures: [],
      result: { kind: 'complete' },
    });
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('E2: 工厂登记失败保留原错误，启动次数为 0，其他实例照常关闭', async () => {
    const registrationError = new Error('registry unavailable');
    const { cache } = makeLifecycle(registration => {
      if (registration.clawId === 'claw-registration') throw registrationError;
    });
    const existing = closeable(async () => ({ failures: [] }));
    await cache.forClaw('claw-good').create(async () => existing);
    const factory = vi.fn(async (): Promise<ContractBridgeCloseable> => existing);

    await expect(cache.forClaw('claw-registration').create(factory))
      .rejects.toBe(registrationError);
    expect(factory).not.toHaveBeenCalled();

    const final = await cache.requestClose().completion;
    expect(existing.close).toHaveBeenCalledTimes(1);
    expect(final.failures).toEqual([{
      stage: 'register',
      error: 'registry unavailable',
      clawId: 'claw-registration',
      workRef: 'factory:2:claw-registration',
    }]);
    expect(final.result).toEqual({
      kind: 'partial_failure',
      failures: [{ clawId: 'claw-registration', error: 'registry unavailable' }],
    });
  });

  it('E2: 在途 factory 原样 reject，并进入同次关闭失败且不阻其他实例', async () => {
    const { cache } = makeLifecycle();
    const existing = closeable(async () => ({ failures: [] }));
    await cache.forClaw('claw-good').create(async () => existing);
    const factoryGate = deferred<ContractBridgeCloseable>();
    const factoryError = new Error('factory lost disk');
    const creating = cache.forClaw('claw-bad').create(() => factoryGate.promise);
    const handle = cache.requestClose();

    factoryGate.reject(factoryError);
    await expect(creating).rejects.toBe(factoryError);
    const final = await handle.completion;
    expect(existing.close).toHaveBeenCalledTimes(1);
    expect(final.failures).toEqual([{
      stage: 'factory',
      error: 'factory lost disk',
      clawId: 'claw-bad',
      workRef: 'factory:2:claw-bad',
    }]);
    expect(final.result).toEqual({
      kind: 'partial_failure',
      failures: [{ clawId: 'claw-bad', error: 'factory lost disk' }],
    });
  });

  it('E2: factory 同步 throw 不被 finally 覆盖，也不产生未登记实例', async () => {
    const { cache, clear } = makeLifecycle();
    const factoryError = new Error('synchronous factory boom');
    const factory = vi.fn((): Promise<ContractBridgeCloseable> => {
      throw factoryError;
    });

    await expect(cache.forClaw('claw-sync').create(factory)).rejects.toBe(factoryError);
    const final = await cache.requestClose().completion;
    expect(factory).toHaveBeenCalledTimes(1);
    expect(final.failures).toEqual([expect.objectContaining({
      stage: 'factory',
      error: 'synchronous factory boom',
      clawId: 'claw-sync',
    })]);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('E4: 多工厂并发与 request/dispose 重入无漏实例、无二次 close、失败一致', async () => {
    const { cache, clear } = makeLifecycle();
    const gateA = deferred<ContractBridgeCloseable>();
    const gateB = deferred<ContractBridgeCloseable>();
    const a = closeable(async () => ({ failures: ['owner fulfilled failure'] }));
    const b = closeable(async () => { throw new Error('owner rejected close'); });
    const creatingA = cache.forClaw('claw-a').create(() => gateA.promise);
    const creatingB = cache.forClaw('claw-b').create(() => gateB.promise);

    const first = cache.requestClose();
    const second = cache.requestClose();
    expect(second).toBe(first);
    expect(second.completion).toBe(first.completion);
    const legacyCompletion = closeBridgeContractSystems(cache);

    gateA.resolve(a);
    gateB.resolve(b);
    expect(await creatingA).toBe(a);
    expect(await creatingB).toBe(b);
    const final = await first.completion;
    expect(await second.completion).toBe(final);
    expect(await legacyCompletion).toEqual(final.result);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(b.close).toHaveBeenCalledTimes(1);
    expect(final.result).toEqual({
      kind: 'partial_failure',
      failures: [
        { clawId: 'claw-a', error: 'owner fulfilled failure' },
        { clawId: 'claw-b', error: 'owner rejected close' },
      ],
    });
    expect(final.failures).toEqual([
      expect.objectContaining({ stage: 'close', clawId: 'claw-a', error: 'owner fulfilled failure' }),
      expect.objectContaining({ stage: 'close', clawId: 'claw-b', error: 'owner rejected close' }),
    ]);

    expect(await cache.requestClose().completion).toBe(final);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(b.close).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('reader cache 清理失败与实例失败分别保留，重入不重试清理', async () => {
    const clearError = new Error('reader cache clear failed');
    const clear = vi.fn(async (): Promise<void> => { throw clearError; });
    const cache: ContractSystemCacheLifecycle = createContractSystemCacheLifecycle({
      readerCache: { clawId: 'motion', clear },
    });
    const existing = closeable(async () => ({ failures: ['instance close failed'] }));
    await cache.forClaw('claw-a').create(async () => existing);

    const handle = cache.requestClose();
    const final = await handle.completion;
    expect(final.failures).toEqual([
      expect.objectContaining({ stage: 'close', clawId: 'claw-a', error: 'instance close failed' }),
      {
        stage: 'reader_cache_clear',
        error: 'reader cache clear failed',
        clawId: 'motion',
        workRef: 'reader-cache:motion',
      },
    ]);
    expect(final.result).toEqual({
      kind: 'partial_failure',
      failures: [
        { clawId: 'claw-a', error: 'instance close failed' },
        { clawId: 'motion', error: 'reader cache clear failed' },
      ],
    });
    expect(await cache.requestClose().completion).toBe(final);
    expect(clear).toHaveBeenCalledTimes(1);
  });
});
