import { describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import type { PublishInput } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryFixture, treeFact, type RepositoryFixture } from './helpers/repository-fixture.js';
import { traceVersionEngine } from './helpers/fault-injection.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-suite-identity-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('OPERATION-IDENTITY', () => {
  // @verifies VersionStore-OPERATION-RECOVERY
  it('replays identical begin/save/publish inputs in a new instance without new business writes', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const beginInput = { operationId: 'identity-begin', base };
      const workspace = await fixture.store.begin(beginInput);
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'identity v1\n' });
      const saveInput = { workspaceId: workspace.id, operationId: 'identity-save', message: 'identity save' };
      const candidate = await fixture.store.save(saveInput);
      const publishInput: PublishInput = {
        operationId: 'identity-publish', candidate, expected: base, metadata: 'identity metadata\n原样',
      };
      const published = await fixture.store.publish(publishInput);
      const before = treeFact(fixture.repositoryDir);
      const trace = traceVersionEngine(fixture.engineProvider);
      const reopened = await fixture.reopen({ engineProvider: trace.engineProvider });
      trace.calls.length = 0;
      await expect(reopened.begin(beginInput)).resolves.toEqual(workspace);
      await expect(reopened.save(saveInput)).resolves.toBe(candidate);
      await expect(reopened.publish(publishInput)).resolves.toEqual(published);
      expect(trace.hits('captureDirectory')).toBe(0);
      expect(trace.hits('materializeTree')).toBe(0);
      expect(trace.hits('appendVersion')).toBe(0);
      expect(trace.hits('compareAndSwapSlot')).toBe(0);
      expect(treeFact(fixture.repositoryDir)).toBe(before);
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('rejects input drift without replacing any original operation facts', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const beginInput = { operationId: 'drift-begin', base };
      const workspace = await fixture.store.begin(beginInput);
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'drift v1\n' });
      const saveInput = { workspaceId: workspace.id, operationId: 'drift-save', message: 'original message' };
      const candidate = await fixture.store.save(saveInput);
      const publishInput: PublishInput = {
        operationId: 'drift-publish', candidate, expected: base, metadata: 'original metadata',
      };
      const published = await fixture.store.publish(publishInput);
      const current = await fixture.store.readPublished();
      const before = treeFact(fixture.repositoryDir);
      await expect(fixture.store.begin({ ...beginInput, base: current })).rejects.toMatchObject({ kind: 'invalid_input' });
      await expect(fixture.store.save({ ...saveInput, message: 'drifted message' })).rejects.toMatchObject({ kind: 'invalid_input' });
      await expect(fixture.store.publish({ ...publishInput, metadata: 'drifted metadata' })).rejects.toMatchObject({ kind: 'invalid_input' });
      await expect(fixture.store.publish({ ...publishInput, operationId: 'drift-begin' })).rejects.toMatchObject({ kind: 'invalid_input' });
      expect(treeFact(fixture.repositoryDir)).toBe(before);
      await expect(fixture.store.inspectOperation(beginInput.operationId)).resolves.toMatchObject({ kind: 'workspace', base });
      await expect(fixture.store.inspectOperation(saveInput.operationId)).resolves.toMatchObject({ kind: 'save', version: candidate });
      await expect(fixture.store.inspectOperation(publishInput.operationId)).resolves.toEqual({
        kind: 'publish', operationId: publishInput.operationId, status: 'completed',
        result: published, metadata: publishInput.metadata,
      });
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('rejects cross-kind ID reuse before creating another workspace, candidate or publication', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const workspace = await fixture.store.begin({ operationId: 'kind-begin', base });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'kind v1\n' });
      const candidate = await fixture.store.save({ workspaceId: workspace.id, operationId: 'kind-save', message: 'kind save' });
      const before = treeFact(fixture.repositoryDir);
      await expect(fixture.store.save({ workspaceId: workspace.id, operationId: 'kind-begin', message: 'cross-kind save' }))
        .rejects.toMatchObject({ kind: 'invalid_input' });
      await expect(fixture.store.begin({ operationId: 'kind-save', base })).rejects.toMatchObject({ kind: 'invalid_input' });
      await expect(fixture.store.publish({
        operationId: 'kind-begin', candidate, expected: base, metadata: 'cross-kind publish',
      })).rejects.toMatchObject({ kind: 'invalid_input' });
      expect(treeFact(fixture.repositoryDir)).toBe(before);
      expect(fsSync.readdirSync(fixture.workspaceParent)).toEqual([workspace.id]);
      expect(await fixture.store.readPublished()).toBe(base);
    });
  });
});
