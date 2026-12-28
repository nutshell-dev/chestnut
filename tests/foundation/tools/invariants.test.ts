import { afterEach, describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { readTool } from '../../../src/foundation/file-tool/read.js';
import { writeTool } from '../../../src/foundation/file-tool/write.js';
import { searchTool } from '../../../src/foundation/file-tool/search.js';
import { lsTool } from '../../../src/foundation/file-tool/ls.js';
import { editTool } from '../../../src/foundation/file-tool/edit.js';
import { multiEditTool } from '../../../src/foundation/file-tool/multi_edit.js';
import { createExecTool } from '../../../src/foundation/command-tool/exec.js';
import { spawnTool } from '../../../src/core/spawn-system/tools/spawn.js';
import { createShadowTool } from '../../../src/core/shadow-system/tools/shadow.js';
import { memorySearchTool } from '../../../src/core/memory/tools/memory_search.js';
import type { Tool } from '../../../src/foundation/tools/types.js';
import {
  createToolExecutor,
  createToolRegistry,
  applyRestrictedOverrides,
  sameAgentAccess,
} from '../../../src/foundation/tools/index.js';
import { DEFAULT_TOOL_TIMEOUT_MS } from '../../../src/foundation/tools/constants.js';
import { createDoneTool } from '../../../src/core/subagent/tools/done.js';
import { buildSubmitSubtaskTool } from '../../../src/core/contract/tools/submit-subtask.js';
import { cloneExecContext, ExecContextImpl } from '../../../src/foundation/tools/context.js';
import type { ExecContext } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const execTool = createExecTool();

/**
 * Phase 963 r119 B fork — Profile advertise invariant lint test
 *
 * Invariant: every tool object has at least one profile.
 *
 * Catches NEW tool added to registry but missing profiles field.
 */
describe('phase 963 — profile advertise invariant lint', () => {
  const allTools: Tool[] = [
    readTool,
    writeTool,
    searchTool,
    lsTool,
    editTool,
    multiEditTool,
    execTool,
    spawnTool,
    createShadowTool({ getTurnSnapshot: () => ({}) }),
    memorySearchTool,
  ];

  // @verifies Tools-PROFILE-NONEMPTY
  it('every tool has at least one profile entry', () => {
    const submitSubtaskTool = buildSubmitSubtaskTool({
      loadForeground: async () => null,
      submit: async () => ({ passed: true, allCompleted: false } as any),
    });
    const candidates = [...allTools, createDoneTool(), submitSubtaskTool];
    for (const tool of candidates) {
      expect(tool.profiles.length, `tool ${tool.name} has no profiles`).toBeGreaterThan(0);
    }
  });
});

describe('phase 1027: DEFAULT_TOOL_TIMEOUT_MS L2 唯一 ownership', () => {
  // @verifies Tools-DEFAULT-TIMEOUT-CONST
  it('exported from L2 foundation/tools (反向 1: L2 唯一 source)', () => {
    expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(3_600_000);
  });

  // @verifies Tools-DEFAULT-TIMEOUT-CONST
  it('ToolExecutor ctor default uses imported const (反向 2: 同模块单源)', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../src/foundation/tools/executor.ts'),
      'utf8'
    );
    expect(src).toMatch(/defaultTimeoutMs\s*=\s*DEFAULT_TOOL_TIMEOUT_MS/);
    expect(src).not.toMatch(/defaultTimeoutMs\s*=\s*60000/);
  });

  it('L5 runtime/constants.ts 已删除 (反向 3: phase 1301 删空壳 / L5 不再持)', () => {
    const exists = fs.existsSync(
      path.resolve(__dirname, '../../../src/core/runtime/constants.ts'),
    );
    expect(exists).toBe(false);
  });
});

/**
 * Tool profiles business semantic boundary test (phase 947 M#2 align)
 */
describe('Tool profiles DONE_TOOL_NAME business semantic boundary (phase 947 M#2 align)', () => {
  it('full profile carries the canonical DONE descriptor (parent denial is executor-gated)', () => {
    const doneTool = createDoneTool();
    expect(doneTool.profiles).toContain('full');
  });

  it('subagent profile still contains DONE_TOOL_NAME (subagent hard-stop protocol)', () => {
    const doneTool = createDoneTool();
    expect(doneTool.profiles).toContain('subagent');
  });

  it('submit_subtask tool is in full profile (main motion uses contract flow)', () => {
    const submitSubtaskTool = buildSubmitSubtaskTool({
      loadForeground: async () => null,
      submit: async () => ({ passed: true, allCompleted: false } as any),
    });
    expect(submitSubtaskTool.profiles).toContain('full');
  });
});

describe('cloneExecContext stopRequested getter fallback (phase 929)', () => {
  it('plain object mock without stopRequested field → cloned getter returns false (not undefined)', () => {
    // Arrange: plain object mock 缺 stopRequested + requestStop (mimic phase 815 P1.32 fixture defense)
    const fixture = {
      clawId: 'test',
      // 故意省略 stopRequested + requestStop fields
    } as unknown as ExecContext;

    // Act
    const clone = cloneExecContext(fixture);

    // Assert: getter returns false (not undefined)
    expect(clone.stopRequested).toBe(false);
    expect(typeof clone.stopRequested).toBe('boolean');
  });

  it('真 ExecContextImpl ctx stopRequested=false → cloned getter returns false (unchanged behavior)', () => {
    const realCtx = {
      clawId: 'test',
      stopRequested: false,
      requestStop: () => {},
    } as unknown as ExecContext;
    const clone = cloneExecContext(realCtx);
    expect(clone.stopRequested).toBe(false);
  });

  it('真 ctx stopRequested=true → cloned getter returns true (unchanged behavior)', () => {
    const realCtx = {
      clawId: 'test',
      stopRequested: true,
      requestStop: () => {},
    } as unknown as ExecContext;
    const clone = cloneExecContext(realCtx);
    expect(clone.stopRequested).toBe(true);
  });

  it('setter through clone mutates parent ctx (phase 778 invariant unchanged)', () => {
    const realCtx = {
      clawId: 'test',
      stopRequested: false,
      requestStop: () => {},
    } as unknown as ExecContext & { stopRequested: boolean };
    const clone = cloneExecContext(realCtx);
    (clone as ExecContext & { stopRequested: boolean }).stopRequested = true;
    expect(realCtx.stopRequested).toBe(true);
  });
});

describe('Phase 2468 Tools rebuild, restricted clone, and access inheritance', () => {
  let tempDirs: string[] = [];
  let audits: ConfirmedAuditLog[] = [];

  afterEach(async () => {
    for (const audit of audits) {
      const outcome = audit.disposeWithOutcome();
      expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    }
    audits = [];
    for (const dir of tempDirs) await cleanupTempDir(dir);
    tempDirs = [];
  });

  async function makeRealEnv(prefix: string) {
    const dataDir = await createTrackedTempDir(`${prefix}-data-`);
    const auditDir = await createTrackedTempDir(`${prefix}-audit-`);
    tempDirs.push(dataDir, auditDir);
    const dataFs = new NodeFileSystem({ baseDir: dataDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    const audit = createAuditWriter(auditFs, 'audit.tsv', null);
    audits.push(audit);
    const makeCtx = (clawId: string) => new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId,
      clawDir: dataDir,
      workspaceDir: path.join(dataDir, 'clawspace'),
      syncDir: path.join(dataDir, 'tasks', 'sync'),
      profile: 'full',
      fs: dataFs,
      auditWriter: audit,
    });
    return { dataDir, dataFs, audit, makeCtx };
  }

  // @verifies Tools-REBUILD-ISOLATION
  it('rebuilding registry, executor and context in the same directory restores no timer, stop state, execution or side effect', async () => {
    const { dataDir, makeCtx } = await makeRealEnv('tools-rebuild');
    let sideEffects = 0;
    const probeTool: Tool = {
      name: 'side-effect-probe',
      description: 'increments an in-memory counter',
      schema: { type: 'object', properties: {} },
      profiles: ['full'],
      readonly: false,
      idempotent: false,
      execute: async () => {
        sideEffects += 1;
        return { success: true, content: `run-${sideEffects}` };
      },
    };

    const registry1 = createToolRegistry();
    registry1.register(probeTool);
    const executor1 = createToolExecutor(registry1);
    const ctx1 = makeCtx('claw-run-1');
    const first = await executor1.execute({ toolName: probeTool.name, args: {}, ctx: ctx1 });
    expect(first.success).toBe(true);
    expect(first.content).toBe('run-1');
    ctx1.requestStop();
    expect(ctx1.stopRequested).toBe(true);

    const journalRoot = path.join(dataDir, 'tasks', 'sync', 'tool-executions');
    const firstJournals = (await fs.promises.readdir(journalRoot)).sort();
    expect(firstJournals).toHaveLength(1);

    // Rebuild a completely fresh trio in the exact same on-disk directory.
    const registry2 = createToolRegistry();
    const executor2 = createToolExecutor(registry2);
    const ctx2 = makeCtx('claw-run-2');

    expect(registry2).not.toBe(registry1);
    expect(executor2).not.toBe(executor1);
    expect(ctx2).not.toBe(ctx1);
    expect(registry2.getAll()).toEqual([]);
    expect(registry2.has(probeTool.name)).toBe(false);
    expect(ctx2.stopRequested).toBe(false);
    expect(ctx2.getElapsedMs()).toBeGreaterThanOrEqual(0);
    expect(sideEffects).toBe(1);

    const afterRebuildJournals = (await fs.promises.readdir(journalRoot)).sort();
    expect(afterRebuildJournals).toEqual(firstJournals);

    // Fresh registry runs only what is explicitly registered anew; old handler is not replayed.
    registry2.register(probeTool);
    const second = await executor2.execute({ toolName: probeTool.name, args: {}, ctx: ctx2 });
    expect(second.success).toBe(true);
    expect(second.content).toBe('run-2');
    expect(sideEffects).toBe(2);
    expect(ctx1.stopRequested).toBe(true);
  });

  // @verifies Tools-RESTRICTED-CLONE
  it('applyRestrictedOverrides applies declared overrides on clones and leaves source tools untouched', async () => {
    const source = createToolRegistry();
    const target = createToolRegistry();
    const originalExecute = async () => ({ success: true, content: 'original' });
    const overrideExecute = async () => ({ success: true, content: 'restricted' });
    const restrictedTool: Tool = {
      name: 'clone-me',
      description: 'Original description',
      schema: { type: 'object', properties: { p: { type: 'string' } } },
      profiles: ['full'],
      readonly: true,
      idempotent: true,
      restrictedOverrides: { readonly: false, execute: overrideExecute },
      execute: originalExecute,
    };
    const plainTool: Tool = {
      name: 'plain-tool',
      description: 'Plain tool without overrides',
      schema: { type: 'object', properties: {} },
      profiles: ['full'],
      readonly: true,
      idempotent: true,
      execute: originalExecute,
    };
    source.register(restrictedTool);
    source.register(plainTool);

    applyRestrictedOverrides(target, source);

    const cloned = target.get('clone-me');
    expect(cloned).toBeDefined();
    expect(cloned).not.toBe(restrictedTool);
    expect(cloned!.readonly).toBe(false);
    expect(cloned!.execute).toBe(overrideExecute);
    expect(cloned!.name).toBe('clone-me');
    expect(cloned!.description).toBe('Original description');
    expect(cloned!.schema).toEqual(restrictedTool.schema);

    // Source registry, object identity, properties and execute function are unchanged.
    expect(source.get('clone-me')).toBe(restrictedTool);
    expect(restrictedTool.readonly).toBe(true);
    expect(restrictedTool.execute).toBe(originalExecute);
    expect(target.get('plain-tool')).toBeUndefined();
    expect(source.get('plain-tool')).toBe(plainTool);
  });

  // @verifies Tools-ACCESS-INHERITANCE
  it('cloneExecContext separates actor and read target while inheriting original effective access', async () => {
    const { dataDir, dataFs, audit } = await makeRealEnv('tools-access');
    const parentClawDir = path.join(dataDir, 'claws', 'motion');
    const parent = new ExecContextImpl({
      access: makeTestAgentAccess({ subject: 'motion' }),
      clawId: 'motion',
      clawDir: parentClawDir,
      workspaceDir: path.join(parentClawDir, 'clawspace'),
      syncDir: path.join(dataDir, 'tasks', 'sync'),
      profile: 'full',
      fs: dataFs,
      auditWriter: audit,
    });
    const otherClawDir = path.join(dataDir, 'claws', 'subtask-99');
    const otherWsDir = path.join(otherClawDir, 'clawspace');

    const cloned = cloneExecContext(parent, {
      clawId: 'subtask-99',
      clawDir: otherClawDir,
      workspaceDir: otherWsDir,
      profile: 'subagent',
    });

    expect(cloned.clawId).toBe('subtask-99');
    expect(cloned.clawDir).toBe(otherClawDir);
    expect(cloned.workspaceDir).toBe(otherWsDir);
    expect(cloned.profile).toBe('subagent');
    expect(sameAgentAccess(cloned.access, parent.access)).toBe(true);
    expect(cloned.access.subject).toBe('motion');

    cloned.requestStop();
    expect(parent.stopRequested).toBe(true);
    expect(parent.clawId).toBe('motion');
  });
});
