import { describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import type { PublishInput } from '../../../../src/foundation/version-store/index.js';
import {
  createRepositoryFixture,
  publishedRef,
  treeFact,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { traceGit } from './helpers/git-trace.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

const REAL_EXEC = processExec.exec;

async function withRepository(
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-suite-identity-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe.concurrent('A4 OPERATION-IDENTITY', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('replays identical begin/save/publish inputs in a new instance without new business writes', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const beginInput = { operationId: 'identity-begin', base };
      const workspace = await fixture.store.begin(beginInput);
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'identity v1\n' });
      const saveInput = { workspaceId: workspace.id, operationId: 'identity-save', message: 'identity save' };
      const candidate = await fixture.store.save(saveInput);
      const publishInput: PublishInput = {
        operationId: 'identity-publish', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'identity metadata\n原样',
      };
      const published = await fixture.store.publish(publishInput);
      expect(published.kind).toBe('published');

      const repositoryBefore = treeFact(fixture.repositoryDir);
      const workspacesBefore = treeFact(fixture.workspaceParent);
      const trace = traceGit();
      const reopened = await fixture.reopen({ exec: trace.execute });
      const mutationStart = trace.calls.length;

      await expect(reopened.begin(beginInput)).resolves.toEqual(workspace);
      await expect(reopened.save(saveInput)).resolves.toBe(candidate);
      await expect(reopened.publish(publishInput)).resolves.toEqual(published);

      const businessCalls = trace.calls.slice(mutationStart);
      expect(businessCalls.filter(call =>
        call.args.includes('hash-object') || call.args.includes('mktree') ||
        call.args.includes('commit-tree') || call.args.includes('update-ref') ||
        (call.args.includes('worktree') && call.args.includes('add')))).toEqual([]);
      expect(treeFact(fixture.repositoryDir)).toBe(repositoryBefore);
      expect(treeFact(fixture.workspaceParent)).toBe(workspacesBefore);
      expect(publishedRef(fixture.repositoryDir)).toBe(
        published.kind === 'published' ? published.version : '<not-published>',
      );
    });
  });

  it('rejects different inputs for an existing operation ID without replacing its facts', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const beginInput = { operationId: 'drift-begin', base };
      const workspace = await fixture.store.begin(beginInput);
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'drift v1\n' });
      const saveInput = { workspaceId: workspace.id, operationId: 'drift-save', message: 'original message' };
      const candidate = await fixture.store.save(saveInput);
      const publishInput: PublishInput = {
        operationId: 'drift-publish', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'original metadata',
      };
      const published = await fixture.store.publish(publishInput);
      expect(published.kind).toBe('published');
      const current = await fixture.store.readPublished();
      const before = treeFact(fixture.repositoryDir);

      await expect(fixture.store.begin({ ...beginInput, base: current }))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      await expect(fixture.store.save({ ...saveInput, message: 'drifted message' }))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      await expect(fixture.store.publish({ ...publishInput, metadata: 'drifted metadata' }))
        .rejects.toMatchObject({ kind: 'invalid_argument' });

      expect(treeFact(fixture.repositoryDir)).toBe(before);
      expect(await fixture.store.inspectOperation(beginInput.operationId)).toEqual({
        kind: 'workspace', operationId: beginInput.operationId,
        workspaceId: workspace.id, path: workspace.path, base,
      });
      expect(await fixture.store.inspectOperation(saveInput.operationId)).toEqual({
        kind: 'save', operationId: saveInput.operationId, status: 'completed',
        workspaceId: workspace.id, version: candidate,
      });
      expect(await fixture.store.inspectOperation(publishInput.operationId)).toEqual({
        kind: 'publish', operationId: publishInput.operationId, status: 'completed',
        result: published, metadata: publishInput.metadata,
      });
    });
  });

  it('rejects cross-kind ID reuse before creating another workspace or publication', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const workspace = await fixture.store.begin({ operationId: 'kind-begin', base });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'kind v1\n' });
      const candidate = await fixture.store.save({
        workspaceId: workspace.id, operationId: 'kind-save', message: 'kind save',
      });
      const before = treeFact(fixture.repositoryDir);

      await expect(fixture.store.save({
        workspaceId: workspace.id, operationId: 'kind-begin', message: 'cross-kind save',
      })).rejects.toMatchObject({ kind: 'invalid_argument' });
      await expect(fixture.store.begin({ operationId: 'kind-save', base }))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      await expect(fixture.store.publish({
        operationId: 'kind-begin', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'cross-kind publish',
      })).rejects.toMatchObject({ kind: 'invalid_argument' });

      expect(treeFact(fixture.repositoryDir)).toBe(before);
      expect(fsSync.readdirSync(fixture.workspaceParent)).toEqual([workspace.id]);
      expect(publishedRef(fixture.repositoryDir)).toBe(base);
    });
  });

  it('rejects publish/publishRoot ID collisions in both directions without another content write', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate: prefixCandidate } = await beginEdit(fixture.store, base, 'kind-prefix-first', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'prefix first\n' });
      });
      const prefixFirst: PublishInput = {
        operationId: 'kind-prefix-root-collision', candidate: prefixCandidate, prefix: 'skills/a',
        expectedPathRevision: null, metadata: 'prefix first',
      };
      const prefixResult = await fixture.store.publish(prefixFirst);
      expect(prefixResult.kind).toBe('published');
      if (prefixResult.kind !== 'published') throw new Error('prefix setup must publish');
      let before = treeFact(fixture.repositoryDir);

      await expect(fixture.store.publishRoot({
        operationId: prefixFirst.operationId, candidate: prefixCandidate, expected: base, metadata: 'root second',
      })).rejects.toMatchObject({ kind: 'invalid_argument' });
      expect(treeFact(fixture.repositoryDir)).toBe(before);
      expect(publishedRef(fixture.repositoryDir)).toBe(prefixResult.version);

      const { candidate: rootCandidate } = await beginEdit(
        fixture.store, prefixResult.version, 'kind-root-first', root => {
          writeFiles(root, { 'skills/a/SKILL.md': 'root first\n' });
        },
      );
      const rootOperationId = 'kind-root-prefix-collision';
      const rootResult = await fixture.store.publishRoot({
        operationId: rootOperationId, candidate: rootCandidate, expected: prefixResult.version, metadata: 'root first',
      });
      expect(rootResult.kind).toBe('published');
      if (rootResult.kind !== 'published') throw new Error('root setup must publish');
      const rootVersion = rootResult.version;
      before = treeFact(fixture.repositoryDir);

      await expect(fixture.store.publish({
        operationId: rootOperationId, candidate: rootCandidate, prefix: 'skills/a',
        expectedPathRevision: null, metadata: 'prefix second',
      })).rejects.toMatchObject({ kind: 'invalid_argument' });
      expect(treeFact(fixture.repositoryDir)).toBe(before);
      expect(publishedRef(fixture.repositoryDir)).toBe(rootVersion);
    });
  });
});
