import { describe, it, expect, vi } from 'vitest';
import { inspect } from 'node:util';
import { formatErr } from '../../../src/foundation/node-utils/index.js';

/**
 * Phase 2300 — formatErr exceptional-input projection.
 *
 * 行为契约：formatErr 遇到属性读取、转换、代理、inspect hook 或非法返回类型
 * 等异常输入时不得再次抛错；失败本身与原输入都要投影为可观察、单行的字符串。
 * 17 项异常输入场景走公开 barrel，原生 inspect 仍可能执行特殊 getter 的边界
 * （Symbol.toStringTag）以真实抛错覆盖，不 mock 核心 formatter / util.inspect。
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
  it('explicitly marks inspection failure instead of losing it or throwing', () => {
    const input = throwingField('code', new Error('primary formatting failure'));
    Object.defineProperty(input, Symbol.toStringTag, { get() { throw new Error('tag inspection failure'); } });
    const output = formatErr(input);
    expect(output).toContain('primary formatting failure');
    expect(output).toContain('tag inspection failure');
    expect(output).toContain('uninspectable type=object');
    expect(output).toContain('inspection-failure=');
  });
  it('terminates when inspection repeatedly throws the same uninspectable value', () => {
    const failure = new Error('secondary'); void failure.stack;
    Object.defineProperty(failure, Symbol.toStringTag, { get() { throw failure; } });
    const output = formatErr(throwingField('code', failure));
    expect(output).toContain('[depth-limit]');
    expect(output).toContain('primary evidence');
    expect(output).not.toContain('\n');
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
