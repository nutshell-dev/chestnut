import { describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { workspaceSlot } from '../../../../src/foundation/version-store/operation-journal.js';
import { makeOperationEngine, readOperationFact, replaceOperationPayload } from '../operation-test-helper.js';
import { createRepositoryFixture, treeFact, type RepositoryFixture } from './helpers/repository-fixture.js';
import { injectEngineFault, traceVersionEngine } from './helpers/fault-injection.js';

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'phase2399-workspace-scope-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('VS-WORKSPACE-SCOPE', () => {
  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('touches only the target while unrelated history grows and contains corruption', async () => {
    await withRepository(async fixture => {
      const target = await fixture.store.begin({ operationId: 'scoped-target', base: fixture.published });
      for (let index = 0; index < 3; index++) {
        const unrelated = await fixture.store.begin({ operationId: `scoped-unrelated-begin-${index}`, base: fixture.published });
        await fixture.store.save({ workspaceId: unrelated.id, operationId: `scoped-unrelated-save-${index}`, message: 'unrelated' });
      }
      const original = await readOperationFact(fixture, 'scoped-unrelated-save-2');
      const payload = new TextEncoder().encode('{broken');
      await replaceOperationPayload(fixture, 'scoped-unrelated-save-2', original.revision, payload);
      const trace = traceVersionEngine(fixture.engineProvider);
      const reopened = await fixture.reopen({ engineProvider: trace.engineProvider });
      trace.calls.length = 0;
      await expect(reopened.begin({ operationId: 'scoped-target', base: fixture.published })).resolves.toEqual(target);
      fsSync.writeFileSync(path.join(target.path, 'scoped.txt'), 'scoped target\n');
      const saved = await reopened.save({ workspaceId: target.id, operationId: 'scoped-target-save', message: 'scoped target' });
      await expect(reopened.inspectOperation('scoped-target-save')).resolves.toMatchObject({
        kind: 'save', status: 'completed', workspaceId: target.id, version: saved,
      });
      expect(trace.hits('listVersions')).toBe(0);
      expect(trace.calls.some(call => call.method === 'readSlot' && call.input === 'op:scoped-unrelated-save-2')).toBe(false);
      const engine = await makeOperationEngine(fixture);
      expect(Array.from((await engine.readSlot('op:scoped-unrelated-save-2'))!.payload)).toEqual(Array.from(payload));
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('uses exact slots for misses and never scans operations for opaque IDs', async () => {
    await withRepository(async fixture => {
      const trace = traceVersionEngine(fixture.engineProvider);
      const store = await fixture.reopen({ engineProvider: trace.engineProvider });
      const missing = `ws-${'a'.repeat(24)}`;
      trace.calls.length = 0;
      await expect(store.save({ workspaceId: missing, operationId: 'missing-save', message: 'missing' }))
        .rejects.toMatchObject({ kind: 'unknown_workspace' });
      expect(trace.hits('readSlot', input => input === workspaceSlot(missing))).toBe(1);
      expect(trace.hits('listVersions')).toBe(0);
      expect(trace.calls.some(call => call.method === 'readSlot' && call.input === 'op:unrelated')).toBe(false);
      await expect(store.save({ workspaceId: 'opaque-id', operationId: 'opaque-save', message: 'opaque' }))
        .rejects.toMatchObject({ kind: 'unknown_workspace' });
      expect(trace.hits('readSlot', input => input === workspaceSlot('opaque-id'))).toBe(1);
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('does not cache absence or a previously valid mutable binding across calls', async () => {
    await withRepository(async fixture => {
      const operationId = 'fresh-target';
      const reader = fixture.store;
      await expect(reader.inspectOperation(operationId)).resolves.toEqual({ kind: 'unknown', operationId });
      const writer = await fixture.reopen();
      const workspace = await writer.begin({ operationId, base: fixture.published });
      await expect(reader.inspectOperation(operationId)).resolves.toMatchObject({ kind: 'workspace', workspaceId: workspace.id });
      const engine = await makeOperationEngine(fixture);
      const locator = await engine.readSlot(workspaceSlot(workspace.id));
      if (locator === null) throw new Error('locator required');
      const deleted = new TextEncoder().encode('{deleted-locator');
      await engine.compareAndSwapSlot({
        slot: workspaceSlot(workspace.id), expectedRevision: locator.revision, nextPayload: deleted,
      });
      await expect(reader.save({ workspaceId: workspace.id, operationId: 'fresh-save', message: 'fresh' }))
        .rejects.toMatchObject({ kind: 'record_corrupt' });
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('preserves a target-query failure and performs no writes', async () => {
    await withRepository(async fixture => {
      const operationId = 'failed-target-query';
      await fixture.store.begin({ operationId, base: fixture.published });
      const cause = new Error('injected scoped operation read failure');
      const fault = injectEngineFault(fixture.engineProvider, 'readSlot', input => input === `op:${operationId}`, cause);
      const reader = await fixture.reopen({ engineProvider: fault.engineProvider });
      const before = treeFact(fixture.root);
      await expect(reader.inspectOperation(operationId)).rejects.toMatchObject({
        kind: 'engine_failure', cause, context: { operationId },
      });
      expect(fault.faultHit()).toBe(true);
      expect(treeFact(fixture.root)).toBe(before);
    });
  });
});
