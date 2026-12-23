import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { WatcherFactory } from '../../../src/foundation/file-watcher/index.js';
import { waitForPathExists } from '../../helpers/wait-for-file.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../../helpers/test-timeouts.js';
import { PROCESS_EXEC_DEFAULT_TIMEOUT_MS } from '../../../src/foundation/process-exec/constants.js';
import { DEFAULT_TEST_CHILD_EXIT_CONFIRM_MS } from '../../utils/child-process.js';

export type Terminal = { code: number | null; signal: NodeJS.Signals | null };
export type Start = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  markerDir: string;
  /** Test-only override for deliberate readiness-timeout cases; defaults to WAIT_FOR_DEFAULT_BUDGET_MS. */
  readyTimeoutMs?: number;
};
export type Identity = { runId: string; resultDir: string; attemptId: string };
export type LiveOwner = {
  child: ChildProcess;
  identity: Identity;
  finish(expected: Terminal): Promise<void>;
};

type Observed = ReturnType<typeof observe>;

// This is the original owner exit budget used by both integration suites.

function observe(child: ChildProcess) {
  const cancel = new AbortController();
  let exit: Terminal | undefined;
  let close: Terminal | undefined;
  const errors: Error[] = [];
  let stdout = '';
  let stderr = '';
  const fail = (error: Error): void => {
    errors.push(error);
    cancel.abort(error);
  };
  child.on('error', fail);
  child.stdout?.setEncoding('utf8')
    .on('error', fail)
    .on('data', (text: string) => { stdout += text; });
  child.stderr?.setEncoding('utf8')
    .on('error', fail)
    .on('data', (text: string) => { stderr += text; });
  child.once('exit', (code, signal) => {
    exit = { code, signal };
    cancel.abort(new Error(`owner exit ${code} signal ${signal}`));
  });
  const closed = new Promise<Terminal>(resolve => child.once('close', (code, signal) => {
    close = { code, signal };
    cancel.abort(new Error('owner closed before handoff'));
    resolve(close);
  }));
  return {
    signal: cancel.signal,
    closed,
    facts: () => ({ pid: child.pid, exit, close, errors: [...errors], stdout, stderr }),
  };
}

async function bounded<T>(pending: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Exported separately so the controlled watcher-close fault can verify error aggregation. */
export async function waitForStopOwnerReady(
  start: Start,
  observed: Pick<Observed, 'signal'>,
  deadline: number,
  watcherFactory?: WatcherFactory,
): Promise<Identity> {
  for (const name of ['tool-entered', 'owner-ref']) {
    observed.signal.throwIfAborted();
    const file = path.join(start.markerDir, name);
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error(`owner ready timeout ${file}`);
    await waitForPathExists(file, remaining, {
      signal: observed.signal,
      ...(watcherFactory ? { watcherFactory } : {}),
    });
  }
  observed.signal.throwIfAborted();
  const ref = JSON.parse(readFileSync(path.join(start.markerDir, 'owner-ref'), 'utf8')) as Identity;
  if (![ref.runId, ref.attemptId, ref.resultDir].every(value => typeof value === 'string' && value.length > 0)) {
    throw new Error(`invalid owner-ref ${start.markerDir}`);
  }
  return ref;
}

function withDiagnostics(primary: unknown, description: string): Error {
  if (primary instanceof Error) {
    primary.message = `${primary.message}\n${description}`;
    if (primary.stack) primary.stack = `${primary.stack}\n${description}`;
    return primary;
  }
  return new Error(`${String(primary)}\n${description}`, { cause: primary });
}

/**
 * Own one real stop-request owner from spawn through its confirmed terminal close.
 * The body receives the live process only after both readiness markers hand off.
 */
export async function withStopOwner<T>(
  start: Start,
  body: (owner: LiveOwner) => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + (start.readyTimeoutMs ?? WAIT_FOR_DEFAULT_BUDGET_MS);
  let child: ChildProcess;
  try {
    child = spawn(start.command, start.args, {
      cwd: start.cwd,
      env: start.env,
      stdio: 'pipe',
    });
  } catch (cause) {
    const description = [
      'owner before ready',
      start.cwd,
      start.markerDir,
      start.command,
      JSON.stringify(start.args),
      `error=${String(cause)}`,
    ].join('\n');
    throw withDiagnostics(cause, description);
  }

  const observed = observe(child);
  let finished = false;
  let handedOff = false;
  let primary: unknown;
  let failed = false;

  const deliver = async (): Promise<T> => {
    const identity = await waitForStopOwnerReady(start, observed, deadline);
    observed.signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('owner already exited');
    handedOff = true;
    const result = await body({
      child,
      identity,
      finish: async expected => {
        if (finished) throw new Error('owner already confirmed');
        const actual = await bounded(observed.closed, PROCESS_EXEC_DEFAULT_TIMEOUT_MS, 'owner did not close');
        const facts = observed.facts();
        if (!facts.exit || facts.errors.length > 0 || actual.code !== expected.code
          || actual.signal !== expected.signal || facts.exit.code !== actual.code
          || facts.exit.signal !== actual.signal) {
          throw new AggregateError(facts.errors, `owner terminal mismatch ${JSON.stringify(facts)}`);
        }
        finished = true;
      },
    });
    if (!finished) throw new Error('owner terminal not confirmed');
    return result;
  };

  try {
    return await deliver();
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    const cleanupActions: string[] = [];
    let closeConfirmed = observed.facts().close !== undefined;
    if (!finished && !closeConfirmed) {
      const facts = observed.facts();
      if (child.pid !== undefined && !facts.exit && child.exitCode === null && child.signalCode === null) {
        try {
          const sent = child.kill('SIGKILL');
          cleanupActions.push(`kill SIGKILL returned ${sent}`);
          if (!sent) cleanupErrors.push(new Error('owner kill returned false'));
        } catch (error) {
          cleanupActions.push(`kill SIGKILL threw ${String(error)}`);
          cleanupErrors.push(error);
        }
      } else {
        cleanupActions.push('kill not requested (exit observed or pid unavailable)');
      }
      try {
        await bounded(observed.closed, DEFAULT_TEST_CHILD_EXIT_CONFIRM_MS, 'owner close unconfirmed');
        closeConfirmed = true;
      } catch (error) {
        cleanupErrors.push(error);
        cleanupActions.push('owner close unconfirmed; stdout/stderr may be incomplete');
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
    }

    if (failed || cleanupErrors.length > 0) {
      const facts = observed.facts();
      const description = [
        handedOff ? 'owner after handoff' : 'owner before ready',
        start.cwd,
        start.markerDir,
        start.command,
        JSON.stringify(start.args),
        `pid=${facts.pid}`,
        `exit=${JSON.stringify(facts.exit)}`,
        `close=${JSON.stringify(facts.close)}`,
        `abort=${String(observed.signal.reason)}`,
        `closeConfirmed=${closeConfirmed}`,
        `cleanup=${cleanupActions.join('; ') || 'not required'}`,
        ...facts.errors.map(String),
        `stdout=${facts.stdout}`,
        `stderr=${facts.stderr}`,
      ].join('\n');
      if (failed) {
        const first = withDiagnostics(primary, description);
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [first, ...cleanupErrors],
            `${first.message}\ncleanupErrors=${cleanupErrors.map(String).join('\n')}`,
            { cause: first },
          );
        }
        throw first;
      }
      throw new AggregateError(
        cleanupErrors,
        `owner cleanup failed\n${description}\ncleanupErrors=${cleanupErrors.map(String).join('\n')}`,
      );
    }
  }
}
