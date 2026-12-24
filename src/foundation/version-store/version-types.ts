/**
 * L2a VersionStore public contract.
 *
 * The store owns library layout, ordinary-directory workspaces and operation
 * identity. Immutable trees, linear versions and atomic slots belong to L1.
 */
import type { AuditLog } from '../audit/index.js';
import type { FileSystem } from '../fs/index.js';
import {
  inspectVersionStore,
  openReadonlyVersionEngine,
  openVersionEngine,
  type VersionId,
} from '../version-engine/index.js';

export type { VersionId } from '../version-engine/index.js';

export interface VersionEngineProvider {
  readonly inspectVersionStore: typeof inspectVersionStore;
  readonly openVersionEngine: typeof openVersionEngine;
  readonly openReadonlyVersionEngine: typeof openReadonlyVersionEngine;
}

export const DEFAULT_VERSION_ENGINE_PROVIDER: VersionEngineProvider = Object.freeze({
  inspectVersionStore,
  openVersionEngine,
  openReadonlyVersionEngine,
});

export type RepositoryInspection =
  | { kind: 'absent' }
  | { kind: 'ready'; repositoryId: string }
  | { kind: 'incomplete'; evidence: readonly string[] }
  | { kind: 'incompatible'; reason: string; evidence: readonly string[] };

export interface RepositoryInspectionOptions {
  /** Absolute library root; fs.baseDir must name the same directory. */
  repositoryDir: string;
  fs: FileSystem;
  engineProvider?: VersionEngineProvider;
}

export interface LibraryInspectionOptions {
  ownerRoot: string;
  /** Single path segment matching ^[a-z0-9][a-z0-9._-]{0,127}$. */
  libraryId: string;
  fsFactory(baseDir: string): FileSystem;
  engineProvider?: VersionEngineProvider;
}

export interface VersionStoreOptions extends LibraryInspectionOptions {
  audit: AuditLog;
  openMode: 'existing' | 'create-if-absent';
}

export interface DeleteLibraryOptions extends LibraryInspectionOptions {
  audit: AuditLog;
}

/** Internal resolved coordinates; not exported from the public barrel. */
export interface ResolvedVersionStoreOptions extends RepositoryInspectionOptions {
  storeDir: string;
  workspaceParent: string;
  /** L1 uses this owner-rooted filesystem for workspaces and ordinary queries. */
  engineFs: FileSystem;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
  openMode: 'existing' | 'create-if-absent';
  engineProvider: VersionEngineProvider;
}

export type OperationId = string;

export interface EditWorkspace {
  readonly id: string;
  readonly base: VersionId;
  readonly path: string;
}

export interface PublishInput {
  readonly operationId: OperationId;
  readonly candidate: VersionId;
  readonly expected: VersionId;
  readonly metadata: string;
}

export type PublishResult =
  | { readonly kind: 'published'; readonly version: VersionId }
  | { readonly kind: 'conflict'; readonly current: VersionId; readonly retainedCandidate: VersionId }
  | { readonly kind: 'busy'; readonly operationId: OperationId };

export interface VersionHistoryEntry {
  readonly version: VersionId;
  readonly operationId: OperationId | null;
  readonly committedAt: string;
}

export type OperationInspection =
  | {
      readonly kind: 'workspace';
      readonly operationId: OperationId;
      readonly workspaceId: string;
      readonly path: string;
      readonly base: VersionId;
    }
  | {
      readonly kind: 'save';
      readonly operationId: OperationId;
      readonly workspaceId: string;
      readonly status: 'prepared' | 'completed';
      readonly version: VersionId | null;
    }
  | {
      readonly kind: 'publish';
      readonly operationId: OperationId;
      readonly status: 'prepared' | 'completed';
      readonly result?: PublishResult;
      readonly metadata: string | null;
    }
  | { readonly kind: 'unknown'; readonly operationId: OperationId };

export interface VersionStore {
  begin(input: { operationId: OperationId; base: VersionId }): Promise<EditWorkspace>;
  save(input: { workspaceId: string; operationId: OperationId; message: string }): Promise<VersionId>;
  publish(input: PublishInput): Promise<PublishResult>;
  readPublished(): Promise<VersionId>;
  listPrefixes(version: VersionId): Promise<string[]>;
  readFiles(version: VersionId, paths: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>>;
  history(input?: { limit?: number }): Promise<VersionHistoryEntry[]>;
  exportVersion(version: VersionId, prefix: string, destination: string): Promise<void>;
  inspectOperation(operationId: OperationId): Promise<OperationInspection>;
}

/** Kept in the failure context for compatibility with existing audit diagnostics. */
export type CommitFact =
  | { kind: 'not_applied' }
  | { kind: 'applied'; version: VersionId }
  | { kind: 'unknown' };

export interface VersionFailureContext {
  readonly stage: string;
  readonly operationId?: string;
  readonly evidence: readonly string[];
  readonly commit: CommitFact;
}

export type VersionStoreErrorKind =
  | 'invalid_input'
  | 'repository_absent'
  | 'repository_incompatible'
  | 'init_failed'
  | 'unknown_version'
  | 'unknown_workspace'
  | 'save_conflict'
  | 'record_corrupt'
  | 'unsupported_content'
  | 'engine_failure'
  | 'durability_unconfirmed';

export class VersionStoreError extends Error {
  readonly kind: VersionStoreErrorKind;
  readonly context: VersionFailureContext;
  readonly outcome: 'not_applied' | 'applied' | 'unknown';
  readonly appliedId?: VersionId;

  constructor(
    kind: VersionStoreErrorKind,
    message: string,
    options: {
      cause?: unknown;
      context: VersionFailureContext;
      appliedId?: VersionId;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = 'VersionStoreError';
    this.kind = kind;
    this.context = options.context;
    this.outcome = options.context.commit.kind;
    this.appliedId = options.appliedId ??
      (options.context.commit.kind === 'applied' ? options.context.commit.version : undefined);
  }
}
