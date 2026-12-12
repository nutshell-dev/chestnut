/** Phase 2340 Step D：池来源安装在 begin 固定 published 版本。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { skillInstallClawCommand, skillInstallUserCommand } from '../../src/cli/commands/skill.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import * as skillPoolModule from '../../src/foundation/skill-system/skill-pool.js';
import { createSkillPoolEdit } from '../../src/foundation/skill-system/skill-pool-edit.js';
import { makeAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const WORKFLOW_TEST_TIMEOUT_MS = 60_000;
const originalCreateSkillPool = skillPoolModule.createSkillPool;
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
  const clawSkillDir = () => path.join(clawDir(), 'skills', 'myskill');
  const makePool = () => originalCreateSkillPool({ poolDir: poolDir(), fsFactory, audit: makeAudit().audit });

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

  it('fresh 安装固定 begin 选定的 commit，成功 audit 记录来源 commit', async () => {
    const v1 = await publishInitial();
    expect(v1).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.statSync(path.join(poolDir(), 'myskill', 'repository', '.git')).isDirectory()).toBe(true);
    fs.mkdirSync(clawDir(), { recursive: true });
    const { audit, events } = makeAudit();
    await skillInstallClawCommand(deps, 'bob', 'myskill', { audit });
    expect(fs.readFileSync(path.join(clawSkillDir(), 'SKILL.md'), 'utf8')).toBe(skillMd('v1'));
    const installEvents = events.filter(event => event[0] === 'cli_skill_install');
    expect(installEvents).toHaveLength(1);
    expect(installEvents[0]).toContain(`source_version=${v1}`);
    expect(fs.readdirSync(path.dirname(clawSkillDir())).filter(name => name.startsWith('.skill-'))).toEqual([]);
  }, WORKFLOW_TEST_TIMEOUT_MS);

  it('并发新发布不改变本次来源：begin 选定 v1 后 dispatch 发布 v2，安装仍是 v1', async () => {
    const v1 = await publishInitial();
    fs.mkdirSync(clawDir(), { recursive: true });
    const editor = createSkillPoolEdit({ pool: makePool(), fsFactory, audit: makeAudit().audit });
    let publishedV2 = false;
    const exported: string[] = [];
    vi.spyOn(skillPoolModule, 'createSkillPool').mockImplementation(options => {
      const real = originalCreateSkillPool(options);
      return Object.assign(Object.create(real) as skillPoolModule.SkillPool, {
        exportPublished: async (input: { name: string; version: string; destination: string }) => {
          exported.push(input.version);
          if (!publishedV2) {
            publishedV2 = true;
            const edit = await editor.beginEdit({ skillName: 'myskill' });
            fs.writeFileSync(path.join(edit.path, 'SKILL.md'), skillMd('v2'));
            fs.writeFileSync(path.join(edit.path, 'run.sh'), 'echo v2\n');
            await expect(editor.submitEdit({ editId: edit.editId, note: 'concurrent v2' }))
              .resolves.toMatchObject({ kind: 'published' });
          }
          return real.exportPublished(input);
        },
      });
    });

    await skillInstallClawCommand(deps, 'bob', 'myskill');
    expect(exported).toEqual([v1]);
    expect(fs.readFileSync(path.join(clawSkillDir(), 'SKILL.md'), 'utf8')).toBe(skillMd('v1'));
    expect(fs.readFileSync(path.join(clawSkillDir(), 'run.sh'), 'utf8')).toBe('echo v1\n');
    await expect(makePool().loadPublished('myskill')).resolves.toBe(skillMd('v2'));
  }, WORKFLOW_TEST_TIMEOUT_MS);
});
