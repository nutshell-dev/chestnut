import { describe, expect, it } from 'vitest';
import type { PublishInput } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryFixture, treeFact, type RepositoryFixture } from './helpers/repository-fixture.js';
import { injectEngineFault } from './helpers/fault-injection.js';
import { beginEdit, expectBytes, writeFiles } from './helpers/workspace-fixture.js';

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-suite-observation-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('OPERATION-OBSERVATION', () => {
  // @verifies VersionStore-OPERATION-OBSERVATION
  it('exposes only original begin/save/publish facts, including verbatim metadata', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const beginInput = { operationId: 'observe-begin', base };
      const workspace = await fixture.store.begin(beginInput);
      expect(await fixture.store.inspectOperation(beginInput.operationId)).toEqual({
        kind: 'workspace', operationId: beginInput.operationId,
        workspaceId: workspace.id, path: workspace.path, base,
      });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'observed bytes\n' });
      const saveInput = { workspaceId: workspace.id, operationId: 'observe-save', message: 'observe save' };
      const candidate = await fixture.store.save(saveInput);
      expect(await fixture.store.inspectOperation(saveInput.operationId)).toEqual({
        kind: 'save', operationId: saveInput.operationId, status: 'completed',
        workspaceId: workspace.id, version: candidate,
      });
      const publishInput: PublishInput = {
        operationId: 'observe-publish', candidate, expected: base, metadata: 'basis 原文\n第二行 ✓\n',
      };
      const result = await fixture.store.publish(publishInput);
      expect(await fixture.store.inspectOperation(publishInput.operationId)).toEqual({
        kind: 'publish', operationId: publishInput.operationId, status: 'completed',
        result, metadata: publishInput.metadata,
      });
    });
  });

  // @verifies VersionStore-OPERATION-OBSERVATION
  it('read-only reconciliation retains the original save version after the workspace advances', async () => {
    await withRepository(async fixture => {
      const workspace = await fixture.store.begin({ operationId: 'observe-original-begin', base: fixture.published });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'original candidate\n' });
      const input = { workspaceId: workspace.id, operationId: 'observe-original-save', message: 'original save' };
      const original = await fixture.store.save(input);
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'later candidate\n' });
      const later = await fixture.store.save({ workspaceId: workspace.id, operationId: 'observe-later-save', message: 'later save' });
      expect(later).not.toBe(original);
      const before = treeFact(fixture.repositoryDir);
      expect(await fixture.store.inspectOperation(input.operationId)).toEqual({
        kind: 'save', operationId: input.operationId, status: 'completed',
        workspaceId: workspace.id, version: original,
      });
      expect(treeFact(fixture.repositoryDir)).toBe(before);
      expectBytes(await fixture.store.readFiles(original, ['skills/a/SKILL.md']), {
        'skills/a/SKILL.md': 'original candidate\n',
      });
    });
  });

  // @verifies VersionStore-OPERATION-OBSERVATION
  it('returns unknown only for a proven absent slot and never disguises a query fault', async () => {
    await withRepository(async fixture => {
      const operationId = 'observe-query-boundary';
      await expect(fixture.store.inspectOperation(operationId)).resolves.toEqual({ kind: 'unknown', operationId });
      const cause = new Error('injected operation lookup EACCES');
      const injected = injectEngineFault(fixture.engineProvider, 'readSlot', () => true, cause);
      const unreadable = await fixture.reopen({ engineProvider: injected.engineProvider });
      const error = await unreadable.inspectOperation(operationId).catch((caught: unknown) => caught);
      expect(injected.faultHit()).toBe(true);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { operationId, commit: { kind: 'unknown' } },
      });
      expect(error).not.toEqual({ kind: 'unknown', operationId });
    });
  });
});
