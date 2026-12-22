import { describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import {
  VersionStoreError,
  type PublishInput,
  type PublishResult,
} from '../../../../src/foundation/version-store/index.js';
import {
  createRepositoryFixture,
  publishedRef,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { failOperationRecordExec, injectGitFault } from './helpers/fault-injection.js';
import { git, traceGit } from './helpers/git-trace.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

const REAL_EXEC = processExec.exec;

async function withRepository(
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-suite-commit-fact-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe.concurrent('A4 COMMIT-FACT', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('reports not_applied when publish fails before creating its commit', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'pre-commit', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'pre-commit\n' });
      });
      const input: PublishInput = {
        operationId: 'pre-commit-publish', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'pre-commit metadata',
      };
      const cause = Object.assign(new Error('injected pre-commit failure'), { code: 'EIO' });
      const injected = injectGitFault(
        args => args.includes('commit-tree') && args.at(-1)?.startsWith('publish skills/a\n') === true,
        { cause },
      );
      const store = await fixture.reopen({ exec: injected.execute });

      const error = await store.publish(input).catch((caught: unknown) => caught);

      expect(injected.faultHit()).toBe(true);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure', cause,
        context: { stage: 'publish_commit', operationId: input.operationId, commit: { kind: 'not_applied' } },
      });
      expect(publishedRef(fixture.repositoryDir)).toBe(base);
      expect(await fixture.store.inspectOperation(input.operationId)).toEqual({
        kind: 'publish', operationId: input.operationId, status: 'prepared',
        result: undefined, metadata: input.metadata,
      });
    });
  });

  it('keeps the original applied save version when its completed record write fails', async () => {
    await withRepository(async fixture => {
      const armed = { value: true };
      let faultHits = 0;
      const exec = failOperationRecordExec(armed, record => {
        const match = record.kind === 'save' && record.data.status === 'completed';
        if (match) faultHits++;
        return match;
      });
      const store = await fixture.reopen({ exec });
      const workspace = await store.begin({ operationId: 'save-receipt-begin', base: fixture.published });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'first captured bytes\n' });
      const input = { workspaceId: workspace.id, operationId: 'save-receipt-save', message: 'save receipt' };

      const error = await store.save(input).catch((caught: unknown) => caught);
      const appliedVersion = git(
        fixture.repositoryDir, 'rev-parse', `refs/version/workspaces/${workspace.id}`,
      );

      expect(faultHits).toBe(1);
      expect(appliedVersion).not.toBe(fixture.published);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure',
        context: {
          stage: 'save_receipt', operationId: input.operationId,
          commit: { kind: 'applied', version: appliedVersion },
        },
      });
      expect(await store.inspectOperation(input.operationId)).toEqual({
        kind: 'save', operationId: input.operationId, status: 'completed',
        workspaceId: workspace.id, version: appliedVersion,
      });

      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'must not be recaptured\n' });
      armed.value = false;
      const trace = traceGit();
      const reopened = await fixture.reopen({ exec: trace.execute });
      const actionStart = trace.calls.length;
      await expect(reopened.save(input)).resolves.toBe(appliedVersion);

      expect(trace.calls.slice(actionStart).filter(call =>
        call.args.includes('commit-tree') && !call.args.includes('version operation record'))).toEqual([]);
      expect(git(fixture.repositoryDir, 'rev-parse', `refs/version/workspaces/${workspace.id}`))
        .toBe(appliedVersion);
      expect(git(fixture.repositoryDir, 'show', `${appliedVersion}:skills/a/SKILL.md`))
        .toBe('first captured bytes');
    });
  });

  it('keeps applied(original version) after publish CAS and reconciles once in a new instance', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const armed = { value: true };
      let faultHits = 0;
      const exec = failOperationRecordExec(armed, record => {
        const match = record.kind === 'publish' && record.data.status === 'completed';
        if (match) faultHits++;
        return match;
      });
      const store = await fixture.reopen({ exec });
      const { candidate } = await beginEdit(store, base, 'publish-receipt', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'published original\n' });
      });
      const input: PublishInput = {
        operationId: 'publish-receipt-publish', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'publish receipt metadata\n依据',
      };

      const error = await store.publish(input).catch((caught: unknown) => caught);
      const appliedVersion = publishedRef(fixture.repositoryDir);

      expect(faultHits).toBe(1);
      expect(appliedVersion).not.toBe(base);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure',
        context: {
          stage: 'publish_receipt', operationId: input.operationId,
          commit: { kind: 'applied', version: appliedVersion },
        },
      });
      expect(await store.inspectOperation(input.operationId)).toEqual({
        kind: 'publish', operationId: input.operationId, status: 'completed',
        result: { kind: 'published', version: appliedVersion }, metadata: input.metadata,
      });

      armed.value = false;
      const trace = traceGit();
      const reopened = await fixture.reopen({ exec: trace.execute });
      const actionStart = trace.calls.length;
      await expect(reopened.publish(input)).resolves.toEqual({
        kind: 'published', version: appliedVersion,
      });
      expect(trace.calls.slice(actionStart).filter(call =>
        call.args.includes('commit-tree') && !call.args.includes('version operation record'))).toEqual([]);
      expect(publishedRef(fixture.repositoryDir)).toBe(appliedVersion);
      await expect(reopened.publish(input)).resolves.toEqual({
        kind: 'published', version: appliedVersion,
      });
      expect(publishedRef(fixture.repositoryDir)).toBe(appliedVersion);
    });
  });

  it('reports unknown with its original cause when publication cannot be observed', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'unknown-observation', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'unknown observation\n' });
      });
      const input: PublishInput = {
        operationId: 'unknown-observation-publish', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'unknown observation',
      };
      const cause = Object.assign(new Error('injected publication observation failure'), { code: 'EACCES' });
      const injected = injectGitFault(
        args => args.includes('rev-list') && args.includes('--first-parent'), { cause },
      );
      const store = await fixture.reopen({ exec: injected.execute });

      const error = await store.publish(input).catch((caught: unknown) => caught);

      expect(injected.faultHit()).toBe(true);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure', cause,
        context: { stage: 'observe', operationId: input.operationId, commit: { kind: 'unknown' } },
      });
      expect(publishedRef(fixture.repositoryDir)).toBe(base);
      expect(await fixture.store.inspectOperation(input.operationId)).toEqual({
        kind: 'publish', operationId: input.operationId, status: 'prepared',
        result: undefined, metadata: input.metadata,
      });
    });
  });

  it('resumes a prepared publish after a real ref-lock busy result without changing identity', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'prepared-resume', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'prepared resume\n' });
      });
      const input: PublishInput = {
        operationId: 'prepared-resume-publish', candidate, prefix: 'skills/a', expectedPathRevision: null,
        metadata: 'prepared resume',
      };
      const lockPath = path.join(fixture.repositoryDir, '.git', 'refs', 'version', 'published.lock');
      fsSync.mkdirSync(path.dirname(lockPath), { recursive: true });
      fsSync.writeFileSync(lockPath, 'held by a real Git ref lock\n', { flag: 'wx' });
      let busy: PublishResult;
      try {
        busy = await fixture.store.publish(input);
      } finally {
        fsSync.rmSync(lockPath, { force: true });
      }

      expect(busy).toEqual({ kind: 'busy', operationId: input.operationId });
      expect(publishedRef(fixture.repositoryDir)).toBe(base);
      expect(await fixture.store.inspectOperation(input.operationId)).toEqual({
        kind: 'publish', operationId: input.operationId, status: 'prepared',
        result: undefined, metadata: input.metadata,
      });

      const reopened = await fixture.reopen();
      const result = await reopened.publish(input);
      expect(result.kind).toBe('published');
      expect(publishedRef(fixture.repositoryDir)).toBe(
        result.kind === 'published' ? result.version : base,
      );
      expect(git(fixture.repositoryDir, 'show', 'refs/version/published:skills/a/SKILL.md'))
        .toBe('prepared resume');
    });
  });
});
