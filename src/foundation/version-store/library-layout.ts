import { hostPath } from '../fs/index.js';
import type { FileSystem } from '../fs/index.js';
import { VersionStoreError, type LibraryInspectionOptions } from './version-types.js';

export const VERSION_STORE_DIR = 'version-store' as const;
export const VERSION_STORE_DELETING_DIR = '.deleting' as const;
export const LIBRARY_STORE_DIR = 'store' as const;
export const LIBRARY_WORKSPACES_DIR = 'workspaces' as const;
export const LIBRARY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

function invalid(message: string, evidence: string[]): VersionStoreError {
  return new VersionStoreError('invalid_input', message, {
    context: { stage: 'validate', evidence, commit: { kind: 'not_applied' } },
  });
}

export function assertLibraryAddress(ownerRoot: string, libraryId: string): void {
  if (!hostPath.isAbsolute(ownerRoot)) throw invalid(`ownerRoot must be absolute: ${ownerRoot}`, [ownerRoot]);
  if (typeof libraryId !== 'string' || !LIBRARY_ID_PATTERN.test(libraryId)) {
    throw invalid(`libraryId must match ${LIBRARY_ID_PATTERN.source}: ${JSON.stringify(libraryId)}`, [String(libraryId)]);
  }
}

export interface ResolvedLibrary {
  libraryDir: string;
  /** Library root retained under the existing internal option name. */
  repositoryDir: string;
  storeDir: string;
  workspaceParent: string;
  /** FileSystem rooted at the library, never inside the L1 store. */
  fs: FileSystem;
}

export function resolveLibrary(address: LibraryInspectionOptions): ResolvedLibrary {
  assertLibraryAddress(address.ownerRoot, address.libraryId);
  const libraryDir = hostPath.join(address.ownerRoot, VERSION_STORE_DIR, address.libraryId);
  return {
    libraryDir,
    repositoryDir: libraryDir,
    storeDir: hostPath.join(libraryDir, LIBRARY_STORE_DIR),
    workspaceParent: hostPath.join(libraryDir, LIBRARY_WORKSPACES_DIR),
    fs: address.fsFactory(libraryDir),
  };
}
