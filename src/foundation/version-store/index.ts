/**
 * @module L2a.VersionStore
 * 独立目录版本资源、条件发布与版本操作事实。
 */
export { createVersionStore } from './version-store.js';
export { openVersionStoreArchive } from './archive.js';
export { inspectVersionRepository } from './repository.js';
export { deleteVersionStoreLibrary } from './library-delete.js';
export { VERSION_STORE_SNAPSHOT_IGNORE } from './assembly-ignore.js';
export { VersionStoreError } from './version-types.js';
export type {
  VersionStore,
  VersionStoreArchive,
  VersionStoreOptions,
  LibraryInspectionOptions,
  DeleteLibraryOptions,
  ArchiveOptions,
  RepositoryInspection,
  RepositoryInspectionOptions,
  VersionId,
  OperationId,
  EditWorkspace,
  PublishInput,
  RootPublishInput,
  PublishResult,
  OperationInspection,
  VersionHistoryEntry,
  VersionStoreErrorKind,
  VersionFailureContext,
  CommitFact,
} from './version-types.js';
export { VERSION_STORE_FILE_ROUTING } from './audit-events.js';
