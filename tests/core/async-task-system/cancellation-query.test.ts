/**
 * Phase 2302 Step E: cancellation projection is derived only from ATS-owned
 * intent/target/observation/completion and is strictly read-only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { queryTaskCompletion } from '../../../src/core/async-task-system/task-query.js';
import { persistCancelIntent } from '../../../src/core/async-task-system/cancel-intent.js';
import { persistCancelTarget } from '../../../src/core/async-task-system/cancel-target.js';
import { CANCELLATION_BACKOFF_BASE_MS, CANCELLATION_RECHECK_CAP_MS, persistCancellationObservation } from '../../../src/core/async-task-system/cancellation-recovery.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { activateQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (roots.length > 0) await cleanupTempDir(roots.pop()!);
});

const QUERY_TASK_TIMEOUT_MS = 30_000; // Fixture task budget; assertions do not depend on elapsed wait time.

function idFor(n: number): string {
  return `${n.toString(16).padStart(8, '0')}-e302-41d4-a716-${n.toString(16).padStart(12, '0')}`;
}

async function fixture(tag: string) {
  const root = await createTrackedTempDir(`chestnut-cancel-query-${tag}-`);
  roots.push(root);
  const fs = new NoFsyncFileSystem({ baseDir: root });
  await activateQueueProtocol(fs, 3);
  const id = idFor(tag.length);
  const identity = {
    runId: id,
    resultDir: `tasks/queues/results/${id}`,
    attemptId: `attempt-${tag}`,
  };
  const task = {
    kind: 'subagent',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    intent: 'cancellation projection fixture',
    timeoutMs: QUERY_TASK_TIMEOUT_MS,
    parentClawId: 'motion',
    createdAt: '2026-12-02T00:00:00.000Z',
    completionProtocol: 2 as const,
    deliveryMode: 'inbox' as const,
  };
  await fs.ensureDir('tasks/queues/running');
  await fs.writeAtomic(`tasks/queues/running/${id}.json`, JSON.stringify(task));
  return { root, fs, id, identity };
}

async function targetAndObservation(
  f: Awaited<ReturnType<typeof fixture>>,
  observation: {
    state: 'requested' | 'applied' | 'settled' | 'blocked' | 'unknown' | 'not_found' | 'unconfirmed' | 'conflict';
    nextAtMs?: number;
    reason?: string;
    evidence?: unknown;
  },
) {
  const requestId = randomUUID();
  await persistCancelTarget(f.fs, {
    version: 1, kind: 'ats_cancel_target', taskId: f.id, requestId,
    identity: f.identity, reason: 'caller_requested', boundAt: new Date().toISOString(),
  });
  await persistCancellationObservation(f.fs, {
    schema_version: 1, kind: 'ats_cancellation_observation', taskId: f.id,
    requestId, attemptId: f.identity.attemptId, state: observation.state,
    ...(observation.reason !== undefined ? { reason: observation.reason } : {}),
    ...(observation.evidence !== undefined ? { evidence: observation.evidence } : {}),
    observedAtMs: Date.now(),
    ...(observation.nextAtMs !== undefined ? { nextAtMs: observation.nextAtMs } : {}),
  });
  return requestId;
}

async function snapshot(fs: NoFsyncFileSystem): Promise<string> {
  const entries = await fs.list('tasks', { recursive: true, includeDirs: true });
  return entries.map(entry => `${entry.path}:${entry.size}:${entry.mtime.getTime()}`).join('\n');
}

describe('Phase 2302 Step E cancellation projection', () => {
  it('P19: no intent omits the field; a saved intent is requested', async () => {
    const f = await fixture('none');
    const before = await queryTaskCompletion(f.fs, f.id);
    expect(before.cancellation).toBeUndefined();

    await persistCancelIntent(f.fs, f.id, 'running');
    const after = await queryTaskCompletion(f.fs, f.id);
    expect(after.cancellation).toMatchObject({ state: 'requested', reason: 'caller_requested' });
    expect(after.cancellation?.evidence).toMatchObject({ kind: 'cancel_intent_only', sourceQueue: 'running' });
  });

  it('P19: applied keeps the "not yet confirmed finished" state and exact identity', async () => {
    const f = await fixture('applied');
    await persistCancelIntent(f.fs, f.id, 'running');
    const requestId = await targetAndObservation(f, { state: 'applied', nextAtMs: Date.now() + CANCELLATION_RECHECK_CAP_MS });
    const view = await queryTaskCompletion(f.fs, f.id);
    expect(view.cancellation).toMatchObject({
      state: 'applied', requestId, attemptId: f.identity.attemptId,
    });
    expect(view.cancellation?.state).not.toBe('settled');
    expect(view.cancellation?.nextAttemptAt).toBeDefined();
  });

  it('P19: blocked/unknown stay unconfirmed with the original reason and evidence', async () => {
    const f = await fixture('blocked');
    await persistCancelIntent(f.fs, f.id, 'running');
    await targetAndObservation(f, {
      state: 'unknown', reason: 'stop_request_access_policy_mismatch',
      evidence: { path: 'x', reason: 'policy_mismatch' }, nextAtMs: Date.now() + CANCELLATION_RECHECK_CAP_MS,
    });
    const view = await queryTaskCompletion(f.fs, f.id);
    expect(view.cancellation).toMatchObject({
      state: 'unconfirmed', reason: 'stop_request_access_policy_mismatch',
    });
    expect(view.cancellation?.evidence).toMatchObject({ evidence: { reason: 'policy_mismatch' } });
  });

  it('P19: a corrupt cancellation record is unknown, never "no cancellation"', async () => {
    const f = await fixture('corrupt');
    await f.fs.ensureDir(`tasks/queues/results/${f.id}`);
    await f.fs.writeAtomic(`tasks/queues/results/${f.id}/cancel-intent.json`, '{not-json');
    const view = await queryTaskCompletion(f.fs, f.id);
    expect(view.cancellation).toMatchObject({ state: 'unconfirmed', reason: 'cancel_intent_unreadable' });
    expect(view.cancellation?.evidence).toBeDefined();
  });

  it('R4-03: an owner-settled observation without completion authority is completion_pending', async () => {
    const f = await fixture('completion');
    await persistCancelIntent(f.fs, f.id, 'running');
    await targetAndObservation(f, { state: 'settled' });
    const view = await queryTaskCompletion(f.fs, f.id);
    expect(view.cancellation).toMatchObject({
      state: 'completion_pending',
      evidence: { kind: 'cancellation_observation', owner: 'ended', completion: 'pending' },
    });
  });

  it('R4-03: a terminal queue without a completion record is unconfirmed, never absent', async () => {
    const f = await fixture('terminal-no-record');
    await persistCancelIntent(f.fs, f.id, 'running');
    await f.fs.ensureDir('tasks/queues/failed');
    await f.fs.move(`tasks/queues/running/${f.id}.json`, `tasks/queues/failed/${f.id}.json`);
    const view = await queryTaskCompletion(f.fs, f.id);
    expect(view.cancellation).toMatchObject({ state: 'unconfirmed', reason: 'terminal_without_completion_authority' });
    expect(view.resultState).toBe('historical_unknown');
  });

  it('P19: a real completion authority projects settled without rewriting the result', async () => {
    const f = await fixture('settled');
    await persistCancelIntent(f.fs, f.id, 'running');
    await targetAndObservation(f, { state: 'settled' });
    const record = {
      schema_version: 2 as const,
      taskId: makeFullTaskId(f.id),
      terminal: 'failed' as const,
      disposition: 'cancelled' as const,
      completedAt: '2026-12-02T01:00:00.000Z',
      delivery: 'inbox' as const,
      result: { content: 'original-owner-body', is_error: true },
    };
    await f.fs.writeAtomic(`tasks/queues/results/${f.id}/result-envelope.json`, JSON.stringify(record));
    await f.fs.ensureDir('tasks/queues/failed');
    await f.fs.move(`tasks/queues/running/${f.id}.json`, `tasks/queues/failed/${f.id}.json`);
    const before = await f.fs.read(`tasks/queues/results/${f.id}/result-envelope.json`);
    const view = await queryTaskCompletion(f.fs, f.id);
    expect(view.cancellation).toMatchObject({ state: 'settled' });
    expect(view.cancellation?.evidence).toMatchObject({ kind: 'completion_authority', disposition: 'cancelled' });
    expect(await f.fs.read(`tasks/queues/results/${f.id}/result-envelope.json`)).toBe(before);
    expect(await readTaskCompletionRecord(f.fs, f.id)).toMatchObject({ result: { content: 'original-owner-body' } });
  });

  it('P19: every query path performs zero writes', async () => {
    const f = await fixture('readonly');
    await persistCancelIntent(f.fs, f.id, 'running');
    await targetAndObservation(f, { state: 'requested', nextAtMs: Date.now() + CANCELLATION_BACKOFF_BASE_MS });
    const before = await snapshot(f.fs);
    const write = vi.spyOn(f.fs, 'writeAtomic');
    const sync = vi.spyOn(f.fs, 'syncSync');
    await queryTaskCompletion(f.fs, f.id);
    await queryTaskCompletion(f.fs, f.id);
    expect(await snapshot(f.fs)).toBe(before);
    expect(write).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(await f.fs.exists(path.join('tasks/queues/results', f.id, 'cancel-target.json'))).toBe(true);
  });
});
