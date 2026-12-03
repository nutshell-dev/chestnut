/**
 * Phase 1396 Step L — single authoritative result envelope.
 *
 * Characterization/ratchet:
 *  - processed-result-store is the only disk codec: `result-envelope.json`
 *    (single atomic write) is the sole authority for content/is_error/metadata;
 *    `result.txt` is a rebuildable, non-authoritative projection.
 *  - executor runs five phases: execution → persist post-process input →
 *    post-processor → commit envelope → deliver. A delivery failure never
 *    re-enters the processor nor overwrites the committed envelope.
 *  - recovery classifies done/failed from the committed envelope (or, for
 *    legacy formats, from reliable evidence only). Missing/corrupt/future
 *    envelopes never silently default to success.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  executeSubAgentTask,
  readPostProcessInput,
  writePostProcessInput,
  PostProcessInputRecordError,
  PostProcessorDeferredError,
} from '../../../src/core/async-task-system/subagent-executor.js';
import { recoverTasks, type RecoverTasksDeps } from '../../../src/core/async-task-system/task-recovery.js';
import {
  createProcessedResultStore,
  ProcessedResultConflictError,
  ProcessedResultCorruptError,
  ProcessedResultUnsupportedVersionError,
  ProcessedResultReadError,
  readTaskCompletionRecord,
} from '../../../src/core/async-task-system/processed-result-store.js';
import { ExecutionRecordDurabilityError } from '../../../src/core/async-task-system/execution-durability.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import {
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  POST_PROCESS_INPUT_FILE,
  RESULT_META_FILE,
  RESULT_ENVELOPE_FILE,
} from '../../../src/core/async-task-system/dirs.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import type { DeliverySink, SubAgentTask, TaskExecutionPort, ToolRegistry } from '../../../src/core/async-task-system/types.js';
import type { ProcessedTaskResult } from '../../../src/core/async-task-system/result-delivery-types.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { LLMOrchestrator } from '../../../src/foundation/llm-orchestrator/index.js';
import type { Tool } from '../../../src/foundation/tools/index.js';
import type { PostProcessor } from '../../../src/core/async-task-system/post-processors/types.js';
import { makeAudit } from '../../helpers/audit.js';
import { makePreparedInputStore, makeTaskExecutionStub } from '../../helpers/task-system.js';
import { createSummonCreationClaimStore } from '../../../src/core/summon-system/creation-claim-store.js';
import {
  createSummonContractExtractPostProcessor,
  SummonSystemFaultError,
} from '../../../src/core/summon-system/post-processors/contract-extract.js';
import { sendResult } from '../../../src/core/async-task-system/result-delivery.js';

interface InMemoryFs extends FileSystem {
  files: Map<string, string>;
  setFailOnWrite(path: string): void;
  clearFailOnWrite(path: string): void;
  setReceiptOnWrite(path: string, receipt: AtomicWriteResult | undefined): void;
  clearReceiptOnWrite(path: string): void;
}

function makeInMemoryFs(): InMemoryFs {
  const files = new Map<string, string>();
  const failOnWrite = new Set<string>();
  const receiptOnWrite = new Map<string, AtomicWriteResult | undefined>();

  const fs = {
    files,
    ensureDir: vi.fn().mockResolvedValue(undefined),
    ensureDirSync: vi.fn(),
    writeAtomic: vi.fn().mockImplementation((filePath: string, content: string) => {
      if (failOnWrite.has(filePath)) {
        return Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      }
      files.set(filePath, content);
      if (receiptOnWrite.has(filePath)) return Promise.resolve(receiptOnWrite.get(filePath));
      return Promise.resolve({ kind: 'durable' });
    }),
    writeAtomicSync: vi.fn().mockImplementation((filePath: string, content: string) => {
      files.set(filePath, content);
      return { kind: 'durable' };
    }),
    syncSync: vi.fn(),
    read: vi.fn().mockImplementation((filePath: string) => {
      if (!files.has(filePath)) {
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      }
      return Promise.resolve(files.get(filePath)!);
    }),
    readSync: vi.fn().mockImplementation((filePath: string) => {
      if (!files.has(filePath)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(filePath)!;
    }),
    exists: vi.fn().mockImplementation((filePath: string) => Promise.resolve(files.has(filePath))),
    existsSync: vi.fn().mockImplementation((filePath: string) => files.has(filePath)),
    list: vi.fn().mockResolvedValue([]),
    listSync: vi.fn().mockReturnValue([]),
    move: vi.fn().mockImplementation((from: string, to: string) => {
      if (!files.has(from)) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      files.set(to, files.get(from)!);
      files.delete(from);
      return Promise.resolve(undefined);
    }),
    delete: vi.fn().mockImplementation((filePath: string) => {
      files.delete(filePath);
      return Promise.resolve(undefined);
    }),
    deleteSync: vi.fn().mockImplementation((filePath: string) => {
      files.delete(filePath);
    }),
    appendSync: vi.fn().mockImplementation((filePath: string, content: string) => {
      files.set(filePath, (files.get(filePath) ?? '') + content);
    }),
    setFailOnWrite(path: string) {
      failOnWrite.add(path);
    },
    clearFailOnWrite(path: string) {
      failOnWrite.delete(path);
    },
    setReceiptOnWrite(path: string, receipt: AtomicWriteResult | undefined) {
      receiptOnWrite.set(path, receipt);
    },
    clearReceiptOnWrite(path: string) {
      receiptOnWrite.delete(path);
    },
  } as unknown as InMemoryFs;

  return fs;
}

function makeRegistry(): ToolRegistry {
  return {
    formatForLLM: vi.fn().mockReturnValue([]),
    getAll: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue(undefined),
    getForProfile: vi.fn().mockReturnValue([]),
    register: vi.fn(),
  } as unknown as ToolRegistry;
}

function makeSubAgentTask(overrides?: Partial<SubAgentTask>): SubAgentTask {
  return {
    kind: 'subagent',
    id: makeFullTaskId('550e8400-e29b-41d4-a716-446655440001'),
    shortId: makeShortTaskId('550e8401'),
    mode: 'standard',
    intent: 'test intent',
    timeoutMs: 300_000, // time-fixture: configuration/payload round-trip input, not an independent wait budget
    maxSteps: 100,
    parentClawId: 'caller-claw',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function executorDeps(fs: FileSystem, auditWriter: AuditLog, overrides?: {
  deliver?: DeliverySink['deliver'];
  postProcessors?: Map<string, PostProcessor>;
  execute?: () => Promise<{ content: string; sourceIsError: boolean; errorCategory?: string }>;
  moveTaskToDone?: (taskId: SubAgentTask['id']) => Promise<void>;
  moveTaskToFailed?: (taskId: SubAgentTask['id']) => Promise<void>;
  execution?: TaskExecutionPort;
}) {
  return {
    fs,
    fsFactory: () => fs,
    auditWriter,
    clawDir: '/tmp/test-claw',
    postProcessors: overrides?.postProcessors ?? new Map(),
    moveTaskToDone: overrides?.moveTaskToDone ?? vi.fn().mockResolvedValue(undefined),
    moveTaskToFailed: overrides?.moveTaskToFailed ?? vi.fn().mockResolvedValue(undefined),
    execution: overrides?.execution ?? makeTaskExecutionStub(async identity => {
      const outcome = await (overrides?.execute ?? (async () => ({ content: 'raw result', sourceIsError: false })))();
      return {
        identity,
        kind: outcome.sourceIsError ? 'failed' : 'completed',
        content: outcome.content,
        recovery: 'none',
        ...(outcome.sourceIsError ? { cause: new Error(outcome.content) } : {}),
      };
    }),
    inputStore: makePreparedInputStore(),
    deliverySink: { deliver: overrides?.deliver ?? vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true }) },
  };
}

function envelopeDiskJson(envelope: ProcessedTaskResult): string {
  return JSON.stringify({
    schema_version: 1,
    content: envelope.content,
    is_error: envelope.isError,
    ...(envelope.metadata !== undefined ? { metadata: envelope.metadata } : {}),
  });
}

describe('Phase 1396 Step L: processed-result-store', () => {
  let fs: InMemoryFs;

  beforeEach(() => {
    fs = makeInMemoryFs();
    vi.clearAllMocks();
  });

  it('commit writes a single atomic envelope file with snake_case disk keys; read round-trips to camelCase', async () => {
    const store = createProcessedResultStore(fs);
    const taskId = makeFullTaskId('550e8400-e29b-41d4-a716-446655440001');
    const envelope: ProcessedTaskResult = {
      schema_version: 1,
      content: 'final answer',
      isError: true,
      metadata: { contractId: 'c-1' },
    };

    await store.commit(taskId, envelope);

    const path = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`;
    expect(JSON.parse(fs.files.get(path)!)).toEqual({
      schema_version: 1,
      content: 'final answer',
      is_error: true,
      metadata: { contractId: 'c-1' },
    });
    // single writeAtomic call for the envelope — no dual-authority pair
    const envelopeWrites = vi.mocked(fs.writeAtomic).mock.calls.filter(([p]) => p === path);
    expect(envelopeWrites.length).toBe(1);

    await expect(store.read(taskId)).resolves.toEqual(envelope);
  });

  it('commit omits metadata key when undefined', async () => {
    const store = createProcessedResultStore(fs);
    const taskId = makeFullTaskId('550e8400-e29b-41d4-a716-446655440001');
    await store.commit(taskId, { schema_version: 1, content: 'c', isError: false });
    const path = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`;
    expect(JSON.parse(fs.files.get(path)!)).toEqual({
      schema_version: 1,
      content: 'c',
      is_error: false,
    });
  });

  it('read returns undefined only when the envelope is absent', async () => {
    const store = createProcessedResultStore(fs);
    const taskId = makeFullTaskId('550e8400-e29b-41d4-a716-446655440001');
    await expect(store.read(taskId)).resolves.toBeUndefined();
  });

  it('read rejects on corrupt JSON — never defaults to isError=false', async () => {
    const store = createProcessedResultStore(fs);
    const taskId = makeFullTaskId('550e8400-e29b-41d4-a716-446655440001');
    fs.files.set(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`, '{not json');
    await expect(store.read(taskId)).rejects.toThrow(ProcessedResultCorruptError);
  });

  it('read rejects on schema violation (strict, unknown keys) — never defaults to isError=false', async () => {
    const store = createProcessedResultStore(fs);
    const taskId = makeFullTaskId('550e8400-e29b-41d4-a716-446655440001');
    fs.files.set(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`, JSON.stringify({
      schema_version: 1,
      content: 'c',
      is_error: false,
      unexpected: true,
    }));
    await expect(store.read(taskId)).rejects.toThrow(ProcessedResultCorruptError);
  });

  it('read rejects on future schema_version — never defaults to isError=false', async () => {
    const store = createProcessedResultStore(fs);
    const taskId = makeFullTaskId('550e8400-e29b-41d4-a716-446655440001');
    fs.files.set(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`, JSON.stringify({
      schema_version: 2,
      content: 'c',
      is_error: false,
    }));
    await expect(store.read(taskId)).rejects.toThrow(ProcessedResultUnsupportedVersionError);
  });

  it('read rejects with typed error on I/O failure', async () => {
    const files = new Map<string, string>();
    const ioFs = {
      ...fs,
      read: vi.fn().mockImplementation((p: string) => {
        if (p.endsWith(RESULT_ENVELOPE_FILE)) {
          return Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
        }
        if (!files.has(p)) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        return Promise.resolve(files.get(p)!);
      }),
    } as unknown as FileSystem;
    const store = createProcessedResultStore(ioFs);
    const taskId = makeFullTaskId('550e8400-e29b-41d4-a716-446655440001');
    await expect(store.read(taskId)).rejects.toThrow(ProcessedResultReadError);
  });

  it('projectText writes the result.txt projection; projection failure does not touch the envelope', async () => {
    const store = createProcessedResultStore(fs);
    const taskId = makeFullTaskId('550e8400-e29b-41d4-a716-446655440001');
    const envelope: ProcessedTaskResult = { schema_version: 1, content: 'proj content', isError: false };
    await store.commit(taskId, envelope);

    await store.projectText(taskId, envelope);
    expect(fs.files.get(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/result.txt`)).toBe('proj content');

    // projection failure leaves the committed envelope byte-identical
    const committedBefore = fs.files.get(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`);
    fs.setFailOnWrite(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/result.txt`);
    await expect(store.projectText(taskId, { ...envelope, content: 'changed' })).rejects.toThrow('disk full');
    expect(fs.files.get(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`)).toBe(committedBefore);
  });

  it('migrateIntermediate returns absent when no Step J intermediate exists (incl. bare legacy result.txt)', async () => {
    const store = createProcessedResultStore(fs);
    const task = makeSubAgentTask();
    await expect(store.migrateIntermediate(task)).resolves.toBe('absent');

    // pre-Step-J legacy: bare result.txt without meta is NOT this store's concern
    fs.files.set(`${TASKS_QUEUES_RESULTS_DIR}/${task.id}/result.txt`, 'legacy');
    await expect(store.migrateIntermediate(task)).resolves.toBe('absent');
  });

  it('migrateIntermediate migrates a valid Step J meta+text pair into a committed envelope', async () => {
    const store = createProcessedResultStore(fs);
    const task = makeSubAgentTask();
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/${RESULT_META_FILE}`, JSON.stringify({
      schema_version: 1,
      is_error: true,
      metadata: { contractId: 'c-9' },
    }));
    fs.files.set(`${resultDir}/result.txt`, 'step J content');

    await expect(store.migrateIntermediate(task)).resolves.toBe('migrated');
    await expect(store.read(task.id)).resolves.toEqual({
      schema_version: 1,
      content: 'step J content',
      isError: true,
      metadata: { contractId: 'c-9' },
    });
  });

  it('migrateIntermediate is indeterminate on corrupt/future/half-written Step J intermediate', async () => {
    const store = createProcessedResultStore(fs);
    const task = makeSubAgentTask();
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;

    // corrupt meta JSON
    fs.files.set(`${resultDir}/${RESULT_META_FILE}`, '{broken');
    fs.files.set(`${resultDir}/result.txt`, 'content');
    await expect(store.migrateIntermediate(task)).resolves.toBe('indeterminate');
    expect(fs.files.has(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(false);

    // future meta version
    fs.files.set(`${resultDir}/${RESULT_META_FILE}`, JSON.stringify({ schema_version: 99, is_error: false }));
    await expect(store.migrateIntermediate(task)).resolves.toBe('indeterminate');

    // meta present but text missing (crash between Step J's two writes)
    fs.files.set(`${resultDir}/${RESULT_META_FILE}`, JSON.stringify({ schema_version: 1, is_error: false }));
    fs.files.delete(`${resultDir}/result.txt`);
    await expect(store.migrateIntermediate(task)).resolves.toBe('indeterminate');
  });
});

describe('Phase 1396 Step L: executor phases', () => {
  let fs: InMemoryFs;
  let audit: ReturnType<typeof makeAudit>;

  beforeEach(() => {
    fs = makeInMemoryFs();
    audit = makeAudit();
    vi.clearAllMocks();
  });

  it('persists durable input + single envelope + text projection and delivers the structured envelope', async () => {
    const task = makeSubAgentTask({ postProcessor: 'success' });
    const envelope: ProcessedTaskResult = { schema_version: 1, content: 'processed ok', isError: false, metadata: { k: 'v' } };
    const postProcessors = new Map<string, PostProcessor>([['success', async () => envelope]]);
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      deliver,
      postProcessors,
      execute: async () => ({ content: 'raw result', sourceIsError: false }),
      moveTaskToDone,
      moveTaskToFailed,
    }));

    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    expect(fs.files.get(`${resultDir}/${POST_PROCESS_INPUT_FILE}`)).toEqual(JSON.stringify({
      schema_version: 1,
      content: 'raw result',
      source_is_error: false,
    }));
    expect(fs.files.get(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(envelopeDiskJson(envelope));
    expect(fs.files.get(`${resultDir}/result.txt`)).toBe('processed ok');

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(task, envelope, { fs, auditWriter: audit.audit });
    expect(moveTaskToDone).toHaveBeenCalledWith(task.id);
    expect(moveTaskToFailed).not.toHaveBeenCalled();
  });

  it('execution failure flows through the processor into an isError envelope and moves failed', async () => {
    const task = makeSubAgentTask();
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      deliver,
      execute: async () => ({ content: 'subagent died', sourceIsError: true, errorCategory: 'Error' }),
      moveTaskToDone,
      moveTaskToFailed,
    }));

    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const input = JSON.parse(fs.files.get(`${resultDir}/${POST_PROCESS_INPUT_FILE}`)!);
    expect(input.source_is_error).toBe(true);
    expect(input.content).toContain('subagent died');

    const committed = JSON.parse(fs.files.get(`${resultDir}/${RESULT_ENVELOPE_FILE}`)!);
    expect(committed.is_error).toBe(true);
    expect(committed.content).toContain('subagent died');

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1].isError).toBe(true);
    expect(moveTaskToFailed).toHaveBeenCalledWith(task.id);
    expect(moveTaskToDone).not.toHaveBeenCalled();
  });

  it('delivery failure after a successful processor run never re-enters the processor nor overwrites input/envelope', async () => {
    const task = makeSubAgentTask({ postProcessor: 'success' });
    const envelope: ProcessedTaskResult = { schema_version: 1, content: 'processed ok', isError: false, metadata: { k: 'v' } };
    const processor = vi.fn().mockResolvedValue(envelope);
    const postProcessors = new Map<string, PostProcessor>([['success', processor]]);
    const deliver = vi.fn().mockRejectedValue(new Error('inbox full'));
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      deliver,
      postProcessors,
      execute: async () => ({ content: 'raw result', sourceIsError: false }),
      moveTaskToDone,
      moveTaskToFailed,
    }));

    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    expect(processor).toHaveBeenCalledTimes(1);
    // durable input keeps the original raw result — never overwritten by the delivery error
    expect(fs.files.get(`${resultDir}/${POST_PROCESS_INPUT_FILE}`)).toBe(JSON.stringify({
      schema_version: 1,
      content: 'raw result',
      source_is_error: false,
    }));
    // committed envelope is still the original success outcome
    expect(fs.files.get(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(envelopeDiskJson(envelope));
    expect(deliver).toHaveBeenCalledTimes(1);
    // delivery failure only affects delivery: task stays in running for recovery resend
    expect(moveTaskToDone).not.toHaveBeenCalled();
    expect(moveTaskToFailed).not.toHaveBeenCalled();
    expect(audit.events.some(e => e[0] === TASK_AUDIT_EVENTS.RESULT_DELIVERY_FAILED)).toBe(true);
  });

  it('delivery failure on the execution-error path also keeps the original failure envelope (no double finalize)', async () => {
    const task = makeSubAgentTask();
    const deliver = vi.fn().mockRejectedValue(new Error('inbox full'));
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      deliver,
      execute: async () => ({ content: 'subagent died', sourceIsError: true, errorCategory: 'Error' }),
      moveTaskToDone,
      moveTaskToFailed,
    }));

    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const committed = JSON.parse(fs.files.get(`${resultDir}/${RESULT_ENVELOPE_FILE}`)!);
    // envelope holds the ORIGINAL execution error — not a reclassified delivery error
    expect(committed.content).toContain('subagent died');
    expect(committed.is_error).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(moveTaskToDone).not.toHaveBeenCalled();
    expect(moveTaskToFailed).not.toHaveBeenCalled();
  });

  it('missing postProcessor → terminal failed + TASK_POSTPROCESSOR_MISSING (phase 1863 AT-D14)', async () => {
    const task = makeSubAgentTask({ postProcessor: 'missing' });
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      deliver,
      postProcessors: new Map(),
      moveTaskToFailed,
    }));

    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    // durable input 保留为证据；无 envelope、无投递
    expect(fs.files.has(`${resultDir}/${POST_PROCESS_INPUT_FILE}`)).toBe(true);
    expect(fs.files.has(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    // 未注册 = 永久（装配面 initialize 后冻结）→ terminal failed，不再留 running
    expect(moveTaskToFailed).toHaveBeenCalledWith(task.id);
    const missingRow = audit.events.find(e => e[0] === TASK_AUDIT_EVENTS.TASK_POSTPROCESSOR_MISSING);
    expect(missingRow).toBeDefined();
    expect(missingRow!.join(' ')).toContain('processorName=missing');
    expect(missingRow!.join(' ')).toContain('reason=not_registered');
    expect(audit.events.some(e => e[0] === TASK_AUDIT_EVENTS.POST_PROCESSOR_DEFERRED)).toBe(false);
  });

  it('handler defer 界内重试、第 3 次（上限）terminal failed（phase 1863 AT-D14）', async () => {
    const task = makeSubAgentTask({ postProcessor: 'always-defers' });
    const postProcessors = new Map<string, PostProcessor>([
      ['always-defers', async () => { throw new PostProcessorDeferredError('not ready yet', 'handler_deferred'); }],
    ]);
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);
    const deps = executorDeps(fs, audit.audit, { postProcessors, moveTaskToFailed });

    // 连续执行 3 次（live 一次 + 模拟恢复重放两次；计数持久在 result 目录、跨执行累计）
    await executeSubAgentTask(task, new AbortController().signal, deps);
    await executeSubAgentTask(task, new AbortController().signal, deps);
    expect(moveTaskToFailed).not.toHaveBeenCalled();

    await executeSubAgentTask(task, new AbortController().signal, deps);

    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const deferredRows = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.POST_PROCESSOR_DEFERRED);
    expect(deferredRows.map(r => r.join(' '))).toEqual([
      expect.stringContaining('deferCount=1'),
      expect.stringContaining('deferCount=2'),
    ]);
    expect(fs.files.get(`${resultDir}/post-process.defer-count`)).toBe('3');
    const boundedRow = audit.events.find(e => e[0] === TASK_AUDIT_EVENTS.TASK_POSTPROCESSOR_MISSING);
    expect(boundedRow).toBeDefined();
    expect(boundedRow!.join(' ')).toContain('reason=defer_bounded');
    expect(moveTaskToFailed).toHaveBeenCalledTimes(1);
  });

  it('defers and persists input when postProcessor throws', async () => {
    const task = makeSubAgentTask({ postProcessor: 'bad' });
    const postProcessors = new Map<string, PostProcessor>([
      ['bad', async () => { throw new PostProcessorDeferredError('processor exploded', 'handler_deferred'); }],
    ]);
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });

    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      deliver,
      postProcessors,
    }));

    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    expect(fs.files.has(`${resultDir}/${POST_PROCESS_INPUT_FILE}`)).toBe(true);
    expect(fs.files.has(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(false);
    expect(fs.files.has(`${resultDir}/result.txt`)).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    expect(audit.events.some(e => e[0] === TASK_AUDIT_EVENTS.POST_PROCESSOR_DEFERRED)).toBe(true);
  });

  it('leaves task in running when the envelope commit fails', async () => {
    const task = makeSubAgentTask({ postProcessor: 'identity' });
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.setFailOnWrite(`${resultDir}/${RESULT_ENVELOPE_FILE}`);
    const postProcessors = new Map<string, PostProcessor>([
      ['identity', async (input) => ({ schema_version: 1 as const, content: input.content, isError: input.sourceIsError })],
    ]);
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      deliver,
      postProcessors,
      moveTaskToDone,
      moveTaskToFailed,
    }));

    expect(deliver).not.toHaveBeenCalled();
    expect(moveTaskToDone).not.toHaveBeenCalled();
    expect(moveTaskToFailed).not.toHaveBeenCalled();
    expect(audit.events.some(e =>
      e[0] === TASK_AUDIT_EVENTS.RESULT_WRITE_FAILED && e.some(c => String(c).includes('envelope_commit_failed')),
    )).toBe(true);
  });

  it('text projection failure is observable but does not block delivery or terminal move', async () => {
    const task = makeSubAgentTask();
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.setFailOnWrite(`${resultDir}/result.txt`);
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);

    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      deliver,
      moveTaskToDone,
    }));

    // envelope committed; delivery still ran; terminal move still happened
    expect(fs.files.has(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(moveTaskToDone).toHaveBeenCalledWith(task.id);
    expect(audit.events.some(e =>
      e[0] === TASK_AUDIT_EVENTS.RESULT_WRITE_FAILED && e.some(c => String(c).includes('result_text_projection_failed')),
    )).toBe(true);
  });
});

describe('Phase 1396 Step L: recovery classification from the committed envelope', () => {
  let fs: InMemoryFs;
  let audit: ReturnType<typeof makeAudit>;

  beforeEach(() => {
    fs = makeInMemoryFs();
    audit = makeAudit();
    vi.clearAllMocks();
  });

  function seedRunningTask(task: SubAgentTask) {
    const taskPath = `${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`;
    fs.files.set(taskPath, JSON.stringify(task));
    fs.list = vi.fn().mockImplementation((dir: string) => {
      if (dir === TASKS_QUEUES_RUNNING_DIR) return Promise.resolve([{ name: `${task.id}.json`, path: taskPath }]);
      return Promise.resolve([]);
    });
  }

  function recoveryDeps(overrides?: {
    sendResult?: RecoverTasksDeps['sendResult'];
    sendFallbackResult?: RecoverTasksDeps['sendFallbackResult'];
    postProcessors?: Map<string, PostProcessor>;
  }): RecoverTasksDeps {
    return {
      fs,
      auditWriter: audit.audit,
      sendResult: overrides?.sendResult ?? vi.fn().mockResolvedValue(undefined),
      sendFallbackResult: overrides?.sendFallbackResult ?? vi.fn().mockResolvedValue(undefined),
      sendToolResult: vi.fn().mockResolvedValue(undefined),
      postProcessors: overrides?.postProcessors,
    };
  }

  it('recovery resends the committed failure envelope and moves to FAILED (not done)', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const envelope: ProcessedTaskResult = {
      schema_version: 1,
      content: 'final failure',
      isError: true,
      metadata: { contractId: 'c-123' },
    };
    fs.files.set(`${resultDir}/${RESULT_ENVELOPE_FILE}`, envelopeDiskJson(envelope));
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult }));

    expect(sendResult).toHaveBeenCalledTimes(1);
    expect(sendResult.mock.calls[0][3]).toEqual(envelope);
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
    expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(false);
  });

  it('recovery resends the committed success envelope and moves to done', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const envelope: ProcessedTaskResult = { schema_version: 1, content: 'ok', isError: false };
    fs.files.set(`${resultDir}/${RESULT_ENVELOPE_FILE}`, envelopeDiskJson(envelope));
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult }));

    expect(sendResult).toHaveBeenCalledTimes(1);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(false);
  });

  it('recovery replays durable input with isError=true and moves to FAILED (not done)', async () => {
    const task = makeSubAgentTask({ postProcessor: 'replay' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/${POST_PROCESS_INPUT_FILE}`, JSON.stringify({
      schema_version: 1,
      content: 'raw from disk',
      source_is_error: true,
    }));
    const postProcessors = new Map<string, PostProcessor>([
      ['replay', async (input) => ({ schema_version: 1 as const, content: `replayed:${input.content}`, isError: input.sourceIsError })],
    ]);
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult, postProcessors }));

    expect(sendResult).toHaveBeenCalledTimes(1);
    const envelope = sendResult.mock.calls[0][3];
    expect(envelope.content).toBe('replayed:raw from disk');
    expect(envelope.isError).toBe(true);
    // replay committed the envelope before delivery
    expect(fs.files.get(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(envelopeDiskJson(envelope));
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
  });

  it('sent marker + committed failure envelope: no resend, moves to failed', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/result.txt.sent`, '1');
    fs.files.set(`${resultDir}/${RESULT_ENVELOPE_FILE}`, envelopeDiskJson({
      schema_version: 1, content: 'failed outcome', isError: true,
    }));
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult }));

    expect(sendResult).not.toHaveBeenCalled();
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
  });

  it('sent marker + committed success envelope: no resend, moves to done', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/result.txt.sent`, '1');
    fs.files.set(`${resultDir}/${RESULT_ENVELOPE_FILE}`, envelopeDiskJson({
      schema_version: 1, content: 'ok outcome', isError: false,
    }));
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult }));

    expect(sendResult).not.toHaveBeenCalled();
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(false);
  });

  it('sent marker + no envelope + terminalState=failed (legacy) routes to failed', async () => {
    const task = { ...makeSubAgentTask(), terminalState: 'failed' } as SubAgentTask;
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/result.txt.sent`, '1');

    await recoverTasks(recoveryDeps());

    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
  });

  it('sent marker + no envelope + no reliable evidence never defaults to done', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/result.txt.sent`, '1');

    await recoverTasks(recoveryDeps());

    expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(false);
    expect(audit.events.some(e => e[0] === TASK_AUDIT_EVENTS.LEGACY_RESULT_CLASSIFICATION_UNKNOWN)).toBe(true);
  });

  it('fallback delivery receives the full envelope including metadata', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const envelope: ProcessedTaskResult = {
      schema_version: 1,
      content: 'committed',
      isError: true,
      metadata: { k: 'v' },
    };
    fs.files.set(`${resultDir}/${RESULT_ENVELOPE_FILE}`, envelopeDiskJson(envelope));
    const sendResult = vi.fn().mockRejectedValue(new Error('inbox full'));
    const sendFallbackResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult, sendFallbackResult }));

    expect(sendResult).toHaveBeenCalledTimes(1);
    expect(sendFallbackResult).toHaveBeenCalledTimes(1);
    expect(sendFallbackResult).toHaveBeenCalledWith(
      fs,
      audit.audit,
      task,
      envelope,
      { writeInboxAsync: undefined },
    );
    // fallback delivered → terminal move still follows envelope.isError
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
  });

  it('corrupt committed envelope keeps the task in running — never delivered as success', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/${RESULT_ENVELOPE_FILE}`, '{corrupt');
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult }));

    expect(sendResult).not.toHaveBeenCalled();
    expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
    expect(audit.events.some(e =>
      e[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED && e.some(c => String(c).includes('envelope_read_failed')),
    )).toBe(true);
  });

  it('Step J intermediate (result.txt + result-meta.json) migrates once into an envelope and classifies failed', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/result.txt`, 'step J content');
    fs.files.set(`${resultDir}/${RESULT_META_FILE}`, JSON.stringify({
      schema_version: 1,
      is_error: true,
      metadata: { contractId: 'c-7' },
    }));
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult }));

    expect(sendResult).toHaveBeenCalledTimes(1);
    expect(sendResult.mock.calls[0][3]).toEqual({
      schema_version: 1,
      content: 'step J content',
      isError: true,
      metadata: { contractId: 'c-7' },
    });
    expect(fs.files.has(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
  });

  it('Step J corrupt meta never defaults to success — task stays in running and is audited', async () => {
    const task = makeSubAgentTask();
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/result.txt`, 'step J content');
    fs.files.set(`${resultDir}/${RESULT_META_FILE}`, '{broken');
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult }));

    expect(sendResult).not.toHaveBeenCalled();
    expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
    expect(audit.events.some(e =>
      e[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED && e.some(c => String(c).includes('stepj_intermediate')),
    )).toBe(true);
  });




  it('recovery: replay 遇未注册 processor → terminal failed（phase 1863 AT-D14）', async () => {
    const task = makeSubAgentTask({ postProcessor: 'not-registered' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/${POST_PROCESS_INPUT_FILE}`, JSON.stringify({
      schema_version: 1,
      content: 'raw from disk',
      source_is_error: false,
    }));
    const sendResult = vi.fn().mockResolvedValue(undefined);

    await recoverTasks(recoveryDeps({ sendResult, postProcessors: new Map() }));

    expect(sendResult).not.toHaveBeenCalled();
    // 未注册=永久（装配面 initialize 后冻结）→ 移入 failed/、不再留 running
    expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(false);
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    const missingRow = audit.events.find(e => e[0] === TASK_AUDIT_EVENTS.TASK_POSTPROCESSOR_MISSING);
    expect(missingRow).toBeDefined();
    expect(missingRow!.join(' ')).toContain('reason=not_registered');
  });

  it('recovery: handler defer 累计到上限 → terminal failed（phase 1863 AT-D14）', async () => {
    const task = makeSubAgentTask({ postProcessor: 'flaky' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/${POST_PROCESS_INPUT_FILE}`, JSON.stringify({
      schema_version: 1,
      content: 'raw from disk',
      source_is_error: false,
    }));
    fs.files.set(`${resultDir}/post-process.defer-count`, '2');
    const postProcessors = new Map<string, PostProcessor>([
      ['flaky', async () => { throw new PostProcessorDeferredError('still not ready', 'handler_deferred'); }],
    ]);

    await recoverTasks(recoveryDeps({ postProcessors }));

    // 累计 defer 3 次 = 上限 → terminal failed
    expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(false);
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    const boundedRow = audit.events.find(e => e[0] === TASK_AUDIT_EVENTS.TASK_POSTPROCESSOR_MISSING);
    expect(boundedRow).toBeDefined();
    expect(boundedRow!.join(' ')).toContain('reason=defer_bounded');
  });

  it('two restarts: committed envelope is never recomputed and classification stays stable across at-least-once delivery', async () => {
    const task = makeSubAgentTask({ postProcessor: 'replay' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    fs.files.set(`${resultDir}/${POST_PROCESS_INPUT_FILE}`, JSON.stringify({
      schema_version: 1,
      content: 'raw from disk',
      source_is_error: true,
    }));
    const processor = vi.fn().mockImplementation(async (input: { content: string; sourceIsError: boolean }) => ({
      schema_version: 1 as const,
      content: `replayed:${input.content}`,
      isError: input.sourceIsError,
    }));
    const postProcessors = new Map<string, PostProcessor>([['replay', processor]]);

    // first restart: replay commits the envelope but delivery fails
    const failingSend = vi.fn().mockRejectedValue(new Error('inbox full'));
    const failingFallback = vi.fn().mockRejectedValue(new Error('inbox still full'));
    await recoverTasks(recoveryDeps({ sendResult: failingSend, sendFallbackResult: failingFallback, postProcessors }));

    expect(processor).toHaveBeenCalledTimes(1);
    const committedAfterFirst = fs.files.get(`${resultDir}/${RESULT_ENVELOPE_FILE}`);
    expect(committedAfterFirst).toBeDefined();
    expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);

    // second restart: envelope exists → processor must NOT re-run; resend exact envelope
    const okSend = vi.fn().mockResolvedValue(undefined);
    await recoverTasks(recoveryDeps({ sendResult: okSend, postProcessors }));

    expect(processor).toHaveBeenCalledTimes(1);
    expect(fs.files.get(`${resultDir}/${RESULT_ENVELOPE_FILE}`)).toBe(committedAfterFirst);
    expect(okSend).toHaveBeenCalledTimes(1);
    expect(okSend.mock.calls[0][3]).toEqual({
      schema_version: 1,
      content: 'replayed:raw from disk',
      isError: true,
    });
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
  });
});

/**
 * Phase 2289 Step D08–D12: final write / catch / repeat-recovery boundaries with
 * the real Summon processor, the real processed-result-store and recoverTasks.
 * Injected failures are throws on the existing filesystem seam; the non-durable
 * receipt gap (ATS-RESULT-WRITE-RECEIPT-GATE) is intentionally out of scope.
 */
describe('Phase 2289 Step D: final result write, delivery and recovery boundaries', () => {
  let fs: InMemoryFs;
  let audit: ReturnType<typeof makeAudit>;
  const REPORT = 'real report\nsecond line';

  beforeEach(() => {
    fs = makeInMemoryFs();
    audit = makeAudit();
    vi.clearAllMocks();
  });

  function seedRunningTask(task: SubAgentTask): void {
    const taskPath = `${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`;
    fs.files.set(taskPath, JSON.stringify(task));
    fs.list = vi.fn().mockImplementation(async (dir: string) => {
      if (dir === TASKS_QUEUES_RUNNING_DIR) {
        return [{ name: `${task.id}.json`, path: taskPath }];
      }
      const prefix = `${dir.replace(/\/$/, '')}/`;
      const entries = [...fs.files.keys()]
        .filter(key => key.startsWith(prefix))
        .map(key => key.slice(prefix.length))
        .filter(name => !name.includes('/'));
      return entries.map(name => ({ name, path: `${dir}/${name}` }));
    });
  }

  function makeSummonPostProcessor(
    filesystem: FileSystem,
    readOverride?: (summonId: string) => Promise<unknown>,
  ) {
    const store = createSummonCreationClaimStore({ fs: filesystem });
    const claimStore = readOverride
      ? { ...store, read: readOverride }
      : store;
    const processor = vi.fn(createSummonContractExtractPostProcessor({
      claimStore: claimStore as never,
      contractQuery: { exists: vi.fn(async () => false) },
    }));
    return { processor, postProcessors: new Map([['summon-contract-extract', processor]]) };
  }

  function countingExecution(content: string) {
    let runs = 0;
    const execution = makeTaskExecutionStub(identity => {
      runs += 1;
      return { identity, kind: 'completed', content, recovery: 'none' };
    });
    return { execution, runs: () => runs };
  }

  /** New filesystem model from string entries only; no old Map/mocks/closure. */
  function restoreFileModel(snapshot: ReadonlyArray<readonly [string, string]>): InMemoryFs {
    const next = makeInMemoryFs();
    for (const [key, value] of snapshot) next.files.set(key, value);
    next.list = vi.fn(async (dir: string) => {
      const prefix = `${dir.replace(/\/$/, '')}/`;
      return [...next.files.keys()]
        .filter(key => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map(key => ({ name: key.slice(prefix.length), path: key }));
    });
    return next;
  }

  async function runExecutor(
    task: SubAgentTask,
    overrides: Parameters<typeof executorDeps>[2],
  ): Promise<void> {
    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, overrides));
  }

  it('D08: post-process-input write throw keeps source/running; re-entry reuses the owner result', async () => {
    const task = makeSubAgentTask({ postProcessor: 'summon-contract-extract' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const inputPath = `${resultDir}/${POST_PROCESS_INPUT_FILE}`;
    const envelopePath = `${resultDir}/${RESULT_ENVELOPE_FILE}`;
    const linkPath = `${resultDir}/execution-link.json`;
    const runningPath = `${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`;
    fs.setFailOnWrite(inputPath);
    const { processor, postProcessors } = makeSummonPostProcessor(fs);
    const { execution, runs } = countingExecution(REPORT);
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await runExecutor(task, { postProcessors, execution, deliver, moveTaskToFailed });

    expect(runs()).toBe(1);
    expect(processor).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(moveTaskToFailed).not.toHaveBeenCalled();
    expect(fs.files.has(inputPath)).toBe(false);
    expect(fs.files.has(envelopePath)).toBe(false);
    expect(fs.files.has(linkPath)).toBe(true);
    expect(fs.files.has(runningPath)).toBe(true);
    expect(audit.events.some(row =>
      row[0] === TASK_AUDIT_EVENTS.RESULT_WRITE_FAILED && row.some(c => String(c).includes('post_process_input_persist')),
    )).toBe(true);

    fs.clearFailOnWrite(inputPath);
    await runExecutor(task, { postProcessors, execution, deliver, moveTaskToFailed });

    expect(runs()).toBe(1); // link/open reuses the completed owner, no second LLM execution
    expect(processor).toHaveBeenCalledTimes(1);
    expect(fs.files.has(inputPath)).toBe(true);
    expect(JSON.parse(fs.files.get(inputPath)!).content).toBe(REPORT);
    expect(JSON.parse(fs.files.get(envelopePath)!).content)
      .toBe(`Summon failed: no contract was created.\n\nTask report:\n${REPORT}`);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(moveTaskToFailed).toHaveBeenCalledWith(task.id);
  });

  it('D09: typed defer survives a file-model rebuild, a fresh consumer recovers once, and a third consumer does not repeat', async () => {
    const task = makeSubAgentTask({ postProcessor: 'summon-contract-extract' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const inputPath = `${resultDir}/${POST_PROCESS_INPUT_FILE}`;
    const envelopePath = `${resultDir}/${RESULT_ENVELOPE_FILE}`;
    const markerPath = `${resultDir}/result.txt.sent`;
    const counterPath = `${resultDir}/post-process.defer-count`;
    const runningPath = `${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`;
    const failedPath = `${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`;
    const donePath = `${TASKS_QUEUES_DONE_DIR}/${task.id}.json`;
    const fault = new PostProcessorDeferredError('claim transient fault', 'handler_deferred');
    const firstQuery = vi.fn(async () => true);
    const firstClaimRead = vi.fn(async () => { throw fault; });
    const firstStore = createSummonCreationClaimStore({ fs });
    const firstProcessor = vi.fn(createSummonContractExtractPostProcessor({
      claimStore: { ...firstStore, read: firstClaimRead } as never,
      contractQuery: { exists: firstQuery },
    }));
    const firstPostProcessors = new Map([['summon-contract-extract', firstProcessor]]);
    const { execution, runs } = countingExecution(REPORT);
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    // Phase 1: real executor leaves a typed defer with durable input and a running task.
    await runExecutor(task, {
      postProcessors: firstPostProcessors,
      execution,
      deliver,
      moveTaskToDone,
      moveTaskToFailed,
    });

    expect(runs()).toBe(1);
    expect(firstProcessor).toHaveBeenCalledTimes(1);
    expect(firstQuery).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(moveTaskToDone).not.toHaveBeenCalled();
    expect(moveTaskToFailed).not.toHaveBeenCalled();
    expect(fs.files.has(runningPath)).toBe(true);
    const inputBytes = fs.files.get(inputPath);
    expect(inputBytes).toBeDefined();
    expect(JSON.parse(inputBytes!)).toEqual({
      schema_version: 1, content: REPORT, source_is_error: false,
    });
    expect(fs.files.has(envelopePath)).toBe(false);
    expect(fs.files.has(markerPath)).toBe(false);
    expect(fs.files.get(counterPath)).toBe('1');
    expect(audit.events.some(row => row[0] === TASK_AUDIT_EVENTS.POST_PROCESSOR_DEFERRED)).toBe(true);

    const firstInvocation = firstProcessor.mock.results[0].value as Promise<unknown>;
    await expect(firstInvocation).rejects.toBeInstanceOf(SummonSystemFaultError);
    let faultError: unknown;
    try {
      await firstInvocation;
    } catch (error) {
      faultError = error;
    }
    expect(faultError).toMatchObject({ stage: 'claim_read', cause: fault });
    const snapshot = [...fs.files.entries()] as Array<readonly [string, string]>;

    // Phase 2: new FS/map/claim store/processor; only copied file strings enter.
    const restoredFs = restoreFileModel(snapshot);
    expect(restoredFs).not.toBe(fs);
    expect(restoredFs.files).not.toBe(fs.files);
    const restoredAudit = makeAudit();
    const restoredQuery = vi.fn(async () => true);
    const restoredProcessor = vi.fn(createSummonContractExtractPostProcessor({
      claimStore: createSummonCreationClaimStore({ fs: restoredFs }),
      contractQuery: { exists: restoredQuery },
    }));
    const restoredPostProcessors = new Map([['summon-contract-extract', restoredProcessor]]);
    const inboxWrites: Array<Record<string, any>> = [];
    const captureInboxWrite = vi.fn(async (
      _fs: FileSystem, _dir: string, message: Record<string, any>,
    ) => { inboxWrites.push(message); });

    await recoverTasks({
      fs: restoredFs,
      auditWriter: restoredAudit.audit,
      postProcessors: restoredPostProcessors,
      writeInboxAsync: captureInboxWrite as never,
    });

    const expected = `Summon failed: no contract was created.\n\nTask report:\n${REPORT}`;
    const expectedMetadata = {
      kind: 'creation_rejected', cause: 'no_contract_created', sourceError: 'false',
    };
    expect(restoredFs).not.toBe(fs);
    expect(restoredPostProcessors).not.toBe(firstPostProcessors);
    expect(restoredProcessor).not.toBe(firstProcessor);
    expect(restoredProcessor).toHaveBeenCalledTimes(1);
    expect(firstProcessor).toHaveBeenCalledTimes(1);
    expect(runs()).toBe(1);
    expect(restoredProcessor.mock.calls[0][0]).toEqual({
      content: REPORT, sourceIsError: false,
    });
    expect(restoredQuery).not.toHaveBeenCalled();
    expect(restoredFs.files.get(inputPath)).toBe(inputBytes);
    expect(restoredFs.files.get(counterPath)).toBe('1');
    expect(JSON.parse(restoredFs.files.get(envelopePath)!)).toEqual({
      schema_version: 1,
      content: expected,
      is_error: true,
      metadata: expectedMetadata,
    });
    expect(restoredFs.files.get(`${resultDir}/result.txt`)).toBe(expected);
    expect(restoredFs.files.get(markerPath)).toBe('1');
    expect(restoredFs.files.has(failedPath)).toBe(true);
    expect(restoredFs.files.has(runningPath)).toBe(false);
    expect(restoredFs.files.has(donePath)).toBe(false);
    expect(inboxWrites).toHaveLength(1);
    expect(JSON.parse(inboxWrites[0].content)).toMatchObject({
      fullTaskId: task.id,
      result: expected,
      is_error: true,
      metadata: expectedMetadata,
    });
    expect(deliver).not.toHaveBeenCalled();

    // Phase 3: another new FS from the final file strings must stay terminal.
    const thirdFs = restoreFileModel([...restoredFs.files.entries()] as Array<readonly [string, string]>);
    const thirdAudit = makeAudit();
    const thirdProcessor = vi.fn(createSummonContractExtractPostProcessor({
      claimStore: createSummonCreationClaimStore({ fs: thirdFs }),
      contractQuery: { exists: vi.fn(async () => true) },
    }));
    const thirdPostProcessors = new Map([['summon-contract-extract', thirdProcessor]]);
    const thirdWrites: Array<Record<string, any>> = [];
    const captureThirdInboxWrite = vi.fn(async (
      _fs: FileSystem, _dir: string, message: Record<string, any>,
    ) => { thirdWrites.push(message); });

    await recoverTasks({
      fs: thirdFs,
      auditWriter: thirdAudit.audit,
      postProcessors: thirdPostProcessors,
      writeInboxAsync: captureThirdInboxWrite as never,
    });

    expect(thirdProcessor).not.toHaveBeenCalled();
    expect(thirdWrites).toHaveLength(0);
    expect(await thirdFs.list(TASKS_QUEUES_RUNNING_DIR)).toEqual([]);
    expect(thirdAudit.events.some(row => row[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED)).toBe(false);
    expect(thirdFs.files.get(envelopePath)).toBe(restoredFs.files.get(envelopePath));
    expect(thirdFs.files.get(inputPath)).toBe(inputBytes);
    expect(thirdFs.files.has(failedPath)).toBe(true);
    expect(thirdFs.files.has(runningPath)).toBe(false);
    expect(thirdFs.files.has(donePath)).toBe(false);
  });

  it('D10: envelope commit throw leaves input; recovery post-processes from input exactly', async () => {
    const task = makeSubAgentTask({ postProcessor: 'summon-contract-extract' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const envelopePath = `${resultDir}/${RESULT_ENVELOPE_FILE}`;
    fs.setFailOnWrite(envelopePath);
    const { processor, postProcessors } = makeSummonPostProcessor(fs);
    const { execution, runs } = countingExecution(REPORT);
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await runExecutor(task, { postProcessors, execution, deliver, moveTaskToFailed });

    expect(runs()).toBe(1);
    expect(processor).toHaveBeenCalledTimes(1);
    expect(fs.files.has(envelopePath)).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    expect(moveTaskToFailed).not.toHaveBeenCalled();
    expect(audit.events.some(row =>
      row[0] === TASK_AUDIT_EVENTS.RESULT_WRITE_FAILED && row.some(c => String(c).includes('envelope_commit_failed')),
    )).toBe(true);

    fs.clearFailOnWrite(envelopePath);
    const sendResultSpy = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    await recoverTasks({ fs, auditWriter: audit.audit, postProcessors, sendResult: sendResultSpy });

    const expected = `Summon failed: no contract was created.\n\nTask report:\n${REPORT}`;
    expect(processor).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fs.files.get(envelopePath)!).content).toBe(expected);
    expect(sendResultSpy).toHaveBeenCalledTimes(1);
    expect(sendResultSpy.mock.calls[0][3]).toMatchObject({ content: expected, isError: true });
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
    expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(false);
  });

  it('D11: result.txt projection throw leaves the envelope deliverable; ref-inbox failure falls back inline with full envelope', async () => {
    const task = makeSubAgentTask({ postProcessor: 'summon-contract-extract' });
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const envelopePath = `${resultDir}/${RESULT_ENVELOPE_FILE}`;
    const resultTextPath = `${resultDir}/result.txt`;
    fs.setFailOnWrite(resultTextPath);
    const { postProcessors } = makeSummonPostProcessor(fs);
    const { execution } = countingExecution(REPORT);
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await runExecutor(task, { postProcessors, execution, deliver, moveTaskToFailed });
    const envelopeAfterProjectionFailure = fs.files.get(envelopePath);
    expect(envelopeAfterProjectionFailure).toBeDefined();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(moveTaskToFailed).toHaveBeenCalledWith(task.id);
    expect(audit.events.some(row =>
      row[0] === TASK_AUDIT_EVENTS.RESULT_WRITE_FAILED && row.some(c => String(c).includes('result_text_projection_failed')),
    )).toBe(true);

    // A fresh delivery where the ref-message inbox write fails: the inline retry
    // must carry the whole envelope, not only the summary.
    const fallbackFs = makeInMemoryFs();
    const fallbackTask = makeSubAgentTask({
      id: makeFullTaskId('550e8400-e29b-41d4-a716-446655440099'),
      postProcessor: 'summon-contract-extract',
    });
    const fallbackResultDir = `${TASKS_QUEUES_RESULTS_DIR}/${fallbackTask.id}`;
    const fallbackPost = makeSummonPostProcessor(fallbackFs);
    const fallbackExecution = countingExecution(REPORT).execution;
    const messages: Array<Record<string, any>> = [];
    let inboxCalls = 0;
    const writeInboxAsync = vi.fn(async (_fs: FileSystem, _dir: string, message: Record<string, any>) => {
      inboxCalls += 1;
      if (inboxCalls === 1) throw new Error('ref inbox write failed');
      messages.push(message);
    });
    const fallbackDeliver = (deliveryTask: SubAgentTask, envelope: ProcessedTaskResult, runtime: { fs: FileSystem; auditWriter: AuditLog }) =>
      sendResult(runtime.fs, runtime.auditWriter, deliveryTask, envelope, { writeInboxAsync: writeInboxAsync as never });

    await executeSubAgentTask(fallbackTask, new AbortController().signal, executorDeps(fallbackFs, audit.audit, {
      postProcessors: fallbackPost.postProcessors,
      execution: fallbackExecution,
      deliver: fallbackDeliver,
      moveTaskToFailed: vi.fn().mockResolvedValue(undefined),
    }));

    expect(inboxCalls).toBe(2);
    expect(messages).toHaveLength(1);
    const inline = JSON.parse(messages[0].content) as Record<string, any>;
    const expected = `Summon failed: no contract was created.\n\nTask report:\n${REPORT}`;
    expect(inline).toMatchObject({
      result: expected,
      is_error: true,
      metadata: { kind: 'creation_rejected', cause: 'no_contract_created', sourceError: 'false' },
    });
    expect(inline.resultRef).toBeUndefined();
    expect(inline.summary).toBeUndefined();
    const fallbackEnvelope = fallbackFs.files.get(`${fallbackResultDir}/${RESULT_ENVELOPE_FILE}`);
    expect(fallbackEnvelope).toBeDefined();
    expect(JSON.parse(fallbackEnvelope!).content).toBe(expected);
  });

  it('D12: all inbox attempts fail leaves the envelope/running; recovery resends without re-running the processor', async () => {
    const task = makeSubAgentTask({ postProcessor: 'summon-contract-extract' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const envelopePath = `${resultDir}/${RESULT_ENVELOPE_FILE}`;
    const resultTextPath = `${resultDir}/result.txt`;
    const { processor, postProcessors } = makeSummonPostProcessor(fs);
    const { execution } = countingExecution(REPORT);
    const failingInbox = vi.fn().mockRejectedValue(new Error('inbox down'));
    const failingDeliver = (deliveryTask: SubAgentTask, envelope: ProcessedTaskResult, runtime: { fs: FileSystem; auditWriter: AuditLog }) =>
      sendResult(runtime.fs, runtime.auditWriter, deliveryTask, envelope, { writeInboxAsync: failingInbox as never });
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await runExecutor(task, {
      postProcessors, execution, deliver: failingDeliver, moveTaskToFailed,
    });

    const envelopeBytes = fs.files.get(envelopePath);
    expect(envelopeBytes).toBeDefined();
    expect(fs.files.has(resultTextPath)).toBe(true);
    expect(moveTaskToFailed).not.toHaveBeenCalled();
    expect(processor).toHaveBeenCalledTimes(1);
    expect(audit.events.some(row => row[0] === TASK_AUDIT_EVENTS.RESULT_DELIVERY_FAILED)).toBe(true);

    const retried: Array<Record<string, any>> = [];
    const retryInbox = vi.fn(async (_fs: FileSystem, _dir: string, message: Record<string, any>) => {
      retried.push(message);
    });
    await recoverTasks({ fs, auditWriter: audit.audit, postProcessors, writeInboxAsync: retryInbox as never });

    const expected = `Summon failed: no contract was created.\n\nTask report:\n${REPORT}`;
    expect(processor).toHaveBeenCalledTimes(1);
    expect(fs.files.get(envelopePath)).toBe(envelopeBytes);
    expect(retried).toHaveLength(1);
    expect(JSON.parse(retried[0].content)).toMatchObject({ result: expected, is_error: true });
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
  });

  it('D12: sent-marker write throw keeps the at-least-once resend window with identical content/classification', async () => {
    const task = makeSubAgentTask({ postProcessor: 'summon-contract-extract' });
    seedRunningTask(task);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
    const envelopePath = `${resultDir}/${RESULT_ENVELOPE_FILE}`;
    const markerPath = `${resultDir}/result.txt.sent`;
    fs.setFailOnWrite(markerPath);
    const { processor, postProcessors } = makeSummonPostProcessor(fs);
    const { execution } = countingExecution(REPORT);
    const firstMessages: Array<Record<string, any>> = [];
    const firstInbox = vi.fn(async (_fs: FileSystem, _dir: string, message: Record<string, any>) => {
      firstMessages.push(message);
    });
    const deliver = (deliveryTask: SubAgentTask, envelope: ProcessedTaskResult, runtime: { fs: FileSystem; auditWriter: AuditLog }) =>
      sendResult(runtime.fs, runtime.auditWriter, deliveryTask, envelope, { writeInboxAsync: firstInbox as never });
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);

    await runExecutor(task, { postProcessors, execution, deliver, moveTaskToFailed });

    const envelopeBytes = fs.files.get(envelopePath);
    expect(envelopeBytes).toBeDefined();
    expect(firstMessages).toHaveLength(1);
    expect(fs.files.has(markerPath)).toBe(false);
    expect(moveTaskToFailed).toHaveBeenCalledWith(task.id);
    expect(processor).toHaveBeenCalledTimes(1);

    fs.clearFailOnWrite(markerPath);
    const resent: Array<Record<string, any>> = [];
    const retryInbox = vi.fn(async (_fs: FileSystem, _dir: string, message: Record<string, any>) => {
      resent.push(message);
    });
    await recoverTasks({ fs, auditWriter: audit.audit, postProcessors, writeInboxAsync: retryInbox as never });

    expect(processor).toHaveBeenCalledTimes(1);
    expect(fs.files.get(envelopePath)).toBe(envelopeBytes);
    expect(resent).toHaveLength(1);
    const first = JSON.parse(firstMessages[0].content) as Record<string, any>;
    const second = JSON.parse(resent[0].content) as Record<string, any>;
    expect(second.result).toBe(first.result);
    expect(second.is_error).toBe(first.is_error);
    expect(second.metadata).toEqual(first.metadata);
    expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
  });
});

/**
 * Phase 2292 Step B: post-process input write/recovery durability gate.
 * I01–I06 bind the receipt/stage/path and the forbidden handler/delivery/move.
 */
describe('Phase 2292 Step B: post-process input durability gate', () => {
  const task = makeSubAgentTask({ postProcessor: 'gate' });
  const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
  const inputPath = `${resultDir}/${POST_PROCESS_INPUT_FILE}`;
  const linkPath = `${resultDir}/execution-link.json`;

  function inputReceipt(kind: 'committed_platform_limited' | 'committed_durability_unknown'): AtomicWriteResult {
    return { kind, error: Object.assign(new Error(`phase2292 input ${kind}`), {
      code: kind === 'committed_platform_limited' ? 'EINVAL' : 'EIO',
      errno: kind === 'committed_platform_limited' ? -22 : -5,
      syscall: 'fsync',
      path: inputPath,
      dest: inputPath,
    }) };
  }

  function seedRunning(filesystem: InMemoryFs, runningTask: SubAgentTask): void {
    const taskPath = `${TASKS_QUEUES_RUNNING_DIR}/${runningTask.id}.json`;
    filesystem.files.set(taskPath, JSON.stringify(runningTask));
    filesystem.list = vi.fn().mockImplementation(async (dir: string) => {
      if (dir === TASKS_QUEUES_RUNNING_DIR) return [{ name: `${runningTask.id}.json`, path: taskPath }];
      const prefix = `${dir.replace(/\/$/, '')}/`;
      return [...filesystem.files.keys()]
        .filter(key => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map(key => ({ name: key.slice(prefix.length), path: key }));
    });
  }

  function recoveryDeps(filesystem: InMemoryFs, auditWriter: AuditLog, processor?: PostProcessor): RecoverTasksDeps {
    return {
      fs: filesystem,
      auditWriter,
      sendResult: vi.fn().mockResolvedValue(undefined),
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      sendToolResult: vi.fn().mockResolvedValue(undefined),
      postProcessors: processor
        ? new Map<string, PostProcessor>([['gate', processor]])
        : new Map<string, PostProcessor>(),
    };
  }

  function restore(filesystem: InMemoryFs): InMemoryFs {
    const next = makeInMemoryFs();
    for (const [key, value] of filesystem.files) next.files.set(key, value);
    seedRunning(next, task);
    return next;
  }

  function auditRows(audit: ReturnType<typeof makeAudit>, context: string): Array<[string, ...(string | number)[]]> {
    return audit.events.filter(row => row.some(col => String(col).includes(context)));
  }

  it('I01: executor Phase 2 × W — only durable admits handler/delivery/moves', async () => {
    {
      const fs = makeInMemoryFs();
      const audit = makeAudit();
      const processor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
        schema_version: 1 as const, content: input.content, isError: input.sourceIsError,
      }));
      const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
      const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
      const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);
      await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
        postProcessors: new Map<string, PostProcessor>([['gate', processor]]),
        deliver, moveTaskToDone, moveTaskToFailed,
      }));
      expect(processor).toHaveBeenCalledTimes(1);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(moveTaskToDone).toHaveBeenCalledTimes(1);
      expect(moveTaskToFailed).not.toHaveBeenCalled();
    }

    const cases: Array<{ name: string; receipt?: AtomicWriteResult; throwWrite?: boolean }> = [
      { name: 'platform_limited', receipt: inputReceipt('committed_platform_limited') },
      { name: 'durability_unknown', receipt: inputReceipt('committed_durability_unknown') },
      { name: 'undefined_receipt', receipt: undefined },
      { name: 'throw', throwWrite: true },
    ];
    for (const item of cases) {
      const fs = makeInMemoryFs();
      const audit = makeAudit();
      const processor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
        schema_version: 1 as const, content: input.content, isError: input.sourceIsError,
      }));
      const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
      const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
      const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);
      if (item.throwWrite) fs.setFailOnWrite(inputPath);
      else fs.setReceiptOnWrite(inputPath, item.receipt);
      await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
        postProcessors: new Map<string, PostProcessor>([['gate', processor]]),
        deliver, moveTaskToDone, moveTaskToFailed,
      }));
      expect(processor, item.name).not.toHaveBeenCalled();
      expect(deliver, item.name).not.toHaveBeenCalled();
      expect(moveTaskToDone, item.name).not.toHaveBeenCalled();
      expect(moveTaskToFailed, item.name).not.toHaveBeenCalled();
      expect(fs.files.has(inputPath), item.name).toBe(!item.throwWrite);
      expect(fs.files.has(linkPath), item.name).toBe(true);
      const rows = auditRows(audit, 'post_process_input_persist');
      expect(rows.length, item.name).toBe(1);
      const text = rows[0].join(' ');
      if (item.throwWrite) {
        expect(text).toContain('ENOSPC');
      } else if (item.receipt !== undefined) {
        expect(text).toContain('"recordKind":"post_process_input"');
        expect(text).toContain(`"receiptKind":"${item.receipt.kind}"`);
        expect(text).toContain('"stage":"write_receipt"');
        expect(text).toContain(item.receipt.kind === 'committed_platform_limited' ? 'EINVAL' : 'EIO');
      } else {
        expect(text).toContain('"recordKind":"post_process_input"');
        expect(text).toContain('"stage":"write_receipt"');
        expect(text).toContain('no AtomicWriteResult receipt');
      }
    }
  });

  it('I02: rewriting the same existing input × S — no rewrite; success proceeds, failure keeps bytes', async () => {
    for (const kind of ['committed_platform_limited', 'committed_durability_unknown'] as const) {
      const first = makeInMemoryFs();
      first.setReceiptOnWrite(inputPath, inputReceipt(kind));
      await expect(writePostProcessInput(first, resultDir, 'same content', false))
        .rejects.toBeInstanceOf(ExecutionRecordDurabilityError);
      const bytes = first.files.get(inputPath);
      expect(bytes).toBeDefined();

      for (const stage of ['sync_file', 'sync_parent'] as const) {
        const next = makeInMemoryFs();
        for (const [key, value] of first.files) next.files.set(key, value);
        const cause = Object.assign(new Error(`phase2292 ${stage} EIO`), {
          code: 'EIO', errno: -5, syscall: 'fsync',
          path: stage === 'sync_file' ? inputPath : resultDir,
        });
        next.syncSync = vi.fn((syncPath: string) => {
          if (stage === 'sync_file' && syncPath === inputPath) throw cause;
          if (stage === 'sync_parent' && syncPath === resultDir) throw cause;
        });
        await expect(writePostProcessInput(next, resultDir, 'same content', false)).rejects.toMatchObject({
          name: 'ExecutionRecordDurabilityError',
          location: { kind: 'post_process_input', path: inputPath },
          stage,
          cause,
        });
        expect(next.files.get(inputPath)).toBe(bytes);
        expect(vi.mocked(next.writeAtomic).mock.calls.filter(([p]) => p === inputPath)).toHaveLength(0);
      }

      const success = makeInMemoryFs();
      for (const [key, value] of first.files) success.files.set(key, value);
      const syncCalls: string[] = [];
      success.syncSync = vi.fn((syncPath: string) => { syncCalls.push(syncPath); });
      await expect(writePostProcessInput(success, resultDir, 'same content', false)).resolves.toBeUndefined();
      expect(success.files.get(inputPath)).toBe(bytes);
      expect(vi.mocked(success.writeAtomic).mock.calls.filter(([p]) => p === inputPath)).toHaveLength(0);
      expect(syncCalls).toEqual([inputPath, resultDir]);
    }
  });

  it('I03: recovery input-only × S × source_is_error — failure holds with counters untouched; success replays once', async () => {
    for (const sourceIsError of [false, true]) {
      for (const fault of ['none', 'sync_file', 'sync_parent'] as const) {
        const fs = makeInMemoryFs();
        const audit = makeAudit();
        seedRunning(fs, task);
        const bytes = JSON.stringify({ schema_version: 1, content: 'raw from disk', source_is_error: sourceIsError });
        fs.files.set(inputPath, bytes);
        fs.files.set(`${resultDir}/post-process.defer-count`, '1');
        fs.files.set(`${resultDir}/result.txt.retry-count`, '2');
        if (fault !== 'none') {
          fs.syncSync = vi.fn((syncPath: string) => {
            if (fault === 'sync_file' && syncPath === inputPath) {
              throw Object.assign(new Error('phase2292 input sync EIO'), { code: 'EIO', syscall: 'fsync', path: inputPath });
            }
            if (fault === 'sync_parent' && syncPath === resultDir) {
              throw Object.assign(new Error('phase2292 parent sync EIO'), { code: 'EIO', syscall: 'fsync', path: resultDir });
            }
          });
        }
        const processor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
          schema_version: 1 as const, content: `replayed:${input.content}`, isError: input.sourceIsError,
        }));
        const deps = recoveryDeps(fs, audit.audit, processor);
        await recoverTasks(deps);

        if (fault === 'none') {
          expect(processor, `${sourceIsError}/${fault}`).toHaveBeenCalledTimes(1);
          expect(processor.mock.calls[0][0]).toEqual({ content: 'raw from disk', sourceIsError });
          expect(deps.sendResult).toHaveBeenCalledTimes(1);
          expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(sourceIsError);
          expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(!sourceIsError);
          expect(fs.files.get(inputPath)).toBe(bytes);
        } else {
          expect(processor, `${sourceIsError}/${fault}`).not.toHaveBeenCalled();
          expect(deps.sendResult, `${sourceIsError}/${fault}`).not.toHaveBeenCalled();
          expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);
          expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(false);
          expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(false);
          expect(fs.files.get(inputPath)).toBe(bytes);
          expect(fs.files.get(`${resultDir}/post-process.defer-count`)).toBe('1');
          expect(fs.files.get(`${resultDir}/result.txt.retry-count`)).toBe('2');
          const rows = auditRows(audit, 'post_process_input_durability_failed');
          expect(rows).toHaveLength(1);
          expect(rows[0].join(' ')).toContain(fault);
          expect(rows[0].join(' ')).toContain('"recordKind":"post_process_input"');
        }
      }
    }
  });

  it('I04: different existing input is a typed conflict with the complete candidate; empty/whitespace are legal', async () => {
    const fs = makeInMemoryFs();
    const originalBytes = JSON.stringify({ schema_version: 1, content: 'old', source_is_error: false });
    fs.files.set(inputPath, originalBytes);
    const longCandidate = `${'多字节-'.repeat(80)}END-2292`;
    let conflict: unknown;
    try {
      await writePostProcessInput(fs, resultDir, longCandidate, false);
    } catch (err) {
      conflict = err;
    }
    expect(conflict).toBeInstanceOf(PostProcessInputRecordError);
    expect(conflict).toMatchObject({ path: inputPath, reason: 'conflict' });
    const message = (conflict as Error).message;
    expect(message).toContain('conflict');
    expect(message).toContain('candidate');
    expect(message).toContain(longCandidate);
    expect(message).toContain('END-2292');
    expect(fs.files.get(inputPath)).toBe(originalBytes);

    await expect(writePostProcessInput(fs, resultDir, 'old', true)).rejects.toMatchObject({
      path: inputPath, reason: 'conflict',
    });
    expect(fs.files.get(inputPath)).toBe(originalBytes);

    for (const content of ['', '  \n\t']) {
      fs.files.set(inputPath, JSON.stringify({ schema_version: 1, content, source_is_error: false }));
      const writesBefore = vi.mocked(fs.writeAtomic).mock.calls.filter(([p]) => p === inputPath).length;
      await expect(writePostProcessInput(fs, resultDir, content, false)).resolves.toBeUndefined();
      expect(fs.files.get(inputPath)).toBe(JSON.stringify({ schema_version: 1, content, source_is_error: false }));
      expect(vi.mocked(fs.writeAtomic).mock.calls.filter(([p]) => p === inputPath).length).toBe(writesBefore);
    }
  });

  it('I05: read/parse/shape failures are typed and preserve the original; disappearance does not re-execute', async () => {
    const corruptCases: Array<{ name: string; raw: string; reason: string }> = [
      { name: 'bad-json', raw: '{not json', reason: 'corrupt' },
      { name: 'missing-version', raw: JSON.stringify({ content: 'c', source_is_error: false }), reason: 'corrupt' },
      { name: 'future-version', raw: JSON.stringify({ schema_version: 2, content: 'c', source_is_error: false }), reason: 'unsupported_version' },
      { name: 'bad-content', raw: JSON.stringify({ schema_version: 1, content: 3, source_is_error: false }), reason: 'corrupt' },
      { name: 'bad-boolean', raw: JSON.stringify({ schema_version: 1, content: 'c', source_is_error: 'false' }), reason: 'corrupt' },
    ];
    for (const item of corruptCases) {
      const local = makeInMemoryFs();
      local.files.set(inputPath, item.raw);
      await expect(readPostProcessInput(local, resultDir), item.name).rejects.toMatchObject({
        name: 'PostProcessInputRecordError', path: inputPath, reason: item.reason,
      });
      expect(local.files.get(inputPath), item.name).toBe(item.raw);
      expect(vi.mocked(local.writeAtomic).mock.calls.filter(([p]) => p === inputPath), item.name).toHaveLength(0);
    }

    const io = makeInMemoryFs();
    const ioError = Object.assign(new Error('phase2292 input read EIO'), {
      code: 'EIO', errno: -5, syscall: 'read', path: inputPath,
    });
    io.read = vi.fn(async (readPath: string) => {
      if (readPath === inputPath) throw ioError;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await expect(readPostProcessInput(io, resultDir)).rejects.toMatchObject({
      name: 'PostProcessInputRecordError', path: inputPath, reason: 'read', cause: ioError,
    });

    const disappeared = makeInMemoryFs();
    const audit = makeAudit();
    seedRunning(disappeared, task);
    const realExists = disappeared.exists;
    disappeared.exists = vi.fn(async (p: string) => p === inputPath ? true : realExists(p));
    const realRead = disappeared.read;
    disappeared.read = vi.fn(async (p: string) => {
      if (p === inputPath) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      return realRead(p);
    });
    const processor = vi.fn();
    const deps = recoveryDeps(disappeared, audit.audit, processor as unknown as PostProcessor);
    await recoverTasks(deps);
    expect(processor).not.toHaveBeenCalled();
    expect(deps.sendResult).not.toHaveBeenCalled();
    expect(disappeared.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);
    expect(auditRows(audit, 'post_process_input_read_failed')).toHaveLength(1);
  });

  it('I06: non-durable input → second FS confirmation failure → third FS succeeds once, no second LLM', async () => {
    const first = makeInMemoryFs();
    const firstAudit = makeAudit();
    seedRunning(first, task);
    first.setReceiptOnWrite(inputPath, inputReceipt('committed_durability_unknown'));
    const runs = { count: 0 };
    const execution = makeTaskExecutionStub(identity => {
      runs.count += 1;
      return { identity, kind: 'completed', content: 'raw from disk', recovery: 'none' };
    });
    const processor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
      schema_version: 1 as const, content: `processed:${input.content}`, isError: input.sourceIsError,
    }));
    await executeSubAgentTask(task, new AbortController().signal, executorDeps(first, firstAudit.audit, {
      postProcessors: new Map<string, PostProcessor>([['gate', processor as PostProcessor]]),
      execution,
    }));
    expect(runs.count).toBe(1);
    expect(processor).not.toHaveBeenCalled();
    const bytes = first.files.get(inputPath);
    expect(bytes).toBeDefined();
    expect(first.files.has(linkPath)).toBe(true);
    const linkBytes = first.files.get(linkPath);

    const second = restore(first);
    const secondCause = Object.assign(new Error('phase2292 second input sync EIO'), {
      code: 'EIO', errno: -5, syscall: 'fsync', path: inputPath,
    });
    second.syncSync = vi.fn((syncPath: string) => {
      if (syncPath === inputPath) throw secondCause;
    });
    const secondAudit = makeAudit();
    const secondProcessor = vi.fn();
    const secondDeps = recoveryDeps(second, secondAudit.audit, secondProcessor as unknown as PostProcessor);
    await recoverTasks(secondDeps);
    expect(secondProcessor).not.toHaveBeenCalled();
    expect(secondDeps.sendResult).not.toHaveBeenCalled();
    expect(second.files.get(inputPath)).toBe(bytes);
    expect(second.files.get(linkPath)).toBe(linkBytes);
    expect(second.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);
    expect(runs.count).toBe(1);
    expect(auditRows(secondAudit, 'post_process_input_durability_failed')).toHaveLength(1);

    const third = restore(second);
    const thirdAudit = makeAudit();
    const thirdProcessor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
      schema_version: 1 as const, content: `processed:${input.content}`, isError: input.sourceIsError,
    }));
    const thirdDeps = recoveryDeps(third, thirdAudit.audit, thirdProcessor as PostProcessor);
    await recoverTasks(thirdDeps);
    expect(thirdProcessor).toHaveBeenCalledTimes(1);
    expect(thirdDeps.sendResult).toHaveBeenCalledTimes(1);
    expect(third.files.get(inputPath)).toBe(bytes);
    expect(runs.count).toBe(1);
    expect(third.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(true);
  });
});

/**
 * Phase 2292 Step C: result-envelope commit/read confirmation and reuse.
 * E01–E07 bind the three commit entries and both read entry points.
 */
describe('Phase 2292 Step C: result envelope durability gate', () => {
  const task = makeSubAgentTask({ postProcessor: 'gate' });
  const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
  const inputPath = `${resultDir}/${POST_PROCESS_INPUT_FILE}`;
  const envelopePath = `${resultDir}/${RESULT_ENVELOPE_FILE}`;
  const markerPath = `${resultDir}/result.txt.sent`;
  const retryPath = `${resultDir}/result.txt.retry-count`;

  type Fault = { name: string; receipt?: AtomicWriteResult; throwWrite?: boolean };

  function envelopeReceipt(kind: 'committed_platform_limited' | 'committed_durability_unknown'): AtomicWriteResult {
    return { kind, error: Object.assign(new Error(`phase2292 envelope ${kind}`), {
      code: kind === 'committed_platform_limited' ? 'EINVAL' : 'EIO',
      errno: kind === 'committed_platform_limited' ? -22 : -5,
      syscall: 'fsync',
      path: envelopePath,
      dest: envelopePath,
    }) };
  }

  const faults: Fault[] = [
    { name: 'durable' },
    { name: 'platform_limited', receipt: envelopeReceipt('committed_platform_limited') },
    { name: 'durability_unknown', receipt: envelopeReceipt('committed_durability_unknown') },
    { name: 'undefined_receipt', receipt: undefined },
    { name: 'throw', throwWrite: true },
  ];

  function applyFault(filesystem: InMemoryFs, fault: Fault): void {
    if (fault.throwWrite) filesystem.setFailOnWrite(envelopePath);
    else if (fault.name !== 'durable') filesystem.setReceiptOnWrite(envelopePath, fault.receipt);
  }

  function seedRunning(filesystem: InMemoryFs): void {
    const taskPath = `${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`;
    filesystem.files.set(taskPath, JSON.stringify(task));
    filesystem.list = vi.fn().mockImplementation(async (dir: string) => {
      if (dir === TASKS_QUEUES_RUNNING_DIR) return [{ name: `${task.id}.json`, path: taskPath }];
      const prefix = `${dir.replace(/\/$/, '')}/`;
      return [...filesystem.files.keys()]
        .filter(key => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map(key => ({ name: key.slice(prefix.length), path: key }));
    });
  }

  function restore(filesystem: InMemoryFs): InMemoryFs {
    const next = makeInMemoryFs();
    for (const [key, value] of filesystem.files) next.files.set(key, value);
    seedRunning(next);
    return next;
  }

  function auditRows(audit: ReturnType<typeof makeAudit>, context: string): Array<[string, ...(string | number)[]]> {
    return audit.events.filter(row => row.some(col => String(col).includes(context)));
  }

  it('E01: live commit × W — only durable authorizes projection/delivery/terminal', async () => {
    for (const fault of faults) {
      const fs = makeInMemoryFs();
      const audit = makeAudit();
      applyFault(fs, fault);
      const processor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
        schema_version: 1 as const, content: `processed:${input.content}`, isError: input.sourceIsError,
      }));
      const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
      const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
      const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);
      await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
        postProcessors: new Map<string, PostProcessor>([['gate', processor as PostProcessor]]),
        deliver, moveTaskToDone, moveTaskToFailed,
      }));
      const inputBytes = JSON.stringify({ schema_version: 1, content: 'raw result', source_is_error: false });

      if (fault.name === 'durable') {
        expect(processor, fault.name).toHaveBeenCalledTimes(1);
        expect(deliver, fault.name).toHaveBeenCalledTimes(1);
        expect(moveTaskToDone, fault.name).toHaveBeenCalledTimes(1);
        continue;
      }
      expect(processor, fault.name).toHaveBeenCalledTimes(1);
      expect(deliver, fault.name).not.toHaveBeenCalled();
      expect(moveTaskToDone, fault.name).not.toHaveBeenCalled();
      expect(moveTaskToFailed, fault.name).not.toHaveBeenCalled();
      expect(fs.files.get(inputPath), fault.name).toBe(inputBytes);
      expect(fs.files.has(envelopePath), fault.name).toBe(!fault.throwWrite);
      expect(fs.files.has(`${resultDir}/result.txt`), fault.name).toBe(false);
      const rows = auditRows(audit, 'envelope_commit_failed');
      expect(rows.length, fault.name).toBe(1);
      if (fault.receipt !== undefined) {
        expect(rows[0].join(' ')).toContain('"recordKind":"result_envelope"');
        expect(rows[0].join(' ')).toContain(`"receiptKind":"${fault.receipt.kind}"`);
      }
    }
  });

  it('E01: recovery input replay commit × W — non-durable never delivers or moves', async () => {
    for (const fault of faults) {
      const fs = makeInMemoryFs();
      const audit = makeAudit();
      seedRunning(fs);
      const inputBytes = JSON.stringify({ schema_version: 1, content: 'raw from disk', source_is_error: true });
      fs.files.set(inputPath, inputBytes);
      applyFault(fs, fault);
      const processor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
        schema_version: 1 as const, content: `replayed:${input.content}`, isError: input.sourceIsError,
      }));
      const sendResult = vi.fn().mockResolvedValue(undefined);
      const sendFallbackResult = vi.fn().mockResolvedValue(undefined);
      await recoverTasks({
        fs, auditWriter: audit.audit, sendResult, sendFallbackResult,
        sendToolResult: vi.fn().mockResolvedValue(undefined),
        postProcessors: new Map<string, PostProcessor>([['gate', processor as PostProcessor]]),
      });

      expect(processor, fault.name).toHaveBeenCalledTimes(1);
      if (fault.name === 'durable') {
        expect(sendResult, fault.name).toHaveBeenCalledTimes(1);
        expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`), fault.name).toBe(true);
        continue;
      }
      expect(sendResult, fault.name).not.toHaveBeenCalled();
      expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`), fault.name).toBe(true);
      expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`), fault.name).toBe(false);
      expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`), fault.name).toBe(false);
      expect(fs.files.get(inputPath), fault.name).toBe(inputBytes);
      expect(fs.files.has(envelopePath), fault.name).toBe(!fault.throwWrite);
    }
  });

  it('E01: Step J migrate commit × W — migration stays indeterminate without authority', async () => {
    for (const fault of faults) {
      const fs = makeInMemoryFs();
      const audit = makeAudit();
      seedRunning(fs);
      const metaBytes = JSON.stringify({ schema_version: 1, is_error: true, metadata: { contractId: 'c-2292' } });
      const textBytes = 'step J content';
      fs.files.set(`${resultDir}/${RESULT_META_FILE}`, metaBytes);
      fs.files.set(`${resultDir}/result.txt`, textBytes);
      applyFault(fs, fault);
      const sendResult = vi.fn().mockResolvedValue(undefined);
      await recoverTasks({
        fs, auditWriter: audit.audit, sendResult,
        sendFallbackResult: vi.fn().mockResolvedValue(undefined),
        sendToolResult: vi.fn().mockResolvedValue(undefined),
        postProcessors: new Map(),
      });

      expect(fs.files.get(`${resultDir}/${RESULT_META_FILE}`), fault.name).toBe(metaBytes);
      expect(fs.files.get(`${resultDir}/result.txt`), fault.name).toBe(textBytes);
      if (fault.name === 'durable') {
        expect(sendResult, fault.name).toHaveBeenCalledTimes(1);
        expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`), fault.name).toBe(true);
        continue;
      }
      expect(sendResult, fault.name).not.toHaveBeenCalled();
      expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`), fault.name).toBe(true);
      expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`), fault.name).toBe(false);
      expect(fs.files.has(envelopePath), fault.name).toBe(!fault.throwWrite);
      expect(auditRows(audit, 'stepj_intermediate_migrate_failed').length, fault.name).toBe(1);
    }
  });

  it('E02: ordinary recovery store.read × S — confirmation failure holds and cannot fall back to input', async () => {
    const envelope: ProcessedTaskResult = { schema_version: 1, content: 'authoritative', isError: false };
    for (const stage of ['sync_file', 'sync_parent'] as const) {
      const fs = makeInMemoryFs();
      const audit = makeAudit();
      seedRunning(fs);
      fs.files.set(inputPath, JSON.stringify({ schema_version: 1, content: 'must not replay', source_is_error: false }));
      fs.files.set(envelopePath, envelopeDiskJson(envelope));
      fs.files.set(retryPath, '2');
      fs.syncSync = vi.fn((syncPath: string) => {
        if (stage === 'sync_file' && syncPath === envelopePath) {
          throw Object.assign(new Error('phase2292 envelope file EIO'), { code: 'EIO', syscall: 'fsync', path: envelopePath });
        }
        if (stage === 'sync_parent' && syncPath === resultDir) {
          throw Object.assign(new Error('phase2292 envelope parent EIO'), { code: 'EIO', syscall: 'fsync', path: resultDir });
        }
      });
      const processor = vi.fn();
      const sendResult = vi.fn().mockResolvedValue(undefined);
      await recoverTasks({
        fs, auditWriter: audit.audit, sendResult,
        sendFallbackResult: vi.fn().mockResolvedValue(undefined),
        sendToolResult: vi.fn().mockResolvedValue(undefined),
        postProcessors: new Map<string, PostProcessor>([['gate', processor as unknown as PostProcessor]]),
      });
      expect(processor, stage).not.toHaveBeenCalled();
      expect(sendResult, stage).not.toHaveBeenCalled();
      expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`), stage).toBe(true);
      expect(fs.files.has(`${TASKS_QUEUES_PENDING_DIR}/${task.id}.json`), stage).toBe(false);
      expect(fs.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`), stage).toBe(false);
      expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`), stage).toBe(false);
      expect(fs.files.get(retryPath), stage).toBe('2');
      expect(auditRows(audit, 'envelope_read_failed').length, stage).toBe(1);
    }

    const success = makeInMemoryFs();
    const successAudit = makeAudit();
    seedRunning(success);
    success.files.set(envelopePath, envelopeDiskJson(envelope));
    const successSend = vi.fn().mockResolvedValue(undefined);
    await recoverTasks({
      fs: success, auditWriter: successAudit.audit, sendResult: successSend,
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      sendToolResult: vi.fn().mockResolvedValue(undefined),
      postProcessors: new Map(),
    });
    expect(successSend).toHaveBeenCalledTimes(1);
    expect(successSend.mock.calls[0][3]).toEqual(envelope);
    expect(success.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`)).toBe(true);
  });

  it('E02: sent recovery store.read × S — no resend/processor/move while the envelope is unconfirmed', async () => {
    const envelope: ProcessedTaskResult = { schema_version: 1, content: 'sent authority', isError: true };
    for (const stage of ['sync_file', 'sync_parent'] as const) {
      const fs = makeInMemoryFs();
      const audit = makeAudit();
      seedRunning(fs);
      fs.files.set(markerPath, '1');
      fs.files.set(envelopePath, envelopeDiskJson(envelope));
      let parentSyncCount = 0;
      fs.syncSync = vi.fn((syncPath: string) => {
        if (stage === 'sync_file' && syncPath === envelopePath) {
          throw Object.assign(new Error('phase2292 sent envelope EIO'), { code: 'EIO', syscall: 'fsync', path: envelopePath });
        }
        if (stage === 'sync_parent' && syncPath === resultDir) {
          parentSyncCount += 1;
          // The first parent sync belongs to marker confirmation; the second is
          // the envelope read under test.
          if (parentSyncCount >= 2) {
            throw Object.assign(new Error('phase2292 sent parent EIO'), { code: 'EIO', syscall: 'fsync', path: resultDir });
          }
        }
      });
      const sendResult = vi.fn().mockResolvedValue(undefined);
      const processor = vi.fn();
      await recoverTasks({
        fs, auditWriter: audit.audit, sendResult,
        sendFallbackResult: vi.fn().mockResolvedValue(undefined),
        sendToolResult: vi.fn().mockResolvedValue(undefined),
        postProcessors: new Map<string, PostProcessor>([['gate', processor as unknown as PostProcessor]]),
      });
      expect(sendResult, stage).not.toHaveBeenCalled();
      expect(processor, stage).not.toHaveBeenCalled();
      expect(fs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`), stage).toBe(true);
      expect(fs.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`), stage).toBe(false);
      expect(fs.files.get(markerPath), stage).toBe('1');
      expect(auditRows(audit, 'sent_envelope_read_failed').length, stage).toBe(1);
    }

    const success = makeInMemoryFs();
    const successAudit = makeAudit();
    seedRunning(success);
    success.files.set(markerPath, '1');
    success.files.set(envelopePath, envelopeDiskJson(envelope));
    const successSend = vi.fn().mockResolvedValue(undefined);
    await recoverTasks({
      fs: success, auditWriter: successAudit.audit, sendResult: successSend,
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      sendToolResult: vi.fn().mockResolvedValue(undefined),
      postProcessors: new Map(),
    });
    expect(successSend).not.toHaveBeenCalled();
    expect(success.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
  });

  it('E02: Step J migrated then second read × S — a later unconfirmed read never re-runs or re-sends', async () => {
    const first = makeInMemoryFs();
    const audit = makeAudit();
    seedRunning(first);
    first.files.set(`${resultDir}/${RESULT_META_FILE}`, JSON.stringify({ schema_version: 1, is_error: true }));
    first.files.set(`${resultDir}/result.txt`, 'step J body');
    const firstSend = vi.fn().mockRejectedValue(new Error('inbox down'));
    const firstFallback = vi.fn().mockRejectedValue(new Error('inbox still down'));
    await recoverTasks({
      fs: first, auditWriter: audit.audit, sendResult: firstSend, sendFallbackResult: firstFallback,
      sendToolResult: vi.fn().mockResolvedValue(undefined), postProcessors: new Map(),
    });
    const migratedBytes = first.files.get(envelopePath);
    expect(migratedBytes).toBeDefined();
    expect(first.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);

    const second = restore(first);
    second.syncSync = vi.fn((syncPath: string) => {
      if (syncPath === envelopePath) {
        throw Object.assign(new Error('phase2292 migrated envelope EIO'), { code: 'EIO', syscall: 'fsync', path: envelopePath });
      }
    });
    const secondAudit = makeAudit();
    const secondSend = vi.fn().mockResolvedValue(undefined);
    const secondProcessor = vi.fn();
    await recoverTasks({
      fs: second, auditWriter: secondAudit.audit, sendResult: secondSend,
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      sendToolResult: vi.fn().mockResolvedValue(undefined),
      postProcessors: new Map<string, PostProcessor>([['gate', secondProcessor as unknown as PostProcessor]]),
    });
    expect(secondProcessor).not.toHaveBeenCalled();
    expect(secondSend).not.toHaveBeenCalled();
    expect(second.files.get(envelopePath)).toBe(migratedBytes);
    expect(second.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);
    expect(auditRows(secondAudit, 'envelope_read_failed')).toHaveLength(1);

    const third = restore(second);
    const thirdAudit = makeAudit();
    const thirdSend = vi.fn().mockResolvedValue(undefined);
    await recoverTasks({
      fs: third, auditWriter: thirdAudit.audit, sendResult: thirdSend,
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      sendToolResult: vi.fn().mockResolvedValue(undefined), postProcessors: new Map(),
    });
    expect(thirdSend).toHaveBeenCalledTimes(1);
    expect(thirdSend.mock.calls[0][3]).toEqual({ schema_version: 1, content: 'step J body', isError: true });
    expect(third.files.get(envelopePath)).toBe(migratedBytes);
    expect(third.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
  });

  it('E03: live re-entry — a non-durable envelope never re-runs the handler before confirmation', async () => {
    const first = makeInMemoryFs();
    const firstAudit = makeAudit();
    seedRunning(first);
    first.setReceiptOnWrite(envelopePath, envelopeReceipt('committed_durability_unknown'));
    const runs = { count: 0 };
    const execution = makeTaskExecutionStub(identity => {
      runs.count += 1;
      return { identity, kind: 'completed', content: 'raw result', recovery: 'none' };
    });
    const processor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
      schema_version: 1 as const, content: `processed:${input.content}`, isError: true,
    }));
    const firstDeliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    await executeSubAgentTask(task, new AbortController().signal, executorDeps(first, firstAudit.audit, {
      postProcessors: new Map<string, PostProcessor>([['gate', processor as PostProcessor]]),
      execution, deliver: firstDeliver,
    }));
    expect(processor).toHaveBeenCalledTimes(1);
    expect(firstDeliver).not.toHaveBeenCalled();
    const envelopeBytes = first.files.get(envelopePath);
    const inputBytes = first.files.get(inputPath);
    expect(envelopeBytes).toBeDefined();

    const second = makeInMemoryFs();
    for (const [key, value] of first.files) second.files.set(key, value);
    seedRunning(second);
    second.syncSync = vi.fn((syncPath: string) => {
      if (syncPath === envelopePath) {
        throw Object.assign(new Error('phase2292 reentry envelope EIO'), { code: 'EIO', syscall: 'fsync', path: envelopePath });
      }
    });
    const secondAudit = makeAudit();
    const secondDeliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    await executeSubAgentTask(task, new AbortController().signal, executorDeps(second, secondAudit.audit, {
      postProcessors: new Map<string, PostProcessor>([['gate', processor as PostProcessor]]),
      execution, deliver: secondDeliver,
    }));
    expect(processor).toHaveBeenCalledTimes(1);
    expect(secondDeliver).not.toHaveBeenCalled();
    expect(second.files.get(envelopePath)).toBe(envelopeBytes);
    expect(second.files.get(inputPath)).toBe(inputBytes);
    expect(runs.count).toBe(1);
    expect(auditRows(secondAudit, 'envelope_read_failed')).toHaveLength(1);

    const third = makeInMemoryFs();
    for (const [key, value] of second.files) third.files.set(key, value);
    seedRunning(third);
    const thirdAudit = makeAudit();
    const thirdDeliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToFailed = vi.fn().mockResolvedValue(undefined);
    await executeSubAgentTask(task, new AbortController().signal, executorDeps(third, thirdAudit.audit, {
      postProcessors: new Map<string, PostProcessor>([['gate', processor as PostProcessor]]),
      execution, deliver: thirdDeliver, moveTaskToFailed,
    }));
    expect(processor).toHaveBeenCalledTimes(1);
    expect(thirdDeliver).toHaveBeenCalledTimes(1);
    expect(thirdDeliver.mock.calls[0][1]).toEqual({ schema_version: 1, content: 'processed:raw result', isError: true });
    expect(third.files.get(envelopePath)).toBe(envelopeBytes);
    expect(third.files.get(inputPath)).toBe(inputBytes);
    expect(runs.count).toBe(1);
    expect(moveTaskToFailed).toHaveBeenCalledTimes(1);
  });

  it('E04: same result is a no-op; metadata order is irrelevant; semantic differences conflict', async () => {
    const fs = makeInMemoryFs();
    const store = createProcessedResultStore(fs);
    const original: ProcessedTaskResult = {
      schema_version: 1, content: 'authority', isError: false, metadata: { alpha: '1', beta: '2' },
    };
    await store.commit(task.id, original);
    const bytes = fs.files.get(envelopePath);
    const writesAfterFirst = vi.mocked(fs.writeAtomic).mock.calls.filter(([p]) => p === envelopePath).length;

    await store.commit(task.id, { ...original });
    expect(vi.mocked(fs.writeAtomic).mock.calls.filter(([p]) => p === envelopePath).length).toBe(writesAfterFirst);

    await store.commit(task.id, {
      schema_version: 1, content: 'authority', isError: false, metadata: { beta: '2', alpha: '1' },
    });
    expect(vi.mocked(fs.writeAtomic).mock.calls.filter(([p]) => p === envelopePath).length).toBe(writesAfterFirst);
    expect(fs.files.get(envelopePath)).toBe(bytes);

    const conflicts: ProcessedTaskResult[] = [
      { schema_version: 1, content: 'different', isError: false, metadata: { alpha: '1', beta: '2' } },
      { schema_version: 1, content: 'authority', isError: true, metadata: { alpha: '1', beta: '2' } },
      { schema_version: 1, content: 'authority', isError: false, metadata: { alpha: '1', beta: '3' } },
      { schema_version: 1, content: 'authority', isError: false },
      { schema_version: 1, content: 'authority', isError: false, metadata: {} },
    ];
    for (const candidate of conflicts) {
      let err: unknown;
      try {
        await store.commit(task.id, candidate);
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(ProcessedResultConflictError);
      expect((err as ProcessedResultConflictError).taskId).toBe(task.id);
      expect((err as ProcessedResultConflictError).message).toContain(task.id);
      expect((err as ProcessedResultConflictError).message).toContain(envelopePath);
      expect((err as ProcessedResultConflictError).message).toContain('candidate');
      expect(fs.files.get(envelopePath)).toBe(bytes);
      expect(vi.mocked(fs.writeAtomic).mock.calls.filter(([p]) => p === envelopePath).length).toBe(writesAfterFirst);
    }
  });

  it('E05: parse/read failures stay typed; durability errors are not rewritten as read/corrupt; recovery holds', async () => {
    const fs = makeInMemoryFs();
    const store = createProcessedResultStore(fs);
    const badCases: Array<{ raw: string; expected: 'corrupt' | 'future' | 'unknown' }> = [
      { raw: '{bad', expected: 'corrupt' },
      { raw: JSON.stringify({ schema_version: 2, content: 'c', is_error: false }), expected: 'future' },
      { raw: JSON.stringify({ schema_version: 1, content: 'c', is_error: false, unknown: true }), expected: 'unknown' },
    ];
    for (const item of badCases) {
      fs.files.set(envelopePath, item.raw);
      const caught = await store.read(task.id).then(() => undefined, (err: unknown) => err);
      if (item.expected === 'future') {
        expect(caught).toBeInstanceOf(ProcessedResultUnsupportedVersionError);
      } else {
        expect(caught).toBeInstanceOf(ProcessedResultCorruptError);
      }
      expect(fs.files.get(envelopePath)).toBe(item.raw);
    }

    fs.files.set(envelopePath, envelopeDiskJson({ schema_version: 1, content: 'io', isError: false }));
    const ioError = Object.assign(new Error('phase2292 envelope read EIO'), {
      code: 'EIO', errno: -5, syscall: 'read', path: envelopePath,
    });
    const ioFs = makeInMemoryFs();
    ioFs.files.set(envelopePath, envelopeDiskJson({ schema_version: 1, content: 'io', isError: false }));
    ioFs.read = vi.fn(async (readPath: string) => {
      if (readPath === envelopePath) throw ioError;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await expect(createProcessedResultStore(ioFs).read(task.id)).rejects.toBeInstanceOf(ProcessedResultReadError);

    const durabilityFs = makeInMemoryFs();
    durabilityFs.files.set(envelopePath, envelopeDiskJson({ schema_version: 1, content: 'durable?', isError: false }));
    durabilityFs.syncSync = vi.fn((syncPath: string) => {
      if (syncPath === envelopePath) {
        throw Object.assign(new Error('phase2292 durability EIO'), { code: 'EIO', syscall: 'fsync', path: envelopePath });
      }
    });
    await expect(createProcessedResultStore(durabilityFs).read(task.id)).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);

    const recoveryFs = makeInMemoryFs();
    const audit = makeAudit();
    seedRunning(recoveryFs);
    recoveryFs.files.set(envelopePath, '{corrupt');
    recoveryFs.files.set(inputPath, JSON.stringify({ schema_version: 1, content: 'must not replay', source_is_error: false }));
    const processor = vi.fn();
    await recoverTasks({
      fs: recoveryFs, auditWriter: audit.audit, sendResult: vi.fn().mockResolvedValue(undefined),
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      sendToolResult: vi.fn().mockResolvedValue(undefined),
      postProcessors: new Map<string, PostProcessor>([['gate', processor as unknown as PostProcessor]]),
    });
    expect(processor).not.toHaveBeenCalled();
    expect(recoveryFs.files.has(`${TASKS_QUEUES_RUNNING_DIR}/${task.id}.json`)).toBe(true);
    expect(recoveryFs.files.has(`${TASKS_QUEUES_PENDING_DIR}/${task.id}.json`)).toBe(false);
    expect(auditRows(audit, 'envelope_read_failed')).toHaveLength(1);
  });

  it('E06: visible limited/unknown envelope is reused on the next recovery without handler or JSON rewrite', async () => {
    for (const kind of ['committed_platform_limited', 'committed_durability_unknown'] as const) {
      const first = makeInMemoryFs();
      const firstAudit = makeAudit();
      seedRunning(first);
      first.setReceiptOnWrite(envelopePath, envelopeReceipt(kind));
      const processor = vi.fn(async (input: { content: string; sourceIsError: boolean }) => ({
        schema_version: 1 as const, content: `envelope:${input.content}`, isError: false,
      }));
      const firstDeliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
      await executeSubAgentTask(task, new AbortController().signal, executorDeps(first, firstAudit.audit, {
        postProcessors: new Map<string, PostProcessor>([['gate', processor as PostProcessor]]),
        deliver: firstDeliver,
      }));
      expect(processor, kind).toHaveBeenCalledTimes(1);
      expect(firstDeliver, kind).not.toHaveBeenCalled();
      const envelopeBytes = first.files.get(envelopePath);
      expect(envelopeBytes, kind).toBeDefined();

      const second = restore(first);
      const writesBefore = vi.mocked(second.writeAtomic).mock.calls.filter(([p]) => p === envelopePath).length;
      const secondAudit = makeAudit();
      const secondProcessor = vi.fn();
      const secondSend = vi.fn().mockResolvedValue(undefined);
      await recoverTasks({
        fs: second, auditWriter: secondAudit.audit, sendResult: secondSend,
        sendFallbackResult: vi.fn().mockResolvedValue(undefined),
        sendToolResult: vi.fn().mockResolvedValue(undefined),
        postProcessors: new Map<string, PostProcessor>([['gate', secondProcessor as unknown as PostProcessor]]),
      });
      expect(secondProcessor, kind).not.toHaveBeenCalled();
      expect(secondSend, kind).toHaveBeenCalledTimes(1);
      expect(secondSend.mock.calls[0][3]).toEqual({ schema_version: 1, content: 'envelope:raw result', isError: false });
      expect(second.files.get(envelopePath), kind).toBe(envelopeBytes);
      expect(vi.mocked(second.writeAtomic).mock.calls.filter(([p]) => p === envelopePath).length, kind).toBe(writesBefore);
      expect(second.files.has(`${TASKS_QUEUES_DONE_DIR}/${task.id}.json`), kind).toBe(true);
    }
  });

  it('E07: envelope is business authority; projection failure and source/result disagreement do not change it', async () => {
    const fs = makeInMemoryFs();
    const audit = makeAudit();
    fs.setFailOnWrite(`${resultDir}/result.txt`);
    const processor = vi.fn(async () => ({ schema_version: 1 as const, content: 'result classification', isError: false }));
    const deliver = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: true });
    const moveTaskToDone = vi.fn().mockResolvedValue(undefined);
    await executeSubAgentTask(task, new AbortController().signal, executorDeps(fs, audit.audit, {
      postProcessors: new Map<string, PostProcessor>([['gate', processor as PostProcessor]]),
      execute: async () => ({ content: 'source failed', sourceIsError: true, errorCategory: 'Error' }),
      deliver, moveTaskToDone,
    }));
    const envelope = JSON.parse(fs.files.get(envelopePath)!) as Record<string, unknown>;
    expect(envelope).toMatchObject({ content: 'result classification', is_error: false });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1]).toMatchObject({ content: 'result classification', isError: false });
    expect(moveTaskToDone).toHaveBeenCalledTimes(1);
    expect(auditRows(audit, 'result_text_projection_failed')).toHaveLength(1);

    const old = makeInMemoryFs();
    const oldAudit = makeAudit();
    seedRunning(old);
    old.files.set(envelopePath, envelopeDiskJson({ schema_version: 1, content: 'old authority', isError: true }));
    const oldProcessor = vi.fn(async () => ({ schema_version: 1 as const, content: 'new rules', isError: false }));
    const oldSend = vi.fn().mockResolvedValue(undefined);
    await recoverTasks({
      fs: old, auditWriter: oldAudit.audit, sendResult: oldSend,
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      sendToolResult: vi.fn().mockResolvedValue(undefined),
      postProcessors: new Map<string, PostProcessor>([['gate', oldProcessor as PostProcessor]]),
    });
    expect(oldProcessor).not.toHaveBeenCalled();
    expect(oldSend.mock.calls[0][3]).toEqual({ schema_version: 1, content: 'old authority', isError: true });
    expect(old.files.has(`${TASKS_QUEUES_FAILED_DIR}/${task.id}.json`)).toBe(true);
  });
});


describe('Phase 2296 Step C: v2 authority is a separate codec from v1', () => {
  it('keeps a legacy v1 envelope byte-identical and refuses to read it as v2', async () => {
    const mem = makeInMemoryFs();
    const taskId = makeFullTaskId('550e8401-e29b-41d4-a716-446655440201');
    const path = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`;
    const legacyBytes = envelopeDiskJson({
      schema_version: 1,
      content: 'legacy authority',
      isError: false,
      metadata: { k: 'v' },
    });
    mem.files.set(path, legacyBytes);

    const v1 = createProcessedResultStore(mem);
    await expect(v1.read(taskId)).resolves.toEqual({
      schema_version: 1,
      content: 'legacy authority',
      isError: false,
      metadata: { k: 'v' },
    });
    expect(await readTaskCompletionRecord(mem, taskId)).toBeUndefined();
    expect(mem.files.get(path)).toBe(legacyBytes);
  });
});
