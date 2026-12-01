import { makeTestAgentAccess, makeTestPermissionChecker } from '../helpers/agent-access.js';
/**
 * SubAgent tests — fix 1 (onStepComplete error handling) + fix 8 (timeout cleanup)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { SubAgent } from '../../src/core/subagent/agent.js';
import type { ToolExecutor } from '../../src/foundation/tools/index.js';
import { NoopStreamWriter, NoopAuditWriter } from '../../src/core/subagent/noop-writers.js';
import { createDialogStore } from '../../src/foundation/dialog-store/index.js';
import type { FileSystem } from '../../src/foundation/fs/types.js';
import type { LLMOrchestrator } from '../../src/foundation/llm-orchestrator/index.js';
import type { ToolRegistryImpl } from '../../src/foundation/tools/registry.js';
import { SUBAGENT_AUDIT_EVENTS } from '../../src/core/subagent/audit-events.js';
import { createSubAgentLifecycleSink } from '../../src/core/subagent/lifecycle-sink.js';

// phase 1489: ToolExecutor 注入到 SubAgentOptions / 测试不再依赖 vi.mock executor.js、
// 直接构造一个最小 mock 对象 satisfy `getExecContext` 方法即可。
function makeMockToolExecutor(): ToolExecutor {
  return {
    getExecContext: () => ({
      clawId: 'test-agent',
      clawDir: '/tmp/test',
      workspaceDir: path.join('/tmp/test', 'clawspace'),
      profile: 'subagent',
      fs: {},
      stepNumber: 0,
      maxSteps: 20,
      getElapsedMs: () => 0,
      incrementStep: vi.fn(),
    }),
  } as unknown as ToolExecutor;
}

function makeSubAgent(
  overrides: { fs?: Partial<FileSystem> } = {},
) {
  const mockFs: FileSystem = {
    read: vi.fn().mockResolvedValue(''),
    write: vi.fn().mockResolvedValue(undefined),
    writeAtomic: vi.fn().mockResolvedValue(undefined),
    append: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockResolvedValue(false),
    list: vi.fn().mockResolvedValue([]),
    ensureDir: vi.fn().mockResolvedValue(undefined),
    watch: vi.fn(),
    move: vi.fn().mockResolvedValue(undefined),
    copy: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ size: 0, mtime: new Date() }),
    ...overrides.fs,
  } as unknown as FileSystem;

  const mockAuditWriter = { write: vi.fn() };

  const mockRegistry = {
    getAll: vi.fn().mockReturnValue([]),
    formatForLLM: vi.fn().mockReturnValue([]),
  } as unknown as ToolRegistryImpl;

  const mockLLM = {
    call: vi.fn(),
    stream: vi.fn(),
    close: vi.fn(),
    healthCheck: vi.fn(),
    getProviderInfo: vi.fn().mockReturnValue({ name: 'mock', model: 'test', isFallback: false }),
  } as unknown as LLMOrchestrator;

  const runReact = vi.fn();
  return {
    agent: new SubAgent({
      inheritedAccess: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      agentId: 'test-agent',
      resultDir: 'tasks/queues/results/test-agent',
      messageStore: createDialogStore(
        mockFs,
        'tasks/queues/results/test-agent',
        mockAuditWriter,
        'messages.json',
        'test-system-prompt',
      ),
      prompt: 'do something',
      toolExecutor: makeMockToolExecutor(),
      llm: mockLLM,
      registry: mockRegistry,
      fs: mockFs,
      maxSteps: 5,
      taskStreamWriter: new NoopStreamWriter(),
      sink: createSubAgentLifecycleSink({ auditWriter: mockAuditWriter as any, agentId: 'test-agent' }),
      runReact,
    }),
    mockFs,
    mockAuditWriter,
    runReact,
  };
}

describe('SubAgent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ─── fix 1: onStepComplete fs.append failure is caught ──────────────────────
  describe('fix 1 — onStepComplete error handling', () => {
    it('when steps log append throws, audit writes the error and run() still completes', async () => {
      const { agent, mockFs, mockAuditWriter, runReact } = makeSubAgent();

      // fs.append fails for the steps JSONL, succeeds for main log
      (mockFs.append as ReturnType<typeof vi.fn>).mockImplementation(
        (filePath: string) => {
          if (filePath.includes('/steps.jsonl')) {
            return Promise.reject(new Error('append failed'));
          }
          return Promise.resolve();
        },
      );

      // runReact calls onStepComplete once, then returns success
      runReact.mockImplementation(
        async (opts: { onStepComplete?: () => Promise<void> }) => {
          await opts.onStepComplete?.();
          return { finalText: 'result', stopReason: 'end_turn' };
        },
      );

      const result = await agent.run();

      expect(result).toBe('result');
      expect(mockAuditWriter.write).toHaveBeenCalledWith(
        SUBAGENT_AUDIT_EVENTS.STEP_COMPLETE_FAILED,
        expect.stringContaining('agentId='),
        expect.stringContaining('error='),
      );
    });

    it('step counters increment even when steps log append throws', async () => {
      // Verify that the catch block does NOT rethrow (run completes normally)
      const { agent, mockFs, runReact } = makeSubAgent();

      (mockFs.append as ReturnType<typeof vi.fn>).mockImplementation((p: string) =>
        p.includes('/steps.jsonl') ? Promise.reject(new Error('fail')) : Promise.resolve(),
      );

      let stepCallCount = 0;
      runReact.mockImplementation(
        async (opts: { onStepComplete?: () => Promise<void> }) => {
          await opts.onStepComplete?.();
          stepCallCount++;
          return { finalText: 'ok', stopReason: 'end_turn' };
        },
      );

      await expect(agent.run()).resolves.toBe('ok');
      expect(stepCallCount).toBe(1);
    });
  });

  // ─── fix 8: timeout cleanup after successful run ──────────────────────────
  describe('fix 8 — timeout cleanup', () => {
    it('timeoutController.abort() is called after runReact completes', async () => {
      const abortSpy = vi.spyOn(AbortController.prototype, 'abort');

      const { agent, runReact } = makeSubAgent();

      runReact.mockResolvedValue({
        finalText: 'done',
        stopReason: 'end_turn',
      });
      await agent.run();

      // abort() should have been called at least once (cleanup path)
      expect(abortSpy).toHaveBeenCalled();
      abortSpy.mockRestore();
    });
  });

  it('is one-shot and rejects a second run without reusing accumulated messages', async () => {
    const { agent, runReact } = makeSubAgent();
    runReact.mockResolvedValue({ finalText: 'done', stopReason: 'end_turn' });

    await expect(agent.run()).resolves.toBe('done');
    await expect(agent.run()).rejects.toThrow(/one-shot/);
    expect(runReact).toHaveBeenCalledTimes(1);
  });
});
