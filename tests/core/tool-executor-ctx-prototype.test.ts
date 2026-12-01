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
import { createStatusTool } from '../../src/core/status-service/index.js';
import { readTool, lsTool, searchTool } from '../../src/foundation/file-tool/index.js';
import { createClawPermissionChecker } from '../../src/core/permissions/claw-permissions.js';
import { ToolRegistryImpl } from '../../src/foundation/tools/registry.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeAudit, makeMockAudit } from '../helpers/audit.js';
import { MOTION_CLAW_ID } from '../../src/core/claw-topology/index.js';
import * as fsp from 'fs/promises';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import * as path from 'path';

describe('ToolExecutor: ctx prototype preservation across spread', () => {
  let tmpDir: string;
  let fs: NodeFileSystem;
  let executor: ToolExecutor;
  let registry: ToolRegistryImpl;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase332-');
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
    await cleanupTempDir(tmpDir);
  });

  function makeMotionCtx(): ExecContextImpl {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: MOTION_CLAW_ID,
      clawDir: tmpDir,
      workspaceDir: path.join(tmpDir, 'clawspace'),
      syncDir: path.join(tmpDir, 'tasks', 'sync'),
      clawsDir: path.join(path.join(tmpDir, '..'), 'claws'),
      profile: 'full',
      fs,
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
      auditWriter: makeAudit().audit,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tmpDir, strict: true, fs: new NodeFileSystem({ baseDir: tmpDir }) }),
    });
  }

  it('status: ctx.getElapsedMs survives ToolExecutor.execute spread', async () => {
    const ctx = makeMotionCtx();
    const result = await executor.execute({ toolName: 'status', args: {}, ctx });
    expect(result.success).toBe(true);
    expect(result.content).toMatch(/Elapsed:\s*\d+ms/);
  });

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

  it('non-motion claw: same-claw read correctly permitted', async () => {
    await fsp.mkdir(path.join(tmpDir, 'clawspace'), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, 'clawspace', 'note.md'), 'same-claw note');

    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'normal-claw',
      clawDir: tmpDir,
      workspaceDir: path.join(tmpDir, 'clawspace'),
      syncDir: path.join(tmpDir, 'tasks', 'sync'),
      clawsDir: path.join(path.join(tmpDir, '..'), 'claws'),
      profile: 'full',
      fs,
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
      auditWriter: makeAudit().audit,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tmpDir, strict: true, fs: new NodeFileSystem({ baseDir: tmpDir }) }),
    });
    const result = await executor.execute({
      toolName: 'read',
      args: { path: 'note.md' },
      ctx,
    });
    expect(result.success).toBe(true);
    expect(result.content).toBe('same-claw note');
  });
});
