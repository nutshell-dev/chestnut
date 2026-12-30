import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';

import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import {
  StreamWriter,
  createStreamReader,
  STREAM_FILE,
  type StreamReader,
  type StreamEvent,
} from '../../src/foundation/stream/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../src/foundation/audit/index.js';
import { createAuditReader } from '../../src/foundation/audit/reader.js';
import { STREAM_AUDIT_EVENTS } from '../../src/foundation/stream/audit-events.js';
import { createWatcher } from '../../src/foundation/file-watcher/index.js';
import type {
  WatcherErrorContext,
  WatcherFactory,
  WatchEvent,
} from '../../src/foundation/file-watcher/index.js';
import { createEventCollector } from '../helpers/event-collector.js';

type AuditTuple = [string, ...string[]];

function createControlledWatcher() {
  let callback: ((ev: WatchEvent) => void) | null = null;
  let onError: ((err: Error, context: WatcherErrorContext) => void) | null = null;
  let onReady: (() => void) | null = null;
  let closeCalls = 0;

  const factory: WatcherFactory = (watchedPath, cb, opts) => {
    callback = cb;
    onError = opts?.onError;
    onReady = opts?.onReady ?? null;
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
    async notify(ev: WatchEvent): Promise<void> {
      if (!callback) throw new Error('watcher callback not registered');
      await callback(ev);
    },
    emitError(err: Error, context: WatcherErrorContext): void {
      if (!onError) throw new Error('watcher onError not registered');
      onError(err, context);
    },
    ready(): void {
      if (!onReady) throw new Error('watcher onReady not registered');
      onReady();
    },
  };
}

describe('StreamReader', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let writer: StreamWriter;
  let reader: StreamReader | null = null;
  const ec = createEventCollector<StreamEvent>();

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('stream-reader-data-');
    auditDir = await createTrackedTempDir('stream-reader-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    writer = new StreamWriter(fs, audit);
    ec.reset();
  });

  afterEach(async () => {
    try {
      if (reader) {
        await reader.stop();
        reader = null;
      }
    } finally {
      writer.close();
      try {
        const outcome = await audit.disposeWithOutcome();
        expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
      } finally {
        await cleanupTempDir(dataDir);
        await cleanupTempDir(auditDir);
      }
    }
    ec.reset();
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

  async function makeReadyReader(onEvent: (e: StreamEvent) => void): Promise<StreamReader> {
    let created: StreamReader | undefined;
    await new Promise<void>((resolve) => {
      created = createStreamReader(fs, STREAM_FILE, onEvent, audit, {
        onReady: () => resolve(),
      });
      created.start();
    });
    return created!;
  }

  it('should receive new events after start', async () => {
    // @verifies Stream-READER-SUBSCRIPTION
    writer.open();
    reader = await makeReadyReader(ec.onEvent);

    const ev: StreamEvent = { ts: 1, type: 'test', value: 42 };
    writer.write(ev);

    await ec.whenCount(1);
    expect(ec.events).toEqual([ev]);
  });

  it('should not replay existing content', async () => {
    // @verifies Stream-READER-SUBSCRIPTION
    writer.open();
    writer.write({ ts: 1, type: 'old1' });
    writer.write({ ts: 2, type: 'old2' });
    writer.write({ ts: 3, type: 'old3' });

    reader = await makeReadyReader(ec.onEvent);
    writer.write({ ts: 5, type: 'new' });

    await ec.whenCount(1);
    expect(ec.events.map(e => e.type)).toEqual(['new']);
  });

  it('reconciles an append between offset selection and real watcher installation', async () => {
    writer.open();
    writer.write({ ts: 1, type: 'history' });
    const duringInstall: StreamEvent = { ts: 2, type: 'during_install' };
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    reader = createStreamReader(fs, STREAM_FILE, ec.onEvent, audit, {
      onReady: markReady,
      createWatcher: (watchedPath, callback, opts) => {
        fs.appendSync(STREAM_FILE, JSON.stringify(duringInstall) + '\n');
        return createWatcher(watchedPath, callback, opts);
      },
    });

    reader.start();
    await ready;

    expect(ec.events).toEqual([duringInstall]);
    expect(await readAudit()).not.toContainEqual(
      expect.arrayContaining([STREAM_AUDIT_EVENTS.READER_READ_FAILED]),
    );
  });

  it('keeps explicit-offset catch-up and installation-gap delivery exactly once', async () => {
    writer.open();
    const existing: StreamEvent = { ts: 1, type: 'existing' };
    const duringInstall: StreamEvent = { ts: 2, type: 'during_install' };
    writer.write(existing);
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    reader = createStreamReader(fs, STREAM_FILE, ec.onEvent, audit, {
      onReady: markReady,
      createWatcher: (watchedPath, callback, opts) => {
        fs.appendSync(STREAM_FILE, JSON.stringify(duringInstall) + '\n');
        return createWatcher(watchedPath, callback, opts);
      },
    });

    reader.start(0);
    await ready;
    await Promise.resolve();

    expect(ec.events).toEqual([existing, duringInstall]);
  });

  it('audits a ready reconciliation read failure and resumes on a later notification', async () => {
    fs.writeAtomicSync(STREAM_FILE, '');
    const ctl = createControlledWatcher();
    reader = createStreamReader(fs, STREAM_FILE, ec.onEvent, audit, {
      createWatcher: ctl.factory,
    });
    reader.start();
    const readBytesSync = fs.readBytesSync.bind(fs);
    fs.readBytesSync = () => { throw new Error('ready read boom'); };
    const evt: StreamEvent = { ts: 4, type: 'after_read_failure' };
    fs.appendSync(STREAM_FILE, JSON.stringify(evt) + '\n');

    ctl.ready();
    await Promise.resolve();

    expect(ec.events).toEqual([]);
    expect((await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_READ_FAILED))
      .toHaveLength(1);

    fs.readBytesSync = readBytesSync;
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(ec.events).toEqual([evt]);
  });

  it('routes a caller onReady failure through the existing ready error channel', async () => {
    fs.writeAtomicSync(STREAM_FILE, '');
    reader = createStreamReader(fs, STREAM_FILE, ec.onEvent, audit, {
      onReady: () => { throw new Error('caller ready boom'); },
    });

    reader.start();
    await vi.waitFor(() => expect(reader!.isActive()).toBe(false));

    expect((await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_WATCHER_FAILED))
      .toEqual([
        expect.arrayContaining([
          'path=stream.jsonl',
          'context=ready',
          'reason=caller ready boom',
        ]),
      ]);
  });

  it('should receive multiple batched events in order', async () => {
    // @verifies Stream-READER-SUBSCRIPTION
    writer.open();
    reader = await makeReadyReader(ec.onEvent);

    for (let i = 0; i < 5; i++) {
      writer.write({ ts: i, type: 'batch', idx: i });
    }

    await ec.whenCount(5);
    expect(ec.events.map(e => e.idx)).toEqual([0, 1, 2, 3, 4]);
  });

  it('should enforce start/stop lifecycle, audit missing file, close watcher once, and not read after stop', async () => {
    // @verifies Stream-READER-SUBSCRIPTION
    const ctl = createControlledWatcher();
    const delivered: StreamEvent[] = [];
    reader = createStreamReader(fs, STREAM_FILE, ev => delivered.push(ev), audit, {
      createWatcher: ctl.factory,
    });

    expect(reader.isActive()).toBe(false);
    expect(fs.existsSync(STREAM_FILE)).toBe(false);

    reader.start();
    expect(reader.isActive()).toBe(true);
    expect(() => reader!.start()).toThrow('StreamReader already started');
    expect(reader.isActive()).toBe(true);

    const missingRows = (await readAudit()).filter(
      e => e[0] === STREAM_AUDIT_EVENTS.READER_FILE_MISSING,
    );
    expect(missingRows).toHaveLength(1);
    expect(missingRows[0]).toEqual(
      expect.arrayContaining(['path=stream.jsonl', 'reason=start_existsSync_false']),
    );

    fs.appendSync(STREAM_FILE, JSON.stringify({ ts: 1, type: 'before_stop' }) + '\n');
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([{ ts: 1, type: 'before_stop' }]);

    await reader.stop();
    expect(reader.isActive()).toBe(false);
    expect(ctl.closeCalls).toBe(1);

    await reader.stop();
    expect(reader.isActive()).toBe(false);
    expect(ctl.closeCalls).toBe(1);

    fs.appendSync(STREAM_FILE, JSON.stringify({ ts: 2, type: 'after_stop' }) + '\n');
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([{ ts: 1, type: 'before_stop' }]);
  });

  it('should isolate JSON parse errors and keep processing', async () => {
    // @verifies Stream-READER-ISOLATE-ERRORS
    writer.open();
    reader = await makeReadyReader(ec.onEvent);

    const afterEvent: StreamEvent = { ts: 2, type: 'after' };
    fs.appendSync(STREAM_FILE, 'this is not json\n' + JSON.stringify(afterEvent) + '\n');

    await ec.whenCount(1);
    expect(ec.events).toEqual([afterEvent]);

    const rows = await readAudit();
    const parseFailed = rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED);
    expect(parseFailed).toHaveLength(1);
    expect(parseFailed[0].some(c => c.startsWith('reason=') && c.length > 'reason='.length)).toBe(true);
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CALLBACK_FAILED)).toHaveLength(0);
  });

  it('onEvent callback error triggers stream_reader_callback_failed', async () => {
    // @verifies Stream-READER-ISOLATE-ERRORS
    writer.open();
    let callCount = 0;
    reader = await makeReadyReader(ev => {
      callCount++;
      if (callCount === 1) throw new Error('cb boom');
      ec.onEvent(ev);
    });

    const second: StreamEvent = { ts: 2, type: 'second' };
    fs.appendSync(STREAM_FILE, JSON.stringify({ ts: 1, type: 'first' }) + '\n' + JSON.stringify(second) + '\n');

    await ec.whenCount(1);
    expect(ec.events).toEqual([second]);

    const rows = await readAudit();
    const callbackFailed = rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CALLBACK_FAILED);
    expect(callbackFailed).toHaveLength(1);
    expect(callbackFailed[0]).toEqual(expect.arrayContaining(['reason=cb boom']));
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED)).toHaveLength(0);
  });

  it('keeps callback failures separate from parse failures across consecutive callback throws', async () => {
    // @verifies Stream-READER-ISOLATE-ERRORS
    fs.writeAtomicSync(STREAM_FILE, '');
    const ctl = createControlledWatcher();
    let attempts = 0;
    reader = createStreamReader(fs, STREAM_FILE, () => {
      attempts++;
      throw new Error('cb boom');
    }, audit, { createWatcher: ctl.factory });
    reader.start();

    const lines = Array.from({ length: 6 }, (_, i) =>
      JSON.stringify({ ts: i + 1, type: 'cb_fail', idx: i }),
    ).join('\n') + '\n';
    fs.appendSync(STREAM_FILE, lines);
    await ctl.notify({ type: 'change', path: STREAM_FILE });

    expect(attempts).toBe(6);
    expect(reader.isActive()).toBe(true);
    const rows = await readAudit();
    const callbackFailed = rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CALLBACK_FAILED);
    expect(callbackFailed).toHaveLength(6);
    expect(callbackFailed.every(e => e.includes('reason=cb boom'))).toBe(true);
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED)).toHaveLength(0);
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CORRUPT)).toHaveLength(0);
  });

  it.each(['watch', 'ready', 'fallback_probe'] as const)(
    'watcher failure in context %s records watcher_failed and deactivates reader',
    async (context) => {
      // @verifies Stream-WATCH-ERROR
      fs.writeAtomicSync(STREAM_FILE, '');
      const ctl = createControlledWatcher();
      reader = createStreamReader(fs, STREAM_FILE, ec.onEvent, audit, {
        createWatcher: ctl.factory,
      });
      reader.start();
      expect(reader.isActive()).toBe(true);

      ctl.emitError(new Error('watch died'), context);

      expect(reader.isActive()).toBe(false);
      const rows = await readAudit();
      const watcherFailed = rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_WATCHER_FAILED);
      expect(watcherFailed).toEqual([
        expect.arrayContaining([
          'path=stream.jsonl',
          `context=${context}`,
          'reason=watch died',
        ]),
      ]);
      expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CALLBACK_FAILED)).toHaveLength(0);
      expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_WATCHER_RESET)).toHaveLength(0);
    },
  );

  it('fallback_limit_reset records watcher_reset without deactivating reader', async () => {
    // @verifies Stream-WATCH-ERROR
    fs.writeAtomicSync(STREAM_FILE, '');
    const ctl = createControlledWatcher();
    reader = createStreamReader(fs, STREAM_FILE, ec.onEvent, audit, {
      createWatcher: ctl.factory,
    });
    reader.start();

    ctl.emitError(new Error('probe reset'), 'fallback_limit_reset');

    expect(reader.isActive()).toBe(true);
    const rows = await readAudit();
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_WATCHER_RESET)).toEqual([
      [STREAM_AUDIT_EVENTS.READER_WATCHER_RESET, 'path=stream.jsonl', 'reason=probe reset'],
    ]);
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_WATCHER_FAILED)).toHaveLength(0);
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CALLBACK_FAILED)).toHaveLength(0);
  });

  it('watcher callback context error records watcher_callback_failed separately from business callback failure', async () => {
    // @verifies Stream-WATCH-ERROR
    fs.writeAtomicSync(STREAM_FILE, '');
    const ctl = createControlledWatcher();
    reader = createStreamReader(fs, STREAM_FILE, ec.onEvent, audit, {
      createWatcher: ctl.factory,
    });
    reader.start();

    ctl.emitError(new Error('watcher cb boom'), 'callback');

    expect(reader.isActive()).toBe(true);
    const rows = await readAudit();
    const watcherCallbackFailed = rows.filter(
      e => e[0] === STREAM_AUDIT_EVENTS.READER_WATCHER_CALLBACK_FAILED,
    );
    expect(watcherCallbackFailed).toHaveLength(1);
    expect(watcherCallbackFailed[0]).toEqual(
      expect.arrayContaining(['path=stream.jsonl', 'reason=watcher cb boom']),
    );
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CALLBACK_FAILED)).toHaveLength(0);
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_WATCHER_FAILED)).toHaveLength(0);
  });
});
