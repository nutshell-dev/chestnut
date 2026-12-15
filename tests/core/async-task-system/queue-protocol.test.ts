/**
 * Phase 2296 Step B: root queue-protocol admission / rollback baseline.
 *
 * Positive cases use a real NoFsyncFileSystem. Negative cases establish the marker
 * through the real filesystem and then exercise the real public entry points
 * (initialize / schedule / schedulePrepared / exec checkpoint). The EACCES case
 * injects one named read failure (protocol marker read) over the real FS; no
 * business logic is mocked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { makeTaskExecutionStub, makeTaskSystemDeps } from '../../helpers/task-system.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import {
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import {
  TASKS_QUEUES_PROTOCOL_FILE,
  QUEUE_PROTOCOL_SUPPORTED_VERSION,
  QueueProtocolUnsupportedError,
  QueueProtocolUnavailableError,
  readQueueProtocol,
  assertQueueProtocol,
  requireConfirmedQueueProtocol,
} from '../../../src/core/async-task-system/queue-protocol.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import type { SubAgentTask, TaskExecutionPort } from '../../../src/core/async-task-system/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { WatcherFactory } from '../../../src/foundation/file-watcher/index.js';
import { persistCancelIntent } from '../../../src/core/async-task-system/cancel-intent.js';
import { persistCancelTarget } from '../../../src/core/async-task-system/cancel-target.js';
import { persistCancellationObservation } from '../../../src/core/async-task-system/cancellation-recovery.js';
import { migrateLegacyTaskToV2 } from '../../../src/core/async-task-system/completion-migration.js';

function makeAudit(): AuditLog {
  return {
    write: () => { /* no-op */ },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
}

function makeSystem(
  clawDir: string,
  fsImpl: FileSystem,
  overrides: { execution?: TaskExecutionPort; createWatcher?: WatcherFactory } = {},
) {
  return new AsyncTaskSystem(clawDir, fsImpl, {
    auditWriter: makeAudit(),
    shortIdIndex: new InMemoryShortIdIndex(),
    ...makeTaskSystemDeps(undefined, fsImpl, clawDir),
    ...overrides,
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

class ProtocolActivationFaultFs extends NoFsyncFileSystem {
  fault: 'write' | 'file-sync' | 'parent-sync' | undefined;
  activationBarrier?: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> };

  override async writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    if (recordPath === TASKS_QUEUES_PROTOCOL_FILE) {
      if (this.activationBarrier) {
        this.activationBarrier.entered.resolve();
        await this.activationBarrier.release.promise;
      }
      if (this.fault === 'write') {
        const error = new Error('injected protocol activation write EIO') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
    }
    return super.writeAtomic(recordPath, content);
  }

  override syncSync(recordPath: string): void {
    if ((this.fault === 'file-sync' && recordPath === TASKS_QUEUES_PROTOCOL_FILE)
        || (this.fault === 'parent-sync' && recordPath === 'tasks/queues')) {
      const error = new Error(`injected protocol ${this.fault} EIO`) as NodeJS.ErrnoException;
      error.code = 'EIO';
      throw error;
    }
    super.syncSync(recordPath);
  }
}

function writeProtocol(clawDir: string, value: unknown): void {
  const p = path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
}

/** Real FS with one injected read failure for the protocol marker. */
function fsWithProtocolReadError(inner: FileSystem, code: string): FileSystem {
  return new Proxy(inner as NoFsyncFileSystem, {
    get(target, prop) {
      if (prop === 'read') {
        return async (p: string, ...rest: unknown[]): Promise<string> => {
          if (p === TASKS_QUEUES_PROTOCOL_FILE) {
            const err = new Error(`injected ${code} reading ${p}`) as NodeJS.ErrnoException;
            err.code = code;
            throw err;
          }
          return (target.read as (...args: unknown[]) => Promise<string>).call(target, p, ...rest);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const SUBAGENT_PAYLOAD: Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'> = {
  kind: 'subagent',
  intent: 'protocol admission fixture',
  timeoutMs: 1_000,
  parentClawId: 'parent-claw',
  executionInput: { schema_version: 1, input: { kind: 'fixture' } },
};

describe('Phase 2296 Step B: queue protocol admission', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-queue-protocol-');
    clawDir = path.join(tmpDir, 'claw');
    fs.mkdirSync(clawDir, { recursive: true });
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  it('absence means legacy protocol 1 and is admitted', async () => {
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 1, source: 'absent' });
    await expect(assertQueueProtocol(nodeFs, 1)).resolves.toBeUndefined();
  });

  it('explicit version 1 is admitted and preserved byte-for-byte', async () => {
    writeProtocol(clawDir, { version: 1 });
    const before = fs.readFileSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE), 'utf8');
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 1, source: 'file' });
    await expect(assertQueueProtocol(nodeFs, 1)).resolves.toBeUndefined();
    expect(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE), 'utf8')).toBe(before);
  });

  it('higher root version is refused with path/version/supportedVersion (rollback baseline)', async () => {
    writeProtocol(clawDir, { version: 4 });
    await expect(assertQueueProtocol(nodeFs, QUEUE_PROTOCOL_SUPPORTED_VERSION)).rejects.toMatchObject({
      name: 'QueueProtocolUnsupportedError',
      path: TASKS_QUEUES_PROTOCOL_FILE,
      version: 4,
      supportedVersion: 3,
    });
    // A rollback-baseline build (supportedVersion=2) still refuses v3.
    writeProtocol(clawDir, { version: 3 });
    await expect(assertQueueProtocol(nodeFs, 2)).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
    writeProtocol(clawDir, { version: 99 });
    await expect(assertQueueProtocol(nodeFs, 3)).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
  });

  it('corrupt marker is typed unknown, never defaulted to protocol 1', async () => {
    writeProtocol(clawDir, '{ not json');
    await expect(readQueueProtocol(nodeFs)).rejects.toMatchObject({
      name: 'QueueProtocolUnavailableError',
      path: TASKS_QUEUES_PROTOCOL_FILE,
      reason: 'corrupt',
    });
  });

  it('non-integer / missing version is corrupt, not a coercion', async () => {
    for (const value of [{ version: '2' }, { version: 1.5 }, { version: 0 }, { version: -1 }, {}]) {
      writeProtocol(clawDir, value);
      await expect(readQueueProtocol(nodeFs)).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    }
  });

  it('read EACCES is unavailable/unreadable and refuses admission', async () => {
    writeProtocol(clawDir, { version: 1 });
    const faulty = fsWithProtocolReadError(nodeFs, 'EACCES');
    await expect(assertQueueProtocol(faulty, 1)).rejects.toMatchObject({
      name: 'QueueProtocolUnavailableError',
      reason: 'unreadable',
    });
  });

  it('initialize refuses version 4 before creating queue dirs or executing anything', async () => {
    writeProtocol(clawDir, { version: 4 });
    const system = makeSystem(clawDir, nodeFs);
    await expect(system.initialize()).rejects.toMatchObject({
      name: 'QueueProtocolUnsupportedError',
      version: 4,
    });
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR))).toBe(false);
  });

  it('initialize refuses corrupt and EACCES markers before side effects', async () => {
    writeProtocol(clawDir, 'not-json');
    await expect(makeSystem(clawDir, nodeFs).initialize()).rejects.toMatchObject({
      name: 'QueueProtocolUnavailableError',
      reason: 'corrupt',
    });
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);

    fs.writeFileSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE), JSON.stringify({ version: 1 }));
    await expect(makeSystem(clawDir, fsWithProtocolReadError(nodeFs, 'EACCES')).initialize()).rejects.toMatchObject({
      name: 'QueueProtocolUnavailableError',
      reason: 'unreadable',
    });
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);
  });

  it('direct schedule is refused for version 4 before writing a task', async () => {
    writeProtocol(clawDir, { version: 4 });
    const system = makeSystem(clawDir, nodeFs);
    await expect(system.schedule('subagent', SUBAGENT_PAYLOAD)).rejects.toThrow('initialization is not complete');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);
  });

  it('direct schedulePrepared is refused for version 4 before claim/task writes', async () => {
    writeProtocol(clawDir, { version: 4 });
    const system = makeSystem(clawDir, nodeFs);
    await expect(system.schedulePrepared('subagent', {
      id: makeFullTaskId('550e8401-e29b-41d4-a716-446655440001'),
      createdAt: new Date().toISOString(),
      payload: SUBAGENT_PAYLOAD,
    })).rejects.toThrow('initialization is not complete');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, 'tasks/queues/claims'))).toBe(false);
  });

  it('direct commitPreparedInput is refused for version 4 before writing input', async () => {
    writeProtocol(clawDir, { version: 4 });
    const system = makeSystem(clawDir, nodeFs);
    await expect(system.commitPreparedInput({
      taskId: makeFullTaskId('550e8401-e29b-41d4-a716-446655440001'),
      sourceHash: 'sha256:fixture',
      migrationSource: 'ordinary_legacy',
      input: { kind: 'fixture' },
    })).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
    expect(fs.existsSync(path.join(clawDir, 'tasks/queues/results/550e8401-e29b-41d4-a716-446655440001'))).toBe(false);
  });

  it('exec checkpoint is refused for version 4 with zero external execution and zero queue write', async () => {
    writeProtocol(clawDir, { version: 4 });
    const system = makeSystem(clawDir, nodeFs);
    const execWithHandle = vi.fn();
    const tool = system.createAsyncExecWrapper({ execWithHandle });
    const ctx = makeExecContext({ fs: nodeFs, clawDir, workspaceDir: clawDir });

    await expect(tool.execute({ command: 'echo should-not-run' }, ctx))
      .rejects.toThrow('initialization is not complete');
    expect(execWithHandle).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR))).toBe(false);
  });

  it('legacy tasks are left untouched when protocol is absent and initialize succeeds', async () => {
    const id = '550e8401-e29b-41d4-a716-446655440002';
    const pendingDir = path.join(clawDir, TASKS_QUEUES_PENDING_DIR);
    fs.mkdirSync(pendingDir, { recursive: true });
    const task = {
      kind: 'tool',
      id,
      shortId: id.slice(0, 8),
      toolName: 'echo',
      args: {},
      parentClawDir: '/tmp',
      parentClawId: 'parent',
      createdAt: new Date().toISOString(),
      isIdempotent: false,
      maxRetries: 0,
      retryCount: 0,
    };
    const taskPath = path.join(pendingDir, `${id}.json`);
    fs.writeFileSync(taskPath, JSON.stringify(task));

    const system = makeSystem(clawDir, nodeFs);
    await system.initialize();
    expect(fs.readFileSync(taskPath, 'utf8')).toBe(JSON.stringify(task));
    await system.requestShutdown().completion;
  });

  it.each([1, 2])('B01: production initialize activates v%s before the first new task record', async version => {
    writeProtocol(clawDir, { version });
    const execution = makeTaskExecutionStub();
    const system = makeSystem(clawDir, nodeFs, { execution });
    const writes = vi.spyOn(nodeFs, 'writeAtomic');
    await system.initialize();
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 3, source: 'file' });
    expect(execution.start).not.toHaveBeenCalled();
    expect(execution.resume).not.toHaveBeenCalled();

    await system.schedule('subagent', SUBAGENT_PAYLOAD);
    const paths = writes.mock.calls.map(call => call[0]);
    const protocolWrite = paths.indexOf(TASKS_QUEUES_PROTOCOL_FILE);
    const taskWrite = paths.findIndex(file => file.startsWith(`${TASKS_QUEUES_PENDING_DIR}/`));
    expect(protocolWrite).toBeGreaterThanOrEqual(0);
    expect(taskWrite).toBeGreaterThan(protocolWrite);
    expect(paths.slice(0, taskWrite)).toEqual([TASKS_QUEUES_PROTOCOL_FILE]);
    expect(JSON.parse(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE), 'utf8'))).toEqual({ version: 3 });
    await system.requestShutdown().completion;
  });

  it('B01: an existing v3 marker is confirmed without changing its bytes', async () => {
    const marker = '{  "version" : 3, "preserved" : true }';
    writeProtocol(clawDir, marker);
    const system = makeSystem(clawDir, nodeFs);
    const writes = vi.spyOn(nodeFs, 'writeAtomic');
    const syncs = vi.spyOn(nodeFs, 'syncSync');
    await system.initialize();
    expect(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE), 'utf8')).toBe(marker);
    expect(writes.mock.calls.some(call => call[0] === TASKS_QUEUES_PROTOCOL_FILE)).toBe(false);
    expect(syncs.mock.calls.some(call => call[0] === TASKS_QUEUES_PROTOCOL_FILE)).toBe(true);
    expect(syncs.mock.calls.some(call => call[0] === 'tasks/queues')).toBe(true);
    await system.requestShutdown().completion;
  });

  it.each(['write', 'file-sync', 'parent-sync'] as const)('B02: activation %s failure is fail-closed with no execution, records or late watcher', async fault => {
    const faulty = new ProtocolActivationFaultFs({ baseDir: clawDir });
    faulty.fault = fault;
    const execution = makeTaskExecutionStub();
    const createWatcher = vi.fn();
    const system = makeSystem(clawDir, faulty, { execution, createWatcher: createWatcher as unknown as WatcherFactory });
    let failure: unknown;
    try { await system.initialize(); } catch (error) { failure = error; }
    expect(failure).toBeDefined();
    if (fault === 'write') expect(failure).toMatchObject({ code: 'EIO' });
    else expect(failure).toMatchObject({
      name: 'ExecutionRecordDurabilityError',
      stage: fault === 'file-sync' ? 'sync_file' : 'sync_parent',
      cause: { code: 'EIO' },
    });
    expect(execution.start).not.toHaveBeenCalled();
    expect(execution.resume).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, 'tasks/queues/results'))).toBe(false);
    await expect(system.startDispatch()).rejects.toThrow('initialization is not complete');
    expect(createWatcher).not.toHaveBeenCalled();
    await system.requestShutdown().completion;
  });

  it('B03: initialized schedule, prepared schedule and input migration writers refuse v2 before publishing', async () => {
    const system = makeSystem(clawDir, nodeFs);
    await system.initialize();
    writeProtocol(clawDir, { version: 2 });
    await expect(system.schedule('subagent', SUBAGENT_PAYLOAD)).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    const id = makeFullTaskId('550e8401-e29b-41d4-a716-4466554400bb');
    await expect(system.schedulePrepared('subagent', {
      id, createdAt: new Date().toISOString(), payload: SUBAGENT_PAYLOAD,
    })).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    await expect(system.commitPreparedInput({
      taskId: id, sourceHash: 'sha256:fixture', migrationSource: 'ordinary_legacy', input: { kind: 'fixture' },
    })).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    expect(fs.readdirSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toEqual([]);
    expect(fs.existsSync(path.join(clawDir, 'tasks/queues/claims'))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, `tasks/queues/results/${id}`))).toBe(false);
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 2, source: 'file' });
    await system.requestShutdown().completion;
  });

  it('B04: initialized async-exec still requires exact confirmed v3 and does not spawn on v2', async () => {
    const system = makeSystem(clawDir, nodeFs);
    await system.initialize();
    writeProtocol(clawDir, { version: 2 });
    const execWithHandle = vi.fn();
    const tool = system.createAsyncExecWrapper({ execWithHandle });
    const ctx = makeExecContext({ fs: nodeFs, clawDir, workspaceDir: clawDir });
    await expect(tool.execute({ command: 'echo must-not-run' }, ctx))
      .rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    expect(execWithHandle).not.toHaveBeenCalled();
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 2, source: 'file' });
    expect(fs.readdirSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR))).toEqual([]);
    await system.requestShutdown().completion;
  });

  it('B03/B06: direct cancellation and completion-migration writers cannot bypass exact v3', async () => {
    writeProtocol(clawDir, { version: 2 });
    const id = '550e8401-e29b-41d4-a716-4466554400aa';
    const identity = { runId: id, resultDir: `tasks/queues/results/${id}`, attemptId: 'attempt-a' };
    await expect(persistCancelIntent(nodeFs, id, 'running')).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    await expect(persistCancelTarget(nodeFs, {
      version: 1, kind: 'ats_cancel_target', taskId: id,
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', identity,
      reason: 'caller_requested', boundAt: new Date().toISOString(),
    })).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    await expect(persistCancellationObservation(nodeFs, {
      schema_version: 2, kind: 'ats_cancellation_observation', taskId: id,
      state: 'requested', observedAtMs: Date.now(), sequence: 1,
    })).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    const task: SubAgentTask = {
      ...SUBAGENT_PAYLOAD, id: makeFullTaskId(id), shortId: makeShortTaskId(id.slice(0, 8)),
      createdAt: new Date().toISOString(), completionProtocol: 2, deliveryMode: 'inbox',
    };
    await expect(migrateLegacyTaskToV2({ fs: nodeFs }, { task }))
      .rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 2, source: 'file' });
    expect(fs.existsSync(path.join(clawDir, 'tasks/queues/results'))).toBe(false);
  });

  it('B06: the existing pending-cancel synthetic completion path cannot bypass writer admission', async () => {
    const system = makeSystem(clawDir, nodeFs);
    await system.initialize();
    const shortId = await system.schedule('subagent', SUBAGENT_PAYLOAD);
    const fullId = system.resolveFullTaskId(shortId);
    if (!fullId) throw new Error('scheduled task id missing');
    writeProtocol(clawDir, { version: 2 });
    await expect(system.cancelDetailed(fullId)).rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    expect(fs.existsSync(path.join(clawDir, `tasks/queues/results/${fullId}/cancel-intent.json`))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, `tasks/queues/results/${fullId}/result-envelope.json`))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, `${TASKS_QUEUES_PENDING_DIR}/${fullId}.json`))).toBe(true);
    await system.requestShutdown().completion;
  });

  it('B06: requireActivated remains a pure exact-version read while writer admission confirms file and parent', async () => {
    writeProtocol(clawDir, { version: 3 });
    const { requireActivatedQueueProtocol } = await import('../../../src/core/async-task-system/queue-protocol.js');
    const sync = vi.spyOn(nodeFs, 'syncSync');
    await requireActivatedQueueProtocol(nodeFs);
    expect(sync).not.toHaveBeenCalled();
    await requireConfirmedQueueProtocol(nodeFs);
    expect(sync.mock.calls.map(call => call[0])).toEqual([TASKS_QUEUES_PROTOCOL_FILE, 'tasks/queues']);
  });
});
