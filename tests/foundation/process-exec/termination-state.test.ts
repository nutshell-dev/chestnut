import * as os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginTermination } from '../../../src/foundation/process-exec/index.js';
import type { ProcessRef } from '../../../src/foundation/process-exec/index.js';
import * as processObservation from '../../../src/foundation/process-exec/process-observation.js';
import { DEFAULT_TERMINATION_GRACE_MS, DEFAULT_TERMINATION_POLL_MS } from '../../../src/foundation/process-exec/process-target.js';
import {
  checkedTimeAdd,
  completeWith,
  createInitialState,
  decideAfterObservation,
  decodeTerminationCheckpoint,
  encodeTerminationCheckpoint,
  enterWait,
  isTerminationTime,
  nextWaitAt,
  prepareKill,
  prepareTerm,
  resolvePending,
  type TerminationState,
  type TerminationTiming,
} from '../../../src/foundation/process-exec/termination-state.js';

// Owner-supplied budgets for the checkpoint fixtures; mirrors the documented example.
const STATE_CONFIRM_MS = 500;
// Deliberately fractional to prove timing validation rejects non-integral budgets.
const FRACTIONAL_CONFIRM_MS = 1.5;
const TIMING: TerminationTiming = {
  graceMs: DEFAULT_TERMINATION_GRACE_MS,
  confirmMs: STATE_CONFIRM_MS,
  pollIntervalMs: DEFAULT_TERMINATION_POLL_MS,
};
const START = 'Tue Nov 10 13:27:59 2026';

function reference(overrides: Record<string, unknown> = {}): ProcessRef {
  return JSON.stringify({
    version: 1,
    pid: 4242,
    startTime: START,
    source: { platform: 'darwin', hostname: os.hostname(), tzEnv: null, timeZone: 'UTC' },
    basis: 'posix-lstart-second',
    capturedAtMs: 1_794_883_200_000,
    ...overrides,
  }) as ProcessRef;
}

function initial(): TerminationState {
  return createInitialState(reference(), TIMING);
}

function waitTerm(nowMs = 1_000_000): TerminationState {
  return enterWait(resolvePending(prepareTerm(initial()), 'sent'), nowMs);
}

function waitKill(nowMs = 2_000_000): TerminationState {
  return enterWait(resolvePending(prepareKill(waitTerm()), 'sent'), nowMs);
}

function encoded(state: TerminationState): Record<string, unknown> {
  return JSON.parse(encodeTerminationCheckpoint(state)) as Record<string, unknown>;
}

function decodeMutation(
  base: TerminationState,
  mutate: (candidate: Record<string, unknown>) => void,
): ReturnType<typeof decodeTerminationCheckpoint> {
  const candidate = encoded(base);
  mutate(candidate);
  return decodeTerminationCheckpoint(JSON.stringify(candidate));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('termination checkpoint schema', () => {
  it('round-trips every phase without consulting the OS', () => {
    const observeSpy = vi.spyOn(processObservation, 'observeProcess');
    const killSpy = vi.spyOn(process, 'kill');
    const states = [
      initial(),
      prepareTerm(initial()),
      waitTerm(),
      prepareKill(waitTerm()),
      waitKill(),
      completeWith(waitTerm(), 'gone'),
      completeWith(waitKill(), 'still_alive'),
    ];
    for (const state of states) {
      const decoded = decodeTerminationCheckpoint(encodeTerminationCheckpoint(state));
      expect(decoded.kind).toBe('decoded');
      if (decoded.kind !== 'decoded') continue;
      expect(decoded.state).toEqual(state);
    }
    expect(observeSpy).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('keeps committed deadlines, attempts and unknown intervals', () => {
    const waiting = waitTerm();
    const decoded = decodeTerminationCheckpoint(encodeTerminationCheckpoint(waiting));
    expect(decoded.kind).toBe('decoded');
    if (decoded.kind !== 'decoded') return;
    expect(decoded.state.graceDeadlineAtMs).toBe(1_000_000 + TIMING.graceMs);
    expect(decoded.state.termAttempts).toBe(1);
    expect(decoded.state.sends).toEqual([{ signal: 'TERM', attempt: 1, result: 'sent' }]);

    const recovered = resolvePending(prepareTerm(initial()), 'unknown');
    const reread = decodeTerminationCheckpoint(encodeTerminationCheckpoint(recovered));
    expect(reread.kind).toBe('decoded');
    if (reread.kind !== 'decoded') return;
    expect(reread.state.sends).toEqual([{ signal: 'TERM', attempt: 1, result: 'unknown' }]);
    expect(reread.state.phase).toBe('prepared_term');
  });

  it('keeps allowed failed/unknown/not_sent retry histories decodable', () => {
    const histories = [
      prepareTerm(resolvePending(prepareTerm(initial()), 'failed')),
      prepareTerm(resolvePending(prepareTerm(initial()), 'unknown')),
      prepareTerm(resolvePending(prepareTerm(initial()), 'not_sent')),
    ];
    for (const state of histories) {
      expect(decodeTerminationCheckpoint(encodeTerminationCheckpoint(state)).kind).toBe('decoded');
    }
  });

  it('preserves the original input on decode failure', () => {
    const raw = '{broken json';
    const decoded = decodeTerminationCheckpoint(raw);
    expect(decoded).toMatchObject({ kind: 'invalid', detail: 'malformed_json', raw });
  });

  const invalidMutations: Array<[string, TerminationState, (candidate: Record<string, unknown>) => void]> = [
    ['future version', initial(), candidate => { candidate.version = 2; }],
    ['missing field', initial(), candidate => { delete candidate.ref; }],
    ['extra field', initial(), candidate => { candidate.ownerJournal = 'x'; }],
    ['legacy pid-only reference', initial(), candidate => {
      candidate.ref = JSON.stringify({ version: 0, pid: 4242 });
    }],
    ['damaged reference', initial(), candidate => { candidate.ref = '{broken'; }],
    ['invalid timing', initial(), candidate => {
      candidate.timing = {
        graceMs: DEFAULT_TERMINATION_GRACE_MS, confirmMs: STATE_CONFIRM_MS, pollIntervalMs: 0,
      };
    }],
    ['invalid phase', initial(), candidate => { candidate.phase = 'observing'; }],
    ['outcome phase mismatch', initial(), candidate => { candidate.outcome = 'gone'; }],
    ['initial with history', initial(), candidate => {
      candidate.sends = [{ signal: 'TERM', attempt: 1, result: 'prepared' }];
      candidate.termAttempts = 1;
    }],
    ['prepared term with a deadline', prepareTerm(initial()), candidate => {
      candidate.graceDeadlineAtMs = 1_000_000;
    }],
    ['wait term without a sent fact', waitTerm(), candidate => {
      (candidate.sends as Array<Record<string, unknown>>)[0]!.result = 'not_sent';
    }],
    ['wait kill without confirm deadline', waitKill(), candidate => {
      candidate.confirmDeadlineAtMs = null;
    }],
    ['attempt numbering gap', waitTerm(), candidate => {
      candidate.termAttempts = 2;
    }],
    ['prepared fact not last', waitTerm(), candidate => {
      (candidate.sends as Array<Record<string, unknown>>)[0]!.result = 'prepared';
    }],
    ['prepared fact in wait phase', waitKill(), candidate => {
      const sends = candidate.sends as Array<Record<string, unknown>>;
      sends[1]!.result = 'prepared';
    }],
    ['still alive without a KILL send', completeWith(waitKill(), 'still_alive'), candidate => {
      candidate.sends = (candidate.sends as Array<Record<string, unknown>>).filter(
        fact => fact.signal !== 'KILL',
      );
      candidate.killAttempts = 0;
      candidate.confirmDeadlineAtMs = null;
    }],
    ['negative sequence', initial(), candidate => { candidate.sequence = -1; }],
    ['non-array sends', initial(), candidate => { candidate.sends = {}; }],
    ['probe prepared/KILL contradiction', prepareTerm(initial()), candidate => {
      candidate.sends = [
        { signal: 'TERM', attempt: 1, result: 'unknown' },
        { signal: 'KILL', attempt: 1, result: 'prepared' },
      ];
      candidate.termAttempts = 1;
      candidate.killAttempts = 1;
    }],
    ['TERM fact after KILL history', waitKill(), candidate => {
      (candidate.sends as Array<Record<string, unknown>>).push(
        { signal: 'TERM', attempt: 2, result: 'sent' },
      );
      candidate.termAttempts = 2;
    }],
    ['grace deadline without a sent TERM', initial(), candidate => {
      candidate.graceDeadlineAtMs = 1_000_000;
    }],
    ['sent TERM without a grace deadline', waitTerm(), candidate => {
      candidate.graceDeadlineAtMs = null;
    }],
    ['sent KILL without a confirm deadline', waitKill(), candidate => {
      candidate.confirmDeadlineAtMs = null;
    }],
    ['second fact after a sent TERM', completeWith(waitTerm(), 'gone'), candidate => {
      (candidate.sends as Array<Record<string, unknown>>).push(
        { signal: 'TERM', attempt: 2, result: 'not_sent' },
      );
      candidate.termAttempts = 2;
    }],
  ];

  it.each(invalidMutations)('rejects %s', (_label, base, mutate) => {
    expect(decodeMutation(base, mutate).kind).toBe('invalid');
  });

  it('rejects non-object and legacy payloads', () => {
    for (const raw of [null, [], 'null', '[]', '{}', 'not json']) {
      expect(decodeTerminationCheckpoint(raw).kind).toBe('invalid');
    }
  });
});

describe('termination time and counter boundaries', () => {
  it('only produces representable absolute times', () => {
    const max = 8_640_000_000_000_000;
    expect(checkedTimeAdd(max - 10, 9)).toBe(max - 1);
    expect(checkedTimeAdd(max - 10, 10)).toBe(max);
    expect(checkedTimeAdd(max - 10, 11)).toBeUndefined();
    expect(checkedTimeAdd(1_000_000, max)).toBeUndefined();
    expect(checkedTimeAdd(Number.NaN, 1)).toBeUndefined();
    expect(checkedTimeAdd(-1, 1)).toBeUndefined();
    expect(checkedTimeAdd(1.5, 1)).toBeUndefined();
    expect(checkedTimeAdd(1_000_000, -1)).toBeUndefined();
    expect(isTerminationTime(max)).toBe(true);
    expect(isTerminationTime(max + 1)).toBe(false);
  });

  it('caps the next poll wake at the committed deadline', () => {
    expect(nextWaitAt(1000, 2000, 100)).toBe(1100);
    expect(nextWaitAt(1999, 2000, 100)).toBe(2000);
    expect(nextWaitAt(1000, 2000, 5000)).toBe(2000);
    const max = 8_640_000_000_000_000;
    expect(nextWaitAt(max - 10, max, 100)).toBe(max);
  });

  it('blocks before overflowing TERM or KILL attempts', () => {
    const exhaustedTerms: TerminationState = {
      ...initial(),
      termAttempts: Number.MAX_SAFE_INTEGER,
    };
    expect(decideAfterObservation(exhaustedTerms, 'alive', undefined, 0)).toMatchObject({
      kind: 'blocked', reason: 'incomplete_data', detail: 'attempt_exhausted',
    });
    const waiting = waitTerm();
    const exhaustedKills: TerminationState = {
      ...waiting,
      killAttempts: Number.MAX_SAFE_INTEGER,
    };
    expect(decideAfterObservation(
      exhaustedKills,
      'alive',
      undefined,
      waiting.graceDeadlineAtMs as number,
    )).toMatchObject({
      kind: 'blocked', reason: 'incomplete_data', detail: 'attempt_exhausted',
    });
  });
});

describe('beginTermination', () => {
  it('emits only the initial checkpoint and never observes or signals', () => {
    const killSpy = vi.spyOn(process, 'kill');
    const observeSpy = vi.spyOn(processObservation, 'observeProcess');
    const step = beginTermination(reference(), TIMING);
    expect(step.kind).toBe('progress');
    if (step.kind !== 'progress') return;
    expect(step.next).toEqual({ kind: 'advance' });
    expect(step.evidence.version).toBe(1);
    const decoded = decodeTerminationCheckpoint(step.checkpoint);
    expect(decoded.kind).toBe('decoded');
    if (decoded.kind !== 'decoded') return;
    expect(decoded.state.phase).toBe('initial');
    expect(decoded.state.ref).toBe(reference());
    expect(killSpy).not.toHaveBeenCalled();
    expect(observeSpy).not.toHaveBeenCalled();
  });

  it('rejects unsafe timing without a continuable checkpoint', () => {
    const timings: unknown[] = [
      undefined,
      null,
      {},
      { graceMs: -1, confirmMs: 1, pollIntervalMs: 1 },
      { graceMs: 1, confirmMs: FRACTIONAL_CONFIRM_MS, pollIntervalMs: 1 },
      { graceMs: 1, confirmMs: 1, pollIntervalMs: 0 },
      { graceMs: 1, confirmMs: 1 },
      { graceMs: 1, confirmMs: 1, pollIntervalMs: 1, ownerJournal: 'x' },
    ];
    for (const timing of timings) {
      const step = beginTermination(reference(), timing as TerminationTiming);
      expect(step.kind).toBe('blocked');
      if (step.kind !== 'blocked') continue;
      expect(step.checkpoint).toBeNull();
      expect(step.reason).toBe('incomplete_data');
    }
  });

  it('never grants send state to a legacy PID-only reference', () => {
    const legacy = JSON.stringify({ version: 0, pid: 4242 }) as ProcessRef;
    const step = beginTermination(legacy, TIMING);
    expect(step.kind).toBe('blocked');
    if (step.kind !== 'blocked') return;
    expect(step.checkpoint).toBeNull();
    expect(step.reason).toBe('identity_unverifiable');
  });

  it('classifies future references as unsupported and damaged input as unverifiable', () => {
    const future = beginTermination(
      JSON.stringify({ version: 2, pid: 4242 }) as ProcessRef,
      TIMING,
    );
    expect(future).toMatchObject({ kind: 'blocked', reason: 'unsupported', checkpoint: null });
    const damaged = beginTermination('{broken' as ProcessRef, TIMING);
    expect(damaged).toMatchObject({
      kind: 'blocked', reason: 'identity_unverifiable', checkpoint: null,
    });
  });
});
