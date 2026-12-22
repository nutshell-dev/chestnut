import { describe, expect, it, vi } from 'vitest';
import { observeLegacyClaim } from '../../../src/foundation/messaging/claim-process-observation.js';
import {
  decodeProcessRef,
  type inspectProcessRef as InspectProcessRefFn,
  type ProcessEvidence,
  type ProcessRef,
  type ProcessRefDecode,
  type ProcessRefObservation,
} from '../../../src/foundation/process-exec/index.js';

const EVIDENCE: ProcessEvidence = {
  version: 1,
  atMs: 123,
  facts: [{ operation: 'inspect', outcome: 'start', compatibility: 'legacy-v0' }],
};

const DECODED: ProcessRefDecode = {
  kind: 'decoded',
  value: 'legacy-reference' as ProcessRef,
};

const OBSERVED: ProcessRefObservation = {
  kind: 'unknown',
  reason: 'identity_unverifiable',
  evidence: EVIDENCE,
};

describe('legacy claim process observation', () => {
  it.each([
    ['with a start time', 'legacy opaque start', { version: 0, pid: 42, startTime: 'legacy opaque start' }],
    ['without a start time', undefined, { version: 0, pid: 42 }],
  ])('passes the complete v0 reference and L1 results through %s', (
    _label,
    startTime,
    expectedReference,
  ) => {
    const decode = vi.fn<typeof decodeProcessRef>().mockReturnValue(DECODED);
    const inspect = vi.fn<typeof InspectProcessRefFn>().mockReturnValue(OBSERVED);

    const facts = observeLegacyClaim(42, startTime, {
      decodeProcessRef: decode,
      inspectProcessRef: inspect,
    });

    expect(decode).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledWith(expectedReference);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledWith('legacy-reference');
    expect(facts.decoded).toBe(DECODED);
    expect(facts.observed).toBe(OBSERVED);
    expect(facts).toEqual({ decoded: DECODED, observed: OBSERVED });
  });

  it('returns complete invalid decode evidence without inspecting the process', () => {
    const decoded: ProcessRefDecode = {
      kind: 'invalid',
      reason: 'invalid_v0_shape_or_pid',
      evidence: EVIDENCE,
    };
    const decode = vi.fn<typeof decodeProcessRef>().mockReturnValue(decoded);
    const inspect = vi.fn<typeof InspectProcessRefFn>();

    expect(observeLegacyClaim(0, undefined, {
      decodeProcessRef: decode,
      inspectProcessRef: inspect,
    })).toEqual({ decoded });
    expect(inspect).not.toHaveBeenCalled();
  });

  it('uses the L1 decoder and observer by default', () => {
    const facts = observeLegacyClaim(process.pid);
    const expectedDecode = decodeProcessRef({ version: 0, pid: process.pid });

    expect(facts.decoded).toEqual(expectedDecode);
    if (expectedDecode.kind === 'decoded') expect(facts.observed).toBeDefined();
  });
});
