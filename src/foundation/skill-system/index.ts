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
// Phase 1919 Step B: dispatch 技能版本服务（正式发布/读取唯一入口）
export { createSkillVersions, SkillVersionService } from './version-service.js';
export type { SkillVersionsOptions } from './version-service.js';
export type {
  SkillVersions,
  PublishedSkill,
  SkillBasis,
  SkillPublishResult,
  ImportSkillInput,
  BeginEditInput,
  SkillEditHandle,
  SkillEditStatus,
  SubmitEditResult,
  SkillEditInfo,
  RetryEditInput,
  AmendEditBasisInput,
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
// Phase 2336 Step F-1：单池路径绑定唯一解析；纯函数，不创建版本资源。
export { resolveSkillPoolBinding } from './pool-binding.js';
export type { SkillPoolBinding } from './pool-binding.js';
// Phase 2336 Step F-2b：旧协议三资源根的池级写栅栏；只在隔离迁移编排中调用。
export {
  acquirePoolFence,
  inspectPoolFence,
  planPoolFence,
  releasePoolFence,
} from './write-fence.js';
export type {
  PoolFenceDependencies,
  PoolFenceFacts,
  PoolFenceMarker,
  PoolFenceRole,
  PoolFenceStatus,
  PoolFenceTarget,
} from './write-fence.js';
// Phase 2336 Step C：公开登记能力与契约；内部持久 store 不导出。
export { createSkillDomainRegistry } from './domain-registry.js';
export type { SkillDomainRegistryOptions } from './domain-registry.js';
export {
  DomainRegistryError,
} from './domain-types.js';
export type {
  PoolId,
  SkillId,
  DomainId,
  MemberState,
  DomainRegistryMember,
  DomainRegistryRecord,
  DomainFirstWriteIntent,
  EnableDomainWritesInput,
  PrepareDomainMemberInput,
  TransitionDomainMemberInput,
  PoolView,
  PoolViewMember,
  PoolViewVersionInput,
  AdvancePoolViewInput,
  DomainMigrationRoute,
  MigrationRouteBindingInput,
  RestoreMigrationRouteInput,
  RollbackMigrationRouteInput,
  DomainRegistryErrorKind,
  SkillDomainRegistry,
} from './domain-types.js';
// Phase 2336 Step F-3/F-4：隔离迁移的域工厂、prepare/cutover/rollback/status；不含 enable-writes。
export {
  openSkillDomain,
  planSkillDomain,
  SKILL_DOMAIN_CONTENT_PREFIX,
} from './domain-factory.js';
export type {
  OpenSkillDomainInput,
  SkillDomain,
  SkillDomainFactoryOptions,
  SkillDomainPaths,
} from './domain-factory.js';
export {
  createSkillDomainMigration,
  SkillDomainMigrationError,
} from './domain-migration.js';
export type {
  FrozenPoolFacts,
  LegacyMigrationPaths,
  MigrationFenceEvidence,
  RegistrationIntent,
  SkillDomainBaselineMapping,
  SkillDomainMigration,
  SkillDomainMigrationErrorKind,
  SkillDomainMigrationInput,
  SkillDomainMigrationRecord,
  SkillDomainMigrationState,
  SkillDomainMigrationStatus,
  SkillDomainMigrationStep,
  MigrationCutoverIntent,
  MigrationCutoverEvidence,
  MigrationRollbackIntent,
  MigrationRollbackEvidence,
  MigrationWriteEnableIntent,
} from './domain-migration.js';
// Phase 2336 Step G：域业务写内部能力；公开 SkillVersions 方法签名不变。
export { createSkillDomainWriter } from './domain-write.js';
export type {
  DomainImportRecord,
  SkillDomainWriter,
  SkillDomainWriterOptions,
} from './domain-write.js';
export type {
  DomainSkillEditRecord,
  DomainViewIntent,
  DomainWriteRecoveryFact,
} from './edit-store.js';
