import { describe, expect, it } from 'vitest';
import { getErrorCode } from '../../../src/foundation/node-utils/index.js';

describe('getErrorCode', () => {
  it('extracts string codes from Error instances and plain objects', () => {
    const error = Object.assign(new Error('missing'), { code: 'ENOENT' });
    expect(getErrorCode(error)).toBe('ENOENT');
    expect(getErrorCode({ code: 'EEXIST' })).toBe('EEXIST');
  });

  it('returns undefined for null, undefined, primitives and non-string or absent codes', () => {
    const numericCodeError = Object.assign(new Error('numeric code'), { code: 123 });
    for (const value of [
      null,
      undefined,
      'ENOENT',
      42,
      new Error('no code'),
      numericCodeError,
    ]) {
      expect(getErrorCode(value)).toBeUndefined();
    }
  });
});
