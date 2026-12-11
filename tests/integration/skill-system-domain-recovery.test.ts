/** Real SkillSystem ↔ VersionStore recovery wiring; the module suite owns the full crash matrix. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { skillEditId } from '../../src/foundation/skill-system/edit-store.js';
import { cleanupTempDir } from '../utils/temp.js';
import {
  createDomainWriteFixture,
  DOMAIN_TEST_TIMEOUT_MS,
  domainBasis,
  domainFsFactory,
  domainSkillMd,
  type DomainWriteFixture,
} from './helpers/skill-system-real-fixture.js';

function routingCrashFs(
  fixture: DomainWriteFixture,
  match: (relative: string, content: string) => boolean,
): (baseDir: string) => FileSystem {
  let fired = false;
  return baseDir => {
    const inner = domainFsFactory(baseDir);
    if (path.resolve(baseDir) !== path.resolve(fixture.binding.routingDir)) return inner;
    return new Proxy(inner, {
      get(object, property, receiver) {
        const value = Reflect.get(object, property, receiver) as unknown;
        if (property !== 'writeAtomic' || typeof value !== 'function') return value;
        return async (relative: string, content: string) => {
          if (!fired && match(relative, content)) {
            fired = true;
            await value.apply(object, [relative, content]);
            throw new Error('injected integration recovery crash after durable write');
          }
          return value.apply(object, [relative, content]) as unknown;
        };
      },
    });
  };
}

describe('Phase 2337 integration: domain write recovery with real VersionStore', () => {
  let fixture: DomainWriteFixture;
  let alphaEdits = 0;
  const firstRequestId = 'integration-recovery-first-write';

  beforeAll(async () => {
    fixture = await createDomainWriteFixture({ names: ['alpha'], enableWrites: true });
  }, DOMAIN_TEST_TIMEOUT_MS * 2);
  afterAll(async () => {
    if (fixture !== undefined) await cleanupTempDir(fixture.root);
  });

  it('integration: first-write persists the durable boundary before real domain creation', async () => {
    const editId = skillEditId(firstRequestId);
    const faulty = await fixture.service({
      fsFactory: routingCrashFs(fixture, (relative, content) => relative === 'domains.json'
        && (JSON.parse(content) as { firstWriteIntent?: unknown }).firstWriteIntent !== undefined),
    });
    await expect(faulty.beginEdit({ skillName: 'alpha', requestId: firstRequestId, basis: domainBasis }))
      .rejects.toThrow('injected integration recovery crash');
    expect((await fixture.registry().snapshot()).firstWriteIntent).toMatchObject({
      requestId: firstRequestId, operationKind: 'edit', operationId: `edit-publish-${editId}`,
    });
    await expect(fixture.migration().rollback({ binding: fixture.binding, migrationId: fixture.migrationId }))
      .rejects.toMatchObject({ kind: 'conflict' });
    const restarted = await fixture.service();
    const edit = await restarted.beginEdit({ skillName: 'alpha', requestId: firstRequestId, basis: domainBasis });
    fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', '# integration first write'));
    await expect(restarted.submitEdit(editId)).resolves.toMatchObject({ kind: 'published', editId });
    alphaEdits += 1;
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('integration: edit commit-fact recovery reuses the real root-publish operation', async () => {
    const requestId = 'integration-recovery-edit-commit-fact';
    const edit = await (await fixture.service()).beginEdit({ skillName: 'alpha', requestId, basis: domainBasis });
    fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', '# integration commit fact'));
    const faulty = await fixture.service({
      fsFactory: routingCrashFs(fixture, (relative, content) => {
        if (relative !== `edits/${edit.editId}.json`) return false;
        const record = JSON.parse(content) as { publishedVersion?: unknown; viewIntent?: unknown };
        return typeof record.publishedVersion === 'string' && record.viewIntent === undefined;
      }),
    });
    await expect(faulty.submitEdit(edit.editId)).rejects.toThrow('injected integration recovery crash');
    const record = fixture.editRecord(edit.editId);
    const store = await fixture.domainStore('alpha');
    const applied = await store.readPublished();
    const history = await store.history('content');
    expect(history).toHaveLength(1 + alphaEdits + 1);
    expect(await store.inspectOperation(record.publishOperationId!))
      .toMatchObject({ kind: 'root_publish', status: 'completed' });
    expect((await fixture.registry().snapshot()).firstWriteIntent?.requestId).toBe(firstRequestId);
    const restarted = await fixture.service();
    await expect(restarted.submitEdit(edit.editId)).resolves.toMatchObject({ kind: 'published', editId: edit.editId });
    await expect(store.readPublished()).resolves.toBe(applied);
    await expect(store.history('content')).resolves.toEqual(history);
    alphaEdits += 1;
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('integration: an applied real publish survives its audit receipt failure', async () => {
    const requestId = 'integration-recovery-publish-receipt';
    const edit = await (await fixture.service()).beginEdit({ skillName: 'alpha', requestId, basis: domainBasis });
    fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', '# integration applied receipt'));
    const oldView = (await fixture.registry().snapshot()).currentView!;
    let fired = false;
    const failingAudit: AuditLog = {
      ...fixture.audit,
      write(type, ...columns) {
        fixture.audit.write(type, ...columns);
        if (!fired && type === 'snapshot_version_published') {
          fired = true;
          throw new Error('injected integration receipt failure');
        }
      },
    };
    const faulty = await fixture.service({ audit: failingAudit });
    await expect(faulty.submitEdit(edit.editId)).rejects.toThrow('version-store audit failed');
    expect(fired).toBe(true);
    expect((await fixture.registry().snapshot()).currentView).toEqual(oldView);
    const store = await fixture.domainStore('alpha');
    const applied = await store.readPublished();
    const history = await store.history('content');
    expect(history).toHaveLength(1 + alphaEdits + 1);
    const restarted = await fixture.service();
    await expect(restarted.submitEdit(edit.editId)).resolves.toMatchObject({ kind: 'published', editId: edit.editId });
    await expect(store.readPublished()).resolves.toBe(applied);
    await expect(store.history('content')).resolves.toEqual(history);
    await expect(restarted.loadPublished('alpha')).resolves.toContain('# integration applied receipt');
    alphaEdits += 1;
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('integration: import commit-fact recovery creates one real domain and one root publication', async () => {
    const operationId = 'integration-recovery-import-commit-fact';
    const input = {
      name: 'gamma', source: fixture.source('gamma', '# integration imported'), operationId, basis: domainBasis,
    };
    const faulty = await fixture.service({
      fsFactory: routingCrashFs(fixture, (relative, content) => {
        if (!relative.startsWith('imports/')) return false;
        const record = JSON.parse(content) as { operationId?: string; publishedVersion?: unknown; viewIntent?: unknown };
        return record.operationId === operationId
          && typeof record.publishedVersion === 'string' && record.viewIntent === undefined;
      }),
    });
    await expect(faulty.importSkill(input)).rejects.toThrow('injected integration recovery crash');
    const store = await fixture.domainStore('gamma');
    const applied = await store.readPublished();
    expect(await store.history('content')).toHaveLength(1);
    const restarted = await fixture.service();
    await expect(restarted.importSkill(input)).resolves.toMatchObject({ kind: 'published' });
    await expect(store.readPublished()).resolves.toBe(applied);
    expect(await store.history('content')).toHaveLength(1);
    expect((await fixture.registry().snapshot()).members.filter(member => member.name === 'gamma')).toHaveLength(1);
    await expect(restarted.loadPublished('gamma')).resolves.toContain('# integration imported');
  }, DOMAIN_TEST_TIMEOUT_MS);
});
