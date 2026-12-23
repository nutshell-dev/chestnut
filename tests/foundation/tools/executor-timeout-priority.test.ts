import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { SUBAGENT_SHORT_TIMEOUT_MS, WAIT_FOR_DEFAULT_BUDGET_MS } from '../../helpers/test-timeouts.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { DEFAULT_TOOL_TIMEOUT_MS, TOOL_EXEC_CLEANUP_BUDGET_MS } from '../../../src/foundation/tools/constants.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import type { Tool } from '../../../src/foundation/tool-protocol/index.js';

// Timeout fixes the presented failure, but execute still waits for the handler's
// real settlement. These cooperative fixtures settle when they receive abort.

describe('ToolExecutor — timeoutMs priority (options > tool.defaultTimeoutMs > executor.defaultTimeoutMs)', () => {
  let registry: ToolRegistryImpl;
  let mockFs: FileSystem;

  beforeEach(() => {
    registry = new ToolRegistryImpl();
    mockFs = {} as FileSystem;
  });

  const makeSlowTool = (defaultTimeoutMs?: number): Tool => ({
    name: 'slow',
    description: 'Settles after abort',
    schema: { type: 'object' },
    readonly: true,
    idempotent: true,
    defaultTimeoutMs,
    execute: async (_args, ctx) => {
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
      clawDir: '/test',
      profile: 'full',
      fs: mockFs,
    });

  async function executeAtVirtualTimeout(
    executor: ToolExecutorImpl,
    timeoutMs: number,
    options: Parameters<ToolExecutorImpl['execute']>[0],
  ) {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const pendingResult = executor.execute(options);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      return {
        result: await pendingResult,
        elapsed: Date.now() - start,
      };
    } finally {
      vi.useRealTimers();
    }
  }

  it('uses tool.defaultTimeoutMs when options.timeoutMs is absent', async () => {
    registry.register(makeSlowTool(TOOL_EXEC_CLEANUP_BUDGET_MS));
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const { result, elapsed } = await executeAtVirtualTimeout(executor, TOOL_EXEC_CLEANUP_BUDGET_MS, {
      toolName: 'slow', args: {}, ctx: makeCtx(),
    });

    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');
    expect(elapsed).toBe(TOOL_EXEC_CLEANUP_BUDGET_MS);
  });

  it('uses options.timeoutMs over tool.defaultTimeoutMs', async () => {
    registry.register(makeSlowTool(TOOL_EXEC_CLEANUP_BUDGET_MS));  // tool default 故意更长、验 options.timeoutMs 真 override
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const { result, elapsed } = await executeAtVirtualTimeout(executor, SUBAGENT_SHORT_TIMEOUT_MS, {
      toolName: 'slow',
      args: {},
      ctx: makeCtx(),
      timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
    });

    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');
    expect(elapsed).toBe(SUBAGENT_SHORT_TIMEOUT_MS);
  });

  it('falls back to executor.defaultTimeoutMs when neither tool nor options declare timeout', async () => {
    registry.register(makeSlowTool(undefined));
    const executor = new ToolExecutorImpl(registry, WAIT_FOR_DEFAULT_BUDGET_MS);

    const { result, elapsed } = await executeAtVirtualTimeout(executor, WAIT_FOR_DEFAULT_BUDGET_MS, {
      toolName: 'slow', args: {}, ctx: makeCtx(),
    });

    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');
    expect(elapsed).toBe(WAIT_FOR_DEFAULT_BUDGET_MS);
  });
});
