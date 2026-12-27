import { afterEach, describe, expect, it } from 'vitest';
import { readOperation } from '../../../../src/foundation/version-store/operation-journal.js';
import { createRepositoryLayout, openRepository, treeFact, type RepositoryLayout } from './helpers/repository-fixture.js';
import { injectAuditFault, injectEngineFault, traceVersionEngine } from './helpers/fault-injection.js';
import { createBarrier } from './helpers/barrier.js';

describe('VS-READ-ISOLATION', () => {
  let layout: RepositoryLayout | undefined;
  afterEach(async () => {
    await layout?.cleanup();
    layout = undefined;
  });

  // @verifies VersionStore-READONLY-QUERY-ISOLATION
  it('keeps completed journal reads and public inspection zero-write', async () => {
    layout = await createRepositoryLayout('phase2399-read-completed-');
    const setup = await openRepository(layout, { openMode: 'create-if-absent' });
    const base = await setup.store.readPublished();
    const workspace = await setup.store.begin({ operationId: 'read-completed-begin', base });
    const operationId = 'read-completed-save';
    const version = await setup.store.save({ workspaceId: workspace.id, operationId, message: 'readonly' });
    const trace = traceVersionEngine(layout.engineProvider);
    const { store, readEvents } = await openRepository(layout, { engineProvider: trace.engineProvider });
    const eventsBefore = await readEvents();
    trace.calls.length = 0;
    const before = treeFact(layout.repositoryDir);
    const engine = await layout.engineProvider.openReadonlyVersionEngine({
      storeDir: layout.storeDir, fs: layout.fsFactory(layout.ownerRoot),
    });
    await expect(readOperation(engine, operationId)).resolves.toMatchObject({
      record: { kind: 'save', status: 'completed', version },
    });
    await expect(store.inspectOperation(operationId)).resolves.toEqual({
      kind: 'save', operationId, status: 'completed', workspaceId: workspace.id, version,
    });
    expect(trace.hits('compareAndSwapSlot')).toBe(0);
    expect(trace.hits('appendVersion')).toBe(0);
    expect(trace.hits('captureDirectory')).toBe(0);
    expect(trace.hits('materializeTree')).toBe(0);
    expect(treeFact(layout.repositoryDir)).toBe(before);
    expect(await readEvents()).toEqual(eventsBefore);
  });

  // @verifies VersionStore-READONLY-QUERY-ISOLATION
  it('keeps interleaved query and owned-action failures separate per invocation', async () => {
    layout = await createRepositoryLayout('phase2399-read-diagnostics-');
    const setup = await openRepository(layout, { openMode: 'create-if-absent' });
    const base = await setup.store.readPublished();
    const workspace = await setup.store.begin({ operationId: 'read-diagnostic-begin', base });
    const queryOperation = 'read-diagnostic-save';
    await setup.store.save({ workspaceId: workspace.id, operationId: queryOperation, message: 'query' });
    const queryCause = new Error('injected readonly query failure');
    const queryBarrier = createBarrier();
    const queryFault = injectEngineFault(
      layout.engineProvider,
      'readSlot',
      input => input === `op:${queryOperation}`,
      queryCause,
      { barrier: queryBarrier },
    );
    const auditError = new Error('injected owned audit failure');
    const auditFault = injectAuditFault(setup.audit, 'snapshot_version_workspace_began', auditError);
    const reader = await openRepository(layout, { engineProvider: queryFault.engineProvider });
    const actor = await openRepository(layout, { audit: auditFault.audit });
    const queryPending = reader.store.inspectOperation(queryOperation).catch((caught: unknown) => caught);
    let actionPending: Promise<unknown> | undefined;
    try {
      await queryBarrier.waitUntilReached();
      actionPending = actor.store.begin({ operationId: 'read-diagnostic-owned-action', base })
        .catch((caught: unknown) => caught);
      const actionError = await actionPending;
      expect(actionError).toMatchObject({
        kind: 'engine_failure', cause: auditError,
        context: { stage: 'audit', operationId: 'read-diagnostic-owned-action' },
      });
      expect(auditFault.faultHit()).toBe(true);
      const beforeQueryRelease = treeFact(layout.repositoryDir);
      queryBarrier.release();
      const queryError = await queryPending;
      expect(queryFault.faultHit()).toBe(true);
      expect(queryError).toMatchObject({
        kind: 'engine_failure', cause: queryCause,
        context: { operationId: queryOperation },
      });
      expect(treeFact(layout.repositoryDir)).toBe(beforeQueryRelease);
      expect(auditFault.hits()).toBe(1);
    } finally {
      if (queryBarrier.reached()) queryBarrier.release();
      await queryPending;
      await actionPending;
    }
  });
});
