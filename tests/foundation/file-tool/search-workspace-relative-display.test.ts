import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { promises as fs } from 'fs';
import { readTool, searchTool } from '../../../src/foundation/file-tool/index.js';
import { SEARCH_PREVIEW_LIMIT } from '../../../src/foundation/file-tool/constants.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

// @verifies FileTool-SEARCH-RESULTS
// @verifies FileTool-SEARCH-SAVE
describe('search tool — workspace-relative display (phase 776 + 1422)', () => {
  let tempDir: string;
  let clawDir: string;
  let workspaceDir: string;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;
  let realFs: NodeFileSystem;

  beforeEach(async () => {
    tempDir = await createTempDir();
    clawDir = path.join(tempDir, 'claw');
    workspaceDir = path.join(clawDir, 'clawspace');
    const auditDir = path.join(tempDir, 'audit');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });
    realFs = new NodeFileSystem({ baseDir: clawDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
  });

  afterEach(async () => {
    reader.close();
    await audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
  });

  function makeCtx(workspace = workspaceDir): ExecContextImpl {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'claw',
      clawDir,
      workspaceDir: workspace,
      syncDir: path.join(clawDir, 'tasks', 'sync'),
      profile: 'full',
      fs: realFs,
      auditWriter: audit,
      permissionChecker: createClawPermissionChecker({ audit, clawDir, strict: true, fs: realFs }),
    });
  }

  it('same-claw default path: displays foo.txt not clawspace/foo.txt', async () => {
    await fs.writeFile(path.join(workspaceDir, 'foo.txt'), 'needle in haystack');
    const result = await searchTool.execute({ text: 'needle' }, makeCtx());
    expect(result.success).toBe(true);
    expect(result.content).toContain('[Content matches]');
    expect(result.content).toContain('foo.txt');
    expect(result.content).toContain('1: needle in haystack');
    expect(result.content).not.toContain('clawspace/foo.txt');
  });

  it('same-claw path "..": displays MEMORY.md without a clawspace prefix', async () => {
    await fs.writeFile(path.join(clawDir, 'MEMORY.md'), 'needle memory');
    const result = await searchTool.execute({ text: 'needle', path: '..' }, makeCtx());
    expect(result.success).toBe(true);
    expect(result.content).toContain('MEMORY.md');
    expect(result.content).toContain('1: needle memory');
    expect(result.content).not.toContain('clawspace/');
  });

  it('overflow uses a workspace-relative retrieval path that read can resolve', async () => {
    await fs.mkdir(path.join(workspaceDir, 'sub'), { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, 'sub', 'many.txt'),
      Array.from(
        { length: SEARCH_PREVIEW_LIMIT + 1 },
        (_, index) => `needle-${String(index).padStart(3, '0')}`,
      ).join('\n'),
    );
    const ctx = makeCtx();
    const result = await searchTool.execute({ text: 'needle' }, ctx);
    expect(result.success).toBe(true);
    expect(result.content).toContain('sub/many.txt');
    expect(result.content).not.toContain('clawspace/sub/many.txt');
    expect(result.content).toContain('Full results saved at ../tasks/sync/search/');
    const hinted = /Full results saved at (\.\.\/tasks\/sync\/search\/[^\s)]+\.md)/.exec(result.content);
    expect(hinted).not.toBeNull();
    const artifactRel = hinted![1]!;
    const artifactAbs = path.resolve(workspaceDir, artifactRel);
    expect(artifactAbs.startsWith(path.join(clawDir, 'tasks', 'sync', 'search'))).toBe(true);
    expect(await fs.readFile(artifactAbs, 'utf8')).toContain('needle-000');
    expect(result.metadata?.output?.artifact).toEqual({ kind: 'durable', path: artifactRel });

    const readBack = await readTool.execute({ path: artifactRel, offset: 1, limit: 200 }, ctx);
    expect(readBack.success).toBe(true);
    expect(readBack.content).toContain('[Content matches]');
    expect(readBack.content).toContain('needle-000');
  });

  it('same-claw nested subdir: displays sub/bar.txt not clawspace/sub/bar.txt', async () => {
    await fs.mkdir(path.join(workspaceDir, 'sub'), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'sub', 'bar.txt'), 'needle nested');
    const result = await searchTool.execute({ text: 'needle' }, makeCtx());
    expect(result.success).toBe(true);
    expect(result.content).toContain('sub/bar.txt');
    expect(result.content).toContain('1: needle nested');
    expect(result.content).not.toContain('clawspace/sub/');
  });

  it('subagent workspace displays paths relative to its own root', async () => {
    const subagentWorkspace = path.join(clawDir, 'tasks', 'subagents', 'task-123');
    await fs.mkdir(subagentWorkspace, { recursive: true });
    await fs.writeFile(path.join(subagentWorkspace, 'foo.txt'), 'needle subagent');
    const result = await searchTool.execute({ text: 'needle' }, makeCtx(subagentWorkspace));
    expect(result.success).toBe(true);
    expect(result.content).toContain('foo.txt');
    expect(result.content).toContain('1: needle subagent');
    expect(result.content).not.toContain('tasks/subagents/task-123/foo.txt');
  });
});
