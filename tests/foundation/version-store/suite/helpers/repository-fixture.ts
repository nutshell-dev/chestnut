import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import {
  createAuditReader,
  createAuditWriter,
  type AuditLog,
  type ConfirmedAuditLog,
} from '../../../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../../../src/foundation/fs/node-fs.js';
import {
  createVersionStore,
  type VersionEngineProvider,
  type VersionId,
  type VersionStore,
} from '../../../../../src/foundation/version-store/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../../utils/temp.js';
import { createMemoryVersionEngineWorld } from '../../../../utils/memory-version-engine.js';
import { createNoFsyncFileSystem } from '../../../../utils/no-fsync-fs.js';

export type RepositoryDurability = 'real' | 'no-fsync';

export interface LibraryAddress {
  ownerRoot: string;
  libraryId: string;
  durability: RepositoryDurability;
  fsFactory(baseDir: string): FileSystem;
  /** Library root; the historical field name is retained for fixture compatibility. */
  repositoryDir: string;
  storeDir: string;
  workspaceParent: string;
  engineProvider: VersionEngineProvider;
}

export function libraryAt(
  ownerRoot: string,
  libraryId = 'library',
  options: { durability?: RepositoryDurability } = {},
): LibraryAddress {
  const durability: RepositoryDurability = options.durability ?? 'no-fsync';
  const repositoryDir = path.join(ownerRoot, 'version-store', libraryId);
  return {
    ownerRoot,
    libraryId,
    durability,
    repositoryDir,
    storeDir: path.join(repositoryDir, 'store'),
    workspaceParent: path.join(repositoryDir, 'workspaces'),
    fsFactory: durability === 'real'
      ? baseDir => new NodeFileSystem({ baseDir })
      : createNoFsyncFileSystem,
    engineProvider: createMemoryVersionEngineWorld(),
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
      for await (const rec of reader.read()) out.push([rec.type, ...rec.cols]);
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
  reopen: (options?: {
    audit?: AuditLog;
    fs?: FileSystem;
    engineProvider?: VersionEngineProvider;
  }) => Promise<VersionStore>;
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
      await cleanupTempDir(root);
    },
  };
}

export async function openRepository(
  layout: RepositoryLayout,
  options: {
    audit?: AuditLog;
    fs?: FileSystem;
    engineProvider?: VersionEngineProvider;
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
  const store = await createVersionStore({
    ownerRoot: layout.ownerRoot,
    libraryId: layout.libraryId,
    fsFactory: baseDir => options.fs ?? layout.fsFactory(baseDir),
    audit: sink.audit,
    openMode: options.openMode ?? 'existing',
    engineProvider: options.engineProvider ?? layout.engineProvider,
  });
  return { store, ...sink };
}

export async function createRepositoryFixture(options: {
  prefix?: string;
  durability?: RepositoryDurability;
} = {}): Promise<RepositoryFixture> {
  const layout = await createRepositoryLayout(options.prefix, { durability: options.durability });
  const opened = await openRepository(layout, { openMode: 'create-if-absent' });
  const published = await opened.store.readPublished();
  return {
    ...layout,
    ...opened,
    published,
    reopen: reopenOptions => openRepository(layout, reopenOptions).then(result => result.store),
  };
}

export async function createSeededRepositoryFixture(
  _templateKey: string,
  seed: (fixture: RepositoryFixture) => Promise<void>,
  options: { prefix?: string } = {},
): Promise<RepositoryFixture> {
  const fixture = await createRepositoryFixture({ prefix: options.prefix });
  try {
    await seed(fixture);
    fixture.published = await fixture.store.readPublished();
    return fixture;
  } catch (error) {
    await fixture.cleanup();
    throw error;
  }
}

/** Bytes, listing and mtime: neutral reads must not mutate physical workspaces. */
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
