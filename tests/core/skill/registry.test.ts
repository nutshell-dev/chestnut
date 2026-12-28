import { SKILLS_DIR_DEFAULT } from '../../../src/foundation/skill-system/skill-paths.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SkillSystem, SkillDuplicateError } from '../../../src/foundation/skill-system/registry.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import { ToolError } from '../../../src/foundation/tools/errors.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
// phase 1909 Step C（M17）：断言期望值经模板单源，不复制字面（防双源）
import {
  AVAILABLE_SKILLS_HEADING,
  NO_SKILLS_LOADED,
  skillLine,
} from '../../../src/templates/messages/index.js';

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

function makeSkillMd(frontmatter: Record<string, string>, body = '# Skill body'): string {
  const lines = ['---'];
  for (const [k, v] of Object.entries(frontmatter)) lines.push(`${k}: ${v}`);
  lines.push('---', body, '');
  return lines.join('\n');
}

describe('SkillSystem', () => {
  let root: string;
  let io: FileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-registry-');
    io = createNoFsyncFileSystem(root);
    audit = createAuditWriter(io, 'audit.tsv', null);
  });

  afterEach(async () => {
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(root);
  });

  async function writeSkill(dir: string, frontmatter: Record<string, string>, body?: string): Promise<void> {
    await io.writeAtomic(`${dir}/SKILL.md`, makeSkillMd(frontmatter, body));
  }

  describe('loadAll', () => {
    // @verifies SkillSystem-LOAD-SNAPSHOT
    // @verifies SkillSystem-LOAD-AUDIT
    it('skillsDir 不存在 → 发 skill_dir_not_found audit 后 return', async () => {
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.loadAll();
      expect(registry.listMeta()).toHaveLength(0);
      const records = await readAudit(io);
      expect(records.map(record => [record.type, ...record.cols])).toEqual([
        ['skill_dir_not_found', 'dir=skills'],
      ]);
    });

    // @verifies SkillSystem-LOAD-SNAPSHOT
    it('skillsDir 存在但空 → 发 skill_registry_loaded count=0', async () => {
      io.ensureDirSync('skills');
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.loadAll();
      expect(registry.listMeta()).toHaveLength(0);
      const loaded = (await readAudit(io)).find(record => record.type === 'skill_registry_loaded');
      expect(loaded?.cols).toEqual(['skills_dir=skills', 'count=0']);
    });

    // @verifies SkillSystem-LOAD-SNAPSHOT
    // @verifies SkillSystem-LOAD-AUDIT
    it('2 skill 正常加载 → 发 skill_registry_loaded count=2', async () => {
      await writeSkill('skills/skill-a', { name: 'alpha', description: 'Alpha desc', version: '1.0.0' });
      await writeSkill('skills/skill-b', { name: 'beta', description: 'Beta desc', version: '2.0.0' });
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.loadAll();
      expect(registry.listMeta()).toHaveLength(2);
      const records = await readAudit(io);
      const loaded = records.find(record => record.type === 'skill_registry_loaded');
      expect(loaded?.cols).toEqual(['skills_dir=skills', 'count=2']);
    });

    // @verifies SkillSystem-LOAD-SNAPSHOT
    // @verifies SkillSystem-LOAD-AUDIT
    it('单技能 register 失败 → skill_load_failed + continue', async () => {
      await writeSkill('skills/skill-a', { name: 'alpha', description: 'A', version: '1.0.0' });
      await writeSkill('skills/skill-b', { name: 'Bad_Name', description: 'B', version: '1.0.0' });
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.loadAll();
      expect(registry.listMeta()).toHaveLength(1);
      expect(registry.getMeta('alpha')).toBeTruthy();

      const records = await readAudit(io);
      const failed = records.find(record => record.type === 'skill_load_failed');
      expect(failed?.cols[0]).toMatch(/^skill_dir=skills\/skill-b/);
      expect(failed?.cols[1]).toBe('skills_dir=skills');
      expect(failed?.cols[2]).toMatch(/^error=/);
      const loaded = records.find(record => record.type === 'skill_registry_loaded');
      expect(loaded?.cols).toEqual(['skills_dir=skills', 'count=1']);
    });
  });

  describe('register', () => {
    it('正常 → 返回 SkillMeta + 入 metaMap', async () => {
      await writeSkill('skills/gamma', { name: 'gamma', description: 'Gamma desc', version: '3.0.0' });
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      const meta = await registry.register('skills/gamma');
      expect(meta.name).toBe('gamma');
      expect(meta.description).toBe('Gamma desc');
      expect(meta.version).toBe('3.0.0');
      expect(meta.skillDir).toBe('skills/gamma');
      await registry.ensureLoaded();
      expect(registry.getMeta('gamma')).toEqual(meta);
    });

    // @verifies SkillSystem-RESCAN-ISOLATION
    it('duplicate 同名 → skill_duplicate_rejected + throw SkillDuplicateError', async () => {
      const content = makeSkillMd({ name: 'delta', description: 'D', version: '1.0.0' });
      await io.writeAtomic('skills/delta/SKILL.md', content);
      await io.writeAtomic('skills/delta-dup/SKILL.md', content);
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.register('skills/delta');
      await expect(registry.register('skills/delta-dup')).rejects.toThrow(SkillDuplicateError);

      const duplicate = (await readAudit(io)).find(record => record.type === 'skill_duplicate_rejected');
      expect(duplicate?.cols).toEqual([
        'name=delta',
        'existing_skill_dir=skills/delta',
        'attempted_skill_dir=skills/delta-dup',
        'existing_name_source=frontmatter',
        'attempted_name_source=frontmatter',
        'existing_version=1.0.0',
        'attempted_version=1.0.0',
        'version_source=frontmatter',
        'skills_dir=skills',
      ]);
    });

    it('frontmatter 缺字段 → 用默认值 fallback', async () => {
      await io.writeAtomic('skills/epsilon/SKILL.md', '---\n\n---\n');
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      const meta = await registry.register('skills/epsilon');
      expect(meta.name).toBe('epsilon');
      expect(meta.description).toBe('');
      expect(meta.version).toBe('0.0.0');
      const records = await readAudit(io);
      expect(records.find(record => record.type === 'skill_version_invalid')).toBeUndefined();
    });
  });

  describe('loadFull', () => {
    // @verifies SkillSystem-ON-DEMAND-READ
    // @verifies SkillSystem-LOAD-AUDIT
    it('已注册 → 返回 SKILL.md 完整内容且按需读取不写审计', async () => {
      const fullContent = makeSkillMd({ name: 'eta', description: 'E', version: '1.0.0' });
      await io.writeAtomic('skills/eta/SKILL.md', fullContent);
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.loadAll();
      const before = await readAudit(io);
      for (let read = 0; read < 3; read += 1) {
        expect(await registry.loadFull('eta')).toBe(fullContent);
      }
      expect(await readAudit(io)).toEqual(before);
    });

    // @verifies SkillSystem-ON-DEMAND-READ
    it('磁盘编辑后重读最新正文，元信息、摘要与身份查询保持一致', async () => {
      await writeSkill('skills/eta', { name: 'eta', description: 'E', version: '1.0.0' }, '# before');
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.register('skills/eta');
      const edited = makeSkillMd({ name: 'eta', description: 'E', version: '1.0.0' }, '# after');
      await io.writeAtomic('skills/eta/SKILL.md', edited);

      expect(await registry.loadFull('eta')).toBe(edited);
      expect(registry.getMeta('eta')).toEqual(expect.objectContaining({
        name: 'eta', description: 'E', version: '1.0.0', skillDir: 'skills/eta',
      }));
      expect(registry.formatForContext()).toContain(skillLine('eta', 'E'));
      expect(await registry.loadFull('eta')).toBe(edited);
    });

    it('未注册 → 抛 ToolError', async () => {
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await expect(registry.loadFull('nope')).rejects.toThrow(ToolError);
      await expect(registry.loadFull('nope')).rejects.toThrow('Skill "nope" not found');
    });
  });

  describe('formatForContext', () => {
    // @verifies SkillSystem-ON-DEMAND-READ
    it('空 → 固定提示文本', async () => {
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.loadAll();
      expect(registry.formatForContext()).toBe(`${AVAILABLE_SKILLS_HEADING}\n${NO_SKILLS_LOADED}\n`);
    });

    // @verifies SkillSystem-ON-DEMAND-READ
    it('非空 → 列所有 name: description', async () => {
      await writeSkill('skills/skill-x', { name: 'skill-x', description: 'desc-x', version: '1.0.0' });
      await writeSkill('skills/skill-y', { name: 'skill-y', description: 'desc-y', version: '2.0.0' });
      const registry = new SkillSystem(io, SKILLS_DIR_DEFAULT, audit);
      await registry.register('skills/skill-x');
      await registry.register('skills/skill-y');
      await registry.loadAll();
      const formatted = registry.formatForContext();
      expect(formatted).toContain(AVAILABLE_SKILLS_HEADING);
      expect(formatted).toContain(skillLine('skill-x', 'desc-x'));
      expect(formatted).toContain(skillLine('skill-y', 'desc-y'));
    });
  });
});
