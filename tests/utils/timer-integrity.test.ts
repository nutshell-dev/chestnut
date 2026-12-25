import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureNativeTimers,
  verifyAndRestoreNativeTimers,
} from './timer-integrity.js';

const native = captureNativeTimers();

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  verifyAndRestoreNativeTimers(native);
});

describe('timer-integrity guard', () => {
  it('returns empty array and leaves references untouched when timers are native', () => {
    const beforeSetTimeout = globalThis.setTimeout;
    const beforeDateNow = Date.now;
    expect(verifyAndRestoreNativeTimers(native)).toEqual([]);
    expect(globalThis.setTimeout).toBe(beforeSetTimeout);
    expect(Date.now).toBe(beforeDateNow);
  });

  it('detects setTimeout replacement, reports it, and restores native setTimeout', () => {
    const customSetTimeout = ((..._args: unknown[]) => 0) as unknown as typeof globalThis.setTimeout;
    globalThis.setTimeout = customSetTimeout;

    const mutated = verifyAndRestoreNativeTimers(native);

    expect(mutated).toEqual(['globalThis.setTimeout']);
    expect(globalThis.setTimeout).toBe(native.setTimeout);
  });

  it('detects simultaneous Date.now and setInterval drift and restores both', () => {
    Date.now = () => 12345;
    globalThis.setInterval = ((..._args: unknown[]) => 0) as unknown as typeof globalThis.setInterval;

    const mutated = verifyAndRestoreNativeTimers(native);

    expect(mutated).toHaveLength(2);
    expect(mutated).toEqual(expect.arrayContaining(['globalThis.setInterval', 'Date.now']));
    expect(globalThis.setInterval).toBe(native.setInterval);
    expect(Date.now).toBe(native.dateNow);
  });

  it('catches useRealTimers-before-restoreAllMocks corruption and restores working native timer', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'setTimeout');
    // Intentional wrong order to reproduce the cross-file pollution mechanism:
    vi.useRealTimers();
    vi.restoreAllMocks();

    expect(globalThis.setTimeout).not.toBe(native.setTimeout);

    const mutated = verifyAndRestoreNativeTimers(native);

    expect(mutated).toEqual(['globalThis.setTimeout']);
    expect(globalThis.setTimeout).toBe(native.setTimeout);

    // time-fixture: short real delay proves the restored setTimeout fires callbacks for real
    const CALLBACK_DELAY_MS = 5;
    // time-fixture: bounded guard fails fast instead of hanging if the timer is still fake
    const CALLBACK_GUARD_MS = 2_000;
    const fired = await new Promise<boolean>((resolve) => {
      const guard = native.setTimeout(() => resolve(false), CALLBACK_GUARD_MS);
      globalThis.setTimeout(() => {
        native.clearTimeout(guard);
        resolve(true);
      }, CALLBACK_DELAY_MS);
    });
    expect(fired).toBe(true);
  });
});
