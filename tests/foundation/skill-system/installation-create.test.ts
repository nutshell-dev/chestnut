import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillInstallations,
  SkillInstallationError,
  SkillSystem,
} from '../../../src/foundation/skill-system/index.js';
import { SKILL_PUBLISH_MARKER } from '../../../src/foundation/skill-system/skill-paths.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const defaultFactory = (baseDir: string): FileSystem => createNoFsyncFileSystem(baseDir);
const skillMd = (name: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${name} description\n---\n${body}`;

async function readAudit(fsImpl: FileSystem, relPath = 'audit.tsv'): Promise<AuditRecord[]> {
  const reader = createAuditReader(fsImpl, relPath);
  const records: AuditRecord[] = [];
  try {
    for await (const rec of reader.read()) records.push(rec);
  } finally {
    reader.close();
  }
  return records;
}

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
  let io: FileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let sourceCounter: number;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-install-create-');
    localSkillsDirectory = path.join(root, 'motion', 'skills');
    snapshotDirectory = path.join(root, 'skill-install', 'local');
    io = defaultFactory(root);
    audit = createAuditWriter(io, 'audit.tsv', null);
    sourceCounter = 0;
  });

  afterEach(async () => {
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(root);
  });

  function installations(factory: (baseDir: string) => FileSystem = defaultFactory) {
    return createSkillInstallations({
      fsFactory: factory,
      audit,
      localSkillsDirectory,
      snapshotDirectory,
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

  // @verifies SkillSystem-INSTALL-COPY-FIDELITY
  it('installs a local directory into the user skills directory', async () => {
    const src = source();
    const result = await installations().installFromDirectory({ sourceDirectory: src });
    expect(result.targets.map(target => target.state)).toEqual(['published']);
    const userTarget = path.join(localSkillsDirectory, 'myskill');
    expect(filesUnder(userTarget)).toEqual(filesUnder(src));
    expect(fs.existsSync(path.join(userTarget, SKILL_PUBLISH_MARKER))).toBe(false);

    const events = await readAudit(io);
    const installEvents = events.filter(event => event.type.startsWith('skill_install_')).map(event => event.type);
    expect(installEvents).toEqual([
      'skill_install_requested',
      'skill_install_source_fixed',
      'skill_install_target',
      'skill_install_cleanup',
      'skill_install_completed',
    ]);
    const registry = new SkillSystem(defaultFactory(localSkillsDirectory), '.', audit);
    await registry.loadAll();
    expect(registry.listMeta().map(skill => skill.name)).toEqual(['myskill']);
    fs.writeFileSync(path.join(userTarget, 'run.sh'), 'echo independently edited\n');
    expect(fs.readFileSync(path.join(src, 'run.sh'), 'utf8')).toBe('echo myskill v1\n');
    expect(fs.readFileSync(path.join(userTarget, 'run.sh'), 'utf8')).toBe('echo independently edited\n');
  });

  // @verifies SkillSystem-INSTALL-CREATE-ONLY
  it('fails without delivering anything when the user target already exists', async () => {
    const src = source();
    const userTarget = path.join(localSkillsDirectory, 'myskill');
    fs.mkdirSync(userTarget, { recursive: true });
    fs.writeFileSync(path.join(userTarget, 'user.txt'), 'keep me\n');
    const error = await failureOf(installations().installFromDirectory({ sourceDirectory: src }));
    expect(error.kind).toBe('target_exists');
    expect(error.details.targets.map(target => target.state)).toEqual(['pending']);
    expect(fs.readFileSync(path.join(userTarget, 'user.txt'), 'utf8')).toBe('keep me\n');
    expect(fs.readdirSync(userTarget)).toEqual(['user.txt']);
  });

  // @verifies SkillSystem-INSTALL-CREATE-ONLY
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

  // @verifies SkillSystem-INSTALL-SOURCE-FIX
  it('keeps the fixed source bytes for this install and rereads the source on reinstall', async () => {
    const src = source();
    const userTarget = path.join(localSkillsDirectory, 'myskill');
    let publicationHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = defaultFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(localSkillsDirectory)) {
        const mkdirExclusive = real.mkdirExclusiveSync.bind(real);
        real.mkdirExclusiveSync = (relative: string) => {
          if (relative === 'myskill' && publicationHits === 0) {
            publicationHits += 1;
            fs.writeFileSync(path.join(src, 'SKILL.md'), skillMd('myskill', '# myskill v2\n'));
          }
          return mkdirExclusive(relative);
        };
      }
      return real;
    };
    const service = installations(factory);

    await service.installFromDirectory({ sourceDirectory: src });

    expect(publicationHits).toBe(1);
    expect(fs.readFileSync(path.join(userTarget, 'SKILL.md'), 'utf8'))
      .toBe(skillMd('myskill', '# myskill v1\n'));
    expect(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8'))
      .toBe(skillMd('myskill', '# myskill v2\n'));

    fs.rmSync(userTarget, { recursive: true, force: true });
    await service.installFromDirectory({ sourceDirectory: src });
    expect(fs.readFileSync(path.join(userTarget, 'SKILL.md'), 'utf8'))
      .toBe(skillMd('myskill', '# myskill v2\n'));
  });

  // @verifies SkillSystem-INSTALL-SOURCE-FIX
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

  // @verifies SkillSystem-INSTALL-SOURCE-FIX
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
    expect(error.details.targets.map(target => target.state)).toEqual(['pending']);
    expect(fs.existsSync(path.join(localSkillsDirectory, 'myskill'))).toBe(false);
  });

  // @verifies SkillSystem-CLEANUP-DIAGNOSTICS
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
    expect(result.targets.map(target => target.state)).toEqual(['published']);
    const cleanup = result.diagnostics.find(diagnostic => diagnostic.stage === 'snapshot_cleanup');
    expect(cleanup).toEqual(expect.objectContaining({ error: injected }));
    expect(cleanup?.path).toBeDefined();
    expect(fs.existsSync(cleanup!.path!)).toBe(true);
    expect(fs.existsSync(path.join(localSkillsDirectory, 'myskill', 'SKILL.md'))).toBe(true);
  });

  // @verifies SkillSystem-CLEANUP-DIAGNOSTICS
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

    expect(result.targets.map(target => target.state)).toEqual(['published']);
    const cleanup = result.diagnostics.filter(diagnostic => diagnostic.stage === 'staging_cleanup');
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]?.error).toBe(injected);
    expect(cleanup[0]?.path).toMatch(/^\.skill-staging-/);
    expect(fs.readFileSync(path.join(localSkillsDirectory, 'myskill', 'SKILL.md'), 'utf8'))
      .toBe(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8'));
    expect(fs.readdirSync(localSkillsDirectory).filter(name => name.startsWith('.skill-staging-'))).toHaveLength(1);
  });

  // @verifies SkillSystem-INSTALL-COPY-FIDELITY
  it('preserves hidden files in the delivered copy', async () => {
    const src = source();
    const hidden = Buffer.from('SECRET=example\n\u0000', 'utf8');
    fs.writeFileSync(path.join(src, '.env-example'), hidden);
    await installations().installFromDirectory({ sourceDirectory: src });
    expect(fs.readFileSync(path.join(localSkillsDirectory, 'myskill', '.env-example'))).toEqual(hidden);
  });

  // @verifies SkillSystem-PUBLISH-VISIBILITY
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
    const events = await readAudit(io);
    expect(events.some(event => event.type === 'skill_publish_in_progress_skipped')).toBe(true);
  });
});
