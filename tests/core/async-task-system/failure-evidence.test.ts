import { describe, expect, it } from 'vitest';
import { captureFailureEvidence, readFailureEvidence } from '../../../src/core/async-task-system/failure-evidence.js';

describe('Phase 2307 R2 ATS failure evidence', () => {
  it('preserves Error cause, code and AggregateError members', () => {
    const cause = Object.assign(new Error('root cause'), { code: 'E_ROOT' });
    const aggregate = new AggregateError([cause, new Error('second')], 'aggregate boom');
    const capture = captureFailureEvidence(aggregate);

    expect(capture.evidence.schema_version).toBe(2);
    const root = capture.evidence.nodes.find(node => node.id === (capture.evidence.root as { id: number }).id);
    expect(root).toMatchObject({ kind: 'aggregate', type: 'AggregateError' });
    const errorsRef = root?.fields?.errors as { id?: number } | undefined;
    const errorsNode = capture.evidence.nodes.find(node => node.id === errorsRef?.id);
    expect(errorsNode).toMatchObject({ kind: 'array' });
    expect(errorsNode?.items?.length).toBe(2);
  });

  it('preserves cycles as references and never invokes getters', () => {
    const cycle: Record<string, unknown> = { name: 'cycle' };
    cycle.self = cycle;
    const cyclic = captureFailureEvidence(cycle);
    expect(cyclic.unsafe).toBe(false);
    const node = cyclic.evidence.nodes[0];
    expect(node.fields?.self).toMatchObject({ kind: 'ref', id: node.id });

    let invoked = false;
    const withGetter = Object.defineProperty({ safe: 'visible' }, 'danger', {
      enumerable: true,
      get() { invoked = true; throw new Error('getter must not run'); },
    });
    const getterCapture = captureFailureEvidence(withGetter);
    expect(invoked).toBe(false);
    expect(getterCapture.unsafe).toBe(true);
    expect(getterCapture.diagnostics.some(entry => entry.includes('danger:accessor'))).toBe(true);
    expect(getterCapture.original).toBe(withGetter);
    expect(getterCapture.evidence.nodes[0].fields?.safe).toMatchObject({ kind: 'primitive', value: 'visible' });
  });

  it('S1-01: array/error/prototype accessors are diagnosed without invocation', () => {
    let arrayGetterCalls = 0;
    const array = [1, 2];
    Object.defineProperty(array, '1', {
      enumerable: true,
      get() { arrayGetterCalls += 1; throw new Error('array index getter'); },
    });
    Object.defineProperty(array, 'extra', {
      enumerable: true,
      get() { arrayGetterCalls += 1; throw new Error('array extra getter'); },
    });

    let nameGetterCalls = 0;
    class AccessorError extends Error {}
    Object.defineProperty(AccessorError.prototype, 'name', {
      configurable: true,
      get() { nameGetterCalls += 1; throw new Error('name getter'); },
    });
    const error = new AccessorError('boom');

    let errorsGetterCalls = 0;
    const aggregate = Object.create(AggregateError.prototype) as AggregateError;
    Object.defineProperty(aggregate, 'message', { value: 'aggregate', configurable: true });
    Object.defineProperty(aggregate, 'errors', {
      configurable: true,
      get() { errorsGetterCalls += 1; throw new Error('errors getter'); },
    });

    const arrayCapture = captureFailureEvidence(array);
    const errorCapture = captureFailureEvidence(error);
    const aggregateCapture = captureFailureEvidence(aggregate);
    expect(arrayGetterCalls).toBe(0);
    expect(nameGetterCalls).toBe(0);
    expect(errorsGetterCalls).toBe(0);
    expect(arrayCapture.unsafe).toBe(true);
    expect(errorCapture.unsafe).toBe(true);
    expect(aggregateCapture.unsafe).toBe(true);
    expect(arrayCapture.original).toBe(array);
    expect(errorCapture.original).toBe(error);
    expect(aggregateCapture.original).toBe(aggregate);
    expect(arrayCapture.diagnostics.some(entry => entry.includes('accessor'))).toBe(true);
    expect(errorCapture.diagnostics.some(entry => entry.includes('inherited_accessor'))).toBe(true);
    expect(aggregateCapture.diagnostics.some(entry => entry.includes('errors:accessor'))).toBe(true);
  });

  it('S1-02: holes, undefined, bigint, non-finite and -0 keep typed identity', () => {
    const array = [undefined, 1n, NaN, Infinity, -0];
    const withHole = [, 'x'];
    const capture = captureFailureEvidence({ array, withHole });
    const node = capture.evidence.nodes.find(entry => entry.kind === 'object');
    expect(node).toBeDefined();
    const arrayRef = node?.fields?.array as { id?: number } | undefined;
    const arrayNode = capture.evidence.nodes.find(entry => entry.id === arrayRef?.id);
    expect(arrayNode?.items?.map(item => (item as { valueType?: string }).valueType)).toEqual([
      'undefined', 'bigint', 'non_finite', 'non_finite', 'negative_zero',
    ]);
    const holeRef = node?.fields?.withHole as { id?: number } | undefined;
    const holeNode = capture.evidence.nodes.find(entry => entry.id === holeRef?.id);
    expect(holeNode?.holes).toEqual([0]);
  });

  it('T1-01: canonical array keys, null-prototype fields and frozen evidence', () => {
    const array = ['value'];
    Object.defineProperty(array, '01', { value: 'leading-zero', enumerable: true, configurable: true });
    Object.defineProperty(array, '4294967295', { value: 'non-index', enumerable: true, configurable: true });
    const capture = captureFailureEvidence({ array, ['__proto__']: 'own-data' });
    const objectNode = capture.evidence.nodes.find(node => node.kind === 'object')!;
    const arrayNode = capture.evidence.nodes.find(node => node.id === (objectNode.fields?.array as { id?: number }).id)!;
    expect(arrayNode.items).toHaveLength(1);
    expect(arrayNode.fields).toMatchObject({
      '01': { kind: 'primitive', value: 'leading-zero' },
      '4294967295': { kind: 'primitive', value: 'non-index' },
    });
    expect(Object.getPrototypeOf(objectNode.fields)).toBeNull();
    expect(Object.isFrozen(capture.evidence)).toBe(true);
    expect(Object.isFrozen(capture.evidence.nodes)).toBe(true);
    expect(Object.isFrozen(array)).toBe(false);
  });

  it('T1-02: probe failures keep raw causes and a getter constructor is never read', () => {
    const proxy = new Proxy({}, { ownKeys() { throw new Error('trap explosion'); } });
    const proxyCapture = captureFailureEvidence(proxy);
    expect(proxyCapture.unsafe).toBe(true);
    expect(proxyCapture.probeFailures).toHaveLength(1);
    expect(proxyCapture.probeFailures[0].cause).toBeInstanceOf(Error);
    expect(proxyCapture.original).toBe(proxy);

    let constructorCalls = 0;
    const holder: Record<string, unknown> = {};
    Object.defineProperty(holder, 'constructor', {
      get() { constructorCalls += 1; throw new Error('constructor getter'); },
      enumerable: true,
    });
    const holderCapture = captureFailureEvidence(holder);
    expect(constructorCalls).toBe(0);
    expect(holderCapture.unsafe).toBe(true);
  });

  it('T1-03: historical v1 evidence is readable while unknown versions/refs stay unknown', () => {
    const v1 = {
      schema_version: 1,
      root: { kind: 'ref', id: 0 },
      nodes: [{
        id: 0, kind: 'error', path: '$', type: 'Error',
        fields: { message: { kind: 'primitive', value: 'legacy failure' } },
      }],
    };
    const read = readFailureEvidence(v1);
    expect(read.kind).toBe('ok');
    if (read.kind === 'ok') {
      expect(read.evidence.schema_version).toBe(1);
      expect(read.evidence.nodes[0].fields?.message).toMatchObject({ kind: 'primitive', value: 'legacy failure' });
    }
    expect(readFailureEvidence({ ...v1, schema_version: 3 })).toMatchObject({ kind: 'unknown' });
    expect(readFailureEvidence({ ...v1, root: { kind: 'ref', id: 9 } })).toMatchObject({ kind: 'unknown' });
    expect(readFailureEvidence({
      ...v1,
      nodes: [v1.nodes[0], v1.nodes[0]],
    })).toMatchObject({ kind: 'unknown' });
  });

  it('marks unsupported values unsafe without losing the original reference', () => {
    const original = { fn: () => undefined, big: 1n };
    const capture = captureFailureEvidence(original);
    expect(capture.unsafe).toBe(true);
    expect(capture.original).toBe(original);
    expect(capture.diagnostics.some(entry => entry.includes('$.fn:function'))).toBe(true);
  });
});
