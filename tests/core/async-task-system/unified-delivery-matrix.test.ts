/**
 * Phase 2296 Step L: A01–A25 unified delivery matrix.
 *
 * NoFsyncFileSystem through the FileSystem interface, the production completion
 * committer, immutable packet preparer, unified delivery driver, Messaging
 * codec/reader and ATS queries. Physical fsync is omitted in this single-module
 * suite; cross-process durability remains covered by the integration suite.
 * Faults are injected only at named durability/sender boundaries (proxy methods)
 * after a real write, never by replacing the production chain with a mock.
 * Cross-process restart cases live in tests/integration/ats-unified-delivery.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createInboxReader } from '../../../src/foundation/messaging/index.js';
import { measureInboxMessage } from '../../../src/foundation/messaging/message-size.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import type { SubAgentTask, ToolTask } from '../../../src/core/async-task-system/types.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import {
  createTaskCompletionCommitter,
  type CompletionCommitReceipt,
} from '../../../src/core/async-task-system/completion-commit.js';
import {
  readTaskCompletionRecord,
  type TaskCompletionRecord,
} from '../../../src/core/async-task-system/processed-result-store.js';
import {
  createDeliveryPacketPreparer,
  deliveryPacketPath,
  publishDeliveryPacket,
  readDeliveryPacket,
  scanDeliveryPackets,
  PacketAllocationUnknownError,
  PacketMemberConflictError,
  type DeliveryPacket,
} from '../../../src/core/async-task-system/delivery-packet-store.js';
import {
  buildDeliveryInboxMessage,
  deliveryResultRef,
  readDeliveryResultReference,
} from '../../../src/core/async-task-system/delivery-message.js';
import {
  createDeliveryDriver,
  DELIVERY_BACKOFF_CAP_MS,
  DELIVERY_ERROR_RECHECK_MS,
  type DeliveryDriver,
} from '../../../src/core/async-task-system/delivery-driver.js';
import {
  readDeliveryAttempts,
  readDeliverySubmission,
  writeDeliverySubmission,
} from '../../../src/core/async-task-system/delivery-attempt-store.js';
import {
  toolResultToCompletion,
  processedToCompletion,
  subagentTerminalOptions,
} from '../../../src/core/async-task-system/unified-producer.js';
import { toMigratedTaskCompletion } from '../../../src/core/async-task-system/migrated-exec-result.js';
import type { MigratedExecResultRecord } from '../../../src/core/async-task-system/migrated-exec-result.js';
import {
  cancelledBeforeExecutionResult,
  cancelledWhileWaitingResult,
  overflowResult,
  startFailureResult,
  waitExpiredResult,
} from '../../../src/core/async-task-system/terminal-disposition.js';
import {
  activateQueueProtocol,
  assertQueueProtocol,
  requireActivatedQueueProtocol,
  QUEUE_PROTOCOL_SUPPORTED_VERSION,
  QueueProtocolUnsupportedError,
  TASKS_QUEUES_PROTOCOL_FILE,
} from '../../../src/core/async-task-system/queue-protocol.js';
import { migrateLegacyTaskToV2 } from '../../../src/core/async-task-system/completion-migration.js';
import {
  createTaskCompletionReader,
  listTaskCompletions,
  queryTaskCompletion,
} from '../../../src/core/async-task-system/task-query.js';
import { waitForTaskResult } from '../../../src/core/memory/random-dream.js';
import { SUBAGENT_TIMEOUT_MS } from '../../../src/core/subagent/constants.js';
import { makeAudit } from '../../helpers/audit.js';
import { waitFor } from '../../helpers/wait-for.js';

const PARENT = 'parent-claw';
const A22_BUDGET_BYTES = 1_024;
const A22_LARGE_BYTES = 4_096;

function idFor(n: number): string {
  return `${n.toString(16).padStart(8, '0')}-e29b-41d4-a716-${n.toString(16).padStart(12, '0')}`;
}

function completedAtFor(n: number): string {
  return new Date(Date.UTC(2026, 11, 2, 0, 0, 0, n)).toISOString();
}

function toolTask(id: string, overrides: Partial<ToolTask> = {}): ToolTask {
  return {
    kind: 'tool',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    toolName: 'exec',
    args: {},
    parentClawDir: '/tmp/claw',
    parentClawId: PARENT,
    createdAt: '2026-12-02T00:00:00.000Z',
    isIdempotent: false,
    maxRetries: 0,
    retryCount: 0,
    completionProtocol: 2,
    deliveryMode: 'inbox',
    ...overrides,
  };
}

function subagentTask(id: string, overrides: Partial<SubAgentTask> = {}): SubAgentTask {
  return {
    kind: 'subagent',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    intent: 'matrix task',
    timeoutMs: SUBAGENT_TIMEOUT_MS,
    parentClawId: PARENT,
    createdAt: '2026-12-02T00:00:00.000Z',
    completionProtocol: 2,
    deliveryMode: 'inbox',
    ...overrides,
  };
}

function writeTask(root: string, task: ToolTask | SubAgentTask, queue = TASKS_QUEUES_RUNNING_DIR): void {
  const dir = path.join(root, queue);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${task.id}.json`), JSON.stringify(task, null, 2));
}

function writeLegacyEnvelope(root: string, id: string, content: string, isError = false): void {
  const dir = path.join(root, TASKS_QUEUES_RESULTS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'result-envelope.json'), JSON.stringify({
    schema_version: 1,
    content,
    is_error: isError,
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'result.txt'), content);
}

function proxyFs(inner: FileSystem, overrides: Partial<Pick<FileSystem, 'writeAtomic' | 'move' | 'syncSync'>>): FileSystem {
  return new Proxy(inner, {
    get(target, prop) {
      const override = overrides[prop as keyof typeof overrides];
      if (override !== undefined) return override;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as FileSystem;
}

class ManualClock {
  nowMs = Date.parse('2026-12-02T06:00:00.000Z');
  private seq = 0;
  private readonly timers = new Map<number, { callback: () => void; at: number }>();

  now = (): number => this.nowMs;

  setTimeoutFn = (callback: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { callback, at: this.nowMs + ms });
    return id;
  };

  clearTimeoutFn = (timer: unknown): void => {
    this.timers.delete(timer as number);
  };

  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at);
      if (due.length === 0) break;
      const [id, timer] = due[0];
      this.timers.delete(id);
      this.nowMs = timer.at;
      timer.callback();
      await settle();
    }
    this.nowMs = target;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
}

describe('Phase 2296 Step L: unified delivery matrix A01–A25', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let clock: ManualClock;
  let seq = 0;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-matrix-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = createNoFsyncFileSystem(clawDir);
    audit = makeAudit().audit;
    clock = new ManualClock();
    seq = 100;
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function nextId(): string {
    return idFor(++seq);
  }

  async function commit(
    task: ToolTask | SubAgentTask,
    result: Parameters<ReturnType<typeof createTaskCompletionCommitter>['commitTaskCompletion']>[1],
    options: Parameters<ReturnType<typeof createTaskCompletionCommitter>['commitTaskCompletion']>[2],
    fsImpl: FileSystem = nodeFs,
  ): Promise<CompletionCommitReceipt> {
    return createTaskCompletionCommitter({ fs: fsImpl, auditWriter: audit, now: () => completedAtFor(seq) })
      .commitTaskCompletion(task, result, options);
  }

  async function committedRecord(fsImpl: FileSystem, id: string): Promise<TaskCompletionRecord> {
    const record = await readTaskCompletionRecord(fsImpl, id);
    if (record === undefined) throw new Error(`missing completion record ${id}`);
    return record;
  }

  async function readTaskForDelivery(
    fsImpl: FileSystem,
    id: string,
    record: TaskCompletionRecord,
  ): Promise<ToolTask | SubAgentTask> {
    const terminalDir = record.terminal === 'done' ? TASKS_QUEUES_DONE_DIR : TASKS_QUEUES_FAILED_DIR;
    const raw = await fsImpl.read(`${terminalDir}/${id}.json`);
    const parsed = JSON.parse(raw) as ToolTask | SubAgentTask;
    return { ...parsed, deliveryMode: record.delivery } as ToolTask | SubAgentTask;
  }

  async function prepare(
    ids: readonly string[],
    opts: { fsImpl?: FileSystem; budgetBytes?: number } = {},
  ): Promise<DeliveryPacket[]> {
    const fsImpl = opts.fsImpl ?? nodeFs;
    const inputs = [];
    for (const id of ids) {
      const record = await committedRecord(fsImpl, id);
      const task = await readTaskForDelivery(fsImpl, id, record);
      inputs.push({ task, completion: record });
    }
    const prepared = await createDeliveryPacketPreparer({
      fs: fsImpl,
      budgetBytes: opts.budgetBytes,
      now: () => completedAtFor(seq),
    }).preparePackets(inputs);
    return prepared.map(item => item.packet);
  }

  function makeDriver(opts: {
    fsImpl?: FileSystem;
    send?: Parameters<typeof createDeliveryDriver>[0]['writeInboxAsync'];
    auditWriter?: AuditLog;
  } = {}): DeliveryDriver {
    return createDeliveryDriver({
      fs: opts.fsImpl ?? nodeFs,
      auditWriter: opts.auditWriter ?? audit,
      ...(opts.send !== undefined ? { writeInboxAsync: opts.send } : {}),
      now: clock.now,
      monotonicNow: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
  }

  async function drive(driver: DeliveryDriver): Promise<void> {
    await driver.initialize();
    await driver.whenIdle();
    await settle();
  }

  /**
   * Advance to each timer the driver actually scheduled and drain the scan it
   * starts before reading the next schedule. ManualClock.advance only fires
   * timers that already exist when it starts; a scan completing after that
   * window can arm its retry at an already-passed instant, so a single fixed
   * jump can stop one timer short of the observed submission.
   */
  async function advanceToScheduledRetry(driver: DeliveryDriver): Promise<void> {
    for (let step = 0; step < 16; step++) {
      await driver.whenIdle();
      await settle();
      const next = driver.observe().nextAttemptAt;
      if (next === null) return;
      const delayMs = Math.max(0, Date.parse(next) - clock.now());
      await clock.advance(delayMs);
    }
    throw new Error('delivery retry did not converge within the scheduled attempts');
  }

  async function drainInbox(fsImpl: FileSystem = nodeFs) {
    const reader = createInboxReader(fsImpl, audit, '.');
    expect(await reader.init()).toMatchObject({ kind: 'ready' });
    const batch = await reader.drainAndDeliver();
    expect(batch.kind).toBe('complete');
    return batch.entries.map(entry => {
      const message = entry.message;
      return {
        message,
        content: message.content.startsWith('{') ? JSON.parse(message.content) as Record<string, any> : undefined,
      };
    });
  }

  it('A01: tool success and success:false are both done, with is_error/metadata intact', async () => {
    const okId = nextId();
    const failId = nextId();
    writeTask(clawDir, toolTask(okId));
    writeTask(clawDir, toolTask(failId));

    const ok = await commit(toolTask(okId), toolResultToCompletion({
      success: true,
      content: 'command output',
      metadata: { exitCode: 0, filesAffected: ['a.txt'], output: { ownerBounded: true } },
    }), { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    expect(ok).toMatchObject({ kind: 'committed', observedQueue: 'done' });

    const failedTool = await commit(toolTask(failId), toolResultToCompletion({
      success: false,
      content: 'tool rejected input',
      error: 'bad input',
      metadata: { validation: { field: 'x', code: 7 } },
    }), { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    expect(failedTool).toMatchObject({ kind: 'committed', observedQueue: 'done' });

    await prepare([okId, failId]);
    const driver = makeDriver();
    await drive(driver);
    driver.requestStop();

    const messages = await drainInbox();
    const okMessage = messages.find(entry => entry.content?.fullTaskId === okId)!;
    const failedMessage = messages.find(entry => entry.content?.fullTaskId === failId)!;
    expect(okMessage.content).toMatchObject({ task_state: 'done', is_error: false, result: 'command output' });
    expect(okMessage.content!.metadata).toMatchObject({ exitCode: 0, filesAffected: ['a.txt'] });
    expect(failedMessage.content).toMatchObject({ task_state: 'done', is_error: true, result: 'tool rejected input' });
    expect(failedMessage.content!.error).toBe('bad input');
    expect(failedMessage.content!.metadata).toEqual({ validation: { field: 'x', code: 7 } });
  });

  it('A02: live/shadow/summon processed outcomes keep source facts and commit exactly once', async () => {
    const ids = [nextId(), nextId(), nextId()];
    const modes = ['live', 'shadow', 'summon'];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      writeTask(clawDir, subagentTask(id, { postProcessor: `proc-${modes[i]}` }));
      const sourceDir = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, id);
      fs.mkdirSync(sourceDir, { recursive: true });
      fs.writeFileSync(path.join(sourceDir, 'post-process-input.json'), JSON.stringify({ source: modes[i] }));

      const envelope = { content: `processed-${modes[i]}`, isError: i === 2, metadata: { mode: modes[i] } };
      const first = await commit(subagentTask(id), processedToCompletion(envelope), subagentTerminalOptions(envelope));
      expect(first.kind).toBe('committed');
      const again = await commit(subagentTask(id), processedToCompletion(envelope), subagentTerminalOptions(envelope));
      expect(again.kind).toBe('committed');
      if (again.kind === 'committed') expect(again.record.completedAt).toBe((first as any).record.completedAt);
      expect(fs.readFileSync(path.join(sourceDir, 'post-process-input.json'), 'utf8')).toBe(
        JSON.stringify({ source: modes[i] }),
      );

      const record = await committedRecord(nodeFs, id);
      expect(record.result.content).toBe(`processed-${modes[i]}`);
      expect(record.terminal).toBe(i === 2 ? 'failed' : 'done');
      expect(record.result.metadata).toEqual({ mode: modes[i] });
    }
    const records = await Promise.all(ids.map(id => committedRecord(nodeFs, id)));
    expect(records).toHaveLength(3);
  });

  it('A03: visible-but-unconfirmed result returns typed pending, then a confirm-only retry commits', async () => {
    const id = nextId();
    const task = toolTask(id);
    writeTask(clawDir, task);

    let envelopeWrites = 0;
    const faulty = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        const result = await nodeFs.writeAtomic(p, content);
        if (p.endsWith('result-envelope.json')) {
          envelopeWrites++;
          return { kind: 'committed_durability_unknown', error: Object.assign(new Error('EIO'), { code: 'EIO' }) };
        }
        return result;
      },
    });
    const pending = await commit(task, { content: 'durable?', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    }, faulty);
    expect(pending.kind).toBe('pending_confirmation');
    expect(pending).toMatchObject({ observedQueue: 'running', confirmationPending: true });
    expect(envelopeWrites).toBe(1);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${id}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${id}.json`))).toBe(false);

    const confirmed = await commit(task, { content: 'durable?', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    expect(confirmed).toMatchObject({ kind: 'committed', observedQueue: 'done' });
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${id}.json`))).toBe(true);
  });

  it('A04/A10/A25: pending move and lost submission are recoverable across fresh process state', async () => {
    // The same-process restart slice lives here; the cross-process slice is in
    // tests/integration/ats-unified-delivery.test.ts.
    const id = nextId();
    const task = toolTask(id);
    writeTask(clawDir, task);
    const faultyMove = proxyFs(nodeFs, {
      move: async (from, to) => {
        if (to.includes('/done/')) throw Object.assign(new Error('move denied'), { code: 'EACCES' });
        return nodeFs.move(from, to);
      },
    });
    const pending = await commit(task, { content: 'result-before-move', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    }, faultyMove);
    expect(pending).toMatchObject({ kind: 'pending_confirmation', observedQueue: 'running' });
    const beforeHash = sha256Hex(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, id, 'result-envelope.json')));

    const resumed = await commit(task, { content: 'result-before-move', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    expect(resumed).toMatchObject({ kind: 'committed', observedQueue: 'done' });
    expect(sha256Hex(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, id, 'result-envelope.json')))).toBe(beforeHash);

    await prepare([id]);
    const faultyAck = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (p.endsWith('/submission.json')) {
          throw Object.assign(new Error('submission write failed'), { code: 'EIO' });
        }
        return nodeFs.writeAtomic(p, content);
      },
    });
    const firstPacketId = (await scanDeliveryPackets(nodeFs)).packets[0].packetId;
    const first = makeDriver({ fsImpl: faultyAck });
    await drive(first);
    first.requestStop();
    expect((await readDeliverySubmission(nodeFs, firstPacketId)).kind).toBe('absent');

    const second = makeDriver();
    await drive(second);
    second.requestStop();
    const submission = await readDeliverySubmission(nodeFs, (await scanDeliveryPackets(nodeFs)).packets[0].packetId);
    expect(submission.kind).toBe('found');
    const messages = await drainInbox();
    expect(messages.length).toBeGreaterThanOrEqual(1);
    // A25: acknowledgement never deletes the completion/result/attempt evidence.
    expect((await queryTaskCompletion(nodeFs, id)).deliveryState).toBe('submitted');
    expect(await readDeliveryResultReference(nodeFs, id)).toBeUndefined();
    expect((await readDeliveryAttempts(nodeFs, (await scanDeliveryPackets(nodeFs)).packets[0].packetId)).outcomes.length)
      .toBeGreaterThanOrEqual(1);
  });

  it('A05: move succeeded but target sync failed is observed done with confirmation pending', async () => {
    const id = nextId();
    const task = toolTask(id);
    writeTask(clawDir, task);
    const faulty = proxyFs(nodeFs, {
      syncSync: (p: string) => {
        if (p.includes('/done')) throw Object.assign(new Error('sync failed'), { code: 'EIO' });
        return nodeFs.syncSync(p);
      },
    });
    const receipt = await commit(task, { content: 'moved', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    }, faulty);
    expect(receipt).toMatchObject({
      kind: 'pending_confirmation',
      observedQueue: 'done',
      observedTerminal: 'done',
      confirmationPending: true,
    });
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${id}.json`))).toBe(true);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${id}.json`))).toBe(false);
  });

  it('A06: duplicate completion is idempotent; conflicting result is preserved as a candidate', async () => {
    const id = nextId();
    const task = toolTask(id);
    writeTask(clawDir, task);
    const result = { content: 'first', isError: false };
    const first = await commit(task, result, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    expect(first.kind).toBe('committed');
    const second = await commit(task, result, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    expect(second.kind).toBe('committed');
    if (first.kind === 'committed' && second.kind === 'committed') {
      expect(second.record.completedAt).toBe(first.record.completedAt);
    }
    const original = await committedRecord(nodeFs, id);
    expect(original.result.content).toBe('first');

    const otherId = nextId();
    const other = toolTask(otherId);
    writeTask(clawDir, other);
    await commit(other, result, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    const conflict = await commit(other, { content: 'different', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    expect(conflict.kind).toBe('conflict');
    if (conflict.kind === 'conflict') {
      expect(conflict.candidatePath).toBeDefined();
      expect(fs.existsSync(path.join(clawDir, conflict.candidatePath!))).toBe(true);
    }
    expect((await committedRecord(nodeFs, otherId)).result.content).toBe('first');
  });

  it('A07: 43 results split into bounded packets with a conserved unique member set', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 43; i++) {
      const id = nextId();
      ids.push(id);
      writeTask(clawDir, toolTask(id));
      await commit(toolTask(id), { content: `result-${i}`, isError: false }, {
        terminal: 'done', disposition: 'returned', delivery: 'inbox',
      });
    }
    const packets = await prepare(ids);
    expect(packets.length).toBe(3);
    expect(packets.map(packet => packet.members.length)).toEqual([20, 20, 3]);
    const members = packets.flatMap(packet => packet.members.map(member => String(member.taskId)));
    expect(new Set(members).size).toBe(43);
    expect(members.sort()).toEqual([...ids].sort());

    const fresh = createNoFsyncFileSystem(clawDir);
    const scan = await scanDeliveryPackets(fresh);
    expect(scan.unknown).toEqual([]);
    expect(scan.packets).toHaveLength(3);
    expect(new Set(scan.packets.flatMap(packet => packet.members.map(member => String(member.taskId)))).size).toBe(43);
  });

  it('A08: unconfirmed/corrupt/duplicate packet manifests block allocation with evidence', async () => {
    const id = nextId();
    writeTask(clawDir, toolTask(id));
    await commit(toolTask(id), { content: 'x', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });

    // Readable but unconfirmable packet: real bytes exist, sync fails.
    const packetId = nextId();
    const createdAt = completedAtFor(seq);
    const packet: DeliveryPacket = {
      version: 1,
      packetId,
      createdAt,
      members: [{ taskId: makeFullTaskId(id), resultSha256: 'sha' }],
      message: buildDeliveryInboxMessage({ packetId, parentClawId: PARENT, priority: 'normal', createdAt, content: '{}' }),
    };
    fs.mkdirSync(path.dirname(path.join(clawDir, deliveryPacketPath(packetId))), { recursive: true });
    fs.writeFileSync(path.join(clawDir, deliveryPacketPath(packetId)), JSON.stringify(packet, null, 2));
    const faulty = proxyFs(nodeFs, {
      syncSync: (p: string) => {
        if (p.includes(packetId)) throw Object.assign(new Error('fsync unavailable'), { code: 'EIO' });
        return nodeFs.syncSync(p);
      },
    });
    await expect(createDeliveryPacketPreparer({ fs: faulty }).preparePackets([{
      task: toolTask(id), completion: await committedRecord(nodeFs, id),
    }])).rejects.toBeInstanceOf(PacketAllocationUnknownError);

    // Corrupt packet: the driver blocks and schedules an error recheck.
    const badId = nextId();
    const badDir = path.join(clawDir, 'tasks/queues/results/delivery-packets', badId);
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'packet.json'), '{ broken');
    const driver = makeDriver();
    await drive(driver);
    expect(driver.observe().nextAttemptAt).not.toBeNull();
    driver.requestStop();
    fs.rmSync(path.join(clawDir, 'tasks/queues/results/delivery-packets', packetId), { recursive: true, force: true });
    fs.rmSync(badDir, { recursive: true, force: true });

    // Duplicate membership across two packets is a conflict, never first-reader-wins.
    const dupA = await prepare([id]);
    const second = nextId();
    writeTask(clawDir, toolTask(second));
    await commit(toolTask(second), { content: 'y', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    const dupB = await prepare([second]);
    expect(dupA).toHaveLength(1);
    expect(dupB).toHaveLength(1);
    const firstReady = path.join(clawDir, deliveryPacketPath(dupB[0].packetId));
    expect(fs.existsSync(firstReady)).toBe(true);
    expect(dupA[0].members.some(member => String(member.taskId) === id)).toBe(true);

    const duplicatePacketId = nextId();
    const duplicate: DeliveryPacket = {
      version: 1, packetId: duplicatePacketId, createdAt,
      members: [{ taskId: makeFullTaskId(id), resultSha256: 'sha' }],
      message: buildDeliveryInboxMessage({ packetId: duplicatePacketId, parentClawId: PARENT, priority: 'normal', createdAt, content: '{}' }),
    };
    await publishDeliveryPacket(nodeFs, duplicate);
    const third = nextId();
    writeTask(clawDir, toolTask(third));
    await commit(toolTask(third), { content: 'z', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await expect(createDeliveryPacketPreparer({ fs: nodeFs }).preparePackets([{
      task: toolTask(third), completion: await committedRecord(nodeFs, third),
    }])).rejects.toBeInstanceOf(PacketMemberConflictError);
  });

  it('A09: terminal stays done while the timer retries a real failing sender without LLM', async () => {
    const id = nextId();
    writeTask(clawDir, toolTask(id));
    await commit(toolTask(id), { content: 'send me', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([id]);
    let attempts = 0;
    const flaky = vi.fn(async (fsImpl: FileSystem, root: string, message: any, auditSink: AuditLog) => {
      attempts++;
      if (attempts <= 2) throw Object.assign(new Error(`network ${attempts}`), { code: 'ECONNRESET' });
      const { writeInboxAsync } = await import('../../../src/foundation/messaging/index.js');
      await writeInboxAsync(fsImpl, root, message, auditSink);
    });
    const driver = makeDriver({ send: flaky });
    await drive(driver);
    expect(attempts).toBe(1);
    expect((await queryTaskCompletion(nodeFs, id)).queueState).toBe('done');
    await clock.advance(1_000);
    await driver.whenIdle();
    await settle();
    await clock.advance(2_000);
    await driver.whenIdle();
    await settle();
    expect(attempts).toBe(3);
    expect((await queryTaskCompletion(nodeFs, id)).deliveryState).toBe('submitted');
    driver.requestStop();
  });

  it('A10/A11: submission-write failure retries only ack; audit-after-commit keeps both errors and duplicates', async () => {
    const id = nextId();
    writeTask(clawDir, toolTask(id));
    await commit(toolTask(id), { content: 'ack me', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([id]);
    const packetId = (await scanDeliveryPackets(nodeFs)).packets[0].packetId;
    let ackFailures = 1;
    const faulty = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (p.endsWith('/submission.json') && ackFailures > 0) {
          ackFailures--;
          throw Object.assign(new Error('ack write failed'), { code: 'EIO' });
        }
        return nodeFs.writeAtomic(p, content);
      },
    });
    const driver = makeDriver({ fsImpl: faulty });
    await drive(driver);
    expect((await readDeliverySubmission(nodeFs, packetId)).kind).toBe('absent');
    expect(driver.observe().pendingAck).toEqual([packetId]);
    expect((await drainInbox()).length).toBe(1);
    await advanceToScheduledRetry(driver);
    expect((await readDeliverySubmission(nodeFs, packetId)).kind).toBe('found');
    expect((await drainInbox()).length).toBe(0);
    driver.requestStop();

    // A11: Messaging committed, then the audit sink throws. Treat as unconfirmed,
    // keep the send error and the possible duplicate window in the outcome.
    const auditId = nextId();
    writeTask(clawDir, toolTask(auditId));
    await commit(toolTask(auditId), { content: 'audit fail', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([auditId]);
    let throwAudit = true;
    const throwingAudit: AuditLog = {
      ...audit,
      write: (event, ...cols) => {
        if (throwAudit && event.includes('inbox')) throw new Error('post-commit audit failure');
        audit.write(event, ...cols);
      },
    };
    const { writeInboxAsync } = await import('../../../src/foundation/messaging/index.js');
    const realSend = async (fsImpl: FileSystem, root: string, message: any, sink: AuditLog) => {
      await writeInboxAsync(fsImpl, root, message, sink);
    };
    const auditDriver = makeDriver({ auditWriter: throwingAudit, send: realSend });
    await drive(auditDriver);
    const failedOutcome = (await readDeliveryAttempts(nodeFs,
      (await scanDeliveryPackets(nodeFs)).packets.find(packet => packet.members.some(m => String(m.taskId) === auditId))!.packetId))
      .outcomes[0];
    expect(failedOutcome.result).toBe('failed');
    throwAudit = false;
    await advanceToScheduledRetry(auditDriver);
    const auditPacketId = (await scanDeliveryPackets(nodeFs)).packets
      .find(packet => packet.members.some(m => String(m.taskId) === auditId))!.packetId;
    expect((await readDeliverySubmission(nodeFs, auditPacketId)).kind).toBe('found');
    expect((await readDeliveryAttempts(nodeFs, auditPacketId)).outcomes.map(outcome => outcome.result))
      .toEqual(['failed', 'submitted']);
    // Two durable pending copies are the permitted at-least-once window; the
    // reader may isolate the second by message identity.
    const pendingFiles = fs.readdirSync(path.join(clawDir, 'inbox/pending'));
    expect(pendingFiles.length).toBe(2);
    expect((await drainInbox()).length).toBeGreaterThanOrEqual(1);
    auditDriver.requestStop();
  });

  it('A12: begin/outcome write failures keep the delivery obligation and schedule a recheck', async () => {
    const id = nextId();
    writeTask(clawDir, toolTask(id));
    await commit(toolTask(id), { content: 'write faults', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([id]);

    let beginFailures = 1;
    const faultyBegin = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (p.endsWith('/begin.json') && beginFailures > 0) {
          beginFailures--;
          throw Object.assign(new Error('begin failed'), { code: 'EIO' });
        }
        return nodeFs.writeAtomic(p, content);
      },
    });
    let sendCount = 0;
    const { writeInboxAsync } = await import('../../../src/foundation/messaging/index.js');
    const send = async (fsImpl: FileSystem, root: string, message: any, sink: AuditLog) => {
      sendCount++;
      await writeInboxAsync(fsImpl, root, message, sink);
    };
    const driver = makeDriver({ fsImpl: faultyBegin, send });
    await drive(driver);
    expect(sendCount).toBe(0);
    expect(driver.observe().nextAttemptAt).not.toBeNull();
    await clock.advance(DELIVERY_ERROR_RECHECK_MS);
    await driver.whenIdle();
    await settle();
    expect(sendCount).toBe(1);
    driver.requestStop();

    const id2 = nextId();
    writeTask(clawDir, toolTask(id2));
    await commit(toolTask(id2), { content: 'outcome fault', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([id2]);
    const faultyOutcome = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (p.endsWith('/outcome.json')) throw Object.assign(new Error('outcome failed'), { code: 'EIO' });
        return nodeFs.writeAtomic(p, content);
      },
    });
    const failingSend = async () => { throw new Error('send failed'); };
    const driver2 = makeDriver({ fsImpl: faultyOutcome, send: failingSend });
    await drive(driver2);
    expect(driver2.observe().nextAttemptAt).not.toBeNull();
    driver2.requestStop();
  });

  it('A13: at most three packets in flight, single-flight per packet, capped backoff', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = nextId();
      ids.push(id);
      const task = toolTask(id, { parentClawId: `parent-${i}` });
      writeTask(clawDir, task);
      await commit(task, { content: `p-${i}`, isError: false }, {
        terminal: 'done', disposition: 'returned', delivery: 'inbox',
      });
    }
    await prepare(ids);
    const resolvers: Array<() => void> = [];
    const send = vi.fn(() => new Promise<void>(resolve => { resolvers.push(resolve); }));
    const driver = makeDriver({ send });
    await driver.initialize();
    await waitFor(() => send.mock.calls.length >= 3);
    expect(send).toHaveBeenCalledTimes(3);
    resolvers[0]();
    await waitFor(() => driver.observe().active === 2);
    await clock.advance(0);
    await waitFor(() => send.mock.calls.length === 4);
    for (const resolve of resolvers.slice(1)) resolve();
    await driver.whenIdle();
    expect(send).toHaveBeenCalledTimes(4);
    driver.requestStop();

    // Backoff caps at 60s and no attempt counter exhausts the obligation.
    const oneId = nextId();
    writeTask(clawDir, toolTask(oneId));
    await commit(toolTask(oneId), { content: 'always fails', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([oneId]);
    const alwaysFail = vi.fn(async () => { throw new Error('still failing'); });
    const retryDriver = makeDriver({ send: alwaysFail });
    await drive(retryDriver);
    const delays: number[] = [];
    for (let attempt = 0; attempt < 9; attempt++) {
      const packet = (await scanDeliveryPackets(nodeFs)).packets
        .find(candidate => candidate.members.some(member => String(member.taskId) === oneId))!;
      const outcomes = (await readDeliveryAttempts(nodeFs, packet.packetId)).outcomes;
      const latest = outcomes[outcomes.length - 1];
      delays.push(Date.parse(latest.nextAt!) - Date.parse(latest.endedAt));
      if (attempt === 8) break;
      await clock.advance(delays[delays.length - 1]);
      await retryDriver.whenIdle();
      await settle();
    }
    expect(delays.slice(-2)).toEqual([DELIVERY_BACKOFF_CAP_MS, DELIVERY_BACKOFF_CAP_MS]);
    retryDriver.requestStop();
  });

  it('A14: shutdown observes a real in-flight send as active; timeout is not stopped', async () => {
    const id = nextId();
    writeTask(clawDir, toolTask(id));
    await commit(toolTask(id), { content: 'never settles', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([id]);
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
    const driver = makeDriver({ send: () => sendGate });
    await driver.initialize();
    await settle();
    driver.requestStop();
    let idleSettled = false;
    const idle = driver.whenIdle().then(() => { idleSettled = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(idleSettled).toBe(false);
      expect(driver.observe()).toMatchObject({ active: 1, stopped: true });
    } finally {
      releaseSend();
    }
    await idle;
    expect(idleSettled).toBe(true);
    expect(driver.observe()).toMatchObject({ active: 0, stopped: true });
  });

  it('A15/A17: exec exit0/exit7/stderr/timeout/cancel preserve command facts and disposition', async () => {
    const cases: Array<{ id: string; exit: MigratedExecResultRecord; disposition: 'completed' | 'cancelled' | 'termination_unknown' }> = [
      { id: nextId(), disposition: 'completed', exit: {
        version: 1, taskId: '', completedAt: completedAtFor(1), classification: 'success', exitCode: 0,
      } },
      { id: nextId(), disposition: 'completed', exit: {
        version: 1, taskId: '', completedAt: completedAtFor(2), classification: 'nonzero_exit', exitCode: 7, stderr: 'boom',
      } },
      { id: nextId(), disposition: 'completed', exit: {
        version: 1, taskId: '', completedAt: completedAtFor(3), classification: 'timeout', exitCode: null,
        termination: { status: 'gone', trigger: 'timeout', termSent: true, killSent: false },
      } },
      { id: nextId(), disposition: 'cancelled', exit: {
        version: 1, taskId: '', completedAt: completedAtFor(4), classification: 'abort', exitCode: null,
      } },
      { id: nextId(), disposition: 'termination_unknown', exit: {
        version: 1, taskId: '', completedAt: completedAtFor(5), classification: 'error',
        termination: { status: 'indeterminate', trigger: 'timeout', termSent: true, killSent: false },
      } },
    ];
    for (const item of cases) {
      item.exit = { ...item.exit, taskId: item.id };
      writeTask(clawDir, toolTask(item.id));
      const outcome = toMigratedTaskCompletion(item.exit, `output-${item.id}`, item.disposition);
      if (outcome.kind === 'non_terminal') {
        expect(item.disposition).toBe('termination_unknown');
        expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, item.id, 'result-envelope.json'))).toBe(false);
        continue;
      }
      const receipt = await commit(toolTask(item.id), outcome.completion.result, {
        terminal: outcome.completion.terminal,
        disposition: outcome.completion.disposition,
        delivery: outcome.completion.delivery,
      });
      expect(receipt.kind).toBe('committed');
      const record = await committedRecord(nodeFs, item.id);
      expect(record.terminal).toBe(item.disposition === 'cancelled' ? 'failed' : 'done');
      expect(record.result.is_error).toBe(item.exit.classification !== 'success');
      expect(record.result.metadata).toMatchObject({ exitCode: item.exit.exitCode ?? null });
      if (item.exit.stderr !== undefined) expect(record.result.metadata).toMatchObject({ stderr: item.exit.stderr });
      if (item.exit.termination !== undefined) {
        expect(record.result.metadata).toMatchObject({ termination: item.exit.termination });
      }
    }
    // exit7 remains a completed task; the adapter never maps non-zero to failed.
    const exit7 = cases[1];
    expect((await committedRecord(nodeFs, exit7.id)).terminal).toBe('done');
  });

  it('A16: live/recovery share the same adapter; foreground completion is never inbox-delivered', async () => {
    const exit: MigratedExecResultRecord = {
      version: 1, taskId: '', completedAt: completedAtFor(1), classification: 'nonzero_exit', exitCode: 9, stderr: 'err',
    };
    const live = toMigratedTaskCompletion(exit, 'same output', 'completed');
    const recovery = toMigratedTaskCompletion(exit, 'same output', 'completed');
    expect(live).toEqual(recovery);
    if (live.kind !== 'terminal') throw new Error('expected terminal');
    expect(live.completion.result).toEqual(recovery.kind === 'terminal' ? recovery.completion.result : undefined);
    expect(live.completion.result.metadata).toMatchObject({ exitCode: 9, stderr: 'err' });

    const fgId = nextId();
    writeTask(clawDir, toolTask(fgId, { deliveryMode: 'foreground' }));
    await commit(toolTask(fgId, { deliveryMode: 'foreground' }), { content: 'sync return', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'foreground',
    });
    const driver = makeDriver();
    await drive(driver);
    driver.requestStop();
    const view = await queryTaskCompletion(nodeFs, fgId);
    expect(view).toMatchObject({ queueState: 'done', deliveryState: 'foreground' });
    expect(await drainInbox()).toHaveLength(0);
  });

  it('A18: pending/waiting cancellation is one failed authority and delivery failure cannot revive it', async () => {
    const pendingId = nextId();
    const waitingId = nextId();
    for (const [id, result] of [
      [pendingId, cancelledBeforeExecutionResult()],
      [waitingId, cancelledWhileWaitingResult()],
    ] as const) {
      writeTask(clawDir, toolTask(id));
      await commit(toolTask(id), result, {
        terminal: 'failed', disposition: 'cancelled', delivery: 'inbox',
      });
      expect((await committedRecord(nodeFs, id)).terminal).toBe('failed');
      expect((await committedRecord(nodeFs, id)).disposition).toBe('cancelled');
    }
    await prepare([pendingId, waitingId]);
    const failing = vi.fn(async () => { throw new Error('send fails'); });
    const driver = makeDriver({ send: failing });
    await drive(driver);
    driver.requestStop();
    expect((await queryTaskCompletion(nodeFs, pendingId)).queueState).toBe('failed');
    expect((await queryTaskCompletion(nodeFs, waitingId)).queueState).toBe('failed');
  });

  it('A19: overflow/start failure/wait expiry preserve original reasons; unknown is not a fake success', async () => {
    const cases = [
      { id: nextId(), result: overflowResult(4, 3), disposition: 'rejected' as const },
      { id: nextId(), result: startFailureResult('spawn ENOENT'), disposition: 'rejected' as const },
      { id: nextId(), result: waitExpiredResult('waited 30m'), disposition: 'wait_expired' as const },
    ];
    for (const item of cases) {
      writeTask(clawDir, toolTask(item.id));
      await commit(toolTask(item.id), item.result, {
        terminal: 'failed', disposition: item.disposition, delivery: 'inbox',
      });
      const record = await committedRecord(nodeFs, item.id);
      expect(record.terminal).toBe('failed');
      expect(record.disposition).toBe(item.disposition);
      expect(record.result.content).toContain(item.result.content);
    }
    const unknownId = nextId();
    const unknown = toMigratedTaskCompletion({
      version: 1, taskId: unknownId, completedAt: completedAtFor(1), classification: 'error',
      termination: { status: 'indeterminate', trigger: 'timeout', termSent: false, killSent: false },
    }, 'partial', 'completed');
    expect(unknown.kind).toBe('non_terminal');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, unknownId, 'result-envelope.json'))).toBe(false);
  });

  it('A20: Memory gate uses ATS terminal plus SubAgent log bytes and only absent falls back', async () => {
    const id = nextId();
    writeTask(clawDir, toolTask(id));
    await commit(toolTask(id), { content: 'fallback result', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    const resultDir = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, id);
    fs.writeFileSync(path.join(resultDir, 'result.txt'), 'fallback result');
    const reader = createTaskCompletionReader(nodeFs);
    const gateReader = async (id: string) => {
      const read = await reader.read(id);
      if (read.kind !== 'terminal' || read.content?.kind !== 'available') return read;
      return { ...read, content: { ...read.content, log: { kind: 'available' as const,
        location: { runId: id, resultDir: `tasks/queues/results/${id}` } } } };
    };
    const logBytes = '[DREAM_OUTPUT contract_id="c1"]from daemon.log[/DREAM_OUTPUT]';
    const found = await waitForTaskResult(
      { reader: gateReader, logReader: async () => ({ kind: 'found', text: logBytes }) }, id, 2_000, 1,
    );
    expect(found).toEqual({ kind: 'completed', content: logBytes });

    const absent = await waitForTaskResult(
      { reader: gateReader, logReader: async () => ({ kind: 'absent' }) }, id, 2_000, 1,
    );
    expect(absent).toEqual({ kind: 'completed', content: 'fallback result' });

    let calls = 0;
    const unknown = await waitForTaskResult(
      {
        reader: async () => {
          calls++;
          if (calls === 1) return { kind: 'unknown', evidence: 'EIO' };
          return {
            kind: 'terminal', queue: 'done',
            content: {
              kind: 'available',
              result: { content: 'fallback result', isError: false },
              log: { kind: 'absent' },
            },
          };
        },
        logReader: async () => ({ kind: 'found', text: logBytes }),
      }, id, 2_000, 1,
    );
    expect(unknown).toEqual({ kind: 'completed', content: 'fallback result' });
    expect(calls).toBe(2);
  });

  it('A21: task query exposes done+pending and keeps exit7 out of the task failure field', async () => {
    const pendingId = nextId();
    writeTask(clawDir, toolTask(pendingId));
    await commit(toolTask(pendingId), { content: 'pending delivery', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([pendingId]);
    const exit7Id = nextId();
    writeTask(clawDir, toolTask(exit7Id));
    await commit(toolTask(exit7Id), {
      content: 'exit 7', isError: true, error: 'nonzero', metadata: { exitCode: 7 },
    }, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    await prepare([exit7Id]);
    const submitted = await (async () => {
      const packets = (await scanDeliveryPackets(nodeFs)).packets;
      const packet = packets.find(candidate => candidate.members.some(member => String(member.taskId) === exit7Id))!;
      await writeDeliverySubmission(nodeFs, {
        version: 1, packetId: packet.packetId, packetSha256: sha256Hex(JSON.stringify(packet)),
        attemptId: 'manual-ack', submittedAt: completedAtFor(2),
      });
      return packet.packetId;
    })();

    expect(await queryTaskCompletion(nodeFs, pendingId)).toMatchObject({
      queueState: 'done', resultState: 'completed', deliveryState: 'pending',
    });
    expect(await queryTaskCompletion(nodeFs, exit7Id)).toMatchObject({
      queueState: 'done', resultState: 'completed', deliveryState: 'submitted',
      packetId: submitted, isError: true, exitCode: 7,
    });
    const list = await listTaskCompletions(nodeFs);
    expect(list.entries.map(entry => entry.taskId).sort()).toEqual([pendingId, exit7Id].sort());
    expect(list.entries.find(entry => entry.taskId === exit7Id)!.resultState).toBe('completed');
  });

  it('A22: large/multibyte/empty results survive real codec→reader; references resolve', async () => {
    const largeId = nextId();
    const largeContent = `多字节-${'x'.repeat(A22_LARGE_BYTES)}-结尾`;
    writeTask(clawDir, toolTask(largeId));
    await commit(toolTask(largeId), {
      content: largeContent,
      isError: false,
      metadata: { nested: { values: Array.from({ length: 40 }, (_, i) => i), text: '元数据' } },
    }, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
    const [largePacket] = await prepare([largeId], { budgetBytes: A22_BUDGET_BYTES });
    const created = await readDeliveryPacket(nodeFs, largePacket.packetId);
    expect(created.kind).toBe('found');
    if (created.kind === 'found') {
      expect(measureInboxMessage(created.packet.message).fits).toBe(true);
      expect(created.packet.message.content).toContain(deliveryResultRef(largeId));
    }
    const reference = await readDeliveryResultReference(nodeFs, largeId);
    expect(reference).toBeDefined();
    const parsed = JSON.parse(reference!);
    expect(parsed.content).toBe(largeContent);
    expect(parsed.metadata.nested.values).toHaveLength(40);
    expect(parsed.metadata.nested.text).toBe('元数据');

    const emptyId = nextId();
    writeTask(clawDir, toolTask(emptyId));
    await commit(toolTask(emptyId), { content: '', isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    await prepare([emptyId]);
    const driver = makeDriver();
    await drive(driver);
    driver.requestStop();
    const messages = await drainInbox();
    expect(messages.some(entry => entry.content?.fullTaskId === emptyId && entry.content?.result === '')).toBe(true);
  });

  it('A23: old terminal is read-only, active v1 result imports once, corrupt input stays isolated', async () => {
    await activateQueueProtocol(nodeFs);
    const terminalId = nextId();
    writeTask(clawDir, toolTask(terminalId), TASKS_QUEUES_DONE_DIR);
    const terminal = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: toolTask(terminalId) });
    expect(terminal.kind).toBe('historical_terminal');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, terminalId, 'result-envelope.json'))).toBe(false);

    const liveId = nextId();
    writeTask(clawDir, toolTask(liveId));
    writeLegacyEnvelope(clawDir, liveId, 'legacy output');
    const migrated = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: toolTask(liveId) });
    expect(migrated.kind).toBe('migrated');
    if (migrated.kind === 'migrated') {
      expect(migrated.record.result.content).toBe('legacy output');
      expect(fs.existsSync(path.join(clawDir, migrated.backupDir))).toBe(true);
    }
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${liveId}.json`))).toBe(true);
    expect((await scanDeliveryPackets(nodeFs)).packets).toHaveLength(0);

    const badId = nextId();
    writeTask(clawDir, toolTask(badId));
    const badDir = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, badId);
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'result-envelope.json'), '{ broken');
    const bad = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: toolTask(badId) });
    expect(bad.kind).toBe('not_migratable');
    expect(fs.readFileSync(path.join(badDir, 'result-envelope.json'), 'utf8')).toBe('{ broken');
  });

  it('A24: root version 3 is persisted first; rollback baseline refuses v3 with zero writes', async () => {
    const id = nextId();
    writeTask(clawDir, toolTask(id));
    await expect(migrateLegacyTaskToV2({ fs: nodeFs }, { task: toolTask(id) }))
      .rejects.toBeInstanceOf(Error);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, id, 'result-envelope.json'))).toBe(false);

    await activateQueueProtocol(nodeFs);
    const protocol = JSON.parse(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE), 'utf8'));
    expect(protocol).toEqual({ version: 3 });
    await expect(requireActivatedQueueProtocol(nodeFs)).resolves.toBeUndefined();
    await expect(assertQueueProtocol(nodeFs, 1))
      .rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
    expect(QUEUE_PROTOCOL_SUPPORTED_VERSION).toBe(3);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_PENDING_DIR))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${id}.json`))).toBe(true);
  });

  it('A25: after submission the envelope, reference and attempts remain readable', async () => {
    const id = nextId();
    writeTask(clawDir, toolTask(id));
    const large = 'r'.repeat(A22_LARGE_BYTES);
    await commit(toolTask(id), { content: large, isError: false }, {
      terminal: 'done', disposition: 'returned', delivery: 'inbox',
    });
    const [packet] = await prepare([id], { budgetBytes: A22_BUDGET_BYTES });
    const driver = makeDriver();
    await drive(driver);
    driver.requestStop();
    await drainInbox(nodeFs);

    expect((await readTaskCompletionRecord(nodeFs, id))!.result.content).toBe(large);
    expect(await readDeliveryResultReference(nodeFs, id)).toBeDefined();
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    expect((await readDeliveryAttempts(nodeFs, packet.packetId)).outcomes.map(outcome => outcome.result))
      .toEqual(['submitted']);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${id}.json`))).toBe(true);
  });
});
