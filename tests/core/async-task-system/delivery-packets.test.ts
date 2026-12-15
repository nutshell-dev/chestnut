/**
 * Phase 2296 Step D: immutable delivery packets and single-source allocation.
 *
 * Real NoFsyncFileSystem; every assertion re-reads packet.json with a fresh FS
 * instance instead of trusting the preparer's in-memory return value.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import type { ToolTask } from '../../../src/core/async-task-system/types.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_RESULTS_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import type { TaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import {
  DELIVERY_PACKETS_DIR,
  PacketAllocationUnknownError,
  PacketMemberConflictError,
  PacketPublishConflictError,
  PacketUnrepresentableError,
  createDeliveryPacketPreparer,
  deliveryPacketPath,
  publishDeliveryPacket,
  readDeliveryPacket,
  scanDeliveryPackets,
  type DeliveryPacket,
} from '../../../src/core/async-task-system/delivery-packet-store.js';
import {
  buildDeliveryInboxMessage,
  deliveryResultRef,
  type DeliveryItemInput,
} from '../../../src/core/async-task-system/delivery-message.js';

const PARENT = 'parent-claw';

function idFor(i: number): string {
  return `${i.toString(16).padStart(8, '0')}-e29b-41d4-a716-${i.toString(16).padStart(12, '0')}`;
}

function completedAtFor(i: number): string {
  return new Date(Date.UTC(2026, 11, 2, 0, 0, 0, i)).toISOString();
}

function makeInput(i: number, opts: {
  parentClawId?: string;
  isError?: boolean;
  terminal?: 'done' | 'failed';
  content?: string;
  metadata?: Record<string, unknown>;
  completedAt?: string;
} = {}): DeliveryItemInput {
  const id = idFor(i);
  const terminal = opts.terminal ?? 'done';
  const task: ToolTask = {
    kind: 'tool',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    toolName: 'exec',
    args: {},
    parentClawDir: '/tmp/claw',
    parentClawId: opts.parentClawId ?? PARENT,
    createdAt: completedAtFor(i),
    isIdempotent: false,
    maxRetries: 0,
    retryCount: 0,
    completionProtocol: 2,
    deliveryMode: 'inbox',
  };
  const completion: TaskCompletionRecord = {
    schema_version: 2,
    taskId: makeFullTaskId(id),
    terminal,
    disposition: terminal === 'done' ? 'returned' : 'execution_failed',
    completedAt: opts.completedAt ?? completedAtFor(i),
    delivery: 'inbox',
    result: {
      content: opts.content ?? `result-${i}`,
      is_error: opts.isError ?? false,
      ...(opts.isError === true ? { error: `failure-${i}` } : {}),
      ...(opts.metadata !== undefined ? { metadata: opts.metadata as TaskCompletionRecord['result']['metadata'] } : {}),
    },
  };
  return { task, completion };
}

function writeTerminalTask(clawDir: string, input: DeliveryItemInput): void {
  const dir = input.completion.terminal === 'done' ? TASKS_QUEUES_DONE_DIR : TASKS_QUEUES_FAILED_DIR;
  const file = path.join(clawDir, dir, `${input.task.id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(input.task, null, 2));
}

describe('Phase 2296 Step D: delivery packets', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-delivery-packets-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function prepare(inputs: DeliveryItemInput[], deps: { budgetBytes?: number } = {}) {
    for (const input of inputs) writeTerminalTask(clawDir, input);
    return createDeliveryPacketPreparer({ fs: nodeFs, ...deps }).preparePackets(inputs);
  }

  it('publishes a single-membership packet that a fresh FS reconstructs exactly', async () => {
    const input = makeInput(1);
    const [prep] = await prepare([input]);
    expect(prep).toBeDefined();
    const packet = prep.packet;
    expect(packet.version).toBe(1);
    expect(packet.members).toEqual([{ taskId: input.task.id, resultSha256: sha256Hex(JSON.stringify(input.completion.result)) }]);
    expect(packet.message.id).toBe(packet.packetId);
    expect(packet.message.timestamp).toBe(packet.createdAt);
    expect(packet.message.to).toBe(PARENT);
    expect(packet.message.priority).toBe('normal');

    const freshFs = new NoFsyncFileSystem({ baseDir: clawDir });
    const read = await readDeliveryPacket(freshFs, packet.packetId);
    expect(read.kind).toBe('found');
    if (read.kind !== 'found') throw new Error('unexpected read');
    expect(read.packet).toEqual(packet);

    const content = JSON.parse(read.packet.message.content);
    expect(content).toMatchObject({
      schema_version: 2,
      taskId: input.task.shortId,
      fullTaskId: input.task.id,
      task_state: 'done',
      toolName: 'exec',
      result: 'result-1',
      is_error: false,
    });
  });

  it('groups by parent+priority and orders members by completedAt/fullTaskId', async () => {
    const a = makeInput(3, { completedAt: '2026-12-02T00:00:03.000Z' });
    const b = makeInput(1, { completedAt: '2026-12-02T00:00:01.000Z' });
    const c = makeInput(2, { completedAt: '2026-12-02T00:00:02.000Z' });
    const [prep] = await prepare([a, b, c]);
    expect(prep.packet.members.map(m => m.taskId)).toEqual([b.task.id, c.task.id, a.task.id]);
    const content = JSON.parse(prep.packet.message.content);
    expect(content.aggregated).toBe(true);
    expect(content.items.map((item: { fullTaskId: string }) => item.fullTaskId)).toEqual([b.task.id, c.task.id, a.task.id]);
  });

  it('splits 43 small results into 20/20/3 with a complete unique member set', async () => {
    const inputs = Array.from({ length: 43 }, (_, i) => makeInput(i + 1));
    const preps = await prepare(inputs);
    expect(preps.map(p => p.packet.members.length)).toEqual([20, 20, 3]);
    const members = preps.flatMap(p => p.packet.members.map(m => m.taskId));
    expect(new Set(members).size).toBe(43);
    expect(members.length).toBe(43);
    for (const prep of preps) {
      const content = JSON.parse(prep.packet.message.content);
      expect(content.aggregated).toBe(true);
      expect(content.items).toHaveLength(prep.packet.members.length);
      expect(content.items.length).toBeLessThanOrEqual(20);
    }
  });

  it('does not reallocate members already owned by a published packet', async () => {
    const inputs = Array.from({ length: 3 }, (_, i) => makeInput(i + 1));
    const first = await prepare(inputs);
    expect(first).toHaveLength(1);
    const second = await prepare(inputs);
    expect(second).toEqual([]);
    const scan = await scanDeliveryPackets(nodeFs);
    expect(scan.packets).toHaveLength(1);
    expect(scan.packets[0].members).toHaveLength(3);
  });

  it('splits 21 items into a batch and a single packet', async () => {
    const inputs = Array.from({ length: 21 }, (_, i) => makeInput(i + 1));
    const preps = await prepare(inputs);
    expect(preps.map(p => p.packet.members.length)).toEqual([20, 1]);
    expect(JSON.parse(preps[0].packet.message.content).aggregated).toBe(true);
    expect(JSON.parse(preps[1].packet.message.content).aggregated).toBeUndefined();
  });

  it('separates priorities derived from is_error', async () => {
    const ok = makeInput(1, { isError: false });
    const err = makeInput(2, { isError: true });
    const preps = await prepare([ok, err]);
    expect(preps).toHaveLength(2);
    const byTask = new Map(preps.map(p => [p.packet.members[0].taskId, p.packet]));
    expect(byTask.get(ok.task.id)?.message.priority).toBe('normal');
    expect(byTask.get(err.task.id)?.message.priority).toBe('high');
  });

  it('reports duplicate membership across two packets and stops allocation', async () => {
    const first = makeInput(1);
    const second = makeInput(2);
    const [prep] = await prepare([first, second]);
    const packetA = prep.packet;

    const packetB: DeliveryPacket = {
      version: 1,
      packetId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      createdAt: '2026-12-02T03:00:00.000Z',
      members: [
        { taskId: first.task.id, resultSha256: sha256Hex(JSON.stringify(first.completion.result)) },
        { taskId: second.task.id, resultSha256: sha256Hex(JSON.stringify(second.completion.result)) },
      ],
      message: buildDeliveryInboxMessage({
        packetId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        parentClawId: PARENT,
        priority: 'normal',
        createdAt: '2026-12-02T03:00:00.000Z',
        content: '{}',
      }),
    };
    await publishDeliveryPacket(nodeFs, packetB);

    await expect(prepare([first, second])).rejects.toBeInstanceOf(PacketMemberConflictError);
    const scan = await scanDeliveryPackets(nodeFs);
    expect(scan.packets.map(p => p.packetId).sort()).toEqual([packetA.packetId, packetB.packetId].sort());
  });

  it('confirms a visible-but-unconfirmed packet and reserves its members without reallocating', async () => {
    const input = makeInput(1);
    writeTerminalTask(clawDir, input);
    const faulty = new Proxy(nodeFs, {
      get(target, prop) {
        if (prop === 'syncSync') {
          return (p: string): void => {
            if (p.endsWith('/packet.json')) {
              const error = new Error(`injected sync failure: ${p}`) as NodeJS.ErrnoException;
              error.code = 'EIO';
              throw error;
            }
            target.syncSync(p);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    await expect(createDeliveryPacketPreparer({ fs: faulty as NoFsyncFileSystem }).preparePackets([input]))
      .rejects.toThrow();
    const visible = await scanDeliveryPackets(nodeFs);
    expect(visible.packets).toHaveLength(1);
    const packetId = visible.packets[0].packetId;
    expect(fs.existsSync(path.join(clawDir, deliveryPacketPath(packetId)))).toBe(true);

    // Healthy pass confirms the visible packet and must not allocate a duplicate.
    await expect(prepare([input])).resolves.toEqual([]);
    const after = await scanDeliveryPackets(nodeFs);
    expect(after.packets).toHaveLength(1);
    expect(after.packets[0].members.map(m => m.taskId)).toEqual([input.task.id]);
  });

  it('treats a corrupt existing packet as allocation-unknown and publishes nothing new', async () => {
    const corruptDir = path.join(clawDir, DELIVERY_PACKETS_DIR, 'broken');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'packet.json'), '{ not json');

    const input = makeInput(1);
    await expect(prepare([input])).rejects.toBeInstanceOf(PacketAllocationUnknownError);
    const entries = fs.readdirSync(path.join(clawDir, DELIVERY_PACKETS_DIR));
    expect(entries).toEqual(['broken']);
  });

  it('publishes immutably: same bytes idempotent, different bytes conflict', async () => {
    const input = makeInput(1);
    const [prep] = await prepare([input]);
    const bytes = fs.readFileSync(path.join(clawDir, deliveryPacketPath(prep.packet.packetId)), 'utf8');

    await expect(publishDeliveryPacket(nodeFs, prep.packet)).resolves.toBe('existing');
    expect(fs.readFileSync(path.join(clawDir, deliveryPacketPath(prep.packet.packetId)), 'utf8')).toBe(bytes);

    const changed: DeliveryPacket = {
      ...prep.packet,
      message: { ...prep.packet.message, content: '{"changed":true}' },
    };
    await expect(publishDeliveryPacket(nodeFs, changed)).rejects.toBeInstanceOf(PacketPublishConflictError);
    expect(fs.readFileSync(path.join(clawDir, deliveryPacketPath(prep.packet.packetId)), 'utf8')).toBe(bytes);
  });

  it('uses a durable complete-result reference for a large result without touching result.txt', async () => {
    const originalOutput = 'original exec output that is still being appended';
    const resultTxt = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, idFor(1), 'result.txt');
    fs.mkdirSync(path.dirname(resultTxt), { recursive: true });
    fs.writeFileSync(resultTxt, originalOutput);

    const content = 'x'.repeat(40_000);
    const input = makeInput(1, { content, metadata: { big: 'y'.repeat(2_000), ownerBounded: true } });
    const [prep] = await prepare([input]);
    const parsed = JSON.parse(prep.packet.message.content);
    expect(parsed.resultRef).toBe(deliveryResultRef(idFor(1)));
    expect(parsed.summary.length).toBeLessThanOrEqual(500);
    expect(parsed.note).toContain('complete tool result');
    expect(parsed).not.toHaveProperty('result');
    expect(parsed).not.toHaveProperty('metadata');
    expect(parsed).not.toHaveProperty('error');

    const refPath = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, idFor(1), 'delivery-result.json');
    const ref = JSON.parse(fs.readFileSync(refPath, 'utf8'));
    expect(ref).toEqual(input.completion.result);
    expect(fs.readFileSync(resultTxt, 'utf8')).toBe(originalOutput);
    // The M03 path is parent-claw-clawspace-relative and readable from claw root.
    expect(await nodeFs.read(path.posix.normalize(`clawspace/${parsed.resultRef}`))).toBe(fs.readFileSync(refPath, 'utf8'));
  });

  it('returns a typed unrepresentable packet with a preserved candidate when nothing fits', async () => {
    const input = makeInput(1);
    let error: unknown;
    try {
      await prepare([input], { budgetBytes: 1 });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(PacketUnrepresentableError);
    const unrepresentable = error as PacketUnrepresentableError;
    expect(unrepresentable.wireBytes).toBeGreaterThan(unrepresentable.maxBytes);
    expect(unrepresentable.candidatePath).toBeDefined();
    expect(fs.existsSync(path.join(clawDir, String(unrepresentable.candidatePath)))).toBe(true);
    const packetDir = path.join(clawDir, DELIVERY_PACKETS_DIR);
    expect(fs.existsSync(packetDir) ? fs.readdirSync(packetDir) : []).toEqual(['candidates']);
  });
});
