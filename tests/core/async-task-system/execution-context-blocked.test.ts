import { describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { rmSync } from 'node:fs';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { createTempDir } from '../../utils/temp.js';
import {
  makeTestAgentAccess,
  makeTestPreparedSubagentInput,
} from '../../helpers/agent-access.js';
import { testProcessCapability } from '../../helpers/test-process-capability.js';
import {
  createSubagentExecutionRunner,
  inspectSubagentInputAccess,
  prepareLegacySubagentInput,
  createSubAgentRecoveryStore,
  type SubagentExecutionDriver,
  type SubagentExecutionRunner,
} from '../../../src/core/subagent/index.js';
import { createCanonicalToolManifestFromDefinitions } from '../../../src/foundation/tools/index.js';
import type { CompleteLLMResponse } from '../../../src/core/step-executor/index.js';
import {
  makeFullTaskId,
  makeShortTaskId,
  type SubAgentTask,
  type TaskExecutionIdentity,
  type TaskExecutionPort,
  type TaskExecutionRef,
  type TaskSourceOutcome,
} from '../../../src/core/async-task-system/types.js';
import { executeSubAgentTask } from '../../../src/core/async-task-system/subagent-executor.js';
import { consumeTaskExecution, EXECUTION_LINK_FILE } from '../../../src/core/async-task-system/execution-consumer.js';
import {
  createExecutionInputStore,
  type OwnedExecutionInputStore,
} from '../../../src/core/async-task-system/execution-input-store.js';
import { recoverTasks } from '../../../src/core/async-task-system/task-recovery.js';
import {
  EXECUTION_RESUME_INTENT_FILE,
  loadExecutionResumeIntent,
  persistExecutionResumeIntent,
} from '../../../src/core/async-task-system/execution-resume-intent.js';
import { ExecutionRecordDurabilityError } from '../../../src/core/async-task-system/execution-durability.js';
import { LLM_WAIT_FILE } from '../../../src/core/async-task-system/llm-wait-state.js';
import { SUBAGENT_DEFAULT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';

/**
 * RL03 真实 SubAgent runner 重建 + 两次消费链路的运行超时预算，不是持久化 fixture 数据。
 * 来源：Phase 2286 Q2 实测两用例耗时 1.21s、全文件 52 用例 8.26s（logs
 * q2-rl03-real-rebuild-3.log / 15-q2-full-with-ps.log）；30s 保留原值，约为整文件
 * 实耗的 4 倍，覆盖冷启动、真实 runner/store 重建和慢机抖动。
 */
const REAL_RUNNER_REBUILD_TIMEOUT_MS = 30_000;

function audit(): AuditLog {
  return { write: vi.fn(), preview: String, message: String, summary: String };
}

function makeTask(input: unknown, id = '550e8400-e29b-41d4-a716-446655440000'): SubAgentTask {
  return {
    kind: 'subagent',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    intent: 'preserve accepted work',
    timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
    parentClawId: 'parent',
    createdAt: '2026-01-01T00:00:00.000Z',
    executionInput: { schema_version: 1, input },
  };
}

interface Harness {
  readonly fs: FileSystem;
  readonly task: SubAgentTask;
  readonly resultDir: string;
  readonly runningPath: string;
  readonly pendingPath: string;
  readonly executions: number;
  readonly runner: (access?: ReturnType<typeof makeTestAgentAccess>) => SubagentExecutionRunner;
  readonly newRunner: (access?: ReturnType<typeof makeTestAgentAccess>) => SubagentExecutionRunner;
}

async function buildHarness(root: string, input: unknown): Promise<Harness> {

  const fs = createNoFsyncFileSystem(root);

  const task = makeTask(input);

  const resultDir = `tasks/queues/results/${task.id}`;

  const runningPath = `tasks/queues/running/${task.id}.json`;

  const pendingPath = `tasks/queues/pending/${task.id}.json`;

  await Promise.all([
      fs.ensureDir('tasks/queues/running'), fs.ensureDir('tasks/queues/pending'),
      fs.ensureDir('tasks/queues/done'), fs.ensureDir('tasks/queues/failed'), fs.ensureDir(resultDir),
    ]);

  await fs.writeAtomic(runningPath, JSON.stringify(task));

  await checkpoint(fs, resultDir);

  let executions = 0;

  let attempts = 0;

  const newAttemptId = () => `attempt-${++attempts}`;

  const runner = (boundAccess = makeTestAgentAccess()): SubagentExecutionRunner => {
      const driver: SubagentExecutionDriver = {
        inspectInput: request => inspectSubagentInputAccess(request.input, boundAccess, { resume: request.resume }),
        createAttempt: request => {
          executions += 1;
          return {
            completion: (async () => {
              const loaded = await createSubAgentRecoveryStore({ fs, resultDir }).loadCursorStrict();
              if (loaded.kind !== 'valid') {
                throw new Error(`checkpoint unavailable: ${loaded.kind === 'unreadable' ? loaded.reason : 'missing'}`);
              }
              return { content: `${request.resume ? 'resumed' : 'started'}:${loaded.cursor.kind}` };
            })(),
            close: () => {},
          };
        },
      };
      return createSubagentExecutionRunner({ fs, newAttemptId, boundAccess, driver, process: testProcessCapability() });
    };

  return {
      fs, task, resultDir, runningPath, pendingPath,
      get executions() { return executions; },
      runner,
      newRunner: runner,
    };
}

async function withHarness<T>(run: (h: Harness) => Promise<T>): Promise<T>;
async function withHarness<T>(input: unknown, run: (h: Harness) => Promise<T>): Promise<T>;
async function withHarness<T>(inputOrRun: unknown | ((h: Harness) => Promise<T>), maybeRun?: (h: Harness) => Promise<T>): Promise<T> {
  const input = typeof inputOrRun === 'function' ? makeTestPreparedSubagentInput('accepted task', 60_000) : inputOrRun;
  const run = (typeof inputOrRun === 'function' ? inputOrRun : maybeRun)!;
  const root = await createTempDir('ats-execution-context-');
  try {
    const h = await buildHarness(root, input);
    return await run(h);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function checkpoint(fs: FileSystem, resultDir: string): Promise<void> {
  const response: CompleteLLMResponse = {
    response: { content: [{ type: 'text', text: 'committed progress' }], stop_reason: 'end_turn' },
    llmInfo: { model: 'fixture', inputTokens: 1, outputTokens: 1, latencyMs: 1 },
    committedAtMs: 1,
  };
  const store = createSubAgentRecoveryStore({ fs, resultDir });
  await store.llmResponseCommitted(response);
  await store.commitConversation();
}

async function executeBlocked(h: Harness): Promise<{ moveDone: ReturnType<typeof vi.fn>; moveFailed: ReturnType<typeof vi.fn>; deliver: ReturnType<typeof vi.fn> }> {
  const moveDone = vi.fn();
  const moveFailed = vi.fn();
  const deliver = vi.fn();
  const execution = h.runner(makeTestAgentAccess({ scope: 'c'.repeat(64) }));
  await executeSubAgentTask(h.task, new AbortController().signal, {
    fs: h.fs,
    auditWriter: audit(),
    postProcessors: new Map(),
    moveTaskToDone: moveDone,
    moveTaskToFailed: moveFailed,
    execution,
    inputStore: createExecutionInputStore(h.fs),
    deliverySink: { deliver },
  });
  return { moveDone, moveFailed, deliver };
}

async function recover(h: Harness, execution: TaskExecutionPort = h.runner(), auditWriter: AuditLog = audit()): Promise<AuditLog> {
  await recoverTasks({ fs: h.fs, auditWriter, execution });
  return auditWriter;
}

function fsSyncError(path: string, code = 'EIO', errno = 5): NodeJS.ErrnoException {
  return Object.assign(new Error('injected fsync failure'), { code, errno, syscall: 'fsync', path });
}

function committedReceipt(
  kind: 'committed_platform_limited' | 'committed_durability_unknown',
  path: string,
): AtomicWriteResult & { kind: 'committed_platform_limited' | 'committed_durability_unknown' } {
  return { kind, error: fsSyncError(path, kind === 'committed_platform_limited' ? 'EINVAL' : 'EIO', 22) };
}

function intentQuery(h: Harness) {
  return { taskId: h.task.id, runId: h.task.id, resultDir: h.resultDir };
}

describe.concurrent('Phase 2284 F1 execution-context blocking and recovery', () => {
  it('keeps an accepted task blocked without post-processing, terminal moves or LLM waiting', async () => {
      await withHarness(async h => {
        const { moveDone, moveFailed, deliver } = await executeBlocked(h);

        expect(moveDone).not.toHaveBeenCalled();

        expect(moveFailed).not.toHaveBeenCalled();

        expect(deliver).not.toHaveBeenCalled();

        expect(h.executions).toBe(0);

        expect(await h.fs.exists(`${h.resultDir}/post-process-input.json`)).toBe(false);

        expect(await h.fs.exists(`${h.resultDir}/${LLM_WAIT_FILE}`)).toBe(false);

        const opened = await h.runner(makeTestAgentAccess({ scope: 'c'.repeat(64) })).open({
              runId: h.task.id, resultDir: h.resultDir,
            });

        expect(opened).toMatchObject({
              kind: 'found',
              view: { state: 'settled', outcome: { recovery: 'execution_context' } },
            });
      });
    });

  it('restores matching v2 access, persists intent before pending and continues the real checkpoint once', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        const restored = h.runner();

        const resume = vi.spyOn(restored, 'resume');

        await recover(h, restored);

        expect(await h.fs.exists(h.pendingPath)).toBe(true);

        expect(await h.fs.exists(h.runningPath)).toBe(false);

        expect(resume).not.toHaveBeenCalled();

        const intent = await loadExecutionResumeIntent(h.fs, intentQuery(h));

        expect(intent).toMatchObject({ kind: 'ok', intent: { reason: 'execution_context', previousAttemptId: 'attempt-1' } });

        const outcome = await consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            });

        expect(outcome).toMatchObject({ sourceIsError: false, content: 'resumed:next-llm' });

        expect(h.executions).toBe(1);

        expect(resume).toHaveBeenCalledTimes(1);

        expect(resume.mock.calls[0][0]).toMatchObject({
              previousAttemptId: 'attempt-1',
              deadlineAtMs: Date.parse(h.task.createdAt) + h.task.timeoutMs,
            });

        expect(JSON.parse(await h.fs.read(`${h.resultDir}/${EXECUTION_LINK_FILE}`))).toMatchObject({ attemptId: 'attempt-2' });

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(false);

        const successorClaim = JSON.parse(await h.fs.read(`${h.resultDir}/execution/attempts/2/claim.json`)) as Record<string, unknown>;

        expect(successorClaim).toMatchObject({
              startBasis: { kind: 'resume', previousAttemptId: 'attempt-1' },
              deadlineAtMs: Date.parse(h.task.createdAt) + h.task.timeoutMs,
            });
      });
    });

  it('keeps legacy input blocked on startup and never writes a resume intent', async () => {
      const legacy = prepareLegacySubagentInput({
            prompt: 'legacy without inherited access',
            tools: { manifest: createCanonicalToolManifestFromDefinitions([]) },
            budget: { timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS },
          });
      await withHarness(legacy, async h => {
        const moveDone = vi.fn();

        const moveFailed = vi.fn();

        await executeSubAgentTask(h.task, new AbortController().signal, {
              fs: h.fs, auditWriter: audit(), postProcessors: new Map(), moveTaskToDone: moveDone, moveTaskToFailed: moveFailed,
              execution: h.runner(), inputStore: createExecutionInputStore(h.fs), deliverySink: { deliver: vi.fn() },
            });

        expect(moveDone).not.toHaveBeenCalled();

        expect(moveFailed).not.toHaveBeenCalled();

        const restored = h.runner();

        const resume = vi.spyOn(restored, 'resume');

        await recover(h, restored);

        expect(h.executions).toBe(0);

        expect(resume).not.toHaveBeenCalled();

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(h.pendingPath)).toBe(false);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(false);

        await expect(restored.inspectRecoveryReadiness({ runId: h.task.id, resultDir: h.resultDir })).resolves.toMatchObject({
              kind: 'blocked', reason: 'missing_binding',
            });
      });
    });

  it('does not turn an outcome publication failure into stable blocked or post-process it', async () => {
      await withHarness(async h => {
        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        let failed = false;

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content): Promise<AtomicWriteResult> => {
              if (!failed && recordPath.includes('/.outcome.json.staging-')) {
                failed = true;
                throw new Error('injected outcome publication failure');
              }
              return originalWrite(recordPath, content);
            });

        const moveDone = vi.fn();

        const moveFailed = vi.fn();

        const deliver = vi.fn();

        await expect(executeSubAgentTask(h.task, new AbortController().signal, {
              fs: h.fs, auditWriter: audit(), postProcessors: new Map(), moveTaskToDone: moveDone, moveTaskToFailed: moveFailed,
              execution: h.runner(makeTestAgentAccess({ scope: 'c'.repeat(64) })),
              inputStore: createExecutionInputStore(h.fs), deliverySink: { deliver },
            })).rejects.toThrow(/not durably published/);

        expect(moveDone).not.toHaveBeenCalled();

        expect(moveFailed).not.toHaveBeenCalled();

        expect(deliver).not.toHaveBeenCalled();

        expect(await h.fs.exists(`${h.resultDir}/post-process-input.json`)).toBe(false);

        const reopened = h.runner(makeTestAgentAccess({ scope: 'c'.repeat(64) }));

        const observation = await reopened.open({ runId: h.task.id, resultDir: h.resultDir });

        expect(observation).toMatchObject({ kind: 'found', view: { state: 'recovery_required' } });

        expect(observation.kind === 'found' ? observation.view.outcome : undefined).toBeUndefined();

        const actualOpen = reopened.open.bind(reopened);

        vi.spyOn(reopened, 'open').mockImplementation(async query => {
              const observed = await actualOpen(query);
              return observed.kind === 'found' && observed.owner === 'alive'
                ? { ...observed, owner: 'gone' as const }
                : observed;
            });

        const readiness = vi.spyOn(reopened, 'inspectRecoveryReadiness');

        await recover(h, reopened);

        expect(readiness).not.toHaveBeenCalled();

        expect(await h.fs.exists(h.runningPath)).toBe(true);
      });
    });
});

describe.concurrent('Phase 2284 F1 resume-intent crash boundaries', () => {
  it('does not migrate pending when intent persistence fails', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              if (recordPath.endsWith(EXECUTION_RESUME_INTENT_FILE)) throw new Error('injected intent write failure');
              return originalWrite(recordPath, content);
            });

        const restored = h.runner();

        const resume = vi.spyOn(restored, 'resume');

        await recover(h, restored);

        expect(resume).not.toHaveBeenCalled();

        expect(h.executions).toBe(0);

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(h.pendingPath)).toBe(false);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(false);
      });
    });

  it('retains intent across a pending-move failure and resumes only after replay', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        const originalMove = h.fs.move.bind(h.fs);

        let failMove = true;

        vi.spyOn(h.fs, 'move').mockImplementation(async (from, to) => {
              if (failMove && from === h.runningPath && to === h.pendingPath) {
                failMove = false;
                throw new Error('injected pending migration failure');
              }
              return originalMove(from, to);
            });

        const restored = h.runner();

        await recover(h, restored);

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(true);

        expect(h.executions).toBe(0);

        await recover(h, restored);

        expect(await h.fs.exists(h.pendingPath)).toBe(true);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(h.executions).toBe(1);
      });
    });

  it('retains intent when resume itself fails and never falls back to start', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        const restored = h.runner();

        await recover(h, restored);

        const actualResume = restored.resume.bind(restored);

        const start = vi.spyOn(restored, 'start');

        let failResume = true;

        const resume = vi.spyOn(restored, 'resume').mockImplementation(async request => {
              if (failResume) {
                failResume = false;
                throw new Error('injected resume admission failure');
              }
              return actualResume(request);
            });

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            })).rejects.toThrow('injected resume admission failure');

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(true);

        expect(start).not.toHaveBeenCalled();

        expect(h.executions).toBe(0);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(resume).toHaveBeenCalledTimes(2);

        expect(start).not.toHaveBeenCalled();

        expect(h.executions).toBe(1);
      });
    });

  it('reconnects an existing successor after the final link write fails without starting a third attempt', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        const restored = h.runner();

        await recover(h, restored);

        const resume = vi.spyOn(restored, 'resume');

        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        let failSuccessorLink = true;

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              if (failSuccessorLink && recordPath.endsWith(EXECUTION_LINK_FILE) && content.includes('attempt-2')) {
                failSuccessorLink = false;
                throw new Error('injected final link failure');
              }
              return originalWrite(recordPath, content);
            });

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            })).rejects.toThrow('injected final link failure');

        const linkedResume = await resume.mock.results[0]?.value;

        if (!linkedResume) throw new Error('expected successor resume reference');

        await linkedResume.completion;

        expect(h.executions).toBe(1);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(true);

        expect(await h.fs.exists(`${h.resultDir}/execution/attempts/2/claim.json`)).toBe(true);

        const restarted = h.newRunner();

        const start = vi.spyOn(restarted, 'start');

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restarted, inputStore: createExecutionInputStore(h.fs),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(start).not.toHaveBeenCalled();

        expect(h.executions).toBe(1);

        expect(await h.fs.exists(`${h.resultDir}/execution/attempts/3/claim.json`)).toBe(false);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(false);
      });
    });

  it('keeps intent after link success when cleanup fails and converges without re-execution', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        const restored = h.runner();

        await recover(h, restored);

        const cleanupResume = vi.spyOn(restored, 'resume');

        const originalDelete = h.fs.delete.bind(h.fs);

        let failCleanup = true;

        vi.spyOn(h.fs, 'delete').mockImplementation(async recordPath => {
              if (failCleanup && recordPath.endsWith(EXECUTION_RESUME_INTENT_FILE)) {
                failCleanup = false;
                throw new Error('injected intent cleanup failure');
              }
              return originalDelete(recordPath);
            });

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            })).rejects.toThrow('injected intent cleanup failure');

        const cleanedResume = await cleanupResume.mock.results[0]?.value;

        if (!cleanedResume) throw new Error('expected successor resume reference');

        await cleanedResume.completion;

        expect(h.executions).toBe(1);

        expect(JSON.parse(await h.fs.read(`${h.resultDir}/${EXECUTION_LINK_FILE}`))).toMatchObject({ attemptId: 'attempt-2' });

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: h.newRunner(), inputStore: createExecutionInputStore(h.fs),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(h.executions).toBe(1);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(false);
      });
    });

  it('blocks conflicting LLM and execution-context intents instead of choosing one', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        const previous = { runId: h.task.id, resultDir: h.resultDir, attemptId: 'attempt-1' };

        await persistExecutionResumeIntent(h.fs, {
              schema_version: 1, taskId: h.task.id, runId: h.task.id, resultDir: h.resultDir,
              previousAttemptId: previous.attemptId, reason: 'execution_context', createdAtMs: 10,
            });

        await h.fs.writeAtomic(`${h.resultDir}/${LLM_WAIT_FILE}`, JSON.stringify({
              schema_version: 1, orchestrator_instance: 'claw-process', nextProbeAt: 10, recordedAt: 5,
              expiresAt: 1000, reason: 'shared', execution: { ...previous, attemptId: 'different-attempt' },
              resumeIntent: { target: 'pending', decidedAt: 10 },
            }));

        const restored = h.runner();

        const resume = vi.spyOn(restored, 'resume');

        await recover(h, restored);

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(resume).not.toHaveBeenCalled();

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            })).rejects.toMatchObject({ code: 'execution_resume_intent_conflict' });

        expect(resume).not.toHaveBeenCalled();

        expect(h.executions).toBe(0);
      });
    });
});

describe.concurrent('Phase 2284 F1 strict recovery observations', () => {
  it('holds a corrupt execution resume intent without deleting it or resuming', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        const intentPath = `${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`;

        await h.fs.writeAtomic(intentPath, JSON.stringify({ schema_version: 1, previousAttemptId: 'attempt-1' }));

        const restored = h.runner();

        const resume = vi.spyOn(restored, 'resume');

        await recover(h, restored);

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(intentPath)).toBe(true);

        expect(resume).not.toHaveBeenCalled();

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            })).rejects.toMatchObject({ code: 'execution_resume_intent_corrupt' });

        expect(h.executions).toBe(0);
      });
    });

  it('returns unavailable for corrupt owner records instead of claiming a stable binding block', async () => {
      await withHarness(async h => {
        await executeBlocked(h);

        await h.fs.writeAtomic(path.join(h.resultDir, 'execution/attempts/1/claim.json'), '{not-json');

        await expect(h.runner().inspectRecoveryReadiness({ runId: h.task.id, resultDir: h.resultDir })).resolves.toMatchObject({
              kind: 'unavailable', reason: expect.stringContaining('corrupt'),
            });
      });
    });
});

interface StubHarness {
  readonly fs: FileSystem;
  readonly task: SubAgentTask;
  readonly resultDir: string;
  readonly runningPath: string;
  readonly pendingPath: string;
}

async function buildStubHarness(root: string): Promise<StubHarness> {

  const fs = createNoFsyncFileSystem(root);

  const task = makeTask(makeTestPreparedSubagentInput('durability task', 60_000));

  const resultDir = `tasks/queues/results/${task.id}`;

  const runningPath = `tasks/queues/running/${task.id}.json`;

  const pendingPath = `tasks/queues/pending/${task.id}.json`;

  await Promise.all([
      fs.ensureDir('tasks/queues/running'), fs.ensureDir('tasks/queues/pending'),
      fs.ensureDir('tasks/queues/done'), fs.ensureDir('tasks/queues/failed'), fs.ensureDir(resultDir),
    ]);

  await fs.writeAtomic(runningPath, JSON.stringify(task));

  return { fs, task, resultDir, runningPath, pendingPath };
}

async function withStubHarness<T>(run: (h: StubHarness) => Promise<T>): Promise<T> {
  const root = await createTempDir('ats-execution-durability-');
  try {
    const h = await buildStubHarness(root);
    return await run(h);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function stubInputStore(): OwnedExecutionInputStore {
  return { readPreparedInput: async () => ({ kind: 'stub-input' }) } as unknown as OwnedExecutionInputStore;
}

function executionStub(h: StubHarness, recovery: 'execution_context' | 'completed' = 'execution_context'): TaskExecutionPort {
  const first: TaskExecutionIdentity = {
    runId: h.task.id, resultDir: h.resultDir, attemptId: 'attempt-1',
  };
  const second: TaskExecutionIdentity = {
    runId: h.task.id, resultDir: h.resultDir, attemptId: 'attempt-2',
  };
  const contextOutcome: TaskSourceOutcome = {
    identity: first, kind: 'failed', content: 'context outcome', recovery: 'execution_context',
    cause: { code: 'scope_mismatch', stage: 'input_admission' },
  };
  const completedOutcome: TaskSourceOutcome = {
    identity: second, kind: 'completed', content: 'resumed', recovery: 'none',
  };
  const viewFor = (identity: TaskExecutionIdentity, outcome: TaskSourceOutcome) => ({
    identity, sequence: 1, state: 'settled' as const, outcome,
  });
  const ref: TaskExecutionRef = {
    identity: second,
    completion: Promise.resolve(completedOutcome),
    read: async () => viewFor(second, completedOutcome),
    observe: () => () => {},
    requestStop: vi.fn(async () => ({
      accepted: true, state: 'stopping' as const, persisted: true, durable: true,
    })),
  };
  return {
    start: vi.fn(),
    resume: vi.fn(async () => ref),
    open: vi.fn(async () => ({
      kind: 'found' as const,
      runId: h.task.id,
      resultDir: h.resultDir,
      identity: first,
      view: viewFor(first, contextOutcome),
      ref: {
        identity: first,
        read: async () => viewFor(first, contextOutcome),
        observe: () => () => {},
      },
      owner: 'settled' as const,
    })),
    inspectRecoveryReadiness: vi.fn(async () => ({
      kind: 'ready' as const,
      previousAttemptId: first.attemptId,
    })),
    ...(recovery === 'completed' ? {} : {}),
  } as TaskExecutionPort;
}

function recoveryDeps(h: StubHarness, auditWriter: AuditLog, execution: TaskExecutionPort): Parameters<typeof recoverTasks>[0] {
  return {
    fs: h.fs,
    auditWriter,
    execution,
    sendResult: vi.fn().mockResolvedValue(undefined),
    sendFallbackResult: vi.fn().mockResolvedValue(undefined),
    sendToolResult: vi.fn().mockResolvedValue(undefined),
  };
}

async function writeExistingIntent(h: StubHarness, createdAtMs = 10): Promise<string> {
  const intentPath = `${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`;
  await h.fs.writeAtomic(intentPath, JSON.stringify({
    schema_version: 1,
    taskId: h.task.id,
    runId: h.task.id,
    resultDir: h.resultDir,
    previousAttemptId: 'attempt-1',
    reason: 'execution_context',
    createdAtMs,
  }, null, 2));
  return intentPath;
}

describe.concurrent('Phase 2286 Step B execution-record durability', () => {
  it('RI01: the first intent receipt gates pending migration and only the consumer resumes', async () => {
      await withStubHarness(async h => {
        const order: string[] = [];

        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        const originalMove = h.fs.move.bind(h.fs);

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              const receipt = await originalWrite(recordPath, content);
              if (recordPath.endsWith(EXECUTION_RESUME_INTENT_FILE)) order.push('intent_written');
              return receipt;
            });

        vi.spyOn(h.fs, 'move').mockImplementation(async (from, to) => {
              if (from === h.runningPath && to === h.pendingPath) order.push('pending_moved');
              return originalMove(from, to);
            });

        const execution = executionStub(h);

        const resume = vi.mocked(execution.resume);

        await recoverTasks(recoveryDeps(h, audit(), execution));

        expect(order).toEqual(['intent_written', 'pending_moved']);

        expect(resume).not.toHaveBeenCalled();

        expect(await h.fs.exists(h.pendingPath)).toBe(true);

        expect(await h.fs.exists(h.runningPath)).toBe(false);
      });
    });

  it.each([
    'committed_platform_limited',
    'committed_durability_unknown',
  ] as const)('RI02: a %s intent receipt blocks migration and preserves its diagnostic', async kind => {
      await withStubHarness(async h => {
        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              if (recordPath.endsWith(EXECUTION_RESUME_INTENT_FILE)) {
                const receipt = await originalWrite(recordPath, content);
                return committedReceipt(kind, recordPath);
              }
              return originalWrite(recordPath, content);
            });

        const aw = audit();

        await recoverTasks(recoveryDeps(h, aw, executionStub(h)));

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(h.pendingPath)).toBe(false);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(true);

        const failure = vi.mocked(aw.write).mock.calls
              .map(args => args.join(' '))
              .find(event => event.includes('context=recover_running'));

        expect(failure).toBeDefined();

        expect(failure).toContain('"recordKind":"resume_intent"');

        expect(failure).toContain('"stage":"write_receipt"');

        expect(failure).toContain(`"receiptKind":"${kind}"`);

        expect(failure).toContain('"errno":22');

        expect(failure).toContain('injected fsync failure');
      });
    });

  it('RI02b: a missing write receipt is a typed durability failure, not a TypeError', async () => {
      await withStubHarness(async h => {
        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              await originalWrite(recordPath, content);
              return undefined as unknown as AtomicWriteResult;
            });

        const aw = audit();

        await recoverTasks(recoveryDeps(h, aw, executionStub(h)));

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(h.pendingPath)).toBe(false);

        const failure = vi.mocked(aw.write).mock.calls
              .map(args => args.join(' '))
              .find(event => event.includes('context=recover_running'));

        expect(failure).toContain('"stage":"write_receipt"');

        expect(failure).toContain('writeAtomic returned no AtomicWriteResult receipt');

        expect(failure).not.toContain('Cannot read properties of undefined');
      });
    });

  it('RI03: an existing intent is confirmed file-then-parent without rewriting bytes or createdAtMs', async () => {
      await withStubHarness(async h => {
        const intentPath = await writeExistingIntent(h);

        const before = await h.fs.read(intentPath);

        const beforeCreatedAtMs = (JSON.parse(before) as { createdAtMs: number }).createdAtMs;

        const write = vi.spyOn(h.fs, 'writeAtomic');

        const syncOrder: string[] = [];

        vi.spyOn(h.fs, 'syncSync').mockImplementation(syncPath => {
              syncOrder.push(syncPath.endsWith(EXECUTION_RESUME_INTENT_FILE) ? 'sync_file' : 'sync_parent');
            });

        await recoverTasks(recoveryDeps(h, audit(), executionStub(h)));

        expect(write).not.toHaveBeenCalled();

        expect(syncOrder).toEqual(['sync_file', 'sync_parent']);

        expect(await h.fs.read(intentPath)).toBe(before);

        expect((JSON.parse(await h.fs.read(intentPath)) as { createdAtMs: number }).createdAtMs).toBe(beforeCreatedAtMs);

        expect(await h.fs.exists(h.pendingPath)).toBe(true);

        expect(await h.fs.exists(h.runningPath)).toBe(false);
      });
    });

  it.each(['file', 'parent'] as const)('RI04: a single %s sync failure keeps the intent and the task, then recovers', async stage => {
      await withStubHarness(async h => {
        const intentPath = await writeExistingIntent(h);

        const before = await h.fs.read(intentPath);

        let failed = false;

        vi.spyOn(h.fs, 'syncSync').mockImplementation(syncPath => {
              const target = stage === 'file'
                ? syncPath.endsWith(EXECUTION_RESUME_INTENT_FILE)
                : syncPath.endsWith(h.resultDir);
              if (!failed && target) {
                failed = true;
                throw fsSyncError(syncPath);
              }
            });

        const aw = audit();

        await recoverTasks(recoveryDeps(h, aw, executionStub(h)));

        expect(failed).toBe(true);

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(h.pendingPath)).toBe(false);

        expect(await h.fs.read(intentPath)).toBe(before);

        const failure = vi.mocked(aw.write).mock.calls
              .map(args => args.join(' '))
              .find(event => event.includes('context=recover_running'));

        expect(failure).toContain(`"stage":"sync_${stage}"`);

        await recoverTasks(recoveryDeps(h, audit(), executionStub(h)));

        expect(await h.fs.exists(h.pendingPath)).toBe(true);

        expect(await h.fs.exists(h.runningPath)).toBe(false);

        expect(await h.fs.read(intentPath)).toBe(before);
      });
    });

  it('RI05: consumer confirmation failure blocks resume; success resumes once with the original attempt', async () => {
      await withStubHarness(async h => {
        const intentPath = await writeExistingIntent(h);

        let failed = false;

        vi.spyOn(h.fs, 'syncSync').mockImplementation(syncPath => {
              if (!failed && syncPath.endsWith(EXECUTION_RESUME_INTENT_FILE)) {
                failed = true;
                throw fsSyncError(syncPath);
              }
            });

        const execution = executionStub(h);

        const resume = vi.mocked(execution.resume);

        const start = vi.mocked(execution.start);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);

        expect(resume).not.toHaveBeenCalled();

        expect(start).not.toHaveBeenCalled();

        expect(await h.fs.exists(intentPath)).toBe(true);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(resume).toHaveBeenCalledTimes(1);

        expect(resume.mock.calls[0][0]).toMatchObject({ previousAttemptId: 'attempt-1' });

        expect(start).not.toHaveBeenCalled();

        expect(await h.fs.exists(intentPath)).toBe(false);

        expect(JSON.parse(await h.fs.read(`${h.resultDir}/${EXECUTION_LINK_FILE}`))).toMatchObject({ attemptId: 'attempt-2' });
      });
    });

  it('RI06: a thrown intent write is not a receipt and leaves the running task recoverable', async () => {
      await withStubHarness(async h => {
        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              if (recordPath.endsWith(EXECUTION_RESUME_INTENT_FILE)) {
                throw fsSyncError(recordPath, 'ENOSPC', 28);
              }
              return originalWrite(recordPath, content);
            });

        const aw = audit();

        await recoverTasks(recoveryDeps(h, aw, executionStub(h)));

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(h.pendingPath)).toBe(false);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(false);

        const events = vi.mocked(aw.write).mock.calls.map(args => args.join(' '));

        expect(events.some(event => event.includes('context=recover_running') && event.includes('injected fsync failure'))).toBe(true);
      });
    });

  it('RI07: executeSubAgentTask keeps the task and performs no post-processing on a confirmation failure', async () => {
      await withStubHarness(async h => {
        await writeExistingIntent(h);

        let failed = false;

        vi.spyOn(h.fs, 'syncSync').mockImplementation(syncPath => {
              if (!failed && syncPath.endsWith(EXECUTION_RESUME_INTENT_FILE)) {
                failed = true;
                throw fsSyncError(syncPath);
              }
            });

        const moveDone = vi.fn();

        const moveFailed = vi.fn();

        const deliver = vi.fn();

        const onReference = vi.fn();

        const aw = audit();

        await expect(executeSubAgentTask(h.task, new AbortController().signal, {
              fs: h.fs,
              auditWriter: aw,
              postProcessors: new Map(),
              moveTaskToDone: moveDone,
              moveTaskToFailed: moveFailed,
              execution: executionStub(h),
              inputStore: stubInputStore(),
              deliverySink: { deliver },
              onExecutionReference: onReference,
            })).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);

        expect(moveDone).not.toHaveBeenCalled();

        expect(moveFailed).not.toHaveBeenCalled();

        expect(deliver).not.toHaveBeenCalled();

        expect(onReference).not.toHaveBeenCalled();

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(`${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`)).toBe(true);

        expect(await h.fs.exists(`${h.resultDir}/post-process-input.json`)).toBe(false);
      });
    });
});

function linkPath(h: StubHarness): string {
  return `${h.resultDir}/${EXECUTION_LINK_FILE}`;
}

async function writeExistingLink(h: StubHarness, attemptId = 'attempt-1'): Promise<string> {
  const path = linkPath(h);
  await h.fs.writeAtomic(path, JSON.stringify({
    schema_version: 1,
    runId: h.task.id,
    resultDir: h.resultDir,
    attemptId,
  }, null, 2));
  return path;
}

async function writeExistingWait(h: StubHarness, attemptId = 'attempt-1'): Promise<string> {
  const path = `${h.resultDir}/${LLM_WAIT_FILE}`;
  await h.fs.writeAtomic(path, JSON.stringify({
    schema_version: 1,
    orchestrator_instance: 'claw-process',
    nextProbeAt: 1,
    recordedAt: 1,
    expiresAt: 9_999_999_999_999,
    reason: 'shared LLM dependency',
    execution: { runId: h.task.id, resultDir: h.resultDir, attemptId },
    resumeIntent: { target: 'pending', decidedAt: 2 },
  }, null, 2));
  return path;
}

function attachedExecutionStub(h: StubHarness): TaskExecutionPort {
  const identity: TaskExecutionIdentity = {
    runId: h.task.id, resultDir: h.resultDir, attemptId: 'attempt-1',
  };
  const outcome: TaskSourceOutcome = {
    identity, kind: 'completed', content: 'attached result', recovery: 'none',
  };
  const view = { identity, sequence: 1, state: 'settled' as const, outcome };
  return {
    start: vi.fn(),
    resume: vi.fn(),
    open: vi.fn(async () => ({
      kind: 'found' as const,
      runId: h.task.id,
      resultDir: h.resultDir,
      identity,
      view,
      ref: {
        identity,
        read: async () => view,
        observe: () => () => {},
      },
      owner: 'settled' as const,
    })),
    inspectRecoveryReadiness: vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'attached fixture' })),
  } as TaskExecutionPort;
}

function startupExecutionStub(h: StubHarness): TaskExecutionPort {
  const identity: TaskExecutionIdentity = {
    runId: h.task.id, resultDir: h.resultDir, attemptId: 'attempt-1',
  };
  const view = { identity, sequence: 1, state: 'running' as const };
  return {
    start: vi.fn(),
    resume: vi.fn(),
    open: vi.fn(async () => ({
      kind: 'found' as const,
      runId: h.task.id,
      resultDir: h.resultDir,
      identity,
      view,
      ref: {
        identity,
        read: async () => view,
        observe: () => () => {},
      },
      owner: 'alive' as const,
    })),
    inspectRecoveryReadiness: vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'startup fixture' })),
  } as TaskExecutionPort;
}

describe.concurrent('Phase 2286 Step C execution-link durability and cleanup order', () => {
  it.each([
    'committed_platform_limited',
    'committed_durability_unknown',
  ] as const)('RL01: a %s execution-context link keeps the intent and retries without a new start', async kind => {
      await withStubHarness(async h => {
        const intentPath = await writeExistingIntent(h);

        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              if (recordPath.endsWith(EXECUTION_LINK_FILE)) {
                await originalWrite(recordPath, content);
                return committedReceipt(kind, recordPath);
              }
              return originalWrite(recordPath, content);
            });

        const execution = executionStub(h);

        const resume = vi.mocked(execution.resume);

        const start = vi.mocked(execution.start);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);

        expect(await h.fs.exists(intentPath)).toBe(true);

        expect(JSON.parse(await h.fs.read(linkPath(h)))).toMatchObject({ attemptId: 'attempt-2' });

        expect(start).not.toHaveBeenCalled();

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(resume).toHaveBeenCalledTimes(2);

        expect(resume.mock.calls[1][0]).toMatchObject({ previousAttemptId: 'attempt-1' });

        expect(start).not.toHaveBeenCalled();

        expect(await h.fs.exists(intentPath)).toBe(false);
      });
    });

  it('RL02: link failure preserves both intents; a confirmed link clears them in order', async () => {
      await withStubHarness(async h => {
        const intentPath = await writeExistingIntent(h);

        const waitPath = await writeExistingWait(h);

        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        let failLink = true;

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              if (failLink && recordPath.endsWith(EXECUTION_LINK_FILE)) {
                failLink = false;
                await originalWrite(recordPath, content);
                return committedReceipt('committed_durability_unknown', recordPath);
              }
              return originalWrite(recordPath, content);
            });

        const execution = executionStub(h);

        const resume = vi.mocked(execution.resume);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);

        expect(await h.fs.exists(intentPath)).toBe(true);

        expect(await h.fs.exists(waitPath)).toBe(true);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(resume).toHaveBeenCalledTimes(2);

        expect(await h.fs.exists(intentPath)).toBe(false);

        expect(await h.fs.exists(waitPath)).toBe(false);
      });
    });

  it('RL02: conflicting intents never resume or delete either record', async () => {
      await withStubHarness(async h => {
        const intentPath = await writeExistingIntent(h);

        const waitPath = await writeExistingWait(h, 'attempt-2');

        const execution = executionStub(h);

        const resume = vi.mocked(execution.resume);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).rejects.toMatchObject({ code: 'execution_resume_intent_conflict' });

        expect(resume).not.toHaveBeenCalled();

        expect(await h.fs.exists(intentPath)).toBe(true);

        expect(await h.fs.exists(waitPath)).toBe(true);
      });
    });

  it('RL03: a retained successor link and old wait reconnect the same predecessor without starting', async () => {
      await withStubHarness(async h => {
        await writeExistingLink(h, 'attempt-1');

        const waitPath = await writeExistingWait(h, 'attempt-1');

        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        let failLink = true;

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              if (failLink && recordPath.endsWith(EXECUTION_LINK_FILE)) {
                failLink = false;
                await originalWrite(recordPath, content);
                return committedReceipt('committed_platform_limited', recordPath);
              }
              return originalWrite(recordPath, content);
            });

        const execution = executionStub(h);

        const resume = vi.mocked(execution.resume);

        const start = vi.mocked(execution.start);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);

        expect(await h.fs.exists(waitPath)).toBe(true);

        expect(JSON.parse(await h.fs.read(linkPath(h)))).toMatchObject({ attemptId: 'attempt-2' });

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(resume).toHaveBeenCalledTimes(2);

        expect(resume.mock.calls[1][0]).toMatchObject({ previousAttemptId: 'attempt-1' });

        expect(start).not.toHaveBeenCalled();

        expect(await h.fs.exists(waitPath)).toBe(false);
      });
    });

  it('RL04: wait cleanup failure after link success leaves the old wait; restart reconnects the successor', async () => {
      await withStubHarness(async h => {
        await writeExistingLink(h, 'attempt-1');

        const waitPath = await writeExistingWait(h, 'attempt-1');

        const originalDelete = h.fs.delete.bind(h.fs);

        let failCleanup = true;

        vi.spyOn(h.fs, 'delete').mockImplementation(async recordPath => {
              if (failCleanup && recordPath.endsWith(LLM_WAIT_FILE)) {
                failCleanup = false;
                throw fsSyncError(recordPath, 'EIO', 5);
              }
              return originalDelete(recordPath);
            });

        const execution = executionStub(h);

        const resume = vi.mocked(execution.resume);

        const start = vi.mocked(execution.start);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).rejects.toThrow('injected fsync failure');

        expect(await h.fs.exists(waitPath)).toBe(true);

        expect(JSON.parse(await h.fs.read(linkPath(h)))).toMatchObject({ attemptId: 'attempt-2' });

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(resume).toHaveBeenCalledTimes(2);

        expect(resume.mock.calls[1][0]).toMatchObject({ previousAttemptId: 'attempt-1' });

        expect(start).not.toHaveBeenCalled();

        expect(await h.fs.exists(waitPath)).toBe(false);
      });
    });

  it('RL05: intent cleanup failure after durable link keeps the link and converges on retry', async () => {
      await withStubHarness(async h => {
        const intentPath = await writeExistingIntent(h);

        const originalDelete = h.fs.delete.bind(h.fs);

        let failCleanup = true;

        vi.spyOn(h.fs, 'delete').mockImplementation(async recordPath => {
              if (failCleanup && recordPath.endsWith(EXECUTION_RESUME_INTENT_FILE)) {
                failCleanup = false;
                throw fsSyncError(recordPath, 'EIO', 5);
              }
              return originalDelete(recordPath);
            });

        const execution = executionStub(h);

        const resume = vi.mocked(execution.resume);

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).rejects.toThrow('injected fsync failure');

        expect(await h.fs.exists(intentPath)).toBe(true);

        expect(JSON.parse(await h.fs.read(linkPath(h)))).toMatchObject({ attemptId: 'attempt-2' });

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(resume).toHaveBeenCalledTimes(2);

        expect(await h.fs.exists(intentPath)).toBe(false);
      });
    });

  it('RL06: ordinary attach confirmation failure preserves onReference and retries by open', async () => {
      await withStubHarness(async h => {
        await writeExistingLink(h, 'attempt-1');

        let failSync = true;

        vi.spyOn(h.fs, 'syncSync').mockImplementation(syncPath => {
              if (failSync && syncPath.endsWith(EXECUTION_LINK_FILE)) {
                failSync = false;
                throw fsSyncError(syncPath);
              }
            });

        const execution = attachedExecutionStub(h);

        const onReference = vi.fn();

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(), onReference,
            })).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);

        expect(onReference).toHaveBeenCalledTimes(1);

        expect(vi.mocked(execution.start)).not.toHaveBeenCalled();

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(), onReference,
            })).resolves.toMatchObject({ sourceIsError: false });

        expect(vi.mocked(execution.open)).toHaveBeenCalledTimes(2);

        expect(vi.mocked(execution.start)).not.toHaveBeenCalled();

        expect(onReference).toHaveBeenCalledTimes(2);
      });
    });

  it('RL07: start/link recovery preserves both original errors in an AggregateError', async () => {
      await withStubHarness(async h => {
        const startError = new Error('start failed');

        const openError = new Error('open failed');

        const execution = {
              start: vi.fn().mockRejectedValue(startError),
              open: vi.fn().mockRejectedValue(openError),
              resume: vi.fn(),
              inspectRecoveryReadiness: vi.fn(),
            } as unknown as TaskExecutionPort;

        const error = await consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution, inputStore: stubInputStore(),
            }).catch(cause => cause);

        expect(error).toBeInstanceOf(AggregateError);

        expect((error as AggregateError).errors).toEqual([startError, openError]);
      });
    });

  it('RL06/startup: an unconfirmed link does not migrate a running task', async () => {
      await withStubHarness(async h => {
        const originalWrite = h.fs.writeAtomic.bind(h.fs);

        let failLink = true;

        vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
              if (failLink && recordPath.endsWith(EXECUTION_LINK_FILE)) {
                failLink = false;
                await originalWrite(recordPath, content);
                return committedReceipt('committed_durability_unknown', recordPath);
              }
              return originalWrite(recordPath, content);
            });

        const aw = audit();

        await recoverTasks(recoveryDeps(h, aw, startupExecutionStub(h)));

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(h.pendingPath)).toBe(false);

        const failure = vi.mocked(aw.write).mock.calls
              .map(args => args.join(' '))
              .find(event => event.includes('context=recover_running'));

        expect(failure).toContain('"recordKind":"execution_link"');

        expect(failure).toContain('"stage":"write_receipt"');

        expect(failure).toContain('"receiptKind":"committed_durability_unknown"');

        await recoverTasks(recoveryDeps(h, audit(), startupExecutionStub(h)));

        expect(await h.fs.exists(h.pendingPath)).toBe(true);

        expect(await h.fs.exists(h.runningPath)).toBe(false);
      });
    });
});

type LinkFailureMode = 'committed_platform_limited' | 'committed_durability_unknown' | 'write_link_throw';

const linkFailureModes: readonly LinkFailureMode[] = [
  'committed_platform_limited',
  'committed_durability_unknown',
  'write_link_throw',
];

function completedExecutionRef(
  h: StubHarness,
  attemptId: string,
  content = 'ok',
): TaskExecutionRef {
  const identity: TaskExecutionIdentity = { runId: h.task.id, resultDir: h.resultDir, attemptId };
  const outcome: TaskSourceOutcome = { identity, kind: 'completed', content, recovery: 'none' };
  const view = { identity, sequence: 1, state: 'settled' as const, outcome };
  return {
    identity,
    completion: Promise.resolve(outcome),
    read: async () => view,
    observe: () => () => {},
    requestStop: vi.fn(async () => ({
      accepted: true, state: 'stopping' as const, persisted: true, durable: true,
    })),
  };
}

function attachReplacementStub(h: StubHarness): TaskExecutionPort {
  const ref = completedExecutionRef(h, 'attempt-2', 'attached replacement');
  return {
    start: vi.fn(),
    resume: vi.fn(),
    open: vi.fn(async () => ({
      kind: 'found' as const,
      runId: h.task.id,
      resultDir: h.resultDir,
      identity: ref.identity,
      view: await ref.read(),
      ref: {
        identity: ref.identity,
        read: () => ref.read(),
        observe: () => () => {},
      },
      owner: 'settled' as const,
    })),
    inspectRecoveryReadiness: vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'attach fixture' })),
  } as TaskExecutionPort;
}

function startExecutionStub(h: StubHarness): TaskExecutionPort {
  const ref = completedExecutionRef(h, 'attempt-1', 'started result');
  return {
    start: vi.fn(async () => ref),
    resume: vi.fn(),
    open: vi.fn(async () => ({
      kind: 'found' as const,
      runId: h.task.id,
      resultDir: h.resultDir,
      identity: ref.identity,
      view: await ref.read(),
      ref: {
        identity: ref.identity,
        read: () => ref.read(),
        observe: () => () => {},
      },
      owner: 'settled' as const,
    })),
    inspectRecoveryReadiness: vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'start fixture' })),
  } as TaskExecutionPort;
}

function startThrowsOpenStub(h: StubHarness, startError: Error): TaskExecutionPort {
  const ref = completedExecutionRef(h, 'attempt-1', 'recovered via open');
  return {
    start: vi.fn().mockRejectedValue(startError),
    resume: vi.fn(),
    open: vi.fn(async () => ({
      kind: 'found' as const,
      runId: h.task.id,
      resultDir: h.resultDir,
      identity: ref.identity,
      view: await ref.read(),
      ref: {
        identity: ref.identity,
        read: () => ref.read(),
        observe: () => () => {},
      },
      owner: 'settled' as const,
    })),
    inspectRecoveryReadiness: vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'open recovery fixture' })),
  } as TaskExecutionPort;
}

function installLinkFailure(
  h: StubHarness,
  mode: LinkFailureMode,
): { readonly events: string[]; readonly restore: () => void } {
  const events: string[] = [];
  const originalWrite = h.fs.writeAtomic.bind(h.fs);
  const spy = vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (recordPath, content) => {
    if (!recordPath.endsWith(EXECUTION_LINK_FILE)) return originalWrite(recordPath, content);
    events.push('link_write');
    if (mode === 'write_link_throw') throw fsSyncError(recordPath, 'EIO', 5);
    await originalWrite(recordPath, content);
    return committedReceipt(mode, recordPath);
  });
  return { events, restore: () => spy.mockRestore() };
}

describe.concurrent('Phase 2286 Step C link failure matrix at every call point', () => {
  const callPoints = [
    'execution-context',
    'llm-wait',
    'attach-replacement',
    'start',
    'start-exception-open',
    'startup',
  ] as const;

  for (const callPoint of callPoints) {
    describe.concurrent(callPoint, () => {
      it.each(linkFailureModes)('RL01 %s: link failure is observable and the next admission converges', async mode => {
      await withStubHarness(async h => {
        let intentPath: string | undefined;

        let waitPath: string | undefined;

        let execution: TaskExecutionPort;

        let invoke: () => Promise<unknown>;

        let retry: () => Promise<unknown>;

        const onReference = vi.fn();

        const aw = audit();

        let startError: Error | undefined;

        if (callPoint === 'execution-context') {
                  intentPath = await writeExistingIntent(h);
                  execution = executionStub(h);
                  const consume = () => consumeTaskExecution(h.task, new AbortController().signal, {
                    fs: h.fs, execution, inputStore: stubInputStore(), onReference,
                  });
                  invoke = consume;
                  retry = consume;
                } else if (callPoint === 'llm-wait') {
                  await writeExistingLink(h, 'attempt-1');
                  waitPath = await writeExistingWait(h, 'attempt-1');
                  execution = executionStub(h);
                  const consume = () => consumeTaskExecution(h.task, new AbortController().signal, {
                    fs: h.fs, execution, inputStore: stubInputStore(), onReference,
                  });
                  invoke = consume;
                  retry = consume;
                } else if (callPoint === 'attach-replacement') {
                  await writeExistingLink(h, 'attempt-1');
                  execution = attachReplacementStub(h);
                  const consume = () => consumeTaskExecution(h.task, new AbortController().signal, {
                    fs: h.fs, execution, inputStore: stubInputStore(), onReference,
                  });
                  invoke = consume;
                  retry = consume;
                } else if (callPoint === 'start') {
                  execution = startExecutionStub(h);
                  const consume = () => consumeTaskExecution(h.task, new AbortController().signal, {
                    fs: h.fs, execution, inputStore: stubInputStore(), onReference,
                  });
                  invoke = consume;
                  retry = consume;
                } else if (callPoint === 'start-exception-open') {
                  startError = new Error('injected start failure');
                  execution = startThrowsOpenStub(h, startError);
                  const consume = () => consumeTaskExecution(h.task, new AbortController().signal, {
                    fs: h.fs, execution, inputStore: stubInputStore(), onReference,
                  });
                  invoke = consume;
                  retry = consume;
                } else {
                  execution = startupExecutionStub(h);
                  invoke = () => recoverTasks(recoveryDeps(h, aw, execution));
                  retry = () => recoverTasks(recoveryDeps(h, audit(), execution));
                }

        const failure = installLinkFailure(h, mode);

        const error = await invoke().catch(cause => cause);

        if (callPoint === 'startup') {
                  expect(error).toBeUndefined();
                } else {
                  expect(error).toBeDefined();
                }

        expect(failure.events).toEqual(callPoint === 'start' && mode === 'write_link_throw'
                  ? ['link_write', 'link_write']
                  : ['link_write']);

        expect(await h.fs.exists(h.runningPath)).toBe(true);

        expect(await h.fs.exists(h.pendingPath)).toBe(false);

        const linkExists = await h.fs.exists(linkPath(h));

        if (callPoint === 'start-exception-open') {
                  expect(error).toBeInstanceOf(AggregateError);
                  expect((error as AggregateError).errors[0]).toBe(startError);
                  expect(vi.mocked(execution.open)).toHaveBeenCalledTimes(1);
                  expect(onReference).toHaveBeenCalledTimes(1);
                  expect(linkExists).toBe(mode !== 'write_link_throw');
                } else if (callPoint === 'start') {
                  if (mode === 'write_link_throw') {
                    expect(error).toBeInstanceOf(AggregateError);
                    expect((error as AggregateError).errors[0]).toMatchObject({ code: 'EIO', errno: 5 });
                    expect(vi.mocked(execution.open)).toHaveBeenCalledTimes(1);
                    expect(onReference).toHaveBeenCalledTimes(2);
                  } else {
                    expect(error).toBeInstanceOf(ExecutionRecordDurabilityError);
                    expect(vi.mocked(execution.open)).not.toHaveBeenCalled();
                    expect(onReference).toHaveBeenCalledTimes(1);
                  }
                  expect(linkExists).toBe(mode !== 'write_link_throw');
                } else if (callPoint === 'startup') {
                  expect(linkExists).toBe(mode !== 'write_link_throw');
                  const failureEvent = vi.mocked(aw.write).mock.calls
                    .map(args => args.join(' '))
                    .find(event => event.includes('context=recover_running'));
                  if (mode === 'write_link_throw') {
                    // A thrown write is not a receipt: the original EIO propagates and
                    // no record location/receipt is fabricated in the audit.
                    expect(failureEvent).toContain('[EIO]');
                    expect(failureEvent).not.toContain('"recordKind"');
                  } else {
                    expect(failureEvent).toContain('"recordKind":"execution_link"');
                    expect(failureEvent).toContain('"stage":"write_receipt"');
                    expect(failureEvent).toContain(`"receiptKind":"${mode}"`);
                    expect(failureEvent).toContain('"errno":22');
                  }
                } else {
                  if (mode === 'write_link_throw') {
                    expect(error).toMatchObject({ code: 'EIO', errno: 5 });
                  } else {
                    expect(error).toBeInstanceOf(ExecutionRecordDurabilityError);
                    expect((error as ExecutionRecordDurabilityError).receipt).toMatchObject({ kind: mode });
                  }
                  expect(onReference).toHaveBeenCalledTimes(1);
                  if (callPoint === 'execution-context') {
                    expect(linkExists).toBe(mode !== 'write_link_throw');
                  } else {
                    expect(linkExists).toBe(true);
                    const linkedAttempt = JSON.parse(await h.fs.read(linkPath(h))) as { attemptId: string };
                    expect(linkedAttempt.attemptId).toBe(mode === 'write_link_throw' ? 'attempt-1' : 'attempt-2');
                  }
                }

        failure.restore();

        if (callPoint === 'startup') {
                  await expect(retry()).resolves.toBeUndefined();
                  expect(await h.fs.exists(h.pendingPath)).toBe(true);
                  expect(await h.fs.exists(h.runningPath)).toBe(false);
                } else if (callPoint === 'start-exception-open') {
                  await expect(retry()).resolves.toMatchObject({ sourceIsError: false });
                  expect(vi.mocked(execution.start)).toHaveBeenCalledTimes(mode === 'write_link_throw' ? 2 : 1);
                  expect(vi.mocked(execution.open)).toHaveBeenCalledTimes(2);
                } else if (callPoint === 'start') {
                  await expect(retry()).resolves.toMatchObject({ sourceIsError: false });
                  expect(vi.mocked(execution.start)).toHaveBeenCalledTimes(mode === 'write_link_throw' ? 2 : 1);
                  expect(vi.mocked(execution.open)).toHaveBeenCalledTimes(1);
                  expect(await h.fs.exists(linkPath(h))).toBe(true);
                } else if (callPoint === 'attach-replacement') {
                  await expect(retry()).resolves.toMatchObject({ sourceIsError: false });
                  expect(vi.mocked(execution.open)).toHaveBeenCalledTimes(2);
                  expect(vi.mocked(execution.start)).not.toHaveBeenCalled();
                  expect(JSON.parse(await h.fs.read(linkPath(h)))).toMatchObject({ attemptId: 'attempt-2' });
                } else if (callPoint === 'llm-wait') {
                  await expect(retry()).resolves.toMatchObject({ sourceIsError: false });
                  expect(await h.fs.exists(waitPath!)).toBe(false);
                  expect(JSON.parse(await h.fs.read(linkPath(h)))).toMatchObject({ attemptId: 'attempt-2' });
                } else {
                  await expect(retry()).resolves.toMatchObject({ sourceIsError: false });
                  expect(await h.fs.exists(intentPath!)).toBe(false);
                  expect(JSON.parse(await h.fs.read(linkPath(h)))).toMatchObject({ attemptId: 'attempt-2' });
                }
      });
    });
    });
  }
});

describe.concurrent('Phase 2286 Step C RL03 real runner rebuild', () => {
  it.each([
    'committed_platform_limited',
    'committed_durability_unknown',
  ] as const)('rebuilds the consumer after a %s link without a second successor', async kind => {
      await withHarness(async h => {
        await executeBlocked(h);

        const restored = h.runner();

        await recover(h, restored);

        const intentPath = `${h.resultDir}/${EXECUTION_RESUME_INTENT_FILE}`;

        const linkFile = `${h.resultDir}/${EXECUTION_LINK_FILE}`;

        const inputPath = `${h.resultDir}/execution/input.json`;

        const cursorPath = `${h.resultDir}/recovery/cursor.json`;

        const inputBefore = await h.fs.read(inputPath);

        const digestBefore = (JSON.parse(inputBefore) as { inputDigest: string }).inputDigest;

        const cursorBefore = await h.fs.read(cursorPath);

        const deadline = Date.parse(h.task.createdAt) + h.task.timeoutMs;

        const failure = installLinkFailure(h, kind);

        const firstResume = vi.spyOn(restored, 'resume');

        await expect(consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restored, inputStore: createExecutionInputStore(h.fs),
            })).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);

        failure.restore();

        const firstRef = await firstResume.mock.results[0]?.value as TaskExecutionRef;

        await firstRef.completion;

        expect(firstResume).toHaveBeenCalledTimes(1);

        expect(h.executions).toBe(1);

        expect(await h.fs.exists(intentPath)).toBe(true);

        expect(await h.fs.exists(linkFile)).toBe(true);

        const claim2 = JSON.parse(await h.fs.read(`${h.resultDir}/execution/attempts/2/claim.json`)) as {
              inputDigest: string;
              deadlineAtMs: number;
              startBasis: { kind: string; previousAttemptId?: string };
            };

        expect(claim2).toMatchObject({
              inputDigest: digestBefore,
              deadlineAtMs: deadline,
              startBasis: { kind: 'resume', previousAttemptId: 'attempt-1' },
            });

        expect(await h.fs.read(cursorPath)).toBe(cursorBefore);

        const linkBeforeRetry = await h.fs.read(linkFile);

        const restarted = h.newRunner();

        const start = vi.spyOn(restarted, 'start');

        const write = vi.spyOn(h.fs, 'writeAtomic');

        const outcome = await consumeTaskExecution(h.task, new AbortController().signal, {
              fs: h.fs, execution: restarted, inputStore: createExecutionInputStore(h.fs),
            });

        expect(outcome).toMatchObject({ sourceIsError: false });

        expect(start).not.toHaveBeenCalled();

        expect(h.executions).toBe(1);

        expect(await h.fs.exists(`${h.resultDir}/execution/attempts/3/claim.json`)).toBe(false);

        expect(await h.fs.read(inputPath)).toBe(inputBefore);

        expect((JSON.parse(await h.fs.read(inputPath)) as { inputDigest: string }).inputDigest).toBe(digestBefore);

        expect(await h.fs.read(cursorPath)).toBe(cursorBefore);

        expect(await h.fs.read(linkFile)).toBe(linkBeforeRetry);

        expect(write.mock.calls.filter(([recordPath]) => recordPath.endsWith(EXECUTION_LINK_FILE))).toEqual([]);

        expect(await h.fs.exists(intentPath)).toBe(false);
      });
    }, REAL_RUNNER_REBUILD_TIMEOUT_MS);
});
