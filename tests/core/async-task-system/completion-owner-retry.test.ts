import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createTaskCompletionOwner, type InternalTaskCompletionOwner } from '../../../src/core/async-task-system/completion-owner.js';
import { createDeliveryDriver, DELIVERY_ERROR_RECHECK_MS, type DeliveryDriver } from '../../../src/core/async-task-system/delivery-driver.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { activateQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';
import { makeFullTaskId, makeShortTaskId, type ToolTask } from '../../../src/core/async-task-system/types.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const ID = '901ac801-e29b-41d4-a716-446655440001';
const OPTIONS = { terminal: 'done', disposition: 'returned', delivery: 'inbox' } as const;

describe('completion owner retains and schedules all unfinished work', () => {
  let root: string;
  let fs: NodeFileSystem;
  let owner: InternalTaskCompletionOwner;
  let driver: DeliveryDriver;
  let task: ToolTask;
  const send = vi.fn(async () => undefined);

  beforeEach(async () => {
    root = await createTrackedTempDir('completion-owner-retry-');
    fs = new NodeFileSystem({ baseDir: root });
    task = { kind: 'tool', id: makeFullTaskId(ID), shortId: makeShortTaskId(ID.slice(0, 8)), toolName: 'fixture',
      args: {}, parentClawDir: root, parentClawId: 'motion', createdAt: new Date().toISOString(),
      isIdempotent: true, maxRetries: 2, retryCount: 0, completionProtocol: 2, deliveryMode: 'inbox' };
    await fs.ensureDir('tasks/queues/running');
    await fs.writeAtomic(`tasks/queues/running/${ID}.json`, JSON.stringify(task));
    await activateQueueProtocol(fs, 3);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    send.mockClear();
    const audit = makeMockAudit();
    driver = createDeliveryDriver({ fs, auditWriter: audit, writeInboxAsync: send,
      retryPendingCompletions: () => owner.retryPendingCompletions() });
    owner = createTaskCompletionOwner({ fs, auditWriter: audit, deliveryDriver: driver });
    await owner.initialize();
  });
  afterEach(async () => {
    driver.requestStop();
    await driver.whenIdle();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await cleanupTempDir(root);
  });
  async function tick(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await driver.whenIdle();
  }

  it.each(['throw', 'committed_platform_limited', 'committed_durability_unknown', 'missing_receipt'] as const)('retries %s completion persistence automatically, retaining the exact original result', async fault => {
    let unavailable = true;
    const write = fs.writeAtomic.bind(fs);
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (file, bytes) => {
      if (unavailable && file.endsWith('result-envelope.json')) {
        if (fault === 'throw') throw new Error('disk unavailable');
        await write(file, bytes);
        return fault === 'missing_receipt' ? undefined as never : { kind: fault, error: new Error('controlled durability fault') };
      }
      return write(file, bytes);
    });
    const sync = fs.syncSync.bind(fs);
    vi.spyOn(fs, 'syncSync').mockImplementation(file => {
      if (unavailable && file.endsWith('result-envelope.json')) throw new Error('confirmation unavailable');
      return sync(file);
    });
    const result = { content: 'original result', isError: true, metadata: { nested: [1, false] } };
    expect((await owner.complete(task, result, OPTIONS)).kind).toBe('pending_confirmation');
    await tick(0);
    expect(owner.observe().unsafe).toContain(ID);
    expect(driver.observe().nextAttemptAt).not.toBeNull();
    unavailable = false;
    await tick(DELIVERY_ERROR_RECHECK_MS);
    expect((await readTaskCompletionRecord(fs, ID))?.result).toEqual({ content: result.content, is_error: true, metadata: result.metadata });
    expect(await fs.exists(`tasks/queues/done/${ID}.json`)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(owner.observe()).toEqual({ unsafe: [], recoverable: [] });
  });

  it('retains a committed result until packet publication succeeds on the automatic retry', async () => {
    let unavailable = true;
    const write = fs.writeExclusive.bind(fs);
    vi.spyOn(fs, 'writeExclusive').mockImplementation(async (file, bytes) => {
      if (unavailable && file.includes('/delivery-packets/')) throw new Error('packet disk unavailable');
      return write(file, bytes);
    });
    expect((await owner.complete(task, { content: 'saved once', isError: false }, OPTIONS)).kind).toBe('committed');
    const bytes = await fs.read(`tasks/queues/results/${ID}/result-envelope.json`);
    await tick(0);
    expect(owner.observe().recoverable).toContain(ID);
    expect(send).not.toHaveBeenCalled();
    unavailable = false;
    await tick(DELIVERY_ERROR_RECHECK_MS);
    expect(await fs.read(`tasks/queues/results/${ID}/result-envelope.json`)).toBe(bytes);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a pending result with a competing result', async () => {
    let unavailable = true;
    const write = fs.writeAtomic.bind(fs);
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (file, bytes) => {
      if (unavailable && file.endsWith('result-envelope.json')) throw new Error('authority unavailable');
      return write(file, bytes);
    });
    await owner.complete(task, { content: 'first', isError: false }, OPTIONS);
    const competing = await owner.complete(task, { content: 'second', isError: false }, OPTIONS);
    expect(competing.kind).toBe('conflict');
    if (competing.kind !== 'conflict' || !competing.candidatePath) throw new Error('missing competing evidence');
    expect(await fs.read(competing.candidatePath)).toContain('second');
    unavailable = false;
    await tick(0);
    expect((await readTaskCompletionRecord(fs, ID))?.result.content).toBe('first');
  });
});
