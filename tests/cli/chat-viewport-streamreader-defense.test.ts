/** Phase 1325 — StreamReader audit event constant. */
import { describe, it, expect } from 'vitest';
import { VIEWPORT_AUDIT_EVENTS } from '../../src/viewport/viewport-audit-events.js';

describe('phase 1325 chat-viewport streamReader.start defense', () => {
  it('STREAM_READER_START_FAILED const is declared in viewport-audit-events.ts', () => {
    expect(VIEWPORT_AUDIT_EVENTS.STREAM_READER_START_FAILED).toBe('chat_viewport_stream_reader_start_failed');
  });
});
