import { createHash, randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import type { AuditLog } from '../../../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../../../src/foundation/fs/node-fs.js';
import * as processExec from '../../../../../src/foundation/process-exec/index.js';
import { createGitVersionStore } from '../../../../../src/foundation/version-store/version-store.js';
import {
  createVersionStore,
  type VersionId,
  type VersionStore,
} from '../../../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../../utils/temp.js';
import { createNoFsyncFileSystem } from '../../../../utils/no-fsync-fs.js';
import { wrapNoFsyncGitExec } from '../../../../utils/no-fsync-git-exec.js';
import { getHostTmpDir, getRunRoot } from '../../../../utils/run-root.js';
import { git } from './git-trace.js';

export type RepositoryDurability = 'real' | 'no-fsync';

export interface LibraryAddress {
  ownerRoot: string;
  libraryId: string;
  durability: RepositoryDurability;
  fsFactory(baseDir: string): FileSystem;
  repositoryDir: string;
  workspaceParent: string;
}

export function libraryAt(
  ownerRoot: string,
  libraryId = 'library',
  options: { durability?: RepositoryDurability } = {},
): LibraryAddress {
  const durability: RepositoryDurability = options.durability ?? 'no-fsync';
  const libraryDir = path.join(ownerRoot, 'version-store', libraryId);
  const repositoryDir = path.join(libraryDir, 'repository');
  return {
    ownerRoot,
    libraryId,
    durability,
    repositoryDir,
    workspaceParent: path.join(libraryDir, 'workspaces'),
    fsFactory: durability === 'real'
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
  if (layout.durability === 'real') {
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
  const store = await createGitVersionStore({
    repositoryDir: layout.repositoryDir,
    workspaceParent: layout.workspaceParent,
    fs: options.fs ?? layout.fs,
    audit: sink.audit,
    openMode: options.openMode ?? 'existing',
  }, wrapNoFsyncGitExec(options.exec ?? processExec.exec));
  return { store, ...sink };
}

let emptyTemplatePromise: Promise<string> | undefined;

async function getEmptyTemplateRepositoryDir(): Promise<string> {
  if (emptyTemplatePromise === undefined) {
    emptyTemplatePromise = (async () => {
      const parent = getRunRoot() ?? getHostTmpDir();
      const templateRoot = fsSync.mkdtempSync(path.join(parent, 'vs-empty-template-'));
      process.once('exit', () => {
        try { fsSync.rmSync(templateRoot, { recursive: true, force: true }); } catch { /* best-effort exit cleanup */ }
      });
      const address = libraryAt(templateRoot, 'library', { durability: 'no-fsync' });
      fsSync.mkdirSync(address.repositoryDir, { recursive: true });
      const templateLayout: RepositoryLayout = {
        ...address,
        root: templateRoot,
        fs: address.fsFactory(address.repositoryDir),
        cleanup: async () => {},
      };
      await openRepository(templateLayout, { openMode: 'create-if-absent' });
      return address.repositoryDir;
    })().catch(error => {
      emptyTemplatePromise = undefined;
      throw error;
    });
  }
  return emptyTemplatePromise;
}

export async function cloneEmptyTemplateRepository(repositoryDir: string): Promise<void> {
  const templateRepoDir = await getEmptyTemplateRepositoryDir();
  fsSync.mkdirSync(repositoryDir, { recursive: true });
  fsSync.cpSync(templateRepoDir, repositoryDir, { recursive: true, force: true });
  const descriptorPath = path.join(repositoryDir, '.version-store-repository.json');
  const descriptor = JSON.parse(fsSync.readFileSync(descriptorPath, 'utf8')) as Record<string, unknown>;
  descriptor.repositoryId = randomUUID();
  fsSync.writeFileSync(descriptorPath, JSON.stringify(descriptor, null, 2));
}

export async function createRepositoryFixture(options: {
  prefix?: string;
  exec?: typeof processExec.exec;
  durability?: RepositoryDurability;
} = {}): Promise<RepositoryFixture> {
  const layout = await createRepositoryLayout(options.prefix, { durability: options.durability });
  let opened: Awaited<ReturnType<typeof openRepository>>;
  if (layout.durability !== 'real' && options.exec === undefined) {
    await cloneEmptyTemplateRepository(layout.repositoryDir);
    opened = await openRepository(layout, { openMode: 'existing' });
  } else {
    opened = await openRepository(layout, {
      exec: options.exec,
      openMode: 'create-if-absent',
    });
  }
  const published = await opened.store.readPublished();
  return {
    ...layout,
    ...opened,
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
