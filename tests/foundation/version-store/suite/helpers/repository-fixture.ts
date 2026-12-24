import { createHash, randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import {
  createAuditReader,
  createAuditWriter,
  type AuditLog,
  type ConfirmedAuditLog,
} from '../../../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../../../src/foundation/fs/node-fs.js';
import * as processExec from '../../../../../src/foundation/process-exec/index.js';
import { createGitVersionStore } from '../../../../../src/foundation/version-store/version-store.js';
import {
  createVersionStore,
  type VersionId,
  type VersionStore,
} from '../../../../../src/foundation/version-store/index.js';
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

export interface RealAuditHarness {
  audit: ConfirmedAuditLog;
  auditPath: string;
  readEvents: () => Promise<Array<[string, ...string[]]>>;
  dispose: () => void;
}

const readEventsByAudit = new WeakMap<AuditLog, RealAuditHarness['readEvents']>();

export function createRealAudit(
  root: string,
  durability: RepositoryDurability = 'no-fsync',
  fileName = 'audit.tsv',
): RealAuditHarness {
  const auditDir = path.join(root, 'audit');
  const auditFs = durability === 'real'
    ? new NodeFileSystem({ baseDir: auditDir })
    : createNoFsyncFileSystem(auditDir);
  const audit = createAuditWriter(auditFs, fileName);
  const reader = createAuditReader(auditFs, fileName);
  const harness: RealAuditHarness = {
    audit,
    auditPath: path.join(auditDir, fileName),
    readEvents: async () => {
      const out: Array<[string, ...string[]]> = [];
      for await (const rec of reader.read()) {
        out.push([rec.type, ...rec.cols]);
      }
      return out;
    },
    dispose: () => {
      reader.close();
      audit.dispose();
    },
  };
  readEventsByAudit.set(audit, harness.readEvents);
  return harness;
}

export interface RepositoryLayout extends LibraryAddress {
  root: string;
  fs: FileSystem;
  createAudit: (fileName?: string) => RealAuditHarness;
  cleanup: () => Promise<void>;
}

export interface OpenedRepository {
  store: VersionStore;
  audit: AuditLog;
  readEvents: () => Promise<Array<[string, ...string[]]>>;
}

export interface RepositoryFixture extends RepositoryLayout, OpenedRepository {
  published: VersionId;
  reopen: (options?: { exec?: typeof processExec.exec; audit?: AuditLog; fs?: FileSystem }) => Promise<VersionStore>;
}

let nextOpenAuditSeq = 0;

export async function createRepositoryLayout(
  prefix = 'version-suite-',
  options: { durability?: RepositoryDurability } = {},
): Promise<RepositoryLayout> {
  const root = await createTrackedTempDir(prefix);
  const address = libraryAt(root, 'library', options);
  fsSync.mkdirSync(address.repositoryDir, { recursive: true });
  const disposers = new Set<() => void>();
  return {
    ...address,
    root,
    fs: address.fsFactory(address.repositoryDir),
    createAudit: (fileName = 'audit.tsv') => {
      const harness = createRealAudit(root, address.durability, fileName);
      disposers.add(harness.dispose);
      return harness;
    },
    cleanup: async () => {
      for (const dispose of disposers) dispose();
      disposers.clear();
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
): Promise<OpenedRepository> {
  const harness = options.audit === undefined
    ? layout.createAudit(`open-audit-${++nextOpenAuditSeq}.tsv`)
    : undefined;
  const sink = harness !== undefined
    ? { audit: harness.audit as AuditLog, readEvents: harness.readEvents }
    : {
      audit: options.audit!,
      readEvents: readEventsByAudit.get(options.audit!) ?? (async () => []),
    };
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
        createAudit: fileName => createRealAudit(templateRoot, 'no-fsync', fileName),
        cleanup: async () => {},
      };
      const openedTemplate = await openRepository(templateLayout, { openMode: 'create-if-absent' });
      openedTemplate.audit.dispose?.();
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

const seededTemplatePromises = new Map<string, Promise<string>>();

async function getSeededTemplateRepositoryDir(
  templateKey: string,
  seed: (fixture: RepositoryFixture) => Promise<void>,
): Promise<string> {
  let promise = seededTemplatePromises.get(templateKey);
  if (promise === undefined) {
    promise = (async () => {
      const parent = getRunRoot() ?? getHostTmpDir();
      const templateRoot = fsSync.mkdtempSync(path.join(parent, `vs-template-${templateKey}-`));
      process.once('exit', () => {
        try { fsSync.rmSync(templateRoot, { recursive: true, force: true }); } catch { /* best-effort exit cleanup */ }
      });
      const address = libraryAt(templateRoot, 'library', { durability: 'no-fsync' });
      fsSync.mkdirSync(address.repositoryDir, { recursive: true });
      await cloneEmptyTemplateRepository(address.repositoryDir);
      const disposers: Array<() => void> = [];
      const templateLayout: RepositoryLayout = {
        ...address,
        root: templateRoot,
        fs: address.fsFactory(address.repositoryDir),
        createAudit: (fileName = 'audit.tsv') => {
          const harness = createRealAudit(templateRoot, 'no-fsync', fileName);
          disposers.push(harness.dispose);
          return harness;
        },
        cleanup: async () => {
          for (const dispose of disposers.splice(0)) dispose();
        },
      };
      const opened = await openRepository(templateLayout, { openMode: 'existing' });
      const published = await opened.store.readPublished();
      const templateFixture: RepositoryFixture = {
        ...templateLayout,
        ...opened,
        published,
        reopen: reopenOptions => openRepository(templateLayout, reopenOptions).then(r => r.store),
      };
      try {
        await seed(templateFixture);
      } finally {
        await templateLayout.cleanup();
      }
      return address.repositoryDir;
    })().catch(error => {
      seededTemplatePromises.delete(templateKey);
      throw error;
    });
    seededTemplatePromises.set(templateKey, promise);
  }
  return promise;
}

export async function createSeededRepositoryFixture(
  templateKey: string,
  seed: (fixture: RepositoryFixture) => Promise<void>,
  options: { prefix?: string; exec?: typeof processExec.exec } = {},
): Promise<RepositoryFixture> {
  const layout = await createRepositoryLayout(options.prefix, { durability: 'no-fsync' });
  const templateRepoDir = await getSeededTemplateRepositoryDir(templateKey, seed);
  fsSync.mkdirSync(layout.repositoryDir, { recursive: true });
  fsSync.cpSync(templateRepoDir, layout.repositoryDir, { recursive: true, force: true });
  const descriptorPath = path.join(layout.repositoryDir, '.version-store-repository.json');
  const descriptor = JSON.parse(fsSync.readFileSync(descriptorPath, 'utf8')) as Record<string, unknown>;
  descriptor.repositoryId = randomUUID();
  fsSync.writeFileSync(descriptorPath, JSON.stringify(descriptor, null, 2));
  const opened = await openRepository(layout, { exec: options.exec, openMode: 'existing' });
  const published = await opened.store.readPublished();
  return {
    ...layout,
    ...opened,
    published,
    reopen: reopenOptions => openRepository(layout, reopenOptions).then(r => r.store),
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
