/**
 * Phase 2296 Step E: delivery shutdown/lifecycle behavior.
 *
 * Started sends/acks remain active until they settle; stop closes admission and
 * clears the timer but never claims the work stopped. Pending retries are
 * durable recovery references, not work that shutdown must finish.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { waitFor } from '../../helpers/wait-for.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { makeTaskSystemDeps } from '../../helpers/task-system.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import {
  buildDeliveryInboxMessage,
} from '../../../src/core/async-task-system/delivery-message.js';
import {
  publishDeliveryPacket,
  type DeliveryPacket,
} from '../../../src/core/async-task-system/delivery-packet-store.js';
import {
  createDeliveryDriver,
  type DeliveryDriver,
} from '../../../src/core/async-task-system/delivery-driver.js';

const IMMEDIATE_SHUTDOWN_OBSERVATION_MS = 0;
const RETRY_BACKOFF_WINDOW_MS = 500;
const RETRY_DUE_ADVANCE_MS = 600;
import {
  deliveryPacketSha256,
  readDeliverySubmission,
  writeDeliveryBegin,
  writeDeliveryOutcome,
} from '../../../src/core/async-task-system/delivery-attempt-store.js';

function makeAudit(): AuditLog {
  return {
    write: () => { /* no-op */ },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
}

function uuidFor(n: number): string {
  return `${n.toString(16).padStart(8, '0')}-e29b-41d4-a716-${n.toString(16).padStart(12, '0')}`;
}

function makePacket(n: number): DeliveryPacket {
  const packetId = uuidFor(n);
  const createdAt = new Date(Date.parse('2026-12-02T00:00:00.000Z') + n * 1000).toISOString();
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
      content: '{}',
    }),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
}

describe('Phase 2296 Step E: delivery shutdown and lifecycle', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-delivery-shutdown-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  async function publish(packet: DeliveryPacket): Promise<void> {
    await publishDeliveryPacket(nodeFs, packet);
  }

  function makeDriver(opts: {
    send?: (fs: FileSystem, root: string, msg: import('../../../src/foundation/messaging/index.js').InboxMessage, audit: AuditLog) => Promise<void>;
    heldWork?: { begin(ref: string): () => void };
    retryPendingCompletions?: () => Promise<void>;
    audit?: AuditLog;
    now?: () => number;
    monotonicNow?: () => number;
  } = {}): DeliveryDriver {
    return createDeliveryDriver({
      fs: nodeFs,
      auditWriter: opts.audit ?? makeAudit(),
      writeInboxAsync: opts.send ?? vi.fn(async () => undefined),
      heldWork: opts.heldWork,
      retryPendingCompletions: opts.retryPendingCompletions,
      now: opts.now,
      monotonicNow: opts.monotonicNow,
    });
  }

  it('stop during a pending scan releases the existing idle waiter when scan IO ends', async () => {
    let entered!: () => void; let release!: () => void;
    const scanning = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const driver = createDeliveryDriver({ fs: nodeFs, auditWriter: makeAudit(),
      retryPendingCompletions: async () => { entered(); await gate; } });
    const initializing = driver.initialize();
    await scanning;
    driver.requestStop();
    let idle = false;
    const waiting = driver.whenIdle().then(() => { idle = true; });
    await Promise.resolve(); expect(idle).toBe(false);
    release(); await initializing; await waiting;
    expect(driver.observe()).toMatchObject({ stopped: true, scanning: false, active: 0 });
  });

  it('closes admission, clears the timer and keeps an in-flight send active until it settles', async () => {
    const packet = makePacket(1);
    await publish(packet);
    let resolveSend!: () => void;
    const send = vi.fn(() => new Promise<void>(resolve => { resolveSend = resolve; }));
    const driver = makeDriver({ send });
    await driver.initialize();
    await waitFor(() => send.mock.calls.length === 1);
    expect(driver.observe().active).toBe(1);

    driver.requestStop();
    const stopped = driver.observe();
    expect(stopped.stopped).toBe(true);
    expect(stopped.nextAttemptAt).toBeNull();
    expect(stopped.active).toBe(1);
    expect(stopped.inFlight).toEqual([packet.packetId]);

    resolveSend();
    await driver.whenIdle();
    await settle();
    expect(driver.observe().active).toBe(0);
    // Late settlement still writes the durable confirmation.
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
  });

  it('does not report a never-settling send as stopped', async () => {
    const packet = makePacket(1);
    await publish(packet);
    let resolveSend!: () => void;
    const send = vi.fn(() => new Promise<void>(resolve => { resolveSend = resolve; }));
    const driver = makeDriver({ send });
    await driver.initialize();
    await waitFor(() => send.mock.calls.length === 1);
    driver.requestStop();

    let idle = false;
    const idleP = driver.whenIdle().then(() => { idle = true; });
    try {
      await settle();
      expect(idle).toBe(false);
      expect(driver.observe().active).toBe(1);
      expect(driver.observe().stopped).toBe(true);
    } finally {
      resolveSend();
      await idleP;
    }
  });

  it('treats a pure backoff packet as a durable recovery reference across stop/restart', async () => {
    let nowMs = Date.parse('2026-12-02T00:00:02.000Z');
    const clock = () => nowMs;
    const packet = makePacket(1);
    await publish(packet);
    await writeDeliveryBegin(nodeFs, {
      version: 1,
      packetId: packet.packetId,
      packetSha256: deliveryPacketSha256(packet),
      attemptId: uuidFor(5001),
      operation: 'send',
      startedAt: '2026-12-02T00:00:00.000Z',
    });
    await writeDeliveryOutcome(nodeFs, {
      version: 1,
      packetId: packet.packetId,
      attemptId: uuidFor(5001),
      endedAt: '2026-12-02T00:00:01.000Z',
      nextAt: new Date(nowMs + RETRY_BACKOFF_WINDOW_MS).toISOString(),
      result: 'failed',
      error: { message: 'prior transport failure' },
    });

    const firstSend = vi.fn(async () => undefined);
    const first = makeDriver({ send: firstSend, now: clock, monotonicNow: clock });
    await first.initialize();
    await settle();
    first.requestStop();
    expect(firstSend).not.toHaveBeenCalled();

    // The persisted nextAttemptAt is the recovery reference; once due, a fresh
    // driver must retry the same packet without any in-memory state.
    nowMs += RETRY_DUE_ADVANCE_MS;
    const secondSend = vi.fn(async () => undefined);
    const second = makeDriver({ send: secondSend, now: clock, monotonicNow: clock });
    await second.initialize();
    await second.whenIdle();
    await settle();
    expect(secondSend).toHaveBeenCalledTimes(1);
    expect((await readDeliverySubmission(nodeFs, packet.packetId)).kind).toBe('found');
    second.requestStop();
  });

  it('registers send/ack work through the held-work hook and releases on settle', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const refs: string[] = [];
    let resolveSend!: () => void;
    const send = vi.fn(() => new Promise<void>(resolve => { resolveSend = resolve; }));
    const driver = makeDriver({
      send,
      heldWork: {
        begin(ref) {
          refs.push(`begin:${ref}`);
          return () => refs.push(`end:${ref}`);
        },
      },
    });
    await driver.initialize();
    await waitFor(() => send.mock.calls.length === 1);
    expect(refs).toEqual([`begin:delivery:${packet.packetId}`]);
    resolveSend();
    await driver.whenIdle();
    await settle();
    expect(refs).toEqual([
      `begin:delivery:${packet.packetId}`,
      `end:delivery:${packet.packetId}`,
    ]);
    driver.requestStop();
  });

  it('retains a scan error and schedules a 60s recheck without blocking packet sends', async () => {
    const packet = makePacket(1);
    await publish(packet);
    const send = vi.fn(async () => undefined);
    const audit = makeAudit();
    const events: string[] = [];
    const captured: AuditLog = {
      ...audit,
      write: (event: string) => { events.push(event); },
    };
    const driver = makeDriver({
      send,
      audit: captured,
      retryPendingCompletions: async () => { throw new Error('completion retry scan failed'); },
    });
    await driver.initialize();
    await driver.whenIdle();
    await settle();
    expect(events).toContain('task_delivery_blocked');
    expect(send).toHaveBeenCalledTimes(1);
    // A wake-triggered scan may be between disarm and re-arm; wait for the
    // actual 60s recheck instead of sampling the transient null.
    await waitFor(() => driver.observe().nextAttemptAt !== null);
    driver.requestStop();
  });
});

describe('Phase 2296 Step E: system delivery-driver lifecycle', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-delivery-lifecycle-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
    fs.mkdirSync(clawDir, { recursive: true });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function makeSystem(writeInboxAsync?: import('../../../src/core/async-task-system/result-delivery-types.js').WriteInboxAsync): AsyncTaskSystem {
    return new AsyncTaskSystem(clawDir, nodeFs, {
      auditWriter: makeAudit(), shortIdIndex: new InMemoryShortIdIndex(),
      ...makeTaskSystemDeps(undefined, nodeFs, clawDir), writeInboxAsync,
    });
  }

  it('initializes the actual driver and closes it on shutdown', async () => {
    const send = vi.fn(async () => undefined);
    await publishDeliveryPacket(nodeFs, makePacket(90));
    const system = makeSystem(send);
    await system.initialize();
    await waitFor(() => send.mock.calls.length === 1);
    expect((await system.shutdown(1_000)).kind).toBe('converged');
    await publishDeliveryPacket(nodeFs, makePacket(91));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('observes an actual in-flight delivery until its lower IO settles', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn(() => blocked);
    const packet = makePacket(92);
    await publishDeliveryPacket(nodeFs, packet);
    const system = makeSystem(send);
    await system.initialize();
    await waitFor(() => send.mock.calls.length === 1);
    const handle = system.requestShutdown();
    try {
      expect((await system.shutdown(IMMEDIATE_SHUTDOWN_OBSERVATION_MS)).kind).toBe('timed_out');
      expect(handle.snapshot().pending).toContain(`delivery:${packet.packetId}`);
    } finally { release(); }
    expect((await handle.completion).work).toBe('quiesced');
  });
});
