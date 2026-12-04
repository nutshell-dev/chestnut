import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { NodeFileSystem, type AtomicWriteResult } from '../../../src/foundation/fs/index.js';
import { createTaskCompletionOwner, type InternalTaskCompletionOwner } from '../../../src/core/async-task-system/completion-owner.js';
import { createDeliveryDriver, type DeliveryDriver } from '../../../src/core/async-task-system/delivery-driver.js';
import { activateQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';
import { consumeObservedTaskOutcome, PostProcessorDeferredError } from '../../../src/core/async-task-system/subagent-executor.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { POST_PROCESS_INPUT_FILE } from '../../../src/core/async-task-system/dirs.js';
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
  failFailureWrites = 0;
  failCountWrites = 0;
  failProjectionWrites = 0;
  failCountSyncs = 0;
  failDeferFileSyncs = 0;
  failFailureFileSyncs = 0;
  failInputWrites = 0;
  failInputFileSyncs = 0;
  failInputParentSyncs = 0;
  failProtocolReads = 0;

  override async read(recordPath: string): Promise<string> {
    if (this.failProtocolReads > 0 && recordPath.endsWith('tasks/queues/protocol.json')) {
      this.failProtocolReads -= 1;
      throw Object.assign(new Error('injected protocol EIO'), { code: 'EIO' });
    }
    return super.read(recordPath);
  }

  override async writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    if (this.failInputWrites > 0 && recordPath.endsWith('/post-process-input.json')) {
      this.failInputWrites -= 1;
      throw new Error('injected input write failure');
    }
    if (this.failCountWrites > 0 && recordPath.endsWith('post-process.defer-count')) {
      this.failCountWrites -= 1;
      throw new Error('injected defer count write failure');
    }
    if (this.failFailureWrites > 0 && recordPath.includes('.failure.json')) {
      this.failFailureWrites -= 1;
      throw new Error('injected failure record write failure');
    }
    if (this.failProjectionWrites > 0 && recordPath.endsWith('/result.txt')) {
      this.failProjectionWrites -= 1;
      throw new Error('injected result.txt projection failure');
    }
    if (this.failEnvelopeWrites > 0 && recordPath.endsWith('/result-envelope.json')) {
      this.failEnvelopeWrites -= 1;
      throw new Error('injected envelope write failure');
    }
    if (this.failDeferWrites > 0 && recordPath.includes('/post-processing/') && recordPath.includes('.defer.json')) {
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
    if (this.failCountSyncs > 0 && recordPath.endsWith('post-process.defer-count')) {
      this.failCountSyncs -= 1;
      throw new Error('injected defer count sync failure');
    }
    if (this.failDeferFileSyncs > 0 && recordPath.endsWith('.defer.json')) {
      this.failDeferFileSyncs -= 1;
      throw new Error('injected defer file sync failure');
    }
    if (this.failFailureFileSyncs > 0 && recordPath.endsWith('.failure.json')) {
      this.failFailureFileSyncs -= 1;
      throw new Error('injected failure file sync failure');
    }
    if (this.failInputFileSyncs > 0 && recordPath.endsWith('/post-process-input.json')) {
      this.failInputFileSyncs -= 1;
      throw new Error('injected input file sync failure');
    }
    if (this.failInputParentSyncs > 0 && recordPath === `tasks/queues/results/${TASK_ID}`) {
      this.failInputParentSyncs -= 1;
      throw new Error('injected input parent sync failure');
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

async function fixture(tag: string, options: { fs?: (root: string) => ProcessingFaultFs; processor?: () => Promise<{ schema_version: 1; content: string; isError: boolean }>; seedInput?: boolean } = {}) {
  const root = await createTrackedTempDir(`post-process-admission-${tag}-`);
  roots.push(root);
  const fs = options.fs?.(root) ?? new ProcessingFaultFs({ baseDir: root });
  await fs.ensureDir('tasks/queues/running');
  await fs.writeAtomic(`tasks/queues/running/${TASK_ID}.json`, JSON.stringify(taskFor()));
  if (options.seedInput !== false) {
    await fs.writeAtomic(`tasks/queues/results/${TASK_ID}/${POST_PROCESS_INPUT_FILE}`, JSON.stringify({
      schema_version: 1, content: 'raw-output', source_is_error: false,
    }));
  }
  await activateQueueProtocol(fs, 3);
  const processor = vi.fn(options.processor ?? (async () => ({ schema_version: 1 as const, content: 'processed', isError: false })));
  const built = await ownerFor(root, fs, processor);
  return { ...built, processor };
}

async function seedProcessingRecord(
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  document: Record<string, unknown>,
): Promise<void> {
  const directory = `tasks/queues/results/${TASK_ID}/post-processing`;
  await f.fs.ensureDir(directory);
  await f.fs.writeAtomic(`${directory}/${name}`, JSON.stringify(document));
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
    const terminalRecord = await readTaskCompletionRecord(deferFixture.fs, TASK_ID);
    expect(terminalRecord).toMatchObject({
      terminal: 'failed', result: { content: 'handler deferred' },
    });
    const fourth = await consumeObservedTaskOutcome(taskFor(), OUTCOME, deferFixture.deps as never, Date.now());
    expect(fourth).toMatchObject({ kind: 'held' });
    expect(deferFixture.processor).toHaveBeenCalledTimes(3);
    expect(await readTaskCompletionRecord(deferFixture.fs, TASK_ID)).toEqual(terminalRecord);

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

  it('S2-02: a non-decimal defer counter is corrupt and never guesses a count', async () => {
    const f = await fixture('s2-02-counter');
    const run = await f.owner.beginProcessing(taskFor(), 'digest');
    if (run.kind !== 'run') throw new Error('expected run');
    await f.fs.writeAtomic(`tasks/queues/results/${TASK_ID}/post-process.defer-count`, '1junk');
    expect(await f.owner.finishProcessingDefer(TASK_ID, run.token, 'retry', taskFor())).toMatchObject({
      kind: 'held', reason: 'defer_counter_corrupt',
    });
    expect(f.processor).not.toHaveBeenCalled();
  });

  it('T2-01: a fresh owner turns a confirmed third defer into the fixed failure completion', async () => {
    const f = await fixture('t2-cold-exhausted', { seedInput: false });
    const directory = `tasks/queues/results/${TASK_ID}/post-processing`;
    const token = 'cold-token';
    await f.fs.writeAtomic(`${directory}/00000001-${token}-started.json`, JSON.stringify({
      schema_version: 1, kind: 'ats_post_processing_started', taskId: TASK_ID,
      token, sequence: 1, sourceDigest: 'digest', processorName: 'p', startedAt: new Date().toISOString(),
    }));
    await f.fs.writeAtomic(`${directory}/${token}.defer.json`, JSON.stringify({
      schema_version: 1, kind: 'ats_post_processing_defer', taskId: TASK_ID,
      token, sequence: 1, count: 3, reason: 'cold exhausted', deferredAt: new Date().toISOString(),
    }));
    await f.fs.writeAtomic(`tasks/queues/results/${TASK_ID}/post-process.defer-count`, '3');

    const fresh = await ownerFor(f.root, f.fs, f.processor);
    await fresh.owner.initialize();

    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({
      terminal: 'failed', disposition: 'execution_failed',
      result: { content: 'cold exhausted', is_error: true },
    });
    expect(f.processor).not.toHaveBeenCalled();
  });

  it('R2-03: defer and failure exits for one token are a held conflict, not a choice', async () => {
    const f = await fixture('r2-03');
    const run = await f.owner.beginProcessing(taskFor(), 'digest');
    if (run.kind !== 'run') throw new Error('expected run');
    const directory = `tasks/queues/results/${TASK_ID}/post-processing`;
    await f.fs.writeAtomic(`${directory}/${run.token}.defer.json`, JSON.stringify({
      schema_version: 1, kind: 'ats_post_processing_defer', taskId: TASK_ID,
      token: run.token, count: 1, reason: 'defer', deferredAt: new Date().toISOString(),
    }));
    await f.fs.writeAtomic(`${directory}/${run.token}.failure.json`, JSON.stringify({
      schema_version: 1, kind: 'ats_post_processing_failure', taskId: TASK_ID,
      token: run.token, error: { message: 'failure' }, failedAt: new Date().toISOString(),
    }));

    const admission = await f.owner.beginProcessing(taskFor(), 'digest');
    expect(admission.kind).toBe('held');
    expect(admission).toMatchObject({ kind: 'held', reason: expect.stringContaining('conflicting') });
    expect(f.processor).not.toHaveBeenCalled();
  });

  it('R2-01: a failure captured before the protocol gate stays unsafe and persists after release', async () => {
    const f = await fixture('r2-01', {
      processor: async () => {
        f.fs.failProtocolReads = 1;
        const error = Object.assign(new Error('processor exploded'), { code: 'E_R2' });
        error.cause = new Error('root cause');
        throw error;
      },
    });

    const held = await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());
    expect(held).toMatchObject({ kind: 'held' });
    expect(f.processor).toHaveBeenCalledTimes(1);
    expect(f.owner.observe().unsafe.some(entry => entry.startsWith(`exit:${TASK_ID}:`))).toBe(true);

    await f.owner.retryPendingCompletions();
    const directory = `tasks/queues/results/${TASK_ID}/post-processing`;
    const entries = await f.fs.list(directory, { includeDirs: false });
    const failureName = entries.find(entry => entry.name.endsWith('.failure.json'))!.name;
    const document = JSON.parse(await f.fs.read(`${directory}/${failureName}`)) as {
      error: { nodes: Array<{ fields?: Record<string, { value?: unknown; id?: number }> }>; root: { id: number } };
    };
    const rootNode = document.error.nodes.find(node => node.id === document.error.root.id);
    expect(rootNode?.fields?.message?.value).toBe('processor exploded');
    expect(rootNode?.fields?.code?.value).toBe('E_R2');
    const causeNode = document.error.nodes.find(node => node.id === rootNode?.fields?.cause?.id);
    expect(causeNode?.fields?.message?.value).toBe('root cause');
    expect(f.owner.observe().unsafe.some(entry => entry.startsWith('unsafe-failure:'))).toBe(true);
  });

  it('R1-01: a cancel-intent read fault after the processor returns cannot strand the result', async () => {
    let failCancelRead = false;
    const f = await fixture('r1-01', { processor: async () => {
      failCancelRead = true;
      return { schema_version: 1 as const, content: 'interrupted-body', isError: false };
    } });
    const read = f.fs.read.bind(f.fs);
    vi.spyOn(f.fs, 'read').mockImplementation(async (file: string) => {
      if (failCancelRead && file.includes('cancel-intent')) {
        throw Object.assign(new Error('injected cancel-intent EIO'), { code: 'EIO' });
      }
      return read(file);
    });

    const consumption = await consumeObservedTaskOutcome(taskFor(), {
      ...OUTCOME, sourceKind: 'interrupted',
    }, f.deps as never, Date.now());

    expect(consumption).toMatchObject({ kind: 'committed', unifiedCommitted: true });
    expect(f.processor).toHaveBeenCalledTimes(1);
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({
      terminal: 'done', disposition: 'returned', result: { content: 'interrupted-body' },
    });
  });

  it('R1-02: input write/file/parent failures publish no started and never run the processor', async () => {
    const faults = ['write', 'file', 'parent'] as const;
    for (const fault of faults) {
      const f = await fixture(`r1-02-${fault}`, { seedInput: false, fs: root => {
        const fs = new ProcessingFaultFs({ baseDir: root });
        if (fault === 'write') fs.failInputWrites = 1;
        if (fault === 'file') fs.failInputFileSyncs = 1;
        if (fault === 'parent') fs.failInputParentSyncs = 1;
        return fs;
      } });

      const first = await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());
      expect(first, fault).toMatchObject({ kind: 'held' });
      expect(f.processor, fault).not.toHaveBeenCalled();
      const directory = `tasks/queues/results/${TASK_ID}/post-processing`;
      expect(await f.fs.exists(directory), fault).toBe(false);

      const second = await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());
      expect(second, fault).toMatchObject({ kind: 'committed' });
      expect(f.processor, fault).toHaveBeenCalledTimes(1);
      expect(await readTaskCompletionRecord(f.fs, TASK_ID), fault).toMatchObject({
        result: { content: 'processed' }, terminal: 'done',
      });
    }
  });

  it('R1-03: a terminal processor failure is owned before an audit throw', async () => {
    const f = await fixture('r1-03', {
      processor: async () => { throw new PostProcessorDeferredError('processor missing', 'not_registered'); },
    });
    vi.spyOn(f.audit, 'write').mockImplementation(() => { throw new Error('injected audit failure'); });

    const consumption = await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now());

    expect(consumption).toMatchObject({ kind: 'terminal', outcome: 'failed', unifiedCommitted: true });
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({
      terminal: 'failed', disposition: 'execution_failed', result: { content: 'processor missing', is_error: true },
    });
    expect(f.processor).toHaveBeenCalledTimes(1);
  });

  it('E01: conflicting, malformed, unknown and orphan processing records hold before processor', async () => {
    const cases: Array<{ name: string; records: Array<[string, Record<string, unknown>]> }> = [
      { name: 'unknown-kind', records: [['00000001-x-started.json', {
        schema_version: 1, kind: 'bogus', taskId: TASK_ID, token: 'x', sequence: 1,
        sourceDigest: 'd', processorName: 'p', startedAt: new Date().toISOString(),
      }]] },
      { name: 'same-sequence', records: [
        ['00000001-a-started.json', {
          schema_version: 1, kind: 'ats_post_processing_started', taskId: TASK_ID, token: 'a', sequence: 1,
          sourceDigest: 'd1', processorName: 'p', startedAt: new Date().toISOString(),
        }],
        ['00000001-b-started.json', {
          schema_version: 1, kind: 'ats_post_processing_started', taskId: TASK_ID, token: 'b', sequence: 1,
          sourceDigest: 'd2', processorName: 'p', startedAt: new Date().toISOString(),
        }],
      ] },
      { name: 'orphan-defer', records: [['x.defer.json', {
        schema_version: 1, kind: 'ats_post_processing_defer', taskId: TASK_ID, token: 'x',
        reason: 'orphan', deferredAt: new Date().toISOString(),
      }]] },
      { name: 'bad-sequence', records: [['00000000-x-started.json', {
        schema_version: 1, kind: 'ats_post_processing_started', taskId: TASK_ID, token: 'x', sequence: 0,
        sourceDigest: 'd', processorName: 'p', startedAt: new Date().toISOString(),
      }]] },
      { name: 'bad-number', records: [['00000001-x-started.json', {
        schema_version: 1, kind: 'ats_post_processing_started', taskId: TASK_ID, token: 'x', sequence: '1',
        sourceDigest: 'd', processorName: 'p', startedAt: new Date().toISOString(),
      }]] },
    ];
    for (const item of cases) {
      const f = await fixture(`e01-${item.name}`);
      for (const [name, document] of item.records) await seedProcessingRecord(f, name, document);
      const admission = await f.owner.beginProcessing(taskFor(), 'digest');
      expect(admission.kind, item.name).toBe('held');
      if (item.name === 'same-sequence') {
        expect(admission).toMatchObject({ kind: 'held', reason: expect.stringContaining('conflicting') });
      }
      if (item.name === 'orphan-defer') {
        expect(admission).toMatchObject({ kind: 'held', reason: expect.stringContaining('orphan') });
      }
      expect(f.processor, item.name).not.toHaveBeenCalled();
    }

    const f = await fixture('e01-processor-change');
    const started = await f.owner.beginProcessing(taskFor(), 'digest');
    if (started.kind !== 'run') throw new Error('expected run');
    expect(await f.owner.finishProcessingDefer(TASK_ID, started.token, 'retry')).toMatchObject({ kind: 'retry' });
    const changed = await f.owner.beginProcessing(taskFor(TASK_ID, 'other'), 'digest');
    expect(changed).toMatchObject({ kind: 'held', reason: 'post_process_processor_changed' });
    expect(f.processor).not.toHaveBeenCalled();
  });

  it('E02: unconfirmed started/defer records keep the new processor count at zero', async () => {
    const f = await fixture('e02-start', { fs: root => {
      const fs = new ProcessingFaultFs({ baseDir: root });
      fs.failStartedSyncs = 1;
      return fs;
    } });
    expect(await f.owner.beginProcessing(taskFor(), 'digest')).toMatchObject({ kind: 'held' });
    expect(f.processor).not.toHaveBeenCalled();
    const retried = await f.owner.beginProcessing(taskFor(), 'digest');
    if (retried.kind !== 'run') throw new Error('expected retry run');
    expect(await f.owner.finishProcessingDefer(TASK_ID, retried.token, 'retry')).toMatchObject({ kind: 'retry' });
    f.fs.failDeferFileSyncs = 1;
    const fresh = await ownerFor(f.root, f.fs, f.processor);
    expect(await fresh.owner.beginProcessing(taskFor(), 'digest')).toMatchObject({ kind: 'held' });
    expect(f.processor).not.toHaveBeenCalled();
  });

  it('E03: defer count/exit confirmation failures retry the same count without double increment', async () => {
    const countWrite = await fixture('e03-count-write', { fs: root => {
      const fs = new ProcessingFaultFs({ baseDir: root });
      fs.failCountWrites = 1;
      return fs;
    } });
    const run = await countWrite.owner.beginProcessing(taskFor(), 'digest');
    if (run.kind !== 'run') throw new Error('expected run');
    expect(await countWrite.owner.finishProcessingDefer(TASK_ID, run.token, 'retry')).toMatchObject({ kind: 'held' });
    expect(countWrite.owner.observe().unsafe.some(entry => entry.startsWith(`exit:${TASK_ID}:`))).toBe(true);
    await countWrite.owner.retryPendingCompletions();
    expect(await countWrite.fs.read(`tasks/queues/results/${TASK_ID}/post-process.defer-count`)).toBe('1');

    const countSync = await fixture('e03-count-sync', { fs: root => {
      const fs = new ProcessingFaultFs({ baseDir: root });
      fs.failCountSyncs = 1;
      return fs;
    } });
    const runSync = await countSync.owner.beginProcessing(taskFor(), 'digest');
    if (runSync.kind !== 'run') throw new Error('expected run');
    expect(await countSync.owner.finishProcessingDefer(TASK_ID, runSync.token, 'retry')).toMatchObject({ kind: 'held' });
    await countSync.owner.retryPendingCompletions();
    expect(await countSync.fs.read(`tasks/queues/results/${TASK_ID}/post-process.defer-count`)).toBe('1');

    const exitSync = await fixture('e03-exit-sync', { fs: root => {
      const fs = new ProcessingFaultFs({ baseDir: root });
      fs.failDeferFileSyncs = 1;
      return fs;
    } });
    const runExit = await exitSync.owner.beginProcessing(taskFor(), 'digest');
    if (runExit.kind !== 'run') throw new Error('expected run');
    expect(await exitSync.owner.finishProcessingDefer(TASK_ID, runExit.token, 'retry')).toMatchObject({ kind: 'held' });
    await exitSync.owner.retryPendingCompletions();
    expect(await exitSync.fs.read(`tasks/queues/results/${TASK_ID}/post-process.defer-count`)).toBe('1');
    const names = await exitSync.fs.list(`tasks/queues/results/${TASK_ID}/post-processing`, { includeDirs: false });
    expect(names.filter(entry => entry.name.endsWith('.defer.json'))).toHaveLength(1);

    const missingExit = await fixture('e03-missing-exit', { fs: root => {
      const fs = new ProcessingFaultFs({ baseDir: root });
      fs.failDeferWrites = 1;
      return fs;
    } });
    const runMissing = await missingExit.owner.beginProcessing(taskFor(), 'digest');
    if (runMissing.kind !== 'run') throw new Error('expected run');
    expect(await missingExit.owner.finishProcessingDefer(TASK_ID, runMissing.token, 'retry')).toMatchObject({ kind: 'held' });
    const freshAfterMissing = await ownerFor(missingExit.root, missingExit.fs, missingExit.processor);
    expect(await freshAfterMissing.owner.beginProcessing(taskFor(), 'digest')).toMatchObject({
      kind: 'held', reason: 'post_process_outcome_unconfirmed',
    });

    const maxed = await fixture('e03-max');
    let token = '';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const admission = await maxed.owner.beginProcessing(taskFor(), 'digest');
      if (admission.kind !== 'run') throw new Error(`expected run ${attempt}`);
      token = admission.token;
      const disposition = await maxed.owner.finishProcessingDefer(TASK_ID, token, 'retry');
      expect(disposition).toMatchObject({ count: attempt, kind: attempt === 3 ? 'exhausted' : 'retry' });
    }
    expect(await maxed.owner.finishProcessingDefer(TASK_ID, token, 'retry')).toMatchObject({ kind: 'exhausted', count: 3 });
    expect(await maxed.owner.beginProcessing(taskFor(), 'digest')).toMatchObject({
      kind: 'held', reason: 'post_process_defer_exhausted',
    });
    expect(maxed.processor).not.toHaveBeenCalled();
  });

  it('E04: failure record write failure keeps the structured error observable and retryable', async () => {
    const f = await fixture('e04', {
      fs: root => {
        const fs = new ProcessingFaultFs({ baseDir: root });
        fs.failFailureWrites = 1;
        return fs;
      },
      processor: async () => {
        const error = Object.assign(new Error('processor exploded'), { code: 'E_PROCESSOR' });
        error.cause = new Error('root cause');
        throw error;
      },
    });
    expect(await consumeObservedTaskOutcome(taskFor(), OUTCOME, f.deps as never, Date.now())).toMatchObject({ kind: 'held' });
    expect(f.processor).toHaveBeenCalledTimes(1);
    expect(f.owner.observe().unsafe.some(entry => entry.startsWith(`exit:${TASK_ID}:`))).toBe(true);
    await f.owner.retryPendingCompletions();
    const failurePath = `tasks/queues/results/${TASK_ID}/post-processing`;
    const entries = await f.fs.list(failurePath, { includeDirs: false });
    const failureName = entries.find(entry => entry.name.endsWith('.failure.json'))!.name;
    const document = JSON.parse(await f.fs.read(`${failurePath}/${failureName}`)) as {
      error: { schema_version: number; root: { kind: string; id: number }; nodes: Array<{ id: number; kind: string; type: string; fields?: Record<string, { value?: unknown; id?: number }> }> };
    };
    expect(document.error.schema_version).toBe(2);
    expect(document.error.root).toMatchObject({ kind: 'ref' });
    const rootNode = document.error.nodes.find(node => node.id === document.error.root.id);
    expect(rootNode).toMatchObject({ kind: 'error', type: 'Error' });
    expect(rootNode?.fields?.name?.value).toBe('Error');
    expect(rootNode?.fields?.message?.value).toBe('processor exploded');
    expect(rootNode?.fields?.code?.value).toBe('E_PROCESSOR');
    const causeNode = document.error.nodes.find(node => node.id === rootNode?.fields?.cause?.id);
    expect(causeNode?.fields?.message?.value).toBe('root cause');
    const fresh = await ownerFor(f.root, f.fs, f.processor);
    expect(await fresh.owner.beginProcessing(taskFor(), 'digest')).toMatchObject({ kind: 'held', reason: 'post_process_failed' });
    expect(f.processor).toHaveBeenCalledTimes(1);
  });

  it('E05: an expired token cannot submit or block the current run', async () => {
    const f = await fixture('e05');
    const first = await f.owner.beginProcessing(taskFor(), 'digest');
    if (first.kind !== 'run') throw new Error('expected first run');
    expect(await f.owner.finishProcessingDefer(TASK_ID, first.token, 'retry')).toMatchObject({ kind: 'retry' });
    const current = await f.owner.beginProcessing(taskFor(), 'digest');
    if (current.kind !== 'run') throw new Error('expected current run');

    const stale = await f.owner.completeProcessing(taskFor(), first.token,
      { content: 'stale result', isError: false }, OPTIONS);
    expect(stale.kind).not.toBe('committed');
    const accepted = await f.owner.completeProcessing(taskFor(), current.token,
      { content: 'current result', isError: false }, OPTIONS);
    expect(accepted.kind).toBe('committed');
    expect(await readTaskCompletionRecord(f.fs, TASK_ID)).toMatchObject({
      result: { content: 'current result' }, terminal: 'done', disposition: 'returned',
    });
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
