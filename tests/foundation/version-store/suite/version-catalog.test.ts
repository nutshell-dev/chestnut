import { describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { type VersionId } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { traceVersionEngine } from './helpers/fault-injection.js';
import { beginEdit, createVersionLineage, expectBytes, publishFiles, writeFiles } from './helpers/workspace-fixture.js';

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-catalog-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('VERSION-CATALOG', () => {
  // @verifies VersionStore-FIXED-READ-AND-EXPORT
  it('keeps fixed-version bytes addressable across ABA content and an advancing catalog', async () => {
    await withRepository(async fixture => {
      const file = 'skills/a/SKILL.md';
      expect(await fixture.store.listPrefixes(fixture.published)).toEqual([]);
      const lineage = await createVersionLineage(fixture.store, 'catalog');
      expect(await fixture.store.readPublished()).toBe(lineage.v2);
      const aba = await publishFiles(fixture.store, 'catalog-aba', { [file]: 'v1\n' }, lineage.v2);
      expect(aba.version).not.toBe(lineage.v1);
      expectBytes(await fixture.store.readFiles(lineage.v1, [file]), { [file]: 'v1\n' });
      expectBytes(await fixture.store.readFiles(lineage.v2, [file]), { [file]: 'v2\n' });
      expectBytes(await fixture.store.readFiles(aba.version, [file]), { [file]: 'v1\n' });
      expect((await fixture.store.history()).map(entry => entry.version)).toEqual([aba.version, lineage.v2, lineage.v1]);
    });
  });

  // @verifies VersionStore-FIXED-READ-AND-EXPORT
  it('lists only sorted top-level directories at the requested version', async () => {
    await withRepository(async fixture => {
      const { candidate } = await beginEdit(fixture.store, fixture.published, 'catalog-prefixes', root => {
        writeFiles(root, {
          'z-last/item.txt': 'z\n',
          'alpha/nested/item.txt': 'a\n',
          'middle/item.txt': 'm\n',
          'root.txt': 'not a prefix\n',
        });
        fsSync.symlinkSync('root.txt', path.join(root, 'linked'));
      });
      expect(await fixture.store.listPrefixes(candidate)).toEqual(['alpha', 'middle', 'z-last']);
      expect(await fixture.store.listPrefixes(fixture.published)).toEqual([]);
      await expect(fixture.store.listPrefixes('not-a-version' as VersionId))
        .rejects.toMatchObject({ kind: 'unknown_version' });
    });
  });

  // @verifies VersionStore-FIXED-READ-AND-EXPORT
  it('does not confuse operation records with content versions or scan history for prefix reads', async () => {
    await withRepository(async fixture => {
      const lineage = await createVersionLineage(fixture.store, 'catalog-read');
      const trace = traceVersionEngine(fixture.engineProvider);
      const store = await fixture.reopen({ engineProvider: trace.engineProvider });
      trace.calls.length = 0;
      await expect(store.listPrefixes(lineage.v1)).resolves.toEqual(['skills']);
      expect(trace.hits('listVersions')).toBe(0);
      await expect(store.listPrefixes('catalog-read-v1-publish')).rejects.toMatchObject({ kind: 'unknown_version' });
      expect(trace.hits('listVersions')).toBe(0);
    });
  });
});
