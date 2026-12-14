import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillInstallations,
  SkillInstallationError,
  SkillSystem,
} from '../../../src/foundation/skill-system/index.js';
import * as skillPoolModule from '../../../src/foundation/skill-system/skill-pool.js';
import type { SkillPool, SkillPoolOptions } from '../../../src/foundation/skill-system/skill-pool.js';
import { SKILL_PUBLISH_MARKER } from '../../../src/foundation/skill-system/skill-paths.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { createVersionStoreWorld, type VersionStoreWorld } from './doubles/version-store-world.js';

const originalCreateSkillPool = skillPoolModule.createSkillPool;
const defaultFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });
const skillMd = (name: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${name} description\n---\n${body}`;

function filesUnder(root: string): Record<string, Buffer> {
  const result: Record<string, Buffer> = {};
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const rel = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) result[rel] = fs.readFileSync(path.join(root, rel));
    }
  };
  walk('');
  return result;
}

describe('Phase 2340 Step D: create-only skill installation', () => {
  let root: string;
  let localSkillsDirectory: string;
  let snapshotDirectory: string;
  let poolDir: string;
  let world: VersionStoreWorld;
  let pool: SkillPool;
  let audit: ReturnType<typeof makeAudit>['audit'];
  let events: ReturnType<typeof makeAudit>['events'];
  let sourceCounter: number;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-install-create-');
    localSkillsDirectory = path.join(root, 'motion', 'skills');
    snapshotDirectory = path.join(root, 'skill-install', 'local');
    poolDir = path.join(root, 'pool');
    world = createVersionStoreWorld();
    ({ audit, events } = makeAudit());
    sourceCounter = 0;
    pool = originalCreateSkillPool({
      poolDir, versionStoreRoot: root, fsFactory: defaultFactory, audit, versionStore: world.access(),
    });
    vi.spyOn(skillPoolModule, 'createSkillPool').mockImplementation((options: SkillPoolOptions) =>
      originalCreateSkillPool({ ...options, versionStore: world.access() }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(root);
  });

  function installations(factory: (baseDir: string) => FileSystem = defaultFactory) {
    return createSkillInstallations({
      fsFactory: factory,
      audit,
      localSkillsDirectory,
      snapshotDirectory,
      poolDir,
      versionStoreRoot: root,
    });
  }

  function source(name = 'myskill', body = `# ${name} v1\n`): string {
    const directory = path.join(root, `source-${sourceCounter++}`, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), skillMd(name, body));
    fs.writeFileSync(path.join(directory, 'run.sh'), `echo ${name} v1\n`);
    return directory;
  }

  async function failureOf(promise: Promise<unknown>): Promise<SkillInstallationError> {
    const error = await promise.then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillInstallationError);
    return error as SkillInstallationError;
  }

  it('installs a local directory into the user skills directory and the dispatch pool', async () => {
    const src = source();
    const result = await installations().installFromDirectory({ sourceDirectory: src });
    expect(result.targets.map(target => target.state)).toEqual(['published', 'published']);
    const userTarget = path.join(localSkillsDirectory, 'myskill');
    expect(filesUnder(userTarget)).toEqual(filesUnder(src));
    expect(fs.existsSync(path.join(userTarget, SKILL_PUBLISH_MARKER))).toBe(false);
    await expect(pool.loadPublished('myskill')).resolves.toBe(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8'));
    const exported = path.join(root, 'exported');
    await pool.exportPublished({
      name: 'myskill',
      version: (await pool.readPublished('myskill')).sourceVersion,
      destination: exported,
    });
    expect(filesUnder(exported)).toEqual(filesUnder(src));

    const installEvents = events.filter(event => event[0].startsWith('skill_install_')).map(event => event[0]);
    expect(installEvents).toEqual([
      'skill_install_requested',
      'skill_install_source_fixed',
      'skill_install_target',
      'skill_install_target',
      'skill_install_cleanup',
      'skill_install_completed',
    ]);
    const registry = new SkillSystem(defaultFactory(localSkillsDirectory), '.', audit);
    await registry.loadAll();
    expect(registry.listMeta().map(skill => skill.name)).toEqual(['myskill']);
  });

  it('fails without delivering anything when the user target already exists', async () => {
    const src = source();
    const userTarget = path.join(localSkillsDirectory, 'myskill');
    fs.mkdirSync(userTarget, { recursive: true });
    fs.writeFileSync(path.join(userTarget, 'user.txt'), 'keep me\n');
    const error = await failureOf(installations().installFromDirectory({ sourceDirectory: src }));
    expect(error.kind).toBe('target_exists');
    expect(error.details.targets.map(target => target.state)).toEqual(['pending', 'pending']);
    expect(fs.readFileSync(path.join(userTarget, 'user.txt'), 'utf8')).toBe('keep me\n');
    expect(fs.readdirSync(userTarget)).toEqual(['user.txt']);
    await expect(pool.list()).resolves.toEqual([]);
  });

  it('fails without delivering anything when the pool already has the skill', async () => {
    const existing = source();
    await pool.createSkill({ name: 'myskill', sourceDir: existing, note: null });
    const error = await failureOf(installations().installFromDirectory({ sourceDirectory: source() }));
    expect(error.kind).toBe('target_exists');
    expect(error.details.targets.map(target => target.state)).toEqual(['pending', 'pending']);
    expect(fs.existsSync(path.join(localSkillsDirectory, 'myskill'))).toBe(false);
  });

  it('a half-made pool directory also blocks creation', async () => {
    fs.mkdirSync(path.join(poolDir, 'myskill'), { recursive: true });
    const error = await failureOf(installations().installFromDirectory({ sourceDirectory: source() }));
    expect(error.kind).toBe('target_exists');
    expect(error.details.targets.map(target => target.state)).toEqual(['pending', 'pending']);
    expect(fs.existsSync(path.join(localSkillsDirectory, 'myskill'))).toBe(false);
  });

  it('keeps the delivered user copy when pool creation fails afterwards', async () => {
    const src = source();
    const injected = new Error('injected publishRoot failure');
    world.faults.failBefore('publishRoot', injected);
    const error = await failureOf(installations().installFromDirectory({ sourceDirectory: src }));
    expect(error.kind).toBe('io_failed');
    expect(error.details.targets.map(target => target.state)).toEqual(['published', 'unknown']);
    expect(fs.readFileSync(path.join(localSkillsDirectory, 'myskill', 'SKILL.md'), 'utf8'))
      .toBe(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8'));
    expect(events.some(event => event[0] === 'skill_install_failed')).toBe(true);
    world.assertNoPendingFaults();
  });

  it('of two concurrent installs of the same skill exactly one succeeds', async () => {
    const service = installations();
    const results = await Promise.allSettled([
      service.installFromDirectory({ sourceDirectory: source() }),
      service.installFromDirectory({ sourceDirectory: source(undefined, '# myskill other\n') }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(result => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    const reason = rejected[0]?.status === 'rejected' ? rejected[0].reason : undefined;
    expect(reason).toBeInstanceOf(SkillInstallationError);
    expect((reason as SkillInstallationError).kind).toBe('target_exists');
  });

  it('installs a published skill into another skills directory at the pinned version', async () => {
    const src = source();
    await pool.createSkill({ name: 'myskill', sourceDir: src, note: null });
    const published = await pool.readPublished('myskill');
    const targetSkillsDirectory = path.join(root, 'claw', 'skills');
    const result = await installations().installPublished({ name: 'myskill', targetSkillsDirectory });
    expect(result.sourceVersion).toBe(published.sourceVersion);
    expect(filesUnder(path.join(targetSkillsDirectory, 'myskill'))).toEqual(filesUnder(src));
  });

  it('a pinned install fails when the pool has no such skill', async () => {
    const targetSkillsDirectory = path.join(root, 'claw', 'skills');
    const error = await failureOf(installations().installPublished({ name: 'missing', targetSkillsDirectory }));
    expect(error.kind).toBe('source_version_unavailable');
    expect(fs.existsSync(path.join(targetSkillsDirectory, 'missing'))).toBe(false);
  });

  it('keeps installed copies independent from the pool and from later installations', async () => {
    const src = source('myskill', '# pool original\n');
    await installations().installFromDirectory({ sourceDirectory: src });
    const original = fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8');
    const userCopy = path.join(localSkillsDirectory, 'myskill', 'SKILL.md');
    fs.writeFileSync(userCopy, skillMd('myskill', '# user copy edited\n'));

    await expect(pool.loadPublished('myskill')).resolves.toBe(original);

    const targetSkillsDirectory = path.join(root, 'independent-receiver', 'skills');
    const result = await installations().installPublished({ name: 'myskill', targetSkillsDirectory });
    expect(result.sourceVersion).toBe((await pool.readPublished('myskill')).sourceVersion);
    expect(fs.readFileSync(path.join(targetSkillsDirectory, 'myskill', 'SKILL.md'), 'utf8')).toBe(original);
    expect(fs.readFileSync(userCopy, 'utf8')).toBe(skillMd('myskill', '# user copy edited\n'));
  });

  it('a source that keeps changing fails as unstable', async () => {
    const src = source();
    const causes = [new Error('copy 1'), new Error('copy 2'), new Error('copy 3')];
    let listHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = defaultFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(src)) {
        real.list = async () => { throw causes[listHits++]; };
      }
      return real;
    };
    const error = await failureOf(installations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(error.kind).toBe('source_unstable');
    expect(listHits).toBe(3);
    expect(error.details.diagnostics.filter(diagnostic => diagnostic.stage === 'source_snapshot_copy')
      .map(diagnostic => [diagnostic.attempt, diagnostic.error]))
      .toEqual([[1, causes[0]], [2, causes[1]], [3, causes[2]]]);
    expect(fs.existsSync(path.join(localSkillsDirectory, 'myskill'))).toBe(false);
  });

  it('a live source change during copying fails after bounded retries without delivering a target', async () => {
    const src = source();
    let mutations = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = defaultFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(src)) {
        const read = real.read.bind(real);
        real.read = async (relative: string) => {
          const content = await read(relative);
          if (relative === 'SKILL.md') {
            mutations += 1;
            fs.writeFileSync(path.join(src, relative), skillMd('myskill', `# live mutation ${mutations}\n`));
          }
          return content;
        };
      }
      return real;
    };

    const error = await failureOf(installations(factory).installFromDirectory({ sourceDirectory: src }));

    expect(error.kind).toBe('source_unstable');
    const unstable = error.details.diagnostics.filter(diagnostic => diagnostic.stage === 'source_snapshot_unstable');
    const attempts = unstable.map(diagnostic => diagnostic.attempt);
    expect(attempts.length).toBeGreaterThan(1);
    expect(attempts.length).toBeLessThanOrEqual(10);
    expect(attempts.every(attempt => Number.isInteger(attempt) && (attempt ?? 0) > 0)).toBe(true);
    expect(new Set(attempts).size).toBe(attempts.length);
    expect(unstable.map(diagnostic => diagnostic.path)).toEqual(Array.from({ length: unstable.length }, () => src));
    expect(unstable.map(diagnostic => diagnostic.error))
      .toEqual(Array.from({ length: unstable.length }, () => 'live manifest changed during snapshot'));
    expect(error.details.targets.map(target => target.state)).toEqual(['pending', 'pending']);
    expect(fs.existsSync(path.join(localSkillsDirectory, 'myskill'))).toBe(false);
    await expect(pool.list()).resolves.toEqual([]);
  });

  it('a snapshot cleanup failure is reported as a diagnostic without undoing the install', async () => {
    const src = source();
    const injected = new Error('injected snapshot cleanup failure');
    const factory = (baseDir: string): FileSystem => {
      const real = defaultFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(snapshotDirectory)) {
        const removeDir = real.removeDir.bind(real);
        real.removeDir = async (relative: string) => {
          if (relative.startsWith('.skill-srcsnap-')
              && fs.existsSync(path.join(snapshotDirectory, relative))) throw injected;
          return removeDir(relative);
        };
      }
      return real;
    };
    const result = await installations(factory).installFromDirectory({ sourceDirectory: src });
    expect(result.targets.map(target => target.state)).toEqual(['published', 'published']);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'snapshot_cleanup', error: injected }),
    ]));
    expect(fs.existsSync(path.join(localSkillsDirectory, 'myskill', 'SKILL.md'))).toBe(true);
  });

  it('a staging cleanup failure is diagnosed without undoing the published target', async () => {
    const src = source();
    const injected = new Error('injected staging cleanup failure');
    const factory = (baseDir: string): FileSystem => {
      const real = defaultFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(localSkillsDirectory)) {
        const removeDir = real.removeDir.bind(real);
        real.removeDir = async (relative: string) => {
          if (relative.startsWith('.skill-staging-')) throw injected;
          return removeDir(relative);
        };
      }
      return real;
    };

    const result = await installations(factory).installFromDirectory({ sourceDirectory: src });

    expect(result.targets.map(target => target.state)).toEqual(['published', 'published']);
    const cleanup = result.diagnostics.filter(diagnostic => diagnostic.stage === 'staging_cleanup');
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]?.error).toBe(injected);
    expect(cleanup[0]?.path).toMatch(/^\.skill-staging-/);
    expect(fs.readFileSync(path.join(localSkillsDirectory, 'myskill', 'SKILL.md'), 'utf8'))
      .toBe(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8'));
    expect(fs.readdirSync(localSkillsDirectory).filter(name => name.startsWith('.skill-staging-'))).toHaveLength(1);
  });

  it('preserves hidden files in the delivered copy', async () => {
    const src = source();
    const hidden = Buffer.from('SECRET=example\n\u0000', 'utf8');
    fs.writeFileSync(path.join(src, '.env-example'), hidden);
    await installations().installFromDirectory({ sourceDirectory: src });
    expect(fs.readFileSync(path.join(localSkillsDirectory, 'myskill', '.env-example'))).toEqual(hidden);
  });

  it('an interrupted delivery leaves a directory the registry does not register', async () => {
    const src = source();
    const injected = new Error('injected link interruption');
    const factory = (baseDir: string): FileSystem => {
      const real = defaultFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(localSkillsDirectory)) {
        const link = real.linkExclusiveSync.bind(real);
        real.linkExclusiveSync = (from: string, to: string) => {
          if (to === 'myskill/run.sh') throw injected;
          return link(from, to);
        };
      }
      return real;
    };
    const error = await failureOf(installations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(error.kind).toBe('io_failed');
    const target = path.join(localSkillsDirectory, 'myskill');
    expect(fs.existsSync(path.join(target, SKILL_PUBLISH_MARKER))).toBe(true);
    const registry = new SkillSystem(defaultFactory(localSkillsDirectory), '.', audit);
    await registry.loadAll();
    expect(registry.listMeta().map(skill => skill.name)).not.toContain('myskill');
    expect(events.some(event => event[0] === 'skill_publish_in_progress_skipped')).toBe(true);
  });
});
