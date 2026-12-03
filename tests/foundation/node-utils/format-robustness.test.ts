import { describe, it, expect, vi } from 'vitest';
import { inspect } from 'node:util';
import { formatErr } from '../../../src/foundation/node-utils/index.js';

/**
 * Phase 2300 — formatErr exceptional-input projection.
 *
 * 行为契约：formatErr 遇到属性读取、转换、代理、inspect hook 或非法返回类型
 * 等异常输入时不得再次抛错；失败本身与原输入都要投影为可观察、单行的字符串。
 * 15 项真实异常输入走公开 barrel；inspect 自身失败的跨版本可移植覆盖
 * 归 format-inspection-failure.test.ts，仅对原生依赖边界注入故障。
 */

function throwingField(field: string, failure: unknown): Error {
  const error = new Error(field === 'name' ? '' : 'primary evidence');
  void error.stack;
  Object.defineProperty(error, field, { get() { throw failure; }, configurable: true });
  return error;
}

describe('formatErr exceptional input projection', () => {
  it.each(['code', 'message', 'name', 'cause'])('retains %s read failure and input evidence', field => {
    const output = formatErr(throwingField(field, new Error(`${field} getter failed`)));
    expect(output).toContain('[formatErr failed:');
    expect(output).toContain(`${field} getter failed`);
    expect(output).toContain('; input:');
    expect(output).not.toContain('\n');
    if (field === 'code' || field === 'cause') expect(output).toContain('primary evidence');
  });
  it('retains outer input when nested cause property throws', () => {
    const output = formatErr(new Error('outer primary', { cause: throwingField('code', new Error('nested failure')) }));
    expect(output).toContain('outer primary');
    expect(output).toContain('nested failure');
    expect(output).toContain('; input:');
  });
  it.each(['code', 'message'])('retains %s conversion failure', field => {
    const error = new Error('primary evidence');
    Object.assign(error, { [field]: { [Symbol.toPrimitive]() { throw new Error('conversion failure'); } } });
    // A message object is only coerced when a truthy code produces the prefix.
    if (field === 'message') Object.assign(error, { code: 'E_TEST' });
    const output = formatErr(error);
    expect(output).toContain('conversion failure');
    expect(output).toContain('; input:');
  });
  it('fallback inspection never re-enters custom inspect on original or secondary input', () => {
    const secondaryHook = vi.fn(() => { throw new Error('secondary hook must not run'); });
    const secondary = { evidence: 'secondary evidence', [inspect.custom]: secondaryHook };
    const primaryHook = vi.fn(() => { throw secondary; });
    const input = { evidence: 'primary evidence', [inspect.custom]: primaryHook };
    const output = formatErr(input);
    expect(output).toContain('primary evidence');
    expect(output).toContain('secondary evidence');
    expect(primaryHook).toHaveBeenCalledTimes(1);
    expect(secondaryHook).not.toHaveBeenCalled();
  });
  it('contains revoked proxy failure without trying string coercion', () => {
    const pair = Proxy.revocable({}, {}); pair.revoke();
    const output = formatErr(pair.proxy);
    expect(output).toContain('[formatErr failed:');
    expect(output).toContain('input: <Revoked Proxy>');
  });
  it('retains failed prototype inspection and proxy target evidence', () => {
    const input = new Proxy({ evidence: 'primary evidence' }, { getPrototypeOf() { throw new Error('prototype failure'); } });
    const output = formatErr(input);
    expect(output).toContain('prototype failure');
    expect(output).toContain('primary evidence');
  });
  it.each([undefined, null, Symbol('secondary')])('represents primitive thrown value %s explicitly', failure => {
    const output = formatErr(throwingField('code', failure));
    expect(output).toContain(`[formatErr failed: ${String(failure)}; input:`);
    expect(output).toContain('primary evidence');
  });
  it.each(['message', 'name'])('non-string %s cannot escape the string boundary', field => {
    const error = new Error(field === 'name' ? '' : 'primary'); void error.stack;
    Object.assign(error, { [field]: { evidence: 'non-string result evidence' } });
    const output = formatErr(error);
    expect(typeof output).toBe('string');
    expect(output).toContain('non-string projection');
    expect(output).toContain('non-string result evidence');
    expect(output).toContain('; input:');
  });
});
