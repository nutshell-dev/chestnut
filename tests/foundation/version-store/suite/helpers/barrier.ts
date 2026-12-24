import { expect } from 'vitest';
import { TEST_CLI_PROCESS_TIMEOUT_MS } from '../../../../helpers/test-timeouts.js';

/** A deterministic rendezvous: tests must observe arrival before releasing the operation. */
export interface TestBarrier {
  readonly entered: Promise<void>;
  readonly released: Promise<void>;
  readonly arrivals: () => number;
  readonly reached: () => boolean;
  arrive: () => void;
  waitUntilReached: () => Promise<void>;
  release: () => void;
  assertReached: () => void;
}

export function createBarrier(expectedParties = 1, timeoutMs = TEST_CLI_PROCESS_TIMEOUT_MS): TestBarrier {
  if (!Number.isInteger(expectedParties) || expectedParties < 1) {
    throw new Error('expectedParties must be a positive integer');
  }
  let arrivals = 0;
  let didRelease = false;
  let markEntered!: () => void;
  let markReleased!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const released = new Promise<void>(resolve => { markReleased = resolve; });
  const barrier: TestBarrier = {
    entered,
    released,
    arrivals: () => arrivals,
    reached: () => arrivals === expectedParties,
    arrive: () => {
      if (didRelease) throw new Error('cannot arrive after barrier release');
      arrivals++;
      if (arrivals > expectedParties) throw new Error('too many barrier arrivals');
      if (arrivals === expectedParties) markEntered();
    },
    waitUntilReached: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(
              `barrier timed out: ${arrivals}/${expectedParties} parties arrived`,
            )), timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    release: () => {
      if (didRelease) return;
      barrier.assertReached();
      didRelease = true;
      markReleased();
    },
    assertReached: () => expect(arrivals, 'all parties must reach the real window').toBe(expectedParties),
  };
  return barrier;
}
