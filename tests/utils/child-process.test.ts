import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ChildProcessLifecycleError,
  ChildProcessTimeoutError,
  type ChildProcessFailureDetails,
  type ChildProcessTimers,
  runChildProcess,
  withCleanupPreservingError,
} from './child-process.js';
import { getRunRoot } from './run-root.js';
import { WAIT_FOR_DEFAULT_POLL_MS, WAIT_FOR_DEFAULT_BUDGET_MS } from '../helpers/test-timeouts.js';
import { PROCESS_EXEC_DEFAULT_TIMEOUT_MS, PROCESS_EXEC_TIMEOUT_MIN_MS } from '../../src/foundation/process-exec/constants.js';
import { createTrackedTempDir, cleanupTempDir, untrackTempDir } from './temp.js';
import { inspectRetention } from './resource-retention.js';

const NOMINAL_KILL_GRACE_MS = 2_000;
const NOMINAL_EXIT_CONFIRM_MS = 1_500;
const HANDSHAKE_TIMEOUT_MS = 6_000;

interface ScheduledTimer {
  id: number;
  delayMs: number;
  callback: () => void;
}

function createControlledTimers() {
  let nextId = 1;
  const scheduled = new Map<number, ScheduledTimer>();
  const waiters = new Set<() => void>();

  const notify = (): void => {
    for (const waiter of [...waiters]) waiter();
  };

  const timers: ChildProcessTimers = {
    setTimeout(callback, delayMs) {
      const id = nextId++;
      scheduled.set(id, { id, delayMs, callback });
      notify();
      return id;
    },
    clearTimeout(handle) {
      if (typeof handle === 'number') scheduled.delete(handle);
    },
  };

  const findByDelay = (delayMs: number): ScheduledTimer | undefined => {
    for (const entry of scheduled.values()) {
      if (entry.delayMs === delayMs) return entry;
    }
    return undefined;
  };

  const waitForScheduled = (delayMs: number, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<void> => {
    if (findByDelay(delayMs)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => {
        waiters.delete(onSchedule);
        reject(new Error(`Timer with delay ${delayMs}ms was not scheduled within ${timeoutMs}ms`));
      }, timeoutMs);
      const onSchedule = (): void => {
        if (!findByDelay(delayMs)) return;
        clearTimeout(guard);
        waiters.delete(onSchedule);
        resolve();
      };
      waiters.add(onSchedule);
    });
  };

  const fireByDelay = (delayMs: number): void => {
    const entry = findByDelay(delayMs);
    if (!entry) throw new Error(`No active timer scheduled for delay ${delayMs}ms`);
    scheduled.delete(entry.id);
    entry.callback();
  };

  return { timers, waitForScheduled, fireByDelay };
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function captureFailure(run: Promise<unknown>): Promise<unknown> {
  return run.then(() => undefined, (error: unknown) => error);
}

function injectedLifecycleFailure(
  options: { pid?: number; directChild?: 'exited' | 'unconfirmed'; reason?: 'timeout' | 'cancelled' } = {},
): ChildProcessLifecycleError {
  const directChild = options.directChild ?? 'unconfirmed';
  const details = {
    command: process.execPath,
    args: [],
    pid: Object.hasOwn(options, 'pid') ? options.pid : 123,
    status: directChild === 'exited' ? 0 : null,
    signal: null,
    stdout: '',
    stderr: '',
    errors: [],
    directChild: directChild === 'exited'
      ? { state: 'exited', status: 0, signal: null }
      : { state: 'unconfirmed' },
    stdio: directChild === 'exited' ? 'detached' : 'closed',
    outputTruncated: directChild === 'exited',
    outputTruncatedAt: null,
    reason: options.reason ?? 'timeout',
    timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
    killGraceMs: NOMINAL_KILL_GRACE_MS,
    exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
    killSignals: [],
    killAttempts: [],
    killErrors: [],
    cleanup: directChild === 'exited' ? 'detached' : 'closed',
    resourceEvidence: { state: 'not_required', reason: 'pid_unavailable' },
  } as ChildProcessFailureDetails;
  return new ChildProcessLifecycleError(details, new Error('injected lifecycle failure'));
}

function isOwnedProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function waitForOwnedProcessExit(pid: number, timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isOwnedProcessAlive(pid)) {
    if (Date.now() >= deadline) throw new Error(`Owned process ${pid} did not exit within ${timeoutMs}ms`);
    await delay(WAIT_FOR_DEFAULT_POLL_MS);
  }
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) throw new Error(`File ${filePath} was not ready within ${timeoutMs}ms`);
    await delay(WAIT_FOR_DEFAULT_POLL_MS);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('test child process lifecycle', () => {
  it('preserves normal business result fields and close evidence', async () => {
    const result = await runChildProcess(
      process.execPath,
      ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 7;'],
      { timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS },
    );

    expect(result).toMatchObject({
      status: 7,
      signal: null,
      stdout: 'out',
      stderr: 'err',
      directChild: { state: 'exited', status: 7, signal: null },
      stdio: 'closed',
      outputTruncated: false,
      outputTruncatedAt: null,
      errors: [],
    });
  });

  it('preserves timeout cause and TERM/exit/close evidence', async () => {
    const fixtureDir = await createTrackedTempDir('child-timeout-');
    const readyPath = path.join(fixtureDir, 'ready');
    const controlled = createControlledTimers();
    try {
      const runPromise = captureFailure(runChildProcess(
        process.execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, ${PROCESS_EXEC_TIMEOUT_MIN_MS})`,
          readyPath,
        ],
        {
          timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
          killGraceMs: NOMINAL_KILL_GRACE_MS,
          exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
          timers: controlled.timers,
        },
      ));
      await waitForFile(readyPath, HANDSHAKE_TIMEOUT_MS);
      controlled.fireByDelay(PROCESS_EXEC_DEFAULT_TIMEOUT_MS);
      const failure = await runPromise;

      expect(failure).toBeInstanceOf(ChildProcessTimeoutError);
      if (!(failure instanceof ChildProcessTimeoutError)) throw new Error('expected ChildProcessTimeoutError');
      expect(failure.cause).toMatchObject({ code: 'ETIMEDOUT', syscall: 'spawn' });
      expect(failure.details).toMatchObject({
        reason: 'timeout',
        timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
        status: null,
        signal: 'SIGTERM',
        directChild: { state: 'exited', status: null, signal: 'SIGTERM' },
        stdio: 'closed',
        cleanup: 'closed',
        outputTruncated: false,
        resourceEvidence: { state: 'not_required', reason: 'exit_confirmed' },
      });
      expect(failure.details.pid).toEqual(expect.any(Number));
      expect(failure.details.killSignals).toContain('SIGTERM');
      expect(failure.message).toContain(`pid=${failure.details.pid}`);
      expect(failure.message).toContain(`timeoutMs=${PROCESS_EXEC_DEFAULT_TIMEOUT_MS}`);
    } finally {
      await cleanupTempDir(fixtureDir);
    }
  });

  it('does not spawn for a pre-cancelled signal', async () => {
    const controller = new AbortController();
    const cause = new Error('cancel before spawn');
    controller.abort(cause);
    const missingCommand = path.join(getRunRoot()!, `not-spawned-${randomUUID()}`);

    const failure = await captureFailure(runChildProcess(missingCommand, [], {
      timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
      signal: controller.signal,
    }));

    expect(failure).toBeInstanceOf(ChildProcessLifecycleError);
    if (!(failure instanceof ChildProcessLifecycleError)) throw new Error('expected lifecycle failure');
    expect(failure).not.toBeInstanceOf(ChildProcessTimeoutError);
    expect(failure.details.reason).toBe('cancelled');
    expect(failure.details.pid).toBeUndefined();
    expect(failure.details.killAttempts).toEqual([]);
    expect(failure.details.resourceEvidence).toEqual({ state: 'not_required', reason: 'pid_unavailable' });
    expect(failure.cause).toBe(cause);
  });

  it('locks cancellation as the first reason and joins a running child', async () => {
    const controller = new AbortController();
    const cause = new Error('cancel running child');
    const fixtureDir = await createTrackedTempDir('child-cancellation-');
    const readyPath = path.join(fixtureDir, 'ready');
    const controlled = createControlledTimers();
    try {
      const runPromise = captureFailure(runChildProcess(
        process.execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, ${PROCESS_EXEC_TIMEOUT_MIN_MS})`,
          readyPath,
        ],
        {
          timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
          killGraceMs: NOMINAL_KILL_GRACE_MS,
          exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
          signal: controller.signal,
          timers: controlled.timers,
        },
      ));
      await waitForFile(readyPath, HANDSHAKE_TIMEOUT_MS);
      controller.abort(cause);
      const failure = await runPromise;

      expect(failure).toBeInstanceOf(ChildProcessLifecycleError);
      if (!(failure instanceof ChildProcessLifecycleError)) throw new Error('expected lifecycle failure');
      expect(failure.details).toMatchObject({
        reason: 'cancelled',
        signal: 'SIGTERM',
        directChild: { state: 'exited', signal: 'SIGTERM' },
        stdio: 'closed',
      });
      expect(failure.cause).toBe(cause);
    } finally {
      await cleanupTempDir(fixtureDir);
    }
  });

  it('escalates to SIGKILL only when the direct child ignores SIGTERM', async () => {
    const fixtureDir = await createTrackedTempDir('child-escalation-');
    const readyPath = path.join(fixtureDir, 'ready');
    const sigtermPath = path.join(fixtureDir, 'sigterm');
    const controlled = createControlledTimers();
    const childSource = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => { fs.writeFileSync(process.argv[2], 'ignored'); });
      fs.writeFileSync(process.argv[1], 'ready');
      setInterval(() => {}, ${PROCESS_EXEC_TIMEOUT_MIN_MS});
    `;
    try {
      const runPromise = captureFailure(runChildProcess(
        process.execPath,
        ['-e', childSource, readyPath, sigtermPath],
        {
          timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
          killGraceMs: NOMINAL_KILL_GRACE_MS,
          exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
          timers: controlled.timers,
        },
      ));
      await waitForFile(readyPath, HANDSHAKE_TIMEOUT_MS);
      controlled.fireByDelay(PROCESS_EXEC_DEFAULT_TIMEOUT_MS);
      await waitForFile(sigtermPath, HANDSHAKE_TIMEOUT_MS);
      await controlled.waitForScheduled(NOMINAL_KILL_GRACE_MS);
      controlled.fireByDelay(NOMINAL_KILL_GRACE_MS);
      const failure = await runPromise;

      expect(failure).toBeInstanceOf(ChildProcessTimeoutError);
      if (!(failure instanceof ChildProcessTimeoutError)) throw new Error('expected ChildProcessTimeoutError');
      expect(failure.details.killAttempts.map(attempt => attempt.signal)).toEqual(['SIGTERM', 'SIGKILL']);
      expect(failure.details.signal).toBe('SIGKILL');
      expect(failure.details.directChild).toEqual({ state: 'exited', status: null, signal: 'SIGKILL' });
    } finally {
      await cleanupTempDir(fixtureDir);
    }
  });

  it('retains a false kill result while observing the real child exit', async () => {
    const originalKill = ChildProcess.prototype.kill;
    vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(
      function (this: ChildProcess, signal?: NodeJS.Signals | number): boolean {
        const sent = originalKill.call(this, signal);
        return signal === 'SIGTERM' ? false : sent;
      },
    );

    const fixtureDir = await createTrackedTempDir('child-false-kill-');
    const readyPath = path.join(fixtureDir, 'ready');
    const controlled = createControlledTimers();
    try {
      const runPromise = captureFailure(runChildProcess(
        process.execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, ${PROCESS_EXEC_TIMEOUT_MIN_MS})`,
          readyPath,
        ],
        {
          timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
          killGraceMs: NOMINAL_KILL_GRACE_MS,
          exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
          timers: controlled.timers,
        },
      ));
      await waitForFile(readyPath, HANDSHAKE_TIMEOUT_MS);
      controlled.fireByDelay(PROCESS_EXEC_DEFAULT_TIMEOUT_MS);
      const failure = await runPromise;

      expect(failure).toBeInstanceOf(ChildProcessTimeoutError);
      if (!(failure instanceof ChildProcessTimeoutError)) throw new Error('expected ChildProcessTimeoutError');
      expect(failure.details.killAttempts[0]).toEqual({ signal: 'SIGTERM', sent: false });
      expect(failure.details.killSignals).not.toContain('SIGTERM');
      expect(failure.details.directChild.state).toBe('exited');
    } finally {
      await cleanupTempDir(fixtureDir);
    }
  });

  it('retains a thrown kill error without replacing the timeout cause', async () => {
    const originalKill = ChildProcess.prototype.kill;
    const killFailure = new Error('injected kill failure');
    vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(
      function (this: ChildProcess, signal?: NodeJS.Signals | number): boolean {
        const sent = originalKill.call(this, signal);
        if (signal === 'SIGTERM') throw killFailure;
        return sent;
      },
    );

    const fixtureDir = await createTrackedTempDir('child-thrown-kill-');
    const readyPath = path.join(fixtureDir, 'ready');
    const controlled = createControlledTimers();
    try {
      const runPromise = captureFailure(runChildProcess(
        process.execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, ${PROCESS_EXEC_TIMEOUT_MIN_MS})`,
          readyPath,
        ],
        {
          timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
          killGraceMs: NOMINAL_KILL_GRACE_MS,
          exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
          timers: controlled.timers,
        },
      ));
      await waitForFile(readyPath, HANDSHAKE_TIMEOUT_MS);
      controlled.fireByDelay(PROCESS_EXEC_DEFAULT_TIMEOUT_MS);
      const failure = await runPromise;

      expect(failure).toBeInstanceOf(ChildProcessTimeoutError);
      if (!(failure instanceof ChildProcessTimeoutError)) throw new Error('expected ChildProcessTimeoutError');
      expect(failure.details.killAttempts[0]).toEqual({ signal: 'SIGTERM', sent: false, error: killFailure });
      expect(failure.details.killError).toBe(killFailure);
      expect(failure.details.killErrors).toEqual([killFailure]);
      expect(failure.cause).toMatchObject({ code: 'ETIMEDOUT' });
    } finally {
      await cleanupTempDir(fixtureDir);
    }
  });

  it('detaches descendant-held stdio at the confirmation budget and reaps the released probe', async () => {
    const fixtureDir = await createTrackedTempDir('child-descendant-');
    const readyPath = path.join(fixtureDir, 'ready');
    const pidPath = path.join(fixtureDir, 'pid');
    const releasePath = path.join(fixtureDir, 'release');
    const exitedPath = path.join(fixtureDir, 'exited');
    const controlled = createControlledTimers();
    const descendantSource = `
      const fs = require('node:fs');
      const [releasePath, exitedPath] = process.argv.slice(1);
      process.send?.('ready');
      const releasePoll = setInterval(() => {
        if (!fs.existsSync(releasePath)) return;
        clearInterval(releasePoll);
        fs.writeFileSync(exitedPath, 'exited');
        process.exit(0);
      }, ${WAIT_FOR_DEFAULT_POLL_MS});
    `;
    const parentSource = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const [readyPath, pidPath, releasePath, exitedPath] = process.argv.slice(1);
      const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(descendantSource)}, releasePath, exitedPath], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      function publishPid(target) {
        try {
          const temporary = target + '.' + process.pid + '.tmp';
          fs.writeFileSync(temporary, String(descendant.pid), { flag: 'wx' });
          fs.renameSync(temporary, target);
        } catch (primary) {
          try {
            if (!descendant.kill('SIGKILL')) {
              throw new Error('Could not stop the descendant after PID publication failed');
            }
          } catch (cleanup) {
            throw new AggregateError([primary, cleanup], 'PID publication and stop failed', { cause: primary });
          }
          throw primary;
        }
      }
      if (descendant.pid !== undefined) publishPid(pidPath);
      descendant.on('message', message => {
        if (message === 'ready') {
          process.stdout.write('descendant-ready:' + descendant.pid + '\\n', () => {
            publishPid(readyPath);
          });
        }
      });
      setInterval(() => {}, ${PROCESS_EXEC_TIMEOUT_MIN_MS});
    `;
    let descendantPid: number | undefined;
    const readOwnedPid = (): number => {
      const raw = fs.readFileSync(pidPath, 'utf8');
      const pid = Number(raw);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || String(pid) !== raw) {
        throw new Error('Invalid descendant PID at ' + pidPath + ': ' + JSON.stringify(raw));
      }
      return pid;
    };
    try {
      const runPromise = captureFailure(runChildProcess(
        process.execPath,
        ['-e', parentSource, readyPath, pidPath, releasePath, exitedPath],
        {
          timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
          killGraceMs: NOMINAL_KILL_GRACE_MS,
          exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
          timers: controlled.timers,
        },
      ));
      await waitForFile(readyPath, HANDSHAKE_TIMEOUT_MS);
      const firstRead = (() => {
        try { return { ok: true, raw: fs.readFileSync(readyPath, 'utf8') } as const; }
        catch (error) { return { ok: false, error } as const; }
      })();
      controlled.fireByDelay(PROCESS_EXEC_DEFAULT_TIMEOUT_MS);
      await controlled.waitForScheduled(NOMINAL_EXIT_CONFIRM_MS);
      await new Promise<void>(resolve => setImmediate(resolve));
      controlled.fireByDelay(NOMINAL_EXIT_CONFIRM_MS);
      const failure = await runPromise;
      if (!firstRead.ok) throw firstRead.error;
      descendantPid = readOwnedPid();
      expect(firstRead.raw).toBe(String(descendantPid));

      expect(failure).toBeInstanceOf(ChildProcessTimeoutError);
      if (!(failure instanceof ChildProcessTimeoutError)) throw new Error('expected ChildProcessTimeoutError');
      expect(failure.details.directChild).toEqual({ state: 'exited', status: null, signal: 'SIGTERM' });
      expect(failure.details.stdio).toBe('detached');
      expect(failure.details.outputTruncated).toBe(true);
      expect(failure.details.outputTruncatedAt).toEqual(expect.any(String));
      expect(failure.details.stdout).toContain('descendant-ready:' + descendantPid + '\n');
      expect(isOwnedProcessAlive(descendantPid)).toBe(true);

      fs.writeFileSync(releasePath, 'go');
      await waitForFile(exitedPath, HANDSHAKE_TIMEOUT_MS);
      await waitForOwnedProcessExit(descendantPid);
    } finally {
      if (descendantPid === undefined && fs.existsSync(pidPath)) {
        descendantPid = readOwnedPid();
      }
      if (descendantPid && isOwnedProcessAlive(descendantPid)) {
        process.kill(descendantPid, 'SIGKILL');
      }
      if (descendantPid) await waitForOwnedProcessExit(descendantPid);
      await cleanupTempDir(fixtureDir);
    }
  });

  it('reports spawn failure as a structured first reason', async () => {
    const missingCommand = path.join(getRunRoot()!, `missing-executable-${randomUUID()}`);
    const failure = await captureFailure(runChildProcess(missingCommand, [], {
      timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
      exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
    }));

    expect(failure).toBeInstanceOf(ChildProcessLifecycleError);
    if (!(failure instanceof ChildProcessLifecycleError)) throw new Error('expected lifecycle failure');
    expect(failure.details).toMatchObject({
      reason: 'spawn_error',
      pid: undefined,
      directChild: { state: 'unconfirmed' },
      stdio: 'closed',
      resourceEvidence: { state: 'not_required', reason: 'pid_unavailable' },
    });
    expect(failure.cause).toMatchObject({ code: 'ENOENT' });
    expect(failure.details.errors).toHaveLength(1);
  });

  it('fails retention begin before spawn and never starts the protected operation', async () => {
    const originalRunRoot = process.env.CHESTNUT_RUN_ROOT;
    const missingRunRoot = path.join(getRunRoot()!, `missing-run-root-${randomUUID()}`);
    const handshake = path.join(getRunRoot()!, `unexpected-spawn-${randomUUID()}`);
    process.env.CHESTNUT_RUN_ROOT = missingRunRoot;
    try {
      const failure = await captureFailure(runChildProcess(
        process.execPath,
        ['-e', `require('node:fs').writeFileSync(${JSON.stringify(handshake)}, 'started')`],
        {
          timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
          killGraceMs: NOMINAL_KILL_GRACE_MS,
          exitConfirmMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
        },
      ));

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('Cannot begin direct-child retention before spawn');
      expect((failure as Error).cause).toMatchObject({
        name: 'RetentionWriteError',
        publication: 'not_published',
        path: path.join(missingRunRoot, 'test-resource-failures.jsonl'),
      });
      expect(fs.existsSync(handshake)).toBe(false);
    } finally {
      if (originalRunRoot === undefined) delete process.env.CHESTNUT_RUN_ROOT;
      else process.env.CHESTNUT_RUN_ROOT = originalRunRoot;
    }
  });

  it.each(['direct', 'aggregate', 'cause', 'cyclic'])(
    'preserves caller cleanup for an unconfirmed child in a %s error chain',
    async shape => {
      const primary = injectedLifecycleFailure();
      const cyclicA = new Error('cyclic A');
      const cyclicB = new Error('cyclic B');
      (cyclicA as { cause?: unknown }).cause = cyclicB;
      (cyclicB as { cause?: unknown }).cause = cyclicA;
      const failure = shape === 'direct' ? primary
        : shape === 'aggregate' ? new AggregateError([primary])
        : shape === 'cause' ? new Error('outer', { cause: primary })
        : new AggregateError([cyclicA, primary]);
      let cleanupCalls = 0;
      const observed = await captureFailure(withCleanupPreservingError(
        async () => { throw failure; },
        async () => { cleanupCalls += 1; },
      ));
      expect(observed).toBe(failure);
      expect(cleanupCalls).toBe(0);
    },
  );

  it.each(['no_pid', 'exited_detached', 'ordinary', 'cyclic_ordinary'])(
    'runs cleanup once when no started child is unconfirmed (%s)',
    async shape => {
      const cyclicA = new Error('ordinary cyclic A');
      const cyclicB = new Error('ordinary cyclic B');
      (cyclicA as { cause?: unknown }).cause = cyclicB;
      (cyclicB as { cause?: unknown }).cause = cyclicA;
      const failure = shape === 'no_pid' ? injectedLifecycleFailure({ pid: undefined })
        : shape === 'exited_detached' ? injectedLifecycleFailure({ directChild: 'exited' })
        : shape === 'cyclic_ordinary' ? cyclicA
        : new Error('ordinary assertion failure');
      let cleanupCalls = 0;
      const observed = await captureFailure(withCleanupPreservingError(
        async () => { throw failure; },
        async () => { cleanupCalls += 1; },
      ));
      expect(observed).toBe(failure);
      expect(cleanupCalls).toBe(1);
    },
  );

  it('keeps a real fixture and marker until an unconfirmed owned child is reaped', async () => {
    const fixtureDir = await createTrackedTempDir('unconfirmed-caller-fixture-');
    const evidenceRoot = await createTrackedTempDir('unconfirmed-caller-evidence-');
    const readyPath = path.join(fixtureDir, 'ready');
    const controlled = createControlledTimers();
    const originalRunRoot = process.env.CHESTNUT_RUN_ROOT;
    process.env.CHESTNUT_RUN_ROOT = evidenceRoot;
    vi.spyOn(ChildProcess.prototype, 'kill').mockReturnValue(false);
    let childPid: number | undefined;
    try {
      const runPromise = captureFailure(withCleanupPreservingError(
        () => runChildProcess(
          process.execPath,
          [
            '-e',
            `require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, ${PROCESS_EXEC_TIMEOUT_MIN_MS})`,
            readyPath,
          ],
          {
            timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
            killGraceMs: NOMINAL_KILL_GRACE_MS,
            exitConfirmMs: NOMINAL_EXIT_CONFIRM_MS,
            timers: controlled.timers,
          },
        ),
        () => cleanupTempDir(fixtureDir),
      ));
      await waitForFile(readyPath, HANDSHAKE_TIMEOUT_MS);
      controlled.fireByDelay(PROCESS_EXEC_DEFAULT_TIMEOUT_MS);
      await controlled.waitForScheduled(NOMINAL_KILL_GRACE_MS);
      controlled.fireByDelay(NOMINAL_KILL_GRACE_MS);
      await controlled.waitForScheduled(NOMINAL_EXIT_CONFIRM_MS);
      controlled.fireByDelay(NOMINAL_EXIT_CONFIRM_MS);
      const failure = await runPromise;

      expect(failure).toBeInstanceOf(ChildProcessTimeoutError);
      if (!(failure instanceof ChildProcessTimeoutError)) throw new Error('expected timeout');
      childPid = failure.details.pid;
      expect(failure.details.directChild).toEqual({ state: 'unconfirmed' });
      expect(failure.details.resourceEvidence).toEqual({
        state: 'recorded',
        path: path.join(evidenceRoot, 'test-resource-failures.jsonl'),
      });
      expect(fs.existsSync(fixtureDir)).toBe(true);
      expect(fs.existsSync(path.join(evidenceRoot, 'test-resource-failures.jsonl'))).toBe(true);
      expect(inspectRetention(evidenceRoot)).toMatchObject({
        kind: 'preserve',
        reasons: ['unconfirmed_direct_child'],
      });
    } finally {
      vi.restoreAllMocks();
      if (originalRunRoot === undefined) delete process.env.CHESTNUT_RUN_ROOT;
      else process.env.CHESTNUT_RUN_ROOT = originalRunRoot;
      if (!childPid && fs.existsSync(readyPath)) childPid = Number(fs.readFileSync(readyPath, 'utf8'));
      if (childPid && isOwnedProcessAlive(childPid)) process.kill(childPid, 'SIGKILL');
      if (childPid) await waitForOwnedProcessExit(childPid);
      await cleanupTempDir(fixtureDir);
      fs.rmSync(evidenceRoot, { recursive: true, force: true });
      untrackTempDir(evidenceRoot);
    }
  });

  it('retains the original failure when cleanup also fails', async () => {
    const original = new Error('original child failure');
    const cleanup = new Error('cleanup failure');
    const failure = await captureFailure(withCleanupPreservingError(
      async () => { throw original; },
      async () => { throw cleanup; },
    ));

    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('expected AggregateError');
    expect(failure.errors).toEqual([original, cleanup]);
    expect(failure.cause).toBe(original);
  });
});
