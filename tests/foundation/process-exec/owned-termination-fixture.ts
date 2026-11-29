/**
 * Test-owned OS fixture lifecycle for stepwise termination integration tests.
 *
 * Ownership starts as soon as the child exists, before any identity capture.
 * Unknown identity is never replaced by a PID-only kill: the pending resource
 * is retained through the existing test retention scope with visible evidence.
 */
import {
  encodeProcessEvidence,
  type ProcessEvidence,
  type ProcessRef,
  type ProcessRefCapture,
  type ProcessRefObservation,
} from '../../../src/foundation/process-exec/index.js';

export type FixtureSpawnOutcome =
  | { readonly kind: 'spawned'; readonly pid: number }
  | { readonly kind: 'failed'; readonly failure: unknown };

export interface FixtureSignalAttempt {
  readonly signal: 'SIGKILL';
  readonly sent: boolean;
  readonly error?: unknown;
}

export interface FixtureObservationRecord {
  readonly atMs: number;
  readonly kind: ProcessRefObservation['kind'] | 'throw';
  readonly reason?: string;
  readonly error?: unknown;
}

export interface FixtureRetention {
  retain(reason: { code: string; error?: unknown; evidence?: unknown }): void;
  complete(): void;
}

export interface OwnedTerminationFixtureAdapters {
  readonly spawn: () => Promise<FixtureSpawnOutcome>;
  readonly capture: (pid: number) => ProcessRefCapture;
  readonly inspect: (ref: ProcessRef) => ProcessRefObservation;
  readonly signal: (pid: number, signal: 'SIGKILL') => void;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly confirmWindowMs: number;
  readonly pollIntervalMs: number;
  readonly retention?: FixtureRetention;
  readonly writeEvidence?: (record: unknown) => void;
}

export type FixtureCleanup =
  | {
      readonly kind: 'confirmed_gone';
      readonly attempts: readonly FixtureSignalAttempt[];
      readonly observations: readonly FixtureObservationRecord[];
      readonly evidenceErrors: readonly unknown[];
      readonly completionError?: unknown;
    }
  | {
      readonly kind: 'retained';
      readonly reason: 'capture_failed' | 'identity_unknown' | 'signal_failed' | 'still_alive';
      readonly pid?: number;
      readonly attempts: readonly FixtureSignalAttempt[];
      readonly observations: readonly FixtureObservationRecord[];
      readonly evidenceErrors: readonly unknown[];
      readonly errors: readonly unknown[];
      readonly retentionError?: unknown;
    }
  | {
      readonly kind: 'not_started';
      readonly attempts: readonly FixtureSignalAttempt[];
      readonly observations: readonly FixtureObservationRecord[];
      readonly evidenceErrors: readonly unknown[];
    };

export type FixtureStart =
  | { readonly kind: 'ready'; readonly ref: ProcessRef; readonly pid: number }
  | { readonly kind: 'spawn_failed'; readonly failure: unknown }
  | {
      readonly kind: 'capture_failed';
      readonly pid: number;
      readonly capture: ProcessRefCapture;
    };

export interface OwnedTerminationFixture {
  start(): Promise<FixtureStart>;
  recordStep(step: unknown): void;
  cleanup(): Promise<FixtureCleanup>;
  archive(): readonly unknown[];
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code: unknown }).code
    : undefined;
}

function captureThrowEvidence(error: unknown, atMs: number): ProcessEvidence {
  return encodeProcessEvidence(atMs, [{ operation: 'capture', outcome: 'throw', error }]);
}

export function createOwnedTerminationFixture(
  adapters: OwnedTerminationFixtureAdapters,
): OwnedTerminationFixture {
  let owned: {
    pid: number;
    startedAtMs: number;
    ref?: ProcessRef;
    captureFailure?: ProcessRefCapture;
  } | undefined;
  const archive: unknown[] = [];
  const evidenceErrors: unknown[] = [];
  const attempts: FixtureSignalAttempt[] = [];
  const observations: FixtureObservationRecord[] = [];

  const recordEvidence = (record: unknown): void => {
    archive.push(record);
    if (adapters.writeEvidence === undefined) return;
    try {
      adapters.writeEvidence(record);
    } catch (error) {
      evidenceErrors.push(error);
    }
  };

  const observeOnce = (ref: ProcessRef): ProcessRefObservation | undefined => {
    try {
      const observation = adapters.inspect(ref);
      observations.push({
        atMs: adapters.now(),
        kind: observation.kind,
        ...(observation.kind === 'alive' ? {} : { reason: observation.reason }),
      });
      return observation;
    } catch (error) {
      observations.push({ atMs: adapters.now(), kind: 'throw', error });
      return undefined;
    }
  };

  const retained = (
    reason: Extract<FixtureCleanup, { kind: 'retained' }>['reason'],
    errors: readonly unknown[],
  ): Extract<FixtureCleanup, { kind: 'retained' }> => {
    const collected = [...errors, ...evidenceErrors];
    let retentionError: unknown;
    if (adapters.retention !== undefined) {
      try {
        adapters.retention.retain({
          code: `owned_fixture_${reason}`,
          error: collected[0],
          evidence: {
            pid: owned?.pid,
            startedAtMs: owned?.startedAtMs,
            reason,
            attempts,
            observations,
            errors: collected,
          },
        });
      } catch (error) {
        retentionError = error;
      }
    }
    const result: Extract<FixtureCleanup, { kind: 'retained' }> = {
      kind: 'retained',
      reason,
      ...(owned !== undefined ? { pid: owned.pid } : {}),
      attempts: [...attempts],
      observations: [...observations],
      evidenceErrors: [...evidenceErrors],
      errors: collected,
      ...(retentionError !== undefined ? { retentionError } : {}),
    };
    recordEvidence({ cleanup: result });
    return result;
  };

  return {
    async start(): Promise<FixtureStart> {
      const spawned = await adapters.spawn();
      if (spawned.kind === 'failed') {
        return { kind: 'spawn_failed', failure: spawned.failure };
      }
      owned = { pid: spawned.pid, startedAtMs: adapters.now() };
      recordEvidence({
        ownership: { pid: spawned.pid, startedAtMs: owned.startedAtMs },
      });
      let capture: ProcessRefCapture;
      try {
        capture = adapters.capture(spawned.pid);
      } catch (error) {
        capture = {
          kind: 'unknown',
          reason: 'query_failed',
          evidence: captureThrowEvidence(error, adapters.now()),
          error,
        };
      }
      if (capture.kind === 'captured') {
        owned.ref = capture.value;
        return { kind: 'ready', ref: capture.value, pid: spawned.pid };
      }
      owned.captureFailure = capture;
      return { kind: 'capture_failed', pid: spawned.pid, capture };
    },

    recordStep(step: unknown): void {
      recordEvidence({ step });
    },

    async cleanup(): Promise<FixtureCleanup> {
      if (owned === undefined) {
        const result: Extract<FixtureCleanup, { kind: 'not_started' }> = {
          kind: 'not_started',
          attempts: [...attempts],
          observations: [...observations],
          evidenceErrors: [...evidenceErrors],
        };
        recordEvidence({ cleanup: result });
        return result;
      }
      const ref = owned.ref;
      if (ref === undefined) {
        // Identity was never established; a PID-only kill is not authorized.
        return retained('capture_failed', [owned.captureFailure]);
      }
      const pid = owned.pid;
      const deadline = adapters.now() + adapters.confirmWindowMs;
      let killSent = false;
      for (;;) {
        const observation = observeOnce(ref);
        if (observation?.kind === 'gone') {
          let completionError: unknown;
          if (adapters.retention !== undefined) {
            try {
              adapters.retention.complete();
            } catch (error) {
              completionError = error;
            }
          }
          const result: Extract<FixtureCleanup, { kind: 'confirmed_gone' }> = {
            kind: 'confirmed_gone',
            attempts: [...attempts],
            observations: [...observations],
            evidenceErrors: [...evidenceErrors],
            ...(completionError !== undefined ? { completionError } : {}),
          };
          recordEvidence({ cleanup: result });
          return result;
        }
        if (observation === undefined || observation.kind === 'unknown') {
          return retained('identity_unknown', []);
        }
        if (!killSent) {
          killSent = true;
          try {
            adapters.signal(pid, 'SIGKILL');
            attempts.push({ signal: 'SIGKILL', sent: true });
          } catch (error) {
            attempts.push({ signal: 'SIGKILL', sent: false, error });
            if (errorCode(error) !== 'ESRCH') {
              return retained('signal_failed', [error]);
            }
          }
        }
        if (adapters.now() >= deadline) return retained('still_alive', []);
        await adapters.sleep(adapters.pollIntervalMs);
      }
    },

    archive(): readonly unknown[] {
      return [...archive];
    },
  };
}
