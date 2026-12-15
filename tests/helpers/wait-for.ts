import { WAIT_FOR_DEFAULT_BUDGET_MS, WAIT_FOR_DEFAULT_POLL_MS } from './test-timeouts.js';

/**
 * Poll until condition returns true or timeout.
 * Supports both sync and async predicates.
 */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS,
  intervalMs = WAIT_FOR_DEFAULT_POLL_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const expired = Symbol('expired');
  let lastError: unknown;
  const makeTimeout = (pending = false): Error => {
    const base = `waitFor timed out after ${timeoutMs}ms`;
    const msg = pending
      ? `${base} (predicate still pending)`
      : lastError instanceof Error
        ? `${base} (last predicate error: ${lastError.message})`
        : base;
    return new Error(msg, lastError === undefined ? undefined : { cause: lastError });
  };

  while (Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiration = new Promise<typeof expired>((resolve) => {
      timer = setTimeout(() => resolve(expired), deadline - Date.now());
    });
    const attempt = Promise.resolve().then(condition).then(
      value => ({ kind: 'value' as const, value }),
      error => ({ kind: 'error' as const, error }),
    );
    try {
      const result = await Promise.race([attempt, expiration]);
      if (result === expired) throw makeTimeout(true);
      if (result.kind === 'error') lastError = result.error;
      else if (result.value) return;
    } finally {
      clearTimeout(timer);
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await new Promise(r => setTimeout(r, Math.min(intervalMs, remaining)));
    }
  }
  throw makeTimeout();
}
