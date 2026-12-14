import * as path from 'path';
import type { FileSystem } from '../fs/index.js';
import { VersionStoreError, type LibraryInspectionOptions } from './version-types.js';

export const VERSION_STORE_DIR = 'version-store' as const;
export const VERSION_STORE_DELETING_DIR = '.deleting' as const;
export const LIBRARY_REPOSITORY_DIR = 'repository' as const;
export const LIBRARY_WORKSPACES_DIR = 'workspaces' as const;
export const LIBRARY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

function invalid(message: string, evidence: string[]): VersionStoreError {
  return new VersionStoreError('invalid_argument', message, {
    context: { stage: 'validate', evidence, commit: { kind: 'not_applied' } },
  });
}

export function assertLibraryAddress(ownerRoot: string, libraryId: string): void {
  if (!path.isAbsolute(ownerRoot)) throw invalid(`ownerRoot must be absolute: ${ownerRoot}`, [ownerRoot]);
  if (typeof libraryId !== 'string' || !LIBRARY_ID_PATTERN.test(libraryId)) {
    throw invalid(`libraryId must match ${LIBRARY_ID_PATTERN.source}: ${JSON.stringify(libraryId)}`, [String(libraryId)]);
  }
}

export interface ResolvedLibrary {
  libraryDir: string;
  repositoryDir: string;
  workspaceParent: string;
  /** baseDir 为 repositoryDir，与既有「fs.baseDir 等于 repositoryDir」约束一致。 */
  fs: FileSystem;
}

export function resolveLibrary(address: LibraryInspectionOptions): ResolvedLibrary {
  assertLibraryAddress(address.ownerRoot, address.libraryId);
  const libraryDir = path.join(address.ownerRoot, VERSION_STORE_DIR, address.libraryId);
  const repositoryDir = path.join(libraryDir, LIBRARY_REPOSITORY_DIR);
  return {
    libraryDir,
    repositoryDir,
    workspaceParent: path.join(libraryDir, LIBRARY_WORKSPACES_DIR),
    fs: address.fsFactory(repositoryDir),
  };
}
