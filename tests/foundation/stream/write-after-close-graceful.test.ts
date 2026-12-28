import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { StreamWriter } from '../../../src/foundation/stream/writer.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { STREAM_AUDIT_EVENTS } from '../../../src/foundation/stream/audit-events.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';

type AuditTuple = [string, ...string[]];

describe('StreamWriter write-after-close graceful (phase 1203 Issue 2)', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('sw-close-data-');
    auditDir = await createTrackedTempDir('sw-close-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
  });

  afterEach(async () => {
    try {
      expect(audit.disposeWithOutcome().observations.every(o => o.kind === 'completed')).toBe(true);
    } finally {
      await cleanupTempDir(dataDir);
      await cleanupTempDir(auditDir);
    }
  });

  async function readAudit(): Promise<AuditTuple[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const out: AuditTuple[] = [];
      for await (const rec of reader.read()) out.push([rec.type, ...rec.cols]);
      return out;
    } finally {
      reader.close();
    }
  }

  it('反向 1: close() 后 write() 不 throw + emit WRITE_AFTER_CLOSE + 重复 close 幂等', async () => {
    // @verifies Stream-WRITER-LIFECYCLE
    const writer = new StreamWriter(fs, audit, { maxFiles: 10, maxDays: 30 });
    writer.open();
    writer.close();
    expect(() =>
      writer.write({ ts: Date.now(), type: 'session_boundary', reason: 'test' }),
    ).not.toThrow();
    const bytesAfterFirstClose = fsNative.readFileSync(path.join(dataDir, 'stream.jsonl')).length;
    expect(() => { writer.close(); writer.close(); }).not.toThrow();
    expect(fsNative.readFileSync(path.join(dataDir, 'stream.jsonl')).length).toBe(bytesAfterFirstClose);

    const writes = await readAudit();
    const afterClose = writes.filter(w => w[0] === STREAM_AUDIT_EVENTS.WRITE_AFTER_CLOSE);
    expect(afterClose).toHaveLength(1);
    expect(afterClose[0]).toEqual(expect.arrayContaining([
      'path=stream.jsonl', 'type=session_boundary', 'state=closed', 'reason=writer_closed',
    ]));
  });

  it('反向 2: open() 前 write() 不 throw + 独立 WRITE_BEFORE_OPEN audit', async () => {
    // @verifies Stream-WRITER-LIFECYCLE
    const writer = new StreamWriter(fs, audit, { maxFiles: 10, maxDays: 30 });
    expect(() =>
      writer.write({ ts: 1234, type: 'session_boundary', reason: 'test_pre_open' }),
    ).not.toThrow();
    expect(fsNative.existsSync(path.join(dataDir, 'stream.jsonl'))).toBe(false);

    const writes = await readAudit();
    const beforeOpen = writes.find(w => w[0] === STREAM_AUDIT_EVENTS.WRITE_BEFORE_OPEN);
    expect(beforeOpen).toEqual(expect.arrayContaining([
      'path=stream.jsonl',
      'type=session_boundary',
      'ts=1234',
      'state=created',
      'reason=writer_not_open',
    ]));
    expect(writes.some(w => w[0] === STREAM_AUDIT_EVENTS.WRITE_AFTER_CLOSE)).toBe(false);
  });

  it('反向 3: open() → write() → close() → write() — 仅第 1 次落盘且 close 后字节不变', async () => {
    // @verifies Stream-WRITER-LIFECYCLE
    const writer = new StreamWriter(fs, audit, { maxFiles: 10, maxDays: 30 });
    writer.open();
    writer.write({ ts: 1000, type: 'turn_start', reason: 'test' });
    writer.close();
    const streamPath = path.join(dataDir, 'stream.jsonl');
    const sizeAfterClose = fsNative.statSync(streamPath).size;
    writer.close();
    writer.write({ ts: 2000, type: 'turn_end', reason: 'test' });
    expect(fsNative.statSync(streamPath).size).toBe(sizeAfterClose);

    const writeAfterCloseAudits = (await readAudit()).filter(
      w => w[0] === STREAM_AUDIT_EVENTS.WRITE_AFTER_CLOSE,
    );
    expect(writeAfterCloseAudits).toHaveLength(1);
    expect(writeAfterCloseAudits[0]).toEqual(expect.arrayContaining(['type=turn_end', 'state=closed']));

    const content = fsNative.readFileSync(streamPath, 'utf-8');
    const lines = content.trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).type).toBe('turn_start');
  });
});
