/**
 * Skill install commands
 *
 * User mode: install skill from local path to workspace
 * Internal mode: install dispatch-skill to a specific claw
 *
 * Phase 2340 Step D：创建式安装的来源快照、目标独占创建与结果事实全部归
 * SkillSystem（L2 owner）。CLI 解析命令身份/权限、绑定授权资源根，并编排
 * SkillSystem 目录安装与 EvolutionSystem 池发布/导出；不直接写目标目录。
 */

import * as path from 'path';
import { getCliChestnutRoot, getCliClawDir, getCliNamedSubrootDir } from '../instance-root.js';

import {
  createSkillVersions,
  DISPATCH_SKILLS_SUBDIR,
  SkillVersionError,
  type SkillVersions,
} from '../../core/evolution-system/index.js';
import { MOTION_CLAW_ID } from '../../core/claw-topology/index.js';
import { type ChestnutRoot } from '../../foundation/claw-identity/index.js';
import { CLAWSPACE_DIR } from '../../foundation/claw-identity/index.js';
import {
  SKILLS_DIR_DEFAULT,
  createSkillInstallations,
  SkillInstallationError,
  type SkillInstallations,
  type SkillInstallationResult,
} from '../../foundation/skill-system/index.js';
import { noopAuditLog } from '../../foundation/audit/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import { CLI_AUDIT_EVENTS } from '../audit-events.js';
import { CliError } from '../errors.js';

/**
 * 本地（user 模式）安装的来源快照放在实例内独立 namespace（相对实例根
 * `.chestnut/`），不读写实例父目录 `skills/`。
 */
const SKILL_INSTALL_LOCAL_DIR = path.join('skill-install', 'local');

/** Dispatch pool directory shared by installation and subsequent pool owners. */
export function resolveDispatchPoolDir(root: ChestnutRoot, clawspaceDir?: string): string {
  return path.join(clawspaceDir ?? path.join(root, MOTION_CLAW_ID, CLAWSPACE_DIR), DISPATCH_SKILLS_SUBDIR);
}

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
 * dispatch 版本服务装配：直接绑定 clawspace/dispatch-skills 池目录，构造不做 I/O。
 * export 供 skill-edit / skill-delete 命令族复用；CLI 不直接操作版本库，
 * 全部版本操作经 SkillVersions owner 服务。
 */
export async function createDispatchVersions(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  root: ChestnutRoot,
  audit?: AuditLog,
  factory?: typeof createSkillVersions,
): Promise<SkillVersions> {
  const createFn = factory ?? createSkillVersions;
  return createFn({
    poolDir: resolveDispatchPoolDir(root),
    versionStoreRoot: path.join(root, MOTION_CLAW_ID),
    rosterPath: path.join(root, MOTION_CLAW_ID, CLAWSPACE_DIR, 'evolution', 'dispatch-skills.json'),
    fsFactory: deps.fsFactory,
    audit: toFullAudit(audit),
  });
}

/** SkillVersionError → CliError（保留 kind 语义；未知错误原样返回）。 */
export function toCliError(error: unknown): CliError | unknown {
  if (error instanceof SkillVersionError) {
    return new CliError(`Skill version service error (${error.kind}): ${error.message}`, { cause: error });
  }
  return error;
}

/** CLI 绑定 Motion/实例资源根；owner 实例固定配置，构造零 I/O。 */
function bindInstallations(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  audit: AuditLog | undefined,
  localSkillsDirectory?: string,
): { motionDir: string; installations: SkillInstallations } {
  const root = getCliChestnutRoot();
  const motionDir = getCliNamedSubrootDir(MOTION_CLAW_ID);
  const installations = createSkillInstallations({
    fsFactory: deps.fsFactory,
    audit: toFullAudit(audit),
    localSkillsDirectory: localSkillsDirectory ?? path.join(motionDir, SKILLS_DIR_DEFAULT),
    snapshotDirectory: path.join(root, SKILL_INSTALL_LOCAL_DIR),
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

async function cleanupPoolExportRoot(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  exportRoot: string,
): Promise<void> {
  await deps.fsFactory(path.dirname(exportRoot)).removeDir(path.basename(exportRoot)).catch((error: unknown) => {
    console.warn(`Warning: failed to clean up dispatch pool export ${exportRoot}: ${String(error)}`);
  });
}

async function publishPoolSkill(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  audit: AuditLog | undefined,
  input: { name: string; sourceDir: string },
): Promise<void> {
  const versions = await createDispatchVersions(deps, getCliChestnutRoot(), audit);
  await versions.createSkill({ ...input, note: null });
}

async function exportPoolSkillForInstall(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  audit: AuditLog | undefined,
  skillName: string,
  root: ChestnutRoot,
): Promise<{ destination: string; exportRoot: string; sourceVersion: string }> {
  const versions = await createDispatchVersions(deps, root, audit);
  const published = await versions.readPublished(skillName);
  const exportRoot = path.join(root, 'skill-install', 'pool-export', newUuid());
  const destination = path.join(exportRoot, skillName);
  try {
    await deps.fsFactory(exportRoot).ensureDir(skillName);
    await versions.exportSkillVersion({
      name: skillName,
      version: published.sourceVersion,
      destination,
    });
    return { destination, exportRoot, sourceVersion: published.sourceVersion };
  } catch (error) {
    await cleanupPoolExportRoot(deps, exportRoot);
    throw error;
  }
}

/**
 * User mode: install skill from local path（Phase 1929 Step D：既定双目标语义）
 * - Motion 自有副本：.chestnut/motion/skills/{skillName}/（skill list 默认目标可见）
 * - dispatch 池：创建并发布该技能的独立版本库
 * 目录安装与池发布依次提交、分别审计；池发布失败时保留已安装副本并明确提示。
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
  const { installations } = bindInstallations(deps, audit);

  let result: SkillInstallationResult;
  try {
    result = await installations.installFromDirectory({ sourceDirectory: sourceAbs });
  } catch (error) {
    asCliError(error);
  }
  try {
    await publishPoolSkill(deps, audit, { name: skillName, sourceDir: sourceAbs });
  } catch (error) {
    const wrapped = toCliError(error);
    const detail = formatErr(wrapped);
    throw new CliError(
      `Motion self skill "${skillName}" was installed, but dispatch pool publication failed: ${detail}`,
      { cause: wrapped },
    );
  }

  // 成功 audit/输出只在目录安装与池发布均完成后发出。
  audit?.write(CLI_AUDIT_EVENTS.SKILL_INSTALL, `mode=user`, `skill=${skillName}`);
  console.log(`Installed Motion self skill at .chestnut/motion/skills/${skillName}`);
  console.log(`Published dispatch pool version of ${skillName}`);
  reportDiagnostics(result);
}

/**
 * Dispatch-pool source install: install a published dispatch skill to a self copy
 * - Source: pinned published commit of the dispatch pool (owner exportSkillVersion)
 * - Target: clawDir/skills/{skillName}/；clawId === 'motion' 时使用 Motion 特殊
 *   目录（getCliNamedSubrootDir(MOTION_CLAW_ID)，绝不写 claws/motion）——Phase 1929 Step D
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
  const clawDir = isMotion ? getCliNamedSubrootDir(MOTION_CLAW_ID) : getCliClawDir(clawId);
  const targetSkillsDirectory = path.join(clawDir, SKILLS_DIR_DEFAULT);
  const clawFs = deps.fsFactory(clawDir);
  if (!isMotion && !clawFs.existsSync('.')) {
    throw new CliError(`claw "${clawId}" does not exist`);
  }

  let exported: { destination: string; exportRoot: string; sourceVersion: string };
  try {
    exported = await exportPoolSkillForInstall(deps, audit, skillName, getCliChestnutRoot());
  } catch (error) {
    throw toCliError(error);
  }
  const { installations } = bindInstallations(deps, audit, targetSkillsDirectory);
  let result: SkillInstallationResult;
  try {
    result = await installations.installFromDirectory({ sourceDirectory: exported.destination });
  } catch (error) {
    asCliError(error);
  } finally {
    await cleanupPoolExportRoot(deps, exported.exportRoot);
  }

  // 成功安装 audit 记录本次固定来源版本。
  audit?.write(
    CLI_AUDIT_EVENTS.SKILL_INSTALL,
    `mode=claw`,
    `claw=${clawId}`,
    `skill=${skillName}`,
    `source_version=${exported.sourceVersion}`,
  );
  console.log(isMotion
    ? `Installed ${skillName} to Motion self skills (source: dispatch pool)`
    : `Installed ${skillName} to claw ${clawId} (source: dispatch pool)`);
  reportDiagnostics(result);
}
