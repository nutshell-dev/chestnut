import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSha256Hasher,
  newShortUuid,
  newUuid,
  randomHex,
  sha1Hex,
  sha256Hex,
  sha256ShortHex,
} from '../../../src/foundation/node-utils/index.js';

const injection = vi.hoisted(() => ({
  randomUUIDError: null as unknown,
  randomBytesError: null as unknown,
  createHashError: null as unknown,
  hits: [] as string[],
}));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomUUID: () => {
      if (injection.randomUUIDError !== null) {
        injection.hits.push('randomUUID');
        throw injection.randomUUIDError;
      }
      return actual.randomUUID();
    },
    randomBytes: (size: number) => {
      if (injection.randomBytesError !== null) {
        injection.hits.push('randomBytes');
        throw injection.randomBytesError;
      }
      return actual.randomBytes(size);
    },
    createHash: (algorithm: string, options?: Parameters<typeof actual.createHash>[1]) => {
      if (injection.createHashError !== null) {
        injection.hits.push(`createHash:${String(algorithm)}`);
        throw injection.createHashError;
      }
      return actual.createHash(algorithm, options);
    },
  };
});

function resetInjection(): void {
  injection.randomUUIDError = null;
  injection.randomBytesError = null;
  injection.createHashError = null;
  injection.hits.length = 0;
}

function captureThrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected call to throw, but it returned normally');
}

beforeEach(resetInjection);
afterEach(resetInjection);

describe('NodeUtils native crypto failure propagation', () => {
  it('delegates to native crypto when unarmed', () => {
    expect(newUuid()).toMatch(/^[0-9a-f-]{36}$/);
    expect(randomHex(4)).toMatch(/^[0-9a-f]{8}$/);
    expect(sha256Hex('ok')).toHaveLength(64);
    expect(injection.hits).toEqual([]);
  });

  it('rethrows the original error from randomUUID without fabricating IDs', () => {
    const boom = new Error('entropy pool exhausted');
    injection.randomUUIDError = boom;
    expect(captureThrown(() => newUuid())).toBe(boom);
    expect(captureThrown(() => newShortUuid())).toBe(boom);
    expect(injection.hits).toEqual(['randomUUID', 'randomUUID']);
  });

  it('rethrows the original error from randomBytes without fabricating hex', () => {
    const boom = Object.assign(new Error('rng unavailable'), { code: 'ERR_CRYPTO_RNG' });
    injection.randomBytesError = boom;
    expect(captureThrown(() => randomHex(8))).toBe(boom);
    expect(injection.hits).toEqual(['randomBytes']);
  });

  it('rethrows the original error from createHash across sha1, sha256, short and streaming APIs', () => {
    const boom = new Error('digest backend failed');
    injection.createHashError = boom;
    const calls = [
      () => sha1Hex('a'),
      () => sha256Hex('a'),
      () => sha256ShortHex('a', 8),
      () => createSha256Hasher(),
    ];
    for (const fn of calls) {
      expect(captureThrown(fn)).toBe(boom);
    }
    expect(injection.hits).toEqual([
      'createHash:sha1',
      'createHash:sha256',
      'createHash:sha256',
      'createHash:sha256',
    ]);
  });
});
