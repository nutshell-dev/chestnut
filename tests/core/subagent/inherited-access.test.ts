import { makeTestAgentAccess, makeTestPermissionChecker, makeTestPreparedSubagentInput } from '../../helpers/agent-access.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { SubAgent } from '../../../src/core/subagent/agent.js';
import {
  createSubagentExecutionRunner,
  SubagentAdmissionPersistenceError,
  type SubagentExecutionDriver,
} from '../../../src/core/subagent/execution-runner.js';
import {
  inspectSubagentInputAccess,
  SUBAGENT_ACCESS_ADMISSION_MESSAGE,
} from '../../../src/core/subagent/access-binding.js';
import { createSpawnTool } from '../../../src/core/spawn-system/index.js';
import { spawnShadowSubagent } from '../../../src/core/shadow-system/index.js';
import { createSubAgentLifecycleSink } from '../../../src/core/subagent/lifecycle-sink.js';
import { NodeFileSystem, type AtomicWriteResult } from '../../../src/foundation/fs/index.js';
import type { ToolExecutor } from '../../../src/foundation/tools/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(cleanupTempDir));
});

describe('Phase 2284 Step C inherited access', () => {
  it('uses the declaration access in both recovery-setup and normal ReAct contexts', async () => {
    const inheritedAccess = makeTestAgentAccess({ subject: 'parent-subject' });
    const contextOptions: Array<{ access?: unknown; clawId?: string }> = [];
    const toolExecutor = {
      getExecContext: vi.fn((_profile: string, options: { access?: unknown; clawId?: string }) => {
        contextOptions.push(options);
        return { ...options, stopRequested: false };
      }),
    } as unknown as ToolExecutor;
    const auditWriter = { write: vi.fn(), preview: String, message: String, summary: String };
    const agent = new SubAgent({
      agentId: 'child-actor',
      resultDir: 'results/child',
      messageStore: {
        save: vi.fn(async () => ({ assignedBlockIds: [] })),
      } as never,
      prompt: 'task',
      toolExecutor,
      llm: {} as never,
      registry: {
        getAll: () => [],
        formatForLLM: () => [],
      } as never,
      fs: {
        ensureDir: vi.fn(async () => {}),
        append: vi.fn(async () => {}),
        read: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
        exists: vi.fn(async () => false),
      } as never,
      inheritedAccess,
      permissionChecker: makeTestPermissionChecker(),
      recoveryStore: {
        loadCursorStrict: vi.fn(async () => ({ kind: 'missing' })),
        commitConversation: vi.fn(async () => {}),
      } as never,
      taskStreamWriter: { write: vi.fn() },
      sink: createSubAgentLifecycleSink({ auditWriter: auditWriter as never, agentId: 'child-actor', traceId: 'trace-c' as never }),
      traceId: 'trace-c' as never,
      runReact: async options => {
        expect(options.ctx.access).toEqual(inheritedAccess);
        return { finalText: 'done', stopReason: 'end_turn' };
      },
    });

    await agent.run();

    expect(contextOptions).toHaveLength(2);
    expect(contextOptions.map(options => options.clawId)).toEqual(['child-actor', 'child-actor']);
    expect(contextOptions.every(options => options.access === inheritedAccess)).toBe(true);
  });

  it('rejects missing parent access with M01 before Spawn/Shadow schedule acceptance', async () => {
    const ctx = makeExecContext({ access: undefined as never });
    const spawnSchedule = vi.fn();
    const spawn = createSpawnTool({ taskSystem: { schedule: spawnSchedule } as never });
    const spawned = await spawn.execute({ intent: 'must not schedule', async: true }, ctx);
    expect(spawned).toMatchObject({ success: false, content: SUBAGENT_ACCESS_ADMISSION_MESSAGE });
    expect(spawnSchedule).not.toHaveBeenCalled();

    const shadowSchedule = vi.fn();
    const shadowed = await spawnShadowSubagent({
      task: 'must not schedule',
      mainMessages: [],
      ctx,
      taskSystem: { schedule: shadowSchedule } as never,
      systemPrompt: 'parent',
      toolsForLLM: [],
    });
    expect(shadowed).toMatchObject({ success: false, content: SUBAGENT_ACCESS_ADMISSION_MESSAGE });
    expect(shadowSchedule).not.toHaveBeenCalled();
  });

  it('durably records a mismatch and never creates an attempt or changes input bytes/digest', async () => {
    const tempDir = await createTrackedTempDir('chestnut-inherited-access-mismatch-');
    tempDirs.push(tempDir);
    const fs = new NodeFileSystem({ baseDir: tempDir });
    const input = makeTestPreparedSubagentInput();
    const boundAccess = makeTestAgentAccess({ subject: 'different-subject' });
    const createAttempt = vi.fn<SubagentExecutionDriver['createAttempt']>();
    const runner = createSubagentExecutionRunner({
      fs,
      driver: {
        inspectInput: request => inspectSubagentInputAccess(request.input, boundAccess, { resume: request.resume }),
        createAttempt,
      },
    });
    const ref = await runner.start({ runId: 'mismatch', resultDir: 'results/mismatch', input });
    const inputPath = path.join('results/mismatch', 'execution/input.json');
    const before = JSON.parse(await fs.read(inputPath)) as { inputDigest: string };
    const outcome = await ref.completion;
    const after = JSON.parse(await fs.read(inputPath)) as { inputDigest: string };

    expect(outcome).toMatchObject({ kind: 'failed', recovery: 'execution_context' });
    expect(outcome.cause).toMatchObject({ code: 'subject_mismatch', stage: 'input_admission' });
    expect(createAttempt).not.toHaveBeenCalled();
    expect(after.inputDigest).toBe(before.inputDigest);
    expect(JSON.parse(await fs.read(inputPath)).input).toEqual(input);
    const admission = JSON.parse(await fs.read(path.join('results/mismatch', 'execution/attempts/1/events/2.json')));
    expect(admission.reason).toMatchObject({
      kind: 'input_admission',
      inputDigest: before.inputDigest,
      inspection: { code: 'subject_mismatch' },
    });
  });

  it('does not create an attempt when the admission state write is not durable', async () => {
    const tempDir = await createTrackedTempDir('chestnut-inherited-access-write-failure-');
    tempDirs.push(tempDir);
    const fs = new NodeFileSystem({ baseDir: tempDir });
    const originalWrite = fs.writeAtomic.bind(fs);
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (recordPath, content): Promise<AtomicWriteResult> => {
      if (recordPath.includes('state.json')) throw new Error('injected admission state EIO');
      return originalWrite(recordPath, content);
    });
    const createAttempt = vi.fn<SubagentExecutionDriver['createAttempt']>();
    const runner = createSubagentExecutionRunner({
      fs,
      driver: {
        inspectInput: () => ({ kind: 'allowed', fact: { code: 'allowed' } }),
        createAttempt,
      },
    });
    const ref = await runner.start({
      runId: 'write-failure',
      resultDir: 'results/write-failure',
      input: makeTestPreparedSubagentInput(),
    });
    const outcome = await ref.completion;

    expect(outcome.cause).toBeInstanceOf(SubagentAdmissionPersistenceError);
    expect(createAttempt).not.toHaveBeenCalled();
  });
});
