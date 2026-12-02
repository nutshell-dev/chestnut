/**
 * Phase 2296 Step G: one migrated-exec completion adapter for live and recovery.
 */
import { describe, it, expect } from 'vitest';
import {
  decodeMigratedExecResult,
  encodeMigratedExecResult,
  toMigratedTaskCompletion,
  type MigratedExecResultRecord,
} from '../../../src/core/async-task-system/migrated-exec-result.js';
import { validateTaskCompletionResult } from '../../../src/core/async-task-system/processed-result-store.js';

function record(overrides: Partial<MigratedExecResultRecord> = {}): MigratedExecResultRecord {
  return {
    version: 1,
    taskId: '550e8401-e29b-41d4-a716-446655440501',
    completedAt: '2026-12-02T00:00:00.000Z',
    classification: 'success',
    exitCode: 0,
    stderr: '',
    ...overrides,
  };
}

function terminal(outcome: ReturnType<typeof toMigratedTaskCompletion>) {
  if (outcome.kind !== 'terminal') throw new Error(`expected terminal, got ${outcome.kind}: ${outcome.reason}`);
  expect(validateTaskCompletionResult(outcome.completion.result).ok).toBe(true);
  return outcome.completion;
}

describe('Phase 2296 Step G: migrated exec completion adapter', () => {
  it('maps exit 0 to done with the original output and command metadata', () => {
    const completion = terminal(toMigratedTaskCompletion(record(), 'hello\n', 'completed'));
    expect(completion.terminal).toBe('done');
    expect(completion.disposition).toBe('returned');
    expect(completion.result.content).toBe('hello\n');
    expect(completion.result.isError).toBe(false);
    expect(completion.result.metadata).toMatchObject({
      classification: 'success',
      exitCode: 0,
      stderr: '',
    });
  });

  it('maps exit 7 to done+is_error (command result, not task failure)', () => {
    const completion = terminal(toMigratedTaskCompletion(
      record({ classification: 'nonzero_exit', exitCode: 7, stderr: 'boom' }),
      'Command exited with code 7.\nboom',
      'completed',
    ));
    expect(completion.terminal).toBe('done');
    expect(completion.disposition).toBe('returned');
    expect(completion.result.isError).toBe(true);
    expect(completion.result.content).toContain('code 7');
    expect(completion.result.error).toBe('Command exited with a non-zero status');
    expect(completion.result.metadata).toMatchObject({ exitCode: 7, stderr: 'boom', classification: 'nonzero_exit' });
  });

  it('maps a confirmed hard timeout with complete output to done+is_error timeout evidence', () => {
    const completion = terminal(toMigratedTaskCompletion(
      record({
        classification: 'timeout',
        exitCode: null,
        termination: { status: 'gone', trigger: 'timeout', termSent: true, killSent: true },
        evidence: { version: 1, atMs: 1, facts: [{ source: 'observe', kind: 'gone' }] },
      }),
      'partial output\n[timed out]',
      'completed',
    ));
    expect(completion.terminal).toBe('done');
    expect(completion.result.isError).toBe(true);
    expect(completion.result.content).toContain('timed out');
    expect(completion.result.metadata).toMatchObject({
      classification: 'timeout',
      exitCode: null,
      termination: { status: 'gone', trigger: 'timeout' },
      evidence: { version: 1 },
    });
  });

  it('maps an ATS-cancelled task to failed/cancelled while keeping command facts', () => {
    const completion = terminal(toMigratedTaskCompletion(
      record({ classification: 'abort', exitCode: null, signal: 'SIGTERM' }),
      'partial',
      'cancelled',
    ));
    expect(completion.terminal).toBe('failed');
    expect(completion.disposition).toBe('cancelled');
    expect(completion.result.isError).toBe(true);
    expect(completion.result.error).toBe('Task cancelled');
    expect(completion.result.metadata).toMatchObject({ classification: 'abort', signal: 'SIGTERM' });
  });

  it('never fabricates a terminal when termination is unknown or indeterminate', () => {
    expect(toMigratedTaskCompletion(record(), 'x', 'termination_unknown')).toEqual({
      kind: 'non_terminal',
      reason: 'execution termination is unknown',
    });
    expect(toMigratedTaskCompletion(
      record({ termination: { status: 'indeterminate', trigger: 'timeout', termSent: true, killSent: false, reason: 'group alive' } }),
      'x',
      'completed',
    )).toEqual({ kind: 'non_terminal', reason: 'group alive' });
  });

  it('preserves null exitCode, stderr, signal, termination and evidence JSON values', () => {
    const completion = terminal(toMigratedTaskCompletion(
      record({
        classification: 'error',
        exitCode: null,
        stderr: 'err',
        signal: 'SIGKILL',
        termination: {
          status: 'gone',
          trigger: 'caller_requested',
          termSent: true,
          killSent: true,
          reason: 'cancelled',
          completedAt: '2026-12-02T00:00:01.000Z',
          checkedAt: '2026-12-02T00:00:02.000Z',
        },
        evidence: { version: 1, atMs: 2, facts: [{ source: 'observe', kind: 'gone', extra: { nested: [1, null] } }] },
      }),
      '',
      'completed',
    ));
    expect(completion.result.content).toBe('');
    expect(completion.result.metadata).toMatchObject({
      exitCode: null,
      stderr: 'err',
      signal: 'SIGKILL',
      termination: { reason: 'cancelled', completedAt: '2026-12-02T00:00:01.000Z' },
      evidence: { atMs: 2, facts: [{ extra: { nested: [1, null] } }] },
    });
  });

  it('live and recovery share identical output for the same decoded record', () => {
    const live = record({ classification: 'nonzero_exit', exitCode: 3, stderr: 'x' });
    const recovered = decodeMigratedExecResult(encodeMigratedExecResult(live), live.taskId);
    if (recovered.kind !== 'v1') throw new Error('expected v1');
    expect(toMigratedTaskCompletion(recovered.record, 'out', 'completed'))
      .toEqual(toMigratedTaskCompletion(live, 'out', 'completed'));
  });
});
