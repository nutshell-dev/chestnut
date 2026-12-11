/**
 * Phase 2336 Step D：固定版本导出读取。
 *
 * 这是按次隔离的临时导出过渡实现，不是受限文件读取入口。legacy 复用已打开
 * store；archive 只经 openVersionStoreArchive；domain 打开其独立既有库。
 * 任何导出、解析或清理失败都保留 cause，清理失败绝不伪装成功。
 */

import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import type { FileSystem } from '../fs/index.js';
import { formatErr, newUuid } from '../node-utils/index.js';
import {
  VersionStoreError,
  type VersionId,
  type VersionStore,
  type VersionStoreArchive,
} from '../version-store/index.js';
import { SkillSystem } from './registry.js';
import type { FixedReadSelection, PoolReadRoute } from './version-ref.js';
import { SkillVersionError } from './version-types.js';
import { REAL_VERSION_STORE_ACCESS, type VersionStoreAccess } from './version-store-access.js';

const FIXED_TMP_DIR = 'tmp';

export type FixedReadStore = Pick<VersionStoreArchive,
  'readPublished' | 'pathRevision' | 'listPrefixes' | 'history' | 'exportVersion' | 'inspectOperation'>;

export interface FixedReadDependencies {
  routingDir: string;
  workspaceParent: string;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
  /** 仅 source=legacy 使用；archive/domain 绝不回退到它。 */
  legacyStore: VersionStore | null;
  /** 测试注入；生产为空，用真实 VersionStore。 */
  versionStore?: VersionStoreAccess;
}

function errorKind(error: VersionStoreError): 'not_found' | 'invalid_argument' | 'store_error' {
  if (error.kind === 'not_found') return 'not_found';
  if (error.kind === 'invalid_argument') return 'invalid_argument';
  return 'store_error';
}

export function fixedReadError(action: string, error: unknown): SkillVersionError {
  if (error instanceof SkillVersionError) return error;
  if (error instanceof VersionStoreError) {
    return new SkillVersionError(
      errorKind(error),
      `${action}: ${error.message}`,
      { cause: error, evidence: error.context.evidence },
    );
  }
  return new SkillVersionError('store_error', `${action}: ${formatErr(error)}`, { cause: error });
}

async function runWithCleanup<T>(
  operation: () => Promise<T>,
  cleanup: () => Promise<void>,
  residualPath: string,
): Promise<T> {
  let result: T | undefined;
  let primary: unknown;
  let failed = false;
  try {
    result = await operation();
  } catch (error) {
    // silent: retained as primary cause and thrown after mandatory cleanup.
    failed = true;
    primary = error;
  }
  let cleanupFailure: unknown;
  try {
    await cleanup();
  } catch (error) {
    // silent: retained as cleanup cause and thrown with residual-path evidence below.
    cleanupFailure = error;
  }
  if (cleanupFailure !== undefined) {
    const evidence = [residualPath, `cleanup_cause=${formatErr(cleanupFailure)}`];
    if (failed) {
      throw new SkillVersionError(
        'store_error',
        `fixed read failed and temporary evidence cleanup also failed at ${residualPath}: ${formatErr(primary)}; cleanup: ${formatErr(cleanupFailure)}`,
        { cause: primary, evidence },
      );
    }
    throw new SkillVersionError(
      'store_error',
      `fixed read temporary evidence cleanup failed at ${residualPath}: ${formatErr(cleanupFailure)}`,
      { cause: cleanupFailure, evidence },
    );
  }
  if (failed) throw primary;
  return result as T;
}

async function withIsolatedTemp<T>(
  deps: FixedReadDependencies,
  operation: (tempDir: string) => Promise<T>,
): Promise<T> {
  const stateFs = deps.fsFactory(deps.routingDir);
  const rel = `${FIXED_TMP_DIR}/fixed-read-${newUuid()}`;
  const abs = path.join(deps.routingDir, rel);
  await stateFs.ensureDir(rel);
  return runWithCleanup(() => operation(abs), () => stateFs.removeDir(rel), abs);
}

/** 打开一次路由自己的只读能力；archive 分支先于任何普通 store open。 */
export async function withRoutedStore<T>(
  route: PoolReadRoute,
  deps: FixedReadDependencies,
  operation: (store: FixedReadStore) => Promise<T>,
): Promise<T> {
  const access = deps.versionStore ?? REAL_VERSION_STORE_ACCESS;
  if (route.source === 'legacy') {
    if (deps.legacyStore !== null) return operation(deps.legacyStore);
    // domain 路由前的 raw 引用仍可读原整池；服务本身并未持有 legacy store。
    const store = await access.openStore({
      repositoryDir: route.repositoryDir,
      workspaceParent: deps.workspaceParent,
      fs: deps.fsFactory(route.repositoryDir),
      audit: deps.audit,
      openMode: 'existing',
    });
    return operation(store);
  }
  if (route.source === 'archive') {
    return withIsolatedTemp(deps, async scratchDir => {
      const archive = await access.openArchive({
        repositoryDir: route.repositoryDir,
        originalRepositoryDir: route.originalRepositoryDir,
        scratchDir,
        fs: deps.fsFactory(route.repositoryDir),
        audit: deps.audit,
      });
      return operation(archive);
    });
  }
  const store = await access.openStore({
    repositoryDir: route.repositoryDir,
    workspaceParent: deps.workspaceParent,
    fs: deps.fsFactory(route.repositoryDir),
    audit: deps.audit,
    openMode: 'existing',
  });
  return operation(store);
}

function storeRoute(selection: FixedReadSelection): PoolReadRoute {
  return {
    source: selection.source,
    poolId: selection.poolId ?? null,
    repositoryDir: selection.repositoryDir,
    ...(selection.originalRepositoryDir !== undefined
      ? { originalRepositoryDir: selection.originalRepositoryDir } : {}),
  };
}

/** 同一 store/head 导出一个或多个前缀到本次调用独占目录，再交给解析器。 */
async function withFixedExport<T>(
  selection: FixedReadSelection,
  prefixes: readonly string[],
  deps: FixedReadDependencies,
  consume: (exportRoot: string) => Promise<T>,
): Promise<T> {
  try {
    return await withRoutedStore(storeRoute(selection), deps, async store =>
      withIsolatedTemp(deps, async tempDir => {
        for (const prefix of prefixes) {
          await store.exportVersion(selection.version, prefix, path.join(tempDir, prefix));
        }
        return consume(tempDir);
      }));
  } catch (error) {
    throw fixedReadError(`fixed export of "${selection.prefix}" at ${selection.version} failed`, error);
  }
}

export async function readFixedSkill(
  selection: FixedReadSelection,
  deps: FixedReadDependencies,
): Promise<string> {
  return withFixedExport(selection, [selection.prefix], deps, async exportRoot => {
    try {
      return await deps.fsFactory(exportRoot).read(`${selection.prefix}/SKILL.md`);
    } catch (error) {
      throw new SkillVersionError(
        'store_error',
        `published skill prefix "${selection.prefix}" exists at ${selection.version}, but its SKILL.md is missing or unreadable`,
        { cause: error, evidence: [path.join(exportRoot, selection.prefix, 'SKILL.md')] },
      );
    }
  });
}

export async function formatFixedPoolForContext(
  route: PoolReadRoute,
  version: VersionId,
  prefixes: readonly string[],
  deps: FixedReadDependencies,
): Promise<string> {
  const selection: FixedReadSelection = {
    source: route.source,
    version,
    prefix: prefixes[0] ?? 'content',
    repositoryDir: route.repositoryDir,
    ...(route.originalRepositoryDir !== undefined
      ? { originalRepositoryDir: route.originalRepositoryDir } : {}),
  };
  if (prefixes.length === 0) return withFixedExport(selection, [], deps, async exportRoot => {
    const registry = new SkillSystem(deps.fsFactory(exportRoot), '.', deps.audit);
    await registry.loadAll();
    return registry.formatForContext();
  });
  return withFixedExport(selection, prefixes, deps, async exportRoot => {
    const registry = new SkillSystem(deps.fsFactory(exportRoot), '.', deps.audit);
    await registry.loadAll();
    return registry.formatForContext();
  });
}

/** 安装 pinning 的直接目标导出；archive 的 scratch 仍按次隔离并严格清理。 */
export async function exportFixedSkillVersion(
  selection: FixedReadSelection,
  destination: string,
  deps: FixedReadDependencies,
): Promise<void> {
  try {
    await withRoutedStore(storeRoute(selection), deps, store =>
      store.exportVersion(selection.version, selection.prefix, destination));
  } catch (error) {
    if (error instanceof SkillVersionError || error instanceof VersionStoreError) {
      throw fixedReadError(`export skill "${selection.prefix}" at version ${selection.version} failed`, error);
    }
    throw error;
  }
}
