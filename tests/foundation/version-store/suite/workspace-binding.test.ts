import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { workspaceSlot } from '../../../../src/foundation/version-store/operation-journal.js';
import { makeOperationEngine } from '../operation-test-helper.js';
import { createRepositoryFixture, treeFact, type RepositoryFixture } from './helpers/repository-fixture.js';
import { createBarrier } from './helpers/barrier.js';
import { injectAuditFault, injectEngineFault, traceVersionEngine } from './helpers/fault-injection.js';

describe('VS-WORKSPACE-BINDING', () => {
  let fixture: RepositoryFixture;
  beforeEach(async () => {
    fixture = await createRepositoryFixture({ prefix: 'phase2399-workspace-binding-' });
  });
  afterEach(async () => {
    await fixture.cleanup();
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('keeps one canonical binding after a receipt failure and resumes the same handle', async () => {
    const operationId = 'confirmation-before-locator';
    const cause = new Error('injected workspace receipt failure');
    const audit = injectAuditFault(fixture.audit, 'snapshot_version_workspace_began', cause);
    const store = await fixture.reopen({ audit: audit.audit });
    await expect(store.begin({ operationId, base: fixture.published })).rejects.toMatchObject({
      kind: 'engine_failure', cause, context: { stage: 'audit', operationId },
    });
    expect(audit.faultHit()).toBe(true);
    const recovered = await (await fixture.reopen()).begin({ operationId, base: fixture.published });
    const engine = await makeOperationEngine(fixture);
    expect(await engine.readSlot(workspaceSlot(recovered.id))).not.toBeNull();
    await expect((await fixture.reopen()).inspectOperation(operationId)).resolves.toMatchObject({
      kind: 'workspace', operationId, workspaceId: recovered.id, path: recovered.path,
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('rejects a locator pointing at another legal creation and never overwrites it', async () => {
    const target = await fixture.store.begin({ operationId: 'bound-target', base: fixture.published });
    await fixture.store.begin({ operationId: 'bound-other', base: fixture.published });
    const engine = await makeOperationEngine(fixture);
    const locator = await engine.readSlot(workspaceSlot(target.id));
    if (locator === null) throw new Error('target locator required');
    const wrong = new TextEncoder().encode(JSON.stringify({
      kind: 'workspace_locator', workspaceId: target.id, operationId: 'bound-other',
    }));
    await engine.compareAndSwapSlot({
      slot: workspaceSlot(target.id), expectedRevision: locator.revision, nextPayload: wrong,
    });
    const trace = traceVersionEngine(fixture.engineProvider);
    const store = await fixture.reopen({ engineProvider: trace.engineProvider });
    trace.calls.length = 0;
    await expect(store.save({ workspaceId: target.id, operationId: 'bound-save', message: 'bad binding' }))
      .rejects.toMatchObject({ kind: 'record_corrupt' });
    expect(trace.hits('compareAndSwapSlot', raw =>
      (raw as { slot?: string }).slot === workspaceSlot(target.id) &&
      (raw as { nextPayload?: Uint8Array }).nextPayload !== undefined &&
      new TextDecoder().decode((raw as { nextPayload: Uint8Array }).nextPayload).includes('workspace_locator'))).toBe(0);
    expect(Array.from((await engine.readSlot(workspaceSlot(target.id)))!.payload)).toEqual(Array.from(wrong));
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('rendezvous at locator CAS preserves the one canonical association under replay contention', async () => {
    const operationId = 'locator-race';
    const barrier = createBarrier();
    let blocked = false;
    const injection = injectEngineFault(fixture.engineProvider, 'compareAndSwapSlot', raw => {
      const slot = (raw as { slot?: string }).slot;
      return !blocked && slot?.startsWith('ws:') === true;
    }, undefined, { barrier, barrierOnly: true });
    const firstStore = await fixture.reopen({ engineProvider: injection.engineProvider });
    const first = firstStore.begin({ operationId, base: fixture.published });
    await barrier.waitUntilReached();
    blocked = true;
    const secondStore = await fixture.reopen();
    const second = await secondStore.begin({ operationId, base: fixture.published });
    barrier.release();
    await expect(first).resolves.toEqual(second);
    expect(injection.faultHit()).toBe(true);
    await expect(firstStore.inspectOperation(operationId)).resolves.toMatchObject({
      kind: 'workspace', operationId, workspaceId: second.id,
    });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('keeps public workspace/save/absent queries zero-write', async () => {
    const workspace = await fixture.store.begin({ operationId: 'readonly-begin', base: fixture.published });
    const version = await fixture.store.save({ workspaceId: workspace.id, operationId: 'readonly-save', message: 'readonly' });
    const trace = traceVersionEngine(fixture.engineProvider);
    const reader = await fixture.reopen({ engineProvider: trace.engineProvider });
    trace.calls.length = 0;
    const before = treeFact(fixture.root);
    await expect(reader.inspectOperation('readonly-begin')).resolves.toMatchObject({ kind: 'workspace', workspaceId: workspace.id });
    await expect(reader.inspectOperation('readonly-save')).resolves.toMatchObject({ kind: 'save', status: 'completed', version });
    await expect(reader.inspectOperation('readonly-absent')).resolves.toEqual({ kind: 'unknown', operationId: 'readonly-absent' });
    await expect(reader.readFiles(version, [])).resolves.toEqual(new Map());
    expect(trace.hits('compareAndSwapSlot')).toBe(0);
    expect(trace.hits('appendVersion')).toBe(0);
    expect(trace.hits('captureDirectory')).toBe(0);
    expect(trace.hits('materializeTree')).toBe(0);
    expect(treeFact(fixture.root)).toBe(before);
  });
});
