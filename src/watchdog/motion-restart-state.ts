/**
 * @module L6.Watchdog.MotionRestartState
 * Pure state machine for durable motion restart backoff/circuit decisions.
 *
 * Phase 1164: restart/backoff/circuit state is no longer local to runWatchdogLoop;
 * this module owns the transition logic only, with no I/O or audit side effects.
 */

import type { MotionRestartState } from './watchdog-context.js';
import type {
  LifecycleObservation,
  ProcessSpawnConflictReason,
} from '../foundation/process-manager/index.js';

type MotionRestartDecision =
  | { action: 'healthy'; state: MotionRestartState; recoveredAttempts: number }
  | { action: 'defer'; state: MotionRestartState; waitMs: number }
  | { action: 'circuit_open'; state: MotionRestartState; justOpened: boolean }
  | { action: 'attempt'; state: MotionRestartState };

/**
 * Phase 2280 C04: supervision input is the PM lifecycle projection, not a
 * boolean liveness verdict. Only `eligible` (running + dead/absent) may spawn;
 * waiting/pending, stopped and unknown observations never restart.
 */
export type MotionSupervisionObservation =
  | { readonly kind: 'healthy' }
  | { readonly kind: 'eligible'; readonly evidenceId: string }
  | { readonly kind: 'waiting'; readonly evidenceId: string }
  | { readonly kind: 'suppressed'; readonly revision: number; readonly evidenceId: string }
  | { readonly kind: 'unknown'; readonly evidenceId: string };

export function motionObservationFromLifecycle(
  view: LifecycleObservation,
): MotionSupervisionObservation {
  if (view.admission.kind === 'suppressed') {
    return {
      kind: 'suppressed',
      revision: view.intent.kind === 'known' ? view.intent.value.revision : 0,
      evidenceId: view.admission.evidenceId,
    };
  }
  if (view.process.kind === 'ready') return { kind: 'healthy' };
  if (view.admission.kind === 'eligible') {
    return { kind: 'eligible', evidenceId: `admission:${view.admission.revision}` };
  }
  if (view.admission.kind === 'unknown' || view.process.kind === 'unknown') {
    return { kind: 'unknown', evidenceId: view.admission.evidenceId };
  }
  if (view.admission.kind === 'waiting') {
    return { kind: 'waiting', evidenceId: view.admission.evidenceId };
  }
  return { kind: 'waiting', evidenceId: 'intent:never_requested' };
}

export function decideMotionRestart(
  state: MotionRestartState,
  observation: boolean | MotionSupervisionObservation,
  now: number,
  maxAttempts: number,
  waitIntervalMs = 0,
): MotionRestartDecision {
  const structured: MotionSupervisionObservation = typeof observation === 'boolean'
    ? (observation ? { kind: 'healthy' } : { kind: 'eligible', evidenceId: 'legacy:alive_probe' })
    : observation;

  if (structured.kind === 'healthy') {
    const recoveredAttempts =
      state.status === 'closed' ? 0 : state.consecutiveAttempts;
    return {
      action: 'healthy',
      state: { status: 'closed', consecutiveAttempts: 0 },
      recoveredAttempts,
    };
  }

  if (structured.kind !== 'eligible') {
    // waiting / suppressed / unknown: never spawn. Keep the durable state so a
    // later eligible observation still follows the same backoff/circuit.
    return { action: 'defer', state, waitMs: Math.max(0, waitIntervalMs) };
  }

  if (state.status === 'open') {
    return { action: 'circuit_open', state, justOpened: false };
  }

  if (
    state.status === 'retrying'
    && state.consecutiveAttempts >= maxAttempts
  ) {
    return {
      action: 'circuit_open',
      state: {
        status: 'open',
        consecutiveAttempts: state.consecutiveAttempts,
        openedAt: now,
      },
      justOpened: true,
    };
  }

  if (state.status === 'retrying' && now < state.nextAttemptAt) {
    return {
      action: 'defer',
      state: { ...state, awaitingStability: false },
      waitMs: state.nextAttemptAt - now,
    };
  }

  return { action: 'attempt', state };
}

export type MotionSpawnOutcome =
  | { kind: 'spawned'; pid: number }
  | { kind: 'failed'; error: unknown }
  | { kind: 'spawn_conflict'; reason: ProcessSpawnConflictReason }
  | { kind: 'candidate_budget_exhausted'; windowId: string; attemptId: string };

export function reduceMotionRestartOutcome(
  prior: MotionRestartState,
  outcome: MotionSpawnOutcome,
  now: number,
  baseIntervalMs: number,
  maxBackoffMs: number,
): MotionRestartState {
  if (outcome.kind === 'candidate_budget_exhausted') {
    return prior;
  }

  // Phase 1235: 只有合法 spawn ownership conflict（另一实例是磁盘 winner）可清零
  // backoff；malformed generation state 经 failed 分支累计 attempt。
  if (outcome.kind === 'spawn_conflict') {
    return { status: 'closed', consecutiveAttempts: 0 };
  }

  const priorAttempts =
    prior.status === 'closed' ? 0 : prior.consecutiveAttempts;
  const consecutiveAttempts = priorAttempts + 1;
  const delayMs = Math.min(
    baseIntervalMs * Math.pow(2, consecutiveAttempts - 1),
    maxBackoffMs,
  );
  return {
    status: 'retrying',
    consecutiveAttempts,
    nextAttemptAt: now + delayMs,
    awaitingStability: outcome.kind === 'spawned',
  };
}
