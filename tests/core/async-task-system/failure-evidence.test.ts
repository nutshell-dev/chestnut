import { describe, expect, it } from 'vitest';
import { captureFailureEvidence } from '../../../src/core/async-task-system/failure-evidence.js';

describe('Phase 2307 R2 ATS failure evidence', () => {
  it('preserves Error cause, code and AggregateError members', () => {
    const cause = Object.assign(new Error('root cause'), { code: 'E_ROOT' });
    const aggregate = new AggregateError([cause, new Error('second')], 'aggregate boom');
    const capture = captureFailureEvidence(aggregate);

    expect(capture.evidence.schema_version).toBe(1);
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

  it('marks unsupported values unsafe without losing the original reference', () => {
    const original = { fn: () => undefined, big: 1n };
    const capture = captureFailureEvidence(original);
    expect(capture.unsafe).toBe(true);
    expect(capture.original).toBe(original);
    expect(capture.diagnostics.some(entry => entry.includes('$.fn:function'))).toBe(true);
  });
});
