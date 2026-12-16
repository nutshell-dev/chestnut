import { describe, expect, it } from 'vitest';
import { resolveProjectMaxWorkers } from '../../.config/vitest.config.js';

describe('resolveProjectMaxWorkers', () => {
  it.each([
    ['an empty override', '', 4],
    ['a value above the cap', '64', 4],
    ['one', '1', 1],
    ['the cap', '4', 4],
    ['zero', '0', 4],
    ['a negative value', '-2', 4],
    ['a non-numeric value', 'invalid', 4],
  ])('resolves %s', (_name, override, expected) => {
    expect(resolveProjectMaxWorkers(4, override)).toBe(expected);
  });

  it('allows a cap of 64 when requested', () => {
    expect(resolveProjectMaxWorkers(64, '64')).toBe(64);
  });

  it('does not read legacy VITEST_MAX_THREADS', () => {
    const previousWorkers = process.env.VITEST_MAX_WORKERS;
    const previousThreads = process.env.VITEST_MAX_THREADS;
    try {
      delete process.env.VITEST_MAX_WORKERS;
      process.env.VITEST_MAX_THREADS = '1';
      expect(resolveProjectMaxWorkers(4)).toBe(4);
    } finally {
      if (previousWorkers === undefined) delete process.env.VITEST_MAX_WORKERS;
      else process.env.VITEST_MAX_WORKERS = previousWorkers;
      if (previousThreads === undefined) delete process.env.VITEST_MAX_THREADS;
      else process.env.VITEST_MAX_THREADS = previousThreads;
    }
  });
});
