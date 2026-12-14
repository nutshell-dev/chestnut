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
import type { exec as ProcessExec } from '../../src/foundation/process-exec/index.js';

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
