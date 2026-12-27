import { describe, expect, it, vi } from 'vitest';
import { createSpawnTool } from '../../../src/core/spawn-system/index.js';
import { createCanonicalToolManifest } from '../../../src/foundation/tools/index.js';
import { cloneExecContext } from '../../../src/foundation/tools/context.js';
import { llmProviderProtocol } from '../../../src/foundation/llm-provider/index.js';
import {
  decodeSubagentInput,
  TASKS_SUBAGENTS_DIR,
} from '../../../src/core/subagent/index.js';
import { DEFAULT_SUBAGENT_SYSTEM_PROMPT } from '../../../src/templates/prompts/index.js';
import {
  SUBAGENT_DEFAULT_TIMEOUT_MS,
  SUBAGENT_LONG_TIMEOUT_MS,
} from '../../helpers/test-timeouts.js';
import {
  fixedText,
  InheritedAccessFixture,
} from '../../helpers/inherited-access-fixture.js';

describe('spawn async delegation at the scheduling boundary', () => {
  it('rejects missing scheduler and pre-acceptance failure without a success credential', async () => {
    const fixture = await InheritedAccessFixture.create({ ordinary: false });
    try {
      const root = await fixture.root('motion');
      // @verifies SpawnSystem-ASYNC-REJECTION
      const missing = await createSpawnTool().execute({ intent: 'call' }, root.ctx);
      expect(missing).toMatchObject({ success: false, error: 'task_system_unavailable' });
      expect(missing.metadata?.taskId).toBeUndefined();

      const schedule = vi.spyOn(root.taskSystem, 'schedule')
        .mockRejectedValueOnce(new Error('denied-before-accept'));
      const writes = vi.spyOn(root.instances.auditWriter, 'write');
      const tool = createSpawnTool({
        taskSystem: root.taskSystem, originClawId: 'source-beta', subagentMaxSteps: 42,
      });
      const result = await tool.execute({ intent: 'call' }, root.ctx);
      // @verifies SpawnSystem-ASYNC-REJECTION
      expect(result).toMatchObject({ success: false, error: 'denied-before-accept' });
      expect(result.metadata?.taskId).toBeUndefined();
      expect(schedule).toHaveBeenCalledOnce();
      const [kind, p] = schedule.mock.calls[0];
      expect(kind).toBe('subagent');
      // @verifies SpawnSystem-CALLER-IDENTITY
      expect(root.ctx.clawId).not.toBe('source-beta');
      expect(p).toMatchObject({
        originClawId: 'source-beta', parentClawId: root.ctx.clawId,
        correlation: { source: 'spawn_subagent' },
      });
      // @verifies SpawnSystem-DEFAULT-BUDGET
      const budget = { timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS, maxSteps: 42 };
      expect(tool.defaultTimeoutMs).toBe(SUBAGENT_DEFAULT_TIMEOUT_MS);
      expect(p).toMatchObject({ intent: 'call', ...budget });
      expect(decodeSubagentInput(p.executionInput?.input).budget).toMatchObject(budget);
      // @verifies SpawnSystem-SCHEDULE-AUDIT
      expect(writes.mock.calls.filter(([event]) => event === 'spawn_async_schedule_failed'))
        .toEqual([['spawn_async_schedule_failed', 'call', 'denied-before-accept']]);
    } finally {
      vi.restoreAllMocks();
      await fixture.dispose();
    }
  });

  it.each([
    { explicit: false },
    { explicit: true },
  ])('accepts async delegation (explicit=$explicit) with real receipt before completion', async ({ explicit }) => {
    const fixture = await InheritedAccessFixture.create({ ordinary: false });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const root = await fixture.root('motion');
      const ctx = cloneExecContext(root.ctx, {
        currentToolUseId: llmProviderProtocol.makeToolUseId('toolu_spawn_delegation'),
      });
      const schedule = vi.spyOn(root.taskSystem, 'schedule');
      const tool = createSpawnTool({ taskSystem: root.taskSystem, subagentMaxSteps: 42 });
      const tag = explicit ? 'spawn-explicit' : 'spawn-inherited';
      const intent = 'E2E:' + tag;
      const timeoutMs = explicit ? 12_345 : SUBAGENT_DEFAULT_TIMEOUT_MS; // time-fixture: distinct declaration budget
      const maxSteps = explicit ? 7 : 42;
      const args = explicit ? { intent, async: true, timeoutMs, maxSteps } : { intent };
      fixture.network.script(tag, [fixedText('completed delegation')]);

      let held = false;
      let released = false;
      if (explicit) {
        vi.stubGlobal('fetch', async (...params: Parameters<typeof fixture.network.fetch>) => {
          const reply = await fixture.network.fetch(...params);
          held = true;
          await gate;
          released = true;
          return reply;
        });
      }
      try {
        const pending = tool.execute(args, ctx);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('receipt missing')), SUBAGENT_LONG_TIMEOUT_MS);
        });
        const result = await Promise.race([pending, limit]).finally(() => clearTimeout(timer));
        expect(result.success, result.content).toBe(true);
        expect(result.error).toBeUndefined();
        if (explicit) {
          // @verifies SpawnSystem-ASYNC-RECEIPT
          await vi.waitFor(() => expect(held).toBe(true), { timeout: SUBAGENT_LONG_TIMEOUT_MS });
          expect(released).toBe(false);
        }
        // @verifies SpawnSystem-DISPATCH
        expect(schedule).toHaveBeenCalledOnce();
        const [kind, p] = schedule.mock.calls[0];
        expect(kind).toBe('subagent');
        // @verifies SpawnSystem-ASYNC-RECEIPT
        const shortId = await schedule.mock.results[0].value;
        expect(shortId).toBeTruthy();
        expect(result.metadata?.taskId).toBe(shortId);
        expect(result.content).toContain(shortId);
        // @verifies SpawnSystem-CALLER-IDENTITY
        expect(p).toMatchObject({ parentClawId: ctx.clawId, originClawId: ctx.clawId,
          correlation: { source: 'spawn_subagent' } });
        // @verifies SpawnSystem-DELEGATION-INPUT
        expect(p).toMatchObject({ kind: 'subagent', intent, toolProfile: 'subagent',
          systemPrompt: DEFAULT_SUBAGENT_SYSTEM_PROMPT, executionInput: { schema_version: 1 } });
        expect(p).not.toHaveProperty('mainContextSnapshot');
        const input = decodeSubagentInput(p.executionInput?.input);
        expect(input).toMatchObject({
          schema_version: 2, kind: 'prepared_subagent_input', prompt: intent, toolProfile: 'subagent',
          execution: { callerKind: 'task', allowDone: true, allowShadow: false,
            allowSummon: false, allowNotifyClaw: false }, resultCapture: { toolName: 'done' },
        });
        expect(input.systemPrompt).toEqual({
          kind: 'template', template: 'subagent_workspace_context', version: 1,
          parameters: { callerClawId: ctx.clawId, subagentsDir: TASKS_SUBAGENTS_DIR,
            systemPrompt: DEFAULT_SUBAGENT_SYSTEM_PROMPT },
        });
        expect(input.tools.manifest).toEqual(createCanonicalToolManifest((ctx.baseRegistry ?? root.registry).getAll()));
        // @verifies SpawnSystem-INHERITED-ACCESS
        expect(input.inheritedAccess).toEqual(ctx.access);
        expect(input.parentActorId).toBe(ctx.clawId);
        // @verifies SpawnSystem-DEFAULT-BUDGET
        expect(p).toMatchObject({ maxSteps, timeoutMs });
        expect(input.budget).toMatchObject({ maxSteps, timeoutMs });
      } finally {
        release();
      }

      const execution = await fixture.observation(root, tag);
      expect(execution.outcome?.kind).toBe('completed');
      // @verifies SpawnSystem-DISPATCH
      const matching = (await fixture.observations(root)).filter(entry => entry.input.prompt === intent);
      expect(matching).toHaveLength(1);
      expect(execution.resultPath).not.toContain('/tasks/sync/spawn/');
    } finally {
      release();
      vi.restoreAllMocks();
      await fixture.dispose();
    }
  });
});
