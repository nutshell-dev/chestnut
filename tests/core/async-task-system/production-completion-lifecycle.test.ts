/**
 * Phase 2296 Step R1: real production lifecycle.
 *
 * A real AsyncTaskSystem + real NodeFileSystem schedules a subagent through the
 * public API, dispatches it, runs a real post-processor through the execution
 * port, commits v2 + terminal, prepares a packet and writes the inbox message.
 * A fresh system on the same root must not run the processor again.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { waitFor } from '../../helpers/wait-for.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { makeTaskExecutionStub, makeTaskSystemDeps } from '../../helpers/task-system.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { queryTaskCompletion } from '../../../src/core/async-task-system/task-query.js';
import { TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_RESULTS_DIR } from '../../../src/core/async-task-system/dirs.js';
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
  let nodeFs: NodeFileSystem;
  let processorRuns: number;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-production-lifecycle-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NodeFileSystem({ baseDir: clawDir });
    fs.mkdirSync(clawDir, { recursive: true });
    processorRuns = 0;
  });

  afterEach(async () => {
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

  it('schedules, dispatches, commits v2, prepares a packet and does not re-run after restart', async () => {
    const first = makeSystem();
    await first.initialize();
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 2, source: 'file' });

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

    await first.shutdown(5_000).catch(() => undefined);

    const second = makeSystem();
    await second.initialize();
    await second.startDispatch();
    await waitFor(async () => (await queryTaskCompletion(nodeFs, fullId)).deliveryState === 'submitted');
    expect(processorRuns).toBe(1);
    expect((await queryTaskCompletion(nodeFs, fullId)).queueState).toBe('done');
    await second.shutdown(5_000).catch(() => undefined);
    void vi;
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
    await first.shutdown(5_000).catch(() => undefined);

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
    await second.shutdown(5_000).catch(() => undefined);
  });
});
