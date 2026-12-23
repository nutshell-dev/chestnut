// Split from config-repair-session.integration.test.ts in Phase 2374 Step D.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  ConfigRepairSessionError,
  createConfigRepairWorkspace,
  finishConfigRepairCase,
  runConfigRepairSession,
  type ConfigRepairSessionResult,
  type SessionOptions,
} from '../helpers/config-repair-session.js';
import {
  CONTROLLED_ANSWER_WATCHDOG_TEST_TIMEOUT_MS,
  CONTROLLED_GATE_TEST_TIMEOUT_MS,
  CONTROLLED_WATCHDOG_TEST_TIMEOUT_MS,
  DELIBERATE_CLOSE_TIMEOUT_MS,
  DELIBERATE_READY_TIMEOUT_MS,
  DETACHED_CHILD_LIFETIME_MS,
  EXIT_POLL_MS,
  EXIT_WAIT_TIMEOUT_MS,
  EXTERNAL_CONSUMER_TIMEOUT_MS,
  RECLAIM_STALE_AGE_MS,
  captureWithFailingRetentionAppend,
  checkFinishedSession,
  consumeExternalFixture,
  createExternalIsolatedHost,
  createExternalRetentionFixture,
  createIsolatedHost,
  createLatePromptGate,
  createSessionEvidence,
  createSessionTimerController,
  discardControlledWorkspace,
  discardHttpFixtures,
  expectOuterPreserved,
  expectRejectedSession,
  expectSnapshotUnchanged,
  finishIsolatedHosts,
  finishSessionChecks,
  indeterminateTermination,
  isolatedHosts,
  reapControlledSession,
  reapIdentity,
  resetIsolatedRunRoot,
  runOuterTeardown,
  runPendingAnswerSession,
  runUnknownSession,
  snapshotFiles,
  spawnControlledWrapper,
  terminateAfterLatePromptGate,
  useIsolatedRunRoot,
  writeLatePromptGateEvidence,
  type IsolatedHost,
  type LatePromptTerminationFact,
  type SessionAction,
} from '../helpers/config-repair-session-test-utils.js';
import {
  captureExecutionTarget,
  observeExecutionTarget,
  terminateExecutionTarget,
  type ExecutionTargetCapture,
} from '../../src/foundation/process-exec/index.js';
import { inspectRetention } from '../utils/resource-retention.js';
import { cleanupTempDir, untrackTempDir } from '../utils/temp.js';
import { externalGlobalSetupModuleUrl } from '../utils/external-global-setup.js';

beforeEach(context => {
  context.onTestFinished(() => finishIsolatedHosts({
    passed: context.task.result?.state === 'pass',
    errors: context.task.result?.errors ?? [],
    setupFailed: context.task.result === undefined,
  }));
});

afterEach(() => {
  resetIsolatedRunRoot();
});

describe('Phase 2237 Z04 PTY lifecycle regressions', () => {
  it('C02 honors abort after spawn returns but before the ready wait begins', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const controller = new AbortController();
    const primary = new Error('controlled spawn-return listener-window abort');
    let result: ConfigRepairSessionResult | undefined;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        spawnPty: (_command, env, cwd) => {
          const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${DETACHED_CHILD_LIFETIME_MS})`], {
            cwd, env, detached: true, stdio: 'pipe',
          });
          controller.abort(primary);
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(result.ready).toBeUndefined();
      expect(result.wrapper.close.kind).toBe('closed');
    } finally {
      if (result?.wrapper.capture && 'target' in result.wrapper.capture) {
        await reapIdentity(result.wrapper.capture.target);
      }
      if (result?.wrapper.close.kind === 'closed') discardControlledWorkspace(workspace);
    }
  });

  it('C03 handles an asynchronous child error before ready without losing the cause', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled asynchronous child error');
    let result: ConfigRepairSessionResult | undefined;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        spawnPty: (_command, env, cwd) => {
          const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${DETACHED_CHILD_LIFETIME_MS})`], {
            cwd, env, detached: true, stdio: 'pipe',
          });
          queueMicrotask(() => child.emit('error', primary));
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.firstStop).toEqual({ reason: 'PTY wrapper emitted error', cause: primary });
      expect(result.errors).toContainEqual({ operation: 'wrapper.error', error: primary });
      expect(result.ready).toBeUndefined();
      expect(result.wrapper.close.kind).toBe('closed');
    } finally {
      if (result?.wrapper.capture && 'target' in result.wrapper.capture) {
        await reapIdentity(result.wrapper.capture.target);
      }
      if (result?.wrapper.close.kind === 'closed') discardControlledWorkspace(workspace);
    }
  });

  it('C03 records the no-PID fact before a controlled asynchronous spawn error', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        spawnPty: (_command, env, cwd) => {
          const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${DETACHED_CHILD_LIFETIME_MS})`], {
            cwd, env, detached: true, stdio: 'pipe',
          });
          Object.defineProperty(child, 'pid', { value: undefined });
          const fault = Object.assign(new Error('controlled asynchronous spawn ENOENT'), { code: 'ENOENT' });
          queueMicrotask(() => child.emit('error', fault));
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.firstStop?.reason).toBe('PTY wrapper has no process identity');
      expect(result.errors.some(entry => entry.operation === 'wrapper.error'
        && (entry.error as NodeJS.ErrnoException).code === 'ENOENT')).toBe(true);
      expect(result.wrapper.capture).toBeUndefined();
      expect(result.ready).toBeUndefined();
      expect(result.wrapper.close.kind).toBe('closed');
      expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain('ENOENT');
    } finally {
      if (result?.wrapper.close.kind === 'closed') discardControlledWorkspace(workspace);
    }
  });

  it('C03 reports a real child close before any ready file appears', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        spawnPty: (_command, env, cwd) => spawn(process.execPath, ['-e', 'process.exit(0)'], {
          cwd, env, detached: true, stdio: 'pipe',
        }),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.firstStop?.reason).toBe('PTY wrapper closed before publishing a valid ready identity');
      expect(result.firstStop?.cause).toBeInstanceOf(Error);
      expect(result.status).toBe(0);
      expect(result.ready).toBeUndefined();
      expect(result.wrapper.close).toMatchObject({ kind: 'closed', status: 0 });
      expect(fs.existsSync(result.evidencePath)).toBe(true);
    } finally {
      if (result?.wrapper.capture && 'target' in result.wrapper.capture) {
        await reapIdentity(result.wrapper.capture.target);
      }
      if (result?.wrapper.close.kind === 'closed') discardControlledWorkspace(workspace);
    }
  });

  it('C04 times out a missing ready file and independently reaps its sidecar identity', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'no-ready', lifetimeMs: 30_000,
        readyTimeoutMs: DELIBERATE_READY_TIMEOUT_MS,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(failure.cause).toBeInstanceOf(Error);
      expect((failure.cause as Error).message).toContain('ready handshake timed out');
      expect(result.ready).toBeUndefined();
      expect(result.execution.capture).toBeUndefined();
      expect(fs.existsSync(path.join(workspace.root, 'worker-identity.json'))).toBe(true);
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it.each([
    ['bad-ready-json', 'Unexpected end of JSON input'],
    ['bad-ready-schema', 'PTY ready identity failed validation'],
    ['bad-ready-cwd', 'PTY fixture cwd mismatch'],
  ] as const)('C04 rejects %s without signalling its unvalidated ready identity', async (mode, message) => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode, lifetimeMs: 30_000,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(failure.cause).toBeInstanceOf(Error);
      expect((failure.cause as Error).message).toContain(message);
      expect(result.ready).toBeUndefined();
      expect(result.execution.capture).toBeUndefined();
      expect(result.execution.termination).toBeUndefined();
      expect(fs.existsSync(path.join(workspace.root, 'worker-identity.json'))).toBe(true);
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it.each(['gone', 'unknown'] as const)('C06 preserves a gone capture with %s group observation', async observed => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error(`controlled gone capture/${observed} observation`);
    let result: ConfigRepairSessionResult | undefined;
    let captureEvidence: Extract<ExecutionTargetCapture, { kind: 'captured' }>['evidence'] | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        onReady: () => { throw primary; },
        captureTarget: identity => {
          const captured = captureExecutionTarget(identity);
          if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
          captureEvidence = captured.evidence;
          return { kind: 'gone', target: captured.target, evidence: captured.evidence };
        },
        observeTarget: target => {
          if (!captureEvidence) throw new Error('controlled capture evidence was not installed');
          return observed === 'gone'
            ? { kind: 'gone', reason: 'absent', target, evidence: captureEvidence }
            : { kind: 'unknown', reason: 'controlled_unknown_observation', target, evidence: captureEvidence };
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.capture?.kind).toBe('gone');
      expect(result.execution.observation?.kind).toBe(observed);
      expect(result.execution.termination).toBeUndefined();
      expect(result.execution.kind).toBe(observed === 'gone' ? 'gone' : 'unconfirmed');
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it('C08 records observe API throws and still attempts worker termination', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled primary before observe throws');
    const observeFault = new Error('controlled observe API throw');
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        onReady: () => { throw primary; },
        observeTarget: () => { throw observeFault; },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.errors.filter(entry =>
        entry.operation === 'worker_group.observe' && entry.error === observeFault)).toHaveLength(2);
      expect(result.execution.termination?.status).toBe('gone');
      expect(result.execution.kind).toBe('unconfirmed');
      expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain(observeFault.message);
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });


  it('C11 escalates a real ignored SIGTERM to SIGKILL through the PTY receiver', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled stop for ignored TERM');
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'ignore-term', lifetimeMs: 30_000,
        onReady: () => { throw primary; },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.execution.termination).toMatchObject({
        status: 'gone', termSent: true, killSent: true,
      });
      expect(failure.result.execution.kind).toBe('gone');
      expect(fs.existsSync(failure.result.exitedPath)).toBe(false);
    });
  });

  it('C12 retains only the wrapper when the worker is gone and streams close', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled worker-gone wrapper-hold stop');
    let child: ReturnType<typeof spawn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let confirmed = false;
    let original: unknown;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'hold-wrapper', lifetimeMs: 30_000,
        wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
        spawnPty: (command, env, cwd) => {
          child = spawnControlledWrapper(command, env, cwd);
          return child;
        },
        onReady: () => { throw primary; },
        terminateWrapper: async target => indeterminateTermination(target, 'controlled_wrapper_hold'),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.kind).toBe('gone');
      expect(result.execution.termination?.status).toBe('gone');
      const wrapperTarget = result.wrapper.capture && 'target' in result.wrapper.capture
        ? result.wrapper.capture.target : undefined;
      const workerTarget = result.execution.capture && 'target' in result.execution.capture
        ? result.execution.capture.target : undefined;
      expect(wrapperTarget).toBeDefined();
      expect(workerTarget).toBeDefined();
      expect(wrapperTarget?.leaderPid).toBe(child?.pid);
      expect(result.ready?.pid).not.toBe(wrapperTarget?.leaderPid);
      expect(observeExecutionTarget(wrapperTarget!).kind).toBe('alive');
      expect(observeExecutionTarget(workerTarget!).kind).toBe('gone');
      expect(result.wrapper.close).toMatchObject({ kind: 'unconfirmed', reason: 'deadline' });
      expect(result.wrapper.termination?.status).toBe('indeterminate');
      expect(Object.values(result.streams).every(stream => stream.close.kind === 'closed')).toBe(true);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['unconfirmed_wrapper'],
      });
      const evidenceSnapshot = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidenceSnapshot).toContain(primary.message);
      confirmed = true;
    } catch (error) {
      original = error;
      throw error;
    } finally {
      if (result) {
        try {
          await reapControlledSession(workspace, result);
          if (confirmed) discardControlledWorkspace(workspace);
        } catch (cleanup) {
          if (original !== undefined) {
            throw new AggregateError([original, cleanup], 'C12 case and independent reaping failed', { cause: original });
          }
          throw cleanup;
        }
      }
    }
  });

  it('C13 stops on a stdin write callback error without advancing the answer', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled stdin write callback error');
      const failure = await runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'not-written' },
      ], new AbortController().signal, false, {
        mode: 'single-prompt', lifetimeMs: 30_000,
        spawnPty: (command, env, cwd) => {
          const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
          child.stdin.write = ((...args: any[]) => {
            const callback = [...args].reverse().find(arg => typeof arg === 'function') as
              ((error?: Error | null) => void) | undefined;
            queueMicrotask(() => callback?.(primary));
            return true;
          }) as typeof child.stdin.write;
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop).toEqual({ reason: 'PTY stdin write callback failed', cause: primary });
      expect(failure.result.errors).toContainEqual({ operation: 'stdin.write_callback', error: primary });
      expect(failure.message).toContain('answer 0/1');
      expect(failure.result.execution.kind).toBe('gone');
    });
  });

  it('C13 routes a real stdin stream error event through the same cleanup', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled stdin stream error');
      const failure = await runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'must-not-be-written' },
      ], new AbortController().signal, false, {
        mode: 'single-prompt', lifetimeMs: 30_000,
        spawnPty: (command, env, cwd) => {
          const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
          child.stdout.prependOnceListener('data', () => child.stdin.emit('error', primary));
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop).toEqual({ reason: 'PTY stdin emitted error', cause: primary });
      expect(failure.result.errors).toContainEqual({ operation: 'stdin.error', error: primary });
      expect(failure.result.execution.kind).toBe('gone');
      expect(fs.existsSync(path.join(workspace.root, 'input-observed.json'))).toBe(false);
    });
  });

  it('2250 C13 real closed pipe preserves the system write and stream errors', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkFinishedSession(workspace, async remember => {
      let child: ReturnType<typeof spawn> | undefined;
      let writes = 0;
      let writeCallbackError: Error | null | undefined;
      const failure = await expectRejectedSession(() => runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'must-not-arrive' },
      ], new AbortController().signal, false, {
        mode: 'closed-stdin', lifetimeMs: 30_000,
        spawnPty: (command, env, cwd) => {
          child = spawn(command[0], command.slice(1), {
            cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
          });
          const originalWrite = child.stdin.write;
          child.stdin.write = ((...args: any[]) => {
            writes += 1;
            const callbackIndex = args.findIndex(arg => typeof arg === 'function');
            if (callbackIndex >= 0) {
              const originalCallback = args[callbackIndex] as (error?: Error | null) => void;
              args[callbackIndex] = (error?: Error | null) => {
                writeCallbackError = error;
                originalCallback(error);
              };
            }
            return originalWrite.apply(child!.stdin, args);
          }) as typeof child.stdin.write;
          return child;
        },
        onReady: () => {
          if (!child?.send) throw new Error('closed-stdin wrapper has no IPC channel');
          child.send({ type: 'close-input' });
        },
      }), remember);
      const result = failure.result;
      expect(writes).toBeGreaterThan(0);
      expect(writeCallbackError).toBeInstanceOf(Error);
      const systemError = writeCallbackError as NodeJS.ErrnoException;
      expect(['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED']).toContain(systemError.code);
      expect(result.firstStop).toEqual({
        reason: 'PTY stdin write callback failed', cause: writeCallbackError,
      });
      expect(result.errors).toContainEqual({
        operation: 'stdin.write_callback', error: writeCallbackError,
      });
      const streamErrors = result.errors.filter(entry => entry.operation === 'stdin.error');
      expect(streamErrors.length).toBeGreaterThan(0);
      expect(streamErrors.every(entry =>
        (entry.error as NodeJS.ErrnoException).code === systemError.code)).toBe(true);
      expect(failure.message).toContain('answer 0/1');
      expect(result.execution.kind).toBe('gone');
      expect(result.wrapper.observation?.kind).toBe('gone');
      for (const role of ['wrapper', 'worker']) {
        expect(JSON.parse(fs.readFileSync(
          path.join(workspace.root, `${role}-input-closed.json`), 'utf8',
        ))).toEqual({ replacement: 0, characterDevice: true });
      }
      expect(fs.existsSync(path.join(workspace.root, 'input-observed.json'))).toBe(false);
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidence).toContain('stdin.write_callback');
      expect(evidence).toContain('stdin.error');
      expect(evidence).toContain(systemError.code!);
    });
  });

  it('C13 matches a prompt split across stdout chunks and writes exactly one answer', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'split-answer' },
      ], new AbortController().signal, false, {
        mode: 'split-prompt', lifetimeMs: 5_000,
        spawnPty: (command, env, cwd) => {
          const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
          child.stdout.prependOnceListener('data', () => {
            fs.writeFileSync(path.join(cwd, 'release-second-prompt-chunk'), 'release');
          });
          return child;
        },
      });
      expect(result.status).toBe(0);
      expect(result.execution.kind).toBe('gone');
      const input = JSON.parse(
        fs.readFileSync(path.join(workspace.root, 'input-observed.json'), 'utf8'),
      ) as string[];
      expect(input).toHaveLength(1);
      expect(input[0]).toBe('split-answer\n');
    });
  });

  async function verifyOrderedStop(order: 'abort-first' | 'timeout-first'): Promise<void> {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkFinishedSession(workspace, async remember => {
      const controller = new AbortController();
      const primary = new Error(`controlled ${order} abort`);
      const timers = createSessionTimerController(path.join(workspace.root, 'session-timer-events.jsonl'));
      let workerTerminations = 0;
      let wrapperTerminations = 0;
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], controller.signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          scheduleSessionTimer: timers.schedule,
          onReady: () => {
            if (order === 'abort-first') {
              controller.abort(primary);
              expect(timers.fire('work')).toBe(true);
            } else {
              expect(timers.fire('work')).toBe(true);
              controller.abort(primary);
            }
          },
          terminateTarget: async (...args) => {
            workerTerminations += 1;
            return terminateExecutionTarget(...args);
          },
          terminateWrapper: async (...args) => {
            wrapperTerminations += 1;
            return terminateExecutionTarget(...args);
          },
        },
      ), remember);
      const result = failure.result;
      const expectedFirst = order === 'abort-first' ? 'session cancelled by caller' : 'interactive session timed out';
      const expectedLater = order === 'abort-first' ? 'interactive session timed out' : 'session cancelled by caller';
      expect(result.firstStop?.reason).toBe(expectedFirst);
      expect(result.laterStops.some(stop => stop.reason === expectedLater)).toBe(true);
      if (order === 'abort-first') expect(failure.cause).toBe(primary);
      else expect(result.firstStop?.cause).toMatchObject({ message: 'session timeout' });
      expect(timers.entry('work')?.fired).toBe(1);
      expect(workerTerminations).toBe(1);
      expect(wrapperTerminations).toBe(1);
      expect(result.execution.kind).toBe('gone');
      expect(result.wrapper.observation?.kind).toBe('gone');
    });
  }

  it('2250 C14 V02 preserves abort before an effective work timeout', async () => {
    await verifyOrderedStop('abort-first');
  });

  it('2250 C14 V03 preserves an effective work timeout before abort', async () => {
    await verifyOrderedStop('timeout-first');
  });

  it('2250 C14 V04 cancels work during abort cleanup', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkFinishedSession(workspace, async remember => {
      const controller = new AbortController();
      const primary = new Error('controlled cancellation-before-work cleanup');
      const timers = createSessionTimerController(path.join(workspace.root, 'session-timer-events.jsonl'));
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], controller.signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          scheduleSessionTimer: timers.schedule,
          onReady: () => controller.abort(primary),
        },
      ), remember);
      const result = failure.result;
      expect(result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(timers.entry('work')).toMatchObject({ cancelled: true, fired: 0 });
      expect(timers.fire('work')).toBe(false);
      expect(timers.entry('work')?.fired).toBe(0);
      expect(result.laterStops.some(stop => stop.reason === 'interactive session timed out')).toBe(false);
      expect(result.execution.kind).toBe('gone');
      expect(result.wrapper.observation?.kind).toBe('gone');
    });
  });

  it('2250 C14 V05 cancels a pending answer before any real input write', async () => {
    const completed = await runPendingAnswerSession({ scenario: 'answer' });
    expect(completed.writes).toBe(0);
    expect(completed.watchdogActive).toBe(false);
    expect(completed.watchdogEvents.map(event => event.action)).toEqual(['registered', 'cancelled']);
  });

  it('2250 C14 V06 freezes late prompt input but preserves actual output', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkFinishedSession(workspace, async remember => {
      const controller = new AbortController();
      const primary = new Error('controlled late-prompt stop');
      const timers = createSessionTimerController(path.join(workspace.root, 'session-timer-events.jsonl'));
      const terminationFacts: LatePromptTerminationFact[] = [];
      let child: ReturnType<typeof spawn> | undefined;
      let writes = 0;
      let workerTerminations = 0;
      let wrapperTerminations = 0;
      let observedStdout = '';
      const ownedGate = createLatePromptGate();
      const onStdout = (chunk: Buffer | string): void => {
        observedStdout += String(chunk);
        if (observedStdout.includes('LATE_PROMPT>')) ownedGate.settle({ kind: 'observed' });
      };
      const onMessage = (message: { type?: string; message?: string }): void => {
        if (message?.type === 'controlled-input-error') {
          ownedGate.settle({
            kind: 'failed', error: new Error(`controlled IPC forwarding failed: ${message.message}`),
          });
        }
      };
      const onClose = (): void => {
        if (ownedGate.settled?.kind !== 'observed') {
          ownedGate.settle({ kind: 'failed', error: new Error('wrapper closed before late prompt observation') });
        }
      };
      const checkLatePrompt = async (): Promise<void> => {
        const failure = await expectRejectedSession(() => runConfigRepairSession(workspace, [], [
          { prompt: /LATE_PROMPT>/, value: 'late-answer-must-not-be-written' },
        ], controller.signal, false, {
          mode: 'controlled-input', lifetimeMs: 30_000,
          scheduleSessionTimer: timers.schedule,
          spawnPty: (command, env, cwd) => {
            child = spawn(command[0], command.slice(1), {
              cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
            });
            const originalWrite = child.stdin.write;
            child.stdin.write = ((...args: any[]) => {
              writes += 1;
              return originalWrite.apply(child!.stdin, args);
            }) as typeof child.stdin.write;
            child.stdout.on('data', onStdout);
            child.on('message', onMessage);
            child.once('close', onClose);
            return child;
          },
          onReady: () => controller.abort(primary),
          terminateTarget: async target => {
            workerTerminations += 1;
            ownedGate.enter();
            if (!child?.send) {
              ownedGate.settle({ kind: 'failed', error: new Error('controlled-input wrapper has no IPC channel') });
            } else {
              try {
                child.send({ type: 'prompt', value: 'LATE_PROMPT>' }, error => {
                  if (error) ownedGate.settle({ kind: 'failed', error });
                });
              } catch (error) {
                ownedGate.settle({ kind: 'failed', error });
              }
            }
            return terminateAfterLatePromptGate(
              ownedGate, 'worker', target, terminationFacts, terminateExecutionTarget, true,
            );
          },
          terminateWrapper: async target => {
            wrapperTerminations += 1;
            return terminateAfterLatePromptGate(ownedGate, 'wrapper', target, terminationFacts);
          },
        }), remember);
        const result = failure.result;
        expect(ownedGate.settled).toEqual({ kind: 'observed' });
        expect(ownedGate.facts).toEqual([{ kind: 'observed' }]);
        expect(ownedGate.guardStarts).toBe(1);
        expect(ownedGate.entries).toBe(2);
        expect(ownedGate.guardActive).toBe(false);
        expect(result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
        expect(result.stdout).toContain('LATE_PROMPT>');
        expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain('LATE_PROMPT>');
        expect(timers.registrations('answer')).toBe(0);
        expect(timers.fire('answer')).toBe(false);
        expect(writes).toBe(0);
        expect(JSON.parse(fs.readFileSync(
          path.join(workspace.root, 'input-observed.json'), 'utf8',
        ))).toEqual([]);
        expect(workerTerminations).toBe(1);
        expect(wrapperTerminations).toBe(1);
        expect(result.execution.kind).toBe('gone');
        expect(result.wrapper.observation?.kind).toBe('gone');
        expect(terminationFacts).toHaveLength(2);
        expect(terminationFacts.every(fact => fact.outcome?.status === 'gone')).toBe(true);
      };
      const closeGate: SessionAction[] = [
        () => { ownedGate.finish(); },
        () => { child?.stdout?.off('data', onStdout); },
        () => { child?.off('message', onMessage); },
        () => { child?.off('close', onClose); },
      ];
      await finishSessionChecks(checkLatePrompt, [
        ...closeGate,
        () => writeLatePromptGateEvidence(
          path.join(workspace.root, 'late-prompt-gate-evidence.json'), ownedGate, terminationFacts,
        ),
      ]);
    });
  });

  it('C14 preserves deterministic abort then child-error ordering', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const controller = new AbortController();
      const primary = new Error('controlled first abort event');
      const later = new Error('controlled second child error event');
      let child: ReturnType<typeof spawn> | undefined;
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        spawnPty: (command, env, cwd) => {
          child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
          return child;
        },
        onReady: () => {
          controller.abort(primary);
          child?.emit('error', later);
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(failure.result.laterStops).toContainEqual({ reason: 'PTY wrapper emitted error', cause: later });
      expect(failure.result.errors).toContainEqual({ operation: 'wrapper.error', error: later });
      expect(failure.result.execution.kind).toBe('gone');
    });
  });

  it('C14 persists error and close facts emitted after an unconfirmed return', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled stop before late wrapper facts');
    const lateFault = new Error('controlled late wrapper error');
    let child: ReturnType<typeof spawn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'hold-wrapper', lifetimeMs: 30_000,
        wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
        spawnPty: (command, env, cwd) => {
          child = spawnControlledWrapper(command, env, cwd);
          return child;
        },
        onReady: () => { throw primary; },
        terminateWrapper: async target => indeterminateTermination(target, 'controlled_late_fact_hold'),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.wrapper.close.kind).toBe('unconfirmed');
      expect(result.retainedListeners).toEqual(expect.arrayContaining(['wrapper:error', 'wrapper:close']));
      child?.emit('error', lateFault);
      child?.emit('close', null, 'SIGKILL');
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidence).toContain(lateFault.message);
      expect(evidence).toContain('"event": "close"');
      const retention = fs.readFileSync(path.join(runRoot, 'test-resource-failures.jsonl'), 'utf8');
      expect(retention).toContain(lateFault.message);
      expect(retention).toContain('"lateFact"');
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it('C16 retains primary, worker termination, and wrapper termination errors together', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled C16 primary');
    const workerFault = new Error('controlled C16 worker termination error');
    const wrapperFault = new Error('controlled C16 wrapper termination error');
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'hold-wrapper', lifetimeMs: 30_000,
        wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
        onReady: () => { throw primary; },
        terminateTarget: async () => { throw workerFault; },
        terminateWrapper: async () => { throw wrapperFault; },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.errors).toEqual(expect.arrayContaining([
        { operation: 'worker_group.terminate', error: workerFault },
        { operation: 'wrapper.terminate', error: wrapperFault },
      ]));
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidence).toContain(primary.message);
      expect(evidence).toContain(workerFault.message);
      expect(evidence).toContain(wrapperFault.message);
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });


  it('C18 preserves remaining bytes and the original deletion failure', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const deletionFault = Object.assign(new Error('controlled workspace rm EIO'), { code: 'EIO' });
    const sentinel = path.join(workspace.home, 'remaining-after-rm-failure');
    fs.writeFileSync(sentinel, 'remaining-original-bytes');
    const actualRm = fs.promises.rm.bind(fs.promises);
    const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target: any, ...args: any[]) => {
      if (path.resolve(String(target)) === path.resolve(workspace.root)) {
        fs.rmSync(path.join(workspace.root, '.chestnut', 'claws'), { recursive: true, force: true });
        throw deletionFault;
      }
      return actualRm(target, ...args);
    });
    let discarded = false;
    try {
      const failure = await finishConfigRepairCase(workspace, async () => 42).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.cause).toBe(deletionFault);
      expect(failure.message).toContain('Failed to clean up temp dir');
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('remaining-original-bytes');
      expect(fs.existsSync(path.join(workspace.root, '.chestnut', 'claws'))).toBe(false);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['test_failed'],
      });
      rmSpy.mockRestore();
      discardControlledWorkspace(workspace);
      discarded = true;
    } finally {
      rmSpy.mockRestore();
      if (!discarded && !fs.existsSync(workspace.root)) untrackTempDir(workspace.root);
    }
  });

  it('C19 independently reaps an unknown session without changing its original bytes', async () => {
    const runRoot = useIsolatedRunRoot('chestnut-run-c19');
    const setupUrl = externalGlobalSetupModuleUrl(runRoot);
    const setupLiteral = JSON.stringify(setupUrl);
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const homeSentinel = path.join(workspace.home, 'unknown-session-home-bytes');
    fs.writeFileSync(homeSentinel, Buffer.from([0, 1, 2, 255]));
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        captureTarget: identity => {
          const captured = captureExecutionTarget(identity);
          if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
          return { ...captured, kind: 'unknown', reason: 'controlled_C19_unknown' };
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.capture?.kind).toBe('unknown');
      expect(result.execution.kind).toBe('unconfirmed');
      expect(fs.existsSync(result.exitedPath)).toBe(false);
      const readyFile = fs.readdirSync(workspace.root).find(name => name.startsWith('.session-ready-'));
      expect(readyFile).toBeDefined();
      const originalFiles = [
        path.join(workspace.root, readyFile!),
        result.evidencePath,
        path.join(workspace.root, '.chestnut', 'config.yaml'),
        homeSentinel,
      ];
      const originalBytes = originalFiles.map(file => fs.readFileSync(file));
      expect(originalBytes[3]).toEqual(Buffer.from([0, 1, 2, 255]));

      await cleanupTempDir(workspace.root);
      originalFiles.forEach((file, index) => {
        expect(fs.readFileSync(file)).toEqual(originalBytes[index]);
      });
      const owner = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
      expect(owner.status).toBe(0);
      const manifestPath = path.join(runRoot, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify({
        invocationId: 'controlled-C19-unknown-session',
        pid: owner.pid,
        worktree: path.join(runRoot, 'removed-worktree'),
        startedAt: new Date().toISOString(),
        runRoot,
      }));
      const teardownSource = `
        import fs from 'node:fs';
        import { createRunRootTeardown } from ${setupLiteral};
        const manifest = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
        await createRunRootTeardown(manifest)();
      `;
      const teardown = spawnSync(process.execPath, [
        '--input-type=module', '-e', teardownSource, manifestPath,
      ], { encoding: 'utf8', timeout: EXTERNAL_CONSUMER_TIMEOUT_MS });
      expect(teardown.status, `${teardown.stdout}\n${teardown.stderr}`).toBe(1);
      expect(teardown.stderr).toContain('unconfirmed_process_group');
      originalFiles.forEach((file, index) => {
        expect(fs.readFileSync(file)).toEqual(originalBytes[index]);
      });

      const stale = new Date(Date.now() - RECLAIM_STALE_AGE_MS);
      fs.utimesSync(runRoot, stale, stale);
      const reclaimSource = `
        import { reclaimStaleRunRoots } from ${setupLiteral};
        reclaimStaleRunRoots(process.argv[1], 'next-invocation');
      `;
      const reclaim = spawnSync(process.execPath, [
        '--input-type=module', '-e', reclaimSource, path.dirname(runRoot),
      ], { encoding: 'utf8', timeout: EXTERNAL_CONSUMER_TIMEOUT_MS });
      expect(reclaim.status, `${reclaim.stdout}\n${reclaim.stderr}`).toBe(0);
      const prefix = `[vitest-globalSetup] preserving resource-failure run root: ${runRoot} record=`;
      const matched = reclaim.stderr.split(/\r?\n/).filter(line => line.startsWith(prefix));
      expect(matched, reclaim.stderr).toHaveLength(1);
      originalFiles.forEach((file, index) => {
        expect(fs.readFileSync(file)).toEqual(originalBytes[index]);
      });

      await reapControlledSession(workspace, result);
      reaped = true;
      expect(captureExecutionTarget({
        leaderPid: result.ready!.pid,
        processGroupId: result.ready!.processGroupId,
      }).kind).toBe('gone');
      expect(fs.existsSync(result.exitedPath)).toBe(true);
      originalFiles.forEach((file, index) => {
        expect(fs.readFileSync(file)).toEqual(originalBytes[index]);
      });
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it('C20 preserves the workspace when the independent reaper fails', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const reaperFault = Object.assign(new Error('controlled independent reaper EPERM'), { code: 'EPERM' });
    const sentinel = path.join(workspace.home, 'preserve-after-reaper-failure');
    fs.writeFileSync(sentinel, 'do-not-force-delete');
    const actualKill = process.kill.bind(process);
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        captureTarget: identity => {
          const captured = captureExecutionTarget(identity);
          if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
          return { ...captured, kind: 'unknown', reason: 'controlled_C20_unknown' };
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      const workerPid = result.ready!.pid;
      killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: NodeJS.Signals | 0) => {
        if ((pid === workerPid && signal === 0)
          || (pid === -workerPid && (signal === 'SIGTERM' || signal === 'SIGKILL'))) throw reaperFault;
        return actualKill(pid, signal);
      });
      const failedReap = await reapControlledSession(workspace, result).catch(error => error);
      expect(failedReap).toBeInstanceOf(AggregateError);
      expect(failedReap.errors.some((entry: unknown) => entry === reaperFault
        || (typeof entry === 'object' && entry !== null && 'error' in entry && entry.error === reaperFault))).toBe(true);
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('do-not-force-delete');
      expect(fs.existsSync(result.evidencePath)).toBe(true);
      expect(captureExecutionTarget({ leaderPid: workerPid, processGroupId: workerPid }).kind).not.toBe('gone');

      killSpy.mockRestore();
      killSpy = undefined;
      await reapControlledSession(workspace, result);
      reaped = true;
      expect(captureExecutionTarget({ leaderPid: workerPid, processGroupId: workerPid }).kind).toBe('gone');
    } finally {
      killSpy?.mockRestore();
      if (reaped) discardControlledWorkspace(workspace);
      else console.warn(`[test cleanup] Preserved workspace after unrecovered independent reaper: ${workspace.root}`);
    }
  });
});


describe('Phase 2250 D isolated host outer retention regressions', () => {

  it('2250 D01 retains an ordinary assertion failure through real outer teardown and reclaim', () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    const snapshot = createSessionEvidence(owned, 'D01');
    const primary = new Error('controlled D01 ordinary assertion failure');

    finishIsolatedHosts({ passed: false, errors: [primary] });
    expectOuterPreserved(fixture, 'test_failed');
    expectSnapshotUnchanged(snapshot);
    expect(inspectRetention(fixture.outerRoot, owned.host)).toMatchObject({
      kind: 'preserve', reasons: ['test_failed'],
    });
    consumeExternalFixture(fixture);
  });

  it('2250 D02 retains a real unknown group and preserves bytes across independent reaping', async () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    process.env.CHESTNUT_RUN_ROOT = owned.runRoot;
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const binary = path.join(workspace.home, 'D02-binary-sentinel');
    fs.writeFileSync(binary, Buffer.from([0, 1, 2, 255]));
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    let primary: unknown;
    try {
      const session = await runUnknownSession(workspace, 'D02');
      result = session.result;
      const readyFile = fs.readdirSync(workspace.root).find(name => name.startsWith('.session-ready-'));
      expect(readyFile).toBeDefined();
      const snapshot = snapshotFiles([
        path.join(workspace.root, readyFile!),
        result.evidencePath,
        path.join(workspace.root, '.chestnut', 'config.yaml'),
        binary,
      ]);

      finishIsolatedHosts({ passed: false, errors: [session.failure] });
      expectOuterPreserved(fixture, 'test_failed');
      expectSnapshotUnchanged(snapshot);

      await reapControlledSession(workspace, result);
      reaped = true;
      expect(captureExecutionTarget({
        leaderPid: result.ready!.pid,
        processGroupId: result.ready!.processGroupId,
      }).kind).toBe('gone');
      expectSnapshotUnchanged(snapshot);
      consumeExternalFixture(fixture);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      if (result && !reaped) {
        try {
          await reapControlledSession(workspace, result);
        } catch (cleanup) {
          if (primary !== undefined) {
            throw new AggregateError([primary, cleanup], 'D02 assertion and independent reaping failed', { cause: primary });
          }
          throw cleanup;
        }
      }
    }
  });

  it('2250 D03 retains the original result and reaper failure before an independent successful reap', async () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    process.env.CHESTNUT_RUN_ROOT = owned.runRoot;
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const binary = path.join(workspace.home, 'D03-binary-sentinel');
    fs.writeFileSync(binary, Buffer.from([255, 2, 1, 0]));
    const reaperFault = Object.assign(new Error('controlled D03 independent reaper EPERM'), { code: 'EPERM' });
    const actualKill = process.kill.bind(process);
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    let primary: unknown;
    try {
      const session = await runUnknownSession(workspace, 'D03');
      result = session.result;
      const snapshot = snapshotFiles([result.evidencePath, binary]);
      const workerPid = result.ready!.pid;
      killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: NodeJS.Signals | 0) => {
        if ((pid === workerPid && signal === 0)
          || (pid === -workerPid && (signal === 'SIGTERM' || signal === 'SIGKILL'))) throw reaperFault;
        return actualKill(pid, signal);
      });
      const failedReap = await reapControlledSession(workspace, result).catch(error => error);
      expect(failedReap).toBeInstanceOf(AggregateError);
      expect(fs.existsSync(workspace.root)).toBe(true);
      killSpy.mockRestore();
      killSpy = undefined;

      finishIsolatedHosts({ passed: false, errors: [session.failure, failedReap] });
      expectOuterPreserved(fixture, 'test_failed');
      expectSnapshotUnchanged(snapshot);

      await reapControlledSession(workspace, result);
      reaped = true;
      expectSnapshotUnchanged(snapshot);
      consumeExternalFixture(fixture);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      killSpy?.mockRestore();
      if (result && !reaped) {
        try {
          await reapControlledSession(workspace, result);
        } catch (cleanup) {
          if (primary !== undefined) {
            throw new AggregateError([primary, cleanup], 'D03 assertion and independent reaping failed', { cause: primary });
          }
          throw cleanup;
        }
      }
    }
  });

  it('2250 D04 retains a registered owner when inner setup fails', () => {
    const fixture = createExternalRetentionFixture();
    const previous = process.env.CHESTNUT_RUN_ROOT;
    const primary = new Error('controlled D04 setup failure');
    let sentinel = '';
    try {
      process.env.CHESTNUT_RUN_ROOT = fixture.outerRoot;
      const failure = (() => {
        try {
          createIsolatedHost('run-root', owned => {
            sentinel = path.join(owned.host, 'setup-sentinel.bin');
            fs.writeFileSync(sentinel, Buffer.from([0, 4, 255]));
            throw primary;
          });
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toBe(primary);
    } finally {
      if (previous === undefined) delete process.env.CHESTNUT_RUN_ROOT;
      else process.env.CHESTNUT_RUN_ROOT = previous;
    }
    expect(isolatedHosts).toHaveLength(1);
    const snapshot = snapshotFiles([sentinel]);
    finishIsolatedHosts({ passed: false, errors: [primary], setupFailed: true });
    expectOuterPreserved(fixture, 'setup_failed');
    expectSnapshotUnchanged(snapshot);
    consumeExternalFixture(fixture);
  });

  it('2250 D05 keeps pending protection and aggregates a retain append failure', () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    const snapshot = createSessionEvidence(owned, 'D05');
    const primary = new Error('controlled D05 task failure');
    const failure = captureWithFailingRetentionAppend(
      fixture.outerRoot,
      () => finishIsolatedHosts({ passed: false, errors: [primary] }),
    );
    expect(failure).toBeInstanceOf(AggregateError);
    const hostFailure = (failure as AggregateError).errors[0] as AggregateError;
    expect(hostFailure.errors[0]).toBe(primary);
    expect(hostFailure.errors[1]).toMatchObject({ name: 'RetentionWriteError' });
    expectOuterPreserved(fixture, 'scope_pending');
    expectSnapshotUnchanged(snapshot);
    consumeExternalFixture(fixture);
  });

  it('2250 D06 explicitly releases every controlled resource and completes the outer scope', () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    const root = path.join(owned.runRoot, 'chestnut-config-repair-integration-D06');
    const home = path.join(root, '.test-home');
    const httpFixture = path.join(owned.runRoot, 'config-repair-http-D06');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(httpFixture);
    fs.writeFileSync(path.join(home, 'sentinel'), 'safe to consume after confirmation');
    discardControlledWorkspace({ root, home });
    discardHttpFixtures(owned.runRoot);

    finishIsolatedHosts({ passed: true, errors: [] });
    expect(fs.existsSync(owned.host)).toBe(false);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(httpFixture)).toBe(false);
    expect(inspectRetention(fixture.outerRoot, owned.host)).toEqual({ kind: 'allow' });
    const teardown = runOuterTeardown(fixture);
    expect(teardown.status, `${teardown.stdout}\n${teardown.stderr}`).toBe(0);
    expect(fs.existsSync(fixture.outerRoot)).toBe(false);
    consumeExternalFixture(fixture);
    expect(inspectRetention(path.dirname(fixture.outerRoot), fixture.outerRoot)).toEqual({ kind: 'allow' });
  });

  it('2250 D07 retains nested hosts in reverse order including spaces and quotes', () => {
    const fixture = createExternalRetentionFixture();
    const first = createExternalIsolatedHost(fixture, "run root's nested");
    const previous = process.env.CHESTNUT_RUN_ROOT;
    let second: IsolatedHost;
    try {
      process.env.CHESTNUT_RUN_ROOT = first.runRoot;
      second = createIsolatedHost('nested-run-root');
    } finally {
      if (previous === undefined) delete process.env.CHESTNUT_RUN_ROOT;
      else process.env.CHESTNUT_RUN_ROOT = previous;
    }
    const firstSnapshot = createSessionEvidence(first, 'D07-first');
    const secondSnapshot = createSessionEvidence(second!, 'D07-second');
    const order: string[] = [];
    const firstRetain = first.retention.retain;
    const secondRetain = second!.retention.retain;
    first.retention.retain = reason => { order.push(first.host); firstRetain(reason); };
    second!.retention.retain = reason => { order.push(second!.host); secondRetain(reason); };

    finishIsolatedHosts({ passed: false, errors: [new Error('controlled D07 failure')] });
    expect(order).toEqual([second!.host, first.host]);
    expectOuterPreserved(fixture, 'test_failed');
    expectSnapshotUnchanged(firstSnapshot);
    expectSnapshotUnchanged(secondSnapshot);
    consumeExternalFixture(fixture);
  });

  it('2250 D08 aggregates late hook failure and retention failure without deleting bytes', () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    const snapshot = createSessionEvidence(owned, 'D08');
    const assertion = new Error('controlled D08 body assertion');
    const lateHook = new Error('controlled D08 late afterEach failure');
    const failure = captureWithFailingRetentionAppend(
      fixture.outerRoot,
      () => finishIsolatedHosts({ passed: false, errors: [assertion, lateHook] }),
    );
    expect(failure).toBeInstanceOf(AggregateError);
    const hostFailure = (failure as AggregateError).errors[0] as AggregateError;
    expect(hostFailure.errors[0]).toBe(assertion);
    expect(hostFailure.errors[1]).toBe(lateHook);
    expect(hostFailure.errors[2]).toMatchObject({ name: 'RetentionWriteError' });
    expectOuterPreserved(fixture, 'scope_pending');
    expectSnapshotUnchanged(snapshot);
    consumeExternalFixture(fixture);
  });
});


describe('Phase 2250 E late prompt gate ownership regressions', () => {
  it('2250 E01 settles a never-entered gate without starting a guard', async () => {
    const gate = createLatePromptGate();
    gate.finish('controlled startup ended before terminate');
    expect(await gate.promise).toEqual({
      kind: 'not_entered', reason: 'controlled startup ended before terminate',
    });
    expect(gate.facts).toHaveLength(1);
    expect(gate.guardStarts).toBe(0);
    expect(gate.guardActive).toBe(false);
  });

  it('2250 E02 preserves ready failure without a rejecting gate or active guard', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const gate = createLatePromptGate();
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    let primary: unknown;
    try {
      const failure = await runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false,
        { mode: 'no-ready', lifetimeMs: 30_000, readyTimeoutMs: DELIBERATE_READY_TIMEOUT_MS },
      ).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect((failure.cause as Error).message).toContain('ready handshake timed out');
      expect(gate.settled).toBeUndefined();
      expect(gate.guardStarts).toBe(0);
      await reapControlledSession(workspace, result);
      reaped = true;
      discardControlledWorkspace(workspace);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      gate.finish('ready wait settled before terminate');
      expect(gate.guardActive).toBe(false);
      if (result && !reaped) {
        try {
          await reapControlledSession(workspace, result);
        } catch (cleanup) {
          if (primary !== undefined) {
            throw new AggregateError([primary, cleanup], 'E02 ready failure and reaping failed', { cause: primary });
          }
          throw cleanup;
        }
      }
    }
    expect(await gate.promise).toMatchObject({ kind: 'not_entered' });
  });

  async function exerciseRealGateOrder(wrapperFirst: boolean): Promise<void> {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const controller = new AbortController();
    const primary = new Error(`controlled E03 ${wrapperFirst ? 'wrapper' : 'worker'} first`);
    const gate = createLatePromptGate();
    const terminations: LatePromptTerminationFact[] = [];
    let child: ReturnType<typeof spawn> | undefined;
    let stdout = '';
    const onStdout = (chunk: Buffer | string): void => {
      stdout += String(chunk);
      if (stdout.includes('LATE_PROMPT>')) gate.settle({ kind: 'observed' });
    };
    const onMessage = (message: { type?: string; message?: string }): void => {
      if (message?.type === 'controlled-input-error') {
        gate.settle({ kind: 'failed', error: new Error(message.message) });
      }
    };
    const onClose = (): void => {
      if (gate.settled?.kind !== 'observed') {
        gate.settle({ kind: 'failed', error: new Error('E03 wrapper closed before prompt') });
      }
    };
    const closeGate: SessionAction[] = [
      () => { gate.finish(); },
      () => { child?.stdout?.off('data', onStdout); },
      () => { child?.off('message', onMessage); },
      () => { child?.off('close', onClose); },
    ];
    await checkFinishedSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(workspace, [], [
        { prompt: /LATE_PROMPT>/, value: 'must-not-write' },
      ], controller.signal, false, {
        mode: 'controlled-input', lifetimeMs: 30_000,
        spawnPty: (command, env, cwd) => {
          child = spawn(command[0], command.slice(1), {
            cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
          });
          child.stdout.on('data', onStdout);
          child.on('message', onMessage);
          child.once('close', onClose);
          return child;
        },
        onReady: () => controller.abort(primary),
        terminateTarget: async target => {
          if (wrapperFirst) await new Promise<void>(resolve => setImmediate(resolve));
          gate.enter();
          try {
            child!.send!({ type: 'prompt', value: 'LATE_PROMPT>' }, error => {
              if (error) gate.settle({ kind: 'failed', error });
            });
          } catch (error) {
            gate.settle({ kind: 'failed', error });
          }
          return terminateAfterLatePromptGate(
            gate, 'worker', target, terminations, terminateExecutionTarget, true,
          );
        },
        terminateWrapper: async target => terminateAfterLatePromptGate(
          gate, 'wrapper', target, terminations,
        ),
      }), remember);
      const result = failure.result;
      expect(gate.settled).toEqual({ kind: 'observed' });
      expect(gate.entries).toBe(2);
      expect(gate.guardStarts).toBe(1);
      expect(result.execution.kind).toBe('gone');
      expect(result.wrapper.observation?.kind).toBe('gone');
      expect(terminations).toHaveLength(2);
      expect(terminations.every(fact => fact.outcome?.status === 'gone')).toBe(true);
      expect(result.stdout).toContain('LATE_PROMPT>');
    }, [...closeGate, () => { expect(gate.guardActive).toBe(false); }]);
  }

  it('2250 E03 shares one guard across worker-first and wrapper-first real sessions', async () => {
    await exerciseRealGateOrder(false);
    await exerciseRealGateOrder(true);
  });

  it('2250 E04 preserves sync async and forwarding faults while both branches terminate', async () => {
    for (const kind of ['sync', 'async', 'forward'] as const) {
      const original = new Error(`controlled E04 ${kind} send failure`);
      const gate = createLatePromptGate();
      gate.enter();
      gate.enter();
      gate.settle({ kind: 'failed', error: original });
      const facts: LatePromptTerminationFact[] = [];
      const terminate: typeof terminateExecutionTarget = async target =>
        indeterminateTermination(target, `controlled_${kind}_termination`);
      const settlements = await Promise.allSettled([
        terminateAfterLatePromptGate(gate, 'worker', fakeGateTarget(11), facts, terminate),
        terminateAfterLatePromptGate(gate, 'wrapper', fakeGateTarget(12), facts, terminate),
      ]);
      expect(settlements.map(item => item.status)).toEqual(['rejected', 'rejected']);
      for (const settlement of settlements) {
        if (settlement.status !== 'rejected') throw new Error('E04 branch unexpectedly fulfilled');
        expect(settlement.reason).toBe(original);
      }
      expect(facts).toHaveLength(2);
      expect(facts.every(fact => fact.outcome?.status === 'indeterminate')).toBe(true);
      expect(gate.guardStarts).toBe(1);
      gate.finish();
    }
  });

  it('2250 E05 makes guard expiry and early close finite failed outcomes', async () => {
    const expired = createLatePromptGate(CONTROLLED_GATE_TEST_TIMEOUT_MS);
    expired.enter();
    expect(await expired.promise).toMatchObject({ kind: 'failed' });
    expect(expired.guardActive).toBe(false);

    const closed = createLatePromptGate();
    closed.enter();
    const closeFault = new Error('controlled E05 early close');
    closed.settle({ kind: 'failed', error: closeFault });
    expect(await closed.promise).toEqual({ kind: 'failed', error: closeFault });
    expect(closed.guardActive).toBe(false);
  });

  it('2250 E06 aggregates gate and real L1 failures after both targets are gone', async () => {
    useIsolatedRunRoot();
    const children = [0, 1].map(() => spawn(process.execPath, [
      '-e', `setTimeout(() => {}, ${DETACHED_CHILD_LIFETIME_MS})`,
    ], { detached: true, stdio: 'ignore' }));
    const identities = children.map(child => {
      if (child.pid === undefined) throw new Error('E06 child has no PID');
      return { leaderPid: child.pid, processGroupId: child.pid };
    });
    const captures = identities.map(identity => {
      const capture = captureExecutionTarget(identity);
      if (capture.kind !== 'captured') throw new Error(`E06 capture failed: ${capture.kind}`);
      return capture;
    });
    const gateFault = new Error('controlled E06 gate failure');
    const terminationFaults = [new Error('controlled E06 worker L1 failure'), new Error('controlled E06 wrapper L1 failure')];
    const gate = createLatePromptGate();
    gate.settle({ kind: 'failed', error: gateFault });
    const facts: LatePromptTerminationFact[] = [];
    try {
      const settlements = await Promise.allSettled(captures.map((capture, index) =>
        terminateAfterLatePromptGate(
          gate, index === 0 ? 'worker' : 'wrapper', capture.target, facts,
          async (...args) => {
            const outcome = await terminateExecutionTarget(...args);
            throw Object.assign(terminationFaults[index], { outcome });
          },
        )));
      expect(settlements.map(item => item.status)).toEqual(['rejected', 'rejected']);
      for (const [index, settlement] of settlements.entries()) {
        if (settlement.status !== 'rejected') throw new Error('E06 termination unexpectedly fulfilled');
        expect(settlement.reason).toBeInstanceOf(AggregateError);
        expect(settlement.reason.errors).toContain(gateFault);
        expect(settlement.reason.errors).toContain(terminationFaults[index]);
      }
      expect(facts).toHaveLength(2);
      for (const fact of facts) {
        expect(fact.outcome?.status).toBe('gone');
        expect(terminationFaults).toContain(fact.error);
      }
      for (const identity of identities) expect(captureExecutionTarget(identity).kind).toBe('gone');
    } finally {
      gate.finish();
      for (const identity of identities) await reapIdentity(identity);
    }
  });

  it('2250 E07 retains late IPC and duplicate output facts without reentry', async () => {
    const gate = createLatePromptGate();
    gate.enter();
    gate.settle({ kind: 'observed' });
    const lateFault = new Error('controlled E07 late IPC failure');
    gate.settle({ kind: 'failed', error: lateFault });
    gate.settle({ kind: 'observed' });
    gate.enter();
    gate.finish();
    expect(await gate.promise).toEqual({ kind: 'observed' });
    expect(gate.facts).toEqual([
      { kind: 'observed' }, { kind: 'failed', error: lateFault }, { kind: 'observed' },
    ]);
    expect(gate.entries).toBe(2);
    expect(gate.guardStarts).toBe(1);
    expect(gate.guardActive).toBe(false);
  });

  it.each(['startup', 'answer'] as const)('2250 E08 cancels the actual V05 watchdog on %s path', async scenario => {
    const completed = await runPendingAnswerSession({
      scenario,
      watchdogTimeoutMs: scenario === 'startup'
        ? CONTROLLED_WATCHDOG_TEST_TIMEOUT_MS : CONTROLLED_ANSWER_WATCHDOG_TEST_TIMEOUT_MS,
      observationDelayMs: scenario === 'startup'
        ? CONTROLLED_WATCHDOG_TEST_TIMEOUT_MS * 2 : CONTROLLED_ANSWER_WATCHDOG_TEST_TIMEOUT_MS * 2,
    });
    expect(completed.result.execution.kind).toBe(scenario === 'startup' ? 'not_started' : 'gone');
    expect(completed.writes).toBe(0);
    expect(completed.watchdogActive).toBe(false);
    expect(completed.watchdogEvents.filter(event => event.action === 'registered')).toHaveLength(1);
    expect(completed.watchdogEvents.filter(event => event.action === 'cancelled')).toHaveLength(1);
    expect(completed.watchdogEvents.filter(event => event.action === 'delivered')).toHaveLength(0);
  });
});

function fakeGateTarget(leaderPid: number): Parameters<typeof terminateExecutionTarget>[0] {
  return { version: 1, leaderPid, processGroupId: leaderPid, leaderStartTime: 'controlled-E-gate' };
}


describe('Phase 2250 F final execution observation regressions', () => {
  async function runObservedSession(
    overrides: Partial<SessionOptions>,
    confirm: (failure: ConfigRepairSessionError, primary: Error) => void | Promise<void>,
  ): Promise<void> {
    useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const controller = new AbortController();
    const primary = new Error('controlled F final observation stop');
    let result: ConfigRepairSessionResult | undefined;
    let confirmed = false;
    let original: unknown;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        onReady: () => controller.abort(primary),
        ...overrides,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      await confirm(failure as ConfigRepairSessionError, primary);
      confirmed = true;
    } catch (error) {
      original = error;
      throw error;
    } finally {
      if (result) {
        try {
          await reapControlledSession(workspace, result);
          if (confirmed) discardControlledWorkspace(workspace);
        } catch (cleanup) {
          if (original !== undefined) {
            throw new AggregateError([original, cleanup], 'F case and independent reaping failed', { cause: original });
          }
          throw cleanup;
        }
      }
    }
  }

  it('2250 F01 refreshes an early alive wrapper observation after real late termination', async () => {
    let realTermination!: Promise<Awaited<ReturnType<typeof terminateExecutionTarget>>>;
    let realTerminationError: unknown;
    let earlyKind: string | undefined;
    await runObservedSession({
      terminateWrapper: async target => {
        earlyKind = observeExecutionTarget(target).kind;
        realTermination = new Promise<void>(resolve => setImmediate(resolve))
          .then(() => terminateExecutionTarget(target, 'caller_requested'));
        realTermination.catch(error => { realTerminationError = error; });
        return indeterminateTermination(target, 'controlled_F01_early_return');
      },
    }, async (failure, primary) => {
      expect(failure.cause).toBe(primary);
      await realTermination;
      expect(realTerminationError).toBeUndefined();
      const result = failure.result;
      expect(earlyKind).toBe('alive');
      expect(result.wrapper.observation?.kind).toBe('gone');
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.execution.observation?.kind).toBe('gone');
      const observations = result.attempts.filter(attempt =>
        attempt.resource === 'wrapper' && ['observe', 'final_observe'].includes(attempt.operation));
      expect(observations.some(attempt =>
        attempt.operation === 'observe' && (attempt.outcome as { kind?: string }).kind === 'alive')).toBe(true);
      expect(observations.at(-1)).toMatchObject({ operation: 'final_observe', outcome: { kind: 'gone' } });
      const target = result.wrapper.capture && 'target' in result.wrapper.capture
        ? result.wrapper.capture.target : undefined;
      expect(target).toBeDefined();
      expect(observeExecutionTarget(target!).kind).toBe('gone');
      expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain('final_observe');
    });
  });

  it('2250 F02 does not replace a final alive wrapper group with closed handle evidence', async () => {
    await runObservedSession({
      observeWrapper: target => {
        const actual = observeExecutionTarget(target);
        return actual.kind === 'gone'
          ? { kind: 'alive', target, evidence: actual.evidence }
          : actual;
      },
    }, failure => {
      const result = failure.result;
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.wrapper.observation?.kind).toBe('alive');
      expect(result.execution.observation?.kind).toBe('gone');
      expect(failure.message).toContain('wrapper execution group is not confirmed gone');
      const target = result.wrapper.capture && 'target' in result.wrapper.capture
        ? result.wrapper.capture.target : undefined;
      expect(observeExecutionTarget(target!).kind).toBe('gone');
    });
  });

  it('2250 F03 drops an early gone wrapper observation when final observation throws', async () => {
    const fault = new Error('controlled F03 final wrapper observation EIO');
    let earlyGoneObserved = false;
    let terminated = false;
    await runObservedSession({
      terminateWrapper: async (target, reason) => {
        const result = await terminateExecutionTarget(target, reason);
        // A termination receipt can still be indeterminate while the real group
        // exits. Establish F03's early-gone precondition before disposeWrapper
        // performs its next observation; final_observe alone injects the fault.
        await vi.waitFor(() => {
          expect(observeExecutionTarget(target).kind).toBe('gone');
        }, { timeout: EXIT_WAIT_TIMEOUT_MS, interval: EXIT_POLL_MS });
        terminated = true;
        return result;
      },
      observeWrapper: (target, operation) => {
        if (operation === 'final_observe') throw fault;
        const actual = observeExecutionTarget(target);
        if (actual.kind === 'gone') earlyGoneObserved = true;
        return actual;
      },
    }, failure => {
      const result = failure.result;
      expect(terminated).toBe(true);
      expect(earlyGoneObserved).toBe(true);
      expect(result.wrapper.observation).toBeUndefined();
      expect(result.errors).toContainEqual({ operation: 'wrapper.final_observe', error: fault });
      expect(result.attempts.some(attempt => attempt.resource === 'wrapper'
        && attempt.operation === 'observe' && (attempt.outcome as { kind?: string }).kind === 'gone')).toBe(true);
      expect(failure.message).toContain('wrapper execution group is not confirmed gone');
      const target = result.wrapper.capture && 'target' in result.wrapper.capture
        ? result.wrapper.capture.target : undefined;
      expect(observeExecutionTarget(target!).kind).toBe('gone');
    });
  });

  it('2250 F04 preserves a final unknown wrapper observation and its reason', async () => {
    let finalCalls = 0;
    await runObservedSession({
      observeWrapper: (target, operation) => {
        const actual = observeExecutionTarget(target);
        if (operation === 'final_observe') {
          finalCalls += 1;
          return { kind: 'unknown', reason: 'controlled_F04_final_unknown', target, evidence: actual.evidence };
        }
        return actual;
      },
    }, failure => {
      expect(finalCalls).toBe(1);
      expect(failure.result.wrapper.observation).toMatchObject({
        kind: 'unknown', reason: 'controlled_F04_final_unknown',
      });
      expect(failure.message).toContain('wrapper execution group is not confirmed gone');
      const target = failure.result.wrapper.capture && 'target' in failure.result.wrapper.capture
        ? failure.result.wrapper.capture.target : undefined;
      expect(observeExecutionTarget(target!).kind).toBe('gone');
    });
  });

  it.each(['unknown', 'throw'] as const)('2250 F05 does not reuse early worker gone for final %s', async outcome => {
    const fault = new Error('controlled F05 final worker observation EIO');
    let goneCalls = 0;
    await runObservedSession({
      observeTarget: target => {
        const actual = observeExecutionTarget(target);
        if (actual.kind === 'gone') {
          goneCalls += 1;
          if (goneCalls > 1) {
            if (outcome === 'throw') throw fault;
            return { kind: 'unknown', reason: 'controlled_F05_final_unknown', target, evidence: actual.evidence };
          }
        }
        return actual;
      },
    }, failure => {
      expect(goneCalls).toBeGreaterThan(1);
      expect(failure.result.execution.kind).toBe('unconfirmed');
      if (outcome === 'unknown') {
        expect(failure.result.execution.observation).toMatchObject({
          kind: 'unknown', reason: 'controlled_F05_final_unknown',
        });
      } else {
        expect(failure.result.execution.observation).toBeUndefined();
        expect(failure.result.errors).toContainEqual({ operation: 'worker_group.final_observe', error: fault });
      }
      expect(failure.message).toContain('execution group is not confirmed gone');
      const target = failure.result.execution.capture && 'target' in failure.result.execution.capture
        ? failure.result.execution.capture.target : undefined;
      expect(observeExecutionTarget(target!).kind).toBe('gone');
    });
  });

  it('2250 F06 retains wrapper close timeout even when final group observation is gone', async () => {
    await runObservedSession({
      mode: 'hold-wrapper',
      wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
      spawnPty: spawnControlledWrapper,
      terminateWrapper: async target => indeterminateTermination(target, 'controlled_F06_close_timeout'),
      observeWrapper: target => {
        const actual = observeExecutionTarget(target);
        return { kind: 'gone', reason: 'absent', target, evidence: actual.evidence };
      },
    }, failure => {
      const result = failure.result;
      expect(result.wrapper.observation?.kind).toBe('gone');
      expect(result.wrapper.close).toMatchObject({ kind: 'unconfirmed', reason: 'deadline' });
      expect(Object.values(result.streams).every(stream => stream.close.kind === 'closed')).toBe(true);
      expect(failure.message).toContain('wrapper close is not confirmed');
    });
  });

  it('2250 F07 preserves stop ordering termination counts and final output', async () => {
    const later = new Error('controlled F07 later wrapper error');
    let child: ReturnType<typeof spawn> | undefined;
    let workerTerminations = 0;
    let wrapperTerminations = 0;
    await runObservedSession({
      mode: 'final-output',
      spawnPty: (command, env, cwd) => {
        child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
        child.stdout.prependOnceListener('data', () => child?.emit('error', later));
        return child;
      },
      terminateTarget: async (...args) => {
        workerTerminations += 1;
        return terminateExecutionTarget(...args);
      },
      terminateWrapper: async (...args) => {
        wrapperTerminations += 1;
        return terminateExecutionTarget(...args);
      },
    }, (failure, primary) => {
      expect(failure.result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(failure.result.laterStops).toContainEqual({ reason: 'PTY wrapper emitted error', cause: later });
      expect(failure.result.stdout).toContain('FINAL_STDOUT_SENTINEL');
      expect(failure.result.stderr).toContain('FINAL_STDERR_SENTINEL');
      expect(failure.result.execution.observation?.kind).toBe('gone');
      expect(failure.result.wrapper.observation?.kind).toBe('gone');
      expect(workerTerminations).toBe(1);
      expect(wrapperTerminations).toBe(1);
      expect(fs.readFileSync(failure.result.evidencePath, 'utf8')).toContain('FINAL_STDOUT_SENTINEL');
    });
  });

  it('2250 F08 records fresh gone observations through the default real L1 path', async () => {
    await runObservedSession({}, (failure, primary) => {
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(failure.result.execution.observation?.kind).toBe('gone');
      expect(failure.result.wrapper.observation?.kind).toBe('gone');
      expect(failure.result.attempts.some(attempt =>
        attempt.resource === 'worker_group' && attempt.operation === 'final_observe'
        && (attempt.outcome as { kind?: string }).kind === 'gone')).toBe(true);
      expect(failure.result.attempts.some(attempt =>
        attempt.resource === 'wrapper' && attempt.operation === 'final_observe'
        && (attempt.outcome as { kind?: string }).kind === 'gone')).toBe(true);
    });
  });

  it('2384 B01 retries transient group_probe_failed after closed wrapper without signalling', async () => {
    useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let injected = false;
    const terminateWrapper = vi.fn(terminateExecutionTarget);
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 50,
        terminateWrapper,
        observeWrapper: (target, operation) => {
          const actual = observeExecutionTarget(target);
          if (!injected && operation === 'observe') {
            injected = true;
            return { kind: 'unknown', reason: 'group_probe_failed', target, evidence: actual.evidence };
          }
          return actual;
        },
      });
      expect(injected).toBe(true);
      expect(terminateWrapper).toHaveBeenCalledTimes(0);
      expect(result.status).toBe(0);
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.wrapper.observation?.kind).toBe('gone');
      expect(result.attempts.some(attempt =>
        attempt.resource === 'wrapper' && attempt.operation === 'observe'
        && (attempt.outcome as { kind?: string; reason?: string }).reason === 'group_probe_failed')).toBe(true);
      expect(result.attempts.some(attempt =>
        attempt.resource === 'wrapper' && attempt.operation === 'final_observe'
        && (attempt.outcome as { kind?: string }).kind === 'gone')).toBe(true);
    });
  });

  it('2384 B02 fails honestly when group_probe_failed outlives wrapper close timeout', async () => {
    useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const terminateWrapper = vi.fn(terminateExecutionTarget);
    let result: ConfigRepairSessionResult | undefined;
    let confirmed = false;
    let original: unknown;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 50,
        wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
        terminateWrapper,
        observeWrapper: (target) => {
          const actual = observeExecutionTarget(target);
          return { kind: 'unknown', reason: 'group_probe_failed', target, evidence: actual.evidence };
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect((failure as ConfigRepairSessionError).message).toContain('wrapper execution group is not confirmed gone');
      expect(terminateWrapper).toHaveBeenCalledTimes(0);
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.wrapper.observation).toMatchObject({ kind: 'unknown', reason: 'group_probe_failed' });
      expect(fs.existsSync(workspace.root)).toBe(true);
      confirmed = true;
    } catch (error) {
      original = error;
      throw error;
    } finally {
      if (result) {
        try {
          await reapControlledSession(workspace, result);
          if (confirmed) discardControlledWorkspace(workspace);
        } catch (cleanup) {
          if (original !== undefined) {
            throw new AggregateError([original, cleanup], 'B02 case and independent reaping failed', { cause: original });
          }
          throw cleanup;
        }
      }
    }
  });
});
