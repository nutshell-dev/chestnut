
import { describe, it, expect } from 'vitest';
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

async function startWorkspaceAccess(
  args: string[],
  signal: AbortSignal,
  execute: typeof runChildProcess = runChildProcess,
): Promise<{ root: string; operation: Promise<void> }> {
  const root = await createTrackedTempDir('workspace-access-');
  const operation = withCleanupPreservingError(async () => {
    const result = await execute(process.execPath, [path.resolve('dist/cli.js'), ...args], {
      cwd: root,
      env: {
        ...process.env, CHESTNUT_ROOT: root,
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

describe('workspace CLI caller access', () => {
  it.for([
    ['init'],
    ['dispatch-skill', 'list'],
    ['dispatch-skill', 'history', 'sample'],
    ['dispatch-skill', 'edit', 'begin', 'sample'],
    ['dispatch-skill', 'edit', 'submit', 'sample', '--reason', 'test'],
    ['dispatch-skill', 'delete', 'sample'],
    ['dispatch-skill', 'edit', 'status', 'sample'],
    ['config', 'provider', 'add'],
    ['config', 'provider', 'remove', 'sample'],
    ['config', 'provider', 'set-primary', 'sample'],
    ['config', 'provider', 'move', 'sample', '1'],
    ['config', 'provider', 'login', 'sample'],
    ['config', 'provider', 'logout', 'sample'],
  ])('rejects %j before workspace or credential effects', async (args, context) => {
    const { operation } = await startWorkspaceAccess(args, context.signal);
    context.onTestFinished(() => operation);
    await operation;
  });

  it('preserves the real caller fixture when its child exit is unconfirmed', async () => {
    const failure = unconfirmedFailure();
    const { root, operation } = await startWorkspaceAccess(
      ['init'],
      new AbortController().signal,
      async () => { throw failure; },
    );
    const observed = await operation.then(() => undefined, (error: unknown) => error);
    expect(observed).toBe(failure);
    expect(existsSync(root)).toBe(true);
    await cleanupTempDir(root);
  });
});
