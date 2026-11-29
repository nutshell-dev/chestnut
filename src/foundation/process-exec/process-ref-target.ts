/**
 * Narrow bridge from a decoded persistent identity to L1 termination.
 *
 * Callers never unwrap pid/startTime/source. Every settle observation goes back
 * through inspectProcessRef, so legacy v0 presence stays unknown and cannot
 * authorize a signal through the generic ProcessTarget compatibility path.
 */
import {
  decodeProcessRef,
  inspectProcessRef as inspectL1ProcessRef,
  processTargetFromRef,
  type ProcessRef,
  type ProcessRefObservation,
} from './process-reference.js';
import {
  terminateProcessTarget,
  type ProcessTargetObservation,
  type ProcessTerminationOptions,
  type ProcessTerminationOutcome,
} from './process-target.js';
import { kill } from './process-control.js';
import { encodeProcessEvidence, type ProcessEvidence } from './process-evidence.js';
import type { ProcessTarget } from './types.js';

export interface ProcessRefTerminationAdapters {
  inspect?: (ref: ProcessRef) => ProcessRefObservation;
  signal?: (pid: number, signal: 'TERM' | 'KILL') => void;
}

function targetObservation(observation: ProcessRefObservation): ProcessTargetObservation {
  if (observation.kind === 'alive') return { kind: 'alive', evidence: observation.evidence };
  if (observation.kind === 'gone') {
    return { kind: 'gone', reason: observation.reason, evidence: observation.evidence };
  }
  return { kind: 'unknown', reason: observation.reason, evidence: observation.evidence };
}

export type TerminationRefTargetDecode =
  | { kind: 'decoded'; target: ProcessTarget; evidence: ProcessEvidence }
  | { kind: 'invalid'; evidence: ProcessEvidence };

/**
 * @internal Reuse the ref→target bridge for the stepwise engine. Only a v1
 * identity is decoded; legacy v0 never acquires signal-capable target facts.
 */
export function decodeTerminationRefTarget(ref: ProcessRef): TerminationRefTargetDecode {
  const decoded = decodeProcessRef(ref);
  if (decoded.kind !== 'decoded') return { kind: 'invalid', evidence: decoded.evidence };
  const target = processTargetFromRef(decoded.value);
  if (target === undefined || target.startTime === undefined) {
    return {
      kind: 'invalid',
      evidence: encodeProcessEvidence(Date.now(), [{
        operation: 'termination_target', outcome: 'unsupported_reference', reference: ref,
      }]),
    };
  }
  return {
    kind: 'decoded',
    target,
    evidence: encodeProcessEvidence(Date.now(), [{
      operation: 'termination_target', outcome: 'decoded', target,
    }]),
  };
}

/** @internal Observe through the same ref→target bridge used by the legacy entry. */
export function observeTerminationRef(ref: ProcessRef): ProcessTargetObservation {
  return targetObservation(inspectL1ProcessRef(ref));
}

/** Terminate only an identity that inspect proves alive; unknown never signals. */
export async function terminateProcessRef(
  ref: ProcessRef,
  options: ProcessTerminationOptions = {},
  adapters: ProcessRefTerminationAdapters = {},
): Promise<ProcessTerminationOutcome> {
  const decoded = decodeProcessRef(ref);
  const target = decoded.kind === 'decoded' ? processTargetFromRef(decoded.value) : undefined;
  if (decoded.kind !== 'decoded' || target === undefined) {
    const evidence = decoded.kind === 'decoded'
      ? { version: 1 as const, atMs: Date.now(), facts: [] }
      : decoded.evidence;
    return {
      kind: 'indeterminate',
      stage: 'observe',
      error: decoded,
      termSent: false,
      killSent: false,
      evidence,
    };
  }
  const inspect = adapters.inspect ?? inspectL1ProcessRef;
  return terminateProcessTarget(target, options, {
    signal: adapters.signal ?? kill,
    observeTarget: () => targetObservation(inspect(decoded.value)),
  });
}
