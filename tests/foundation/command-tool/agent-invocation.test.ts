import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
  AgentInvocationError,
  decodeAgentInvocation,
  encodeAgentInvocation,
} from '../../../src/foundation/command-tool/env.js';
import { createExecTool, createExecWithHandle } from '../../../src/foundation/command-tool/exec.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import type { AgentAccessBinding } from '../../../src/foundation/tools/agent-access.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { printEnvCommand } from './platform-commands.js';

const ACTOR = 'real-subagent-task';
const ACCESS = makeTestAgentAccess({ subject: 'motion' });

let dataDir: string;
let workspaceDir: string;

beforeEach(async () => {
  dataDir = await createTrackedTempDir('agent-invocation-');
  workspaceDir = path.join(dataDir, 'clawspace');
  await fs.promises.mkdir(workspaceDir, { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupTempDir(dataDir);
});

function ctx(
  subagentTaskId?: string,
  overrides: { clawId?: string; access?: AgentAccessBinding } = {},
): ExecContextImpl {
  const clawId = overrides.clawId ?? ACTOR;
  return new ExecContextImpl({
    clawId,
    clawDir: dataDir,
    workspaceDir,
    syncDir: path.join(dataDir, 'tasks', 'sync'),
    profile: 'full',
    access: overrides.access ?? ACCESS,
    fs: new NodeFileSystem({ baseDir: dataDir }),
    subagentTaskId: arguments.length === 0 ? ACTOR : subagentTaskId,
  });
}

async function readToolEnv(key: string, tool = createExecTool()): Promise<string> {
  const result = await tool.execute({ command: printEnvCommand(key) }, ctx());
  expect(result.success).toBe(true);
  return result.content.trim();
}

describe('agent invocation envelope codec', () => {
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
  it('createExecTool injects matching actor/access and keeps the legacy actor marker', async () => {
    // @verifies CommandTool-ACCESS-PROPAGATION
    const decoded = decodeAgentInvocation(await readToolEnv(AGENT_INVOCATION_ENV));
    expect(decoded).toEqual({ actorId: ACTOR, access: ACCESS });
    expect(await readToolEnv(CALLER_AGENT_ID_ENV)).toBe(ACTOR);
    expect(await readToolEnv(SUBAGENT_TASK_ID_ENV)).toBe(ACTOR);
  });

  it('createExecWithHandle uses the same envelope and real actor', async () => {
    // @verifies CommandTool-ACCESS-PROPAGATION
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
    // @verifies CommandTool-ACCESS-PROPAGATION
    vi.stubEnv(SUBAGENT_TASK_ID_ENV, 'stale-parent-task');
    const result = await createExecTool().execute(
      { command: printEnvCommand(SUBAGENT_TASK_ID_ENV) },
      ctx(undefined),
    );
    expect(result.success).toBe(true);
    expect(result.content.trim()).toBe('');
  });

  it('overrides stale parent actor/envelope values instead of accepting them', async () => {
    // @verifies CommandTool-ACCESS-PROPAGATION
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'stale-actor');
    vi.stubEnv(AGENT_INVOCATION_ENV, '{"schema_version":99}');
    expect(await readToolEnv(CALLER_AGENT_ID_ENV)).toBe(ACTOR);
    expect(decodeAgentInvocation(await readToolEnv(AGENT_INVOCATION_ENV)).access).toEqual(ACCESS);
  });

  it('switches actorId and access.subject on consecutive calls of the same tool instance', async () => {
    // @verifies CommandTool-ACCESS-PROPAGATION
    const tool = createExecTool();
    const firstAccess = makeTestAgentAccess({ subject: 'motion' });
    const secondAccess = makeTestAgentAccess({ subject: 'claw-second' });
    const first = await tool.execute(
      { command: printEnvCommand(AGENT_INVOCATION_ENV) },
      ctx(undefined, { clawId: 'actor-first', access: firstAccess }),
    );
    const second = await tool.execute(
      { command: printEnvCommand(AGENT_INVOCATION_ENV) },
      ctx(undefined, { clawId: 'actor-second', access: secondAccess }),
    );
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(decodeAgentInvocation(first.content.trim())).toEqual({
      actorId: 'actor-first',
      access: firstAccess,
    });
    expect(decodeAgentInvocation(second.content.trim())).toEqual({
      actorId: 'actor-second',
      access: secondAccess,
    });
  });
});
