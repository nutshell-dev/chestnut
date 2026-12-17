import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { createSkillTool } from '../../../src/foundation/skill-system/tools/skill.js';
import type { SkillSystem } from '../../../src/foundation/skill-system/index.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import {
  createDispatchSkillTool,
  DISPATCH_SKILLS_PATH,
  type DispatchSkillToolDeps,
} from '../../../src/core/evolution-system/index.js';

async function createTempDir(): Promise<string> {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const dir = path.join(tmpdir(), `dispatch-skill-tool-test-${randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function makeVersions(published: { version: string }): DispatchSkillToolDeps['skillVersions'] {
  return {
    readPublished: async (name: string) => ({ name, sourceVersion: published.version }),
    exportSkillVersion: async ({ destination, version }: { name: string; version: string; destination: string }) => {
      await fs.mkdir(destination, { recursive: true });
      await fs.writeFile(path.join(destination, 'SKILL.md'), `published ${version}`);
    },
  };
}

describe('dispatch skill tool', () => {
  let tempDir: string;
  let systemFs: NodeFileSystem;

  beforeEach(async () => {
    tempDir = await createTempDir();
    systemFs = new NodeFileSystem({ baseDir: tempDir });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
  });

  function makeCtx() {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'motion',
      clawDir: tempDir,
      profile: 'full',
      fs: systemFs,
      auditWriter: { write: () => {} } as unknown as AuditLog,
    });
  }

  function makeTool(versions: DispatchSkillToolDeps['skillVersions'] = makeVersions({ version: 'v1' })) {
    const base = createSkillTool({ loadFull: async () => '# own' } as unknown as SkillSystem);
    return createDispatchSkillTool(base, { skillVersions: versions, fs: systemFs });
  }

  it('schema adds scope with default self and makes the tool writable', () => {
    const tool = makeTool();
    const properties = tool.schema.properties as Record<string, { enum?: string[]; default?: string }>;
    expect(Object.keys(properties)).toEqual(['name', 'scope']);
    expect(properties.scope.enum).toEqual(['self', 'dispatch']);
    expect(properties.scope.default).toBe('self');
    expect(tool.readonly).toBe(false);
  });

  it('self delegates to base and returns SKILL.md content', async () => {
    const tool = makeTool();
    for (const args of [{ name: 'x' }, { name: 'x', scope: 'self' }]) {
      const result = await tool.execute(args, makeCtx());
      expect(result.success).toBe(true);
      expect(result.content).toBe('# own');
    }
  });

  it('dispatch exports the published version and returns its path and version', async () => {
    const result = await makeTool().execute({ name: 'my-skill', scope: 'dispatch' }, makeCtx());
    const destination = path.join(tempDir, DISPATCH_SKILLS_PATH, 'my-skill', 'v1');
    expect(result.success).toBe(true);
    expect(result.content).toBe(destination);
    expect(result.metadata).toEqual({ name: 'my-skill', version: 'v1', path: destination });
    await expect(fs.readFile(path.join(destination, 'SKILL.md'), 'utf8')).resolves.toBe('published v1');
  });

  it('dispatch removes the previous export directory on the next call', async () => {
    const published = { version: 'v1' };
    const tool = makeTool(makeVersions(published));
    await tool.execute({ name: 'my-skill', scope: 'dispatch' }, makeCtx());
    published.version = 'v2';
    const result = await tool.execute({ name: 'my-skill', scope: 'dispatch' }, makeCtx());
    const skillDir = path.join(DISPATCH_SKILLS_PATH, 'my-skill');
    expect(result.success).toBe(true);
    await expect(systemFs.exists(path.join(skillDir, 'v1'))).resolves.toBe(false);
    await expect(systemFs.exists(path.join(skillDir, 'v2'))).resolves.toBe(true);
    await expect(fs.readFile(path.join(tempDir, skillDir, 'v2', 'SKILL.md'), 'utf8'))
      .resolves.toBe('published v2');
  });

  it('dispatch failure returns success false without throwing', async () => {
    const versions = {
      ...makeVersions({ version: 'v1' }),
      readPublished: async () => { throw new Error('not published'); },
    };
    const result = await makeTool(versions).execute({ name: 'broken-skill', scope: 'dispatch' }, makeCtx());
    expect(result.success).toBe(false);
    expect(result.content).toContain('broken-skill');
    expect(result.content).toContain('not published');
  });

  it('invalid scope returns failure', async () => {
    const result = await makeTool().execute({ name: 'my-skill', scope: 'bogus' }, makeCtx());
    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_scope');
  });
});
