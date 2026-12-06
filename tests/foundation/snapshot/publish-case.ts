import fs from 'node:fs';
import * as path from 'node:path';
import type { TestContext } from 'vitest';
import {
  exec,
  execWithHandle,
  type ExecHandle,
  type ExecutionIdentity,
  type ExecutionTerminationFact,
} from '../../../src/foundation/process-exec/index.js';
import type { PublishResult } from '../../../src/foundation/version-store/index.js';
import type { RetentionScope } from '../../utils/resource-retention.js';
import { untrackTempDir } from '../../utils/temp.js';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
type Context = Pick<TestContext, 'signal' | 'onTestFinished'>;
type Actor = 'body' | 'B' | 'exec';

export interface PublishCase {
  readonly dir: string;
  readonly exec: typeof exec;
  startB(action: () => Promise<PublishResult>): void;
  waitForBArrival(): Promise<void>;
  pauseB(): Promise<void>;
  releaseB(): void;
  resultB(): Promise<PublishResult>;
}

export interface OwnedDirectory {
  dir: string;
  retention: RetentionScope;
}

export interface CaseOptions {
  /** Contract-test boundary for OS states that cannot be reached portably. */
  startExec?: typeof execWithHandle;
  /** Contract-test override for the bounded post-stop drain only. */
  drainMs?: number;
}

interface Task<T = unknown> {
  readonly id: number;
  readonly actor: Actor;
  readonly promise: Promise<Outcome<T>>;
  outcome?: Outcome<T>;
  readonly command?: string;
  readonly args?: readonly string[];
  identity?: ExecutionIdentity;
  handle?: ExecHandle;
  termination?: ExecutionTerminationFact;
  unconfirmed?: Error;
}

const PUBLISH_CASE_DRAIN_MS = 4_000;

function observe<T>(action: () => Promise<T>): Promise<Outcome<T>> {
  return Promise.resolve().then(action).then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error }),
  );
}

function unwrap<T>(result: Outcome<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function combine(errors: readonly unknown[]): unknown {
  return errors.length === 1 ? errors[0]
    : new AggregateError(errors, 'Publish case and cleanup failed', { cause: errors[0] });
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error('Publish case cancelled');
  error.name = 'AbortError';
  return error;
}

function canonical(candidate: string): string {
  return fs.realpathSync(candidate);
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function validateResource(resource: OwnedDirectory): void {
  const runRoot = canonical(resource.retention.runRoot);
  const dir = canonical(resource.dir);
  if (!inside(runRoot, dir) || resource.retention.protectedPaths.length !== 1
    || canonical(resource.retention.protectedPaths[0]) !== dir) {
    throw new Error(`Publish case does not exclusively own its scoped directory: ${resource.dir}`);
  }
}

export async function runPublishCase<T>(
  context: Context,
  resource: OwnedDirectory,
  body: (owned: PublishCase) => Promise<T>,
  options: CaseOptions = {},
): Promise<T> {
  try {
    validateResource(resource);
  } catch (error) {
    try {
      resource.retention.retain({ code: 'invalid_resource', error, evidence: { dir: resource.dir } });
    } catch (recording) {
      throw combine([error, recording]);
    }
    throw error;
  }

  const startExec = options.startExec ?? execWithHandle;
  const controller = new AbortController();
  const tasks = new Set<Task>();
  let nextTaskId = 0;
  let bodyTask: Task<T> | undefined;
  let bTask: Task<PublishResult> | undefined;
  let finalized = false;
  let reported = false;
  let sealed = false;
  let bResultRead = false;
  let externalAbort: unknown;
  let finalizerPromise: Promise<Outcome<T>> | undefined;
  let resolveCompletion!: (outcome: Outcome<T>) => void;
  const completion = new Promise<Outcome<T>>(resolve => { resolveCompletion = resolve; });

  let wakeStopped!: () => void;
  const stopped = new Promise<void>(resolve => { wakeStopped = resolve; });
  let wakeArrived!: () => void;
  const arrived = new Promise<void>(resolve => { wakeArrived = resolve; });
  let bArrived = false;
  let wakeReleased!: () => void;
  const released = new Promise<void>(resolve => { wakeReleased = resolve; });
  let bReleased = false;

  const taskEvidence = (task: Task): Record<string, unknown> => ({
    id: task.id,
    actor: task.actor,
    status: task.outcome === undefined ? 'pending' : task.outcome.ok ? 'fulfilled' : 'rejected',
    ...(task.outcome !== undefined && !task.outcome.ok ? { error: task.outcome.error } : {}),
    ...(task.command !== undefined ? { command: task.command, args: task.args } : {}),
    ...(task.identity !== undefined ? { identity: task.identity } : {}),
    ...(task.termination !== undefined ? { termination: task.termination } : {}),
    ...(task.unconfirmed !== undefined ? { unconfirmed: task.unconfirmed } : {}),
  });

  const evidence = (): Record<string, unknown> => ({
    dir: resource.dir,
    scopeId: resource.retention.id,
    externalAbort,
    tasks: [...tasks].map(taskEvidence),
  });

  const persistLate = (task: Task): void => {
    try {
      resource.retention.retain({
        code: 'late_settlement',
        ...(task.outcome !== undefined && !task.outcome.ok ? { error: task.outcome.error } : {}),
        evidence: { late: true, task: taskEvidence(task) },
      });
    } catch (recording) {
      console.error('Failed to persist late publish-case settlement', {
        recording,
        task: taskEvidence(task),
        previous: evidence(),
      });
    }
  };

  const inspectTermination = (task: Task): void => {
    if (task.actor !== 'exec' || task.outcome === undefined || task.outcome.ok) return;
    const error = task.outcome.error as {
      killed?: boolean;
      termination?: ExecutionTerminationFact;
      exitCode?: number | null;
    };
    task.termination = error.termination;
    if (error.termination?.status !== 'gone' && (error.killed === true || error.termination !== undefined)) {
      task.unconfirmed = new Error('Exec termination is not confirmed gone', { cause: task.outcome.error });
    }
  };

  function register<P>(
    action: () => Promise<P>,
    actor: Actor,
    details: Pick<Task, 'command' | 'args' | 'identity' | 'handle'> = {},
  ): Task<P> {
    const task = {
      id: ++nextTaskId,
      actor,
      ...details,
    } as Task<P>;
    const promise = observe(action);
    Object.assign(task, { promise });
    tasks.add(task);
    void promise.then(outcome => {
      task.outcome = outcome;
      inspectTermination(task);
      if (finalized) persistLate(task);
    });
    return task;
  }

  const throwIfStopped = (): void => {
    if (externalAbort !== undefined) throw externalAbort;
    controller.signal.throwIfAborted();
    if (sealed) throw new Error('Publish case is sealed; no new work may start');
  };

  const releaseB = (): void => {
    if (bReleased) return;
    bReleased = true;
    wakeReleased();
  };

  const seal = (): void => {
    if (sealed) return;
    sealed = true;
    releaseB();
    wakeStopped();
  };

  const controlledExec: typeof exec = async (command, args, execOptions) => {
    throwIfStopped();
    const signal = execOptions.signal === undefined ? controller.signal
      : AbortSignal.any([controller.signal, execOptions.signal]);
    controller.signal.throwIfAborted();
    const handle = startExec(command, args, { ...execOptions, signal });
    const task = register(() => handle.promise, 'exec', {
      command,
      args,
      identity: handle.identity,
      handle,
    });
    return unwrap(await task.promise);
  };

  const owned: PublishCase = {
    dir: resource.dir,
    exec: controlledExec,
    startB(action) {
      if (bTask !== undefined) throw new Error('B may only be started once');
      throwIfStopped();
      bTask = register(action, 'B');
    },
    async waitForBArrival() {
      if (bTask === undefined) throw new Error('B has not been started');
      const winner = await Promise.race([
        arrived.then(() => 'arrived' as const),
        stopped.then(() => 'stopped' as const),
        bTask!.promise.then(() => 'settled' as const),
      ]);
      if (bArrived) return;
      if (externalAbort !== undefined) throw externalAbort;
      if (winner === 'stopped') throw new Error('Publish case stopped before B arrived');
      const outcome = bTask.outcome;
      if (outcome !== undefined && !outcome.ok) throw outcome.error;
      throw new Error('B settled successfully before reaching the publish barrier');
    },
    async pauseB() {
      throwIfStopped();
      bArrived = true;
      wakeArrived();
      await Promise.race([released, stopped]);
      throwIfStopped();
    },
    releaseB,
    async resultB() {
      if (bTask === undefined) throw new Error('B has not been started');
      const outcome = await bTask.promise;
      bResultRead = true;
      return unwrap(outcome);
    },
  };

  const addError = (errors: unknown[], error: unknown): void => {
    if (!errors.includes(error)) errors.push(error);
  };

  const recordFailure = (errors: unknown[], code: string): never => {
    const primary = combine(errors);
    try {
      resource.retention.retain({ code, error: primary, evidence: evidence() });
    } catch (recording) {
      throw combine([...errors, recording]);
    }
    throw primary;
  };

  const drain = async (errors: unknown[]): Promise<void> => {
    const pending = [...tasks].filter(task => task.outcome === undefined);
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'deadline'>(resolve => {
      timer = setTimeout(() => resolve('deadline'), options.drainMs ?? PUBLISH_CASE_DRAIN_MS);
    });
    try {
      const result = await Promise.race([
        Promise.all(pending.map(task => task.promise)).then(() => 'settled' as const),
        deadline,
      ]);
      if (result === 'deadline') {
        addError(errors, new Error('Publish case drain deadline exceeded', {
          cause: { pending: pending.filter(task => task.outcome === undefined).map(taskEvidence) },
        }));
        for (const task of pending) {
          if (task.outcome === undefined && task.handle !== undefined) {
            try { task.handle.detach(); } catch (error) {
              task.unconfirmed = new Error('Failed to detach an unconfirmed exec', { cause: error });
            }
          }
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const finalizeInternal = async (): Promise<T> => {
    const errors: unknown[] = [];
    const initialBody = bodyTask?.outcome;
    if (initialBody !== undefined && !initialBody.ok) addError(errors, initialBody.error);
    if (externalAbort !== undefined) addError(errors, externalAbort);
    if (initialBody === undefined) {
      addError(errors, new Error('Publish case finalized before its body settled'));
    } else if (initialBody.ok) {
      if (bTask !== undefined && !bResultRead) addError(errors, new Error('B result was not consumed'));
      const pending = [...tasks].filter(task => task !== bodyTask && task.outcome === undefined);
      if (pending.length > 0) {
        addError(errors, new Error('Publish case body returned with pending tasks', {
          cause: { pending: pending.map(taskEvidence) },
        }));
      }
    }

    seal();
    if (errors.length > 0 && !controller.signal.aborted) {
      controller.abort(externalAbort ?? combine(errors));
    }
    await drain(errors);

    const finalBody = bodyTask?.outcome;
    if (finalBody !== undefined && !finalBody.ok) addError(errors, finalBody.error);
    if (bTask?.outcome !== undefined && !bTask.outcome.ok) addError(errors, bTask.outcome.error);
    for (const task of tasks) {
      if (task.unconfirmed !== undefined) addError(errors, task.unconfirmed);
    }

    if (errors.length > 0) {
      const hasUnconfirmed = [...tasks].some(task => task.outcome === undefined || task.unconfirmed !== undefined);
      return recordFailure(errors, hasUnconfirmed ? 'unconfirmed_process_group' : 'test_failed');
    }
    if (finalBody === undefined || !finalBody.ok) {
      return recordFailure([new Error('Publish case has no successful body result')], 'test_failed');
    }

    let directoryRemoved = false;
    try {
      fs.rmSync(resource.dir, { recursive: true, force: true });
      if (fs.existsSync(resource.dir)) throw new Error(`Publish case directory still exists: ${resource.dir}`);
      directoryRemoved = true;
      untrackTempDir(resource.dir);
      resource.retention.complete();
      return finalBody.value;
    } catch (error) {
      if (directoryRemoved) {
        try {
          resource.retention.retain({
            code: 'completion_failed',
            error,
            evidence: { directoryRemoved, publication: 'complete_failed' },
          });
        } catch (recording) {
          throw combine([error, recording]);
        }
        throw error;
      }
      try {
        resource.retention.retain({
          code: 'cleanup_failed',
          error,
          evidence: { ...evidence(), directoryRemoved },
        });
      } catch (recording) {
        throw combine([error, recording]);
      }
      throw error;
    }
  };

  const finalizer = (): Promise<Outcome<T>> => {
    if (finalizerPromise === undefined) {
      finalizerPromise = observe(finalizeInternal);
      void finalizerPromise.then(outcome => {
        finalized = true;
        context.signal.removeEventListener('abort', onAbort);
        resolveCompletion(outcome);
      });
    }
    return finalizerPromise;
  };

  const onAbort = (): void => {
    if (externalAbort === undefined) externalAbort = abortReason(context.signal);
    seal();
    if (!controller.signal.aborted) controller.abort(externalAbort);
    // A synchronous identity callback may abort while startExec is returning.
    // Let controlledExec register that already-created handle before draining.
    queueMicrotask(() => { void finalizer(); });
  };

  context.onTestFinished(async () => {
    const outcome = await finalizer();
    if (!reported && !outcome.ok) throw outcome.error;
  });
  context.signal.addEventListener('abort', onAbort, { once: true });
  if (context.signal.aborted) onAbort();
  else bodyTask = register(() => body(owned), 'body');

  if (bodyTask === undefined) void finalizer();
  else void bodyTask.promise.then(() => finalizer());
  const outcome = await completion;
  reported = true;
  return unwrap(outcome);
}
