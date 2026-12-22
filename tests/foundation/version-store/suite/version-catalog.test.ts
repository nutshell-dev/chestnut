import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { type VersionId } from '../../../../src/foundation/version-store/index.js';
import {
  createRepositoryFixture,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import {
  beginEdit,
  createVersionLineage,
  publishFiles,
  writeFiles,
} from './helpers/workspace-fixture.js';
import { git, gitNoFsync, traceGit } from './helpers/git-trace.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

async function withRepository(
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-catalog-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe.concurrent('VERSION-CATALOG', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('separates fixed path revisions from the advancing published catalog, including ABA bytes', async () => {
    await withRepository(async fixture => {
      const prefix = 'skills/a';
      expect(await fixture.store.pathRevision(fixture.published, prefix)).toBeNull();
      expect(await fixture.store.listPrefixes(fixture.published)).toEqual([]);

      const lineage = await createVersionLineage(fixture.store, 'catalog', prefix);
      expect(await fixture.store.readPublished()).toBe(lineage.v2);
      expect(await fixture.store.pathRevision(lineage.v1, prefix)).toBe(lineage.v1);
      expect(await fixture.store.pathRevision(lineage.v2, prefix)).toBe(lineage.v2);
      expect(await fixture.store.pathRevision(lineage.v2, 'skills/never')).toBeNull();

      const aba = await publishFiles(
        fixture.store,
        'catalog-aba',
        prefix,
        { [`${prefix}/SKILL.md`]: 'v1\n' },
        lineage.revision2,
      );
      expect(aba.version).not.toBe(lineage.v1);
      expect(await fixture.store.pathRevision(aba.version, prefix)).toBe(aba.version);
      expect(await fixture.store.pathRevision(lineage.v1, prefix)).toBe(lineage.v1);
    });
  });

  it('lists only sorted top-level trees at the requested version, excluding files and gitlinks', async () => {
    await withRepository(async fixture => {
      const { candidate } = await beginEdit(fixture.store, fixture.published, 'catalog-prefixes', root => {
        writeFiles(root, {
          'z-last/item.txt': 'z\n',
          'alpha/nested/item.txt': 'a\n',
          'middle/item.txt': 'm\n',
          'root.txt': 'not a prefix\n',
        });
        const linked = path.join(root, 'linked');
        gitNoFsync(root, 'init', '-q', 'linked');
        gitNoFsync(linked, 'config', 'user.name', 'catalog fixture');
        gitNoFsync(linked, 'config', 'user.email', 'catalog@example.invalid');
        gitNoFsync(linked, 'commit', '--allow-empty', '-qm', 'top-level gitlink');
      });

      const topLevel = git(fixture.repositoryDir, 'ls-tree', candidate);
      expect(topLevel).toContain('160000 commit');
      expect(topLevel).toContain('\tlinked');
      expect(topLevel).toContain('\troot.txt');
      expect(await fixture.store.listPrefixes(candidate)).toEqual(['alpha', 'middle', 'z-last']);
      expect(await fixture.store.listPrefixes(candidate)).toEqual(['alpha', 'middle', 'z-last']);
      expect(await fixture.store.listPrefixes(fixture.published)).toEqual([]);

    });
  });

  it('uses one containment probe per version and excludes operation journal commits', async () => {
    await withRepository(async fixture => {
      const prefix = 'skills/a';
      const lineage = await createVersionLineage(fixture.store, 'catalog-containment', prefix);
      expect(git(
        fixture.repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/workspaces/',
      ).split('\n').filter(Boolean).length).toBeGreaterThan(1);
      expect(git(
        fixture.repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/candidates/',
      ).split('\n').filter(Boolean).length).toBeGreaterThan(1);
      const operationRef = git(
        fixture.repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/operations/',
      ).split('\n').find(Boolean);
      if (operationRef === undefined) throw new Error('operation journal ref required');
      const operationCommit = git(fixture.repositoryDir, 'rev-parse', operationRef) as VersionId;

      const trace = traceGit();
      const store = await fixture.reopen({ exec: trace.execute });
      const containsHits = () => trace.hits(args =>
        args.includes('for-each-ref') && args.includes('--contains'));
      const mergeBaseHits = () => trace.hits(args => args.includes('merge-base'));

      trace.calls.length = 0;
      await expect(store.listPrefixes(lineage.v1)).resolves.toEqual(['skills']);
      expect(containsHits()).toBe(1);
      expect(mergeBaseHits()).toBe(0);

      trace.calls.length = 0;
      await expect(store.pathRevision(lineage.v1, prefix)).resolves.toBe(lineage.v1);
      expect(containsHits()).toBe(1);
      expect(mergeBaseHits()).toBe(0);

      trace.calls.length = 0;
      await expect(store.listPrefixes(operationCommit)).rejects.toMatchObject({ kind: 'unknown_version' });
      expect(containsHits()).toBe(1);
      expect(mergeBaseHits()).toBe(0);
      expect(trace.calls.some(call => call.args.includes('cat-file') && call.args.includes('-t') &&
        call.args.at(-1) === operationCommit)).toBe(true);
    });
  });
});
