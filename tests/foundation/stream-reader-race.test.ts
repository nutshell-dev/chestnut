import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  appendFileSync as nativeAppend,
  writeFileSync as nativeWrite,
  unlinkSync as nativeUnlink,
} from 'node:fs';
import { join as nativeJoin } from 'node:path';

import {
  createStreamReader,
  STREAM_FILE,
  type StreamReader,
  type StreamEvent,
} from '../../src/foundation/stream/index.js';
import { NodeFileSystem, type FileSystem } from '../../src/foundation/fs/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../src/foundation/audit/index.js';
import { createAuditReader } from '../../src/foundation/audit/reader.js';
import { STREAM_AUDIT_EVENTS } from '../../src/foundation/stream/audit-events.js';
import type { WatchEvent, WatcherFactory } from '../../src/foundation/file-watcher/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';

type AuditTuple = [string, ...string[]];

function createControlledWatcher() {
  const callbacks: ((ev: WatchEvent) => void)[] = [];
  const readyCallbacks: (() => void)[] = [];
  let closeCalls = 0;

  const factory: WatcherFactory = (watchedPath, cb, opts) => {
    callbacks.push(cb);
    if (opts?.onReady) readyCallbacks.push(opts.onReady);
    return {
      close: async () => {
        closeCalls++;
      },
      isActive: () => true,
      getPath: () => watchedPath,
    };
  };

  return {
    factory,
    get closeCalls() {
      return closeCalls;
    },
    async notify(ev: WatchEvent, subscription = callbacks.length - 1): Promise<void> {
      const callback = callbacks[subscription];
      if (!callback) throw new Error('watcher callback not registered');
      await callback(ev);
    },
    ready(subscription = readyCallbacks.length - 1): void {
      const onReady = readyCallbacks[subscription];
      if (!onReady) throw new Error('watcher onReady not registered');
      onReady();
    },
  };
}

describe('StreamReader readIncrement async race (phase 876 new.P1.4)', () => {
  let dataDir: string;
  let auditDir: string;
  let baseFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: StreamReader | null = null;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('stream-race-data-');
    auditDir = await createTrackedTempDir('stream-race-audit-');
    baseFs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
  });

  afterEach(async () => {
    try {
      if (reader) {
        await reader.stop();
        reader = null;
      }
    } finally {
      try {
        const outcome = await audit.disposeWithOutcome();
        expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
      } finally {
        await cleanupTempDir(dataDir);
        await cleanupTempDir(auditDir);
      }
    }
  });

  async function readAudit(): Promise<AuditTuple[]> {
    const auditReader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const rows: AuditTuple[] = [];
      for await (const rec of auditReader.read()) {
        rows.push([rec.type, ...rec.cols]);
      }
      return rows;
    } finally {
      auditReader.close();
    }
  }

  function streamAbsPath(): string {
    return nativeJoin(dataDir, STREAM_FILE);
  }

  function createReadTracker() {
    let activeReads = 0;
    let maxActiveReads = 0;
    let readCalls = 0;

    const fs: FileSystem = Object.assign(Object.create(baseFs) as NodeFileSystem, {
      readBytesSync: (rel: string, start: number, end: number): Uint8Array => {
        activeReads++;
        maxActiveReads = Math.max(maxActiveReads, activeReads);
        readCalls++;
        try {
          return baseFs.readBytesSync(rel, start, end);
        } finally {
          activeReads--;
        }
      },
    });

    return {
      fs,
      get maxActiveReads() {
        return maxActiveReads;
      },
      get readCalls() {
        return readCalls;
      },
    };
  }

  function appendJsonLines(events: StreamEvent[]): void {
    nativeAppend(
      streamAbsPath(),
      events.map(e => JSON.stringify(e)).join('\n') + '\n',
      'utf-8',
    );
  }

  it('有效事件处理中并发通知合并与读取串行，按序精确各交付一次', async () => {
    // @verifies Stream-DRAIN-SERIAL
    // @verifies Stream-SUBSCRIPTION-DELIVERY
    baseFs.writeAtomicSync(STREAM_FILE, '');
    const tracker = createReadTracker();
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    const nestedPromises: Promise<void>[] = [];

    const evt1: StreamEvent = { ts: 1, type: 'first' };
    const evt2: StreamEvent = { ts: 2, type: 'second' };
    const evt3: StreamEvent = { ts: 3, type: 'third' };

    const r = createStreamReader(tracker.fs, STREAM_FILE, (ev) => {
      delivered.push(ev);
      if (ev.ts === evt1.ts && nestedPromises.length === 0) {
        appendJsonLines([evt2, evt3]);
        for (let i = 0; i < 3; i++) {
          nestedPromises.push(ctl.notify({ type: 'change', path: STREAM_FILE }));
        }
      }
    }, audit, { createWatcher: ctl.factory });
    reader = r;
    r.start();

    appendJsonLines([evt1]);
    const firstPromise = ctl.notify({ type: 'change', path: STREAM_FILE });
    await Promise.all([firstPromise, ...nestedPromises]);

    expect(nestedPromises).toHaveLength(3);
    expect(tracker.maxActiveReads).toBe(1);
    expect(delivered).toEqual([evt1, evt2, evt3]);
    expect((await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED)).toHaveLength(0);
  });

  it('解析失败 await 挂起点期间并发通知合并，合并后一次 drain 读完追加事件', async () => {
    // @verifies Stream-DRAIN-SERIAL
    // @verifies Stream-SUBSCRIPTION-DELIVERY
    baseFs.writeAtomicSync(STREAM_FILE, '');
    const tracker = createReadTracker();
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    const r = createStreamReader(tracker.fs, STREAM_FILE, e => delivered.push(e), audit, {
      createWatcher: ctl.factory,
    });
    reader = r;
    r.start();

    nativeAppend(streamAbsPath(), '{bad\n', 'utf-8');
    const p1 = ctl.notify({ type: 'change', path: STREAM_FILE });

    const evtA: StreamEvent = { ts: 10, type: 'valid_a' };
    const evtB: StreamEvent = { ts: 11, type: 'valid_b' };
    appendJsonLines([evtA, evtB]);
    const p2 = ctl.notify({ type: 'change', path: STREAM_FILE });
    const p3 = ctl.notify({ type: 'change', path: STREAM_FILE });

    await Promise.all([p1, p2, p3]);

    expect(tracker.maxActiveReads).toBe(1);
    expect(tracker.readCalls).toBe(2);
    expect(delivered).toEqual([evtA, evtB]);
    expect((await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED)).toHaveLength(1);
  });

  it('drain loop terminates when no pendingNotify', async () => {
    // @verifies Stream-DRAIN-SERIAL
    baseFs.writeAtomicSync(STREAM_FILE, '');
    const tracker = createReadTracker();
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    const r = createStreamReader(tracker.fs, STREAM_FILE, e => delivered.push(e), audit, {
      createWatcher: ctl.factory,
    });
    reader = r;
    r.start();

    const ev: StreamEvent = { ts: 1, type: 'ok' };
    appendJsonLines([ev]);
    await ctl.notify({ type: 'change', path: STREAM_FILE });

    expect(tracker.readCalls).toBe(1);
    expect(tracker.maxActiveReads).toBe(1);
    expect(delivered).toEqual([ev]);
  });

  it('drain loop terminates on !active (stop during read) without reading appended events', async () => {
    // @verifies Stream-DRAIN-SERIAL
    baseFs.writeAtomicSync(STREAM_FILE, '');
    const tracker = createReadTracker();
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    const r = createStreamReader(tracker.fs, STREAM_FILE, e => delivered.push(e), audit, {
      createWatcher: ctl.factory,
    });
    reader = r;
    r.start();

    nativeAppend(streamAbsPath(), '{bad\n', 'utf-8');
    const p1 = ctl.notify({ type: 'change', path: STREAM_FILE });
    const stopPromise = r.stop();

    appendJsonLines([{ ts: 2, type: 'after_stop' }]);
    const p2 = ctl.notify({ type: 'change', path: STREAM_FILE });

    await Promise.all([p1, p2, stopPromise]);

    expect(r.isActive()).toBe(false);
    expect(delivered).toEqual([]);
    expect(tracker.readCalls).toBe(1);
    expect(ctl.closeCalls).toBe(1);
  });

  it('ready reconciles appended bytes once without a synthetic change notification', async () => {
    baseFs.writeAtomicSync(STREAM_FILE, '');
    const tracker = createReadTracker();
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    const evt: StreamEvent = { ts: 1, type: 'ready_append' };
    const r = createStreamReader(tracker.fs, STREAM_FILE, e => delivered.push(e), audit, {
      createWatcher: ctl.factory,
    });
    reader = r;
    r.start();

    appendJsonLines([evt]);
    ctl.ready();
    await Promise.resolve();

    expect(delivered).toEqual([evt]);
    expect(tracker.readCalls).toBe(1);
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([evt]);
    expect(tracker.readCalls).toBe(1);
    expect(tracker.maxActiveReads).toBe(1);
  });

  it('ready during an awaited parse failure joins the existing serial drain', async () => {
    baseFs.writeAtomicSync(STREAM_FILE, '');
    const tracker = createReadTracker();
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    const r = createStreamReader(tracker.fs, STREAM_FILE, e => delivered.push(e), audit, {
      createWatcher: ctl.factory,
    });
    reader = r;
    r.start();

    nativeAppend(streamAbsPath(), '{bad\n', 'utf-8');
    const firstRead = ctl.notify({ type: 'change', path: STREAM_FILE });
    const evt: StreamEvent = { ts: 2, type: 'after_ready' };
    appendJsonLines([evt]);
    ctl.ready();
    const overlappingNotification = ctl.notify({ type: 'change', path: STREAM_FILE });
    await Promise.all([firstRead, overlappingNotification]);

    expect(delivered).toEqual([evt]);
    expect(tracker.readCalls).toBe(2);
    expect(tracker.maxActiveReads).toBe(1);
  });

  it('ready from a stopped subscription cannot read through a restarted subscription', async () => {
    baseFs.writeAtomicSync(STREAM_FILE, '');
    const tracker = createReadTracker();
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    const r = createStreamReader(tracker.fs, STREAM_FILE, e => delivered.push(e), audit, {
      createWatcher: ctl.factory,
    });
    reader = r;
    r.start();
    await r.stop();
    r.start();

    ctl.ready(0);
    appendJsonLines([{ ts: 3, type: 'current_subscription_only' }]);
    await Promise.resolve();
    expect(delivered).toEqual([]);
    expect(tracker.readCalls).toBe(0);

    ctl.ready(1);
    await Promise.resolve();
    expect(delivered).toEqual([{ ts: 3, type: 'current_subscription_only' }]);
    expect(tracker.readCalls).toBe(1);
  });

  it('unlink resets decoder bytes before reading replacement file', async () => {
    // @verifies Stream-UTF8-RESET
    baseFs.writeAtomicSync(STREAM_FILE, '');
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    const r = createStreamReader(baseFs, STREAM_FILE, e => delivered.push(e), audit, {
      createWatcher: ctl.factory,
    });
    reader = r;
    r.start();

    const partialOldFile = Buffer.concat([
      Buffer.from('{"ts":1,"type":"old","text":"', 'utf-8'),
      Buffer.from([0xe4]),
    ]);
    nativeAppend(streamAbsPath(), partialOldFile);
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([]);

    nativeUnlink(streamAbsPath());
    await ctl.notify({ type: 'unlink', path: STREAM_FILE });

    const replacementEvent: StreamEvent = { ts: 2, type: 'replacement', text: '新文件' };
    nativeWrite(streamAbsPath(), JSON.stringify(replacementEvent) + '\n', 'utf-8');
    await ctl.notify({ type: 'add', path: STREAM_FILE });

    expect(delivered).toEqual([replacementEvent]);
    const rows = await readAudit();
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_UNLINKED)).toEqual([
      [STREAM_AUDIT_EVENTS.READER_UNLINKED, 'path=stream.jsonl'],
    ]);
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED)).toHaveLength(0);
  });
});
