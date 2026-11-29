/**
 * L1-private stepwise termination state.
 *
 * A checkpoint is a serializable, opaque v1 fact set: the persisted target
 * reference, measured timing, technical phase, TERM/KILL attempt ordinals,
 * absolute grace/confirm deadlines, every known or unknown send outcome and
 * the last fact sequence. Decoding never consults the operating system and
 * never turns a damaged or future schema into a fresh request.
 */
import { decodeProcessRef, processTargetFromRef, type ProcessRef } from './process-reference.js';
import type { ProcessUnavailableReason } from './types.js';

declare const terminationCheckpointBrand: unique symbol;

export type TerminationCheckpoint = string & {
  readonly [terminationCheckpointBrand]: true;
};

export interface TerminationTiming {
  readonly graceMs: number;
  readonly confirmMs: number;
  readonly pollIntervalMs: number;
}

export type TerminationSignal = 'TERM' | 'KILL';

export type TerminationPhase =
  | 'initial'
  | 'prepared_term'
  | 'wait_term'
  | 'prepared_kill'
  | 'wait_kill'
  | 'complete';

export type TerminationOutcome = 'gone' | 'still_alive';

export type TerminationSendResult =
  | 'prepared'
  | 'sent'
  | 'esrch'
  | 'failed'
  | 'unknown'
  | 'not_sent';

export interface TerminationSendFact {
  readonly signal: TerminationSignal;
  readonly attempt: number;
  readonly result: TerminationSendResult;
}

export interface TerminationState {
  readonly version: 1;
  readonly ref: ProcessRef;
  readonly timing: TerminationTiming;
  readonly phase: TerminationPhase;
  readonly outcome: TerminationOutcome | null;
  readonly graceDeadlineAtMs: number | null;
  readonly confirmDeadlineAtMs: number | null;
  readonly termAttempts: number;
  readonly killAttempts: number;
  readonly sends: readonly TerminationSendFact[];
  readonly sequence: number;
}

export type TerminationCheckpointDecode =
  | { kind: 'decoded'; state: TerminationState; checkpoint: TerminationCheckpoint }
  | { kind: 'invalid'; detail: string; raw: unknown };

const STATE_KEYS = [
  'version', 'ref', 'timing', 'phase', 'outcome', 'graceDeadlineAtMs',
  'confirmDeadlineAtMs', 'termAttempts', 'killAttempts', 'sends', 'sequence',
] as const;
const TIMING_KEYS = ['graceMs', 'confirmMs', 'pollIntervalMs'] as const;
const SEND_KEYS = ['signal', 'attempt', 'result'] as const;
const PHASES: readonly TerminationPhase[] = [
  'initial', 'prepared_term', 'wait_term', 'prepared_kill', 'wait_kill', 'complete',
];
const OUTCOMES: readonly TerminationOutcome[] = ['gone', 'still_alive'];
const SEND_RESULTS: readonly TerminationSendResult[] = [
  'prepared', 'sent', 'esrch', 'failed', 'unknown', 'not_sent',
];
const MAX_SAFE_TIME = 8_640_000_000_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Reflect.ownKeys(value).every(key =>
    typeof key === 'string' && allowed.includes(key));
}

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is number {
  return isSafeCount(value) && value <= MAX_SAFE_TIME;
}

function isDeadline(value: unknown): value is number | null {
  return value === null || isTimestamp(value);
}

function includes<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

export function decodeTerminationTiming(value: unknown): TerminationTiming | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, TIMING_KEYS)
      || !hasOwn(value, 'graceMs') || !hasOwn(value, 'confirmMs')
      || !hasOwn(value, 'pollIntervalMs')) {
    return undefined;
  }
  const graceMs = value.graceMs;
  const confirmMs = value.confirmMs;
  const pollIntervalMs = value.pollIntervalMs;
  if (!isSafeCount(graceMs) || !isSafeCount(confirmMs) || !isSafeCount(pollIntervalMs)
      || graceMs > MAX_SAFE_TIME || confirmMs > MAX_SAFE_TIME
      || pollIntervalMs === 0 || pollIntervalMs > MAX_SAFE_TIME) {
    return undefined;
  }
  return { graceMs, confirmMs, pollIntervalMs };
}

function decodeSendFact(value: unknown): TerminationSendFact | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, SEND_KEYS)
      || !hasOwn(value, 'signal') || !hasOwn(value, 'attempt') || !hasOwn(value, 'result')) {
    return undefined;
  }
  if (value.signal !== 'TERM' && value.signal !== 'KILL') return undefined;
  if (!isSafeCount(value.attempt) || value.attempt === 0) return undefined;
  if (!includes(SEND_RESULTS, value.result)) return undefined;
  return { signal: value.signal, attempt: value.attempt, result: value.result };
}

function invalid(detail: string, raw: unknown): TerminationCheckpointDecode {
  return { kind: 'invalid', detail, raw };
}

function sendFactsFor(
  sends: readonly TerminationSendFact[],
  signal: TerminationSignal,
): readonly TerminationSendFact[] {
  return sends.filter(fact => fact.signal === signal);
}

function lastFactFor(
  sends: readonly TerminationSendFact[],
  signal: TerminationSignal,
): TerminationSendFact | undefined {
  return sendFactsFor(sends, signal).at(-1);
}

function attemptsContinuous(
  sends: readonly TerminationSendFact[],
  signal: TerminationSignal,
  attempts: number,
): boolean {
  const facts = sendFactsFor(sends, signal);
  if (facts.length !== attempts) return false;
  return facts.every((fact, index) => fact.attempt === index + 1);
}

/** A sent signal ends its attempt series; the reducer never sends it again. */
function sentIsLastForSignal(
  sends: readonly TerminationSendFact[],
  signal: TerminationSignal,
): boolean {
  const facts = sendFactsFor(sends, signal);
  const sentIndex = facts.findIndex(fact => fact.result === 'sent');
  return sentIndex === -1 || sentIndex === facts.length - 1;
}

function pendingFactIndex(sends: readonly TerminationSendFact[]): number {
  const index = sends.findIndex(fact => fact.result === 'prepared');
  if (index === -1) return -1;
  return index === sends.length - 1 ? index : -2;
}

function decodeStateCandidate(
  candidate: Record<string, unknown>,
): { kind: 'decoded'; state: TerminationState } | string {
  if (typeof candidate.version === 'number' && Number.isSafeInteger(candidate.version)
      && candidate.version > 1) {
    return 'unsupported_version';
  }
  if (candidate.version !== 1) return 'unsupported_or_missing_version';
  if (!hasOnlyKeys(candidate, STATE_KEYS) || STATE_KEYS.some(key => !hasOwn(candidate, key))) {
    return 'invalid_state_shape';
  }
  if (typeof candidate.ref !== 'string') return 'invalid_reference';
  const target = processTargetFromRef(candidate.ref as ProcessRef);
  if (target === undefined || target.startTime === undefined
      || decodeProcessRef(candidate.ref).kind !== 'decoded') {
    return 'invalid_reference';
  }
  const timing = decodeTerminationTiming(candidate.timing);
  if (timing === undefined) return 'invalid_timing';
  if (!includes(PHASES, candidate.phase)) return 'invalid_phase';
  const phase = candidate.phase;
  const outcome = candidate.outcome;
  if (outcome !== null && !includes(OUTCOMES, outcome)) return 'invalid_outcome';
  if ((phase === 'complete') !== (outcome !== null)) return 'outcome_phase_mismatch';
  if (!isDeadline(candidate.graceDeadlineAtMs) || !isDeadline(candidate.confirmDeadlineAtMs)) {
    return 'invalid_deadline';
  }
  const graceDeadlineAtMs = candidate.graceDeadlineAtMs;
  const confirmDeadlineAtMs = candidate.confirmDeadlineAtMs;
  if (!isSafeCount(candidate.termAttempts) || !isSafeCount(candidate.killAttempts)
      || !isSafeCount(candidate.sequence)) {
    return 'invalid_counters';
  }
  const termAttempts = candidate.termAttempts;
  const killAttempts = candidate.killAttempts;
  const sequence = candidate.sequence;
  if (!Array.isArray(candidate.sends)) return 'invalid_sends';
  const sends: TerminationSendFact[] = [];
  for (const entry of candidate.sends) {
    const fact = decodeSendFact(entry);
    if (fact === undefined) return 'invalid_send_fact';
    sends.push(fact);
  }
  if (!attemptsContinuous(sends, 'TERM', termAttempts)
      || !attemptsContinuous(sends, 'KILL', killAttempts)) {
    return 'send_attempt_mismatch';
  }
  const pendingIndex = pendingFactIndex(sends);
  if (pendingIndex === -2) return 'prepared_fact_not_last';
  const pending = pendingIndex >= 0;
  const pendingFact = pending ? sends[pendingIndex] : undefined;
  const lastTerm = lastFactFor(sends, 'TERM');
  const lastKill = lastFactFor(sends, 'KILL');
  const termSent = sends.some(fact => fact.signal === 'TERM' && fact.result === 'sent');
  const killSent = sends.some(fact => fact.signal === 'KILL' && fact.result === 'sent');
  const firstKillIndex = sends.findIndex(fact => fact.signal === 'KILL');
  const lastTermIndex = (() => {
    for (let index = sends.length - 1; index >= 0; index -= 1) {
      if (sends[index]?.signal === 'TERM') return index;
    }
    return -1;
  })();
  if (firstKillIndex !== -1 && lastTermIndex > firstKillIndex) {
    return 'signal_order_mismatch';
  }
  if (firstKillIndex !== -1 && !termSent) {
    return 'kill_history_without_sent_term';
  }
  if (!sentIsLastForSignal(sends, 'TERM') || !sentIsLastForSignal(sends, 'KILL')) {
    return 'send_after_sent_history';
  }
  if ((graceDeadlineAtMs !== null) !== termSent) {
    return 'grace_deadline_history_mismatch';
  }
  if ((confirmDeadlineAtMs !== null) !== killSent) {
    return 'confirm_deadline_history_mismatch';
  }

  switch (phase) {
    case 'initial':
      if (sends.length !== 0 || graceDeadlineAtMs !== null || confirmDeadlineAtMs !== null) {
        return 'initial_state_has_history';
      }
      break;
    case 'prepared_term':
      if (termAttempts === 0 || killAttempts !== 0
          || graceDeadlineAtMs !== null || confirmDeadlineAtMs !== null
          || (pending && pendingFact?.signal !== 'TERM')
          || lastTerm?.result === 'sent') {
        return 'prepared_term_state_mismatch';
      }
      break;
    case 'wait_term':
      if (killAttempts !== 0 || graceDeadlineAtMs === null || confirmDeadlineAtMs !== null
          || lastTerm?.result !== 'sent') {
        return 'wait_term_state_mismatch';
      }
      break;
    case 'prepared_kill':
      if (killAttempts === 0 || graceDeadlineAtMs === null || confirmDeadlineAtMs !== null
          || lastTerm?.result !== 'sent' || lastKill?.result === 'sent'
          || (pending && pendingFact?.signal !== 'KILL')) {
        return 'prepared_kill_state_mismatch';
      }
      break;
    case 'wait_kill':
      if (graceDeadlineAtMs === null || confirmDeadlineAtMs === null
          || lastKill?.result !== 'sent') {
        return 'wait_kill_state_mismatch';
      }
      break;
    case 'complete':
      if (outcome === 'still_alive'
          && (confirmDeadlineAtMs === null || lastKill?.result !== 'sent')) {
        return 'still_alive_state_mismatch';
      }
      break;
  }
  if (pending && phase !== 'prepared_term' && phase !== 'prepared_kill') {
    return 'prepared_fact_outside_prepared_phase';
  }
  return {
    kind: 'decoded',
    state: {
      version: 1,
      ref: candidate.ref as ProcessRef,
      timing,
      phase,
      outcome: outcome as TerminationOutcome | null,
      graceDeadlineAtMs,
      confirmDeadlineAtMs,
      termAttempts,
      killAttempts,
      sends,
      sequence,
    },
  };
}

/** Strict v1 decode of an opaque checkpoint; never consults the OS. */
export function decodeTerminationCheckpoint(stored: unknown): TerminationCheckpointDecode {
  let candidate: unknown = stored;
  if (typeof stored === 'string') {
    try {
      candidate = JSON.parse(stored) as unknown;
    } catch {
      // silent: malformed JSON returns a typed invalid checkpoint with the original input.
      return invalid('malformed_json', stored);
    }
  }
  if (!isRecord(candidate)) return invalid('expected_checkpoint_object', stored);
  const result = decodeStateCandidate(candidate);
  if (typeof result === 'string') return invalid(result, stored);
  const checkpoint = (typeof stored === 'string'
    ? stored
    : JSON.stringify(candidate)) as TerminationCheckpoint;
  return { kind: 'decoded', state: result.state, checkpoint };
}

export function encodeTerminationCheckpoint(state: TerminationState): TerminationCheckpoint {
  return JSON.stringify(state) as TerminationCheckpoint;
}

export function createInitialState(
  ref: ProcessRef,
  timing: TerminationTiming,
): TerminationState {
  return {
    version: 1,
    ref,
    timing,
    phase: 'initial',
    outcome: null,
    graceDeadlineAtMs: null,
    confirmDeadlineAtMs: null,
    termAttempts: 0,
    killAttempts: 0,
    sends: [],
    sequence: 0,
  };
}

function invariant(condition: boolean, detail: string): asserts condition {
  if (!condition) throw new Error(`termination state invariant violated: ${detail}`);
}

/** Whether a sampled wall-clock value can be persisted or used in deadline math. */
export function isTerminationTime(value: unknown): value is number {
  return isTimestamp(value);
}

/**
 * Checked absolute-time addition. Returns undefined when the sum cannot be
 * represented by the checkpoint schema; callers must block before signalling
 * instead of emitting an undecodable deadline.
 */
export function checkedTimeAdd(nowMs: number, durationMs: number): number | undefined {
  if (!isTimestamp(nowMs) || !isSafeCount(durationMs)) return undefined;
  const total = nowMs + durationMs;
  return Number.isSafeInteger(total) && total >= 0 && total <= MAX_SAFE_TIME
    ? total
    : undefined;
}

/**
 * Next observation wake: at most one poll interval from now, never past the
 * committed absolute deadline. The deadline itself is not moved.
 */
export function nextWaitAt(
  nowMs: number,
  deadlineAtMs: number,
  pollIntervalMs: number,
): number {
  const pollWake = checkedTimeAdd(nowMs, pollIntervalMs);
  return pollWake !== undefined && pollWake < deadlineAtMs ? pollWake : deadlineAtMs;
}

export function sequenceLimitReached(state: TerminationState): boolean {
  return state.sequence >= Number.MAX_SAFE_INTEGER;
}

export function attemptLimitReached(
  state: TerminationState,
  signal: TerminationSignal,
): boolean {
  return (signal === 'TERM' ? state.termAttempts : state.killAttempts)
    >= Number.MAX_SAFE_INTEGER;
}

export function bumpSequence(state: TerminationState): TerminationState {
  const sequence = state.sequence + 1;
  invariant(Number.isSafeInteger(sequence),
    `sequence overflow at ${state.sequence}`);
  return { ...state, sequence };
}

export function lastSendFact(state: TerminationState): TerminationSendFact | undefined {
  return state.sends.at(-1);
}

export function pendingSignal(state: TerminationState): TerminationSignal | undefined {
  const last = lastSendFact(state);
  return last?.result === 'prepared' ? last.signal : undefined;
}

export function prepareTerm(state: TerminationState): TerminationState {
  invariant(state.phase === 'initial' || state.phase === 'prepared_term',
    `prepareTerm from ${state.phase}`);
  const attempt = state.termAttempts + 1;
  invariant(Number.isSafeInteger(attempt), `TERM attempt overflow at ${state.termAttempts}`);
  return {
    ...state,
    phase: 'prepared_term',
    termAttempts: attempt,
    sends: [...state.sends, { signal: 'TERM', attempt, result: 'prepared' }],
  };
}

export function prepareKill(state: TerminationState): TerminationState {
  invariant(state.phase === 'wait_term' || state.phase === 'prepared_kill',
    `prepareKill from ${state.phase}`);
  const attempt = state.killAttempts + 1;
  invariant(Number.isSafeInteger(attempt), `KILL attempt overflow at ${state.killAttempts}`);
  return {
    ...state,
    phase: 'prepared_kill',
    killAttempts: attempt,
    sends: [...state.sends, { signal: 'KILL', attempt, result: 'prepared' }],
  };
}

export function resolvePending(
  state: TerminationState,
  result: Exclude<TerminationSendResult, 'prepared'>,
): TerminationState {
  const last = lastSendFact(state);
  invariant(last !== undefined && last.result === 'prepared',
    'resolvePending without a prepared attempt');
  return {
    ...state,
    sends: [
      ...state.sends.slice(0, -1),
      { signal: last.signal, attempt: last.attempt, result },
    ],
  };
}

export function enterWaitAt(
  state: TerminationState,
  deadlineAtMs: number,
): TerminationState {
  const last = lastSendFact(state);
  invariant(last !== undefined && last.result === 'sent',
    'enterWaitAt without a returned send');
  invariant(isTimestamp(deadlineAtMs), 'enterWaitAt requires a representable deadline');
  if (last.signal === 'TERM') {
    invariant(state.phase === 'prepared_term', `TERM wait from ${state.phase}`);
    return { ...state, phase: 'wait_term', graceDeadlineAtMs: deadlineAtMs };
  }
  invariant(state.phase === 'prepared_kill', `KILL wait from ${state.phase}`);
  return { ...state, phase: 'wait_kill', confirmDeadlineAtMs: deadlineAtMs };
}

export function enterWait(state: TerminationState, nowMs: number): TerminationState {
  const last = lastSendFact(state);
  invariant(last !== undefined && last.result === 'sent',
    'enterWait without a returned send');
  const duration = last.signal === 'TERM' ? state.timing.graceMs : state.timing.confirmMs;
  const deadlineAtMs = checkedTimeAdd(nowMs, duration);
  invariant(deadlineAtMs !== undefined,
    `deadline ${nowMs}+${duration} is outside the representable range`);
  return enterWaitAt(state, deadlineAtMs);
}

export function completeWith(
  state: TerminationState,
  outcome: TerminationOutcome,
): TerminationState {
  return { ...state, phase: 'complete', outcome };
}

export function sendFailureReason(error: unknown): ProcessUnavailableReason {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code: unknown }).code
    : undefined;
  if (code === 'EPERM' || code === 'EACCES') return 'permission_denied';
  if (code === 'ETIMEDOUT') return 'timed_out';
  return 'query_failed';
}

export type TerminationObservationKind = 'alive' | 'gone' | 'unknown';

export type TerminationDecision =
  | {
      readonly kind: 'progress';
      readonly state: TerminationState;
      readonly next: { readonly kind: 'advance' }
        | { readonly kind: 'wait'; readonly atMs: number };
    }
  | {
      readonly kind: 'complete';
      readonly state: TerminationState;
      readonly outcome: TerminationOutcome;
    }
  | {
      readonly kind: 'blocked';
      readonly state: TerminationState;
      readonly reason: ProcessUnavailableReason;
      readonly detail?: string;
    };

/**
 * Convert one technical observation into the next persistable state. No signal
 * is implied: a prepared phase only becomes send-ready by returning `advance`.
 */
export function decideAfterObservation(
  state: TerminationState,
  observation: TerminationObservationKind,
  reason: ProcessUnavailableReason | undefined,
  nowMs: number,
): TerminationDecision {
  if (observation === 'gone') {
    return { kind: 'complete', state: completeWith(state, 'gone'), outcome: 'gone' };
  }
  if (observation === 'unknown') {
    invariant(reason !== undefined, 'unknown observation requires a reason');
    return { kind: 'blocked', state, reason };
  }
  switch (state.phase) {
    case 'initial':
    case 'prepared_term':
      if (attemptLimitReached(state, 'TERM')) {
        return { kind: 'blocked', state, reason: 'incomplete_data', detail: 'attempt_exhausted' };
      }
      return { kind: 'progress', state: prepareTerm(state), next: { kind: 'advance' } };
    case 'prepared_kill':
      if (attemptLimitReached(state, 'KILL')) {
        return { kind: 'blocked', state, reason: 'incomplete_data', detail: 'attempt_exhausted' };
      }
      return { kind: 'progress', state: prepareKill(state), next: { kind: 'advance' } };
    case 'wait_term': {
      invariant(state.graceDeadlineAtMs !== null, 'wait_term requires a grace deadline');
      const atMs = state.graceDeadlineAtMs;
      if (nowMs >= atMs) {
        if (attemptLimitReached(state, 'KILL')) {
          return {
            kind: 'blocked', state, reason: 'incomplete_data', detail: 'attempt_exhausted',
          };
        }
        return { kind: 'progress', state: prepareKill(state), next: { kind: 'advance' } };
      }
      return {
        kind: 'progress',
        state,
        next: {
          kind: 'wait',
          atMs: nextWaitAt(nowMs, atMs, state.timing.pollIntervalMs),
        },
      };
    }
    case 'wait_kill': {
      invariant(state.confirmDeadlineAtMs !== null, 'wait_kill requires a confirm deadline');
      const atMs = state.confirmDeadlineAtMs;
      if (nowMs >= atMs) {
        return {
          kind: 'complete',
          state: completeWith(state, 'still_alive'),
          outcome: 'still_alive',
        };
      }
      return {
        kind: 'progress',
        state,
        next: {
          kind: 'wait',
          atMs: nextWaitAt(nowMs, atMs, state.timing.pollIntervalMs),
        },
      };
    }
    case 'complete':
      invariant(false, 'complete state must not be observed again');
  }
}

/** Convert one synchronous send return into the next persistable state. */
export function decideAfterSend(
  state: TerminationState,
  result: 'sent' | 'esrch' | 'failed',
  sentAtMs: number,
  deadlineAtMs: number,
  reason?: ProcessUnavailableReason,
): TerminationDecision {
  const resolved = resolvePending(state, result);
  if (result === 'sent') {
    invariant(isTimestamp(sentAtMs), 'sent send requires a valid observation time');
    const waiting = enterWaitAt(resolved, deadlineAtMs);
    const atMs = waiting.phase === 'wait_term'
      ? waiting.graceDeadlineAtMs
      : waiting.confirmDeadlineAtMs;
    invariant(atMs !== null, 'waiting phase requires a committed deadline');
    return {
      kind: 'progress',
      state: waiting,
      next: {
        kind: 'wait',
        atMs: nextWaitAt(sentAtMs, atMs, waiting.timing.pollIntervalMs),
      },
    };
  }
  if (result === 'esrch') {
    return { kind: 'complete', state: completeWith(resolved, 'gone'), outcome: 'gone' };
  }
  invariant(reason !== undefined, 'failed send requires a reason');
  return { kind: 'blocked', state: resolved, reason };
}
