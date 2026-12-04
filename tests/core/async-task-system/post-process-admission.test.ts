import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { NodeFileSystem, type AtomicWriteResult } from '../../../src/foundation/fs/index.js';
import { createTaskCompletionOwner, type InternalTaskCompletionOwner } from '../../../src/core/async-task-system/completion-owner.js';
import { createDeliveryDriver, type DeliveryDriver } from '../../../src/core/async-task-system/delivery-driver.js';
import { activateQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';
import { consumeObservedTaskOutcome, PostProcessorDeferredError } from '../../../src/core/async-task-system/subagent-executor.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import type { RecoverTasksDeps } from '../../../src/core/async-task-system/task-recovery.js';
import { makeFullTaskId, makeShortTaskId, type SubAgentTask, type TaskExecutionOutcome } from '../../../src/core/async-task-system/types.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const TASK_ID = '901ac803-e29b-41d4-a716-446655440003';
const OPTIONS = { terminal: 'done', disposition: 'returned', delivery: 'inbox' } as const;
const ADMISSION_TASK_TIMEOUT_MS = 30_000; // Fixture task budget; admission is event-driven.
const OUTCOME: TaskExecutionOutcome = { content: 'raw-output', sourceIsError: false, sourceKind: 'completed' };

class ProcessingFaultFs extends NodeFileSystem {
  failEnvelopeWrites = 0;
  failStartedSyncs = 0;
  failDeferWrites = 0;
  failProjectionWrites = 0;

  override async writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    if (this.failProjectionWrites > 0 && recordPath.endsWith('/result.txt')) {
      this.failProjectionWrites -= 1;
      throw new Error('injected result.txt projection failure');
    }
    if (this.failEnvelopeWrites > 0 && recordPath.endsWith('/result-envelope.json')) {
      this.failEnvelopeWrites -= 1;
      throw new Error('injected envelope write failure');
    }
    if (this.failDeferWrites > 0 && recordPath.includes('/post-processing/') && recordPath.endsWith('.defer.json')) {
      this.failDeferWrites -= 1;
      throw new Error('injected defer write failure');
    }
    return super.writeAtomic(recordPath, content);
  }

  override syncSync(recordPath: string): void {
    if (this.failStartedSyncs > 0 && recordPath.includes('/post-processing/') && recordPath.includes('-started.json')) {
      this.failStartedSyncs -= 1;
      throw new Error('injected started sync failure');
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

function taskFor(id = TASK_ID, postProcessor = 'p'): SubAgentTask {
  return {
    kind: 'subagent', id: makeFullTaskId(id), shortId: makeShortTaskId(id.slice(0, 8)),
    intent: 'post-process admission', timeoutMs: ADMISSION_TASK_TIMEOUT_MS, parentClawId: 'motion',
    createdAt: new Date().toISOString(), completionProtocol: 2, deliveryMode: 'inbox', postProcessor,
  };
}

async function ownerFor(root: string, fs: ProcessingFaultFs, processor: (input: { content: string; sourceIsError: boolean }) => Promise<{ schema_version: 1; content: string; isError: boolean }>) {
  const audit = makeMockAudit();
  const driver = createDeliveryDriver({ fs, auditWriter: audit, writeInboxAsync: vi.fn(async () => undefined) });
  drivers.push(driver);
  const owner = createTaskCompletionOwner({ fs, auditWriter: audit, deliveryDriver: driver });
  await owner.initialize();
  const deps = {
    fs,
    auditWriter: audit,
    postProcessors: new Map([['p', processor as never]]),
    deliverySink: { deliver: async () => ({ kind: 'delivered' as const }) },
    unifiedCompletion: { commit: (t: SubAgentTask, r: never, o: never) => owner.complete(t, r, o) },
    processing: owner,
  };
  return { root, fs, owner, driver, deps, audit };
}

async function fixture(tag: string, options: { fs?: (root: string) => ProcessingFaultFs; processor?: () => Promise<{ schema_version: 1; content: string; isError: boolean }> } = {}) {
  const root = await createTrackedTempDir(`post-process-admission-${tag}-`);
  roots.push(root);
  const fs = options.fs?.(root) ?? new ProcessingFaultFs({ baseDir: root });
  await fs.ensureDir('tasks/queues/running');
  await fs.writeAtomic(`tasks/queues/running/${TASK_ID}.json`, JSON.stringify(taskFor()));
  await activateQueueProtocol(fs, 3);
  const processor = vi.fn(options.processor ?? (async () => ({ schema_version: 1 as const, content: 'processed', isError: false })));
  const built = await ownerFor(root, fs, processor);
  return { ...built, processor };
}

describe('Phase 2302 Step R2B post-process admission', () => {
  it('R2B-01: envelope failure then repeated cancel/consume keeps the processor count at one', async () => {
    const f = await fixture('r2b-01', { fs: root => {
      const fs = new ProcessingFaultFs({ baseDir: root });
      fs.failEnvelopeWrites = 1;
      return fs;
    } });
    const first = await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());
    expect(first.kind).toBe('committed');
    expect(f.processor).toHaveBeenCalledTimes(1);
    const second = await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());
    expect(second.kind).toBe('held');
    expect(f.processor).toHaveBeenCalledTimes(1);
    await f.owner.retryPendingCompletions();
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({ result: { content: 'processed' } });
    expect(f.processor).toHaveBeenCalledTimes(1);
  });

  it('R2B-04/R2B-05: started without submission is held by a fresh owner; unconfirmed start never runs the processor', async () => {
    const f = await fixture('r2b-04');
    const started = await f.owner.beginProcessing(taskFor(), 'digest-a');
    expect(started.kind).toBe('run');
    const second = await ownerFor(f.root, f.fs, f.processor);
    const admission = await second.owner.beginProcessing(taskFor(), 'digest-a');
    expect(admission.kind).toBe('held');
    expect(f.processor).not.toHaveBeenCalled();

    const fault = await fixture('r2b-05', { fs: root => {
      const fs = new ProcessingFaultFs({ baseDir: root });
      fs.failStartedSyncs = 1;
      return fs;
    } });
    const rejected = await fault.owner.beginProcessing(taskFor(), 'digest-b');
    expect(rejected.kind).toBe('held');
    expect(fault.processor).not.toHaveBeenCalled();
  });

  it('R2B-06: explicit defer advances count, defer write failure blocks, ordinary throw never replays', async () => {
    const deferFixture = await fixture('r2b-06-defer', { processor: async () => {
      throw new PostProcessorDeferredError('handler deferred', 'handler_deferred');
    } });
    for (let run = 0; run < 3; run += 1) {
      await consumeObservedTaskOutcome(taskFor(), OUTCOME, deferFixture.deps as never, Date.now());
    }
    expect(deferFixture.processor).toHaveBeenCalledTimes(3);
    expect(await readTaskCompletionRecord(deferFixture.fs, TASK_ID)).toMatchObject({
      terminal: 'failed', result: { content: 'handler deferred' },
    });

    const deferWriteFault = await fixture('r2b-06-defer-write', {
      fs: root => {
        const fs = new ProcessingFaultFs({ baseDir: root });
        fs.failDeferWrites = 1;
        return fs;
      },
      processor: async () => { throw new PostProcessorDeferredError('handler deferred', 'handler_deferred'); },
    });
    await consumeObservedTaskOutcome(taskFor(), OUTCOME, deferWriteFault.deps as never, Date.now());
    expect(deferWriteFault.processor).toHaveBeenCalledTimes(1);
    const second = await consumeObservedTaskOutcome(taskFor(), OUTCOME, deferWriteFault.deps as never, Date.now());
    expect(second.kind).toBe('held');
    expect(deferWriteFault.processor).toHaveBeenCalledTimes(1);

    const throwFixture = await fixture('r2b-06-throw', { processor: async () => { throw new Error('processor exploded'); } });
    await consumeObservedTaskOutcome(taskFor(), OUTCOME, throwFixture.deps as never, Date.now());
    expect(throwFixture.processor).toHaveBeenCalledTimes(1);
    const replay = await consumeObservedTaskOutcome(taskFor(), OUTCOME, throwFixture.deps as never, Date.now());
    expect(replay.kind).toBe('held');
    expect(throwFixture.processor).toHaveBeenCalledTimes(1);
  });

  it('R2B-07: input change and failure records keep the original evidence without new processing', async () => {
    const f = await fixture('r2b-07');
    const started = await f.owner.beginProcessing(taskFor(), 'digest-a');
    if (started.kind !== 'run') throw new Error('expected run');
    await f.owner.finishProcessingDefer(TASK_ID, started.token, 'retry allowed');
    const changed = await f.owner.beginProcessing(taskFor(), 'digest-b');
    expect(changed).toMatchObject({ kind: 'held', reason: 'post_process_input_changed' });
    expect(f.processor).not.toHaveBeenCalled();
  });

  it('D01: the processor result is owned before result.txt projection I/O', async () => {
    const f = await fixture('d01', { fs: root => {
      const fs = new ProcessingFaultFs({ baseDir: root });
      fs.failProjectionWrites = 1;
      return fs;
    } });

    const consumption = await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());

    expect(consumption).toMatchObject({ kind: 'committed', unifiedCommitted: true });
    expect(f.processor).toHaveBeenCalledTimes(1);
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({
      result: { content: 'processed' },
      terminal: 'done',
      disposition: 'returned',
    });
    expect(f.owner.observe().recoverable).toContain(`projection:${TASK_ID}`);

    await f.owner.retryPendingCompletions();
    expect(await f.fs.read(`tasks/queues/results/${TASK_ID}/result.txt`)).toBe('processed');
    expect(f.processor).toHaveBeenCalledTimes(1);
  });

  it('D04: a terminal processor failure without a committed receipt stays running and recovers', async () => {
    const f = await fixture('d04', {
      fs: root => {
        const fs = new ProcessingFaultFs({ baseDir: root });
        fs.failEnvelopeWrites = 1;
        return fs;
      },
      processor: async () => { throw new PostProcessorDeferredError('processor missing', 'not_registered'); },
    });

    const consumption = await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());

    expect(consumption).toMatchObject({ kind: 'terminal', outcome: 'failed', unifiedCommitted: false });
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toBeUndefined();
    expect(f.processor).toHaveBeenCalledTimes(1);

    await f.owner.retryPendingCompletions();
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({
      terminal: 'failed',
      disposition: 'execution_failed',
      result: { content: 'processor missing', is_error: true },
    });
    expect(f.processor).toHaveBeenCalledTimes(1);
  });

  it('D05: unified recovery dependencies require processing at compile time', async () => {
    const f = await fixture('d05');
    const legacy: RecoverTasksDeps = { fs: f.fs, auditWriter: f.audit };
    expect(legacy.unifiedCompletion).toBeUndefined();

    // @ts-expect-error unified completion without the fixed processing owner must not compile
    const invalid: RecoverTasksDeps = { fs: f.fs, auditWriter: f.audit, unifiedCompletion: f.deps.unifiedCompletion };
    expect(invalid.unifiedCompletion).toBe(f.deps.unifiedCompletion);
  });

  it('R2B-08: a blocked processor does not serialize cancellation or another task', async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture('r2b-08', { processor: async () => {
      await barrier;
      return { schema_version: 1 as const, content: 'processed-late', isError: false };
    } });
    const first = consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledTimes(1));
    const admission = await f.owner.beginProcessing(taskFor(), 'raw-output-digest');
    expect(admission.kind).toBe('owned');
    release();
    expect((await first).kind).toBe('committed');
    expect(f.processor).toHaveBeenCalledTimes(1);
  });
});
