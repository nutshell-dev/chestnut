/**
 * Phase 2296 Step R2: Memory consumes the ATS owner through the motion root.
 *
 * Different chestnut/motion roots; a decoy with the same id exists in the
 * chestnut root. The real completion reader and SubAgent log reader are bound to
 * the motion root, and both ordinary wait paths must use them.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import { createTaskCompletionCommitter } from '../../../src/core/async-task-system/completion-commit.js';
import { createTaskCompletionReader } from '../../../src/core/async-task-system/task-query.js';
import { createSubagentExecutionStore, readSubagentLog } from '../../../src/core/subagent/index.js';
import { waitForTaskResult } from '../../../src/core/memory/random-dream.js';
import { TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RESULTS_DIR } from '../../../src/core/async-task-system/dirs.js';

const ID = '550e8401-e29b-41d4-a716-446655440801';
const ID2 = '550e8401-e29b-41d4-a716-446655440802';

describe('Phase 2296 Step R2: Memory completion owner', () => {
  let tmpDir: string;
  let systemRoot: string;
  let chestnutRoot: string;
  let systemFs: NodeFileSystem;
  let chestnutFs: NodeFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-memory-owner-');
    systemRoot = path.join(tmpDir, 'motion');
    chestnutRoot = path.join(tmpDir, 'chestnut');
    systemFs = new NodeFileSystem({ baseDir: systemRoot });
    chestnutFs = new NodeFileSystem({ baseDir: chestnutRoot });
    fs.mkdirSync(path.join(systemRoot, 'tasks/queues/pending'), { recursive: true });
    fs.mkdirSync(path.join(chestnutRoot, 'tasks/queues/results'), { recursive: true });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  async function commitResult(id: string, content: string): Promise<void> {
    const task = {
      kind: 'tool' as const,
      id: makeFullTaskId(id),
      shortId: id.slice(0, 8) as never,
      toolName: 'exec',
      args: {},
      parentClawDir: systemRoot,
      parentClawId: 'parent',
      createdAt: '2026-12-02T00:00:00.000Z',
      isIdempotent: false,
      maxRetries: 0,
      retryCount: 0,
      completionProtocol: 2 as const,
      deliveryMode: 'foreground' as const,
    };
    fs.writeFileSync(
      path.join(systemRoot, TASKS_QUEUES_PENDING_DIR, `${id}.json`),
      JSON.stringify(task),
    );
    const receipt = await createTaskCompletionCommitter({ fs: systemFs })
      .commitTaskCompletion(task, { content, isError: false }, {
        terminal: 'done', disposition: 'returned', delivery: 'foreground',
      });
    expect(receipt.kind).toBe('committed');
  }

  it('R2-01/R2-03: reads the motion-root record and real SubAgent log, never the chestnut-root decoy', async () => {
    await commitResult(ID, 'motion envelope content');
    fs.mkdirSync(path.join(chestnutRoot, TASKS_QUEUES_RESULTS_DIR, ID), { recursive: true });
    fs.writeFileSync(path.join(chestnutRoot, TASKS_QUEUES_RESULTS_DIR, ID, 'result-envelope.json'), JSON.stringify({
      schema_version: 2,
      taskId: ID,
      terminal: 'done',
      disposition: 'returned',
      completedAt: '2026-12-02T00:00:00.000Z',
      delivery: 'foreground',
      result: { content: 'DECOY', is_error: false },
    }));
    fs.writeFileSync(path.join(chestnutRoot, TASKS_QUEUES_RESULTS_DIR, ID, 'daemon.log'), 'DECOY LOG');

    const log = '[DREAM_OUTPUT contract_id="a"]one[/DREAM_OUTPUT]\n[DREAM_OUTPUT contract_id="b"]two[/DREAM_OUTPUT]\n';
    fs.writeFileSync(path.join(systemRoot, TASKS_QUEUES_RESULTS_DIR, ID, 'daemon.log'), log);
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${ID}`;
    const store = createSubagentExecutionStore({ fs: systemFs, resultDir });
    const location = { runId: ID, resultDir };
    const prepared = await store.prepareInput(location, { kind: 'fixture' });
    const claimed = await store.claimAttempt({ location, inputDigest: prepared.document.inputDigest,
      ordinal: 1, parentAttemptId: null, startBasis: 'start' });
    if (claimed.kind !== 'claimed') throw new Error('fixture did not claim execution');
    await systemFs.writeAtomic(`${resultDir}/execution-link.json`, JSON.stringify({ schema_version: 1, ...location, attemptId: claimed.claim.attemptId }));
    const reader = createTaskCompletionReader(systemFs);
    const gate = {
      reader: (id: string) => reader.read(id),
      logReader: (location: Parameters<typeof readSubagentLog>[1]) => readSubagentLog(systemFs, location),
    };
    const outcome = await waitForTaskResult(gate, ID as never, 2_000, 1, undefined, false, undefined);
    expect(outcome).toEqual({ kind: 'completed', content: log });
  });

  it('R2-02/R2-04: no daemon.log falls back to the verified envelope, not result.txt', async () => {
    await commitResult(ID2, 'verified envelope only');
    fs.writeFileSync(path.join(systemRoot, TASKS_QUEUES_RESULTS_DIR, ID2, 'result.txt'), 'PRIVATE result.txt');
    const reader = createTaskCompletionReader(systemFs);
    const gate = {
      reader: (id: string) => reader.read(id),
      logReader: (location: Parameters<typeof readSubagentLog>[1]) => readSubagentLog(systemFs, location),
    };
    const outcome = await waitForTaskResult(gate, ID2 as never, 2_000, 1, undefined, false, undefined);
    expect(outcome).toEqual({ kind: 'completed', content: 'verified envelope only' });
  });
  it('keeps a corrupt execution link unknown instead of guessing a private log path', async () => {
    await commitResult(ID, 'must not be consumed');
    await systemFs.writeAtomic(`${TASKS_QUEUES_RESULTS_DIR}/${ID}/execution-link.json`, '{bad link');
    const reader = createTaskCompletionReader(systemFs);
    const logReader = vi.fn(async () => ({ kind: 'absent' as const }));
    const outcome = await waitForTaskResult({ reader: id => reader.read(id), logReader }, ID as never, 40, 1);
    expect(outcome.kind).toBe('timed_out');
    expect(logReader).not.toHaveBeenCalled();
  });

  it('does not turn a missing explicitly requested execution attempt into absent log', async () => {
    expect(await readSubagentLog(systemFs, { runId: ID, resultDir: `tasks/queues/results/${ID}`, attemptId: 'missing' }))
      .toMatchObject({ kind: 'unknown', evidence: expect.stringContaining('attempt_execution_missing') });
  });

  it('reads historical v1/text only behind a terminal queue fact', async () => {
    const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${ID}`;
    await systemFs.ensureDir(resultDir);
    await systemFs.writeAtomic(`${resultDir}/result.txt`, 'historical text');
    const reader = createTaskCompletionReader(systemFs);
    expect(await reader.read(ID)).toEqual({ kind: 'not_found' });
    await systemFs.ensureDir('tasks/queues/done');
    await systemFs.writeAtomic(`tasks/queues/done/${ID}.json`, JSON.stringify({ id: ID }));
    const gate = { reader: id => reader.read(id), logReader: location => readSubagentLog(systemFs, location) };
    expect(await waitForTaskResult(gate, ID as never, 1_000, 1)).toEqual({ kind: 'completed', content: 'historical text' });
    await systemFs.writeAtomic(`${resultDir}/result-envelope.json`, JSON.stringify({ schema_version: 1, content: 'v1 authority', is_error: false }));
    expect(await waitForTaskResult(gate, ID as never, 1_000, 1)).toEqual({ kind: 'completed', content: 'v1 authority' });
  });

});
