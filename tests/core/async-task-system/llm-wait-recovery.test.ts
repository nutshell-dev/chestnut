/**
 * Phase 1933 Step E：ATS 持久等待与恢复（llm-wait.json 事实面）。
 *
 * 覆盖：
 * 1. 等待持久化（executor waiting outcome → 事实落盘、任务留 running、不投递不终态）；
 * 2/3. 重启恢复（gate 未就绪/缺席 → 保持 waiting；就绪 → 清事实回 pending）；
 * 4. deadline 过期 → failed（不误转成功）；
 * 5. waiting 任务取消（fallback 通知 + move failed，不返回 not_found、不误转 done）；
 * 6. executor 分类（LLMAllProvidersFailedError → waiting；abort/context_exceeded → 失败路径）；
 * 7. 损坏事实（audit 留证 + 删除 + fall through 既有分支，不猜）；
 * 8. 旧记录兼容（无等待事实的 running 任务恢复行为不变）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { recoverTasks, type RecoverTasksDeps } from '../../../src/core/async-task-system/task-recovery.js';
import { executeSubAgentTask } from '../../../src/core/async-task-system/subagent-executor.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import { LLM_WAIT_FILE, loadLLMWait, type LLMWaitFact } from '../../../src/core/async-task-system/llm-wait-state.js';
import type { SubAgentTask } from '../../../src/core/async-task-system/types.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { createSubagentExecutionRunner } from '../../../src/core/subagent/index.js';
import { consumeTaskExecution } from '../../../src/core/async-task-system/execution-consumer.js';
import { makePreparedInputStore } from '../../helpers/task-system.js';
import { createLLMOrchestrator } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import {
  LLMAllProvidersFailedError,
  type SharedRecoveryDecision,
} from '../../../src/foundation/llm-orchestrator/index.js';
import { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
const { LLMContextExceededError } = llmProviderCall;
import { llmProviderAbort } from '../../../src/foundation/llm-provider/index.js';
const { makeExternalAbortError } = llmProviderAbort;
import { makeTaskSystemDeps } from '../../helpers/task-system.js';
import { testProcessCapability } from '../../helpers/test-process-capability.js';
import { SUBAGENT_SHORT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';
import { testProviderConnection, testProviderFactory } from '../../helpers/llm-provider.js';
import { DEFAULT_LLM_IDLE_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';

const FULL_ID = '550e8400-e29b-41d4-a716-446655440000';

function makeMockAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
  const events: Array<[string, ...(string | number)[]]> = [];
  const audit: AuditLog = {
    write: (type: string, ...cols: (string | number)[]) => {
      events.push([type, ...cols]);
    },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
  return { audit, events };
}

function makeValidTask(overrides: Partial<SubAgentTask> = {}): SubAgentTask {
  return {
    kind: 'subagent',
    mode: 'standard',
    id: FULL_ID as SubAgentTask['id'],
    shortId: '550e8400' as SubAgentTask['shortId'],
    intent: 'test',
    timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
    maxSteps: 1,
    parentClawId: 'parent',
    createdAt: new Date().toISOString(),
    executionInput: { schema_version: 1, input: { kind: 'llm-wait-test-input' } },
    ...overrides,
  };
}

function makeFact(overrides: Partial<LLMWaitFact> = {}): LLMWaitFact {
  const now = Date.now();
  return {
    orchestratorInstance: 'claw-process',
    nextProbeAt: now,
    recordedAt: now,
    expiresAt: now + 3_600_000,
    reason: 'All LLM providers failed',
    ...overrides,
  };
}

/** Map 手实现 FileSystem 子集（惯例 mirror task-recovery-invariants.test.ts）。 */
function makeMapFs(seed: Record<string, string> = {}): { fs: FileSystem; fileMap: Map<string, string> } {
  const fileMap = new Map<string, string>(Object.entries(seed));
  const fs = {
    list: vi.fn().mockImplementation((dir: string) => {
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
      const entries: Array<{ name: string; path: string }> = [];
      for (const p of fileMap.keys()) {
        if (p.startsWith(prefix)) {
          const rest = p.slice(prefix.length);
          if (!rest.includes('/')) entries.push({ name: rest, path: p });
        }
      }
      return Promise.resolve(entries);
    }),
    read: vi.fn().mockImplementation((p: string) => {
      const content = fileMap.get(p);
      if (content === undefined) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      return Promise.resolve(content);
    }),
    move: vi.fn().mockImplementation((from: string, to: string) => {
      const content = fileMap.get(from);
      if (content === undefined) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      fileMap.delete(from);
      fileMap.set(to, content);
      return Promise.resolve(undefined);
    }),
    delete: vi.fn().mockImplementation((p: string) => {
      if (!fileMap.has(p)) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      fileMap.delete(p);
      return Promise.resolve(undefined);
    }),
    writeAtomic: vi.fn().mockImplementation((p: string, content: string) => {
      fileMap.set(p, content);
      return Promise.resolve({ kind: 'durable' as const });
    }),
    exists: vi.fn().mockImplementation((p: string) => Promise.resolve(fileMap.has(p))),
    ensureDir: vi.fn().mockResolvedValue(undefined),
    ensureDirSync: vi.fn(),
    appendSync: vi.fn(),
    writeAtomicSync: vi.fn((p: string, content: string) => {
      fileMap.set(p, content);
      return { kind: 'durable' as const };
    }),
    linkExclusiveSync: vi.fn((from: string, to: string) => {
      const content = fileMap.get(from);
      if (content === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      if (fileMap.has(to)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      fileMap.set(to, content);
    }),
    syncSync: vi.fn(),
    resolve: vi.fn((p: string) => p),
  } as unknown as FileSystem;
  return { fs, fileMap };
}

function runningTaskSeed(task: SubAgentTask, extraFiles: Record<string, string> = {}): Record<string, string> {
  return {
    // This fixture models a store that was already initialized by a previous
    // daemon run, so the durable v3 root marker is present on disk.
    'tasks/queues/protocol.json': JSON.stringify({ version: 3 }),
    [`tasks/queues/running/${task.id}.json`]: JSON.stringify(task),
    ...extraFiles,
  };
}

function waitFileSeed(task: SubAgentTask, fact: LLMWaitFact): Record<string, string> {
  const { orchestratorInstance, ...rest } = fact;
  return {
    [`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`]: JSON.stringify({
      schema_version: 1,
      orchestrator_instance: orchestratorInstance,
      ...rest,
    }),
  };
}

function makeRecoverDeps(fs: FileSystem, auditWriter: AuditLog, gate?: { canResume(orchestratorInstance: string): boolean }): RecoverTasksDeps {
  return {
    fs,
    auditWriter,
    sendResult: vi.fn().mockRejectedValue(new Error('send fail')),
    sendFallbackResult: vi.fn().mockRejectedValue(new Error('fallback fail')),
    sendToolResult: vi.fn().mockResolvedValue(undefined),
    ...(gate ? { waitGate: gate } : {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── 1. 等待持久化（executeSubAgentTask 直测） ───────────────────────────────
describe('Step E-1: executor waiting outcome → 事实落盘、任务留 running', () => {
  it('persistLLMWait 落盘字段完整；不投递、不终态、不写 post-process input', async () => {
    const { fs, fileMap } = makeMapFs();
    const { audit, events } = makeMockAudit();
    const fact = makeFact();
    const task = makeValidTask({ timeoutMs: fact.expiresAt - fact.recordedAt });
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);
    const deliver = vi.fn();
    const execution = createSubagentExecutionRunner({
      fs,
      process: testProcessCapability(),
      driver: {
        inspectInput: () => ({ kind: 'allowed', fact: { code: 'allowed' } }),
        createAttempt: () => ({
          completion: Promise.reject(new LLMAllProvidersFailedError([
            { provider: 'p1', error: new Error(fact.reason) },
          ])),
          close: () => {},
        }),
        recoveryFor: error => error instanceof LLMAllProvidersFailedError ? 'shared_dependency' : 'none',
      },
    });

    await executeSubAgentTask(task, new AbortController().signal, {
      fs,
      fsFactory: () => fs,
      auditWriter: audit,
      clawDir: '/tmp/claw',
      postProcessors: new Map(),
      moveTaskToDone,
      moveTaskToFailed,
      execution,
      inputStore: makePreparedInputStore(),
      sharedRecovery: { getSharedRecoveryDecision: () => ({ kind: 'at', nextProbeAt: fact.nextProbeAt }) },
      deliverySink: { deliver },
    });

    const waitPath = `tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`;
    expect(fileMap.has(waitPath)).toBe(true);
    const persisted = JSON.parse(fileMap.get(waitPath)!) as Record<string, unknown>;
    expect(persisted).toMatchObject({
      schema_version: 1,
      orchestrator_instance: fact.orchestratorInstance,
    });
    expect(persisted.reason).toContain(fact.reason);
    expect(typeof persisted.recordedAt).toBe('number');
    expect(persisted.expiresAt - persisted.recordedAt).toBe(task.timeoutMs);
    expect(persisted.nextProbeAt).toBeGreaterThanOrEqual(persisted.recordedAt);
    expect(persisted.scope).toBeUndefined();
    // 留 running：不终态、不投递、不写 post-process input
    expect(moveTaskToDone).not.toHaveBeenCalled();
    expect(moveTaskToFailed).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(fileMap.has(`tasks/queues/results/${task.id}/post-process-input.json`)).toBe(false);
    const persistedEvents = events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_PERSISTED);
    expect(persistedEvents.length).toBe(1);
    expect(persistedEvents[0]).toContain(`orchestrator_instance=${fact.orchestratorInstance}`);
  });
});

// ─── 2. 重启恢复-未就绪 ─────────────────────────────────────────────────────
describe('Step E-2: 恢复 gate 未就绪/缺席 → 保持 waiting', () => {
  it('gate 缺席：任务留 running、事实保留、无 move', async () => {
    const task = makeValidTask();
    const fact = makeFact();
    const { fs, fileMap } = makeMapFs(runningTaskSeed(task, waitFileSeed(task, fact)));
    const { audit, events } = makeMockAudit();

    await recoverTasks(makeRecoverDeps(fs, audit));

    expect(fs.move).not.toHaveBeenCalled();
    expect(fileMap.has(`tasks/queues/running/${task.id}.json`)).toBe(true);
    expect(fileMap.has(`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`)).toBe(true);
    const continued = events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_CONTINUED);
    expect(continued.length).toBe(1);
    expect(continued[0].some(c => c === 'reason=gate_absent')).toBe(true);
  });

  it('gate canResume=false：任务留 running、事实保留、无 move', async () => {
    const task = makeValidTask();
    const fact = makeFact();
    const { fs, fileMap } = makeMapFs(runningTaskSeed(task, waitFileSeed(task, fact)));
    const { audit, events } = makeMockAudit();

    await recoverTasks(makeRecoverDeps(fs, audit, { canResume: () => false }));

    expect(fs.move).not.toHaveBeenCalled();
    expect(fileMap.has(`tasks/queues/running/${task.id}.json`)).toBe(true);
    expect(fileMap.has(`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`)).toBe(true);
    const continued = events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_CONTINUED);
    expect(continued.length).toBe(1);
    expect(continued[0].some(c => c === 'reason=gate_not_ready')).toBe(true);
  });

  it('重启后新 orchestrator 空 sharedFailures 判 ready，持久未来 nextProbeAt 仍保持 waiting', async () => {
    const task = makeValidTask();
    const fact = makeFact({ nextProbeAt: Date.now() + DEFAULT_LLM_IDLE_TIMEOUT_MS });
    const { fs, fileMap } = makeMapFs(runningTaskSeed(task, waitFileSeed(task, fact)));
    const { audit, events } = makeMockAudit();
    const owner = createLLMOrchestrator({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({
        name: 'primary',
        apiKey: 'key-primary',
        model: 'model-primary',
        temperature: 0,
        timeoutMs: 1_000, // time-fixture: configuration/payload round-trip input, not an independent wait budget
        apiFormat: 'anthropic',
      }),
      fallbacks: [],
      maxAttempts: 1,
      retryDelayMs: 0,
      providerFactory: testProviderFactory,
    });
    expect(owner.getSharedRecoveryDecision().kind).toBe('ready');

    await recoverTasks(makeRecoverDeps(fs, audit, {
      canResume: () => owner.getSharedRecoveryDecision().kind === 'ready',
    }));

    expect(fs.move).not.toHaveBeenCalled();
    expect(fileMap.has(`tasks/queues/running/${task.id}.json`)).toBe(true);
    expect(fileMap.has(`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`)).toBe(true);
    expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_RESUMED)).toBe(false);
    const continued = events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_CONTINUED);
    expect(continued.length).toBe(1);
    expect(continued[0].some(c => c === 'reason=next_probe_at_not_reached')).toBe(true);
    await owner.close();
  });
});

// ─── 3. 重启恢复-就绪 ───────────────────────────────────────────────────────
describe('Step E-3: 恢复 gate 就绪 → 清事实、回 pending 重调度', () => {
  it('gate 就绪 → 清事实、回 pending 重调度', async () => {
    const task = makeValidTask();
    const fact = makeFact();
    const { fs, fileMap } = makeMapFs(runningTaskSeed(task, waitFileSeed(task, fact)));
    const { audit, events } = makeMockAudit();
    const deps = makeRecoverDeps(fs, audit, { canResume: () => true });

    await recoverTasks(deps);

    expect(fileMap.has(`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`)).toBe(false);
    expect(fileMap.has(`tasks/queues/running/${task.id}.json`)).toBe(false);
    expect(fileMap.has(`tasks/queues/pending/${task.id}.json`)).toBe(true);
    expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_RESUMED)).toBe(true);
    // 唤醒走重调度，不经投递路径
    expect(deps.sendResult).not.toHaveBeenCalled();
    expect(deps.sendFallbackResult).not.toHaveBeenCalled();
  });
});

// ─── 4. deadline 过期 → failed ──────────────────────────────────────────────
// Phase 1934 Step D：expired 走既有失败协议（投递 + notified marker 幂等 +
// terminalState intent + move failed + 清事实），不再仅 move failed。
describe('Step E-4: 等待 deadline 过期 → failed（不误转成功）', () => {
  it('expiresAt 已过：投递失败通知、任务到 failed、事实清除、terminal intent 落盘', async () => {
    const task = makeValidTask();
    // recordedAt/nextProbeAt 须 ≤ expiresAt（严格校验），全部取过去时刻
    const now = Date.now();
    const fact = makeFact({ recordedAt: now - 10_000, nextProbeAt: now - 5_000, expiresAt: now - 1_000 });
    const { fs, fileMap } = makeMapFs(runningTaskSeed(task, waitFileSeed(task, fact)));
    const { audit, events } = makeMockAudit();
    const deps = makeRecoverDeps(fs, audit, { canResume: () => true });
    // Step D：expired 必须投递（mock 成功）；失败则留 running 待重试（见 parity 测试）
    const sendFallbackResult = vi.fn().mockResolvedValue(undefined);
    deps.sendFallbackResult = sendFallbackResult;

    await recoverTasks(deps);

    expect(fileMap.has(`tasks/queues/failed/${task.id}.json`)).toBe(true);
    expect(fileMap.has(`tasks/queues/running/${task.id}.json`)).toBe(false);
    expect(fileMap.has(`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`)).toBe(false);
    expect(fileMap.has(`tasks/queues/done/${task.id}.json`)).toBe(false);
    // 失败协议：fallback 投递一次（isError）+ notified marker + terminalState intent
    expect(deps.sendResult).not.toHaveBeenCalled();
    expect(sendFallbackResult).toHaveBeenCalledTimes(1);
    expect((sendFallbackResult.mock.calls[0][3] as { isError: boolean }).isError).toBe(true);
    expect(fileMap.has(`tasks/queues/results/${task.id}/result.txt.notified`)).toBe(true);
    const failedTask = JSON.parse(fileMap.get(`tasks/queues/failed/${task.id}.json`)!) as Record<string, unknown>;
    expect(failedTask.terminalState).toBe('failed');
    expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_EXPIRED)).toBe(true);
    expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_RESUMED)).toBe(false);
  });
});

// ─── 5. waiting 任务取消 ────────────────────────────────────────────────────
describe('Step E-5: waiting 任务 cancelDetailed → 通知 + failed，不 not_found', () => {
  it('无内存句柄 + 磁盘等待事实 → cancelled(from=running_waiting)', async () => {
    const task = makeValidTask();
    const fact = makeFact();
    const { fs, fileMap } = makeMapFs(runningTaskSeed(task, waitFileSeed(task, fact)));
    const { audit } = makeMockAudit();
    const sendFallbackResult = vi.fn().mockResolvedValue(undefined);

    const system = new AsyncTaskSystem('/tmp/claw', fs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
      sendFallbackResult,
    });
    // 不调 initialize：本用例直接构造重启后 running 残留形态（无内存句柄）。
    const outcome = await system.cancelDetailed(task.id);
    expect(outcome.kind).toBe('cancelled');
    if (outcome.kind === 'cancelled') {
      expect(outcome.from).toBe('running_waiting');
    }
    // R1: cancellation persists the v2 result; the legacy fallback sender is
    // no longer the terminal gate or the delivery path.
    expect(sendFallbackResult).not.toHaveBeenCalled();
    const envelope = JSON.parse(fileMap.get(`tasks/queues/results/${task.id}/result-envelope.json`)!);
    expect(envelope).toMatchObject({ terminal: 'failed', disposition: 'cancelled' });
    // 任务到 failed、不误转 done
    expect(fileMap.has(`tasks/queues/failed/${task.id}.json`)).toBe(true);
    expect(fileMap.has(`tasks/queues/running/${task.id}.json`)).toBe(false);
    expect(fileMap.has(`tasks/queues/done/${task.id}.json`)).toBe(false);
    // 事实文件保留作证据
    expect(fileMap.has(`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`)).toBe(true);
    await system.shutdown(1).catch(() => { /* silent: teardown */ });
  });

  it('无内存句柄 + 无等待事实 → 停止未确认，保留取消意图', async () => {
    const task = makeValidTask();
    const { fs } = makeMapFs(runningTaskSeed(task));
    const { audit } = makeMockAudit();

    const system = new AsyncTaskSystem('/tmp/claw', fs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await system.cancelDetailed(task.id);
    expect(outcome).toMatchObject({ kind: 'completion_pending', reason: 'execution_stop_unconfirmed' });
    await system.shutdown(1).catch(() => { /* silent: teardown */ });
  });
});

// ─── 6. SubAgent outcome + ATS waiting 分类 ────────────────────────────────
// Phase 1934 Step C：nextProbeAt 语义从「snapshot max(probeAllowedAtMs)/cooldown」
// 改为「消费 owner getSharedRecoveryDecision() 结论」——本组断言随之迁移（不断言
// 被移除的 Assembly 侧计算）。
describe('Step E-6: owner outcome 分类——共享故障携带 waiting，abort/context_exceeded 不携带', () => {
  function makeExecutorRun(error: unknown, decision: SharedRecoveryDecision) {
    const { fs } = makeMapFs();
    const execution = createSubagentExecutionRunner({
      fs,
      process: testProcessCapability(),
      driver: {
        inspectInput: () => ({ kind: 'allowed', fact: { code: 'allowed' } }),
        createAttempt: () => ({ completion: Promise.reject(error), close: () => {} }),
        recoveryFor: cause => cause instanceof LLMAllProvidersFailedError ? 'shared_dependency' : 'none',
      },
    });
    return consumeTaskExecution(makeValidTask(), new AbortController().signal, {
      fs,
      execution,
      inputStore: makePreparedInputStore(),
      sharedRecovery: { getSharedRecoveryDecision: () => decision },
    });
  }

  const allFailed = () => new LLMAllProvidersFailedError([
    { provider: 'p1', error: new Error('boom') },
  ]);

  it('LLMAllProvidersFailedError + owner 判 at → waiting.nextProbeAt = owner 下界', async () => {
    const now = Date.now();
    const outcome = await makeExecutorRun(allFailed(), { kind: 'at', nextProbeAt: now + 90_000 });
    expect(outcome.sourceIsError).toBe(true);
    expect(outcome.waiting).toBeDefined();
    expect(outcome.waiting!.orchestratorInstance).toBe('claw-process');
    expect(outcome.waiting!.nextProbeAt).toBe(now + 90_000);
    expect(outcome.waiting!.expiresAt - outcome.waiting!.recordedAt).toBe(SUBAGENT_SHORT_TIMEOUT_MS);
  });

  it('LLMAllProvidersFailedError + owner 判 at（下界已过）→ nextProbeAt 钳制不早于 recordedAt', async () => {
    const now = Date.now();
    const outcome = await makeExecutorRun(allFailed(), { kind: 'at', nextProbeAt: now - 1_000 });
    expect(outcome.waiting).toBeDefined();
    expect(outcome.waiting!.nextProbeAt).toBe(outcome.waiting!.recordedAt);
  });

  it('LLMAllProvidersFailedError + owner 判 on_change → waiting（不定时轮询，nextProbeAt = recordedAt）', async () => {
    const outcome = await makeExecutorRun(allFailed(), { kind: 'on_change' });
    expect(outcome.sourceIsError).toBe(true);
    expect(outcome.waiting).toBeDefined();
    expect(outcome.waiting!.nextProbeAt).toBe(outcome.waiting!.recordedAt);
  });

  it('LLMAllProvidersFailedError + owner 判 ready → 不携带 waiting（共享面无可等待故障）', async () => {
    const outcome = await makeExecutorRun(allFailed(), { kind: 'ready' });
    expect(outcome.sourceIsError).toBe(true);
    expect(outcome.waiting).toBeUndefined();
  });

  it('abort（ExternalAbortError）→ 不携带 waiting（走失败路径）', async () => {
    const outcome = await makeExecutorRun(makeExternalAbortError({ type: 'user' }), { kind: 'at', nextProbeAt: Date.now() });
    expect(outcome.sourceIsError).toBe(true);
    expect(outcome.waiting).toBeUndefined();
  });

  it('context_exceeded → 不携带 waiting（非共享故障）', async () => {
    const outcome = await makeExecutorRun(new LLMContextExceededError('p1', 400, 'prompt too long'), { kind: 'at', nextProbeAt: Date.now() });
    expect(outcome.sourceIsError).toBe(true);
    expect(outcome.waiting).toBeUndefined();
  });
});

// ─── 7. Phase 2030：orchestratorInstance 与 legacy scope 兼容 ───────────────
describe('orchestratorInstance 持久标识与 legacy scope 只读兼容', () => {
  function seedRawWait(identity: Record<string, unknown>) {
    const task = makeValidTask();
    const fact = makeFact();
    const raw = JSON.stringify({
      schema_version: 1,
      ...identity,
      nextProbeAt: fact.nextProbeAt,
      recordedAt: fact.recordedAt,
      expiresAt: fact.expiresAt,
      reason: fact.reason,
    });
    const resultDir = `tasks/queues/results/${task.id}`;
    const waitPath = `${resultDir}/${LLM_WAIT_FILE}`;
    const { fs, fileMap } = makeMapFs({ [waitPath]: raw });
    return { fs, fileMap, resultDir, waitPath, raw, fact };
  }

  it('仅旧 scope：映射为 orchestratorInstance，读取不改写原文件', async () => {
    const { fs, fileMap, resultDir, waitPath, raw, fact } = seedRawWait({ scope: 'claw-process' });

    const loaded = await loadLLMWait(fs, resultDir);

    expect(loaded).toEqual({ kind: 'ok', fact });
    expect(fileMap.get(waitPath)).toBe(raw);
    expect(fs.writeAtomic).not.toHaveBeenCalled();
  });

  it('新旧字段同值：接受并统一为 orchestratorInstance', async () => {
    const { fs, resultDir, fact } = seedRawWait({
      orchestrator_instance: 'claw-process',
      scope: 'claw-process',
    });

    const loaded = await loadLLMWait(fs, resultDir);

    expect(loaded).toEqual({ kind: 'ok', fact });
  });

  it('新旧字段冲突：fail-closed，原文件保留且不选择权威', async () => {
    const { fs, fileMap, resultDir, waitPath, raw } = seedRawWait({
      orchestrator_instance: 'instance-a',
      scope: 'instance-b',
    });

    const loaded = await loadLLMWait(fs, resultDir);

    expect(loaded).toEqual({ kind: 'corrupt', detail: 'orchestrator_instance_conflict' });
    expect(fileMap.get(waitPath)).toBe(raw);
    expect(fs.writeAtomic).not.toHaveBeenCalled();
  });

  it.each([
    ['新旧字段均缺失', {}, 'orchestrator_instance_empty'],
    ['新字段为空', { orchestrator_instance: '' }, 'orchestrator_instance_empty'],
    ['旧字段为空', { scope: '' }, 'scope_empty'],
  ])('%s：按字段错误 fail-closed', async (_label, identity, detail) => {
    const { fs, resultDir } = seedRawWait(identity);

    const loaded = await loadLLMWait(fs, resultDir);

    expect(loaded).toEqual({ kind: 'corrupt', detail });
  });
});

// ─── 8. 损坏事实 ────────────────────────────────────────────────────────────
describe('Step E-7: 损坏等待事实 → audit 留证 + 原文保留 + fall through（不猜）', () => {
  it.each([
    ['坏 JSON', '{not valid json'],
    ['缺字段', JSON.stringify({ schema_version: 1, orchestrator_instance: 'claw-process' })],
    ['时间戳倒挂', JSON.stringify({ schema_version: 1, orchestrator_instance: 's', nextProbeAt: 50, recordedAt: 100, expiresAt: 200, reason: 'r' })],
    // Phase 1934 Step D：意图字段严格 schema——非法意图 → 整份记录 corrupt
    ['意图非法', JSON.stringify({ schema_version: 1, orchestrator_instance: 's', nextProbeAt: 100, recordedAt: 100, expiresAt: 200, reason: 'r', resumeIntent: { target: 'done', decidedAt: 100 } })],
  ])('%s → RECOVERY_FAILED(llm_wait_corrupt) + 原文保留 + 走既有恢复分支', async (_label, content) => {
    const task = makeValidTask();
    const { fs, fileMap } = makeMapFs(runningTaskSeed(task, {
      [`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`]: content,
    }));
    const { audit, events } = makeMockAudit();

    await recoverTasks(makeRecoverDeps(fs, audit, { canResume: () => false }));

    const corruptEvents = events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED && e.some(c => typeof c === 'string' && c.includes('context=llm_wait_corrupt')),
    );
    expect(corruptEvents.length).toBe(1);
    // Phase 1934 Step D：损坏不删除（原文保留作证据；不清未知记录）——防死循环由
    // fall through 后任务离开 running 保证（恢复不再触碰该事实）
    expect(fileMap.get(`tasks/queues/results/${task.id}/${LLM_WAIT_FILE}`)).toBe(content);
    // fall through 既有分支：无 terminalState/结果 → 回 pending 重执行
    expect(fileMap.has(`tasks/queues/pending/${task.id}.json`)).toBe(true);
  });
});

// ─── 8. 旧记录兼容（回归） ──────────────────────────────────────────────────
describe('Step E-8: running 无等待事实的旧记录 → 恢复行为与现状一致', () => {
  it('无 llm-wait.json → 回 pending，无 LLM 等待 audit', async () => {
    const task = makeValidTask();
    const { fs, fileMap } = makeMapFs(runningTaskSeed(task));
    const { audit, events } = makeMockAudit();

    await recoverTasks(makeRecoverDeps(fs, audit, { canResume: () => false }));

    expect(fileMap.has(`tasks/queues/pending/${task.id}.json`)).toBe(true);
    expect(fileMap.has(`tasks/queues/running/${task.id}.json`)).toBe(false);
    const waitEvents = events.filter(e =>
      e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_PERSISTED
      || e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_RESUMED
      || e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_CONTINUED
      || e[0] === TASK_AUDIT_EVENTS.TASK_LLM_WAIT_EXPIRED);
    expect(waitEvents.length).toBe(0);
  });
});
