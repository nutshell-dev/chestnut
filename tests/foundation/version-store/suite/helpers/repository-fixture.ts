import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import type { AuditLog } from '../../../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../../../src/foundation/fs/node-fs.js';
import * as processExec from '../../../../../src/foundation/process-exec/index.js';
import {
  createVersionStore,
  type VersionId,
  type VersionStore,
} from '../../../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../../utils/temp.js';
import { createNoFsyncFileSystem } from '../../../../utils/no-fsync-fs.js';
import { git } from './git-trace.js';

export type RepositoryDurability = 'real' | 'no-fsync';

export interface LibraryAddress {
  ownerRoot: string;
  libraryId: string;
  fsFactory(baseDir: string): FileSystem;
  repositoryDir: string;
  workspaceParent: string;
}

export function libraryAt(
  ownerRoot: string,
  libraryId = 'library',
  options: { durability?: RepositoryDurability } = {},
): LibraryAddress {
  const libraryDir = path.join(ownerRoot, 'version-store', libraryId);
  const repositoryDir = path.join(libraryDir, 'repository');
  return {
    ownerRoot,
    libraryId,
    repositoryDir,
    workspaceParent: path.join(libraryDir, 'workspaces'),
    fsFactory: options.durability === 'real'
      ? baseDir => new NodeFileSystem({ baseDir })
      : createNoFsyncFileSystem,
  };
}

export interface RepositoryLayout extends LibraryAddress {
  root: string;
  fs: FileSystem;
  cleanup: () => Promise<void>;
}

export interface RepositoryFixture extends RepositoryLayout {
  store: VersionStore;
  audit: AuditLog;
  events: Array<[string, ...(string | number)[]]>;
  published: VersionId;
  reopen: (options?: { exec?: typeof processExec.exec; audit?: AuditLog; fs?: FileSystem }) => Promise<VersionStore>;
}

export async function createRepositoryLayout(
  prefix = 'version-suite-',
  options: { durability?: RepositoryDurability } = {},
): Promise<RepositoryLayout> {
  const root = await createTrackedTempDir(prefix);
  const address = libraryAt(root, 'library', options);
  fsSync.mkdirSync(address.repositoryDir, { recursive: true });
  return {
    ...address,
    root,
    fs: address.fsFactory(address.repositoryDir),
    cleanup: async () => {
      vi.restoreAllMocks();
      await cleanupTempDir(root);
    },
  };
}

export async function openRepository(
  layout: RepositoryLayout,
  options: {
    exec?: typeof processExec.exec;
    audit?: AuditLog;
    fs?: FileSystem;
    openMode?: 'existing' | 'create-if-absent';
  } = {},
): Promise<{ store: VersionStore; audit: AuditLog; events: Array<[string, ...(string | number)[]]> }> {
  const sink = options.audit === undefined ? makeAudit() : { audit: options.audit, events: [] };
  if (options.exec) vi.spyOn(processExec, 'exec').mockImplementation(options.exec);
  const store = await createVersionStore({
    ownerRoot: layout.ownerRoot,
    libraryId: layout.libraryId,
    fsFactory: baseDir => options.fs ??
      (baseDir === layout.repositoryDir ? layout.fs : layout.fsFactory(baseDir)),
    audit: sink.audit,
    openMode: options.openMode ?? 'existing',
  });
  return { store, ...sink };
}

export async function createRepositoryFixture(options: {
  prefix?: string;
  exec?: typeof processExec.exec;
  durability?: RepositoryDurability;
} = {}): Promise<RepositoryFixture> {
  const layout = await createRepositoryLayout(options.prefix, { durability: options.durability });
  const { store, audit, events } = await openRepository(layout, {
    exec: options.exec,
    openMode: 'create-if-absent',
  });
  const published = await store.readPublished();
  return {
    ...layout,
    store,
    audit,
    events,
    published,
    reopen: reopenOptions => openRepository(layout, reopenOptions).then(result => result.store),
  };
}

/** Bytes, listing and mtime: neutral reads must not even take optional Git locks. */
export function treeFact(root: string): string {
  if (!fsSync.existsSync(root)) return '<absent>';
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fsSync.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mtimeMs}`);
      for (const name of fsSync.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else if (stat.isSymbolicLink()) {
      lines.push(`l:${rel}:${stat.mtimeMs}:${fsSync.readlinkSync(abs)}`);
    } else {
      const bytes = fsSync.readFileSync(abs);
      lines.push(`f:${rel}:${stat.mtimeMs}:${createHash('sha256').update(bytes).digest('hex')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
}

export function publishedRef(repositoryDir: string): string {
  return git(repositoryDir, 'rev-parse', 'refs/version/published');
}
