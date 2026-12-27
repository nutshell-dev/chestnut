import { makeTestAgentAccess } from '../helpers/agent-access.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createSkillTool } from '../../src/foundation/skill-system/tools/skill.js';
import { SkillSystem } from '../../src/foundation/skill-system/registry.js';
import { ExecContextImpl } from '../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createAuditWriter } from '../../src/foundation/audit/index.js';
import { createAuditReader, type AuditRecord } from '../../src/foundation/audit/reader.js';
import type { FileSystem } from '../../src/foundation/fs/types.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const SKILL_MD = '---\nname: my-skill\ndescription: test\nversion: 1.0.0\n---\n# My Skill\nFull content.\n';

async function readAudit(fsImpl: FileSystem): Promise<AuditRecord[]> {
  const reader = createAuditReader(fsImpl, 'audit.tsv');
  const records: AuditRecord[] = [];
  try {
    for await (const record of reader.read()) records.push(record);
  } finally {
    reader.close();
  }
  return records;
}

describe('skill tool own library', () => {
  let tempDir: string;
  let io: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let skillSystem: SkillSystem;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('skill-tool-');
    io = new NodeFileSystem({ baseDir: tempDir });
    audit = createAuditWriter(io, 'audit.tsv', null);
    await io.writeAtomic('skills/my-skill/SKILL.md', SKILL_MD);
    skillSystem = new SkillSystem(io, 'skills', audit);
  });

  afterEach(async () => {
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
  });

  function makeCtx() {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test',
      clawDir: tempDir,
      profile: 'full',
      fs: io,
      auditWriter: audit,
    });
  }

  // @verifies SkillSystem-TOOL-SELF-ONLY
  it('schema exposes only name (no scope)', () => {
    const tool = createSkillTool(skillSystem);
    expect(tool.name).toBe('skill');
    expect(Object.keys((tool.schema.properties ?? {}) as Record<string, unknown>)).toEqual(['name']);
  });

  // @verifies SkillSystem-TOOL-SELF-ONLY
  it('returns SKILL.md content from the own skill library', async () => {
    const tool = createSkillTool(skillSystem);
    const result = await tool.execute({ name: 'my-skill' }, makeCtx());
    expect(result.success).toBe(true);
    expect(result.content).toContain('Full content.');
    expect(result.metadata).toEqual({ name: 'my-skill' });
    expect((await readAudit(io)).some(record => record.type === 'skill_registry_loaded')).toBe(true);
  });

  // @verifies SkillSystem-TOOL-SELF-ONLY
  // @verifies SkillSystem-ON-DEMAND-READ
  it('returns edited SKILL.md content after an on-disk update', async () => {
    const tool = createSkillTool(skillSystem);
    expect((await tool.execute({ name: 'my-skill' }, makeCtx())).content).toContain('Full content.');
    await io.writeAtomic('skills/my-skill/SKILL.md', SKILL_MD.replace('Full content.', 'Edited content.'));
    const result = await tool.execute({ name: 'my-skill' }, makeCtx());
    expect(result.success).toBe(true);
    expect(result.content).toContain('Edited content.');
    expect(result.content).not.toContain('Full content.');
  });

  // @verifies SkillSystem-TOOL-SELF-ONLY
  it('returns failure (not throw) when loadFull rejects', async () => {
    const tool = createSkillTool(skillSystem);
    const result = await tool.execute({ name: 'non-existent' }, makeCtx());
    expect(result.success).toBe(false);
    expect(result.content).toContain('non-existent');
  });
});
