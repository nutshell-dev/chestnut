import fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { TestContext } from 'vitest';
import type {
  ExecHandle,
  ExecutionIdentity,
} from '../../../src/foundation/process-exec/index.js';
import type { ExecResult } from '../../../src/foundation/process-exec/types.js';
import { execWithHandle } from '../../../src/foundation/process-exec/index.js';
import type { PublishResult } from '../../../src/foundation/version-store/index.js';
import {
  RETENTION_RECORD_FILENAME,
  RetentionWriteError,
  type RetentionReason,
  type RetentionScope,
} from '../../utils/resource-retention.js';
import {
  createScopedTempDirSync,
  getTrackedDirs,
  untrackTempDir,
} from '../../utils/temp.js';
import { runPublishCase, type CaseOptions, type OwnedDirectory } from './publish-case.js';

const LATE_RECORD_WAIT_MS = 1_000;
const LATE_RECORD_POLL_MS = 10; // Poll only the deterministic late-record append, not an OS SLO.
const PROTOCOL_PROGRESS_MS = 1_000; // Only bounded pure-Promise propagation and rescue, never real Git.
const CONTROLLED_PROMISE_DRAIN_MS = 20; // Controlled in-memory gates; no OS timing claim.
const RESULT = { kind: 'published', version: 'version-1' } as PublishResult;
const IDENTITY: ExecutionIdentity = { leaderPid: 12345, processGroupId: 12345 };

type Context = Pick<TestContext, 'signal' | 'onTestFinished'>;
type Hook = () => void | Promise<void>;

interface Host {
  readonly dir: string;
  readonly runRoot: string;
  readonly retention: RetentionScope;
}

function makeContext(signal = new AbortController().signal): { context: Context; hooks: Hook[] } {
  const hooks: Hook[] = [];
  return {
    context: {
      signal,
      onTestFinished(hook: Hook) { hooks.push(hook); },
    },
    hooks,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function records(runRoot: string): Array<Record<string, unknown>> {
  return fs.readFileSync(path.join(runRoot, RETENTION_RECORD_FILENAME), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

function lateRecord(
  runRoot: string,
  scopeId: string,
  actor: 'body' | 'B' | 'exec',
  taskId: number,
): Record<string, unknown> | undefined {
  return records(runRoot).find(event => {
    if (event.id !== scopeId || event.code !== 'late_settlement') return false;
    const evidence = event.evidence;
    if (typeof evidence !== 'object' || evidence === null) return false;
    const late = (evidence as Record<string, unknown>).late;
    const task = (evidence as Record<string, unknown>).task;
    return late === true && typeof task === 'object' && task !== null
      && (task as Record<string, unknown>).id === taskId
      && (task as Record<string, unknown>).actor === actor;
  });
}

type ProtocolOutcome<T> =
  | { expired: false; outcome: { ok: true; value: T } | { ok: false; error: unknown } }
  | { expired: true; outcome: { ok: true; value: T } | { ok: false; error: unknown } };

async function protocolProgress<T>(
  action: Promise<T>,
  controller: AbortController,
): Promise<ProtocolOutcome<T>> {
  const observed = action.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error }),
  );
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      observed.then(outcome => ({ expired: false as const, outcome })),
      new Promise<{ expired: true }>(resolve => {
        timer = setTimeout(() => resolve({ expired: true }), PROTOCOL_PROGRESS_MS);
      }),
    ]);
    if (!result.expired) return result;
    controller.abort(new Error('Protocol progress guard expired'));
    return { expired: true as const, outcome: await observed };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + LATE_RECORD_WAIT_MS;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, LATE_RECORD_POLL_MS));
  }
}

async function withHost<T>(run: (host: Host) => Promise<T>): Promise<T> {
  const previousRunRoot = process.env.CHESTNUT_RUN_ROOT;
  const outer = createScopedTempDirSync('publish-case-contract-host-');
  const runRoot = path.join(outer.dir, 'run-root');
  fs.mkdirSync(runRoot);
  process.env.CHESTNUT_RUN_ROOT = runRoot;
  let value: T;
  try {
    value = await run({ dir: outer.dir, runRoot, retention: outer.retention });
  } catch (primary) {
    try { outer.retention.retain({ code: 'contract_test_failed', error: primary }); }
    catch (recording) {
      throw new AggregateError([primary, recording], 'Contract and host retention failed', { cause: primary });
    }
    throw primary;
  } finally {
    if (previousRunRoot === undefined) delete process.env.CHESTNUT_RUN_ROOT;
    else process.env.CHESTNUT_RUN_ROOT = previousRunRoot;
  }

  let directoryRemoved = false;
  try {
    fs.rmSync(outer.dir, { recursive: true, force: true });
    if (fs.existsSync(outer.dir)) throw new Error(`Contract host directory still exists: ${outer.dir}`);
    directoryRemoved = true;
    for (const tracked of [...getTrackedDirs()]) {
      if (tracked === outer.dir || tracked.startsWith(`${outer.dir}${path.sep}`)) untrackTempDir(tracked);
    }
    outer.retention.complete();
  } catch (cleanup) {
    try {
      outer.retention.retain({
        code: 'contract_host_cleanup_failed',
        error: cleanup,
        evidence: { directoryRemoved },
      });
    } catch (recording) {
      throw new AggregateError([cleanup, recording], 'Host cleanup and retention failed', { cause: cleanup });
    }
    throw cleanup;
  }
  return value;
}

function fakeStartExec(
  promise: Promise<ExecResult>,
  detach: () => void = () => {},
): typeof execWithHandle {
  return () => {
    const handle: ExecHandle = {
      promise,
      identity: IDENTITY,
      detach,
      subscribeOutput: () => () => {},
      terminate: async () => {
        throw new Error('Fake exec termination must be driven by its controlled promise');
      },
    };
    return handle;
  };
}

function scopedResource(): OwnedDirectory {
  return createScopedTempDirSync('publish-case-contract-');
}

function wrapRetention(
  resource: OwnedDirectory,
  overrides: {
    retain?: (reason: RetentionReason) => void;
    complete?: () => void;
  },
): OwnedDirectory {
  return {
    dir: resource.dir,
    retention: {
      id: resource.retention.id,
      runRoot: resource.retention.runRoot,
      protectedPaths: resource.retention.protectedPaths,
      retain: overrides.retain ?? resource.retention.retain,
      complete: overrides.complete ?? resource.retention.complete,
    },
  };
}

async function expectCaseError(
  context: Context,
  resource: OwnedDirectory,
  body: Parameters<typeof runPublishCase<void>>[2],
  options?: CaseOptions,
): Promise<unknown> {
  let error: unknown;
  try { await runPublishCase(context, resource, body, options); }
  catch (caught) { error = caught; }
  expect(error, 'publish case should reject').toBeDefined();
  expect(fs.existsSync(resource.dir), 'failed cases must retain their directory').toBe(true);
  return error;
}

async function expectPendingCaseError(
  context: Context,
  hooks: Hook[],
  resource: OwnedDirectory,
  body: Parameters<typeof runPublishCase<void>>[2],
  options?: CaseOptions,
): Promise<unknown> {
  const running = runPublishCase(context, resource, body, options);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(hooks).toHaveLength(1);
  const observedRun = running.then(() => undefined, error => error);
  const observedHook = hooks[0]().then(() => undefined, error => error);
  const [error, hookError] = await Promise.all([observedRun, observedHook]);
  expect(error, 'pending publish case should reject through its finalizer').toBeDefined();
  expect(hookError).toBe(error);
  expect(fs.existsSync(resource.dir), 'pending cases must retain their directory').toBe(true);
  return error;
}

describe('Snapshot publish-case lifecycle', () => {
  it('L01 returns the body value and removes the owned directory before one completion', async () => {
    await withHost(async ({ runRoot }) => {
      const original = scopedResource();
      const events: string[] = [];
      let completionCount = 0;
      const resource = wrapRetention(original, {
        complete() {
          events.push(`complete:directory=${fs.existsSync(original.dir)}`);
          completionCount += 1;
          original.retention.complete();
        },
      });
      const { context, hooks } = makeContext();
      const value = await runPublishCase(context, resource, async owned => {
        owned.startB(async () => {
          await owned.pauseB();
          events.push('B settled');
          return RESULT;
        });
        await owned.waitForBArrival();
        events.push('body work settled');
        owned.releaseB();
        expect(await owned.resultB()).toBe(RESULT);
        return 'body-value';
      });
      expect(value).toBe('body-value');
      expect(completionCount).toBe(1);
      expect(fs.existsSync(original.dir)).toBe(false);
      expect(events).toEqual(['body work settled', 'B settled', 'complete:directory=false']);
      expect(records(runRoot).filter(event => event.type === 'scope_completed')).toHaveLength(1);
      for (const hook of hooks) await hook();
      expect(completionCount).toBe(1);
    });
  });

  it('G01 normal release delivers B before the pure-Promise progress guard expires', async () => {
    await withHost(async () => {
      const original = scopedResource();
      let completions = 0;
      const resource = wrapRetention(original, {
        complete() { completions += 1; original.retention.complete(); },
      });
      const controller = new AbortController();
      const { context } = makeContext(controller.signal);
      const result = await protocolProgress(runPublishCase(context, resource, async owned => {
        owned.startB(async () => { await owned.pauseB(); return RESULT; });
        await owned.waitForBArrival();
        owned.releaseB();
        owned.releaseB();
        return owned.resultB();
      }, { drainMs: CONTROLLED_PROMISE_DRAIN_MS }), controller);
      expect(result.expired, 'normal release must not need guard rescue').toBe(false);
      expect(result.outcome).toEqual({ ok: true, value: RESULT });
      expect(completions).toBe(1);
    });
  });

  it('L02 observes rejection and synchronous throw before B arrival without hanging', async () => {
    await withHost(async () => {
      for (const mode of ['rejection', 'throw'] as const) {
        const primary = new Error(`B ${mode}`);
        const resource = scopedResource();
        const controller = new AbortController();
        const { context } = makeContext(controller.signal);
        const result = await protocolProgress(runPublishCase(context, resource, async owned => {
          owned.startB(mode === 'rejection'
            ? () => Promise.reject(primary)
            : async () => { throw primary; });
          await owned.waitForBArrival();
        }, { drainMs: CONTROLLED_PROMISE_DRAIN_MS }), controller);
        expect(result.expired, 'early B outcome must not need guard rescue').toBe(false);
        expect(result.outcome).toEqual({ ok: false, error: primary });
        expect(fs.existsSync(resource.dir)).toBe(true);
      }
    });
  });

  it('L03 rejects a successful B that never reached the barrier', async () => {
    await withHost(async () => {
      const resource = scopedResource();
      const controller = new AbortController();
      const { context } = makeContext(controller.signal);
      const result = await protocolProgress(runPublishCase(context, resource, async owned => {
        owned.startB(async () => RESULT);
        await owned.waitForBArrival();
      }, { drainMs: CONTROLLED_PROMISE_DRAIN_MS }), controller);
      expect(result.expired, 'early successful B must not need guard rescue').toBe(false);
      expect(result.outcome.ok).toBe(false);
      if (!result.outcome.ok) {
        expect(result.outcome.error).toMatchObject({
          message: 'B settled successfully before reaching the publish barrier',
        });
      }
      expect(fs.existsSync(resource.dir)).toBe(true);
    });
  });

  it('L04 releases the one-shot latch on publish and assertion failures', async () => {
    await withHost(async () => {
      for (const mode of ['publish', 'assertion'] as const) {
        const primary = new Error(`A ${mode} failed`);
        const resource = scopedResource();
        const { context } = makeContext();
        let bSettled = false;
        let releaseCalls = 0;
        const error = await expectCaseError(context, resource, async owned => {
          owned.startB(async () => {
            await owned.pauseB();
            bSettled = true;
            return RESULT;
          });
          await owned.waitForBArrival();
          try {
            if (mode === 'publish') throw primary;
            expect('A result').toBe('wrong result');
          } finally {
            releaseCalls += 1;
            owned.releaseB();
            owned.releaseB();
          }
          await owned.resultB();
        }, { drainMs: 20 });
        expect(error).toBeDefined();
        if (mode === 'publish') expect(error).toBe(primary);
        expect(releaseCalls).toBe(1);
        expect(bSettled).toBe(true);
      }
    });
  });

  it('D01 stops B from starting another exec after an internal body failure', async () => {
    await withHost(async () => {
      const primary = new Error('A failed before B exec');
      const resource = scopedResource();
      const { context } = makeContext();
      let starts = 0;
      const startExec: typeof execWithHandle = (...args) => {
        starts += 1;
        return fakeStartExec(Promise.resolve({ output: '', stdout: '', exitCode: 0 }))(...args);
      };
      const error = await expectCaseError(context, resource, async owned => {
        owned.startB(async () => {
          await owned.pauseB();
          await new Promise<void>(resolve => setImmediate(resolve));
          await owned.exec('git', ['status'], { cwd: owned.dir });
          return RESULT;
        });
        await owned.waitForBArrival();
        throw primary;
      }, { startExec, drainMs: 20 });
      expect(error).toBe(primary);
      expect(starts).toBe(0);
    });
  });

  it('D02 cancels a registered exec with the original internal failure and keeps its late outcome', async () => {
    await withHost(async ({ runRoot }) => {
      const primary = new Error('body internal failure');
      const resource = scopedResource();
      const { context } = makeContext();
      const gate = deferred<ExecResult>();
      let signal: AbortSignal | undefined;
      let observedExec: Promise<unknown> | undefined;
      const startExec: typeof execWithHandle = (...args) => {
        signal = args[2].signal;
        return fakeStartExec(gate.promise)(...args);
      };
      try {
        const error = await expectCaseError(context, resource, async owned => {
          observedExec = owned.exec('git', ['status'], { cwd: owned.dir })
            .then(value => ({ value }), error => ({ error }));
          throw primary;
        }, { startExec, drainMs: 20 });
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors[0]).toBe(primary);
        expect(signal?.aborted).toBe(true);
        expect(signal?.reason).toBe(primary);
        const retained = records(runRoot).find(event => event.id === resource.retention.id
          && event.type === 'scope_retained');
        expect(JSON.stringify(retained)).toContain('"actor":"exec"');
      } finally {
        gate.reject(primary);
        await observedExec;
      }
      await waitFor(() => records(runRoot).some(event => event.code === 'late_settlement'
        && JSON.stringify(event).includes('"actor":"exec"')), 'cancelled exec late outcome missing');
    });
  });

  it('D03 registers a handle when its identity callback synchronously cancels the case', async () => {
    await withHost(async ({ runRoot }) => {
      const primary = new Error('identity callback cancellation');
      const controller = new AbortController();
      const { context } = makeContext(controller.signal);
      const resource = scopedResource();
      const gate = deferred<ExecResult>();
      const detach = vi.fn();
      const startExec: typeof execWithHandle = (_file, _args, execOptions) => {
        execOptions.onExecutionIdentity?.(IDENTITY);
        return fakeStartExec(gate.promise, detach)('', [], { cwd: resource.dir });
      };
      let error: unknown;
      try {
        await runPublishCase(context, resource, async owned => {
          await owned.exec('git', ['status'], {
            cwd: owned.dir,
            onExecutionIdentity() { controller.abort(primary); },
          });
        }, { startExec, drainMs: 20 });
      } catch (caught) {
        error = caught;
      } finally {
        gate.resolve({ output: '', stdout: '', exitCode: 0 });
      }
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toContain(primary);
      expect(detach).toHaveBeenCalledOnce();
      const retained = records(runRoot).find(event => event.id === resource.retention.id
        && event.type === 'scope_retained');
      expect(JSON.stringify(retained)).toContain(`"leaderPid":${IDENTITY.leaderPid}`);
      await waitFor(() => records(runRoot).some(event => event.code === 'late_settlement'
        && JSON.stringify(event).includes('"actor":"exec"')), 'synchronously cancelled exec was not observed');
    });
  });

  it('E01 rejects a settled B whose result was never consumed', async () => {
    await withHost(async ({ runRoot }) => {
      const original = scopedResource();
      let completions = 0;
      const resource = wrapRetention(original, {
        complete() { completions += 1; original.retention.complete(); },
      });
      const { context } = makeContext();
      const error = await expectCaseError(context, resource, async owned => {
        owned.startB(async () => { await owned.pauseB(); return RESULT; });
        await owned.waitForBArrival();
        owned.releaseB();
        await new Promise<void>(resolve => setImmediate(resolve));
        return 'unconsumed';
      }, { drainMs: 20 });
      expect(error).toMatchObject({ message: 'B result was not consumed' });
      expect(completions).toBe(0);
      const retained = records(runRoot).find(event => event.id === original.retention.id
        && event.type === 'scope_retained');
      expect(JSON.stringify(retained)).toContain('"actor":"B"');
      expect(JSON.stringify(retained)).toContain('"status":"fulfilled"');
    });
  });

  it('E02 delivers repeated resultB reads with one successful completion', async () => {
    await withHost(async () => {
      const original = scopedResource();
      let completions = 0;
      const resource = wrapRetention(original, {
        complete() { completions += 1; expect(fs.existsSync(original.dir)).toBe(false); original.retention.complete(); },
      });
      const { context } = makeContext();
      const value = await runPublishCase(context, resource, async owned => {
        owned.startB(async () => { await owned.pauseB(); return RESULT; });
        await owned.waitForBArrival();
        owned.releaseB();
        expect(await owned.resultB()).toBe(RESULT);
        expect(await owned.resultB()).toBe(RESULT);
        return 'consumed';
      });
      expect(value).toBe('consumed');
      expect(completions).toBe(1);
    });
  });

  it('E03 resultB delivers a rejected outcome by its original error identity', async () => {
    await withHost(async () => {
      const primary = new Error('B rejected result');
      const resource = scopedResource();
      const { context } = makeContext();
      let delivered: unknown;
      const error = await expectCaseError(context, resource, async owned => {
        owned.startB(async () => { throw primary; });
        try { await owned.resultB(); }
        catch (caught) { delivered = caught; throw caught; }
        expect(delivered).toBe(primary);
      });
      expect(delivered).toBe(primary);
      expect(error).toBe(primary);
    });
  });

  it('E04 calling resultB without a delivered Outcome still fails and records the late result', async () => {
    await withHost(async ({ runRoot }) => {
      const resource = scopedResource();
      const { context } = makeContext();
      const gate = deferred<PublishResult>();
      let read: Promise<{ ok: true; value: PublishResult } | { ok: false; error: unknown }> | undefined;
      try {
        const error = await expectCaseError(context, resource, async owned => {
          owned.startB(() => gate.promise);
          read = owned.resultB().then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          );
          return 'returned before delivery';
        }, { drainMs: 20 });
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors).toEqual(expect.arrayContaining([
          expect.objectContaining({ message: 'B result was not consumed' }),
          expect.objectContaining({ message: 'Publish case body returned with pending tasks' }),
        ]));
        gate.resolve(RESULT);
        expect(await read).toEqual({ ok: true, value: RESULT });
        await waitFor(() => lateRecord(runRoot, resource.retention.id, 'B', 2) !== undefined,
          'late B result was not persisted');
      } finally {
        gate.resolve(RESULT);
        await read;
      }
    });
  });

  it('L05 preserves both A and B errors with A as the first cause', async () => {
    await withHost(async ({ runRoot }) => {
      const primary = new Error('A failed');
      const secondary = new Error('B failed');
      const original = scopedResource();
      let completionCount = 0;
      const resource = wrapRetention(original, {
        complete() { completionCount += 1; original.retention.complete(); },
      });
      const { context } = makeContext();
      const error = await expectCaseError(context, resource, async owned => {
        owned.startB(async () => {
          await owned.pauseB();
          throw secondary;
        });
        await owned.waitForBArrival();
        try { throw primary; } finally { owned.releaseB(); }
      });
      expect(error).toBeInstanceOf(AggregateError);
      const errors = (error as AggregateError).errors;
      expect(errors).toContain(primary);
      expect(errors).toContain(secondary);
      expect(errors[0]).toBe(primary);
      expect((error as AggregateError).cause).toBe(primary);
      expect(completionCount).toBe(0);
      const retained = records(runRoot).find(event => event.type === 'scope_retained');
      expect(retained).toMatchObject({ code: 'test_failed' });
    });
  });

  it('L06 pre-cancellation starts no body and setup cancellation seals later Git work', async () => {
    await withHost(async ({ runRoot }) => {
      const cancelled = new Error('cancelled before setup');
      const controller = new AbortController();
      controller.abort(cancelled);
      const pre = makeContext(controller.signal);
      let bodyCalls = 0;
      const preResource = scopedResource();
      await expectCaseError(pre.context, preResource, async () => { bodyCalls += 1; });
      expect(bodyCalls).toBe(0);

      const active = new AbortController();
      const setup = deferred<void>();
      const activeContext = makeContext(active.signal);
      const resource = scopedResource();
      let execCalls = 0;
      const startExec: typeof execWithHandle = () => {
        execCalls += 1;
        return fakeStartExec(Promise.resolve({ output: '', stdout: '', exitCode: 0 }))('', [], { cwd: resource.dir });
      };
      const running = runPublishCase(activeContext.context, resource, async owned => {
        bodyCalls += 1;
        queueMicrotask(() => active.abort(new Error('cancel during setup')));
        await setup.promise;
        await owned.exec('git', ['status'], { cwd: owned.dir });
      }, { startExec, drainMs: 20 });
      await expect(running).rejects.toBeDefined();
      expect(fs.existsSync(resource.dir)).toBe(true);
      setup.resolve();
      await waitFor(() => records(runRoot).some(event => event.code === 'late_settlement'), 'late setup missing');
      expect(execCalls).toBe(0);
    });
  });

  it('L07 pause refuses cancellation before arrival and after latch wakeup', async () => {
    await withHost(async () => {
      const resource = scopedResource();
      const controller = new AbortController();
      const { context } = makeContext(controller.signal);
      let paused = false;
      const error = await expectCaseError(context, resource, async owned => {
        owned.startB(async () => {
          await owned.pauseB();
          return RESULT;
        });
        await owned.waitForBArrival();
        paused = true;
        controller.abort(new Error('cancel at B barrier'));
        await owned.resultB();
      });
      expect(error).toBeDefined();
      expect(paused).toBe(true);
    });
  });

  it('L08 bounds pending exec, body and B drains and persists their late outcomes', async () => {
    await withHost(async ({ runRoot }) => {
      const execGate = deferred<ExecResult>();
      const execResource = scopedResource();
      const execContext = makeContext();
      try {
        await expectPendingCaseError(execContext.context, execContext.hooks, execResource, async owned => {
          await owned.exec('git', ['status'], { cwd: owned.dir });
        }, { startExec: fakeStartExec(execGate.promise), drainMs: 20 });
        execGate.resolve({ output: '', stdout: '', exitCode: 0 });
        await waitFor(() => lateRecord(runRoot, execResource.retention.id, 'exec', 2) !== undefined,
          'late exec was not recorded for its scope/task');
      } finally {
        execGate.resolve({ output: '', stdout: '', exitCode: 0 });
      }

      const bodyGate = deferred<void>();
      const bodyResource = scopedResource();
      const bodyContext = makeContext();
      try {
        const bodyError = await expectPendingCaseError(
          bodyContext.context, bodyContext.hooks, bodyResource, async () => { await bodyGate.promise; },
          { drainMs: 20 },
        );
        expect(bodyError).toBeInstanceOf(AggregateError);
        expect((bodyError as AggregateError).errors).toEqual(expect.arrayContaining([
          expect.objectContaining({ message: 'Publish case drain deadline exceeded' }),
        ]));
        bodyGate.resolve();
        await waitFor(() => lateRecord(runRoot, bodyResource.retention.id, 'body', 1) !== undefined,
          'late body was not recorded for its scope/task');
      } finally {
        bodyGate.resolve();
      }

      const bGate = deferred<PublishResult>();
      const bResource = scopedResource();
      const bContext = makeContext();
      try {
        await expectPendingCaseError(bContext.context, bContext.hooks, bResource, async owned => {
          owned.startB(() => bGate.promise);
          await owned.resultB();
        }, { drainMs: 20 });
        bGate.resolve(RESULT);
        await waitFor(() => lateRecord(runRoot, bResource.retention.id, 'B', 2) !== undefined,
          'late B was not recorded for its scope/task');
      } finally {
        bGate.resolve(RESULT);
      }
    });
  });

  it('G03 persists a late B rejection with both top-level and task error details', async () => {
    await withHost(async ({ runRoot }) => {
      const resource = scopedResource();
      const { context } = makeContext();
      const gate = deferred<PublishResult>();
      const lateError = new Error('B late failure evidence');
      let read: Promise<{ ok: true; value: PublishResult } | { ok: false; error: unknown }> | undefined;
      try {
        const error = await expectCaseError(context, resource, async owned => {
          owned.startB(() => gate.promise);
          read = owned.resultB().then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          );
          return 'returned before B failure';
        }, { drainMs: CONTROLLED_PROMISE_DRAIN_MS });
        expect(error).toBeInstanceOf(AggregateError);
        gate.reject(lateError);
        expect(await read).toEqual({ ok: false, error: lateError });
        await waitFor(() => lateRecord(runRoot, resource.retention.id, 'B', 2) !== undefined,
          'late B rejection was not persisted for its scope/task');
        const late = lateRecord(runRoot, resource.retention.id, 'B', 2);
        expect(late).toMatchObject({
          error: { name: 'Error', message: lateError.message },
          evidence: {
            late: true,
            task: {
              id: 2,
              actor: 'B',
              status: 'rejected',
              error: { $ref: '$.error' },
            },
          },
        });
      } finally {
        gate.reject(lateError);
        await read;
      }
    });
  });

  it('G03 reports late settlement recording failures with scope, task and identity evidence', async () => {
    await withHost(async () => {
      const original = scopedResource();
      const recording = new Error('late retain EIO');
      const lateError = new Error('late exec rejection');
      const resource = wrapRetention(original, {
        retain(reason) {
          if (reason.code === 'late_settlement') throw recording;
          original.retention.retain(reason);
        },
      });
      const gate = deferred<ExecResult>();
      const { context, hooks } = makeContext();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expectPendingCaseError(context, hooks, resource, async owned => {
          await owned.exec('git', ['status'], { cwd: owned.dir });
        }, { startExec: fakeStartExec(gate.promise), drainMs: CONTROLLED_PROMISE_DRAIN_MS });
        gate.reject(lateError);
        await waitFor(() => consoleError.mock.calls.some(call => {
          const evidence = call[1] as { recording?: unknown; task?: { id?: number; actor?: string; identity?: unknown } };
          return evidence?.recording === recording && evidence.task?.actor === 'exec' && evidence.task?.id === 2;
        }), 'structured late recording failure was not logged');
        const call = consoleError.mock.calls.find(entry => {
          const evidence = entry[1] as { recording?: unknown; task?: { actor?: string } };
          return evidence?.recording === recording && evidence.task?.actor === 'exec';
        });
        expect(call?.[0]).toBe('Failed to persist late publish-case settlement');
        const evidence = call?.[1] as {
          recording: unknown;
          task: { id: number; actor: string; identity: ExecutionIdentity; error: unknown };
          previous: { scopeId: string };
        };
        expect(evidence.recording).toBe(recording);
        expect(evidence.task).toMatchObject({ id: 2, actor: 'exec', identity: IDENTITY });
        expect(evidence.task.error).toBe(lateError);
        expect(evidence.previous.scopeId).toBe(original.retention.id);
      } finally {
        gate.resolve({ output: '', stdout: '', exitCode: 0 });
        consoleError.mockRestore();
      }
    });
  });

  it('L09 preserves numeric-exit errors with still_alive or indeterminate termination', async () => {
    await withHost(async ({ runRoot }) => {
      for (const status of ['still_alive', 'indeterminate'] as const) {
        const primary = Object.assign(new Error(`raw ${status}`), {
          killed: true,
          exitCode: 128,
          termination: {
            status,
            trigger: 'abort',
            termSent: true,
            killSent: true,
            identity: IDENTITY,
            ...(status === 'indeterminate' ? { reason: 'probe failed' } : {}),
          },
        });
        const gate = deferred<ExecResult>();
        const resource = scopedResource();
        const { context, hooks } = makeContext();
        let rawError: unknown;
        try {
          const error = await expectPendingCaseError(context, hooks, resource, async owned => {
            try { await owned.exec('git', ['update-ref'], { cwd: owned.dir }); }
            catch (caught) { rawError = caught; }
          }, { startExec: fakeStartExec(gate.promise), drainMs: 20 });
          expect(rawError).toBeUndefined();
          const lateBefore = records(runRoot).filter(event => event.code === 'late_settlement').length;
          gate.reject(primary);
          await waitFor(() => records(runRoot).filter(event => event.code === 'late_settlement').length >= lateBefore + 2,
            'late exec and body rejection were not recorded');
          expect(rawError).toBe(primary);
          expect(error).toBeInstanceOf(AggregateError);
          expect((error as AggregateError).errors).toEqual(expect.arrayContaining([
            expect.objectContaining({ message: 'Publish case drain deadline exceeded' }),
          ]));
        } finally {
          gate.resolve({ output: '', stdout: '', exitCode: 0 });
        }
      }
    });
  });

  it('L09 fails an otherwise handled raw exec rejection when termination is unconfirmed', async () => {
    await withHost(async () => {
      for (const status of ['still_alive', 'indeterminate'] as const) {
        const primary = Object.assign(new Error(`handled ${status}`), {
          killed: true,
          exitCode: 128,
          termination: {
            status,
            trigger: 'abort',
            termSent: true,
            killSent: true,
            identity: IDENTITY,
            ...(status === 'indeterminate' ? { reason: 'unknown group' } : {}),
          },
        });
        const resource = scopedResource();
        const { context } = makeContext();
        let rawError: unknown;
        const error = await expectCaseError(context, resource, async owned => {
          try { await owned.exec('git', ['update-ref'], { cwd: owned.dir }); }
          catch (caught) { rawError = caught; }
        }, { startExec: fakeStartExec(Promise.reject(primary)), drainMs: 20 });
        expect(rawError).toBe(primary);
        expect(error).toMatchObject({ message: 'Exec termination is not confirmed gone' });
        expect((error as Error).cause).toBe(primary);
      }
    });
  });

  it('L10 combines primary and retention-write failures without deleting evidence', async () => {
    await withHost(async () => {
      const primary = new Error('body failed');
      const recording = new RetentionWriteError('/retention', 'indeterminate', new Error('EIO'));
      const original = scopedResource();
      const resource = wrapRetention(original, { retain() { throw recording; } });
      const { context } = makeContext();
      const error = await expectCaseError(context, resource, async () => { throw primary; });
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([primary, recording]);
      expect((error as AggregateError).cause).toBe(primary);
      expect(fs.existsSync(original.dir)).toBe(true);
    });
  });

  it('L10 retains cleanup failures and never publishes completion', async () => {
    await withHost(async ({ runRoot }) => {
      const cleanup = new Error('rm EIO');
      const resource = scopedResource();
      const { context } = makeContext();
      const rm = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw cleanup; });
      try {
        const error = await expectCaseError(context, resource, async () => 'success');
        expect(error).toBe(cleanup);
      } finally {
        rm.mockRestore();
      }
      expect(records(runRoot).some(event => event.code === 'cleanup_failed')).toBe(true);
      expect(records(runRoot).some(event => event.type === 'scope_completed')).toBe(false);
    });
  });

  it('L10 reports complete publication errors after real directory removal without recreating it', async () => {
    await withHost(async ({ runRoot }) => {
      for (const publication of ['not_published', 'published'] as const) {
        const completion = new RetentionWriteError('/retention', publication, new Error('fsync EIO'));
        const original = scopedResource();
        const resource = wrapRetention(original, { complete() { throw completion; } });
        const { context } = makeContext();
        let error: unknown;
        try { await runPublishCase(context, resource, async () => 'value'); }
        catch (caught) { error = caught; }
        expect(error).toBe(completion);
        expect(fs.existsSync(original.dir)).toBe(false);
      }
      const completionRecords = records(runRoot).filter(event => event.code === 'completion_failed');
      expect(completionRecords).toHaveLength(2);
      expect(completionRecords.every(event => JSON.stringify(event).includes('"directoryRemoved":true'))).toBe(true);
    });
  });

  it('F01 preserves actual host rm and retention failures in order', async () => {
    await withHost(async () => {
      const callerRunRoot = process.env.CHESTNUT_RUN_ROOT;
      const cleanup = new Error('host rm EIO');
      const recording = new Error('host retain EIO');
      let innerDir = '';
      let caught: unknown;
      const rm = vi.spyOn(fs, 'rmSync');
      try {
        try {
          await withHost(async host => {
            innerDir = host.dir;
            host.retention.retain = () => { throw recording; };
            rm.mockImplementationOnce(() => { throw cleanup; });
          });
        } catch (error) { caught = error; }
      } finally { rm.mockRestore(); }
      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toEqual([cleanup, recording]);
      expect((caught as AggregateError).cause).toBe(cleanup);
      expect(fs.existsSync(innerDir)).toBe(true);
      expect(getTrackedDirs().has(innerDir)).toBe(true);
      expect(process.env.CHESTNUT_RUN_ROOT).toBe(callerRunRoot);
    });
  });

  it('F02 preserves callback and retention failures through the actual nested host', async () => {
    await withHost(async () => {
      const callerRunRoot = process.env.CHESTNUT_RUN_ROOT;
      const primary = new Error('host callback failed');
      const recording = new Error('host failure record failed');
      let innerDir = '';
      let caught: unknown;
      try {
        await withHost(async host => {
          innerDir = host.dir;
          host.retention.retain = () => { throw recording; };
          throw primary;
        });
      } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toEqual([primary, recording]);
      expect((caught as AggregateError).cause).toBe(primary);
      expect(fs.existsSync(innerDir)).toBe(true);
      expect(process.env.CHESTNUT_RUN_ROOT).toBe(callerRunRoot);
    });
  });

  it('F03 reports complete and retain failures after the host directory was really removed', async () => {
    await withHost(async () => {
      const completion = new Error('host complete EIO');
      const recording = new Error('host completion evidence EIO');
      let innerDir = '';
      let completions = 0;
      let reason: RetentionReason | undefined;
      let caught: unknown;
      try {
        await withHost(async host => {
          innerDir = host.dir;
          host.retention.complete = () => { completions += 1; throw completion; };
          host.retention.retain = value => { reason = value; throw recording; };
        });
      } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toEqual([completion, recording]);
      expect((caught as AggregateError).cause).toBe(completion);
      expect(completions).toBe(1);
      expect(fs.existsSync(innerDir)).toBe(false);
      expect(reason?.evidence).toMatchObject({ directoryRemoved: true });
    });
  });

  it('F04 restores nested runRoot by call stack and protects an expected inner failure until asserted', async () => {
    await withHost(async () => {
      const callerRunRoot = process.env.CHESTNUT_RUN_ROOT;
      const value = await withHost(async inner => {
        expect(process.env.CHESTNUT_RUN_ROOT).toBe(inner.runRoot);
        delete process.env.CHESTNUT_RUN_ROOT;
        return 'nested success';
      });
      expect(value).toBe('nested success');
      expect(process.env.CHESTNUT_RUN_ROOT).toBe(callerRunRoot);

      const primary = new Error('expected inner host failure');
      let innerHost: Host | undefined;
      let caught: unknown;
      try {
        await withHost(async inner => {
          innerHost = inner;
          throw primary;
        });
      } catch (error) { caught = error; }
      expect(caught).toBe(primary);
      expect(process.env.CHESTNUT_RUN_ROOT).toBe(callerRunRoot);
      expect(innerHost).toBeDefined();
      expect(fs.existsSync(innerHost!.dir)).toBe(true);
      expect(records(callerRunRoot!).some(event => event.id === innerHost!.retention.id
        && event.code === 'contract_test_failed')).toBe(true);
    });
  });

  it('G04 clears the registered drain timer without delivering it when pending work settles early', async () => {
    await withHost(async () => {
      const gate = deferred<void>();
      const resource = scopedResource();
      const { context, hooks } = makeContext();
      const originalSetTimeout = globalThis.setTimeout;
      const originalClearTimeout = globalThis.clearTimeout;
      const registered = deferred<void>();
      let timer: NodeJS.Timeout | undefined;
      let delivered = 0;
      const setTimer = vi.spyOn(globalThis, 'setTimeout');
      const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
      setTimer.mockImplementation(((callback: () => void, ms?: number) => {
        const handle = originalSetTimeout(() => {
          if (ms === CONTROLLED_PROMISE_DRAIN_MS) delivered += 1;
          callback();
        }, ms);
        if (ms === CONTROLLED_PROMISE_DRAIN_MS) {
          timer = handle;
          registered.resolve();
        }
        return handle;
      }) as typeof setTimeout);
      try {
        const running = runPublishCase(context, resource, async () => { await gate.promise; }, {
          drainMs: CONTROLLED_PROMISE_DRAIN_MS,
        });
        const observedRun = running.then(() => undefined, error => error);
        await new Promise<void>(resolve => setImmediate(resolve));
        const observedHook = hooks[0]().then(() => undefined, error => error);
        await registered.promise;
        gate.resolve();
        const [error, hookError] = await Promise.all([observedRun, observedHook]);
        expect(error).toMatchObject({ message: 'Publish case finalized before its body settled' });
        expect(hookError).toBe(error);
        expect(timer).toBeDefined();
        expect(clearTimer.mock.calls.some(([cleared]) => cleared === timer)).toBe(true);
        expect(delivered).toBe(0);
      } finally {
        gate.resolve();
        if (timer !== undefined) originalClearTimeout(timer);
        setTimer.mockRestore();
        clearTimer.mockRestore();
      }
    });
  });

  it('L11 memoizes normal finalization and clears the only drain timer on deadline', async () => {
    await withHost(async ({ runRoot }) => {
      const gate = deferred<void>();
      const resource = scopedResource();
      const { context, hooks } = makeContext();
      const originalSetTimeout = globalThis.setTimeout;
      let delivered = 0;
      const setTimer = vi.spyOn(globalThis, 'setTimeout');
      const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
      setTimer.mockImplementation(((callback: () => void, ms?: number) => originalSetTimeout(() => {
        if (ms === CONTROLLED_PROMISE_DRAIN_MS) delivered += 1;
        callback();
      }, ms)) as typeof setTimeout);
      try {
        const error = await expectPendingCaseError(
          context, hooks, resource, async () => { await gate.promise; },
          { drainMs: CONTROLLED_PROMISE_DRAIN_MS },
        );
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors).toEqual(expect.arrayContaining([
          expect.objectContaining({ message: 'Publish case drain deadline exceeded' }),
        ]));
        const timerCalls = setTimer.mock.calls.map((call, index) => ({ call, index }))
          .filter(({ call }) => call[1] === CONTROLLED_PROMISE_DRAIN_MS);
        expect(timerCalls).toHaveLength(1);
        const timer = setTimer.mock.results[timerCalls[0].index].value as NodeJS.Timeout;
        expect(delivered).toBe(1);
        expect(clearTimer.mock.calls.some(([cleared]) => cleared === timer)).toBe(true);
        for (const hook of hooks) await hook();
        gate.resolve();
        await waitFor(() => lateRecord(runRoot, resource.retention.id, 'body', 1) !== undefined,
          'late body missing');
      } finally {
        setTimer.mockRestore();
        clearTimer.mockRestore();
      }
    });
  });

  it('rejects a resource that names the run root instead of an exclusive child', async () => {
    await withHost(async ({ runRoot }) => {
      const original = scopedResource();
      const resource: OwnedDirectory = {
        dir: runRoot,
        retention: original.retention,
      };
      const { context } = makeContext();
      let bodyCalled = false;
      const error = await expectCaseError(context, resource, async () => { bodyCalled = true; });
      expect(error).toMatchObject({ message: /exclusively own/ });
      expect(bodyCalled).toBe(false);
      expect(fs.existsSync(runRoot)).toBe(true);
      fs.rmSync(original.dir, { recursive: true, force: true });
      untrackTempDir(original.dir);
    });
  });
});
