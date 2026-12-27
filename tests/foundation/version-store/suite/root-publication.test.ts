import { describe, expect, it } from 'vitest';
import type { PublishInput, VersionId } from '../../../../src/foundation/version-store/index.js';
import { VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import { readCandidate } from '../../../../src/foundation/version-store/operation-journal.js';
import { readOperationFact, makeOperationEngine } from '../operation-test-helper.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { createBarrier } from './helpers/barrier.js';
import { injectEngineFault, traceVersionEngine } from './helpers/fault-injection.js';
import { beginEdit, expectBytes, publishFiles, writeFiles } from './helpers/workspace-fixture.js';

const FILE = 'skills/a/SKILL.md';

function input(operationId: string, candidate: VersionId, expected: VersionId): PublishInput {
  return { operationId, candidate, expected, metadata: `metadata:${operationId}` };
}

async function withRepository(prefix: string, run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('ROOT-PUBLICATION: strict whole-root linear CAS', () => {
  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('publishes the candidate tree with expected as parent and exact operation identity', async () => {
    await withRepository('root-publication-success-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-success', root => {
        writeFiles(root, { [FILE]: 'root v1\n' });
      });
      const request = input('root-success-publish', candidate, base);
      const result = await f.store.publish(request);
      expect(result.kind).toBe('published');
      if (result.kind !== 'published') throw new Error('published result required');
      const engine = await makeOperationEngine(f);
      const version = await engine.getVersion(result.version);
      const retained = await readCandidate(engine, candidate);
      expect(version).toMatchObject({ parent: base, summary: request.operationId });
      expect(retained?.tree).toBe(version?.tree);
      expectBytes(await f.store.readFiles(result.version, [FILE]), { [FILE]: 'root v1\n' });
      expect(await f.store.history()).toEqual([
        { version: result.version, operationId: request.operationId, committedAt: expect.any(String) },
      ]);
      expect((await f.readEvents()).some(([type, ...cols]) =>
        type === 'snapshot_version_published' && cols.includes(`operationId=${request.operationId}`))).toBe(true);
    });
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('returns the other generation after a CAS race and retains conflict bytes', async () => {
    await withRepository('root-publication-race-', async f => {
      const base = f.published;
      const winner = await beginEdit(f.store, base, 'root-winner', root => writeFiles(root, { [FILE]: 'winner\n' }));
      const loser = await beginEdit(f.store, base, 'root-loser', root => writeFiles(root, { [FILE]: 'loser\n' }));
      const barrier = createBarrier();
      const injected = injectEngineFault(f.engineProvider, 'appendVersion', () => true, undefined, { barrier, barrierOnly: true });
      const losingStore = await f.reopen({ engineProvider: injected.engineProvider });
      const pending = losingStore.publish(input('root-loser-publish', loser.candidate, base));
      try {
        await barrier.waitUntilReached();
        const winnerResult = await f.store.publish(input('root-winner-publish', winner.candidate, base));
        expect(winnerResult.kind).toBe('published');
        if (winnerResult.kind !== 'published') throw new Error('winner must publish');
        barrier.release();
        await expect(pending).resolves.toEqual({
          kind: 'conflict', current: winnerResult.version, retainedCandidate: loser.candidate,
        });
        expect(injected.faultHit()).toBe(true);
        expectBytes(await f.store.readFiles(loser.candidate, [FILE]), { [FILE]: 'loser\n' });
      } finally {
        if (barrier.reached()) barrier.release();
        await Promise.allSettled([pending]);
      }
    });
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('rejects a stale candidate even when expected names the latest generation', async () => {
    await withRepository('root-publication-stale-candidate-', async f => {
      const base = f.published;
      const stale = await beginEdit(f.store, base, 'root-stale', root => writeFiles(root, { [FILE]: 'stale\n' }));
      const latest = await publishFiles(f.store, 'root-latest', { [FILE]: 'latest\n' }, base);
      const error = await f.store.publish(input('root-stale-publish', stale.candidate, latest.version))
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'invalid_input',
        context: { operationId: 'root-stale-publish', commit: { kind: 'not_applied' } },
      });
      expect(await f.store.readPublished()).toBe(latest.version);
      expectBytes(await f.store.readFiles(stale.candidate, [FILE]), { [FILE]: 'stale\n' });
    });
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('rejects an old expected generation after ABA even when bytes match again', async () => {
    await withRepository('root-publication-aba-', async f => {
      const v1 = await publishFiles(f.store, 'root-aba-v1', { [FILE]: 'X\n' });
      const v2 = await publishFiles(f.store, 'root-aba-v2', { [FILE]: 'Y\n' }, v1.version);
      const v3 = await publishFiles(f.store, 'root-aba-v3', { [FILE]: 'X\n' }, v2.version);
      const stale = await beginEdit(f.store, v1.version, 'root-aba-stale', root => writeFiles(root, { [FILE]: 'stale\n' }));
      await expect(f.store.publish(input('root-aba-stale-publish', stale.candidate, v1.version))).resolves.toEqual({
        kind: 'conflict', current: v3.version, retainedCandidate: stale.candidate,
      });
      expect(await f.store.readPublished()).toBe(v3.version);
    });
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('returns conflict instead of old expected when the advanced generation already has the candidate tree', async () => {
    await withRepository('root-publication-same-tree-', async f => {
      const base = f.published;
      const candidate = await beginEdit(f.store, base, 'root-same-tree-cand', root => writeFiles(root, { [FILE]: 'matching\n' }));
      const v1 = await publishFiles(f.store, 'root-same-tree-v1', { [FILE]: 'intermediate\n' }, base);
      const v2 = await publishFiles(f.store, 'root-same-tree-v2', { [FILE]: 'matching\n' }, v1.version);
      await expect(f.store.publish(input('root-same-tree-stale-publish', candidate.candidate, base))).resolves.toEqual({
        kind: 'conflict', current: v2.version, retainedCandidate: candidate.candidate,
      });
      expect(await f.store.readPublished()).toBe(v2.version);
    });
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('records noChange without advancing the version sequence and replays without writes', async () => {
    await withRepository('root-publication-nochange-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-nochange');
      const request = input('root-nochange-publish', candidate, base);
      const trace = traceVersionEngine(f.engineProvider);
      const store = await f.reopen({ engineProvider: trace.engineProvider });
      trace.calls.length = 0;
      await expect(store.publish(request)).resolves.toEqual({ kind: 'published', version: base });
      expect(trace.hits('appendVersion')).toBe(0);
      expect(await f.store.readPublished()).toBe(base);
      expect(await f.store.history()).toEqual([]);
      await expect(store.inspectOperation(request.operationId)).resolves.toEqual({
        kind: 'publish', operationId: request.operationId, status: 'completed',
        result: { kind: 'published', version: base }, metadata: request.metadata,
      });
      trace.calls.length = 0;
      await expect(store.publish(request)).resolves.toEqual({ kind: 'published', version: base });
      expect(trace.hits('appendVersion')).toBe(0);
      expect(trace.hits('compareAndSwapSlot')).toBe(0);
    });
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('keeps an unknown append failure distinct from conflict and retains the prepared operation', async () => {
    await withRepository('root-publication-unknown-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-unknown', root => writeFiles(root, { [FILE]: 'unknown\n' }));
      const request = input('root-unknown-publish', candidate, base);
      const cause = new Error('injected L1 append uncertainty');
      const injected = injectEngineFault(f.engineProvider, 'appendVersion', () => true, cause);
      const failing = await f.reopen({ engineProvider: injected.engineProvider });
      const error = await failing.publish(request).catch((caught: unknown) => caught);
      expect(injected.faultHit()).toBe(true);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { operationId: request.operationId, commit: { kind: 'unknown' } },
      });
      expect(await f.store.readPublished()).toBe(base);
      expect(await f.store.inspectOperation(request.operationId)).toEqual({
        kind: 'publish', operationId: request.operationId, status: 'prepared', metadata: request.metadata,
      });
    });
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  it('replays an interrupted publish after reconciling the applied version exactly once', async () => {
    await withRepository('root-publication-replay-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-replay', root => writeFiles(root, { [FILE]: 'replay\n' }));
      const request = input('root-replay-publish', candidate, base);
      const cause = new Error('injected completed receipt loss');
      const injected = injectEngineFault(f.engineProvider, 'compareAndSwapSlot', raw => {
        const input = raw as { nextPayload?: Uint8Array };
        return input.nextPayload !== undefined && new TextDecoder().decode(input.nextPayload).includes('"status":"completed"');
      }, cause);
      const failing = await f.reopen({ engineProvider: injected.engineProvider });
      const error = await failing.publish(request).catch((caught: unknown) => caught);
      const applied = await f.store.readPublished();
      expect(applied).not.toBe(base);
      expect(injected.faultHit()).toBe(true);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { stage: 'publish_receipt', operationId: request.operationId, commit: { kind: 'applied', version: applied } },
      });
      expect(await f.store.inspectOperation(request.operationId)).toMatchObject({ kind: 'publish', status: 'prepared' });
      const trace = traceVersionEngine(f.engineProvider);
      const recovering = await f.reopen({ engineProvider: trace.engineProvider });
      trace.calls.length = 0;
      await expect(recovering.publish(request)).resolves.toEqual({ kind: 'published', version: applied });
      expect(trace.hits('appendVersion')).toBe(0);
      expect(await f.store.readPublished()).toBe(applied);
      const head = await readOperationFact(f, request.operationId);
      expect(head.record).toMatchObject({ kind: 'publish', status: 'completed', result: { kind: 'published', version: applied } });
    });
  });
});
