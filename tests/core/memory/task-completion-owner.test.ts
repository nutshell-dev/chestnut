/**
 * Phase 2296 Step R2: Memory consumes the ATS owner through the motion root.
 *
 * Different chestnut/motion roots; a decoy with the same id exists in the
 * chestnut root. The real completion reader and SubAgent log reader are bound to
 * the motion root, and both ordinary wait paths must use them.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import { createTaskCompletionCommitter } from '../../../src/core/async-task-system/completion-commit.js';
import { createTaskCompletionReader } from '../../../src/core/async-task-system/task-query.js';
import { readSubagentLog } from '../../../src/core/subagent/index.js';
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
    const reader = createTaskCompletionReader(systemFs);
    const gate = {
      reader: (id: string) => reader.read(id),
      logReader: (location: Parameters<typeof readSubagentLog>[1]) => readSubagentLog(systemFs, location),
    };
    const outcome = await waitForTaskResult(systemFs, ID as never, 2_000, 1, undefined, false, undefined, gate);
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
    const outcome = await waitForTaskResult(systemFs, ID2 as never, 2_000, 1, undefined, false, undefined, gate);
    expect(outcome).toEqual({ kind: 'completed', content: 'verified envelope only' });
  });
});
