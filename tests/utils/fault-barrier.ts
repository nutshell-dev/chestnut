import type { FileSystem } from '../../src/foundation/fs/index.js';

export interface TestBarrier {
  readonly arrivals: () => number;
  readonly reached: () => boolean;
  arrive(): void;
  waitUntilReached(timeoutMs?: number): Promise<void>;
  release(): void;
  assertReached(): void;
}

export function createTestBarrier(expectedParties = 1, defaultTimeoutMs = 5_000): TestBarrier {
  if (!Number.isInteger(expectedParties) || expectedParties < 1) {
    throw new Error('expectedParties must be a positive integer');
  }
  let arrivals = 0;
  let releasedFlag = false;
  let markEntered!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });

  const barrier: TestBarrier = {
    arrivals: () => arrivals,
    reached: () => arrivals === expectedParties,
    arrive() {
      if (releasedFlag) throw new Error('cannot arrive after barrier release');
      arrivals += 1;
      if (arrivals > expectedParties) throw new Error('too many barrier arrivals');
      if (arrivals === expectedParties) markEntered();
    },
    async waitUntilReached(timeoutMs = defaultTimeoutMs) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(
              `TestBarrier timed out: ${arrivals}/${expectedParties} arrived`,
            )), timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    release() {
      if (releasedFlag) return;
      barrier.assertReached();
      releasedFlag = true;
    },
    assertReached() {
      if (arrivals !== expectedParties) {
        throw new Error(`TestBarrier not reached: ${arrivals}/${expectedParties}`);
      }
    },
  };
  return barrier;
}

export interface FileSystemFaultRule<K extends keyof FileSystem = keyof FileSystem> {
  readonly id: string;
  readonly method: K;
  readonly match?: (args: readonly unknown[]) => boolean;
  /** 默认 1（仅触发一次）；设为 Infinity 可持续触发。 */
  readonly maxHits?: number;
  readonly error?: unknown;
  readonly before?: () => void | Promise<void>;
}

export interface WrappedFileSystemFaults {
  readonly fs: FileSystem;
  hits(ruleId: string): number;
  /** 用例结束时必调：任一预埋规则未命中立即抛错，杜绝未触发却假绿（l6_test.md §6）。 */
  assertAllTriggered(): void;
}

export function wrapFileSystemFaults(
  base: FileSystem,
  rules: readonly FileSystemFaultRule[],
): WrappedFileSystemFaults {
  const hitCounts = new Map<string, number>(rules.map(r => [r.id, 0]));
  const fsProxy = new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      const matchingRules = rules.filter(r => r.method === prop);
      if (matchingRules.length === 0) return value.bind(target);
      return (...args: unknown[]) => {
        for (const rule of matchingRules) {
          const count = hitCounts.get(rule.id) ?? 0;
          const limit = rule.maxHits ?? 1;
          if (count >= limit) continue;
          if (rule.match && !rule.match(args)) continue;
          hitCounts.set(rule.id, count + 1);
          if (rule.before) {
            const beforeRes = rule.before();
            if (beforeRes instanceof Promise) {
              return beforeRes.then(() => {
                if ('error' in rule) throw rule.error;
                return (value as (...a: unknown[]) => unknown).apply(target, args);
              });
            }
          }
          if ('error' in rule) throw rule.error;
          break;
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return {
    fs: fsProxy,
    hits: ruleId => hitCounts.get(ruleId) ?? 0,
    assertAllTriggered() {
      const unhit = rules.filter(r => (hitCounts.get(r.id) ?? 0) === 0).map(r => r.id);
      if (unhit.length > 0) {
        throw new Error(`Fault injection rules never triggered: ${unhit.join(', ')}`);
      }
    },
  };
}
