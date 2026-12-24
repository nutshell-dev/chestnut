/**
 * Phase 1929 Step C：`dispatch-skill list` 已发布池列表契约测试。
 *
 * - 同名三份 fixture 隔离：Motion 自有、claw 自有、已发布池同名不同描述——
 *   列表只含已发布池版本，两个 list 各读正确 owner；
 * - 遗留库根/服务损坏非零失败（不伪装空集、cause 保留 typed 错误）。
 * - 注入的 audit 会交给 owner（不断言 SkillSystem 的事件名）。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsSync from 'fs';
import * as path from 'path';
import { dispatchSkillListCommand } from '../../src/cli/commands/dispatch-skill-list.js';
import { CliError } from '../../src/cli/errors.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createSkillVersions, SkillVersionError } from '../../src/core/evolution-system/index.js';
import { createSkillPool } from '../../src/core/evolution-system/skill-pool.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import {
  createLightweightVersionStoreAccess,
  createRealAudit,
} from '../core/evolution-system/helpers/skill-pool-fixture.js';
import { createBufferedCliOutput } from '../helpers/cli-output.js';

const SKILL_MD = (name: string, desc: string, body: string) =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

describe('dispatch-skill list（phase 1929 Step C）', () => {
  let tmpDir: string;
  let savedRoot: string | undefined;
  let versionStore: ReturnType<typeof createLightweightVersionStoreAccess>;
  let auditHarness: ReturnType<typeof createRealAudit>;

  const buffered = createBufferedCliOutput();
  const deps = {
    fsFactory: (baseDir: string): FileSystem => createNoFsyncFileSystem(baseDir),
    output: buffered.output,
  };
  const dispatchDir = () => path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'dispatch-skills');

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('dispatch-skill-list-');
    versionStore = createLightweightVersionStoreAccess();
    auditHarness = createRealAudit(tmpDir, 'no-fsync');
    savedRoot = process.env.CHESTNUT_ROOT;
    process.env.CHESTNUT_ROOT = tmpDir;
    buffered.clear();
  });

  afterEach(async () => {
    auditHarness.dispose();
    if (savedRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = savedRoot;
    await cleanupTempDir(tmpDir);
  });

  function stdout(): string {
    return buffered.stdoutText();
  }

  /** 经技能池创建入口真发布一个技能（source 为真实目录，非 fake 字符串）。 */
  async function publish(name: string, desc: string, body: string): Promise<void> {
    const src = path.join(tmpDir, 'src-fixtures', name);
    fsSync.mkdirSync(src, { recursive: true });
    fsSync.writeFileSync(path.join(src, 'SKILL.md'), SKILL_MD(name, desc, body));
    const pool = createSkillPool({
      poolDir: dispatchDir(),
      versionStoreRoot: path.join(tmpDir, '.chestnut', 'motion'),
      rosterPath: path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'evolution', 'dispatch-skills.json'),
      fsFactory: deps.fsFactory,
      audit: auditHarness.audit,
      versionStore,
    });
    await pool.createSkill({
      name,
      sourceDir: src,
      note: JSON.stringify({ actor: 'user-install', reason: 'test fixture publish', sourceRefs: [src] }),
    });
  }

  const createVersions: typeof createSkillVersions = options => createSkillVersions({
    ...options,
    versionStore,
  });

  it('同名三份隔离：Motion/claw 自有副本不混入，列表只含已发布池版本', async () => {
    // Motion 自有副本（同名不同描述）
    const motionSkill = path.join(tmpDir, '.chestnut', 'motion', 'skills', 'shared');
    fsSync.mkdirSync(motionSkill, { recursive: true });
    fsSync.writeFileSync(path.join(motionSkill, 'SKILL.md'), SKILL_MD('shared', 'motion self copy', '# Motion\n'));
    // claw 自有副本（同名不同描述）
    const clawSkill = path.join(tmpDir, '.chestnut', 'claws', 'alice', 'skills', 'shared');
    fsSync.mkdirSync(clawSkill, { recursive: true });
    fsSync.writeFileSync(path.join(clawSkill, 'SKILL.md'), SKILL_MD('shared', 'claw self copy', '# Claw\n'));
    // 已发布池版本（同名不同描述）
    await publish('shared', 'dispatch pool published', '# Pool\n');

    await dispatchSkillListCommand(deps, { createSkillVersions: createVersions });

    const out = stdout();
    expect(out.startsWith('Dispatch skill pool (published):\n')).toBe(true);
    expect(out).toContain('shared: dispatch pool published');
    expect(out).not.toContain('motion self copy');
    expect(out).not.toContain('claw self copy');
  });

  it('遗留库根/服务损坏：store_error 非零 typed 失败，不伪装空集', async () => {
    // 遗留布局把池目录本身当版本库根；新池在读取时以 store_error fail-loud。
    const failing = new SkillVersionError('store_error', 'skill pool root is a version repository (unsupported legacy layout)', { evidence: ['x'] });
    const failingFactory: typeof createSkillVersions = async () => {
      throw failing;
    };
    const err = await dispatchSkillListCommand(deps, { createSkillVersions: failingFactory }).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect(String(err)).toContain('store_error');
    expect((err as CliError & { cause?: unknown }).cause).toBe(failing); // typed 错误不吞
    expect(stdout()).toBe(''); // 失败不输出半个列表

    // 未知错误原样上抛（不吞咽成空列表）
    const boomFactory: typeof createSkillVersions = async () => { throw new Error('boom'); };
    await expect(dispatchSkillListCommand(deps, { createSkillVersions: boomFactory }))
      .rejects.toThrow('boom');
  });

  it('审计传递：注入 audit 收到 owner 事件', async () => {
    await publish('alpha', 'pool alpha', '# Alpha\n');
    const listAudit = createRealAudit(tmpDir, 'no-fsync', 'list-audit.tsv');
    try {
      await dispatchSkillListCommand(deps, { createSkillVersions: createVersions, audit: listAudit.audit });
      expect((await listAudit.readEvents()).length).toBeGreaterThan(0);
    } finally {
      listAudit.dispose();
    }
    expect(stdout()).toContain('alpha: pool alpha');
  });
});
