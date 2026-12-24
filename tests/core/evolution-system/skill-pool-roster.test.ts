import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSkillPool, type SkillPool } from '../../../src/core/evolution-system/skill-pool.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createNoFsyncVersionStoreAccess } from '../../helpers/version-store-exec.js';
import { createRealAudit } from './helpers/skill-pool-fixture.js';
import { createTrackedTempDir } from '../../utils/temp.js';

describe('SkillPool roster', () => {
  let root: string;
  let poolDir: string;
  let rosterPath: string;
  let pool: SkillPool;
  let auditHarness: ReturnType<typeof createRealAudit>;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-pool-roster-');
    poolDir = path.join(root, 'pool');
    rosterPath = path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json');
    auditHarness = createRealAudit(root, 'no-fsync');
    pool = createSkillPool({
      poolDir,
      versionStoreRoot: root,
      rosterPath,
      fsFactory: dir => createNoFsyncFileSystem(dir),
      audit: auditHarness.audit,
      versionStore: createNoFsyncVersionStoreAccess(),
    });
  });

  afterEach(() => {
    auditHarness.dispose();
  });

  async function writeRoster(content: string): Promise<void> {
    await fs.mkdir(path.dirname(rosterPath), { recursive: true });
    await fs.writeFile(rosterPath, content);
  }

  async function createSource(name: string): Promise<string> {
    const sourceDir = path.join(root, 'source', name);
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(
      path.join(sourceDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} description\n---\n# ${name}\n`,
    );
    return sourceDir;
  }

  it('returns an empty list when the roster is absent', async () => {
    await expect(pool.list()).resolves.toEqual([]);
  });

  it('rejects a malformed roster without modifying it', async () => {
    await writeRoster('{"not":"an array"}');

    await expect(pool.list()).rejects.toMatchObject({ kind: 'store_error', evidence: [rosterPath] });
    await expect(fs.readFile(rosterPath, 'utf8')).resolves.toBe('{"not":"an array"}');
  });

  it('skips a roster entry without a ready published library and audits the skip', async () => {
    await writeRoster('["missing"]');

    await expect(pool.list()).resolves.toEqual([]);
    const events = await auditHarness.readEvents();
    expect(events.some(event => event[0] === 'skill_load_failed'
      && event.includes('skill=missing')
      && event.includes('stage=roster_member'))).toBe(true);
  });

  it('adds a created skill to the roster and removes it after deletion', async () => {
    await pool.createSkill({ name: 'alpha', sourceDir: await createSource('alpha'), note: null });
    await expect(fs.readFile(rosterPath, 'utf8')).resolves.toBe('["alpha"]');
    await expect(pool.list()).resolves.toEqual(['alpha']);

    await pool.deleteSkill('alpha');
    await expect(fs.readFile(rosterPath, 'utf8')).resolves.toBe('[]');
    await expect(pool.list()).resolves.toEqual([]);
  });

  it('does not list a ready library omitted from the roster', async () => {
    await pool.createSkill({ name: 'alpha', sourceDir: await createSource('alpha'), note: null });
    await writeRoster('[]');
    await fs.mkdir(path.join(poolDir, 'directory-only'), { recursive: true });

    await expect(pool.list()).resolves.toEqual([]);
  });
});
