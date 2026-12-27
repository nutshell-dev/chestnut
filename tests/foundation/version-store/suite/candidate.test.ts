import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { createBarrier } from './helpers/barrier.js';
import { injectEngineFault } from './helpers/fault-injection.js';
import { expectBytes } from './helpers/workspace-fixture.js';

describe('VS-CANDIDATE', () => {
  let fixture: RepositoryFixture;
  beforeEach(async () => {
    fixture = await createRepositoryFixture({ prefix: 'phase2399-candidate-' });
  });
  afterEach(async () => {
    await fixture.cleanup();
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('keeps confirmed candidate bytes immutable after later edits and reopen', async () => {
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
    expectBytes(await reopened.readFiles(first, ['skills/a/SKILL.md']), {
      'skills/a/SKILL.md': 'first immutable bytes\n',
    });
    await expect(reopened.inspectOperation(saveInput.operationId)).resolves.toEqual({
      kind: 'save', operationId: saveInput.operationId, status: 'completed',
      workspaceId: workspace.id, version: first,
    });
    const second = await reopened.save({ workspaceId: workspace.id, operationId: 'candidate-save-second', message: 'second' });
    expect(second).not.toBe(first);
    expectBytes(await reopened.readFiles(second, ['skills/a/SKILL.md']), {
      'skills/a/SKILL.md': 'later workspace bytes\n',
    });
    expectBytes(await reopened.readFiles(first, ['skills/a/SKILL.md']), {
      'skills/a/SKILL.md': 'first immutable bytes\n',
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('renders a two-party capture barrier and lets only one save advance the workspace', async () => {
    const workspace = await fixture.store.begin({ operationId: 'race-begin', base: fixture.published });
    fsSync.writeFileSync(path.join(workspace.path, 'race.txt'), 'shared captured bytes\n');
    const barrier = createBarrier(2);
    const injectionA = injectEngineFault(fixture.engineProvider, 'captureDirectory', () => true, undefined, { barrier, barrierOnly: true });
    const injectionB = injectEngineFault(fixture.engineProvider, 'captureDirectory', () => true, undefined, { barrier, barrierOnly: true });
    const storeA = await fixture.reopen({ engineProvider: injectionA.engineProvider });
    const storeB = await fixture.reopen({ engineProvider: injectionB.engineProvider });
    const pending = Promise.allSettled([
      storeA.save({ workspaceId: workspace.id, operationId: 'race-A', message: 'A' }),
      storeB.save({ workspaceId: workspace.id, operationId: 'race-B', message: 'B' }),
    ]);
    try {
      await barrier.waitUntilReached();
      barrier.assertReached();
      barrier.release();
    } finally {
      if (barrier.reached()) barrier.release();
    }
    const results = await pending;
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ kind: 'save_conflict' });
    expect(injectionA.faultHit()).toBe(true);
    expect(injectionB.faultHit()).toBe(true);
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
    expectBytes(await fixture.store.readFiles(winner, ['race.txt']), { 'race.txt': 'shared captured bytes\n' });
  });
});
