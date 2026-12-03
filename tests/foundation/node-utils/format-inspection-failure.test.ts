import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatErr } from '../../../src/foundation/node-utils/index.js';

const injection = vi.hoisted(() => ({
  failures: new Map<unknown, unknown>(),
  faults: [] as Array<{ value: unknown; options: unknown }>,
}));

vi.mock('node:util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:util')>();
  const inspect = Object.assign((...args: Parameters<typeof actual.inspect>) => {
    const [value, options] = args;
    if (injection.failures.has(value)) {
      injection.faults.push({ value, options });
      throw injection.failures.get(value);
    }
    return actual.inspect(...args);
  }, actual.inspect);
  return { ...actual, inspect };
});

beforeEach(() => { injection.failures.clear(); injection.faults.length = 0; });
afterEach(() => { injection.failures.clear(); injection.faults.length = 0; });

function throwingCode(failure: unknown): Error {
  const input = new Error('primary evidence');
  void input.stack;
  Object.defineProperty(input, 'code', { get() { throw failure; } });
  return input;
}

describe('formatErr native inspection failure boundary', () => {
  it('delegates unarmed input to native inspect and preserves normal output', () => {
    expect(formatErr(new Error('normal error'))).toBe('normal error');
    expect(formatErr({ evidence: 'native evidence' })).toContain("evidence: 'native evidence'");
    expect(injection.faults).toEqual([]);
  });
  it('retains primary formatting and secondary inspection failures', () => {
    const primary = new Error('primary formatting failure');
    const secondary = new Error('secondary inspection failure');
    const input = throwingCode(primary);
    injection.failures.set(input, secondary);
    const output = formatErr(input);
    expect(injection.faults).toHaveLength(1);
    expect(injection.faults[0]?.value).toBe(input);
    expect(injection.faults[0]?.options).toMatchObject({ customInspect: false, getters: false });
    expect(output).toContain('primary formatting failure');
    expect(output).toContain('secondary inspection failure');
    expect(output).toContain('; input: [uninspectable type=object; inspection-failure=');
    expect(output).not.toContain('\n');
  });
  it('terminates repeated same-value inspection failures without losing original input', () => {
    const secondary = new Error('repeated inspection failure');
    injection.failures.set(secondary, secondary);
    const output = formatErr(throwingCode(secondary));
    // More than one injection proves recursion; the returned depth marker proves its explicit end.
    expect(injection.faults.length).toBeGreaterThan(1);
    for (const fault of injection.faults) {
      expect(fault.value).toBe(secondary);
      expect(fault.options).toMatchObject({ customInspect: false, getters: false });
    }
    expect(output).toContain('[depth-limit]');
    expect(output).toContain('inspection-failure=');
    expect(output).toContain('primary evidence');
    expect(output).not.toContain('\n');
  });
});
