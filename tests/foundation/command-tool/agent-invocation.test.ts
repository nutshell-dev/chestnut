import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
  AgentInvocationError,
  decodeAgentInvocation,
  encodeAgentInvocation,
} from '../../../src/foundation/command-tool/env.js';
import { createExecTool, createExecWithHandle } from '../../../src/foundation/command-tool/exec.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { printEnvCommand } from './platform-commands.js';

const ACTOR = 'real-subagent-task';
const ACCESS = makeTestAgentAccess({ subject: 'motion' });

function ctx(subagentTaskId?: string) {
  return makeExecContext({
    workspaceDir: process.cwd(),
    clawId: ACTOR,
    access: ACCESS,
    subagentTaskId: arguments.length === 0 ? ACTOR : subagentTaskId,
  });
}

async function readToolEnv(key: string): Promise<string> {
  const result = await createExecTool().execute({ command: printEnvCommand(key) }, ctx());
  expect(result.success).toBe(true);
  return result.content.trim();
}

describe('agent invocation envelope codec', () => {
  afterEach(() => vi.unstubAllEnvs());

  // @verifies CommandTool-ENVELOPE-CODEC
  it('round-trips the real actor and effective access without changing either', () => {
    const encoded = encodeAgentInvocation({ actorId: ACTOR, access: ACCESS });
    expect(JSON.parse(encoded)).toEqual({ schema_version: 1, actorId: ACTOR, access: ACCESS });
    expect(decodeAgentInvocation(encoded)).toEqual({ actorId: ACTOR, access: ACCESS });
    expect(decodeAgentInvocation(encoded).actorId).not.toBe(ACCESS.subject);
  });

  // @verifies CommandTool-ENVELOPE-CODEC
  it.each([
    ['empty', ''],
    ['null', 'null'],
    ['array', '[]'],
    ['bad JSON', '{'],
    ['unknown version', JSON.stringify({ schema_version: 2, actorId: ACTOR, access: ACCESS })],
    ['extra key', JSON.stringify({ schema_version: 1, actorId: ACTOR, access: ACCESS, extra: true })],
    ['missing access', JSON.stringify({ schema_version: 1, actorId: ACTOR })],
    ['empty actor', JSON.stringify({ schema_version: 1, actorId: '', access: ACCESS })],
    ['null actor', JSON.stringify({ schema_version: 1, actorId: null, access: ACCESS })],
    ['null access', JSON.stringify({ schema_version: 1, actorId: ACTOR, access: null })],
    ['extra access key', JSON.stringify({
      schema_version: 1,
      actorId: ACTOR,
      access: { ...ACCESS, extra: true },
    })],
  ])('strictly rejects %s', (_label, raw) => {
    expect(() => decodeAgentInvocation(raw)).toThrowError(AgentInvocationError);
  });
});

describe('CommandTool agent invocation transport', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('createExecTool injects matching actor/access and keeps the legacy actor marker', async () => {
    const decoded = decodeAgentInvocation(await readToolEnv(AGENT_INVOCATION_ENV));
    expect(decoded).toEqual({ actorId: ACTOR, access: ACCESS });
    expect(await readToolEnv(CALLER_AGENT_ID_ENV)).toBe(ACTOR);
    expect(await readToolEnv(SUBAGENT_TASK_ID_ENV)).toBe(ACTOR);
  });

  it('createExecWithHandle uses the same envelope and real actor', async () => {
    const handle = await createExecWithHandle()({
      command: printEnvCommand(AGENT_INVOCATION_ENV),
    }, ctx());
    const result = await handle.promise;
    expect(result.exitCode).toBe(0);
    expect(decodeAgentInvocation(result.output.trim())).toEqual({ actorId: ACTOR, access: ACCESS });

    const actorHandle = await createExecWithHandle()({
      command: printEnvCommand(CALLER_AGENT_ID_ENV),
    }, ctx());
    expect((await actorHandle.promise).output.trim()).toBe(ACTOR);
  });

  it('explicitly clears an inherited task marker when this execution has none', async () => {
    vi.stubEnv(SUBAGENT_TASK_ID_ENV, 'stale-parent-task');
    const result = await createExecTool().execute(
      { command: printEnvCommand(SUBAGENT_TASK_ID_ENV) },
      ctx(undefined),
    );
    expect(result.success).toBe(true);
    expect(result.content.trim()).toBe('');
  });

  it('overrides stale parent actor/envelope values instead of accepting them', async () => {
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'stale-actor');
    vi.stubEnv(AGENT_INVOCATION_ENV, '{"schema_version":99}');
    expect(await readToolEnv(CALLER_AGENT_ID_ENV)).toBe(ACTOR);
    expect(decodeAgentInvocation(await readToolEnv(AGENT_INVOCATION_ENV)).access).toEqual(ACCESS);
  });
});
