/**
 * Phase 2296 Step E: unified delivery driver.
 *
 * Real NoFsyncFileSystem for packet/attempt/submission records; the clock/timer
 * and Messaging sender are controlled so retry/backoff and concurrency are
 * deterministic. No task execution is involved: a delivery failure never
 * touches a task directory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { waitFor } from '../../helpers/wait-for.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { InboxMessage } from '../../../src/foundation/messaging/index.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import {
  buildDeliveryInboxMessage,
} from '../../../src/core/async-task-system/delivery-message.js';
import {
  DELIVERY_PACKETS_DIR,
  deliveryPacketPath,
  publishDeliveryPacket,
  type DeliveryPacket,
} from '../../../src/core/async-task-system/delivery-packet-store.js';
import {
  createDeliveryDriver,
  DELIVERY_ERROR_RECHECK_MS,
  DELIVERY_MAX_CONCURRENT_PACKETS,
  type DeliveryDriver,
} from '../../../src/core/async-task-system/delivery-driver.js';
import {
  projectDeliveryError,
  readDeliveryAttempts,
  readDeliverySubmission,
} from '../../../src/core/async-task-system/delivery-attempt-store.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';

class ManualClock {
  nowMs = Date.parse('2026-12-02T00:00:00.000Z');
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

  pendingTimers(): number {
    return this.timers.size;
  }

  nextDue(): number | null {
    let earliest: number | null = null;
    for (const timer of this.timers.values()) {
      earliest = earliest === null ? timer.at : Math.min(earliest, timer.at);
    }
    return earliest;
  }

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
  for (let i = 0; i < 40; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function makeAudit(throwOnWrite = false): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
  const events: Array<[string, ...(string | number)[]]> = [];
  const audit: AuditLog = {
    write: (event: string, ...cols: (string | number)[]) => {
      if (throwOnWrite) throw new Error('injected audit failure');
      events.push([event, ...cols]);
    },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
  return { audit, events };
}

function uuidFor(n: number): string {
  return `${n.toString(16).padStart(8, '0')}-e29b-41d4-a716-${n.toString(16).padStart(12, '0')}`;
}

function makePacket(n: number, overrides: { content?: string } = {}): DeliveryPacket {
  const packetId = uuidFor(n);
  const createdAt = new Date(Date.parse('2026-12-02T00:00:00.000Z') + n * 1000).toISOString();
  const taskId = makeFullTaskId(uuidFor(1000 + n));
  const fullTaskId = String(taskId);
  return {
    version: 1,
    packetId,
    createdAt,
    members: [{ taskId, resultSha256: `sha-${n}` }],
    message: buildDeliveryInboxMessage({
      packetId,
      parentClawId: 'parent-claw',
      priority: 'normal',
      createdAt,
      content: overrides.content ?? JSON.stringify({
        schema_version: 2,
        taskId: fullTaskId.slice(0, 8),
        fullTaskId,
        task_state: 'done',
        result: `result-${n}`,
        is_error: false,
      }),
    }),
  };
}

function fsWithWriteFailure(
  inner: NoFsyncFileSystem,
  predicate: (p: string) => boolean,
  failures: number,
): { fs: FileSystem; remaining: () => number } {
  let remaining = failures;
  const proxy = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'writeAtomic') {
        return async (p: string, content: string) => {
          if (predicate(p) && remaining > 0) {
            remaining--;
            const error = new Error(`injected write failure: ${p}`) as NodeJS.ErrnoException;
            error.code = 'EIO';
            throw error;
          }
          return target.writeAtomic(p, content);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { fs: proxy, remaining: () => remaining };
}

describe('Phase 2296 Step E: delivery driver', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;
  let clock: ManualClock;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-delivery-driver-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
    clock = new ManualClock();
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function makeDriver(opts: {
    fs?: FileSystem;
    send?: (fs: FileSystem, root: string, msg: InboxMessage, audit: AuditLog) => Promise<void>;
    audit?: AuditLog;
    maxConcurrentPackets?: number;
  } = {}): DeliveryDriver {
    const { audit } = makeAudit();
    return createDeliveryDriver({
      fs: opts.fs ?? nodeFs,
      auditWriter: opts.audit ?? audit,
      writeInboxAsync: opts.send ?? vi.fn(async () => undefined),
      now: clock.now,
      monotonicNow: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      maxConcurrentPackets: opts.maxConcurrentPackets,
    });
  }

  async function publish(packet: DeliveryPacket): Promise<void> {
    await publishDeliveryPacket(nodeFs, packet);
  }

  it('sends once, writes submission, and does not resend a confirmed packet', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const send = vi.fn(async () => undefined);
    const driver = makeDriver({ send });

    await driver.initialize();
    await driver.whenIdle();
    await settle();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2]).toEqual(packet.message);
    const submission = await readDeliverySubmission(nodeFs, packet.packetId);
    expect(submission.kind).toBe('found');
    if (submission.kind !== 'found') throw new Error('unexpected submission');
    expect(submission.record.packetId).toBe(packet.packetId);
    const attempts = await readDeliveryAttempts(nodeFs, packet.packetId);
    expect(attempts.outcomes.map(o => o.result)).toEqual(['submitted']);

    await driver.runScanNow();
    await driver.whenIdle();
    expect(send).toHaveBeenCalledTimes(1);
    driver.requestStop();
  });

  it('retries from the timer without initialize or LLM, with 1s then 2s backoff', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const send = vi.fn()
      .mockRejectedValueOnce(new Error('first send failure'))
      .mockRejectedValueOnce(new Error('second send failure'))
      .mockResolvedValue(undefined);
    const driver = makeDriver({ send });

    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    const first = (await readDeliveryAttempts(nodeFs, packet.packetId)).outcomes[0];
    expect(first.result).toBe('failed');
    expect(Date.parse(first.nextAt!) - Date.parse(first.endedAt)).toBe(1_000);

    await clock.advance(999);
    expect(send).toHaveBeenCalledTimes(1);
    await clock.advance(1);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    const second = (await readDeliveryAttempts(nodeFs, packet.packetId)).outcomes[1];
    expect(Date.parse(second.nextAt!) - Date.parse(second.endedAt)).toBe(2_000);

    await clock.advance(2_000);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(3);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    driver.requestStop();
  });

  it('caps retry delay at 60s and never exhausts attempts', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const send = vi.fn(async () => { throw new Error('always fails'); });
    const driver = makeDriver({ send });
    await driver.initialize();
    await driver.whenIdle();
    await settle();

    const delays: number[] = [];
    for (let attempt = 1; attempt <= 8; attempt++) {
      const outcomes = (await readDeliveryAttempts(nodeFs, packet.packetId)).outcomes;
      const latest = outcomes[outcomes.length - 1];
      expect(latest.result).toBe('failed');
      delays.push(Date.parse(latest.nextAt!) - Date.parse(latest.endedAt));
      if (attempt === 8) break;
      await clock.advance(delays[delays.length - 1]);
      await driver.whenIdle();
      await settle();
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    expect(send).toHaveBeenCalledTimes(8);
    driver.requestStop();
  });

  it('retries only the acknowledgement when submission write fails, never resending', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const send = vi.fn(async () => undefined);
    const faulty = fsWithWriteFailure(nodeFs, p => p.endsWith('/submission.json'), 1);
    const driver = makeDriver({ fs: faulty.fs, send });

    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(driver.observe().pendingAck).toEqual([packet.packetId]);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('absent');

    await clock.advance(DELIVERY_ERROR_RECHECK_MS);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    expect(driver.observe().pendingAck).toEqual([]);
    driver.requestStop();
  });

  it('allows the same packet to be resent after restart when no submission fact exists', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const firstSend = vi.fn(async () => undefined);
    const faulty = fsWithWriteFailure(nodeFs, p => p.endsWith('/submission.json'), 1);
    const first = makeDriver({ fs: faulty.fs, send: firstSend });
    await first.initialize();
    await first.whenIdle();
    await settle();
    first.requestStop();

    const secondSend = vi.fn(async () => undefined);
    const second = makeDriver({ send: secondSend });
    await second.initialize();
    await second.whenIdle();
    await settle();
    expect(firstSend).toHaveBeenCalledTimes(1);
    expect(secondSend).toHaveBeenCalledTimes(1);
    expect(secondSend.mock.calls[0][2]).toEqual(packet.message);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    second.requestStop();
  });

  it('limits concurrent packets to three and starts the next when one settles', async () => {
    const packets = Array.from({ length: 4 }, (_, i) => makePacket(i + 1));
    for (const packet of packets) await publish(packet);
    const resolvers: Array<() => void> = [];
    const send = vi.fn(() => new Promise<void>(resolve => { resolvers.push(resolve); }));
    const driver = makeDriver({ send });

    await driver.initialize();
    await waitFor(() => send.mock.calls.length >= DELIVERY_MAX_CONCURRENT_PACKETS);
    expect(send).toHaveBeenCalledTimes(DELIVERY_MAX_CONCURRENT_PACKETS);

    resolvers[0]();
    await waitFor(() => driver.observe().active === 2);
    await clock.advance(0);
    await waitFor(() => send.mock.calls.length === 4);
    for (const resolve of resolvers.slice(1)) resolve();
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(4);
    driver.requestStop();
  });

  it('keeps a single in-flight attempt per packet', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const resolvers: Array<() => void> = [];
    const send = vi.fn(() => new Promise<void>(resolve => { resolvers.push(resolve); }));
    const driver = makeDriver({ send });

    await Promise.all([driver.initialize(), driver.initialize()]);
    await waitFor(() => send.mock.calls.length >= 1);
    expect(send).toHaveBeenCalledTimes(1);
    resolvers[0]();
    await driver.whenIdle();
    await driver.runScanNow();
    await driver.whenIdle();
    expect(send).toHaveBeenCalledTimes(1);
    driver.requestStop();
  });

  it('treats a corrupt packet scan as blocked with a 60s recheck, then sends after repair', async () => {
    const packet = makePacket(1);
    const badDir = path.join(clawDir, DELIVERY_PACKETS_DIR, packet.packetId);
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'packet.json'), '{ broken');
    const send = vi.fn(async () => undefined);
    const { audit, events } = makeAudit();
    const driver = makeDriver({ send, audit });

    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(events.some(([event]) => event === 'task_delivery_blocked')).toBe(true);
    expect(driver.observe().nextAttemptAt).not.toBeNull();

    fs.writeFileSync(path.join(badDir, 'packet.json'), JSON.stringify(packet, null, 2));
    await clock.advance(DELIVERY_ERROR_RECHECK_MS);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    driver.requestStop();
  });

  it('retains the delivery obligation when begin write fails and rechecks in 60s', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const send = vi.fn(async () => undefined);
    const faulty = fsWithWriteFailure(nodeFs, p => p.endsWith('/begin.json'), 1);
    const driver = makeDriver({ fs: faulty.fs, send });

    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('absent');

    await clock.advance(DELIVERY_ERROR_RECHECK_MS);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    driver.requestStop();
  });

  it('retains the obligation when outcome write fails after a send failure', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const send = vi.fn()
      .mockRejectedValueOnce(new Error('send failure'))
      .mockResolvedValue(undefined);
    const faulty = fsWithWriteFailure(nodeFs, p => p.endsWith('/outcome.json'), 1);
    const driver = makeDriver({ fs: faulty.fs, send });

    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(driver.observe().nextAttemptAt).not.toBeNull();

    await clock.advance(DELIVERY_ERROR_RECHECK_MS);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    driver.requestStop();
  });

  it('does not let an audit writer failure change delivery facts', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const send = vi.fn(async () => undefined);
    const { audit } = makeAudit(true);
    const driver = makeDriver({ send, audit });

    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    driver.requestStop();
  });

  it('projects nested causes, AggregateError members and cycles without throwing', () => {
    const inner = new Error('inner cause');
    const outer = Object.assign(new Error('outer'), {
      code: 'EIO',
      cause: inner,
      bigintField: BigInt(7),
      functionField: () => 1,
      undefinedField: undefined,
    });
    const aggregate = new AggregateError([new Error('member one'), { plain: true }], 'aggregate failure');
    const circular = new Error('circular cause');
    circular.cause = circular;

    const outerProjection = projectDeliveryError(outer);
    expect(outerProjection.message).toBe('outer');
    expect((outerProjection.cause as { message: string }).message).toBe('inner cause');
    expect(JSON.stringify(outerProjection)).toContain('bigint');
    expect(() => JSON.stringify(outerProjection)).not.toThrow();

    const aggregateProjection = projectDeliveryError(aggregate);
    expect(Array.isArray(aggregateProjection.errors)).toBe(true);
    expect(aggregateProjection.errors).toHaveLength(2);

    const circularProjection = projectDeliveryError(circular);
    expect(JSON.stringify(circularProjection)).toContain('circular');
  });

  it('records the original send error in the outcome evidence', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const failure = Object.assign(new Error('transport exploded'), { code: 'ECONNRESET' });
    const send = vi.fn(async () => { throw failure; });
    const driver = makeDriver({ send });
    await driver.initialize();
    await driver.whenIdle();
    await settle();

    const outcome = (await readDeliveryAttempts(nodeFs, packet.packetId)).outcomes[0];
    const error = outcome.error as { message: string; code: string };
    expect(error.message).toBe('transport exploded');
    expect(error.code).toBe('ECONNRESET');
    expect(fs.existsSync(path.join(clawDir, deliveryPacketPath(packet.packetId)))).toBe(true);
    driver.requestStop();
  });
});
