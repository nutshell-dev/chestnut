/**
 * Phase 2296 Step D: single/aggregate message presentation (M02–M04).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import type { SubAgentTask, ToolTask } from '../../../src/core/async-task-system/types.js';
import type { TaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import {
  DELIVERY_BATCH_NOTICE,
  DELIVERY_RESULT_NOTE,
  DELIVERY_SUMMARY_MAX_CODE_POINTS,
  buildBatchMessageContent,
  buildDeliveryInboxMessage,
  buildInlineDeliveryItem,
  buildReferencedDeliveryItem,
  deliveryPriority,
  deliveryResultRef,
  ensureDeliveryResultReference,
  readDeliveryResultReference,
  summarizeDeliveryResult,
  DeliveryReferenceError,
} from '../../../src/core/async-task-system/delivery-message.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { SUBAGENT_SHORT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';

const ID = '550e8401-e29b-41d4-a716-446655440301';

function toolTask(overrides: Partial<ToolTask> = {}): ToolTask {
  return {
    kind: 'tool',
    id: makeFullTaskId(ID),
    shortId: makeShortTaskId(ID.slice(0, 8)),
    toolName: 'exec',
    args: {},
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
    id: makeFullTaskId(ID),
    shortId: makeShortTaskId(ID.slice(0, 8)),
    intent: 'test',
    timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
    parentClawId: 'parent-claw',
    createdAt: '2026-12-02T00:00:00.000Z',
    completionProtocol: 2,
    deliveryMode: 'inbox',
    ...overrides,
  };
}

function completion(overrides: Partial<TaskCompletionRecord['result']> = {}, record: Partial<TaskCompletionRecord> = {}): TaskCompletionRecord {
  return {
    schema_version: 2,
    taskId: makeFullTaskId(ID),
    terminal: 'done',
    disposition: 'returned',
    completedAt: '2026-12-02T01:00:00.000Z',
    delivery: 'inbox',
    result: {
      content: 'Command exited with code 7.\nboom',
      is_error: true,
      error: 'exec exited non-zero',
      metadata: { exitCode: 7, classification: 'nonzero_exit', output: { ownerBounded: true, artifact: 'a' } },
      ...overrides,
    },
    ...record,
  };
}

describe('Phase 2296 Step D: delivery message presentation', () => {
  it('builds the exact M02 single inline item; done and is_error are independent', () => {
    const item = buildInlineDeliveryItem({ task: toolTask(), completion: completion() });
    expect(item).toEqual({
      schema_version: 2,
      taskId: ID.slice(0, 8),
      fullTaskId: ID,
      task_state: 'done',
      toolName: 'exec',
      result: 'Command exited with code 7.\nboom',
      is_error: true,
      error: 'exec exited non-zero',
      metadata: { exitCode: 7, classification: 'nonzero_exit', output: { ownerBounded: true, artifact: 'a' } },
    });
  });

  it('does not fabricate toolName for a subagent and preserves empty content', () => {
    const item = buildInlineDeliveryItem({
      task: subagentTask(),
      completion: completion({ content: '', is_error: false, error: undefined, metadata: undefined }, { disposition: 'returned' }),
    });
    expect(item).not.toHaveProperty('toolName');
    expect(item).not.toHaveProperty('error');
    expect(item).not.toHaveProperty('metadata');
    expect(item.result).toBe('');
    expect(item.is_error).toBe(false);
  });

  it('carries failed task disposition with its original error content', () => {
    const item = buildInlineDeliveryItem({
      task: toolTask(),
      completion: completion(
        { content: 'original startup failure', is_error: true, error: 'spawn ENOENT', metadata: undefined },
        { terminal: 'failed', disposition: 'execution_failed' },
      ),
    });
    expect(item.task_state).toBe('failed');
    expect(item.result).toBe('original startup failure');
    expect(item.error).toBe('spawn ENOENT');
  });

  it('truncates summaries by Unicode code points, not UTF-16 units', () => {
    const emoji = '😀'.repeat(DELIVERY_SUMMARY_MAX_CODE_POINTS + 100);
    const summary = summarizeDeliveryResult(emoji);
    expect(Array.from(summary)).toHaveLength(DELIVERY_SUMMARY_MAX_CODE_POINTS);
    expect(summary.length).toBe(DELIVERY_SUMMARY_MAX_CODE_POINTS * 2);
    expect(summarizeDeliveryResult('short')).toBe('short');
  });

  it('builds the exact M03 reference item omitting result/error/metadata', () => {
    const item = buildReferencedDeliveryItem({ task: toolTask(), completion: completion() }, 'summary text');
    expect(item).toEqual({
      schema_version: 2,
      taskId: ID.slice(0, 8),
      fullTaskId: ID,
      task_state: 'done',
      toolName: 'exec',
      summary: 'summary text',
      resultRef: `../tasks/queues/results/${ID}/delivery-result.json`,
      is_error: true,
      note: DELIVERY_RESULT_NOTE,
    });
    expect(item).not.toHaveProperty('result');
    expect(item).not.toHaveProperty('error');
    expect(item).not.toHaveProperty('metadata');
  });

  it('builds the exact M04 aggregate envelope', () => {
    const first = buildInlineDeliveryItem({ task: toolTask(), completion: completion() });
    const second = buildInlineDeliveryItem({ task: toolTask(), completion: completion({ content: 'second', is_error: false, error: undefined, metadata: undefined }) });
    const parsed = JSON.parse(buildBatchMessageContent('batch-1', [first, second]));
    expect(parsed).toEqual({
      schema_version: 2,
      aggregated: true,
      batchId: 'batch-1',
      notice: DELIVERY_BATCH_NOTICE,
      items: [first, second],
    });
  });

  it('derives priority only from result.is_error and freezes outer identity', () => {
    expect(deliveryPriority({ task: toolTask(), completion: completion({ is_error: true }) })).toBe('high');
    expect(deliveryPriority({ task: toolTask(), completion: completion({ is_error: false, error: undefined }) })).toBe('normal');
    const msg = buildDeliveryInboxMessage({
      packetId: 'packet-1',
      parentClawId: 'parent-claw',
      priority: 'high',
      createdAt: '2026-12-02T02:00:00.000Z',
      content: '{"x":1}',
    });
    expect(msg).toEqual({
      id: 'packet-1',
      type: 'task_result',
      from: 'system',
      to: 'parent-claw',
      content: '{"x":1}',
      priority: 'high',
      timestamp: '2026-12-02T02:00:00.000Z',
    });
  });
});

describe('Phase 2296 Step D: durable delivery-result reference', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-delivery-message-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  it('writes the complete pretty result object and reuses the same bytes idempotently', async () => {
    const record = completion();
    const refPath = await ensureDeliveryResultReference(nodeFs, record);
    expect(refPath).toBe(`tasks/queues/results/${ID}/delivery-result.json`);
    const disk = fs.readFileSync(path.join(clawDir, refPath), 'utf8');
    expect(JSON.parse(disk)).toEqual(record.result);
    expect(disk).toContain('\n  "content"');

    const again = await ensureDeliveryResultReference(nodeFs, record);
    expect(again).toBe(refPath);
    expect(fs.readFileSync(path.join(clawDir, refPath), 'utf8')).toBe(disk);
    expect(await readDeliveryResultReference(nodeFs, ID)).toBe(disk);
  });

  it('never overwrites a different reference copy', async () => {
    const record = completion();
    await ensureDeliveryResultReference(nodeFs, record);
    const changed: TaskCompletionRecord = { ...record, result: { ...record.result, content: 'different' } };
    await expect(ensureDeliveryResultReference(nodeFs, changed)).rejects.toMatchObject({
      name: 'DeliveryReferenceError',
      stage: 'conflict',
      taskId: ID,
    });
    expect(JSON.parse(await readDeliveryResultReference(nodeFs, ID)!).content).toBe(record.result.content);
  });

  it('resolves the M03 relative path under the parent claw root and is readable by the real FS', async () => {
    const record = completion();
    await ensureDeliveryResultReference(nodeFs, record);
    const ref = deliveryResultRef(ID);
    const clawRootRelative = path.posix.normalize(path.posix.join('clawspace', ref));
    // parent claw default read context is its clawspace; `..` lands on claw/tasks.
    expect(clawRootRelative).toBe(`tasks/queues/results/${ID}/delivery-result.json`);
    const read = await nodeFs.read(clawRootRelative);
    expect(JSON.parse(read)).toEqual(record.result);
    // The authoritative completion reader still sees no v2 envelope here.
    expect(await readTaskCompletionRecord(nodeFs, ID)).toBeUndefined();
  });

  it('fails as a typed reference error when the record cannot be written durably', async () => {
    const faulty = new Proxy(nodeFs, {
      get(target, prop) {
        if (prop === 'writeAtomic') {
          return async (p: string, c: string) => {
            const real = await target.writeAtomic(p, c);
            if (p.endsWith('/delivery-result.json')) {
              const error = new Error('injected durability limit') as NodeJS.ErrnoException;
              error.code = 'EIO';
              return { kind: 'committed_durability_unknown', error };
            }
            return real;
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    await expect(ensureDeliveryResultReference(faulty as NoFsyncFileSystem, completion())).rejects.toBeInstanceOf(DeliveryReferenceError);
  });
});
