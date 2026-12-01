import {
  makeTestAgentAccess,
  makeTestPermissionChecker,
  makeTestPreparedSubagentInput,
} from '../../helpers/agent-access.js';
/**
 * phase 1858 Step G (SA-D6): degraded evidence 并入 outcome（runSubagent 级）。
 *
 * ① 持久化失败（Phase 1934 Step B 严格屏障）→ 原错传播、degraded 随错误对象移交
 * ② 失败路径：错误对象携带 degraded（原错误保留）
 * ③ 全成功 → outcome.degraded 缺省（undefined）
 *
 * 走真实 runSubagent，仅 mock LLM loop / audit / dialog-store 边界。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeSubagentRunFs } from '../../helpers/subagent-run-fs.js';

const { dialogSaveMock } = vi.hoisted(() => ({ dialogSaveMock: vi.fn() }));

vi.mock('../../../src/core/agent-executor/loop.js', () => ({
  runReact: vi.fn(),
}));

vi.mock('../../../src/foundation/audit/index.js', () => ({
  createAuditWriter: vi.fn().mockReturnValue({ write: vi.fn(), summary: (s: string) => s, message: (s: string) => s, preview: (s: string) => s }),
  makeTraceId: vi.fn((value: string) => value),
}));

vi.mock('../../../src/foundation/dialog-store/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/foundation/dialog-store/index.js')>()),
  createDialogStore: vi.fn().mockReturnValue({
    save: dialogSaveMock,
    load: vi.fn().mockResolvedValue({ source: 'current', session: { messages: [] } }),
  }),
}));

import {
  createDefaultSubagentExecutionRunner,
  projectSubagentResult,
  runSubagent,
  startSubagent,
} from '../../../src/core/subagent/run.js';
import { createSubagentExecutionRunner } from '../../../src/core/subagent/execution-runner.js';
import { SubagentExecutionContextError } from '../../../src/core/subagent/execution-context-error.js';
import {
  SUBAGENT_EXECUTION_CONTEXT_MESSAGE,
  SUBAGENT_RECOVERY_BLOCKED_MESSAGE,
} from '../../../src/core/subagent/access-binding.js';
import {
  prepareLegacySubagentInput,
  prepareSubagentInput,
} from '../../../src/core/subagent/execution-input.js';
import { createCanonicalToolManifest } from '../../../src/foundation/tools/index.js';
import { runReact } from '../../../src/core/agent-executor/loop.js';
import type { SubagentFinalOutcome } from '../../../src/core/subagent/execution-types.js';

const runReactMock = vi.mocked(runReact);

function makeFs() {
  return makeSubagentRunFs();
}

function makeOpts() {
  return {
    parentActorId: 'test-parent',
    boundAccess: makeTestAgentAccess(),
    permissionChecker: makeTestPermissionChecker(),
    agentId: 'degraded-agent',
    clawDir: '/tmp/test',
    fs: makeFs(),
    llm: {} as any,
    registry: { getAll: vi.fn().mockReturnValue([]), formatForLLM: vi.fn().mockReturnValue([]), get: vi.fn(), has: vi.fn().mockReturnValue(false) } as any,
    prompt: 'do something',
    systemPrompt: 'system',
    resultDir: '/tmp/test/result-degraded',
    syncDir: '/tmp/test/tasks/sync',
  };
}

describe('phase 1858 Step G: degraded 并入 outcome（SA-D6）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('① dialog 持久化失败 →（Phase 1934 Step B 严格屏障）原错传播、degraded 证据随错误对象移交', async () => {
    dialogSaveMock.mockRejectedValue(new Error('dialog save boom'));
    runReactMock.mockImplementation(async (opts: { onStepComplete?: () => Promise<void> }) => {
      await opts.onStepComplete?.();
      return { finalText: 'final text', stopReason: 'end_turn' };
    });

    // Phase 1934 Step B (F-12) 语义修正：runSubagent 装配 recoveryStore，step_save
    // 持久化失败由 best-effort 改为严格失败 —— 原错传播（不包装、不掩护）；
    // 执行事实（step_save + finally final_save 两次失败）以 degraded 随错误移交。
    const err = await runSubagent(makeOpts()).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('dialog save boom');
    expect(err.degraded).toBeDefined();
    const stepSave = err.degraded.find((d: { artifact: string; stage: string }) => d.artifact === 'dialog' && d.stage === 'step_save');
    const finalSave = err.degraded.find((d: { artifact: string; stage: string }) => d.artifact === 'dialog' && d.stage === 'final_save');
    expect(stepSave).toBeDefined();
    expect(finalSave).toBeDefined();
    expect(stepSave.error).toContain('dialog save boom');
  });

  it('② 失败路径：错误对象携带 degraded（原错误保留）', async () => {
    dialogSaveMock.mockRejectedValue(new Error('dialog save boom'));
    runReactMock.mockRejectedValue(new Error('loop boom'));

    const err = await runSubagent(makeOpts()).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('loop boom');
    expect(err.degraded).toBeDefined();
    expect(err.degraded.some((d: { artifact: string }) => d.artifact === 'dialog')).toBe(true);
  });

  it('③ 全成功 → outcome.degraded 缺省（undefined）', async () => {
    dialogSaveMock.mockResolvedValue({ blockIndexPersisted: true, assignedBlockIds: [] });
    runReactMock.mockImplementation(async (opts: { onStepComplete?: () => Promise<void> }) => {
      await opts.onStepComplete?.();
      return { finalText: 'ok', stopReason: 'end_turn' };
    });

    const result = await runSubagent(makeOpts());

    expect(result.text).toBe('ok');
    expect(result.degraded).toBeUndefined();
  });

  it('公开结果投影拒绝 failed/interrupted，即使 rawResult 外形有效也保留原 cause', () => {
    const completed: SubagentFinalOutcome = {
      identity: { runId: 'projection', attemptId: 'attempt-1', resultDir: 'results/projection' },
      kind: 'completed', content: 'completed', rawResult: { text: 'must not escape a failed outcome' },
      recovery: 'none', artifacts: [], degraded: [],
      persistence: {
        executionDir: 'results/projection/execution',
        outcome: { path: 'results/projection/execution/attempts/1/outcome.json', kind: 'durable', persisted: true, durable: true },
        events: [], stops: [],
      },
    };
    for (const kind of ['failed', 'interrupted'] as const) {
      const cause = new Error(`${kind} cause`);
      try {
        projectSubagentResult({ ...completed, kind, content: cause.message, cause });
        expect.unreachable(`${kind} outcome must not project as success`);
      } catch (error) {
        expect(error).toBe(cause);
      }
    }
    expect(() => projectSubagentResult({
      ...completed, kind: 'interrupted', content: 'interrupted without cause', cause: undefined,
    })).toThrow('interrupted without cause');
  });

  it('④ 当前 options 适配为 JSON 输入；不可序列化运行时依赖由固定能力重建', async () => {
    dialogSaveMock.mockResolvedValue({ blockIndexPersisted: true, assignedBlockIds: [] });
    runReactMock.mockResolvedValue({ finalText: 'json input', stopReason: 'end_turn' });
    const fs = makeFs();
    const onIdleTimeout = vi.fn();
    const result = await runSubagent({
      ...makeOpts(),
      fs,
      onIdleTimeout,
      execution: { callerKind: 'task', allowDone: undefined },
    });

    expect(result.text).toBe('json input');
    const document = JSON.parse(await fs.read('result-degraded/execution/input.json'));
    expect(document.input).toMatchObject({
      kind: 'run_subagent_options',
      agentId: 'degraded-agent',
      prompt: 'do something',
      execution: { callerKind: 'task' },
    });
    expect(document.input).not.toHaveProperty('fs');
    expect(document.input).not.toHaveProperty('llm');
    expect(document.input).not.toHaveProperty('registry');
    expect(document.input).not.toHaveProperty('onIdleTimeout');
    expect(document.input).not.toHaveProperty('permissionChecker');
  });

  it('⑥ 公开共享 runner 工厂按每次执行传递独立身份和绝对 deadline', async () => {
    dialogSaveMock.mockResolvedValue({ blockIndexPersisted: true, assignedBlockIds: [] });
    const observedRunIds: string[] = [];
    runReactMock.mockImplementation(async (input: { ctx: { clawId: string } }) => {
      observedRunIds.push(input.ctx.clawId);
      return { finalText: input.ctx.clawId, stopReason: 'end_turn' };
    });
    const opts = makeOpts();
    const runner = createDefaultSubagentExecutionRunner({
      boundAccess: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      clawDir: opts.clawDir,
      syncDir: opts.syncDir,
      fs: opts.fs,
      llm: opts.llm,
      registry: opts.registry,
    });
    const input = prepareSubagentInput({
      inheritedAccess: makeTestAgentAccess(),
      parentActorId: 'test-parent',
      prompt: 'shared runner',
      tools: { manifest: createCanonicalToolManifest([]) },
    });

    const first = await runner.start({
      runId: 'shared-a', resultDir: 'result-shared-a', input, deadlineAtMs: 111_111, // time-fixture: bounded absolute-deadline input
    });
    const second = await runner.start({
      runId: 'shared-b', resultDir: 'result-shared-b', input, deadlineAtMs: 222_222, // time-fixture: bounded absolute-deadline input
    });
    await expect(first.completion).resolves.toMatchObject({
      kind: 'completed', content: 'shared-a', identity: { runId: 'shared-a', resultDir: 'result-shared-a' },
    });
    await expect(second.completion).resolves.toMatchObject({
      kind: 'completed', content: 'shared-b', identity: { runId: 'shared-b', resultDir: 'result-shared-b' },
    });
    expect(observedRunIds).toEqual(['shared-a', 'shared-b']);
    expect(JSON.parse(await opts.fs.read('result-shared-a/execution/attempts/1/claim.json')).deadlineAtMs).toBe(111_111);
    expect(JSON.parse(await opts.fs.read('result-shared-b/execution/attempts/1/claim.json')).deadlineAtMs).toBe(222_222);
  });

  it('⑤ 同身份/输入的便利调用连接同一活跃执行，自动 trace 不构成输入冲突', async () => {
    dialogSaveMock.mockResolvedValue({ blockIndexPersisted: true, assignedBlockIds: [] });
    let startedResolve!: () => void;
    const started = new Promise<void>(resolve => { startedResolve = resolve; });
    let release!: () => void;
    runReactMock.mockImplementation(async () => {
      startedResolve();
      await new Promise<void>(resolve => { release = resolve; });
      return { finalText: 'shared execution', stopReason: 'end_turn' };
    });
    const opts = makeOpts();
    const first = runSubagent(opts);
    const duplicate = runSubagent(opts);
    await started;
    expect(runReactMock).toHaveBeenCalledTimes(1);

    release();
    await expect(Promise.all([first, duplicate])).resolves.toEqual([
      expect.objectContaining({ text: 'shared execution' }),
      expect.objectContaining({ text: 'shared execution' }),
    ]);
  });
});

describe('Phase 2286 Step D execution-context projection', () => {
  function contextOutcome(
    content: string,
    cause?: unknown,
    kind: 'failed' | 'interrupted' = 'failed',
  ): SubagentFinalOutcome {
    const identity = { runId: 'context-run', attemptId: 'attempt-1', resultDir: 'results/context-run' };
    return {
      identity,
      kind,
      content,
      recovery: 'execution_context',
      ...(cause !== undefined ? { cause } : {}),
      evidenceRef: `${identity.resultDir}/execution/attempts/1/outcome.json`,
      artifacts: [{ kind: 'outcome', path: `${identity.resultDir}/execution/attempts/1/outcome.json` }],
      degraded: [{ stage: 'artifact', artifact: 'messages.json', error: 'injected EIO' }],
      persistence: {
        executionDir: `${identity.resultDir}/execution`,
        outcome: {
          path: `${identity.resultDir}/execution/attempts/1/outcome.json`,
          kind: 'durable', persisted: true, durable: true,
        },
        events: [], stops: [],
      },
    };
  }

  it.each([
    ['M02', SUBAGENT_EXECUTION_CONTEXT_MESSAGE],
    ['M03', SUBAGENT_RECOVERY_BLOCKED_MESSAGE],
  ] as const)('%s projects as the named error with the whole owner outcome', (_label, content) => {
    const cause = Object.assign(new Error('admission mismatch'), {
      code: 'scope_mismatch', errno: 22, syscall: 'inspect', path: 'claimed-input',
    });
    const outcome = contextOutcome(content, cause);
    let error: SubagentExecutionContextError | undefined;
    try {
      projectSubagentResult(outcome);
      expect.unreachable('execution-context outcome must not project as success');
    } catch (caught) {
      expect(caught).toBeInstanceOf(SubagentExecutionContextError);
      error = caught as SubagentExecutionContextError;
    }
    expect(error!.message).toBe(content);
    expect(error!.outcome).toBe(outcome);
    expect(error!.cause).toBe(cause);
    expect(error!.outcome.identity).toEqual(outcome.identity);
    expect(error!.outcome.evidenceRef).toBe(outcome.evidenceRef);
    expect(error!.outcome.degraded).toEqual(outcome.degraded);
    expect(error!.outcome.artifacts).toEqual(outcome.artifacts);
    expect(error!.outcome.persistence).toEqual(outcome.persistence);
  });

  it('preserves two distinct errno diagnostics instead of projecting {}', () => {
    for (const code of ['EIO', 'ENOSPC'] as const) {
      const cause = Object.assign(new Error(`${code} failure`), {
        code, errno: code === 'EIO' ? 5 : 28, syscall: 'fsync', path: `record-${code}`,
      });
      const outcome = contextOutcome(SUBAGENT_EXECUTION_CONTEXT_MESSAGE, cause);
      const error = (() => {
        try {
          projectSubagentResult(outcome);
        } catch (caught) {
          return caught as SubagentExecutionContextError;
        }
        throw new Error('expected execution-context rejection');
      })();
      expect(error.cause).toBe(cause);
      expect((error.cause as NodeJS.ErrnoException).code).toBe(code);
      expect(JSON.stringify(error.outcome)).toContain(`record-${code}`);
    }
  });

  it('keeps a real runner input-admission rejection as the M02 owner content', async () => {
    const boundAccess = makeTestAgentAccess({ scope: 'c'.repeat(64) });
    const runner = createDefaultSubagentExecutionRunner({
      clawDir: '/tmp/phase2286-d',
      syncDir: '/tmp/phase2286-d/tasks/sync',
      fs: makeFs(),
      llm: {} as never,
      registry: { getAll: vi.fn().mockReturnValue([]) } as never,
      boundAccess,
      permissionChecker: makeTestPermissionChecker(),
    });
    const input = prepareSubagentInput({
      inheritedAccess: makeTestAgentAccess(),
      parentActorId: 'phase2286-parent',
      prompt: 'admission rejection',
      tools: { manifest: createCanonicalToolManifest([]) },
    });
    const ref = await runner.start({ runId: 'phase2286-m02', resultDir: 'result-m02', input });
    const outcome = await ref.completion;
    expect(outcome).toMatchObject({ kind: 'failed', recovery: 'execution_context', content: SUBAGENT_EXECUTION_CONTEXT_MESSAGE });
    expect(() => projectSubagentResult(outcome)).toThrow(SubagentExecutionContextError);
  });

  it('keeps a real runner legacy-input rejection as the M03 owner content', async () => {
    const runner = createDefaultSubagentExecutionRunner({
      clawDir: '/tmp/phase2286-d',
      syncDir: '/tmp/phase2286-d/tasks/sync',
      fs: makeFs(),
      llm: {} as never,
      registry: { getAll: vi.fn().mockReturnValue([]) } as never,
      boundAccess: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
    });
    const input = prepareLegacySubagentInput({
      prompt: 'legacy input without binding',
      tools: { manifest: createCanonicalToolManifest([]) },
      budget: { timeoutMs: 1_000 }, // time-fixture: legacy prepared-input round-trip payload
    });
    const ref = await runner.start({ runId: 'phase2286-m03', resultDir: 'result-m03', input });
    const outcome = await ref.completion;
    expect(outcome).toMatchObject({ kind: 'failed', recovery: 'execution_context', content: SUBAGENT_RECOVERY_BLOCKED_MESSAGE });
    expect(() => projectSubagentResult(outcome)).toThrow(SubagentExecutionContextError);
  });

  it('does not wrap abort, timeout, ordinary errors or non-Error causes from other classifications', () => {
    const completed = contextOutcome('unused', undefined);
    const ordinary = new Error('ordinary failure');
    expect(() => projectSubagentResult({
      ...completed, kind: 'failed', recovery: 'none', content: ordinary.message, cause: ordinary,
    })).toThrow(ordinary);
    const timeout = new Error('timed out');
    timeout.name = 'ToolTimeoutError';
    expect(() => projectSubagentResult({
      ...completed, kind: 'interrupted', recovery: 'none', content: 'timed out', cause: timeout,
    })).toThrow(timeout);
    expect(() => projectSubagentResult({
      ...completed, kind: 'failed', recovery: 'none', content: 'string cause', cause: 'boom',
    })).toThrow('boom');
  });
});


/**
 * Phase 2289 Step B08: a captured result never reclassifies a non-completed
 * attempt, and a custom driver's content is projected verbatim.
 */
describe('Phase 2289 Step B: capture does not change degraded classifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeDoneCapableOpts() {
    const opts = makeOpts();
    (opts.registry as any).has = vi.fn((name: string) => name === 'done');
    return opts;
  }

  it('B08: done capture followed by failure/interruption keeps kind, cause and message', async () => {
    for (const [agentId, error, expectedKind] of [
      ['b08-failed', new Error('loop boom'), 'failed'],
      ['b08-interrupted', Object.assign(new Error('interrupted by owner'), { name: 'AbortError' }), 'interrupted'],
    ] as const) {
      runReactMock.mockImplementation(async (input: any) => {
        const done = input.registry.get('done');
        await done.execute({ result: 'must not become completed' }, { requestStop: vi.fn() });
        throw error;
      });
      const opts = makeDoneCapableOpts();
      opts.agentId = agentId;
      opts.resultDir = `/tmp/test/result-${agentId}`;
      const ref = await startSubagent(opts);
      const outcome = await ref.completion;

      expect(outcome.kind).toBe(expectedKind);
      expect(outcome.content).toBe(error.message);
      expect(outcome.cause).toBe(error);
      expect(outcome.rawResult).toBeUndefined();
    }
  });

  it('B08: a custom driver body is preserved as-is', async () => {
    const fs = makeFs();
    const runner = createSubagentExecutionRunner({
      fs,
      boundAccess: makeTestAgentAccess(),
      driver: {
        inspectInput: () => ({ kind: 'allowed', fact: {} }),
        createAttempt: () => ({
          completion: Promise.resolve({
            content: 'custom driver content',
            rawResult: { text: 'custom raw text' },
          }),
          close: () => {},
        }),
      },
    });
    const ref = await runner.start({
      runId: 'b08-custom', resultDir: 'result-b08-custom', input: makeTestPreparedSubagentInput(),
    });
    const outcome = await ref.completion;
    expect(outcome).toMatchObject({
      kind: 'completed',
      content: 'custom driver content',
      rawResult: { text: 'custom raw text' },
    });
  });
});
