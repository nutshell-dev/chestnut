/**
 * Public contract types for L1 VersionEngine.
 *
 * All identifiers are opaque branded strings; callers must only persist them,
 * compare them for equality and pass them back unchanged.
 */

import type { FileSystem } from '../fs/index.js';

export type TreeId = string & { readonly __brand: 'TreeId' };
export type VersionId = string & { readonly __brand: 'VersionId' };
export type SlotName = string;

export type StoreInspection =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'incomplete'; readonly reason: string }
  | { readonly kind: 'incompatible'; readonly reason: string };

export interface VersionRecord {
  readonly id: VersionId;
  readonly tree: TreeId;
  readonly parent: VersionId | null;
  readonly summary: string;
  readonly metadata: string | null;
  readonly createdAt: string;
}

export interface TreeEntry {
  readonly path: string;
  readonly kind: 'file' | 'executable' | 'symlink' | 'directory';
  readonly size?: number;
}

export interface TreeDiffEntry {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'deleted';
}

export interface SlotRecord {
  readonly revision: string;
  readonly payload: Uint8Array;
  readonly retainedTrees: readonly TreeId[];
}

export interface StorageStats {
  readonly storeBytes: number;
  readonly uncompactedObjectCount: number;
  readonly compactedBytes: number;
  readonly compactedSegmentCount: number;
}

export type AppendVersionResult =
  | { readonly kind: 'applied'; readonly version: VersionRecord }
  | { readonly kind: 'mismatch'; readonly current: VersionId | null }
  | { readonly kind: 'busy' };

export type SlotCasResult =
  | { readonly kind: 'applied'; readonly revision: string }
  | { readonly kind: 'mismatch'; readonly current: SlotRecord | null }
  | { readonly kind: 'busy' };

export type MaintainResult =
  | { readonly kind: 'completed'; readonly before: StorageStats; readonly after: StorageStats }
  | { readonly kind: 'cancelled' };

export interface VersionEngineDiagnostic {
  readonly stage: string;
  readonly message: string;
}

export interface ReadonlyVersionEngine {
  readonly emptyTree: TreeId;
  materializeTree(input: {
    readonly tree: TreeId;
    readonly prefix?: string;
    readonly destination: string;
  }): Promise<void>;
  listEntries(input: {
    readonly tree: TreeId;
    readonly prefix?: string;
  }): Promise<readonly TreeEntry[]>;
  readFiles(input: {
    readonly tree: TreeId;
    readonly paths: readonly string[];
  }): Promise<ReadonlyMap<string, Uint8Array>>;
  diffTrees(input: {
    readonly from: TreeId;
    readonly to: TreeId;
  }): Promise<readonly TreeDiffEntry[]>;
  readLatest(): Promise<VersionRecord | null>;
  getVersion(id: VersionId): Promise<VersionRecord | null>;
  listVersions(input?: { readonly limit?: number }): Promise<readonly VersionRecord[]>;
  readSlot(slot: SlotName): Promise<SlotRecord | null>;
  stats(): Promise<StorageStats>;
}

export interface VersionEngine extends ReadonlyVersionEngine {
  captureDirectory(input: {
    readonly sourceDir: string;
    readonly excludePatterns?: readonly string[];
  }): Promise<TreeId>;
  appendVersion(input: {
    readonly expected: VersionId | null;
    readonly tree: TreeId;
    readonly summary: string;
    readonly metadata?: string | null;
    readonly slotGuards?: readonly {
      readonly slot: SlotName;
      readonly expectedRevision: string | null;
    }[];
  }): Promise<AppendVersionResult>;
  compareAndSwapSlot(input: {
    readonly slot: SlotName;
    readonly expectedRevision: string | null;
    readonly nextPayload: Uint8Array;
    readonly retainTrees?: readonly TreeId[];
    readonly guardLatestVersion?: VersionId | null;
  }): Promise<SlotCasResult>;
  maintain(input?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<MaintainResult>;
}

export interface InspectVersionStoreInput {
  readonly storeDir: string;
  readonly fs: FileSystem;
}

export interface OpenVersionEngineInput {
  readonly storeDir: string;
  readonly fs: FileSystem;
  readonly mode: 'existing' | 'create-if-absent';
  readonly onDiagnostic?: (diagnostic: VersionEngineDiagnostic) => void;
}

export interface OpenReadonlyVersionEngineInput {
  readonly storeDir: string;
  readonly fs: FileSystem;
  readonly onDiagnostic?: (diagnostic: VersionEngineDiagnostic) => void;
}
