import { existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import {
  createSkillPool,
  type SkillPool,
} from '../../../src/core/evolution-system/skill-pool.js';
import { SkillVersionError } from '../../../src/core/evolution-system/version-types.js';
import {
  createLightweightVersionStoreAccess,
  createObservedVersionStoreAccess,
  createRealAudit,
} from './helpers/skill-pool-fixture.js';
import { createTrackedTempDir } from '../../utils/temp.js';

describe('SkillPool', () => {
  let root: string;
  let poolDir: string;
  let pool: SkillPool;
  let lightweight: ReturnType<typeof createLightweightVersionStoreAccess>;
  let observed: ReturnType<typeof createObservedVersionStoreAccess>;
  let auditHarness: ReturnType<typeof createRealAudit>;
  let sourceCounter: number;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-pool-module-');
    poolDir = path.join(root, 'pool');
    lightweight = createLightweightVersionStoreAccess();
    observed = createObservedVersionStoreAccess(lightweight);
    auditHarness = createRealAudit(root, 'no-fsync');
    sourceCounter = 0;
    pool = createSkillPool({
      poolDir,
      versionStoreRoot: root,
      rosterPath: path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json'),
      fsFactory: dir => createNoFsyncFileSystem(dir),
      audit: auditHarness.audit,
      versionStore: observed.access(),
    });
  });

  afterEach(() => {
    auditHarness.dispose();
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
    expect(observed.calls.filter(call => call.method === 'publish')).toHaveLength(1);
  });

  it('exports the requested published bytes and rejects an unknown version without falling back', async () => {
    const sourceDir = await source('alpha', '# exact published bytes\n');
    const { version } = await pool.createSkill({ name: 'alpha', sourceDir, note: null });
    const publishedBytes = await fs.readFile(path.join(sourceDir, 'SKILL.md'), 'utf8');
    const destination = path.join(root, 'exported-alpha');

    await pool.exportPublished({ name: 'alpha', version, destination });

    await expect(fs.readFile(path.join(destination, 'SKILL.md'), 'utf8')).resolves.toBe(publishedBytes);
    const unknownVersion = '0'.repeat(40);
    const unknownDestination = path.join(root, 'exported-unknown');
    const error = await caught(pool.exportPublished({
      name: 'alpha', version: unknownVersion, destination: unknownDestination,
    }));
    expect(error.kind).toBe('store_error');
    expect(error.message).toContain('alpha');
    expect(error.message).toContain(unknownVersion);
    expect(error.cause).toMatchObject({ kind: 'unknown_version' });
    expect(existsSync(unknownDestination)).toBe(false);
    await expect(pool.loadPublished('alpha')).resolves.toBe(publishedBytes);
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
    await fs.mkdir(path.join(poolDir, 'beta', 'tmp'), { recursive: true });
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

  it('rejects creation when an orphan library exists for the name and leaves the placeholder removed', async () => {
    await lightweight.openStore({
      ownerRoot: root,
      libraryId: 'beta',
      fsFactory: createNoFsyncFileSystem,
      audit: auditHarness.audit,
      openMode: 'create-if-absent',
    });

    const error = await caught(pool.createSkill({
      name: 'beta', sourceDir: await source('beta'), note: null,
    }));

    expect(error.kind).toBe('already_exists');
    expect(existsSync(path.join(poolDir, 'beta'))).toBe(false);
    expect(existsSync(path.join(root, 'version-store', 'beta'))).toBe(true);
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
    await fs.mkdir(poolDir, { recursive: true });
    await fs.writeFile(path.join(poolDir, '.version-store-repository.json'), '{}');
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

  it('rejects malformed source frontmatter before creating the pool directory', async () => {
    const sourceDir = path.join(root, 'malformed-source');
    await fs.mkdir(sourceDir);
    const skillMd = path.join(sourceDir, 'SKILL.md');
    await fs.writeFile(skillMd, '---\nname: alpha\nno closing delimiter');

    const error = await caught(pool.createSkill({ name: 'alpha', sourceDir, note: null }));

    expect(error.kind).toBe('invalid_argument');
    expect(error.message).toContain('source SKILL.md is invalid');
    expect(error.message).toContain('Malformed frontmatter');
    expect(error.evidence).toEqual([skillMd]);
    expect(existsSync(poolDir)).toBe(false);
  });

  it('a failed creation rolls back both the library and the placeholder', async () => {
    const failure = new Error('x');
    observed.faults.failBefore('begin', failure);
    const error = await pool.createSkill({
      name: 'alpha', sourceDir: await source('alpha'), note: null,
    }).catch((value: unknown) => value);
    expect(error).toBe(failure);
    expect(existsSync(path.join(poolDir, 'alpha'))).toBe(false);
    expect(existsSync(path.join(root, 'version-store', 'alpha'))).toBe(false);
    observed.assertNoPendingFaults();
  });

  it('formatForContext lists each member by name and description and skips a broken member', async () => {
    await pool.createSkill({ name: 'zeta', sourceDir: await source('zeta'), note: null });
    await pool.createSkill({ name: 'alpha', sourceDir: await source('alpha'), note: null });
    observed.faults.failBefore('exportVersion', new Error('boom'));
    const output = await pool.formatForContext();
    const events = await auditHarness.readEvents();
    expect(output).toContain('- zeta: zeta description');
    expect(output).not.toContain('- alpha:');
    expect(events.some(event => event[0] === 'skill_load_failed' && event.includes('skill=alpha'))).toBe(true);
    observed.assertNoPendingFaults();
  });

  it('deleteSkill removes the library before the placeholder directory', async () => {
    await pool.createSkill({ name: 'alpha', sourceDir: await source('alpha'), note: null });
    const libraryDir = path.join(root, 'version-store', 'alpha');
    const injected = new Error('EBUSY: simulated delete failure');
    observed.faults.failBefore('deleteLibrary', injected);

    const error = await caught(pool.deleteSkill('alpha'));

    expect(error.kind).toBe('store_error');
    expect(error.message).toContain('delete incomplete');
    expect(error.cause).toBe(injected);
    expect(error.evidence).toEqual([path.join(poolDir, 'alpha')]);
    expect(existsSync(path.join(poolDir, 'alpha'))).toBe(true);
    expect(existsSync(libraryDir)).toBe(true);
    await expect(pool.list()).resolves.toEqual(['alpha']);
    observed.assertNoPendingFaults();

    await pool.deleteSkill('alpha');
    expect(existsSync(libraryDir)).toBe(false);
    expect(existsSync(path.join(poolDir, 'alpha'))).toBe(false);
  });

  it('deleteSkill clears an orphan library when the placeholder is gone', async () => {
    await lightweight.openStore({
      ownerRoot: root,
      libraryId: 'alpha',
      fsFactory: createNoFsyncFileSystem,
      audit: auditHarness.audit,
      openMode: 'create-if-absent',
    });

    await expect(pool.deleteSkill('alpha')).resolves.toBeUndefined();

    expect(existsSync(path.join(root, 'version-store', 'alpha'))).toBe(false);
    expect(existsSync(path.join(poolDir, 'alpha'))).toBe(false);
  });

  it('deleteSkill removes the directory and fails when it does not exist', async () => {
    await pool.createSkill({ name: 'alpha', sourceDir: await source('alpha'), note: null });
    await pool.deleteSkill('alpha');
    expect(existsSync(path.join(root, 'version-store', 'alpha'))).toBe(false);
    await expect(pool.list()).resolves.toEqual([]);
    const error = await caught(pool.deleteSkill('alpha'));
    expect(error.kind).toBe('not_found');
  });
});
