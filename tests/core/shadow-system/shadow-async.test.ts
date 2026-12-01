import { makeTestAgentAccess, makeTestPermissionChecker } from '../../helpers/agent-access.js';
/**
 * shadow async tests (phase 1087)
 *
 * Coverage:
 * - default async=true queues shadow task via AsyncTaskSystem.schedule
 * - async=true captures ctx snapshot (messages, systemPrompt, toolsForLLM)
 * - async=false takes sync path via runShadow
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { createShadowTool } from '../../../src/core/shadow-system/index.js';
import type { ToolDefinition } from '../../../src/foundation/llm-provider/types.js';
import type { Message } from '../../../src/foundation/dialog-store/index.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import type { LLMOrchestrator } from '../../../src/foundation/llm-orchestrator/index.js';

import { createMockTaskSystem } from '../../helpers/task-system.js';
import { decodeSubagentInput } from '../../../src/core/subagent/index.js';

const { mockSchedule } = vi.hoisted(() => ({
  mockSchedule: vi.fn(),
}));

const { mockRunSubagent } = vi.hoisted(() => ({
  mockRunSubagent: vi.fn(),
}));

describe('shadow tool async (phase 1087)', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let baseCtx: ExecContextImpl;
  let audit: ReturnType<typeof makeAudit>;
  let shadowTool: ReturnType<typeof createShadowTool>;
  let taskSystem: ReturnType<typeof createMockTaskSystem>;
  let parentController: AbortController;

  function makeRegistry(): ToolRegistryImpl {
    const registry = new ToolRegistryImpl();
    registry.register({
      name: 'read',
      description: 'read',
      schema: { type: 'object', properties: {} },
      readonly: true,
      idempotent: true,
      execute: vi.fn(),
    });
    registry.register({
      name: 'done',
      description: 'done',
      schema: { type: 'object', properties: {} },
      readonly: false,
      idempotent: false,
      execute: vi.fn(),
    });
    return registry;
  }

  function makeLLM(): LLMOrchestrator {
    return {
      call: vi.fn(),
      stream: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      getProviderInfo: vi.fn().mockReturnValue(null),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as LLMOrchestrator;
  }

  beforeEach(async () => {
    tempDir = await createTempDir();
    fs = new NodeFileSystem({ baseDir: tempDir });
    audit = makeAudit();
    const dialogMessages: Message[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'shadow', input: {} }] },
    ];
    taskSystem = createMockTaskSystem(fs, audit.audit);
    (taskSystem as any).schedule = mockSchedule;
    parentController = new AbortController();
    baseCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      clawId: 'test-claw',
      clawDir: tempDir,
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs,
      auditWriter: audit.audit,
      llm: makeLLM(),
      registry: makeRegistry(),
      currentToolUseId: 'tu-1',
      signal: parentController.signal,
    });
    shadowTool = createShadowTool({
      getTurnSnapshot: () => ({
        systemPrompt: 'test-system-prompt',
        tools: [{
          name: 'read', description: 'read', input_schema: { type: 'object', properties: {} },
        }] as ToolDefinition[],
        messages: dialogMessages,
      }),
      runSubagent: mockRunSubagent,
      taskSystem,
    });
    mockSchedule.mockClear();
    mockRunSubagent.mockClear();
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  describe('async path', () => {
    it('default async=true queues shadow task with snapshot fields', async () => {
      mockSchedule.mockResolvedValue('task-xxx');

      const result = await shadowTool.execute({ task: 'test task' }, baseCtx);

      expect(result.success).toBe(true);
      expect(mockSchedule).toHaveBeenCalledOnce();
      expect(mockRunSubagent).not.toHaveBeenCalled();

      const callArgs = mockSchedule.mock.calls[0][1];
      expect(callArgs.kind).toBe('subagent');
      expect(callArgs.intent).toBe('test task');
      expect(callArgs.executorPayload).toBeUndefined();
      expect(callArgs).not.toHaveProperty('signal');
      const input = decodeSubagentInput(callArgs.executionInput.input);
      expect(input.systemPrompt).toEqual({ kind: 'text', text: 'test-system-prompt' });
      expect(input.tools.manifest.llmTools).toEqual([{
        name: 'read', description: 'read', input_schema: { type: 'object', properties: {} },
      }]);
      // synthesized by stripIncompleteToolUse + synthesizeFormB:
      // main messages stripped of trailing assistant (tool_use) → 1 user msg
      // + instruction = 2 messages (phase 1115: 3-turn reverted to 1-turn baseline)
      const shadowMessages = input.messages ?? [];
      expect(shadowMessages).toHaveLength(2);
      expect(shadowMessages[0]).toEqual({ role: 'user', content: 'hi' });
      expect(shadowMessages[1]).toMatchObject({ role: 'user' });
      expect((shadowMessages[1] as { content: string }).content).toContain('SHADOW INSTRUCTION');
      expect(callArgs.parentClawId).toBe('test-claw');
      expect(callArgs.originClawId).toBe('test-claw');
      expect((callArgs.correlation as Record<string, unknown>).source).toBe('shadow_subagent');
      expect(callArgs.mode).toBeUndefined();
    });

    it('async=true explicit stays detached even when the parent is aborted', async () => {
      parentController.abort({ kind: 'user_stop' });
      mockSchedule.mockResolvedValue('task-yyy');

      const result = await shadowTool.execute({ task: 'test task', async: true }, baseCtx);

      expect(result.success).toBe(true);
      expect(mockSchedule).toHaveBeenCalledOnce();
      expect(mockRunSubagent).not.toHaveBeenCalled();
      expect(result.metadata).toMatchObject({ async: true, taskId: 'task-yyy' });
      expect(mockSchedule.mock.calls[0][1]).not.toHaveProperty('signal');
    });

    it('async path returns taskId and async metadata', async () => {
      mockSchedule.mockResolvedValue('task-zzz');

      const result = await shadowTool.execute({ task: 'test task' }, baseCtx);

      expect(result.success).toBe(true);
      expect(result.content).toContain('Shadow queued');
      expect(result.content).toContain('task-zzz');
      expect(result.metadata).toMatchObject({ async: true, taskId: 'task-zzz' });
    });
  });

  describe('sync path', () => {
    it('async=false takes sync path via runShadow', async () => {
      mockRunSubagent.mockResolvedValue({ text: 'sync result' });

      const result = await shadowTool.execute({ task: 'test task', async: false }, baseCtx);

      expect(result.success).toBe(true);
      expect(mockSchedule).not.toHaveBeenCalled();
      expect(mockRunSubagent).toHaveBeenCalledOnce();

      const callArgs = mockRunSubagent.mock.calls[0][0];
      // phase 1858 Step J (SA-D9): SubAgentOptions.isShadow 已删——反向锁：不再传该字段
      expect(callArgs).not.toHaveProperty('isShadow');
      expect(callArgs.resultTool).toBe('done');
    });

    it('sync path returns inline result', async () => {
      mockRunSubagent.mockResolvedValue({ text: 'inline shadow result' });

      const result = await shadowTool.execute({ task: 'compute 1+1', async: false }, baseCtx);

      expect(result.success).toBe(true);
      expect(result.content).toBe('inline shadow result');
    });
  });

  describe('recursion defense', () => {
    it('rejects when restricted instance has allowRecursion=false even for async', async () => {
      const restrictedShadowTool = createShadowTool({
        getTurnSnapshot: () => ({
          systemPrompt: 'test-system-prompt',
          tools: [] as ToolDefinition[],
          messages: [],
        }),
        allowRecursion: false,
      });

      const result = await restrictedShadowTool.execute({ task: 'test', async: true }, baseCtx);
      // NOTE: recursion defense happens before getTurnSnapshot is called

      expect(result.success).toBe(false);
      expect(result.error).toBe('shadow_recursion_rejected');
      expect(mockSchedule).not.toHaveBeenCalled();
      expect(mockRunSubagent).not.toHaveBeenCalled();
    });
  });
});
