import * as fsSync from 'node:fs';
import * as path from 'node:path';
import {
  openVersionStoreArchive,
  type ArchiveOptions,
  type VersionId,
  type VersionStore,
  type VersionStoreArchive,
} from '../../../../../src/foundation/version-store/index.js';
import { convertOperationsToLegacyFixture } from '../../operation-test-helper.js';
import { makeAudit } from '../../../../helpers/audit.js';
import { git } from './git-trace.js';
import {
  createRepositoryLayout,
  openRepository,
  type RepositoryLayout,
} from './repository-fixture.js';
import { writeFiles } from './workspace-fixture.js';

export type ArchiveStorageFormat = 1 | 2 | 3;

export interface ArchiveFixture extends RepositoryLayout {
  format: ArchiveStorageFormat;
  store: VersionStore;
  scratchDir: string;
  exportDir: string;
  published: VersionId;
  fixedVersion: VersionId;
  prefix: string;
  bytes: Buffer;
  operationIds: { begin: string; save: string; publish: string };
  workspaceId: string;
  openArchive: (options?: Partial<ArchiveOptions>) => Promise<VersionStoreArchive>;
}

function forceFormat2(repositoryDir: string): void {
  const descriptorPath = path.join(repositoryDir, '.version-store-repository.json');
  const descriptor = JSON.parse(fsSync.readFileSync(descriptorPath, 'utf8')) as Record<string, unknown>;
  fsSync.writeFileSync(descriptorPath, JSON.stringify({ ...descriptor, state: 'ready', storageFormat: 2 }));
  const locators = git(repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/workspace-records/')
    .split('\n').filter(Boolean);
  for (const ref of locators) git(repositoryDir, 'update-ref', '-d', ref);
}

/** Build genuine modern facts, then downgrade only the on-disk fixture format. */
export async function createArchiveFixture(format: ArchiveStorageFormat): Promise<ArchiveFixture> {
  const layout = await createRepositoryLayout(`version-archive-f${format}-`);
  const { store } = await openRepository(layout, { openMode: 'create-if-absent' });
  const base = await store.readPublished();
  const operationIds = {
    begin: `archive-f${format}-begin`,
    save: `archive-f${format}-save`,
    publish: `archive-f${format}-publish`,
  };
  const prefix = 'alpha';
  const bytes = Buffer.from([0, 1, 2, 10, 13, 255, 65]);
  const workspace = await store.begin({ operationId: operationIds.begin, base });
  writeFiles(workspace.path, { [`${prefix}/text.txt`]: `archive format ${format}\n` });
  fsSync.writeFileSync(path.join(workspace.path, prefix, 'bytes.bin'), bytes);
  const candidate = await store.save({
    workspaceId: workspace.id,
    operationId: operationIds.save,
    message: 'archive fixture save',
  });
  const result = await store.publish({
    operationId: operationIds.publish,
    candidate,
    prefix,
    expectedPathRevision: null,
    metadata: 'archive fixture metadata',
  });
  if (result.kind !== 'published') throw new Error('archive fixture publication failed');
  const fixedVersion = result.version;
  const later = await store.begin({ operationId: `${operationIds.begin}-v2`, base: fixedVersion });
  writeFiles(later.path, { [`${prefix}/text.txt`]: `archive format ${format} v2\n` });
  const laterCandidate = await store.save({
    workspaceId: later.id,
    operationId: `${operationIds.save}-v2`,
    message: 'archive fixture later save',
  });
  const laterResult = await store.publish({
    operationId: `${operationIds.publish}-v2`,
    candidate: laterCandidate,
    prefix,
    expectedPathRevision: fixedVersion,
    metadata: 'archive fixture later metadata',
  });
  if (laterResult.kind !== 'published') throw new Error('later archive fixture publication failed');
  if (format === 1) convertOperationsToLegacyFixture(layout.repositoryDir);
  if (format === 2) forceFormat2(layout.repositoryDir);

  const scratchDir = path.join(layout.root, 'scratch');
  fsSync.mkdirSync(scratchDir);
  return {
    ...layout,
    format,
    store,
    scratchDir,
    exportDir: path.join(layout.root, 'export'),
    published: laterResult.version,
    fixedVersion,
    prefix,
    bytes,
    operationIds,
    workspaceId: workspace.id,
    openArchive: (options = {}) => openVersionStoreArchive({
      repositoryDir: layout.repositoryDir,
      scratchDir,
      fs: layout.fs,
      audit: makeAudit().audit,
      ...options,
    }),
  };
}
