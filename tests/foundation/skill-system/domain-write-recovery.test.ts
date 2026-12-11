/** Phase 2336 Step G: crash-after-write recovery at every domain business persistence point. */
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { SkillEditHandle } from '../../../src/foundation/skill-system/index.js';
import { skillEditId } from '../../../src/foundation/skill-system/edit-store.js';
import { cleanupTempDir } from '../../utils/temp.js';
import {
  createDomainWriteFixture,
  DOMAIN_TEST_TIMEOUT_MS,
  domainBasis,
  domainFsFactory,
  domainSkillMd,
  type DomainWriteFixture,
} from './domain-write-test-helpers.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

type EditCrashPoint =
  | 'first-write' | 'intent' | 'workspace' | 'save' | 'publish-intent'
  | 'commit-fact' | 'version-binding' | 'view-intent' | 'pool-view'
  | 'view-receipt' | 'business-receipt';

type ImportCrashPoint =
  | 'intent' | 'candidate' | 'publish-intent' | 'commit-fact'
  | 'view-intent' | 'view-receipt' | 'business-receipt';

interface Fault {
  fired: boolean;
  readonly point: string;
}

function routingCrashFs(
  fixture: DomainWriteFixture,
  fault: Fault,
  match: (relative: string, content: string) => boolean,
): (baseDir: string) => FileSystem {
  return (baseDir: string): FileSystem => {
    const inner = domainFsFactory(baseDir);
    if (path.resolve(baseDir) !== path.resolve(fixture.binding.routingDir)) return inner;
    return new Proxy(inner, {
      get(object, property, receiver) {
        const value = Reflect.get(object, property, receiver) as unknown;
        if (property !== 'writeAtomic' || typeof value !== 'function') return value;
        return async (relative: string, content: string) => {
          if (!fault.fired && match(relative, content)) {
            fault.fired = true;
            await value.apply(object, [relative, content]);
            throw new Error(`injected ${fault.point} crash after durable write`);
          }
          return value.apply(object, [relative, content]) as unknown;
        };
      },
    });
  };
}

function editMatcher(
  fixture: DomainWriteFixture,
  point: EditCrashPoint,
  editId: string,
  oldViewId: string,
  initialBindingCount: number,
): (relative: string, content: string) => boolean {
  return (relative, content) => {
    if (point === 'first-write') {
      return relative === 'domains.json'
        && (JSON.parse(content) as { firstWriteIntent?: unknown }).firstWriteIntent !== undefined;
    }
    if (point === 'version-binding') {
      return relative === 'version-refs.json'
        && (JSON.parse(content) as { bindings: unknown[] }).bindings.length >= initialBindingCount + 2;
    }
    if (point === 'pool-view') {
      return relative === 'domains.json'
        && (JSON.parse(content) as { currentView?: { viewId: string } }).currentView?.viewId !== oldViewId;
    }
    if (relative !== `edits/${editId}.json`) return false;
    const record = JSON.parse(content) as Record<string, unknown>;
    switch (point) {
      case 'intent': return record.status === 'preparing' && record.workspaceId === null;
      case 'workspace': return record.status === 'editing' && typeof record.workspaceId === 'string';
      case 'save': return record.status === 'saved' && typeof record.candidate === 'string'
        && record.publishStarted === false;
      case 'publish-intent': return record.publishStarted === true && record.publishedVersion === undefined;
      case 'commit-fact': return typeof record.publishedVersion === 'string' && record.viewIntent === undefined;
      case 'view-intent': return record.viewIntent !== undefined && record.poolViewId === undefined;
      case 'view-receipt': return typeof record.poolViewId === 'string' && record.status === 'saved';
      case 'business-receipt': return record.status === 'published';
      default: return false;
    }
  };
}

function importMatcher(point: ImportCrashPoint, operationId: string): (relative: string, content: string) => boolean {
  return (relative, content) => {
    if (!relative.startsWith('imports/')) return false;
    const record = JSON.parse(content) as Record<string, unknown>;
    if (record.operationId !== operationId) return false;
    switch (point) {
      case 'intent': return record.status === 'intent' && record.candidate === null;
      case 'candidate': return record.status === 'prepared' && typeof record.candidate === 'string'
        && record.publishStarted === false;
      case 'publish-intent': return record.publishStarted === true && record.publishedVersion === undefined;
      case 'commit-fact': return typeof record.publishedVersion === 'string' && record.viewIntent === undefined;
      case 'view-intent': return record.viewIntent !== undefined && record.poolViewId === undefined;
      case 'view-receipt': return typeof record.poolViewId === 'string' && record.status === 'prepared';
      case 'business-receipt': return record.status === 'completed' && record.result !== undefined;
    }
  };
}

describe.skipIf(!gitAvailable)('Phase 2336 Step G domain write recovery', () => {
  let fixture: DomainWriteFixture;

  afterEach(async () => {
    if (fixture !== undefined) await cleanupTempDir(fixture.root);
  });

  it.each([
    'first-write', 'intent', 'workspace', 'save', 'publish-intent', 'commit-fact',
    'version-binding', 'view-intent', 'pool-view', 'view-receipt', 'business-receipt',
  ] as const)('resumes the same edit after %s without republishing content', async point => {
    fixture = await createDomainWriteFixture({ names: ['alpha'], enableWrites: true });
    const requestId = `recovery-edit-${point}`;
    const editId = skillEditId(requestId);
    const oldViewId = (await fixture.registry().snapshot()).currentView!.viewId;
    const initialBindingCount = JSON.parse(fs.readFileSync(
      path.join(fixture.binding.routingDir, 'version-refs.json'), 'utf8',
    )) as { bindings: unknown[] };
    const fault: Fault = { fired: false, point };
    const faulty = await fixture.service({
      fsFactory: routingCrashFs(fixture, fault,
        editMatcher(fixture, point, editId, oldViewId, initialBindingCount.bindings.length)),
    });
    const input = { skillName: 'alpha', requestId, basis: domainBasis };
    let edit: SkillEditHandle;

    if (point === 'first-write' || point === 'intent' || point === 'workspace') {
      await expect(faulty.beginEdit(input)).rejects.toThrow(`injected ${point} crash`);
    } else {
      edit = await fixture.service().then(svc => svc.beginEdit(input));
      fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', `# recovered ${point}`));
      await expect(faulty.submitEdit(editId)).rejects.toThrow(`injected ${point} crash`);
    }
    expect(fault.fired).toBe(true);
    expect((await fixture.registry().snapshot()).firstWriteIntent).toMatchObject({
      requestId, operationKind: 'edit', operationId: `edit-publish-${editId}`,
    });
    if (point === 'first-write') {
      await expect(fixture.migration().rollback({ binding: fixture.binding, migrationId: fixture.migrationId }))
        .rejects.toMatchObject({ kind: 'conflict' });
    }

    const publicWasAdvanced = point === 'pool-view' || point === 'view-receipt' || point === 'business-receipt';
    const observer = await fixture.service();
    expect((await fixture.registry().snapshot()).currentView!.viewId === oldViewId).toBe(!publicWasAdvanced);
    if (!publicWasAdvanced) await expect(observer.loadPublished('alpha')).resolves.toContain('# alpha baseline');

    const recoveredService = await fixture.service();
    if (point === 'first-write' || point === 'intent' || point === 'workspace') {
      edit = await recoveredService.beginEdit(input);
      fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', `# recovered ${point}`));
    }
    const recovered = await recoveredService.submitEdit(editId);
    expect(recovered).toMatchObject({ kind: 'published', editId });
    const finalRecord = fixture.editRecord(editId);
    expect(finalRecord).toMatchObject({ status: 'published', requestId, publishStarted: true });
    expect(finalRecord.recovery).toBeUndefined();
    await expect(recoveredService.loadPublished('alpha')).resolves.toContain(`# recovered ${point}`);

    const store = await fixture.domainStore('alpha');
    const head = await store.readPublished();
    const operation = await store.inspectOperation(finalRecord.publishOperationId!);
    expect(operation).toMatchObject({ kind: 'root_publish', status: 'completed' });
    expect(await store.history('content')).toHaveLength(2);
    await expect(recoveredService.submitEdit(editId)).resolves.toEqual(recovered);
    expect(await store.readPublished()).toBe(head);
    expect(fs.readdirSync(path.join(fixture.binding.routingDir, 'edits'))).toHaveLength(1);
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('reconciles an applied publish whose VersionStore receipt failed, while the old PoolView stays public', async () => {
    fixture = await createDomainWriteFixture({ names: ['alpha'], enableWrites: true });
    const requestId = 'recovery-applied-publish-receipt';
    const edit = await (await fixture.service()).beginEdit({ skillName: 'alpha', requestId, basis: domainBasis });
    fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', '# applied before receipt'));
    const oldView = (await fixture.registry().snapshot()).currentView!;
    let fired = false;
    const failingAudit: AuditLog = {
      ...fixture.audit,
      write(type, ...columns) {
        fixture.audit.write(type, ...columns);
        if (!fired && type === 'snapshot_version_published') {
          fired = true;
          throw new Error('injected publish receipt failure after apply');
        }
      },
    };
    const faulty = await fixture.service({ audit: failingAudit });
    await expect(faulty.submitEdit(edit.editId)).rejects.toThrow('version-store audit failed');
    expect(fired).toBe(true);

    const interrupted = fixture.editRecord(edit.editId);
    expect(interrupted.publishedVersion).toBeUndefined();
    expect(interrupted.recovery?.stage).toBe('publish');
    expect((await fixture.registry().snapshot()).currentView).toEqual(oldView);
    const observer = await fixture.service();
    await expect(observer.loadPublished('alpha')).resolves.toContain('# alpha baseline');
    const store = await fixture.domainStore('alpha');
    const appliedHead = await store.readPublished();
    expect(appliedHead).not.toBe(interrupted.baseGeneration);
    expect(await store.inspectOperation(interrupted.publishOperationId!))
      .toMatchObject({ kind: 'root_publish', status: 'completed' });

    const restarted = await fixture.service();
    const result = await restarted.submitEdit(edit.editId);
    expect(result).toMatchObject({ kind: 'published', editId: edit.editId });
    expect(await store.readPublished()).toBe(appliedHead);
    expect(await store.history('content')).toHaveLength(2);
    expect(fixture.editRecord(edit.editId)).toMatchObject({ status: 'published', poolViewId: expect.any(String) });
    expect((await fixture.registry().snapshot()).currentView!.viewId).not.toBe(oldView.viewId);
    await expect(restarted.loadPublished('alpha')).resolves.toContain('# applied before receipt');
  }, DOMAIN_TEST_TIMEOUT_MS);

  it.each([
    'intent', 'candidate', 'publish-intent', 'commit-fact',
    'view-intent', 'view-receipt', 'business-receipt',
  ] as const)('resumes the same import after %s without a second member or content publish', async point => {
    fixture = await createDomainWriteFixture({ names: ['alpha'], enableWrites: true });
    const operationId = `recovery-import-${point}`;
    const source = fixture.source('gamma', `# imported after ${point}`);
    const input = { name: 'gamma', source, operationId, basis: domainBasis };
    const fault: Fault = { fired: false, point };
    const faulty = await fixture.service({
      fsFactory: routingCrashFs(fixture, fault, importMatcher(point, operationId)),
    });
    await expect(faulty.importSkill(input)).rejects.toThrow(`injected ${point} crash`);
    expect(fault.fired).toBe(true);
    expect(fixture.importRecord(operationId).operationId).toBe(operationId);
    expect((await fixture.registry().snapshot()).members.filter(member => member.name === 'gamma')).toHaveLength(1);

    const publicWasAdvanced = point === 'view-receipt' || point === 'business-receipt';
    const observer = await fixture.service();
    if (publicWasAdvanced) {
      await expect(observer.loadPublished('gamma')).resolves.toContain(`# imported after ${point}`);
    } else {
      expect(await fixture.member('gamma')).toMatchObject({ state: 'preparing' });
      await expect(observer.readPublished('gamma')).rejects.toMatchObject({ kind: 'not_found' });
    }

    const restarted = await fixture.service();
    const recovered = await restarted.importSkill(input);
    expect(recovered.kind).toBe('published');
    expect(fixture.importRecord(operationId)).toMatchObject({
      schema: 2, status: 'completed', publishOperationId: operationId,
      result: { kind: 'published' },
    });
    expect(await fixture.member('gamma')).toMatchObject({ state: 'active' });
    await expect(restarted.loadPublished('gamma')).resolves.toBe(domainSkillMd('gamma', `# imported after ${point}`));
    const store = await fixture.domainStore('gamma');
    const head = await store.readPublished();
    expect(await store.inspectOperation(operationId)).toMatchObject({ kind: 'root_publish', status: 'completed' });
    expect(await store.history('content')).toHaveLength(1);
    await expect(restarted.importSkill(input)).resolves.toEqual(recovered);
    expect(await store.readPublished()).toBe(head);
    expect((await fixture.registry().snapshot()).members.filter(member => member.name === 'gamma')).toHaveLength(1);
  }, DOMAIN_TEST_TIMEOUT_MS);
});
