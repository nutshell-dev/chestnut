/**
 * Phase 2296 Step F: ordinary tool and subagent producers enter the v2
 * completion contract without any delivery send in the execution control flow.
 *
 * Real NoFsyncFileSystem + real completion committer. A send spy proves the producer
 * never sends; directory position and the v2 envelope prove the final consumer
 * state. Execution retries remain execution-owner behavior.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  POST_PROCESS_INPUT_FILE,
} from '../../../src/core/async-task-system/dirs.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import type { SubAgentTask, ToolTask } from '../../../src/core/async-task-system/types.js';
import { executeToolTask } from '../../../src/core/async-task-system/tool-executor.js';
import { executeSubAgentTask } from '../../../src/core/async-task-system/subagent-executor.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import {
  createUnifiedCompletionPort,
  type UnifiedCompletionPort,
} from '../../../src/core/async-task-system/unified-producer.js';
import { makePreparedInputStore, makeTaskExecutionStub } from '../../helpers/task-system.js';
import { SUBAGENT_LONG_TIMEOUT_MS } from '../../helpers/test-timeouts.js';
import type { PostProcessor } from '../../../src/core/async-task-system/post-processors/types.js';

function makeAudit(): AuditLog {
  return {
    write: () => { /* no-op */ },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
}

const TOOL_ID = '550e8401-e29b-41d4-a716-446655440401';
const SUB_ID = '550e8401-e29b-41d4-a716-446655440402';

function toolTask(overrides: Partial<ToolTask> = {}): ToolTask {
  return {
    kind: 'tool',
    id: makeFullTaskId(TOOL_ID),
    shortId: makeShortTaskId(TOOL_ID.slice(0, 8)),
    toolName: 'exec',
    args: { command: 'false' },
    parentClawDir: '/tmp/claw',
    parentClawId: 'parent-claw',
    createdAt: '2026-12-02T00:00:00.000Z',
    isIdempotent: false,
    maxRetries: 0,
    retryCount: 0,
    completionProtocol: 2,
    deliveryMode: 'inbox',
    ...overrides,
  };
}


function subagentTask(overrides: Partial<SubAgentTask> = {}): SubAgentTask {
  return {
    kind: 'subagent',
    id: makeFullTaskId(SUB_ID),
    shortId: makeShortTaskId(SUB_ID.slice(0, 8)),
    intent: 'producer test',
    timeoutMs: SUBAGENT_LONG_TIMEOUT_MS,
    parentClawId: 'parent-claw',
    createdAt: '2026-12-02T00:00:00.000Z',
    postProcessor: 'gate',
    completionProtocol: 2,
    deliveryMode: 'inbox',
    ...overrides,
  };
}

describe('Phase 2296 Step F: unified producers', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;
  let audit: AuditLog;
  let port: UnifiedCompletionPort;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-producers-');
    clawDir = path.join(tmpDir, 'claw');
    for (const dir of [TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR]) {
      fs.mkdirSync(path.join(clawDir, dir), { recursive: true });
    }
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
    audit = makeAudit();
    port = createUnifiedCompletionPort({ fs: nodeFs, now: () => '2026-12-02T01:00:00.000Z' });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function seed(task: ToolTask | SubAgentTask): void {
    fs.writeFileSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${task.id}.json`), JSON.stringify(task, null, 2));
  }

  it('commits a normal tool return (including success:false) as done with full metadata', async () => {
    const task = toolTask();
    seed(task);
    const send = vi.fn(async () => undefined);
    const moveDone = vi.fn(async () => undefined);
    const result = {
      success: false,
      content: 'Command exited with code 7.\nboom',
      error: 'nonzero exit',
      metadata: {
        exitCode: 7,
        classification: 'nonzero_exit',
        output: { ownerBounded: true as const, artifact: { kind: 'file', path: 'out.txt' } },
        filesAffected: ['a.txt'],
      },
    };

    await executeToolTask(task, async () => result, new AbortController().signal, {
      fs: nodeFs,
      auditWriter: audit,
      retryBaseDelayMs: 1,
      moveTaskToDone: moveDone,
      moveTaskToFailed: vi.fn(async () => undefined),
      sendToolResult: send,
      sendFallbackResult: send,
      unifiedCompletion: port,
    });

    expect(send).not.toHaveBeenCalled();
    expect(moveDone).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${task.id}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${task.id}.json`))).toBe(false);

    const record = await readTaskCompletionRecord(nodeFs, task.id);
    expect(record).toMatchObject({
      schema_version: 2,
      terminal: 'done',
      disposition: 'returned',
      delivery: 'inbox',
      result: {
        content: result.content,
        is_error: true,
        error: 'nonzero exit',
        metadata: result.metadata,
      },
    });
  });

  it('keeps empty content and subagent/toolName identity boundaries', async () => {
    const task = toolTask({ toolName: 'read' });
    seed(task);
    await executeToolTask(task, async () => ({ success: true, content: '' }), new AbortController().signal, {
      fs: nodeFs,
      auditWriter: audit,
      retryBaseDelayMs: 1,
      moveTaskToDone: vi.fn(async () => undefined),
      moveTaskToFailed: vi.fn(async () => undefined),
      unifiedCompletion: port,
    });
    const record = await readTaskCompletionRecord(nodeFs, task.id);
    expect(record?.result.content).toBe('');
    expect(record?.result.is_error).toBe(false);
    expect(record?.terminal).toBe('done');
  });

  it('does not retry a successful callback when completion submission throws', async () => {
    const task = toolTask({ isIdempotent: true, maxRetries: 2 });
    seed(task);
    const callback = vi.fn(async () => ({ success: true, content: 'business result' }));
    const failure = new Error('completion infrastructure failed');
    const commit = vi.fn(async () => { throw failure; });
    await expect(executeToolTask(task, callback, new AbortController().signal, {
      fs: nodeFs, auditWriter: audit, retryBaseDelayMs: 1,
      moveTaskToDone: vi.fn(), moveTaskToFailed: vi.fn(),
      unifiedCompletion: { commit },
    })).rejects.toBe(failure);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]?.[1]).toEqual({ content: 'business result', isError: false });
    expect(task.retryCount).toBe(0);
  });

  it('commits an execution-owner failure as failed after execution retries, with the original error', async () => {
    const task = toolTask({ isIdempotent: true, maxRetries: 2, retryCount: 0 });
    seed(task);
    const callback = vi.fn(async () => { throw new Error('spawn ENOENT'); });
    const send = vi.fn(async () => undefined);

    await executeToolTask(task, callback, new AbortController().signal, {
      fs: nodeFs,
      auditWriter: audit,
      retryBaseDelayMs: 1,
      moveTaskToDone: vi.fn(async () => undefined),
      moveTaskToFailed: vi.fn(async () => undefined),
      sendToolResult: send,
      sendFallbackResult: send,
      unifiedCompletion: port,
    });

    expect(callback).toHaveBeenCalledTimes(3);
    expect(send).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_FAILED_DIR, `${task.id}.json`))).toBe(true);
    const record = await readTaskCompletionRecord(nodeFs, task.id);
    expect(record?.terminal).toBe('failed');
    expect(record?.disposition).toBe('execution_failed');
    expect(record?.result.is_error).toBe(true);
    expect(record?.result.content).toContain('after 2 retries');
    expect(record?.result.error).toBe('spawn ENOENT');
  });

  it('commits the post-processor result once and never sends from the subagent executor', async () => {
    const task = subagentTask();
    seed(task);
    const processor = vi.fn(async () => ({
      schema_version: 1 as const,
      content: 'processed business result',
      isError: false,
      metadata: { k: 'v' },
    }));
    const deliver = vi.fn(async () => ({ kind: 'delivered' as const, atLeastOnceWindow: true }));
    const moveDone = vi.fn(async () => undefined);
    const moveFailed = vi.fn(async () => undefined);

    await executeSubAgentTask(task, new AbortController().signal, {
      fs: nodeFs,
      auditWriter: audit,
      postProcessors: new Map<string, PostProcessor>([['gate', processor as unknown as PostProcessor]]),
      moveTaskToDone: moveDone,
      moveTaskToFailed: moveFailed,
      execution: makeTaskExecutionStub(async identity => ({
        identity,
        kind: 'completed',
        content: 'raw source output',
        recovery: 'none',
      })),
      inputStore: makePreparedInputStore(),
      deliverySink: { deliver },
      unifiedCompletion: port,
    });

    expect(processor).toHaveBeenCalledTimes(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(moveDone).not.toHaveBeenCalled();
    expect(moveFailed).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${task.id}.json`))).toBe(true);

    const record = await readTaskCompletionRecord(nodeFs, task.id);
    expect(record).toMatchObject({
      terminal: 'done',
      disposition: 'returned',
      result: { content: 'processed business result', is_error: false, metadata: { k: 'v' } },
    });
    // Source fact remains in the durable post-process input; the v2 authority
    // only carries the processed business result.
    const input = JSON.parse(fs.readFileSync(
      path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, task.id, POST_PROCESS_INPUT_FILE),
      'utf8',
    ));
    expect(input).toMatchObject({ content: 'raw source output', source_is_error: false });
    // No legacy v1 envelope was written on the unified path.
    expect(JSON.parse(fs.readFileSync(
      path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, task.id, 'result-envelope.json'),
      'utf8',
    )).schema_version).toBe(2);
  });

  it('keeps source failure separate: processed success is done; processed failure is failed', async () => {
    const sourceFailedTask = subagentTask();
    seed(sourceFailedTask);
    const okProcessor = vi.fn(async () => ({ schema_version: 1 as const, content: 'recovered', isError: false }));
    await executeSubAgentTask(sourceFailedTask, new AbortController().signal, {
      fs: nodeFs,
      auditWriter: audit,
      postProcessors: new Map<string, PostProcessor>([['gate', okProcessor as unknown as PostProcessor]]),
      moveTaskToDone: vi.fn(async () => undefined),
      moveTaskToFailed: vi.fn(async () => undefined),
      execution: makeTaskExecutionStub(async identity => ({
        identity,
        kind: 'failed',
        content: 'source failure',
        recovery: 'none',
        cause: new Error('source failure'),
      })),
      inputStore: makePreparedInputStore(),
      deliverySink: { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) },
      unifiedCompletion: port,
    });
    const doneRecord = await readTaskCompletionRecord(nodeFs, sourceFailedTask.id);
    expect(doneRecord?.terminal).toBe('done');
    expect(doneRecord?.result.content).toBe('recovered');
    expect(doneRecord?.result.is_error).toBe(false);
    const input = JSON.parse(fs.readFileSync(
      path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, sourceFailedTask.id, POST_PROCESS_INPUT_FILE),
      'utf8',
    ));
    expect(input.source_is_error).toBe(true);

    const processedFailedTask = subagentTask({ id: makeFullTaskId('550e8401-e29b-41d4-a716-446655440403'), shortId: makeShortTaskId('550e8401') });
    seed(processedFailedTask);
    const failedProcessor = vi.fn(async () => ({ schema_version: 1 as const, content: 'business failure', isError: true }));
    await executeSubAgentTask(processedFailedTask, new AbortController().signal, {
      fs: nodeFs,
      auditWriter: audit,
      postProcessors: new Map<string, PostProcessor>([['gate', failedProcessor as unknown as PostProcessor]]),
      moveTaskToDone: vi.fn(async () => undefined),
      moveTaskToFailed: vi.fn(async () => undefined),
      execution: makeTaskExecutionStub(async identity => ({
        identity,
        kind: 'completed',
        content: 'source ok',
        recovery: 'none',
      })),
      inputStore: makePreparedInputStore(),
      deliverySink: { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) },
      unifiedCompletion: port,
    });
    const failedRecord = await readTaskCompletionRecord(nodeFs, processedFailedTask.id);
    expect(failedRecord?.terminal).toBe('failed');
    expect(failedRecord?.disposition).toBe('execution_failed');
    expect(failedRecord?.result.is_error).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_FAILED_DIR, `${processedFailedTask.id}.json`))).toBe(true);
  });
});
