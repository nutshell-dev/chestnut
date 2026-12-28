/**
 * StreamReader robustness / encoding / corrupt detection tests.
 * Real NodeFileSystem + real AuditWriter/AuditReader; deterministic controlled
 * watcher notifications drive UTF-8 chunking, reset, and corruption thresholds.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  appendFileSync as nativeAppend,
  writeFileSync as nativeWrite,
  readFileSync as nativeRead,
} from 'node:fs';
import { join as nativeJoin } from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';

import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import {
  createStreamReader,
  STREAM_FILE,
  type StreamReader,
  type StreamEvent,
} from '../../src/foundation/stream/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../src/foundation/audit/index.js';
import { createAuditReader } from '../../src/foundation/audit/reader.js';
import { STREAM_AUDIT_EVENTS } from '../../src/foundation/stream/audit-events.js';
import type {
  WatcherFactory,
  WatchEvent,
} from '../../src/foundation/file-watcher/index.js';
import { createEventCollector } from '../helpers/event-collector.js';

type AuditTuple = [string, ...string[]];

function createControlledWatcher() {
  let callback: ((ev: WatchEvent) => void) | null = null;
  let closeCalls = 0;

  const factory: WatcherFactory = (watchedPath, cb) => {
    callback = cb;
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
  };
}

describe('StreamReader — robustness/encoding/corrupt', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: StreamReader | null = null;
  const ec = createEventCollector<StreamEvent>();

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('stream-robust-data-');
    auditDir = await createTrackedTempDir('stream-robust-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    ec.reset();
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

  function streamAbsPath(): string {
    return nativeJoin(dataDir, STREAM_FILE);
  }

  function startControlled(onEvent: (e: StreamEvent) => void) {
    const ctl = createControlledWatcher();
    const r = createStreamReader(fs, STREAM_FILE, onEvent, audit, {
      createWatcher: ctl.factory,
    });
    reader = r;
    r.start();
    return { r, ctl };
  }

  async function countParseFailed(): Promise<number> {
    const rows = await readAudit();
    return rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED).length;
  }

  it('多行中文事件增量写入时，每行都通过 onEvent 到达', async () => {
    // @verifies Stream-UTF8-RESET
    fs.writeAtomicSync(STREAM_FILE, '');
    await new Promise<void>((resolve) => {
      const r = createStreamReader(fs, STREAM_FILE, ec.onEvent, audit, {
        onReady: () => resolve(),
      });
      reader = r;
      r.start();
    });

    const expected: StreamEvent[] = [
      { ts: 1, type: 'msg', text: '你好世界' },
      { ts: 2, type: 'msg', text: '测试中文增量读取' },
      { ts: 3, type: 'msg', text: '哈喽 🎯' },
    ];
    fs.appendSync(STREAM_FILE, expected.map(e => JSON.stringify(e)).join('\n') + '\n');

    await ec.whenCount(3);
    expect(ec.events).toEqual(expected);
    expect(await countParseFailed()).toBe(0);
  });

  it('chunk 边界落在 3 字节中文字符字节中间时，StringDecoder 跨 read 复原', async () => {
    // @verifies Stream-UTF8-RESET
    fs.writeAtomicSync(STREAM_FILE, '');
    const delivered: StreamEvent[] = [];
    const { ctl } = startControlled(e => delivered.push(e));

    const prefix = Buffer.from('{"ts":1,"type":"t","text":"', 'utf-8');
    const charFirstByte = Buffer.from([0xe4]);
    const charRest = Buffer.from([0xb8, 0xad]);
    const suffix = Buffer.from('"}\n', 'utf-8');

    nativeAppend(streamAbsPath(), Buffer.concat([prefix, charFirstByte]));
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([]);
    expect(await countParseFailed()).toBe(0);

    nativeAppend(streamAbsPath(), Buffer.concat([charRest, suffix]));
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([{ ts: 1, type: 't', text: '中' }]);
    expect(await countParseFailed()).toBe(0);
  });

  it('chunk 边界落在 4 字节 emoji 字节中间时，StringDecoder 跨 read 复原', async () => {
    // @verifies Stream-UTF8-RESET
    fs.writeAtomicSync(STREAM_FILE, '');
    const delivered: StreamEvent[] = [];
    const { ctl } = startControlled(e => delivered.push(e));

    const prefix = Buffer.from('{"ts":1,"type":"t","text":"', 'utf-8');
    const emojiHalf1 = Buffer.from([0xf0, 0x9f]);
    const emojiHalf2 = Buffer.from([0x8e, 0xaf]);
    const suffix = Buffer.from('"}\n', 'utf-8');

    nativeAppend(streamAbsPath(), Buffer.concat([prefix, emojiHalf1]));
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([]);
    expect(await countParseFailed()).toBe(0);

    nativeAppend(streamAbsPath(), Buffer.concat([emojiHalf2, suffix]));
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([{ ts: 1, type: 't', text: '🎯' }]);
    expect(await countParseFailed()).toBe(0);
  });

  it('文件缩短（size < offset）时同步重置偏移、残文与 UTF-8 解码器', async () => {
    // @verifies Stream-UTF8-RESET
    fs.writeAtomicSync(STREAM_FILE, '');
    const delivered: StreamEvent[] = [];
    const { ctl } = startControlled(e => delivered.push(e));

    const longEvent: StreamEvent = { ts: 1, type: 'long', text: '旧事件内容填充'.repeat(4) };
    const partialTail = Buffer.concat([
      Buffer.from('{"ts":99,"type":"partial","text":"', 'utf-8'),
      Buffer.from([0xe4]),
    ]);
    nativeAppend(
      streamAbsPath(),
      Buffer.concat([Buffer.from(JSON.stringify(longEvent) + '\n', 'utf-8'), partialTail]),
    );
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([longEvent]);
    const offsetBeforeTruncate = fs.statSync(STREAM_FILE).size;

    const shortEvent: StreamEvent = { ts: 2, type: 'short', text: '新' };
    const shortContent = JSON.stringify(shortEvent) + '\n';
    expect(Buffer.byteLength(shortContent, 'utf-8')).toBeLessThan(offsetBeforeTruncate);
    nativeWrite(streamAbsPath(), shortContent, 'utf-8');
    await ctl.notify({ type: 'change', path: STREAM_FILE });

    expect(delivered).toEqual([longEvent, shortEvent]);
    expect(await countParseFailed()).toBe(0);
  });

  it('活动态 unlink 记录审计并重置残文与解码器，紧接新文件完整交付', async () => {
    // @verifies Stream-UTF8-RESET
    fs.writeAtomicSync(STREAM_FILE, '');
    const delivered: StreamEvent[] = [];
    const { ctl } = startControlled(e => delivered.push(e));

    nativeAppend(
      streamAbsPath(),
      Buffer.concat([
        Buffer.from('{"ts":1,"type":"old","text":"', 'utf-8'),
        Buffer.from([0xe4]),
      ]),
    );
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([]);

    fs.deleteSync(STREAM_FILE);
    await ctl.notify({ type: 'unlink', path: STREAM_FILE });
    const unlinkedRows = (await readAudit()).filter(
      e => e[0] === STREAM_AUDIT_EVENTS.READER_UNLINKED,
    );
    expect(unlinkedRows).toEqual([
      [STREAM_AUDIT_EVENTS.READER_UNLINKED, 'path=stream.jsonl'],
    ]);

    const newEvent: StreamEvent = { ts: 2, type: 'replacement', text: '新文件中文' };
    nativeWrite(streamAbsPath(), JSON.stringify(newEvent) + '\n', 'utf-8');
    await ctl.notify({ type: 'add', path: STREAM_FILE });
    await ctl.notify({ type: 'change', path: STREAM_FILE });

    expect(delivered).toEqual([newEvent]);
    expect(await countParseFailed()).toBe(0);
  });

  it('stop() 后收到 unlink 不重置状态，后续文件变更不再交付且保持非活动', async () => {
    // @verifies Stream-UTF8-RESET
    fs.writeAtomicSync(STREAM_FILE, '');
    const delivered: StreamEvent[] = [];
    const { r, ctl } = startControlled(e => delivered.push(e));

    const first: StreamEvent = { ts: 1, type: 'before_stop', text: '先' };
    nativeWrite(streamAbsPath(), JSON.stringify(first) + '\n', 'utf-8');
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([first]);

    await r.stop();
    expect(r.isActive()).toBe(false);

    fs.deleteSync(STREAM_FILE);
    await ctl.notify({ type: 'unlink', path: STREAM_FILE });
    const second: StreamEvent = { ts: 2, type: 'after_stop', text: '后' };
    nativeWrite(streamAbsPath(), JSON.stringify(second) + '\n', 'utf-8');
    await ctl.notify({ type: 'add', path: STREAM_FILE });
    await ctl.notify({ type: 'change', path: STREAM_FILE });

    expect(delivered).toEqual([first]);
    expect(r.isActive()).toBe(false);
  });

  it('连续 5 行畸形 JSON 触发 consecutive_fail：停止读者、关闭监听且不改写原文件', async () => {
    // @verifies Stream-READER-CORRUPTION-STOP
    fs.writeAtomicSync(STREAM_FILE, '');
    const delivered: StreamEvent[] = [];
    const { r, ctl } = startControlled(e => delivered.push(e));

    const badLines: string[] = [];
    for (let i = 0; i < 5; i++) {
      const line = `{broken_line_${i}\n`;
      badLines.push(line);
      nativeAppend(streamAbsPath(), Buffer.from(line, 'utf-8'));
      await ctl.notify({ type: 'change', path: STREAM_FILE });
    }

    const rows = await readAudit();
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CORRUPT)).toEqual([
      [
        STREAM_AUDIT_EVENTS.READER_CORRUPT,
        'path=stream.jsonl',
        'consecutive=5',
        'trigger=consecutive_fail',
        'recent_total=5',
        'recent_fail=5',
      ],
    ]);
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED)).toHaveLength(5);
    expect(r.isActive()).toBe(false);
    expect(ctl.closeCalls).toBe(1);
    expect(nativeRead(streamAbsPath()).equals(Buffer.from(badLines.join(''), 'utf-8'))).toBe(true);

    nativeAppend(streamAbsPath(), JSON.stringify({ ts: 99, type: 'post_corrupt' }) + '\n');
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toEqual([]);
    expect(r.isActive()).toBe(false);
  });

  it('窗口 10 次中 6 次失败触发 ratio_high：停止读者、关闭监听且不改写原文件', async () => {
    // @verifies Stream-READER-CORRUPTION-STOP
    fs.writeAtomicSync(STREAM_FILE, '');
    const delivered: StreamEvent[] = [];
    const { r, ctl } = startControlled(e => delivered.push(e));

    const pattern: ('ok' | 'bad')[] = [
      'ok', 'bad', 'ok', 'bad', 'ok', 'bad', 'ok', 'bad', 'bad', 'bad',
    ];
    const written: Buffer[] = [];
    for (let i = 0; i < pattern.length; i++) {
      const line = pattern[i] === 'ok'
        ? JSON.stringify({ ts: i, type: 'ok', i }) + '\n'
        : `{bad_${i}\n`;
      const bytes = Buffer.from(line, 'utf-8');
      written.push(bytes);
      nativeAppend(streamAbsPath(), bytes);
      await ctl.notify({ type: 'change', path: STREAM_FILE });
    }

    const rows = await readAudit();
    const corruptRows = rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_CORRUPT);
    expect(corruptRows).toHaveLength(1);
    expect(corruptRows[0]).toEqual(
      expect.arrayContaining([
        'path=stream.jsonl',
        'trigger=ratio_high',
        'recent_total=10',
        'recent_fail=6',
      ]),
    );
    expect(rows.filter(e => e[0] === STREAM_AUDIT_EVENTS.READER_PARSE_FAILED)).toHaveLength(6);
    expect(delivered).toHaveLength(4);
    expect(r.isActive()).toBe(false);
    expect(ctl.closeCalls).toBe(1);
    expect(nativeRead(streamAbsPath()).equals(Buffer.concat(written))).toBe(true);

    nativeAppend(streamAbsPath(), JSON.stringify({ ts: 99, type: 'post_ratio_corrupt' }) + '\n');
    await ctl.notify({ type: 'change', path: STREAM_FILE });
    expect(delivered).toHaveLength(4);
    expect(r.isActive()).toBe(false);
  });
});
