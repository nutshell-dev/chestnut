import { describe, it, expect } from 'vitest';
import { makeToolUseId } from '../../../src/foundation/llm-provider/tool-use-id.js';

describe('ToolUseId brand (phase 140 Step B)', () => {
  it('makeToolUseId returns a branded string', () => {
    const id = makeToolUseId('call_01_abc123');
    expect(String(id)).toBe('call_01_abc123');
  });

  it('makeToolUseId throws on empty string', () => {
    expect(() => makeToolUseId('')).toThrow(/expected non-empty string/);
  });

  it('runtime equivalent to plain string (toString / String)', () => {
    const raw = 'call_42_xyz789';
    const branded = makeToolUseId(raw);
    expect(branded.toString()).toBe(raw);
    expect(String(branded)).toBe(raw);
    // Brand is structurally a string at runtime
    expect(typeof branded).toBe('string');
  });
});
