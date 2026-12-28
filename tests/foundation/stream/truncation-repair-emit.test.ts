/**
 * Phase 1324 C.1 + Phase 1169 Step B: stream writer truncation repair audit emit
 * 使用真实 NodeFileSystem + 真实 AuditWriter/AuditReader 核对磁盘残尾原子修复与故障注入。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as nativeFs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { StreamWriter } from '../../../src/foundation/stream/writer.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { STREAM_AUDIT_EVENTS } from '../../../src/foundation/stream/audit-events.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';

type AuditTuple = [string, ...string[]];

function wrapFs(base: FileSystem, overrides: Partial<FileSystem>): FileSystem {
  return Object.assign(Object.create(base), overrides);
}

describe('phase 1324 C.1 + phase 1169 Step B: stream truncation repair audit emit', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('trunc-data-');
    auditDir = await createTrackedTempDir('trunc-audit-');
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

  it('残缺 Unicode 尾部真实原子修复：归档保留完整行、UTF-8 字节数与 preview 精确', async () => {
    // @verifies Stream-TAIL-REPAIR
    const retained = '{"ts":1,"type":"ok","text":"中文"}\n';
    const dropped = '{"ts":2,"type":"partial","text":"🙂';
    nativeFs.writeFileSync(path.join(dataDir, 'stream.jsonl'), retained + dropped, 'utf-8');

    new StreamWriter(fs, audit).open();

    const archives = fs.listSync('logs/stream');
    expect(archives).toHaveLength(1);
    expect(fs.readSync(archives[0].path)).toBe(retained);
    expect(fs.readSync('stream.jsonl')).toBe('');

    const events = await readAudit();
    const repaired = events.filter(e => e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIRED);
    expect(repaired).toEqual([
      [
        STREAM_AUDIT_EVENTS.TRUNCATION_REPAIRED,
        'path=stream.jsonl',
        `retained_bytes=${Buffer.byteLength(retained, 'utf8')}`,
        `dropped_bytes=${Buffer.byteLength(dropped, 'utf8')}`,
        `dropped_preview=${dropped}`,
      ],
    ]);
    expect(events.filter(e => e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIR_FAILED)).toEqual([]);
  });

  it.each([
    ['完整末行', '{"ts":1,"type":"ok"}\n'],
    ['无换行单行', 'incomplete without newline'],
  ])('无残缺尾部零改写（%s）：0 次 writeAtomicSync、0 条 repair 审计', async (_label, original) => {
    // @verifies Stream-TAIL-REPAIR
    nativeFs.writeFileSync(path.join(dataDir, 'stream.jsonl'), original, 'utf-8');
    let writeAtomicCalls = 0;
    const wrappedFs = wrapFs(fs, {
      writeAtomicSync: (rel: string, content: string) => {
        writeAtomicCalls++;
        return fs.writeAtomicSync(rel, content);
      },
    });

    new StreamWriter(wrappedFs, audit).open();
    expect(writeAtomicCalls).toBe(0);

    const archives = fs.listSync('logs/stream');
    expect(archives).toHaveLength(1);
    expect(fs.readSync(archives[0].path)).toBe(original);

    const events = await readAudit();
    expect(events.filter(e =>
      e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIRED || e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIR_FAILED,
    )).toEqual([]);
  });

  it('readSync 独立故障注入：1 次 repair_failed、0 次 repaired，归档含原文件字节', async () => {
    // @verifies Stream-TAIL-REPAIR
    const original = '{"ts":1,"type":"ok"}\n{"ts":2,"type":"partial"';
    nativeFs.writeFileSync(path.join(dataDir, 'stream.jsonl'), original, 'utf-8');
    let readInjectCount = 0;
    const wrappedFs = wrapFs(fs, {
      readSync: (rel: string) => {
        if (rel === 'stream.jsonl' && readInjectCount === 0) {
          readInjectCount++;
          throw new Error('readSync explosion');
        }
        return fs.readSync(rel);
      },
    });

    new StreamWriter(wrappedFs, audit).open();
    expect(readInjectCount).toBe(1);

    const events = await readAudit();
    expect(events.filter(e => e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIRED)).toHaveLength(0);
    const failed = events.filter(e => e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIR_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toEqual(expect.arrayContaining([
      'path=stream.jsonl', 'archive_will_proceed=true',
    ]));
    expect(failed[0].some(c => c.startsWith('reason=') && c.length > 'reason='.length)).toBe(true);

    const archives = fs.listSync('logs/stream');
    expect(archives).toHaveLength(1);
    expect(fs.readSync(archives[0].path)).toBe(original);
  });

  it('writeAtomicSync 独立故障注入：1 次 repair_failed、0 次 repaired，归档含原文件字节', async () => {
    // @verifies Stream-TAIL-REPAIR
    const original = '{"ts":1,"type":"ok"}\n{"ts":2,"type":"partial"';
    nativeFs.writeFileSync(path.join(dataDir, 'stream.jsonl'), original, 'utf-8');
    let atomicInjectCount = 0;
    const wrappedFs = wrapFs(fs, {
      writeAtomicSync: (rel: string, content: string) => {
        if (rel === 'stream.jsonl' && atomicInjectCount === 0) {
          atomicInjectCount++;
          throw new Error('writeAtomicSync explosion');
        }
        return fs.writeAtomicSync(rel, content);
      },
    });

    new StreamWriter(wrappedFs, audit).open();
    expect(atomicInjectCount).toBe(1);

    const events = await readAudit();
    expect(events.filter(e => e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIRED)).toHaveLength(0);
    const failed = events.filter(e => e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIR_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toEqual(expect.arrayContaining([
      'path=stream.jsonl', 'archive_will_proceed=true',
    ]));
    expect(failed[0].some(c => c.startsWith('reason=') && c.length > 'reason='.length)).toBe(true);

    const archives = fs.listSync('logs/stream');
    expect(archives).toHaveLength(1);
    expect(fs.readSync(archives[0].path)).toBe(original);
  });
});
