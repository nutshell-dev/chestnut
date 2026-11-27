/**
 * @module L6.Assembly.ContractSystemCacheLifecycle
 * @layer L6 装配层
 *
 * Phase 2257 Step E: hold admitted ContractSystem factories until every real
 * instance has joined the same close operation. This is Assembly-private and
 * deliberately has no barrel export.
 */

import { formatErr } from '../foundation/node-utils/index.js';
import {
  closeBridgeContractSystems,
  type ContractBridgeCloseable,
  type ContractBridgeDisposeResult,
} from './contract-bridge-dispose.js';

export interface CacheCloseFailure {
  readonly stage: 'register' | 'factory' | 'close' | 'reader_cache_clear';
  readonly error: string;
  readonly clawId: string;
  readonly workRef: string;
}

export interface CacheCloseObservation {
  readonly observedAt: string;
  readonly work: 'active' | 'quiesced';
  readonly pending: readonly string[];
  readonly failures: readonly CacheCloseFailure[];
  readonly recoveryRefs: readonly string[];
  /** Null only while work is still active; final completion always has a result. */
  readonly result: ContractBridgeDisposeResult | null;
}

export interface CacheCloseCompletion extends CacheCloseObservation {
  readonly work: 'quiesced';
  readonly result: ContractBridgeDisposeResult;
}

export interface CacheCloseHandle {
  snapshot(): CacheCloseObservation;
  readonly completion: Promise<CacheCloseCompletion>;
}

export interface CacheCloseRequestPort {
  requestClose(): CacheCloseHandle;
}

/** A claw-bound factory port; requestClose still addresses the whole cache. */
export interface CacheClosePort extends CacheCloseRequestPort {
  create<T extends ContractBridgeCloseable>(factory: () => Promise<T>): Promise<T>;
}

interface FactoryEntry {
  readonly clawId: string;
  readonly workRef: string;
  readonly completion: Promise<void>;
  readonly settle: () => void;
  active: boolean;
  failure?: CacheCloseFailure;
}

interface InstanceEntry {
  readonly clawId: string;
  readonly cs: ContractBridgeCloseable;
  readonly workRef: string;
  closeCompletion?: Promise<void>;
  closeResult?: ContractBridgeDisposeResult;
}

export interface CacheFactoryRegistration {
  readonly clawId: string;
  readonly workRef: string;
}

interface ContractSystemCacheLifecycleOptions {
  /** Reader references are released only after admitted factories and instances finish. */
  readonly readerCache: {
    readonly clawId: string;
    clear(): Promise<void>;
  };
  /** Assembly-private registration hook; a failure prevents factory invocation. */
  readonly onFactoryRegistered?: (registration: CacheFactoryRegistration) => void;
}

export interface ContractSystemCacheLifecycle extends CacheCloseRequestPort {
  forClaw(clawId: string): CacheClosePort;
}

export function createContractSystemCacheLifecycle(
  options: ContractSystemCacheLifecycleOptions,
): ContractSystemCacheLifecycle {
  const factories: FactoryEntry[] = [];
  const instances: InstanceEntry[] = [];
  let factorySequence = 0;
  let instanceSequence = 0;
  let closing = false;
  let closeHandle: CacheCloseHandle | undefined;
  let readerCacheFailure: CacheCloseFailure | undefined;
  let readerCacheClearing = false;
  let readerCacheCleared = false;

  function snapshot(): CacheCloseObservation {
    const pending = [
      ...factories.filter(factory => factory.active).map(factory => factory.workRef),
      ...instances.filter(instance => !instance.closeResult).map(instance => instance.workRef),
    ];
    const failures = collectFailures();
    const quiesced = closing
      && factories.every(factory => !factory.active)
      && instances.every(instance => instance.closeResult !== undefined)
      && readerCacheCleared;
    return {
      observedAt: new Date().toISOString(),
      work: quiesced ? 'quiesced' : 'active',
      pending: readerCacheClearing ? [...pending, `reader-cache:${options.readerCache.clawId}`] : pending,
      failures: failures.map(failure => ({ ...failure })),
      recoveryRefs: [],
      result: quiesced ? projectFailures(failures) : null,
    };
  }

  function collectFailures(): CacheCloseFailure[] {
    return [
      ...factories.flatMap(factory => factory.failure ? [factory.failure] : []),
      ...instances.flatMap(instance => {
        if (instance.closeResult?.kind !== 'partial_failure') return [];
        return instance.closeResult.failures.map(failure => ({
          stage: 'close' as const,
          error: failure.error,
          clawId: instance.clawId,
          workRef: instance.workRef,
        }));
      }),
      ...(readerCacheFailure ? [readerCacheFailure] : []),
    ];
  }

  function closeOpenInstances(): void {
    for (const instance of instances) {
      if (instance.closeCompletion) continue;
      instance.closeCompletion = closeBridgeContractSystems([
        { clawId: instance.clawId, cs: instance.cs },
      ]).then(
        result => {
          instance.closeResult = result;
        },
        (error: unknown) => {
          instance.closeResult = {
            kind: 'partial_failure',
            failures: [{ clawId: instance.clawId, error: formatErr(error) }],
          };
        },
      );
    }
  }

  async function performClose(): Promise<CacheCloseCompletion> {
    closeOpenInstances();
    // Admission is closed synchronously by requestClose, so this is the complete
    // factory set. Their successful products are registered before settlement.
    await Promise.all(factories.map(factory => factory.completion));
    closeOpenInstances();
    await Promise.all(instances.flatMap(instance => instance.closeCompletion ? [instance.closeCompletion] : []));

    readerCacheClearing = true;
    try {
      await options.readerCache.clear();
    } catch (error) {
      readerCacheFailure = {
        stage: 'reader_cache_clear',
        error: formatErr(error),
        clawId: options.readerCache.clawId,
        workRef: `reader-cache:${options.readerCache.clawId}`,
      };
    } finally {
      readerCacheClearing = false;
      readerCacheCleared = true;
    }

    const observation = snapshot();
    if (observation.work !== 'quiesced' || observation.result === null) {
      throw new Error('ContractSystem cache close completed before all owned work settled');
    }
    return {
      ...observation,
      work: 'quiesced',
      result: observation.result,
    };
  }

  function requestClose(): CacheCloseHandle {
    if (closeHandle) return closeHandle;
    closing = true;
    let resolveCompletion!: (observation: CacheCloseCompletion) => void;
    const completion = new Promise<CacheCloseCompletion>(resolve => {
      resolveCompletion = resolve;
    });
    closeHandle = { snapshot, completion };
    void performClose().then(resolveCompletion, (error: unknown) => {
      // The close pipeline handles expected owner failures. An unexpected adapter
      // failure remains observable instead of becoming an unhandled rejection.
      readerCacheFailure ??= {
        stage: 'reader_cache_clear',
        error: formatErr(error),
        clawId: options.readerCache.clawId,
        workRef: `reader-cache:${options.readerCache.clawId}`,
      };
      readerCacheCleared = true;
      const observation = snapshot();
      resolveCompletion({
        ...observation,
        work: 'quiesced',
        result: observation.result ?? projectFailures(collectFailures()),
      });
    });
    return closeHandle;
  }

  function create<T extends ContractBridgeCloseable>(
    clawId: string,
    factory: () => Promise<T>,
  ): Promise<T> {
    if (closing) {
      return Promise.reject(new Error(`ContractSystem cache is closing; factory rejected for claw=${clawId}`));
    }

    const workRef = `factory:${++factorySequence}:${clawId}`;
    let settle!: () => void;
    const completion = new Promise<void>(resolve => {
      settle = resolve;
    });
    const entry: FactoryEntry = {
      clawId,
      workRef,
      completion,
      settle,
      active: true,
    };
    // Register the slot before invoking the user factory. Invalid cache identity
    // or a registration hook failure must leave the user factory uncalled.
    factories.push(entry);
    try {
      if (clawId.trim().length === 0) {
        throw new Error('ContractSystem cache factory registration requires a clawId');
      }
      options.onFactoryRegistered?.({ clawId, workRef });
    } catch (error) {
      entry.active = false;
      entry.failure = {
        stage: 'register',
        error: formatErr(error),
        clawId,
        workRef,
      };
      entry.settle();
      return Promise.reject(error);
    }

    const operation = (async () => {
      try {
        const cs = await factory();
        // A late success is still owned. Register it before delivering it to the
        // reader caller; performClose will close it after all factories settle.
        instances.push({
          clawId,
          cs,
          workRef: `instance:${++instanceSequence}:${clawId}`,
        });
        return cs;
      } catch (error) {
        entry.failure = {
          stage: 'factory',
          error: formatErr(error),
          clawId,
          workRef,
        };
        throw error;
      }
    })();
    // Settle from a rejection-safe observer rather than finally: the original
    // factory error is untouched. The returned operation already has its caller
    // attached before close continuation runs, so direct createReader delivery
    // (including the bridge cache write) precedes reader-cache cleanup.
    void operation.then(
      () => {
        entry.active = false;
        entry.settle();
      },
      () => {
        entry.active = false;
        entry.settle();
      },
    );
    return operation;
  }

  return {
    forClaw(clawId: string): CacheClosePort {
      return {
        create: factory => create(clawId, factory),
        requestClose,
      };
    },
    requestClose,
  };
}

function projectFailures(failures: readonly CacheCloseFailure[]): ContractBridgeDisposeResult {
  return failures.length === 0
    ? { kind: 'complete' }
    : {
        kind: 'partial_failure',
        failures: failures.map(({ clawId, error }) => ({ clawId, error })),
      };
}
