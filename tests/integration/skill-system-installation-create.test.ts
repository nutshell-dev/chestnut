import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createSkillInstallations } from '../../src/foundation/skill-system/index.js';
import { createSkillPool } from '../../src/foundation/skill-system/skill-pool.js';
import { createSkillPoolEdit } from '../../src/foundation/skill-system/skill-pool-edit.js';
import { makeAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const TIMEOUT_MS = 60_000;
const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

describe('Phase 2340 Step D integration: create-only installation with real VersionStore', () => {
  let root: string;
  let poolDir: string;
  let userTarget: string;
  let pinnedTarget: string;
  let sourceBytes: string;

  beforeAll(async () => {
    root = await createTrackedTempDir('skill-install-create-integration-');
    poolDir = path.join(root, 'pool');
    const localSkillsDirectory = path.join(root, 'motion', 'skills');
    userTarget = path.join(localSkillsDirectory, 'alpha');
    pinnedTarget = path.join(root, 'receiver', 'skills', 'alpha');
    const sourceDir = path.join(root, 'source', 'alpha');
    sourceBytes = '---\nname: alpha\ndescription: alpha description\n---\n# exact published bytes\n';
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'SKILL.md'), sourceBytes);
    fs.writeFileSync(path.join(sourceDir, 'asset.txt'), 'exact asset bytes\n');
    const installations = createSkillInstallations({
      fsFactory,
      audit: makeAudit().audit,
      localSkillsDirectory,
      snapshotDirectory: path.join(root, 'snapshots'),
      poolDir,
      versionStoreRoot: root,
    });
    await installations.installFromDirectory({ sourceDirectory: sourceDir });
    await installations.installPublished({
      name: 'alpha',
      targetSkillsDirectory: path.join(root, 'receiver', 'skills'),
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await cleanupTempDir(root);
  });

  it('local install creates real per-skill repository and user copy', () => {
    expect(fs.readFileSync(path.join(userTarget, 'SKILL.md'), 'utf8')).toBe(sourceBytes);
    expect(fs.statSync(path.join(root, 'version-store', 'alpha', 'repository', '.git')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(root, 'version-store', 'alpha', 'workspaces')).isDirectory()).toBe(true);
  }, TIMEOUT_MS);

  it('pinned install copies the real published bytes', async () => {
    expect(fs.readFileSync(path.join(pinnedTarget, 'SKILL.md'), 'utf8')).toBe(sourceBytes);
    expect(fs.readFileSync(path.join(pinnedTarget, 'asset.txt'), 'utf8')).toBe('exact asset bytes\n');
    const pool = createSkillPool({ poolDir, versionStoreRoot: root, fsFactory, audit: makeAudit().audit });
    await expect(pool.loadPublished('alpha')).resolves.toBe(sourceBytes);
  }, TIMEOUT_MS);

  it('a concurrent publication does not change the source version fixed for an in-progress install', async () => {
    const concurrentPoolDir = path.join(root, 'concurrent-pool');
    const skillName = 'beta';
    const repositoryDir = path.join(root, 'version-store', skillName, 'repository');
    const v1 = '---\nname: beta\ndescription: beta v1\n---\n# beta v1\n';
    const v2 = '---\nname: beta\ndescription: beta v2\n---\n# beta v2\n';
    const sourceDir = path.join(root, 'concurrent-source', skillName);
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'SKILL.md'), v1);
    fs.writeFileSync(path.join(sourceDir, 'asset.txt'), 'v1 asset\n');
    const audit = makeAudit().audit;
    const pool = createSkillPool({ poolDir: concurrentPoolDir, versionStoreRoot: root, fsFactory, audit });
    const { version: v1Version } = await pool.createSkill({ name: skillName, sourceDir, note: null });
    const editor = createSkillPoolEdit({ pool, fsFactory, audit });
    let exportHooks = 0;
    let v2Version: string | undefined;
    const concurrentFactory = (baseDir: string): FileSystem => {
      const real = fsFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(repositoryDir)) {
        const ensureDir = real.ensureDir.bind(real);
        real.ensureDir = async (relative: string) => {
          if (relative === path.join('.git', 'version-store', 'index') && v2Version === undefined) {
            exportHooks += 1;
            const edit = await editor.beginEdit({ skillName });
            fs.writeFileSync(path.join(edit.path, 'SKILL.md'), v2);
            fs.writeFileSync(path.join(edit.path, 'asset.txt'), 'v2 asset\n');
            const submitted = await editor.submitEdit({ editId: edit.editId, note: 'concurrent v2' });
            if (submitted.kind !== 'published') throw new Error(`concurrent publish failed: ${submitted.kind}`);
            v2Version = submitted.version;
          }
          return ensureDir(relative);
        };
      }
      return real;
    };
    const targetSkillsDirectory = path.join(root, 'concurrent-receiver', 'skills');
    const installations = createSkillInstallations({
      fsFactory: concurrentFactory,
      audit,
      localSkillsDirectory: path.join(root, 'unused-local', 'skills'),
      snapshotDirectory: path.join(root, 'unused-snapshots'),
      poolDir: concurrentPoolDir,
      versionStoreRoot: root,
    });

    const result = await installations.installPublished({ name: skillName, targetSkillsDirectory });

    expect(exportHooks).toBe(1);
    expect(result.sourceVersion).toBe(v1Version);
    expect(v2Version).toEqual(expect.any(String));
    expect(v2Version).not.toBe(v1Version);
    expect(fs.readFileSync(path.join(targetSkillsDirectory, skillName, 'SKILL.md'), 'utf8')).toBe(v1);
    expect(fs.readFileSync(path.join(targetSkillsDirectory, skillName, 'asset.txt'), 'utf8')).toBe('v1 asset\n');
    await expect(pool.readPublished(skillName)).resolves.toEqual({ name: skillName, sourceVersion: v2Version });
    await expect(pool.loadPublished(skillName)).resolves.toBe(v2);
  }, TIMEOUT_MS);
});
