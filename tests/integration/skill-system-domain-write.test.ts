/** Real SkillSystem ↔ VersionStore business-write wiring; module tests own validation/lifecycle matrices. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { cleanupTempDir } from '../utils/temp.js';
import {
  createDomainWriteFixture,
  DOMAIN_TEST_TIMEOUT_MS,
  domainBasis,
  domainFsFactory,
  domainSkillMd,
  type DomainWriteFixture,
} from './helpers/skill-system-real-fixture.js';

describe('Phase 2337 integration: domain writes with real VersionStore', () => {
  let fixture: DomainWriteFixture;
  beforeAll(async () => {
    fixture = await createDomainWriteFixture({
      names: ['alpha', 'beta'], enableWrites: true, legacyCancelledEdit: true,
    });
  }, DOMAIN_TEST_TIMEOUT_MS * 2);
  afterAll(async () => {
    if (fixture !== undefined) await cleanupTempDir(fixture.root);
  });

  it('integration: real edit/import advances readable views and attributes root publications', async () => {
    const svc = await fixture.service();
    const oldView = (await fixture.registry().snapshot()).currentView!;
    const edit = await svc.beginEdit({
      skillName: 'alpha', requestId: 'integration-write-edit-alpha', basis: domainBasis,
    });
    fs.writeFileSync(path.join(edit.path, 'SKILL.md'), domainSkillMd('alpha', '# integration real edit'));
    await expect(svc.submitEdit(edit.editId)).resolves.toMatchObject({ kind: 'published', editId: edit.editId });
    const imported = await svc.importSkill({
      name: 'gamma', source: fixture.source('gamma', '# integration real import'),
      operationId: 'integration-write-import-gamma', basis: domainBasis,
    });
    expect(imported.kind).toBe('published');
    const view = (await fixture.registry().snapshot()).currentView!;
    expect(view.viewId).not.toBe(oldView.viewId);
    expect(view.members.map(member => member.name).sort()).toEqual(['alpha', 'beta', 'gamma']);
    const alphaStore = await fixture.domainStore('alpha');
    expect(await alphaStore.inspectOperation(`edit-publish-${edit.editId}`)).toMatchObject({
      kind: 'root_publish', status: 'completed',
    });
    const gammaStore = await fixture.domainStore('gamma');
    expect(await gammaStore.inspectOperation('integration-write-import-gamma')).toMatchObject({
      kind: 'root_publish', status: 'completed', result: { kind: 'published' },
    });
    const restarted = await fixture.service();
    await expect(restarted.loadPublished('alpha')).resolves.toBe(domainSkillMd('alpha', '# integration real edit'));
    await expect(restarted.loadPublished('gamma')).resolves.toBe(domainSkillMd('gamma', '# integration real import'));
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('integration: different real domains complete while another root publish is outside registry locks', async () => {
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
    const first = await firstService.beginEdit({
      skillName: 'alpha', requestId: 'integration-independent-alpha', basis: domainBasis,
    });
    const second = await secondService.beginEdit({
      skillName: 'beta', requestId: 'integration-independent-beta', basis: domainBasis,
    });
    fs.writeFileSync(path.join(first.path, 'SKILL.md'), domainSkillMd('alpha', '# integration independent alpha'));
    fs.writeFileSync(path.join(second.path, 'SKILL.md'), domainSkillMd('beta', '# integration independent beta'));
    const pending = firstService.submitEdit(first.editId);
    await claimed;
    await expect(secondService.submitEdit(second.editId)).resolves.toMatchObject({ kind: 'published' });
    release();
    await expect(pending).resolves.toMatchObject({ kind: 'published' });
    await expect(secondService.loadPublished('alpha')).resolves.toContain('# integration independent alpha');
    await expect(secondService.loadPublished('beta')).resolves.toContain('# integration independent beta');
  }, DOMAIN_TEST_TIMEOUT_MS);

  it('integration: domain request/operation IDs cannot reuse cancelled legacy protocol identities', async () => {
    const svc = await fixture.service();
    await expect(svc.beginEdit({
      skillName: 'alpha', requestId: 'step-g-legacy-alpha', basis: domainBasis,
    })).rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(svc.importSkill({
      name: 'alpha', source: fixture.source('alpha', '# cross protocol reuse'),
      operationId: 'step-g-legacy-alpha', basis: domainBasis,
    })).rejects.toMatchObject({ kind: 'invalid_argument' });
  }, DOMAIN_TEST_TIMEOUT_MS);
});
