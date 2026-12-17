import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createSkillInstallations } from '../../src/foundation/skill-system/index.js';
import { makeAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const TIMEOUT_MS = 60_000;
const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

describe('Phase 2340 Step D integration: create-only directory installation', () => {
  let root: string;
  let userTarget: string;
  let sourceBytes: string;

  beforeAll(async () => {
    root = await createTrackedTempDir('skill-install-create-integration-');
    const localSkillsDirectory = path.join(root, 'motion', 'skills');
    userTarget = path.join(localSkillsDirectory, 'alpha');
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
    });
    await installations.installFromDirectory({ sourceDirectory: sourceDir });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await cleanupTempDir(root);
  });

  it('local install creates the user copy with the exact source bytes', () => {
    expect(fs.readFileSync(path.join(userTarget, 'SKILL.md'), 'utf8')).toBe(sourceBytes);
    expect(fs.readFileSync(path.join(userTarget, 'asset.txt'), 'utf8')).toBe('exact asset bytes\n');
  }, TIMEOUT_MS);
});
