import { describe, it, expect } from 'vitest';
import { parseFrontmatterFrame } from '../../../src/foundation/messaging/frontmatter-frame.js';

describe('parseFrontmatterFrame', () => {
  // @verifies Messaging-FRAME
  it('parses standard frontmatter', () => {
    const r = parseFrontmatterFrame('---\nname: foo\nver: 1.0\n---\nhello');
    expect(r.meta).toEqual({ name: 'foo', ver: '1.0' });
    expect(r.body).toBe('hello');
  });

  it('does NOT unquote values (caller responsibility)', () => {
    const r = parseFrontmatterFrame('---\nq: "bar"\n---\nbody');
    expect(r.meta.q).toBe('"bar"');
  });

  it('returns empty meta + raw body when no opener', () => {
    const r = parseFrontmatterFrame('plain text');
    expect(r.meta).toEqual({});
    expect(r.body).toBe('plain text');
  });

  // @verifies Messaging-FRAME
  it('normalizes CRLF to LF', () => {
    const r = parseFrontmatterFrame('---\r\nname: foo\r\n---\r\nbody');
    expect(r.meta.name).toBe('foo');
    expect(r.body).toBe('body');
  });

  // @verifies Messaging-FRAME
  it('splits on first colon only', () => {
    const r = parseFrontmatterFrame('---\nurl: http://x.io/path\n---\n');
    expect(r.meta.url).toBe('http://x.io/path');
  });

  it('skips lines with leading colon (ci <= 0)', () => {
    const r = parseFrontmatterFrame('---\n:bad\nname: foo\n---\n');
    expect(r.meta).toEqual({ name: 'foo' });
  });

  it('handles empty frontmatter block', () => {
    const r = parseFrontmatterFrame('---\n---\nbody');
    expect(r.meta).toEqual({});
    expect(r.body).toBe('body');
  });

  // @verifies Messaging-FRAME
  it('throws on malformed (no closer)', () => {
    expect(() => parseFrontmatterFrame('---\nname: foo\nno closing'))
      .toThrow(/Malformed frontmatter/);
  });

  // @verifies Messaging-FRAME
  it('throws on EOF \\n--- without eofTolerant opt', () => {
    expect(() => parseFrontmatterFrame('---\nname: foo\n---'))
      .toThrow(/Malformed frontmatter/);
  });

  it('accepts EOF \\n--- when eofTolerant=true (phase 953)', () => {
    const r = parseFrontmatterFrame('---\nname: foo\n---', { eofTolerant: true });
    expect(r.meta.name).toBe('foo');
    expect(r.body).toBe('');
  });

  // @verifies Messaging-FRAME
  it('preserves body whitespace except leading delimiter newline', () => {
    const r = parseFrontmatterFrame('---\nname: foo\n---\n\n  hello world  \n\n');
    expect(r.body).toBe('  hello world  \n\n');
  });

  it('trims key/value whitespace', () => {
    const r = parseFrontmatterFrame('---\n  name  :   foo   \n---\nbody');
    expect(r.meta.name).toBe('foo');
  });

  describe('strict mode', () => {
    // @verifies Messaging-FRAME
    it('throws on malformed line without colon', () => {
      expect(() => parseFrontmatterFrame('---\nname: foo\nnot-a-line\n---\nbody', { strict: true }))
        .toThrow(/Malformed frontmatter line/);
    });

    // @verifies Messaging-FRAME
    it('throws on empty key', () => {
      expect(() => parseFrontmatterFrame('---\n: value\n---\nbody', { strict: true }))
        .toThrow(/Empty frontmatter key/);
    });

    // @verifies Messaging-FRAME
    it('throws on duplicate key', () => {
      expect(() => parseFrontmatterFrame('---\nname: foo\nname: bar\n---\nbody', { strict: true }))
        .toThrow(/Duplicate frontmatter key/);
    });

    it('allows blank lines in strict mode', () => {
      const r = parseFrontmatterFrame('---\nname: foo\n\nver: 1.0\n---\nbody', { strict: true });
      expect(r.meta).toEqual({ name: 'foo', ver: '1.0' });
    });

    it('keeps lenient behavior when strict is false', () => {
      const r = parseFrontmatterFrame('---\nname: foo\nname: bar\n:bad\n---\nbody');
      expect(r.meta).toEqual({ name: 'bar' });
    });
  });
});
