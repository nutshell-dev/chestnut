import { describe, expect, it } from 'vitest';
import { type VersionId } from '../../../../src/foundation/version-store/index.js';
import {
  createRepositoryFixture,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { createVersionLineage } from './helpers/workspace-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

async function withRepository(
  prefix: string,
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe.concurrent('VERSION-IDENTITY', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('keeps opaque values byte-for-byte stable across persistence, reopen and old revisions', async () => {
    await withRepository('version-identity-stable-', async fixture => {
      const lineage = await createVersionLineage(fixture.store);
      const persisted = JSON.parse(JSON.stringify({ version: lineage.v1 })) as { version: VersionId };

      expect(persisted.version).toBe(lineage.v1);
      expect(lineage.v2).not.toBe(lineage.v1);

      const reopened = await fixture.reopen();
      expect(await reopened.readPublished()).toBe(lineage.v2);
      expect(await reopened.pathRevision(persisted.version, 'skills/a')).toBe(lineage.v1);
      expect(await reopened.pathRevision(lineage.v2, 'skills/a')).toBe(lineage.v2);
    });
  });

  it('rejects malformed, unknown and cross-repository identities instead of trusting their syntax', async () => {
    const fixtures: RepositoryFixture[] = [];
    try {
      const first = await createRepositoryFixture({ prefix: 'version-identity-first-' });
      fixtures.push(first);
      const second = await createRepositoryFixture({ prefix: 'version-identity-second-' });
      fixtures.push(second);
      const lineage = await createVersionLineage(first.store);

      await expect(second.store.pathRevision(lineage.v1, 'skills/a'))
        .rejects.toMatchObject({ kind: 'unknown_version' });
      await expect(second.store.begin({ operationId: 'cross-repository-base', base: lineage.v1 }))
        .rejects.toMatchObject({ kind: 'unknown_version' });
      await expect(first.store.pathRevision('not-a-version' as VersionId, 'skills/a'))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      await expect(first.store.pathRevision('1'.repeat(40) as VersionId, 'skills/a'))
        .rejects.toMatchObject({ kind: 'unknown_version' });
    } finally {
      for (const fixture of fixtures.reverse()) await fixture.cleanup();
    }
  });
});
