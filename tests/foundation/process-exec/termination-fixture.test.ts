import { describe, expect, it, vi } from 'vitest';
import type {
  ProcessEvidence,
  ProcessRef,
  ProcessRefCapture,
  ProcessRefObservation,
} from '../../../src/foundation/process-exec/index.js';
import {
  createOwnedTerminationFixture,
  type OwnedTerminationFixtureAdapters,
} from './owned-termination-fixture.js';

const REF = 'fixture-process-ref' as unknown as ProcessRef;
const START_AT_MS = 1_000_000;
const CONFIRM_WINDOW_MS = 1000;
const CONFIRM_POLL_MS = 100;
const EVIDENCE: ProcessEvidence = { version: 1, atMs: START_AT_MS, facts: [] };

function captured(): ProcessRefCapture {
  return {
    kind: 'captured',
    value: REF,
    target: { pid: 4242 },
    evidence: EVIDENCE,
  };
}

function alive(): ProcessRefObservation {
  return { kind: 'alive', evidence: EVIDENCE };
}

function gone(): ProcessRefObservation {
  return { kind: 'gone', reason: 'absent', evidence: EVIDENCE };
}

function unknown(): ProcessRefObservation {
  return { kind: 'unknown', reason: 'query_failed', evidence: EVIDENCE };
}

function baseAdapters(
  overrides: Partial<OwnedTerminationFixtureAdapters> = {},
): OwnedTerminationFixtureAdapters {
  let now = START_AT_MS;
  return {
    spawn: async () => ({ kind: 'spawned', pid: 4242 }),
    capture: captured,
    inspect: alive,
    signal: () => undefined,
    now: () => now,
    sleep: async (ms: number) => { now += ms; },
    confirmWindowMs: CONFIRM_WINDOW_MS,
    pollIntervalMs: CONFIRM_POLL_MS,
    ...overrides,
  };
}

function retentionSpy() {
  return { retain: vi.fn(), complete: vi.fn() };
}

describe('owned termination fixture lifecycle', () => {
  it('registers ownership before capture and never kills without identity', async () => {
    const retention = retentionSpy();
    const signal = vi.fn();
    const captureFailure: ProcessRefCapture = {
      kind: 'unknown', reason: 'query_failed', evidence: EVIDENCE,
    };
    const fixture = createOwnedTerminationFixture(baseAdapters({
      capture: () => captureFailure,
      signal,
      retention,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('capture_failed');
    expect(fixture.archive()[0]).toMatchObject({ ownership: { pid: 4242 } });

    const cleanup = await fixture.cleanup();
    expect(cleanup).toMatchObject({
      kind: 'retained', reason: 'capture_failed', pid: 4242,
    });
    expect(signal).not.toHaveBeenCalled();
    expect(retention.retain).toHaveBeenCalledTimes(1);
    expect(retention.complete).not.toHaveBeenCalled();
  });

  it('treats a throwing capture as an owned pending resource', async () => {
    const retention = retentionSpy();
    const signal = vi.fn();
    const fixture = createOwnedTerminationFixture(baseAdapters({
      capture: () => { throw new Error('capture exploded'); },
      signal,
      retention,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('capture_failed');
    const cleanup = await fixture.cleanup();
    expect(cleanup).toMatchObject({ kind: 'retained', reason: 'capture_failed' });
    expect(signal).not.toHaveBeenCalled();
    expect(JSON.stringify(cleanup)).toContain('capture exploded');
  });

  it('retains an unknown identity without a PID-only signal', async () => {
    const retention = retentionSpy();
    const signal = vi.fn();
    const fixture = createOwnedTerminationFixture(baseAdapters({
      inspect: unknown,
      signal,
      retention,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup).toMatchObject({ kind: 'retained', reason: 'identity_unknown' });
    expect(signal).not.toHaveBeenCalled();
    expect(retention.retain).toHaveBeenCalledTimes(1);
  });

  it('surfaces a non-ESRCH cleanup signal failure with its original error', async () => {
    const retention = retentionSpy();
    const eperm = Object.assign(new Error('not permitted'), { code: 'EPERM' });
    const signal = vi.fn(() => { throw eperm; });
    const fixture = createOwnedTerminationFixture(baseAdapters({ signal, retention }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup).toMatchObject({
      kind: 'retained',
      reason: 'signal_failed',
      attempts: [{ signal: 'SIGKILL', sent: false, error: eperm }],
      errors: [eperm],
    });
    expect(retention.retain).toHaveBeenCalledTimes(1);
  });

  it('retains a fixture that stays alive through the confirmation window', async () => {
    const retention = retentionSpy();
    const signal = vi.fn();
    const fixture = createOwnedTerminationFixture(baseAdapters({
      signal,
      retention,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup).toMatchObject({
      kind: 'retained',
      reason: 'still_alive',
      attempts: [{ signal: 'SIGKILL', sent: true }],
    });
    expect(signal).toHaveBeenCalledTimes(1);
    expect(retention.retain).toHaveBeenCalledTimes(1);
    if (cleanup.kind === 'retained') {
      expect(cleanup.observations.length).toBeGreaterThan(1);
    }
  });

  it('confirms exit after SIGKILL and completes retention', async () => {
    const retention = retentionSpy();
    const signal = vi.fn();
    const observations = [alive(), gone()];
    const fixture = createOwnedTerminationFixture(baseAdapters({
      inspect: () => observations.shift() ?? gone(),
      signal,
      retention,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup).toMatchObject({
      kind: 'confirmed_gone',
      attempts: [{ signal: 'SIGKILL', sent: true }],
    });
    expect(signal).toHaveBeenCalledTimes(1);
    expect(retention.complete).toHaveBeenCalledTimes(1);
    if (cleanup.kind === 'confirmed_gone') {
      expect(cleanup.completionError).toBeUndefined();
      expect(cleanup.observations.map(item => item.kind)).toEqual(['alive', 'gone']);
    }
  });

  it('reports spawn failure without starting retention', async () => {
    const retention = retentionSpy();
    const failure = new Error('spawn failed');
    const fixture = createOwnedTerminationFixture(baseAdapters({
      spawn: async () => ({ kind: 'failed', failure }),
      retention,
    }));
    const start = await fixture.start();
    expect(start).toMatchObject({ kind: 'spawn_failed', failure });
    const cleanup = await fixture.cleanup();
    expect(cleanup.kind).toBe('not_started');
    expect(retention.retain).not.toHaveBeenCalled();
  });

  it('keeps evidence-write failures visible without hiding the cleanup result', async () => {
    const retention = retentionSpy();
    const writeEvidence = vi.fn(() => { throw new Error('disk unavailable'); });
    const fixture = createOwnedTerminationFixture(baseAdapters({
      inspect: () => gone(),
      retention,
      writeEvidence,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup.kind).toBe('confirmed_gone');
    if (cleanup.kind === 'confirmed_gone') {
      expect(cleanup.evidenceErrors).toHaveLength(1);
      expect(String(cleanup.evidenceErrors[0])).toContain('disk unavailable');
    }
    expect(retention.complete).toHaveBeenCalledTimes(1);
  });
});
