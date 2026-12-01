import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';
import { describeAgentExecutionAccess } from '../../src/assembly/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
  encodeAgentInvocation,
} from '../../src/foundation/command-tool/index.js';
import {
  AGENT_COMMAND_CONTEXT_INVALID_MESSAGE,
  AGENT_COMMAND_CONTEXT_MISMATCH_MESSAGE,
  captureCliCallerIdentity,
  registerMotionCliGuard,
} from '../../src/cli/motion-cli-guard.js';
import { makeTestAgentAccess } from '../helpers/agent-access.js';
import {
  TEST_CLI_PROCESS_TIMEOUT_MS,
  TEST_CLI_PROBE_TIMEOUT_MS,
} from '../helpers/test-timeouts.js';
import { runChildProcess } from '../utils/child-process.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const CLI_ENTRY = path.resolve('dist/cli.js');
const ACTOR = 'real-child-task';

function ownerDir(workspace: string, subject: string): string {
  return subject === 'motion'
    ? path.join(workspace, '.chestnut', 'motion')
    : path.join(workspace, '.chestnut', 'claws', subject);
}

function accessFor(workspace: string, subject: string) {
  const clawDir = ownerDir(workspace, subject);
  mkdirSync(clawDir, { recursive: true });
  writeFileSync(path.join(clawDir, 'config.yaml'), `name: ${subject}\n`);
  return describeAgentExecutionAccess({
    chestnutRoot: path.join(workspace, '.chestnut'),
    clawId: subject,
    clawDir,
    fs: new NodeFileSystem({ baseDir: path.join(workspace, '.chestnut') }),
  });
}

function agentEnv(
  workspace: string,
  subject: string,
  actorId = ACTOR,
  accessOverrides: { scope?: string; policyRevision?: string } = {},
): NodeJS.ProcessEnv {
  const access = accessFor(workspace, subject);
  const transported = accessOverrides.scope === undefined && accessOverrides.policyRevision === undefined
    ? access
    : makeTestAgentAccess({
      subject,
      scope: accessOverrides.scope ?? access.scope,
      policyRevision: accessOverrides.policyRevision ?? access.policyRevision,
    });
  return {
    ...process.env,
    CHESTNUT_ROOT: workspace,
    NODE_ENV: 'test',
    [CALLER_AGENT_ID_ENV]: actorId,
    [AGENT_INVOCATION_ENV]: encodeAgentInvocation({ actorId, access: transported }),
    [SUBAGENT_TASK_ID_ENV]: actorId,
  };
}

async function runRealCli(workspace: string, args: string[], env: NodeJS.ProcessEnv) {
  const result = await runChildProcess(process.execPath, [CLI_ENTRY, ...args], {
    cwd: workspace,
    env,
    timeoutMs: TEST_CLI_PROCESS_TIMEOUT_MS,
  });
  expect(result.error).toBeUndefined();
  return result;
}

describe('real CLI agent invocation admission', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await createTrackedTempDir('agent-invocation-cli-');
  });

  afterEach(async () => {
    await cleanupTempDir(workspace);
  });

  it('executes an ordinary peer operation after rebuilding the current owner binding', async () => {
    const result = await runRealCli(workspace, ['claw', 'peer', 'ps'], agentEnv(workspace, 'peer'));
    expect(result.status, JSON.stringify(result)).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('No background exec tasks running.');
  });

  it('keeps ordinary effective claws out of Motion while allowing a Motion-effective child actor', async () => {
    const ordinary = await runRealCli(workspace, ['claw', 'motion', 'ps'], agentEnv(workspace, 'peer'));
    expect(ordinary.status).toBe(1);
    expect(ordinary.stdout).toBe('');
    expect(ordinary.stderr).toContain('motion access denied: caller=agent operation=read');

    const motion = await runRealCli(workspace, ['claw', 'motion', 'ps'], agentEnv(workspace, 'motion'));
    expect(motion.status).toBe(0);
    expect(motion.stdout).toContain('No background exec tasks running.');
  });

  it.each([
    ['legacy only', { [AGENT_INVOCATION_ENV]: undefined }],
    ['actor conflict', { [CALLER_AGENT_ID_ENV]: 'different-actor' }],
    ['missing legacy actor', { [CALLER_AGENT_ID_ENV]: undefined }],
    ['malformed envelope', { [AGENT_INVOCATION_ENV]: '{' }],
  ])('rejects %s before an ordinary action', async (_label, patch) => {
    const result = await runRealCli(workspace, ['claw', 'peer', 'ps'], {
      ...agentEnv(workspace, 'peer'),
      ...patch,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(AGENT_COMMAND_CONTEXT_INVALID_MESSAGE);
    expect(result.stderr).toContain('operation=preAction reason=');
  });

  it.each([
    ['scope', { scope: 'c'.repeat(64) }],
    ['policy', { policyRevision: 'd'.repeat(64) }],
  ])('rejects %s mismatch before an ordinary action', async (_label, overrides) => {
    const result = await runRealCli(
      workspace,
      ['claw', 'peer', 'ps'],
      agentEnv(workspace, 'peer', ACTOR, overrides),
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(AGENT_COMMAND_CONTEXT_MISMATCH_MESSAGE);
    expect(result.stderr).toContain(`reason=${_label}-mismatch`);
  });
});

describe('captured CLI child environment', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await createTrackedTempDir('agent-invocation-child-');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    captureCliCallerIdentity();
    vi.restoreAllMocks();
    await cleanupTempDir(workspace);
  });

  it.each(['daemon', 'watchdog'])('%s child observes all three markers absent', async (name) => {
    const access = accessFor(workspace, 'motion');
    registerMotionCliGuard(new Command(), {
      describeAccess: () => access,
    });
    vi.stubEnv(CALLER_AGENT_ID_ENV, ACTOR);
    vi.stubEnv(AGENT_INVOCATION_ENV, encodeAgentInvocation({ actorId: ACTOR, access }));
    vi.stubEnv(SUBAGENT_TASK_ID_ENV, ACTOR);
    captureCliCallerIdentity();

    const observed: unknown[] = [];
    const program = new Command();
    registerMotionCliGuard(program, { describeAccess: () => access });
    program.command(name).action(async () => {
      const child = await runChildProcess(process.execPath, ['-e', `
        process.stdout.write(JSON.stringify({
          actor: Object.hasOwn(process.env, ${JSON.stringify(CALLER_AGENT_ID_ENV)}),
          envelope: Object.hasOwn(process.env, ${JSON.stringify(AGENT_INVOCATION_ENV)}),
          task: Object.hasOwn(process.env, ${JSON.stringify(SUBAGENT_TASK_ID_ENV)}),
        }));
      `], { env: process.env, timeoutMs: TEST_CLI_PROBE_TIMEOUT_MS });
      expect(child.status).toBe(0);
      observed.push(JSON.parse(child.stdout));
    });
    await program.parseAsync(['node', 'chestnut', name]);

    expect(observed).toEqual([{ actor: false, envelope: false, task: false }]);
    expect(Object.hasOwn(process.env, CALLER_AGENT_ID_ENV)).toBe(false);
    expect(Object.hasOwn(process.env, AGENT_INVOCATION_ENV)).toBe(false);
    expect(Object.hasOwn(process.env, SUBAGENT_TASK_ID_ENV)).toBe(false);
  });
});
