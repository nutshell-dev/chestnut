/**
 * Phase 2340 Step E：dispatch-skill 新编辑/删除命令的 handler 契约。
 * SkillVersions 由受控替身替换；真实技能池与 VersionStore 生命周期由
 * skill-pool*.test.ts 及 integration/skill-system-skill-pool*.test.ts 覆盖。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fsSync from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import {
  EXIT_EDIT_BASIS_REQUIRED,
  EXIT_EDIT_BUSY,
  EXIT_EDIT_CONFLICT,
  skillEditBeginCommand,
  skillEditStatusCommand,
  skillEditSubmitCommand,
  skillHistoryCommand,
} from '../../src/cli/commands/skill-edit.js';
import { dispatchSkillDeleteCommand } from '../../src/cli/commands/skill-delete.js';
import { CliError } from '../../src/cli/errors.js';
import { captureCliCallerIdentity, registerMotionCliGuard } from '../../src/cli/motion-cli-guard.js';
import { describeAgentExecutionAccess } from '../../src/assembly/index.js';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
  encodeAgentInvocation,
} from '../../src/foundation/command-tool/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { SkillVersionError, type SkillVersions } from '../../src/foundation/skill-system/index.js';
import { newUuid } from '../../src/foundation/node-utils/index.js';
import { makeMockSkillVersions } from '../helpers/skill-versions.js';
import { readSkillEditWorkspace } from '../helpers/skill-edit-output.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';

describe('技能编辑 Workspace 输出解析契约（phase 2254 Step C）', () => {
  it('LF：完整保留绝对路径中的空格、单引号、非 ASCII 与尾部空白', () => {
    const workspace = "/tmp/skill edit's/技能工作区 ";
    const output = `Edit began: edit-123\nWorkspace: ${workspace}\nBase: revision:sample/甲\n`;
    expect(readSkillEditWorkspace(output)).toBe(workspace);
  });

  it('CRLF：只移除行结束符并返回完整路径', () => {
    const workspace = "/tmp/retry workspace's/技能";
    const output = `Retry edit began: edit-456\r\nWorkspace: ${workspace}\r\nBase: revision:sample/甲\r\n`;
    expect(readSkillEditWorkspace(output)).toBe(workspace);
  });

  it.each([
    ['缺失', 'Edit began: edit-123\n'],
    ['重复', 'Workspace: /tmp/one\nWorkspace: /tmp/two\n'],
    ['空值', 'Workspace: \n'],
    ['有效值后空值（LF）', 'Workspace: /tmp/one\nWorkspace: \n'],
    ['空值后有效值（LF）', 'Workspace: \nWorkspace: /tmp/one\n'],
    ['有效值后空值（CRLF）', 'Workspace: /tmp/one\r\nWorkspace: \r\n'],
    ['空值后有效值（CRLF）', 'Workspace: \r\nWorkspace: /tmp/one\r\n'],
    ['相对路径', 'Workspace: relative/workspace\n'],
  ])('拒绝%s并附原输出', (_name, output) => {
    expect(() => readSkillEditWorkspace(output))
      .toThrow(`Expected one absolute Workspace line:\n${output}`);
  });
});

describe('dispatch-skill edit/delete CLI（phase 2340 Step E）', () => {
  let tmpDir: string;
  let savedRoot: string | undefined;
  let savedTaskEnv: string | undefined;
  let savedCallerEnv: string | undefined;
  let savedInvocationEnv: string | undefined;

  const deps = { fsFactory: (baseDir: string): FileSystem => new NodeFileSystem({ baseDir }) };
  const motionDir = () => path.join(tmpDir, '.chestnut', 'motion');

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('skill-edit-cli-');
    savedRoot = process.env.CHESTNUT_ROOT;
    savedTaskEnv = process.env.CHESTNUT_SUBAGENT_TASK_ID;
    savedCallerEnv = process.env.CHESTNUT_CALLER_AGENT_ID;
    savedInvocationEnv = process.env.CHESTNUT_AGENT_INVOCATION;
    process.env.CHESTNUT_ROOT = tmpDir;
    delete process.env.CHESTNUT_SUBAGENT_TASK_ID;
    delete process.env.CHESTNUT_CALLER_AGENT_ID;
    delete process.env.CHESTNUT_AGENT_INVOCATION;
    fsSync.mkdirSync(motionDir(), { recursive: true });
    registerMotionCliGuard(new Command(), { describeAccess: () => motionAccess() });
    captureCliCallerIdentity();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.CHESTNUT_SUBAGENT_TASK_ID;
    delete process.env.CHESTNUT_CALLER_AGENT_ID;
    delete process.env.CHESTNUT_AGENT_INVOCATION;
    captureCliCallerIdentity();
    if (savedRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = savedRoot;
    if (savedTaskEnv === undefined) delete process.env.CHESTNUT_SUBAGENT_TASK_ID;
    else process.env.CHESTNUT_SUBAGENT_TASK_ID = savedTaskEnv;
    if (savedCallerEnv === undefined) delete process.env.CHESTNUT_CALLER_AGENT_ID;
    else process.env.CHESTNUT_CALLER_AGENT_ID = savedCallerEnv;
    if (savedInvocationEnv === undefined) delete process.env.CHESTNUT_AGENT_INVOCATION;
    else process.env.CHESTNUT_AGENT_INVOCATION = savedInvocationEnv;
    await cleanupTempDir(tmpDir);
  });

  function motionAccess() {
    return describeAgentExecutionAccess({
      chestnutRoot: path.join(tmpDir, '.chestnut'),
      clawId: 'motion',
      clawDir: motionDir(),
      fs: new NodeFileSystem({ baseDir: path.join(tmpDir, '.chestnut') }),
    });
  }

  function captureAgentTask(taskId: string): void {
    Object.assign(process.env, {
      [CALLER_AGENT_ID_ENV]: taskId,
      [AGENT_INVOCATION_ENV]: encodeAgentInvocation({ actorId: taskId, access: motionAccess() }),
      [SUBAGENT_TASK_ID_ENV]: taskId,
    });
    captureCliCallerIdentity();
  }

  function captureOutput(): { stdout: string[]; restore: () => void; text: () => string } {
    const stdout: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((value: string) => { stdout.push(String(value)); return true; }) as typeof process.stdout.write;
    return {
      stdout,
      restore: () => { process.stdout.write = original; },
      text: () => stdout.join(''),
    };
  }

  function factoryFor(versions: SkillVersions) {
    return vi.fn(async () => versions);
  }

  it('begin 只传技能名，输出工作区、基准和带 --reason 的 submit 指令', async () => {
    const beginEdit = vi.fn(async () => ({
      editId: 'alpha.edit-1', skillName: 'alpha', path: '/tmp/alpha workspace', base: 'revision:1',
    }));
    const factory = factoryFor(makeMockSkillVersions({ beginEdit }));
    const cap = captureOutput();
    try {
      await skillEditBeginCommand(deps, 'alpha', { createSkillVersions: factory });
    } finally {
      cap.restore();
    }
    expect(beginEdit).toHaveBeenCalledWith({ skillName: 'alpha' });
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({
      poolDir: path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'dispatch-skills'),
    }));
    expect(cap.text()).toContain('Edit began: alpha.edit-1');
    expect(cap.text()).toContain('Workspace: /tmp/alpha workspace');
    expect(cap.text()).toContain('Base: revision:1');
    expect(cap.text()).toContain('edit submit alpha.edit-1 --reason');
    expect(cap.text()).not.toContain('Base path revision');
  });

  it('submit 序列化依据；status/history 分别展示事务字段与结构化/不透明 note', async () => {
    const submitEdit = vi.fn(async () => ({ kind: 'published' as const, editId: 'alpha.edit-1', version: 'revision:2' }));
    const editStatus = vi.fn(async () => ({
      editId: 'alpha.edit-1', skillName: 'alpha', status: 'published' as const, base: 'revision:1',
      candidate: 'revision:candidate', version: 'revision:2', current: null,
    }));
    const skillHistory = vi.fn(async () => [
      {
        version: 'revision:2', at: '2026-01-02T03:04:05.000Z', operationId: 'edit-publish-alpha.edit-1',
        note: JSON.stringify({ actor: 'user', reason: 'improve wording', sourceRefs: ['retro:c-1'] }),
      },
      { version: 'revision:1', at: '2026-01-01T00:00:00.000Z', operationId: null, note: 'opaque note' },
      { version: 'revision:0', at: '2025-12-31T00:00:00.000Z', operationId: null, note: null },
    ]);
    const factory = factoryFor(makeMockSkillVersions({ submitEdit, editStatus, skillHistory }));
    const cap = captureOutput();
    try {
      await skillEditSubmitCommand(deps, 'alpha.edit-1', {
        reason: 'improve wording', actor: 'user', ref: ['retro:c-1'],
      }, { createSkillVersions: factory });
      await skillEditStatusCommand(deps, 'alpha.edit-1', { createSkillVersions: factory });
      await skillHistoryCommand(deps, 'alpha', { createSkillVersions: factory });
    } finally {
      cap.restore();
    }
    expect(submitEdit).toHaveBeenCalledWith({
      editId: 'alpha.edit-1',
      note: JSON.stringify({ actor: 'user', reason: 'improve wording', sourceRefs: ['retro:c-1'] }),
    });
    expect(cap.text()).toContain('Edit alpha.edit-1 published: revision:2');
    expect(cap.text()).toContain('Status: published');
    expect(cap.text()).toContain('Candidate: revision:candidate');
    expect(cap.text()).toContain('Operation: edit-publish-alpha.edit-1');
    expect(cap.text()).toContain('Actor: user');
    expect(cap.text()).toContain('Source refs: retro:c-1');
    expect(cap.text()).toContain('Note: opaque note');
    expect(cap.text()).toContain('Note: none');
    expect(cap.text()).not.toContain('Parent edit:');
  });

  it('delete 删除技能并输出结果；未知技能保持 typed not_found', async () => {
    const deleteSkill = vi.fn(async () => {});
    const cap = captureOutput();
    try {
      await dispatchSkillDeleteCommand(deps, 'alpha', {
        createSkillVersions: factoryFor(makeMockSkillVersions({ deleteSkill })),
      });
    } finally {
      cap.restore();
    }
    expect(deleteSkill).toHaveBeenCalledWith('alpha');
    expect(cap.text()).toContain('Deleted dispatch skill "alpha"');

    const missing = new SkillVersionError('not_found', 'missing alpha');
    await expect(dispatchSkillDeleteCommand(deps, 'alpha', {
      createSkillVersions: factoryFor(makeMockSkillVersions({
        deleteSkill: vi.fn(async () => { throw missing; }),
      })),
    })).rejects.toMatchObject({
      message: 'Unknown dispatch skill "alpha" (nothing deleted)', cause: missing,
    });
  });

  it('submit 冲突：退出码 3，保留候选并指引从最新版本重新 begin', async () => {
    const submitEdit = vi.fn(async () => ({
      kind: 'conflict' as const, editId: 'alpha.edit-1', base: 'revision:1',
      current: 'revision:2', candidate: 'revision:candidate',
    }));
    const error = await skillEditSubmitCommand(deps, 'alpha.edit-1', { reason: 'conflicting edit' }, {
      createSkillVersions: factoryFor(makeMockSkillVersions({ submitEdit })),
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).code).toBe(EXIT_EDIT_CONFLICT);
    expect((error as CliError).message).toContain('kind=conflict');
    expect((error as CliError).message).toContain('current: revision:2');
    expect((error as CliError).message).toContain('candidate retained (not overwritten, not merged): revision:candidate');
    expect((error as CliError).message).toContain('edit begin <skill>');
    expect((error as CliError).message).not.toContain('edit retry');
  });

  it('submit busy：退出码 4，保留 operation 并允许原命令重提', async () => {
    const submitEdit = vi.fn()
      .mockResolvedValueOnce({ kind: 'busy', editId: 'alpha.edit-1', operationId: 'edit-publish-alpha.edit-1' })
      .mockResolvedValueOnce({ kind: 'published', editId: 'alpha.edit-1', version: 'revision:2' });
    const extraDeps = { createSkillVersions: factoryFor(makeMockSkillVersions({ submitEdit })) };
    const opts = { reason: 'busy path', actor: 'user' };
    const error = await skillEditSubmitCommand(deps, 'alpha.edit-1', opts, extraDeps)
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).code).toBe(EXIT_EDIT_BUSY);
    expect((error as CliError).message).toContain('kind=busy');
    expect((error as CliError).message).toContain('operation edit-publish-alpha.edit-1');
    expect((error as CliError).message).toContain('rerun the same submit command');

    const cap = captureOutput();
    try {
      await skillEditSubmitCommand(deps, 'alpha.edit-1', opts, extraDeps);
    } finally {
      cap.restore();
    }
    expect(submitEdit).toHaveBeenCalledTimes(2);
    expect(cap.text()).toContain('Edit alpha.edit-1 published: revision:2');
  });

  it('未归因 submit：退出码 5 且不调用 owner；显式 actor/ref 后可原命令重提', async () => {
    captureAgentTask(newUuid());
    const submitEdit = vi.fn(async () => ({ kind: 'published' as const, editId: 'alpha.edit-1', version: 'revision:2' }));
    const factory = factoryFor(makeMockSkillVersions({ submitEdit }));
    const error = await skillEditSubmitCommand(deps, 'alpha.edit-1', { reason: 'orphan edit' }, {
      createSkillVersions: factory,
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).code).toBe(EXIT_EDIT_BASIS_REQUIRED);
    expect((error as CliError).message).toContain('kind=basis_required');
    expect((error as CliError).message).toContain('supply --actor <identity>');
    expect(factory).not.toHaveBeenCalled();
    expect(submitEdit).not.toHaveBeenCalled();

    const cap = captureOutput();
    try {
      await skillEditSubmitCommand(deps, 'alpha.edit-1', {
        reason: 'orphan edit', actor: 'subagent:abc123', ref: ['subagent-task:task-1'],
      }, { createSkillVersions: factory });
    } finally {
      cap.restore();
    }
    expect(submitEdit).toHaveBeenCalledWith({
      editId: 'alpha.edit-1',
      note: JSON.stringify({ actor: 'subagent:abc123', reason: 'orphan edit', sourceRefs: ['subagent-task:task-1'] }),
    });
    expect(cap.text()).toContain('published: revision:2');
  });

  it('submit 缺 --reason 时在打开 owner 前拒绝，不伪造依据', async () => {
    const factory = factoryFor(makeMockSkillVersions());
    await expect(skillEditSubmitCommand(deps, 'alpha.edit-1', {}, { createSkillVersions: factory }))
      .rejects.toThrow('--reason <text> is required');
    expect(factory).not.toHaveBeenCalled();
  });
});
