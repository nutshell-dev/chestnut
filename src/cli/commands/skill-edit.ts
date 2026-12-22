/**
 * `chestnut dispatch-skill edit` + `chestnut dispatch-skill history`
 * （Phase 1919 Step D 引入技能分支编辑事务 CLI；Phase 1929 Step B 迁入独立
 * dispatch-skill 命令族——池事务唯一可执行入口，旧 skill edit/history 只给
 * 迁移错误）。
 *
 * 边界：
 * - CLI 不执行 git、不 new Git wrapper：全部版本操作经 SkillVersions owner 服务
 *   （createDispatchVersions，与 skill install 同一装配）；
 * - 提交依据（basis）：--reason 必填——无理由不隐式生成虚构依据；
 *   CHESTNUT_SUBAGENT_TASK_ID 只作持久任务来源的**定位线索**（不作授权证据），
 *   经 ATS owner 窄查询（loadSubAgentTask）解析任务与 correlation 引用；
 *   解析不到 = CLI 以退出码 5 拒绝提交，工作区原样保留，可显式补身份后重提；
 * - submit 冲突 = 明确非零退出码 3 + 结构化 kind + 当前版本 + 新编辑指令；
 *   busy（CAS 有界重试耗尽）= 退出码 4，持久待重试，不伪装成语义冲突；
 * - status/history 只读：展示冲突候选与依据；不改变 1917 的提示词格式接口。
 */

import { getNamedSubrootDir, getChestnutRoot } from '../../foundation/claw-identity/index.js';
import { MOTION_CLAW_ID, requireMotionAccess } from '../../core/claw-topology/index.js';
import { getCapturedCliMotionAccess, getCapturedCliSubagentTaskId } from '../motion-cli-guard.js';
import {
  deriveShortIdFromTaskId,
  loadSubAgentTask,
  makeFullTaskId,
  type SubAgentTask,
} from '../../core/async-task-system/index.js';
import {
  SkillVersionError,
  type SkillEditInfo,
  type SkillHistoryEntry,
  type SkillVersions,
  type createSkillVersions,
} from '../../core/evolution-system/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { CliError } from '../errors.js';
import { createDispatchVersions, toCliError } from './skill.js';
import { DEFAULT_CLI_OUTPUT, type CliOutput } from '../output.js';

/** submit 冲突退出码（明确非零、与通用失败 1 区分；输出含结构化 kind=conflict） */
export const EXIT_EDIT_CONFLICT = 3;
/** publish busy（CAS 有界重试耗尽）退出码：持久待重试，重跑同一命令续作 */
export const EXIT_EDIT_BUSY = 4;
/** CLI 归因准入失败退出码：不调用 submitEdit，工作区原样保留 */
export const EXIT_EDIT_BASIS_REQUIRED = 5;

export interface SkillEditCommandDeps {
  fsFactory(baseDir: string): FileSystem;
  readonly output?: CliOutput;
}

export interface SkillEditExtraDeps {
  audit?: AuditLog;
  createSkillVersions?: typeof createSkillVersions;
}

async function openVersions(
  deps: SkillEditCommandDeps,
  extraDeps?: SkillEditExtraDeps,
): Promise<SkillVersions> {
  try {
    return await createDispatchVersions(deps, getChestnutRoot(), extraDeps?.audit, extraDeps?.createSkillVersions);
  } catch (e) {
    throw toCliError(e);
  }
}

interface EditBasis {
  actor: string;
  reason: string;
  sourceRefs: readonly string[];
}

const UNATTRIBUTED_ACTORS = new Set(['unattributed', 'unspecified']);

/**
 * 依据解析：--reason 必填；显式 --actor 必须可归因。否则
 * CHESTNUT_SUBAGENT_TASK_ID 仅作持久任务的定位线索，经 ATS owner 窄查询解析；
 * 解析不到明确返回未归因，由 submit 拒绝，绝不伪造来源。
 */
export async function resolveEditBasis(
  deps: SkillEditCommandDeps,
  opts: { reason?: string; actor?: string; ref?: string[] },
): Promise<EditBasis> {
  const { reason, actor, ref } = opts;
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new CliError(
      '--reason <text> is required: the edit basis is recorded permanently and never fabricated',
    );
  }
  if (actor !== undefined) {
    const identity = actor.trim();
    if (identity === '' || UNATTRIBUTED_ACTORS.has(identity)) {
      throw new CliError('--actor must be an attributable identity: empty or placeholder actors are never a valid edit basis');
    }
    return { actor: identity, reason, sourceRefs: ref ?? [] };
  }

  const taskId = getCapturedCliSubagentTaskId();
  if (taskId === undefined || taskId === '') {
    return { actor: 'user', reason, sourceRefs: [] };
  }
  let task: SubAgentTask | undefined;
  try {
    task = taskId.length === 36
      ? await loadSubAgentTask(deps.fsFactory(getNamedSubrootDir(MOTION_CLAW_ID)), makeFullTaskId(taskId))
      : undefined;
  } catch { // silent: lookup failure becomes an unattributed basis and submit exits 5.
    task = undefined;
  }
  if (task === undefined) {
    return { actor: 'unattributed', reason, sourceRefs: [] };
  }
  const sourceRefs = [`subagent-task:${task.id}`];
  if (task.correlation?.ref !== undefined) {
    sourceRefs.push(`${task.correlation.source}:${task.correlation.ref}`);
  }
  return { actor: `subagent:${deriveShortIdFromTaskId(task.id)}`, reason, sourceRefs };
}

/**
 * `chestnut dispatch-skill edit begin <name>`：从最新 published 开分支工作区。
 * 输出稳定 editId、绝对工作目录、基准版本。
 */
export async function skillEditBeginCommand(
  deps: SkillEditCommandDeps,
  name: string,
  extraDeps?: SkillEditExtraDeps,
): Promise<void> {
  requireMotionAccess(getCapturedCliMotionAccess('dispatch'), 'dispatch', 'dispatch-skill/edit/begin');
  const versions = await openVersions(deps, extraDeps);
  let handle;
  try {
    handle = await versions.beginEdit({ skillName: name });
  } catch (e) {
    throw toCliError(e);
  }
  (deps.output ?? DEFAULT_CLI_OUTPUT).stdout.write([
    `Edit began: ${handle.editId}`,
    `Skill: ${handle.skillName}`,
    `Workspace: ${handle.path}`,
    `Base: ${handle.base}`,
    `Next: edit files under the workspace, then run: chestnut dispatch-skill edit submit ${handle.editId} --reason "<text>"`,
    '',
  ].join('\n'));
}

/**
 * `chestnut dispatch-skill edit submit <edit-id> --reason <text>`：保存候选 + 条件发布。
 * 冲突 → 退出码 3 + kind=conflict + 新编辑指令；busy → 退出码 4（同命令续作）。
 */
export async function skillEditSubmitCommand(
  deps: SkillEditCommandDeps,
  editId: string,
  opts: { reason?: string; actor?: string; ref?: string[] },
  extraDeps?: SkillEditExtraDeps,
): Promise<void> {
  requireMotionAccess(getCapturedCliMotionAccess('dispatch'), 'dispatch', 'dispatch-skill/edit/submit');
  const basis = await resolveEditBasis(deps, opts);
  if (UNATTRIBUTED_ACTORS.has(basis.actor)) {
    throw new CliError(
      `Edit ${editId} cannot be submitted (kind=basis_required): the source task could not be resolved; ` +
      `the edit workspace is unchanged\n` +
      `supply --actor <identity> [--ref <source-ref>] and rerun the same submit command`,
      EXIT_EDIT_BASIS_REQUIRED,
    );
  }

  const versions = await openVersions(deps, extraDeps);
  let result;
  try {
    result = await versions.submitEdit({ editId, note: JSON.stringify(basis) });
  } catch (e) {
    throw toCliError(e);
  }
  if (result.kind === 'published') {
    (deps.output ?? DEFAULT_CLI_OUTPUT).stdout.write(`Edit ${editId} published: ${result.version}\n`);
    return;
  }
  if (result.kind === 'conflict') {
    throw new CliError(
      `Edit ${editId} failed (kind=conflict): the skill was updated concurrently\n` +
      `current: ${result.current}\n` +
      `candidate retained (not overwritten, not merged): ${result.candidate}\n` +
      `start a new edit on the latest version: chestnut dispatch-skill edit begin <skill>`,
      EXIT_EDIT_CONFLICT,
    );
  }
  throw new CliError(
    `Edit ${editId} not yet published (kind=busy): publish CAS retries exhausted; ` +
    `candidate retained with operation ${result.operationId}\n` +
    `rerun the same submit command (including --reason and any attribution options)`,
    EXIT_EDIT_BUSY,
  );
}

function formatEditInfo(info: SkillEditInfo): string[] {
  return [
    // Phase 1929 Step B：标明 dispatch 池作用域（与自有同名技能分界）
    `Scope: dispatch skill pool`,
    `Edit: ${info.editId}`,
    `Skill: ${info.skillName}`,
    `Status: ${info.status}`,
    `Base: ${info.base}`,
    `Candidate: ${info.candidate ?? 'none'}`,
    `Version: ${info.version ?? 'none'}`,
    `Current: ${info.current ?? 'none'}`,
  ];
}

/** `chestnut dispatch-skill edit status <edit-id>`（只读）：事务状态与冲突候选。 */
export async function skillEditStatusCommand(
  deps: SkillEditCommandDeps,
  editId: string,
  extraDeps?: SkillEditExtraDeps,
): Promise<void> {
  requireMotionAccess(getCapturedCliMotionAccess('read'), 'read', 'dispatch-skill/edit/status');
  const versions = await openVersions(deps, extraDeps);
  let info: SkillEditInfo;
  try {
    info = await versions.editStatus(editId);
  } catch (e) {
    if (e instanceof SkillVersionError && e.kind === 'not_found') {
      throw new CliError(`Unknown edit "${editId}" (nothing written)`, { cause: e });
    }
    throw toCliError(e);
  }
  (deps.output ?? DEFAULT_CLI_OUTPUT).stdout.write(`${formatEditInfo(info).join('\n')}\n`);
}

function parseEditBasis(note: string): EditBasis | null {
  try {
    const value = JSON.parse(note) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const basis = value as Record<string, unknown>;
    if (
      typeof basis.actor !== 'string' ||
      typeof basis.reason !== 'string' ||
      !Array.isArray(basis.sourceRefs) ||
      !basis.sourceRefs.every((ref): ref is string => typeof ref === 'string')
    ) {
      return null;
    }
    return { actor: basis.actor, reason: basis.reason, sourceRefs: basis.sourceRefs };
  } catch {
    return null;
  }
}

/** 历史条目优先呈现结构化提交依据；其他不透明 note 原样展示。 */
function formatHistoryEntry(entry: SkillHistoryEntry): string[] {
  const lines = [
    `Version: ${entry.version}`,
    `At: ${entry.at}`,
    `Operation: ${entry.operationId ?? 'none (not recorded)'}`,
  ];
  if (entry.note === null) {
    lines.push('Note: none');
    return lines;
  }
  const basis = parseEditBasis(entry.note);
  if (basis === null) {
    lines.push(`Note: ${entry.note}`);
  } else {
    lines.push(
      `Actor: ${basis.actor}`,
      `Reason: ${basis.reason}`,
      `Source refs: ${basis.sourceRefs.length > 0 ? basis.sourceRefs.join(', ') : 'none'}`,
    );
  }
  return lines;
}

/**
 * `chestnut dispatch-skill history <name>`（只读）：技能版本提交历史（新→旧），
 * 包含提交时持久化的不透明 note；CLI 能解析为 EditBasis 时展开呈现。
 */
export async function skillHistoryCommand(
  deps: SkillEditCommandDeps,
  name: string,
  extraDeps?: SkillEditExtraDeps,
): Promise<void> {
  requireMotionAccess(getCapturedCliMotionAccess('read'), 'read', 'dispatch-skill/history');
  const versions = await openVersions(deps, extraDeps);
  let entries: readonly SkillHistoryEntry[];
  try {
    entries = await versions.skillHistory(name);
  } catch (e) {
    throw toCliError(e);
  }
  if (entries.length === 0) {
    (deps.output ?? DEFAULT_CLI_OUTPUT).stdout.write(`No history for dispatch skill "${name}".\n`);
    return;
  }
  const blocks = entries.map((entry) => formatHistoryEntry(entry).join('\n'));
  // Phase 1929 Step B：标题标明 dispatch 池作用域（与自有 skill 命名空间分界）
  (deps.output ?? DEFAULT_CLI_OUTPUT).stdout.write(`History for dispatch skill "${name}" (newest first):\n\n${blocks.join('\n\n')}\n`);
}
