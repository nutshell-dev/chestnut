import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeLegacyClaim } from '../../../src/foundation/messaging/claim-process-observation.js';

const DEAD_PID = 99_999_999;
const LEGACY_START_TIME = 'Mon Jan 01 00:00:00 2020';

function expectUnknownV0(facts: {
  decoded: { kind: string; value?: string };
  observed?: { kind: string; reason?: string; evidence: { facts: readonly unknown[] } };
}, pid: number, startTime?: string): void {
  expect(facts.decoded.kind).toBe('decoded');
  expect(JSON.parse(facts.decoded.value!)).toEqual({
    version: 0,
    pid,
    ...(startTime !== undefined && { startTime }),
  });
  expect(facts.observed?.kind).toBe('unknown');
  expect(['identity_unverifiable', 'permission_denied']).toContain(facts.observed?.reason);
  const encodedEvidence = JSON.stringify(facts.observed?.evidence);
  expect(encodedEvidence).toContain('"value":"inspect"');
  expect(encodedEvidence).toContain('"value":"legacy-v0"');
  if (startTime !== undefined) expect(encodedEvidence).toContain(`"value":${JSON.stringify(startTime)}`);
}

// @verifies Messaging-V0
describe('legacy claim process observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['with a start time', LEGACY_START_TIME],
    ['without a start time', undefined],
  ])('uses the real v0 decoder and observer %s', (_label, startTime) => {
    const facts = observeLegacyClaim(process.pid, startTime);

    expectUnknownV0(facts, process.pid, startTime);
  });

  it('observes an absent v0 PID through the real ProcessExec path', () => {
    const facts = observeLegacyClaim(DEAD_PID);

    expect(facts.decoded).toEqual({
      kind: 'decoded',
      value: JSON.stringify({ version: 0, pid: DEAD_PID }),
    });
    expect(facts.observed).toMatchObject({ kind: 'gone', reason: 'absent' });
    expect(JSON.stringify(facts.observed?.evidence)).toContain('"value":"legacy-v0"');
  });

  it.each([0, 9_007_199_254_740_992])('rejects invalid PID %s without probing the OS', pid => {
    const kill = vi.spyOn(process, 'kill');

    const facts = observeLegacyClaim(pid);

    expect(facts.decoded).toMatchObject({
      kind: 'invalid',
      reason: 'invalid_v0_shape_or_pid',
    });
    expect(facts.observed).toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
  });
});
