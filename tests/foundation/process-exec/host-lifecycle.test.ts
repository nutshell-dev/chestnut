import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCurrentProcessId,
  subscribeHostSignals,
  subscribeHostFatalErrors,
  subscribeHostProcessExit,
  writeHostStderr,
} from '../../../src/foundation/process-exec/index.js';
import type { HostSignal } from '../../../src/foundation/process-exec/index.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const unsubscribe of cleanup.splice(0).reverse()) unsubscribe();
});

function track(unsubscribe: () => void): () => void {
  cleanup.push(unsubscribe);
  return unsubscribe;
}

describe('subscribeHostSignals', () => {
  it('delivers the matching signal for single and multiple subscriptions', () => {
    const single = vi.fn();
    const dual = vi.fn();
    track(subscribeHostSignals(['SIGINT'], single));
    track(subscribeHostSignals(['SIGINT', 'SIGTERM'], dual));

    process.emit('SIGINT');
    process.emit('SIGTERM');

    expect(single.mock.calls).toEqual([['SIGINT']]);
    expect(dual.mock.calls).toEqual([['SIGINT'], ['SIGTERM']]);
  });

  it('unsubscribes only its own listeners and repeated unsubscribe is idempotent', () => {
    const listener = vi.fn();
    const other = vi.fn();
    process.on('SIGINT', other);
    try {
      const unsubscribe = track(subscribeHostSignals(['SIGINT', 'SIGTERM'], listener));
      expect(process.listeners('SIGINT').length).toBeGreaterThan(1);
      unsubscribe();
      unsubscribe();
      process.emit('SIGINT');
      process.emit('SIGTERM');
      expect(listener).not.toHaveBeenCalled();
      expect(other).toHaveBeenCalledOnce();
      expect(process.listeners('SIGINT')).toContain(other);
    } finally {
      process.removeListener('SIGINT', other);
    }
  });

  it('calls removeListener with exact registered pairs', () => {
    const remove = vi.spyOn(process, 'removeListener');
    const on = vi.spyOn(process, 'on');
    const unsubscribe = track(subscribeHostSignals(['SIGINT', 'SIGTERM'], vi.fn()));
    const registrations = on.mock.calls.filter(([event]) => event === 'SIGINT' || event === 'SIGTERM');
    unsubscribe();
    for (const [event, handler] of registrations) {
      expect(remove).toHaveBeenCalledWith(event, handler);
    }
  });
});

describe('subscribeHostFatalErrors', () => {
  it('registers exact caller handler references and delivers events', async () => {
    const onUncaughtException = vi.fn((_error: Error): Promise<void> => Promise.resolve());
    const onUnhandledRejection = vi.fn((_reason: unknown): void => undefined);
    const unsubscribe = track(subscribeHostFatalErrors({ onUncaughtException, onUnhandledRejection }));

    expect(process.listeners('uncaughtException')).toContain(onUncaughtException);
    expect(process.listeners('unhandledRejection')).toContain(onUnhandledRejection);

    const error = new Error('fatal');
    onUncaughtException(error);
    onUnhandledRejection('bad reason');
    expect(onUncaughtException).toHaveBeenCalledWith(error);
    expect(onUnhandledRejection).toHaveBeenCalledWith('bad reason');

    unsubscribe();
    unsubscribe();
    expect(process.listeners('uncaughtException')).not.toContain(onUncaughtException);
    expect(process.listeners('unhandledRejection')).not.toContain(onUnhandledRejection);
  });

  it('supports partial handler sets and does not remove unrelated listeners', () => {
    const other = vi.fn();
    process.on('uncaughtException', other);
    try {
      const onUnhandledRejection = vi.fn();
      const unsubscribe = track(subscribeHostFatalErrors({ onUnhandledRejection }));
      expect(process.listeners('unhandledRejection')).toContain(onUnhandledRejection);
      unsubscribe();
      expect(process.listeners('unhandledRejection')).not.toContain(onUnhandledRejection);
      expect(process.listeners('uncaughtException')).toContain(other);
    } finally {
      process.removeListener('uncaughtException', other);
    }
  });
});

describe('subscribeHostProcessExit', () => {
  it('registers the exact listener reference and unsubscribes idempotently without removing others', () => {
    const listener = vi.fn();
    const other = vi.fn();
    process.on('exit', other);
    try {
      const unsubscribe = track(subscribeHostProcessExit(listener));
      expect(process.listeners('exit')).toContain(listener);
      unsubscribe();
      unsubscribe();
      expect(process.listeners('exit')).not.toContain(listener);
      expect(process.listeners('exit')).toContain(other);
    } finally {
      process.removeListener('exit', other);
    }
  });
});

describe('getCurrentProcessId', () => {
  it('returns the current host process pid as a positive integer', () => {
    const pid = getCurrentProcessId();
    expect(pid).toBe(process.pid);
    expect(Number.isInteger(pid)).toBe(true);
    expect(pid).toBeGreaterThan(0);
  });
});

describe('writeHostStderr', () => {
  it('writes multiline text verbatim in a single stderr call without adding characters', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const message = 'first line\nsecond line 中文😀\n';
      writeHostStderr(message);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(message);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('writes an empty string verbatim without adding characters', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      writeHostStderr('');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('');
    } finally {
      vi.restoreAllMocks();
    }
  });
});
