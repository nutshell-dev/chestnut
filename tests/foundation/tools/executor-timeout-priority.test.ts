import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { SUBAGENT_SHORT_TIMEOUT_MS, WAIT_FOR_DEFAULT_BUDGET_MS } from '../../helpers/test-timeouts.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { DEFAULT_TOOL_TIMEOUT_MS, TOOL_EXEC_CLEANUP_BUDGET_MS } from '../../../src/foundation/tools/constants.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import type { Tool } from '../../../src/foundation/tool-protocol/index.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('ToolExecutor — timeoutMs priority (options > tool.defaultTimeoutMs > executor.defaultTimeoutMs)', () => {
  let registry: ToolRegistryImpl;
  let tempDir: string;
  let fs: NodeFileSystem;
  let workspaceDir: string;
  let syncDir: string;

  beforeEach(async () => {
    registry = new ToolRegistryImpl();
    tempDir = await createTrackedTempDir('tools-timeout-priority-');
    fs = new NodeFileSystem({ baseDir: tempDir });
    workspaceDir = path.join(tempDir, 'clawspace');
    syncDir = path.join(tempDir, 'tasks/sync');
    await fs.ensureDir('clawspace');
    await fs.ensureDir('tasks/sync');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await cleanupTempDir(tempDir);
  });

  const makeSlowTool = (defaultTimeoutMs?: number, onStarted?: () => void): Tool => ({
    name: 'slow',
    description: 'Settles after abort',
    schema: { type: 'object' },
    readonly: true,
    idempotent: true,
    defaultTimeoutMs,
    execute: async (_args, ctx) => {
      onStarted?.();
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) return resolve();
        ctx.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { success: true, content: 'real cleanup complete' };
    },
  });

  const makeCtx = () =>
    new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test',
      clawDir: tempDir,
      workspaceDir,
      syncDir,
      profile: 'full',
      fs,
    });

  async function executeAtVirtualTimeout(
    executor: ToolExecutorImpl,
    timeoutMs: number,
    options: Parameters<ToolExecutorImpl['execute']>[0],
    started: Promise<void>,
  ) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      const start = Date.now();
      const pendingResult = executor.execute(options);
      await started;
      await vi.advanceTimersByTimeAsync(timeoutMs);
      const result = await pendingResult;
      const records = await fs.list('tasks/sync/tool-executions', { recursive: true });
      expect(records.some((entry) => entry.isFile && entry.path.endsWith('started.json'))).toBe(true);
      expect(records.some((entry) => entry.isFile && entry.path.endsWith('final.json'))).toBe(true);
      return { result, elapsed: Date.now() - start };
    } finally {
      vi.useRealTimers();
    }
  }

  // @verifies Tools-TIMEOUT-PRIORITY
  it('uses tool.defaultTimeoutMs when options.timeoutMs is absent', async () => {
    const started = deferred();
    registry.register(makeSlowTool(TOOL_EXEC_CLEANUP_BUDGET_MS, started.resolve));
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const { result, elapsed } = await executeAtVirtualTimeout(executor, TOOL_EXEC_CLEANUP_BUDGET_MS, {
      toolName: 'slow', args: {}, ctx: makeCtx(),
    }, started.promise);

    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');
    expect(elapsed).toBe(TOOL_EXEC_CLEANUP_BUDGET_MS);
  });

  // @verifies Tools-TIMEOUT-PRIORITY
  it('uses options.timeoutMs over tool.defaultTimeoutMs', async () => {
    const started = deferred();
    registry.register(makeSlowTool(TOOL_EXEC_CLEANUP_BUDGET_MS, started.resolve));
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const { result, elapsed } = await executeAtVirtualTimeout(executor, SUBAGENT_SHORT_TIMEOUT_MS, {
      toolName: 'slow',
      args: {},
      ctx: makeCtx(),
      timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
    }, started.promise);

    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');
    expect(elapsed).toBe(SUBAGENT_SHORT_TIMEOUT_MS);
  });

  // @verifies Tools-TIMEOUT-PRIORITY
  it('falls back to executor.defaultTimeoutMs when neither tool nor options declare timeout', async () => {
    const started = deferred();
    registry.register(makeSlowTool(undefined, started.resolve));
    const executor = new ToolExecutorImpl(registry, WAIT_FOR_DEFAULT_BUDGET_MS);

    const { result, elapsed } = await executeAtVirtualTimeout(executor, WAIT_FOR_DEFAULT_BUDGET_MS, {
      toolName: 'slow', args: {}, ctx: makeCtx(),
    }, started.promise);

    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');
    expect(elapsed).toBe(WAIT_FOR_DEFAULT_BUDGET_MS);
  });
});
