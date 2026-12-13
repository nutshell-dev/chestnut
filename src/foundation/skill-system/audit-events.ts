/**
 * @module L2c.SkillSystem
 * SKILL_AUDIT_EVENTS — SkillSystem audit events const namespace（phase355 / phase345 模板）
 */

export const SKILL_AUDIT_EVENTS = {
  LOAD_FAILED: 'skill_load_failed',
  REGISTRY_LOADED: 'skill_registry_loaded',
  DUPLICATE_REJECTED: 'skill_duplicate_rejected',
  NAMESPACE_INVALID: 'skill_namespace_invalid',
  DIR_NOT_FOUND: 'skill_dir_not_found',
  VERSION_INVALID: 'skill_version_invalid',   // NEW phase 59 / skillsystem-auditor §P4
  RESCAN_ABORTED: 'skill_rescan_aborted',     // NEW phase 1084
  PUBLISH_IN_PROGRESS_SKIPPED: 'skill_publish_in_progress_skipped', // Phase 1913 Step C: marker 在 = 未提交，不注册半版本
  VERSION_EDIT_BEGAN: 'skill_version_edit_began',               // 分支编辑事务开启
  VERSION_EDIT_PUBLISHED: 'skill_version_edit_published',       // Phase 1919 Step C: 编辑事务条件发布成功
  VERSION_EDIT_CONFLICT: 'skill_version_edit_conflict',         // Phase 1919 Step C: 编辑事务路径基准过期（候选保留）
  VERSION_EDIT_VALIDATION_FAILED: 'skill_version_edit_validation_failed', // Phase 1919 Step C: 候选 SKILL.md 缺失/非法（候选保留）
  DELETE_COMPLETED: 'skill_delete_completed',
  DELETE_FAILED: 'skill_delete_failed',
  // 安装业务 owner 审计事实；request_id 关联调用，operationId 标识本次创建。
  INSTALL_REQUESTED: 'skill_install_requested',
  INSTALL_SOURCE_FIXED: 'skill_install_source_fixed',
  INSTALL_TARGET: 'skill_install_target',
  INSTALL_CLEANUP: 'skill_install_cleanup',
  INSTALL_FAILED: 'skill_install_failed',
  INSTALL_COMPLETED: 'skill_install_completed',
} as const;
