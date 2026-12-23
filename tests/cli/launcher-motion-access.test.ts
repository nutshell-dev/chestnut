const LAUNCHER_ACCESS_TEST_TIMEOUT_MS = 15_000;
const LAUNCHER_ACCESS_HOOK_TIMEOUT_MS = 10_000;

import { afterAll, describe, it, expect, vi } from 'vitest';
import {
  ChildProcessLifecycleError,
  runChildProcess,
  withCleanupPreservingError,
  type ChildProcessFailureDetails,
} from '../utils/child-process.js';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { TEST_CLI_PROCESS_TIMEOUT_MS } from '../helpers/test-timeouts.js';

// This file is isolate:true; restore the pre-2215 fast-project budgets only here.
vi.setConfig({
  testTimeout: LAUNCHER_ACCESS_TEST_TIMEOUT_MS,
  hookTimeout: LAUNCHER_ACCESS_HOOK_TIMEOUT_MS,
});
afterAll(() => { vi.resetConfig(); });

async function startLauncherAccess(
  verb: string,
  signal: AbortSignal,
  execute: typeof runChildProcess = runChildProcess,
): Promise<{ root: string; operation: Promise<void> }> {
  const root = await createTrackedTempDir('launcher-access-');
  const operation = withCleanupPreservingError(async () => {
    const result = await execute(process.execPath, [path.resolve('dist/cli.js'), 'launcher', verb, '--json'], {
      cwd: root,
      env: {
        ...process.env,
        CHESTNUT_ROOT: root,
        CHESTNUT_CALLER_AGENT_ID: 'alice',
        CHESTNUT_AGENT_INVOCATION: undefined,
        CHESTNUT_SUBAGENT_TASK_ID: undefined,
      },
      input: '{}\n', timeoutMs: TEST_CLI_PROCESS_TIMEOUT_MS, signal,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Agent command context is invalid. The command was not executed.');
    expect(result.stderr).toContain('reason=missing-envelope');
    expect(result.stdout).toBe('');
    expect(existsSync(path.join(root, '.chestnut'))).toBe(false);
  }, () => cleanupTempDir(root));
  return { root, operation };
}

function unconfirmedFailure(): ChildProcessLifecycleError {
  return new ChildProcessLifecycleError({
    command: process.execPath,
    args: [],
    pid: 123,
    status: null,
    signal: null,
    stdout: '',
    stderr: '',
    errors: [],
    directChild: { state: 'unconfirmed' },
    stdio: 'detached',
    outputTruncated: true,
    outputTruncatedAt: null,
    reason: 'timeout',
    timeoutMs: TEST_CLI_PROCESS_TIMEOUT_MS,
    killGraceMs: 0,
    exitConfirmMs: 0,
    killSignals: [],
    killAttempts: [],
    killErrors: [],
    cleanup: 'detached',
    resourceEvidence: { state: 'not_configured' },
  } as ChildProcessFailureDetails, new Error('injected unconfirmed child'));
}

describe('Launcher CLI caller access', () => {
  it.for(['setup', 'status', 'start', 'send', 'stream'])(
    'rejects %s before reading stdin or accessing the workspace', async (verb, context) => {
    const { operation } = await startLauncherAccess(verb, context.signal);
    context.onTestFinished(() => operation);
    await operation;
  });

  it('preserves the real caller fixture when its child exit is unconfirmed', async () => {
    const failure = unconfirmedFailure();
    const { root, operation } = await startLauncherAccess(
      'setup',
      new AbortController().signal,
      async () => { throw failure; },
    );
    const observed = await operation.then(() => undefined, (error: unknown) => error);
    expect(observed).toBe(failure);
    expect(existsSync(root)).toBe(true);
    await cleanupTempDir(root);
  });
});
