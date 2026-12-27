/**
 * Phase 2296 Step D: Messaging wire-size measurement uses the writer codec.
 */
import { describe, it, expect } from 'vitest';
import { measureInboxMessage } from '../../../src/foundation/messaging/index.js';
import { encodeInbox } from '../../../src/foundation/messaging/codec-inbox.js';
import type { InboxMessage } from '../../../src/foundation/messaging/index.js';

function message(overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id: 'packet-1',
    type: 'task_result',
    from: 'system',
    to: 'parent-claw',
    content: 'hello world',
    priority: 'normal',
    timestamp: '2026-12-02T00:00:00.000Z',
    ...overrides,
  };
}

describe('Phase 2296 Step D: measureInboxMessage', () => {
  // @verifies Messaging-MEASURE
  it('reports the exact bytes produced by the writer codec', () => {
    const msg = message();
    const size = measureInboxMessage(msg);
    expect(size.wireBytes).toBe(Buffer.byteLength(encodeInbox(msg), 'utf-8'));
    expect(size.maxBytes).toBe(64 * 1024);
    expect(size.fits).toBe(true);
  });

  // @verifies Messaging-MEASURE
  it('counts UTF-8 bytes for multi-byte content and metadata', () => {
    const msg = message({
      content: '中文结果 😀\n'.repeat(50),
      metadata: { note: '多字节 metadata' },
    });
    const size = measureInboxMessage(msg);
    expect(size.wireBytes).toBe(Buffer.byteLength(encodeInbox(msg), 'utf-8'));
    expect(size.wireBytes).toBeGreaterThan(Buffer.byteLength(msg.content, 'utf-8'));
  });

  // @verifies Messaging-MEASURE
  it('supports empty content', () => {
    const msg = message({ content: '' });
    const size = measureInboxMessage(msg);
    expect(size.wireBytes).toBe(Buffer.byteLength(encodeInbox(msg), 'utf-8'));
    expect(size.fits).toBe(true);
  });

  // @verifies Messaging-MEASURE
  it('uses the supplied limits and compares at the exact boundary', () => {
    const msg = message();
    const wire = Buffer.byteLength(encodeInbox(msg), 'utf-8');
    expect(measureInboxMessage(msg, { bodyMaxBytes: wire })).toEqual({
      wireBytes: wire,
      maxBytes: wire,
      fits: true,
    });
    expect(measureInboxMessage(msg, { bodyMaxBytes: wire - 1 })).toEqual({
      wireBytes: wire,
      maxBytes: wire - 1,
      fits: false,
    });
  });

  // @verifies Messaging-MEASURE
  it('exposes only size facts, never the encoded body', () => {
    const size = measureInboxMessage(message({ content: 'secret payload' }));
    expect(Object.keys(size).sort()).toEqual(['fits', 'maxBytes', 'wireBytes']);
    expect(JSON.stringify(size)).not.toContain('secret payload');
  });
});
