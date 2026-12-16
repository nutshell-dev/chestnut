import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import { createRepositoryFixture } from './helpers/repository-fixture.js';
import { createBarrier } from './helpers/barrier.js';
import { git } from './helpers/git-trace.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

const REAL_EXEC = realExec;

/** CANDIDATE: immutable saved bytes and deterministic same-workspace contention. */
describe('Phase2333 A2 CANDIDATE', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  let fixture: Awaited<ReturnType<typeof createRepositoryFixture>>;

  beforeEach(async () => {
    fixture = await createRepositoryFixture({ prefix: 'phase2333-candidate-' });
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  it('keeps the confirmed candidate and its bytes unchanged after later edits and reopen', async () => {
    const beginInput = { operationId: 'candidate-begin', base: fixture.published };
    const workspace = await fixture.store.begin(beginInput);
    const file = path.join(workspace.path, 'skills', 'a', 'SKILL.md');
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, 'first immutable bytes\n');
    const saveInput = { workspaceId: workspace.id, operationId: 'candidate-save', message: 'first' };
    const first = await fixture.store.save(saveInput);

    fsSync.writeFileSync(file, 'later workspace bytes\n');
    const reopened = await fixture.reopen();
    await expect(reopened.save(saveInput)).resolves.toBe(first);
    await expect(reopened.begin(beginInput)).resolves.toEqual(workspace);

    const destination = path.join(fixture.root, 'immutable-export');
    await reopened.exportVersion(first, 'skills', destination);
    expect(fsSync.readFileSync(path.join(destination, 'a', 'SKILL.md'), 'utf8'))
      .toBe('first immutable bytes\n');
    await expect(reopened.inspectOperation(saveInput.operationId)).resolves.toEqual({
      kind: 'save', operationId: saveInput.operationId, status: 'completed',
      workspaceId: workspace.id, version: first,
    });

    const second = await reopened.save({
      workspaceId: workspace.id, operationId: 'candidate-save-second', message: 'second',
    });
    expect(second).not.toBe(first);
    await reopened.exportVersion(second, 'skills', path.join(fixture.root, 'second-export'));
    await reopened.exportVersion(first, 'skills', path.join(fixture.root, 'first-export-again'));
    expect(fsSync.readFileSync(path.join(fixture.root, 'second-export', 'a', 'SKILL.md'), 'utf8'))
      .toBe('later workspace bytes\n');
    expect(fsSync.readFileSync(path.join(fixture.root, 'first-export-again', 'a', 'SKILL.md'), 'utf8'))
      .toBe('first immutable bytes\n');
    await expect(reopened.inspectOperation(saveInput.operationId)).resolves.toMatchObject({
      status: 'completed', version: first,
    });
  });

  it('uses a real two-party capture barrier and lets only one save advance the workspace', async () => {
    const workspace = await fixture.store.begin({ operationId: 'race-begin', base: fixture.published });
    const file = path.join(workspace.path, 'race.txt');
    fsSync.writeFileSync(file, 'shared captured bytes\n');
    const barrier = createBarrier(2);
    const indexes: Record<'A' | 'B', string | undefined> = { A: undefined, B: undefined };
    const hashes = {
      A: createHash('sha256').update(`save:${workspace.id}:race-A`).digest('hex'),
      B: createHash('sha256').update(`save:${workspace.id}:race-B`).digest('hex'),
    };
    const execute: typeof realExec = async (fileToRun, args, options) => {
      const index = options?.env?.GIT_INDEX_FILE;
      const label = index?.includes(hashes.A) ? 'A' : index?.includes(hashes.B) ? 'B' : undefined;
      if (label !== undefined && args.includes('add')) {
        indexes[label] = index;
        barrier.arrive();
        await barrier.released;
      }
      return REAL_EXEC(fileToRun, args, options);
    };
    const storeA = await fixture.reopen({ exec: execute });
    const storeB = await fixture.reopen({ exec: execute });

    const pending = Promise.allSettled([
      storeA.save({ workspaceId: workspace.id, operationId: 'race-A', message: 'A' }),
      storeB.save({ workspaceId: workspace.id, operationId: 'race-B', message: 'B' }),
    ]);
    await barrier.waitUntilReached();
    barrier.assertReached();
    barrier.release();
    const results = await pending;

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ kind: 'save_conflict' });
    expect(indexes.A).toBeDefined();
    expect(indexes.B).toBeDefined();
    expect(indexes.A).not.toBe(indexes.B);

    const winnerIndex = results.findIndex(result => result.status === 'fulfilled');
    const winner = (results[winnerIndex] as PromiseFulfilledResult<string>).value;
    const loserIndex = winnerIndex === 0 ? 1 : 0;
    const operationIds = ['race-A', 'race-B'];
    await expect(fixture.store.inspectOperation(operationIds[winnerIndex])).resolves.toMatchObject({
      kind: 'save', status: 'completed', version: winner,
    });
    await expect(fixture.store.inspectOperation(operationIds[loserIndex])).resolves.toMatchObject({
      kind: 'save', status: 'prepared', version: null,
    });
    // Private refs are observations only: both losing/winning candidates remain reachable.
    expect(git(fixture.repositoryDir, 'rev-parse', `refs/version/workspaces/${workspace.id}`)).toBe(winner);
    expect(git(fixture.repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/candidates/')
      .split('\n').filter(Boolean)).toHaveLength(2);
  });
});
