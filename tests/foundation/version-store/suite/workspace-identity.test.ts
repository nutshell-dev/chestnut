import { describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { workspaceSlot } from '../../../../src/foundation/version-store/operation-journal.js';
import { makeOperationEngine, readOperationFact, replaceOperationPayload } from '../operation-test-helper.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { injectEngineFault } from './helpers/fault-injection.js';

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'phase2399-workspace-identity-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

async function corruptOperation(fixture: RepositoryFixture, operationId: string): Promise<Uint8Array> {
  const head = await readOperationFact(fixture, operationId);
  const payload = new TextEncoder().encode('{broken-json');
  await replaceOperationPayload(fixture, operationId, head.revision, payload);
  return payload;
}

describe('VS-WORKSPACE-IDENTITY', () => {
  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('reopens the original authority from only the target operation ID', async () => {
    await withRepository(async fixture => {
      const input = { operationId: 'identity-target', base: fixture.published };
      const first = await fixture.store.begin(input);
      fsSync.writeFileSync(path.join(first.path, 'draft.txt'), 'unsaved target bytes\n');
      await fixture.store.begin({ operationId: 'identity-other', base: fixture.published });
      const reopened = await fixture.reopen();
      await expect(reopened.begin(input)).resolves.toEqual(first);
      expect(fsSync.readFileSync(path.join(first.path, 'draft.txt'), 'utf8')).toBe('unsaved target bytes\n');
      await expect(reopened.inspectOperation(input.operationId)).resolves.toEqual({
        kind: 'workspace', operationId: input.operationId, workspaceId: first.id,
        path: first.path, base: fixture.published,
      });
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('distinguishes an absent workspace/operation from an unfinished begin', async () => {
    await withRepository(async fixture => {
      await expect(fixture.store.save({
        workspaceId: `ws-${'0'.repeat(24)}`, operationId: 'absent-save', message: 'absent',
      })).rejects.toMatchObject({ kind: 'unknown_workspace' });
      await expect(fixture.store.inspectOperation('absent-operation')).resolves.toEqual({
        kind: 'unknown', operationId: 'absent-operation',
      });
      const operationId = 'unfinished-begin';
      const cause = new Error('injected locator CAS interruption');
      const fault = injectEngineFault(fixture.engineProvider, 'compareAndSwapSlot', raw =>
        (raw as { slot?: string }).slot?.startsWith('ws:') === true, cause);
      const interrupted = await fixture.reopen({ engineProvider: fault.engineProvider });
      await expect(interrupted.begin({ operationId, base: fixture.published }))
        .rejects.toMatchObject({ kind: 'engine_failure', cause });
      expect(fault.faultHit()).toBe(true);
      await expect(interrupted.inspectOperation(operationId)).rejects.toMatchObject({ kind: 'record_corrupt' });
      const engine = await makeOperationEngine(fixture);
      const head = await readOperationFact(fixture, operationId);
      expect(head.record.kind).toBe('workspace');
      if (head.record.kind !== 'workspace') throw new Error('workspace operation required');
      expect(await engine.readSlot(workspaceSlot(head.record.workspaceId))).toBeNull();
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('distinguishes a wrong binding and an observation failure from absence', async () => {
    await withRepository(async fixture => {
      const target = await fixture.store.begin({ operationId: 'binding-target', base: fixture.published });
      await fixture.store.begin({ operationId: 'binding-other', base: fixture.published });
      const engine = await makeOperationEngine(fixture);
      const slot = await engine.readSlot(workspaceSlot(target.id));
      if (slot === null) throw new Error('target locator required');
      const wrong = new TextEncoder().encode(JSON.stringify({
        kind: 'workspace_locator', workspaceId: target.id, operationId: 'binding-other',
      }));
      await engine.compareAndSwapSlot({
        slot: workspaceSlot(target.id), expectedRevision: slot.revision, nextPayload: wrong,
      });
      await expect(fixture.store.save({ workspaceId: target.id, operationId: 'binding-save', message: 'bad binding' }))
        .rejects.toMatchObject({ kind: 'record_corrupt' });
      expect(Array.from((await engine.readSlot(workspaceSlot(target.id)))!.payload)).toEqual(Array.from(wrong));
      const cause = new Error('injected target query failure');
      const fault = injectEngineFault(fixture.engineProvider, 'readSlot', () => true, cause);
      const observer = await fixture.reopen({ engineProvider: fault.engineProvider });
      await expect(observer.inspectOperation('binding-target')).rejects.toMatchObject({
        kind: 'engine_failure', cause, context: { operationId: 'binding-target' },
      });
      expect(fault.faultHit()).toBe(true);
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('allows target reopen and save while an unrelated operation record is corrupt', async () => {
    await withRepository(async fixture => {
      const target = await fixture.store.begin({ operationId: 'target-with-corrupt-neighbor', base: fixture.published });
      const unrelated = await fixture.store.begin({ operationId: 'unrelated-begin', base: fixture.published });
      await fixture.store.save({ workspaceId: unrelated.id, operationId: 'unrelated-save', message: 'unrelated' });
      const damaged = await corruptOperation(fixture, 'unrelated-save');
      await expect(fixture.store.inspectOperation('unrelated-save')).rejects.toMatchObject({ kind: 'record_corrupt' });
      const reopened = await fixture.reopen();
      await expect(reopened.begin({ operationId: 'target-with-corrupt-neighbor', base: fixture.published })).resolves.toEqual(target);
      fsSync.writeFileSync(path.join(target.path, 'target.txt'), 'target still works\n');
      const candidate = await reopened.save({ workspaceId: target.id, operationId: 'target-save', message: 'target still works' });
      await expect(reopened.inspectOperation('target-save')).resolves.toMatchObject({
        kind: 'save', status: 'completed', workspaceId: target.id, version: candidate,
      });
      const engine = await makeOperationEngine(fixture);
      expect(Array.from((await engine.readSlot('op:unrelated-save'))!.payload)).toEqual(Array.from(damaged));
    });
  });
});
