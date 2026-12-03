/**
 * @module L2c.SkillSystem.InstallationTypes
 * L2 SkillSystem → 安装业务公开类型（Phase 2304 Step C）。
 *
 * 只表达操作身份、业务目标事实与结构化失败；不导出安装意图、claim、
 * manifest 判读器或恢复状态机。
 */

/** 安装目标资源种类：普通目录副本 / 版本池已发布版本。 */
export interface SkillInstallationTarget {
  kind: 'directory' | 'version_pool';
  directory: string;
  state: 'pending' | 'published' | 'unknown';
  existedBefore?: boolean;
}

/** 安装过程中的可观察诊断（stage/path + 原始错误对象）。 */
export interface SkillInstallationDiagnostic {
  stage: string;
  /** 有界重试场景的尝试序号（1-based）。 */
  attempt?: number;
  path?: string;
  error: unknown;
}

export interface SkillInstallationResult {
  operationId: string;
  name: string;
  resumed: boolean;
  sourceVersion?: string;
  targets: readonly SkillInstallationTarget[];
  diagnostics: readonly SkillInstallationDiagnostic[];
}

export type SkillInstallationErrorKind =
  | 'invalid_input' | 'source_missing' | 'unsupported_record'
  | 'in_progress' | 'source_unstable' | 'source_publishing'
  | 'conflict' | 'source_version_unavailable' | 'busy'
  | 'io_failed' | 'persistence_unconfirmed' | 'cleanup_incomplete';

export interface SkillInstallationErrorDetails {
  name: string;
  operationId?: string;
  sourceVersion?: string;
  targets: readonly SkillInstallationTarget[];
  evidence: readonly string[];
  diagnostics: readonly SkillInstallationDiagnostic[];
}

export class SkillInstallationError extends Error {
  constructor(
    readonly kind: SkillInstallationErrorKind,
    message: string,
    readonly details: SkillInstallationErrorDetails,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SkillInstallationError';
  }
}

export interface SkillInstallations {
  installFromDirectory(input: { sourceDirectory: string }): Promise<SkillInstallationResult>;
  installPublished(input: { name: string; targetSkillsDirectory: string }): Promise<SkillInstallationResult>;
}
