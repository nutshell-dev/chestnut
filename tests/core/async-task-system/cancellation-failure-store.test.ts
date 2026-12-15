import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { createCancellationFailureStore } from '../../../src/core/async-task-system/cancellation-failure-store.js';
import { activateQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';
import { TASKS_QUEUES_CANCELLATION_FAILURES_DIR } from '../../../src/core/async-task-system/dirs.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const roots: string[] = [];
afterEach(async () => { while (roots.length > 0) await cleanupTempDir(roots.pop()!); });

function safeError(message: string, code?: string): Error {
  const error = new Error(message);
  Object.defineProperty(error, 'stack', { value: `fixture:${message}`, configurable: true, writable: true });
  if (code !== undefined) Object.defineProperty(error, 'code', { value: code, configurable: true, writable: true });
  return error;
}

function auditThat(throwing = false): AuditLog {
  return {
    write: () => { if (throwing) throw new Error('audit sink down'); },
    preview: String, message: String, summary: String,
  };
}

describe('Phase 2307 S5 cancellation failure store', () => {
  it('S5-01: different failures keep independent identities and evidence', async () => {
    const root = await createTrackedTempDir('cancellation-failure-store-');
    roots.push(root);
    const fs = new NoFsyncFileSystem({ baseDir: root });
    await activateQueueProtocol(fs, 3);
    const store = createCancellationFailureStore({ fs, auditWriter: auditThat(), now: () => 1000 });
    const first = store.capture('scan', safeError('first', 'E_FIRST'), 'task-1');
    const second = store.capture('scan', safeError('second'), 'task-1');
    expect(first).not.toBe(second);
    await store.flush();
    const entries = await fs.list(TASKS_QUEUES_CANCELLATION_FAILURES_DIR, { includeDirs: true });
    expect(entries.filter(entry => entry.isDirectory)).toHaveLength(2);
    const facts = await Promise.all(entries.filter(entry => entry.isDirectory)
      .map(entry => fs.read(`${entry.path}/fact.json`)));
    expect(facts.some(bytes => bytes.includes('"E_FIRST"'))).toBe(true);
    expect(facts.some(bytes => bytes.includes('second'))).toBe(true);
    expect(store.observe().unsafe).toEqual([]);
  });

  it('S5-02: audit throw is retained as a separate attempt and keeps unsafe', async () => {
    const root = await createTrackedTempDir('cancellation-failure-audit-');
    roots.push(root);
    const fs = new NoFsyncFileSystem({ baseDir: root });
    await activateQueueProtocol(fs, 3);
    const store = createCancellationFailureStore({ fs, auditWriter: auditThat(true), now: () => 2000 });
    const id = store.capture('request', new Error('business failure'), 'task-2');
    await store.flush();
    expect(store.observe().unsafe).toContain(id);
    const attempts = await fs.list(`${TASKS_QUEUES_CANCELLATION_FAILURES_DIR}/${id}/audit-attempts`, { includeDirs: false });
    expect(attempts.filter(file => file.name.endsWith('.prepared.json'))).toHaveLength(1);
    const finalized = attempts.filter(file => file.name.endsWith('.json') && !file.name.endsWith('.prepared.json'));
    expect(finalized).toHaveLength(1);
    const attempt = JSON.parse(await fs.read(finalized[0].path)) as { status?: string; error?: unknown };
    expect(attempt.status).toBe('audit_threw');
    expect(attempt.error).toBeDefined();
  });

  it('S5-04: a fresh store recovers confirmed facts without treating them as pending', async () => {
    const root = await createTrackedTempDir('cancellation-failure-recover-');
    roots.push(root);
    const fs = new NoFsyncFileSystem({ baseDir: root });
    await activateQueueProtocol(fs, 3);
    const first = createCancellationFailureStore({ fs, auditWriter: auditThat(), now: () => 3000 });
    first.capture('scan', safeError('recoverable'), 'task-3');
    await first.flush();
    const restarted = createCancellationFailureStore({ fs, auditWriter: auditThat(), now: () => 4000 });
    await restarted.recover();
    expect(restarted.observe().recoverable.length).toBeGreaterThan(0);
    expect(restarted.observe().unsafe).toEqual([]);
  });
});
