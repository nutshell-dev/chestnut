import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_KILL_CONFIRM_MS, DEFAULT_TERMINATION_POLL_MS } from '../../../src/foundation/process-exec/process-target.js';
import {
  encodeProcessEvidence,
  type ProcessEvidence,
  type ProcessRef,
  type ProcessRefCapture,
  type ProcessRefObservation,
} from '../../../src/foundation/process-exec/index.js';
import {
  createOwnedTerminationFixture,
  type OwnedTerminationFixtureAdapters,
} from './owned-termination-fixture.js';

const REF = 'fixture-process-ref' as unknown as ProcessRef;
const START_AT_MS = 1_000_000;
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

function unknown(evidence: ProcessEvidence = EVIDENCE): ProcessRefObservation {
  return { kind: 'unknown', reason: 'query_failed', evidence };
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
    confirmWindowMs: DEFAULT_KILL_CONFIRM_MS,
    pollIntervalMs: DEFAULT_TERMINATION_POLL_MS,
    ...overrides,
  };
}

function retentionSpy() {
  return { retain: vi.fn(), complete: vi.fn() };
}

function encoded(record: unknown): string {
  return JSON.stringify(encodeProcessEvidence(0, [record]));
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
      kind: 'retained',
      reason: 'capture_failed',
      pid: 4242,
      retentionState: 'retained',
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
    expect(cleanup).toMatchObject({
      kind: 'retained', reason: 'capture_failed', retentionState: 'retained',
    });
    expect(signal).not.toHaveBeenCalled();
    expect(encoded(cleanup)).toContain('capture exploded');
  });

  it('retains an unknown identity without a PID-only signal', async () => {
    const retention = retentionSpy();
    const signal = vi.fn();
    const observation = unknown();
    const fixture = createOwnedTerminationFixture(baseAdapters({
      inspect: () => observation,
      signal,
      retention,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup).toMatchObject({
      kind: 'retained', reason: 'identity_unknown', retentionState: 'retained',
    });
    if (cleanup.kind === 'retained') {
      expect(cleanup.observations[0]).toMatchObject({ kind: 'unknown', observation });
    }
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
      retentionState: 'retained',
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
      retentionState: 'retained',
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
      retentionState: 'completed',
      attempts: [{ signal: 'SIGKILL', sent: true }],
    });
    expect(signal).toHaveBeenCalledTimes(1);
    expect(retention.complete).toHaveBeenCalledTimes(1);
    if (cleanup.kind === 'confirmed_gone') {
      expect(cleanup.completionError).toBeUndefined();
      expect(cleanup.observations.map(item => item.kind)).toEqual(['alive', 'gone']);
      expect(cleanup.observations[0]?.observation?.kind).toBe('alive');
      expect(cleanup.observations[1]?.observation?.kind).toBe('gone');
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

  it('fails closed when every evidence write fails', async () => {
    const retention = retentionSpy();
    const writeError = new Error('disk unavailable');
    const writeEvidence = vi.fn(() => { throw writeError; });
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
      expect(cleanup.evidenceErrors).toContain(writeError);
      expect(cleanup.retentionState).toBe('preserved_evidence_failure');
    }
    expect(retention.complete).not.toHaveBeenCalled();
    expect(retention.retain).toHaveBeenCalledWith(expect.objectContaining({
      code: 'owned_fixture_evidence_failed',
    }));
    expect(encoded(cleanup)).toContain('disk unavailable');
  });

  it('surfaces only the final cleanup record write failure', async () => {
    const retention = retentionSpy();
    const finalError = new Error('final cleanup write failed');
    const writeEvidence = vi.fn((record: unknown) => {
      if (typeof record === 'object' && record !== null && 'cleanup' in record) {
        throw finalError;
      }
    });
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
      expect(cleanup.evidenceErrors).toEqual([finalError]);
      expect(cleanup.retentionState).toBe('preserved_evidence_failure');
    }
    expect(retention.complete).not.toHaveBeenCalled();
    expect(retention.retain).toHaveBeenCalledWith(expect.objectContaining({
      code: 'owned_fixture_evidence_failed',
      error: finalError,
    }));
    expect(encoded(cleanup)).toContain('final cleanup write failed');
  });

  it('separates retention completion failure from the gone resource', async () => {
    const completionError = new Error('retention complete failed');
    const retention = {
      retain: vi.fn(),
      complete: vi.fn(() => { throw completionError; }),
    };
    const fixture = createOwnedTerminationFixture(baseAdapters({
      inspect: () => gone(),
      retention,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup.kind).toBe('confirmed_gone');
    if (cleanup.kind === 'confirmed_gone') {
      expect(cleanup.retentionState).toBe('completion_failed');
      expect(cleanup.completionError).toBe(completionError);
      expect(cleanup.evidenceErrors).toEqual([]);
    }
  });

  it('retains the full unknown observation evidence in delivered and retained artifacts', async () => {
    const marker = 'UNIQUE_OBSERVATION_EVIDENCE';
    const marked: ProcessEvidence = {
      version: 1,
      atMs: START_AT_MS,
      facts: [{ marker }],
    };
    const observation = unknown(marked);
    const retention = retentionSpy();
    const signal = vi.fn();
    const fixture = createOwnedTerminationFixture(baseAdapters({
      inspect: () => observation,
      retention,
      signal,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup.kind).toBe('retained');
    if (cleanup.kind === 'retained') {
      expect(cleanup.observations[0]).toMatchObject({ kind: 'unknown', observation });
    }
    expect(encoded({ archive: fixture.archive(), cleanup })).toContain(marker);
    const retentionInput = retention.retain.mock.calls[0]?.[0];
    expect(encoded(retentionInput)).toContain(marker);
    expect(signal).not.toHaveBeenCalled();
  });

  it('retains a thrown observation error in delivered evidence', async () => {
    const thrown = new Error('UNIQUE_THROW_EVIDENCE');
    const retention = retentionSpy();
    const signal = vi.fn();
    const fixture = createOwnedTerminationFixture(baseAdapters({
      inspect: () => { throw thrown; },
      retention,
      signal,
    }));
    const start = await fixture.start();
    expect(start.kind).toBe('ready');
    const cleanup = await fixture.cleanup();
    expect(cleanup.kind).toBe('retained');
    if (cleanup.kind === 'retained') {
      expect(cleanup.observations[0]?.error).toBe(thrown);
    }
    expect(encoded({ archive: fixture.archive(), cleanup })).toContain('UNIQUE_THROW_EVIDENCE');
    const retentionInput = retention.retain.mock.calls[0]?.[0];
    expect(encoded(retentionInput)).toContain('UNIQUE_THROW_EVIDENCE');
    expect(signal).not.toHaveBeenCalled();
  });
});
