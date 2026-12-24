/**
 * Phase 2319 Step C2：业务故障测试的 VersionStore 执行依赖注入。
 *
 * 只 spy 真实公共工厂；目标 repositoryDir 经模块内部工厂固定测试 exec，其他目录
 * 仍调用真实公共工厂。调用方必须在 afterEach 执行 vi.restoreAllMocks()。
 */
import * as path from 'node:path';
import { vi } from 'vitest';
import * as versionModule from '../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../src/foundation/version-store/version-store.js';
import { resolveLibrary } from '../../src/foundation/version-store/library-layout.js';
import { exec as realExec } from '../../src/foundation/process-exec/index.js';
import type { exec as ProcessExec } from '../../src/foundation/process-exec/index.js';
import type { VersionStoreAccess } from '../../src/core/evolution-system/version-store-access.js';
import { wrapNoFsyncGitExec } from '../utils/no-fsync-git-exec.js';

/** 真实 GitVersionStore + no-fsync exec（无 vi.spyOn），仅限单模块测试使用，严禁用于集成测试。 */
export function createNoFsyncVersionStoreAccess(): VersionStoreAccess {
  return {
    inspectRepository: versionModule.inspectVersionRepository,
    openArchive: versionModule.openVersionStoreArchive,
    deleteLibrary: versionModule.deleteVersionStoreLibrary,
    openStore: async opts => {
      const lib = resolveLibrary(opts);
      return createGitVersionStore({
        repositoryDir: lib.repositoryDir,
        workspaceParent: lib.workspaceParent,
        fs: lib.fs,
        audit: opts.audit,
        openMode: opts.openMode,
      }, wrapNoFsyncGitExec(realExec));
    },
  };
}

const originalCreateVersionStore = versionModule.createVersionStore;

/** 按版本库目录限定注入，避免影响同测试中的其他真实 Git 版本库。 */
export function interceptVersionStoreExec(
  repositoryDir: string,
  execute: typeof ProcessExec,
): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(versionModule, 'createVersionStore').mockImplementation(opts => {
    const resolvedRepositoryDir = path.join(
      opts.ownerRoot, 'version-store', opts.libraryId, 'repository',
    );
    if (resolvedRepositoryDir !== repositoryDir) return originalCreateVersionStore(opts);
    return createGitVersionStore({
      repositoryDir: resolvedRepositoryDir,
      workspaceParent: path.join(opts.ownerRoot, 'version-store', opts.libraryId, 'workspaces'),
      fs: opts.fsFactory(resolvedRepositoryDir),
      audit: opts.audit,
      openMode: opts.openMode,
    }, execute);
  });
}

/**
 * 按临时根目录限定注入（供包含多技能版本库的单模块测试使用），仅覆盖
 * `ownerRoot` 位于 `rootDir` 之内的 `createVersionStore` 调用；其他目录仍走
 * 真实公共工厂。严禁用于集成测试；调用方必须在 afterEach 执行 vi.restoreAllMocks()。
 */
export function interceptVersionStoreExecUnderRoot(
  rootDir: string,
  execute: typeof ProcessExec,
): ReturnType<typeof vi.spyOn> {
  const normalizedRoot = path.resolve(rootDir);
  return vi.spyOn(versionModule, 'createVersionStore').mockImplementation(opts => {
    const resolvedOwner = path.resolve(opts.ownerRoot);
    const rel = path.relative(normalizedRoot, resolvedOwner);
    const withinRoot = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    if (!withinRoot) return originalCreateVersionStore(opts);
    const resolvedRepositoryDir = path.join(
      opts.ownerRoot, 'version-store', opts.libraryId, 'repository',
    );
    return createGitVersionStore({
      repositoryDir: resolvedRepositoryDir,
      workspaceParent: path.join(opts.ownerRoot, 'version-store', opts.libraryId, 'workspaces'),
      fs: opts.fsFactory(resolvedRepositoryDir),
      audit: opts.audit,
      openMode: opts.openMode,
    }, execute);
  });
}
