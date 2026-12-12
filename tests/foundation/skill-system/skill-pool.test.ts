import { existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  createSkillPool,
  type SkillPool,
} from '../../../src/foundation/skill-system/skill-pool.js';
import { SkillVersionError } from '../../../src/foundation/skill-system/version-types.js';
import {
  createVersionStoreWorld,
  type VersionStoreWorld,
} from './doubles/version-store-world.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir } from '../../utils/temp.js';

describe('SkillPool', () => {
  let root: string;
  let poolDir: string;
  let pool: SkillPool;
  let world: VersionStoreWorld;
  let events: ReturnType<typeof makeAudit>['events'];
  let sourceCounter: number;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-pool-module-');
    poolDir = path.join(root, 'pool');
    world = createVersionStoreWorld();
    const { audit, events: recorded } = makeAudit();
    events = recorded;
    sourceCounter = 0;
    pool = createSkillPool({
      poolDir,
      fsFactory: dir => new NodeFileSystem({ baseDir: dir }),
      audit,
      versionStore: world.access(),
    });
  });

  async function source(name: string, body = `# ${name}\n`): Promise<string> {
    const sourceDir = path.join(root, `source-${sourceCounter++}-${name}`);
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} description\n---\n${body}`);
    return sourceDir;
  }

  async function caught(promise: Promise<unknown>): Promise<SkillVersionError> {
    const error = await promise.catch((value: unknown) => value);
    expect(error).toBeInstanceOf(SkillVersionError);
    return error as SkillVersionError;
  }

  it('list is empty when the pool directory is absent', async () => {
    await expect(pool.list()).resolves.toEqual([]);
    await expect(pool.formatForContext()).resolves.toBe('## Available Skills\nNo skills loaded.\n');
  });

  it('creates a skill and lists it as a member after publishing', async () => {
    const sourceDir = await source('alpha', '# exact published bytes\n');
    const { version } = await pool.createSkill({ name: 'alpha', sourceDir, note: 'initial' });
    expect(version).toEqual(expect.any(String));
    await expect(pool.list()).resolves.toEqual(['alpha']);
    await expect(pool.readPublished('alpha')).resolves.toEqual({ name: 'alpha', sourceVersion: version });
    await expect(pool.loadPublished('alpha')).resolves.toBe(await fs.readFile(path.join(sourceDir, 'SKILL.md'), 'utf8'));
    expect(world.calls.filter(call => call.method === 'publishRoot')).toHaveLength(1);
  });

  it('rejects creating a skill that already exists and leaves it untouched', async () => {
    const sourceDir = await source('alpha');
    await pool.createSkill({ name: 'alpha', sourceDir, note: null });
    const before = await pool.loadPublished('alpha');
    const error = await caught(pool.createSkill({ name: 'alpha', sourceDir, note: null }));
    expect(error.kind).toBe('already_exists');
    await expect(pool.loadPublished('alpha')).resolves.toBe(before);
  });

  it('a half-made skill directory is not a member and blocks creation until deleted', async () => {
    await fs.mkdir(path.join(poolDir, 'beta', 'repository'), { recursive: true });
    await world.seedRepository(path.join(poolDir, 'beta', 'repository'), {});
    await expect(pool.list()).resolves.toEqual([]);
    const error = await caught(pool.createSkill({
      name: 'beta', sourceDir: await source('beta'), note: null,
    }));
    expect(error.kind).toBe('already_exists');
    await expect(pool.deleteSkill('beta')).resolves.toBeUndefined();
    await expect(pool.createSkill({
      name: 'beta', sourceDir: await source('beta'), note: null,
    })).resolves.toMatchObject({ version: expect.any(String) });
  });

  it('concurrent creation of the same name lets exactly one succeed', async () => {
    const sourceDir = await source('gamma');
    const results = await Promise.allSettled([
      pool.createSkill({ name: 'gamma', sourceDir, note: null }),
      pool.createSkill({ name: 'gamma', sourceDir, note: null }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(result => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    const reason = rejected[0]?.status === 'rejected' ? rejected[0].reason : undefined;
    expect(reason).toBeInstanceOf(SkillVersionError);
    expect((reason as SkillVersionError).kind).toBe('already_exists');
  });

  it('rejects a pool root that is itself a version repository', async () => {
    await fs.mkdir(path.join(poolDir, '.git'), { recursive: true });
    const listError = await caught(pool.list());
    expect(listError.kind).toBe('store_error');
    expect(listError.message).toContain('unsupported legacy layout');
    const createError = await caught(pool.createSkill({
      name: 'alpha', sourceDir: await source('alpha'), note: null,
    }));
    expect(createError.kind).toBe('store_error');
    expect(createError.message).toContain('unsupported legacy layout');
  });

  it('rejects invalid skill names and invalid sources', async () => {
    const invalidName = await caught(pool.createSkill({
      name: 'Bad_Name', sourceDir: await source('valid'), note: null,
    }));
    expect(invalidName.kind).toBe('invalid_argument');

    const missingSource = path.join(root, 'missing-source');
    await fs.mkdir(missingSource);
    const missing = await caught(pool.createSkill({ name: 'alpha', sourceDir: missingSource, note: null }));
    expect(missing.kind).toBe('invalid_argument');

    const gitSource = await source('git-source');
    await fs.mkdir(path.join(gitSource, '.git'));
    const git = await caught(pool.createSkill({ name: 'alpha', sourceDir: gitSource, note: null }));
    expect(git.kind).toBe('invalid_argument');
    expect(existsSync(poolDir)).toBe(false);
  });

  it('a failure after claiming the name removes the half-made directory', async () => {
    const failure = new Error('x');
    world.faults.failBefore('begin', failure);
    const error = await pool.createSkill({
      name: 'alpha', sourceDir: await source('alpha'), note: null,
    }).catch((value: unknown) => value);
    expect(error).toBe(failure);
    expect(existsSync(path.join(poolDir, 'alpha'))).toBe(false);
    world.assertNoPendingFaults();
  });

  it('formatForContext lists each member by name and description and skips a broken member', async () => {
    await pool.createSkill({ name: 'zeta', sourceDir: await source('zeta'), note: null });
    await pool.createSkill({ name: 'alpha', sourceDir: await source('alpha'), note: null });
    world.faults.failBefore('exportVersion', new Error('boom'));
    const output = await pool.formatForContext();
    expect(output).toContain('- zeta: zeta description');
    expect(output).not.toContain('- alpha:');
    expect(events.some(event => event[0] === 'skill_load_failed' && event.includes('skill=alpha'))).toBe(true);
    world.assertNoPendingFaults();
  });

  it('deleteSkill removes the directory and fails when it does not exist', async () => {
    await pool.createSkill({ name: 'alpha', sourceDir: await source('alpha'), note: null });
    await pool.deleteSkill('alpha');
    await expect(pool.list()).resolves.toEqual([]);
    const error = await caught(pool.deleteSkill('alpha'));
    expect(error.kind).toBe('not_found');
  });
});
