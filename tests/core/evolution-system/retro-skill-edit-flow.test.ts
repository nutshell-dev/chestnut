/**
 * Phase 1919 Step E：复盘分支编辑工作流端到端测试（真实 VersionStore + 内存 VersionEngine）。
 *
 * 两个复盘任务并发编辑同一 dispatch 技能：A 提交成功、B 收冲突（非成功信号）、
 * B 从最新版本重新 begin 并再次提交；版本历史与提交 note 中的来源
 * （subagent-task + retro correlation）可追溯。中断的工作区保留且不伪报已发布。
 *
 * 子代理 = 持久 retro 任务文件（buildRetroSubagentPayload 真实构造的 correlation
 * 与身份）+ CHESTNUT_SUBAGENT_TASK_ID 环境注入（command-tool 同款机制）+ CLI
 * handler 驱动（D 已验收真实 spawn 链，本测试聚焦工作流语义）。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsSync from 'fs';
import * as path from 'path';
import { buildRetroSubagentPayload } from '../../../src/core/evolution-system/retro-scheduler.js';
import {
  skillEditBeginCommand,
  skillEditSubmitCommand,
} from '../../../src/cli/commands/skill-edit.js';
import { CliError } from '../../../src/cli/errors.js';
import { EXIT_EDIT_CONFLICT } from '../../../src/cli/commands/skill-edit.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillVersions,
  type SkillVersions,
} from '../../../src/core/evolution-system/index.js';
import {
  deriveShortIdFromTaskId,
  makeFullTaskId,
  TASKS_QUEUES_PENDING_DIR,
} from '../../../src/core/async-task-system/index.js';
import { newUuid } from '../../../src/foundation/node-utils/index.js';
import { createSkillPool } from '../../../src/core/evolution-system/skill-pool.js';
import {
  createLightweightVersionStoreAccess,
  createRealAudit,
} from './helpers/skill-pool-fixture.js';
import { readSkillEditWorkspace } from '../../helpers/skill-edit-output.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { prepareRetroInputForTest } from './execution-input-fixture.js';
import { Command } from 'commander';
import { captureCliCallerIdentity, registerMotionCliGuard } from '../../../src/cli/motion-cli-guard.js';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
  encodeAgentInvocation,
} from '../../../src/foundation/command-tool/index.js';
import { describeAgentExecutionAccess } from '../../../src/assembly/index.js';
import { createBufferedCliOutput } from '../../helpers/cli-output.js';
import type { CliOutput } from '../../../src/cli/output.js';

const SKILL_MD = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} desc\n---\n${body}`;
const CONTRACT_ID = 'c-retro-1';

/**
 * 工作流用例的显式超时预算（phase 1965 Step D）。derivation：fast project 全局 15s
 * 是 harness 默认值；该用例做真实 fs/in-process 版本仓库工作流，满载下可能超过
 * 15s，但断言的是工作流语义而非 deadline。60s = 满载观察值的 ≥3× 余量。
 */
const WORKFLOW_TEST_TIMEOUT_MS = 60_000;

describe('复盘分支编辑工作流（phase 1919 Step E）', () => {
  let tmpDir: string;
  let savedRoot: string | undefined;
  let savedTaskEnv: string | undefined;
  let savedCallerEnv: string | undefined;
  let savedInvocationEnv: string | undefined;
  let versionStore: ReturnType<typeof createLightweightVersionStoreAccess>;
  let auditHarness: ReturnType<typeof createRealAudit>;

  const deps = {
    fsFactory: (baseDir: string): FileSystem => createNoFsyncFileSystem(baseDir),
    output: undefined as CliOutput | undefined,
  };
  const motionDir = () => path.join(tmpDir, '.chestnut', 'motion');
  const dispatchDir = () => path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'dispatch-skills');

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('retro edit \'flow-');
    versionStore = createLightweightVersionStoreAccess();
    auditHarness = createRealAudit(tmpDir, 'no-fsync');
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
    auditHarness.dispose();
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
      fs: createNoFsyncFileSystem(path.join(tmpDir, '.chestnut')),
    });
  }

  async function makeVersions(): Promise<SkillVersions> {
    return createSkillVersions({
      poolDir: dispatchDir(),
      versionStoreRoot: motionDir(),
      rosterPath: path.join(motionDir(), 'clawspace', 'evolution', 'dispatch-skills.json'),
      fsFactory: deps.fsFactory,
      audit: auditHarness.audit,
      versionStore,
    });
  }

  async function createPoolSkill(name: string): Promise<void> {
    const sourceDir = path.join(tmpDir, 'sources', name);
    fsSync.mkdirSync(sourceDir, { recursive: true });
    fsSync.writeFileSync(path.join(sourceDir, 'SKILL.md'), SKILL_MD(name, `# ${name} v1\n`));
    await createSkillPool({
      poolDir: dispatchDir(),
      versionStoreRoot: motionDir(),
      rosterPath: path.join(motionDir(), 'clawspace', 'evolution', 'dispatch-skills.json'),
      fsFactory: deps.fsFactory,
      audit: auditHarness.audit,
      versionStore,
    })
      .createSkill({ name, sourceDir, note: null });
  }

  const createVersions: typeof createSkillVersions = options => createSkillVersions({
    ...options,
    versionStore,
  });
  const commandDeps = () => ({ createSkillVersions: createVersions, audit: auditHarness.audit });

  function captureStdout(): { lines: string[]; restore: () => void; text: () => string } {
    const buffered = createBufferedCliOutput();
    deps.output = buffered.output;
    return {
      lines: buffered.stdoutChunks,
      restore: () => undefined,
      text: buffered.stdoutText,
    };
  }

  /** 持久化一个 retro 任务（identity + correlation 来自真实 payload builder） */
  async function persistRetroTask(versions: SkillVersions): Promise<{ id: string; correlationRef: string }> {
    const payload = await buildRetroSubagentPayload({
      targetClaw: 'claw-x',
      contractId: CONTRACT_ID as never,
      contractYaml: 'schema_version: 1\ntitle: t\n',
      motionFs: deps.fsFactory(path.join(tmpDir, '.chestnut', 'motion')),
      audit: auditHarness.audit,
      skillVersions: versions,
      prepareSubagentInput: prepareRetroInputForTest,
    });
    // Step D：持久来源引用随任务落盘
    expect(payload.correlation).toEqual({ source: 'retro', ref: CONTRACT_ID });
    // 工作流提示词在 intent 中（旧共享写指令零命中）
    expect(payload.intent).toContain('chestnut dispatch-skill edit begin');
    expect(payload.intent).not.toContain('用 write 工具写入 dispatch-skill');

    const id = newUuid();
    const dir = path.join(tmpDir, '.chestnut', 'motion', TASKS_QUEUES_PENDING_DIR);
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
      kind: 'subagent',
      id,
      shortId: deriveShortIdFromTaskId(makeFullTaskId(id)),
      timeoutMs: payload.timeoutMs,
      parentClawId: 'motion',
      createdAt: new Date().toISOString(),
      intent: payload.intent,
      correlation: payload.correlation,
    }));
    return { id, correlationRef: `retro:${CONTRACT_ID}` };
  }

  /** 脚本化子代理：env 注入任务 id（command-tool 同款）后执行 CLI 命令 */
  async function runAs<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    Object.assign(process.env, {
      [CALLER_AGENT_ID_ENV]: taskId,
      [AGENT_INVOCATION_ENV]: encodeAgentInvocation({ actorId: taskId, access: motionAccess() }),
      [SUBAGENT_TASK_ID_ENV]: taskId,
    });
    captureCliCallerIdentity();
    try {
      return await fn();
    } finally {
      delete process.env.CHESTNUT_SUBAGENT_TASK_ID;
      delete process.env.CHESTNUT_CALLER_AGENT_ID;
      delete process.env.CHESTNUT_AGENT_INVOCATION;
      captureCliCallerIdentity();
    }
  }

  async function beginVia(name: string): Promise<{ editId: string; workspace: string }> {
    const cap = captureStdout();
    try {
      await skillEditBeginCommand(deps, name, commandDeps());
    } finally {
      cap.restore();
    }
    const editId = /Edit began: (\S+)/.exec(cap.text())?.[1];
    if (!editId) throw new Error(`begin output not parseable:\n${cap.text()}`);
    const workspace = readSkillEditWorkspace(cap.text());
    return { editId, workspace };
  }

  it('两复盘任务同技能并发：A 发布、B 冲突后重新 begin 发布；历史与来源可追溯', async () => {
    await createPoolSkill('report-pattern');
    const versions = await makeVersions();
    expect(await versions.loadPublished('report-pattern')).toContain('# report-pattern v1');
    const taskA = await persistRetroTask(versions);
    const taskB = await persistRetroTask(versions);

    // B 先 begin（与 A 同基准），A 后 begin——交错并发。
    const bBegin = await runAs(taskB.id, () => beginVia('report-pattern'));
    const aBegin = await runAs(taskA.id, () => beginVia('report-pattern'));
    expect(bBegin.editId).not.toBe(aBegin.editId);
    fsSync.writeFileSync(path.join(aBegin.workspace, 'SKILL.md'), SKILL_MD('report-pattern', '# Report v1\n\n## A 日志聚合\n'));
    fsSync.writeFileSync(path.join(bBegin.workspace, 'SKILL.md'), SKILL_MD('report-pattern', '# Report v1\n\n## B backoff\n'));

    const capA = captureStdout();
    try {
      await runAs(taskA.id, () => skillEditSubmitCommand(deps, aBegin.editId, { reason: 'A: 日志聚合经验' }, commandDeps()));
    } finally {
      capA.restore();
    }
    expect(capA.text()).toContain(`Edit ${aBegin.editId} published: `);

    const conflictErr = await runAs(taskB.id, () =>
      skillEditSubmitCommand(deps, bBegin.editId, { reason: 'B: retry/backoff 经验' }, commandDeps()).catch((e: unknown) => e));
    expect(conflictErr).toBeInstanceOf(CliError);
    expect((conflictErr as CliError).code).toBe(EXIT_EDIT_CONFLICT);
    expect((conflictErr as CliError).message).toContain('kind=conflict');
    expect((conflictErr as CliError).message).toContain('edit begin <skill>');
    const conflict = await versions.editStatus(bBegin.editId);
    expect(conflict).toMatchObject({ status: 'conflict', candidate: expect.any(String), current: expect.any(String) });

    // 冲突后没有 retry：B 从最新版本另开工作区，再应用自己的经验。
    const bLatest = await runAs(taskB.id, () => beginVia('report-pattern'));
    expect(fsSync.readFileSync(path.join(bLatest.workspace, 'SKILL.md'), 'utf8')).toContain('## A 日志聚合');
    fsSync.writeFileSync(path.join(bLatest.workspace, 'SKILL.md'),
      SKILL_MD('report-pattern', '# Report v1\n\n## A 日志聚合\n\n## B backoff\n'));
    const capB = captureStdout();
    try {
      await runAs(taskB.id, () => skillEditSubmitCommand(deps, bLatest.editId, { reason: 'B: retry/backoff 经验' }, commandDeps()));
    } finally {
      capB.restore();
    }
    expect(capB.text()).toContain(`Edit ${bLatest.editId} published: `);
    expect(await versions.loadPublished('report-pattern')).toContain('## B backoff');
    expect(await versions.loadPublished('report-pattern')).toContain('## A 日志聚合');

    const history = await versions.skillHistory('report-pattern');
    expect(history).toHaveLength(3); // B 新编辑、A 编辑、初始创建。
    const [bPublished, aPublished] = history;
    expect(bPublished.version).toBe((await versions.readPublished('report-pattern')).sourceVersion);
    const aNote = JSON.parse(aPublished.note ?? 'null') as { actor: string; sourceRefs: string[] };
    const bNote = JSON.parse(bPublished.note ?? 'null') as { actor: string; sourceRefs: string[] };
    expect(aNote.actor).toBe(`subagent:${deriveShortIdFromTaskId(makeFullTaskId(taskA.id))}`);
    expect(aNote.sourceRefs).toEqual([`subagent-task:${taskA.id}`, taskA.correlationRef]);
    expect(bNote.sourceRefs).toEqual([`subagent-task:${taskB.id}`, taskB.correlationRef]);
  }, WORKFLOW_TEST_TIMEOUT_MS);

  it('timeout/中断：工作区保留且 status 仍为 editing，不伪报已发布', async () => {
    await createPoolSkill('timeout-skill');
    const versions = await makeVersions();
    const taskC = await persistRetroTask(versions);
    const cBegin = await runAs(taskC.id, () => beginVia('timeout-skill'));
    fsSync.writeFileSync(path.join(cBegin.workspace, 'SKILL.md'), SKILL_MD('timeout-skill', '# Timeout draft\n'));

    const info = await versions.editStatus(cBegin.editId);
    expect(info).toMatchObject({ status: 'editing', version: null, candidate: null });
    expect(fsSync.existsSync(cBegin.workspace)).toBe(true);
    expect(await versions.loadPublished('timeout-skill')).toContain('# timeout-skill v1');
    expect(await versions.skillHistory('timeout-skill')).toHaveLength(1); // 仅初始创建。
  });
});
