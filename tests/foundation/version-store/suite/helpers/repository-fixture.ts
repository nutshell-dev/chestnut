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
import { git } from './git-trace.js';

export interface RepositoryLayout {
  root: string;
  repositoryDir: string;
  workspaceParent: string;
  fs: NodeFileSystem;
  cleanup: () => Promise<void>;
}

export interface RepositoryFixture extends RepositoryLayout {
  store: VersionStore;
  audit: AuditLog;
  events: Array<[string, ...(string | number)[]]>;
  published: VersionId;
  reopen: (options?: { exec?: typeof processExec.exec; audit?: AuditLog; fs?: FileSystem }) => Promise<VersionStore>;
}

export async function createRepositoryLayout(prefix = 'version-suite-'): Promise<RepositoryLayout> {
  const root = await createTrackedTempDir(prefix);
  const repositoryDir = path.join(root, 'repo');
  const workspaceParent = path.join(root, 'workspaces');
  fsSync.mkdirSync(repositoryDir, { recursive: true });
  return {
    root,
    repositoryDir,
    workspaceParent,
    fs: new NodeFileSystem({ baseDir: repositoryDir }),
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
    repositoryDir: layout.repositoryDir,
    workspaceParent: layout.workspaceParent,
    fs: options.fs ?? layout.fs,
    audit: sink.audit,
    openMode: options.openMode ?? 'existing',
  });
  return { store, ...sink };
}

export async function createRepositoryFixture(options: {
  prefix?: string;
  exec?: typeof processExec.exec;
} = {}): Promise<RepositoryFixture> {
  const layout = await createRepositoryLayout(options.prefix);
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
