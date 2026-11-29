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
import type { ProcessUnavailableReason } from './types.js';
import {
  createInitialState,
  decodeTerminationTiming,
  encodeTerminationCheckpoint,
  type TerminationCheckpoint,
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
