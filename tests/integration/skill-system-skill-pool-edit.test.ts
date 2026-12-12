import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import {
  createSkillPoolEdit,
  type SkillPoolEdit,
} from '../../src/foundation/skill-system/skill-pool-edit.js';
import {
  createSkillPool,
  SKILL_CONTENT_PREFIX,
  type SkillPool,
} from '../../src/foundation/skill-system/skill-pool.js';
import { REAL_VERSION_STORE_ACCESS } from '../../src/foundation/skill-system/version-store-access.js';
import { makeAudit } from '../helpers/audit.js';
import { createTrackedTempDir } from '../utils/temp.js';

const TIMEOUT_MS = 60_000;

describe('Phase 2340 integration: skill pool edit with real VersionStore', () => {
  function subject(root: string): { pool: SkillPool; editor: SkillPoolEdit } {
    const { audit } = makeAudit();
    const options = {
      poolDir: path.join(root, 'pool'),
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
      audit,
    };
    const pool = createSkillPool({ ...options, versionStore: REAL_VERSION_STORE_ACCESS });
    return { pool, editor: createSkillPoolEdit({ ...options, pool }) };
  }

  async function createSkill(
    pool: SkillPool,
    root: string,
    name: string,
    note: string | null = null,
  ): Promise<void> {
    const sourceDir = path.join(root, `source-${name}`);
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} description\n---\n# ${name} initial\n`);
    await pool.createSkill({ name, sourceDir, note });
  }

  async function change(handle: { path: string }, name: string, body: string): Promise<void> {
    await fs.writeFile(path.join(handle.path, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} description\n---\n${body}`);
  }

  it('edit lifecycle survives a restart', async () => {
    const root = await createTrackedTempDir('skill-pool-edit-restart-');
    const initial = subject(root);
    await createSkill(initial.pool, root, 'alpha');
    const handle = await initial.editor.beginEdit({ skillName: 'alpha' });
    await change(handle, 'alpha', '# survives restart\n');
    const submitted = await initial.editor.submitEdit({ editId: handle.editId, note: 'restart note' });
    expect(submitted.kind).toBe('published');
    if (submitted.kind !== 'published') throw new Error('expected published result');

    const restarted = subject(root);
    await expect(restarted.editor.editStatus(handle.editId)).resolves.toMatchObject({
      editId: handle.editId, skillName: 'alpha', status: 'published', version: submitted.version,
    });
    await expect(restarted.pool.loadPublished('alpha')).resolves.toContain('# survives restart');
  }, TIMEOUT_MS);

  it('a real conflict keeps the retained candidate readable', async () => {
    const root = await createTrackedTempDir('skill-pool-edit-conflict-');
    const { pool, editor } = subject(root);
    await createSkill(pool, root, 'alpha');
    const first = await editor.beginEdit({ skillName: 'alpha' });
    const stale = await editor.beginEdit({ skillName: 'alpha' });
    await change(first, 'alpha', '# real winner\n');
    await change(stale, 'alpha', '# retained real candidate\n');
    const won = await editor.submitEdit({ editId: first.editId, note: 'winner' });
    expect(won.kind).toBe('published');
    if (won.kind !== 'published') throw new Error('expected winner');
    const conflict = await editor.submitEdit({ editId: stale.editId, note: 'stale' });
    expect(conflict).toMatchObject({ kind: 'conflict', current: won.version });
    if (conflict.kind !== 'conflict') throw new Error('expected conflict');

    const destination = path.join(root, 'retained-candidate');
    await pool.exportPublished({ name: 'alpha', version: conflict.candidate, destination });
    expect(await fs.readFile(path.join(destination, 'SKILL.md'), 'utf8')).toContain('# retained real candidate');
    await expect(pool.loadPublished('alpha')).resolves.toContain('# real winner');
  }, TIMEOUT_MS);

  it('history returns the note stored in the real operation record', async () => {
    const root = await createTrackedTempDir('skill-pool-edit-history-');
    const { pool, editor } = subject(root);
    await createSkill(pool, root, 'alpha');
    const handle = await editor.beginEdit({ skillName: 'alpha' });
    await change(handle, 'alpha', '# noted history\n');
    const submitted = await editor.submitEdit({ editId: handle.editId, note: 'real operation note' });
    expect(submitted.kind).toBe('published');
    if (submitted.kind !== 'published') throw new Error('expected published result');

    const history = await editor.skillHistory('alpha');
    expect(history[0]).toMatchObject({
      version: submitted.version,
      operationId: `edit-publish-${handle.editId}`,
      note: 'real operation note',
    });
    const lib = await pool.openMember('alpha');
    await expect(lib.store.inspectOperation(`edit-publish-${handle.editId}`)).resolves.toMatchObject({
      kind: 'root_publish', status: 'completed', metadata: 'real operation note',
    });
    expect(await lib.store.history(SKILL_CONTENT_PREFIX)).toHaveLength(2);
  }, TIMEOUT_MS);

  it('concurrent submits for different skills do not block', async () => {
    const root = await createTrackedTempDir('skill-pool-edit-concurrent-');
    const { pool, editor } = subject(root);
    await createSkill(pool, root, 'alpha');
    await createSkill(pool, root, 'beta');
    const alpha = await editor.beginEdit({ skillName: 'alpha' });
    const beta = await editor.beginEdit({ skillName: 'beta' });
    await change(alpha, 'alpha', '# concurrent alpha\n');
    await change(beta, 'beta', '# concurrent beta\n');

    const results = await Promise.all([
      editor.submitEdit({ editId: alpha.editId, note: 'alpha concurrent' }),
      editor.submitEdit({ editId: beta.editId, note: 'beta concurrent' }),
    ]);
    expect(results.map(result => result.kind)).toEqual(['published', 'published']);
    await expect(pool.loadPublished('alpha')).resolves.toContain('# concurrent alpha');
    await expect(pool.loadPublished('beta')).resolves.toContain('# concurrent beta');
  }, TIMEOUT_MS);
});
