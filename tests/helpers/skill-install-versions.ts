/**
 * Phase 2304 Step C：安装 owner 测试的版本服务注入 helper。
 *
 * 旧 CLI `extraDeps.createSkillVersions` 业务缝已删除；安装 owner 在模块内部
 * import 同模块 `createSkillVersions`。测试对 version-service 的导出做
 * `vi.spyOn`，在真实 createSkillVersions 结果外包装选定行为（export/import/
 * 初始化计数），每例由调用方 `vi.restoreAllMocks()` 恢复。
 *
 * 真实进程 fixture 仍经 CLI 真实 handler，不使用本 helper。
 */

import { vi } from 'vitest';
import * as versionService from '../../src/foundation/skill-system/version-service.js';
import type { SkillVersionsOptions } from '../../src/foundation/skill-system/version-service.js';
import type { SkillVersions } from '../../src/foundation/skill-system/version-types.js';

type CreateSkillVersions = typeof versionService.createSkillVersions;

/**
 * 在 spy 安装前捕获原始函数值（避免 live binding 递归指回 spy）。
 * helper 在测试模块顶层 import，先于任何 spy 执行。
 */
const originalCreateSkillVersions: CreateSkillVersions = versionService.createSkillVersions;

export type VersionsWrapper = (real: SkillVersions) => SkillVersions;

/** 用真实 createSkillVersions 结果外包装；不在安装业务边界新增 callback。 */
export function wrapSkillVersions(wrapper: VersionsWrapper): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(versionService, 'createSkillVersions').mockImplementation(
    async (opts: SkillVersionsOptions) => wrapper(await originalCreateSkillVersions(opts)),
  );
}

/**
 * 只覆盖选定方法，其余方法沿原型委托真实实例（不复制/重写版本算法）。
 */
export function withVersions(
  real: SkillVersions,
  overrides: Partial<SkillVersions>,
): SkillVersions {
  return Object.assign(Object.create(real) as SkillVersions, overrides);
}
