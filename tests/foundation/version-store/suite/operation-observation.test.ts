import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import type { PublishInput } from '../../../../src/foundation/version-store/index.js';
import { convertOperationsToLegacyFixture } from '../operation-test-helper.js';
import {
  createRepositoryFixture,
  treeFact,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { failOperationRecordExec, injectGitFault } from './helpers/fault-injection.js';
import { git } from './helpers/git-trace.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

const REAL_EXEC = processExec.exec;

async function withRepository(
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-suite-observation-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe.concurrent('A4 OPERATION-OBSERVATION', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('exposes only the original begin/save/publish facts, including verbatim metadata', async () => {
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
        operationId: 'observe-publish', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'basis 原文\n第二行 ✓\n',
      };
      const result = await fixture.store.publish(publishInput);
      expect(result.kind).toBe('published');
      expect(await fixture.store.inspectOperation(publishInput.operationId)).toEqual({
        kind: 'publish', operationId: publishInput.operationId, status: 'completed',
        result, metadata: publishInput.metadata,
      });
    });
  });

  it('read-only reconciliation retains the original save version after the branch advances', async () => {
    await withRepository(async fixture => {
      const armed = { value: true };
      let faultHits = 0;
      const exec = failOperationRecordExec(armed, record => {
        const match = record.kind === 'save' && record.operationId === 'observe-original-save' &&
          record.data.status === 'completed';
        if (match) faultHits++;
        return match;
      });
      const interrupted = await fixture.reopen({ exec });
      const workspace = await interrupted.begin({
        operationId: 'observe-original-begin', base: fixture.published,
      });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'original candidate\n' });
      const input = {
        workspaceId: workspace.id, operationId: 'observe-original-save', message: 'original save',
      };
      await expect(interrupted.save(input)).rejects.toThrow('injected operation record failure');
      expect(faultHits).toBe(1);
      const original = git(fixture.repositoryDir, 'rev-parse', `refs/version/workspaces/${workspace.id}`);

      expect(await interrupted.inspectOperation(input.operationId)).toEqual({
        kind: 'save', operationId: input.operationId, status: 'completed',
        workspaceId: workspace.id, version: original,
      });

      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'later candidate\n' });
      const later = await fixture.store.save({
        workspaceId: workspace.id, operationId: 'observe-later-save', message: 'later save',
      });
      expect(later).not.toBe(original);
      const before = treeFact(fixture.repositoryDir);
      expect(await fixture.store.inspectOperation(input.operationId)).toEqual({
        kind: 'save', operationId: input.operationId, status: 'completed',
        workspaceId: workspace.id, version: original,
      });
      expect(treeFact(fixture.repositoryDir)).toBe(before);
      expect(git(fixture.repositoryDir, 'show', `${original}:skills/a/SKILL.md`)).toBe('original candidate');
    });
  });

  it('returns explicit null metadata for a legacy record instead of inventing a basis', async () => {
    await withRepository(async fixture => {
      const { candidate } = await beginEdit(fixture.store, fixture.published, 'observe-legacy', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'legacy metadata\n' });
      });
      const input: PublishInput = {
        operationId: 'observe-legacy-publish', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'this text is absent from the legacy record',
      };
      const result = await fixture.store.publish(input);
      expect(result.kind).toBe('published');
      expect(await fixture.store.inspectOperation(input.operationId)).toMatchObject({ metadata: input.metadata });

      convertOperationsToLegacyFixture(fixture.repositoryDir, { publishWithoutMetadata: true });
      const reopened = await fixture.reopen();

      expect(await reopened.inspectOperation(input.operationId)).toEqual({
        kind: 'publish', operationId: input.operationId, status: 'completed', result, metadata: null,
      });
    });
  });

  it('returns unknown only for a proven absent ref and never disguises a query fault as absent', async () => {
    await withRepository(async fixture => {
      const operationId = 'observe-query-boundary';
      await expect(fixture.store.inspectOperation(operationId)).resolves.toEqual({
        kind: 'unknown', operationId,
      });

      const cause = Object.assign(new Error('injected operation lookup EACCES'), { code: 'EACCES' });
      const operationRef = `refs/version/operations/${createHash('sha256').update(operationId).digest('hex')}`;
      const injected = injectGitFault(
        args => args.includes('rev-parse') && args.includes(operationRef), { cause },
      );
      const unreadable = await fixture.reopen({ exec: injected.execute });

      const error = await unreadable.inspectOperation(operationId).catch((caught: unknown) => caught);

      expect(injected.faultHit()).toBe(true);
      expect(error).toMatchObject({
        kind: 'backend_failure', cause,
        context: { operationId, commit: { kind: 'unknown' } },
      });
      expect(error).not.toEqual({ kind: 'unknown', operationId });
      await expect(fixture.store.inspectOperation(operationId)).resolves.toEqual({
        kind: 'unknown', operationId,
      });
    });
  });
});
