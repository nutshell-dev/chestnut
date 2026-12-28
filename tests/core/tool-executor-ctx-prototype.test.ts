import { makeTestAgentAccess } from '../helpers/agent-access.js';
/**
 * ToolExecutor: ctx prototype preservation across spread
 *
 * End-to-end tests verifying that ExecContext class methods/getters
 * survive the ToolExecutor.execute() spread path.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ToolExecutor } from '../../src/foundation/tools/executor.js';
import { ExecContextImpl } from '../../src/foundation/tools/context.js';
import { sameAgentAccess } from '../../src/foundation/tools/agent-access.js';
import { createStatusTool } from '../../src/core/status-service/index.js';
import { readTool, lsTool, searchTool } from '../../src/foundation/file-tool/index.js';
import { createClawPermissionChecker } from '../../src/core/permissions/claw-permissions.js';
import { ToolRegistryImpl } from '../../src/foundation/tools/registry.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../src/foundation/audit/index.js';
import { MOTION_CLAW_ID } from '../../src/core/claw-topology/index.js';
import * as fsp from 'fs/promises';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import * as path from 'path';

describe('ToolExecutor: ctx prototype preservation across spread', () => {
  let tmpDir: string;
  let auditDir: string;
  let audit: ConfirmedAuditLog;
  let fs: NodeFileSystem;
  let executor: ToolExecutor;
  let registry: ToolRegistryImpl;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase332-');
    auditDir = await createTrackedTempDir('tools-ctx-audit-');
    audit = createAuditWriter(new NodeFileSystem({ baseDir: auditDir }), 'audit.tsv', null);
    fs = new NodeFileSystem({ baseDir: tmpDir });
    registry = new ToolRegistryImpl();
    registry.register(createStatusTool({ loadActive: vi.fn().mockResolvedValue(null) } as any));
    registry.register(readTool);
    registry.register(lsTool);
    registry.register(searchTool);
    executor = new ToolExecutor({
      registry,
      clawDir: tmpDir,
      workspaceDir: path.join(tmpDir, 'clawspace'),
      syncDir: path.join(tmpDir, 'tasks', 'sync'),
      fs,
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
    });
  });

  afterEach(async () => {
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tmpDir);
    await cleanupTempDir(auditDir);
  });

  function makeMotionCtx(): ExecContextImpl {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: MOTION_CLAW_ID,
      clawDir: tmpDir,
      workspaceDir: path.join(tmpDir, 'clawspace'),
      syncDir: path.join(tmpDir, 'tasks', 'sync'),
      profile: 'full',
      fs,
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
      auditWriter: audit,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tmpDir, strict: true, fs }),
    });
  }

  // @verifies Tools-DISPATCH-CONTEXT
  it('status: ctx.getElapsedMs survives ToolExecutor.execute spread', async () => {
    const ctx = makeMotionCtx();
    const result = await executor.execute({ toolName: 'status', args: {}, ctx });
    expect(result.success).toBe(true);
    expect(result.content).toMatch(/Elapsed:\s*\d+ms/);
  });

  // @verifies Tools-DISPATCH-CONTEXT
  it('read: same-claw read works after ExecContext spread', async () => {
    await fsp.mkdir(path.join(tmpDir, 'clawspace'), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, 'clawspace', 'note.md'), 'same-claw content');

    const ctx = makeMotionCtx();
    const result = await executor.execute({
      toolName: 'read',
      args: { path: 'note.md' },
      ctx,
    });
    expect(result.success).toBe(true);
    expect(result.content).toBe('same-claw content');
  });

  // @verifies Tools-DISPATCH-CONTEXT
  it('ls: same-claw ls works after ExecContext spread', async () => {
    await fsp.mkdir(path.join(tmpDir, 'clawspace'), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, 'clawspace', 'file1.txt'), 'a');

    const ctx = makeMotionCtx();
    const result = await executor.execute({
      toolName: 'ls',
      args: { path: '.' },
      ctx,
    });
    expect(result.success).toBe(true);
    expect(result.content).toContain('file1.txt');
  });

  // @verifies Tools-DISPATCH-CONTEXT
  it('search: same-claw search works after ExecContext spread', async () => {
    await fsp.mkdir(path.join(tmpDir, 'clawspace'), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, 'clawspace', 'a.txt'), 'hello world');

    const ctx = makeMotionCtx();
    const result = await executor.execute({
      toolName: 'search',
      args: { text: 'hello', path: '.' },
      ctx,
    });
    expect(result.success).toBe(true);
  });

  // @verifies Tools-DISPATCH-CONTEXT
  it('non-motion claw: same-claw read correctly permitted', async () => {
    await fsp.mkdir(path.join(tmpDir, 'clawspace'), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, 'clawspace', 'note.md'), 'same-claw note');

    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'normal-claw',
      clawDir: tmpDir,
      workspaceDir: path.join(tmpDir, 'clawspace'),
      syncDir: path.join(tmpDir, 'tasks', 'sync'),
      profile: 'full',
      fs,
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
      auditWriter: audit,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tmpDir, strict: true, fs }),
    });
    const result = await executor.execute({
      toolName: 'read',
      args: { path: 'note.md' },
      ctx,
    });
    expect(result.success).toBe(true);
    expect(result.content).toBe('same-claw note');
  });

  // @verifies Tools-DISPATCH-CONTEXT
  it('dispatch injects context preserving prototype methods, stop linkage, fields, capabilities and optional subagentTaskId', async () => {
    const cases: Array<{ toolName: string; subagentTaskId?: string }> = [
      { toolName: 'probe-with-subtask', subagentTaskId: 'subtask-2468' },
      { toolName: 'probe-without-subtask', subagentTaskId: undefined },
    ];

    for (const { toolName, subagentTaskId } of cases) {
      const seenAccess: boolean[] = [];
      registry.register({
        name: toolName,
        description: 'Dispatch context contract probe',
        schema: { type: 'object', properties: {} },
        profiles: ['full'],
        readonly: true,
        idempotent: true,
        execute: async (_args, toolCtx) => {
          expect(typeof toolCtx.getElapsedMs).toBe('function');
          expect(toolCtx.getElapsedMs()).toBeGreaterThanOrEqual(0);
          expect(toolCtx.workspaceDir).toBe(ctx.workspaceDir);
          expect(sameAgentAccess(toolCtx.access, ctx.access)).toBe(true);
          expect(toolCtx.permissionChecker).toBe(ctx.permissionChecker);
          expect(toolCtx.subagentTaskId).toBe(subagentTaskId);
          expect(toolCtx.signal).toBeInstanceOf(AbortSignal);
          toolCtx.requestStop();
          seenAccess.push(toolCtx.stopRequested);
          return { success: true, content: 'probe-ok' };
        },
      });

      const ctx = makeMotionCtx();
      if (subagentTaskId !== undefined) ctx.subagentTaskId = subagentTaskId;
      const originalAccess = ctx.access;
      const result = await executor.execute({ toolName, args: {}, ctx });

      expect(result.success, result.error ?? result.content).toBe(true);
      expect(result.content).toBe('probe-ok');
      expect(seenAccess).toEqual([true]);
      expect(ctx.stopRequested).toBe(true);
      expect(sameAgentAccess(ctx.access, originalAccess)).toBe(true);
    }
  });
});
