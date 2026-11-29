/**
 * Neutral, owner-driven stepwise termination capability.
 *
 * L1 returns one technical step at a time. The owner persists the opaque
 * checkpoint before asking for the next step; L1 never calls an upper layer,
 * never accepts owner journals or authorization callbacks and never runs a
 * background timer. Each call advances at most one TERM/KILL attempt.
 */
import { encodeProcessEvidence, type ProcessEvidence } from './process-evidence.js';
import {
  decodeProcessRef,
  processTargetFromRef,
  type ProcessRef,
} from './process-reference.js';
import { decodeTerminationRefTarget, observeTerminationRef } from './process-ref-target.js';
import type { ProcessTargetObservation } from './process-target.js';
import type { ProcessUnavailableReason } from './types.js';
import {
  bumpSequence,
  checkedTimeAdd,
  createInitialState,
  decideAfterObservation,
  decideAfterSend,
  decodeTerminationCheckpoint,
  decodeTerminationTiming,
  encodeTerminationCheckpoint,
  isTerminationTime,
  lastSendFact,
  resolvePending,
  sendFailureReason,
  sequenceLimitReached,
  type TerminationCheckpoint,
  type TerminationDecision,
  type TerminationSignal,
  type TerminationState,
  type TerminationTiming,
} from './termination-state.js';

export type { TerminationCheckpoint, TerminationTiming } from './termination-state.js';

export type TerminationStep =
  | {
      readonly kind: 'progress';
      readonly checkpoint: TerminationCheckpoint;
      readonly next: { readonly kind: 'advance' }
        | { readonly kind: 'wait'; readonly atMs: number };
      readonly evidence: ProcessEvidence;
    }
  | {
      readonly kind: 'complete';
      readonly checkpoint: TerminationCheckpoint;
      readonly outcome: 'gone' | 'still_alive';
      readonly evidence: ProcessEvidence;
    }
  | {
      readonly kind: 'blocked';
      readonly checkpoint: TerminationCheckpoint | null;
      readonly reason: ProcessUnavailableReason | 'invalid_checkpoint';
      readonly evidence: ProcessEvidence;
    };

/**
 * Validate the reference and timing and emit the initial checkpoint. The OS is
 * not consulted and no signal is authorized in this step. A legacy PID-only
 * reference cannot express a safe identity, so it never acquires send state.
 */
export function beginTermination(
  ref: ProcessRef,
  timing: TerminationTiming,
): TerminationStep {
  const atMs = Date.now();
  const decoded = decodeProcessRef(ref);
  const validTiming = decodeTerminationTiming(timing);
  if (validTiming === undefined) {
    return {
      kind: 'blocked',
      checkpoint: null,
      reason: 'incomplete_data',
      evidence: encodeProcessEvidence(atMs, [{
        operation: 'begin', outcome: 'blocked', reason: 'incomplete_data', ref, timing,
      }]),
    };
  }
  if (decoded.kind === 'unsupported_version') {
    return {
      kind: 'blocked',
      checkpoint: null,
      reason: 'unsupported',
      evidence: encodeProcessEvidence(atMs, [{
        operation: 'begin', outcome: 'blocked', reason: 'unsupported', ref, decode: decoded,
      }]),
    };
  }
  if (decoded.kind === 'invalid') {
    return {
      kind: 'blocked',
      checkpoint: null,
      reason: 'identity_unverifiable',
      evidence: encodeProcessEvidence(atMs, [{
        operation: 'begin',
        outcome: 'blocked',
        reason: 'identity_unverifiable',
        ref,
        decode: decoded,
      }]),
    };
  }
  const target = processTargetFromRef(decoded.value);
  if (target === undefined || target.startTime === undefined) {
    return {
      kind: 'blocked',
      checkpoint: null,
      reason: 'identity_unverifiable',
      evidence: encodeProcessEvidence(atMs, [{
        operation: 'begin', outcome: 'blocked', reason: 'identity_unverifiable', ref,
      }]),
    };
  }
  const state = createInitialState(decoded.value, validTiming);
  return {
    kind: 'progress',
    checkpoint: encodeTerminationCheckpoint(state),
    next: { kind: 'advance' },
    evidence: encodeProcessEvidence(atMs, [{
      operation: 'begin', outcome: 'initial', ref: decoded.value, timing: validTiming,
    }]),
  };
}

interface SendReturn {
  readonly outcome: 'sent' | 'esrch' | 'failed';
  readonly error?: unknown;
}

function sendSignal(pid: number, signal: TerminationSignal): SendReturn {
  try {
    process.kill(pid, signal === 'TERM' ? 'SIGTERM' : 'SIGKILL');
    return { outcome: 'sent' };
  } catch (error) {
    // silent: the original error is returned with the typed send outcome.
    if (typeof error === 'object' && error !== null && 'code' in error
        && (error as { code: unknown }).code === 'ESRCH') {
      return { outcome: 'esrch', error };
    }
    return { outcome: 'failed', error };
  }
}

function observeRef(ref: ProcessRef, atMs: number): ProcessTargetObservation {
  try {
    return observeTerminationRef(ref);
  } catch (error) {
    // silent: an observation throw is delivered as typed unknown evidence, never a signal.
    return {
      kind: 'unknown',
      reason: 'query_failed',
      evidence: encodeProcessEvidence(atMs, [{
        operation: 'observe', outcome: 'throw', error,
      }]),
    };
  }
}

function observationFacts(observation: ProcessTargetObservation): readonly unknown[] {
  const summary: Record<string, unknown> = {
    operation: 'observation',
    outcome: observation.kind,
  };
  if (observation.kind !== 'alive') summary.reason = observation.reason;
  return [...observation.evidence.facts, summary];
}

function decisionFact(decision: TerminationDecision): Record<string, unknown> {
  if (decision.kind === 'progress') {
    return {
      operation: 'decision',
      outcome: 'progress',
      phase: decision.state.phase,
      next: decision.next,
    };
  }
  if (decision.kind === 'complete') {
    return { operation: 'decision', outcome: 'complete', terminal: decision.outcome };
  }
  return {
    operation: 'decision',
    outcome: 'blocked',
    reason: decision.reason,
    ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
  };
}

function stepFromDecision(
  decision: TerminationDecision,
  atMs: number,
  facts: readonly unknown[],
): TerminationStep {
  const checkpoint = encodeTerminationCheckpoint(bumpSequence(decision.state));
  const evidence = encodeProcessEvidence(atMs, [...facts, decisionFact(decision)]);
  if (decision.kind === 'progress') {
    return { kind: 'progress', checkpoint, next: decision.next, evidence };
  }
  if (decision.kind === 'complete') {
    return { kind: 'complete', checkpoint, outcome: decision.outcome, evidence };
  }
  return { kind: 'blocked', checkpoint, reason: decision.reason, evidence };
}

function blockedFromState(
  state: TerminationState,
  detail: string,
  atMs: number,
  facts: readonly unknown[],
): TerminationStep {
  return {
    kind: 'blocked',
    checkpoint: encodeTerminationCheckpoint(state),
    reason: 'incomplete_data',
    evidence: encodeProcessEvidence(atMs, [
      ...facts,
      { operation: 'decision', outcome: 'blocked', reason: 'incomplete_data', detail },
    ]),
  };
}

function completeFromState(
  state: TerminationState,
  atMs: number,
  operation: 'continue' | 'recover',
): TerminationStep {
  const outcome = state.outcome;
  if (outcome === null) {
    throw new Error('termination state invariant violated: complete outcome missing');
  }
  return {
    kind: 'complete',
    checkpoint: encodeTerminationCheckpoint(state),
    outcome,
    evidence: encodeProcessEvidence(atMs, [{
      operation, outcome: 'complete', terminal: outcome,
    }]),
  };
}

function advanceWithObservation(
  state: TerminationState,
  observation: ProcessTargetObservation,
  atMs: number,
): TerminationStep {
  const decision = decideAfterObservation(
    state,
    observation.kind,
    observation.kind === 'unknown' ? observation.reason : undefined,
    atMs,
  );
  return stepFromDecision(decision, atMs, observationFacts(observation));
}

function advancePrepared(state: TerminationState, atMs: number): TerminationStep {
  const last = lastSendFact(state);
  if (last === undefined || last.result !== 'prepared') {
    return advanceWithObservation(state, observeRef(state.ref, atMs), atMs);
  }
  const duration = last.signal === 'TERM' ? state.timing.graceMs : state.timing.confirmMs;
  const attemptAtMs = Date.now();
  const attemptDeadline = checkedTimeAdd(attemptAtMs, duration);
  if (attemptDeadline === undefined) {
    return stepFromDecision(
      {
        kind: 'blocked',
        state: resolvePending(state, 'not_sent'),
        reason: 'incomplete_data',
        detail: 'deadline_unrepresentable',
      },
      atMs,
      [{
        operation: 'deadline',
        outcome: 'unrepresentable',
        signal: last.signal,
        attempt: last.attempt,
        now: attemptAtMs,
        durationMs: duration,
      }],
    );
  }
  const target = decodeTerminationRefTarget(state.ref);
  if (target.kind === 'invalid') {
    return stepFromDecision(
      { kind: 'blocked', state: resolvePending(state, 'not_sent'), reason: 'identity_unverifiable' },
      atMs,
      [{ operation: 'termination_target', outcome: 'invalid' }, ...target.evidence.facts],
    );
  }
  // No await or upper-layer call may sit between this observation and the send.
  const observation = observeRef(state.ref, atMs);
  if (observation.kind !== 'alive') {
    return advanceWithObservation(resolvePending(state, 'not_sent'), observation, atMs);
  }
  const sent = sendSignal(target.target.pid, last.signal);
  const sendFact: Record<string, unknown> = {
    operation: 'signal',
    outcome: sent.outcome,
    signal: last.signal,
    attempt: last.attempt,
    target: target.target,
  };
  if (sent.error !== undefined) sendFact.error = sent.error;
  const afterSample = Date.now();
  const observedDeadline = checkedTimeAdd(afterSample, duration);
  const clockFacts: unknown[] = observedDeadline === undefined
    ? [{
        operation: 'clock',
        outcome: 'fallback',
        phase: 'after_send',
        sample: afterSample,
        deadlineAtMs: attemptDeadline,
      }]
    : [];
  const decision = decideAfterSend(
    state,
    sent.outcome,
    isTerminationTime(afterSample) ? afterSample : attemptAtMs,
    observedDeadline ?? attemptDeadline,
    sent.outcome === 'failed' ? sendFailureReason(sent.error) : undefined,
  );
  return stepFromDecision(decision, atMs, [
    ...observationFacts(observation),
    sendFact,
    ...clockFacts,
  ]);
}

function recoverStep(state: TerminationState, atMs: number): TerminationStep {
  if (state.phase === 'complete') return completeFromState(state, atMs, 'recover');
  const last = lastSendFact(state);
  const recovered = last?.result === 'prepared' ? resolvePending(state, 'unknown') : state;
  const observation = observeRef(recovered.ref, atMs);
  const decision = decideAfterObservation(
    recovered,
    observation.kind,
    observation.kind === 'unknown' ? observation.reason : undefined,
    atMs,
  );
  return stepFromDecision(decision, atMs, [
    {
      operation: 'recover',
      phase: recovered.phase,
      pending: last?.result === 'prepared' ? 'prepared_unknown' : 'none',
    },
    ...observationFacts(observation),
  ]);
}

function continueStep(state: TerminationState, atMs: number): TerminationStep {
  if (state.phase === 'complete') return completeFromState(state, atMs, 'continue');
  if (state.phase === 'prepared_term' || state.phase === 'prepared_kill') {
    return advancePrepared(state, atMs);
  }
  return advanceWithObservation(state, observeRef(state.ref, atMs), atMs);
}

/**
 * Advance exactly one technical step. `continue` sends at most one TERM/KILL
 * and only from a persisted prepared checkpoint; `recover` decodes and observes
 * without sending and records an unreturned prepared attempt as unknown. The
 * next wait time is an absolute fact for the owner's own scheduler; L1 never
 * keeps a background timer.
 */
export async function advanceTermination(input:
  | { readonly kind: 'continue'; readonly checkpoint: TerminationCheckpoint }
  | { readonly kind: 'recover'; readonly stored: unknown }
): Promise<TerminationStep> {
  const atMs = Date.now();
  const decoded = decodeTerminationCheckpoint(
    input.kind === 'recover' ? input.stored : input.checkpoint,
  );
  if (decoded.kind === 'invalid') {
    return {
      kind: 'blocked',
      checkpoint: null,
      reason: 'invalid_checkpoint',
      evidence: encodeProcessEvidence(atMs, [{
        operation: 'decode',
        outcome: 'invalid_checkpoint',
        detail: decoded.detail,
        input: decoded.raw,
      }]),
    };
  }
  if (decoded.state.phase === 'complete') {
    return completeFromState(decoded.state, atMs, input.kind);
  }
  if (sequenceLimitReached(decoded.state)) {
    return blockedFromState(
      decoded.state,
      'sequence_exhausted',
      atMs,
      [{ operation: 'advance', outcome: 'blocked', detail: 'sequence_exhausted' }],
    );
  }
  if (!isTerminationTime(atMs)) {
    return stepFromDecision(
      {
        kind: 'blocked',
        state: decoded.state,
        reason: 'incomplete_data',
        detail: 'invalid_clock_sample',
      },
      atMs,
      [{ operation: 'clock', outcome: 'invalid', phase: 'entry', sample: atMs }],
    );
  }
  return input.kind === 'recover'
    ? recoverStep(decoded.state, atMs)
    : continueStep(decoded.state, atMs);
}
