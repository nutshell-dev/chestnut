/** Real cancellation admission, durable intent and completion contracts (2296 R1). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { atsLifecycleFixture, barrier } from '../../helpers/ats-lifecycle-fixture.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { persistLLMWait } from '../../../src/core/async-task-system/llm-wait-state.js';
import { readCancelIntent } from '../../../src/core/async-task-system/cancel-intent.js';
import type { TaskSourceOutcome, TaskExecutionRef } from '../../../src/core/async-task-system/types.js';
import { SUBAGENT_TIMEOUT_MS } from '../../../src/core/subagent/constants.js';

const fixtures: Awaited<ReturnType<typeof atsLifecycleFixture>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
});
async function fixture(options?: Parameters<typeof atsLifecycleFixture>[0]) { const value = await atsLifecycleFixture({ fsFactory: createNoFsyncFileSystem, ...options }); fixtures.push(value); return value; }

function activeExecution(f: Awaited<ReturnType<typeof fixture>>) {
  const started = barrier<TaskExecutionRef>();
  const completed = barrier<TaskSourceOutcome>();
  const stop = barrier();
  f.execution.start.mockImplementation(async request => {
    const identity = { runId: request.runId, resultDir: request.resultDir, attemptId: `${request.runId}-test` };
    const ref: TaskExecutionRef = {
      identity, completion: completed.promise,
      read: async () => ({ identity, sequence: 0, state: 'running' }),
      observe: listener => { listener({ identity, sequence: 0, state: 'running' }); return () => {}; },
      requestStop: vi.fn(async () => { stop.resolve(); return { accepted: true, persisted: true, durable: true, state: 'stopping' }; }),
    };
    started.resolve(ref);
    return ref;
  });
  return { started, completed, stop };
}

describe('cancel preserves facts and serializes against dispatch', () => {
  it('cancel wins before launch: durable intent blocks both dispatch and repeated cancellation', async () => {
    const f = await fixture(); const id = await f.schedule();
    expect(await f.system.cancelDetailed(id)).toEqual({ kind: 'cancelled', from: 'pending' });
    expect(await readCancelIntent(f.fs, id)).toMatchObject({ taskId: id, sourceQueue: 'pending' });
    await f.system.startDispatch();
    await f.system.requestShutdown().completion;
    expect(f.execution.start).not.toHaveBeenCalled();
    expect(await readTaskCompletionRecord(f.fs, id)).toMatchObject({ terminal: 'failed', disposition: 'cancelled' });
  });

  it('dispatch wins: cancellation preserves the physical slot until its real outcome', async () => {
    const f = await fixture(); const execution = activeExecution(f); const id = await f.schedule();
    await f.system.startDispatch(); const ref = await execution.started.promise;
    const cancelling = f.system.cancelDetailed(id);
    await execution.stop.promise;
    expect(await readCancelIntent(f.fs, id)).toMatchObject({ sourceQueue: 'running' });
    expect(f.system.getInProcessRunningCount()).toBe(1);
    expect(await readTaskCompletionRecord(f.fs, id)).toBeUndefined();
    execution.completed.resolve({ identity: ref.identity, kind: 'interrupted', content: 'original interrupted body', recovery: 'none' });
    expect(await cancelling).toMatchObject({ kind: 'running_cancelled', settle: { kind: 'fulfilled' }, terminal: 'converged' });
    expect((await readTaskCompletionRecord(f.fs, id))?.result.content).toBe('original interrupted body');
    expect(await f.system.cancelDetailed(id)).toMatchObject({ kind: 'already_terminal' });
  });

  it('cancel during the pending-to-running move cannot enter a handle-free gap or deadlock recursively', async () => {
    const f = await fixture(); const id = await f.schedule(); const moved = barrier(); const release = barrier();
    const move = f.fs.move.bind(f.fs);
    vi.spyOn(f.fs, 'move').mockImplementation(async (from, to) => {
      await move(from, to);
      if (to === `tasks/queues/running/${id}.json`) { moved.resolve(); await release.promise; }
    });
    await f.system.startDispatch(); await moved.promise;
    const cancelled = f.system.cancelDetailed(id);
    release.resolve();
    expect(await cancelled).toMatchObject({ kind: 'running_cancelled', terminal: 'converged' });
    expect(f.execution.start).not.toHaveBeenCalled();
    expect(await readTaskCompletionRecord(f.fs, id)).toMatchObject({ disposition: 'cancelled' });
  });

  it('a failed terminal rename keeps saved authority and reports completion pending, never cancelled', async () => {
    const f = await fixture(); const id = await f.schedule(); const move = f.fs.move.bind(f.fs);
    vi.spyOn(f.fs, 'move').mockImplementation(async (from, to) => {
      if (to === `tasks/queues/failed/${id}.json`) throw Object.assign(new Error('controlled EACCES'), { code: 'EACCES' });
      return move(from, to);
    });
    const result = await f.system.cancelDetailed(id);
    expect(result).toMatchObject({ kind: 'completion_pending', reason: 'pending_confirmation' });
    expect(await f.fs.exists(`tasks/queues/pending/${id}.json`)).toBe(true);
    expect(await readTaskCompletionRecord(f.fs, id)).toMatchObject({ disposition: 'cancelled' });
    expect(f.audit.write.mock.calls.some(call => call[0] === 'task_cancelled')).toBe(false);
  });

  it.each(['not json', JSON.stringify({ wrong: 'shape' })])('quarantines invalid task bytes without inventing a failed completion: %s', async bytes => {
    const f = await fixture(); const id = await f.schedule();
    await f.fs.writeAtomic(`tasks/queues/pending/${id}.json`, bytes);
    expect(await f.system.cancelDetailed(id)).toEqual({ kind: 'cancelled', from: 'pending_corrupt' });
    const backup = (await f.fs.list('tasks/queues/pending')).find(item => item.name.startsWith(`${id}.json.corrupt-`));
    expect(backup).toBeDefined(); expect(await f.fs.read(backup!.path)).toBe(bytes);
    expect(await f.fs.exists(`tasks/queues/failed/${id}.json`)).toBe(false);
    expect(await readTaskCompletionRecord(f.fs, id)).toBeUndefined();
    expect(await f.system.cancelDetailed(id)).toEqual({ kind: 'cancelled', from: 'pending_corrupt' });
  });

  it('restart without stop authority preserves running cancellation as unconfirmed and prevents execution', async () => {
    const f = await fixture(); const id = await f.schedule();
    await f.fs.move(`tasks/queues/pending/${id}.json`, `tasks/queues/running/${id}.json`);
    expect(await f.system.cancelDetailed(id)).toMatchObject({ kind: 'completion_pending', reason: 'execution_stop_unconfirmed' });
    expect(await readCancelIntent(f.fs, id)).toMatchObject({ sourceQueue: 'running' });
    await f.system.startDispatch(); await f.system.requestShutdown().completion;
    expect(f.execution.start).not.toHaveBeenCalled();
    expect(await f.fs.exists(`tasks/queues/running/${id}.json`)).toBe(true);
    expect(await readTaskCompletionRecord(f.fs, id)).toBeUndefined();
  });

  it.each(['cancel', 'resume'] as const)('serializes waiting cancellation with resume: %s enters first', async first => {
    const f = await fixture({ waitGate: { canResume: () => true } });
    const id = await f.schedule();
    await f.fs.move(`tasks/queues/pending/${id}.json`, `tasks/queues/running/${id}.json`);
    await persistLLMWait(f.fs, `tasks/queues/results/${id}`, { orchestratorInstance: 'fixture',
      recordedAt: Date.now(), nextProbeAt: Date.now(), expiresAt: Date.now() + SUBAGENT_TIMEOUT_MS, reason: 'waiting' });
    const entered = barrier(); const release = barrier();
    const write = f.fs.writeAtomic.bind(f.fs); const move = f.fs.move.bind(f.fs);
    if (first === 'cancel') {
      vi.spyOn(f.fs, 'writeAtomic').mockImplementation(async (file, bytes) => {
        if (file.endsWith('cancel-intent.json')) { entered.resolve(); await release.promise; }
        return write(file, bytes);
      });
    } else {
      vi.spyOn(f.fs, 'move').mockImplementation(async (from, to) => {
        if (to === `tasks/queues/pending/${id}.json`) { entered.resolve(); await release.promise; }
        return move(from, to);
      });
    }
    const leading = first === 'cancel' ? f.system.cancelDetailed(id) : f.system.resumeWaitingTasks();
    await entered.promise;
    const following = first === 'cancel' ? f.system.resumeWaitingTasks() : f.system.cancelDetailed(id);
    release.resolve();
    const outcomes = await Promise.all([leading, following]);
    expect(outcomes[first === 'cancel' ? 0 : 1]).toMatchObject({ kind: 'cancelled' });
    expect(outcomes[first === 'cancel' ? 1 : 0]).toBe(first === 'cancel' ? 0 : 1);
    await f.system.startDispatch();
    await f.system.requestShutdown().completion;
    expect(f.execution.start).not.toHaveBeenCalled();
    expect(await readTaskCompletionRecord(f.fs, id)).toMatchObject({ disposition: 'cancelled', terminal: 'failed' });
    expect(await f.fs.exists(`tasks/queues/pending/${id}.json`)).toBe(false);
  });

  it('a fresh owner honors the previous running cancellation without fabricating stop authority', async () => {
    const f = await fixture(); const id = await f.schedule();
    await f.fs.move(`tasks/queues/pending/${id}.json`, `tasks/queues/running/${id}.json`);
    expect(await f.system.cancelDetailed(id)).toMatchObject({ reason: 'execution_stop_unconfirmed' });
    await f.system.requestShutdown().completion;
    const restarted = f.createOwner();
    try {
      await restarted.initialize();
      await restarted.startDispatch();
      expect(await restarted.cancelDetailed(id)).toMatchObject({ reason: 'execution_stop_unconfirmed' });
      expect(f.execution.start).not.toHaveBeenCalled();
      expect(await readTaskCompletionRecord(f.fs, id)).toBeUndefined();
      expect(await readCancelIntent(f.fs, id)).toMatchObject({ sourceQueue: 'running' });
    } finally { await restarted.requestShutdown().completion; }
  });

  it('an unreadable authority preserves the exact error and never authorizes cancellation or execution', async () => {
    const f = await fixture(); const id = await f.schedule(); const read = f.fs.read.bind(f.fs);
    vi.spyOn(f.fs, 'read').mockImplementation(async file => {
      if (file.endsWith('result-envelope.json')) throw Object.assign(new Error('controlled result EIO'), { code: 'EIO' });
      return read(file);
    });
    await expect(f.system.cancelDetailed(id)).rejects.toThrow('controlled result EIO');
    expect(await readCancelIntent(f.fs, id)).toBeUndefined();
    expect(await f.fs.exists(`tasks/queues/pending/${id}.json`)).toBe(true);
  });
});
