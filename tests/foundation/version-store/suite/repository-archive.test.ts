import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VersionStoreArchive } from '../../../../src/foundation/version-store/index.js';
import {
  createArchiveFixture,
  type ArchiveFixture,
  type ArchiveStorageFormat,
} from './helpers/archive-fixture.js';
import { createNoFsyncFileSystem } from '../../../utils/no-fsync-fs.js';
import { openRepository, treeFact } from './helpers/repository-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

const DESCRIPTOR = '.version-store-repository.json';

async function withFixture(
  format: ArchiveStorageFormat,
  run: (fixture: ArchiveFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createArchiveFixture(format);
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

async function readArchiveFacts(archive: VersionStoreArchive, fixture: ArchiveFixture) {
  return {
    published: await archive.readPublished(),
    revision: await archive.pathRevision(fixture.fixedVersion, fixture.prefix),
    prefixes: await archive.listPrefixes(fixture.fixedVersion),
    history: await archive.history(fixture.prefix),
    begin: await archive.inspectOperation(fixture.operationIds.begin),
    save: await archive.inspectOperation(fixture.operationIds.save),
    publish: await archive.inspectOperation(fixture.operationIds.publish),
    unknown: await archive.inspectOperation('archive-proven-unknown'),
  };
}

async function expectReadExportUpgrade(fixture: ArchiveFixture): Promise<void> {
  const before = treeFact(fixture.repositoryDir);
  const archive = await fixture.openArchive();
  expect(treeFact(fixture.repositoryDir)).toBe(before);
  const facts = await readArchiveFacts(archive, fixture);
  expect(treeFact(fixture.repositoryDir)).toBe(before);
  await archive.exportVersion(fixture.fixedVersion, fixture.prefix, fixture.exportDir);

  expect(treeFact(fixture.repositoryDir)).toBe(before);
  expect(fsSync.readFileSync(path.join(fixture.exportDir, 'bytes.bin'))).toEqual(fixture.bytes);
  expect(fsSync.readFileSync(path.join(fixture.exportDir, 'text.txt'), 'utf8'))
    .toBe(`archive format ${fixture.format}\n`);

  // Only after the zero-write evidence is captured may the ordinary factory upgrade the same repository.
  const ordinary = (await openRepository(fixture)).store;
  expect(await readArchiveFacts(ordinary, fixture)).toEqual(facts);
}

describe('VERSION-STORE-ARCHIVE', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  describe('format-1 preserved paths', () => {
    let fixture: ArchiveFixture;
    let originalRepositoryDir: string;
    let renamedRepositoryDir: string;

    beforeAll(async () => {
      fixture = await createArchiveFixture(1);
      originalRepositoryDir = fsSync.realpathSync(fixture.repositoryDir);
      renamedRepositoryDir = path.join(fixture.root, 'renamed-repository');
      fsSync.cpSync(fixture.repositoryDir, renamedRepositoryDir, { recursive: true });
    });

    afterAll(async () => {
      await fixture.cleanup();
    });

    it('maps an already decoded format-1 workspace exactly once after a preserved rename', async () => {
      const before = treeFact(renamedRepositoryDir);
      const archive = await fixture.openArchive({
        repositoryDir: renamedRepositoryDir,
        fs: createNoFsyncFileSystem(renamedRepositoryDir),
        originalRepositoryDir,
      });

      await expect(archive.inspectOperation(fixture.operationIds.begin)).resolves.toMatchObject({
        kind: 'workspace', operationId: fixture.operationIds.begin, workspaceId: fixture.workspaceId,
      });
      expect(treeFact(renamedRepositoryDir)).toBe(before);
    });

    it('format 1 reads and exports without changing source bytes, listing or mtime', async () => {
      await expectReadExportUpgrade(fixture);
    });
  });

  it('rejects a cross-kind legacy operation collision without selecting either fact', async () => {
    await withFixture(1, async fixture => {
      const saveDir = path.join(
        fixture.repositoryDir, '.git', 'version-store', 'saves', fixture.workspaceId,
      );
      const oldName = fsSync.readdirSync(saveDir)[0];
      if (oldName === undefined) throw new Error('legacy save fixture required');
      const oldPath = path.join(saveDir, oldName);
      const save = JSON.parse(fsSync.readFileSync(oldPath, 'utf8')) as Record<string, unknown>;
      save.operationId = fixture.operationIds.begin;
      const collisionName = `${createHash('sha256')
        .update(`save:${fixture.workspaceId}:${fixture.operationIds.begin}`)
        .digest('hex')}.json`;
      fsSync.rmSync(oldPath);
      fsSync.writeFileSync(path.join(saveDir, collisionName), JSON.stringify(save));
      const before = treeFact(fixture.repositoryDir);

      await expect(fixture.openArchive()).rejects.toMatchObject({ kind: 'repository_incompatible' });
      expect(treeFact(fixture.repositoryDir)).toBe(before);
    });
  });

  describe('format-2 shared fixture', () => {
    let fixture: ArchiveFixture;

    beforeAll(async () => {
      fixture = await createArchiveFixture(2);
    });

    afterAll(async () => {
      await fixture.cleanup();
    });

    it('rejects an inexact originalRepositoryDir alias instead of applying a prefix mapping', async () => {
      const wrongAlias = fixture.repositoryDir.slice(0, -1);
      const before = treeFact(fixture.repositoryDir);
      const archive = await fixture.openArchive({ originalRepositoryDir: wrongAlias });

      await expect(archive.inspectOperation(fixture.operationIds.begin)).rejects.toMatchObject({
        kind: 'record_corrupt',
      });
      expect(treeFact(fixture.repositoryDir)).toBe(before);
    });

    it('format 2 reads and exports without changing source bytes, listing or mtime', async () => {
      await expectReadExportUpgrade(fixture);
    });
  });

  describe('read-only format-3 rejection guards', () => {
    let fixture: ArchiveFixture;

    beforeAll(async () => {
      fixture = await createArchiveFixture(3);
    });

    afterAll(async () => {
      await fixture.cleanup();
    });

    it('format 3 reads and exports without changing source bytes, listing or mtime', async () => {
      await expectReadExportUpgrade(fixture);
    });

    it('rejects unknown, corrupt and incomplete descriptors without repairing them', async () => {
      const file = path.join(fixture.repositoryDir, DESCRIPTOR);
      const original = fsSync.readFileSync(file, 'utf8');
      try {
        const descriptor = JSON.parse(original) as Record<string, unknown>;
        for (const bytes of [
          JSON.stringify({ ...descriptor, storageFormat: 99 }),
          '{broken',
          JSON.stringify({ ...descriptor, state: 'initializing' }),
        ]) {
          fsSync.writeFileSync(file, bytes);
          const before = treeFact(fixture.repositoryDir);
          await expect(fixture.openArchive()).rejects.toMatchObject({ kind: 'repository_incompatible' });
          expect(treeFact(fixture.repositoryDir)).toBe(before);
        }
      } finally {
        fsSync.writeFileSync(file, original);
      }
    });

    it('rejects export destinations that resolve into the source through a symlink', async () => {
      const link = path.join(fixture.root, 'export-link');
      fsSync.symlinkSync(fixture.repositoryDir, link, 'dir');
      const archive = await fixture.openArchive();
      for (const destination of [link, path.join(link, 'new-child')]) {
        const before = treeFact(fixture.repositoryDir);
        await expect(archive.exportVersion(fixture.fixedVersion, fixture.prefix, destination))
          .rejects.toMatchObject({ kind: 'invalid_argument' });
        expect(treeFact(fixture.repositoryDir)).toBe(before);
      }
    });

    it('rejects a missing scratchDir and every scratchDir inside the source repository', async () => {
      const insideScratch = path.join(fixture.repositoryDir, 'scratch-inside');
      fsSync.mkdirSync(insideScratch);
      try {
        for (const scratchDir of [
          path.join(fixture.root, 'missing-scratch'),
          insideScratch,
        ]) {
          const before = treeFact(fixture.repositoryDir);
          await expect(fixture.openArchive({ scratchDir })).rejects.toMatchObject({ kind: 'invalid_argument' });
          expect(treeFact(fixture.repositoryDir)).toBe(before);
        }
      } finally {
        fsSync.rmSync(insideScratch, { recursive: true, force: true });
      }
    });

    it('exposes no write method in the runtime facade', async () => {
      const archive = await fixture.openArchive();
      for (const method of ['begin', 'save', 'publish', 'publishRoot']) {
        expect(archive).not.toHaveProperty(method);
      }
    });
  });
});
