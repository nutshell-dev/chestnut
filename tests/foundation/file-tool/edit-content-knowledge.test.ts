import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { editTool } from '../../../src/foundation/file-tool/edit.js';
import { multiEditTool } from '../../../src/foundation/file-tool/multi_edit.js';
import { readTool } from '../../../src/foundation/file-tool/read.js';
import { writeTool } from '../../../src/foundation/file-tool/write.js';
import {
  loadReadFileState,
  persistReadFileState,
} from '../../../src/foundation/file-tool/file-state-persist.js';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import {
  createToolExecutor,
  createToolRegistry,
  type ExecContext,
  type IToolExecutor,
} from '../../../src/foundation/tools/index.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

type EditKind = 'edit' | 'multi_edit';
type PublicTool = EditKind | 'read' | 'write';

const EXECUTOR_TIMEOUT_MS = 60_000;
const EDIT_TOOLS: readonly EditKind[] = ['edit', 'multi_edit'];
const TARGET = 'clawspace/data.txt';
const C_M01 = 'Error: This operation did not modify "data.txt". Read the whole file with read before retrying; for local changes, use edit or multi_edit without replaceAll.';
const REMOTE_MARKER = 'REMOTE_EXTERNAL_ONLY';
const REMOTE_ORIGINAL = [
  'local-old',
  'context-1',
  'context-2',
  'context-3',
  'gap-1',
  'gap-2',
  'gap-3',
  'remote-original',
  '',
].join('\n');

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function editArgs(tool: EditKind, oldText: string, newText: string): Record<string, unknown> {
  return tool === 'edit'
    ? { path: 'data.txt', oldText, newText }
    : { path: 'data.txt', edits: [{ oldText, newText }] };
}

describe('Phase 2281 Step D: edit content knowledge survives recovery without widening visibility', () => {
  let tempDir: string;
  let workspaceDir: string;
  let targetPath: string;
  let nfs: FileSystem;

  beforeEach(async () => {
    tempDir = await createTempDir('chestnut-phase2281-d-knowledge-');
    workspaceDir = path.join(tempDir, 'clawspace');
    targetPath = path.join(workspaceDir, 'data.txt');
    await fs.mkdir(workspaceDir, { recursive: true });
    nfs = new NodeFileSystem({ baseDir: tempDir });
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  function makeHarness() {
    const control = { targetWrites: 0 };
    const instrumented = new Proxy(nfs, {
      get(target, prop) {
        if (prop === 'writeAtomic') return async (p: string, content: string) => {
          if (p === TARGET) control.targetWrites++;
          return target.writeAtomic(p, content);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as FileSystem;
    const auditDir = path.join(tempDir, 'audit');
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    const audit = createAuditWriter(auditFs, 'audit.tsv');
    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir,
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs: instrumented,
      permissionChecker: createClawPermissionChecker({
        audit,
        clawDir: tempDir,
        strict: true,
        fs: instrumented,
      }),
      auditWriter: audit,
      persistReadFileState: true,
    });
    const registry = createToolRegistry();
    for (const tool of [readTool, writeTool, editTool, multiEditTool]) registry.register(tool);
    return { ctx, executor: createToolExecutor(registry, EXECUTOR_TIMEOUT_MS), control };
  }

  async function execute(
    executor: IToolExecutor,
    ctx: ExecContext,
    toolName: PublicTool,
    args: Record<string, unknown>,
  ) {
    return executor.execute({ toolName, args, ctx });
  }

  async function reload() {
    const restarted = makeHarness();
    restarted.ctx.readFileState = await loadReadFileState(nfs, restarted.ctx.auditWriter);
    return restarted;
  }

  // @verifies FileTool-EDIT-KNOWLEDGE-INHERIT
  it.each(EDIT_TOOLS)('D01: full read -> %s -> persist/load preserves inherited full knowledge and permits write', async (tool) => {
    const original = 'local-old\nremote\n';
    const committed = 'local-new\nremote\n';
    await fs.writeFile(targetPath, original);
    const first = makeHarness();
    expect(await execute(first.executor, first.ctx, 'read', { path: 'data.txt' })).toEqual({
      success: true,
      content: original,
    });

    const edited = await execute(first.executor, first.ctx, tool, editArgs(tool, 'local-old', 'local-new'));
    expect(edited.success).toBe(true);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(committed);
    expect(first.ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(committed),
      isFullRead: true,
    });
    await persistReadFileState(first.ctx);

    const restarted = await reload();
    expect(restarted.ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(committed),
      isFullRead: true,
    });
    const written = await execute(restarted.executor, restarted.ctx, 'write', {
      path: 'data.txt',
      content: 'RECOVERED FULL KNOWLEDGE\n',
    });
    expect(written.success).toBe(true);
    expect(await fs.readFile(targetPath, 'utf8')).toBe('RECOVERED FULL KNOWLEDGE\n');
  });

  // @verifies FileTool-EDIT-KNOWLEDGE-INHERIT
  it.each(EDIT_TOOLS.flatMap((tool) => [
    [tool, 'missing'] as const,
    [tool, 'partial'] as const,
  ]))('D02: %s after %s read commits locally but reload rejects write with C-M01', async (tool, readMode) => {
    const original = 'first\nlocal-old\nlast\n';
    const committed = 'first\nlocal-new\nlast\n';
    await fs.writeFile(targetPath, original);
    const first = makeHarness();
    if (readMode === 'partial') {
      const read = await execute(first.executor, first.ctx, 'read', { path: 'data.txt', limit: 1 });
      expect(read.success).toBe(true);
      expect(first.ctx.readFileState.get(TARGET)?.isFullRead).toBe(false);
    }

    const edited = await execute(first.executor, first.ctx, tool, editArgs(tool, 'local-old', 'local-new'));
    expect(edited.success).toBe(true);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(committed);
    expect(first.ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(committed),
      isFullRead: false,
    });
    await persistReadFileState(first.ctx);

    const restarted = await reload();
    expect(restarted.ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(committed),
      isFullRead: false,
    });
    const rejected = await execute(restarted.executor, restarted.ctx, 'write', {
      path: 'data.txt',
      content: 'MUST NOT WRITE\n',
    });
    expect(rejected).toEqual({ success: false, content: C_M01 });
    expect(restarted.control.targetWrites).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(committed);
  });

  // @verifies FileTool-EDIT-KNOWLEDGE-INHERIT
  it.each(EDIT_TOOLS)('D03 + D05/C13: %s does not expose or inherit an out-of-preview external difference; full reread recovers write', async (tool) => {
    const externallyChanged = REMOTE_ORIGINAL.replace('remote-original', REMOTE_MARKER);
    const committed = externallyChanged.replace('local-old', 'local-new');
    await fs.writeFile(targetPath, REMOTE_ORIGINAL);
    const first = makeHarness();
    expect(await execute(first.executor, first.ctx, 'read', { path: 'data.txt' })).toEqual({
      success: true,
      content: REMOTE_ORIGINAL,
    });

    // The external difference is on line 8, beyond the +/-3-line preview around line 1.
    await fs.writeFile(targetPath, externallyChanged);
    const edited = await execute(first.executor, first.ctx, tool, editArgs(tool, 'local-old', 'local-new'));
    expect(edited.success).toBe(true);
    expect(edited.content).not.toContain(REMOTE_MARKER);
    expect(edited.content).not.toContain('remote-original');
    expect(edited.content).toContain('local-new');
    expect(await fs.readFile(targetPath, 'utf8')).toBe(committed);
    expect(first.ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(committed),
      isFullRead: false,
    });
    await persistReadFileState(first.ctx);

    const restarted = await reload();
    expect(restarted.ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(committed),
      isFullRead: false,
    });
    const rejected = await execute(restarted.executor, restarted.ctx, 'write', {
      path: 'data.txt',
      content: 'MUST NOT WRITE\n',
    });
    expect(rejected).toEqual({ success: false, content: C_M01 });
    expect(restarted.control.targetWrites).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(committed);

    expect(await execute(restarted.executor, restarted.ctx, 'read', { path: 'data.txt' })).toEqual({
      success: true,
      content: committed,
    });
    const recovered = await execute(restarted.executor, restarted.ctx, 'write', {
      path: 'data.txt',
      content: 'RECOVERED AFTER FULL REREAD\n',
    });
    expect(recovered.success).toBe(true);
    expect(restarted.control.targetWrites).toBe(1);
    expect(await fs.readFile(targetPath, 'utf8')).toBe('RECOVERED AFTER FULL REREAD\n');
  });
});
