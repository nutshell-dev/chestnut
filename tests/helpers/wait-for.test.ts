import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from './wait-for.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS, WAIT_FOR_DEFAULT_POLL_MS } from './test-timeouts.js';

async function getRejection(promise: Promise<void>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected waitFor to reject');
}

describe('waitFor', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('resolves when a synchronous predicate succeeds', async () => {
    const condition = vi.fn(() => true);

    await expect(waitFor(condition, WAIT_FOR_DEFAULT_BUDGET_MS, WAIT_FOR_DEFAULT_POLL_MS)).resolves.toBeUndefined();
    expect(condition).toHaveBeenCalledTimes(1);
  });

  it('applies the total deadline to a pending asynchronous predicate', async () => {
    vi.useFakeTimers();
    const condition = vi.fn(() => new Promise<boolean>(() => {}));
    const rejection = getRejection(waitFor(condition, WAIT_FOR_DEFAULT_BUDGET_MS, WAIT_FOR_DEFAULT_POLL_MS));

    await vi.advanceTimersByTimeAsync(WAIT_FOR_DEFAULT_BUDGET_MS);
    const error = await rejection;

    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('expected an Error rejection');
    expect(error.message).toBe(`waitFor timed out after ${WAIT_FOR_DEFAULT_BUDGET_MS}ms (predicate still pending)`);
    expect(condition).toHaveBeenCalledTimes(1);
  });

  it('keeps the last predicate error as the timeout cause', async () => {
    vi.useFakeTimers();
    const firstError = new Error('first predicate failure');
    const lastError = new Error('last predicate failure');
    let calls = 0;
    const condition = vi.fn(() => {
      throw calls++ === 0 ? firstError : lastError;
    });
    const rejection = getRejection(waitFor(condition, WAIT_FOR_DEFAULT_POLL_MS * 2, WAIT_FOR_DEFAULT_POLL_MS));

    await vi.advanceTimersByTimeAsync(WAIT_FOR_DEFAULT_POLL_MS * 2);
    const error = await rejection;

    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('expected an Error rejection');
    expect(error.message).toContain(`waitFor timed out after ${WAIT_FOR_DEFAULT_POLL_MS * 2}ms`);
    expect(error.message).toContain(`last predicate error: ${lastError.message}`);
    expect(error.cause).toBe(lastError);
    expect(condition).toHaveBeenCalledTimes(2);
  });
});
