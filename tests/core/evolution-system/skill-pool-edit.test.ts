import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import {
  createSkillPoolEdit,
  type SkillPoolEdit,
} from '../../../src/core/evolution-system/skill-pool-edit.js';
import {
  createSkillPool,
  type SkillPool,
} from '../../../src/core/evolution-system/skill-pool.js';
import { SkillVersionError, type SkillEditHandle } from '../../../src/core/evolution-system/version-types.js';
import { REAL_VERSION_STORE_ACCESS } from '../../../src/core/evolution-system/version-store-access.js';
import { VersionStoreError } from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir } from '../../utils/temp.js';
import {
  createVersionStoreWorld,
  type VersionStoreWorld,
} from './doubles/version-store-world.js';

describe('SkillPoolEdit', () => {
  let root: string;
  let poolDir: string;
  let pool: SkillPool;
  let editor: SkillPoolEdit;
  let world: VersionStoreWorld;
  let events: ReturnType<typeof makeAudit>['events'];
  let sourceCounter: number;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-pool-edit-module-');
    poolDir = path.join(root, 'pool');
    world = createVersionStoreWorld();
    const { audit, events: recorded } = makeAudit();
    events = recorded;
    sourceCounter = 0;
    const options = {
      poolDir,
      versionStoreRoot: root,
      rosterPath: path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json'),
      fsFactory: (dir: string) => createNoFsyncFileSystem(dir),
      audit,
    };
    pool = createSkillPool({ ...options, versionStore: world.access() });
    editor = createSkillPoolEdit({ ...options, pool });
  });

  async function source(name: string, body = `# ${name} initial\n`): Promise<string> {
    const sourceDir = path.join(root, `source-${sourceCounter++}-${name}`);
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} description\n---\n${body}`);
    return sourceDir;
  }

  async function createSkill(name = 'alpha', note: string | null = null): Promise<void> {
    await pool.createSkill({ name, sourceDir: await source(name), note });
  }

  async function change(handle: SkillEditHandle, name: string, body: string): Promise<void> {
    await fs.writeFile(path.join(handle.path, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} description\n---\n${body}`);
  }

  async function caught(promise: Promise<unknown>): Promise<SkillVersionError> {
    const error = await promise.catch((value: unknown) => value);
    expect(error).toBeInstanceOf(SkillVersionError);
    return error as SkillVersionError;
  }

  const editPublishCalls = () => world.calls.filter(call => call.method === 'publishRoot'
    && call.operationId?.startsWith('edit-publish-') === true);

  it('begins an edit on an existing skill and exposes a writable content directory', async () => {
    await createSkill();
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    expect((await fs.stat(handle.path)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(handle.path, 'SKILL.md'), 'utf8')).toContain('# alpha initial');
    await expect(editor.editStatus(handle.editId)).resolves.toEqual({
      editId: handle.editId, skillName: 'alpha', status: 'editing', base: handle.base,
      candidate: null, version: null, current: null,
    });
  });

  it('keeps unpublished workspace changes invisible to pool readers', async () => {
    await createSkill();
    const published = await pool.readPublished('alpha');
    const original = await pool.loadPublished('alpha');
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    await change(handle, 'alpha', '# unpublished candidate\n');

    expect(await fs.readFile(path.join(handle.path, 'SKILL.md'), 'utf8')).toContain('# unpublished candidate');
    await expect(pool.readPublished('alpha')).resolves.toEqual(published);
    await expect(pool.loadPublished('alpha')).resolves.toBe(original);
    expect(original).not.toContain('# unpublished candidate');
    await expect(pool.list()).resolves.toEqual(['alpha']);
  });

  it('exports the published bytes after the real repository worktree is cleared', async () => {
    const realPool = createSkillPool({
      poolDir,
      versionStoreRoot: root,
      rosterPath: path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json'),
      fsFactory: dir => createNoFsyncFileSystem(dir),
      audit: makeAudit().audit,
      versionStore: REAL_VERSION_STORE_ACCESS,
    });
    const sourceDir = await source('alpha', '# published after worktree clear\n');
    const publishedBytes = await fs.readFile(path.join(sourceDir, 'SKILL.md'), 'utf8');
    const { version } = await realPool.createSkill({ name: 'alpha', sourceDir, note: null });
    const repositoryDir = path.join(root, 'version-store', 'alpha', 'repository');
    for (const entry of await fs.readdir(repositoryDir)) {
      if (entry === '.git' || entry === '.version-store-repository.json') continue;
      await fs.rm(path.join(repositoryDir, entry), { recursive: true, force: true });
    }

    const destination = path.join(root, 'exported-after-worktree-clear');
    await realPool.exportPublished({ name: 'alpha', version, destination });

    await expect(fs.readFile(path.join(destination, 'SKILL.md'), 'utf8')).resolves.toBe(publishedBytes);
  });

  it('refuses to begin an edit on a skill that does not exist', async () => {
    const error = await caught(editor.beginEdit({ skillName: 'missing' }));
    expect(error.kind).toBe('not_found');
  });

  it('submits an edit and publishes the new version with the note', async () => {
    await createSkill();
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    await change(handle, 'alpha', '# alpha edited\n');
    const result = await editor.submitEdit({ editId: handle.editId, note: 'edit note' });
    expect(result.kind).toBe('published');
    if (result.kind !== 'published') throw new Error('expected published result');
    await expect(pool.loadPublished('alpha')).resolves.toContain('# alpha edited');
    const history = await editor.skillHistory('alpha');
    expect(history[0]).toMatchObject({ version: result.version, note: 'edit note' });
    await expect(editor.editStatus(handle.editId)).resolves.toMatchObject({
      status: 'published', version: result.version,
    });
  });

  it('submitting twice returns the first result without publishing again', async () => {
    await createSkill();
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    await change(handle, 'alpha', '# alpha idempotent\n');
    const first = await editor.submitEdit({ editId: handle.editId, note: 'once' });
    const second = await editor.submitEdit({ editId: handle.editId, note: 'once' });
    expect(second).toEqual(first);
    expect(editPublishCalls()).toHaveLength(1);
    expect(events.filter(event => event[0] === 'skill_version_edit_published')).toHaveLength(1);
  });

  it('a stale edit fails with conflict and keeps the candidate', async () => {
    await createSkill();
    const first = await editor.beginEdit({ skillName: 'alpha' });
    const stale = await editor.beginEdit({ skillName: 'alpha' });
    await change(first, 'alpha', '# first publication\n');
    await change(stale, 'alpha', '# stale candidate\n');
    const won = await editor.submitEdit({ editId: first.editId, note: 'first' });
    expect(won.kind).toBe('published');
    if (won.kind !== 'published') throw new Error('expected first publication');
    const conflict = await editor.submitEdit({ editId: stale.editId, note: 'stale' });
    expect(conflict).toMatchObject({
      kind: 'conflict', editId: stale.editId, base: stale.base, current: won.version,
      candidate: expect.any(String),
    });
    if (conflict.kind !== 'conflict') throw new Error('expected conflict');
    await expect(editor.editStatus(stale.editId)).resolves.toMatchObject({
      status: 'conflict', current: conflict.current, candidate: conflict.candidate,
    });
    await expect(pool.loadPublished('alpha')).resolves.toContain('# first publication');
  });

  it('an invalid candidate is not published and stays saved', async () => {
    await createSkill();
    const before = await pool.loadPublished('alpha');
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    await fs.rm(path.join(handle.path, 'SKILL.md'));
    const error = await caught(editor.submitEdit({ editId: handle.editId, note: null }));
    expect(error.kind).toBe('invalid_argument');
    await expect(editor.editStatus(handle.editId)).resolves.toMatchObject({
      status: 'saved', candidate: expect.any(String),
    });
    await expect(pool.loadPublished('alpha')).resolves.toBe(before);
    expect(events.some(event => event[0] === 'skill_version_edit_validation_failed')).toBe(true);
  });

  it('a no-change submit publishes nothing', async () => {
    await createSkill();
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    await expect(editor.submitEdit({ editId: handle.editId, note: null })).resolves.toEqual({
      kind: 'published', editId: handle.editId, version: handle.base,
    });
    expect(editPublishCalls()).toHaveLength(0);
  });

  it('an unconfirmed publish surfaces the failure without guessing success', async () => {
    await createSkill();
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    await change(handle, 'alpha', '# applied before receipt\n');
    let appliedVersion: string | null = null;
    world.faults.failAfterApply('publishRoot', applied => {
      appliedVersion = applied.version;
      return new VersionStoreError('backend_failure', 'injected publish receipt failure after apply', {
        context: {
          stage: 'publish_receipt', operationId: `edit-publish-${handle.editId}`, evidence: [],
          commit: { kind: 'applied', version: applied.version },
        },
      });
    });
    const error = await caught(editor.submitEdit({ editId: handle.editId, note: 'unconfirmed' }));
    expect(error.kind).toBe('store_error');
    expect(error.message).toContain('unconfirmed');
    expect(error.message).toContain('injected publish receipt failure after apply');
    await expect(editor.editStatus(handle.editId)).resolves.toMatchObject({
      status: 'published', version: appliedVersion,
    });
    world.assertNoPendingFaults();
  });

  it('editing a skill that is deleted fails with not_found', async () => {
    await createSkill();
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    await pool.deleteSkill('alpha');
    const error = await caught(editor.submitEdit({ editId: handle.editId, note: null }));
    expect(error.kind).toBe('not_found');
  });

  it('different skills edit independently', async () => {
    await createSkill('alpha');
    await createSkill('beta');
    const alpha = await editor.beginEdit({ skillName: 'alpha' });
    const beta = await editor.beginEdit({ skillName: 'beta' });
    await change(alpha, 'alpha', '# independent alpha\n');
    await change(beta, 'beta', '# independent beta\n');
    const results = await Promise.all([
      editor.submitEdit({ editId: alpha.editId, note: 'alpha edit' }),
      editor.submitEdit({ editId: beta.editId, note: 'beta edit' }),
    ]);
    expect(results.map(result => result.kind)).toEqual(['published', 'published']);
    await expect(pool.loadPublished('alpha')).resolves.toContain('# independent alpha');
    await expect(pool.loadPublished('beta')).resolves.toContain('# independent beta');
  });

  it('rejects malformed edit ids', async () => {
    for (const editId of ['', 'x', '.abc', 'alpha.']) {
      const error = await caught(editor.editStatus(editId));
      expect(error.kind).toBe('invalid_argument');
    }
  });

  it('history lists notes newest first and null for versions without a note', async () => {
    await createSkill('alpha', null);
    const first = await editor.beginEdit({ skillName: 'alpha' });
    await change(first, 'alpha', '# history one\n');
    await editor.submitEdit({ editId: first.editId, note: 'history one' });
    const second = await editor.beginEdit({ skillName: 'alpha' });
    await change(second, 'alpha', '# history two\n');
    await editor.submitEdit({ editId: second.editId, note: 'history two' });
    const history = await editor.skillHistory('alpha');
    expect(history).toHaveLength(3);
    expect(history.map(entry => entry.note)).toEqual(['history two', 'history one', null]);
    expect(history.every(entry => !Number.isNaN(Date.parse(entry.at)))).toBe(true);
  });
});
