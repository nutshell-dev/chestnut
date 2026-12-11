/** Phase 2336 Step G: domain routing, member lifecycle and real PoolView writes. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { skillEditId } from '../../../src/foundation/skill-system/edit-store.js';
import { cleanupTempDir } from '../../utils/temp.js';
import { treeFact } from '../version-store/suite/helpers/repository-fixture.js';
import {
  createModuleFixture,
  DOMAIN_TEST_TIMEOUT_MS,
  domainBasis,
  domainFsFactory,
  domainSkillMd,
  type ModuleFixture,
} from './module-fixture.js';

describe('Phase 2336 Step G domain writes', () => {
  let fixture: ModuleFixture;

  afterEach(async () => {
    if (fixture !== undefined) await cleanupTempDir(fixture.root);
  });

  it('keeps every write closed by default and still permits rollback after enable alone', async () => {
    fixture = await createModuleFixture({ names: ['alpha'] });
    const stateArchive = fixture.migrationRecord().legacy.stateArchive;
    const before = treeFact(stateArchive);
    const svc = await fixture.service();
    const source = fixture.source('beta');

    await expect(svc.beginEdit({ skillName: 'alpha', requestId: 'closed-begin', basis: domainBasis }))
      .rejects.toMatchObject({ kind: 'migration_blocked' });
    await expect(svc.importSkill({ name: 'beta', source, operationId: 'closed-import', basis: domainBasis }))
      .rejects.toMatchObject({ kind: 'migration_blocked' });
    await expect(svc.submitEdit(skillEditId('closed-begin'))).rejects.toThrow('writes remain disabled');
    await expect(svc.retryEdit({ editId: skillEditId('closed-begin'), requestId: 'closed-retry' }))
      .rejects.toThrow('writes remain disabled');
    await expect(svc.cancelEdit(skillEditId('closed-begin'))).rejects.toThrow('writes remain disabled');
    expect(treeFact(stateArchive)).toBe(before);
    expect((await fixture.registry().snapshot()).writesEnabled).not.toBe(true);
    expect((await fixture.registry().snapshot()).firstWriteIntent).toBeUndefined();
    expect(fs.existsSync(path.join(fixture.binding.routingDir, 'edits'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.binding.routingDir, 'imports'))).toBe(false);

    const enabled = await fixture.migration().enableWrites({
      binding: fixture.binding, migrationId: fixture.migrationId,
    });
    expect(enabled.writeEnableIntent).toBeDefined();
    expect((await fixture.registry().snapshot()).writesEnabled).toBe(true);
    // Enablement itself is not a business write; only the first-write intent closes rollback.
    await expect(fixture.migration().rollback({ binding: fixture.binding, migrationId: fixture.migrationId }))
      .resolves.toMatchObject({ state: 'verified' });
    expect((await fixture.registry().snapshot()).writesEnabled).toBe(false);
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('persists independent edit/import schemas, publishes content before an atomic readable view, and uses opaque tokens', async () => {
    fixture = await createModuleFixture({ names: ['alpha'], enableWrites: true });
    const stateArchive = fixture.migrationRecord().legacy.stateArchive;
    const archiveBefore = treeFact(stateArchive);
    const svc = await fixture.service();
    const oldView = (await fixture.registry().snapshot()).currentView!;
    const oldBody = await svc.loadPublished('alpha');

    const edit = await svc.beginEdit({ skillName: 'alpha', requestId: 'domain-edit-alpha', basis: domainBasis });
    expect(edit.base).toMatch(/^skill-version-v1\./);
    expect(edit.path.endsWith(`${path.sep}content`)).toBe(true);
    expect(fs.existsSync(path.join(edit.path, 'SKILL.md'))).toBe(true);
    const intent = fixture.editRecord(edit.editId);
    expect(intent).toMatchObject({
      schema: 2,
      skillName: 'alpha',
      status: 'editing',
      publishOperationId: `edit-publish-${edit.editId}`,
    });
    expect(intent.baseGeneration).toBe(intent.base);
    expect(intent.base).not.toBe(edit.base);
    expect(intent.repositoryDir.startsWith(`${fixture.domainParent}${path.sep}`)).toBe(true);
    expect((await fixture.registry().snapshot()).firstWriteIntent).toMatchObject({
      requestId: 'domain-edit-alpha', operationKind: 'edit', operationId: intent.publishOperationId,
    });
    expect(fixture.events.some(event => event[0] === 'skill_domain_transition'
      && event.includes('action=enable_writes'))).toBe(true);
    expect(fixture.events.some(event => event[0] === 'skill_domain_transition'
      && event.includes('action=first_write_intent'))).toBe(true);

    fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', '# alpha domain v2'));
    const edited = await svc.submitEdit(edit.editId);
    expect(edited).toMatchObject({ kind: 'published', editId: edit.editId });
    if (edited.kind !== 'published') throw new Error('edit was not published');
    expect(edited.version).toMatch(/^skill-version-v1\./);
    const afterEdit = fixture.editRecord(edit.editId);
    expect(afterEdit).toMatchObject({ status: 'published', version: afterEdit.publishedVersion });
    const editView = (await fixture.registry().snapshot()).currentView!;
    expect(editView.viewId).not.toBe(oldView.viewId);
    expect(editView.epoch).toBeGreaterThan(oldView.epoch);
    expect(editView.members.find(member => member.name === 'alpha')?.version).toBe(afterEdit.publishedVersion);
    await expect(svc.loadPublished('alpha')).resolves.toBe(domainSkillMd('alpha', '# alpha domain v2'));
    await expect(svc.loadPublished('alpha')).resolves.not.toBe(oldBody);

    const imported = await svc.importSkill({
      name: 'beta', source: fixture.source('beta', '# beta new member'),
      operationId: 'domain-import-beta', basis: domainBasis,
    });
    expect(imported.kind).toBe('published');
    if (imported.kind !== 'published') throw new Error('import was not published');
    expect(imported.version).toMatch(/^skill-version-v1\./);
    expect(fixture.importRecord('domain-import-beta')).toMatchObject({
      schema: 2, status: 'completed', publishOperationId: 'domain-import-beta',
      result: { kind: 'published' },
    });
    expect(await fixture.member('beta')).toMatchObject({ name: 'beta', state: 'active' });
    const finalView = (await fixture.registry().snapshot()).currentView!;
    expect(finalView.members.map(member => member.name).sort()).toEqual(['alpha', 'beta']);
    expect(finalView.members.find(member => member.name === 'beta')?.version)
      .toBe(fixture.importRecord('domain-import-beta').publishedVersion);
    await expect(svc.loadPublished('beta')).resolves.toBe(domainSkillMd('beta', '# beta new member'));
    await expect(svc.formatPublishedForContext()).resolves.toContain('beta: beta description');

    const exported = path.join(fixture.root, 'fixed-export');
    await svc.exportSkillVersion({ name: 'alpha', version: edited.version, destination: exported });
    expect(fs.readFileSync(path.join(exported, 'SKILL.md'), 'utf8'))
      .toBe(domainSkillMd('alpha', '# alpha domain v2'));
    expect(treeFact(stateArchive)).toBe(archiveBefore);
    expect(fs.lstatSync(fixture.binding.stateDir).isFile()).toBe(true);
    expect(fs.lstatSync(fixture.binding.repositoryDir).isFile()).toBe(true);
    expect(fs.lstatSync(fixture.binding.workspaceParent).isFile()).toBe(true);
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('retains an invalid saved candidate without advancing the real public view', async () => {
    fixture = await createModuleFixture({ names: ['alpha'], enableWrites: true });
    const svc = await fixture.service();
    const before = (await fixture.registry().snapshot()).currentView!;
    const edit = await svc.beginEdit({ skillName: 'alpha', requestId: 'invalid-domain-candidate', basis: domainBasis });
    fs.rmSync(path.join(edit.path, 'SKILL.md'));

    await expect(svc.submitEdit(edit.editId)).rejects.toMatchObject({ kind: 'invalid_argument' });
    const saved = fixture.editRecord(edit.editId);
    expect(saved.status).toBe('saved');
    expect(saved.candidate).toEqual(expect.any(String));
    expect(saved.publishStarted).toBe(false);
    expect((await fixture.registry().snapshot()).currentView).toEqual(before);
    await expect(svc.loadPublished('alpha')).resolves.toContain('# alpha baseline');
    expect(fixture.events.some(event => event[0] === 'skill_version_edit_validation_failed')).toBe(true);
    await expect(svc.cancelEdit(edit.editId)).resolves.toMatchObject({ status: 'cancelled' });
    expect(fixture.editRecord(edit.editId).candidate).toBe(saved.candidate);
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('rejects a saved candidate with a non-content root directory', async () => {
    fixture = await createModuleFixture({ names: ['alpha'], enableWrites: true });
    const svc = await fixture.service();
    const before = (await fixture.registry().snapshot()).currentView!;
    const edit = await svc.beginEdit({ skillName: 'alpha', requestId: 'domain-root-scope', basis: domainBasis });
    fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', '# in scope'));
    fs.mkdirSync(path.join(edit.path, '..', 'rogue'));
    fs.writeFileSync(path.join(edit.path, '..', 'rogue', 'SKILL.md'), domainSkillMd('rogue', '# outside content'));

    await expect(svc.submitEdit(edit.editId)).rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(fixture.editRecord(edit.editId)).toMatchObject({ status: 'saved', publishStarted: false });
    expect(fixture.editRecord(edit.editId).candidate).toEqual(expect.any(String));
    expect((await fixture.registry().snapshot()).currentView).toEqual(before);
    await expect(svc.loadPublished('alpha')).resolves.toContain('# alpha baseline');
    await expect(svc.cancelEdit(edit.editId)).resolves.toMatchObject({ status: 'cancelled' });
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('linearizes a concurrent new-name import and keeps active-name import update semantics', async () => {
    fixture = await createModuleFixture({ names: ['alpha'], enableWrites: true });
    let releaseFirst!: () => void;
    const firstMayContinue = new Promise<void>(resolve => { releaseFirst = resolve; });
    let signalIntent!: () => void;
    const intentPersisted = new Promise<void>(resolve => { signalIntent = resolve; });
    let armed = true;
    const gatedFs = (baseDir: string): FileSystem => {
      const inner = domainFsFactory(baseDir);
      if (path.resolve(baseDir) !== path.resolve(fixture.binding.routingDir)) return inner;
      return new Proxy(inner, {
        get(object, property, receiver) {
          const value = Reflect.get(object, property, receiver) as unknown;
          if (property !== 'writeAtomic' || typeof value !== 'function') return value;
          return async (relative: string, content: string) => {
            const result = await value.apply(object, [relative, content]) as unknown;
            if (armed && relative.startsWith('imports/')) {
              const record = JSON.parse(content) as { operationId?: string };
              if (record.operationId === 'new-name-first') {
                armed = false;
                signalIntent();
                await firstMayContinue;
              }
            }
            return result;
          };
        },
      });
    };
    const firstService = await fixture.service({ fsFactory: gatedFs });
    const secondService = await fixture.service();
    const first = firstService.importSkill({
      name: 'gamma', source: fixture.source('gamma', '# gamma winner'),
      operationId: 'new-name-first', basis: domainBasis,
    });
    await intentPersisted;
    expect(await fixture.member('gamma')).toMatchObject({ state: 'preparing' });
    await expect(secondService.importSkill({
      name: 'gamma', source: fixture.source('gamma', '# gamma loser'),
      operationId: 'new-name-second', basis: domainBasis,
    })).rejects.toThrow();
    releaseFirst();
    await expect(first).resolves.toMatchObject({ kind: 'published' });
    expect((await fixture.registry().snapshot()).members.filter(member => member.name === 'gamma')).toHaveLength(1);
    await expect(secondService.loadPublished('gamma')).resolves.toContain('# gamma winner');
    await expect(secondService.importSkill({
      name: 'gamma', source: fixture.source('gamma', '# active import update'),
      operationId: 'new-name-active-update', basis: domainBasis,
    })).resolves.toMatchObject({ kind: 'published' });
    await expect(secondService.loadPublished('gamma')).resolves.toContain('# active import update');
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('retires and recreates with fresh IDs while old opaque references remain fixed, then forbids rollback', async () => {
    fixture = await createModuleFixture({ names: ['alpha'], enableWrites: true });
    const svc = await fixture.service();
    const oldMember = await fixture.member('alpha');
    const oldPublished = await svc.readPublished('alpha');
    const oldBody = await svc.loadPublished('alpha');
    const writer = fixture.writer();
    const retiredView = await writer.retireMember({ name: 'alpha', operationId: 'retire-alpha-generation' });
    expect(retiredView.members.some(member => member.skillId === oldMember.skillId)).toBe(false);
    await expect(svc.readPublished('alpha')).rejects.toMatchObject({ kind: 'not_found' });

    const recreated = await svc.importSkill({
      name: 'alpha', source: fixture.source('alpha', '# alpha replacement generation'),
      operationId: 'recreate-alpha-generation', basis: domainBasis,
    });
    expect(recreated.kind).toBe('published');
    const newMember = await fixture.member('alpha');
    expect(newMember.skillId).not.toBe(oldMember.skillId);
    expect(newMember.domainId).not.toBe(oldMember.domainId);
    expect((await fixture.registry().snapshot()).members.find(member => member.skillId === oldMember.skillId))
      .toMatchObject({ state: 'retired' });
    await expect(svc.loadPublished('alpha')).resolves.toContain('# alpha replacement generation');

    const oldExport = path.join(fixture.root, 'old-generation-export');
    await svc.exportSkillVersion({ name: 'alpha', version: oldPublished.sourceVersion, destination: oldExport });
    expect(fs.readFileSync(path.join(oldExport, 'SKILL.md'), 'utf8')).toBe(oldBody);
    // Enable replay remains idempotent after business writes and does not compare new heads to the baseline.
    await expect(fixture.migration().enableWrites({ binding: fixture.binding, migrationId: fixture.migrationId }))
      .resolves.toMatchObject({ state: 'cutover_read' });
    await expect(fixture.migration().rollback({ binding: fixture.binding, migrationId: fixture.migrationId }))
      .rejects.toThrow('rollback is forbidden after first domain write intent');
    expect((await fixture.registry().snapshot()).migrationRoute?.migrationId).toBe(fixture.migrationId);
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('lets different domains complete after another root publish is confirmed outside registry locks', async () => {
    fixture = await createModuleFixture({ names: ['alpha', 'beta'], enableWrites: true });
    let release!: () => void;
    let signal!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const claimed = new Promise<void>(resolve => { signal = resolve; });
    let armed = true;
    const gatedFs = (baseDir: string): FileSystem => {
      const inner = domainFsFactory(baseDir);
      return new Proxy(inner, {
        get(object, property, receiver) {
          const value = Reflect.get(object, property, receiver) as unknown;
          if (property !== 'writeAtomic' || typeof value !== 'function') return value;
          return async (relative: string, content: string) => {
            const result = await value.apply(object, [relative, content]) as unknown;
            if (armed && relative.startsWith('edits/') && content.includes('"publishedVersion"')) {
              armed = false;
              signal();
              await gate;
            }
            return result;
          };
        },
      });
    };
    const firstService = await fixture.service({ fsFactory: gatedFs });
    const secondService = await fixture.service();
    const first = await firstService.beginEdit({ skillName: 'alpha', requestId: 'independent-alpha', basis: domainBasis });
    const second = await secondService.beginEdit({ skillName: 'beta', requestId: 'independent-beta', basis: domainBasis });
    fs.writeFileSync(path.join(first.path, 'SKILL.md'), domainSkillMd('alpha', '# independent alpha'));
    fs.writeFileSync(path.join(second.path, 'SKILL.md'), domainSkillMd('beta', '# independent beta'));
    const pending = firstService.submitEdit(first.editId);
    await claimed;
    await expect(secondService.submitEdit(second.editId)).resolves.toMatchObject({ kind: 'published' });
    release();
    await expect(pending).resolves.toMatchObject({ kind: 'published' });
    await expect(secondService.loadPublished('alpha')).resolves.toContain('# independent alpha');
    await expect(secondService.loadPublished('beta')).resolves.toContain('# independent beta');
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('Phase 2336 Step G 域路由对照：同基准仍由整根 CAS 决出先到者', async () => {
    fixture = await createModuleFixture({ names: ['alpha'], enableWrites: true });
    const svc = await fixture.service();
    const first = await svc.beginEdit({ skillName: 'alpha', requestId: 'domain-concurrent-a', basis: domainBasis });
    const second = await svc.beginEdit({ skillName: 'alpha', requestId: 'domain-concurrent-b', basis: domainBasis });
    expect(second.base).toBe(first.base);
    fs.writeFileSync(path.join(first.path, 'SKILL.md'), domainSkillMd('alpha', '# domain first'));
    fs.writeFileSync(path.join(second.path, 'SKILL.md'), domainSkillMd('alpha', '# domain second'));
    expect((await svc.submitEdit(first.editId)).kind).toBe('published');
    const conflict = await svc.submitEdit(second.editId);
    expect(conflict.kind).toBe('conflict');
    expect(fixture.editRecord(second.editId).candidate).not.toBeNull();
    expect(fixture.editRecord(second.editId).baseGeneration).toBe(fixture.editRecord(first.editId).baseGeneration);
    expect(await svc.loadPublished('alpha')).toContain('# domain first');
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('replays exact operation/request IDs and rejects drift or cross-protocol reuse', async () => {
    fixture = await createModuleFixture({ names: ['alpha'], enableWrites: true });
    const svc = await fixture.service();
    const edit = await svc.beginEdit({ skillName: 'alpha', requestId: 'domain-replay-edit', basis: domainBasis });
    await expect(svc.beginEdit({ skillName: 'alpha', requestId: 'domain-replay-edit', basis: domainBasis }))
      .resolves.toEqual(edit);
    await expect(svc.beginEdit({ skillName: 'alpha', requestId: 'domain-replay-edit', basis: { ...domainBasis, reason: 'drift' } }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });

    const input = {
      name: 'alpha', source: fixture.source('alpha', '# replayed import'),
      operationId: 'domain-replay-import', basis: domainBasis,
    };
    const published = await svc.importSkill(input);
    expect(published.kind).toBe('published');
    await expect(svc.importSkill(input)).resolves.toEqual(published);
    await expect(svc.importSkill({ ...input, basis: { ...domainBasis, reason: 'drift' } }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
  }, DOMAIN_TEST_TIMEOUT_MS);
});
