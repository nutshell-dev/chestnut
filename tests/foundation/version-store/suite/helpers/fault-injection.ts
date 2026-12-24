import type { AuditLog } from '../../../../../src/foundation/audit/index.js';
import type {
  ReadonlyVersionEngine,
  VersionEngine,
} from '../../../../../src/foundation/version-engine/index.js';
import type { VersionEngineProvider } from '../../../../../src/foundation/version-store/index.js';
import type { TestBarrier } from './barrier.js';

export type VersionEngineMethod =
  | 'captureDirectory'
  | 'appendVersion'
  | 'compareAndSwapSlot'
  | 'materializeTree'
  | 'listEntries'
  | 'readFiles'
  | 'diffTrees'
  | 'readLatest'
  | 'getVersion'
  | 'listVersions'
  | 'readSlot'
  | 'stats'
  | 'maintain';

export interface EngineFaultInjection {
  engineProvider: VersionEngineProvider;
  hits: () => number;
  faultHit: () => boolean;
}

/** Thin L1 decorator: inject exactly one fault before or after the selected real call. */
export function injectEngineFault(
  provider: VersionEngineProvider,
  method: VersionEngineMethod,
  predicate: (input: unknown) => boolean,
  cause: unknown,
  options: { after?: boolean; barrier?: TestBarrier; barrierOnly?: boolean } = {},
): EngineFaultInjection {
  let hits = 0;
  const decorate = <T extends ReadonlyVersionEngine>(engine: T): T => new Proxy(engine, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (property !== method || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (input?: unknown) => {
        const selected = hits === 0 && predicate(input);
        if (selected) {
          hits++;
          options.barrier?.arrive();
          if (options.barrier) await options.barrier.released;
          if (!options.after && !options.barrierOnly) throw cause;
        }
        const result = await Reflect.apply(value, target, [input]) as unknown;
        if (selected && options.after && !options.barrierOnly) throw cause;
        return result;
      };
    },
  });
  return {
    engineProvider: {
      inspectVersionStore: input => provider.inspectVersionStore(input),
      openVersionEngine: async input => decorate(await provider.openVersionEngine(input)) as VersionEngine,
      openReadonlyVersionEngine: async input => decorate(await provider.openReadonlyVersionEngine(input)),
    },
    hits: () => hits,
    faultHit: () => hits === 1,
  };
}

export interface EngineTrace {
  engineProvider: VersionEngineProvider;
  calls: Array<{ method: string; input: unknown }>;
  hits: (method: VersionEngineMethod, predicate?: (input: unknown) => boolean) => number;
}

export function traceVersionEngine(provider: VersionEngineProvider): EngineTrace {
  const calls: EngineTrace['calls'] = [];
  const decorate = <T extends ReadonlyVersionEngine>(engine: T): T => new Proxy(engine, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push({ method: String(property), input: args[0] });
        return Reflect.apply(value, target, args) as unknown;
      };
    },
  });
  return {
    engineProvider: {
      inspectVersionStore: input => provider.inspectVersionStore(input),
      openVersionEngine: async input => decorate(await provider.openVersionEngine(input)) as VersionEngine,
      openReadonlyVersionEngine: async input => decorate(await provider.openReadonlyVersionEngine(input)),
    },
    calls,
    hits: (method, predicate = () => true) =>
      calls.filter(call => call.method === method && predicate(call.input)).length,
  };
}

/** Wrap a real audit sink and fail only the selected business event. */
export function injectAuditFault(
  audit: AuditLog,
  eventType: string,
  cause: unknown,
): { audit: AuditLog; hits: () => number; faultHit: () => boolean } {
  let hits = 0;
  const injected: AuditLog = new Proxy(audit, {
    get(target, property) {
      if (property === 'write') {
        return (type: string, ...cols: (string | number)[]) => {
          if (type === eventType) {
            hits++;
            throw cause;
          }
          target.write(type, ...cols);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { audit: injected, hits: () => hits, faultHit: () => hits === 1 };
}
