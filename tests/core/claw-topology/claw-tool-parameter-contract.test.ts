import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import { promises as fs } from 'fs';

import {
  createCrossClawReadTool,
  createCrossClawLsTool,
  createCrossClawSearchTool,
  type CrossTargetAccess,
} from '../../../src/core/claw-topology/agent-tools.js';
import { issueBroadcastGrant } from '../../../src/core/claw-topology/agent-access.js';
import {
  ClawIdResolveError,
  type ClawTopology,
} from '../../../src/core/claw-topology/types.js';
import { makeClawId, type ClawId } from '../../../src/foundation/claw-identity/index.js';
import { readTool, lsTool, searchTool } from '../../../src/foundation/file-tool/index.js';
import { READ_STATE_FILE } from '../../../src/foundation/file-tool/file-state-persist.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import {
  createToolExecutor,
  createToolRegistry,
  ExecContextImpl,
  type AgentAccessBinding,
  type ExecContext,
  type IToolExecutor,
  type Tool,
} from '../../../src/foundation/tools/index.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

type ToolName = 'read' | 'ls' | 'search';
type ToolSet = Record<ToolName, Tool>;

interface Layout {
  readonly clawDir: string;
  readonly workspaceDir: string;
  readonly syncDir: string;
}

const crossTargetAccess: CrossTargetAccess = {
  grantedBy: 'phase2281-contract-test',
  createChecker: ({ clawDir, fs }) => createClawPermissionChecker({
    audit: makeMockAudit(),
    clawDir,
    strict: true,
    fs,
  }),
};

const motionAccess = makeTestAgentAccess({ subject: 'motion' });
const motionBroadcast = issueBroadcastGrant(motionAccess);

function makeTopology(
  locations: Record<string, string>,
  resolveOverride?: ClawTopology['resolve'],
): ClawTopology {
  const ids = Object.keys(locations).map(makeClawId);
  return {
    enumerate: () => [...ids],
    enumerateSnapshot: () => ({ valid: [...ids], invalid: [] }),
    resolve: resolveOverride ?? ((clawId: ClawId) => {
      const clawDir = locations[clawId];
      if (clawDir === undefined) throw new ClawIdResolveError(clawId, 'not_found');
      return { kind: 'local' as const, clawDir };
    }),
    read: async () => { throw new Error('not used by tool parameter contract tests'); },
    readJSON: async () => { throw new Error('not used by tool parameter contract tests'); },
  };
}

function makeTools(topology: ClawTopology, broadcast = false): ToolSet {
  const deps = {
    topology,
    crossTargetAccess,
    ...(broadcast ? { broadcast: motionBroadcast } : {}),
  };
  return {
    read: createCrossClawReadTool(deps),
    ls: createCrossClawLsTool(deps),
    search: createCrossClawSearchTool(deps),
  };
}

function makeExecutor(topology: ClawTopology, broadcast = false): IToolExecutor {
  const tools = makeTools(topology, broadcast);
  const registry = createToolRegistry();
  registry.register(tools.read);
  registry.register(tools.ls);
  registry.register(tools.search);
  return createToolExecutor(registry, 60_000);
}

function baseArgs(toolName: ToolName): Record<string, unknown> {
  switch (toolName) {
    case 'read': return { path: 'note.txt' };
    case 'ls': return { path: '.' };
    case 'search': return { text: 'needle' };
  }
}

async function executePublic(
  executor: IToolExecutor,
  toolName: ToolName,
  ctx: ExecContext,
  claw?: unknown,
) {
  const args = claw === undefined
    ? baseArgs(toolName)
    : { ...baseArgs(toolName), claw };
  return executor.execute({ toolName, args, ctx });
}

function currentClawMessage(claw: string): string {
  return `Error: ${JSON.stringify(claw)} is the current claw. Omit the claw parameter to access your own files.`;
}

describe('Phase 2281 Step B: public claw tool parameter contract', () => {
  let tempDir: string;
  let layoutSequence = 0;

  beforeEach(async () => {
    tempDir = await createTempDir('chestnut-phase2281-b-');
    layoutSequence = 0;
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  async function makeLayout(label: string, workspaceRelative = 'clawspace'): Promise<Layout> {
    const clawDir = path.join(tempDir, `${layoutSequence++}-${label}`);
    const workspaceDir = path.join(clawDir, workspaceRelative);
    const syncDir = path.join(clawDir, 'tasks', 'sync');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(syncDir, { recursive: true });
    return { clawDir, workspaceDir, syncDir };
  }

  function makeCtx(
    layout: Layout,
    clawId: string,
    fsFactory: (baseDir: string) => FileSystem = (baseDir) => createNoFsyncFileSystem(baseDir),
    access: AgentAccessBinding = makeTestAgentAccess(),
  ): ExecContext {
    const callerFs = createNoFsyncFileSystem(layout.clawDir);
    return new ExecContextImpl({
      access,
      clawId,
      clawDir: layout.clawDir,
      workspaceDir: layout.workspaceDir,
      syncDir: layout.syncDir,
      profile: 'full',
      fs: callerFs,
      fsFactory,
      permissionChecker: createClawPermissionChecker({
        audit: makeMockAudit(),
        clawDir: layout.clawDir,
        strict: true,
        fs: callerFs,
      }),
      auditWriter: makeMockAudit(),
      persistReadFileState: true,
    });
  }

  async function seedNote(layout: Layout, content: string): Promise<void> {
    await fs.writeFile(path.join(layout.workspaceDir, 'note.txt'), content);
  }

  it('B-S01/B-S02/B-S03: public schemas contain the exact claw descriptions; base FileTool stays unchanged', () => {
    const executor = makeExecutor(makeTopology({}));
    const expected: Record<ToolName, string> = {
      read: 'Name of another claw to read from. Omit to read your own files; do not pass your own claw name. "*" is not supported.',
      ls: 'Name of another claw to list. Omit to list your own files; do not pass your own claw name. "*" is not supported.',
      search: 'Name of another claw to search. Omit to search your own files; do not pass your own claw name. "*" searches other claws and is available only to Motion.',
    };
    for (const toolName of ['read', 'ls', 'search'] as const) {
      expect(executor.getToolSchema?.(toolName)?.properties?.claw).toEqual({
        type: 'string',
        description: expected[toolName],
      });
    }
    expect(readTool.schema.properties).not.toHaveProperty('claw');
    expect(lsTool.schema.properties).not.toHaveProperty('claw');
    expect(searchTool.schema.properties).not.toHaveProperty('claw');
  });

  it('B01: omitted claw uses the original caller context for read/ls/search and establishes caller read state', async () => {
    const caller = await makeLayout('caller');
    const target = await makeLayout('target');
    await seedNote(caller, 'caller needle');
    await seedNote(target, 'target needle');
    const topology = makeTopology({ owner: caller.clawDir, target: target.clawDir });
    const resolve = vi.spyOn(topology, 'resolve');
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    const ctx = makeCtx(caller, 'owner', fsFactory);
    const executor = makeExecutor(topology);

    const read = await executePublic(executor, 'read', ctx);
    const listed = await executePublic(executor, 'ls', ctx);
    const searched = await executePublic(executor, 'search', ctx);

    expect(read).toEqual({ success: true, content: 'caller needle' });
    expect(listed.success).toBe(true);
    expect(listed.content).toContain('note.txt');
    expect(searched.success).toBe(true);
    expect(searched.content).toContain('caller needle');
    expect(searched.content).not.toContain('target needle');
    expect(ctx.readFileState.get('clawspace/note.txt')?.isFullRead).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    expect(fsFactory).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['whitespace missing name', '   '],
    ['ordinary missing name', 'missing'],
    ['slash', 'bad/name'],
    ['backslash', 'bad\\name'],
    ['control and quote', 'bad\n"name'],
    ['dot', '.'],
    ['dot path', '../outside'],
    ['dotdot', '..'],
    ['dot-prefixed', '.hidden'],
  ] as const)('B-M01/B02: %s is reported as no such claw with safe original-name encoding', async (_label, claw) => {
    const caller = await makeLayout('caller');
    const target = await makeLayout('target');
    await seedNote(caller, 'caller needle');
    await seedNote(target, 'target needle');
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    const ctx = makeCtx(caller, 'owner', fsFactory);
    const executor = makeExecutor(makeTopology({ owner: caller.clawDir, target: target.clawDir }));

    for (const toolName of ['read', 'ls', 'search'] as const) {
      const result = await executePublic(executor, toolName, ctx, claw);
      expect(result).toEqual({
        success: false,
        content: `Error: No claw named ${JSON.stringify(claw)}.`,
      });
      expect(result.content).not.toContain('Unknown field');
      expect(result.content).not.toContain('input validation failed');
    }
    expect(fsFactory).not.toHaveBeenCalled();
    expect(ctx.readFileState.size).toBe(0);
    expect(await fs.readFile(path.join(target.workspaceDir, 'note.txt'), 'utf8')).toBe('target needle');
  });

  it('B-M02/B03: all three tools reject the main caller own claw without touching FileTool state', async () => {
    const caller = await makeLayout('custom-owner-root');
    await seedNote(caller, 'caller needle');
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    const ctx = makeCtx(caller, 'owner', fsFactory);
    const executor = makeExecutor(makeTopology({ owner: caller.clawDir }));

    for (const toolName of ['read', 'ls', 'search'] as const) {
      expect(await executePublic(executor, toolName, ctx, 'owner')).toEqual({
        success: false,
        content: currentClawMessage('owner'),
      });
    }
    expect(fsFactory).not.toHaveBeenCalled();
    expect(ctx.readFileState.size).toBe(0);
    await expect(fs.access(path.join(caller.clawDir, READ_STATE_FILE))).rejects.toThrow();
  });

  it('B04: an ordinary subagent task ID is not mistaken for its claw name; custom workspace self access is rejected', async () => {
    const caller = await makeLayout('ordinary-owner', path.join('tasks', 'subagents', 'task-123'));
    await seedNote(caller, 'subagent needle');
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    const ctx = makeCtx(caller, 'task-123', fsFactory);
    ctx.readFileState.set('sentinel', { hash: 'before', isFullRead: true });
    const before = new Map(ctx.readFileState);
    const executor = makeExecutor(makeTopology({ owner: caller.clawDir }));

    for (const toolName of ['read', 'ls', 'search'] as const) {
      expect(await executePublic(executor, toolName, ctx, 'owner')).toEqual({
        success: false,
        content: currentClawMessage('owner'),
      });
    }
    expect(fsFactory).not.toHaveBeenCalled();
    expect(ctx.readFileState).toEqual(before);
  });

  it('B04: a Motion subagent task ID resolves self by clawDir with a non-default motionDir', async () => {
    const motion = await makeLayout('non-default-motion-home');
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    const ctx = makeCtx(motion, 'task-motion-9', fsFactory, motionAccess);
    const executor = makeExecutor(makeTopology({ motion: motion.clawDir }));

    for (const toolName of ['read', 'ls', 'search'] as const) {
      expect(await executePublic(executor, toolName, ctx, 'motion')).toEqual({
        success: false,
        content: currentClawMessage('motion'),
      });
    }
    expect(fsFactory).not.toHaveBeenCalled();
    expect(ctx.readFileState.size).toBe(0);
  });

  it('B05: a legal other target is read by the real FileTool without claw leakage or caller/target read-state pollution', async () => {
    const caller = await makeLayout('caller');
    const target = await makeLayout('target');
    await seedNote(caller, 'caller needle');
    await seedNote(target, 'target needle');
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    const ctx = makeCtx(caller, 'owner', fsFactory);
    ctx.readFileState.set('sentinel', { hash: 'before', isFullRead: true });
    const before = new Map(ctx.readFileState);
    const executor = makeExecutor(makeTopology({ owner: caller.clawDir, target: target.clawDir }));

    const read = await executePublic(executor, 'read', ctx, 'target');
    const listed = await executePublic(executor, 'ls', ctx, 'target');
    const searched = await executePublic(executor, 'search', ctx, 'target');

    expect(read).toEqual({ success: true, content: 'target needle' });
    expect(listed.success).toBe(true);
    expect(listed.content).toContain('note.txt');
    expect(searched.success).toBe(true);
    expect(searched.content).toContain('target needle');
    expect(searched.content).not.toContain('caller needle');
    expect(fsFactory).toHaveBeenCalledWith(target.clawDir);
    expect(ctx.readFileState).toEqual(before);
    await expect(fs.access(path.join(caller.clawDir, READ_STATE_FILE))).rejects.toThrow();
    await expect(fs.access(path.join(target.clawDir, READ_STATE_FILE))).rejects.toThrow();
  });

  it.each(['read', 'ls', 'search'] as const)('B-M03/B06: %s preserves a resolve EACCES error and safely encodes its cause', async (toolName) => {
    const caller = await makeLayout('caller');
    const target = await makeLayout('target');
    const error = Object.assign(new Error('denied\n"root"'), { code: 'EACCES' });
    const topology = makeTopology({}, () => { throw error; });
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    const ctx = makeCtx(caller, 'owner', fsFactory);
    const executor = makeExecutor(topology);

    expect(await executePublic(executor, toolName, ctx, 'target')).toEqual({
      success: false,
      content: `Error: Could not access claw "target". Cause: ${JSON.stringify('[EACCES] denied\n"root"')}`,
    });
    expect(fsFactory).not.toHaveBeenCalled();
    expect(ctx.readFileState.size).toBe(0);
    expect(await fs.readdir(target.clawDir)).not.toContain(READ_STATE_FILE);
  });

  it('B-M03/B06: target context construction preserves an fsFactory EIO cause', async () => {
    const caller = await makeLayout('caller');
    const target = await makeLayout('target');
    const ctx = makeCtx(caller, 'owner', () => {
      throw Object.assign(new Error('target storage offline'), { code: 'EIO' });
    });
    const executor = makeExecutor(makeTopology({ target: target.clawDir }));

    expect(await executePublic(executor, 'read', ctx, 'target')).toEqual({
      success: false,
      content: 'Error: Could not access claw "target". Cause: "[EIO] target storage offline"',
    });
    expect(ctx.readFileState.size).toBe(0);
  });

  it('B06: public execution retains cancellation as a failed AbortError settlement, not B-M03', async () => {
    const caller = await makeLayout('caller');
    const target = await makeLayout('target');
    const controller = new AbortController();
    controller.abort({ type: 'user' });
    const ctx = makeCtx(caller, 'owner');
    Object.assign(ctx, { signal: controller.signal });
    const abortError = new Error('stop resolving');
    abortError.name = 'AbortError';
    const topology = makeTopology({}, () => { throw abortError; });
    const executor = makeExecutor(topology);

    const execution = await executor.begin({
      toolName: 'read',
      args: { path: 'note.txt', claw: 'target' },
      ctx,
    });
    const final = await execution.completion;

    expect(final.outcome).toBe('failed');
    expect(final.actualError?.name).toBe('AbortError');
    expect(final.presentedResult.success).toBe(false);
    expect(final.presentedResult.content).toContain('Execution aborted (cause=user)');
    expect(final.presentedResult.content).not.toContain('Could not access claw');
    expect(ctx.readFileState.size).toBe(0);
    await expect(fs.access(path.join(target.clawDir, READ_STATE_FILE))).rejects.toThrow();
  });

  it('B-M04/B-M05/B-M06/B07: read/ls reject broadcast and unauthorized search retains the Motion-only message', async () => {
    const caller = await makeLayout('caller');
    const ctx = makeCtx(caller, 'owner');
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    Object.assign(ctx, { fsFactory });
    const executor = makeExecutor(makeTopology({ owner: caller.clawDir }));

    expect(await executePublic(executor, 'read', ctx, '*')).toEqual({
      success: false,
      content: 'Error: claw: "*" broadcast is not supported by read (only search supports it).',
    });
    expect(await executePublic(executor, 'ls', ctx, '*')).toEqual({
      success: false,
      content: 'Error: claw: "*" broadcast is not supported by ls (only search supports it).',
    });
    expect(await executePublic(executor, 'search', ctx, '*')).toEqual({
      success: false,
      content: 'Error: claw: "*" broadcast is Motion-only. Use claw: "<id>" for specific claw access.',
    });
    expect(fsFactory).not.toHaveBeenCalled();
  });

  it('B07: authorized Motion broadcast still searches and aggregates real other-claw content', async () => {
    const motion = await makeLayout('motion-home');
    const targetA = await makeLayout('target-a');
    const targetB = await makeLayout('target-b');
    await seedNote(targetA, 'needle from target A');
    await seedNote(targetB, 'needle from target B');
    const ctx = makeCtx(motion, 'motion', undefined, motionAccess);
    const executor = makeExecutor(makeTopology({
      motion: motion.clawDir,
      'target-a': targetA.clawDir,
      'target-b': targetB.clawDir,
    }), true);

    const result = await executePublic(executor, 'search', ctx, '*');

    expect(result.success).toBe(true);
    expect(result.content).toContain('[target-a]');
    expect(result.content).toContain('[target-b]');
    expect(result.content).toContain('needle from target A');
    expect(result.content).toContain('needle from target B');
    expect(ctx.readFileState.size).toBe(0);
  });

  it('B-M07/B08: public validation and direct wrappers reject null/number/array/object without coercion', async () => {
    const caller = await makeLayout('caller');
    const target = await makeLayout('target');
    await seedNote(target, 'target needle');
    const topology = makeTopology({ owner: caller.clawDir, target: target.clawDir });
    const resolve = vi.spyOn(topology, 'resolve');
    const fsFactory = vi.fn((baseDir: string) => createNoFsyncFileSystem(baseDir));
    const ctx = makeCtx(caller, 'owner', fsFactory);
    const executor = makeExecutor(topology);
    const directTools = makeTools(topology);
    const values = [
      [null, 'object'],
      [7, 'number'],
      [['target'], 'object'],
      [{ id: 'target' }, 'object'],
    ] as const;

    for (const toolName of ['read', 'ls', 'search'] as const) {
      for (const [claw, type] of values) {
        const content = `Invalid input for tool '${toolName}': Field "claw" should be string, got ${type}`;
        expect(await executePublic(executor, toolName, ctx, claw)).toEqual({
          success: false,
          content,
        });
        expect(await directTools[toolName].execute({ ...baseArgs(toolName), claw }, ctx)).toEqual({
          success: false,
          content,
        });
      }
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(fsFactory).not.toHaveBeenCalled();
    expect(ctx.readFileState.size).toBe(0);
    expect(await fs.readFile(path.join(target.workspaceDir, 'note.txt'), 'utf8')).toBe('target needle');
  });
});
