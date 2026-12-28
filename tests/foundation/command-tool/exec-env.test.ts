import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createExecTool } from '../../../src/foundation/command-tool/exec.js';
import {
  AGENT_INVOCATION_ENV,
  decodeAgentInvocation,
} from '../../../src/foundation/command-tool/env.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { printEnvCommand, printEnvPairCommand } from './platform-commands.js';

describe('exec tool env injection', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTrackedTempDir('exec-env-');
  });

  afterEach(async () => {
    await cleanupTempDir(dir);
  });

  async function makeCtx(
    subagentTaskId?: string,
    clawId = 'test-claw',
    access = makeTestAgentAccess({ subject: clawId }),
  ) {
    const clawDir = dir;
    const workspaceDir = path.join(clawDir, 'clawspace');
    await fs.promises.mkdir(workspaceDir, { recursive: true });
    const fsImpl = new NodeFileSystem({ baseDir: clawDir });
    await fsImpl.ensureDir('.');
    const ctx = new ExecContextImpl({
      access,
      clawId,
      clawDir,
      profile: 'full',
      fs: fsImpl,
      workspaceDir,
      syncDir: path.join(clawDir, 'tasks', 'sync'),
      subagentTaskId,
    });
    return { ctx, dir: clawDir };
  }

  // @verifies CommandTool-AGENT-ENV
  it('ctx.subagentTaskId set → spawn child env contains CHESTNUT_SUBAGENT_TASK_ID', async () => {
    const { ctx } = await makeCtx('task-fixture-123');
    const tool = createExecTool();
    const result = await tool.execute({ command: printEnvCommand('CHESTNUT_SUBAGENT_TASK_ID') }, ctx);
    expect(result.success).toBe(true);
    expect((result.content as string).trim()).toBe('task-fixture-123');
  });

  // @verifies CommandTool-AGENT-ENV
  it('ctx.subagentTaskId unset → env not injected', async () => {
    const { ctx } = await makeCtx();
    const tool = createExecTool();
    const result = await tool.execute({ command: printEnvCommand('CHESTNUT_SUBAGENT_TASK_ID') }, ctx);
    expect(result.success).toBe(true);
    expect((result.content as string).trim()).toBe('');
  });

  // phase 1986 Step G：每次 exec 注入调用者 agent 身份
  // @verifies CommandTool-AGENT-ENV
  it('主代理 exec（无 subagentTaskId）→ CHESTNUT_CALLER_AGENT_ID = clawId', async () => {
    const { ctx } = await makeCtx();
    const tool = createExecTool();
    const result = await tool.execute({ command: printEnvCommand('CHESTNUT_CALLER_AGENT_ID') }, ctx);
    expect(result.success).toBe(true);
    expect((result.content as string).trim()).toBe('test-claw');
    // 既有 subagent env 行为保留：未设时不注入
    const sub = await tool.execute({ command: printEnvCommand('CHESTNUT_SUBAGENT_TASK_ID') }, ctx);
    expect((sub.content as string).trim()).toBe('');
  });

  it('不向命令子进程泄漏未授权宿主 secret', async () => {
    const { ctx } = await makeCtx();
    const secretKey = 'PHASE2146_UNAUTHORIZED_SECRET';
    const previousSecret = process.env[secretKey];
    process.env[secretKey] = 'do-not-inherit';
    try {
      const result = await createExecTool().execute({ command: printEnvCommand(secretKey) }, ctx);
      expect(result.success).toBe(true);
      expect((result.content as string).trim()).toBe('');
    } finally {
      if (previousSecret === undefined) delete process.env[secretKey];
      else process.env[secretKey] = previousSecret;
    }
  });

  // @verifies CommandTool-AGENT-ENV
  it('子代理 exec → caller env 与 subagent task env 并存（同为 task id）', async () => {
    const { ctx } = await makeCtx('spawn-abc', 'spawn-abc');
    const tool = createExecTool();
    const result = await tool.execute(
      { command: printEnvPairCommand('CHESTNUT_CALLER_AGENT_ID', 'CHESTNUT_SUBAGENT_TASK_ID') },
      ctx,
    );
    expect(result.success).toBe(true);
    expect((result.content as string).trim()).toBe('spawn-abc/spawn-abc');
  });

  it('CHESTNUT_AGENT_INVOCATION switches with each ctx clawId/access without reusing old values', async () => {
    // @verifies CommandTool-ACCESS-PROPAGATION
    const tool = createExecTool();
    const firstAccess = makeTestAgentAccess({ subject: 'motion' });
    const secondAccess = makeTestAgentAccess({ subject: 'other-claw' });
    const { ctx: firstCtx } = await makeCtx(undefined, 'first-claw', firstAccess);
    const { ctx: secondCtx } = await makeCtx('task-2', 'second-claw', secondAccess);

    const first = await tool.execute({ command: printEnvCommand(AGENT_INVOCATION_ENV) }, firstCtx);
    const second = await tool.execute({ command: printEnvCommand(AGENT_INVOCATION_ENV) }, secondCtx);
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(decodeAgentInvocation(first.content.trim())).toEqual({
      actorId: 'first-claw',
      access: firstAccess,
    });
    expect(decodeAgentInvocation(second.content.trim())).toEqual({
      actorId: 'second-claw',
      access: secondAccess,
    });
  });
});
