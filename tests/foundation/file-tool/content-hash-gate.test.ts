import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';
import { editTool } from '../../../src/foundation/file-tool/edit.js';
import { multiEditTool } from '../../../src/foundation/file-tool/multi_edit.js';
import { readTool } from '../../../src/foundation/file-tool/read.js';
import { writeTool } from '../../../src/foundation/file-tool/write.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import {
  createToolExecutor,
  createToolRegistry,
  type ExecContext,
  type IToolExecutor,
} from '../../../src/foundation/tools/index.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

type OverwriteTool = 'write' | 'edit' | 'multi_edit';
const TOOLS: readonly OverwriteTool[] = ['write', 'edit', 'multi_edit'];
const INITIAL = 'foo foo tail\n';
const CHANGED = 'bar bar tail\n';

function operation(tool: OverwriteTool): Record<string, unknown> {
  switch (tool) {
    case 'write': return { path: 'data.txt', content: 'WRITTEN\n' };
    case 'edit': return { path: 'data.txt', oldText: 'bar', newText: 'BAR', replaceAll: true };
    case 'multi_edit': return {
      path: 'data.txt',
      edits: [{ oldText: 'bar', newText: 'BAR', replaceAll: true }],
    };
  }
}

function sameContentOperation(tool: OverwriteTool): Record<string, unknown> {
  if (tool === 'edit') return { ...operation(tool), oldText: 'foo', newText: 'bar' };
  if (tool === 'multi_edit') return {
    path: 'data.txt',
    edits: [
      { oldText: 'foo', newText: 'bar', replaceAll: true },
      { oldText: 'tail', newText: 'TAIL' },
    ],
  };
  return operation(tool);
}

describe('Phase 2281 C04-C05: all overwrite consumers compare pure content hashes', () => {
  let tempDir: string;
  let workspaceDir: string;
  let targetPath: string;
  let nfs: NodeFileSystem;
  let ctx: ExecContext;
  let executor: IToolExecutor;

  beforeEach(async () => {
    tempDir = await createTempDir('chestnut-phase2281-c-hash-');
    workspaceDir = path.join(tempDir, 'clawspace');
    targetPath = path.join(workspaceDir, 'data.txt');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(targetPath, INITIAL);
    nfs = new NodeFileSystem({ baseDir: tempDir });
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir,
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs: nfs,
      permissionChecker: createClawPermissionChecker({
        audit: makeMockAudit(),
        clawDir: tempDir,
        strict: true,
        fs: nfs,
      }),
      auditWriter: makeMockAudit(),
    });
    const registry = createToolRegistry();
    for (const tool of [readTool, writeTool, editTool, multiEditTool]) registry.register(tool);
    executor = createToolExecutor(registry, 60_000);
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  async function establishFullRead(): Promise<void> {
    expect(await executor.execute({
      toolName: 'read',
      args: { path: 'data.txt' },
      ctx,
    })).toEqual({ success: true, content: INITIAL });
  }

  it.each(TOOLS.flatMap((tool) => [
    [tool, 'same'] as const,
    [tool, 'rollback'] as const,
  ]))('C04: %s rejects changed content when mtime is %s', async (tool, mtimeMode) => {
    const before = await fs.stat(targetPath);
    await establishFullRead();
    await fs.writeFile(targetPath, CHANGED);
    const changedMtime = mtimeMode === 'same'
      ? before.mtime
      : new Date(before.mtime.getTime() - 60_000);
    await fs.utimes(targetPath, before.atime, changedMtime);

    const result = await executor.execute({ toolName: tool, args: operation(tool), ctx });

    expect(result.success).toBe(false);
    expect(result.content).toBe(
      'Error: The contents of "data.txt" have changed. This operation did not modify the file. Read the whole file again with read before retrying.',
    );
    expect(await fs.readFile(targetPath, 'utf8')).toBe(CHANGED);
  });

  it.each(TOOLS.flatMap((tool) => [
    [tool, 'rollback'] as const,
    [tool, 'advance'] as const,
  ]))('C05: %s accepts identical content when mtime is %s', async (tool, mtimeMode) => {
    const before = await fs.stat(targetPath);
    await establishFullRead();
    const offset = mtimeMode === 'rollback' ? -60_000 : 60_000;
    await fs.utimes(targetPath, before.atime, new Date(before.mtime.getTime() + offset));

    const result = await executor.execute({ toolName: tool, args: sameContentOperation(tool), ctx });

    expect(result.success).toBe(true);
    const expected = tool === 'write'
      ? 'WRITTEN\n'
      : tool === 'edit'
        ? 'bar bar tail\n'
        : 'bar bar TAIL\n';
    expect(await fs.readFile(targetPath, 'utf8')).toBe(expected);
  });
});
