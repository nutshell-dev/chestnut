import * as path from 'node:path';
import {
  createAuditReader,
  createAuditWriter,
  type AuditLog,
  type ConfirmedAuditLog,
} from '../../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../../src/foundation/fs/index.js';
import {
  Snapshot,
  type SnapshotEngineProvider,
} from '../../../../src/foundation/snapshot/index.js';
import type { ReadonlyVersionEngine, VersionEngine } from '../../../../src/foundation/version-engine/index.js';
import { createMemoryVersionEngineWorld, type MemoryVersionEngineWorld } from '../../../utils/memory-version-engine.js';
import { createNoFsyncFileSystem } from '../../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../utils/temp.js';

export interface SnapshotFixture {
  readonly root: string;
  readonly dir: string;
  readonly fs: FileSystem;
  readonly audit: ConfirmedAuditLog;
  readonly world: MemoryVersionEngineWorld;
  readonly storeDir: string;
  makeSnapshot(options?: {
    ignorePatterns?: readonly string[];
    syncCleanupDirs?: readonly string[];
    engineProvider?: SnapshotEngineProvider;
    fs?: FileSystem;
    audit?: AuditLog;
  }): Snapshot;
  openReadonly(): Promise<ReadonlyVersionEngine>;
  readEvents(): Promise<Array<[string, ...string[]]>>;
  cleanup(): Promise<void>;
}

export async function createSnapshotFixture(prefix = 'snapshot-memory-'): Promise<SnapshotFixture> {
  const root = await createTrackedTempDir(prefix);
  const dir = path.join(root, 'agent');
  const fs = createNoFsyncFileSystem(dir);
  await fs.ensureDir('.');
  const auditFs = createNoFsyncFileSystem(path.join(root, 'audit'));
  const audit = createAuditWriter(auditFs, 'audit.tsv');
  const reader = createAuditReader(auditFs, 'audit.tsv');
  const world = createMemoryVersionEngineWorld();
  const storeDir = path.join(dir, 'snapshot', 'store');
  return {
    root,
    dir,
    fs,
    audit,
    world,
    storeDir,
    makeSnapshot: (options = {}) => new Snapshot(
      dir,
      options.fs ?? fs,
      options.audit ?? audit,
      options.ignorePatterns ?? [],
      options.syncCleanupDirs,
      options.engineProvider ?? world,
    ),
    openReadonly: () => world.openReadonlyVersionEngine({ storeDir, fs }),
    readEvents: async () => {
      const events: Array<[string, ...string[]]> = [];
      for await (const record of reader.read()) events.push([record.type, ...record.cols]);
      return events;
    },
    cleanup: async () => {
      reader.close();
      audit.dispose();
      await cleanupTempDir(root);
    },
  };
}

export function wrapEngine(
  provider: SnapshotEngineProvider,
  decorate: (engine: VersionEngine) => VersionEngine,
): SnapshotEngineProvider {
  return {
    ...provider,
    openVersionEngine: async input => decorate(await provider.openVersionEngine(input)),
  };
}
