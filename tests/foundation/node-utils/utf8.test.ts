import { describe, expect, it } from 'vitest';
import {
  InvalidUnicodeStringError,
  assertWellFormedUnicode,
  truncateUtf8Prefix,
  utf8ByteLength,
  truncateUtf8Suffix,
  decodeUtf8Bytes,
  decodeHexUtf8,
  encodeUtf8Bytes,
  decodeUtf8BytesStrict,
} from '../../../src/foundation/node-utils/utf8.js';
import { createUtf8StreamDecoder } from '../../../src/foundation/node-utils/stream-decoder.js';

describe('assertWellFormedUnicode', () => {
  it('accepts empty string', () => {
    expect(() => assertWellFormedUnicode('')).not.toThrow();
  });

  it('accepts ASCII', () => {
    expect(() => assertWellFormedUnicode('hello')).not.toThrow();
  });

  it('accepts BMP CJK', () => {
    expect(() => assertWellFormedUnicode('中文')).not.toThrow();
  });

  it('accepts emoji surrogate pair', () => {
    expect(() => assertWellFormedUnicode('😀')).not.toThrow();
  });

  it('rejects lone high surrogate', () => {
    expect(() => assertWellFormedUnicode('a\uD83Db')).toThrow(InvalidUnicodeStringError);
  });

  it('rejects lone low surrogate', () => {
    expect(() => assertWellFormedUnicode('a\uDC00b')).toThrow(InvalidUnicodeStringError);
  });

  it('reports code unit index and value', () => {
    try {
      assertWellFormedUnicode('abc\uD83D');
      expect.fail('should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidUnicodeStringError);
      expect((error as InvalidUnicodeStringError).codeUnitIndex).toBe(3);
      expect((error as InvalidUnicodeStringError).codeUnit).toBe(0xd83d);
    }
  });
});

describe('truncateUtf8Prefix', () => {
  it('returns empty for empty string or zero budget', () => {
    expect(truncateUtf8Prefix('', 0)).toBe('');
    expect(truncateUtf8Prefix('', 100)).toBe('');
    expect(truncateUtf8Prefix('hello', 0)).toBe('');
  });

  it('accepts exact ASCII budget', () => {
    expect(truncateUtf8Prefix('hello', 5)).toBe('hello');
  });

  it('truncates ASCII under budget', () => {
    expect(truncateUtf8Prefix('hello world', 5)).toBe('hello');
  });

  it('keeps whole CJK code point when it fits', () => {
    // '中' = 3 UTF-8 bytes
    expect(truncateUtf8Prefix('中', 3)).toBe('中');
  });

  it('drops CJK code point when budget is too small', () => {
    expect(truncateUtf8Prefix('中', 2)).toBe('');
  });

  it('keeps whole emoji when it fits', () => {
    // 😀 = U+1F600 = 4 UTF-8 bytes
    expect(truncateUtf8Prefix('😀', 4)).toBe('😀');
  });

  it('drops emoji when budget is smaller than 4 bytes', () => {
    expect(truncateUtf8Prefix('😀', 3)).toBe('');
  });

  it('keeps prefix ASCII and drops emoji crossing 100-byte boundary', () => {
    const content = `${'a'.repeat(99)}😀tail`;
    const result = truncateUtf8Prefix(content, 100);
    expect(result).toBe('a'.repeat(99));
    expect(Buffer.byteLength(result, 'utf8')).toBe(99);
  });

  it('keeps emoji when budget covers it', () => {
    const content = `${'a'.repeat(96)}😀tail`;
    const result = truncateUtf8Prefix(content, 100);
    expect(result).toBe(`${'a'.repeat(96)}😀`);
    expect(Buffer.byteLength(result, 'utf8')).toBe(100);
  });

  it('rejects lone high surrogate', () => {
    expect(() => truncateUtf8Prefix('a\uD83D', 100)).toThrow(InvalidUnicodeStringError);
  });

  it('rejects lone low surrogate', () => {
    expect(() => truncateUtf8Prefix('a\uDC00', 100)).toThrow(InvalidUnicodeStringError);
  });

  it('rejects negative maxBytes', () => {
    expect(() => truncateUtf8Prefix('hello', -1)).toThrow(RangeError);
  });

  it('rejects non-integer maxBytes', () => {
    expect(() => truncateUtf8Prefix('hello', 1.5)).toThrow(RangeError);
  });

  it('result is always original prefix', () => {
    const result = truncateUtf8Prefix('hello world', 7);
    expect('hello world'.startsWith(result)).toBe(true);
  });

  it('result byte length never exceeds budget', () => {
    const input = 'abc 中文 😀🎉 end';
    for (let budget = 0; budget <= 30; budget++) {
      const result = truncateUtf8Prefix(input, budget);
      expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(budget);
    }
  });
});

describe('utf8ByteLength', () => {
  it('measures ASCII, CJK, emoji and empty string', () => {
    expect(utf8ByteLength('hello')).toBe(5);
    expect(utf8ByteLength('中文')).toBe(6);
    expect(utf8ByteLength('😀')).toBe(4);
    expect(utf8ByteLength('')).toBe(0);
  });
});

describe('truncateUtf8Suffix', () => {
  it('returns empty for empty string or zero budget', () => {
    expect(truncateUtf8Suffix('', 10)).toBe('');
    expect(truncateUtf8Suffix('中文', 0)).toBe('');
  });

  it('returns original input when byte length fits budget', () => {
    expect(truncateUtf8Suffix('中文😀', 10)).toBe('中文😀');
    expect(truncateUtf8Suffix('hello', 5)).toBe('hello');
  });

  it('skips continuation bytes and keeps whole trailing code points', () => {
    const input = 'abc中文😀';
    for (let budget = 1; budget <= utf8ByteLength(input); budget++) {
      const result = truncateUtf8Suffix(input, budget);
      expect(result).not.toContain('\uFFFD');
      expect(utf8ByteLength(result)).toBeLessThanOrEqual(budget);
      expect(input.endsWith(result)).toBe(true);
    }
    expect(truncateUtf8Suffix('中', 2)).toBe('');
    expect(truncateUtf8Suffix('a😀', 3)).toBe('');
  });

  it('rejects negative, non-integer and unsafe maxBytes', () => {
    expect(() => truncateUtf8Suffix('abc', -1)).toThrow(RangeError);
    expect(() => truncateUtf8Suffix('abc', 1.5)).toThrow(RangeError);
    expect(() => truncateUtf8Suffix('abc', Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
  });
});

describe('decodeUtf8Bytes', () => {
  it('decodes full arrays and subarray views with byteOffset/byteLength', () => {
    const text = '中文😀tail';
    const full = Buffer.from(text, 'utf8');
    expect(decodeUtf8Bytes(full)).toBe(text);
    const padded = Buffer.concat([Buffer.from('xxxx'), full, Buffer.from('yyyy')]);
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 4, full.byteLength);
    expect(decodeUtf8Bytes(view.subarray(0))).toBe(text);
    const mid = Buffer.from('中文😀', 'utf8').subarray(3);
    expect(decodeUtf8Bytes(mid)).toBe('文😀');
  });
});

describe('decodeHexUtf8', () => {
  it('round-trips ASCII and multibyte UTF-8 hex', () => {
    expect(decodeHexUtf8(Buffer.from('hello', 'utf8').toString('hex'))).toBe('hello');
    expect(decodeHexUtf8(Buffer.from('中文😀', 'utf8').toString('hex'))).toBe('中文😀');
  });
});

describe('createUtf8StreamDecoder', () => {
  it('decodes multibyte characters split into single-byte chunks', () => {
    const input = '😀中a😀文';
    const bytes = Buffer.from(input, 'utf8');
    const decoder = createUtf8StreamDecoder();
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += decoder.write(bytes.subarray(i, i + 1));
    }
    out += decoder.end();
    expect(out).toBe(input);
    expect(out).not.toContain('\uFFFD');
  });
});

describe('encodeUtf8Bytes and decodeUtf8BytesStrict', () => {
  it('round-trips ASCII, CJK and four-byte emoji as Uint8Array', () => {
    const input = 'ASCII 中文 😀🚀';
    const bytes = encodeUtf8Bytes(input);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(bytes)).toBe(false);
    expect(decodeUtf8BytesStrict(bytes)).toBe(input);
  });

  it('throws TypeError on invalid UTF-8 sequences instead of U+FFFD replacement', () => {
    for (const bytes of [
      new Uint8Array([0xff, 0xfe]),
      new Uint8Array([0xe4, 0xb8]),
    ]) {
      expect(() => decodeUtf8BytesStrict(bytes)).toThrow(TypeError);
      expect(decodeUtf8Bytes(bytes)).toContain('\uFFFD');
    }
  });
});
