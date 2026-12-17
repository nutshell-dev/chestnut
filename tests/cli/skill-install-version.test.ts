/** Phase 2340 Step D：池来源安装在 begin 固定 published 版本。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { skillInstallClawCommand, skillInstallUserCommand } from '../../src/cli/commands/skill.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createSkillPool } from '../../src/core/evolution-system/skill-pool.js';
import { makeAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const WORKFLOW_TEST_TIMEOUT_MS = 60_000;
const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });
const deps = { fsFactory };
const skillMd = (version: string): string =>
  `---\nname: myskill\ndescription: myskill ${version}\n---\n# myskill ${version}\n`;

describe('Phase 2340 Step D CLI: pinned source version', () => {
  let root: string;
  let originalRoot: string | undefined;
  let sourceCounter: number;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-install-version-');
    originalRoot = process.env.CHESTNUT_ROOT;
    process.env.CHESTNUT_ROOT = root;
    sourceCounter = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = originalRoot;
    await cleanupTempDir(root);
  });

  const poolDir = () => path.join(root, '.chestnut', 'motion', 'clawspace', 'dispatch-skills');
  const clawDir = () => path.join(root, '.chestnut', 'claws', 'bob');
  const makePool = () => createSkillPool({
    poolDir: poolDir(),
    versionStoreRoot: path.join(root, '.chestnut', 'motion'),
    rosterPath: path.join(root, '.chestnut', 'motion', 'clawspace', 'evolution', 'dispatch-skills.json'),
    fsFactory,
    audit: makeAudit().audit,
  });

  function source(version: string): string {
    const directory = path.join(root, `source-${sourceCounter++}`, 'myskill');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), skillMd(version));
    fs.writeFileSync(path.join(directory, 'run.sh'), `echo ${version}\n`);
    return directory;
  }

  async function publishInitial(): Promise<string> {
    await skillInstallUserCommand(deps, source('v1'));
    return (await makePool().readPublished('myskill')).sourceVersion;
  }

  it('fresh 安装成功时 cli_skill_install 恰记录一次来源 commit', async () => {
    const v1 = await publishInitial();
    fs.mkdirSync(clawDir(), { recursive: true });
    const { audit, events } = makeAudit();
    await skillInstallClawCommand(deps, 'bob', 'myskill', { audit });
    const installEvents = events.filter(event => event[0] === 'cli_skill_install');
    expect(installEvents).toHaveLength(1);
    expect(installEvents[0]).toContain(`source_version=${v1}`);
    const exportParent = path.join(root, 'skill-install', 'pool-export');
    expect(fs.existsSync(exportParent) ? fs.readdirSync(exportParent) : []).toEqual([]);

    await expect(skillInstallClawCommand(deps, 'bob', 'myskill', { audit })).rejects.toThrow();
    expect(fs.existsSync(exportParent) ? fs.readdirSync(exportParent) : []).toEqual([]);
  }, WORKFLOW_TEST_TIMEOUT_MS);
});
