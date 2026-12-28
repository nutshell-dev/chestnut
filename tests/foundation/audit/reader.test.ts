import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import * as nodeOs from 'node:os';
import {
  createAuditReader,
  listAuditFiles,
  listPendingFallbackDumps,
} from '../../../src/foundation/audit/reader.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';
import { waitFor } from '../../helpers/wait-for.js';

/** Virtual fake-timer advance covering one 5×20ms follow poll cycle in reader.ts. */
const FOLLOW_POLL_CYCLE_MS = 100;

describe('AuditReader', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let tmpDir: string;
  let fs: NodeFileSystem;
  let auditPath: string;

  beforeEach(() => {
    tmpDir = createTrackedTempDirSync('audit-reader-');
    fs = new NodeFileSystem({ baseDir: tmpDir });
    auditPath = path.join(tmpDir, 'audit.tsv');
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeFile(rel: string, content: string): void {
    nodeFs.writeFileSync(path.join(tmpDir, rel), content);
  }

  function appendFile(rel: string, content: string): void {
    nodeFs.appendFileSync(path.join(tmpDir, rel), content);
  }

  describe('read', () => {
    it('returns empty for non-existent file', async () => {
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect(recs).toHaveLength(0);
    });

    it('reads single line', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\ttest_event\tcol1\tcol2\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect(recs[0]).toMatchObject({ ts: '2024-01-01T00:00:00Z', seq: 1, type: 'test_event', cols: ['col1', 'col2'] });
    });

    it('reads multiple lines', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\ta\tcol1\n');
      appendFile('audit.tsv', '2024-01-01T00:00:01Z\tseq=2\tb\tcol2\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect(recs).toHaveLength(2);
      expect((recs[1] as any).type).toBe('b');
    });

    // @verifies AuditLog-QUERY-FILTER
    it('filters by fromSeq', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\ta\n' +
        '2024-01-01T00:00:01Z\tseq=3\tb\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ fromSeq: 3 })) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).seq).toBe(3);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('filters by toSeq', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\ta\n' +
        '2024-01-01T00:00:01Z\tseq=3\tb\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ toSeq: 1 })) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).seq).toBe(1);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('filters by sinceTs', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\ta\n' +
        '2024-01-02T00:00:00Z\tseq=2\tb\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ sinceTs: '2024-01-02T00:00:00Z' })) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).type).toBe('b');
    });

    // @verifies AuditLog-QUERY-FILTER
    it('filters by untilTs', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\ta\n' +
        '2024-01-02T00:00:00Z\tseq=2\tb\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ untilTs: '2024-01-01T00:00:00Z' })) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).type).toBe('a');
    });

    // @verifies AuditLog-QUERY-FILTER
    it('filters by typePattern glob', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\tcron_tick\n' +
        '2024-01-01T00:00:01Z\tseq=2\tcron_tock\n' +
        '2024-01-01T00:00:02Z\tseq=3\tother\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ typePattern: 'cron_*' })) recs.push(rec);
      expect(recs).toHaveLength(2);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('filters by traceId', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\ta\tcol1\ttrace_id=abc\n' +
        '2024-01-01T00:00:01Z\tseq=2\tb\tcol1\ttrace_id=def\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ traceId: 'abc' })) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).trace_id).toBe('abc');
    });

    // @verifies AuditLog-QUERY-FILTER
    it('filters by colFilter', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\ta\tk=v1\n' +
        '2024-01-01T00:00:01Z\tseq=2\tb\tk=v2\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ colFilter: { k: 'v1' } })) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).type).toBe('a');
    });

    // @verifies AuditLog-QUERY-FILTER
    it('phase 1831: colFilter 在解码后匹配——字面转义值与控制字符值互不误匹配', async () => {
      // 磁盘编码（手写样本，不经 writer）：row1 col 为 k=a\nb 单反斜杠+n（TS 'k=a\\nb'）
      // → 解码 k=a<LF>b；row2 col 为 k=a\\nb 双反斜杠+n（TS 'k=a\\\\nb'）
      // → 解码字面 k=a\nb（反斜杠+n 两个字符）。
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\twith_lf\tk=a\\nb\n' +
        '2024-01-01T00:00:01Z\tseq=2\twith_literal\tk=a\\\\nb\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const lfHits: unknown[] = [];
      for await (const rec of reader.read({ colFilter: { k: 'a\nb' } })) lfHits.push(rec);
      expect(lfHits.map(r => (r as any).type)).toEqual(['with_lf']);
      const literalHits: unknown[] = [];
      for await (const rec of reader.read({ colFilter: { k: 'a\\nb' } })) literalHits.push(rec);
      expect(literalHits.map(r => (r as any).type)).toEqual(['with_literal']);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('limits results', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\ta\n' +
        '2024-01-01T00:00:01Z\tseq=2\tb\n' +
        '2024-01-01T00:00:02Z\tseq=3\tc\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ limit: 2 })) recs.push(rec);
      expect(recs).toHaveLength(2);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('combines filters', async () => {
      writeFile(
        'audit.tsv',
        '2024-01-01T00:00:00Z\tseq=1\tcron_a\n' +
        '2024-01-02T00:00:00Z\tseq=2\tcron_b\n' +
        '2024-01-03T00:00:00Z\tseq=3\tcron_c\n',
      );
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read({ typePattern: 'cron_*', fromSeq: 2, limit: 1 })) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).seq).toBe(2);
    });
  });

  describe('read malformed rows', () => {
    // @verifies AuditLog-QUERY-FILTER
    it('skips parts < 3 with stderr warn', async () => {
      writeFile('audit.tsv', 'bad\n2024-01-01T00:00:00Z\tseq=1\tok\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).type).toBe('ok');
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('malformed row skipped'));
    });

    // @verifies AuditLog-QUERY-FILTER
    it('skips missing seq= with stderr warn', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tbad\tok\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect(recs).toHaveLength(0);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('missing seq col'));
    });

    // @verifies AuditLog-QUERY-FILTER
    it('skips NaN seq with stderr warn', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=bad\tok\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect(recs).toHaveLength(0);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('invalid seq'));
    });

    // @verifies AuditLog-QUERY-FILTER
    it('skips empty lines', async () => {
      writeFile('audit.tsv', '\n\n2024-01-01T00:00:00Z\tseq=1\tok\n\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect(recs).toHaveLength(1);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('handles escaped chars in cols', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\tt\tcol\\twith\\ttab\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect(recs).toHaveLength(1);
      expect((recs[0] as any).cols[0]).toBe('col\twith\ttab');
    });
  });

  describe('phase 1831: 冻结协议样本（手写 TSV 字面，不经 writer/esc 生成）', () => {
    // 层次约定：TS 源码 '\\' = 磁盘一个反斜杠；'\t'/'\n' 只作列/行物理分隔。
    // 磁盘转义序列 = 一个反斜杠 + 代码字母，故磁盘 \\n 在 TS 源码写作 '\\\\n'。
    async function readAll(content: string): Promise<Array<{ type: string; cols: readonly string[] }>> {
      writeFile('audit.tsv', content);
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: Array<{ type: string; cols: readonly string[] }> = [];
      try {
        for await (const rec of reader.read()) recs.push({ type: rec.type, cols: rec.cols });
      } finally {
        reader.close();
      }
      return recs;
    }

    // @verifies AuditLog-QUERY-FILTER
    it('磁盘单反斜杠+n 读成 LF；双反斜杠+n 读成字面反斜杠+n', async () => {
      const recs = await readAll(
        // row1 磁盘 col 字符：k=a[\][n]b → 解码 k=a<LF>b
        '2024-01-01T00:00:00Z\tseq=1\tesc_lf\tk=a\\nb\n' +
        // row2 磁盘 col 字符：k=a[\][\][n]b → 解码字面 k=a[\][n]b
        '2024-01-01T00:00:01Z\tseq=2\tesc_lit\tk=a\\\\nb\n',
      );
      expect(recs).toHaveLength(2);
      expect(recs[0]!.cols).toEqual(['k=a\nb']);
      expect(recs[1]!.cols).toEqual(['k=a\\nb']);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('磁盘双反斜杠+代码字母不产生二次解释', async () => {
      // 磁盘 col 字符：v=x[\][\][t]y → 单遍解码 [\][\]→[\]、[t] 原样 → v=x[\][t]y
      const recs = await readAll('2024-01-01T00:00:00Z\tseq=1\tt\tv=x\\\\ty\n');
      expect(recs[0]!.cols).toEqual(['v=x\\ty']);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('未知转义 \\q 与尾部孤立反斜杠按原字面保留', async () => {
      const recs = await readAll(
        '2024-01-01T00:00:00Z\tseq=1\tt\tu=a\\qb\n' +
        '2024-01-01T00:00:01Z\tseq=2\tt\ttail=abc\\\n',
      );
      expect(recs[0]!.cols).toEqual(['u=a\\qb']);
      expect(recs[1]!.cols).toEqual(['tail=abc\\']);
    });

    // @verifies AuditLog-QUERY-FILTER
    it('type 列同样只解一层', async () => {
      // 磁盘 type 字符：ev[\][\]tent → 解码 ev[\]tent
      const recs = await readAll('2024-01-01T00:00:00Z\tseq=1\tev\\\\tent\tc\n');
      expect(recs[0]!.type).toBe('ev\\tent');
    });
  });

  describe('trace_id parsing', () => {
    it('extracts trace_id from last col', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\ta\tcol1\ttrace_id=abc\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect((recs[0] as any).trace_id).toBe('abc');
      expect((recs[0] as any).cols).toEqual(['col1']);
    });

    it('leaves trace_id undefined when absent', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\ta\tcol1\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect((recs[0] as any).trace_id).toBeUndefined();
    });

    it('does not misparse trace_id= in middle col', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\ta\ttrace_id=notlast\tcol2\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const recs: unknown[] = [];
      for await (const rec of reader.read()) recs.push(rec);
      expect((recs[0] as any).trace_id).toBeUndefined();
      expect((recs[0] as any).cols).toEqual(['trace_id=notlast', 'col2']);
    });
  });

  describe('follow', () => {
    it('yields new appends after EOF', async () => {
      vi.useFakeTimers();
      try {
        writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\ta\n');
        const reader = createAuditReader(fs, 'audit.tsv');
        const iter = reader.follow();
        try {
          // Starting next() synchronously captures initial EOF size and suspends on the first sleep(20).
          const nextRecord = iter.next();
          nodeFs.appendFileSync(auditPath, '2024-01-01T00:00:01Z\tseq=2\tb\n');
          await vi.advanceTimersByTimeAsync(FOLLOW_POLL_CYCLE_MS);
          const result = await nextRecord;
          expect(result.done).toBe(false);
          expect((result.value as { type: string }).type).toBe('b');
        } finally {
          reader.close();
          await iter.return?.();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('close() stops follow', async () => {
      writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\ta\n');
      const reader = createAuditReader(fs, 'audit.tsv');
      const iter = reader.follow();
      reader.close();
      const recs: unknown[] = [];
      for await (const rec of iter) recs.push(rec);
      expect(recs).toHaveLength(0);
    });

    it('phase 1831: follow 追加完整编码行经生产 reader 解码为原字段值', async () => {
      vi.useFakeTimers();
      try {
        writeFile('audit.tsv', '2024-01-01T00:00:00Z\tseq=1\ta\n');
        const reader = createAuditReader(fs, 'audit.tsv');
        const iter = reader.follow();
        try {
          const nextRecord = iter.next();
          // 追加完整编码行（磁盘字面：msg=k=a[\][\][t]b，期望解码 k=a[\][t]b 字面反斜杠+t）
          nodeFs.appendFileSync(auditPath, '2024-01-01T00:00:01Z\tseq=2\tevt_follow\tmsg=k=a\\\\tb\n');
          await vi.advanceTimersByTimeAsync(FOLLOW_POLL_CYCLE_MS);
          const result = await nextRecord;
          expect(result.done).toBe(false);
          expect((result.value as { type: string }).type).toBe('evt_follow');
          expect((result.value as { cols: readonly string[] }).cols).toEqual(['msg=k=a\\tb']);
        } finally {
          reader.close();
          await iter.return?.();
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('__brand invariant', () => {
    it('AuditReader has __brand', () => {
      const reader = createAuditReader(fs, 'audit.tsv');
      expect(reader.__brand).toBe('AuditReader');
    });
  });
});

describe('listAuditFiles', () => {
  let tmpDir: string;
  let fs: NodeFileSystem;

  beforeEach(() => {
    tmpDir = createTrackedTempDirSync('audit-reader-');
    fs = new NodeFileSystem({ baseDir: tmpDir });
  });

  afterEach(() => {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeFile(rel: string, content: string): void {
    nodeFs.writeFileSync(path.join(tmpDir, rel), content);
  }

  // @verifies AuditLog-QUERY-FILTER
  it('returns empty for non-existent baseDir', () => {
    expect(listAuditFiles(fs, 'missing')).toEqual([]);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('returns empty for empty dir', () => {
    expect(listAuditFiles(fs, '.')).toEqual([]);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('finds single audit.tsv', () => {
    writeFile('audit.tsv', 'content');
    const files = listAuditFiles(fs, '.');
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('audit');
    expect(files[0].isBusinessMain).toBe(true);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('finds multiple .tsv files sorted', () => {
    writeFile('tick.tsv', 'c');
    writeFile('audit.tsv', 'c');
    const files = listAuditFiles(fs, '.');
    expect(files).toHaveLength(2);
    expect(files[0].name).toBe('audit');
    expect(files[1].name).toBe('tick');
  });

  // @verifies AuditLog-QUERY-FILTER
  it('excludes .bak files', () => {
    writeFile('audit.tsv', 'c');
    writeFile('audit.tsv.bak', 'c');
    const files = listAuditFiles(fs, '.');
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('audit');
  });
});

describe('listPendingFallbackDumps', () => {
  let createdFiles: string[] = [];
  // phase 880 Step B: 给本 worker 一个隔离 tmpdir，避免跨 worker 并发跑时
  // 其他 worker 的 beforeEach/afterEach 删到本测试刚创建的文件。
  const workerTmp = nodeFs.mkdtempSync(path.join(nodeOs.tmpdir(), 'chestnut-reader-test-'));
  let originalTmpdir: string | undefined;

  afterAll(() => {
    nodeFs.rmSync(workerTmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    originalTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = workerTmp;
    // Clean up pre-existing fallback dumps in this worker's private tmpdir to
    // prevent cross-run pollution. listPendingFallbackDumps() scans os.tmpdir(),
    // which reads TMPDIR; leftover files from previous runs cause phantom matches.
    const pattern = /^chestnut-audit-fallback-\d+-\d+\.tsv$/;
    try {
      for (const name of nodeFs.readdirSync(workerTmp)) {
        if (pattern.test(name)) {
          try { nodeFs.unlinkSync(path.join(workerTmp, name)); } catch { /* ignore */ }
        }
      }
    } catch { /* tmpdir unreadable — skip cleanup */ }
  });

  afterEach(() => {
    if (originalTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = originalTmpdir;
    }
    for (const f of createdFiles) {
      try { nodeFs.unlinkSync(f); } catch { /* ignore */ }
    }
    createdFiles = [];
  });

  it('returns empty when no matching files', () => {
    expect(listPendingFallbackDumps()).toEqual([]);
  });

  it('returns matching fallback dumps', async () => {
    const ts = Date.now();
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    const dumpPath = path.join(nodeOs.tmpdir(), `chestnut-audit-fallback-${process.pid}-${ts}.tsv`);
    nodeFs.writeFileSync(dumpPath, 'line1\n');
    createdFiles.push(dumpPath);
    // phase 779 Step D / phase 880 Step B: waitFor 内部直接断言，避免 waitFor
    // 返回后、重查前被其他 worker 删文件的竞态窗口。
    await waitFor(() => {
      const dumps = listPendingFallbackDumps();
      expect(dumps.some(d => d.pid === process.pid && d.ts === ts)).toBe(true);
      return true;
    });
  });

  it('ignores non-matching files', () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    const otherPath = path.join(nodeOs.tmpdir(), 'other-file.tsv');
    nodeFs.writeFileSync(otherPath, 'x');
    createdFiles.push(otherPath);
    expect(listPendingFallbackDumps()).toEqual([]);
  });
});
