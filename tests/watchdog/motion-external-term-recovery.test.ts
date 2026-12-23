import { describe, expect, it } from 'vitest';
import {
  decideMotionRestart,
  motionObservationFromLifecycle,
  reduceMotionRestartOutcome,
  type MotionSupervisionObservation,
} from '../../src/watchdog/motion-restart-state.js';
import type { MotionRestartState } from '../../src/watchdog/watchdog-context.js';
import { WATCHDOG_INTERVAL_MS } from '../../src/watchdog/constants.js';
import type { LifecycleObservation } from '../../src/foundation/process-manager/index.js';

const MAX_ATTEMPTS = 5;

function lifecycle(input: {
  intent: LifecycleObservation['intent'];
  process: LifecycleObservation['process'];
  admission: LifecycleObservation['admission'];
}): LifecycleObservation {
  return {
    observedAt: '2026-11-29T00:00:00.000Z',
    revision: input.intent.kind === 'known' ? input.intent.value.revision : 0,
    ...input,
  };
}

const RUNNING_INTENT = {
  kind: 'known' as const,
  value: { revision: 4, mode: 'running' as const, requestId: 'request-4' },
};
const STOPPED_INTENT = {
  kind: 'known' as const,
  value: { revision: 5, mode: 'stopped' as const, requestId: 'request-5' },
};

describe('phase 2280 C04: supervision recovers from intent + structured facts', () => {
  it('maps a running dead process to eligible and a stopped intent to suppressed', () => {
    expect(motionObservationFromLifecycle(lifecycle({
      intent: RUNNING_INTENT,
      process: { kind: 'dead', generationId: 'generation-4', evidenceId: 'dead:generation-4' },
      admission: { kind: 'eligible', revision: 4 },
    }))).toEqual({ kind: 'eligible', evidenceId: 'admission:4' });

    expect(motionObservationFromLifecycle(lifecycle({
      intent: STOPPED_INTENT,
      process: { kind: 'dead', generationId: 'generation-4', evidenceId: 'dead:generation-4' },
      admission: { kind: 'suppressed', evidenceId: 'intent:5:stopped' },
    }))).toMatchObject({ kind: 'suppressed', revision: 5 });
  });

  it('treats ready as healthy, starting as waiting, and unknown as unknown', () => {
    expect(motionObservationFromLifecycle(lifecycle({
      intent: RUNNING_INTENT,
      process: { kind: 'ready', generationId: 'generation-4', evidenceId: 'ready:generation-4' },
      admission: { kind: 'waiting', evidenceId: 'intent:4:running' },
    }))).toEqual({ kind: 'healthy' });

    expect(motionObservationFromLifecycle(lifecycle({
      intent: RUNNING_INTENT,
      process: { kind: 'starting', generationId: 'generation-4', evidenceId: 'alive:4242' },
      admission: { kind: 'waiting', evidenceId: 'intent:4:running' },
    }))).toMatchObject({ kind: 'waiting' });

    expect(motionObservationFromLifecycle(lifecycle({
      intent: { kind: 'unknown', reason: 'malformed_json', evidenceId: 'intent:unknown' },
      process: { kind: 'unknown', evidenceId: 'probe_unavailable:4242' },
      admission: { kind: 'unknown', evidenceId: 'intent:unknown' },
    }))).toMatchObject({ kind: 'unknown' });
  });

  it('recovers after an external TERM without changing the running intent', () => {
    let state: MotionRestartState = { status: 'closed', consecutiveAttempts: 0 };

    // External SIGTERM: the process is dead, but the durable intent stays running.
    const eligible = decideMotionRestart(state, {
      kind: 'eligible', evidenceId: 'admission:4',
    } satisfies MotionSupervisionObservation, 1_000, MAX_ATTEMPTS, WATCHDOG_INTERVAL_MS);
    expect(eligible.action).toBe('attempt');

    state = reduceMotionRestartOutcome(
      eligible.state,
      { kind: 'spawned', pid: 5252 },
      1_000,
      WATCHDOG_INTERVAL_MS,
      WATCHDOG_INTERVAL_MS * 8,
    );
    expect(state).toMatchObject({ status: 'retrying', awaitingStability: true });

    // The new process is starting: wait, never spawn a second one.
    const waiting = decideMotionRestart(state, {
      kind: 'waiting', evidenceId: 'intent:4:running',
    }, 2_000, MAX_ATTEMPTS, WATCHDOG_INTERVAL_MS);
    expect(waiting.action).toBe('defer');
    expect(waiting.state).toEqual(state);

    // Ready confirms stability and closes the restart circuit.
    const healthy = decideMotionRestart(state, { kind: 'healthy' }, 3_000, MAX_ATTEMPTS, WATCHDOG_INTERVAL_MS);
    expect(healthy.action).toBe('healthy');
    expect(healthy.state).toMatchObject({ status: 'closed' });
  });

  it('never restarts a stopped or unknown observation', () => {
    const retrying: MotionRestartState = {
      status: 'retrying',
      consecutiveAttempts: 2,
      nextAttemptAt: 1_000,
      awaitingStability: false,
    };
    for (const observation of [
      { kind: 'suppressed', revision: 5, evidenceId: 'intent:5:stopped' },
      { kind: 'unknown', evidenceId: 'probe_unavailable' },
      { kind: 'waiting', evidenceId: 'intent:4:running' },
    ] satisfies MotionSupervisionObservation[]) {
      const decision = decideMotionRestart(retrying, observation, 10_000, MAX_ATTEMPTS, WATCHDOG_INTERVAL_MS);
      expect(decision.action).toBe('defer');
      expect(decision.state).toEqual(retrying);
    }
  });
});
