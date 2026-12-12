import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createSkillInstallations } from '../../src/foundation/skill-system/index.js';
import { createSkillPool } from '../../src/foundation/skill-system/skill-pool.js';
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
      localInstallationDirectory: path.join(root, 'snapshots'),
      poolDir,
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
    expect(fs.statSync(path.join(poolDir, 'alpha', 'repository', '.git')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(poolDir, 'alpha', 'workspaces')).isDirectory()).toBe(true);
  }, TIMEOUT_MS);

  it('pinned install copies the real published bytes', async () => {
    expect(fs.readFileSync(path.join(pinnedTarget, 'SKILL.md'), 'utf8')).toBe(sourceBytes);
    expect(fs.readFileSync(path.join(pinnedTarget, 'asset.txt'), 'utf8')).toBe('exact asset bytes\n');
    const pool = createSkillPool({ poolDir, fsFactory, audit: makeAudit().audit });
    await expect(pool.loadPublished('alpha')).resolves.toBe(sourceBytes);
  }, TIMEOUT_MS);
});
