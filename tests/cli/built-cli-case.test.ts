import { describe, expect, it } from 'vitest';
import type { ChildProcessResult } from '../utils/child-process.js';
import type { RetentionReason, RetentionScope } from '../utils/resource-retention.js';
import {
  withBuiltCliCase,
  type CaseResources,
  type Context,
  type Execute,
} from './fixtures/built-cli-case.js';

function childResult(overrides: Partial<ChildProcessResult> = {}): ChildProcessResult {
  const status = overrides.status === undefined ? 0 : overrides.status;
  const signal = overrides.signal === undefined ? null : overrides.signal;
  const { directChild, ...rest } = overrides;
  return {
    command: process.execPath,
    args: [],
    pid: 123,
    status,
    signal,
    stdout: '',
    stderr: '',
    errors: [],
    stdio: 'closed',
    outputTruncated: false,
    outputTruncatedAt: null,
    ...rest,
    directChild: directChild ?? { state: 'exited', status, signal },
  };
}

function fakeContext(signal = new AbortController().signal) {
  let hook: (() => unknown) | undefined;
  const context = {
    signal,
    onTestFinished: (callback: () => unknown) => { hook = callback; },
  } as Context;
  return {
    context,
    finish: async () => { await hook?.(); },
  };
}

type MemoryState = {
  present: boolean;
  tracked: boolean;
  cleans: number;
  reasons: RetentionReason[];
  completes: number;
  cleanError?: unknown;
  retainError?: unknown;
  completeError?: unknown;
};

function memoryResources(overrides: Partial<MemoryState> = {}) {
  const state: MemoryState = {
    present: true,
    tracked: true,
    cleans: 0,
    reasons: [],
    completes: 0,
    ...overrides,
  };
  const retention: RetentionScope = {
    id: 'memory-scope',
    runRoot: '/memory-run',
    protectedPaths: ['/memory-run/case'],
    retain(reason) {
      if (state.retainError) throw state.retainError;
      state.reasons.push(reason);
    },
    complete() {
      state.completes += 1;
      if (state.completeError) throw state.completeError;
    },
  };
  const resources: CaseResources = {
    create: () => ({ dir: '/memory-run/case', retention }),
    clean: async () => {
      state.cleans += 1;
      if (state.cleanError) throw state.cleanError;
      state.present = false;
      state.tracked = false;
    },
    exists: () => state.present,
    tracked: () => state.tracked,
  };
  return { state, resources };
}

const options = { prefix: 'built-cli-case-', workMs: 1_000, commandMs: 1_000 };
const invocation = { args: ['--help'], cwd: '/memory-run/case', env: { PRIVATE: 'hidden' } };

describe('built CLI case process and workspace ownership', () => {
  it('decreases the monotonic deadline and stops before another expired command', async () => {
    const times = [1_000, 1_100, 1_400, 2_000];
    const timeouts: number[] = [];
    const execute: Execute = async (_command, _args, childOptions) => {
      timeouts.push(childOptions.timeoutMs);
      return childResult();
    };
    const { context } = fakeContext();
    const { state, resources } = memoryResources();
    await withBuiltCliCase(context, options, async (_root, run) => {
      await run(invocation);
      await run(invocation);
      await expect(run(invocation)).rejects.toThrow('CLI case exhausted before ["--help"]');
    }, execute, () => times.shift() ?? 2_000, resources);
    expect(timeouts).toEqual([900, 600]);
    expect(state.cleans).toBe(1);
  });

  it('caps each command and never starts for a pre-cancelled context', async () => {
    let starts = 0;
    const execute: Execute = async (_command, _args, childOptions) => {
      starts += 1;
      expect(childOptions.timeoutMs).toBe(75);
      return childResult();
    };
    const { context } = fakeContext();
    const { resources } = memoryResources();
    await withBuiltCliCase(context, { ...options, commandMs: 75 }, async (_root, run) => {
      await run(invocation);
    }, execute, () => 100, resources);

    const controller = new AbortController();
    const reason = new Error('cancel before setup');
    controller.abort(reason);
    const cancelled = fakeContext(controller.signal);
    await expect(withBuiltCliCase(cancelled.context, options, async () => {
      throw new Error('body must not run');
    }, execute, () => 100, resources)).rejects.toBe(reason);
    expect(starts).toBe(1);
  });

  it('returns a normal exit 1 for business assertions', async () => {
    const { context } = fakeContext();
    const { resources } = memoryResources();
    const execute: Execute = async () => childResult({ status: 1, stderr: 'not found' });
    await withBuiltCliCase(context, options, async (_root, run) => {
      const result = await run(invocation);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe('not found');
    }, execute, () => 100, resources);
  });

  it.each([
    ['signal exit', childResult({ status: null, signal: 'SIGTERM' })],
    ['truncation', childResult({ outputTruncated: true })],
    ['process errors', childResult({ errors: [new Error('stdin failed')] })],
    ['unconfirmed child', childResult({ directChild: { state: 'unconfirmed' } })],
    ['mismatched exit', childResult({ directChild: { state: 'exited', status: 9, signal: null } })],
    ['detached stdio', childResult({ stdio: 'detached' })],
  ])('rejects an abnormal CLI result: %s', async (_label, result) => {
    const { context } = fakeContext();
    const { state, resources } = memoryResources();
    const execute: Execute = async () => result;
    await expect(withBuiltCliCase(context, options, async (_root, run) => {
      await run(invocation);
    }, execute, () => 100, resources)).rejects.toMatchObject({
      message: 'Abnormal CLI exit ["--help"]',
      result,
    });
    expect(state.cleans).toBe(0);
    expect(state.reasons).toHaveLength(1);
    expect(state.reasons[0].evidence).toEqual({
      ordinal: 1,
      args: ['--help'],
      cwd: '/memory-run/case',
      result: undefined,
    });
  });

  it('records the current attempt without leaking env or duplicating carried results', async () => {
    const { context } = fakeContext();
    const { state, resources } = memoryResources();
    let ordinal = 0;
    const failure = new Error('spawn failed');
    const execute: Execute = async () => {
      ordinal += 1;
      if (ordinal === 2) throw failure;
      return childResult();
    };
    await expect(withBuiltCliCase(context, options, async (_root, run) => {
      await run(invocation);
      await run({ ...invocation, args: ['task', 'status'], cwd: '/memory-run/case/second' });
    }, execute, () => 100, resources)).rejects.toBe(failure);
    expect(state.reasons[0].evidence).toEqual({
      ordinal: 2,
      args: ['task', 'status'],
      cwd: '/memory-run/case/second',
      result: undefined,
    });
    expect(JSON.stringify(state.reasons[0].evidence)).not.toContain('hidden');
  });

  it('retains assertion failures without cleaning and releases a successful workspace', async () => {
    const assertion = new Error('business assertion');
    const failed = fakeContext();
    const failure = memoryResources();
    await expect(withBuiltCliCase(failed.context, options, async () => {
      throw assertion;
    }, async () => childResult(), () => 100, failure.resources)).rejects.toBe(assertion);
    expect(failure.state.present).toBe(true);
    expect(failure.state.tracked).toBe(true);
    expect(failure.state.cleans).toBe(0);
    expect(failure.state.reasons[0]).toMatchObject({ code: 'test_failed', error: assertion });

    const passed = fakeContext();
    const success = memoryResources();
    await withBuiltCliCase(passed.context, options, async () => {},
      async () => childResult(), () => 100, success.resources);
    expect(success.state).toMatchObject({ present: false, tracked: false, cleans: 1, completes: 1 });
    expect(success.state.reasons).toEqual([]);
  });

  it('retains cleanup failure after completion and preserves both retention failures', async () => {
    const cleanup = new Error('cleanup failed');
    const { context } = fakeContext();
    const failedClean = memoryResources({ cleanError: cleanup });
    await expect(withBuiltCliCase(context, options, async () => {},
      async () => childResult(), () => 100, failedClean.resources)).rejects.toBe(cleanup);
    expect(failedClean.state.completes).toBe(1);
    expect(failedClean.state.cleans).toBe(1);
    expect(failedClean.state.reasons[0].error).toBe(cleanup);

    const primary = new Error('body failed');
    const recording = new Error('retention failed');
    const failedRetention = memoryResources({ retainError: recording });
    const error = await withBuiltCliCase(context, options, async () => { throw primary; },
      async () => childResult(), () => 100, failedRetention.resources).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([primary, recording]);
    expect((error as AggregateError).cause).toBe(primary);
    expect(failedRetention.state.cleans).toBe(0);
  });

  it.each([
    ['exists', { present: true, tracked: false }],
    ['tracked', { present: false, tracked: true }],
  ])('rejects a workspace that still %s after cleanup', async (_label, remaining) => {
    const { context } = fakeContext();
    const memory = memoryResources();
    memory.resources.clean = async () => {
      memory.state.present = remaining.present;
      memory.state.tracked = remaining.tracked;
    };
    await expect(withBuiltCliCase(context, options, async () => {},
      async () => childResult(), () => 100, memory.resources))
      .rejects.toThrow('CLI workspace still present or tracked /memory-run/case');
    expect(memory.state.reasons).toHaveLength(1);
  });

  it('waits for cancellation settlement and suppresses only the same delivered reason', async () => {
    const controller = new AbortController();
    const reason = new Error('outer cancellation');
    const { context, finish } = fakeContext(controller.signal);
    const memory = memoryResources();
    let rejectChild: ((error: unknown) => void) | undefined;
    const execute: Execute = async () => new Promise<ChildProcessResult>((_resolve, reject) => {
      rejectChild = reject;
    });
    const operation = withBuiltCliCase(context, options, async (_root, run) => {
      await run(invocation);
    }, execute, () => 100, memory.resources);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    controller.abort(reason);
    expect(memory.state.present).toBe(true);
    expect(rejectChild).toBeDefined();
    rejectChild?.(reason);
    await expect(operation).rejects.toBe(reason);
    await expect(finish()).resolves.toBeUndefined();
    expect(memory.state.cleans).toBe(0);
    expect(memory.state.reasons[0].error).toBe(reason);
  });

  it('surfaces a late independent failure from the completion hook', async () => {
    const controller = new AbortController();
    const { context, finish } = fakeContext(controller.signal);
    const memory = memoryResources();
    let rejectChild: ((error: unknown) => void) | undefined;
    const execute: Execute = async () => new Promise<ChildProcessResult>((_resolve, reject) => {
      rejectChild = reject;
    });
    const operation = withBuiltCliCase(context, options, async (_root, run) => {
      await run(invocation);
    }, execute, () => 100, memory.resources);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    controller.abort(new Error('Vitest cancellation'));
    const independent = new Error('independent process failure');
    rejectChild?.(independent);
    await expect(operation).rejects.toBe(independent);
    await expect(finish()).rejects.toBe(independent);
  });
});
