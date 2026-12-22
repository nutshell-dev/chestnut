import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ConfigRepairSessionError,
  createConfigRepairWorkspace,
  finishConfigRepairCase,
  runConfigRepairSession,
  spawnConfigRepairPty,
  startConfigRepairServer,
  type ConfigRepairSessionResult,
} from '../helpers/config-repair-session.js';
import {
  DELIBERATE_CLOSE_TIMEOUT_MS,
  SESSION_TIMEOUT_TEST_MS,
  captureSessionFailure,
  checkControlledSession,
  discardControlledWorkspace,
  discardHttpFixtures,
  expectPortRefused,
  expectRejectedSession,
  finishIsolatedHosts,
  finishSessionChecks,
  httpFixtureDirs,
  postJson,
  resetIsolatedRunRoot,
  startHangingRequest,
  useIsolatedRunRoot,
  waitForExitFile,
  waitForRequest,
} from '../helpers/config-repair-session-test-utils.js';
import { captureExecutionTarget } from '../../src/foundation/process-exec/index.js';
import { inspectRetention } from '../utils/resource-retention.js';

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

describe('config repair HTTP fixture lifecycle', () => {
  it('closes a listener whose validated address cannot be delivered', async () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled address delivery failure');
    let port: number | undefined;
    let closeConfirmed = false;
    try {
      const failure = await startConfigRepairServer({
        readAddress: server => {
          const address = server.address();
          if (address !== null && typeof address !== 'string') port = address.port;
          throw primary;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(port).toBeGreaterThan(0);
      await expectPortRefused(port!);
      closeConfirmed = true;
      const [fixtureDir] = httpFixtureDirs(runRoot);
      expect(fixtureDir).toBeDefined();
      expect(inspectRetention(runRoot, fixtureDir)).toMatchObject({
        kind: 'preserve', reasons: ['http_fixture_failed'],
      });
    } finally {
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('closes a real hanging request without waiting for the runner deadline', async () => {
    const runRoot = useIsolatedRunRoot();
    const server = await startConfigRepairServer();
    const [fixtureDir] = httpFixtureDirs(runRoot);
    server.setBehavior('hang');
    const clientClosed = startHangingRequest(server.baseUrl);
    try {
      await waitForRequest(server);
      await server.close();
      await clientClosed;
      expect(fs.existsSync(fixtureDir)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('returns the same close settlement and completes its scope only once', async () => {
    const runRoot = useIsolatedRunRoot();
    const server = await startConfigRepairServer();
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const first = server.close();
    const second = server.close();
    expect(second).toBe(first);
    await first;
    await second;
    expect(fs.existsSync(fixtureDir)).toBe(false);
    expect(inspectRetention(runRoot, fixtureDir)).toEqual({ kind: 'allow' });
  });

  it('resets only the in-memory view after persisting request history', async () => {
    const runRoot = useIsolatedRunRoot();
    const server = await startConfigRepairServer();
    const [fixtureDir] = httpFixtureDirs(runRoot);
    try {
      await postJson(server.baseUrl, 'persisted-before-reset');
      expect(server.requests).toHaveLength(1);
      server.resetRequests();
      expect(server.requests).toHaveLength(0);
      const history = fs.readFileSync(path.join(fixtureDir, 'requests.jsonl'), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line) as { model?: string });
      expect(history.map(request => request.model)).toEqual(['persisted-before-reset']);
    } finally {
      await server.close();
    }
    expect(fs.existsSync(fixtureDir)).toBe(false);
  });

  it('records a request write failure before changing the observation view', async () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled request JSONL write failure');
    const server = await startConfigRepairServer({
      appendRequest: () => { throw primary; },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    let closeConfirmed = false;
    try {
      await postJson(server.baseUrl, 'not-observed').catch(() => undefined);
      const failure = await server.close().catch(error => error);
      closeConfirmed = failure.evidence?.state === 'closed';
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(server.requests).toHaveLength(0);
      expect(fs.existsSync(path.join(fixtureDir, 'requests.jsonl'))).toBe(false);
      expect(inspectRetention(runRoot, fixtureDir)).toMatchObject({
        kind: 'preserve', reasons: ['http_fixture_failed'],
      });
    } finally {
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('aggregates retention publication failure without replacing the request failure', async () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled request and retention failure');
    const server = await startConfigRepairServer({
      appendRequest: () => { throw primary; },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const retentionPath = path.join(runRoot, 'test-resource-failures.jsonl');
    fs.rmSync(retentionPath);
    fs.mkdirSync(retentionPath);
    let closeConfirmed = false;
    try {
      await postJson(server.baseUrl, 'retention-failure').catch(() => undefined);
      const failure = await server.close().catch(error => error);
      closeConfirmed = failure.evidence?.state === 'closed';
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(failure.errors[0]).toBeInstanceOf(AggregateError);
      expect(failure.errors[0].cause).toBe(primary);
      expect(failure.errors.some((error: unknown) =>
        error instanceof Error && error.name === 'RetentionWriteError')).toBe(true);
      expect(fs.existsSync(fixtureDir)).toBe(true);
      expect(server.requests).toHaveLength(0);
    } finally {
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('cleans a successful server scope without completing a failed case scope', async () => {
    const runRoot = useIsolatedRunRoot();
    const server = await startConfigRepairServer();
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const workspace = createConfigRepairWorkspace(server.baseUrl);
    const primary = new Error('controlled case failure with successful HTTP cleanup');
    const failure = await finishConfigRepairCase(workspace, async () => {
      await postJson(server.baseUrl, 'case-evidence');
      throw primary;
    }, { requests: () => server.requests }).catch(error => error);
    expect(failure).toBe(primary);
    await server.close();
    expect(fs.existsSync(fixtureDir)).toBe(false);
    expect(fs.existsSync(workspace.root)).toBe(true);
    expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
      kind: 'preserve', reasons: ['test_failed'],
    });
    discardControlledWorkspace(workspace);
  });
});

describe('config repair session process lifecycle', () => {
  it('controlled session checks preserve primary and cleanup failures', async () => {
    const primary = new Error('controlled primary check failure');
    const cleanup = new Error('controlled independent cleanup failure');
    let finalActions = 0;
    let combined: unknown;
    try {
      await finishSessionChecks(() => { throw primary; }, [
        () => { throw cleanup; },
        () => { finalActions += 1; },
      ]);
    } catch (error) {
      combined = error;
    }
    expect(combined).toBeInstanceOf(AggregateError);
    const failure = combined as AggregateError;
    expect(failure.errors).toEqual([primary, cleanup]);
    expect(failure.cause).toBe(primary);
    expect(finalActions).toBe(1);

    let cleanupOnly: unknown;
    try {
      await finishSessionChecks(() => {}, [() => { throw cleanup; }]);
    } catch (error) {
      cleanupOnly = error;
    }
    expect(cleanupOnly).toBe(cleanup);
  });

  it('successful finite session cleans its scoped cwd', async context => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    expect(workspace.home.startsWith(`${workspace.root}${path.sep}`)).toBe(true);
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [], context.signal, false, {
        mode: 'finite', lifetimeMs: 50,
      });
      expect(result.execution.kind).toBe('gone');
      expect(result.ready?.pid).toBe(result.ready?.processGroupId);
      expect(result.readyRaw).toMatchObject({ terminal: [true, true, true] });
      expect(result.status).toBe(0);
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.wrapper.observation?.kind).toBe('gone');
      if (!result.ready) throw new Error('missing worker identity');
      expect(result.ready.pid).toBeGreaterThan(1);
      const wrapper = result.wrapper.capture;
      if (!wrapper || !('target' in wrapper)) throw new Error('missing wrapper target');
      expect(wrapper.target.leaderPid).not.toBe(result.ready.pid);
      expect(fs.existsSync(result.exitedPath)).toBe(true);
    });
    expect(fs.existsSync(workspace.root)).toBe(false);
    expect(fs.existsSync(workspace.home)).toBe(false);
  });

  it('finite session supports spaces and quotes in its owned cwd', async context => {
    const runRoot = useIsolatedRunRoot("run root's nested");
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [], context.signal, false, {
        mode: 'finite', lifetimeMs: 50,
      });
      expect(result.execution.kind).toBe('gone');
      expect(result.ready?.cwd).toContain("run root's nested");
    });
    expect(fs.existsSync(workspace.root)).toBe(false);
  });

  it('pre-cancel does not spawn a process or invent an identity', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const controller = new AbortController();
      controller.abort(new Error('controlled pre-cancel'));
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite',
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect((failure as ConfigRepairSessionError).result.execution.kind).toBe('not_started');
      expect((failure as ConfigRepairSessionError).result.ready).toBeUndefined();
    });
  });

  it('runner cancellation waits for the real group terminal state', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const controller = new AbortController();
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite', lifetimeMs: 5_000,
        onReady: () => controller.abort(new Error('controlled runner cancellation')),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      const result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.kind).toBe('gone');
      expect(result.execution.termination?.status).toBe('gone');
      expect(result.ready?.pid).toBeGreaterThan(1);
    });
  });

  it('timeout preserves the first cause and confirms group exit', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 5_000, timeoutMs: SESSION_TIMEOUT_TEST_MS,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect((failure as Error).message).toContain('timed out');
      const result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.kind).toBe('gone');
      expect(result.execution.termination?.status).toBe('gone');
    });
  });

  it('SIGKILL interruption has real group evidence without requiring fixture finally', async context => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [], context.signal, false, {
        mode: 'finite', lifetimeMs: 5_000,
        onReady: ready => { process.kill(-ready.processGroupId, 'SIGKILL'); },
      });
      expect(result.execution.kind).toBe('gone');
      expect(fs.existsSync(result.exitedPath)).toBe(false);
    });
  });

  it('handshake read failure retains an unconfirmed worker instead of returning an unstructured error', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const fault = Object.assign(new Error('controlled ready read EIO'), { code: 'EIO' });
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          readReady: () => { throw fault; },
        },
      ), remember);
      const result = failure.result;
      expect(failure.cause).toBe(fault);
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.execution.capture).toBeUndefined();
      expect(result.wrapper.close.kind).toBe('closed');
      expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain('controlled ready read EIO');
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['unconfirmed_process_group'],
      });
    });
  });

  it('onReady failure terminates the real worker before returning the original error', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled onReady failure');
      let identity: { leaderPid: number; processGroupId: number } | undefined;
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 5_000,
        onReady: ready => {
          identity = { leaderPid: ready.pid, processGroupId: ready.processGroupId };
          throw primary;
        },
      }).catch(error => error);

      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.execution.kind).toBe('gone');
      expect(identity).toBeDefined();
      if (!identity) throw new Error('ready identity was not captured');
      expect(captureExecutionTarget(identity).kind).toBe('gone');
    });
  });

  it('wrapper exit records the violation, terminates the owned group, and only then releases its cwd', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'orphan', lifetimeMs: 30_000,
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.kind).toBe('gone');
      expect(result.execution.termination?.status).toBe('gone');
      expect([result.firstStop, ...result.laterStops].some(stop =>
        stop?.reason.includes('wrapper closed before'))).toBe(true);
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.ready?.groupChildPid).toBeGreaterThan(1);
      expect(fs.existsSync(workspace.root)).toBe(true);
      await waitForExitFile(result.exitedPath);
    });
  });

  it('abort after listener installation keeps the first cause and settles through the same cleanup', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const controller = new AbortController();
      const primary = new Error('controlled listener-window cancellation');
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        readReady: file => {
          const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
          controller.abort(primary);
          return raw;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop?.reason).toBe('session cancelled by caller');
      expect(failure.result.execution.kind).toBe('gone');
      expect(failure.result.attempts.filter(attempt =>
        attempt.resource === 'worker_group' && attempt.operation === 'terminate')).toHaveLength(1);
    });
  });

  it('unknown capture settles without waiting for the finite worker and never signals its group', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          captureTarget: identity => {
            const captured = captureExecutionTarget(identity);
            if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
            return { ...captured, kind: 'unknown', reason: 'controlled_unknown_capture' };
          },
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.execution.capture?.kind).toBe('unknown');
      expect(result.execution.observation?.kind).toBe('alive');
      expect(result.execution.termination).toBeUndefined();
      expect(fs.existsSync(result.exitedPath)).toBe(false);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['unconfirmed_process_group'],
      });
    });
  });

  it('real signal0 EPERM produces unknown rather than gone and retains the live worker', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const actualKill = process.kill.bind(process);
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          readReady: file => {
            const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number };
            const fault = Object.assign(new Error('controlled signal0 EPERM'), { code: 'EPERM' });
            killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: NodeJS.Signals | 0) => {
              if (pid === raw.pid && signal === 0) throw fault;
              return actualKill(pid, signal);
            });
            return raw;
          },
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.capture?.kind).toBe('unknown');
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.execution.termination).toBeUndefined();
      expect(fs.existsSync(result.exitedPath)).toBe(false);
    }, () => { killSpy?.mockRestore(); });
  });

  it('gone leader capture still observes a live group and does not authorize termination', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'orphan', lifetimeMs: 30_000,
          captureTarget: identity => {
            const captured = captureExecutionTarget(identity);
            if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
            const { target, evidence } = captured;
            return { kind: 'gone', target, evidence };
          },
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.capture?.kind).toBe('gone');
      expect(result.execution.observation?.kind).toBe('alive');
      expect(result.execution.termination).toBeUndefined();
      expect(result.execution.kind).toBe('unconfirmed');
    });
  });

  it('onReady and worker termination failures retain both causes and complete wrapper cleanup', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled primary onReady failure');
    const cleanupFault = new Error('controlled worker termination failure');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          onReady: () => { throw primary; },
          terminateTarget: async () => { throw cleanupFault; },
        },
      ), remember);
      const result = failure.result;
      expect(failure.cause).toBe(primary);
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.errors).toContainEqual({ operation: 'worker_group.terminate', error: cleanupFault });
      expect(result.wrapper.close.kind).toBe('closed');
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidence).toContain(primary.message);
      expect(evidence).toContain(cleanupFault.message);
    });
  });

  it('handshake EIO and wrapper SIGTERM EPERM are both returned and persisted', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const readyFault = Object.assign(new Error('controlled handshake EIO'), { code: 'EIO' });
    const signalFault = Object.assign(new Error('controlled wrapper SIGTERM EPERM'), { code: 'EPERM' });
    const actualKill = process.kill.bind(process);
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
          readReady: () => { throw readyFault; },
          spawnPty: (command, env, cwd) => {
            const child = spawnConfigRepairPty(command, env, cwd);
            if (child.pid === undefined) throw new Error('real PTY wrapper has no PID');
            const wrapperPid = child.pid;
            killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: NodeJS.Signals | 0) => {
              if (pid === -wrapperPid && signal === 'SIGTERM') throw signalFault;
              return actualKill(pid, signal);
            });
            return child;
          },
        },
      ), remember);
      const result = failure.result;
      expect(failure.cause).toBe(readyFault);
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.wrapper.termination?.status).toBe('indeterminate');
      expect(result.wrapper.close.kind).toBe('unconfirmed');
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      for (const text of ['EIO', 'EPERM', 'SIGTERM']) expect(evidence).toContain(text);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['unconfirmed_process_group'],
      });
    }, () => { killSpy?.mockRestore(); });
  });

  it('retained publication failure aggregates the session snapshot without losing the first cause', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const recordingFault = new Error('controlled retained publication failure');
    const originalRetain = workspace.retention.retain;
    await checkControlledSession(workspace, async remember => {
      workspace.retention.retain = () => { throw recordingFault; };
      const failure = await captureSessionFailure(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          captureTarget: identity => {
            const captured = captureExecutionTarget(identity);
            if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
            return { ...captured, kind: 'unknown', reason: 'controlled_unknown_for_retention_failure' };
          },
        },
      ), remember);
      if (!(failure instanceof AggregateError)) throw failure;
      const primary = failure.errors[0] as unknown;
      expect(primary).toBeInstanceOf(ConfigRepairSessionError);
      if (!(primary instanceof ConfigRepairSessionError)) throw primary;
      expect(failure.cause).toBe(primary);
      expect(failure.errors.at(-1)).toBe(recordingFault);
      const published = failure as AggregateError & {
        result: ConfigRepairSessionResult;
        evidence: { result: ConfigRepairSessionResult };
      };
      expect(published.result).toBe(primary.result);
      expect(published.evidence.result.execution.capture?.kind).toBe('unknown');
      const result = primary.result;
      expect(fs.existsSync(result.evidencePath)).toBe(true);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['scope_pending'],
      });
    }, undefined, [() => { workspace.retention.retain = originalRetain; }]);
  });

  it('keeps stdout and stderr emitted during termination through final evidence', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled stop for final output');
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'final-output', lifetimeMs: 30_000,
        onReady: () => { throw primary; },
        spawnPty: (command, env, cwd) => spawn(command[0], command.slice(1), {
          cwd, env, detached: true, stdio: 'pipe',
        }),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.execution.kind).toBe('gone');
      expect(failure.result.wrapper.close.kind).toBe('closed');
      expect(failure.result.stdout).toContain('FINAL_STDOUT_SENTINEL');
      expect(failure.result.stderr).toContain('FINAL_STDERR_SENTINEL');
      const evidence = fs.readFileSync(failure.result.evidencePath, 'utf8');
      expect(evidence).toContain('FINAL_STDOUT_SENTINEL');
      expect(evidence).toContain('FINAL_STDERR_SENTINEL');
    });
  });

  it('consumes one prompt occurrence only once even when later noise changes the tail', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const failure = await runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'first' },
        { prompt: /PROMPT>/, value: 'second' },
      ], new AbortController().signal, false, {
        mode: 'single-prompt', lifetimeMs: 5_000,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.result.execution.kind).toBe('gone');
      expect(failure.result.wrapper.observation?.kind).toBe('gone');
      expect(failure.result.status).toBe(0);
      expect(failure.result.stdout).toContain('noise while processing first answer');
      const input = JSON.parse(
        fs.readFileSync(path.join(workspace.root, 'input-observed.json'), 'utf8'),
      ) as string[];
      expect(input).toHaveLength(1);
      expect(input[0]).toContain('first');
      expect(input[0]).not.toContain('second');
    });
  });

  it('synchronous spawn failure returns not_started evidence without inventing a PID', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled synchronous spawn failure');
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', spawnPty: () => { throw primary; },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.execution.kind).toBe('not_started');
      expect(failure.result.wrapper.close.kind).toBe('not_started');
      expect(failure.result.ready).toBeUndefined();
      expect(fs.readFileSync(failure.result.evidencePath, 'utf8')).toContain(primary.message);
    });
  });

  it('invalid capture finishes unconfirmed without observing or signalling an unverified target', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          captureTarget: () => ({
            kind: 'invalid', reason: 'controlled_invalid_capture',
            evidence: { version: 1, atMs: Date.now(), facts: [] },
          }),
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.capture?.kind).toBe('invalid');
      expect(result.execution.observation).toBeUndefined();
      expect(result.execution.termination).toBeUndefined();
      expect(result.execution.kind).toBe('unconfirmed');
      expect(fs.existsSync(result.exitedPath)).toBe(false);
    });
  });

  it('capture exceptions enter the same bounded cleanup and remain the first cause', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled capture exception');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          captureTarget: () => { throw primary; },
        },
      ), remember);
      const result = failure.result;
      expect(failure.cause).toBe(primary);
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.errors).toContainEqual({ operation: 'worker_group.capture', error: primary });
      expect(result.execution.termination).toBeUndefined();
      expect(fs.existsSync(result.exitedPath)).toBe(false);
    });
  });

  it.each(['still_alive', 'indeterminate'] as const)(
    'receiver preserves the complete %s termination outcome and retains the live worker',
    async terminationStatus => {
      const runRoot = useIsolatedRunRoot();
      const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
      await checkControlledSession(workspace, async remember => {
        const failure = await expectRejectedSession(() => runConfigRepairSession(
          workspace, [], [], new AbortController().signal, false, {
            mode: 'finite', lifetimeMs: 30_000,
            onReady: () => { throw new Error(`force ${terminationStatus} cleanup`); },
            terminateTarget: async target => ({
              status: terminationStatus,
              identity: { leaderPid: target.leaderPid, processGroupId: target.processGroupId },
              trigger: 'caller_requested', termSent: true, killSent: true,
              checkedAt: new Date().toISOString(),
              ...(terminationStatus === 'indeterminate' ? { reason: 'controlled_indeterminate' } : {}),
              evidence: { version: 1, atMs: Date.now(), facts: [] },
            }),
          },
        ), remember);
        const result = failure.result;
        expect(result.execution.termination).toMatchObject({
          status: terminationStatus, termSent: true, killSent: true,
        });
        expect(result.execution.observation?.kind).toBe('alive');
        expect(result.execution.kind).toBe('unconfirmed');
        expect(fs.existsSync(result.exitedPath)).toBe(false);
      });
    },
  );

  it('ordinary assertion failure preserves repair evidence in the same scope', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled repair assertion failure');
    try {
      const homeSentinel = path.join(workspace.home, 'home-sentinel');
      const request = { model: 'retained-model', headers: { authorization: 'Bearer fixture-only' } };
      const failure = await finishConfigRepairCase(workspace, async () => {
        fs.writeFileSync(homeSentinel, 'still-owned-by-this-case');
        await Promise.resolve();
        throw primary;
      }, { requests: () => [request] }).catch(error => error);
      expect(failure).toBe(primary);
      expect(fs.existsSync(path.join(workspace.root, '.chestnut/llm/config.yaml'))).toBe(true);
      expect(fs.readFileSync(homeSentinel, 'utf8')).toBe('still-owned-by-this-case');
      expect(JSON.parse(fs.readFileSync(path.join(workspace.root, 'http-requests.json'), 'utf8')))
        .toEqual([request]);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['test_failed'],
      });
    } finally {
      discardControlledWorkspace(workspace);
    }
  });

  it('workspace initialization failure retains both root and nested home', () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled workspace initialization failure');
    let root: string | undefined;
    let home: string | undefined;
    try {
      const failure = (() => {
        try {
          createConfigRepairWorkspace('http://127.0.0.1:1/v1', undefined, {
            afterInitialize: (initializedRoot, initializedHome) => {
              root = initializedRoot;
              home = initializedHome;
              fs.writeFileSync(path.join(initializedHome, 'setup-sentinel'), 'retain-me');
              throw primary;
            },
          });
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toBe(primary);
      expect(root).toBeDefined();
      expect(home?.startsWith(`${root}${path.sep}`)).toBe(true);
      expect(fs.readFileSync(path.join(home!, 'setup-sentinel'), 'utf8')).toBe('retain-me');
      expect(inspectRetention(runRoot, root)).toMatchObject({
        kind: 'preserve', reasons: ['fixture_setup_failed'],
      });
    } finally {
      if (root) discardControlledWorkspace({ root, home: home! });
    }
  });

  it('initialization and retention failures preserve the first cause and workspace', () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled setup and retention failure');
    let root: string | undefined;
    try {
      const failure = (() => {
        try {
          createConfigRepairWorkspace('http://127.0.0.1:1/v1', undefined, {
            afterInitialize: initializedRoot => {
              root = initializedRoot;
              const record = path.join(runRoot, 'test-resource-failures.jsonl');
              fs.rmSync(record);
              fs.mkdirSync(record);
              throw primary;
            },
          });
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(failure.errors[0]).toBe(primary);
      expect(failure.errors[1]).toMatchObject({
        name: 'RetentionWriteError', publication: 'not_published',
      });
      expect(fs.existsSync(path.join(root!, '.test-home'))).toBe(true);
    } finally {
      if (root) discardControlledWorkspace({ root, home: path.join(root, '.test-home') });
    }
  });

  it('published completion with fsync and retained-open failures stops local deletion', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const record = path.join(runRoot, 'test-resource-failures.jsonl');
    const completeFault = Object.assign(new Error('controlled complete fsync EIO'), { code: 'EIO' });
    const retainFault = Object.assign(new Error('controlled retain open ENOSPC'), { code: 'ENOSPC' });
    const actualOpen = fs.openSync;
    const actualFsync = fs.fsyncSync;
    let appendCount = 0;
    let ownedFd: number | undefined;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file: any, ...args: any[]) => {
      if (file === record && args[0] === 'a') {
        appendCount += 1;
        if (appendCount > 1) throw retainFault;
        ownedFd = actualOpen(file, ...args);
        return ownedFd;
      }
      return actualOpen(file, ...args);
    });
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
      if (fd === ownedFd) throw completeFault;
      return actualFsync(fd);
    });
    try {
      fs.writeFileSync(path.join(workspace.home, 'sentinel'), 'original evidence');
      const failure = await finishConfigRepairCase(workspace, async () => 42).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.errors[0]).toMatchObject({
        name: 'RetentionWriteError', publication: 'published', cause: completeFault,
      });
      expect(failure.errors[1]).toMatchObject({
        name: 'RetentionWriteError', publication: 'not_published', cause: retainFault,
      });
      expect(appendCount).toBe(2);
      expect(inspectRetention(runRoot, workspace.root)).toEqual({ kind: 'allow' });
      expect(fs.existsSync(workspace.root)).toBe(true);
      expect(fs.readFileSync(path.join(workspace.home, 'sentinel'), 'utf8')).toBe('original evidence');
    } finally {
      openSpy.mockRestore();
      fsyncSpy.mockRestore();
      discardControlledWorkspace(workspace);
    }
  });

  it('request snapshot failure is ordered after the business failure and prevents completion', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled primary before snapshot failure');
    try {
      fs.mkdirSync(path.join(workspace.root, 'http-requests.json'));
      const failure = await finishConfigRepairCase(workspace, async () => {
        throw primary;
      }, { requests: () => [] }).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(failure.errors[0]).toBe(primary);
      expect(failure.errors[1]).toMatchObject({ code: 'EISDIR' });
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['test_failed'],
      });
    } finally {
      discardControlledWorkspace(workspace);
    }
  });
});


describe('Phase 2237 Z04 HTTP lifecycle regressions', () => {
  it('C22 preserves evidence after a real listen EADDRINUSE failure', async () => {
    const runRoot = useIsolatedRunRoot();
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => {
        blocker.off('error', reject);
        resolve();
      });
    });
    const address = blocker.address();
    if (address === null || typeof address === 'string') throw new Error('listen blocker has no port');
    let closeConfirmed = false;
    try {
      const failure = await startConfigRepairServer({
        listen: (server, onListening) => server.listen(address.port, '127.0.0.1', onListening),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toMatchObject({ code: 'EADDRINUSE' });
      expect(failure.evidence.closeFacts.callback).toBe('not_listening');
      closeConfirmed = failure.evidence.state === 'closed';
      expect(closeConfirmed).toBe(true);
      const [fixtureDir] = httpFixtureDirs(runRoot);
      expect(inspectRetention(runRoot, fixtureDir)).toMatchObject({
        kind: 'preserve', reasons: ['http_fixture_failed'],
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        blocker.close(error => error ? reject(error) : resolve());
      });
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('C22 aggregates real socket and running server error events before closing', async () => {
    const runRoot = useIsolatedRunRoot();
    const socketFault = new Error('controlled running socket error');
    const serverFault = new Error('controlled running server error');
    let connected!: net.Socket;
    let owned!: http.Server;
    let connection!: Promise<void>;
    const server = await startConfigRepairServer({
      onListening: instance => {
        owned = instance;
        connection = new Promise<void>(resolve => {
          instance.once('connection', socket => {
            connected = socket;
            resolve();
          });
        });
      },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const client = net.connect({ host: '127.0.0.1', port: Number(new URL(server.baseUrl).port) });
    let closeConfirmed = false;
    try {
      await connection;
      connected.emit('error', socketFault);
      owned.emit('error', serverFault);
      const failure = await server.close().catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(socketFault);
      expect(failure.errors).toContain(serverFault);
      expect(failure.evidence.errors).toEqual(expect.arrayContaining([
        { operation: 'socket.error', error: socketFault },
        { operation: 'server.error', error: serverFault },
      ]));
      closeConfirmed = failure.evidence.state === 'closed';
      expect(closeConfirmed).toBe(true);
      expect(inspectRetention(runRoot, fixtureDir)).toMatchObject({
        kind: 'preserve', reasons: ['http_fixture_failed'],
      });
    } finally {
      client.destroy();
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('C22 keeps close failure first when retained publication also fails', async () => {
    const runRoot = useIsolatedRunRoot();
    const closeFault = new Error('controlled server close callback failure');
    let port = 0;
    const server = await startConfigRepairServer({
      onListening: instance => {
        const address = instance.address();
        if (address === null || typeof address === 'string') throw new Error('server has no port');
        port = address.port;
        const actualClose = instance.close.bind(instance);
        instance.close = ((callback?: (error?: Error) => void) => actualClose(
          () => callback?.(closeFault),
        )) as http.Server['close'];
      },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const retentionPath = path.join(runRoot, 'test-resource-failures.jsonl');
    fs.rmSync(retentionPath);
    fs.mkdirSync(retentionPath);
    let closeConfirmed = false;
    try {
      const failure = await server.close().catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(closeFault);
      expect(failure.errors[0]).toBeInstanceOf(AggregateError);
      expect(failure.errors[0].cause).toBe(closeFault);
      expect(failure.errors[1]).toMatchObject({ name: 'RetentionWriteError' });
      expect(failure.evidence.errors).toContainEqual({ operation: 'server.close', error: closeFault });
      expect(failure.evidence.closeFacts.callback).toBe('error');
      await expectPortRefused(port);
      closeConfirmed = true;
      expect(fs.existsSync(fixtureDir)).toBe(true);
    } finally {
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('C22 records a close callback arriving after the observation deadline', async () => {
    const runRoot = useIsolatedRunRoot();
    let port = 0;
    let releaseClose: (() => void) | undefined;
    let released = false;
    const server = await startConfigRepairServer({
      closeTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
      onListening: instance => {
        const address = instance.address();
        if (address === null || typeof address === 'string') throw new Error('server has no port');
        port = address.port;
        const actualClose = instance.close.bind(instance);
        instance.close = ((callback?: (error?: Error) => void) => {
          releaseClose = () => {
            released = true;
            callback?.();
          };
          return actualClose(() => { /* hold only the callback past the deadline */ });
        }) as http.Server['close'];
      },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    let closeConfirmed = false;
    try {
      const failure = await server.close().catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.evidence.state).toBe('unconfirmed');
      expect(failure.evidence.closeFacts.callback).toBe('deadline');
      expect(failure.evidence.errors.some((entry: { operation: string }) =>
        entry.operation === 'server.close_deadline')).toBe(true);
      await expectPortRefused(port);
      expect(releaseClose).toBeDefined();
      releaseClose!();
      closeConfirmed = true;
      const record = fs.readFileSync(path.join(runRoot, 'test-resource-failures.jsonl'), 'utf8');
      expect(record).toContain('"event":"close_callback"');
      expect(record).toContain('"lateFact"');
      expect(fs.existsSync(fixtureDir)).toBe(true);
    } finally {
      if (!released) releaseClose?.();
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });
});
