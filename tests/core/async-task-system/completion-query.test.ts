import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import {
  TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_RESULTS_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import { createTaskCompletionReader } from '../../../src/core/async-task-system/task-query.js';
import { buildDeliveryInboxMessage } from '../../../src/core/async-task-system/delivery-message.js';
import { publishDeliveryPacket } from '../../../src/core/async-task-system/delivery-packet-store.js';
import { writeDeliverySubmission } from '../../../src/core/async-task-system/delivery-attempt-store.js';
import { createTaskCompletionCommitter } from '../../../src/core/async-task-system/completion-commit.js';
import { readSubagentLog } from '../../../src/core/subagent/index.js';

const ID = '550e8401-e29b-41d4-a716-446655440701';
const FULL = makeFullTaskId(ID);

describe('Phase 2296 Step J: completion query', () => {
  let tmpDir: string; let clawDir: string; let nodeFs: NodeFileSystem;
  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-query-');
    clawDir = path.join(tmpDir, 'claw');
    fs.mkdirSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR), { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: clawDir });
  });
  afterEach(async () => { await cleanupTempDir(tmpDir); });

  const task = () => ({
    kind: 'tool' as const, id: FULL, shortId: FULL.slice(0, 8) as never, toolName: 'exec',
    args: {}, parentClawDir: '/tmp', parentClawId: 'p', createdAt: '2026-12-02T00:00:00.000Z',
    isIdempotent: false, maxRetries: 0, retryCount: 0, completionProtocol: 2 as const,
    deliveryMode: 'inbox' as const,
  });

  it('distinguishes not_found, active and terminal-without-delivery', async () => {
    const reader = createTaskCompletionReader(nodeFs);
    expect(await reader.read(ID)).toEqual({ kind: 'not_found' });
    fs.mkdirSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR), { recursive: true });
    fs.writeFileSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`), JSON.stringify(task()));
    expect(await reader.read(ID)).toEqual({ kind: 'active', queue: 'running' });

    await createTaskCompletionCommitter({ fs: nodeFs }).commitTaskCompletion(task(), { content: 'ok', isError: false }, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    expect(await reader.read(ID)).toMatchObject({ kind: 'terminal', queue: 'done', delivery: 'pending' });
  });

  it('reports submitted only after a durable packet member + submission fact', async () => {
    fs.mkdirSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR), { recursive: true });
    fs.writeFileSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`), JSON.stringify(task()));
    await createTaskCompletionCommitter({ fs: nodeFs }).commitTaskCompletion(task(), { content: 'ok', isError: false }, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    const packetId = '00000009-e29b-41d4-a716-000000000009';
    const createdAt = '2026-12-02T01:00:00.000Z';
    await publishDeliveryPacket(nodeFs, {
      version: 1, packetId, createdAt, members: [{ taskId: FULL, resultSha256: 'h' }],
      message: buildDeliveryInboxMessage({ packetId, parentClawId: 'p', priority: 'normal', createdAt, content: '{}' }),
    });
    await writeDeliverySubmission(nodeFs, { version: 1, packetId, packetSha256: 'sha', attemptId: 'a1', submittedAt: createdAt });
    expect(await createTaskCompletionReader(nodeFs).read(ID)).toMatchObject({ kind: 'terminal', delivery: 'submitted', packetId });
  });

  it('returns historical_unknown for old terminal without v2 and unknown for ambiguous dirs', async () => {
    fs.mkdirSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR), { recursive: true });
    fs.writeFileSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`), JSON.stringify(task()));
    expect(await createTaskCompletionReader(nodeFs).read(ID)).toMatchObject({ kind: 'terminal', delivery: 'historical_unknown' });
    fs.mkdirSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR), { recursive: true });
    fs.writeFileSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`), JSON.stringify(task()));
    expect((await createTaskCompletionReader(nodeFs).read(ID)).kind).toBe('unknown');
  });

  it('SubAgent log owner: found includes empty, ENOENT absent, EIO unknown', async () => {
    const location = { runId: ID, resultDir: `${TASKS_QUEUES_RESULTS_DIR}/${ID}` };
    fs.mkdirSync(path.join(clawDir, location.resultDir), { recursive: true });
    fs.writeFileSync(path.join(clawDir, location.resultDir, 'daemon.log'), '');
    expect(await readSubagentLog(nodeFs, location)).toEqual({ kind: 'found', text: '' });
    await expect(readSubagentLog(nodeFs, { ...location, runId: 'other', resultDir: `${TASKS_QUEUES_RESULTS_DIR}/other` })).resolves.toEqual({ kind: 'absent' });
    const faulty = new Proxy(nodeFs, { get(target, prop) {
      if (prop === 'read') return async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    } });
    expect((await readSubagentLog(faulty as NodeFileSystem, location)).kind).toBe('unknown');
  });
});

describe('Phase 2296 Step J: Memory completion gate', () => {
  it('uses ATS terminal + SubAgent log bytes, falls back only on absent, and keeps unknown pending', async () => {
    const { waitForTaskResult } = await import('../../../src/core/memory/random-dream.js');
    const path = await import('node:path');
    const tmpDir = await createTrackedTempDir('phase2296-memgate-');
    const clawDir = path.join(tmpDir, 'claw');
    const nodeFs2 = new NodeFileSystem({ baseDir: clawDir });
    const id = '550e8401-e29b-41d4-a716-446655440702';
    fs.mkdirSync(path.join(clawDir, 'tasks/queues/results', id), { recursive: true });
    fs.writeFileSync(path.join(clawDir, 'tasks/queues/results', id, 'result.txt'), 'PRIVATE result.txt must not be read');
    const available = {
      kind: 'available' as const,
      result: { content: 'envelope result', isError: false },
      log: { kind: 'available' as const, location: { runId: id, resultDir: `tasks/queues/results/${id}` } },
    };
    let calls = 0;
    const reader = async () => {
      calls++;
      if (calls === 1) return { kind: 'unknown' as const, evidence: 'EIO' };
      if (calls === 2) return { kind: 'active' as const, queue: 'running' };
      return { kind: 'terminal' as const, queue: 'done', content: available };
    };
    const outcome = await waitForTaskResult(nodeFs2, id as never, 2000, 1, undefined, false, undefined, {
      reader,
      logReader: async () => ({ kind: 'found', text: '[DREAM_OUTPUT contract_id="c1"]x[/DREAM_OUTPUT]' }),
    });
    expect(outcome).toEqual({ kind: 'completed', content: '[DREAM_OUTPUT contract_id="c1"]x[/DREAM_OUTPUT]' });
    expect(calls).toBe(3);

    let calls2 = 0;
    const absentOutcome = await waitForTaskResult(nodeFs2, id as never, 2000, 1, undefined, false, undefined, {
      reader: async () => { calls2++; return { kind: 'terminal' as const, queue: 'done', content: available }; },
      logReader: async () => ({ kind: 'absent' }),
    });
    expect(absentOutcome).toEqual({ kind: 'completed', content: 'envelope result' });
    expect(calls2).toBe(1);
    await cleanupTempDir(tmpDir);
  });
});
