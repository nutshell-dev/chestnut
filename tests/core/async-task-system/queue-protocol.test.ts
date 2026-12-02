/**
 * Phase 2296 Step B: root queue-protocol admission / rollback baseline.
 *
 * Positive cases use a real NodeFileSystem. Negative cases establish the marker
 * through the real filesystem and then exercise the real public entry points
 * (initialize / schedule / schedulePrepared / exec checkpoint). The EACCES case
 * injects one named read failure (protocol marker read) over the real FS; no
 * business logic is mocked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { makeTaskSystemDeps } from '../../helpers/task-system.js';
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
} from '../../../src/core/async-task-system/queue-protocol.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import type { SubAgentTask } from '../../../src/core/async-task-system/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';

function makeAudit(): AuditLog {
  return {
    write: () => { /* no-op */ },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
}

function makeSystem(clawDir: string, fsImpl: FileSystem) {
  return new AsyncTaskSystem(clawDir, fsImpl, {
    auditWriter: makeAudit(),
    shortIdIndex: new InMemoryShortIdIndex(),
    ...makeTaskSystemDeps(undefined, fsImpl, clawDir),
  });
}

function writeProtocol(clawDir: string, value: unknown): void {
  const p = path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
}

/** Real FS with one injected read failure for the protocol marker. */
function fsWithProtocolReadError(inner: FileSystem, code: string): FileSystem {
  return new Proxy(inner as NodeFileSystem, {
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
  let nodeFs: NodeFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-queue-protocol-');
    clawDir = path.join(tmpDir, 'claw');
    fs.mkdirSync(clawDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: clawDir });
  });

  afterEach(async () => {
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
    writeProtocol(clawDir, { version: 3 });
    await expect(assertQueueProtocol(nodeFs, QUEUE_PROTOCOL_SUPPORTED_VERSION)).rejects.toMatchObject({
      name: 'QueueProtocolUnsupportedError',
      path: TASKS_QUEUES_PROTOCOL_FILE,
      version: 3,
      supportedVersion: 2,
    });
    // A rollback-baseline build (supportedVersion=1) still refuses v2.
    writeProtocol(clawDir, { version: 2 });
    await expect(assertQueueProtocol(nodeFs, 1)).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
    writeProtocol(clawDir, { version: 99 });
    await expect(assertQueueProtocol(nodeFs, 2)).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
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

  it('initialize refuses version 3 before creating queue dirs or executing anything', async () => {
    writeProtocol(clawDir, { version: 3 });
    const system = makeSystem(clawDir, nodeFs);
    await expect(system.initialize()).rejects.toMatchObject({
      name: 'QueueProtocolUnsupportedError',
      version: 3,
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

  it('direct schedule is refused for version 3 before writing a task', async () => {
    writeProtocol(clawDir, { version: 3 });
    const system = makeSystem(clawDir, nodeFs);
    await expect(system.schedule('subagent', SUBAGENT_PAYLOAD)).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);
  });

  it('direct schedulePrepared is refused for version 3 before claim/task writes', async () => {
    writeProtocol(clawDir, { version: 3 });
    const system = makeSystem(clawDir, nodeFs);
    await expect(system.schedulePrepared('subagent', {
      id: makeFullTaskId('550e8401-e29b-41d4-a716-446655440001'),
      createdAt: new Date().toISOString(),
      payload: SUBAGENT_PAYLOAD,
    })).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, 'tasks/queues/claims'))).toBe(false);
  });

  it('direct commitPreparedInput is refused for version 3 before writing input', async () => {
    writeProtocol(clawDir, { version: 3 });
    const system = makeSystem(clawDir, nodeFs);
    await expect(system.commitPreparedInput({
      taskId: makeFullTaskId('550e8401-e29b-41d4-a716-446655440001'),
      sourceHash: 'sha256:fixture',
      migrationSource: 'ordinary_legacy',
      input: { kind: 'fixture' },
    })).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
    expect(fs.existsSync(path.join(clawDir, 'tasks/queues/results/550e8401-e29b-41d4-a716-446655440001'))).toBe(false);
  });

  it('exec checkpoint is refused for version 3 with zero external execution and zero queue write', async () => {
    writeProtocol(clawDir, { version: 3 });
    const system = makeSystem(clawDir, nodeFs);
    const execWithHandle = vi.fn();
    const tool = system.createAsyncExecWrapper({ execWithHandle });
    const ctx = makeExecContext({ fs: nodeFs, clawDir, workspaceDir: clawDir });

    await expect(tool.execute({ command: 'echo should-not-run' }, ctx))
      .rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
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
  });
});
