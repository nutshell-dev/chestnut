/**
 * Phase 2296 Step C: unified completion commit.
 *
 * Real NodeFileSystem throughout. Durability variants are produced by writing
 * the real envelope first and then returning a limited/unknown receipt or by
 * throwing at a named sync/move point over the real filesystem.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  RESULT_ENVELOPE_FILE,
} from '../../../src/core/async-task-system/dirs.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import type { ToolTask } from '../../../src/core/async-task-system/types.js';
import {
  createTaskCompletionCommitter,
  type CompletionCommitReceipt,
} from '../../../src/core/async-task-system/completion-commit.js';
import {
  readTaskCompletionRecord,
  type TaskCompletionRecord,
} from '../../../src/core/async-task-system/processed-result-store.js';
import type { TaskCompletionResult } from '../../../src/core/async-task-system/result-delivery-types.js';

const ID = '550e8401-e29b-41d4-a716-446655440101';
const ID2 = '550e8401-e29b-41d4-a716-446655440102';

function toolTask(id = ID, overrides: Partial<ToolTask> = {}): ToolTask {
  return {
    kind: 'tool',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    toolName: 'exec',
    args: { command: 'true' },
    parentClawDir: '/tmp/claw',
    parentClawId: 'parent-claw',
    createdAt: '2026-12-02T00:00:00.000Z',
    isIdempotent: false,
    maxRetries: 0,
    retryCount: 0,
    completionProtocol: 2,
    deliveryMode: 'inbox',
    ...overrides,
  };
}

interface EnvelopeWriteGate {
  entered: () => void;
  wait: Promise<void>;
}

interface Faults {
  envelopeReceipt?: 'committed_platform_limited' | 'committed_durability_unknown';
  syncThrowsFor?: (p: string) => boolean;
  moveThrows?: 'before' | 'after';
  envelopeWriteGate?: EnvelopeWriteGate;
}

function faultyFs(inner: NodeFileSystem, faults: Faults): FileSystem {
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === 'writeAtomic') {
        return async (p: string, content: string) => {
          if (faults.envelopeWriteGate !== undefined && p.endsWith(`/${RESULT_ENVELOPE_FILE}`)) {
            faults.envelopeWriteGate.entered();
            await faults.envelopeWriteGate.wait;
          }
          const receipt = await target.writeAtomic(p, content);
          if (faults.envelopeReceipt !== undefined && p.endsWith(`/${RESULT_ENVELOPE_FILE}`)) {
            const error = new Error('injected durability limitation') as NodeJS.ErrnoException;
            error.code = 'EIO';
            return { kind: faults.envelopeReceipt, error };
          }
          return receipt;
        };
      }
      if (prop === 'syncSync') {
        return (p: string): void => {
          if (faults.syncThrowsFor?.(p)) {
            const error = new Error(`injected sync failure: ${p}`) as NodeJS.ErrnoException;
            error.code = 'EIO';
            throw error;
          }
          target.syncSync(p);
        };
      }
      if (prop === 'move') {
        return async (from: string, to: string): Promise<void> => {
          if (faults.moveThrows === 'before') {
            const error = new Error('injected move failure') as NodeJS.ErrnoException;
            error.code = 'EIO';
            throw error;
          }
          await target.move(from, to);
          if (faults.moveThrows === 'after') {
            const error = new Error('injected post-rename failure') as NodeJS.ErrnoException;
            error.code = 'EIO';
            throw error;
          }
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const RESULT: TaskCompletionResult = {
  content: 'Command exited with code 7.\nboom',
  isError: true,
  error: 'exec exited non-zero',
  metadata: {
    exitCode: 7,
    classification: 'nonzero_exit',
    stderr: 'boom',
    output: { ownerBounded: true, artifact: 'exec-output.txt' },
    list: [1, 'two', null, { nested: true }],
  },
};

const OPTIONS = { terminal: 'done' as const, disposition: 'returned' as const, delivery: 'inbox' as const };

interface EnvelopeGateControl {
  readonly entered: Promise<void>;
  readonly wait: Promise<void>;
  readonly signalEntered: () => void;
  readonly release: () => void;
}

function envelopeGateControl(): EnvelopeGateControl {
  let signalEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { signalEntered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, wait, signalEntered: () => signalEntered(), release: () => release() };
}

async function tick(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}


function envelopePath(clawDir: string, id = ID): string {
  return path.join(clawDir, 'tasks/queues/results', id, RESULT_ENVELOPE_FILE);
}

function readEnvelope(clawDir: string, id = ID): TaskCompletionRecord {
  return JSON.parse(fs.readFileSync(envelopePath(clawDir, id), 'utf8')) as TaskCompletionRecord;
}

describe('Phase 2296 Step C: unified completion commit', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NodeFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-completion-');
    clawDir = path.join(tmpDir, 'claw');
    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR]) {
      fs.mkdirSync(path.join(clawDir, dir), { recursive: true });
    }
    nodeFs = new NodeFileSystem({ baseDir: clawDir });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function writeActive(task: ToolTask, queue: 'pending' | 'running' = 'running'): void {
    const dir = queue === 'pending' ? TASKS_QUEUES_PENDING_DIR : TASKS_QUEUES_RUNNING_DIR;
    fs.writeFileSync(path.join(clawDir, dir, `${task.id}.json`), JSON.stringify(task, null, 2));
  }

  it('commits a complete v2 record then moves the task to done (is_error stays a result fact)', async () => {
    const committer = createTaskCompletionCommitter({ fs: nodeFs, now: () => '2026-12-02T01:02:03.000Z' });
    writeActive(toolTask());

    const receipt = await committer.commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(receipt.kind).toBe('committed');
    if (receipt.kind !== 'committed') throw new Error('unexpected receipt');
    expect(receipt.observedQueue).toBe('done');
    expect(receipt.record.terminal).toBe('done');
    expect(receipt.record.completedAt).toBe('2026-12-02T01:02:03.000Z');

    const disk = readEnvelope(clawDir);
    expect(disk).toEqual({
      schema_version: 2,
      taskId: ID,
      terminal: 'done',
      disposition: 'returned',
      completedAt: '2026-12-02T01:02:03.000Z',
      delivery: 'inbox',
      result: {
        content: RESULT.content,
        is_error: true,
        error: RESULT.error,
        metadata: RESULT.metadata,
      },
    });
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`))).toBe(false);
  });

  it('freezes completedAt and is idempotent for the same authority', async () => {
    writeActive(toolTask());
    const first = await createTaskCompletionCommitter({ fs: nodeFs, now: () => '2026-12-02T01:00:00.000Z' })
      .commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    if (first.kind !== 'committed') throw new Error('unexpected receipt');
    const bytesBefore = fs.readFileSync(envelopePath(clawDir), 'utf8');

    const second = await createTaskCompletionCommitter({ fs: nodeFs, now: () => '2026-12-02T09:59:59.000Z' })
      .commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(second.kind).toBe('committed');
    if (second.kind !== 'committed') throw new Error('unexpected receipt');
    expect(second.record.completedAt).toBe(first.record.completedAt);
    expect(fs.readFileSync(envelopePath(clawDir), 'utf8')).toBe(bytesBefore);
  });

  it('R3-05 queues an in-flight same-id same-value commit until the first authority write releases', async () => {
    writeActive(toolTask());
    const gate = envelopeGateControl();
    let clock = '2026-12-02T01:00:00.000Z';
    const committer = createTaskCompletionCommitter({
      fs: faultyFs(nodeFs, {
        envelopeWriteGate: { entered: gate.signalEntered, wait: gate.wait },
      }),
      now: () => clock,
    });

    const first = committer.commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    await gate.entered;
    clock = '2026-12-02T09:00:00.000Z';
    let secondState: 'pending' | 'resolved' | 'rejected' = 'pending';
    const second = committer.commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    second.then(() => { secondState = 'resolved'; }, () => { secondState = 'rejected'; });
    await tick();
    expect(secondState).toBe('pending');

    gate.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.kind).toBe('committed');
    expect(b.kind).toBe('committed');
    if (a.kind !== 'committed' || b.kind !== 'committed') throw new Error('unexpected receipt');
    expect(a.record.completedAt).toBe('2026-12-02T01:00:00.000Z');
    expect(b.record.completedAt).toBe(a.record.completedAt);
    expect(fs.readFileSync(envelopePath(clawDir), 'utf8')).toContain('"completedAt":"2026-12-02T01:00:00.000Z"');
    expect(fs.readdirSync(path.join(clawDir, 'tasks/queues/results', ID))).toEqual([RESULT_ENVELOPE_FILE]);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);
  });

  it('R3-06 keeps the first authority and preserves candidate evidence when the queued commit differs', async () => {
    writeActive(toolTask());
    const gate = envelopeGateControl();
    let clock = '2026-12-02T01:00:00.000Z';
    const committer = createTaskCompletionCommitter({
      fs: faultyFs(nodeFs, {
        envelopeWriteGate: { entered: gate.signalEntered, wait: gate.wait },
      }),
      now: () => clock,
    });

    const first = committer.commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    await gate.entered;
    clock = '2026-12-02T09:00:00.000Z';
    const changed: TaskCompletionResult = { ...RESULT, content: 'late different content' };
    let secondState: 'pending' | 'resolved' | 'rejected' = 'pending';
    const second = committer.commitTaskCompletion(toolTask(), changed, OPTIONS);
    second.then(() => { secondState = 'resolved'; }, () => { secondState = 'rejected'; });
    await tick();
    expect(secondState).toBe('pending');

    gate.release();
    const firstReceipt = await first;
    const secondReceipt = await second;
    expect(firstReceipt.kind).toBe('committed');
    expect(secondReceipt.kind).toBe('conflict');
    if (firstReceipt.kind !== 'committed' || secondReceipt.kind !== 'conflict') throw new Error('unexpected receipt');
    expect(secondReceipt.existing?.result.content).toBe(RESULT.content);
    expect(secondReceipt.candidate.result.content).toBe('late different content');
    expect(secondReceipt.candidatePath).toBeDefined();

    const envelopeBytes = fs.readFileSync(envelopePath(clawDir), 'utf8');
    expect(JSON.parse(envelopeBytes).result.content).toBe(RESULT.content);
    expect(JSON.parse(envelopeBytes).completedAt).toBe('2026-12-02T01:00:00.000Z');
    const candidate = JSON.parse(
      fs.readFileSync(path.join(clawDir, String(secondReceipt.candidatePath)), 'utf8'),
    ) as { candidate: { result: { content: string } } };
    expect(candidate.candidate.result.content).toBe('late different content');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);
  });

  it('preserves the old authority, candidate evidence and task directory on conflict', async () => {
    writeActive(toolTask());
    await createTaskCompletionCommitter({ fs: nodeFs }).commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    const bytesBefore = fs.readFileSync(envelopePath(clawDir), 'utf8');
    const changed: TaskCompletionResult = { ...RESULT, content: 'different content' };

    const receipt = await createTaskCompletionCommitter({ fs: nodeFs })
      .commitTaskCompletion(toolTask(), changed, OPTIONS);
    expect(receipt.kind).toBe('conflict');
    if (receipt.kind !== 'conflict') throw new Error('unexpected receipt');
    expect(receipt.existing?.result.content).toBe(RESULT.content);
    expect(receipt.candidate.result.content).toBe('different content');
    expect(receipt.candidatePath).toBeDefined();
    const candidate = JSON.parse(fs.readFileSync(path.join(clawDir, String(receipt.candidatePath)), 'utf8'));
    expect(candidate.candidate.result.content).toBe('different content');
    expect(fs.readFileSync(envelopePath(clawDir), 'utf8')).toBe(bytesBefore);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);
  });

  it('keeps the task running when the envelope write receipt is not durable, then retries to committed', async () => {
    writeActive(toolTask());
    const limited = createTaskCompletionCommitter({
      fs: faultyFs(nodeFs, { envelopeReceipt: 'committed_durability_unknown' }),
      now: () => '2026-12-02T01:00:00.000Z',
    });
    const first = await limited.commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(first.kind).toBe('pending_confirmation');
    if (first.kind !== 'pending_confirmation') throw new Error('unexpected receipt');
    expect(first.stage).toBe('write_envelope');
    expect(first.observedQueue).toBe('running');
    expect(first.observedTerminal).toBeNull();
    expect(fs.existsSync(envelopePath(clawDir))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`))).toBe(true);

    const retry = await createTaskCompletionCommitter({
      fs: nodeFs,
      now: () => '2026-12-02T02:00:00.000Z',
    }).commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(retry.kind).toBe('committed');
    if (retry.kind !== 'committed') throw new Error('unexpected receipt');
    expect(retry.record.completedAt).toBe('2026-12-02T01:00:00.000Z');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);
  });

  it('reports observed done/confirmation-pending when post-rename sync fails, without moving back', async () => {
    writeActive(toolTask());
    const receipt = await createTaskCompletionCommitter({
      fs: faultyFs(nodeFs, { syncThrowsFor: p => p === `${TASKS_QUEUES_DONE_DIR}/${ID}.json` }),
    }).commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(receipt.kind).toBe('pending_confirmation');
    if (receipt.kind !== 'pending_confirmation') throw new Error('unexpected receipt');
    expect(receipt.stage).toBe('sync_target_file');
    expect(receipt.observedTerminal).toBe('done');
    expect(receipt.observedQueue).toBe('done');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`))).toBe(false);

    const retry = await createTaskCompletionCommitter({ fs: nodeFs })
      .commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(retry.kind).toBe('committed');
  });

  it('reports pending confirmation when the move itself fails before the rename', async () => {
    writeActive(toolTask());
    const receipt = await createTaskCompletionCommitter({
      fs: faultyFs(nodeFs, { moveThrows: 'before' }),
    }).commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(receipt.kind).toBe('pending_confirmation');
    if (receipt.kind !== 'pending_confirmation') throw new Error('unexpected receipt');
    expect(receipt.stage).toBe('move_task');
    expect(receipt.observedQueue).toBe('running');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`))).toBe(true);
  });

  it('treats a post-rename move rejection as observed done, not as running', async () => {
    writeActive(toolTask());
    const receipt = await createTaskCompletionCommitter({
      fs: faultyFs(nodeFs, { moveThrows: 'after' }),
    }).commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(receipt.kind).toBe('committed');
    if (receipt.kind !== 'committed') throw new Error('unexpected receipt');
    expect(receipt.observedQueue).toBe('done');
  });

  it('keeps both originals and blocks on ambiguous lifecycle directories', async () => {
    const task = toolTask();
    writeActive(task, 'running');
    fs.writeFileSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`), JSON.stringify(task));

    const receipt = await createTaskCompletionCommitter({ fs: nodeFs })
      .commitTaskCompletion(task, RESULT, OPTIONS);
    expect(receipt.kind).toBe('conflict');
    if (receipt.kind !== 'conflict') throw new Error('unexpected receipt');
    expect(receipt.observedQueue).toBe('unknown');
    expect(fs.existsSync(envelopePath(clawDir))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);
  });

  it('refuses to overwrite a terminal directory with a different terminal', async () => {
    writeActive(toolTask());
    await createTaskCompletionCommitter({ fs: nodeFs }).commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    const receipt = await createTaskCompletionCommitter({ fs: nodeFs }).commitTaskCompletion(
      toolTask(),
      { content: 'later failure', isError: true },
      { terminal: 'failed', disposition: 'execution_failed', delivery: 'inbox' },
    );
    expect(receipt.kind).toBe('conflict');
    if (receipt.kind !== 'conflict') throw new Error('unexpected receipt');
    expect(receipt.observedTerminal).toBe('done');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_FAILED_DIR, `${ID}.json`))).toBe(false);
  });

  it('allows empty content and preserves non-string JSON metadata values', async () => {
    writeActive(toolTask(ID2));
    const result: TaskCompletionResult = {
      content: '',
      isError: false,
      metadata: { n: 1, b: true, z: null, a: [1, { deep: 'x' }] },
    };
    const receipt = await createTaskCompletionCommitter({ fs: nodeFs })
      .commitTaskCompletion(toolTask(ID2), result, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    expect(receipt.kind).toBe('committed');
    const disk = readEnvelope(clawDir, ID2);
    expect(disk.result.content).toBe('');
    expect(disk.result.metadata).toEqual(result.metadata);
  });

  it.each([
    ['undefined array element', { content: 'x', isError: false, metadata: { a: [1, undefined] } }, '$.metadata.a[1]'],
    ['non-finite number', { content: 'x', isError: false, metadata: { n: Number.NaN } }, '$.metadata.n'],
    ['bigint', { content: 'x', isError: false, metadata: { n: BigInt(1) } }, '$.metadata.n'],
    ['function', { content: 'x', isError: false, metadata: { fn: () => 1 } }, '$.metadata.fn'],
    ['array metadata', { content: 'x', isError: false, metadata: [1, 2] }, '$.metadata'],
    ['unknown field', { content: 'x', isError: false, extra: true }, '$.extra'],
    ['missing content', { isError: false }, '$.content'],
    ['non-boolean isError', { content: 'x', isError: 'no' }, '$.isError'],
  ])('returns invalid_result without writing authority: %s', async (_name, result, expectedPath) => {
    writeActive(toolTask());
    const receipt = await createTaskCompletionCommitter({ fs: nodeFs })
      .commitTaskCompletion(toolTask(), result as unknown as TaskCompletionResult, OPTIONS);
    expect(receipt.kind).toBe('invalid_result');
    if (receipt.kind !== 'invalid_result') throw new Error('unexpected receipt');
    expect(receipt.observedQueue).toBe('running');
    expect(receipt.diagnostics.map(d => d.path)).toContain(expectedPath);
    expect(fs.existsSync(envelopePath(clawDir))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`))).toBe(true);
  });

  it('rejects a circular metadata value with a path and preserves no partial authority', async () => {
    writeActive(toolTask());
    const circular: Record<string, unknown> = { name: 'root' };
    circular.self = circular;
    const result = { content: 'x', isError: false, metadata: circular } as unknown as TaskCompletionResult;
    const receipt = await createTaskCompletionCommitter({ fs: nodeFs }).commitTaskCompletion(toolTask(), result, OPTIONS);
    expect(receipt.kind).toBe('invalid_result');
    if (receipt.kind !== 'invalid_result') throw new Error('unexpected receipt');
    expect(receipt.diagnostics.some(d => d.reason === 'circular_reference')).toBe(true);
    expect(fs.existsSync(envelopePath(clawDir))).toBe(false);
  });

  it('returns pending_confirmation with absent observation when the task file is gone', async () => {
    const receipt = await createTaskCompletionCommitter({ fs: nodeFs })
      .commitTaskCompletion(toolTask(), RESULT, OPTIONS);
    expect(receipt.kind).toBe('pending_confirmation');
    if (receipt.kind !== 'pending_confirmation') throw new Error('unexpected receipt');
    expect(receipt.observedQueue).toBe('absent');
    expect(receipt.stage).toBe('locate_task');
    expect(fs.existsSync(envelopePath(clawDir))).toBe(false);
  });

  it('v2 reader is strict about version, identity and unknown fields', async () => {
    writeActive(toolTask());
    await createTaskCompletionCommitter({ fs: nodeFs }).commitTaskCompletion(toolTask(), RESULT, OPTIONS);

    expect((await readTaskCompletionRecord(nodeFs, ID))?.taskId).toBe(ID);

    fs.writeFileSync(envelopePath(clawDir), JSON.stringify({ ...readEnvelope(clawDir), schema_version: 1 }));
    await expect(readTaskCompletionRecord(nodeFs, ID)).rejects.toThrow(/unsupported schema_version/);

    const valid = readEnvelope(clawDir);
    fs.writeFileSync(envelopePath(clawDir), JSON.stringify({ ...valid, schema_version: 2, extra: true }));
    await expect(readTaskCompletionRecord(nodeFs, ID)).rejects.toThrow(/corrupt/);

    const clean = JSON.parse(fs.readFileSync(envelopePath(clawDir), 'utf8')) as Record<string, unknown>;
    delete clean.extra;
    fs.writeFileSync(envelopePath(clawDir), JSON.stringify({ ...clean, taskId: ID2 }));
    await expect(readTaskCompletionRecord(nodeFs, ID)).rejects.toThrow(/identity mismatch/);
  });

  it('different tasks are not blocked by one another while the same task is serialized', async () => {
    writeActive(toolTask(ID));
    writeActive(toolTask(ID2));
    const committer = createTaskCompletionCommitter({ fs: nodeFs });
    const [a, b] = await Promise.all([
      committer.commitTaskCompletion(toolTask(ID), RESULT, OPTIONS),
      committer.commitTaskCompletion(toolTask(ID2), { content: 'second', isError: false }, OPTIONS),
    ]);
    expect(a.kind).toBe('committed');
    expect(b.kind).toBe('committed');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID2}.json`))).toBe(true);
  });
});
