import { makeTestAgentAccess, makeTestPermissionChecker } from '../../helpers/agent-access.js';
/**
 * spawn-system sync path tests (phase 766)
 *
 * Coverage:
 * - spawn schema async field validation
 * - async default behavior (undefined → async path)
 * - async=true explicit (same as default)
 * - async=false → sync path via runSpawnSync
 * - shadow defense: restricted spawn instance allowAsync=false + async=true → reject
 * - shadow defense: restricted spawn instance allowAsync=false + async=false → passes to sync path
 * - sync path audit events (SYNC_STARTED, SYNC_FINISHED)
 * - sync path failure audit (SYNC_FAILED)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { createSpawnTool } from '../../../src/core/spawn-system/tools/spawn.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import type { LLMOrchestrator } from '../../../src/foundation/llm-orchestrator/index.js';
import {
  DONE_TOOL_NAME,
  projectSubagentResult,
  SUBAGENT_ACCESS_ADMISSION_MESSAGE,
  SUBAGENT_EXECUTION_CONTEXT_MESSAGE,
  SUBAGENT_RECOVERY_BLOCKED_MESSAGE,
} from '../../../src/core/subagent/index.js';
import { runSpawnSync } from '../../../src/core/spawn-system/system.js';
import {
  completedOutcome,
  contextFailure,
  executionIdentity,
  executionRef,
  terminalFailure,
} from './execution-fixtures.js';
import { createMockTaskSystem } from '../../helpers/task-system.js';
import { SUBAGENT_DEFAULT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';

const { mockSchedule } = vi.hoisted(() => ({
  mockSchedule: vi.fn(),
}));

const { mockStartSubagent } = vi.hoisted(() => ({
  mockStartSubagent: vi.fn(),
}));

describe('spawn tool sync path (phase 766)', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let baseCtx: ExecContextImpl;
  let audit: ReturnType<typeof makeAudit>;
  let taskSystem: ReturnType<typeof createMockTaskSystem>;
  let spawnToolWithTaskSystem: ReturnType<typeof createSpawnTool>;
  const testSpawnTool = createSpawnTool({ subagentRunner: { start: mockStartSubagent } });

  function completeSync(text: string, capturedResult?: { result: string }): void {
    mockStartSubagent.mockImplementation(async request => {
      const identity = executionIdentity(request);
      return executionRef(identity, Promise.resolve(completedOutcome(identity, text, capturedResult)));
    });
  }

  function makeRegistry(): ToolRegistryImpl {
    const registry = new ToolRegistryImpl();
    // register a minimal set so getForProfile('subagent') returns non-empty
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
    taskSystem = createMockTaskSystem(fs, audit.audit);
    taskSystem.schedule = mockSchedule;
    spawnToolWithTaskSystem = createSpawnTool({ taskSystem });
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
    });
    mockSchedule.mockClear();
    mockStartSubagent.mockReset();
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  describe('async path (backward compat)', () => {
    it('default async=true when args.async is undefined', async () => {
      mockSchedule.mockResolvedValue('task-xxx');

      const result = await spawnToolWithTaskSystem.execute({ intent: 'test task' }, baseCtx);

      expect(result.success).toBe(true);
      expect(mockSchedule).toHaveBeenCalledWith(
        'subagent', expect.objectContaining({ intent: 'test task' }),
      );
      expect(mockStartSubagent).not.toHaveBeenCalled();
    });

    it('async=true explicit takes async path', async () => {
      mockSchedule.mockResolvedValue('task-yyy');

      const result = await spawnToolWithTaskSystem.execute({ intent: 'test task', async: true }, baseCtx);

      expect(result.success).toBe(true);
      expect(mockSchedule).toHaveBeenCalledWith(
        'subagent', expect.objectContaining({ intent: 'test task' }),
      );
      expect(mockStartSubagent).not.toHaveBeenCalled();
    });
  });

  describe('sync path', () => {
    it('async=false starts a SubAgent execution and awaits its reference', async () => {
      completeSync('sync result');

      const result = await testSpawnTool.execute({ intent: 'test task', async: false }, baseCtx);

      expect(result.success).toBe(true);
      expect(mockSchedule).not.toHaveBeenCalled();
      expect(mockStartSubagent).toHaveBeenCalledOnce();

      const callArgs = mockStartSubagent.mock.calls[0][0];
      expect(callArgs.resultDir).toContain('tasks/sync/spawn');
      expect(callArgs.resultDir).toContain('spawn-');
      expect(callArgs.runId).toBe(result.metadata?.spawnId);
      expect(result.metadata?.execution).toMatchObject({
        runId: callArgs.runId,
        resultDir: callArgs.resultDir,
      });
      expect(callArgs.input.prompt).toBe('test task');
      expect(callArgs.input.systemPrompt).toMatchObject({ kind: 'text' });
      expect(callArgs.input.systemPrompt.text).toBeTruthy();
      expect(callArgs.input.toolProfile).toBe('subagent');
      expect(callArgs.input.budget).toMatchObject({ timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS });
    });

    it('sync path returns inline result', async () => {
      completeSync('inline result from subagent');

      const result = await testSpawnTool.execute({ intent: 'compute 1+1', async: false }, baseCtx);

      expect(result.success).toBe(true);
      expect(result.content).toBe('inline result from subagent');
      expect(result.metadata).toMatchObject({ sync: true });
      expect(result.metadata?.spawnId).toMatch(/^spawn-/);
    });

    it('projects the final captured result with the original display semantics', async () => {
      completeSync('fallback text', { result: 'captured final text' });

      const result = await testSpawnTool.execute({ intent: 'capture', async: false }, baseCtx);

      expect(result.success).toBe(true);
      expect(result.content).toBe('captured final text');
      expect(result.metadata?.execution).toMatchObject({ attemptId: 'spawn-attempt-test' });
      expect(result.metadata?.degraded).toEqual([]);
      expect(JSON.stringify(result)).not.toContain('completion');
    });

    it('sync path audits SYNC_STARTED and SYNC_FINISHED', async () => {
      completeSync('ok');

      await testSpawnTool.execute({ intent: 'audit test', async: false }, baseCtx);

      const types = audit.events.map((e) => e[0]);
      expect(types).toContain('spawn_sync_started');
      expect(types).toContain('spawn_sync_finished');
    });

    it('sync path failure audits SYNC_FAILED', async () => {
      mockStartSubagent.mockRejectedValue(new Error('subagent crashed'));

      const result = await testSpawnTool.execute({ intent: 'fail test', async: false }, baseCtx);

      expect(result.success).toBe(false);
      expect(result.error).toBe('spawn_sync_failed');

      const types = audit.events.map((e) => e[0]);
      expect(types).toContain('spawn_sync_started');
      expect(types).toContain('spawn_sync_failed');
    });

    it('preserves the typed final failure, identity, cause and degraded evidence', async () => {
      const cause = new Error('business execution failed');
      const degraded = [{ stage: 'outcome' as const, artifact: 'outcome.json', error: 'disk full' }];
      mockStartSubagent.mockImplementation(async request => {
        const identity = executionIdentity(request);
        return executionRef(identity, Promise.resolve(terminalFailure(identity, 'failed', cause, degraded)));
      });

      const result = await testSpawnTool.execute({ intent: 'failed final', async: false }, baseCtx);

      expect(result.success).toBe(false);
      expect(result.error).toBe('spawn_sync_failed');
      expect(result.metadata).toMatchObject({
        outcomeKind: 'failed',
        cause,
        degraded,
        execution: { attemptId: 'spawn-attempt-test' },
      });
      expect(JSON.stringify(result)).not.toContain('completion');
    });

    it('sync path rejects when registry missing', async () => {
      const ctxNoRegistry = new ExecContextImpl({
      access: makeTestAgentAccess(),
        clawId: 'test-claw',
        clawDir: tempDir,
        syncDir: path.join(tempDir, 'tasks', 'sync'),
        profile: 'full',
        fs,
        auditWriter: audit.audit,
        llm: makeLLM(),
      });

      const result = await testSpawnTool.execute({ intent: 'no registry', async: false }, ctxNoRegistry);

      expect(result.success).toBe(false);
      expect(result.error).toBe('spawn_sync_failed');
      expect(result.content).toContain('registry not available');
    });

    it('sync path rejects when llm missing', async () => {
      const ctxNoLlm = new ExecContextImpl({
      access: makeTestAgentAccess(),
        clawId: 'test-claw',
        clawDir: tempDir,
        syncDir: path.join(tempDir, 'tasks', 'sync'),
        profile: 'full',
        fs,
        auditWriter: audit.audit,
        registry: makeRegistry(),
      });

      const result = await testSpawnTool.execute({ intent: 'no llm', async: false }, ctxNoLlm);

      expect(result.success).toBe(false);
      expect(result.error).toBe('spawn_sync_failed');
      expect(result.content).toContain('LLM not available');
    });
  });

  describe('execution-context delivery (phase 2286 Step E)', () => {
    function completeContext(content: string, cause: unknown): void {
      mockStartSubagent.mockImplementation(async request => {
        const identity = executionIdentity(request);
        return executionRef(identity, Promise.resolve(contextFailure(identity, content, cause)));
      });
    }

    it.each([
      ['M02', SUBAGENT_EXECUTION_CONTEXT_MESSAGE],
      ['M03', SUBAGENT_RECOVERY_BLOCKED_MESSAGE],
    ] as const)('runner delivers %s verbatim while keeping the original outcome metadata', async (_label, content) => {
      const cause = Object.assign(new Error('owner admission diagnostic'), {
        code: 'scope_mismatch', stage: 'input_admission', errno: 22,
      });
      completeContext(content, cause);

      const result = await testSpawnTool.execute({ intent: 'context failure', async: false }, baseCtx);

      expect(result.success).toBe(false);
      expect(result.content).toBe(content);
      expect(result.content).not.toContain('[chestnut spawn]');
      expect(result.content).not.toContain('outcome.json');
      expect(result.error).toBe('spawn_sync_failed');
      expect(result.metadata).toMatchObject({
        execution: { attemptId: 'spawn-attempt-test' },
        outcomeKind: 'failed',
        cause,
        executionRecovery: 'execution_context',
        executionEvidenceRef: expect.any(String),
        degraded: [{ stage: 'outcome', artifact: 'outcome.json', error: 'injected diagnostic' }],
        executionPersistence: { outcome: { kind: 'durable', persisted: true, durable: true } },
        executionArtifacts: [{ kind: 'outcome', path: expect.any(String) }],
      });
      const failure = audit.events.find(event => event[0] === 'spawn_sync_failed');
      expect(failure?.join(' ')).toContain('runId=');
      expect(failure?.join(' ')).toContain('attemptId=spawn-attempt-test');
      expect(failure?.join(' ')).toContain('recovery=execution_context');
      expect(failure?.join(' ')).toContain('evidenceRef=');
    });

    it.each([
      ['M02', SUBAGENT_EXECUTION_CONTEXT_MESSAGE],
      ['M03', SUBAGENT_RECOVERY_BLOCKED_MESSAGE],
    ] as const)('compatibility projection delivers %s verbatim and retains the owner identity', async (_label, content) => {
      const cause = Object.assign(new Error('compat owner diagnostic'), {
        code: 'subject_mismatch', stage: 'input_admission', errno: 5,
      });
      const result = await runSpawnSync({
        intent: 'compat context failure',
        timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        systemPrompt: 'phase 2286 spawn compat',
        ctx: baseCtx,
        runSubagent: async () => {
          const identity = {
            runId: 'compat-context-run',
            resultDir: 'tasks/sync/spawn/compat-context-run',
            attemptId: 'compat-attempt-1',
          };
          const ref = executionRef(identity, Promise.resolve(contextFailure(identity, content, cause)));
          return projectSubagentResult(await ref.completion);
        },
      });

      expect(result.success).toBe(false);
      expect(result.content).toBe(content);
      expect(result.content).not.toContain('[chestnut spawn]');
      expect(result.error).toBe('spawn_sync_failed');
      expect(result.metadata).toMatchObject({
        execution: { runId: 'compat-context-run', attemptId: 'compat-attempt-1' },
        outcomeKind: 'failed',
        cause,
        executionRecovery: 'execution_context',
        executionEvidenceRef: expect.any(String),
        executionPersistence: { outcome: { kind: 'durable', persisted: true, durable: true } },
      });
    });

    it('keeps the pre-acceptance M01 message and error for a parent without access', async () => {
      const noAccessCtx = new ExecContextImpl({
        clawId: 'test-claw',
        clawDir: tempDir,
        syncDir: path.join(tempDir, 'tasks', 'sync'),
        profile: 'full',
        fs,
        auditWriter: audit.audit,
        llm: makeLLM(),
        registry: makeRegistry(),
      });

      const result = await runSpawnSync({
        intent: 'no access', timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        systemPrompt: 'phase 2286 spawn m01', ctx: noAccessCtx,
      });

      expect(result.success).toBe(false);
      expect(result.content).toBe(SUBAGENT_ACCESS_ADMISSION_MESSAGE);
      expect(result.error).toBe('subagent_access_binding');
      expect(mockStartSubagent).not.toHaveBeenCalled();
    });
  });

  describe('shadow defense', () => {
    it('rejects spawn with async=true when restricted instance has allowAsync=false', async () => {
      const restrictedSpawnTool = createSpawnTool({ taskSystem, allowAsync: false });
      const result = await restrictedSpawnTool.execute({ intent: 'test', async: true }, baseCtx);

      expect(result.success).toBe(false);
      expect(result.error).toBe('shadow_async_spawn_rejected');
      expect(mockSchedule).not.toHaveBeenCalled();
      expect(mockStartSubagent).not.toHaveBeenCalled();
    });

    it('allows spawn with async=false when restricted instance has allowAsync=false', async () => {
      completeSync('shadow sync result');

      const restrictedSpawnTool = createSpawnTool({ subagentRunner: { start: mockStartSubagent }, allowAsync: false });
      const result = await restrictedSpawnTool.execute({ intent: 'test', async: false }, baseCtx);

      expect(result.success).toBe(true);
      expect(result.content).toBe('shadow sync result');
      expect(mockStartSubagent).toHaveBeenCalledOnce();
    });

    it('allows normal spawn (non-shadow) with async=true', async () => {
      mockSchedule.mockResolvedValue('task-zzz');

      const result = await spawnToolWithTaskSystem.execute({ intent: 'test', async: true }, baseCtx);

      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
      expect(mockSchedule).toHaveBeenCalledOnce();
    });
  });

  describe('done capturedResult isolation (phase 944)', () => {
    it('keeps caller registry capture state out of the execution declaration', async () => {
      // 1. pre-set main registry done with stale capturedResult
      const mainDone = baseCtx.registry?.get(DONE_TOOL_NAME) as { capturedResult?: { result: string } } | undefined;
      if (!mainDone) throw new Error('test setup: main registry should have done tool');
      mainDone.capturedResult = { result: 'STALE_RESULT_FROM_PREVIOUS_SPAWN' };

      // 2. complete the owned execution with text only (no done capture)
      completeSync('fresh spawn text result');

      // 3. run spawn sync through the injected runner port
      const result = await testSpawnTool.execute({ intent: 'isolation test', async: false }, baseCtx);

      // 4. assert text fallback, not stale result
      expect(result.success).toBe(true);
      expect(result.content).toBe('fresh spawn text result');
      expect(result.content).not.toContain('STALE_RESULT_FROM_PREVIOUS_SPAWN');

      // 5. the declaration contains canonical tool data only; live capture stays with the runner.
      const callArgs = mockStartSubagent.mock.calls[0][0];
      expect(callArgs.input.tools.manifest.llmTools.map(tool => tool.name)).toContain(DONE_TOOL_NAME);
      expect(JSON.stringify(callArgs.input)).not.toContain('STALE_RESULT_FROM_PREVIOUS_SPAWN');
      expect(callArgs.input.resultCapture).toEqual({ toolName: DONE_TOOL_NAME });
    });
  });
});
