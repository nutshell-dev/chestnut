import { afterEach, describe, expect, it } from 'vitest';
import { type VersionId } from '../../../../src/foundation/version-store/index.js';
import {
  createRepositoryFixture,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { createVersionLineage } from './helpers/workspace-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

describe('VERSION-IDENTITY', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  const fixtures: RepositoryFixture[] = [];

  afterEach(async () => {
    for (const fixture of fixtures.reverse()) await fixture.cleanup();
    fixtures.length = 0;
  });

  async function makeFixture(prefix: string): Promise<RepositoryFixture> {
    const fixture = await createRepositoryFixture({ prefix });
    fixtures.push(fixture);
    return fixture;
  }

  it('keeps opaque values byte-for-byte stable across persistence, reopen and old revisions', async () => {
    const fixture = await makeFixture('version-identity-stable-');
    const lineage = await createVersionLineage(fixture.store);
    const persisted = JSON.parse(JSON.stringify({ version: lineage.v1 })) as { version: VersionId };

    expect(persisted.version).toBe(lineage.v1);
    expect(lineage.v2).not.toBe(lineage.v1);

    const reopened = await fixture.reopen();
    expect(await reopened.readPublished()).toBe(lineage.v2);
    expect(await reopened.pathRevision(persisted.version, 'skills/a')).toBe(lineage.v1);
    expect(await reopened.pathRevision(lineage.v2, 'skills/a')).toBe(lineage.v2);
  });

  it('rejects malformed, unknown and cross-repository identities instead of trusting their syntax', async () => {
    const first = await makeFixture('version-identity-first-');
    const second = await makeFixture('version-identity-second-');
    const lineage = await createVersionLineage(first.store);

    await expect(second.store.pathRevision(lineage.v1, 'skills/a'))
      .rejects.toMatchObject({ kind: 'unknown_version' });
    await expect(second.store.begin({ operationId: 'cross-repository-base', base: lineage.v1 }))
      .rejects.toMatchObject({ kind: 'unknown_version' });
    await expect(first.store.pathRevision('not-a-version' as VersionId, 'skills/a'))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(first.store.pathRevision('1'.repeat(40) as VersionId, 'skills/a'))
      .rejects.toMatchObject({ kind: 'unknown_version' });
  });
});
