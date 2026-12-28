/**
 * Phase 769 — L2c CommandTool createExecWithHandle tests
 *
 * Verifies the low-level exec handle factory reuses argument resolution and
 * surfaces preExecGuard denials as exceptions, using real ExecContextImpl and real subprocesses.
 */

import { afterEach, describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createExecTool, createExecWithHandle } from '../../../src/foundation/command-tool/exec.js';
import { decodeAgentInvocation } from '../../../src/foundation/command-tool/env.js';
import {
  PROCESS_EXEC_TIMEOUT_MIN_MS,
  ProcessExecError,
  type ExecutionIdentity,
} from '../../../src/foundation/process-exec/index.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import type { AgentAccessBinding } from '../../../src/foundation/tools/agent-access.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../../helpers/test-timeouts.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  EMPTY_OUTPUT_COMMAND,
  IS_WINDOWS,
  PRINT_WORKING_DIRECTORY_COMMAND,
  printEnvCommand,
} from './platform-commands.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await cleanupTempDir(dir);
});

async function makeCtx(overrides: {
  clawId?: string;
  access?: AgentAccessBinding;
  signal?: AbortSignal;
  subagentTaskId?: string;
} = {}): Promise<ExecContextImpl> {
  const clawDir = await createTrackedTempDir('exec-handle-');
  tempDirs.push(clawDir);
  const workspaceDir = path.join(clawDir, 'clawspace');
  await fs.promises.mkdir(workspaceDir, { recursive: true });
  const clawId = overrides.clawId ?? 'test-claw';
  return new ExecContextImpl({
    clawId,
    clawDir,
    workspaceDir,
    syncDir: path.join(clawDir, 'tasks', 'sync'),
    profile: 'full',
    access: overrides.access ?? makeTestAgentAccess({ subject: clawId }),
    fs: new NodeFileSystem({ baseDir: clawDir }),
    signal: overrides.signal,
    subagentTaskId: overrides.subagentTaskId,
  });
}

function sleepCommand(seconds: number): string {
  return IS_WINDOWS
    ? `"${process.execPath}" -e "setTimeout(() => {}, ${seconds * 1000})"`
    : `sleep ${seconds}`;
}

function echoCommand(text: string): string {
  return IS_WINDOWS ? `echo ${text}` : `printf '%s' '${text}'`;
}

describe('createExecWithHandle', () => {
  it('should return ExecHandle for valid command', async () => {
    // @verifies CommandTool-EXEC-HANDLE
    const execWithHandle = createExecWithHandle();
    const ctx = await makeCtx();
    const identities: ExecutionIdentity[] = [];
    const handle = await execWithHandle({
      command: echoCommand('hello'),
      onExecutionIdentity: identity => { identities.push(identity); },
    }, ctx);
    expect('kill' in handle).toBe(false);
    expect('pid' in handle).toBe(false);
    expect(typeof handle.subscribeOutput).toBe('function');
    expect(typeof handle.detach).toBe('function');
    expect(typeof handle.terminate).toBe('function');
    expect(identities).toHaveLength(1);
    expect(identities[0]).toEqual(handle.identity);
    const result = await handle.promise;
    expect(result.exitCode).toBe(0);
    expect(result.output.trim()).toBe('hello');
  });

  it('should resolve workspaceDir-relative cwd', async () => {
    const execWithHandle = createExecWithHandle();
    const ctx = await makeCtx();
    const subdir = path.join(ctx.workspaceDir, 'nested');
    await fs.promises.mkdir(subdir, { recursive: true });
    const handle = await execWithHandle({ command: PRINT_WORKING_DIRECTORY_COMMAND, cwd: 'nested' }, ctx);
    const result = await handle.promise;
    expect(result.exitCode).toBe(0);
    expect(fs.realpathSync(result.output.trim())).toBe(fs.realpathSync(subdir));
  });

  it('should inject CHESTNUT_SUBAGENT_TASK_ID when ctx.subagentTaskId is set', async () => {
    const execWithHandle = createExecWithHandle();
    const ctx = await makeCtx({ subagentTaskId: 'subagent-fixture-456' });
    const handle = await execWithHandle({ command: printEnvCommand('CHESTNUT_SUBAGENT_TASK_ID') }, ctx);
    const result = await handle.promise;
    expect(result.exitCode).toBe(0);
    expect(result.output.trim()).toBe('subagent-fixture-456');
  });

  it('should block command when preExecGuard returns false', async () => {
    const execWithHandle = createExecWithHandle(() => ({
      allow: false,
      guardKind: 'test',
      reason: 'motion self-kill guard',
    }));
    const ctx = await makeCtx();
    await expect(execWithHandle({ command: 'kill $$' }, ctx)).rejects.toThrow('motion self-kill guard');
  });

  it('should throw (not return ToolResult) on preExecGuard deny', async () => {
    const execWithHandle = createExecWithHandle(() => ({
      allow: false,
      guardKind: 'test',
      reason: 'denied',
    }));
    const ctx = await makeCtx();
    let threw = false;
    try {
      await execWithHandle({ command: EMPTY_OUTPUT_COMMAND }, ctx);
    } catch (err) {
      threw = true;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('denied');
    }
    expect(threw).toBe(true);
  });

  it('rejects handle creation explicitly on pre-aborted signal or invalid deadline', async () => {
    // @verifies CommandTool-EXEC-HANDLE
    const execWithHandle = createExecWithHandle();
    const controller = new AbortController();
    controller.abort();
    const abortedCtx = await makeCtx({ signal: controller.signal });
    await expect(execWithHandle({ command: sleepCommand(30) }, abortedCtx))
      .rejects.toBeInstanceOf(ProcessExecError);

    const deadlineCtx = await makeCtx();
    await expect(execWithHandle({ command: sleepCommand(30), deadlineAtMs: -1 }, deadlineCtx))
      .rejects.toBeInstanceOf(ProcessExecError);
  });

  it('passes ctx.signal cancellation to the running handle termination facts', async () => {
    // @verifies CommandTool-EXEC-HANDLE
    const execWithHandle = createExecWithHandle();
    const controller = new AbortController();
    const ctx = await makeCtx({ signal: controller.signal });
    const handle = await execWithHandle({ command: sleepCommand(30) }, ctx);
    controller.abort();

    const err = await handle.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcessExecError);
    const failure = err as ProcessExecError;
    expect(failure.termination?.status).toBe('gone');
    expect(failure.termination?.trigger).toBe('abort');
  });

  it('propagates each call ctx identity without reusing the previous execution', async () => {
    // @verifies CommandTool-ACCESS-PROPAGATION
    const execWithHandle = createExecWithHandle();
    const accessA = makeTestAgentAccess({ subject: 'motion' });
    const accessB = makeTestAgentAccess({ subject: 'claw-b' });
    const ctxA = await makeCtx({ clawId: 'claw-a', access: accessA, subagentTaskId: 'task-a' });
    const ctxB = await makeCtx({ clawId: 'claw-b', access: accessB });

    const command = `"${process.execPath}" -e "process.stdout.write(JSON.stringify({caller:process.env.CHESTNUT_CALLER_AGENT_ID??'',task:process.env.CHESTNUT_SUBAGENT_TASK_ID??'',envelope:process.env.CHESTNUT_AGENT_INVOCATION??''}))"`;
    const first = await (await execWithHandle({ command }, ctxA)).promise;
    const second = await (await execWithHandle({ command }, ctxB)).promise;

    const firstEnv = JSON.parse(first.output) as { caller: string; task: string; envelope: string };
    const secondEnv = JSON.parse(second.output) as { caller: string; task: string; envelope: string };
    expect(firstEnv.caller).toBe('claw-a');
    expect(firstEnv.task).toBe('task-a');
    expect(decodeAgentInvocation(firstEnv.envelope)).toEqual({ actorId: 'claw-a', access: accessA });

    expect(secondEnv.caller).toBe('claw-b');
    expect(secondEnv.task).toBe('');
    expect(decodeAgentInvocation(secondEnv.envelope)).toEqual({ actorId: 'claw-b', access: accessB });
  });

  it('new factory instances do not resume or reuse prior handles', async () => {
    // @verifies CommandTool-RECOVERY-SCOPE
    const firstFactory = createExecWithHandle();
    const ctx = await makeCtx();
    const firstHandle = await firstFactory({ command: echoCommand('first-run') }, ctx);
    const firstResult = await firstHandle.promise;
    expect(firstResult.output.trim()).toBe('first-run');

    const secondFactory = createExecWithHandle();
    const secondHandle = await secondFactory({ command: echoCommand('second-run') }, ctx);
    expect(secondHandle).not.toBe(firstHandle);
    const secondResult = await secondHandle.promise;
    expect(secondResult.exitCode).toBe(0);
    expect(secondResult.output.trim()).toBe('second-run');
  });
});

/**
 * Phase 1269 Step D — createExecWithHandle identity/terminate 透传不丢字段
 */
describe('createExecWithHandle execution identity passthrough (phase 1269)', () => {
  it('handle carries identity and L1-owned terminate through the L2 factory', async () => {
    // @verifies CommandTool-EXEC-HANDLE
    const execWithHandle = createExecWithHandle();
    const ctx = await makeCtx();
    const identities: ExecutionIdentity[] = [];
    const handle = await execWithHandle({
      command: sleepCommand(30),
      onExecutionIdentity: identity => { identities.push(identity); },
    }, ctx);

    expect('kill' in handle).toBe(false);
    expect('pid' in handle).toBe(false);
    expect(handle.identity).toBeDefined();
    expect(handle.identity!.leaderPid).toBeGreaterThan(0);
    expect(handle.identity!.processGroupId).toBe(handle.identity!.leaderPid);
    expect(identities).toEqual([handle.identity]);

    const outcome = await handle.terminate();
    expect(outcome.status).toBe('gone');
    expect(outcome.trigger).toBe('caller_requested');
    expect(outcome.identity).toEqual(handle.identity);

    const err = await handle.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcessExecError);
    expect((err as ProcessExecError).termination!.status).toBe('gone');
    expect((err as ProcessExecError).termination!.identity).toEqual(handle.identity);
  });
});

/**
 * Phase 1272 Step C — createExecWithHandle absolute deadline passthrough
 */
describe('createExecWithHandle deadline passthrough (phase 1272 Step C)', () => {
  it('forwards deadlineAtMs to L1 untouched (absolute deadline fires, no relative clamp)', async () => {
    // @verifies CommandTool-TIMEOUT-BUDGET
    const DEADLINE_AHEAD_MS = 50; // ≫ scheduling jitter, ≪ the 30s relative default
    const execWithHandle = createExecWithHandle();
    const ctx = await makeCtx();
    const handle = await execWithHandle(
      { command: sleepCommand(10), deadlineAtMs: Date.now() + DEADLINE_AHEAD_MS },
      ctx,
    );
    const err = await handle.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcessExecError);
    const error = err as ProcessExecError;
    expect(error.message).toContain('absolute deadline');
    expect(error.termination!.trigger).toBe('timeout');
    expect(error.termination!.status).toBe('gone');
  });

  it('rejects timeoutMs + deadlineAtMs together before spawning any subprocess', async () => {
    // @verifies CommandTool-MUTEX-RUNTIME
    const execWithHandle = createExecWithHandle();
    const ctx = await makeCtx();
    const probeFile = path.join(ctx.workspaceDir, 'should-not-exist.txt');
    const command = `"${process.execPath}" -e "require('node:fs').writeFileSync(${JSON.stringify(probeFile)}, 'ran')"`;

    await expect(
      // @ts-expect-error phase 1272: the two timeout strategies are mutually exclusive at the type level
      execWithHandle({
        command,
        timeoutMs: PROCESS_EXEC_TIMEOUT_MIN_MS,
        deadlineAtMs: Date.now() + PROCESS_EXEC_TIMEOUT_MIN_MS,
      }, ctx),
    ).rejects.toThrow('mutually exclusive');
    expect(fs.existsSync(probeFile)).toBe(false);
  });

  it('relative timeoutMs path is unchanged', async () => {
    // @verifies CommandTool-TIMEOUT-BUDGET
    const execWithHandle = createExecWithHandle();
    const ctx = await makeCtx();
    const handle = await execWithHandle({ command: echoCommand('ok'), timeoutMs: WAIT_FOR_DEFAULT_BUDGET_MS }, ctx);
    const result = await handle.promise;
    expect(result.exitCode).toBe(0);
    expect(result.output.trim()).toBe('ok');
  });

  it('explicit relative timeoutMs overrides the default budget in both entries', async () => {
    // @verifies CommandTool-TIMEOUT-BUDGET
    const ctx = await makeCtx();
    const startedAt = Date.now();
    const toolResult = await createExecTool().execute({
      command: sleepCommand(5),
      timeoutMs: PROCESS_EXEC_TIMEOUT_MIN_MS,
    }, ctx);
    expect(toolResult.success).toBe(false);
    expect(toolResult.content).toContain(`${PROCESS_EXEC_TIMEOUT_MIN_MS}ms`);

    const handle = await createExecWithHandle()({
      command: sleepCommand(5),
      timeoutMs: PROCESS_EXEC_TIMEOUT_MIN_MS,
    }, ctx);
    const err = await handle.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcessExecError);
    expect((err as ProcessExecError).message).toContain(`${PROCESS_EXEC_TIMEOUT_MIN_MS}ms`);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });
});
