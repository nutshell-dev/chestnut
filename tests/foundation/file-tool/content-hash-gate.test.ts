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
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

type OverwriteTool = 'write' | 'edit' | 'multi_edit';
const TOOLS: readonly OverwriteTool[] = ['write', 'edit', 'multi_edit'];
const INITIAL = 'foo foo tail\n';
const CHANGED = 'bar bar tail\n';
const EXECUTOR_TIMEOUT_MS = 60_000;
const MTIME_SHIFT_MS = 60_000;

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
  let auditDir: string;
  let workspaceDir: string;
  let targetPath: string;
  let nfs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let ctx: ExecContext;
  let executor: IToolExecutor;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('chestnut-phase2281-c-hash-data-');
    auditDir = await createTrackedTempDir('chestnut-phase2281-c-hash-audit-');
    workspaceDir = path.join(tempDir, 'clawspace');
    targetPath = path.join(workspaceDir, 'data.txt');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(targetPath, INITIAL);
    nfs = new NodeFileSystem({ baseDir: tempDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir,
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs: nfs,
      permissionChecker: createClawPermissionChecker({
        audit,
        clawDir: tempDir,
        strict: true,
        fs: nfs,
      }),
      auditWriter: audit,
    });
    const registry = createToolRegistry();
    for (const tool of [readTool, writeTool, editTool, multiEditTool]) registry.register(tool);
    executor = createToolExecutor(registry, EXECUTOR_TIMEOUT_MS);
  });

  afterEach(async () => {
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every((o) => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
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
    // @verifies FileTool-CONTENT-HASH-VERSION
    // @verifies FileTool-OVERWRITE-GATE
    const before = await fs.stat(targetPath);
    await establishFullRead();
    await fs.writeFile(targetPath, CHANGED);
    const changedMtime = mtimeMode === 'same'
      ? before.mtime
      : new Date(before.mtime.getTime() - MTIME_SHIFT_MS);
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
    // @verifies FileTool-CONTENT-HASH-VERSION
    // @verifies FileTool-OVERWRITE-GATE
    const before = await fs.stat(targetPath);
    await establishFullRead();
    const offset = mtimeMode === 'rollback' ? -MTIME_SHIFT_MS : MTIME_SHIFT_MS;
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
