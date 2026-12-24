import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import {
  createSkillPool,
  type SkillPool,
} from '../../src/core/evolution-system/skill-pool.js';
import { REAL_VERSION_STORE_ACCESS } from '../../src/core/evolution-system/version-store-access.js';
import { createRealAudit } from '../core/evolution-system/helpers/skill-pool-fixture.js';
import { createTrackedTempDir } from '../utils/temp.js';

describe('EvolutionSystem integration: skill pool with real VersionStore', () => {
  let root: string;
  let poolDir: string;
  let pool: SkillPool;
  let alphaBytes: string;
  let auditHarness: ReturnType<typeof createRealAudit>;

  async function source(name: string): Promise<{ sourceDir: string; bytes: string }> {
    const sourceDir = path.join(root, `source-${name}`);
    const bytes = `---\nname: ${name}\ndescription: ${name} description\n---\n# ${name} exact bytes\n`;
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'SKILL.md'), bytes);
    return { sourceDir, bytes };
  }

  beforeAll(async () => {
    root = await createTrackedTempDir('skill-pool-integration-');
    poolDir = path.join(root, 'pool');
    auditHarness = createRealAudit(root, 'real');
    pool = createSkillPool({
      poolDir,
      versionStoreRoot: root,
      rosterPath: path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json'),
      fsFactory: dir => new NodeFileSystem({ baseDir: dir }),
      audit: auditHarness.audit,
      versionStore: REAL_VERSION_STORE_ACCESS,
    });
    const alpha = await source('alpha');
    alphaBytes = alpha.bytes;
    await pool.createSkill({ name: 'alpha', sourceDir: alpha.sourceDir, note: 'alpha initial' });
    const beta = await source('beta');
    await pool.createSkill({ name: 'beta', sourceDir: beta.sourceDir, note: 'beta initial' });
  });

  afterAll(() => {
    auditHarness.dispose();
  });

  it('creates real per-skill repositories under <owner>/version-store/<skill>/repository', async () => {
    const git = await fs.stat(path.join(root, 'version-store', 'alpha', 'repository', '.git'));
    expect(git.isDirectory()).toBe(true);
    const workspaces = await fs.stat(path.join(root, 'version-store', 'alpha', 'workspaces'));
    expect(workspaces.isDirectory()).toBe(true);
  });

  it('reads back the exact published bytes through a real export', async () => {
    await expect(pool.loadPublished('alpha')).resolves.toBe(alphaBytes);
  });

  it('deleting a skill removes its repository and workspaces on disk', async () => {
    await pool.deleteSkill('alpha');
    await expect(fs.stat(path.join(root, 'version-store', 'alpha'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(poolDir, 'alpha'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
