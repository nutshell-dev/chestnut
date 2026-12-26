import { describe, expect, it } from 'vitest';
import {
  createSha256Hasher,
  encodeUtf8Bytes,
  newShortUuid,
  newUuid,
  randomHex,
  sha1Hex,
  sha256Hex,
  sha256ShortHex,
  uuidToShort,
} from '../../../src/foundation/node-utils/index.js';

describe('NodeUtils id primitives', () => {
  it('generates RFC 4122 v4 UUIDs with distinct values', () => {
    const a = newUuid();
    const b = newUuid();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(b).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
  });

  it('derives default 8-char and custom-length short IDs from UUIDs', () => {
    const sample = '12345678-9abc-4def-8012-3456789abcde';
    expect(uuidToShort(sample)).toBe('12345678');
    expect(uuidToShort(sample, 12)).toBe('12345678-9ab');
    expect(uuidToShort(sample, 0)).toBe('');
    expect(newShortUuid()).toMatch(/^[0-9a-f]{8}$/);
    expect(newShortUuid(13)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}$/);
  });

  it('generates lowercase hex strings of exactly 2 * byteLen characters', () => {
    expect(randomHex(0)).toBe('');
    const a = randomHex(16);
    const b = randomHex(16);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});

describe('NodeUtils hash primitives', () => {
  it('computes deterministic SHA-1 hex digests for string and Uint8Array inputs', () => {
    expect(sha1Hex('')).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
    expect(sha1Hex('abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect(sha1Hex(encodeUtf8Bytes('栗子🌰'))).toBe(sha1Hex('栗子🌰'));
  });

  it('computes deterministic SHA-256 and short digests for string and Uint8Array inputs', () => {
    const expected = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    expect(sha256Hex('test')).toBe(expected);
    expect(sha256Hex(encodeUtf8Bytes('test'))).toBe(expected);
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256ShortHex('test', 8)).toBe('9f86d081');
    expect(sha256ShortHex(encodeUtf8Bytes('test'), 12)).toBe('9f86d081884c');
  });

  it('produces identical SHA-256 digest across multi-chunk string/Uint8Array streaming updates', () => {
    const full = 'alpha-栗子🌰-beta-gamma';
    const hasher = createSha256Hasher();
    hasher.update('alpha-');
    hasher.update(encodeUtf8Bytes('栗子🌰'));
    hasher.update('');
    hasher.update('-beta-');
    hasher.update(encodeUtf8Bytes('gamma'));
    expect(hasher.digest()).toBe(sha256Hex(full));
  });
});
