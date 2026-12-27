import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { beginEdit, createVersionLineage, publishCandidate, writeFiles } from './helpers/workspace-fixture.js';

describe('PUBLICATION-HISTORY', () => {
  let fixture: RepositoryFixture;
  beforeEach(async () => {
    fixture = await createRepositoryFixture({ prefix: 'publication-history-' });
  });
  afterEach(async () => {
    await fixture?.cleanup();
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('returns newest-first publications only, excluding candidates, conflicts and retries', async () => {
    const prefix = 'skills/a';
    const lineage = await createVersionLineage(fixture.store, 'history', prefix);
    const stale = await beginEdit(fixture.store, lineage.v1, 'history-conflict', root => {
      writeFiles(root, { [`${prefix}/SKILL.md`]: 'conflict candidate\n' });
    });
    await expect(publishCandidate(fixture.store, 'history-conflict', stale.candidate, lineage.v1)).resolves.toEqual({
      kind: 'conflict', current: lineage.v2, retainedCandidate: stale.candidate,
    });
    await expect(publishCandidate(fixture.store, 'history-v2', lineage.candidate2, lineage.v1))
      .resolves.toEqual({ kind: 'published', version: lineage.v2 });
    expect(await fixture.store.readPublished()).toBe(lineage.v2);
    const history = await fixture.store.history();
    expect(history.map(entry => entry.version)).toEqual([lineage.v2, lineage.v1]);
    expect(history.map(entry => entry.operationId)).toEqual(['history-v2-publish', 'history-v1-publish']);
    expect(Date.parse(history[0].committedAt)).toBeGreaterThanOrEqual(Date.parse(history[1].committedAt));
    for (const entry of history) expect(Number.isNaN(Date.parse(entry.committedAt))).toBe(false);
    expect(await fixture.store.history({ limit: 1 })).toEqual([history[0]]);
  });
});
