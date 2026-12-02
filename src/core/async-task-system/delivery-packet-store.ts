/**
 * Phase 2296 Step D: immutable delivery packet store + single-source allocation.
 *
 * `tasks/queues/results/delivery-packets/<packetId>/packet.json` is the only
 * authority for task→message membership. There is no per-task sent index to
 * keep in sync: a task may appear in at most one packet, and readers derive the
 * assignment by scanning packet members.
 *
 * Publication uses a unique staging file plus `linkExclusiveSync`, then
 * explicit file/directory confirmation. A packet path is therefore never
 * observable as half-written JSON, and a visible-but-unconfirmed packet is
 * confirmed (not reallocated) on the next allocation pass.
 *
 * The allocator is one short serial section: scan existing packets, sort the
 * unassigned terminal completions deterministically, group by parent claw +
 * priority, and cap each packet at 20 members and the effective wire budget.
 * Corrupt/unknown packets stop allocation instead of silently racing a
 * duplicate; duplicate membership across two packets is a typed conflict.
 */

import { z } from 'zod';
import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import type { InboxMessage } from '../../foundation/messaging/index.js';
import {
  measureInboxMessage,
  MESSAGING_WRITER_LIMITS_DEFAULT,
  type MessagingWriterLimits,
} from '../../foundation/messaging/index.js';
import { formatErr, newUuid, sha256Hex } from '../../foundation/node-utils/index.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_RESULTS_DIR,
} from './dirs.js';
import { confirmExistingRecordDurability, ExecutionRecordDurabilityError } from './execution-durability.js';
import type { TaskCompletionRecord } from './processed-result-store.js';
import type { FullTaskId } from './types.js';
import {
  ATS_DELIVERY_BUDGET_BYTES,
  DELIVERY_BATCH_MAX_ITEMS,
  DELIVERY_SUMMARY_MAX_CODE_POINTS,
  buildBatchMessageContent,
  buildDeliveryInboxMessage,
  buildInlineDeliveryItem,
  buildReferencedDeliveryItem,
  deliveryPriority,
  ensureDeliveryResultReference,
  summarizeDeliveryResult,
  type DeliveryItem,
  type DeliveryItemInput,
  type DeliveryPriority,
} from './delivery-message.js';

export const DELIVERY_PACKETS_DIR = `${TASKS_QUEUES_RESULTS_DIR}/delivery-packets` as const;
const PACKET_FILE = 'packet.json' as const;
const STAGING_PREFIX = '.staging-' as const;
const CANDIDATE_DIR = `${DELIVERY_PACKETS_DIR}/candidates` as const;

export interface DeliveryPacketMember {
  readonly taskId: FullTaskId;
  readonly resultSha256: string;
}

export interface DeliveryPacket {
  readonly version: 1;
  readonly packetId: string;
  readonly createdAt: string;
  readonly members: readonly DeliveryPacketMember[];
  readonly message: InboxMessage;
}

export interface PacketPreparation {
  readonly packet: DeliveryPacket;
  readonly path: string;
}

export type DeliveryPacketRead =
  | { readonly kind: 'found'; readonly packet: DeliveryPacket; readonly path: string }
  | { readonly kind: 'absent'; readonly path: string }
  | { readonly kind: 'unknown'; readonly path: string; readonly reason: string; readonly evidence?: unknown };

export class PacketAllocationUnknownError extends Error {
  readonly name = 'PacketAllocationUnknownError';

  constructor(readonly evidence: readonly { readonly packetId: string; readonly path: string; readonly reason: string }[]) {
    super(JSON.stringify({
      code: 'packet_allocation_unknown',
      evidence,
    }));
  }
}

export class PacketMemberConflictError extends Error {
  readonly name = 'PacketMemberConflictError';

  constructor(readonly taskIds: readonly string[], readonly packetIds: readonly string[]) {
    super(JSON.stringify({
      code: 'packet_member_conflict',
      taskIds,
      packetIds,
    }));
  }
}

export class PacketPublishConflictError extends Error {
  readonly name = 'PacketPublishConflictError';

  constructor(readonly packetId: string, readonly path: string) {
    super(JSON.stringify({ code: 'packet_publish_conflict', packetId, path }));
  }
}

export class PacketSourceInvalidError extends Error {
  readonly name = 'PacketSourceInvalidError';

  constructor(readonly taskId: string, readonly reason: string) {
    super(JSON.stringify({ code: 'packet_source_invalid', taskId, reason }));
  }
}

export class PacketUnrepresentableError extends Error {
  readonly name = 'PacketUnrepresentableError';

  constructor(
    readonly candidateMessage: InboxMessage,
    readonly wireBytes: number,
    readonly maxBytes: number,
    readonly candidatePath?: string,
  ) {
    super(JSON.stringify({
      code: 'packet_unrepresentable',
      wireBytes,
      maxBytes,
      candidatePath: candidatePath ?? null,
    }));
  }
}

const MemberSchema = z.object({
  taskId: z.string(),
  resultSha256: z.string(),
}).strict();

const InboxMessageSchema = z.object({
  id: z.string(),
  type: z.string(),
  from: z.string(),
  to: z.string(),
  content: z.string(),
  priority: z.enum(['critical', 'high', 'normal', 'low']),
  timestamp: z.string(),
  reply_to: z.string().optional(),
  metadata: z.record(z.string()).optional(),
  extraMeta: z.record(z.string()).optional(),
}).strict();

const DeliveryPacketSchema = z.object({
  version: z.literal(1),
  packetId: z.string(),
  createdAt: z.string(),
  members: z.array(MemberSchema).min(1),
  message: InboxMessageSchema,
}).strict();

export function deliveryPacketDir(packetId: string): string {
  return `${DELIVERY_PACKETS_DIR}/${packetId}`;
}

export function deliveryPacketPath(packetId: string): string {
  return `${deliveryPacketDir(packetId)}/${PACKET_FILE}`;
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST';
}

function parsePacket(raw: string, path: string): DeliveryPacketRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: 'unknown', path, reason: `invalid JSON: ${formatErr(error)}` };
  }
  const decoded = DeliveryPacketSchema.safeParse(parsed);
  if (!decoded.success) {
    return {
      kind: 'unknown',
      path,
      reason: `schema: ${decoded.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    };
  }
  const packet = decoded.data;
  if (packet.message.id !== packet.packetId || packet.message.timestamp !== packet.createdAt) {
    return { kind: 'unknown', path, reason: 'packet identity/timestamp mismatch' };
  }
  const ids = new Set<string>();
  for (const member of packet.members) {
    if (ids.has(member.taskId)) return { kind: 'unknown', path, reason: `duplicate member ${member.taskId}` };
    ids.add(member.taskId);
  }
  return { kind: 'found', path, packet: packet as unknown as DeliveryPacket };
}

/** Pure read; no fsync, migration or allocation side effect. */
export async function readDeliveryPacket(fs: FileSystem, packetId: string): Promise<DeliveryPacketRead> {
  const path = deliveryPacketPath(packetId);
  let raw: string;
  try {
    raw = await fs.read(path);
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'absent', path };
    return { kind: 'unknown', path, reason: `read: ${formatErr(error)}`, evidence: error };
  }
  const parsed = parsePacket(raw, path);
  if (parsed.kind === 'found' && parsed.packet.packetId !== packetId) {
    return { kind: 'unknown', path, reason: `packetId ${parsed.packet.packetId} does not match directory ${packetId}` };
  }
  return parsed;
}

export interface DeliveryPacketScan {
  readonly packets: readonly DeliveryPacket[];
  readonly unknown: readonly { readonly packetId: string; readonly path: string; readonly reason: string }[];
}

export async function scanDeliveryPackets(fs: FileSystem): Promise<DeliveryPacketScan> {
  let entries;
  try {
    entries = await fs.list(DELIVERY_PACKETS_DIR, { includeDirs: true });
  } catch (error) {
    if (isFileNotFound(error)) return { packets: [], unknown: [] };
    throw error;
  }
  const packets: DeliveryPacket[] = [];
  const unknown: Array<{ packetId: string; path: string; reason: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name.startsWith('.')) continue;
    const read = await readDeliveryPacket(fs, entry.name);
    if (read.kind === 'found') packets.push(read.packet);
    else if (read.kind === 'unknown') unknown.push({ packetId: entry.name, path: read.path, reason: read.reason });
  }
  return { packets, unknown };
}

/**
 * Confirm an already visible packet (file + packet dir + parent directory).
 * Allocation calls this before reserving its members so a readable-but-
 * unconfirmed packet is either made durable or blocks new allocation; it is
 * never silently skipped and reallocated.
 */
export function confirmDeliveryPacket(fs: FileSystem, packetId: string): void {
  const path = deliveryPacketPath(packetId);
  confirmExistingRecordDurability(fs, { kind: 'delivery_packet', path });
  fs.syncSync(DELIVERY_PACKETS_DIR);
}

/**
 * Publish a fully built packet. The caller owns building/hashing; this function
 * only guarantees immutable visibility and confirmation. Re-publishing the
 * same bytes is idempotent; different bytes at the same id are a conflict.
 */
export async function publishDeliveryPacket(fs: FileSystem, packet: DeliveryPacket): Promise<'created' | 'existing'> {
  const path = deliveryPacketPath(packet.packetId);
  const existing = await readDeliveryPacket(fs, packet.packetId);
  if (existing.kind === 'found') {
    if (JSON.stringify(existing.packet) !== JSON.stringify(packet)) {
      throw new PacketPublishConflictError(packet.packetId, path);
    }
    confirmDeliveryPacket(fs, packet.packetId);
    return 'existing';
  }
  if (existing.kind === 'unknown') {
    throw new PacketAllocationUnknownError([{ packetId: packet.packetId, path, reason: existing.reason }]);
  }

  const staging = `${DELIVERY_PACKETS_DIR}/${STAGING_PREFIX}${newUuid()}.json`;
  try {
    await fs.writeExclusive(staging, JSON.stringify(packet, null, 2));
    try {
      fs.linkExclusiveSync(staging, path);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const winner = await readDeliveryPacket(fs, packet.packetId);
      if (winner.kind === 'found' && JSON.stringify(winner.packet) === JSON.stringify(packet)) {
        confirmDeliveryPacket(fs, packet.packetId);
        return 'existing';
      }
      throw new PacketPublishConflictError(packet.packetId, path);
    }
    try {
      confirmDeliveryPacket(fs, packet.packetId);
    } catch (error) {
      throw new ExecutionRecordDurabilityError(
        { kind: 'delivery_packet', path: DELIVERY_PACKETS_DIR },
        'sync_parent',
        undefined,
        error,
      );
    }
    return 'created';
  } finally {
    // silent: staging is not authority; failure to delete it is swept/ignored.
    await fs.delete(staging).catch(() => undefined);
  }
}

export interface DeliveryPacketPreparerDeps {
  readonly fs: FileSystem;
  readonly limits?: MessagingWriterLimits;
  readonly now?: () => string;
  readonly budgetBytes?: number;
}

export interface DeliveryPacketPreparer {
  preparePackets(completions: readonly DeliveryItemInput[]): Promise<PacketPreparation[]>;
}

interface BuildSuccess {
  readonly ok: true;
  readonly packet: DeliveryPacket;
}

interface BuildFailure {
  readonly ok: false;
  readonly candidateMessage: InboxMessage;
  readonly wireBytes: number;
  readonly maxBytes: number;
}

type BuildOutcome = BuildSuccess | BuildFailure;

function resultHash(record: TaskCompletionRecord): string {
  return sha256Hex(JSON.stringify(record.result));
}

export function createDeliveryPacketPreparer(deps: DeliveryPacketPreparerDeps): DeliveryPacketPreparer {
  const { fs } = deps;
  const limits = deps.limits ?? MESSAGING_WRITER_LIMITS_DEFAULT;
  const now = deps.now ?? (() => new Date().toISOString());
  const budgetBytes = deps.budgetBytes ?? ATS_DELIVERY_BUDGET_BYTES;
  const effectiveMaxBytes = Math.min(budgetBytes, limits.bodyMaxBytes);

  // One short serial section. It does not hold task execution locks and never
  // calls an upper-layer callback.
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const run = tail.then(action, action);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  async function preparePackets(completions: readonly DeliveryItemInput[]): Promise<PacketPreparation[]> {
    return serial(async () => {
      for (const input of completions) {
        if (input.completion.schema_version !== 2) {
          throw new PacketSourceInvalidError(String(input.task.id), 'completion must be schema_version=2');
        }
        if (String(input.task.id) !== String(input.completion.taskId)) {
          throw new PacketSourceInvalidError(String(input.task.id), 'task/completion identity mismatch');
        }
        const terminalDir = input.completion.terminal === 'done' ? TASKS_QUEUES_DONE_DIR : TASKS_QUEUES_FAILED_DIR;
        if (!(await fs.exists(`${terminalDir}/${input.task.id}.json`))) {
          throw new PacketSourceInvalidError(String(input.task.id), `task is not in ${input.completion.terminal}`);
        }
      }

      const scan = await scanDeliveryPackets(fs);
      if (scan.unknown.length > 0) throw new PacketAllocationUnknownError(scan.unknown);
      for (const packet of scan.packets) {
        try {
          confirmDeliveryPacket(fs, packet.packetId);
        } catch (error) {
          throw new PacketAllocationUnknownError([{
            packetId: packet.packetId,
            path: deliveryPacketPath(packet.packetId),
            reason: `confirm: ${formatErr(error)}`,
          }]);
        }
      }

      const assignment = new Map<string, string>();
      const duplicateTasks = new Set<string>();
      const duplicatePackets = new Set<string>();
      for (const packet of scan.packets) {
        for (const member of packet.members) {
          const prior = assignment.get(member.taskId);
          if (prior !== undefined && prior !== packet.packetId) {
            duplicateTasks.add(member.taskId);
            duplicatePackets.add(prior);
            duplicatePackets.add(packet.packetId);
          } else {
            assignment.set(member.taskId, packet.packetId);
          }
        }
      }
      if (duplicateTasks.size > 0) {
        throw new PacketMemberConflictError([...duplicateTasks].sort(), [...duplicatePackets].sort());
      }

      const pending = completions.filter(input => !assignment.has(String(input.task.id)));
      if (pending.length === 0) return [];

      const groups = new Map<string, DeliveryItemInput[]>();
      for (const input of pending) {
        const priority = deliveryPriority(input);
        const key = `${input.task.parentClawId}\u0000${priority}`;
        const group = groups.get(key) ?? [];
        group.push(input);
        groups.set(key, group);
      }

      const prepared: PacketPreparation[] = [];
      for (const key of [...groups.keys()].sort()) {
        const group = groups.get(key)!;
        group.sort((a, b) => {
          const byTime = a.completion.completedAt.localeCompare(b.completion.completedAt);
          return byTime !== 0 ? byTime : String(a.task.id).localeCompare(String(b.task.id));
        });
        const packets = await buildGroup(group);
        prepared.push(...packets);
      }
      return prepared;
    });
  }

  async function buildGroup(group: readonly DeliveryItemInput[]): Promise<PacketPreparation[]> {
    const out: PacketPreparation[] = [];
    let index = 0;
    while (index < group.length) {
      out.push(...await buildChunk(group.slice(index, index + DELIVERY_BATCH_MAX_ITEMS)));
      index += DELIVERY_BATCH_MAX_ITEMS;
    }
    return out;
  }

  async function buildChunk(chunk: readonly DeliveryItemInput[]): Promise<PacketPreparation[]> {
    if (chunk.length === 0) return [];
    const packetId = newUuid();
    const createdAt = now();
    const outcome = await tryBuild(chunk, packetId, createdAt);
    if (outcome.ok) {
      await publishDeliveryPacket(fs, outcome.packet);
      return [{ packet: outcome.packet, path: deliveryPacketPath(packetId) }];
    }
    if (chunk.length === 1) {
      const candidatePath = await persistCandidate(outcome.candidateMessage, chunk);
      throw new PacketUnrepresentableError(
        outcome.candidateMessage,
        outcome.wireBytes,
        outcome.maxBytes,
        candidatePath,
      );
    }
    const mid = Math.ceil(chunk.length / 2);
    return [
      ...await buildChunk(chunk.slice(0, mid)),
      ...await buildChunk(chunk.slice(mid)),
    ];
  }

  async function tryBuild(
    chunk: readonly DeliveryItemInput[],
    packetId: string,
    createdAt: string,
  ): Promise<BuildOutcome> {
    const parentClawId = chunk[0].task.parentClawId;
    const priority: DeliveryPriority = deliveryPriority(chunk[0]);
    const members: DeliveryPacketMember[] = chunk.map(input => ({
      taskId: input.task.id as FullTaskId,
      resultSha256: resultHash(input.completion),
    }));

    const attempt = (items: readonly DeliveryItem[]): BuildOutcome => {
      const content = chunk.length === 1
        ? JSON.stringify(items[0])
        : buildBatchMessageContent(packetId, items);
      const message = buildDeliveryInboxMessage({ packetId, parentClawId, priority, createdAt, content });
      const size = measureInboxMessage(message, limits);
      if (size.wireBytes <= effectiveMaxBytes) {
        return {
          ok: true,
          packet: { version: 1, packetId, createdAt, members, message },
        };
      }
      return { ok: false, candidateMessage: message, wireBytes: size.wireBytes, maxBytes: effectiveMaxBytes };
    };

    // 1. Try the complete result inline.
    const inline = attempt(chunk.map(buildInlineDeliveryItem));
    if (inline.ok) return inline;

    // 2. Replace results with durable complete-result references, shrinking
    //    summaries to zero before splitting the batch.
    const summaryLevels = [
      DELIVERY_SUMMARY_MAX_CODE_POINTS,
      Math.floor(DELIVERY_SUMMARY_MAX_CODE_POINTS / 2),
      Math.floor(DELIVERY_SUMMARY_MAX_CODE_POINTS / 4),
      Math.floor(DELIVERY_SUMMARY_MAX_CODE_POINTS / 8),
      Math.floor(DELIVERY_SUMMARY_MAX_CODE_POINTS / 16),
      15,
      7,
      3,
      1,
      0,
    ];
    let last: BuildOutcome = inline;
    for (const summaryMax of summaryLevels) {
      for (const input of chunk) {
        await ensureDeliveryResultReference(fs, input.completion);
      }
      const refItems = chunk.map(input => buildReferencedDeliveryItem(
        input,
        summarizeDeliveryResult(input.completion.result.content, summaryMax),
      ));
      const referenced = attempt(refItems);
      if (referenced.ok) return referenced;
      last = referenced;
    }
    return last;
  }

  async function persistCandidate(message: InboxMessage, chunk: readonly DeliveryItemInput[]): Promise<string | undefined> {
    const path = `${CANDIDATE_DIR}/${newUuid()}.json`;
    try {
      await fs.ensureDir(CANDIDATE_DIR);
      await fs.writeAtomic(path, JSON.stringify({
        schema_version: 1,
        members: chunk.map(input => ({ taskId: input.task.id, resultSha256: resultHash(input.completion) })),
        candidateMessage: message,
      }, null, 2));
      return path;
    } catch {
      // silent: candidate evidence is best effort; the typed error remains.
      return undefined;
    }
  }

  return { preparePackets };
}
