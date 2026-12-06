/**
 * @module L2a.VersionStore
 * 独立目录版本资源、条件发布与版本操作事实。
 */
export { createVersionStore } from './version-store.js';
export type { VersionStoreOptions } from './version-store.js';
export { VersionStoreError } from './version-types.js';
export type {
  VersionStore,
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
