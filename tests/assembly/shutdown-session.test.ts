import { describe, expect, it, vi } from 'vitest';
import { createDisassemblySession } from '../../src/assembly/disassemble.js';
import { createContractSystemCacheLifecycle } from '../../src/assembly/contract-system-cache-lifecycle.js';
import type { ContractBridgeCloseable } from '../../src/assembly/contract-bridge-dispose.js';
import type {
  RuntimeStopObservation,
  RuntimeStopOutcome,
} from '../../src/core/runtime/index.js';
import type { AssemblyWorkFailure } from '../../src/assembly/types.js';
import { ASSEMBLY_AUDIT_EVENTS } from '../../src/assembly/audit-events.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function work(failures: readonly AssemblyWorkFailure[] = []) {
  return {
    observedAt: '2026-11-27T00:00:00.000Z',
    work: 'quiesced' as const,
    pending: [],
    failures,
    recoveryRefs: [],
  };
}

function runtimeWork(): RuntimeStopObservation {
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
  };
}

function runtimeOutcome(): RuntimeStopOutcome {
  return {
    ...runtimeWork(),
    llm: { resource: 'llm', state: 'closed' },
    kind: 'complete',
  };
}

function otherOwners() {
  const request = work();
  const final = runtimeOutcome();
  return {
    cronRunner: { requestStop: vi.fn(() => ({ snapshot: () => request, completion: Promise.resolve(request) })) },
    gateway: { requestStop: vi.fn(() => ({ snapshot: () => request, completion: Promise.resolve(request) })) },
    runtime: {
      requestStop: vi.fn(() => {
        const observation = runtimeWork();
        return { snapshot: () => observation, completion: Promise.resolve(observation) };
      }),
      stop: vi.fn(async () => final),
    },
    streamWriter: { close: vi.fn() },
    auditWriter: { write: vi.fn() },
  };
}

async function flushMicrotasks(count = 4): Promise<void> {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

describe('Phase 2257 H: real cache owner + assembly session', () => {
  it('已准入 factory 迟到成功仍先登记并 close，且 gate 不阻塞其他 owner 请求', async () => {
    const clearReaderCache = vi.fn(async () => {});
    const cache = createContractSystemCacheLifecycle({
      readerCache: { clawId: 'motion', clear: clearReaderCache },
    });
    const factory = deferred<ContractBridgeCloseable>();
    const close = vi.fn(async () => ({ failures: [] }));
    const creating = cache.forClaw('claw-a').create(() => factory.promise);
    const owners = otherOwners();
    const session = createDisassemblySession({ ...owners, contractSystemCache: cache });

    const stop = session.requestDispose('SIGTERM');
    let finalSettled = false;
    const final = session.dispose('SIGTERM').then(outcome => {
      finalSettled = true;
      return outcome;
    });

    expect(owners.cronRunner.requestStop).toHaveBeenCalledTimes(1);
    expect(owners.gateway.requestStop).toHaveBeenCalledTimes(1);
    expect(owners.runtime.requestStop).toHaveBeenCalledTimes(1);
    expect(stop.snapshot().owners.find(owner => owner.owner === 'contract_system_cache')).toMatchObject({
      work: 'active',
      pending: ['factory:1:claw-a'],
    });
    await flushMicrotasks();
    expect(finalSettled).toBe(false);
    expect(owners.runtime.stop).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    factory.resolve({ close });
    expect(await creating).toEqual({ close });
    expect((await stop.completion).work).toBe('quiesced');
    const outcome = await final;

    expect(close).toHaveBeenCalledTimes(1);
    expect(clearReaderCache).toHaveBeenCalledTimes(1);
    expect(owners.runtime.stop).toHaveBeenCalledTimes(1);
    expect(owners.streamWriter.close).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('complete');
    expect(outcome.resources).toContainEqual({ resource: 'contract_system_cache', state: 'closed' });
  });

  it('真实 cache close fulfilled failure 保留 claw identity/stage/workRef 并交付 partial_failure', async () => {
    const cache = createContractSystemCacheLifecycle({
      readerCache: { clawId: 'motion', clear: vi.fn(async () => {}) },
    });
    const close = vi.fn(async () => ({ failures: ['verification persistence failed'] }));
    await cache.forClaw('claw-a').create(async () => ({ close }));
    const owners = otherOwners();
    const session = createDisassemblySession({ ...owners, contractSystemCache: cache });

    const outcome = await session.dispose('SIGTERM');

    expect(close).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('partial_failure');
    expect(outcome.owners.find(owner => owner.owner === 'contract_system_cache')?.failures)
      .toContainEqual({
        stage: 'close',
        error: 'verification persistence failed',
        clawId: 'claw-a',
        workRef: 'instance:1:claw-a',
      });
    expect(outcome.failures).toContainEqual({
      stage: 'contract_system_cache:close',
      error: 'verification persistence failed',
      workRef: 'instance:1:claw-a',
    });
    expect(owners.runtime.stop).toHaveBeenCalledTimes(1);
    expect(owners.streamWriter.close).toHaveBeenCalledTimes(1);
    expect(owners.auditWriter.write).toHaveBeenCalledWith(
      ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_STEP_FAILED,
      'step=dispose_contract_systems',
      'result=partial_failure',
      'failure=claw-a:verification persistence failed',
    );
  });
});
