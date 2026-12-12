/**
 * @module L2c.SkillSystem
 * Skill module exports
 */

export { SkillSystem } from './registry.js';
export type { SkillContextSource } from './registry.js';
// phase 1435 F9: + BUNDLED_SKILLS_DIR_NAME barrel re-export
export { SKILLS_DIR_DEFAULT, BUNDLED_SKILLS_DIR_NAME } from './skill-paths.js';

export { createSkillSystem } from './registry.js';
// phase 1872 Step G: 首载失败 owner 类型化错误（caller 按 owner 分类）
export { SkillSystemInitialLoadError } from './registry.js';
export { createSkillTool } from './tools/skill.js';
// Phase 2304 Step C: 安装业务唯一 owner 能力（CLI 只经此发起安装）
export { createSkillInstallations } from './installation-service.js';
export { SkillInstallationError } from './installation-types.js';
export type {
  SkillInstallationDiagnostic,
  SkillInstallationErrorKind,
  SkillInstallationResult,
  SkillInstallationTarget,
  SkillInstallations,
} from './installation-types.js';
// Phase 2340 Step E: dispatch 技能池读取、编辑与删除门面。
export { createSkillVersions } from './skill-versions.js';
export type { SkillVersionsOptions } from './skill-versions.js';
export type {
  SkillVersions,
  PublishedSkill,
  BeginEditInput,
  SkillEditHandle,
  SkillEditStatus,
  SubmitEditResult,
  SkillEditInfo,
  ExportSkillVersionInput,
  SkillHistoryEntry,
  SkillVersionErrorKind,
} from './version-types.js';
export { SkillVersionError } from './version-types.js';
export {
  DISPATCH_WORKSPACES_DIR_NAME,
  DISPATCH_VERSION_STATE_DIR_NAME,
  DISPATCH_POOL_ROUTING_DIR_NAME,
} from './skill-paths.js';
