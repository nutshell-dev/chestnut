// Fixture execution guard only; explicit barriers and terminal observations control ordering.
const FIXTURE_EXECUTION_BUDGET_MS = 1000;
/**
 * Phase 2296 Step R1: real production lifecycle.
 *
 * A real AsyncTaskSystem + NoFsyncFileSystem schedules a subagent through the
 * public API, dispatches it, runs a real post-processor through the execution
 * port, commits v2 + terminal, prepares a packet and writes the inbox message.
 * A fresh system on the same root must not run the processor again.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { waitFor } from '../../helpers/wait-for.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { makeTaskExecutionStub, makeTaskSystemDeps } from '../../helpers/task-system.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { queryTaskCompletion } from '../../../src/core/async-task-system/task-query.js';
import { TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_RESULTS_DIR } from '../../../src/core/async-task-system/dirs.js';
import { barrier } from '../../helpers/ats-lifecycle-fixture.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { readQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';

function makeAudit(): AuditLog {
  return {
    write: () => { /* no-op */ },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
}

describe('Phase 2296 Step R1: production completion lifecycle', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: FileSystem;
  let processorRuns: number;
  const systems: AsyncTaskSystem[] = [];

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-production-lifecycle-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = createNoFsyncFileSystem(clawDir);
    fs.mkdirSync(clawDir, { recursive: true });
    processorRuns = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const system of systems.splice(0)) await system.requestShutdown().completion;
    await cleanupTempDir(tmpDir);
  });

  const LIFECYCLE_TASK_TIMEOUT_MS = 2_000; // fixture budget: task must complete in-process, not a delivery wait.

function makeSystem(): AsyncTaskSystem {
    const system = new AsyncTaskSystem(clawDir, nodeFs, {
      auditWriter: makeAudit(),
      shortIdIndex: new InMemoryShortIdIndex(),
      ...makeTaskSystemDeps(undefined, nodeFs, clawDir),
      execution: makeTaskExecutionStub(identity => ({
        identity,
        kind: 'completed',
        content: 'source output',
        recovery: 'none',
      })),
    });
    system.addPostProcessor('test-processor', async () => {
      processorRuns += 1;
      return { content: 'processed final result', isError: false, metadata: { k: 'v' } };
    });
    systems.push(system);
    return system;
  }

  async function schedule(system: AsyncTaskSystem): Promise<string> {
    const shortId = await system.schedule('subagent', {
      kind: 'subagent',
      timeoutMs: LIFECYCLE_TASK_TIMEOUT_MS,
      parentClawId: 'parent-claw',
      intent: 'test intent',
      postProcessor: 'test-processor',
      executionInput: { schema_version: 1, input: { kind: 'fixture' } },
    } as never);
    return String(shortId);
  }

  it('rejects schedule, prepared schedule and exec until initialization has actually settled', async () => {
    const system = makeSystem();
    const entered = barrier(); const release = barrier();
    const ensure = nodeFs.ensureDir.bind(nodeFs);
    vi.spyOn(nodeFs, 'ensureDir').mockImplementation(async dir => {
      if (dir === 'tasks/queues/running') { entered.resolve(); await release.promise; }
      return ensure(dir);
    });
    const execute = vi.fn();
    const wrapper = system.createAsyncExecWrapper({ execWithHandle: execute });
    const checkRejected = async () => {
      await expect(schedule(system)).rejects.toThrow('initialization is not complete');
      await expect(system.schedulePrepared('subagent', { id: '550e8401-e29b-41d4-a716-446655440999' as never,
        createdAt: new Date().toISOString(), payload: { kind: 'subagent', intent: 'blocked', parentClawId: 'motion', timeoutMs: FIXTURE_EXECUTION_BUDGET_MS } }))
        .rejects.toThrow('initialization is not complete');
      await expect(system.startDispatch()).rejects.toThrow('initialization is not complete');
      await expect(wrapper.execute({ command: 'must not run' }, makeExecContext({ fs: nodeFs, clawDir })))
        .rejects.toThrow('initialization is not complete');
      expect(execute).not.toHaveBeenCalled();
      expect(processorRuns).toBe(0);
    };
    await checkRejected();
    const initialization = system.initialize();
    await entered.promise;
    try { await checkRejected(); } finally { release.resolve(); }
    await initialization;
    expect(await nodeFs.list('tasks/queues/pending')).toEqual([]);
    expect(await schedule(system)).toBeTruthy();
  });

  it('schedules, dispatches, commits v2, prepares a packet and does not re-run after restart', async () => {
    const first = makeSystem();
    await first.initialize();
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 3, source: 'file' });

    const shortId = await schedule(first);
    await first.startDispatch();

    await waitFor(() => {
      const rows = fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR))
        ? fs.readdirSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR)).filter(name => name.endsWith('.json'))
        : [];
      return rows.length === 1;
    });
    const fullId = fs.readdirSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR))
      .find(name => name.endsWith('.json'))!.replace(/\.json$/, '');
    expect(fullId.startsWith(shortId.slice(0, 8)) || fullId.length === 36).toBe(true);
    expect(processorRuns).toBe(1);

    const record = await readTaskCompletionRecord(nodeFs, fullId);
    expect(record?.schema_version).toBe(2);
    expect(record?.terminal).toBe('done');
    expect(record?.disposition).toBe('returned');
    expect(record?.delivery).toBe('inbox');
    expect(record?.result.content).toBe('processed final result');
    expect(record?.result.metadata).toEqual({ k: 'v' });

    await waitFor(() => {
      const packetsDir = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, 'delivery-packets');
      return fs.existsSync(packetsDir)
        && fs.readdirSync(packetsDir).some(name => fs.existsSync(path.join(packetsDir, name, 'packet.json')));
    });
    await waitFor(() => fs.existsSync(path.join(clawDir, 'inbox/pending'))
      && fs.readdirSync(path.join(clawDir, 'inbox/pending')).length > 0);

    await waitFor(async () => (await queryTaskCompletion(nodeFs, fullId)).deliveryState === 'submitted');
    const view = await queryTaskCompletion(nodeFs, fullId);
    expect(view.queueState).toBe('done');
    expect(view.deliveryState).toBe('submitted');
    expect(view.resultState).toBe('completed');

    await first.requestShutdown().completion;

    const second = makeSystem();
    await second.initialize();
    await second.startDispatch();
    await waitFor(async () => (await queryTaskCompletion(nodeFs, fullId)).deliveryState === 'submitted');
    expect(processorRuns).toBe(1);
    expect((await queryTaskCompletion(nodeFs, fullId)).queueState).toBe('done');
    await second.requestShutdown().completion;
  });

  it('advances a saved v2 completion whose task file is still running without re-running the processor', async () => {
    const first = makeSystem();
    await first.initialize();
    await schedule(first);
    await first.startDispatch();
    await waitFor(() => fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR))
      && fs.readdirSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR)).some(name => name.endsWith('.json')));
    const fullId = fs.readdirSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR))
      .find(name => name.endsWith('.json'))!.replace(/\.json$/, '');
    expect(processorRuns).toBe(1);
    await first.requestShutdown().completion;

    // Simulate the crash window after the v2 envelope is durable but before the
    // lifecycle move: the task file is back in running, the record stays.
    const runningDir = path.join(clawDir, 'tasks/queues/running');
    fs.mkdirSync(runningDir, { recursive: true });
    fs.renameSync(
      path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`),
      path.join(runningDir, `${fullId}.json`),
    );

    const second = makeSystem();
    await second.initialize();
    await waitFor(() => fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`)));
    expect(processorRuns).toBe(1);
    expect((await queryTaskCompletion(nodeFs, fullId)).queueState).toBe('done');
    await second.requestShutdown().completion;
  });

  it('C06/C07: a real processor result survives post-submission envelope failure, cold recovery and projection rebuild without re-running', async () => {
    const first = makeSystem();
    await first.initialize();
    let failEnvelope = true;
    let injected = false;
    const writeAtomic = nodeFs.writeAtomic.bind(nodeFs);
    vi.spyOn(nodeFs, 'writeAtomic').mockImplementation(async (file, bytes) => {
      if (failEnvelope && file.endsWith('/result-envelope.json')) {
        injected = true;
        throw new Error('injected production submission failure');
      }
      return writeAtomic(file, bytes);
    });
    await schedule(first);
    await first.startDispatch();
    await waitFor(() => injected && processorRuns === 1);
    await first.requestShutdown().completion;
    expect(processorRuns).toBe(1);

    const runningDir = path.join(clawDir, 'tasks/queues/running');
    const fullId = fs.readdirSync(runningDir).find(name => name.endsWith('.json'))!.replace(/\.json$/, '');
    expect(await readTaskCompletionRecord(nodeFs, fullId)).toBeUndefined();
    await nodeFs.delete(`${TASKS_QUEUES_RESULTS_DIR}/${fullId}/result.txt`).catch(() => { /* projection may already be absent */ });

    expect(await nodeFs.read(`${TASKS_QUEUES_RESULTS_DIR}/${fullId}/completion-submission.json`)).toContain('processed final result');
    failEnvelope = false;
    const second = makeSystem();
    await second.initialize();
    await waitFor(() => fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`)));
    expect(processorRuns).toBe(1);
    expect((await readTaskCompletionRecord(nodeFs, fullId))?.result).toMatchObject({
      content: 'processed final result', is_error: false, metadata: { k: 'v' },
    });
    expect(await nodeFs.read(`${TASKS_QUEUES_RESULTS_DIR}/${fullId}/result.txt`)).toBe('processed final result');
    await second.requestShutdown().completion;
  });
});
