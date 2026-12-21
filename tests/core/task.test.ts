import { barrier } from '../helpers/ats-lifecycle-fixture.js';
/**
 * Task system + SubAgent tests
 */

import { describe, expect, vi } from 'vitest';
import { test } from '../helpers/task-test-fixture.js';
import * as path from 'path';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

import { AsyncTaskSystem } from '../../src/core/async-task-system/system.js';
import {
  createStandardDeliverySink,
  type TaskLifecycleOutcome,
} from '../../src/core/async-task-system/index.js';
import { SubAgent } from '../../src/core/subagent/agent.js';
import { NoopStreamWriter, NoopAuditWriter } from '../../src/core/subagent/noop-writers.js';
import { createDialogStore } from '../../src/foundation/dialog-store/index.js';
import { IGNORE_PATTERN, isFileNotFound } from '../../src/foundation/fs/index.js';
import { NoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { ToolRegistryImpl } from '../../src/foundation/tools/registry.js';
import { decodeInbox, writeInboxAsync } from '../../src/foundation/messaging/index.js';
import type { LLMResponse } from '../../src/foundation/llm-provider/types.js';
import type { LLMOrchestrator, LLMStreamChunk } from '../../src/foundation/llm-orchestrator/index.js';
import { TASK_AUDIT_EVENTS } from '../../src/core/async-task-system/audit-events.js';

import { SUBAGENT_AUDIT_EVENTS } from '../../src/core/subagent/audit-events.js';
import { TEST_LLM_TIMEOUT_MS, SUBAGENT_DEFAULT_TIMEOUT_MS, SUBAGENT_WAIT_TIMEOUT_MS, SUBAGENT_LONG_TIMEOUT_MS } from '../helpers/test-timeouts.js';
import { SUBAGENT_TIMEOUT_MS } from '../../src/core/subagent/index.js';
import { makeAudit, makeMockAudit, waitForAuditEvent, waitForNextAuditEvent } from '../helpers/audit.js';
import { createTestTaskSystem, createMockWatcherFactory } from '../helpers/task-system.js';
import { waitFor } from '../helpers/wait-for.js';
import { waitForAnyFile } from '../helpers/wait-for-file.js';
import { makeTestPreparedSubagentInput } from '../helpers/agent-access.js';

// Immediate shutdown forces the timeout path without a real wait.
const IMMEDIATE_SHUTDOWN_TIMEOUT_MS = 1;
// Bounded inbox delivery wait shared by timeout and fallback scenarios.
const INBOX_DELIVERY_BUDGET_MS = 15_000;

/**
 * Convert LLMResponse to stream chunks for mock
 */
async function* responseToStreamChunks(response: LLMResponse): AsyncIterableIterator<LLMStreamChunk> {
  for (const block of response.content) {
    if (block.type === 'text') {
      yield { type: 'text_delta', delta: (block as { text: string }).text };
    } else if (block.type === 'tool_use') {
      const toolBlock = block as { id: string; name: string; input: unknown };
      yield {
        type: 'tool_use_start',
        toolUse: { id: toolBlock.id, name: toolBlock.name, partialInput: '' },
      };
      yield {
        type: 'tool_use_delta',
        toolUse: { id: '', name: '', partialInput: JSON.stringify(toolBlock.input) },
      };
    }
  }
  yield { type: 'done' };
}

function createMockLLM(responses: LLMResponse[]): LLMOrchestrator {
  let index = 0;
  const callMock = vi.fn(async () => {
    const response = responses[index++] || responses[responses.length - 1];
    return response;
  });
  return {
    call: callMock,
    stream: vi.fn((...args: unknown[]) => {
      // 复用 call mock 的返回值，转换为 stream chunks
      const result = callMock(...args);
      if (result instanceof Promise) {
        return (async function* () {
          const response = await result;
          yield* responseToStreamChunks(response as LLMResponse);
        })();
      }
      return responseToStreamChunks(result as LLMResponse);
    }),
    close: vi.fn(),
    healthCheck: vi.fn().mockResolvedValue(true),
    getProviderInfo: vi.fn().mockReturnValue({ name: 'mock', model: 'test', isFallback: false }),
  } as unknown as LLMOrchestrator;
}

/**
 * Create a mock LLM that never resolves - useful for keeping tasks in running state
 */
function createHangingMockLLM(): LLMOrchestrator {
  async function* hangingStream(signal?: AbortSignal): AsyncIterableIterator<LLMStreamChunk> {
    await new Promise<void>((_, reject) => {
      if (signal?.aborted) return reject(new Error('Aborted'));
      signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
    });
    yield { type: 'done' };
  }

  return {
    call: vi.fn(({ signal } = {}) => new Promise((_, reject) => {
      if (signal?.aborted) return reject(new Error('Aborted'));
      signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
    })),
    stream: vi.fn((opts: { signal?: AbortSignal } = {}) => hangingStream(opts?.signal)),
    close: vi.fn(),
    healthCheck: vi.fn().mockResolvedValue(true),
    getProviderInfo: vi.fn().mockReturnValue({ name: 'mock', model: 'test', isFallback: false }),
  } as unknown as LLMOrchestrator;
}

/**
 * Create a mock LLM that aborts when signal is triggered - for timeout testing
 *
 * Difference from createHangingMockLLM: call() deliberately ignores signal, so
 * the executor-driven timeout is the only path that can break the hang.
 */
function createAbortableHangingMockLLM(onStreamEntered?: () => void): LLMOrchestrator {
  async function* hangingStream(signal?: AbortSignal): AsyncIterableIterator<LLMStreamChunk> {
    await new Promise<void>((_, reject) => {
      if (signal?.aborted) {
        reject(new Error('Aborted'));
        return;
      }
      signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      onStreamEntered?.();
    });
    yield { type: 'done' };
  }
  
  return {
    call: vi.fn(() => new Promise(() => {})),
    stream: vi.fn((opts: { signal?: AbortSignal }) => hangingStream(opts?.signal)),
    close: vi.fn(),
    healthCheck: vi.fn().mockResolvedValue(true),
    getProviderInfo: vi.fn().mockReturnValue({ name: 'mock', model: 'test', isFallback: false }),
  } as unknown as LLMOrchestrator;
}

async function shutdownWithVirtualGrace(system: AsyncTaskSystem): Promise<TaskLifecycleOutcome> {
  // phase 1310: 放弃 fake timers，改为真实 timer 跑 shutdown(1)。
  // 原 fake-timer 方案在并发全量跑时会冻结飞行中的真实 timer（如 watcher close、
  // abort 传播链中的在途 setTimeout），导致 case 偶发 15s testTimeout。
  // 真实 timer 下 1ms shutdown timeout + 1000ms drain grace ≈ 1s，在 15s 预算内。
  return system.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
}

describe('Task System + SubAgent', () => {

  describe('AsyncTaskSystem', () => {
    test('should schedule subagent and return taskId', async ({ ctx }) => {
      // Recreate with hanging LLM so task stays in running state for verification
      await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
      ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, makeAudit().audit, createHangingMockLLM(), { createWatcher: ctx.createWatcher }));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();
      
      const taskId = await ctx.taskSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'Test task',
        timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
        maxSteps: 10,
        parentClawId: 'parent-claw',
      });
      const fullTaskId = ctx.taskSystem.resolveFullTaskId(taskId);

      expect(taskId).toBeDefined();
      expect(typeof taskId).toBe('string');
      expect(taskId.length).toBe(8);

      // Wait for dispatch to move from pending to running (file on disk)
      await waitFor(() => ctx.mockFs.exists(`tasks/queues/running/${fullTaskId}.json`));

      // Check task is tracked in running list（phase 1863 AT-D13：磁盘派生视图）
      expect((await ctx.taskSystem.listRunning()).map(v => v.id)).toContain(taskId);
    });

    test('should pass subagent task through watcher → ingest → dispatch chain (phase163)', async ({ ctx }) => {
      // Generous watcher-to-dispatch propagation budget.
      const WATCHER_DISPATCH_BUDGET_MS = 10_000;
      await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
      ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, makeAudit().audit, createHangingMockLLM(), { createWatcher: ctx.createWatcher }));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();

      const taskId = await ctx.taskSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'watcher chain probe',
        timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
        maxSteps: 5,
        parentClawId: 'parent-claw',
      });
      const fullTaskId = ctx.taskSystem.resolveFullTaskId(taskId);

      // 1. persistence fullId 必须已落盘；快速 watcher 可在断言前先移到 running。
      const pendingAtReturn = await ctx.mockFs.exists(`tasks/queues/pending/${fullTaskId}.json`);
      const runningAtReturn = await ctx.mockFs.exists(`tasks/queues/running/${fullTaskId}.json`);
      expect(pendingAtReturn || runningAtReturn).toBe(true);

      // 2. watcher → ingest → dispatch moves it to running/ (async, generous budget)
      await waitFor(async () => {
        return await ctx.mockFs.exists(`tasks/queues/running/${fullTaskId}.json`);
      }, WATCHER_DISPATCH_BUDGET_MS); // was 3000

      // 3. pending/ file has been moved away
      expect(await ctx.mockFs.exists(`tasks/queues/pending/${fullTaskId}.json`)).toBe(false);
      expect(await ctx.mockFs.exists(`tasks/queues/running/${fullTaskId}.json`)).toBe(true);

      // 4. listRunning reflects state using shortIds（phase 1863 AT-D13：磁盘派生视图）
      expect((await ctx.taskSystem.listRunning()).map(v => v.id)).toContain(taskId);
    });

    test('should move task to done when completed', async ({ ctx }) => {
      // Recreate with mock LLM that returns quickly
      await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
      const { audit, events, emitter } = makeAudit();
      ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, audit, createMockLLM([{
        content: [{ type: 'text', text: 'Task result' }],
        stop_reason: 'end_turn',
      }]), { createWatcher: ctx.createWatcher }));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();

      const taskId = await ctx.taskSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'Simple task',
        timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
        maxSteps: 5,
        parentClawId: 'parent-claw',
      });
      const fullTaskId = ctx.taskSystem.resolveFullTaskId(taskId);

      // Wait for TASK_COMPLETED audit event (phase 1143 — was waitFor fs poll, flaky)
      await waitForAuditEvent(emitter, events, TASK_AUDIT_EVENTS.TASK_COMPLETED);

      // Allow brief fs flush after audit event (R1: emit may slightly precede writeAtomic).
      // Budget derive: typical fs.move on local tmpfs ~5ms × CI safety (×200) = 1000ms.
      const POST_AUDIT_FS_FLUSH_BUDGET_MS = 1000;
      await waitFor(() => ctx.mockFs.exists(`tasks/queues/done/${fullTaskId}.json`), POST_AUDIT_FS_FLUSH_BUDGET_MS);

      // Task should be moved to done
      const doneExists = await ctx.mockFs.exists(`tasks/queues/done/${fullTaskId}.json`);
      expect(doneExists).toBe(true);

      // Running file should not exist
      const runningExists = await ctx.mockFs.exists(`tasks/queues/running/${fullTaskId}.json`);
      expect(runningExists).toBe(false);

      // phase 805: runSubagent 不再创建 tasks/subagents/<id>/ orphan empty dir
      // (sub-3 fix: 该 dir 0 业务用途，line 77 derive 后仅 ensureDir 无 fs 写入)
    });

    test('should deliver subagent result to inbox/pending/*.md (bypass transport)', async ({ ctx }) => {
      await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
      const { audit, events, emitter } = makeAudit();
      ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, audit, createMockLLM([{
        content: [{ type: 'text', text: 'Subagent output' }],
        stop_reason: 'end_turn',
      }]), { createWatcher: ctx.createWatcher }));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();

      const taskId = await ctx.taskSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'Deliver result',
        timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
        maxSteps: 5,
        parentClawId: 'motion',
      });
      const fullTaskId = ctx.taskSystem.resolveFullTaskId(taskId);

      // Wait for TASK_COMPLETED instead of polling inbox (phase 779 Step C)
      await waitForAuditEvent(emitter, events, TASK_AUDIT_EVENTS.TASK_COMPLETED);

      const inboxDir = path.join(ctx.tempDir, 'inbox', 'pending');

      // R1: TASK_COMPLETED means the execution result is durably committed; the
      // owner packet/driver sends it asynchronously. done != delivered, so wait
      // for the real inbox write instead of racing the driver. Atomic writes
      // expose `.tmp_<uuid>` in the same directory while renaming; the inbox
      // reader skips that prefix (inbox-reader.ts drain/peek), so the test uses
      // the same documented visibility boundary instead of treating a temp file
      // as a message.
      await waitFor(async () => {
        const files = (await fs.readdir(inboxDir).catch(() => [] as string[]))
          .filter(name => !name.startsWith(IGNORE_PATTERN));
        return files.length > 0;
      });
      const inboxFiles = (await fs.readdir(inboxDir).catch(() => [] as string[]))
        .filter(name => !name.startsWith(IGNORE_PATTERN));
      expect(inboxFiles.length).toBeGreaterThan(0);
      expect(inboxFiles.every((f: string) => f.endsWith('.md'))).toBe(true);

      // Parse the message and verify frontmatter (phase 259: use static fs at top)
      const content = await fs.readFile(path.join(inboxDir, inboxFiles[0]), 'utf-8');
      expect(content).toContain('from: "system"');
      expect(content).toContain('to: "motion"');
      expect(content).toContain(`"taskId":"${taskId}"`);
      expect(content).toContain(`"fullTaskId":"${fullTaskId}"`);
      // R1 packet inline item carries the completed result; it no longer points
      // at exec's private result.txt path.
      expect(content).toContain('"result":"Subagent output"');
      expect(content).not.toContain('result.txt');
    });

    test('should cancel task', async ({ ctx }) => {
      const entered = barrier();
      const aborted = barrier();
      const release = barrier();
      async function* slowStream(signal?: AbortSignal): AsyncIterableIterator<LLMStreamChunk> {
        if (signal?.aborted) aborted.resolve();
        else signal?.addEventListener('abort', () => aborted.resolve(), { once: true });
        entered.resolve();
        await release.promise;
        yield { type: 'done' };
      }

      await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
      // phase 381: capture emitter、用 TASK_STARTED audit event 替原 listRunning polling
      const { audit: testAudit } = makeAudit();
      ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, testAudit, {
        call: vi.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'Completed' }],
          stop_reason: 'end_turn',
        }),
        stream: vi.fn((opts: { signal?: AbortSignal }) => slowStream(opts.signal)),
        close: vi.fn(),
        healthCheck: vi.fn().mockResolvedValue(true),
        getProviderInfo: vi.fn().mockReturnValue({ name: 'mock', model: 'test', isFallback: false }),
      } as unknown as LLMOrchestrator, { createWatcher: ctx.createWatcher }));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();

      const taskId = await ctx.taskSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'Long running task',
        timeoutMs: SUBAGENT_TIMEOUT_MS,  // phase 1159: 用 src 真常量替 magic 300000
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_TIMEOUT_MS) },
        maxSteps: 10,
        parentClawId: 'parent-claw',
      });

      await entered.promise;
      const fullTaskId = ctx.taskSystem.resolveFullTaskId(taskId);
      expect((await ctx.taskSystem.listRunning()).map(v => v.id)).toContain(taskId);
      try {
        const cancelP = ctx.taskSystem.cancel(taskId);
        // Cancellation persists asynchronously; release only after the real abort arrives.
        await aborted.promise;
        release.resolve();
        await cancelP;
        expect((await ctx.taskSystem.listRunning()).map(v => v.id)).not.toContain(taskId);
        expect(await ctx.mockFs.exists(`tasks/queues/running/${fullTaskId}.json`)).toBe(false);
      } finally {
        release.resolve();
      }
    });

    test('should write task_completed event to audit on subagent success', async ({ ctx }) => {
      await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
      const { audit, events, emitter } = makeAudit();
      ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, audit, createMockLLM([{
        content: [{ type: 'text', text: 'task done' }],
        stop_reason: 'end_turn',
      }]), { createWatcher: ctx.createWatcher }));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();

      const taskId = await ctx.taskSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'Simple task',
        timeoutMs: TEST_LLM_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', TEST_LLM_TIMEOUT_MS) },
        maxSteps: 5,
        parentClawId: 'test-claw',
      });

      // Subscribe to TASK_COMPLETED instead of polling events array (phase 779 Step C)
      await waitForAuditEvent(emitter, events, TASK_AUDIT_EVENTS.TASK_COMPLETED);

      // Partial match: only assert event presence + key fields (phase 779 Step D / B.flaky-10)
      expect(events).toEqual(
        expect.arrayContaining([
          expect.arrayContaining([
            TASK_AUDIT_EVENTS.TASK_COMPLETED,
            expect.stringContaining('shortTaskId='),
          ]),
        ])
      );
    });

    test('should write task_completed err to audit when subagent times out', async ({ ctx }) => {
      const NOMINAL_SUBAGENT_TIMEOUT_MS = 10_000;
      await ctx.taskSystem.requestShutdown().completion;
      const { audit, events, emitter } = makeAudit();
      const streamEntered = barrier();
      ctx.replaceTaskSystem(createTestTaskSystem(
        ctx.tempDir,
        ctx.mockFs,
        audit,
        createAbortableHangingMockLLM(() => streamEntered.resolve()),
        { createWatcher: ctx.createWatcher },
      ));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await ctx.taskSystem.scheduleSubAgent({
          kind: 'subagent',
          mode: 'standard',
          intent: 'This will time out',
          timeoutMs: NOMINAL_SUBAGENT_TIMEOUT_MS,
          executionInput: {
            schema_version: 1,
            input: makeTestPreparedSubagentInput('test task', NOMINAL_SUBAGENT_TIMEOUT_MS),
          },
          maxSteps: 5,
          parentClawId: 'test-claw',
        });

        await streamEntered.promise;
        await vi.advanceTimersByTimeAsync(NOMINAL_SUBAGENT_TIMEOUT_MS);
      } finally {
        vi.useRealTimers();
      }

      // 等待超时触发 + 任务完成 + inbox 写入
      await waitForAnyFile(path.join(ctx.tempDir, 'inbox', 'pending'), (f) => f.endsWith('.md'), INBOX_DELIVERY_BUDGET_MS);

      // inbox 中有 is_error: true 的消息（验证 executeTask catch 被执行）
      const inboxDir = path.join(ctx.tempDir, 'inbox', 'pending');
      const inboxFiles = await fs.readdir(inboxDir).catch(() => [] as string[]);
      const mdFiles = inboxFiles.filter((f: string) => f.endsWith('.md'));
      expect(mdFiles.length).toBeGreaterThan(0);
      const inboxContent = await fs.readFile(path.join(inboxDir, mdFiles[0]), 'utf-8');
      expect(inboxContent).toContain('"is_error":true');

      // phase 789: sendResult 末尾写 SENT_MARKER 引入额外 async 延迟，
      // 显式等待 task_completed 避免 race（与 phase 779 Step C 同型）
      await waitForAuditEvent(emitter, events, TASK_AUDIT_EVENTS.TASK_COMPLETED);

      // audit 中应有 task_completed err 事件
      // phase 706: src raw 'err' 加 'status=' prefix
      expect(events).toEqual(
        expect.arrayContaining([
          expect.arrayContaining([
            'task_completed',
            expect.stringContaining('shortTaskId='),
            'status=err',
            expect.stringMatching(/^elapsed_ms=\d+$/),
          ]),
        ])
      );

      // phase 805: runSubagent 不再创建 tasks/subagents/<id>/ orphan empty dir (sub-3 fix)
    });

    test('retries the same reference packet without re-executing or changing the result', async ({ ctx }) => {
      await ctx.taskSystem.requestShutdown().completion;
      const { audit } = makeAudit();
      const attempts: Array<Record<string, unknown>> = [];
      // Subagent final-text projection trims surrounding whitespace. Use a
      // fixture without a trailing space so the expected value is the exact
      // final result, not a raw-vs-projected mismatch.
      const largeText = 'large result '.repeat(3_999) + 'large result';
      const sender = async (...args: Parameters<typeof writeInboxAsync>) => {
        const body = JSON.parse(args[2].content) as Record<string, unknown>;
        attempts.push(body);
        if (attempts.length === 1) throw new Error('reference delivery rejected by fixture');
        await writeInboxAsync(...args);
      };
      const patchedFs = new NoFsyncFileSystem({ baseDir: ctx.tempDir });
      const { factory: patchedWatcher } = createMockWatcherFactory(patchedFs);
      const failSystem = createTestTaskSystem(ctx.tempDir, patchedFs, audit, createMockLLM([{
        content: [{ type: 'text', text: largeText }],
        stop_reason: 'end_turn',
      }]), { createWatcher: patchedWatcher, writeInboxAsync: sender as never });
      ctx.replaceTaskSystem(failSystem);
      await failSystem.initialize();
      await failSystem.startDispatch();

      const taskId = await failSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'test reference retry',
        timeoutMs: SUBAGENT_LONG_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_LONG_TIMEOUT_MS) },
        maxSteps: 5,
        parentClawId: 'test-claw',
      });
      const fullTaskId = failSystem.resolveFullTaskId(taskId);
      await waitFor(() => patchedFs.exists(`tasks/queues/done/${fullTaskId}.json`));
      await waitFor(() => attempts.length >= 2);

      // R1/D04: every retry reuses the same frozen packet bytes. A failed
      // reference send does not switch to inline and never re-runs the result.
      expect(attempts).toHaveLength(2);
      expect(attempts[0].resultRef).toEqual(expect.any(String));
      expect(attempts[1].resultRef).toBe(attempts[0].resultRef);
      expect(attempts[1]).toEqual(attempts[0]);
      const record = JSON.parse(await patchedFs.read(
        `tasks/queues/results/${fullTaskId}/result-envelope.json`,
      ));
      expect(record).toMatchObject({ schema_version: 2, terminal: 'done', disposition: 'returned' });
      expect(record.result.content).toBe(largeText);
    });

    test('move failure preserves pending work and original error; retry executes once without a fabricated result', async ({ ctx }) => {
      const patchedFs = new NoFsyncFileSystem({ baseDir: ctx.tempDir });
      const originalMove = patchedFs.move.bind(patchedFs);
      const moveError = new Error('Simulated move failure');
      let failMove = true;
      const moveObserved = barrier();
      patchedFs.move = async (from: string, to: string) => {
        if (failMove && from.startsWith('tasks/queues/pending/') && to.startsWith('tasks/queues/running/')) {
          moveObserved.resolve();
          throw moveError;
        }
        return originalMove(from, to);
      };

      const { audit, events } = makeAudit();
      await ctx.taskSystem.requestShutdown().completion;
      const { factory: patchedWatcher } = createMockWatcherFactory(patchedFs);
      const llm = createMockLLM([{
        content: [{ type: 'text', text: 'done' }],
        stop_reason: 'end_turn',
      }]);
      const failSystem = createTestTaskSystem(ctx.tempDir, patchedFs, audit, llm, { createWatcher: patchedWatcher });
      ctx.replaceTaskSystem(failSystem);
      await failSystem.initialize();
      await failSystem.startDispatch();

      const taskId = await failSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'test move failure',
        timeoutMs: SUBAGENT_LONG_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_LONG_TIMEOUT_MS) },
        maxSteps: 5,
        parentClawId: 'test-claw',
      });

      await moveObserved.promise;
      const fullId = failSystem.resolveFullTaskId(taskId)!;
      await vi.waitFor(() => expect(events.some(row => row.some(col => String(col).includes(moveError.message)))).toBe(true));
      expect(await patchedFs.exists(`tasks/queues/pending/${fullId}.json`)).toBe(true);
      expect(llm.stream).not.toHaveBeenCalled();
      expect(await patchedFs.exists(`tasks/queues/results/${fullId}/result-envelope.json`)).toBe(false);
      const inboxDir = path.join(ctx.tempDir, 'inbox', 'pending');
      const pendingMessages = await fs.readdir(inboxDir).catch(error => {
        if (isFileNotFound(error)) return [];
        throw error;
      });
      expect(pendingMessages.filter(name => name.endsWith('.md'))).toEqual([]);
      failMove = false;
      // Simulate restart after the failed dispatch: the same task is recovered, not rescheduled.
      await failSystem.requestShutdown().completion;
      const recovered = createTestTaskSystem(ctx.tempDir, patchedFs, audit, llm, { createWatcher: patchedWatcher });
      ctx.replaceTaskSystem(recovered);
      await recovered.initialize();
      await recovered.startDispatch();
      const inboxName = await waitForAnyFile(inboxDir, file => file.endsWith('.md'), INBOX_DELIVERY_BUDGET_MS);
      const message = decodeInbox(await fs.readFile(path.join(inboxDir, inboxName), 'utf8'));
      const body = JSON.parse(message.content) as Record<string, unknown>;
      expect(message.type).toBe('task_result');
      expect(body).toMatchObject({ fullTaskId: fullId, is_error: false });
      expect(body.result).toBe('done');
      expect(llm.stream).toHaveBeenCalledTimes(1);
    });

    test('should write TASK_SHUTDOWN_TIMEOUT audit event when shutdown times out', async ({ ctx }) => {
      await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
      const { audit, events, emitter } = makeAudit();
      const entered = barrier();
      const release = barrier();
      const llm = createHangingMockLLM();
      vi.mocked(llm.stream).mockImplementation(async function* () {
        entered.resolve();
        await release.promise; // Deliberately ignores abort until the test releases the real owner.
        yield { type: 'done' };
      });
      ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, audit, llm, { createWatcher: ctx.createWatcher }));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();

      const taskId = await ctx.taskSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'Hanging task',
        timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
        maxSteps: 5,
        parentClawId: 'test-claw',
      });

      await entered.promise;
      try {
        const outcome = await shutdownWithVirtualGrace(ctx.taskSystem);
        expect(outcome.kind).toBe('timed_out');
        await waitForAuditEvent(emitter, events, TASK_AUDIT_EVENTS.SHUTDOWN_TIMEOUT);
        expect(events).toEqual(expect.arrayContaining([
          expect.arrayContaining([TASK_AUDIT_EVENTS.SHUTDOWN_TIMEOUT]),
        ]));
      } finally {
        release.resolve();
        await ctx.taskSystem.requestShutdown().completion;
      }
    });

    test('should not throw when shutdown times out with null auditWriter', async ({ ctx }) => {
      await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
      ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, { write: () => {} } as any, createHangingMockLLM(), { createWatcher: ctx.createWatcher }));
      await ctx.taskSystem.initialize();
      await ctx.taskSystem.startDispatch();

      const taskId = await ctx.taskSystem.scheduleSubAgent({
        kind: 'subagent',
        mode: 'standard',
        intent: 'Hanging task',
        timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
        maxSteps: 5,
        parentClawId: 'test-claw',
      });

      // Wait for task to be dispatched to running
      await waitFor(async () => (await ctx.taskSystem.listRunning()).map(v => v.id).includes(taskId));

      // Should not throw even with null auditWriter
      await expect(shutdownWithVirtualGrace(ctx.taskSystem)).resolves.not.toThrow();
    });

    describe('addPostProcessor / postProcessor field', () => {
      test('should throw when registering duplicate name', ({ ctx }) => {
        // phase 1863 (AT-D4)：装配窗口=initialize 前——fixture 实例已 initialize，
        // 此处用未 initialize 的 fresh 实例核重复注册语义。
        const fresh = createTestTaskSystem(ctx.tempDir, ctx.mockFs, makeAudit().audit, undefined, { createWatcher: ctx.createWatcher });
        const mockProcessor = vi.fn();
        fresh.addPostProcessor('test-proc', mockProcessor as any);
        expect(() => fresh.addPostProcessor('test-proc', mockProcessor as any)).toThrow(
          'PostProcessor "test-proc" already registered',
        );
      });

      test('should call postProcessor on success path', async ({ ctx }) => {
        await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
        const { audit, events, emitter } = makeAudit();
        const mockProcessor = vi.fn().mockResolvedValue({ schema_version: 1, content: 'transformed-result', isError: false });
        ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, audit, createMockLLM([{
          content: [{ type: 'text', text: 'raw result' }],
          stop_reason: 'end_turn',
        }]), { createWatcher: ctx.createWatcher }));
        ctx.taskSystem.addPostProcessor('test-proc', mockProcessor as any);
        await ctx.taskSystem.initialize();
        await ctx.taskSystem.startDispatch();

        await ctx.taskSystem.scheduleSubAgent({
          kind: 'subagent',
            mode: 'standard',
          intent: 'Test postProcessor',
          timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
          executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
          maxSteps: 5,
          parentClawId: 'motion',
          postProcessor: 'test-proc',
        });

        // TASK_COMPLETED 在 subagent-executor.ts sendResult 之后 emit，
        // 是 inbox 文件写入的因果后置单调信号（取代 polling inbox 目录）。
        await waitForAuditEvent(emitter, events, TASK_AUDIT_EVENTS.TASK_COMPLETED);
        const inboxDir = path.join(ctx.tempDir, 'inbox', 'pending');

        expect(mockProcessor).toHaveBeenCalledTimes(1);
        const callArgs = mockProcessor.mock.calls[0];
        expect(callArgs[0]).toEqual({ content: 'raw result', sourceIsError: false });
        expect(callArgs[1]).toMatchObject({ id: expect.any(String), kind: 'subagent' });
        expect(callArgs[2]).toBe(ctx.mockFs); // fs
        expect(callArgs[3]).toBe(audit); // audit

        // The v2 packet may be sent just after TASK_COMPLETED; wait for the
        // owner/driver delivery instead of racing the inbox directory.
        await waitFor(async () => {
          const files = await fs.readdir(inboxDir).catch(() => [] as string[]);
          return files.some(f => f.endsWith('.md'));
        });
        const inboxFiles = await fs.readdir(inboxDir).catch(() => [] as string[]);
        const mdFiles = (inboxFiles as string[]).filter(f => f.endsWith('.md'));
        const content = await fs.readFile(path.join(inboxDir, mdFiles[0]), 'utf-8');
        expect(content).toContain('"result":"transformed-result"');
      });

      test('should call postProcessor on error path with isError=true', async ({ ctx }) => {
        await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
        const { audit, events } = makeAudit();
        const mockProcessor = vi.fn().mockResolvedValue({ schema_version: 1, content: 'error-transformed', isError: true });

        // Deferred Promise for postProcessor invocation (replaces polling waitFor)
        let resolvePostProcessor!: (isError: boolean) => void;
        const postProcessorCalled = new Promise<boolean>((resolve) => {
          resolvePostProcessor = resolve;
        });
        const capturingProcessor = vi.fn().mockImplementation((...args: any[]) => {
          resolvePostProcessor(args[0].sourceIsError); // sourceIsError is on the input object
          return mockProcessor(...args);
        });

        // Use empty-object LLM so subagent.run() throws immediately (call is undefined)
        ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, audit, undefined, { createWatcher: ctx.createWatcher }));
        ctx.taskSystem.addPostProcessor('test-proc-err', capturingProcessor as any);
        await ctx.taskSystem.initialize();
        await ctx.taskSystem.startDispatch();

        const taskId = await ctx.taskSystem.scheduleSubAgent({
          kind: 'subagent',
            mode: 'standard',
          intent: 'Test error path',
          timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
          executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
          maxSteps: 5,
          parentClawId: 'motion',
          postProcessor: 'test-proc-err',
        });

        // Wait for postProcessor to be called via Deferred Promise
        const isError = await postProcessorCalled;
        expect(isError).toBe(true);

        expect(mockProcessor).toHaveBeenCalledTimes(1);
        const callArgs = mockProcessor.mock.calls[0];
        expect(callArgs[0].sourceIsError).toBe(true); // isError
      });

      test('should audit when postProcessor name not found in registry', async ({ ctx }) => {
        await ctx.taskSystem.shutdown(IMMEDIATE_SHUTDOWN_TIMEOUT_MS);
        const { audit, events, emitter } = makeAudit();
        ctx.replaceTaskSystem(createTestTaskSystem(ctx.tempDir, ctx.mockFs, audit, createMockLLM([{
          content: [{ type: 'text', text: 'raw result' }],
          stop_reason: 'end_turn',
        }]), { createWatcher: ctx.createWatcher }));
        await ctx.taskSystem.initialize();
        await ctx.taskSystem.startDispatch();

        const taskId = await ctx.taskSystem.scheduleSubAgent({
          kind: 'subagent',
            mode: 'standard',
          intent: 'Test missing postProcessor',
          timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
          executionInput: { schema_version: 1, input: makeTestPreparedSubagentInput('test task', SUBAGENT_DEFAULT_TIMEOUT_MS) },
          maxSteps: 5,
          parentClawId: 'motion',
          postProcessor: 'non-existent-proc',
        });

        await waitForAuditEvent(emitter, events, TASK_AUDIT_EVENTS.HANDLER_FAILED);

        expect(events).toEqual(
          expect.arrayContaining([
            expect.arrayContaining([TASK_AUDIT_EVENTS.HANDLER_FAILED, 'context=postProcessor_not_found']),
          ]),
        );
      });
    });


  });
});
