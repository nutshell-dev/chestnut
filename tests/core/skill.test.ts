import { makeTestAgentAccess } from '../helpers/agent-access.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createSkillTool } from '../../src/foundation/skill-system/tools/skill.js';
import type { SkillSystem } from '../../src/foundation/skill-system/index.js';
import { ExecContextImpl } from '../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';

async function createTempDir(): Promise<string> {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const d = path.join(tmpdir(), `skill-test-${randomUUID()}`);
  await fs.mkdir(d, { recursive: true });
  return d;
}

describe('skill tool own library', () => {
  let tempDir: string;
  let mockFs: NodeFileSystem;

  beforeEach(async () => {
    tempDir = await createTempDir();
    mockFs = new NodeFileSystem({ baseDir: tempDir });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
  });

  function makeCtx() {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test',
      clawDir: tempDir,
      profile: 'full',
      fs: mockFs,
      auditWriter: { write: () => {} } as unknown as AuditLog,
    });
  }

  it('schema exposes only name (no scope)', () => {
    const tool = createSkillTool({} as unknown as SkillSystem);
    expect(tool.name).toBe('skill');
    expect(Object.keys((tool.schema.properties ?? {}) as Record<string, unknown>)).toEqual(['name']);
  });

  it('returns SKILL.md content from the own skill library', async () => {
    const tool = createSkillTool({ loadFull: async () => '# My Skill\nFull content.' } as unknown as SkillSystem);
    const result = await tool.execute({ name: 'my-skill' }, makeCtx());
    expect(result.success).toBe(true);
    expect(result.content).toContain('Full content.');
    expect(result.metadata).toEqual({ name: 'my-skill' });
  });

  it('returns failure (not throw) when loadFull rejects', async () => {
    const tool = createSkillTool({
      loadFull: async () => { throw new Error('unknown skill'); },
    } as unknown as SkillSystem);
    const result = await tool.execute({ name: 'non-existent' }, makeCtx());
    expect(result.success).toBe(false);
    expect(result.content).toContain('non-existent');
  });
});
