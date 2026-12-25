/**
 * @module L1.FileSystem
 * FileSystem module (L1)
 *
 * chestnut 进程内代码的所有文件 I/O 的唯一入口。
 * 原子写、路径守护（OS 级 base-dir traversal + symlink）。
 * 零业务概念 — claw-space boundary 由 L4 caller 自治。
 */

// Types and interfaces
export type {
  AtomicWriteResult,
  FileEntry,
  FileSystem,
  StatInfo,
  FileStatOptions,
  SystemError,
} from './types.js';
export { FileNotFoundError, isFileNotFound, PathGuardError } from './types.js';

// Implementation classes
export { NodeFileSystem } from './node-fs.js';

// Atomic file operations
export { IGNORE_PATTERN, classifyDirFsyncError, stat as statAbsolute, statSync as statSyncAbsolute } from './atomic.js';

// Byte-faithful recursive directory copy (absolute paths, Phase 1919 Step B)
export { copyDirAbsolute } from './copy-dir.js';

// Text directory copy with per-write durability confirmation (Phase 2304 Step B)
export { copyDirectoryConfirmed, CopyDirDurabilityError } from './copy-directory-confirmed.js';
export type { CopyStats } from './copy-directory-confirmed.js';

// Host home directory resolution (Phase 2073 Step B)
export { getHostHomeDirectory } from './host-home.js';

// Host temp directory primitives (Phase 2402 Step B)
export {
  deleteHostTempFileSync,
  fsyncHostTempFileSync,
  getHostTempDirectory,
  listHostTempEntriesSync,
  readHostTempFileSync,
  replaceHostTempFile,
  statHostTempFileSync,
  writeHostTempFileSync,
} from './host-temp.js';

// Cross-platform owner-only permissions (Phase 2402 Step B)
export { inspectOwnerOnlyMode, restrictToOwnerSync } from './permissions.js';
export type { OwnerOnlyModeInspection, OwnerOnlyTargetKind } from './permissions.js';

// Host and portable POSIX path primitives (Phase 2411 Step B)
export { hostPath } from './host-path.js';
export type { HostPathPrimitives } from './host-path.js';
export { posixPath } from './posix-path.js';
export type { PosixPathPrimitives } from './posix-path.js';
