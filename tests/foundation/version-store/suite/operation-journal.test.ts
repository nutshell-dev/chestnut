import { describe, expect, it } from 'vitest';
import type { PublishInput, VersionId } from '../../../../src/foundation/version-store/index.js';
import { VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import { operationSlot, VersionOperationJournal } from '../../../../src/foundation/version-store/operation-journal.js';
import type { SaveOperationRecord } from '../../../../src/foundation/version-store/operation-records.js';
import { makeOperationEngine, readOperationFact } from '../operation-test-helper.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { injectEngineFault, traceVersionEngine } from './helpers/fault-injection.js';
import { beginEdit, expectBytes, publishFiles, writeFiles } from './helpers/workspace-fixture.js';

const publishInput = (operationId: string, candidate: VersionId, expected: VersionId): PublishInput => ({
  operationId, candidate, expected, metadata: `metadata:${operationId}\n原样`,
});

async function withRepository(prefix: string, run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('VS-OPERATION-JOURNAL', () => {
  // @verifies VersionStore-OPERATION-RECOVERY
  it('persists the exact publish input and selected result with public traceability', async () => {
    await withRepository('phase2399-journal-facts-', async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'journal-facts', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'journal facts\n' });
      });
      const input = publishInput('journal-facts-publish', candidate, base);
      const result = await fixture.store.publish(input);
      expect(result.kind).toBe('published');
      expect((await readOperationFact(fixture, input.operationId)).record).toEqual({
        kind: 'publish', operationId: input.operationId, status: 'completed',
        candidate, expected: base, metadata: input.metadata, result,
      });
      await expect(fixture.store.inspectOperation(input.operationId)).resolves.toEqual({
        kind: 'publish', operationId: input.operationId, status: 'completed', result, metadata: input.metadata,
      });
      expect((await fixture.store.history()).some(entry =>
        entry.version === (result.kind === 'published' ? result.version : '') && entry.operationId === input.operationId)).toBe(true);
      if (result.kind === 'published') {
        expectBytes(await fixture.store.readFiles(result.version, ['skills/a/SKILL.md']), {
          'skills/a/SKILL.md': 'journal facts\n',
        });
      }
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('reconciles a lost completed receipt beyond 32 versions without changing identity', async () => {
    await withRepository('phase2399-journal-deep-', async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'journal-deep', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'deep recovery\n' });
      });
      const input = publishInput('journal-deep-publish', candidate, base);
      const cause = new Error('injected completed publish receipt loss');
      const injected = injectEngineFault(fixture.engineProvider, 'compareAndSwapSlot', raw => {
        const value = raw as { nextPayload?: Uint8Array };
        return value.nextPayload !== undefined && new TextDecoder().decode(value.nextPayload).includes('"status":"completed"');
      }, cause);
      const publisher = await fixture.reopen({ engineProvider: injected.engineProvider });
      const error = await publisher.publish(input).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(injected.faultHit()).toBe(true);
      const applied = await fixture.store.readPublished();
      expect(applied).not.toBe(base);
      expect((await readOperationFact(fixture, input.operationId)).record).toMatchObject({ status: 'prepared' });
      let current = applied;
      for (let index = 0; index < 35; index++) {
        current = (await publishFiles(fixture.store, `journal-pad-${index}`, {
          'skills/a/SKILL.md': `padding ${index}\n`,
        }, current)).version;
      }
      expect((await fixture.store.history()).length).toBe(36);
      const trace = traceVersionEngine(fixture.engineProvider);
      const recovering = await fixture.reopen({ engineProvider: trace.engineProvider });
      trace.calls.length = 0;
      await expect(recovering.publish(input)).resolves.toEqual({ kind: 'published', version: applied });
      expect(trace.hits('appendVersion')).toBe(0);
      expect(await fixture.store.readPublished()).toBe(current);
      expect((await readOperationFact(fixture, input.operationId)).record).toMatchObject({
        status: 'completed', metadata: input.metadata, result: { kind: 'published', version: applied },
      });
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('does not let a stale prepared revision overwrite the selected completed record', async () => {
    await withRepository('phase2399-journal-stale-', async fixture => {
      const workspace = await fixture.store.begin({ operationId: 'journal-stale-begin', base: fixture.published });
      const operationId = 'journal-stale-save';
      const prepared: SaveOperationRecord = {
        kind: 'save', operationId, workspaceId: workspace.id, message: 'm', status: 'prepared',
      };
      const engine = await makeOperationEngine(fixture);
      const journal = new VersionOperationJournal(engine);
      const stale = await journal.write(operationSlot(operationId), prepared, null);
      expect(stale.kind).toBe('applied');
      if (stale.kind !== 'applied') throw new Error('prepared claim required');
      const current = await journal.write(operationSlot(operationId), prepared, null);
      expect(current.kind).toBe('mismatch');
      const base = await engine.getVersion(fixture.published);
      if (base === null) throw new Error('base version required');
      const completed: SaveOperationRecord = {
        ...prepared, status: 'completed', version: fixture.published, tree: base.tree,
      };
      const selectedWrite = await journal.write(operationSlot(operationId), completed, stale.revision);
      expect(selectedWrite.kind).toBe('applied');
      const selected = await readOperationFact(fixture, operationId);
      const staleResult = await journal.write(operationSlot(operationId), prepared, stale.revision);
      expect(staleResult.kind).toBe('mismatch');
      expect(await readOperationFact(fixture, operationId)).toEqual(selected);
      expect(selected.record).toEqual(completed);
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('rejects a cross-kind identity collision before writes and preserves the original fact', async () => {
    await withRepository('phase2399-journal-collision-', async fixture => {
      const operationId = 'journal-identity-collision';
      const workspace = await fixture.store.begin({ operationId, base: fixture.published });
      const original = await readOperationFact(fixture, operationId);
      await expect(fixture.store.save({ workspaceId: workspace.id, operationId, message: 'cross-kind' }))
        .rejects.toMatchObject({ kind: 'invalid_input' });
      expect(await readOperationFact(fixture, operationId)).toEqual(original);
      await expect(fixture.store.inspectOperation(operationId)).resolves.toEqual({
        kind: 'workspace', operationId, workspaceId: workspace.id, path: workspace.path, base: fixture.published,
      });
    });
  });
});
