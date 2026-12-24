/**
 * @module L2a.VersionStore
 * Independent directory libraries, strict linear publication and operation facts.
 */
export { createVersionStore } from './version-store.js';
export { inspectVersionRepository } from './repository.js';
export { deleteVersionStoreLibrary } from './library-delete.js';
export { VERSION_STORE_SNAPSHOT_IGNORE } from './assembly-ignore.js';
export { VersionStoreError } from './version-types.js';
export type {
  VersionStore,
  VersionStoreOptions,
  VersionEngineProvider,
  LibraryInspectionOptions,
  DeleteLibraryOptions,
  RepositoryInspection,
  RepositoryInspectionOptions,
  VersionId,
  OperationId,
  EditWorkspace,
  PublishInput,
  PublishResult,
  OperationInspection,
  VersionHistoryEntry,
  VersionStoreErrorKind,
  VersionFailureContext,
  CommitFact,
} from './version-types.js';
export { VERSION_STORE_FILE_ROUTING } from './audit-events.js';
