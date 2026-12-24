/**
 * @module L1.VersionEngine
 * VersionEngine module (L1)
 *
 * Immutable directory snapshots, a single linear version sequence,
 * named state-slot atomic compare-and-swap, and lossless maintenance.
 */

export type {
  TreeId,
  VersionId,
  SlotName,
  StoreInspection,
  VersionRecord,
  TreeEntry,
  TreeDiffEntry,
  SlotRecord,
  StorageStats,
  AppendVersionResult,
  SlotCasResult,
  MaintainResult,
  VersionEngineDiagnostic,
  ReadonlyVersionEngine,
  VersionEngine,
  InspectVersionStoreInput,
  OpenVersionEngineInput,
  OpenReadonlyVersionEngineInput,
} from './types.js';
export { VersionEngineError } from './errors.js';
export type {
  VersionEngineErrorKind,
  VersionEngineCommitOutcome,
  VersionEngineErrorOptions,
} from './errors.js';
export {
  inspectVersionStore,
  openVersionEngine,
  openReadonlyVersionEngine,
} from './factory.js';
