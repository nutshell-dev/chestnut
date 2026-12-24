import { execFileSync } from 'node:child_process';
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
import { deleteRefsBatch, GIT_ENV, gitNoFsync } from './git-trace.js';
import {
  cloneEmptyTemplateRepository,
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

function appendPublishedFollowUpCommit(
  repositoryDir: string,
  parent: VersionId,
  prefix: string,
  textContent: string,
  operationId: string,
): VersionId {
  const newTextBlob = execFileSync(
    'git',
    ['-c', 'core.fsync=none', 'hash-object', '-w', '--stdin'],
    { cwd: repositoryDir, env: GIT_ENV, input: textContent, encoding: 'utf8' },
  ).trim();
  const bytesBlob = gitNoFsync(repositoryDir, 'rev-parse', `${parent}:${prefix}/bytes.bin`);
  const subTree = execFileSync(
    'git',
    ['-c', 'core.fsync=none', 'mktree'],
    {
      cwd: repositoryDir,
      env: GIT_ENV,
      input: `100644 blob ${bytesBlob}\tbytes.bin\n100644 blob ${newTextBlob}\ttext.txt\n`,
      encoding: 'utf8',
    },
  ).trim();
  const rootTree = execFileSync(
    'git',
    ['-c', 'core.fsync=none', 'mktree'],
    {
      cwd: repositoryDir,
      env: GIT_ENV,
      input: `040000 tree ${subTree}\t${prefix}\n`,
      encoding: 'utf8',
    },
  ).trim();
  const commit = gitNoFsync(
    repositoryDir,
    'commit-tree',
    rootTree,
    '-p',
    parent,
    '-m',
    `publish ${prefix}\n\noperation-id: ${operationId}`,
  );
  gitNoFsync(repositoryDir, 'update-ref', 'refs/version/published', commit, parent);
  return commit as VersionId;
}

function forceFormat2(repositoryDir: string): void {
  const descriptorPath = path.join(repositoryDir, '.version-store-repository.json');
  const descriptor = JSON.parse(fsSync.readFileSync(descriptorPath, 'utf8')) as Record<string, unknown>;
  fsSync.writeFileSync(descriptorPath, JSON.stringify({ ...descriptor, state: 'ready', storageFormat: 2 }));
  deleteRefsBatch(repositoryDir, 'refs/version/workspace-records/');
}

/** Build genuine modern facts, then downgrade only the on-disk fixture format. */
export async function createArchiveFixture(format: ArchiveStorageFormat): Promise<ArchiveFixture> {
  const layout = await createRepositoryLayout(`version-archive-f${format}-`);
  await cloneEmptyTemplateRepository(layout.repositoryDir);
  const { store } = await openRepository(layout, { openMode: 'existing' });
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
  const later = appendPublishedFollowUpCommit(
    layout.repositoryDir,
    fixedVersion,
    prefix,
    `archive format ${format} v2\n`,
    `${operationIds.publish}-v2`,
  );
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
    published: later,
    fixedVersion,
    prefix,
    bytes,
    operationIds,
    workspaceId: workspace.id,
    openArchive: (options = {}) => {
      const audit = options.audit ?? layout.createAudit('archive-audit.tsv').audit;
      return openVersionStoreArchive({
        repositoryDir: layout.repositoryDir,
        scratchDir,
        fs: layout.fs,
        ...options,
        audit,
      });
    },
  };
}
