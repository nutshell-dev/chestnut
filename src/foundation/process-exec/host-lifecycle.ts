/**
 * @module L1.ProcessExec.host-lifecycle
 * Neutral host lifecycle event subscriptions with idempotent teardown.
 * Callers own shutdown/failure policy; this module only manages listener identity.
 */

export type HostSignal = 'SIGINT' | 'SIGTERM';

export interface HostFatalErrorHandlers {
  readonly onUncaughtException?: (error: Error) => void | Promise<void>;
  readonly onUnhandledRejection?: (reason: unknown) => void | Promise<void>;
}

/**
 * Subscribe to the specified host termination signals and return an idempotent
 * unsubscribe function. Only the handlers registered by this call are removed.
 */
export function subscribeHostSignals(
  signals: readonly HostSignal[],
  listener: (signal: HostSignal) => void,
): () => void {
  const registered: Array<readonly [HostSignal, () => void]> = [];
  let active = true;
  for (const signal of signals) {
    const handler = (): void => {
      if (!active) return;
      listener(signal);
    };
    process.on(signal, handler);
    registered.push([signal, handler]);
  }
  return (): void => {
    if (!active) return;
    active = false;
    for (const [signal, handler] of registered) {
      process.removeListener(signal, handler);
    }
    registered.length = 0;
  };
}

/**
 * Subscribe to host uncaughtException / unhandledRejection events and return an
 * idempotent unsubscribe function. Registers the caller's handler functions
 * directly so listener identity and returned promises remain observable.
 */
export function subscribeHostFatalErrors(handlers: HostFatalErrorHandlers): () => void {
  let active = true;
  const { onUncaughtException, onUnhandledRejection } = handlers;
  if (onUncaughtException) {
    process.on('uncaughtException', onUncaughtException);
  }
  if (onUnhandledRejection) {
    process.on('unhandledRejection', onUnhandledRejection);
  }
  return (): void => {
    if (!active) return;
    active = false;
    if (onUncaughtException) {
      process.removeListener('uncaughtException', onUncaughtException);
    }
    if (onUnhandledRejection) {
      process.removeListener('unhandledRejection', onUnhandledRejection);
    }
  };
}

/**
 * Subscribe to the synchronous host process exit hook and return an idempotent
 * unsubscribe function. Registers the listener directly.
 */
export function subscribeHostProcessExit(listener: (code: number) => void): () => void {
  let active = true;
  process.on('exit', listener);
  return (): void => {
    if (!active) return;
    active = false;
    process.removeListener('exit', listener);
  };
}

/** Return the OS process identifier of the current host process. */
export function getCurrentProcessId(): number {
  return process.pid;
}

/**
 * Write raw diagnostic text directly to host stderr without buffering,
 * formatting, or callback recursion.
 */
export function writeHostStderr(message: string): void {
  process.stderr.write(message);
}
