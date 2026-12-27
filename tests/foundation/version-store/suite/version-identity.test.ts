import { describe, expect, it } from 'vitest';
import { type VersionId } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { createVersionLineage, expectBytes } from './helpers/workspace-fixture.js';

async function withRepository(prefix: string, run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('VERSION-IDENTITY', () => {
  // @verifies VersionStore-PUBLIC-SURFACE
  it('keeps opaque values stable across persistence, reopen and old fixed versions', async () => {
    await withRepository('version-identity-stable-', async fixture => {
      const lineage = await createVersionLineage(fixture.store);
      const persisted = JSON.parse(JSON.stringify({ version: lineage.v1 })) as { version: VersionId };
      expect(persisted.version).toBe(lineage.v1);
      expect(lineage.v2).not.toBe(lineage.v1);
      const reopened = await fixture.reopen();
      expect(await reopened.readPublished()).toBe(lineage.v2);
      expectBytes(await reopened.readFiles(persisted.version, ['skills/a/SKILL.md']), {
        'skills/a/SKILL.md': 'v1\n',
      });
      expectBytes(await reopened.readFiles(lineage.v2, ['skills/a/SKILL.md']), {
        'skills/a/SKILL.md': 'v2\n',
      });
    });
  });

  // @verifies VersionStore-PUBLIC-SURFACE
  it('rejects malformed, unknown and cross-repository identities instead of trusting their syntax', async () => {
    const fixtures: RepositoryFixture[] = [];
    try {
      const first = await createRepositoryFixture({ prefix: 'version-identity-first-' });
      fixtures.push(first);
      const second = await createRepositoryFixture({ prefix: 'version-identity-second-' });
      fixtures.push(second);
      const lineage = await createVersionLineage(first.store);
      await expect(second.store.readFiles(lineage.v1, ['skills/a/SKILL.md']))
        .rejects.toMatchObject({ kind: 'unknown_version' });
      await expect(second.store.begin({ operationId: 'cross-repository-base', base: lineage.v1 }))
        .rejects.toMatchObject({ kind: 'unknown_version' });
      await expect(first.store.readFiles('not-a-version' as VersionId, ['skills/a/SKILL.md']))
        .rejects.toMatchObject({ kind: 'unknown_version' });
      await expect(first.store.readFiles('1'.repeat(64) as VersionId, ['skills/a/SKILL.md']))
        .rejects.toMatchObject({ kind: 'unknown_version' });
    } finally {
      for (const fixture of fixtures.reverse()) await fixture.cleanup();
    }
  });
});
