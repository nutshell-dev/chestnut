/**
 * Phase 1913 Step C（RACE-PUBLISH-PRECOMMIT-VISIBILITY）——SkillSystem
 * 读侧发布门控。
 *
 * 验收：
 * - 目标目录带发布态 marker（SKILL.md 已落位、其余资源未落位）→ 不注册
 *   半版本，audit PUBLISH_IN_PROGRESS_SKIPPED 留证；
 * - marker 删除（= 提交）后下一轮 loadAll 注册完整版本；
 * - 隐藏发布/恢复工件目录（.skill-staging-* / .skill-trash-*）不参与注册，
 *   即使含完整 SKILL.md 副本；
 * - marker 只按「在与不在」判定：内容损坏不改变 in_progress 语义。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { SkillSystem } from '../../../src/foundation/skill-system/registry.js';
import { SKILL_PUBLISH_MARKER } from '../../../src/foundation/skill-system/skill-paths.js';
import { SKILL_AUDIT_EVENTS } from '../../../src/foundation/skill-system/audit-events.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';

const SKILL_MD = '---\nname: myskill\ndescription: test skill\nversion: 1.0.0\n---\n# myskill\n';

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

describe('SkillSystem 发布态门控（Phase 1913 Step C）', () => {
  let baseDir: string;
  let skillsDir: string;
  let io: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    baseDir = await createTrackedTempDir('skill-publish-visibility-');
    skillsDir = 'skills';
    fs.mkdirSync(`${baseDir}/skills`, { recursive: true });
    io = new NodeFileSystem({ baseDir });
    audit = createAuditWriter(io, 'audit.tsv', null);
  });

  afterEach(async () => {
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(baseDir);
  });

  function makeSystem(): SkillSystem {
    return new SkillSystem(io, skillsDir, audit);
  }

  function writeSkillDir(name: string, opts?: { marker?: boolean | 'garbage' }): void {
    const dir = `${baseDir}/skills/${name}`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/SKILL.md`, SKILL_MD.replace('myskill', name));
    if (opts?.marker !== undefined) {
      fs.writeFileSync(
        `${dir}/${SKILL_PUBLISH_MARKER}`,
        opts.marker === 'garbage' ? 'not-json{' : JSON.stringify({ source: '/tmp/x', startedAt: 't' }),
      );
    }
  }

  // @verifies SkillSystem-PUBLISH-VISIBILITY
  it('marker 在（SKILL.md 已落位、其余资源未落位）→ 跳过 + audit 留证，不注册半版本', async () => {
    writeSkillDir('committed-skill');
    writeSkillDir('half-skill', { marker: true });
    const system = makeSystem();
    await system.loadAll();

    expect(system.listMeta().map(m => m.name)).toEqual(['committed-skill']);
    await expect(system.loadFull('half-skill')).rejects.toThrow();
    const skipped = (await readAudit(io)).filter(
      record => record.type === SKILL_AUDIT_EVENTS.PUBLISH_IN_PROGRESS_SKIPPED);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.cols.join(' ')).toContain('half-skill');
  });

  // @verifies SkillSystem-PUBLISH-VISIBILITY
  it('marker 删除（提交）后下一轮 loadAll 注册完整版本', async () => {
    writeSkillDir('half-skill', { marker: true });
    const system = makeSystem();

    await system.loadAll();
    expect(system.listMeta()).toEqual([]);
    await expect(system.loadFull('half-skill')).rejects.toThrow();

    // 提交 = 删 marker（单向事实）
    fs.rmSync(`${baseDir}/skills/half-skill/${SKILL_PUBLISH_MARKER}`);
    await system.loadAll();
    expect(system.listMeta().map(m => m.name)).toEqual(['half-skill']);
    expect(await system.loadFull('half-skill')).toBe(SKILL_MD.replace('myskill', 'half-skill'));
  });

  // @verifies SkillSystem-PUBLISH-VISIBILITY
  it('隐藏发布/恢复工件目录（.skill-staging-* 含完整 SKILL.md）不参与注册', async () => {
    writeSkillDir('committed-skill');
    // staging 目录：完整内容副本（含同名 frontmatter），不跳过会 duplicate
    writeSkillDir('.skill-staging-deadbeef');
    const system = makeSystem();
    await system.loadAll();

    expect(system.listMeta().map(m => m.name)).toEqual(['committed-skill']);
    expect((await readAudit(io)).filter(
      record => record.type === SKILL_AUDIT_EVENTS.DUPLICATE_REJECTED)).toEqual([]);
  });
});
