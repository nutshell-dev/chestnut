import { describe, expect, it } from 'vitest';
import type { PublishInput, VersionId } from '../../../../src/foundation/version-store/index.js';
import { readOperationFact } from '../operation-test-helper.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';

const FILE = 'skills/a/SKILL.md';
const input = (operationId: string, candidate: VersionId, expected: VersionId): PublishInput => ({
  operationId, candidate, expected, metadata: `metadata:${operationId}\n原文`,
});

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-suite-root-observation-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('ROOT-OPERATION-OBSERVATION', () => {
  // @verifies VersionStore-OPERATION-OBSERVATION
  it('persists exact whole-root publish input, selected result and verbatim metadata', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'root-observe', root => {
        writeFiles(root, { [FILE]: 'observed root\n' });
      });
      const request = input('root-observe-publish', candidate, base);
      const result = await fixture.store.publish(request);
      expect(result.kind).toBe('published');
      const head = await readOperationFact(fixture, request.operationId);
      expect(head.record).toEqual({
        kind: 'publish', operationId: request.operationId, status: 'completed',
        candidate, expected: base, metadata: request.metadata, result,
      });
      expect(Object.keys(head.record).sort()).toEqual([
        'candidate', 'expected', 'kind', 'metadata', 'operationId', 'result', 'status',
      ]);
      await expect(fixture.store.publish({ ...request, metadata: 'drifted metadata' }))
        .rejects.toMatchObject({ kind: 'invalid_input' });
      expect((await readOperationFact(fixture, request.operationId)).record).toEqual(head.record);
    });
  });

  // @verifies VersionStore-OPERATION-OBSERVATION
  it('persists conflict current and retainedCandidate without turning it into a publication', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const first = await beginEdit(fixture.store, base, 'root-conflict-first', root => writeFiles(root, { [FILE]: 'first\n' }));
      const stale = await beginEdit(fixture.store, base, 'root-conflict-stale', root => writeFiles(root, { [FILE]: 'stale\n' }));
      const winner = await fixture.store.publish(input('root-conflict-first-publish', first.candidate, base));
      expect(winner.kind).toBe('published');
      if (winner.kind !== 'published') throw new Error('winner required');
      const request = input('root-conflict-stale-publish', stale.candidate, base);
      const result = await fixture.store.publish(request);
      expect(result).toEqual({ kind: 'conflict', current: winner.version, retainedCandidate: stale.candidate });
      expect((await readOperationFact(fixture, request.operationId)).record).toEqual({
        kind: 'publish', operationId: request.operationId, status: 'completed',
        candidate: stale.candidate, expected: base, metadata: request.metadata, result,
      });
      expect(await fixture.store.inspectOperation(request.operationId)).toEqual({
        kind: 'publish', operationId: request.operationId, status: 'completed', result, metadata: request.metadata,
      });
      expect((await fixture.store.history()).map(entry => entry.operationId)).toEqual(['root-conflict-first-publish']);
    });
  });
});
