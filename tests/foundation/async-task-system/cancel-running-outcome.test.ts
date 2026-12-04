/**
 * Phase 1806: running cancellation typed outcome（AT-D2 治理）。
 *
 * - settle 三分支保留：fulfilled / rejected（携带 formatErr error）/ timeout（携带
 *   timeoutMs，不再 throw 旁路）。
 * - terminal convergence 正交维度：done/failed 落地 → converged；读不到/未落地 →
 *   not_observed，不猜测。
 * - legacy cancel() 只做明确投影：fulfilled/rejected → void；timeout → 维持 throw。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import { CANCEL_SETTLE_TIMEOUT_MS } from '../../../src/core/async-task-system/constants.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_FAILED_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import { activateQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import { makeTaskSystemDeps } from '../../helpers/task-system.js';
import { makeAudit } from '../../helpers/audit.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import type { WatcherFactory, WatchEvent } from '../../../src/foundation/file-watcher/index.js';

function makeInMemoryFs(seed: Record<string, string> = {}): FileSystem {
  const fileMap = new Map<string, string>(Object.entries(seed));
  const listMap = new Map<string, Array<{ name: string; path: string }>>();

  const updateList = (dir: string): void => {
    const entries: Array<{ name: string; path: string }> = [];
    for (const [p] of fileMap) {
      const lastSlash = p.lastIndexOf('/');
      const fileDir = lastSlash >= 0 ? p.slice(0, lastSlash) : p;
      if (fileDir === dir) entries.push({ name: p.slice(lastSlash + 1), path: p });
    }
    listMap.set(dir, entries);
  };

  for (const p of Object.keys(seed)) {
    const lastSlash = p.lastIndexOf('/');
    if (lastSlash >= 0) updateList(p.slice(0, lastSlash));
  }

  return {
    ensureDir: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockImplementation((p: string) => Promise.resolve(fileMap.has(p))),
    list: vi.fn().mockImplementation((dir: string) => {
      updateList(dir);
      return Promise.resolve(listMap.get(dir) ?? []);
    }),
    resolve: vi.fn((p: string) => `/abs/${p}`),
    read: vi.fn().mockImplementation((p: string) => {
      const content = fileMap.get(p);
      if (content === undefined) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      return Promise.resolve(content);
    }),
    move: vi.fn().mockImplementation((from: string, to: string) => {
      const content = fileMap.get(from);
      if (content === undefined) return Promise.reject(new Error('ENOENT'));
      fileMap.delete(from);
      fileMap.set(to, content);
      updateList(from.slice(0, from.lastIndexOf('/')));
      updateList(to.slice(0, to.lastIndexOf('/')));
      return Promise.resolve(undefined);
    }),
    delete: vi.fn().mockImplementation((p: string) => {
      fileMap.delete(p);
      updateList(p.slice(0, p.lastIndexOf('/')));
      return Promise.resolve(undefined);
    }),
    writeAtomic: vi.fn().mockImplementation((p: string, content: string) => {
      fileMap.set(p, content);
      updateList(p.slice(0, p.lastIndexOf('/')));
      return Promise.resolve({ kind: 'durable' });
    }),
    syncSync: vi.fn(),
  } as unknown as FileSystem;
}

function makeMockWatcherFactory(): WatcherFactory {
  return (_path: string, _callback: (event: WatchEvent) => void) => ({
    close: vi.fn().mockResolvedValue(undefined),
    isActive: vi.fn().mockReturnValue(true),
    getPath: vi.fn().mockReturnValue(_path),
  });
}

const RUNNING_TASK_TIMEOUT_MS = 60_000; // time-fixture: task payload round-trip, not an independent wait budget

describe('cancel running typed outcome (phase 1806)', () => {
  let system: AsyncTaskSystem;
  let mockFs: FileSystem;
  let auditEvents: Array<[string, ...(string | number)[]]>;

  function makeSystem(existsImpl?: (path: string) => Promise<boolean>) {
    mockFs = makeInMemoryFs();
    if (existsImpl) mockFs.exists = vi.fn(existsImpl);
    const { audit, events } = makeAudit();
    auditEvents = events;
    system = new AsyncTaskSystem('/tmp/claw', mockFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
      createWatcher: makeMockWatcherFactory(),
    });
  }

  beforeEach(async () => {
    makeSystem();
    await activateQueueProtocol(mockFs, 3);
  });

  afterEach(async () => {
    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  async function seedRunning(taskId: string): Promise<void> {
    await mockFs.writeAtomic(`${TASKS_QUEUES_RUNNING_DIR}/${taskId}.json`, JSON.stringify({
      kind: 'subagent', mode: 'standard', id: makeFullTaskId(taskId),
      shortId: makeShortTaskId(taskId.slice(0, 8)), intent: 'cancel running outcome',
      timeoutMs: RUNNING_TASK_TIMEOUT_MS, maxSteps: 1, parentClawId: 'parent',
      createdAt: new Date().toISOString(), completionProtocol: 2, deliveryMode: 'inbox',
    }));
  }

  async function injectRunning(taskId: string, promise: Promise<void>): Promise<AbortController> {
    await seedRunning(taskId);
    const abortController = new AbortController();
    (system as unknown as { executingTasks: Map<string, unknown> })
      .executingTasks.set(taskId, { abortController, promise });
    return abortController;
  }

  it('fulfilled：settle.kind=fulfilled + terminal=not_observed + CANCELLED audit 保留', async () => {
    const taskId = '550e8400-e29b-41d4-a716-000000000001';
    await injectRunning(taskId, Promise.resolve());

    const outcome = await system.cancelDetailed(taskId);

    expect(outcome).toEqual({
      kind: 'running_cancelled',
      taskId,
      settle: { kind: 'fulfilled' },
      terminal: 'not_observed',
    });
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.CANCEL_PROMISE_REJECTED)).toBe(false);
    expect(auditEvents).toContainEqual(expect.arrayContaining([
      TASK_AUDIT_EVENTS.CANCELLED,
      expect.stringContaining(`fullTaskId=${taskId}`),
      'from=running',
    ]));
  });

  it('rejected：settle.kind=rejected 携带原始 error + CANCEL_PROMISE_REJECTED audit 保留', async () => {
    const taskId = '550e8400-e29b-41d4-a716-000000000002';
    const promise = Promise.reject(new Error('abort-cleanup-explosion'));
    promise.catch(() => { /* silent: prevent unhandled rejection */ });
    await injectRunning(taskId, promise);

    const outcome = await system.cancelDetailed(taskId);

    expect(outcome.kind).toBe('running_cancelled');
    if (outcome.kind !== 'running_cancelled') throw new Error('unreachable');
    expect(outcome.settle.kind).toBe('rejected');
    if (outcome.settle.kind !== 'rejected') throw new Error('unreachable');
    expect(outcome.settle.error).toContain('abort-cleanup-explosion');
    expect(auditEvents).toContainEqual(expect.arrayContaining([
      TASK_AUDIT_EVENTS.CANCEL_PROMISE_REJECTED,
      expect.stringContaining('error=abort-cleanup-explosion'),
    ]));
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.CANCELLED)).toBe(true);
  });

  it('timeout：settle.kind=timeout 携带 timeoutMs + cancelDetailed 不 throw + 无 CANCELLED audit', async () => {
    vi.useFakeTimers();
    const taskId = '550e8400-e29b-41d4-a716-000000000003';
    await injectRunning(taskId, new Promise<void>(() => { /* intentionally non-cooperative */ }));

    try {
      const outcomePromise = system.cancelDetailed(taskId);
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_TIMEOUT_MS);
      const outcome = await outcomePromise;

      expect(outcome).toEqual({
        kind: 'running_cancelled',
        taskId,
        settle: { kind: 'timeout', timeoutMs: CANCEL_SETTLE_TIMEOUT_MS },
        terminal: 'not_observed',
      });
      expect(auditEvents).toContainEqual(expect.arrayContaining([
        TASK_AUDIT_EVENTS.CANCEL_SETTLE_TIMEOUT,
        expect.stringContaining(`timeout_ms=${CANCEL_SETTLE_TIMEOUT_MS}`),
      ]));
      expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.CANCELLED)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('terminal converged：settle 后文件已落 done/ → terminal=converged', async () => {
    const taskId = '550e8400-e29b-41d4-a716-000000000004';
    await injectRunning(taskId, Promise.resolve());
    await mockFs.writeAtomic(`${TASKS_QUEUES_DONE_DIR}/${taskId}.json`, JSON.stringify({
      kind: 'subagent', mode: 'standard', id: makeFullTaskId(taskId),
      shortId: makeShortTaskId(taskId.slice(0, 8)), intent: 'cancel running outcome',
      timeoutMs: RUNNING_TASK_TIMEOUT_MS, maxSteps: 1, parentClawId: 'parent',
      createdAt: new Date().toISOString(), completionProtocol: 2, deliveryMode: 'inbox',
    }));

    const outcome = await system.cancelDetailed(taskId);

    expect(outcome.kind).toBe('running_cancelled');
    if (outcome.kind !== 'running_cancelled') throw new Error('unreachable');
    expect(outcome.terminal).toBe('converged');
  });

  it('terminal not_observed：仍在 running（done/failed 均无）→ 不猜测 converged', async () => {
    const taskId = '550e8400-e29b-41d4-a716-000000000005';
    await injectRunning(taskId, Promise.resolve());

    const outcome = await system.cancelDetailed(taskId);

    expect(outcome.kind).toBe('running_cancelled');
    if (outcome.kind !== 'running_cancelled') throw new Error('unreachable');
    expect(outcome.terminal).toBe('not_observed');
  });

  it('S6-02: an in-memory state without a durable running record is unconfirmed and never aborts', async () => {
    const taskId = '550e8400-e29b-41d4-a716-000000000009';
    const abortController = new AbortController();
    (system as unknown as { executingTasks: Map<string, unknown> })
      .executingTasks.set(taskId, { abortController, promise: Promise.resolve() });

    const outcome = await system.cancelDetailed(taskId);

    expect(outcome).toMatchObject({
      kind: 'completion_pending', taskId, reason: 'cancel_queue_record_missing',
    });
    expect(abortController.signal.aborted).toBe(false);
    expect(await mockFs.exists(`${TASKS_QUEUES_RUNNING_DIR}/${taskId}.json`)).toBe(false);
  });

  it('S6-03: a durable v2 marker still blocks abort before the internal signal changes', async () => {
    const taskId = '550e8400-e29b-41d4-a716-000000000010';
    await mockFs.writeAtomic('tasks/queues/protocol.json', JSON.stringify({ version: 2 }));
    await injectRunning(taskId, Promise.resolve());
    const state = (system as unknown as { executingTasks: Map<string, { abortController: AbortController }> })
      .executingTasks.get(taskId)!;

    await expect(system.cancelDetailed(taskId)).rejects.toMatchObject({
      name: 'QueueProtocolUnavailableError',
    });
    expect(state.abortController.signal.aborted).toBe(false);
  });

  it('legacy cancel() 投影：fulfilled/rejected → void；timeout → 维持 throw', async () => {
    // fulfilled → void
    await injectRunning('550e8400-e29b-41d4-a716-000000000006', Promise.resolve());
    await expect(system.cancel('550e8400-e29b-41d4-a716-000000000006')).resolves.toBeUndefined();

    // rejected → void（不抛原始 rejection）
    const rejecting = Promise.reject(new Error('legacy-boom'));
    rejecting.catch(() => { /* silent: prevent unhandled rejection */ });
    await injectRunning('550e8400-e29b-41d4-a716-000000000007', rejecting);
    await expect(system.cancel('550e8400-e29b-41d4-a716-000000000007')).resolves.toBeUndefined();

    // timeout → 维持原 throw 行为
    vi.useFakeTimers();
    try {
      await injectRunning('550e8400-e29b-41d4-a716-000000000008', new Promise<void>(() => { /* non-cooperative */ }));
      const cancelPromise = system.cancel('550e8400-e29b-41d4-a716-000000000008');
      const rejection = expect(cancelPromise).rejects.toThrow(/cancellation timed out/);
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_TIMEOUT_MS);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });
});
