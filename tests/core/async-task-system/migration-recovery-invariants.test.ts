/**
 * Merged: migration recovery invariants.
 * Sources:
 * - phase886.test.ts
 * - phase887.test.ts
 * - phase889.test.ts
 * - phase902.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex, PersistentShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_FAILED_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_RESULTS_DIR } from '../../../src/core/async-task-system/dirs.js';
import { ASYNC_EXEC_MIGRATED_HARD_TIMEOUT_MS } from '../../../src/core/async-task-system/async-exec-wrapper.js';
import * as processExecModule from '../../../src/foundation/process-exec/index.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import { recoverTasks, type RecoverTasksDeps } from '../../../src/core/async-task-system/task-recovery.js';

import { makeTaskSystemDeps } from '../../helpers/task-system.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { SUBAGENT_DEFAULT_TIMEOUT_MS, SUBAGENT_SHORT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';


/** Stable synthetic UUID so legacy test labels satisfy v2 FullTaskId. */
function stableId(label: string): string {
  if (label.length === 36) return label;
  const hex = createHash('sha256').update(label).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const MIGRATED_TASK_EXPIRY_MARGIN_MS = 1000; // 早于当前时间 1s，确保 migrated 任务超过硬超时。
const TEST_RESTART_SHUTDOWN_TIMEOUT_MS = 1000; // 1s 有界 teardown，避免恢复测试悬挂。

/**
 * Phase 886: overflow parent notification + move propagation + corrupt cancel + cap boundary.
 */
const mockSendResult = vi.fn().mockResolvedValue(undefined);
const mockSendFallbackResult = vi.fn().mockResolvedValue(undefined);
const mockSendToolResult = vi.fn().mockResolvedValue(undefined);

const mockWatcherFactory = vi.fn((_path: string, _callback: unknown) => ({
  close: vi.fn().mockResolvedValue(undefined),
  isActive: vi.fn().mockReturnValue(true),
  getPath: vi.fn().mockReturnValue(_path),
}));

function makeRecoverDeps(fs: FileSystem, auditWriter: AuditLog): RecoverTasksDeps {
  return { fs, auditWriter, sendResult: mockSendResult, sendFallbackResult: mockSendFallbackResult, sendToolResult: mockSendToolResult };
}

describe('phase 886', () => {
  function makeAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
    const events: Array<[string, ...(string | number)[]]> = [];
    const audit: AuditLog = {
      write: (type: string, ...cols: (string | number)[]) => events.push([type, ...cols]),
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    };
    return { audit, events };
  }

  let baseDir: string;

  function setupBaseDir(): void {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    baseDir = path.join(tmpdir(), `phase886-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(baseDir, { recursive: true });
    for (const sub of ['pending', 'done', 'failed', 'running', 'results']) {
      fs.mkdirSync(path.join(baseDir, 'tasks', 'queues', sub), { recursive: true });
    }
    fs.mkdirSync(path.join(baseDir, 'sync'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'subagents'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'inbox', 'pending'), { recursive: true });
  }

  function writePendingFile(baseDir: string, rawId: string, extra: Record<string, unknown> = {}): void {
    const id = stableId(rawId);
    const p = path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${id}.json`);
    fs.writeFileSync(p, JSON.stringify({
      id,
      shortId: id.length === 36 ? id.slice(0, 8) : id,
      kind: 'tool',
      toolName: 'test',
      args: {},
      parentClawDir: baseDir,
      parentClawId: 'parent-claw',
      createdAt: new Date().toISOString(),
      isIdempotent: true,
      maxRetries: 0,
      retryCount: 0,
      ...extra,
    }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    try {
      fs.rmSync(baseDir, { recursive: true, force: true });
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
    }
  });

  it('commits rejected completion and delivers the overflow result through the owner packet', async () => {
    setupBaseDir();
    const { audit } = makeAudit();
    const realFs = new NoFsyncFileSystem({ baseDir });
    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      llm: {} as any,
      contractManager: {} as any,
      registry: {} as any,
      pendingQueueMax: 3,
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    const id = stableId('overflow-task');
    writePendingFile(baseDir, id);
    for (let i = 0; i < 3; i++) {
      writePendingFile(baseDir, `task-${i}`);
    }

    await (system as any)._enqueueAndDispatch({
      id,
      kind: 'tool',
      toolName: 'test',
      args: {},
      parentClawDir: baseDir,
      parentClawId: 'parent-claw',
    } as any);

    // R1 contract: the legacy fallback sender is not the delivery path; the
    // final result and failed/rejected disposition are persisted together.
    expect(mockSendFallbackResult).not.toHaveBeenCalled();
    const envelope = JSON.parse(fs.readFileSync(
      path.join(baseDir, TASKS_QUEUES_RESULTS_DIR, id, 'result-envelope.json'), 'utf8',
    ));
    expect(envelope).toMatchObject({ schema_version: 2, terminal: 'failed', disposition: 'rejected' });
    expect(envelope.result.error).toContain('pending queue overflow');
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${id}.json`))).toBe(true);
    const packetsDir = path.join(baseDir, TASKS_QUEUES_RESULTS_DIR, 'delivery-packets');
    await system.initialize();
    await vi.waitFor(() => expect(fs.readdirSync(packetsDir).filter(name => !name.startsWith('candidates'))).toHaveLength(1));

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  it('keeps the pending artifact and retries only the task move through the owner', async () => {
    setupBaseDir();
    const { audit, events } = makeAudit();
    const realFs = new NoFsyncFileSystem({ baseDir });

    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      llm: {} as any,
      contractManager: {} as any,
      registry: {} as any,
      pendingQueueMax: 3,
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    const taskId = '550e8400-e29b-41d4-a716-446655440000';
    let moveAttempts = 0;
    const originalMove = realFs.move.bind(realFs);
    realFs.move = async (from: string, to: string) => {
      if (from.includes(`tasks/queues/pending/${taskId}.json`)) {
        moveAttempts++;
        if (moveAttempts === 1) {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
      }
      return originalMove(from, to);
    };

    writePendingFile(baseDir, taskId);
    for (let i = 0; i < 3; i++) {
      writePendingFile(baseDir, `550e8400-e29b-41d4-a716-${String(i).padStart(12, '0')}`);
    }

    await (system as any)._enqueueAndDispatch({
      id: taskId,
      kind: 'tool',
      toolName: 'test',
      args: {},
      parentClawDir: baseDir,
      parentClawId: 'parent-claw',
      isIdempotent: true,
      maxRetries: 0,
      retryCount: 0,
    } as any);

    // The completion authority is durable, but the move failed: the task stays
    // pending and the owner retains the completion-retry obligation. No legacy
    // notification/move loop is involved.
    const pendingFile = path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${taskId}.json`);
    expect(fs.existsSync(pendingFile)).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_RESULTS_DIR, taskId, 'result-envelope.json'))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`))).toBe(false);
    expect(mockSendFallbackResult).not.toHaveBeenCalled();

    // Next owner retry only advances the directory; it never executes again.
    await (system as any).completionOwner.retryPendingCompletions();
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(pendingFile)).toBe(false);

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  it('does not report race-lost when task was backed up as corrupt', async () => {
    setupBaseDir();
    const { audit, events } = makeAudit();
    const realFs = new NoFsyncFileSystem({ baseDir });
    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      llm: {} as any,
      contractManager: {} as any,
      registry: {} as any,
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    // Use a UUID-length task id so _resolveFullTaskId accepts it without a ShortIdIndex entry.
    const taskId = '550e8400-e29b-41d4-a716-446655440000';
    // Seed a corrupt backup in pending; original file is gone after backupCorruptTask atomic move.
    const backupPath = path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${taskId}.json.corrupt-12345`);
    fs.writeFileSync(backupPath, JSON.stringify({ id: taskId, kind: 'bogus' }));

    await system.cancel(taskId);

    const raceLostEvents = events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.TASK_CANCEL_RACE_LOST_TO_DISPATCH,
    );
    expect(raceLostEvents.length).toBe(0);

    const cancelledEvents = events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.CANCELLED && e.some(c => typeof c === 'string' && c === `fullTaskId=${taskId}`),
    );
    expect(cancelledEvents.length).toBe(1);
    expect(cancelledEvents[0]).toEqual(
      expect.arrayContaining([expect.stringContaining('from=pending_corrupt')]),
    );

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  it('accepts the MAX-th task and rejects the MAX+1-th (off-by-one fix)', async () => {
    setupBaseDir();
    const { audit } = makeAudit();
    const realFs = new NoFsyncFileSystem({ baseDir });
    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      llm: {} as any,
      contractManager: {} as any,
      registry: {} as any,
      pendingQueueMax: 3,
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    // Fill to MAX-1.
    for (let i = 0; i < 2; i++) {
      writePendingFile(baseDir, `task-${i}`);
    }

    // MAX-th task is accepted.
    writePendingFile(baseDir, stableId('max-task'));
    await (system as any)._enqueueAndDispatch({
      id: stableId('max-task'),
      kind: 'tool',
      toolName: 'test',
      args: {},
      parentClawDir: baseDir,
      parentClawId: 'parent-claw',
    } as any);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${stableId('max-task')}.json`))).toBe(false);

    // MAX+1-th task is rejected.
    writePendingFile(baseDir, stableId('over-max-task'));
    await (system as any)._enqueueAndDispatch({
      id: stableId('over-max-task'),
      kind: 'tool',
      toolName: 'test',
      args: {},
      parentClawDir: baseDir,
      parentClawId: 'parent-claw',
    } as any);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${stableId('over-max-task')}.json`))).toBe(true);

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });
});

/**
 * Phase 887: terminalState filtering + overflow notification reliability + corrupt cancel regression.
 */
describe('phase 887', () => {
  function makeAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
    const events: Array<[string, ...(string | number)[]]> = [];
    const audit: AuditLog = {
      write: (type: string, ...cols: (string | number)[]) => events.push([type, ...cols]),
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    };
    return { audit, events };
  }

  let baseDir: string;

  function setupBaseDir(): void {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    baseDir = path.join(tmpdir(), `phase887-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(baseDir, { recursive: true });
    for (const sub of ['pending', 'done', 'failed', 'running', 'results']) {
      fs.mkdirSync(path.join(baseDir, 'tasks', 'queues', sub), { recursive: true });
    }
    fs.mkdirSync(path.join(baseDir, 'sync'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'subagents'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'inbox', 'pending'), { recursive: true });
  }

  function writeToolPendingFile(baseDir: string, rawId: string, extra: Record<string, unknown> = {}): void {
    const id = stableId(rawId);
    const p = path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${id}.json`);
    fs.writeFileSync(p, JSON.stringify({
      id,
      shortId: id.length === 36 ? id.slice(0, 8) : id,
      kind: 'tool',
      toolName: 'test',
      args: {},
      parentClawDir: baseDir,
      parentClawId: 'parent-claw',
      createdAt: new Date().toISOString(),
      isIdempotent: true,
      maxRetries: 0,
      retryCount: 0,
      ...extra,
    }));
  }

  function writeSubagentPendingFile(baseDir: string, id: string, extra: Record<string, unknown> = {}): void {
    const p = path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${id}.json`);
    fs.writeFileSync(p, JSON.stringify({
      id,
      kind: 'subagent',
      mode: 'standard',
      shortId: id.slice(0, 8),
      parentClawId: 'parent-claw',
      parentClawDir: baseDir,
      createdAt: new Date().toISOString(),
      timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
      intent: 'test',
      ...extra,
    }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    try {
      fs.rmSync(baseDir, { recursive: true, force: true });
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
    }
  });

  it('does not dispatch task with terminalState=failed (notified marker exists)', async () => {
    setupBaseDir();
    const { audit, events } = makeAudit();
    const realFs = new NoFsyncFileSystem({ baseDir });
    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      llm: {} as any,
      contractManager: {} as any,
      registry: {} as any,
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    const taskId = '550e8400-e29b-41d4-a716-446655440000';
    writeSubagentPendingFile(baseDir, taskId, { terminalState: 'failed' });
    // notified marker exists
    const resultDir = path.join(baseDir, TASKS_QUEUES_RESULTS_DIR, taskId);
    fs.mkdirSync(resultDir, { recursive: true });
    fs.writeFileSync(path.join(resultDir, 'result.txt.notified'), '');

    const pendingTasks = await (system as any)._getPendingTasks();
    expect(pendingTasks.some((t: { id: string }) => t.id === taskId)).toBe(false);

    // Task should be moved to failed
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${taskId}.json`))).toBe(false);

    // No fallback notification retry because marker exists
    expect(mockSendFallbackResult).not.toHaveBeenCalled();

    const moveFailedEvents = events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.MOVE_FAILED && e.some(c => typeof c === 'string' && c.includes('context=retry_overflow_move')),
    );
    expect(moveFailedEvents.length).toBe(0);

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  it('imports an overflow failure into unified completion without a legacy notification gate', async () => {
    setupBaseDir();
    const { audit, events } = makeAudit();
    const realFs = new NoFsyncFileSystem({ baseDir });
    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      llm: {} as any,
      contractManager: {} as any,
      registry: {} as any,
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    const taskId = '550e8400-e29b-41d4-a716-446655440001';
    writeSubagentPendingFile(baseDir, taskId, { terminalState: 'failed' });

    const pendingTasks = await (system as any)._getPendingTasks();
    expect(pendingTasks.some((t: { id: string }) => t.id === taskId)).toBe(false);

    // Completion is durable independently of the removed legacy notification gate.
    expect(mockSendFallbackResult).not.toHaveBeenCalled();
    const record = JSON.parse(await realFs.read(`tasks/queues/results/${taskId}/result-envelope.json`));
    expect(record).toMatchObject({ schema_version: 2, terminal: 'failed', disposition: 'rejected' });
    expect(record.result.content).toContain('pending queue overflow');

    // Task moved to failed
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${taskId}.json`))).toBe(false);

    const moveFailedEvents = events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.MOVE_FAILED && e.some(c => typeof c === 'string' && c.includes('context=retry_overflow_move')),
    );
    expect(moveFailedEvents.length).toBe(0);

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  it('commits terminal failure even when the legacy fallback sender is down', async () => {
    setupBaseDir();
    const { audit } = makeAudit();
    const realFs = new NoFsyncFileSystem({ baseDir });
    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      llm: {} as any,
      contractManager: {} as any,
      registry: {} as any,
      pendingQueueMax: 3,
      sendResult: mockSendResult,
      sendFallbackResult: async () => { throw new Error('notify-down'); },
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    const taskId = '550e8400-e29b-41d4-a716-446655440003';
    writeToolPendingFile(baseDir, taskId);
    for (let i = 0; i < 3; i++) {
      writeToolPendingFile(baseDir, `550e8400-e29b-41d4-a716-${String(i).padStart(12, '0')}`);
    }

    await (system as any)._enqueueAndDispatch({
      id: taskId,
      kind: 'tool',
      toolName: 'test',
      args: {},
      parentClawDir: baseDir,
      parentClawId: 'parent-claw',
      isIdempotent: true,
      maxRetries: 0,
      retryCount: 0,
    } as any);

    // The legacy sender is not the terminal gate: the v2 record and failed move
    // are committed, and delivery is a separate retry obligation.
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${taskId}.json`))).toBe(false);
    const envelope = JSON.parse(fs.readFileSync(
      path.join(baseDir, TASKS_QUEUES_RESULTS_DIR, taskId, 'result-envelope.json'), 'utf8',
    ));
    expect(envelope).toMatchObject({ terminal: 'failed', disposition: 'rejected' });

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  it('does not report race-lost when cancel quarantines a corrupt file (backup created during cancel)', async () => {
    setupBaseDir();
    const { audit, events } = makeAudit();
    const realFs = new NoFsyncFileSystem({ baseDir });
    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      llm: {} as any,
      contractManager: {} as any,
      registry: {} as any,
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    const taskId = '550e8400-e29b-41d4-a716-446655440002';
    const pendingFile = path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${taskId}.json`);
    fs.writeFileSync(pendingFile, 'not valid json');

    await system.cancel(taskId);

    const raceLostEvents = events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.TASK_CANCEL_RACE_LOST_TO_DISPATCH,
    );
    expect(raceLostEvents.length).toBe(0);

    const cancelledEvents = events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.CANCELLED && e.some(c => typeof c === 'string' && c === `fullTaskId=${taskId}`),
    );
    expect(cancelledEvents.length).toBe(1);
    expect(cancelledEvents[0]).toEqual(
      expect.arrayContaining([expect.stringContaining('from=pending_corrupt')]),
    );

    // Corrupt backup should exist; original pending file should not be moved to failed
    const pendingDir = path.join(baseDir, TASKS_QUEUES_PENDING_DIR);
    const backups = fs.readdirSync(pendingDir).filter(n => n.startsWith(`${taskId}.json.corrupt-`));
    expect(backups.length).toBe(1);
    expect(fs.existsSync(pendingFile)).toBe(false);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`))).toBe(false);

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });
});

/**
 * Phase 889:
 * 1. migrated tool recovery: exists/read I/O errors must not be treated as business state
 * 2. migrated tool recovery: SENT_MARKER makes re-delivery idempotent
 * 3. _recoverWithResult: non-ENOENT retry counter read failure stops recovery
 * 4. _recoverWithResult: retry counter write failure stops recovery
 */
describe('phase889.test.ts', () => {
  const VALID_TASK_ID = '550e8400-e29b-41d4-a716-446655440000';
  const VALID_TASK_SHORT_ID = '550e8400';

  function makeMockAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
    const events: Array<[string, ...(string | number)[]]> = [];
    const audit: AuditLog = {
      write: (type: string, ...cols: (string | number)[]) => {
        events.push([type, ...cols]);
      },
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    };
    return { audit, events };
  }

  function makeMigratedToolTask() {
    return {
      kind: 'tool' as const,
      id: VALID_TASK_ID,
      shortId: VALID_TASK_SHORT_ID,
      toolName: 'read',
      args: {},
      parentClawDir: '/tmp',
      parentClawId: 'parent',
      createdAt: new Date().toISOString(),
      isIdempotent: true,
      maxRetries: 2,
      retryCount: 0,
      mode: 'migrated' as const,
      migratedPid: 12345,
      migratedStartTime: String(Date.now()),
    };
  }

  function makeSubAgentTask() {
    return {
      kind: 'subagent' as const,
      mode: 'standard' as const,
      id: VALID_TASK_ID,
      shortId: VALID_TASK_SHORT_ID,
      intent: 'test',
      timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
      maxSteps: 1,
      parentClawId: 'parent',
      createdAt: new Date().toISOString(),
    };
  }

  function makeMockFs(
    runningFiles: Array<{ name: string; path: string; content: string }>,
    overrides?: {
      exists?: (path: string, fileMap: Map<string, string>) => Promise<boolean> | boolean;
      read?: (path: string, fileMap: Map<string, string>) => Promise<string>;
      writeAtomic?: (path: string, content: string, fileMap: Map<string, string>) => Promise<void>;
    },
  ): FileSystem {
    const fileMap = new Map<string, string>();
    for (const f of runningFiles) fileMap.set(f.path, f.content);

    return {
      list: vi.fn().mockImplementation((dir: string) => {
        if (dir === 'tasks/queues/running') {
          return Promise.resolve(runningFiles.map((f) => ({ name: f.name, path: f.path })));
        }
        if (dir === 'tasks/queues/pending') return Promise.resolve([]);
        if (dir === 'tasks/queues/failed') return Promise.resolve([]);
        return Promise.resolve([]);
      }),
      read: vi.fn().mockImplementation((path: string) => {
        if (overrides?.read) return overrides.read(path, fileMap);
        const content = fileMap.get(path);
        if (content === undefined) {
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          return Promise.reject(err);
        }
        return Promise.resolve(content);
      }),
      move: vi.fn().mockImplementation((from: string, to: string) => {
        const content = fileMap.get(from);
        fileMap.delete(from);
        if (content !== undefined) fileMap.set(to, content);
        return Promise.resolve(undefined);
      }),
      delete: vi.fn().mockImplementation((path: string) => {
        fileMap.delete(path);
        return Promise.resolve(undefined);
      }),
      writeAtomic: vi.fn().mockImplementation((path: string, content: string) => {
        if (overrides?.writeAtomic) return overrides.writeAtomic(path, content, fileMap);
        fileMap.set(path, content);
        return Promise.resolve({ kind: 'durable' });
      }),
      ensureDir: vi.fn().mockResolvedValue(undefined),
      syncSync: vi.fn(),
      exists: vi.fn().mockImplementation((path: string) => {
        if (overrides?.exists) return overrides.exists(path, fileMap);
        return Promise.resolve(fileMap.has(path));
      }),
    } as unknown as FileSystem;
  }

  describe('phase 889: migrated tool recovery I/O error handling', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('keeps task in running when result exists() throws I/O error', async () => {
      const task = makeMigratedToolTask();
      const taskFile = 'tasks/queues/running/task-1.json';
      const resultPath = `tasks/queues/results/${VALID_TASK_ID}/result.txt`;
      const mockFs = makeMockFs(
        [{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }],
        {
          exists: vi.fn().mockImplementation((path: string, fileMap: Map<string, string>) => {
            if (path === resultPath) {
              const err = new Error('EIO') as NodeJS.ErrnoException;
              err.code = 'EIO';
              return Promise.reject(err);
            }
            return Promise.resolve(fileMap.has(path));
          }),
        },
      );
      const { audit, events } = makeMockAudit();

      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockFs.move).not.toHaveBeenCalled();
      expect(mockSendToolResult).not.toHaveBeenCalled();
      expect(await mockFs.exists(taskFile)).toBe(true);

      const failedEvents = events.filter(
        (e) => e[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED && e.some(
          (col) => typeof col === 'string' && col.includes('context=migrated_result_exists_io_error'),
        ),
      );
      expect(failedEvents.length).toBe(1);
    });

    it('keeps task in running when result read() throws I/O error', async () => {
      const task = makeMigratedToolTask();
      const taskFile = 'tasks/queues/running/task-1.json';
      const resultPath = `tasks/queues/results/${VALID_TASK_ID}/result.txt`;
      const mockFs = makeMockFs(
        [{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }],
        {
          read: vi.fn().mockImplementation((path: string, fileMap: Map<string, string>) => {
            if (path === resultPath) {
              const err = new Error('EIO') as NodeJS.ErrnoException;
              err.code = 'EIO';
              return Promise.reject(err);
            }
            const content = fileMap.get(path);
            if (content === undefined) {
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              return Promise.reject(err);
            }
            return Promise.resolve(content);
          }),
        },
      );
      // Pre-populate result file so exists() returns true.
      await mockFs.writeAtomic(resultPath, 'output');
      const { audit, events } = makeMockAudit();

      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendToolResult).not.toHaveBeenCalled();
      expect(await mockFs.exists(taskFile)).toBe(true);

      const failedEvents = events.filter(
        (e) => e[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED && e.some(
          (col) => typeof col === 'string' && col.includes('context=migrated_result_read_io_error'),
        ),
      );
      expect(failedEvents.length).toBe(1);
    });

    it('skips re-delivery when sent marker exists and moves to done', async () => {
      const task = makeMigratedToolTask();
      const taskFile = 'tasks/queues/running/task-1.json';
      const resultPath = `tasks/queues/results/${VALID_TASK_ID}/result.txt`;
      const sentMarkerPath = `tasks/queues/results/${VALID_TASK_ID}/result.txt.sent`;

      const mockFs = makeMockFs([{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }]);
      await mockFs.writeAtomic(resultPath, 'output');
      await mockFs.writeAtomic(sentMarkerPath, '1');

      const { audit, events } = makeMockAudit();
      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendToolResult).not.toHaveBeenCalled();
      expect(await mockFs.exists('tasks/queues/done/550e8400-e29b-41d4-a716-446655440000.json')).toBe(true);

      const recoveredEvents = events.filter((e) => e[0] === TASK_AUDIT_EVENTS.RECOVERED);
      expect(recoveredEvents.length).toBe(1);
      expect(recoveredEvents[0]).toContain('reason=migrated_sent_marker_found');
    });
  });

  describe('phase 889: retry counter I/O errors stop recovery', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('stops recovery when retry counter read fails with non-ENOENT error', async () => {
      const task = makeSubAgentTask();
      const taskFile = 'tasks/queues/running/task-1.json';
      // Phase 1396 Step L: retry counter guards committed-envelope resend.
      const envelopePath = `tasks/queues/results/${VALID_TASK_ID}/result-envelope.json`;
      const retryPath = `tasks/queues/results/${VALID_TASK_ID}/result.txt.retry-count`;

      const mockFs = makeMockFs(
        [{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }],
        {
          read: vi.fn().mockImplementation((path: string, fileMap: Map<string, string>) => {
            if (path === retryPath) {
              const err = new Error('EACCES') as NodeJS.ErrnoException;
              err.code = 'EACCES';
              return Promise.reject(err);
            }
            const content = fileMap.get(path);
            if (content === undefined) {
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              return Promise.reject(err);
            }
            return Promise.resolve(content);
          }),
        },
      );
      await mockFs.writeAtomic(envelopePath, JSON.stringify({ schema_version: 1, content: 'result content', is_error: false }));

      const { audit, events } = makeMockAudit();
      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendResult).not.toHaveBeenCalled();
      expect(await mockFs.exists(taskFile)).toBe(true);

      const failedEvents = events.filter(
        (e) => e[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED && e.some(
          (col) => typeof col === 'string' && col.includes('context=retry_counter_read_failed'),
        ),
      );
      expect(failedEvents.length).toBe(1);
    });

    it('stops recovery when retry counter write fails', async () => {
      const task = makeSubAgentTask();
      const taskFile = 'tasks/queues/running/task-1.json';
      // Phase 1396 Step L: retry counter guards committed-envelope resend.
      const envelopePath = `tasks/queues/results/${VALID_TASK_ID}/result-envelope.json`;
      const retryPath = `tasks/queues/results/${VALID_TASK_ID}/result.txt.retry-count`;

      mockSendResult.mockRejectedValueOnce(new Error('delivery failed'));
      mockSendFallbackResult.mockRejectedValueOnce(new Error('fallback fail'));

      const mockFs = makeMockFs(
        [{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }],
        {
          writeAtomic: vi.fn().mockImplementation((path: string, content: string, fileMap: Map<string, string>) => {
            if (path === retryPath) {
              const err = new Error('disk full') as NodeJS.ErrnoException;
              err.code = 'ENOSPC';
              return Promise.reject(err);
            }
            fileMap.set(path, content);
            return Promise.resolve(undefined);
          }),
        },
      );
      await mockFs.writeAtomic(envelopePath, JSON.stringify({ schema_version: 1, content: 'result content', is_error: false }));

      const { audit, events } = makeMockAudit();
      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendResult).toHaveBeenCalledTimes(1);
      expect(await mockFs.exists(taskFile)).toBe(true);
      expect(await mockFs.exists(retryPath)).toBe(false);

      const failedEvents = events.filter(
        (e) => e[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED && e.some(
          (col) => typeof col === 'string' && col.includes('context=retry_counter_persist_failed'),
        ),
      );
      expect(failedEvents.length).toBe(1);
    });
  });
});

/**
 * Phase 902: overflow terminalState propagation + marker I/O + load/rebuild fullId conflict.
 */
describe('phase 902', () => {
  function makeAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
    const events: Array<[string, ...(string | number)[]]> = [];
    const audit: AuditLog = {
      write: (type: string, ...cols: (string | number)[]) => events.push([type, ...cols]),
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    };
    return { audit, events };
  }

  let baseDir: string;

  function setupBaseDir(): void {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    baseDir = path.join(tmpdir(), `phase902-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(baseDir, { recursive: true });
    for (const sub of ['pending', 'done', 'failed', 'running', 'results']) {
      fs.mkdirSync(path.join(baseDir, 'tasks', 'queues', sub), { recursive: true });
    }
    fs.mkdirSync(path.join(baseDir, 'sync'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'subagents'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'inbox', 'pending'), { recursive: true });
  }

  function writeToolPendingFile(baseDir: string, id: string, extra: Record<string, unknown> = {}): void {
    const p = path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${id}.json`);
    fs.writeFileSync(p, JSON.stringify({
      id,
      shortId: id.length === 36 ? id.slice(0, 8) : id,
      kind: 'tool',
      toolName: 'test',
      args: {},
      parentClawDir: baseDir,
      parentClawId: 'parent-claw',
      createdAt: new Date().toISOString(),
      isIdempotent: true,
      maxRetries: 0,
      retryCount: 0,
      ...extra,
    }));
  }

  function writeSubagentPendingFile(baseDir: string, id: string, extra: Record<string, unknown> = {}): void {
    const p = path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${id}.json`);
    fs.writeFileSync(p, JSON.stringify({
      id,
      kind: 'subagent',
      mode: 'standard',
      shortId: id.slice(0, 8),
      parentClawId: 'parent-claw',
      parentClawDir: baseDir,
      createdAt: new Date().toISOString(),
      timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
      intent: 'test',
      ...extra,
    }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    try {
      if (baseDir) fs.rmSync(baseDir, { recursive: true, force: true });
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
    }
  });

  it('retains overflow result when authority write fails and retries it without another dispatch', async () => {
    setupBaseDir();
    const { audit, events } = makeAudit();

    const taskId = '550e8400-e29b-41d4-a716-446655440000';
    writeSubagentPendingFile(baseDir, taskId);
    for (let i = 0; i < 3; i++) {
      writeToolPendingFile(baseDir, `${String(i + 1).padStart(8, '0')}-e29b-41d4-a716-446655440000`);
    }

    const { NoFsyncFileSystem } = await import('../../utils/no-fsync-fs.js');
    const realFs = new NoFsyncFileSystem({ baseDir });

    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      pendingQueueMax: 3,
      ...makeTaskSystemDeps(),
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });

    await system.initialize();
    const write = realFs.writeAtomic.bind(realFs);
    const failure = new Error('completion-disk-full');
    const writeSpy = vi.spyOn(realFs, 'writeAtomic').mockImplementation(async (file, bytes) => {
      if (file.endsWith('result-envelope.json')) throw failure;
      return write(file, bytes);
    });

    await expect(
      (system as any)._enqueueAndDispatch({
        id: taskId,
        shortId: taskId.slice(0, 8),
        kind: 'subagent',
        mode: 'standard',
        parentClawId: 'parent-claw',
        parentClawDir: baseDir,
        createdAt: new Date().toISOString(),
        timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
        intent: 'test',
      } as any),
    ).resolves.toBeUndefined();

    // Task must remain in pending — cannot move to failed without terminalState.
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`))).toBe(false);

    // Notification must not be attempted once terminalState fails.
    expect(mockSendFallbackResult).not.toHaveBeenCalled();

    expect(events.some(e => e.some(c => String(c).includes('completion-disk-full')))).toBe(true);
    writeSpy.mockRestore();
    await system.requestShutdown().completion;
    const record = JSON.parse(await realFs.read(`tasks/queues/results/${taskId}/result-envelope.json`));
    expect(record).toMatchObject({ terminal: 'failed', disposition: 'rejected' });

    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  it('does not consult the removed overflow notification marker to commit terminal state', async () => {
    setupBaseDir();
    const { audit, events } = makeAudit();

    const taskId = '550e8400-e29b-41d4-a716-446655440001';
    writeSubagentPendingFile(baseDir, taskId, { terminalState: 'failed' });

    const { NoFsyncFileSystem } = await import('../../utils/no-fsync-fs.js');
    const realFs = new NoFsyncFileSystem({ baseDir });
    const originalExists = realFs.exists.bind(realFs);
    const fsExists = vi.spyOn(realFs, 'exists').mockImplementation(async (p: string) => {
      if (p.includes(`${taskId}/result.txt.notified`)) {
        const err = Object.assign(new Error('EACCES'), { code: 'EACCES' });
        throw err;
      }
      return originalExists(p);
    });

    const system = new AsyncTaskSystem(baseDir, realFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
      sendResult: mockSendResult,
      sendFallbackResult: mockSendFallbackResult,
      sendToolResult: mockSendToolResult,
      createWatcher: mockWatcherFactory,
    });
    await system.initialize();

    const pendingTasks = await (system as any)._getPendingTasks();
    expect(pendingTasks.some((t: { id: string }) => t.id === taskId)).toBe(false);

    // Must NOT retry notification when marker state is unknown.
    expect(mockSendFallbackResult).not.toHaveBeenCalled();

    // Legacy marker does not gate completion; its bytes are left untouched.
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_PENDING_DIR, `${taskId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`))).toBe(true);

    const markerReadFailedEvents = events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.MOVE_FAILED && e.some(c => typeof c === 'string' && c.includes('context=overflow_marker_read_failed')),
    );
    expect(markerReadFailedEvents.length).toBe(0);
    expect(fsExists.mock.calls.some(([file]) => file.endsWith('result.txt.notified'))).toBe(false);

    fsExists.mockRestore();
    await system.shutdown(1).catch(() => { /* silent: shutdown */ });
  });

  it('sets needsRebuild and emits audit when load detects fullId conflict', async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    const tmpDir = fs.mkdtempSync(path.join(tmpdir(), 'phase902-short-id-index-'));
    try {
    fs.mkdirSync(path.join(tmpDir, 'tasks', 'queues'), { recursive: true });

    const fullId = '550e8400-e29b-41d4-a716-446655440000';
    fs.writeFileSync(
      path.join(tmpDir, 'tasks', 'queues', 'short-id-map.json'),
      JSON.stringify({
        abcdef12: fullId,
        fedcba98: fullId,
      }),
    );

    const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const auditWriter = { write: (event: string, payload: Record<string, unknown>) => events.push({ event, payload }) };

    const { NoFsyncFileSystem } = await import('../../utils/no-fsync-fs.js');
    const fsImpl = new NoFsyncFileSystem({ baseDir: tmpDir });
    const index = new PersistentShortIdIndex(fsImpl);
    index.load(auditWriter);

    expect(index.needsRebuild).toBe(true);
    const failedEvent = events.find(e => e.event === TASK_AUDIT_EVENTS.SHORT_ID_INDEX_LOAD_FAILED);
    expect(failedEvent).toBeDefined();
    expect(String(failedEvent?.payload.error)).toContain('already mapped');
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (e: any) {
        if (e?.code !== 'ENOENT') throw e;
      }
    }
  });
});

/**
 * Phase 1119: migrated exec truncation marker + subagent recovery terminalState routing.
 */
describe('phase 1119', () => {
  const VALID_TASK_ID = '550e8400-e29b-41d4-a716-446655440000';
  const VALID_TASK_SHORT_ID = '550e8400';

  function makeMockAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
    const events: Array<[string, ...(string | number)[]]> = [];
    const audit: AuditLog = {
      write: (type: string, ...cols: (string | number)[]) => {
        events.push([type, ...cols]);
      },
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    };
    return { audit, events };
  }

  function makeMigratedToolTask(extra: Record<string, unknown> = {}) {
    return {
      kind: 'tool' as const,
      id: VALID_TASK_ID,
      shortId: VALID_TASK_SHORT_ID,
      toolName: 'read',
      args: {},
      parentClawDir: '/tmp',
      parentClawId: 'parent',
      createdAt: new Date(Date.now() - ASYNC_EXEC_MIGRATED_HARD_TIMEOUT_MS - MIGRATED_TASK_EXPIRY_MARGIN_MS).toISOString(),
      isIdempotent: true,
      maxRetries: 2,
      retryCount: 0,
      mode: 'migrated' as const,
      migratedPid: 99999,
      migratedStartTime: String(Date.now()),
      ...extra,
    };
  }

  function makeSubAgentTask(extra: Record<string, unknown> = {}) {
    return {
      kind: 'subagent' as const,
      mode: 'standard' as const,
      id: VALID_TASK_ID,
      shortId: VALID_TASK_SHORT_ID,
      intent: 'test',
      timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
      maxSteps: 1,
      parentClawId: 'parent',
      createdAt: new Date().toISOString(),
      ...extra,
    };
  }

  function makeMockFs(
    runningFiles: Array<{ name: string; path: string; content: string }>,
    overrides?: {
      exists?: (path: string, fileMap: Map<string, string>) => Promise<boolean> | boolean;
      read?: (path: string, fileMap: Map<string, string>) => Promise<string>;
      writeAtomic?: (path: string, content: string, fileMap: Map<string, string>) => Promise<void>;
    },
  ): FileSystem {
    const fileMap = new Map<string, string>();
    for (const f of runningFiles) fileMap.set(f.path, f.content);

    return {
      list: vi.fn().mockImplementation((dir: string) => {
        if (dir === 'tasks/queues/running') {
          return Promise.resolve(runningFiles.map((f) => ({ name: f.name, path: f.path })));
        }
        if (dir === 'tasks/queues/pending') return Promise.resolve([]);
        if (dir === 'tasks/queues/failed') return Promise.resolve([]);
        return Promise.resolve([]);
      }),
      read: vi.fn().mockImplementation((path: string) => {
        if (overrides?.read) return overrides.read(path, fileMap);
        const content = fileMap.get(path);
        if (content === undefined) {
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          return Promise.reject(err);
        }
        return Promise.resolve(content);
      }),
      move: vi.fn().mockImplementation((from: string, to: string) => {
        const content = fileMap.get(from);
        fileMap.delete(from);
        if (content !== undefined) fileMap.set(to, content);
        return Promise.resolve(undefined);
      }),
      delete: vi.fn().mockImplementation((path: string) => {
        fileMap.delete(path);
        return Promise.resolve(undefined);
      }),
      writeAtomic: vi.fn().mockImplementation((path: string, content: string) => {
        if (overrides?.writeAtomic) return overrides.writeAtomic(path, content, fileMap);
        fileMap.set(path, content);
        return Promise.resolve({ kind: 'durable' });
      }),
      ensureDir: vi.fn().mockResolvedValue(undefined),
      syncSync: vi.fn(),
      exists: vi.fn().mockImplementation((path: string) => {
        if (overrides?.exists) return overrides.exists(path, fileMap);
        return Promise.resolve(fileMap.has(path));
      }),
    } as unknown as FileSystem;
  }

  function makeRecoverDeps(fs: FileSystem, auditWriter: AuditLog): RecoverTasksDeps {
    return { fs, auditWriter, sendResult: mockSendResult, sendFallbackResult: mockSendFallbackResult, sendToolResult: mockSendToolResult };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSendResult.mockResolvedValue(undefined);
    mockSendFallbackResult.mockResolvedValue(undefined);
    mockSendToolResult.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('migrated exec recovery truncation marker', () => {
    it('delivers content as-is for a legacy {completedAt} exit.json marker', async () => {
      const task = makeMigratedToolTask();
      const taskFile = 'tasks/queues/running/task-1.json';
      const resultPath = `tasks/queues/results/${VALID_TASK_ID}/result.txt`;
      const exitMarkerPath = `tasks/queues/results/${VALID_TASK_ID}/exit.json`;

      const mockFs = makeMockFs([{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }]);
      await mockFs.writeAtomic(resultPath, 'complete output');
      await mockFs.writeAtomic(exitMarkerPath, JSON.stringify({ completedAt: new Date().toISOString() }));


      const { audit, events } = makeMockAudit();
      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendToolResult).toHaveBeenCalledTimes(1);
      expect(mockSendToolResult.mock.calls[0][3]).toBe('complete output');
      expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.MIGRATED_TRUNCATED_RESULT_DELIVERED)).toBe(false);
      expect(await mockFs.exists(`tasks/queues/done/${VALID_TASK_ID}.json`)).toBe(true);
    });

    it('delivers content with truncation note + audit when exit.json marker is missing', async () => {
      const task = makeMigratedToolTask();
      const taskFile = 'tasks/queues/running/task-1.json';
      const resultPath = `tasks/queues/results/${VALID_TASK_ID}/result.txt`;

      const mockFs = makeMockFs([{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }]);
      await mockFs.writeAtomic(resultPath, 'partial output');

      const { audit, events } = makeMockAudit();
      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendToolResult).toHaveBeenCalledTimes(1);
      const delivered = mockSendToolResult.mock.calls[0][3] as string;
      expect(delivered).toContain('partial output');
      expect(delivered).toContain('may be truncated');

      expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.MIGRATED_TRUNCATED_RESULT_DELIVERED)).toBe(true);
      expect(await mockFs.exists(`tasks/queues/done/${VALID_TASK_ID}.json`)).toBe(true);
    });

  });

  describe('subagent recovery terminalState routing', () => {
    it('moves terminalState=failed task to failed/ without re-execution', async () => {
      const task = makeSubAgentTask({ terminalState: 'failed' });
      const taskFile = 'tasks/queues/running/task-1.json';

      const mockFs = makeMockFs([{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }]);
      const { audit, events } = makeMockAudit();
      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendResult).not.toHaveBeenCalled();
      expect(mockSendFallbackResult).not.toHaveBeenCalled();
      expect(await mockFs.exists(`tasks/queues/failed/${VALID_TASK_ID}.json`)).toBe(true);
      expect(await mockFs.exists(`tasks/queues/pending/${VALID_TASK_ID}.json`)).toBe(false);
      expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.RECOVERED && e.some(c => typeof c === 'string' && c.includes('reason=terminal_state_failed')))).toBe(true);
    });

    it('moves terminalState=done task to done/ without re-execution', async () => {
      const task = makeSubAgentTask({ terminalState: 'done' });
      const taskFile = 'tasks/queues/running/task-1.json';

      const mockFs = makeMockFs([{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }]);
      const { audit, events } = makeMockAudit();
      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendResult).not.toHaveBeenCalled();
      expect(mockSendFallbackResult).not.toHaveBeenCalled();
      expect(await mockFs.exists(`tasks/queues/done/${VALID_TASK_ID}.json`)).toBe(true);
      expect(await mockFs.exists(`tasks/queues/pending/${VALID_TASK_ID}.json`)).toBe(false);
      expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.RECOVERED && e.some(c => typeof c === 'string' && c.includes('reason=terminal_state_done')))).toBe(true);
    });

    it('keeps task without terminalState in pending/ (existing behavior)', async () => {
      const task = makeSubAgentTask();
      const taskFile = 'tasks/queues/running/task-1.json';

      const mockFs = makeMockFs([{ name: 'task-1.json', path: taskFile, content: JSON.stringify(task) }]);
      const { audit, events } = makeMockAudit();
      await recoverTasks(makeRecoverDeps(mockFs, audit));

      expect(mockSendResult).not.toHaveBeenCalled();
      expect(await mockFs.exists(`tasks/queues/pending/${VALID_TASK_ID}.json`)).toBe(true);
      expect(await mockFs.exists(`tasks/queues/failed/${VALID_TASK_ID}.json`)).toBe(false);
      expect(events.some(e => e[0] === TASK_AUDIT_EVENTS.RECOVERED && e.some(c => typeof c === 'string' && c.includes('to=pending')))).toBe(true);
    });
  });
});



/** Phase 2146 B5: real-disk restart recovery without any previous handle/instance. */
describe('phase 2146 B5: migrated exec disk restart recovery', () => {
  let baseDir: string;
  let system: AsyncTaskSystem | undefined;

  function makeAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
    const events: Array<[string, ...(string | number)[]]> = [];
    const audit: AuditLog = {
      write: (type: string, ...cols: (string | number)[]) => { events.push([type, ...cols]); },
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    };
    return { audit, events };
  }

  beforeEach(() => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    baseDir = path.join(tmpdir(), `phase2146-b5-recovery-${randomUUID()}`);
    fs.mkdirSync(baseDir, { recursive: true });
  });

  afterEach(async () => {
    await system?.shutdown(TEST_RESTART_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    vi.restoreAllMocks();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  async function seedCrashArtifacts(exitContent: string | ((taskId: string) => string), resultContent = 'durable output\n') {
    const taskId = randomUUID();
    const firstFs = new NoFsyncFileSystem({ baseDir });
    const task = {
      kind: 'tool',
      id: taskId,
      shortId: taskId.slice(0, 8),
      toolName: 'exec',
      args: { command: 'controlled' },
      parentClawDir: baseDir,
      parentClawId: 'parent',
      createdAt: new Date().toISOString(),
      isIdempotent: false,
      maxRetries: 0,
      retryCount: 0,
      mode: 'migrated',
      migratedExecution: {
        version: 1,
        leaderPid: 4_000_000,
        processGroupId: 4_000_000,
        leaderStartTime: 'no-live-handle-is-used-by-this-test',
      },
      migratedDeadlineMs: Date.now() + 60_000, // time-fixture: configuration/payload round-trip input, not an independent wait budget
    };
    await firstFs.ensureDir(TASKS_QUEUES_RUNNING_DIR);
    await firstFs.ensureDir(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}`);
    await firstFs.writeAtomic(`${TASKS_QUEUES_RUNNING_DIR}/${taskId}.json`, JSON.stringify(task));
    await firstFs.writeAtomic(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/result.txt`, resultContent);
    await firstFs.writeAtomic(
      `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/exit.json`,
      typeof exitContent === 'function' ? exitContent(taskId) : exitContent,
    );
    return { taskId, task };
  }

  async function recoverWithFreshInstance(audit: AuditLog, sendToolResult: ReturnType<typeof vi.fn>, recoveryFs = new NoFsyncFileSystem({ baseDir })) {
    system = new AsyncTaskSystem(baseDir, recoveryFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      sendToolResult,
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
    return recoveryFs;
  }

  it.each([
    { classification: 'success', exitCode: 0, isError: false },
    { classification: 'nonzero_exit', exitCode: 19, isError: true },
    { classification: 'timeout', exitCode: null, isError: true },
  ] as const)('recovers a committed $classification record written before the delivery crash', async fixture => {
    const evidence = { version: 1, atMs: 4321, facts: [{ source: 'persisted-test-evidence' }] };
    const { taskId } = await seedCrashArtifacts(taskId => JSON.stringify({
      version: 1,
      taskId,
      completedAt: new Date().toISOString(),
      classification: fixture.classification,
      exitCode: fixture.exitCode,
      ...(fixture.classification === 'timeout' ? {
        signal: 'SIGTERM',
        termination: {
          status: 'gone',
          trigger: 'timeout',
          termSent: true,
          killSent: true,
          identity: { leaderPid: 4_000_000, processGroupId: 4_000_000 },
          completedAt: new Date().toISOString(),
        },
        evidence,
      } : {}),
    }));
    const sendToolResult = vi.fn().mockResolvedValue(undefined);
    const { audit } = makeAudit();
    await recoverWithFreshInstance(audit, sendToolResult);

    expect(sendToolResult).not.toHaveBeenCalled();
    const completion = JSON.parse(fs.readFileSync(path.join(baseDir, TASKS_QUEUES_RESULTS_DIR, taskId, 'result-envelope.json'), 'utf8'));
    expect(completion.result.content).toContain('durable output');
    expect(completion.result.is_error).toBe(fixture.isError);
    expect(completion.terminal).toBe('done'); // command nonzero/timeout remains a returned tool result
    expect(JSON.stringify(completion.result.metadata)).toContain(fixture.classification);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_DONE_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_RUNNING_DIR, `${taskId}.json`))).toBe(false);
  });

  it.each([
    {
      name: 'malformed JSON',
      exitContent: '{"version":1,',
      context: 'migrated_exit_record_malformed',
    },
    {
      name: 'future version',
      exitContent: JSON.stringify({ version: 2, completedAt: new Date().toISOString() }),
      context: 'migrated_exit_record_future_version',
    },
    {
      name: 'taskId mismatch',
      exitContent: JSON.stringify({
        version: 1,
        taskId: randomUUID(),
        completedAt: new Date().toISOString(),
        classification: 'success',
        exitCode: 0,
      }),
      context: 'migrated_exit_record_malformed',
    },
  ])('keeps running and audits $name instead of applying legacy truncation', async fixture => {
    const { taskId } = await seedCrashArtifacts(fixture.exitContent);
    const sendToolResult = vi.fn().mockResolvedValue(undefined);
    const { audit, events } = makeAudit();
    await recoverWithFreshInstance(audit, sendToolResult);

    expect(sendToolResult).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_RUNNING_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_DONE_DIR, `${taskId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_RESULTS_DIR, taskId, 'result.txt.sent'))).toBe(false);
    expect(events.some(event => event[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED
      && event.includes(`context=${fixture.context}`))).toBe(true);
    expect(events.some(event => event[0] === TASK_AUDIT_EVENTS.MIGRATED_TRUNCATED_RESULT_DELIVERED)).toBe(false);
  });

  it('keeps running and audits exit.json EIO rather than treating it as ENOENT', async () => {
    const { taskId } = await seedCrashArtifacts(JSON.stringify({ completedAt: new Date().toISOString() }));
    const recoveryFs = new NoFsyncFileSystem({ baseDir });
    const realRead = recoveryFs.read.bind(recoveryFs);
    vi.spyOn(recoveryFs, 'read').mockImplementation(async file => {
      if (file === `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/exit.json`) {
        throw Object.assign(new Error('injected exit EIO'), { code: 'EIO' });
      }
      return realRead(file);
    });
    const sendToolResult = vi.fn().mockResolvedValue(undefined);
    const { audit, events } = makeAudit();
    await recoverWithFreshInstance(audit, sendToolResult, recoveryFs);

    expect(sendToolResult).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_RUNNING_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_RESULTS_DIR, taskId, 'result.txt.sent'))).toBe(false);
    expect(events.some(event => event[0] === TASK_AUDIT_EVENTS.RECOVERY_FAILED
      && event.includes('context=migrated_exit_record_read_io_error'))).toBe(true);
    expect(events.some(event => event[0] === TASK_AUDIT_EVENTS.MIGRATED_TRUNCATED_RESULT_DELIVERED)).toBe(false);
  });

  it('sent marker alone cannot fabricate execution completion when exit evidence is malformed', async () => {
    const { taskId } = await seedCrashArtifacts('not-json');
    const firstFs = new NoFsyncFileSystem({ baseDir });
    await firstFs.writeAtomic(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/result.txt.sent`, '1');
    const sendToolResult = vi.fn().mockResolvedValue(undefined);
    const { audit } = makeAudit();
    await recoverWithFreshInstance(audit, sendToolResult);

    expect(sendToolResult).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_DONE_DIR, `${taskId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(baseDir, TASKS_QUEUES_RUNNING_DIR, `${taskId}.json`))).toBe(true);
  });
});

/**
 * Phase 2292 Step D: migrated tool marker read/write durability.
 * M05/M06 use the real recoverMigratedToolTask decision path.
 */
describe('Phase 2292 Step D: migrated tool sent marker durability', () => {
  const TASK_ID = '550e8400-e29b-41d4-a716-446655440077';
  const SHORT_ID = '550e8400';
  const RUNNING_PATH = `${TASKS_QUEUES_RUNNING_DIR}/${TASK_ID}.json`;
  const DONE_PATH = `${TASKS_QUEUES_DONE_DIR}/${TASK_ID}.json`;
  const RESULT_DIR = `${TASKS_QUEUES_RESULTS_DIR}/${TASK_ID}`;
  const RESULT_PATH = `${RESULT_DIR}/result.txt`;
  const EXIT_PATH = `${RESULT_DIR}/exit.json`;
  const MARKER_PATH = `${RESULT_DIR}/result.txt.sent`;

  interface MapFs extends FileSystem {
    files: Map<string, string>;
    writes: Array<[string, string]>;
    syncCalls: string[];
    setReceipt(path: string, receipt: import('../../../src/foundation/fs/types.js').AtomicWriteResult | undefined): void;
    setWriteThrow(path: string, error: unknown): void;
    setSyncThrow(path: string, error: unknown): void;
  }

  function makeMapFs(runningTask: Record<string, unknown>): MapFs {
    const files = new Map<string, string>();
    files.set(RUNNING_PATH, JSON.stringify(runningTask));
    const receipts = new Map<string, import('../../../src/foundation/fs/types.js').AtomicWriteResult | undefined>();
    const writeThrows = new Map<string, unknown>();
    const syncThrows = new Map<string, unknown>();
    const writes: Array<[string, string]> = [];
    const syncCalls: string[] = [];
    const missing = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    return {
      files,
      writes,
      syncCalls,
      list: vi.fn(async (dir: string) => dir === TASKS_QUEUES_RUNNING_DIR
        ? [{ name: `${TASK_ID}.json`, path: RUNNING_PATH }]
        : []),
      read: vi.fn(async (p: string) => {
        const content = files.get(p);
        if (content === undefined) throw missing(p);
        return content;
      }),
      writeAtomic: vi.fn(async (p: string, content: string) => {
        if (writeThrows.has(p)) throw writeThrows.get(p);
        writes.push([p, content]);
        files.set(p, content);
        if (receipts.has(p)) return receipts.get(p);
        return { kind: 'durable' };
      }),
      exists: vi.fn(async (p: string) => files.has(p)),
      syncSync: vi.fn((p: string) => {
        syncCalls.push(p);
        if (syncThrows.has(p)) throw syncThrows.get(p);
      }),
      ensureDir: vi.fn().mockResolvedValue(undefined),
      move: vi.fn(async (from: string, to: string) => {
        const content = files.get(from);
        files.delete(from);
        if (content !== undefined) files.set(to, content);
      }),
      delete: vi.fn(async (p: string) => { files.delete(p); }),
      append: vi.fn(async (p: string, content: string) => { files.set(p, (files.get(p) ?? '') + content); }),
      setReceipt(p: string, receipt: import('../../../src/foundation/fs/types.js').AtomicWriteResult | undefined) {
        receipts.set(p, receipt);
      },
      setWriteThrow(p: string, error: unknown) { writeThrows.set(p, error); },
      setSyncThrow(p: string, error: unknown) { syncThrows.set(p, error); },
    } as unknown as MapFs;
  }

  function makeMigratedTask(): Record<string, unknown> {
    return {
      kind: 'tool',
      id: TASK_ID,
      shortId: SHORT_ID,
      toolName: 'exec',
      args: {},
      parentClawDir: '/tmp',
      parentClawId: 'parent',
      createdAt: new Date().toISOString(),
      isIdempotent: true,
      maxRetries: 2,
      retryCount: 0,
      mode: 'migrated',
      migratedPid: 12345,
      migratedStartTime: String(Date.now()),
    };
  }

  function makeAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
    const events: Array<[string, ...(string | number)[]]> = [];
    return {
      events,
      audit: {
        write: (type: string, ...cols: (string | number)[]) => { events.push([type, ...cols]); },
        preview: (s: string) => s,
        message: (s: string) => s,
        summary: (s: string) => s,
      },
    };
  }

  function receipt(kind: 'committed_platform_limited' | 'committed_durability_unknown'): import('../../../src/foundation/fs/types.js').AtomicWriteResult {
    return { kind, error: Object.assign(new Error(`phase2292 migrated marker ${kind}`), {
      code: kind === 'committed_platform_limited' ? 'EINVAL' : 'EIO',
      syscall: 'fsync', path: MARKER_PATH,
    }) };
  }

  function seedResult(fs: MapFs): void {
    fs.files.set(RESULT_PATH, 'complete output');
    fs.files.set(EXIT_PATH, JSON.stringify({
      version: 1,
      taskId: TASK_ID,
      completedAt: new Date().toISOString(),
      classification: 'success',
      exitCode: 0,
    }));
  }

  it('M05: sendToolResult success then marker × W — non-durable/throw never moves or rewrites result/exit', async () => {
    const cases: Array<{ name: string; receipt?: import('../../../src/foundation/fs/types.js').AtomicWriteResult; throwWrite?: boolean }> = [
      { name: 'durable' },
      { name: 'platform_limited', receipt: receipt('committed_platform_limited') },
      { name: 'durability_unknown', receipt: receipt('committed_durability_unknown') },
      { name: 'undefined_receipt', receipt: undefined },
      { name: 'throw', throwWrite: true },
    ];
    for (const item of cases) {
      const fs = makeMapFs(makeMigratedTask());
      seedResult(fs);
      if (item.throwWrite) fs.setWriteThrow(MARKER_PATH, Object.assign(new Error('phase2292 migrated marker EIO'), { code: 'EIO' }));
      else if (item.name !== 'durable') fs.setReceipt(MARKER_PATH, item.receipt);
      const audit = makeAudit();
      const sendToolResult = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: false });
      await recoverTasks({
        fs, auditWriter: audit.audit, sendToolResult,
        sendResult: vi.fn(), sendFallbackResult: vi.fn(),
      });

      expect(sendToolResult, item.name).toHaveBeenCalledTimes(1);
      expect(fs.files.get(RESULT_PATH), item.name).toBe('complete output');
      expect(fs.files.get(EXIT_PATH), item.name).toBeDefined();
      if (item.name === 'durable') {
        expect(fs.files.has(DONE_PATH), item.name).toBe(true);
        expect(fs.files.get(MARKER_PATH), item.name).toBe('1');
      } else {
        expect(fs.files.has(DONE_PATH), item.name).toBe(false);
        expect(fs.files.has(RUNNING_PATH), item.name).toBe(true);
        expect(fs.files.has(MARKER_PATH), item.name).toBe(item.name !== 'throw');
        const rows = audit.events.filter(row => row.some(col => String(col).includes('migrated_sent_marker_persist_failed')));
        expect(rows, item.name).toHaveLength(1);
        if (item.receipt !== undefined) {
          expect(rows[0].join(' '), item.name).toContain('"recordKind":"sent_marker"');
          expect(rows[0].join(' '), item.name).toContain(`"receiptKind":"${item.receipt.kind}"`);
        }
      }
    }
  });

  it('M06: existing marker × S — confirmation failure does not resend, move, or touch marker bytes', async () => {
    for (const stage of ['sync_file', 'sync_parent'] as const) {
      const fs = makeMapFs(makeMigratedTask());
      seedResult(fs);
      fs.files.set(MARKER_PATH, '1');
      const markerDir = RESULT_DIR;
      fs.setSyncThrow(stage === 'sync_file' ? MARKER_PATH : markerDir,
        Object.assign(new Error(`phase2292 migrated marker ${stage} EIO`), {
          code: 'EIO', errno: -5, syscall: 'fsync', path: stage === 'sync_file' ? MARKER_PATH : markerDir,
        }));
      const audit = makeAudit();
      const sendToolResult = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: false });
      await recoverTasks({ fs, auditWriter: audit.audit, sendToolResult, sendResult: vi.fn(), sendFallbackResult: vi.fn() });

      expect(sendToolResult, stage).not.toHaveBeenCalled();
      expect(fs.files.get(MARKER_PATH), stage).toBe('1');
      expect(fs.files.has(RUNNING_PATH), stage).toBe(true);
      expect(fs.files.has(DONE_PATH), stage).toBe(false);
      expect(fs.writes.filter(([p]) => p === MARKER_PATH), stage).toHaveLength(0);
      const rows = audit.events.filter(row => row.some(col => String(col).includes('migrated_sent_marker_read_failed')));
      expect(rows, stage).toHaveLength(1);
      expect(rows[0].join(' '), stage).toContain(stage);
    }

    const success = makeMapFs(makeMigratedTask());
    seedResult(success);
    success.files.set(MARKER_PATH, '1');
    const successAudit = makeAudit();
    const successSend = vi.fn().mockResolvedValue({ kind: 'delivered', atLeastOnceWindow: false });
    await recoverTasks({ fs: success, auditWriter: successAudit.audit, sendToolResult: successSend, sendResult: vi.fn(), sendFallbackResult: vi.fn() });
    expect(successSend).not.toHaveBeenCalled();
    expect(success.files.has(DONE_PATH)).toBe(true);
    expect(success.files.get(MARKER_PATH)).toBe('1');
    expect(success.writes.filter(([p]) => p === MARKER_PATH)).toHaveLength(0);
  });
});
