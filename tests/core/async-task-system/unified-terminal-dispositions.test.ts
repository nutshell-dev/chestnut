/**
 * Phase 2296 Step H: ATS-generated terminal dispositions commit result+terminal
 * before/independent of notification. Real NodeFS + real committer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { makeTaskSystemDeps } from '../../helpers/task-system.js';
import { makeAudit } from '../../helpers/audit.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import {
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { persistLLMWait } from '../../../src/core/async-task-system/llm-wait-state.js';
import {
  CANCELLED_BEFORE_EXECUTION_TEXT,
  CANCELLED_WAITING_TEXT,
  overflowResult,
} from '../../../src/core/async-task-system/terminal-disposition.js';
import type { SubAgentTask } from '../../../src/core/async-task-system/types.js';
import { SUBAGENT_TIMEOUT_MS } from '../../../src/core/subagent/constants.js';
import { SUBAGENT_LONG_TIMEOUT_MS } from '../../helpers/test-timeouts.js';


function payload(intent: string): Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'> {
  return {
    kind: 'subagent',
    intent,
    timeoutMs: SUBAGENT_LONG_TIMEOUT_MS,
    parentClawId: 'parent-claw',
    executionInput: { schema_version: 1, input: { kind: 'fixture' } },
    completionProtocol: 2,
    deliveryMode: 'inbox',
  };
}

describe('Phase 2296 Step H: ATS terminal dispositions', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;
  const systems: AsyncTaskSystem[] = [];

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-terminal-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_FAILED_DIR]) {
      fs.mkdirSync(path.join(clawDir, dir), { recursive: true });
    }
  });

  afterEach(async () => {
    for (const system of systems.splice(0)) await system.requestShutdown().completion;
    await cleanupTempDir(tmpDir);
  });

  function makeSystem(opts: {
    pendingQueueMax?: number;
    sendFallbackResult?: (fs: NoFsyncFileSystem, audit: AuditLog, task: SubAgentTask, result: unknown, deps: unknown) => Promise<unknown>;
  } = {}) {
    const audit = makeAudit();
    const system = new AsyncTaskSystem(clawDir, nodeFs, {
      auditWriter: audit.audit,
      shortIdIndex: new InMemoryShortIdIndex(),
      ...makeTaskSystemDeps(undefined, nodeFs, clawDir),
      ...(opts.pendingQueueMax !== undefined ? { pendingQueueMax: opts.pendingQueueMax } : {}),
      ...(opts.sendFallbackResult ? { sendFallbackResult: opts.sendFallbackResult as never } : {}),
    });
    systems.push(system);
    return system;
  }

  it('pending cancel commits failed/cancelled with the fixed M05 text and never needs notification', async () => {
    const sendFallback = vi.fn(async () => { throw new Error('notification must not be required'); });
    const system = makeSystem({ sendFallbackResult: sendFallback });
    await system.initialize();
    const shortId = await system.schedule('subagent', payload('pending cancel'));

    const outcome = await system.cancelDetailed(shortId);
    expect(outcome).toEqual({ kind: 'cancelled', from: 'pending' });
    expect(sendFallback).not.toHaveBeenCalled();

    const fullId = system.resolveFullTaskId(shortId);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_FAILED_DIR, `${fullId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR, `${fullId}.json`))).toBe(false);
    const record = await readTaskCompletionRecord(nodeFs, fullId);
    expect(record).toMatchObject({
      terminal: 'failed',
      disposition: 'cancelled',
      result: { content: CANCELLED_BEFORE_EXECUTION_TEXT, is_error: true },
    });
  });

  it('waiting cancel commits failed/cancelled with the waiting text and keeps the wait fact', async () => {
    const sendFallback = vi.fn(async () => { throw new Error('notification must not be required'); });
    const system = makeSystem({ sendFallbackResult: sendFallback });
    await system.initialize();
    const shortId = await system.schedule('subagent', payload('waiting cancel'));
    const fullId = system.resolveFullTaskId(shortId);

    // No in-process handle: persisted waiting fact is the owner fact.
    fs.renameSync(
      path.join(clawDir, TASKS_QUEUES_PENDING_DIR, `${fullId}.json`),
      path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`),
    );
    const resultDir = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, fullId);
    fs.mkdirSync(resultDir, { recursive: true });
    await persistLLMWait(nodeFs, `${TASKS_QUEUES_RESULTS_DIR}/${fullId}`, {
      orchestratorInstance: 'llm-1',
      nextProbeAt: Date.now(),
      recordedAt: Date.now(),
      expiresAt: Date.now() + SUBAGENT_TIMEOUT_MS,
      reason: 'all providers failed',
    });

    const outcome = await system.cancelDetailed(shortId);
    expect(outcome).toEqual({ kind: 'cancelled', from: 'running_waiting' });
    expect(sendFallback).not.toHaveBeenCalled();
    const record = await readTaskCompletionRecord(nodeFs, fullId);
    expect(record).toMatchObject({
      terminal: 'failed',
      disposition: 'cancelled',
      result: { content: CANCELLED_WAITING_TEXT, is_error: true },
    });
    expect(fs.existsSync(path.join(resultDir, 'llm-wait.json'))).toBe(true);
  });

  it('overflow commits failed/rejected with the exact pending-count reason, without a notification gate', async () => {
    const sendFallback = vi.fn(async () => { throw new Error('notification must not be required'); });
    const system = makeSystem({ pendingQueueMax: 1, sendFallbackResult: sendFallback });
    await system.initialize();

    const first = await system.schedule('subagent', payload('accepted'));
    const second = await system.schedule('subagent', payload('overflow'));
    const firstFull = system.resolveFullTaskId(first);
    const secondFull = system.resolveFullTaskId(second);
    // The production cap check runs at ingest (watcher path). Drive the real
    // ingest entry without starting the OS watcher.
    await (system as unknown as { _ingestPendingFile(p: string): Promise<void> })
      ._ingestPendingFile(`${TASKS_QUEUES_PENDING_DIR}/${secondFull}.json`);

    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR, `${firstFull}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_FAILED_DIR, `${secondFull}.json`))).toBe(true);
    const record = await readTaskCompletionRecord(nodeFs, secondFull);
    expect(record).toMatchObject({
      terminal: 'failed',
      disposition: 'rejected',
      result: { content: overflowResult(2, 1).content, is_error: true, error: overflowResult(2, 1).error },
    });
    expect(sendFallback).not.toHaveBeenCalled();
  });

  it('without an explicitly injected port the default owner still commits before delivery', async () => {
    const sendFallback = vi.fn(async () => { throw new Error('legacy notify failure'); });
    const system = makeSystem({ sendFallbackResult: sendFallback });
    await system.initialize();
    const shortId = await system.schedule('subagent', payload('legacy cancel'));

    const outcome = await system.cancelDetailed(shortId);
    expect(outcome.kind).toBe('cancelled');
    const fullId = system.resolveFullTaskId(shortId)!;
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR, `${fullId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_FAILED_DIR, `${fullId}.json`))).toBe(true);
    expect(await readTaskCompletionRecord(nodeFs, fullId)).toMatchObject({
      terminal: 'failed',
      disposition: 'cancelled',
      result: { content: CANCELLED_BEFORE_EXECUTION_TEXT },
    });
    expect(sendFallback).not.toHaveBeenCalled();
  });
});
