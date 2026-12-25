/**
 * Native global timer/clock reference snapshot and integrity guard.
 *
 * In shared-worker pools (fast/arch with isolate: false), a test file that calls
 * vi.useRealTimers() before vi.restoreAllMocks() can overwrite native globals
 * with uninstalled fake timer references. Capturing the pristine references once
 * per worker lets afterAll detect, self-heal and report the offending file.
 */

export interface NativeTimerSnapshot {
  setTimeout: typeof globalThis.setTimeout;
  clearTimeout: typeof globalThis.clearTimeout;
  setInterval: typeof globalThis.setInterval;
  clearInterval: typeof globalThis.clearInterval;
  dateNow: typeof Date.now;
  performanceNow: typeof performance.now;
}

const NATIVE_TIMERS_SYMBOL = Symbol.for('chestnut.vitest.nativeTimers');

type GlobalWithTimerSnapshot = typeof globalThis & {
  [NATIVE_TIMERS_SYMBOL]?: NativeTimerSnapshot;
};

function readCurrent(): NativeTimerSnapshot {
  return {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    dateNow: Date.now,
    performanceNow: performance.now,
  };
}

export function captureNativeTimers(): NativeTimerSnapshot {
  const g = globalThis as GlobalWithTimerSnapshot;
  if (g[NATIVE_TIMERS_SYMBOL]) return g[NATIVE_TIMERS_SYMBOL];
  const snapshot = readCurrent();
  g[NATIVE_TIMERS_SYMBOL] = snapshot;
  return snapshot;
}

export function verifyAndRestoreNativeTimers(snapshot?: NativeTimerSnapshot): string[] {
  const snap = snapshot ?? captureNativeTimers();
  const mutated: string[] = [];

  if (globalThis.setTimeout !== snap.setTimeout) mutated.push('globalThis.setTimeout');
  if (globalThis.clearTimeout !== snap.clearTimeout) mutated.push('globalThis.clearTimeout');
  if (globalThis.setInterval !== snap.setInterval) mutated.push('globalThis.setInterval');
  if (globalThis.clearInterval !== snap.clearInterval) mutated.push('globalThis.clearInterval');
  if (Date.now !== snap.dateNow) mutated.push('Date.now');
  if (performance.now !== snap.performanceNow) mutated.push('performance.now');

  if (mutated.length > 0) {
    globalThis.setTimeout = snap.setTimeout;
    globalThis.clearTimeout = snap.clearTimeout;
    globalThis.setInterval = snap.setInterval;
    globalThis.clearInterval = snap.clearInterval;
    Date.now = snap.dateNow;
    performance.now = snap.performanceNow;
  }

  return mutated;
}
