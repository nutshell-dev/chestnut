import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  advanceTermination,
  beginTermination,
  type ProcessRef,
  type TerminationCheckpoint,
  type TerminationStep,
  type TerminationTiming,
} from '../../../src/foundation/process-exec/index.js';
import * as processRefTarget from '../../../src/foundation/process-exec/process-ref-target.js';
import type { ProcessTargetObservation } from '../../../src/foundation/process-exec/process-target.js';
import {
  decodeTerminationCheckpoint,
  type TerminationState,
} from '../../../src/foundation/process-exec/termination-state.js';

const TIMING: TerminationTiming = { graceMs: 5000, confirmMs: 500, pollIntervalMs: 100 };
const MAX_TIME_MS = 8_640_000_000_000_000;
const UNREPRESENTABLE_GRACE_MS = MAX_TIME_MS;
const UNREPRESENTABLE_CONFIRM_MS = MAX_TIME_MS;
const T0 = 1_000_000;
const START = 'Tue Nov 10 13:27:59 2026';

function timingWith(overrides: Partial<TerminationTiming>): TerminationTiming {
  return { ...TIMING, ...overrides };
}

function reference(): ProcessRef {
  return JSON.stringify({
    version: 1,
    pid: 4242,
    startTime: START,
    source: { platform: 'darwin', hostname: os.hostname(), tzEnv: null, timeZone: 'UTC' },
    basis: 'posix-lstart-second',
    capturedAtMs: 1_794_883_200_000,
  }) as ProcessRef;
}

function evidence() {
  return { version: 1 as const, atMs: T0, facts: [] };
}

function alive(): ProcessTargetObservation {
  return { kind: 'alive', evidence: evidence() };
}

function gone(reason: 'absent' | 'identity_changed' = 'absent'): ProcessTargetObservation {
  return { kind: 'gone', reason, evidence: evidence() };
}

function unknown(
  reason: Extract<ProcessTargetObservation, { kind: 'unknown' }>['reason'] = 'query_failed',
): ProcessTargetObservation {
  return { kind: 'unknown', reason, evidence: evidence() };
}

let now = T0;
let observations: ProcessTargetObservation[] = [];
let signals: Array<{ pid: number; signal: 'TERM' | 'KILL' }> = [];
let killBehavior: (pid: number, signal: 'TERM' | 'KILL') => void = () => undefined;

beforeEach(() => {
  now = T0;
  observations = [];
  signals = [];
  killBehavior = () => undefined;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(processRefTarget, 'observeTerminationRef').mockImplementation(() => {
    const next = observations.shift();
    if (next === undefined) throw new Error('test observation queue is empty');
    return next;
  });
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal: NodeJS.Signals) => {
    const mapped = signal === 'SIGTERM' ? 'TERM' : 'KILL';
    signals.push({ pid, signal: mapped });
    killBehavior(pid, mapped);
    return true;
  }) as typeof process.kill);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const observeMock = () => vi.mocked(processRefTarget.observeTerminationRef);

function checkpointOf(step: TerminationStep): TerminationCheckpoint {
  if (step.kind === 'blocked' && step.checkpoint === null) {
    throw new Error('blocked step has no checkpoint');
  }
  return step.checkpoint;
}

function stateOf(step: TerminationStep): TerminationState {
  const decoded = decodeTerminationCheckpoint(checkpointOf(step));
  if (decoded.kind !== 'decoded') throw new Error(`checkpoint did not decode: ${decoded.detail}`);
  return decoded.state;
}

function initialCheckpoint(): TerminationCheckpoint {
  const step = beginTermination(reference(), TIMING);
  expect(step.kind).toBe('progress');
  return checkpointOf(step);
}

async function preparedTerm(): Promise<TerminationCheckpoint> {
  observations.push(alive());
  const step = await advanceTermination({
    kind: 'continue',
    checkpoint: initialCheckpoint(),
  });
  expect(step.kind).toBe('progress');
  if (step.kind !== 'progress') throw new Error('unreachable');
  expect(step.next).toEqual({ kind: 'advance' });
  return checkpointOf(step);
}

async function waitTerm(): Promise<TerminationStep> {
  const prepared = await preparedTerm();
  signals = [];
  observations.push(alive());
  const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
  expect(step.kind).toBe('progress');
  return step;
}

async function preparedKill(): Promise<TerminationStep> {
  const waiting = await waitTerm();
  signals = [];
  now = T0 + TIMING.graceMs;
  observations.push(alive());
  const step = await advanceTermination({ kind: 'continue', checkpoint: checkpointOf(waiting) });
  expect(step.kind).toBe('progress');
  if (step.kind !== 'progress') throw new Error('unreachable');
  expect(step.next).toEqual({ kind: 'advance' });
  expect(signals).toEqual([]);
  return step;
}

async function waitKill(): Promise<TerminationStep> {
  const prepared = await preparedKill();
  signals = [];
  now = T0 + TIMING.graceMs;
  observations.push(alive());
  const step = await advanceTermination({ kind: 'continue', checkpoint: checkpointOf(prepared) });
  expect(step.kind).toBe('progress');
  return step;
}

describe('stepwise termination advance', () => {
  it('turns an alive initial reference into prepared TERM without a signal', async () => {
    observations.push(alive());
    const step = await advanceTermination({
      kind: 'continue',
      checkpoint: initialCheckpoint(),
    });
    expect(step.kind).toBe('progress');
    if (step.kind !== 'progress') return;
    expect(step.next).toEqual({ kind: 'advance' });
    expect(signals).toEqual([]);
    expect(stateOf(step)).toMatchObject({
      phase: 'prepared_term',
      termAttempts: 1,
      sends: [{ signal: 'TERM', attempt: 1, result: 'prepared' }],
    });
  });

  it('sends exactly one TERM after a fresh observation and commits the grace deadline', async () => {
    const prepared = await preparedTerm();
    signals = [];
    observations.push(alive());
    now = T0 + 100;
    const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
    expect(signals).toEqual([{ pid: 4242, signal: 'TERM' }]);
    expect(step.kind).toBe('progress');
    if (step.kind !== 'progress') return;
    expect(step.next).toEqual({ kind: 'wait', atMs: T0 + 100 + TIMING.pollIntervalMs });
    expect(stateOf(step)).toMatchObject({
      phase: 'wait_term',
      graceDeadlineAtMs: T0 + 100 + TIMING.graceMs,
      confirmDeadlineAtMs: null,
      sends: [{ signal: 'TERM', attempt: 1, result: 'sent' }],
    });
  });

  it('advances the wait wake by the poll interval without moving the deadline', async () => {
    const waiting = await waitTerm();
    const deadline = T0 + TIMING.graceMs;
    signals = [];

    now = T0 + 1000;
    observations.push(alive());
    const still = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(waiting),
    });
    expect(still.kind).toBe('progress');
    if (still.kind !== 'progress') return;
    expect(still.next).toEqual({ kind: 'wait', atMs: T0 + 1000 + TIMING.pollIntervalMs });
    expect(stateOf(still).graceDeadlineAtMs).toBe(deadline);
    expect(signals).toEqual([]);

    now = deadline - 1;
    observations.push(alive());
    const capped = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(still),
    });
    expect(capped.kind).toBe('progress');
    if (capped.kind !== 'progress') return;
    expect(capped.next).toEqual({ kind: 'wait', atMs: deadline });

    now = deadline;
    observations.push(alive());
    const kill = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(capped),
    });
    expect(kill.kind).toBe('progress');
    if (kill.kind !== 'progress') return;
    expect(kill.next).toEqual({ kind: 'advance' });
    expect(signals).toEqual([]);
    expect(stateOf(kill)).toMatchObject({
      phase: 'prepared_kill',
      graceDeadlineAtMs: deadline,
      killAttempts: 1,
      sends: [
        { signal: 'TERM', attempt: 1, result: 'sent' },
        { signal: 'KILL', attempt: 1, result: 'prepared' },
      ],
    });
  });

  it('sends exactly one KILL, commits the confirm deadline and completes still_alive', async () => {
    const prepared = await preparedKill();
    signals = [];
    now = T0 + TIMING.graceMs;
    observations.push(alive());
    const sent = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(prepared),
    });
    expect(signals).toEqual([{ pid: 4242, signal: 'KILL' }]);
    expect(sent.kind).toBe('progress');
    if (sent.kind !== 'progress') return;
    const confirmDeadline = now + TIMING.confirmMs;
    expect(sent.next).toEqual({ kind: 'wait', atMs: now + TIMING.pollIntervalMs });

    now = confirmDeadline - 1;
    observations.push(alive());
    const still = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(sent),
    });
    expect(still.kind).toBe('progress');
    if (still.kind !== 'progress') return;
    expect(still.next).toEqual({ kind: 'wait', atMs: confirmDeadline });
    expect(signals).toHaveLength(1);

    now = confirmDeadline;
    observations.push(alive());
    const done = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(still),
    });
    expect(done.kind).toBe('complete');
    if (done.kind !== 'complete') return;
    expect(done.outcome).toBe('still_alive');
    expect(signals).toHaveLength(1);
  });

  it('completes gone on identity loss before any signal', async () => {
    observations.push(gone('identity_changed'));
    const step = await advanceTermination({
      kind: 'continue', checkpoint: initialCheckpoint(),
    });
    expect(step.kind).toBe('complete');
    if (step.kind !== 'complete') return;
    expect(step.outcome).toBe('gone');
    expect(signals).toEqual([]);
    expect(stateOf(step).sends).toEqual([]);
  });

  it('records a pre-send gone fact as not_sent and never signals', async () => {
    const prepared = await preparedTerm();
    signals = [];
    observations.push(gone('absent'));
    const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
    expect(step.kind).toBe('complete');
    expect(signals).toEqual([]);
    expect(stateOf(step).sends).toEqual([{ signal: 'TERM', attempt: 1, result: 'not_sent' }]);
  });

  it('blocks on an unknown observation without escalating or signalling', async () => {
    const prepared = await preparedTerm();
    signals = [];
    observations.push(unknown('permission_denied'));
    const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
    expect(step.kind).toBe('blocked');
    if (step.kind !== 'blocked') return;
    expect(step.reason).toBe('permission_denied');
    expect(step.checkpoint).not.toBeNull();
    expect(signals).toEqual([]);
    expect(stateOf(step).sends).toEqual([{ signal: 'TERM', attempt: 1, result: 'not_sent' }]);

    const waiting = await waitTerm();
    signals = [];
    now = T0 + TIMING.graceMs;
    observations.push(unknown('timed_out'));
    const blockedWait = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(waiting),
    });
    expect(blockedWait.kind).toBe('blocked');
    expect(signals).toEqual([]);
    expect(stateOf(blockedWait).phase).toBe('wait_term');
  });

  it('keeps the ESRCH send return together with the gone fact', async () => {
    const prepared = await preparedTerm();
    signals = [];
    observations.push(alive());
    killBehavior = () => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    };
    const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
    expect(step.kind).toBe('complete');
    if (step.kind !== 'complete') return;
    expect(step.outcome).toBe('gone');
    expect(signals).toHaveLength(1);
    expect(stateOf(step).sends).toEqual([{ signal: 'TERM', attempt: 1, result: 'esrch' }]);
    expect(JSON.stringify(step.evidence)).toContain('ESRCH');
  });

  it('blocks before signalling when the grace deadline is unrepresentable', async () => {
    const begin = beginTermination(reference(), timingWith({
      graceMs: UNREPRESENTABLE_GRACE_MS,
    }));
    expect(begin.kind).toBe('progress');
    if (begin.kind !== 'progress') return;
    observations.push(alive());
    const prepared = await advanceTermination({
      kind: 'continue', checkpoint: begin.checkpoint,
    });
    expect(prepared.kind).toBe('progress');
    if (prepared.kind !== 'progress') return;
    observeMock().mockClear();
    signals = [];
    const step = await advanceTermination({
      kind: 'continue', checkpoint: prepared.checkpoint,
    });
    expect(step.kind).toBe('blocked');
    if (step.kind !== 'blocked') return;
    expect(step.reason).toBe('incomplete_data');
    expect(stateOf(step).sends).toEqual([{ signal: 'TERM', attempt: 1, result: 'not_sent' }]);
    expect(decodeTerminationCheckpoint(checkpointOf(step)).kind).toBe('decoded');
    expect(JSON.stringify(step.evidence)).toContain('deadline_unrepresentable');
    expect(observeMock()).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
  });

  it('blocks before signalling when the KILL confirm deadline is unrepresentable', async () => {
    const begin = beginTermination(reference(), timingWith({
      confirmMs: UNREPRESENTABLE_CONFIRM_MS,
    }));
    expect(begin.kind).toBe('progress');
    if (begin.kind !== 'progress') return;
    observations.push(alive());
    const prepared = await advanceTermination({
      kind: 'continue', checkpoint: begin.checkpoint,
    });
    expect(prepared.kind).toBe('progress');
    if (prepared.kind !== 'progress') return;
    observations.push(alive());
    const waiting = await advanceTermination({
      kind: 'continue', checkpoint: prepared.checkpoint,
    });
    expect(waiting.kind).toBe('progress');
    if (waiting.kind !== 'progress') return;
    now = T0 + TIMING.graceMs;
    observations.push(alive());
    const killPrepared = await advanceTermination({
      kind: 'continue', checkpoint: waiting.checkpoint,
    });
    expect(killPrepared.kind).toBe('progress');
    if (killPrepared.kind !== 'progress') return;
    observeMock().mockClear();
    signals = [];
    const step = await advanceTermination({
      kind: 'continue', checkpoint: killPrepared.checkpoint,
    });
    expect(step.kind).toBe('blocked');
    if (step.kind !== 'blocked') return;
    const state = stateOf(step);
    expect(state.sends.at(-1)).toEqual({ signal: 'KILL', attempt: 1, result: 'not_sent' });
    expect(decodeTerminationCheckpoint(checkpointOf(step)).kind).toBe('decoded');
    expect(JSON.stringify(step.evidence)).toContain('deadline_unrepresentable');
    expect(observeMock()).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
  });

  it('blocks an invalid entry clock sample without observation or signal', async () => {
    const prepared = await preparedTerm();
    observeMock().mockClear();
    signals = [];
    vi.mocked(Date.now).mockReturnValue(Number.NaN);
    const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
    expect(step.kind).toBe('blocked');
    if (step.kind !== 'blocked') return;
    expect(decodeTerminationCheckpoint(checkpointOf(step)).kind).toBe('decoded');
    expect(JSON.stringify(step.evidence)).toContain('invalid_clock_sample');
    expect(observeMock()).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
  });

  it('falls back to the pre-send clock when the post-send sample is invalid', async () => {
    const prepared = await preparedTerm();
    signals = [];
    observations.push(alive());
    const samples = [T0, T0, T0, Number.NaN];
    vi.mocked(Date.now).mockImplementation(() => samples.shift() ?? Number.NaN);
    const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
    expect(signals).toEqual([{ pid: 4242, signal: 'TERM' }]);
    expect(step.kind).toBe('progress');
    if (step.kind !== 'progress') return;
    expect(stateOf(step).graceDeadlineAtMs).toBe(T0 + TIMING.graceMs);
    expect(step.next).toEqual({ kind: 'wait', atMs: T0 + TIMING.pollIntervalMs });
    expect(JSON.stringify(step.evidence)).toContain('fallback');
  });

  it('blocks sequence exhaustion with the original decodable checkpoint', async () => {
    const candidate = JSON.parse(initialCheckpoint()) as Record<string, unknown>;
    candidate.sequence = Number.MAX_SAFE_INTEGER;
    const exhausted = JSON.stringify(candidate) as TerminationCheckpoint;
    observeMock().mockClear();
    signals = [];
    const step = await advanceTermination({ kind: 'continue', checkpoint: exhausted });
    expect(step.kind).toBe('blocked');
    if (step.kind !== 'blocked') return;
    const decoded = decodeTerminationCheckpoint(checkpointOf(step));
    expect(decoded.kind).toBe('decoded');
    if (decoded.kind === 'decoded') {
      expect(decoded.state.sequence).toBe(Number.MAX_SAFE_INTEGER);
    }
    expect(JSON.stringify(step.evidence)).toContain('sequence_exhausted');
    expect(observeMock()).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
  });

  it('emits only checkpoints that decode again across the full path', async () => {
    const steps: TerminationStep[] = [];
    let step = beginTermination(reference(), TIMING);
    steps.push(step);
    observations.push(alive());
    step = await advanceTermination({ kind: 'continue', checkpoint: checkpointOf(step) });
    steps.push(step);
    observations.push(alive());
    step = await advanceTermination({ kind: 'continue', checkpoint: checkpointOf(step) });
    steps.push(step);
    now = T0 + TIMING.graceMs;
    observations.push(alive());
    step = await advanceTermination({ kind: 'continue', checkpoint: checkpointOf(step) });
    steps.push(step);
    observations.push(alive());
    step = await advanceTermination({ kind: 'continue', checkpoint: checkpointOf(step) });
    steps.push(step);
    now = T0 + TIMING.graceMs + TIMING.confirmMs;
    observations.push(alive());
    step = await advanceTermination({ kind: 'continue', checkpoint: checkpointOf(step) });
    steps.push(step);
    for (const item of steps) {
      expect(decodeTerminationCheckpoint(checkpointOf(item)).kind).toBe('decoded');
    }
    expect(step.kind).toBe('complete');
  });

  it('delivers a thrown observation as typed unknown evidence without signalling', async () => {
    const prepared = await preparedTerm();
    signals = [];
    observeMock().mockImplementationOnce(() => {
      throw new Error('observer exploded');
    });
    const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
    expect(step.kind).toBe('blocked');
    if (step.kind !== 'blocked') return;
    expect(step.reason).toBe('query_failed');
    expect(step.checkpoint).not.toBeNull();
    expect(signals).toEqual([]);
    expect(JSON.stringify(step.evidence)).toContain('observer exploded');
  });

  it('blocks on a non-ESRCH send failure with the original error evidence', async () => {
    const prepared = await preparedTerm();
    signals = [];
    observations.push(alive());
    killBehavior = () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    };
    const step = await advanceTermination({ kind: 'continue', checkpoint: prepared });
    expect(step.kind).toBe('blocked');
    if (step.kind !== 'blocked') return;
    expect(step.reason).toBe('permission_denied');
    expect(step.checkpoint).not.toBeNull();
    expect(signals).toHaveLength(1);
    expect(stateOf(step).sends).toEqual([{ signal: 'TERM', attempt: 1, result: 'failed' }]);
    expect(JSON.stringify(step.evidence)).toContain('EPERM');
  });
});

describe('stepwise termination recover', () => {
  it('marks an unreturned prepared attempt unknown and re-prepares without sending', async () => {
    const prepared = await preparedTerm();
    signals = [];
    now = T0 + 1000;
    observations.push(alive());
    const step = await advanceTermination({ kind: 'recover', stored: prepared });
    expect(step.kind).toBe('progress');
    if (step.kind !== 'progress') return;
    expect(step.next).toEqual({ kind: 'advance' });
    expect(signals).toEqual([]);
    expect(stateOf(step)).toMatchObject({
      phase: 'prepared_term',
      termAttempts: 2,
      sends: [
        { signal: 'TERM', attempt: 1, result: 'unknown' },
        { signal: 'TERM', attempt: 2, result: 'prepared' },
      ],
    });
    expect(JSON.stringify(step.evidence)).toContain('prepared_unknown');
  });

  it('keeps unknown send history when the recovered reference is gone', async () => {
    const prepared = await preparedTerm();
    signals = [];
    observations.push(gone('absent'));
    const step = await advanceTermination({ kind: 'recover', stored: prepared });
    expect(step.kind).toBe('complete');
    if (step.kind !== 'complete') return;
    expect(step.outcome).toBe('gone');
    expect(signals).toEqual([]);
    expect(stateOf(step).sends).toEqual([{ signal: 'TERM', attempt: 1, result: 'unknown' }]);
  });

  it('does not reset committed grace or confirm deadlines', async () => {
    const waiting = await waitTerm();
    const graceDeadline = T0 + TIMING.graceMs;
    signals = [];

    now = graceDeadline - 1000;
    observations.push(alive());
    const before = await advanceTermination({
      kind: 'recover', stored: checkpointOf(waiting),
    });
    expect(before.kind).toBe('progress');
    if (before.kind !== 'progress') return;
    expect(before.next).toEqual({
      kind: 'wait',
      atMs: now + TIMING.pollIntervalMs,
    });
    expect(stateOf(before).graceDeadlineAtMs).toBe(graceDeadline);

    now = graceDeadline;
    observations.push(alive());
    const after = await advanceTermination({ kind: 'recover', stored: checkpointOf(before) });
    expect(after.kind).toBe('progress');
    if (after.kind !== 'progress') return;
    expect(after.next).toEqual({ kind: 'advance' });
    expect(stateOf(after)).toMatchObject({
      phase: 'prepared_kill',
      graceDeadlineAtMs: graceDeadline,
    });
    expect(signals).toEqual([]);
  });

  it('re-checks an expired confirm window without replaying the KILL result', async () => {
    const waiting = await waitKill();
    const confirmDeadline = T0 + TIMING.graceMs + TIMING.confirmMs;
    signals = [];

    now = confirmDeadline - 1;
    observations.push(alive());
    const before = await advanceTermination({
      kind: 'recover', stored: checkpointOf(waiting),
    });
    expect(before.kind).toBe('progress');
    if (before.kind !== 'progress') return;
    expect(before.next).toEqual({ kind: 'wait', atMs: confirmDeadline });

    now = confirmDeadline;
    observations.push(alive());
    const after = await advanceTermination({ kind: 'recover', stored: checkpointOf(before) });
    expect(after.kind).toBe('complete');
    if (after.kind !== 'complete') return;
    expect(after.outcome).toBe('still_alive');
    expect(signals).toEqual([]);
  });

  it('returns complete idempotently without observation or signals', async () => {
    observations.push(gone('absent'));
    const completed = await advanceTermination({
      kind: 'continue', checkpoint: initialCheckpoint(),
    });
    expect(completed.kind).toBe('complete');
    const checkpoint = checkpointOf(completed);
    observeMock().mockClear();
    signals = [];

    const continued = await advanceTermination({ kind: 'continue', checkpoint });
    const recovered = await advanceTermination({ kind: 'recover', stored: checkpoint });
    for (const step of [continued, recovered]) {
      expect(step.kind).toBe('complete');
      if (step.kind !== 'complete') continue;
      expect(step.outcome).toBe('gone');
      expect(checkpointOf(step)).toBe(checkpoint);
    }
    expect(observeMock()).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
  });

  it('rejects contradictory phase/signal checkpoints without OS access', async () => {
    const candidate = JSON.parse(initialCheckpoint()) as Record<string, unknown>;
    candidate.phase = 'prepared_term';
    candidate.termAttempts = 1;
    candidate.killAttempts = 1;
    candidate.sends = [
      { signal: 'TERM', attempt: 1, result: 'unknown' },
      { signal: 'KILL', attempt: 1, result: 'prepared' },
    ];
    observeMock().mockClear();
    signals = [];
    const step = await advanceTermination({
      kind: 'recover', stored: JSON.stringify(candidate),
    });
    expect(step).toMatchObject({
      kind: 'blocked', checkpoint: null, reason: 'invalid_checkpoint',
    });
    expect(observeMock()).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
    expect(JSON.stringify(step.evidence)).toContain('prepared_term');
    expect(JSON.stringify(step.evidence)).toContain('KILL');
  });

  it('blocks invalid and future checkpoints without OS access', async () => {
    observeMock().mockClear();
    signals = [];
    const malformed = await advanceTermination({ kind: 'recover', stored: '{broken' });
    expect(malformed).toMatchObject({
      kind: 'blocked', checkpoint: null, reason: 'invalid_checkpoint',
    });
    const future = await advanceTermination({
      kind: 'recover', stored: JSON.stringify({ version: 2 }),
    });
    expect(future).toMatchObject({
      kind: 'blocked', checkpoint: null, reason: 'invalid_checkpoint',
    });
    const badContinue = await advanceTermination({
      kind: 'continue', checkpoint: '{broken' as TerminationCheckpoint,
    });
    expect(badContinue).toMatchObject({
      kind: 'blocked', checkpoint: null, reason: 'invalid_checkpoint',
    });
    expect(observeMock()).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
    expect(JSON.stringify(malformed.evidence)).toContain('{broken');
  });

  it('does not send while the owner pauses between persisted steps', async () => {
    vi.useFakeTimers();
    try {
      const prepared = await preparedTerm();
      expect(prepared.length).toBeGreaterThan(0);
      expect(signals).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(TIMING.graceMs + TIMING.confirmMs);
      expect(signals).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns one poll wait per call under a frozen clock without an internal loop', async () => {
    const waiting = await waitTerm();
    now = T0 + 1000;
    observations.push(alive(), alive());
    observeMock().mockClear();
    signals = [];
    const first = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(waiting),
    });
    expect(first.kind).toBe('progress');
    if (first.kind !== 'progress') return;
    const wake = T0 + 1000 + TIMING.pollIntervalMs;
    expect(first.next).toEqual({ kind: 'wait', atMs: wake });
    const second = await advanceTermination({
      kind: 'continue', checkpoint: checkpointOf(first),
    });
    expect(second.kind).toBe('progress');
    if (second.kind !== 'progress') return;
    expect(second.next).toEqual({ kind: 'wait', atMs: wake });
    expect(stateOf(second).graceDeadlineAtMs).toBe(T0 + TIMING.graceMs);
    expect(observeMock()).toHaveBeenCalledTimes(2);
    expect(signals).toEqual([]);
  });
});
