import { describe, expect, it } from 'vitest';
import { createSendContentTracker, feedSendContentDelta } from '../../../src/foundation/messaging/tools/send-content-extractor.js';

function feedAll(parts: string[]): string {
  const tracker = createSendContentTracker();
  let out = '';
  for (const part of parts) {
    out += feedSendContentDelta(tracker, part) ?? '';
  }
  return out;
}

describe('send content extractor JSON decoding', () => {
  // @verifies Messaging-ESCAPES
  it('decodes plain ASCII content without escapes', () => {
    expect(feedAll(['{"content":"hello chestnut"}'])).toBe('hello chestnut');
  });

  // @verifies Messaging-ESCAPES
  it('decodes every standard JSON string escape', () => {
    expect(feedAll(['{"content":"a\\"b\\\\c\\/d\\be\\ff\\ng\\rh\\ti"}']))
      .toBe('a"b\\c/d\be\ff\ng\rh\ti');
  });

  // @verifies Messaging-ESCAPES
  it.each([
    { raw: '\\"', expected: '"', closed: false },
    { raw: '\\\\"', expected: '\\', closed: true },
    { raw: '\\\\\\"', expected: '\\"', closed: false },
  ])('uses consecutive backslash parity before a quote ($raw)', ({ raw, expected, closed }) => {
    const tracker = createSendContentTracker();
    expect(feedSendContentDelta(tracker, `{"content":"value${raw}`)).toBe(`value${expected}`);
    expect(tracker.contentClosed).toBe(closed);
  });

  // @verifies Messaging-ESCAPES
  it('closes after even backslashes when braces surround the closing quote', () => {
    const tracker = createSendContentTracker();
    expect(feedSendContentDelta(tracker, '{"content":"value\\\\}"}')).toBe('value\\}');
    expect(tracker.contentClosed).toBe(true);
  });

  // @verifies Messaging-ESCAPES
  it('decodes unicode escapes into CJK characters', () => {
    expect(feedAll(['{"content":"\\u4f60\\u597d\\uff01"}'])).toBe('你好！');
  });

  // @verifies Messaging-ESCAPES
  it('decodes a UTF-16 surrogate pair into one astral character', () => {
    const out = feedAll(['{"content":"\\ud83d\\udc4b"}']);
    expect(out).toBe('👋');
    expect([...out]).toHaveLength(1);
  });

  // @verifies Messaging-ESCAPES
  it('preserves isolated surrogate code units', () => {
    expect(feedAll(['{"content":"\\ud83d!\\udc4b"}']))
      .toBe(`${String.fromCharCode(0xd83d)}!${String.fromCharCode(0xdc4b)}`);
  });

  // @verifies Messaging-ESCAPES
  it('does not decode a unicode escape hidden behind an escaped backslash', () => {
    expect(feedAll(['{"content":"\\\\u4f60"}'])).toBe('\\u4f60');
  });

  // @verifies Messaging-ESCAPES
  it('keeps quotes and braces in mixed content', () => {
    expect(feedAll(['{"content":"say \\"hi\\" } and } more}"}']))
      .toBe('say "hi" } and } more}');
  });

  // @verifies Messaging-LITERAL
  it('keeps malformed and unknown escapes lenient without throwing', () => {
    expect(feedAll(['{"content":"a\\u12x4b\\qc"}'])).toBe('au12x4bqc');
  });

  // @verifies Messaging-ESCAPES
  it('emits nothing until the content prefix is present', () => {
    expect(feedAll(['{"name":"send"'])).toBe('');
  });
});
