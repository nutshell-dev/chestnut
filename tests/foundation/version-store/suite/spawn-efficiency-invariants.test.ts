import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { gitNoFsync, traceGit } from './helpers/git-trace.js';
import { writeFiles } from './helpers/workspace-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

const MAX_OPEN_EXISTING_GIT_SPAWNS = 3;
const MAX_BEGIN_GIT_SPAWNS = 15;
const MAX_SAVE_GIT_SPAWNS = 29;
const MAX_PUBLISH_GIT_SPAWNS = 27;
const MAX_PUBLISH_ROOT_GIT_SPAWNS = 22;

async function withRepository(
  prefix: string,
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe.concurrent('VS-SPAWN-EFFICIENCY', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('keeps core operation git spawn counts within their optimized upper bounds', async () => {
    await withRepository('spawn-efficiency-', async f => {
      const trace = traceGit();
      const store = await f.reopen({ exec: trace.execute });
      expect(trace.calls.length).toBeLessThanOrEqual(MAX_OPEN_EXISTING_GIT_SPAWNS);

      trace.calls.length = 0;
      const firstWorkspace = await store.begin({ operationId: 'spawn-begin-1', base: f.published });
      expect(trace.calls.length).toBeLessThanOrEqual(MAX_BEGIN_GIT_SPAWNS);
      writeFiles(firstWorkspace.path, { 'skills/a/SKILL.md': 'v1\n' });

      trace.calls.length = 0;
      const firstCandidate = await store.save({
        workspaceId: firstWorkspace.id, operationId: 'spawn-save-1', message: 'first',
      });
      expect(trace.calls.length).toBeLessThanOrEqual(MAX_SAVE_GIT_SPAWNS);

      trace.calls.length = 0;
      const firstPublish = await store.publish({
        operationId: 'spawn-publish', candidate: firstCandidate, prefix: 'skills/a',
        expectedPathRevision: null, metadata: 'spawn efficiency',
      });
      expect(trace.calls.length).toBeLessThanOrEqual(MAX_PUBLISH_GIT_SPAWNS);
      expect(firstPublish.kind).toBe('published');
      const firstHead = await store.readPublished();

      trace.calls.length = 0;
      const secondWorkspace = await store.begin({ operationId: 'spawn-begin-2', base: firstHead });
      expect(trace.calls.length).toBeLessThanOrEqual(MAX_BEGIN_GIT_SPAWNS);
      writeFiles(secondWorkspace.path, { 'skills/a/SKILL.md': 'v2\n' });

      trace.calls.length = 0;
      const secondCandidate = await store.save({
        workspaceId: secondWorkspace.id, operationId: 'spawn-save-2', message: 'second',
      });
      expect(trace.calls.length).toBeLessThanOrEqual(MAX_SAVE_GIT_SPAWNS);

      trace.calls.length = 0;
      const rootPublish = await store.publishRoot({
        operationId: 'spawn-root-publish', candidate: secondCandidate, expected: firstHead,
        metadata: 'spawn root efficiency',
      });
      expect(trace.calls.length).toBeLessThanOrEqual(MAX_PUBLISH_ROOT_GIT_SPAWNS);
      expect(rootPublish.kind).toBe('published');
    });
  });

  it('still validates a pre-existing tampered publish candidate ref', async () => {
    await withRepository('spawn-tampered-candidate-', async f => {
      const workspace = await f.store.begin({ operationId: 'tamper-begin', base: f.published });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'candidate\n' });
      const candidate = await f.store.save({
        workspaceId: workspace.id, operationId: 'tamper-save', message: 'candidate',
      });
      const operationId = 'tamper-publish';
      const operationHash = createHash('sha256').update(operationId).digest('hex');
      const candidateRef = `refs/version/candidates/${operationHash}/publish-0`;
      const baseTree = gitNoFsync(f.repositoryDir, 'rev-parse', `${f.published}^{tree}`);
      const tampered = gitNoFsync(
        f.repositoryDir, 'commit-tree', baseTree, '-p', f.published, '-m', 'tampered publish candidate',
      );
      gitNoFsync(f.repositoryDir, 'update-ref', candidateRef, tampered);

      await expect(f.store.publish({
        operationId, candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'tamper check',
      })).rejects.toMatchObject({ kind: 'record_corrupt' });
      expect(await f.store.readPublished()).toBe(f.published);
    });
  });
});
