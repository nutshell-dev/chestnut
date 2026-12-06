/**
 * Phase 1919 Step D：技能分支编辑事务 CLI 契约测试；Phase 1929 Step B 起经
 * dispatch-skill 命令族（dispatch-skill edit begin/submit/retry/status +
 * dispatch-skill history）提供。
 *
 * - handler 级（真实 Git 版本库 fixture）：begin→edit→submit 全链、冲突退出码 3 +
 *   retry 指令、busy 退出码 4（exec 锁注入）、retry 链接 parent、status/history
 *   只读展示候选与依据
 * - 反向三项：未知 edit 不落盘 / 越界路径不落盘 / 冲突非成功；缺 --reason 拒绝且
 *   不隐式生成虚构依据；来源任务解析不到 = 明确未归因而非伪造
 * - 真实链：spawn `node dist/cli.js`（CHESTNUT_ROOT 指向临时工作区 + 预置存活
 *   watchdog owner + 持久 retro 任务），验证 cwd 无关、工作区可达、CLI 准入
 *   （catalog 注册）与来源引用完整（subagent-task + retro correlation）
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, execSync, spawn } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import {
  EXIT_EDIT_BASIS_REQUIRED,
  EXIT_EDIT_BUSY,
  EXIT_EDIT_CONFLICT,
  skillEditBasisCommand,
  skillEditBeginCommand,
  skillEditRetryCommand,
  skillEditStatusCommand,
  skillEditSubmitCommand,
  skillHistoryCommand,
} from '../../src/cli/commands/skill-edit.js';
import { CliError } from '../../src/cli/errors.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { captureOwnedProcessRef, exec as realExec } from '../../src/foundation/process-exec/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import {
  createSkillVersions,
  type SkillVersionsOptions,
} from '../../src/foundation/skill-system/index.js';
import {
  deriveShortIdFromTaskId,
  makeFullTaskId,
  TASKS_QUEUES_PENDING_DIR,
} from '../../src/core/async-task-system/index.js';
import { newUuid } from '../../src/foundation/node-utils/index.js';
import { RETRO_SUBAGENT_TIMEOUT_MS_DEFAULT } from '../../src/core/evolution-system/index.js';
import { makeAudit } from '../helpers/audit.js';
import { readSkillEditWorkspace } from '../helpers/skill-edit-output.js';
import { interceptVersionStoreExec } from '../helpers/version-store-exec.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { Command } from 'commander';
import { captureCliCallerIdentity, registerMotionCliGuard } from '../../src/cli/motion-cli-guard.js';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
  encodeAgentInvocation,
} from '../../src/foundation/command-tool/index.js';
import { describeAgentExecutionAccess } from '../../src/assembly/index.js';

vi.mock('../../src/foundation/version-store/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/foundation/version-store/index.js')>()),
}));

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

const SKILL_MD = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} desc\n---\n${body}`;

/**
 * 工作流用例的显式超时预算（phase 1965 Step D）。derivation：fast project 全局 15s
 * 是 harness 默认值；这些用例做真实 fs/版本仓库/CAS 工作流，满载下可能超过 15s，
 * 但断言的是工作流语义而非 deadline。60s = 满载观察值的 ≥3× 余量。
 */
const WORKFLOW_TEST_TIMEOUT_MS = 60_000;
// The real CLI spawns several workflows, so allow twice the single-workflow budget.
const REAL_CLI_WORKFLOW_TEST_TIMEOUT_MS = 2 * WORKFLOW_TEST_TIMEOUT_MS;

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

describe.skipIf(!gitAvailable)('skill edit CLI（phase 1919 Step D）', () => {
  let tmpDir: string;
  let savedRoot: string | undefined;
  let savedTaskEnv: string | undefined;
  let savedCallerEnv: string | undefined;
  let savedInvocationEnv: string | undefined;

  const deps = { fsFactory: (baseDir: string): FileSystem => new NodeFileSystem({ baseDir }) };
  const dispatchDir = () => path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'dispatch-skills');
  const workspacesDir = () => path.join(tmpDir, '.chestnut', 'motion', 'clawspace', '.dispatch-workspaces');
  const versionStateDir = () => path.join(tmpDir, '.chestnut', 'motion', 'clawspace', '.dispatch-version-state');
  const motionDir = () => path.join(tmpDir, '.chestnut', 'motion');

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('skill edit \'cli-');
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

  function agentTaskEnv(taskId: string): NodeJS.ProcessEnv {
    return {
      [CALLER_AGENT_ID_ENV]: taskId,
      [AGENT_INVOCATION_ENV]: encodeAgentInvocation({ actorId: taskId, access: motionAccess() }),
      [SUBAGENT_TASK_ID_ENV]: taskId,
    };
  }

  function captureAgentTask(taskId: string): void {
    Object.assign(process.env, agentTaskEnv(taskId));
    captureCliCallerIdentity();
  }

  function seedDispatchSkill(name: string, body: string): void {
    const dir = path.join(dispatchDir(), name);
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.writeFileSync(path.join(dir, 'SKILL.md'), SKILL_MD(name, body));
  }

  /** 捕获 handler stdout/stderr（输出契约断言用） */
  function captureOutput(): { stdout: string[]; stderr: string[]; restore: () => void } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((s: string) => { stdout.push(String(s)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((s: string) => { stderr.push(String(s)); return true; }) as typeof process.stderr.write;
    return { stdout, stderr, restore: () => { process.stdout.write = origOut; process.stderr.write = origErr; } };
  }

  /** 在工作区写文件并提交，返回 begin 输出文本 */
  async function beginEdit(name: string, reason: string): Promise<{ editId: string; workspace: string; out: string }> {
    const cap = captureOutput();
    try {
      await skillEditBeginCommand(deps, name, { reason });
    } finally {
      cap.restore();
    }
    const out = cap.stdout.join('');
    const editId = /Edit began: (\S+)/.exec(out)?.[1];
    if (!editId) throw new Error(`begin output not parseable:\n${out}`);
    const workspace = readSkillEditWorkspace(out);
    return { editId, workspace, out };
  }

  function writeWs(workspace: string, rel: string, content: string): void {
    const abs = path.join(workspace, rel);
    fsSync.mkdirSync(path.dirname(abs), { recursive: true });
    fsSync.writeFileSync(abs, content);
  }

  it('begin→edit→submit→published 全链；status/history 展示依据；--reason 必填不造假', async () => {
    seedDispatchSkill('alpha', '# Alpha orig\n');

    // 缺 --reason：拒绝且任何服务状态都不落盘（不隐式生成虚构依据）
    await expect(skillEditBeginCommand(deps, 'alpha', {})).rejects.toThrow(CliError);
    expect(fsSync.existsSync(versionStateDir())).toBe(false);

    const { editId, workspace, out } = await beginEdit('alpha', 'improve alpha wording');
    expect(out).toContain(`Base path revision: `);
    expect(out).toContain(`chestnut dispatch-skill edit submit ${editId}`);
    expect(workspace.startsWith(workspacesDir())).toBe(true);

    writeWs(workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha v2\n'));
    const cap = captureOutput();
    try {
      await skillEditSubmitCommand(deps, editId);
      await skillEditStatusCommand(deps, editId);
      await skillHistoryCommand(deps, 'alpha');
    } finally {
      cap.restore();
    }
    const text = cap.stdout.join('');
    expect(text).toContain(`Edit ${editId} published: `);
    expect(text).toContain('Status: published');
    expect(text).toContain('Actor: user');
    expect(text).toContain('Reason: improve alpha wording');
    expect(text).toContain('Source refs: none');
    expect(text).toContain(`History for dispatch skill "alpha" (newest first):`);
    // Phase 1923 Step B：提交信息完整——版本/操作/commit 时间/编辑事务身份
    expect(text).toContain(`Operation: edit-publish-${editId}`);
    expect(text).toMatch(/At: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(text).toContain(`Edit: ${editId}`);

    // 固定版本读取反映新内容（经 owner 服务复核）
    const versions = await createSkillVersions({
      repositoryDir: dispatchDir(),
      workspaceParent: workspacesDir(),
      stateDir: versionStateDir(),
      fsFactory: deps.fsFactory,
      audit: makeAudit().audit,
    });
    const publishedInfo = await versions.editStatus(editId);
    expect(text).toContain(`Version: ${publishedInfo.version}`);
    expect(await versions.loadPublished('alpha')).toContain('# Alpha v2');
  });

  it('未知 edit / 越界技能名：typed 拒绝且不落盘', async () => {
    seedDispatchSkill('alpha', '# Alpha orig\n');
    await expect(skillEditStatusCommand(deps, 'edit-does-not-exist')).rejects.toThrow(/Unknown edit/);
    await expect(skillEditSubmitCommand(deps, 'edit-does-not-exist')).rejects.toThrow(CliError);
    // 服务已就绪（baseline 迁移的工作区属 Step B 正常产物）——快照现状，
    // 非法 begin 不得新增任何工作区/事务记录
    const workspacesBefore = fsSync.existsSync(workspacesDir()) ? fsSync.readdirSync(workspacesDir()) : [];
    await expect(skillEditBeginCommand(deps, '../evil', { reason: 'x' })).rejects.toThrow(CliError);
    await expect(skillEditBeginCommand(deps, 'UPPER', { reason: 'x' })).rejects.toThrow(CliError);
    // 不落盘：无事务记录、工作区集合不变
    const editsDir = path.join(versionStateDir(), 'edits');
    if (fsSync.existsSync(editsDir)) {
      expect(fsSync.readdirSync(editsDir).filter(f => f.endsWith('.json'))).toEqual([]);
    }
    const workspacesAfter = fsSync.existsSync(workspacesDir()) ? fsSync.readdirSync(workspacesDir()) : [];
    expect(workspacesAfter).toEqual(workspacesBefore);
  });

  it('查询入口审计传递：注入 audit 时 owner 初始化业务事件记录；失败路径审计保留（Phase 1929 Step F）', async () => {
    // 预置旧 live 树 → status/history 首次构造版本服务触发 baseline 迁移业务事件
    seedDispatchSkill('alpha', '# Alpha orig\n');

    const { audit, events } = makeAudit();
    const cap = captureOutput();
    try {
      await skillHistoryCommand(deps, 'alpha', { audit });
      // 未知 edit status：factory 初始化后 typed 失败——业务事件不丢
      await expect(skillEditStatusCommand(deps, 'edit-does-not-exist', { audit }))
        .rejects.toThrow(/Unknown edit/);
    } finally {
      cap.restore();
    }
    expect(cap.stdout.join('')).toContain('History for dispatch skill "alpha"');
    expect(events.some(([type]) => type === 'skill_version_baseline_created')).toBe(true);
  });

  it('submit 冲突：退出码 3 + kind=conflict + 当前版本 + retry 指令（冲突非成功）', async () => {
    seedDispatchSkill('alpha', '# Alpha orig\n');
    const a = await beginEdit('alpha', 'A change');
    const b = await beginEdit('alpha', 'B change');
    writeWs(a.workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha by A\n'));
    writeWs(b.workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha by B\n'));
    await skillEditSubmitCommand(deps, a.editId);

    const err = await skillEditSubmitCommand(deps, b.editId).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    const cliErr = err as CliError;
    expect(cliErr.code).toBe(EXIT_EDIT_CONFLICT);
    expect(cliErr.message).toContain('kind=conflict');
    const versions = await createSkillVersions({
      repositoryDir: dispatchDir(),
      workspaceParent: workspacesDir(),
      stateDir: versionStateDir(),
      fsFactory: deps.fsFactory,
      audit: makeAudit().audit,
    });
    const conflictInfo = await versions.editStatus(b.editId);
    expect(cliErr.message).toContain(`current: ${conflictInfo.current}`);
    expect(cliErr.message).toContain(`chestnut dispatch-skill edit retry ${b.editId}`);
    expect(cliErr.message).toContain(`candidate retained (not overwritten, not merged): ${conflictInfo.candidate}`);
  });

  it('busy：CAS 锁注入耗尽 → 退出码 4 + kind=busy；解锁后同命令续作发布', async () => {
    seedDispatchSkill('alpha', '# Alpha orig\n');
    const lock = { held: true };
    const lockExec = (async (file: string, args: string[], opts: unknown) => {
      if (lock.held && args.includes('update-ref') && args.includes('refs/version/published')) {
        const err = new Error('simulated ref lock') as Error & { exitCode: number; output: string };
        err.exitCode = 1;
        err.output = 'cannot lock ref: simulated';
        throw err;
      }
      return realExec(file as 'git', args, opts as never);
    }) as typeof realExec;
    const lockingFactory: typeof createSkillVersions = (opts: SkillVersionsOptions) => {
      interceptVersionStoreExec(opts.repositoryDir, lockExec);
      return createSkillVersions(opts);
    };

    const { editId, workspace } = await beginEdit('alpha', 'busy path');
    writeWs(workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha busy\n'));
    const err = await skillEditSubmitCommand(deps, editId, { createSkillVersions: lockingFactory }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe(EXIT_EDIT_BUSY);
    expect((err as CliError).message).toContain('kind=busy');
    expect((err as CliError).message).toContain(`chestnut dispatch-skill edit submit ${editId}`);

    // 解锁续作（服务侧幂等恢复）
    lock.held = false;
    const cap = captureOutput();
    try {
      await skillEditSubmitCommand(deps, editId);
    } finally {
      cap.restore();
    }
    expect(cap.stdout.join('')).toContain(`Edit ${editId} published: `);
  }, WORKFLOW_TEST_TIMEOUT_MS);

  it('依据准入（phase 1923 Step C）：未归因 submit 退出码 5 + kind=basis_required；补依据后重提发布', async () => {
    seedDispatchSkill('alpha', '# Alpha orig\n');

    // 来源任务不可解析 → begin 依据为未归因占位（stderr note 已留证）
    const orphanTaskId = newUuid();
    captureAgentTask(orphanTaskId);
    const { editId, workspace } = await beginEdit('alpha', 'orphan retro improvement');
    writeWs(workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha orphan\n'));

    // submit：typed 拒发布（退出码 5），候选保留 + 补依据/重提指令
    const err = await skillEditSubmitCommand(deps, editId).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    const cliErr = err as CliError;
    expect(cliErr.code).toBe(EXIT_EDIT_BASIS_REQUIRED);
    expect(cliErr.message).toContain('kind=basis_required');
    const versions = await createSkillVersions({
      repositoryDir: dispatchDir(),
      workspaceParent: workspacesDir(),
      stateDir: versionStateDir(),
      fsFactory: deps.fsFactory,
      audit: makeAudit().audit,
    });
    const blockedInfo = await versions.editStatus(editId);
    expect(cliErr.message).toContain(`candidate retained (saved, not published, not overwritten): ${blockedInfo.candidate}`);
    expect(cliErr.message).toContain(`chestnut dispatch-skill edit basis ${editId} --actor`);
    expect(cliErr.message).toContain(`chestnut dispatch-skill edit submit ${editId}`);

    // 补依据：--actor/--reason 必填（不隐式补默认理由）
    await expect(skillEditBasisCommand(deps, editId, { reason: 'x' })).rejects.toThrow(CliError);
    await expect(skillEditBasisCommand(deps, editId, { actor: 'user' })).rejects.toThrow(CliError);

    const taskId = orphanTaskId;
    const cap = captureOutput();
    try {
      await skillEditBasisCommand(deps, editId, {
        actor: 'subagent:retro1',
        reason: 'orphan retro improvement',
        ref: [`subagent-task:${taskId}`, 'retro:contract-orphan'],
      });
      await skillEditSubmitCommand(deps, editId);
      await skillHistoryCommand(deps, 'alpha');
    } finally {
      cap.restore();
    }
    const text = cap.stdout.join('');
    expect(text).toContain(`Basis amended: ${editId}`);
    expect(text).toContain(`Edit ${editId} published: `);
    expect(text).toContain('Actor: subagent:retro1');
    expect(text).toContain(`subagent-task:${taskId}`);
    expect(text).toContain('retro:contract-orphan');
    expect(text).toContain(`Operation: edit-publish-${editId}-amend0`);
  });

  it('retry：新分支链接 parent，从最新基准重做发布', async () => {
    seedDispatchSkill('alpha', '# Alpha orig\n');
    const a = await beginEdit('alpha', 'A wins');
    const b = await beginEdit('alpha', 'B loses then retries');
    writeWs(a.workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha by A\n'));
    writeWs(b.workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha by B\n'));
    await skillEditSubmitCommand(deps, a.editId);
    await expect(skillEditSubmitCommand(deps, b.editId)).rejects.toMatchObject({ code: EXIT_EDIT_CONFLICT });

    const cap = captureOutput();
    let retryEditId = '';
    try {
      await skillEditRetryCommand(deps, b.editId);
      const out = cap.stdout.join('');
      expect(out).toContain(`(parent: ${b.editId})`);
      retryEditId = /Retry edit began: (\S+)/.exec(out)?.[1] ?? '';
      expect(retryEditId).not.toBe('');
      const ws = readSkillEditWorkspace(out);
      // 新工作区含最新已发布内容（A 的版本），重新应用修改后发布成功
      expect(fsSync.readFileSync(path.join(ws, 'SKILL.md'), 'utf8')).toContain('# Alpha by A');
      writeWs(ws, 'SKILL.md', SKILL_MD('alpha', '# Alpha by B retry\n'));
      cap.stdout.length = 0;
      await skillEditSubmitCommand(deps, retryEditId);
    } finally {
      cap.restore();
    }
    expect(cap.stdout.join('')).toContain(`Edit ${retryEditId} published: `);
  }, WORKFLOW_TEST_TIMEOUT_MS);

  it('来源归因：任务可解析 → subagent-task + correlation 引用；不可解析 → 明确未归因', async () => {
    seedDispatchSkill('alpha', '# Alpha orig\n');

    // 1) 持久 retro 任务在场（CHESTNUT_SUBAGENT_TASK_ID 仅作定位线索）
    const taskId = newUuid();
    const taskDir = path.join(motionDir(), TASKS_QUEUES_PENDING_DIR);
    fsSync.mkdirSync(taskDir, { recursive: true });
    fsSync.writeFileSync(path.join(taskDir, `${taskId}.json`), JSON.stringify({
      kind: 'subagent',
      id: taskId,
      shortId: deriveShortIdFromTaskId(makeFullTaskId(taskId)),
      timeoutMs: RETRO_SUBAGENT_TIMEOUT_MS_DEFAULT,
      parentClawId: 'motion',
      createdAt: new Date().toISOString(),
      intent: 'retro prompt',
      correlation: { source: 'retro', ref: 'contract-xyz' },
    }));
    captureAgentTask(taskId);

    const attributed = await beginEdit('alpha', 'retro improvement');
    writeWs(attributed.workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha retro\n'));
    await skillEditSubmitCommand(deps, attributed.editId);
    const cap = captureOutput();
    try {
      await skillHistoryCommand(deps, 'alpha');
    } finally {
      cap.restore();
    }
    const historyText = cap.stdout.join('');
    expect(historyText).toContain(`Actor: subagent:${deriveShortIdFromTaskId(makeFullTaskId(taskId))}`);
    expect(historyText).toContain(`subagent-task:${taskId}`);
    expect(historyText).toContain('retro:contract-xyz');

    // 2) 任务不可解析（env 存在但无持久任务）：未归因 + stderr note，不伪造来源
    captureAgentTask(newUuid());
    const cap2 = captureOutput();
    try {
      await skillEditBeginCommand(deps, 'alpha', { reason: 'orphan env' });
      cap2.stdout.length = 0;
      await skillHistoryCommand(deps, 'alpha');
    } finally {
      cap2.restore();
    }
    expect(cap2.stderr.join('')).toContain("attribution recorded as 'unattributed'");
    expect(cap2.stdout.join('')).toContain('Actor: unattributed');
  });

  it('真实链：subagent runner→CLI→owner（spawn dist/cli.js，cwd 无关，来源引用完整）', async () => {
    const CLI_ENTRY = path.resolve(process.cwd(), 'dist/cli.js');
    expect(fsSync.existsSync(CLI_ENTRY)).toBe(true);
    const foreignCwd = await createTrackedTempDir('skill-edit-cli-cwd-');
    try {

    seedDispatchSkill('alpha', '# Alpha orig\n');
    // 预置存活 watchdog owner（pid=本测试进程；NODE_ENV=test 旁路 argv 校验）→
    // 'required' 策略 alive fast-path，不 spawn 真实 watchdog
    const activeDir = path.join(tmpDir, '.chestnut', 'watchdog', 'active');
    fsSync.mkdirSync(activeDir, { recursive: true });
    const identity = captureOwnedProcessRef(process.pid);
    if (identity.kind !== 'captured') throw new Error('watchdog fixture identity unavailable');
    fsSync.writeFileSync(path.join(activeDir, 'owner.json'), JSON.stringify({
      schema_version: 2,
      attempt_id: newUuid(),
      owner_token: newUuid(),
      pid: process.pid,
      process_ref: identity.value,
      workspace_root: tmpDir,
      created_at: new Date().toISOString(),
    }));
    // 持久 retro 任务（correlation 来源引用）
    const taskId = newUuid();
    const taskDir = path.join(motionDir(), TASKS_QUEUES_PENDING_DIR);
    fsSync.mkdirSync(taskDir, { recursive: true });
    fsSync.writeFileSync(path.join(taskDir, `${taskId}.json`), JSON.stringify({
      kind: 'subagent',
      id: taskId,
      shortId: deriveShortIdFromTaskId(makeFullTaskId(taskId)),
      timeoutMs: RETRO_SUBAGENT_TIMEOUT_MS_DEFAULT,
      parentClawId: 'motion',
      createdAt: new Date().toISOString(),
      intent: 'retro prompt',
      correlation: { source: 'retro', ref: 'contract-real-chain' },
    }));

    const runCli = (args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | null }> =>
      new Promise((resolve, reject) => {
        const child = spawn('node', [CLI_ENTRY, ...args], {
          env: {
            ...process.env,
            CHESTNUT_ROOT: tmpDir,
            NODE_ENV: 'test',
            ...agentTaskEnv(taskId),
            GIT_CONFIG_NOSYSTEM: '1',
          },
          cwd: foreignCwd, // cwd 无关性：工作区经 CHESTNUT_ROOT 定位（异目录）
        });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (d) => { stdout += d.toString(); });
        child.stderr?.on('data', (d) => { stderr += d.toString(); });
        child.on('error', reject);
        child.on('close', (code) => resolve({ stdout, stderr, exitCode: code }));
      });

    const begin = await runCli(['dispatch-skill', 'edit', 'begin', 'alpha', '--reason', 'real chain edit']);
    expect(begin.exitCode, begin.stderr).toBe(0);
    expect(begin.stderr).not.toContain('unattributed');
    const editId = /Edit began: (\S+)/.exec(begin.stdout)?.[1] ?? '';
    const workspace = readSkillEditWorkspace(begin.stdout);
    expect(editId).toMatch(/^edit-[0-9a-f]{24}$/);
    expect(workspace.startsWith(workspacesDir())).toBe(true);
    expect(fsSync.existsSync(workspace)).toBe(true);
    const versions = await createSkillVersions({
      repositoryDir: dispatchDir(),
      workspaceParent: workspacesDir(),
      stateDir: versionStateDir(),
      fsFactory: deps.fsFactory,
      audit: makeAudit().audit,
    });
    expect(begin.stdout).toContain(`Base: ${(await versions.editStatus(editId)).base}`);

    writeWs(workspace, 'SKILL.md', SKILL_MD('alpha', '# Alpha real chain\n'));
    const submit = await runCli(['dispatch-skill', 'edit', 'submit', editId]);
    expect(submit.exitCode).toBe(0);
    expect(submit.stdout).toContain(`Edit ${editId} published: `);

    const status = await runCli(['dispatch-skill', 'edit', 'status', editId]);
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain('Status: published');
    expect(status.stdout).toContain(`subagent-task:${taskId}`);
    expect(status.stdout).toContain('retro:contract-real-chain');

    const history = await runCli(['dispatch-skill', 'history', 'alpha']);
    expect(history.exitCode).toBe(0);
    expect(history.stdout).toContain(editId);
    expect(history.stdout).toContain('real chain edit');

    // 反向：未知 edit 退出码非零（CLI 准入路径 typed 拒绝）
    const unknown = await runCli(['dispatch-skill', 'edit', 'status', 'edit-nonexistent']);
    expect(unknown.exitCode).not.toBe(0);
    } finally {
      await cleanupTempDir(foreignCwd);
    }
  }, REAL_CLI_WORKFLOW_TEST_TIMEOUT_MS);
});
