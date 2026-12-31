import { describe, expect, it, vi } from 'vitest';
import { createInterruptTargetWatcher } from '../../src/daemon/interrupt-watcher.js';
import type { Watcher, WatcherFactory, WatchEvent } from '../../src/foundation/file-watcher/index.js';

function captureWatcher() {
  let callback: ((event: WatchEvent) => void) | undefined;
  let onReady: (() => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  const factory = vi.fn((
    watchPath: string,
    onEvent: (event: WatchEvent) => void,
    options?: { onReady?: () => void; onError?: (error: Error) => void },
  ) => {
    callback = onEvent;
    onReady = options?.onReady;
    onError = options?.onError;
    return {
      close: vi.fn(() => Promise.resolve()),
      isActive: () => true,
      getPath: () => watchPath,
    } as Watcher;
  }) as unknown as WatcherFactory;
  return {
    factory,
    emit: (event: WatchEvent) => callback?.(event),
    ready: () => onReady?.(),
    fail: (error: Error) => onError?.(error),
  };
}

describe('createInterruptTargetWatcher', () => {
  it('watches only the protected target directory and wakes for directory lifecycle events', () => {
    const captured = captureWatcher();
    const onTargets = vi.fn();
    const onError = vi.fn();
    createInterruptTargetWatcher({
      agentDir: '/test/agent',
      onTargets,
      onError,
      createWatcher: captured.factory,
    });

    expect(captured.factory).toHaveBeenCalledWith(
      '/test/agent/system/interrupts',
      expect.any(Function),
      expect.objectContaining({ recursive: true, persistent: false, stability: 'immediate' }),
    );
    for (const type of ['add', 'change', 'addDir', 'unlink', 'unlinkDir'] as const) {
      captured.emit({ type, path: '/test/agent/system/interrupts/stop-0123456789abcdef' });
    }
    expect(onTargets).toHaveBeenCalledTimes(5);
    expect(onError).not.toHaveBeenCalled();
  });

  it('uses ready as the same reconciliation wake and preserves callback failures', () => {
    const captured = captureWatcher();
    const callbackError = new Error('ready reconcile boom');
    const onTargets = vi.fn(() => { throw callbackError; });
    const onError = vi.fn();
    createInterruptTargetWatcher({
      agentDir: '/test/agent',
      onTargets,
      onError,
      createWatcher: captured.factory,
    });

    captured.ready();

    expect(onTargets).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(callbackError);
  });

  it('routes watcher errors and callback exceptions to the owner', () => {
    const captured = captureWatcher();
    const callbackError = new Error('reconcile boom');
    const watcherError = new Error('watch boom');
    const onTargets = vi.fn(() => { throw callbackError; });
    const onError = vi.fn();
    createInterruptTargetWatcher({
      agentDir: '/test/agent',
      onTargets,
      onError,
      createWatcher: captured.factory,
    });

    captured.emit({ type: 'addDir', path: '/test/agent/system/interrupts/open-0123456789abcdef' });
    captured.fail(watcherError);

    expect(onError).toHaveBeenNthCalledWith(1, callbackError);
    expect(onError).toHaveBeenNthCalledWith(2, watcherError);
  });
});
