import { makeTestAgentAccess } from '../helpers/agent-access.js';
/**
 * Tools module tests
 *
 * Tests:
 * - ToolRegistryImpl: register, get, profile filtering
 * - ToolExecutor: execute with permissions, timeout, errors
 * - ExecContext: permissions, elapsed time
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fsSync from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { ToolRegistryImpl } from '../../src/foundation/tools/registry.js';
import { ToolExecutorImpl } from '../../src/foundation/tools/executor.js';
import { ExecContextImpl } from '../../src/foundation/tools/context.js';
import type { Tool, ToolResult } from '../../src/foundation/tool-protocol/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../src/foundation/audit/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import {
  ToolTimeoutError,
} from '../../src/foundation/tools/errors.js';
import { WAIT_FOR_DEFAULT_POLL_MS, SUBAGENT_SHORT_TIMEOUT_MS } from '../helpers/test-timeouts.js';

const EXECUTOR_TIMEOUT_MS = 60_000;

describe('Tools', () => {
  let dataDir: string;
  let auditDir: string;
  let nodeFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('tools-core-data-');
    auditDir = await createTrackedTempDir('tools-core-audit-');
    nodeFs = new NodeFileSystem({ baseDir: dataDir });
    audit = createAuditWriter(new NodeFileSystem({ baseDir: auditDir }), 'audit.tsv', null);
  });

  afterEach(async () => {
    vi.useRealTimers();
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(dataDir);
    await cleanupTempDir(auditDir);
  });

  function makeRealCtx(clawId = 'test'): ExecContextImpl {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId,
      clawDir: dataDir,
      workspaceDir: path.join(dataDir, 'clawspace'),
      syncDir: path.join(dataDir, 'tasks', 'sync'),
      profile: 'full',
      fs: nodeFs,
      auditWriter: audit,
    });
  }

  async function readStartedToolNames(): Promise<string[]> {
    const journalRoot = path.join(dataDir, 'tasks', 'sync', 'tool-executions');
    if (!fsSync.existsSync(journalRoot)) return [];
    const names: string[] = [];
    for (const entry of await fsp.readdir(journalRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const startedPath = path.join(journalRoot, entry.name, 'started.json');
      if (fsSync.existsSync(startedPath)) {
        names.push((JSON.parse(await fsp.readFile(startedPath, 'utf8')) as { toolName: string }).toolName);
      }
    }
    return names.sort();
  }

  describe('ToolRegistryImpl', () => {
    let registry: ToolRegistryImpl;

    beforeEach(() => {
      registry = new ToolRegistryImpl();
    });

    // @verifies Tools-REGISTRY-CRUD
    it('should register and retrieve tool', () => {
      const mockTool: Tool = {
        name: 'test-tool',
        description: 'A test tool',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => ({ success: true, content: 'ok' }),
      };

      registry.register(mockTool);

      const retrieved = registry.get('test-tool');
      expect(retrieved).toBeDefined();
      expect(retrieved?.name).toBe('test-tool');
    });

    it('should reject a conflicting descriptor with the same name', () => {
      const tool1: Tool = {
        name: 'same',
        description: 'First',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => ({ success: true, content: 'v1' }),
      };

      const tool2: Tool = {
        name: 'same',
        description: 'Second',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => ({ success: true, content: 'v2' }),
      };

      registry.register(tool1);
      expect(() => registry.register(tool2)).toThrow('Tool descriptor conflict');
      expect(registry.get('same')?.description).toBe('First');
    });

    // @verifies Tools-REGISTRY-CRUD
    it('should check tool existence with has()', () => {
      const mockTool: Tool = {
        name: 'exists',
        description: 'Test',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => ({ success: true, content: '' }),
      };

      registry.register(mockTool);

      expect(registry.has('exists')).toBe(true);
      expect(registry.has('missing')).toBe(false);
    });

    // @verifies Tools-REGISTRY-CRUD
    it('should unregister tool', () => {
      const mockTool: Tool = {
        name: 'to-remove',
        description: 'Test',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => ({ success: true, content: '' }),
      };

      registry.register(mockTool);
      expect(registry.has('to-remove')).toBe(true);

      registry.unregister('to-remove');
      expect(registry.has('to-remove')).toBe(false);
    });

    // @verifies Tools-REGISTRY-CRUD
    it('should get all tools', () => {
      registry.register({
        name: 'tool-a',
        description: 'A',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => ({ success: true, content: '' }),
      });

      registry.register({
        name: 'tool-b',
        description: 'B',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => ({ success: true, content: '' }),
      });

      const all = registry.getAll();
      expect(all).toHaveLength(2);
    });

    // @verifies Tools-REGISTRY-CRUD
    it('should filter tools by profile', () => {
      const readonlyNames = ['read', 'search', 'ls', 'status', 'memory_search'];
      readonlyNames.forEach(name => {
        registry.register({
          name,
          description: `Tool ${name}`,
          schema: { type: 'object' },
          profiles: ['readonly', 'full'],
          readonly: true,
          execute: async () => ({ success: true, content: '' }),
        });
      });

      registry.register({
        name: 'write',
        description: 'Write tool',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: false,
        execute: async () => ({ success: true, content: '' }),
      });

      const readonlyTools = registry.getForProfile('readonly');
      expect(readonlyTools).toHaveLength(5);
      expect(readonlyTools.every(t => t.profiles.includes('readonly'))).toBe(true);
      expect(readonlyTools.some(t => t.name === 'write')).toBe(false);
    });

    // @verifies Tools-REGISTRY-CRUD
    it('should format tools for LLM API', () => {
      registry.register({
        name: 'read',
        description: 'Read a file',
        schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
        profiles: ['full'],
        readonly: true,
        execute: async () => ({ success: true, content: '' }),
      });

      const formatted = registry.formatForLLM(registry.getAll());

      expect(formatted).toHaveLength(1);
      expect(formatted[0]).toEqual({
        name: 'read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      });
    });
  });

  describe('ExecContext', () => {
    it('should track elapsed time', async () => {
      vi.useFakeTimers();
      const ctx = makeRealCtx('test');

      const elapsed1 = ctx.getElapsedMs();
      await vi.advanceTimersByTimeAsync(WAIT_FOR_DEFAULT_POLL_MS);
      const elapsed2 = ctx.getElapsedMs();
      vi.useRealTimers();

      expect(elapsed1).toBeGreaterThanOrEqual(0);
      expect(elapsed2).toBeGreaterThan(elapsed1);
    });
  });

  describe('ToolExecutor', () => {
    let registry: ToolRegistryImpl;
    let executor: ToolExecutorImpl;
    let slowToolRelease: (() => void) | undefined;

    beforeEach(() => {
      registry = new ToolRegistryImpl();
      executor = new ToolExecutorImpl(registry, EXECUTOR_TIMEOUT_MS, vi.fn().mockResolvedValue('mock-task-id'));
    });

    // @verifies Tools-FAIL-CONTAINMENT
    it('phase 70: unknown tool → ToolResult.success=false + content + audit', async () => {
      const ctx = makeRealCtx('test');

      const result = await executor.execute({ toolName: 'unknown', args: {}, ctx });
      expect(result.success).toBe(false);
      expect(result.content).toContain('Tool \'unknown\' not found');
      expect(await readStartedToolNames()).toEqual([]);
    });

    it('should execute tool successfully', async () => {
      const mockExecute = vi.fn(async (): Promise<ToolResult> => ({
        success: true,
        content: 'executed',
      }));

      registry.register({
        name: 'test',
        description: 'Test tool',
        schema: { type: 'object', properties: { key: { type: 'string' } } },
        profiles: ['full'],
        readonly: true,
        execute: mockExecute,
      });

      const ctx = makeRealCtx('test');

      const result = await executor.execute({
        toolName: 'test',
        args: { key: 'value' },
        ctx,
      });

      expect(result.success).toBe(true);
      expect(result.content).toBe('executed');
      const call = mockExecute.mock.calls[0]!;
      expect(call[0]).toEqual({ key: 'value' });
      expect(call[1].clawId).toBe('test');
      expect(call[1].clawDir).toBe(dataDir);
      expect(call[1].profile).toBe('full');
      expect(call[1].signal).toBeInstanceOf(AbortSignal);
      expect(await readStartedToolNames()).toEqual(['test']);
    });

    it('should throw ToolTimeoutError on timeout', async () => {
      vi.useFakeTimers();
      let markHandlerStarted!: () => void;
      const handlerStarted = new Promise<void>(r => { markHandlerStarted = r; });
      registry.register({
        name: 'slow',
        description: 'Slow tool',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async (_args: Record<string, unknown>, toolCtx: any) => {
          markHandlerStarted();
          await new Promise<void>(r => {
            slowToolRelease = r;
            toolCtx.signal?.addEventListener('abort', () => r(), { once: true });
          }); // barrier: mock slow tool execution, auto-release on timeout signal
          return { success: true, content: '' };
        },
      });

      const ctx = makeRealCtx('test');

      const pendingResult = executor.execute({
        toolName: 'slow',
        args: {},
        ctx,
        timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
      });
      // Handler entry happens after the real started.json journal and timeout timer are both registered.
      await handlerStarted;
      await vi.advanceTimersByTimeAsync(SUBAGENT_SHORT_TIMEOUT_MS);
      vi.useRealTimers();
      const result = await pendingResult;
      expect(result.success).toBe(false);
      expect(result.content).toContain('execution limit');
    });

    // @verifies Tools-FAIL-CONTAINMENT
    it('should return error result (not re-throw) when tool throws a regular error', async () => {
      registry.register({
        name: 'explosive',
        description: 'Tool that always throws',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => {
          throw new Error('something went badly wrong');
        },
      });

      const ctx = makeRealCtx('test');

      const result = await executor.execute({
        toolName: 'explosive',
        args: {},
        ctx,
      });

      expect(result.success).toBe(false);
      expect(result.content).toContain('something went badly wrong');
      expect(await readStartedToolNames()).toContain('explosive');
    });

    // @verifies Tools-PARALLEL-READONLY
    it('should execute readonly tools in parallel', async () => {
      const executionOrder: number[] = [];
      const parallelReleases: Array<() => void> = [];

      registry.register({
        name: 'tool1',
        description: 'Tool 1',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => {
          executionOrder.push(1);
          await new Promise<void>(r => parallelReleases.push(r));
          executionOrder.push(-1);
          return { success: true, content: '1' };
        },
      });

      registry.register({
        name: 'tool2',
        description: 'Tool 2',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => {
          executionOrder.push(2);
          await new Promise<void>(r => parallelReleases.push(r));
          executionOrder.push(-2);
          return { success: true, content: '2' };
        },
      });

      registry.register({
        name: 'tool3',
        description: 'Tool 3',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        execute: async () => {
          executionOrder.push(3);
          await new Promise<void>(r => parallelReleases.push(r));
          executionOrder.push(-3);
          return { success: true, content: '3' };
        },
      });

      const ctx = makeRealCtx('test');

      const resultsPromise = executor.executeParallel(
        [
          { toolName: 'tool1', args: {} },
          { toolName: 'tool2', args: {} },
          { toolName: 'tool3', args: {} },
        ],
        ctx
      );
      await vi.waitFor(() => expect(parallelReleases).toHaveLength(3));

      // Release strictly out of order: 3rd, then 1st, then 2nd, verifying real completion order 3, 1, 2.
      parallelReleases[2]!();
      await vi.waitFor(() => expect(executionOrder).toContain(-3));
      parallelReleases[0]!();
      await vi.waitFor(() => expect(executionOrder).toContain(-1));
      parallelReleases[1]!();
      await vi.waitFor(() => expect(executionOrder).toContain(-2));
      const results = await resultsPromise;

      expect(results).toHaveLength(3);
      expect(results.every(r => r !== null && r.success)).toBe(true);
      expect(results.map(r => r?.content)).toEqual(['1', '2', '3']);

      const starts = executionOrder.filter(n => n > 0);
      const ends = executionOrder.filter(n => n < 0);
      expect(starts).toEqual([1, 2, 3]);
      expect(ends).toEqual([-3, -1, -2]);
    });

    // @verifies Tools-FAIL-CONTAINMENT
    it('phase 70: bad args → ToolResult.success=false + validation error + audit', async () => {
      const execute = vi.fn(async () => ({ success: true, content: 'ok' }));
      registry.register({
        name: 'strict',
        description: 'Needs path',
        schema: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string' } },
        },
        profiles: ['full'],
        readonly: true,
        idempotent: true,
        execute,
      });

      const ctx = makeRealCtx('test');

      const result = await executor.execute({ toolName: 'strict', args: {}, ctx });
      expect(result.success).toBe(false);
      expect(result.content).toContain('Invalid input for tool \'strict\'');
      expect(execute).not.toHaveBeenCalled();
    });

    // @verifies Tools-PARALLEL-READONLY
    it('should return null for non-readonly tools in executeParallel mixed batch', async () => {
      registry.register({
        name: 'read-op',
        description: 'Read',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: true,
        idempotent: true,
        execute: async () => ({ success: true, content: 'read-result' }),
      });

      const writeExecute = vi.fn(async () => ({ success: true, content: 'write-result' }));
      registry.register({
        name: 'write-op',
        description: 'Write',
        schema: { type: 'object' },
        profiles: ['full'],
        readonly: false,
        idempotent: false,
        execute: writeExecute,
      });

      const ctx = makeRealCtx('test');

      const results = await executor.executeParallel(
        [
          { toolName: 'read-op', args: {} },
          { toolName: 'write-op', args: {} },
        ],
        ctx
      );

      expect(results).toHaveLength(2);
      expect(results[0]).not.toBeNull();
      expect(results[0]!.content).toBe('read-result');
      expect(results[1]).toBeNull();
      expect(writeExecute).not.toHaveBeenCalled();
      expect(results.map(r => (r === null ? null : r.content))).toEqual(['read-result', null]);
    });
  });
});
