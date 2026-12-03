/**
 * Skill install commands
 *
 * User mode: install skill from local path to workspace
 * Internal mode: install dispatch-skill to a specific claw
 *
 * Phase 2304 Step C：安装状态机、来源快照、claim/marker/proof 与恢复裁决全部
 * 归 SkillSystem（L2 owner）。CLI 只解析命令身份/权限、绑定授权资源根、发一次
 * 安装请求并呈现结果；不再读写安装记录、不探测/恢复目标、不 import 版本池。
 * 历史磁盘位置与 schema 1–4 兼容性由 owner 内部协议保持。
 */

import * as path from 'path';
import { DISPATCH_SKILLS_SUBDIR } from '../../core/evolution-system/index.js';
import { MOTION_CLAW_ID } from '../../core/claw-topology/index.js';
import { getNamedSubrootDir, getChestnutRoot, type ChestnutRoot } from '../../foundation/claw-identity/index.js';
import { CLAWSPACE_DIR, getClawDir } from '../../foundation/claw-identity/index.js';
import {
  SKILLS_DIR_DEFAULT,
  createSkillInstallations,
  createSkillVersions,
  DISPATCH_WORKSPACES_DIR_NAME,
  DISPATCH_VERSION_STATE_DIR_NAME,
  SkillInstallationError,
  type SkillInstallations,
  type SkillInstallationResult,
  type SkillInstallationTarget,
} from '../../foundation/skill-system/index.js';
import { noopAuditLog } from '../../foundation/audit/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { CLI_AUDIT_EVENTS } from '../audit-events.js';
import { CliError } from '../errors.js';

/**
 * Phase 1930 Step C：本地（user 模式）安装事务在实例内的独立 namespace
 * （相对实例根 `.chestnut/`）。与池→Motion/claw 的 target-local claim
 * （`motion/skills/.name.installing` 等）分开——不同目标集合的 intent 不混用。
 * 事务不读写实例父目录 `skills/`。
 */
const SKILL_INSTALL_LOCAL_DIR = path.join('skill-install', 'local');

/** CLI extraDeps.audit 是宽松 sink（测试常只给 write）；补齐 AuditLog 全表面 */
function toFullAudit(audit: AuditLog | undefined): AuditLog {
  if (audit === undefined) return noopAuditLog;
  const identity = (s: string): string => s;
  return {
    ...noopAuditLog,
    write: audit.write.bind(audit),
    preview: typeof audit.preview === 'function' ? audit.preview.bind(audit) : identity,
    message: typeof audit.message === 'function' ? audit.message.bind(audit) : identity,
    summary: typeof audit.summary === 'function' ? audit.summary.bind(audit) : identity,
  };
}

/**
 * dispatch 版本服务装配（Phase 1919 Step B）：repo root 保持 clawspace/dispatch-skills，
 * 候选工作区与服务状态在 clawspace 隐藏目录。Phase 1919 Step D：export 供 skill-edit
 * 命令族复用（CLI 不直接 new Git wrapper，全部版本操作经 SkillVersions owner 服务）。
 *
 * Phase 2304 Step C：安装入口不再消费本装配；skill-edit / dispatch-skill-list 的
 * 既有消费者保持不变。
 */
export async function createDispatchVersions(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  root: ChestnutRoot,
  audit?: AuditLog,
  factory?: typeof createSkillVersions,
): Promise<import('../../foundation/skill-system/index.js').SkillVersions> {
  const motionClawspace = path.join(root, MOTION_CLAW_ID, CLAWSPACE_DIR);
  const createFn = factory ?? createSkillVersions;
  return createFn({
    repositoryDir: path.join(motionClawspace, DISPATCH_SKILLS_SUBDIR),
    workspaceParent: path.join(motionClawspace, DISPATCH_WORKSPACES_DIR_NAME),
    stateDir: path.join(motionClawspace, DISPATCH_VERSION_STATE_DIR_NAME),
    fsFactory: deps.fsFactory,
    audit: toFullAudit(audit),
  });
}

/** CLI 绑定 Motion/实例资源根；owner 实例固定配置，构造零 I/O。 */
function bindInstallations(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  audit: AuditLog | undefined,
): { motionDir: string; installations: SkillInstallations } {
  const root = getChestnutRoot();
  const motionDir = getNamedSubrootDir(MOTION_CLAW_ID);
  const motionClawspace = path.join(motionDir, CLAWSPACE_DIR);
  const installations = createSkillInstallations({
    fsFactory: deps.fsFactory,
    audit: toFullAudit(audit),
    localSkillsDirectory: path.join(motionDir, SKILLS_DIR_DEFAULT),
    localInstallationDirectory: path.join(root, SKILL_INSTALL_LOCAL_DIR),
    versions: {
      repositoryDir: path.join(motionClawspace, DISPATCH_SKILLS_SUBDIR),
      workspaceParent: path.join(motionClawspace, DISPATCH_WORKSPACES_DIR_NAME),
      stateDir: path.join(motionClawspace, DISPATCH_VERSION_STATE_DIR_NAME),
    },
  });
  return { motionDir, installations };
}

/** owner 结构化失败转 CLI 错误，保留 owner 为 cause；CLI 不解析 message 决策。 */
function asCliError(error: unknown): never {
  if (error instanceof SkillInstallationError) {
    throw new CliError(error.message, { cause: error });
  }
  throw error;
}

const SNAPSHOT_CLEANUP_STAGES = new Set([
  'snapshot_cleanup',
  'snapshot_stale_cleanup',
  'snapshot_failed_cleanup',
  'snapshot_final_cleanup',
]);
const SNAPSHOT_SWEEP_STAGES = new Set(['snapshot_sweep_list', 'snapshot_sweep_remove']);

/**
 * 逐条呈现 owner 清理诊断；沿用迁移前用户可见的关键信息（快照/claim 清理失败），
 * 不把 owner 诊断静默丢弃，也不据 warning 反向删 owner 文件。
 */
function reportDiagnostics(result: SkillInstallationResult): void {
  for (const diagnostic of result.diagnostics) {
    const location = diagnostic.path !== undefined ? ` ${diagnostic.path}` : '';
    if (SNAPSHOT_CLEANUP_STAGES.has(diagnostic.stage)) {
      console.warn(`Warning: failed to clean up skill source snapshot${location}: ${String(diagnostic.error)}`);
    } else if (SNAPSHOT_SWEEP_STAGES.has(diagnostic.stage)) {
      console.warn(`Warning: failed to sweep stale skill source snapshot${location}: ${String(diagnostic.error)}`);
    } else if (diagnostic.stage === 'claim_release') {
      console.warn(`Warning: failed to release skill install claim${location}: ${String(diagnostic.error)}`);
    } else {
      console.warn(`Warning: skill install ${diagnostic.stage}${location}: ${String(diagnostic.error)}`);
    }
  }
}

function targetAt(
  result: SkillInstallationResult,
  predicate: (target: SkillInstallationTarget) => boolean,
): SkillInstallationTarget | undefined {
  return result.targets.find(predicate);
}

/**
 * User mode: install skill from local path（Phase 1929 Step D：既定双目标语义）
 * - Motion 自有副本：.chestnut/motion/skills/{skillName}/（skill list 默认目标可见）
 * - dispatch 池：经 owner import 发布正式版本
 * 两目标消费同一份 source 快照；分别提交、审计与失败提示，不声称跨目标原子。
 */
export async function skillInstallUserCommand(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  sourcePath: string,
  extraDeps?: { audit?: AuditLog },
): Promise<void> {
  const audit = extraDeps?.audit;
  const sourceAbs = path.resolve(sourcePath);
  // Skill name = source directory name；身份/布局校验属 owner（invalid_input）。
  const skillName = path.basename(sourceAbs);
  const { motionDir, installations } = bindInstallations(deps, audit);

  let result: SkillInstallationResult;
  try {
    result = await installations.installFromDirectory({ sourceDirectory: sourceAbs });
  } catch (error) {
    asCliError(error);
  }

  // 成功 audit/输出只在 owner 确认全部目标 published 后发出。
  audit?.write(CLI_AUDIT_EVENTS.SKILL_INSTALL, `mode=user`, `skill=${skillName}`);
  const userTarget = targetAt(
    result,
    (t) => t.kind === 'directory'
      && path.resolve(t.directory) === path.resolve(path.join(motionDir, SKILLS_DIR_DEFAULT, skillName)),
  );
  const dispatchTarget = targetAt(result, (t) => t.kind === 'version_pool');
  console.log(`${userTarget?.existedBefore === true ? 'Updated' : 'Installed'} Motion self skill at .chestnut/motion/skills/${skillName}`);
  console.log(`${dispatchTarget?.existedBefore === true ? 'Updated' : 'Published'} dispatch pool version of ${skillName}`);
  if (result.resumed) {
    console.log(`  (resumed an interrupted install; remaining targets published)`);
  }
  reportDiagnostics(result);
}

/**
 * Dispatch-pool source install: install a published dispatch skill to a self copy
 * - Source: pinned published commit of the dispatch pool (owner exportSkillVersion)
 * - Target: clawDir/skills/{skillName}/；clawId === 'motion' 时使用 Motion 特殊
 *   目录（getNamedSubrootDir('motion')，绝不写 claws/motion）——Phase 1929 Step D
 */
export async function skillInstallClawCommand(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  clawId: string,
  skillName: string,
  extraDeps?: { audit?: AuditLog },
): Promise<void> {
  const audit = extraDeps?.audit;
  // Phase 537 — traversal guard for both identifier params
  if (
    typeof clawId !== 'string' || clawId === '' || clawId === '.' || clawId.startsWith('.') ||
    clawId.includes('/') || clawId.includes('..')
  ) {
    throw new CliError(`Invalid claw id: ${JSON.stringify(clawId)}`);
  }
  if (
    typeof skillName !== 'string' || skillName === '' || skillName === '.' || skillName.startsWith('.') ||
    skillName.includes('/') || skillName.includes('..')
  ) {
    throw new CliError(`Invalid skill name: ${JSON.stringify(skillName)}`);
  }

  // Phase 1929 Step D：motion 是特殊目标（Motion 自有 skills），不是普通 claw
  const isMotion = clawId === MOTION_CLAW_ID;
  const clawDir = isMotion ? getNamedSubrootDir(MOTION_CLAW_ID) : getClawDir(clawId);
  const targetSkillsDirectory = path.join(clawDir, SKILLS_DIR_DEFAULT);
  const clawFs = deps.fsFactory(clawDir);
  if (!isMotion && !clawFs.existsSync('.')) {
    throw new CliError(`claw "${clawId}" does not exist`);
  }

  const { installations } = bindInstallations(deps, audit);
  let result: SkillInstallationResult;
  try {
    result = await installations.installPublished({ name: skillName, targetSkillsDirectory });
  } catch (error) {
    asCliError(error);
  }

  // 成功安装 audit 记录来源 commit（恢复完成旧 intent 时为其固定版本）
  audit?.write(
    CLI_AUDIT_EVENTS.SKILL_INSTALL,
    `mode=claw`,
    `claw=${clawId}`,
    `skill=${skillName}`,
    `source_version=${result.sourceVersion ?? 'unpinned'}`,
  );
  console.log(isMotion
    ? `Installed ${skillName} to Motion self skills (source: dispatch pool)`
    : `Installed ${skillName} to claw ${clawId} (source: dispatch pool)`);
  reportDiagnostics(result);
}
