/**
 * Phase 2296 Step R4: per-packet retry deadlines survive wake/scan churn.
 *
 * Real NoFsyncFileSystem and real packet/attempt records. The scheduler is a dual
 * wall/monotonic clock: timers fire on the monotonic timeline, while persisted
 * `nextAt` values are wall-clock. No test calls runScanNow to prove normal timer
 * expiry; only the callbacks the driver registered are advanced.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { waitFor } from '../../helpers/wait-for.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { writeInboxAsync } from '../../../src/foundation/messaging/index.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import { buildDeliveryInboxMessage } from '../../../src/core/async-task-system/delivery-message.js';
import {
  publishDeliveryPacket,
  type DeliveryPacket,
} from '../../../src/core/async-task-system/delivery-packet-store.js';
import {
  createDeliveryDriver,
  DELIVERY_ERROR_RECHECK_MS,
  type DeliveryDriver,
} from '../../../src/core/async-task-system/delivery-driver.js';
import {
  deliveryPacketSha256,
  readDeliveryAttempts,
  readDeliverySubmission,
  writeDeliveryBegin,
  writeDeliveryOutcome,
} from '../../../src/core/async-task-system/delivery-attempt-store.js';

const WALL_ORIGIN = Date.parse('2026-12-02T06:00:00.000Z');

class DualClock {
  wallMs = WALL_ORIGIN;
  monoMs = 0;
  private seq = 0;
  private readonly timers = new Map<number, { callback: () => void; atMono: number }>();

  now = (): number => this.wallMs;
  mono = (): number => this.monoMs;

  setTimeoutFn = (callback: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { callback, atMono: this.monoMs + Math.max(0, ms) });
    return id;
  };

  clearTimeoutFn = (timer: unknown): void => {
    this.timers.delete(timer as number);
  };

  pendingTimers(): number {
    return this.timers.size;
  }

  async drainCurrent(idle: () => Promise<void>): Promise<void> {
    // Real IO may register a zero-delay continuation after advanceMono returns.
    // Observe the driver, then consume every actually registered due callback.
    for (;;) {
      await idle();
      if (![...this.timers.values()].some(timer => timer.atMono <= this.monoMs)) return;
      await this.advanceMono(0);
    }
  }

  jumpWall(ms: number): void {
    this.wallMs += ms;
  }

  async advanceMono(ms: number): Promise<void> {
    const target = this.monoMs + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.atMono <= target)
        .sort((a, b) => a[1].atMono - b[1].atMono);
      if (due.length === 0) break;
      const [id, timer] = due[0];
      this.timers.delete(id);
      const delta = timer.atMono - this.monoMs;
      this.monoMs = timer.atMono;
      this.wallMs += delta;
      timer.callback();
      await settle();
    }
    const delta = target - this.monoMs;
    this.monoMs = target;
    this.wallMs += delta;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
}

function makeAudit(): { audit: AuditLog; events: Array<[string, ...string[]]> } {
  const events: Array<[string, ...string[]]> = [];
  const audit: AuditLog = {
    write: (event: string, ...cols: Array<string | number>) => {
      events.push([event, ...cols.map(String)]);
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

function makePacket(n: number): DeliveryPacket {
  const packetId = uuidFor(n);
  const createdAt = new Date(WALL_ORIGIN + n * 1000).toISOString();
  const taskId = makeFullTaskId(uuidFor(1000 + n));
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
      content: '{"schema_version":2}',
    }),
  };
}

function proxyFs(inner: FileSystem, overrides: {
  writeAtomic?: (p: string, content: string) => Promise<unknown>;
  list?: (p: string, opts?: { includeDirs?: boolean }) => Promise<unknown>;
}): FileSystem {
  return new Proxy(inner, {
    get(target, prop) {
      const override = overrides[prop as keyof typeof overrides];
      if (override !== undefined) {
        return (...args: unknown[]) => override(args[0] as string, args[1] as never);
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as FileSystem;
}

function errorWith(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe('Phase 2296 Step R4: delivery retry deadlines', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;
  let clock: DualClock;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-delivery-deadline-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
    clock = new DualClock();
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  async function publish(packet: DeliveryPacket): Promise<void> {
    await publishDeliveryPacket(nodeFs, packet);
  }

  function makeDriver(opts: {
    fsImpl?: FileSystem;
    send?: (fs: FileSystem, root: string, msg: import('../../../src/foundation/messaging/index.js').InboxMessage, audit: AuditLog) => Promise<void>;
    audit?: AuditLog;
    heldWork?: { begin(ref: string): () => void };
    retryPendingCompletions?: () => Promise<void>;
    maxConcurrentPackets?: number;
  } = {}): DeliveryDriver {
    return createDeliveryDriver({
      fs: opts.fsImpl ?? nodeFs,
      auditWriter: opts.audit ?? makeAudit().audit,
      writeInboxAsync: opts.send ?? (async () => undefined),
      now: clock.now,
      monotonicNow: clock.mono,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      heldWork: opts.heldWork,
      retryPendingCompletions: opts.retryPendingCompletions,
      maxConcurrentPackets: opts.maxConcurrentPackets,
    });
  }

  function isBegin(p: string, packet: DeliveryPacket): boolean {
    return p.includes(`/delivery-packets/${packet.packetId}/attempts/`) && p.endsWith('/begin.json');
  }

  it('R4-01: begin EIO holds the packet to 60000ms while wakes and a normal packet continue', async () => {
    const bad = makePacket(1);
    const good = makePacket(2);
    await publish(bad);
    await publish(good);
    let beginAttempts = 0;
    const faulty = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (isBegin(p, bad)) {
          beginAttempts += 1;
          if (beginAttempts === 1) throw errorWith('EIO', 'injected begin failure');
        }
        return nodeFs.writeAtomic(p, content);
      },
    });
    const send = vi.fn(async (fsImpl: FileSystem, root: string, msg: import('../../../src/foundation/messaging/index.js').InboxMessage, audit: AuditLog) => {
      await writeInboxAsync(fsImpl, root, msg, audit);
    });
    const driver = makeDriver({ fsImpl: faulty, send });

    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(beginAttempts).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(driver.observe().nextAttemptAt).not.toBeNull();

    for (let i = 0; i < 5; i++) {
      driver.wake();
      await settle();
    }
    await clock.advanceMono(59_999);
    await driver.whenIdle();
    await settle();
    expect(beginAttempts).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);

    await clock.advanceMono(1);
    await driver.whenIdle();
    await settle();
    expect(beginAttempts).toBe(2);
    expect(send).toHaveBeenCalledTimes(2);
    driver.requestStop();
  });

  it('R4-02: limited/unknown/no receipt never send and keep the begin failure evidence', async () => {
    const variants: Array<[string, (written: Awaited<ReturnType<FileSystem['writeAtomic']>>) => unknown]> = [
      ['limited', written => ({ kind: 'committed_platform_limited', error: errorWith('EIO', 'limited') })],
      ['unknown', written => ({ kind: 'committed_durability_unknown', error: errorWith('EIO', 'unknown') })],
      ['no-receipt', () => undefined],
    ];
    for (let index = 0; index < variants.length; index++) {
      const [name, receiptFor] = variants[index];
      const packet = makePacket(20 + index);
      await publish(packet);
      let beginAttempts = 0;
      const faulty = proxyFs(nodeFs, {
        writeAtomic: async (p, content) => {
          if (isBegin(p, packet)) {
            beginAttempts += 1;
            if (beginAttempts === 1) {
              const written = await nodeFs.writeAtomic(p, content);
              return receiptFor(written);
            }
          }
          return nodeFs.writeAtomic(p, content);
        },
      });
      const send = vi.fn(async () => undefined);
      const driver = makeDriver({ fsImpl: faulty, send });
      await driver.initialize();
      await driver.whenIdle();
      await settle();
      expect(beginAttempts, name).toBe(1);
      expect(send, name).not.toHaveBeenCalled();
      // The bytes are visible; only a fully durable receipt would admit a send.
      const attemptDirs = fs.readdirSync(path.join(clawDir, 'tasks/queues/results/delivery-packets', packet.packetId, 'attempts'));
      expect(attemptDirs.length, name).toBe(1);
      expect(
        fs.existsSync(path.join(
          clawDir,
          'tasks/queues/results/delivery-packets',
          packet.packetId,
          'attempts',
          attemptDirs[0],
          'begin.json',
        )),
        name,
      ).toBe(true);
      const attempts = await readDeliveryAttempts(nodeFs, packet.packetId);
      expect(attempts.outcomes[0]?.result, name).toBe('failed');
      const evidence = JSON.stringify(attempts.outcomes[0]?.error);
      expect(evidence, name).toContain('write_receipt');
      if (name === 'no-receipt') expect(evidence).toContain('no AtomicWriteResult receipt');
      else expect(evidence).toContain(`committed_${name === 'limited' ? 'platform_limited' : 'durability_unknown'}`);
      expect(driver.observe().nextAttemptAt, name).not.toBeNull();
      await clock.advanceMono(DELIVERY_ERROR_RECHECK_MS);
      await driver.whenIdle();
      await settle();
      expect(send, name).toHaveBeenCalledTimes(1);
      driver.requestStop();
    }
  });

  it('R4-03: send rejection plus outcome failure keeps both errors and the same-process 60s gate', async () => {
    const packet = makePacket(31);
    await publish(packet);
    const { audit, events } = makeAudit();
    let outcomeAttempts = 0;
    const faulty = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (p.endsWith('/outcome.json')) {
          outcomeAttempts += 1;
          throw errorWith('EIO', 'injected outcome failure');
        }
        return nodeFs.writeAtomic(p, content);
      },
    });
    const send = vi.fn(async () => { throw errorWith('ECONNRESET', 'send exploded'); });
    const driver = makeDriver({ fsImpl: faulty, send, audit });

    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(outcomeAttempts).toBe(1);
    expect(driver.observe().nextAttemptAt).not.toBeNull();
    const pair = events.find(([event, ...cols]) =>
      event === 'task_delivery_blocked' && cols.some(col => col.startsWith('stage=send_and_outcome_write')));
    expect(pair).toBeDefined();
    expect(pair!.join(' ')).toContain('send exploded');
    expect(pair!.join(' ')).toContain('injected outcome failure');

    for (let i = 0; i < 5; i++) {
      driver.wake();
      await settle();
    }
    await clock.advanceMono(59_999);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);

    await clock.advanceMono(1);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(outcomeAttempts).toBe(2);
    driver.requestStop();
  });

  it('R4-04: submission failure retries only ack, never resends, and a fresh process may resend', async () => {
    const packet = makePacket(41);
    await publish(packet);
    let submissionFailures = 2;
    const faulty = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (p.endsWith('/submission.json') && submissionFailures > 0) {
          submissionFailures -= 1;
          throw errorWith('EIO', 'submission write failed');
        }
        return nodeFs.writeAtomic(p, content);
      },
    });
    const send = vi.fn(async (fsImpl: FileSystem, root: string, msg: import('../../../src/foundation/messaging/index.js').InboxMessage, audit: AuditLog) => {
      await writeInboxAsync(fsImpl, root, msg, audit);
    });
    const driver = makeDriver({ fsImpl: faulty, send });
    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(driver.observe().pendingAck).toEqual([packet.packetId]);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('absent');

    for (let i = 0; i < 4; i++) {
      driver.wake();
      await settle();
    }
    await clock.advanceMono(59_999);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);

    await clock.advanceMono(1);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(driver.observe().pendingAck).toEqual([packet.packetId]);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('absent');

    await clock.advanceMono(DELIVERY_ERROR_RECHECK_MS);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    expect(driver.observe().pendingAck).toEqual([]);
    const pending = fs.readdirSync(path.join(clawDir, 'inbox/pending'));
    expect(pending).toHaveLength(1);
    driver.requestStop();

    // Fresh process, no durable submission fact: the same packet bytes are
    // allowed to be submitted again (at-least-once window).
    const secondPacket = makePacket(42);
    await publish(secondPacket);
    let failAlways = true;
    const firstFaulty = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (p.endsWith('/submission.json') && failAlways) throw errorWith('EIO', 'submission write failed');
        return nodeFs.writeAtomic(p, content);
      },
    });
    const firstSend = vi.fn(async (fsImpl: FileSystem, root: string, msg: import('../../../src/foundation/messaging/index.js').InboxMessage, audit: AuditLog) => {
      await writeInboxAsync(fsImpl, root, msg, audit);
    });
    const first = makeDriver({ fsImpl: firstFaulty, send: firstSend });
    await first.initialize();
    await first.whenIdle();
    await settle();
    expect(firstSend).toHaveBeenCalledTimes(1);
    first.requestStop();
    failAlways = false;

    const secondSend = vi.fn(async (fsImpl: FileSystem, root: string, msg: import('../../../src/foundation/messaging/index.js').InboxMessage, audit: AuditLog) => {
      await writeInboxAsync(fsImpl, root, msg, audit);
    });
    const second = makeDriver({ send: secondSend });
    await second.initialize();
    await second.whenIdle();
    await settle();
    expect(secondSend).toHaveBeenCalledTimes(1);
    expect((await readDeliverySubmission(nodeFs, secondPacket.packetId)).kind).toBe('found');
    second.requestStop();
  });

  it('R4-05: persisted wall due is converted once; wall rollback/forward cannot move the monotonic gate', async () => {
    const rollback = makePacket(51);
    await publish(rollback);
    await seedFailedOutcome(rollback, clock.wallMs + 60_000);
    const send = vi.fn(async () => undefined);
    const driver = makeDriver({ send });
    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(send).not.toHaveBeenCalled();

    clock.jumpWall(-30_000);
    for (let i = 0; i < 4; i++) {
      driver.wake();
      await settle();
    }
    await clock.advanceMono(59_999);
    await driver.whenIdle();
    await settle();
    expect(send, 'rollback must not retry early').not.toHaveBeenCalled();
    await clock.advanceMono(1);
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    driver.requestStop();

    const forward = makePacket(52);
    await publish(forward);
    await seedFailedOutcome(forward, clock.wallMs + 60_000);
    const forwardSend = vi.fn(async () => undefined);
    const forwardDriver = makeDriver({ send: forwardSend });
    await forwardDriver.initialize();
    await forwardDriver.whenIdle();
    await settle();
    clock.jumpWall(120_000);
    forwardDriver.wake();
    await settle();
    await clock.advanceMono(59_999);
    await forwardDriver.whenIdle();
    await settle();
    expect(forwardSend, 'forward jump must not shorten the gate').not.toHaveBeenCalled();
    await clock.advanceMono(1);
    await forwardDriver.whenIdle();
    await settle();
    expect(forwardSend).toHaveBeenCalledTimes(1);
    forwardDriver.requestStop();
  });

  it('R4-06: a failed packet keeps its gate while a newly arrived packet uses the freed slot', async () => {
    const packets = [makePacket(61), makePacket(62), makePacket(63)];
    for (const packet of packets) await publish(packet);
    const resolvers: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
    let active = 0;
    let maxActive = 0;
    const send = vi.fn(() => new Promise<void>((resolve, reject) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      resolvers.push({
        resolve: () => { active -= 1; resolve(); },
        reject: (error: Error) => { active -= 1; reject(error); },
      });
    }));
    const driver = makeDriver({ send });
    await driver.initialize();
    await waitFor(() => send.mock.calls.length === 3);

    resolvers[0].reject(errorWith('ECONNRESET', 'one packet failed'));
    await waitFor(() => driver.observe().active === 2);
    await settle();
    const arrived = makePacket(64);
    await publish(arrived);
    driver.wake();
    await clock.advanceMono(0);
    await waitFor(() => send.mock.calls.length === 4);
    expect(maxActive).toBe(3);
    expect(driver.observe().active).toBeLessThanOrEqual(3);

    await clock.advanceMono(999);
    await settle();
    expect(send, 'failed packet must still honor its 1s gate').toHaveBeenCalledTimes(4);

    resolvers[1].resolve();
    resolvers[2].resolve();
    resolvers[3].resolve();
    await driver.whenIdle();
    await settle();
    await clock.advanceMono(1);
    await waitFor(() => send.mock.calls.length === 5);
    resolvers[4].resolve();
    await driver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(5);
    expect(maxActive).toBeLessThanOrEqual(3);
    driver.requestStop();
  });

  it('R4-07: scan and completion-retry failures recheck in 60s; one corrupt packet does not block valid packets', async () => {
    const good = makePacket(71);
    await publish(good);
    let failList = true;
    let listAttempts = 0;
    const scanFaulty = proxyFs(nodeFs, {
      list: async (p: string) => {
        if (p.endsWith('delivery-packets') && failList) {
          listAttempts += 1;
          throw errorWith('EIO', 'packet scan failed');
        }
        return nodeFs.list(p, { includeDirs: true });
      },
    });
    const send = vi.fn(async () => undefined);
    const scanDriver = makeDriver({ fsImpl: scanFaulty, send });
    await scanDriver.initialize();
    await scanDriver.whenIdle();
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(scanDriver.observe().nextAttemptAt).not.toBeNull();
    scanDriver.wake();
    await clock.advanceMono(0);
    await clock.drainCurrent(() => scanDriver.whenIdle());
    expect(listAttempts).toBe(1);
    await clock.advanceMono(59_999);
    expect(send).not.toHaveBeenCalled();
    failList = false;
    await clock.advanceMono(1);
    await scanDriver.whenIdle();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    scanDriver.requestStop();

    let completionRetries = 0;
    const retryDriver = makeDriver({
      send: vi.fn(async () => undefined),
      retryPendingCompletions: async () => {
        completionRetries += 1;
        if (completionRetries === 1) throw errorWith('EIO', 'completion retry failed');
      },
    });
    const retryPacket = makePacket(72);
    await publish(retryPacket);
    await retryDriver.initialize();
    await retryDriver.whenIdle();
    await settle();
    expect(completionRetries).toBe(1);
    expect(retryDriver.observe().nextAttemptAt).not.toBeNull();
    await clock.advanceMono(59_999);
    expect(completionRetries).toBe(1);
    await clock.advanceMono(1);
    await retryDriver.whenIdle();
    await clock.drainCurrent(() => retryDriver.whenIdle());
    expect(completionRetries).toBe(2);
    retryDriver.requestStop();

    const valid = makePacket(73);
    await publish(valid);
    const badDir = path.join(clawDir, 'tasks/queues/results/delivery-packets', uuidFor(74));
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'packet.json'), '{ broken');
    const isolatedSend = vi.fn(async () => undefined);
    const isolated = makeDriver({ send: isolatedSend });
    await isolated.initialize();
    await isolated.whenIdle();
    await settle();
    expect(isolatedSend).toHaveBeenCalledTimes(1);
    expect(isolated.observe().nextAttemptAt).not.toBeNull();
    isolated.requestStop();
  });

  it('R4-08: stop during scan/ack keeps late work observable and arms no new timer', async () => {
    const packet = makePacket(81);
    await publish(packet);
    let releaseScan!: () => void;
    let scanEntered!: () => void;
    const scanGate = new Promise<void>(resolve => { releaseScan = resolve; });
    const entered = new Promise<void>(resolve => { scanEntered = resolve; });
    const { audit, events } = makeAudit();
    const scanDriver = makeDriver({
      audit,
      retryPendingCompletions: async () => {
        scanEntered();
        await scanGate;
        throw errorWith('EIO', 'late completion retry failure');
      },
    });
    const init = scanDriver.initialize();
    await entered;
    scanDriver.requestStop();
    expect(scanDriver.observe().scanning).toBe(true);
    expect(scanDriver.observe().nextAttemptAt).toBeNull();
    releaseScan();
    await init;
    await scanDriver.whenIdle();
    await settle();
    expect(events.some(([event, ...cols]) =>
      event === 'task_delivery_blocked' && cols.join(' ').includes('late completion retry failure'))).toBe(true);
    expect(scanDriver.observe().nextAttemptAt).toBeNull();

    const ackPacket = makePacket(82);
    await publish(ackPacket);
    let submissionWrites = 0;
    let releaseAck!: () => void;
    let ackEntered!: () => void;
    const ackGate = new Promise<void>(resolve => { releaseAck = resolve; });
    const ackEnteredPromise = new Promise<void>(resolve => { ackEntered = resolve; });
    const ackFaulty = proxyFs(nodeFs, {
      writeAtomic: async (p, content) => {
        if (p.endsWith('/submission.json') && p.includes(ackPacket.packetId)) {
          submissionWrites += 1;
          if (submissionWrites === 1) throw errorWith('EIO', 'first submission write failed');
          ackEntered();
          await ackGate;
          throw errorWith('EIO', 'late ack failure');
        }
        return nodeFs.writeAtomic(p, content);
      },
    });
    const ackSend = vi.fn(async () => undefined);
    const ackDriver = makeDriver({ fsImpl: ackFaulty, send: ackSend, audit });
    await ackDriver.initialize();
    await ackDriver.whenIdle();
    await settle();
    expect(ackDriver.observe().pendingAck).toEqual([ackPacket.packetId]);
    await clock.advanceMono(DELIVERY_ERROR_RECHECK_MS);
    await ackEnteredPromise;
    ackDriver.requestStop();
    expect(ackDriver.observe().active).toBe(1);
    releaseAck();
    await ackDriver.whenIdle();
    await settle();
    expect(ackSend.mock.calls.filter(call => call[2].id === ackPacket.message.id)).toHaveLength(1);
    expect(ackDriver.observe().nextAttemptAt).toBeNull();
    expect(events.some(([event, ...cols]) =>
      event === 'task_delivery_blocked' && cols.join(' ').includes('late ack failure'))).toBe(true);
    ackDriver.requestStop();
  });

  async function seedFailedOutcome(packet: DeliveryPacket, nextAtMs: number): Promise<void> {
    await writeDeliveryBegin(nodeFs, {
      version: 1,
      packetId: packet.packetId,
      packetSha256: deliveryPacketSha256(packet),
      attemptId: uuidFor(9000 + Number(packet.packetId.slice(0, 2))),
      operation: 'send',
      startedAt: new Date(clock.wallMs).toISOString(),
    });
    await writeDeliveryOutcome(nodeFs, {
      version: 1,
      packetId: packet.packetId,
      attemptId: uuidFor(9000 + Number(packet.packetId.slice(0, 2))),
      operation: 'send',
      endedAt: new Date(clock.wallMs).toISOString(),
      nextAt: new Date(nextAtMs).toISOString(),
      result: 'failed',
      error: { message: 'prior failure' },
    });
  }
});
