import { describe, expect, it } from 'vitest';
import {
  decodeAgentAccessBinding,
  sameAgentAccess,
} from '../../../src/foundation/tools/index.js';

const SCOPE = 'a'.repeat(64);
const POLICY = 'b'.repeat(64);

function validBinding() {
  return {
    schema_version: 1,
    subject: 'alpha',
    scope: SCOPE,
    policyRevision: POLICY,
  };
}

describe('decodeAgentAccessBinding', () => {
  // @verifies Tools-ACCESS-BINDING
  it('returns an independent deep-frozen value', () => {
    const input = validBinding();
    const decoded = decodeAgentAccessBinding(input);

    expect(decoded).toEqual(input);
    expect(decoded).not.toBe(input);
    expect(Object.isFrozen(decoded)).toBe(true);

    input.subject = 'changed';
    input.scope = 'c'.repeat(64);
    expect(decoded.subject).toBe('alpha');
    expect(decoded.scope).toBe(SCOPE);
    expect(() => {
      (decoded as unknown as { subject: string }).subject = 'other';
    }).toThrow(TypeError);
  });

  // @verifies Tools-ACCESS-BINDING
  it.each([
    ['null', null],
    ['array', []],
    ['primitive', 'alpha'],
    ['class instance', Object.assign(new Date(), validBinding())],
    ['custom prototype', Object.assign(Object.create({}), validBinding())],
    ['unknown version', { ...validBinding(), schema_version: 2 }],
    ['string version', { ...validBinding(), schema_version: '1' }],
    ['extra key', { ...validBinding(), extra: true }],
    ['empty subject', { ...validBinding(), subject: '' }],
    ['null subject', { ...validBinding(), subject: null }],
    ['short scope', { ...validBinding(), scope: 'abc' }],
    ['uppercase scope', { ...validBinding(), scope: SCOPE.toUpperCase() }],
    ['non-hex policy', { ...validBinding(), policyRevision: 'g'.repeat(64) }],
  ])('rejects %s', (_label, value) => {
    expect(() => decodeAgentAccessBinding(value)).toThrow();
  });

  // @verifies Tools-ACCESS-BINDING
  it('rejects missing, non-enumerable, symbol and accessor properties', () => {
    const { scope: _scope, ...missing } = validBinding();
    const hiddenExtra = { ...validBinding() };
    Object.defineProperty(hiddenExtra, 'hidden', { value: true, enumerable: false });
    const symbolExtra = { ...validBinding(), [Symbol('extra')]: true };
    const accessor = { ...validBinding() };
    Object.defineProperty(accessor, 'subject', {
      enumerable: true,
      get: () => 'alpha',
    });

    for (const value of [missing, hiddenExtra, symbolExtra, accessor]) {
      expect(() => decodeAgentAccessBinding(value)).toThrow();
    }
  });
});

describe('sameAgentAccess', () => {
  // @verifies Tools-ACCESS-BINDING
  it('compares every field rather than object identity', () => {
    const original = decodeAgentAccessBinding(validBinding());
    const clone = decodeAgentAccessBinding(validBinding());
    expect(sameAgentAccess(original, clone)).toBe(true);

    for (const difference of [
      { subject: 'beta' },
      { scope: 'c'.repeat(64) },
      { policyRevision: 'd'.repeat(64) },
    ]) {
      const other = decodeAgentAccessBinding({ ...validBinding(), ...difference });
      expect(sameAgentAccess(original, other)).toBe(false);
    }
  });
});
