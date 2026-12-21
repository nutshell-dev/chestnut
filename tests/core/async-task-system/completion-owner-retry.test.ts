import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTaskCompletionOwner, type InternalTaskCompletionOwner } from '../../../src/core/async-task-system/completion-owner.js';
import { createDeliveryDriver, DELIVERY_ERROR_RECHECK_MS, type DeliveryDriver } from '../../../src/core/async-task-system/delivery-driver.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { activateQueueProtocol, TASKS_QUEUES_PROTOCOL_FILE } from '../../../src/core/async-task-system/queue-protocol.js';
import { makeFullTaskId, makeShortTaskId, type ToolTask } from '../../../src/core/async-task-system/types.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { barrier } from '../../helpers/ats-lifecycle-fixture.js';

const ID = '901ac801-e29b-41d4-a716-446655440001';
const OPTIONS = { terminal: 'done', disposition: 'returned', delivery: 'inbox' } as const;

describe('completion owner retains and schedules all unfinished work', () => {
  let root: string;
  let fs: FileSystem;
  let owner: InternalTaskCompletionOwner;
  let driver: DeliveryDriver;
  let task: ToolTask;
  const send = vi.fn(async () => undefined);

  beforeEach(async () => {
    root = await createTrackedTempDir('completion-owner-retry-');
    fs = createNoFsyncFileSystem(root);
    task = { kind: 'tool', id: makeFullTaskId(ID), shortId: makeShortTaskId(ID.slice(0, 8)), toolName: 'fixture',
      args: {}, parentClawDir: root, parentClawId: 'motion', createdAt: new Date().toISOString(),
      isIdempotent: true, maxRetries: 2, retryCount: 0, completionProtocol: 2, deliveryMode: 'inbox' };
    await fs.ensureDir('tasks/queues/running');
    await fs.writeAtomic(`tasks/queues/running/${ID}.json`, JSON.stringify(task));
    await fs.writeAtomic(`tasks/queues/results/${ID}/post-process-input.json`, JSON.stringify({
      schema_version: 1, content: 'raw', source_is_error: false,
    }));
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
  async function tick(ms: number, target: DeliveryDriver = driver): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await target.whenIdle();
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

  it('C01: protocol EIO after synchronous capture retains the exact result and typed cause', async () => {
    const read = fs.read.bind(fs);
    let fail = true;
    const cause = Object.assign(new Error('injected protocol EIO'), { code: 'EIO' });
    vi.spyOn(fs, 'read').mockImplementation(async file => {
      if (fail && file === TASKS_QUEUES_PROTOCOL_FILE) throw cause;
      return read(file);
    });
    const result = { content: 'protocol-original', isError: true, metadata: { nested: ['exact', 1] } };
    const receipt = await owner.complete(task, result, OPTIONS);
    expect(receipt).toMatchObject({ kind: 'pending_confirmation', error: { name: 'QueueProtocolUnavailableError' } });
    expect(await owner.inspect(ID)).toMatchObject({ kind: 'pending' });
    expect(owner.observe().unsafe).toContain(ID);
    fail = false;
    await owner.retryPendingCompletions();
    expect((await readTaskCompletionRecord(fs, ID))?.result).toEqual({
      content: result.content, is_error: true, metadata: result.metadata,
    });
  });

  it('C01/C02: a queued same-task completion is captured before its first await while another task proceeds', async () => {
    const entered = barrier(); const release = barrier();
    const read = fs.read.bind(fs);
    let blocked = true;
    vi.spyOn(fs, 'read').mockImplementation(async file => {
      if (blocked && file === TASKS_QUEUES_PROTOCOL_FILE) {
        entered.resolve();
        await release.promise;
      }
      return read(file);
    });
    const result = { content: 'queued-original', isError: false, metadata: { exact: [1, false] } };
    const first = owner.complete(task, result, OPTIONS);
    await entered.promise;
    const duplicate = owner.complete(task, result, OPTIONS);
    expect(await owner.inspect(ID)).toMatchObject({ kind: 'pending' });

    const otherId = '901ac801-e29b-41d4-a716-446655440099';
    const otherTask = { ...task, id: makeFullTaskId(otherId), shortId: makeShortTaskId(otherId.slice(0, 8)) };
    await fs.writeAtomic(`tasks/queues/running/${otherId}.json`, JSON.stringify(otherTask));
    // The other task has no protocol read blocked by the per-task queue gate.
    blocked = false;
    expect((await owner.complete(otherTask, { content: 'other-independent', isError: false }, OPTIONS)).kind).toBe('committed');
    expect(await readTaskCompletionRecord(fs, ID)).toBeUndefined();
    release.resolve();
    const [firstReceipt, duplicateReceipt] = await Promise.all([first, duplicate]);
    expect(firstReceipt.kind).toBe('committed');
    expect(duplicateReceipt.kind).toBe('committed');
    expect((await readTaskCompletionRecord(fs, ID))?.result).toEqual({
      content: result.content, is_error: false, metadata: result.metadata,
    });
    const bytes = await fs.read(`tasks/queues/results/${ID}/completion-submission.json`);
    await owner.complete(task, result, OPTIONS);
    expect(await fs.read(`tasks/queues/results/${ID}/completion-submission.json`)).toBe(bytes);
  });

  it('C01: processing-token read failure retains the complete processing result for retry', async () => {
    const admission = await owner.beginProcessing(task, 'token-read-digest');
    if (admission.kind !== 'run') throw new Error('expected processing token');
    const list = fs.list.bind(fs);
    let fail = true;
    vi.spyOn(fs, 'list').mockImplementation(async (directory, options) => {
      if (fail && directory.endsWith('/post-processing')) throw Object.assign(new Error('token EIO'), { code: 'EIO' });
      return list(directory, options);
    });
    const result = { content: 'token-original', isError: true, metadata: { token: ['fixed'] } };
    const receipt = await owner.completeProcessing(task, admission.token, result, OPTIONS);
    expect(receipt).toMatchObject({ kind: 'pending_confirmation', error: { code: 'EIO' } });
    expect(await owner.inspect(ID)).toMatchObject({ kind: 'pending' });
    fail = false;
    await owner.retryPendingCompletions();
    expect((await readTaskCompletionRecord(fs, ID))?.result).toEqual({
      content: result.content, is_error: true, metadata: result.metadata,
    });
    expect(await fs.read(`tasks/queues/results/${ID}/completion-submission.json`)).toContain(admission.token);
  });

  it('C01: existing submission read EIO neither drops the capture nor changes its bytes', async () => {
    driver.requestStop();
    await driver.whenIdle();
    const write = fs.writeAtomic.bind(fs);
    let failEnvelope = true;
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (file, bytes) => {
      if (failEnvelope && file.endsWith('/result-envelope.json')) throw new Error('envelope held');
      return write(file, bytes);
    });
    const result = { content: 'submission-read-original', isError: false, metadata: { exact: { n: 1 } } };
    await owner.complete(task, result, OPTIONS);
    failEnvelope = false;
    const path = `tasks/queues/results/${ID}/completion-submission.json`;
    const original = await fs.read(path);

    const secondFs = createNoFsyncFileSystem(root);
    const read = secondFs.read.bind(secondFs);
    let failRead = true;
    vi.spyOn(secondFs, 'read').mockImplementation(async file => {
      if (failRead && file === path) throw Object.assign(new Error('submission EIO'), { code: 'EIO' });
      return read(file);
    });
    const audit = makeMockAudit();
    let secondOwner!: InternalTaskCompletionOwner;
    const secondDriver = createDeliveryDriver({
      fs: secondFs, auditWriter: audit, writeInboxAsync: send,
      retryPendingCompletions: () => secondOwner.retryPendingCompletions(),
    });
    secondOwner = createTaskCompletionOwner({ fs: secondFs, auditWriter: audit, deliveryDriver: secondDriver });
    await secondOwner.initialize();
    expect(await readTaskCompletionRecord(secondFs, ID)).toBeUndefined();
    expect(secondOwner.observe().recoverable).toContain('completion_recovery');
    failRead = false;
    await secondOwner.retryPendingCompletions();
    expect(await secondFs.read(path)).toBe(original);
    expect((await readTaskCompletionRecord(secondFs, ID))?.result).toEqual({
      content: result.content, is_error: false, metadata: result.metadata,
    });
    secondDriver.requestStop();
    await secondDriver.whenIdle();
  });

  it('C02: concurrent different results keep the first pending capture and retain the competing candidate', async () => {
    const entered = barrier(); const release = barrier();
    const read = fs.read.bind(fs);
    let blocked = true;
    vi.spyOn(fs, 'read').mockImplementation(async file => {
      if (blocked && file === TASKS_QUEUES_PROTOCOL_FILE) {
        entered.resolve();
        await release.promise;
      }
      return read(file);
    });
    const first = owner.complete(task, { content: 'concurrent-first', isError: false }, OPTIONS);
    await entered.promise;
    const second = owner.complete(task, { content: 'concurrent-second', isError: true }, OPTIONS);
    expect(await owner.inspect(ID)).toMatchObject({ kind: 'pending' });
    blocked = false;
    release.resolve();
    expect((await first).kind).toBe('committed');
    const competing = await second;
    expect(competing.kind).toBe('conflict');
    if (competing.kind !== 'conflict' || !competing.candidatePath) throw new Error('missing concurrent candidate');
    expect(await fs.read(competing.candidatePath)).toContain('concurrent-second');
    expect((await readTaskCompletionRecord(fs, ID))?.result.content).toBe('concurrent-first');
  });

  it('C02: a natural completion is authoritative over a later terminal cancellation and preserves both candidates', async () => {
    const natural = await owner.complete(task, { content: 'natural-first', isError: false }, OPTIONS);
    expect(natural.kind).toBe('committed');
    const original = await fs.read(`tasks/queues/results/${ID}/result-envelope.json`);
    const cancelled = await owner.completeTerminal(task, { content: 'late-cancel', isError: true }, {
      terminal: 'failed', disposition: 'cancelled', delivery: 'inbox',
    });
    expect(cancelled.kind).toBe('conflict');
    if (cancelled.kind !== 'conflict' || !cancelled.candidatePath) throw new Error('missing cancellation candidate');
    expect(await fs.read(cancelled.candidatePath)).toContain('late-cancel');
    expect(await fs.read(`tasks/queues/results/${ID}/result-envelope.json`)).toBe(original);
    expect(await fs.exists(`tasks/queues/done/${ID}.json`)).toBe(true);
    expect(await fs.exists(`tasks/queues/failed/${ID}.json`)).toBe(false);
  });

  it('C03: caller mutation after complete returns cannot change the frozen task/result/options snapshot', async () => {
    const entered = barrier(); const release = barrier();
    const read = fs.read.bind(fs);
    let blocked = true;
    vi.spyOn(fs, 'read').mockImplementation(async file => {
      if (blocked && file === TASKS_QUEUES_PROTOCOL_FILE) {
        entered.resolve();
        await release.promise;
      }
      return read(file);
    });
    const mutableTask = { ...task, args: { nested: { value: 'before' } } };
    const result = { content: 'before-content', isError: false, metadata: { nested: { value: 'before' } } };
    const options = { ...OPTIONS };
    const completion = owner.complete(mutableTask, result, options);
    await entered.promise;
    mutableTask.args.nested.value = 'after';
    result.content = 'after-content';
    result.metadata.nested.value = 'after';
    options.delivery = 'foreground';
    blocked = false;
    release.resolve();
    expect((await completion).kind).toBe('committed');
    expect((await readTaskCompletionRecord(fs, ID))?.result).toEqual({
      content: 'before-content', is_error: false, metadata: { nested: { value: 'before' } },
    });
    const submission = JSON.parse(await fs.read(`tasks/queues/results/${ID}/completion-submission.json`)) as {
      task: { args: { nested: { value: string } } }; options: { delivery: string };
    };
    expect(submission.task.args.nested.value).toBe('before');
    expect(submission.options.delivery).toBe('inbox');
  });

  it.each(['non-finite', 'circular'] as const)('C03: %s input is typed invalid_result and remains unsafe with its original reference', async kind => {
    const metadata: { value?: number; self?: unknown } = { value: kind === 'non-finite' ? Number.NaN : 1 };
    if (kind === 'circular') metadata.self = metadata;
    const result = { content: `unsafe-${kind}`, isError: false, metadata };
    const receipt = await owner.complete(task, result, OPTIONS);
    expect(receipt.kind).toBe('invalid_result');
    if (receipt.kind !== 'invalid_result') throw new Error('expected invalid result');
    expect(receipt.diagnostics.some(diagnostic => diagnostic.reason === (kind === 'circular' ? 'circular_reference' : 'non_finite_number'))).toBe(true);
    expect(await owner.inspect(ID)).toMatchObject({ kind: 'pending' });
    expect(owner.observe().unsafe).toContain(ID);
    expect(await readTaskCompletionRecord(fs, ID)).toBeUndefined();
    if (kind === 'circular') {
      // Repairing the caller's object lets candidate persistence serialize the
      // retained original reference; no replacement/empty result was captured.
      delete metadata.self;
      await owner.retryPendingCompletions();
      const files = await fs.list(`tasks/queues/results/${ID}`);
      const candidate = files.find(file => file.name.startsWith('completion-invalid-'));
      expect(candidate).toBeDefined();
      expect(await fs.read(candidate!.path)).toContain('unsafe-circular');
    }
  });

  it('C07: recovery scan failure is resumed by the existing delivery retry gate without cancellation', async () => {
    const write = fs.writeAtomic.bind(fs);
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (file, bytes) => {
      if (file.endsWith('/result-envelope.json')) throw new Error('hold envelope for recovery');
      return write(file, bytes);
    });
    await owner.complete(task, { content: 'recover-after-scan-eio', isError: false }, OPTIONS);
    driver.requestStop();
    await driver.whenIdle();

    const secondFs = createNoFsyncFileSystem(root);
    const list = secondFs.list.bind(secondFs);
    let failScan = true;
    vi.spyOn(secondFs, 'list').mockImplementation(async (directory, options) => {
      if (failScan && directory === 'tasks/queues/results') throw Object.assign(new Error('recovery list EIO'), { code: 'EIO' });
      return list(directory, options);
    });
    const audit = makeMockAudit();
    let secondOwner!: InternalTaskCompletionOwner;
    const secondDriver = createDeliveryDriver({
      fs: secondFs, auditWriter: audit, writeInboxAsync: send,
      retryPendingCompletions: () => secondOwner.retryPendingCompletions(),
    });
    secondOwner = createTaskCompletionOwner({ fs: secondFs, auditWriter: audit, deliveryDriver: secondDriver });
    await secondOwner.initialize();
    expect(secondOwner.observe().recoverable).toContain('completion_recovery');
    expect(await readTaskCompletionRecord(secondFs, ID)).toBeUndefined();
    failScan = false;
    await tick(DELIVERY_ERROR_RECHECK_MS, secondDriver);
    expect((await readTaskCompletionRecord(secondFs, ID))?.result.content).toBe('recover-after-scan-eio');
    expect(await fs.exists(`tasks/queues/done/${ID}.json`)).toBe(true);
    secondDriver.requestStop();
    await secondDriver.whenIdle();
  });

  it('C07: conflict candidate persistence is retried by the delivery driver without replacing the first result', async () => {
    let unavailable = true;
    const write = fs.writeAtomic.bind(fs);
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (file, bytes) => {
      if (unavailable && file.endsWith('/result-envelope.json')) throw new Error('authority unavailable');
      if (unavailable && file.includes('/completion-conflict-')) throw new Error('candidate unavailable');
      return write(file, bytes);
    });
    await owner.complete(task, { content: 'candidate-first', isError: false }, OPTIONS);
    const conflict = await owner.complete(task, { content: 'candidate-second', isError: true }, OPTIONS);
    expect(conflict.kind).toBe('conflict');
    expect(owner.observe().unsafe.some(item => item.startsWith(`candidate:${ID}/`))).toBe(true);
    await tick(0);
    unavailable = false;
    await tick(DELIVERY_ERROR_RECHECK_MS);
    expect((await readTaskCompletionRecord(fs, ID))?.result.content).toBe('candidate-first');
    const files = await fs.list(`tasks/queues/results/${ID}`);
    const candidates = files.filter(file => file.name.startsWith('completion-conflict-'));
    expect(candidates.length).toBeGreaterThan(0);
    expect(await fs.read(candidates[0].path)).toContain('candidate-second');
  });

  it('C07/C08: result.txt projection failure is recoverable, never unsafe or terminal-blocking', async () => {
    let unavailable = true;
    const write = fs.writeAtomic.bind(fs);
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (file, bytes) => {
      if (unavailable && file.endsWith('/result.txt')) throw new Error('projection unavailable');
      return write(file, bytes);
    });
    const receipt = await owner.complete(task, { content: 'projection-exact', isError: false, metadata: { kept: true } }, OPTIONS);
    expect(receipt.kind).toBe('committed');
    expect(await fs.exists(`tasks/queues/done/${ID}.json`)).toBe(true);
    expect(owner.observe().unsafe).not.toContain(ID);
    expect(owner.observe().recoverable).toContain(`projection:${ID}`);
    await tick(0);
    unavailable = false;
    await tick(DELIVERY_ERROR_RECHECK_MS);
    await tick(0);
    expect(await fs.read(`tasks/queues/results/${ID}/result.txt`)).toBe('projection-exact');
    expect(send).toHaveBeenCalledTimes(1);
    expect(owner.observe()).toEqual({ unsafe: [], recoverable: [] });
  });

  it('C07/C08: a fresh recovery rebuilds result.txt from the authoritative record', async () => {
    expect((await owner.complete(task, { content: 'rebuild-from-record', isError: false }, OPTIONS)).kind).toBe('committed');
    await tick(0);
    driver.requestStop();
    await driver.whenIdle();
    await fs.delete(`tasks/queues/results/${ID}/result.txt`);
    const audit = makeMockAudit();
    const secondDriver = createDeliveryDriver({
      fs, auditWriter: audit, writeInboxAsync: send,
    });
    const secondOwner = createTaskCompletionOwner({ fs, auditWriter: audit, deliveryDriver: secondDriver });
    await secondOwner.initialize();
    expect(await fs.read(`tasks/queues/results/${ID}/result.txt`)).toBe('rebuild-from-record');
    expect((await readTaskCompletionRecord(fs, ID))?.result.content).toBe('rebuild-from-record');
    secondDriver.requestStop();
    await secondDriver.whenIdle();
  });

  it('C08: whenIdle waits at the submission barrier instead of returning before commit', async () => {
    const entered = barrier(); const release = barrier();
    const read = fs.read.bind(fs);
    let blocked = true;
    vi.spyOn(fs, 'read').mockImplementation(async file => {
      if (blocked && file === TASKS_QUEUES_PROTOCOL_FILE) {
        entered.resolve();
        await release.promise;
      }
      return read(file);
    });
    const completion = owner.complete(task, { content: 'idle-barrier', isError: false }, OPTIONS);
    let idleSettled = false;
    const idle = owner.whenIdle().then(() => { idleSettled = true; });
    await entered.promise;
    await Promise.resolve();
    expect(idleSettled).toBe(false);
    blocked = false;
    release.resolve();
    expect((await completion).kind).toBe('committed');
    await idle;
    expect(idleSettled).toBe(true);
  });

  it('C08: requestStop and whenIdle preserve an unsaved capture and allow explicit recovery', async () => {
    const read = fs.read.bind(fs);
    let fail = true;
    vi.spyOn(fs, 'read').mockImplementation(async file => {
      if (fail && file === TASKS_QUEUES_PROTOCOL_FILE) throw Object.assign(new Error('shutdown protocol EIO'), { code: 'EIO' });
      return read(file);
    });
    const result = { content: 'shutdown-unsafe', isError: true, metadata: { retained: [1] } };
    expect((await owner.complete(task, result, OPTIONS)).kind).toBe('pending_confirmation');
    owner.requestStop();
    await expect(owner.whenIdle()).rejects.toThrow('Unsaved completion work');
    expect(await owner.inspect(ID)).toMatchObject({ kind: 'pending' });
    expect(owner.observe().unsafe).toContain(ID);
    fail = false;
    await owner.retryPendingCompletions();
    expect((await readTaskCompletionRecord(fs, ID))?.result).toEqual({
      content: result.content, is_error: true, metadata: result.metadata,
    });
  });

  it('C08: existing authority plus queue movement pending is recoverable, not cleared as fully complete', async () => {
    const move = fs.move.bind(fs);
    let fail = true;
    vi.spyOn(fs, 'move').mockImplementation(async (source, target) => {
      if (fail && source.endsWith(`/running/${ID}.json`)) throw new Error('queue move unavailable');
      return move(source, target);
    });
    const receipt = await owner.complete(task, { content: 'authority-before-queue', isError: false }, OPTIONS);
    expect(receipt).toMatchObject({ kind: 'pending_confirmation', stage: 'move_task' });
    expect(await readTaskCompletionRecord(fs, ID)).toMatchObject({ result: { content: 'authority-before-queue' } });
    expect(owner.observe().unsafe).not.toContain(ID);
    expect(owner.observe().recoverable).toContain(ID);
    expect(await fs.exists(`tasks/queues/running/${ID}.json`)).toBe(true);
    owner.requestStop();
    await owner.whenIdle();
    expect(owner.observe().recoverable).toContain(ID);
    fail = false;
    await owner.retryPendingCompletions();
    expect(await fs.exists(`tasks/queues/done/${ID}.json`)).toBe(true);
  });
});
