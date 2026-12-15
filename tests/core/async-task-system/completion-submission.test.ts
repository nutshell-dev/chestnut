import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { type AtomicWriteResult, type FileSystem } from '../../../src/foundation/fs/index.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTaskCompletionOwner, type InternalTaskCompletionOwner } from '../../../src/core/async-task-system/completion-owner.js';
import { createDeliveryDriver, type DeliveryDriver } from '../../../src/core/async-task-system/delivery-driver.js';
import {
  activateQueueProtocol,
  readQueueProtocol,
  TASKS_QUEUES_PROTOCOL_FILE,
  QueueProtocolUnavailableError,
  QueueProtocolUnsupportedError,
} from '../../../src/core/async-task-system/queue-protocol.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import {
  COMPLETION_SUBMISSION_FILE,
  buildCompletionSubmission,
  publishCompletionSubmission,
  readCompletionSubmission,
} from '../../../src/core/async-task-system/completion-submission.js';
import { buildRecord } from '../../../src/core/async-task-system/completion-commit.js';
import { makeFullTaskId, makeShortTaskId, type ToolTask } from '../../../src/core/async-task-system/types.js';
import { TaskMutationQueue } from '../../../src/core/async-task-system/task-mutation-queue.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const TASK_ID = '901ac802-e29b-41d4-a716-446655440002';
const OPTIONS = { terminal: 'done', disposition: 'returned', delivery: 'inbox' } as const;

class SubmissionFaultFs extends NoFsyncFileSystem {
  failEnvelopeWrites = 0;
  failSubmissionWrites = 0;
  failSubmissionFileSyncs = 0;
  failSubmissionParentSyncs = 0;
  failSubmissionLinks = 0;
  submissionReadError?: Error;
  readonly submissionStagingBytes: string[] = [];
  submissionFileSyncs = 0;
  submissionParentSyncs = 0;
  protocolReadError?: NodeJS.ErrnoException;

  override async read(recordPath: string): Promise<string> {
    if (recordPath === TASKS_QUEUES_PROTOCOL_FILE && this.protocolReadError) throw this.protocolReadError;
    if (recordPath.endsWith(`/${COMPLETION_SUBMISSION_FILE}`) && this.submissionReadError) throw this.submissionReadError;
    return super.read(recordPath);
  }

  override linkExclusiveSync(source: string, target: string): void {
    if (target.endsWith(`/${COMPLETION_SUBMISSION_FILE}`) && this.failSubmissionLinks > 0) {
      this.failSubmissionLinks -= 1;
      throw new Error('injected submission link failure');
    }
    super.linkExclusiveSync(source, target);
  }

  override async writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    if (this.failEnvelopeWrites > 0 && recordPath.endsWith('/result-envelope.json')) {
      this.failEnvelopeWrites -= 1;
      throw new Error('injected envelope write failure');
    }
    if (recordPath.includes(`/.${COMPLETION_SUBMISSION_FILE}.staging-`)) {
      this.submissionStagingBytes.push(content);
      if (this.failSubmissionWrites > 0) {
        this.failSubmissionWrites -= 1;
        throw new Error('injected submission write failure');
      }
    }
    return super.writeAtomic(recordPath, content);
  }

  override syncSync(recordPath: string): void {
    if (recordPath.endsWith(`/${COMPLETION_SUBMISSION_FILE}`)) {
      this.submissionFileSyncs += 1;
      if (this.failSubmissionFileSyncs > 0) {
        this.failSubmissionFileSyncs -= 1;
        throw new Error('injected submission file sync failure');
      }
    } else if (recordPath.endsWith(`/results/${TASK_ID}`)) {
      this.submissionParentSyncs += 1;
      if (this.failSubmissionParentSyncs > 0) {
        this.failSubmissionParentSyncs -= 1;
        throw new Error('injected submission parent sync failure');
      }
    }
    super.syncSync(recordPath);
  }
}

const roots: string[] = [];
const drivers: DeliveryDriver[] = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) {
    driver.requestStop();
    await driver.whenIdle();
  }
  while (roots.length > 0) await cleanupTempDir(roots.pop()!);
});

function taskFor(id = TASK_ID): ToolTask {
  return {
    kind: 'tool', id: makeFullTaskId(id), shortId: makeShortTaskId(id.slice(0, 8)),
    toolName: 'fixture', args: {}, parentClawDir: '/tmp', parentClawId: 'motion',
    createdAt: new Date().toISOString(), isIdempotent: true, maxRetries: 0, retryCount: 0,
    completionProtocol: 2, deliveryMode: 'inbox',
  };
}

async function fixture(tag: string, options: {
  fs?: (root: string) => SubmissionFaultFs;
  protocolVersion?: number;
  now?: () => string;
  mutationQueue?: TaskMutationQueue;
} = {}) {
  const root = await createTrackedTempDir(`completion-submission-${tag}-`);
  roots.push(root);
  const fs = options.fs?.(root) ?? new SubmissionFaultFs({ baseDir: root });
  await fs.ensureDir('tasks/queues/running');
  await fs.writeAtomic(`tasks/queues/running/${TASK_ID}.json`, JSON.stringify(taskFor()));
  await activateQueueProtocol(fs, 3);
  if (options.protocolVersion !== undefined) {
    await fs.writeAtomic('tasks/queues/protocol.json', JSON.stringify({ version: options.protocolVersion }));
  }
  const audit = makeMockAudit();
  const driver = createDeliveryDriver({
    fs, auditWriter: audit, writeInboxAsync: vi.fn(async () => undefined),
    retryPendingCompletions: async () => { await owner.retryPendingCompletions(); },
  });
  drivers.push(driver);
  const owner: InternalTaskCompletionOwner = createTaskCompletionOwner({
    fs, auditWriter: audit, deliveryDriver: driver,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.mutationQueue !== undefined ? { mutationQueue: options.mutationQueue } : {}),
  });
  await owner.initialize();
  return { root, fs, owner, driver };
}

function submissionPath(root: string, id = TASK_ID): string {
  return path.join(root, 'tasks/queues/results', id, COMPLETION_SUBMISSION_FILE);
}

describe('Phase 2302 Step R2A completion submission ownership', () => {
  it('R2A-01: envelope failure leaves pending with the exact same submission on retry', async () => {
    const f = await fixture('r2a-01', { fs: root => {
      const fs = new SubmissionFaultFs({ baseDir: root });
      fs.failEnvelopeWrites = 1;
      return fs;
    } });
    const task = taskFor();
    const receipt = await f.owner.complete(task, { content: 'result-A', isError: false }, OPTIONS);
    expect(receipt.kind).toBe('pending_confirmation');
    expect(await f.owner.inspect(TASK_ID)).toMatchObject({ kind: 'pending' });
    const bytes = await f.fs.read(submissionPath(f.root));
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toBeUndefined();

    await f.owner.retryPendingCompletions();
    const record = await readTaskCompletionRecord(f.fs, TASK_ID);
    expect(record).toMatchObject({ taskId: TASK_ID, terminal: 'done', result: { content: 'result-A' } });
    expect(await f.fs.read(submissionPath(f.root))).toBe(bytes);
  });

  it('R2A-02: a fresh owner completes from the persisted submission without re-running a processor', async () => {
    const f = await fixture('r2a-02', { fs: root => {
      const fs = new SubmissionFaultFs({ baseDir: root });
      fs.failEnvelopeWrites = 1;
      return fs;
    } });
    await f.owner.complete(taskFor(), { content: 'submitted-before-crash', isError: false }, OPTIONS);
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toBeUndefined();

    const secondFs = new NoFsyncFileSystem({ baseDir: f.root });
    const audit = makeMockAudit();
    const secondDriver = createDeliveryDriver({
      fs: secondFs, auditWriter: audit, writeInboxAsync: vi.fn(async () => undefined),
    });
    drivers.push(secondDriver);
    const secondOwner = createTaskCompletionOwner({ fs: secondFs, auditWriter: audit, deliveryDriver: secondDriver });
    await secondOwner.initialize();
    expect(await readTaskCompletionRecord(secondFs, TASK_ID)).toMatchObject({
      result: { content: 'submitted-before-crash' },
    });
    expect(await secondOwner.inspect(TASK_ID)).toMatchObject({ kind: 'committed' });
  });

  it('R2A-03: submission write/file/parent failures stay uncommitted and retain the candidate', async () => {
    for (const fault of ['write', 'file-sync', 'parent-sync'] as const) {
      const f = await fixture(`r2a-03-${fault}`, { fs: root => {
        const fs = new SubmissionFaultFs({ baseDir: root });
        if (fault === 'write') fs.failSubmissionWrites = 1;
        if (fault === 'file-sync') fs.failSubmissionFileSyncs = 1;
        if (fault === 'parent-sync') fs.failSubmissionParentSyncs = 1;
        return fs;
      } });
      const receipt = await f.owner.complete(taskFor(), { content: `candidate-${fault}`, isError: false }, OPTIONS);
      expect(receipt.kind, fault).not.toBe('committed');
      expect(await readTaskCompletionRecord(f.fs, TASK_ID), fault).toBeUndefined();
      const inspected = await f.owner.inspect(TASK_ID);
      expect(inspected.kind, fault).toBe('pending');
      if (fault === 'write') {
        // Nothing was published, but the complete in-memory candidate is retained.
        expect(await f.fs.exists(submissionPath(f.root))).toBe(false);
        expect(inspected).toMatchObject({ kind: 'pending' });
      }
    }
  });

  it('R2A-04: a different result retains the first submission and reports conflict', async () => {
    const f = await fixture('r2a-04', { fs: root => {
      const fs = new SubmissionFaultFs({ baseDir: root });
      fs.failEnvelopeWrites = 1;
      return fs;
    } });
    const firstReceipt = await f.owner.complete(taskFor(), { content: 'first-result', isError: false }, OPTIONS);
    expect(firstReceipt.kind).toBe('pending_confirmation');
    const original = await f.fs.read(submissionPath(f.root));
    const conflict = await f.owner.complete(taskFor(), { content: 'second-result', isError: true }, OPTIONS);
    expect(conflict.kind).toBe('conflict');
    expect(await f.fs.read(submissionPath(f.root))).toBe(original);
    const record = await readTaskCompletionRecord(f.fs, TASK_ID);
    expect(record === undefined || record.result.content === 'first-result').toBe(true);
  });

  it('R2A-05: corrupt submission is held, never absent, and another task still completes', async () => {
    const f = await fixture('r2a-05');
    await f.fs.ensureDir(`tasks/queues/results/${TASK_ID}`);
    await f.fs.writeAtomic(submissionPath(f.root), '{not-json');
    expect(await f.owner.inspect(TASK_ID)).toMatchObject({ kind: 'held' });

    const other = '901ac802-e29b-41d4-a716-446655440003';
    await f.fs.writeAtomic(`tasks/queues/running/${other}.json`, JSON.stringify(taskFor(other)));
    const receipt = await f.owner.complete(taskFor(other), { content: 'other-ok', isError: false }, OPTIONS);
    expect(receipt.kind).toBe('committed');
    expect(await readTaskCompletionRecord(f.fs, other)).toMatchObject({ result: { content: 'other-ok' } });
  });

  it('R2A-06: protocol below/above v3 blocks new submission records and reports pending', async () => {
    for (const version of [2, 4] as const) {
      const f = await fixture(`r2a-06-${version}`, { protocolVersion: version });
      const receipt = await f.owner.complete(taskFor(), { content: `v${version}`, isError: false }, OPTIONS);
      expect(receipt.kind, String(version)).toBe('pending_confirmation');
      expect(await f.fs.exists(submissionPath(f.root)), String(version)).toBe(false);
      expect(await readTaskCompletionRecord(f.fs, TASK_ID), String(version)).toBeUndefined();
    }
  });

  it('B03: direct beginProcessing refuses v2 without upgrading or writing started', async () => {
    const f = await fixture('b03-v2', { protocolVersion: 2 });
    const before = await f.fs.read(TASKS_QUEUES_PROTOCOL_FILE);
    const admission = await f.owner.beginProcessing(taskFor(), 'digest-v2');
    expect(admission).toMatchObject({ kind: 'held', error: { name: 'QueueProtocolUnavailableError' } });
    expect(await f.fs.read(TASKS_QUEUES_PROTOCOL_FILE)).toBe(before);
    expect(await f.fs.exists(`tasks/queues/results/${TASK_ID}/post-processing`)).toBe(false);
  });

  it.each(['absent', 'future', 'corrupt', 'EIO'] as const)('B03: direct beginProcessing refuses %s root without new records', async rootKind => {
    const f = await fixture(`b03-${rootKind}`);
    if (rootKind === 'EIO') {
      const error = new Error('injected protocol EIO') as NodeJS.ErrnoException;
      error.code = 'EIO';
      f.fs.protocolReadError = error;
    }
    if (rootKind === 'absent') await f.fs.delete(TASKS_QUEUES_PROTOCOL_FILE);
    if (rootKind === 'future') await f.fs.writeAtomic(TASKS_QUEUES_PROTOCOL_FILE, JSON.stringify({ version: 4 }));
    if (rootKind === 'corrupt') await f.fs.writeAtomic(TASKS_QUEUES_PROTOCOL_FILE, '{not-json');
    const admission = await f.owner.beginProcessing(taskFor(), `digest-${rootKind}`);
    expect(admission.kind).toBe('held');
    if (admission.kind !== 'held') throw new Error('expected held admission');
    if (rootKind === 'future') expect(admission.error).toBeInstanceOf(QueueProtocolUnsupportedError);
    else expect(admission.error).toBeInstanceOf(QueueProtocolUnavailableError);
    if (rootKind === 'EIO') expect(admission.error).toMatchObject({ reason: 'unreadable', cause: { code: 'EIO' } });
    expect(await f.fs.exists(`tasks/queues/results/${TASK_ID}/post-processing`)).toBe(false);
    if (rootKind === 'absent') expect(await readQueueProtocol(f.fs)).toEqual({ version: 1, source: 'absent' });
    if (rootKind === 'future') expect(await readQueueProtocol(f.fs)).toEqual({ version: 4, source: 'file' });
    if (rootKind === 'corrupt') expect(await f.fs.read(TASKS_QUEUES_PROTOCOL_FILE)).toBe('{not-json');
    if (rootKind === 'EIO') {
      f.fs.protocolReadError = undefined;
      expect(await readQueueProtocol(f.fs)).toEqual({ version: 3, source: 'file' });
    }
  });

  it('B03: direct submission and processing-exit writers also refuse v2', async () => {
    const f = await fixture('b03-direct-writers', { protocolVersion: 2 });
    const fullId = makeFullTaskId(TASK_ID);
    const built = buildRecord(fullId, { content: 'direct', isError: false }, OPTIONS, new Date().toISOString());
    if (!built.ok) throw new Error('fixture record invalid');
    const candidate = buildCompletionSubmission({
      task: taskFor(), result: { content: 'direct', isError: false }, options: OPTIONS,
      completedAt: built.record.completedAt, record: built.record,
    });
    await expect(publishCompletionSubmission(f.fs, candidate)).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    await expect(f.owner.finishProcessingDefer(TASK_ID, 'token-v2', 'retry')).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    await expect(f.owner.finishProcessingFailure(TASK_ID, 'token-v2', new Error('failure'))).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    expect(await f.fs.exists(submissionPath(f.root))).toBe(false);
    expect(await f.fs.exists(`tasks/queues/results/${TASK_ID}/post-processing`)).toBe(false);
    expect(await readQueueProtocol(f.fs)).toEqual({ version: 2, source: 'file' });
  });

  it('B03: direct owner completion no longer implicitly activates an absent root', async () => {
    const f = await fixture('b03-absent-complete');
    await f.fs.delete(TASKS_QUEUES_PROTOCOL_FILE);
    const receipt = await f.owner.complete(taskFor(), { content: 'must-not-publish', isError: false }, OPTIONS);
    expect(receipt).toMatchObject({
      kind: 'pending_confirmation', error: { name: 'QueueProtocolUnavailableError' },
    });
    expect(await f.fs.exists(submissionPath(f.root))).toBe(false);
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toBeUndefined();
    expect(await readQueueProtocol(f.fs)).toEqual({ version: 1, source: 'absent' });
  });

  it('R2A-07: fixed completedAt, terminal, metadata and full task id survive repeated recovery', async () => {
    const f = await fixture('r2a-07', { fs: root => {
      const fs = new SubmissionFaultFs({ baseDir: root });
      fs.failEnvelopeWrites = 1;
      return fs;
    } });
    const result = { content: 'stable', isError: false, metadata: { marker: 'stable', n: 1 } };
    await f.owner.complete(taskFor(), result, OPTIONS);
    const submission = JSON.parse(await f.fs.read(submissionPath(f.root))) as { record: { completedAt: string } };
    await f.owner.retryPendingCompletions();
    const first = await readTaskCompletionRecord(f.fs, TASK_ID);
    expect(first).toMatchObject({
      taskId: TASK_ID, terminal: 'done', completedAt: submission.record.completedAt,
      result: { content: 'stable', metadata: { marker: 'stable', n: 1 } },
    });
    await f.owner.retryPendingCompletions();
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toEqual(first);
  });

  it.each(['staging', 'link', 'file', 'parent'] as const)('C04: %s failure retries the fixed submission bytes and completedAt', async fault => {
    let ticks = 0;
    const f = await fixture(`c04-${fault}`, {
      now: () => `2026-12-04T00:00:0${ticks++}.000Z`,
      fs: root => {
        const fs = new SubmissionFaultFs({ baseDir: root });
        if (fault === 'staging') fs.failSubmissionWrites = 1;
        if (fault === 'link') fs.failSubmissionLinks = 1;
        if (fault === 'file') fs.failSubmissionFileSyncs = 1;
        if (fault === 'parent') fs.failSubmissionParentSyncs = 1;
        return fs;
      },
    });
    const result = { content: `fixed-${fault}`, isError: true, metadata: { source: [fault, 1] } };
    const first = await f.owner.complete(taskFor(), result, OPTIONS);
    expect(first.kind).toBe('pending_confirmation');
    if (first.kind !== 'pending_confirmation') throw new Error('expected pending submission');
    const completedAt = first.record?.completedAt;
    expect(completedAt).toBe('2026-12-04T00:00:00.000Z');
    const visibleBefore = await f.fs.exists(submissionPath(f.root));
    const bytesBefore = visibleBefore ? await f.fs.read(submissionPath(f.root)) : undefined;
    const writesBefore = f.fs.submissionStagingBytes.length;

    await f.owner.retryPendingCompletions();
    const record = await readTaskCompletionRecord(f.fs, TASK_ID);
    expect(record).toMatchObject({ completedAt, result: { content: result.content, is_error: true, metadata: result.metadata } });
    const bytesAfter = await f.fs.read(submissionPath(f.root));
    if (bytesBefore !== undefined) expect(bytesAfter).toBe(bytesBefore);
    if (fault === 'staging' || fault === 'link') {
      expect(f.fs.submissionStagingBytes).toHaveLength(writesBefore + 1);
      expect(f.fs.submissionStagingBytes.at(-1)).toBe(f.fs.submissionStagingBytes[0]);
    } else {
      expect(f.fs.submissionStagingBytes).toHaveLength(writesBefore);
    }
  });

  it('C04: a fresh instance only confirms a visible submission and never generates a replacement after confirmation failure', async () => {
    const f = await fixture('c04-fresh-confirm', { fs: root => {
      const fs = new SubmissionFaultFs({ baseDir: root });
      fs.failSubmissionFileSyncs = 1;
      return fs;
    } });
    f.driver.requestStop();
    await f.driver.whenIdle();
    const first = await f.owner.complete(taskFor(), { content: 'visible-unconfirmed', isError: false }, OPTIONS);
    expect(first.kind).toBe('pending_confirmation');
    const originalBytes = await f.fs.read(submissionPath(f.root));
    const originalWrites = f.fs.submissionStagingBytes.length;
    f.driver.requestStop();
    await f.driver.whenIdle();

    // Initialization performs its own scan and the real driver's immediate scan.
    f.fs.failSubmissionFileSyncs = 3;
    const audit = makeMockAudit();
    let secondOwner!: InternalTaskCompletionOwner;
    const secondDriver = createDeliveryDriver({
      fs: f.fs, auditWriter: audit, writeInboxAsync: vi.fn(async () => undefined),
      retryPendingCompletions: () => secondOwner.retryPendingCompletions(),
    });
    drivers.push(secondDriver);
    secondOwner = createTaskCompletionOwner({ fs: f.fs, auditWriter: audit, deliveryDriver: secondDriver });
    await secondOwner.initialize();
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toBeUndefined();
    expect(f.fs.submissionStagingBytes).toHaveLength(originalWrites);
    expect(await f.fs.read(submissionPath(f.root))).toBe(originalBytes);
    expect(await secondOwner.inspect(TASK_ID)).toMatchObject({ kind: 'pending' });

    await secondOwner.retryPendingCompletions();
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({ result: { content: 'visible-unconfirmed' } });
    expect(f.fs.submissionStagingBytes).toHaveLength(originalWrites);
    expect(await f.fs.read(submissionPath(f.root))).toBe(originalBytes);
  });

  it.each(['result', 'options', 'record', 'task', 'task-identity', 'token', 'future-schema'] as const)('C05: forged %s is held without envelope or processing admission', async forgery => {
    const f = await fixture(`c05-${forgery}`);
    const task = taskFor();
    const result = { content: 'authoritative-input', isError: false, metadata: { exact: true } };
    const built = buildRecord(makeFullTaskId(TASK_ID), result, OPTIONS, '2026-12-04T00:00:00.000Z');
    if (!built.ok) throw new Error('invalid fixture record');
    const candidate = buildCompletionSubmission({
      task, result, options: { ...OPTIONS }, completedAt: built.record.completedAt,
      processingToken: 'processing-token', record: built.record,
    }) as unknown as Record<string, unknown>;
    if (forgery === 'result') (candidate.result as { content: string }).content = 'forged-result';
    if (forgery === 'options') (candidate.options as { delivery: string }).delivery = 'foreground';
    if (forgery === 'record') (candidate.record as { result: { content: string } }).result.content = 'forged-record';
    if (forgery === 'task') delete (candidate.task as { shortId?: string }).shortId;
    if (forgery === 'task-identity') (candidate.task as { toolName: string }).toolName = 'forged-tool';
    if (forgery === 'token') candidate.processingToken = '';
    if (forgery === 'future-schema') candidate.schema_version = 2;
    await f.fs.ensureDir(`tasks/queues/results/${TASK_ID}`);
    await f.fs.writeAtomic(submissionPath(f.root), JSON.stringify(candidate, null, 2));

    expect(await readCompletionSubmission(f.fs, TASK_ID)).toMatchObject({
      kind: forgery === 'task-identity' ? 'ok' : 'unknown',
    });
    await expect(f.owner.recoverCompletions()).rejects.toThrow('Completion recovery remains pending');
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toBeUndefined();
    expect(await f.fs.exists(`tasks/queues/running/${TASK_ID}.json`)).toBe(true);
    expect(await f.owner.inspect(TASK_ID)).toMatchObject({ kind: 'held' });
    expect(await f.owner.beginProcessing(task, 'must-not-run')).toMatchObject({ kind: 'held' });
    expect(await f.fs.exists(`tasks/queues/results/${TASK_ID}/post-processing`)).toBe(false);
  });

  it.each(['complete', 'completeLocked', 'completeProcessing', 'completeTerminal', 'completeTerminalLocked'] as const)('C06: %s retains ownership across submission failure and retries through the same pipeline', async entry => {
    const mutationQueue = new TaskMutationQueue();
    const f = await fixture(`c06-${entry}`, {
      mutationQueue,
      fs: root => {
        const fs = new SubmissionFaultFs({ baseDir: root });
        fs.failSubmissionWrites = 1;
        return fs;
      },
    });
    f.driver.requestStop();
    await f.driver.whenIdle();
    const terminal = entry === 'completeTerminal' || entry === 'completeTerminalLocked';
    const options = terminal
      ? { terminal: 'failed', disposition: 'cancelled', delivery: 'inbox' } as const
      : OPTIONS;
    const result = { content: `${entry}-original`, isError: false, metadata: { entry } };
    let receipt;
    if (entry === 'completeProcessing') {
      await f.fs.writeAtomic(`tasks/queues/results/${TASK_ID}/post-process-input.json`, JSON.stringify({
        schema_version: 1, content: 'raw', source_is_error: false,
      }));
      const admission = await f.owner.beginProcessing(taskFor(), 'c06-digest');
      if (admission.kind !== 'run') throw new Error('processing admission failed');
      receipt = await f.owner.completeProcessing(taskFor(), admission.token, result, options);
    } else if (entry === 'completeLocked' || entry === 'completeTerminalLocked') {
      receipt = await mutationQueue.run(TASK_ID, () => entry === 'completeLocked'
        ? f.owner.completeLocked(taskFor(), result, options)
        : f.owner.completeTerminalLocked(taskFor(), result, options));
    } else {
      receipt = entry === 'complete'
        ? await f.owner.complete(taskFor(), result, options)
        : await f.owner.completeTerminal(taskFor(), result, options);
    }
    expect(receipt.kind).toBe('pending_confirmation');
    expect(await f.owner.inspect(TASK_ID)).toMatchObject({ kind: 'pending' });
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toBeUndefined();

    await f.owner.retryPendingCompletions();
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({
      terminal: options.terminal,
      disposition: options.disposition,
      result: { content: result.content, is_error: false, metadata: { entry } },
    });
    expect(await f.fs.exists(`tasks/queues/${options.terminal}/${TASK_ID}.json`)).toBe(true);
  });
});
