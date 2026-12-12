import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import {
  createSkillPool,
  type SkillPool,
} from '../../src/foundation/skill-system/skill-pool.js';
import { REAL_VERSION_STORE_ACCESS } from '../../src/foundation/skill-system/version-store-access.js';
import { makeAudit } from '../helpers/audit.js';
import { createTrackedTempDir } from '../utils/temp.js';

const TIMEOUT_MS = 60_000;
const execFileAsync = promisify(execFile);

describe('Phase 2340 integration: skill pool with real VersionStore', () => {
  let root: string;
  let poolDir: string;
  let pool: SkillPool;
  let alphaBytes: string;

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
    pool = createSkillPool({
      poolDir,
      fsFactory: dir => new NodeFileSystem({ baseDir: dir }),
      audit: makeAudit().audit,
      versionStore: REAL_VERSION_STORE_ACCESS,
    });
    const alpha = await source('alpha');
    alphaBytes = alpha.bytes;
    await pool.createSkill({ name: 'alpha', sourceDir: alpha.sourceDir, note: 'alpha initial' });
    const beta = await source('beta');
    await pool.createSkill({ name: 'beta', sourceDir: beta.sourceDir, note: 'beta initial' });
  }, TIMEOUT_MS);

  it('creates real per-skill repositories whose layout is <pool>/<skill>/repository', async () => {
    const git = await fs.stat(path.join(poolDir, 'alpha', 'repository', '.git'));
    expect(git.isDirectory()).toBe(true);
    const workspaces = await fs.stat(path.join(poolDir, 'alpha', 'workspaces'));
    expect(workspaces.isDirectory()).toBe(true);
  }, TIMEOUT_MS);

  it('reads back the exact published bytes through a real export', async () => {
    await expect(pool.loadPublished('alpha')).resolves.toBe(alphaBytes);
  }, TIMEOUT_MS);

  it('rejects a pool root that is a real git repository', async () => {
    const legacyPool = await createTrackedTempDir('skill-pool-legacy-root-');
    await execFileAsync('git', ['init'], { cwd: legacyPool });
    const legacy = createSkillPool({
      poolDir: legacyPool,
      fsFactory: dir => new NodeFileSystem({ baseDir: dir }),
      audit: makeAudit().audit,
      versionStore: REAL_VERSION_STORE_ACCESS,
    });
    await expect(legacy.list()).rejects.toMatchObject({
      kind: 'store_error',
      message: expect.stringContaining('unsupported legacy layout'),
    });
  }, TIMEOUT_MS);

  it('deleting a skill removes its repository and workspaces on disk', async () => {
    await pool.deleteSkill('alpha');
    await expect(fs.stat(path.join(poolDir, 'alpha'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, TIMEOUT_MS);
});
