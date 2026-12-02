/**
 * Phase 2296 Step R2: Assembly binds Memory's completion/log capabilities to
 * the motion system root, not the chestnut instance root.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createMemoryCompletionGate } from '../../src/assembly/motion-addons.js';
import { makeFullTaskId } from '../../src/core/async-task-system/types.js';
import { createTaskCompletionCommitter } from '../../src/core/async-task-system/completion-commit.js';
import { TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RESULTS_DIR } from '../../src/core/async-task-system/dirs.js';

const ID = '550e8401-e29b-41d4-a716-446655440811';

describe('Phase 2296 Step R2: Assembly memory wiring', () => {
  let tmpDir: string;
  let motionRoot: string;
  let chestnutRoot: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-memory-wiring-');
    motionRoot = path.join(tmpDir, 'motion');
    chestnutRoot = path.join(tmpDir, 'chestnut');
    fs.mkdirSync(path.join(motionRoot, 'tasks/queues/pending'), { recursive: true });
    fs.mkdirSync(path.join(chestnutRoot, TASKS_QUEUES_RESULTS_DIR, ID), { recursive: true });
    fs.writeFileSync(path.join(chestnutRoot, TASKS_QUEUES_RESULTS_DIR, ID, 'daemon.log'), 'DECOY');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  it('the assembly gate reads the motion root record/log and never the chestnut decoy', async () => {
    const motionFs = new NodeFileSystem({ baseDir: motionRoot });
    const task = {
      kind: 'tool' as const,
      id: makeFullTaskId(ID),
      shortId: ID.slice(0, 8) as never,
      toolName: 'exec',
      args: {},
      parentClawDir: motionRoot,
      parentClawId: 'parent',
      createdAt: '2026-12-02T00:00:00.000Z',
      isIdempotent: false,
      maxRetries: 0,
      retryCount: 0,
      completionProtocol: 2 as const,
      deliveryMode: 'foreground' as const,
    };
    fs.writeFileSync(path.join(motionRoot, TASKS_QUEUES_PENDING_DIR, `${ID}.json`), JSON.stringify(task));
    await createTaskCompletionCommitter({ fs: motionFs }).commitTaskCompletion(task, {
      content: 'motion result', isError: false,
    }, { terminal: 'done', disposition: 'returned', delivery: 'foreground' });
    fs.writeFileSync(path.join(motionRoot, TASKS_QUEUES_RESULTS_DIR, ID, 'daemon.log'), 'MOTION LOG');

    const gate = createMemoryCompletionGate(motionFs);
    const read = await gate.reader(ID);
    expect(read.kind).toBe('terminal');
    if (read.kind !== 'terminal') throw new Error('unexpected read');
    expect(read.content?.kind).toBe('available');
    if (read.content?.kind !== 'available') throw new Error('unexpected content');
    expect(read.content.result.content).toBe('motion result');
    const log = await gate.logReader({ runId: ID, resultDir: `tasks/queues/results/${ID}` });
    // No SubAgent execution record exists: it is explicit legacy, and only the
    // motion root log is read.
    expect(log).toEqual({ kind: 'found', text: 'MOTION LOG' });
  });
});
