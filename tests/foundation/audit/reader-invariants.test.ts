import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import { createAuditWriter } from '../../../src/foundation/audit/factory.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';

let tmpDir: string;
let fs: NodeFileSystem;

beforeEach(() => {
  tmpDir = createTrackedTempDirSync('reader-inv-');
  fs = new NodeFileSystem({ baseDir: tmpDir });
});

afterEach(() => {
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function writeAuditFile(content: string): string {
  const auditPath = path.join(tmpDir, 'audit.tsv');
  nodeFs.writeFileSync(auditPath, content);
  return auditPath;
}

/**
 * Phase 183 Step A: audit reader backward observation silent skip invariant
 */
describe('audit reader backward observation silent skip (phase 183 Step A)', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('历史 step=enum row 静默跳过 / stepNumber undefined / record 仍返回', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tstep=empty_result\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(1);
    const r = recs[0] as any;
    expect(r.stepNumber).toBeUndefined();
    expect(r.cols).toContain('step=empty_result');
    const stepWarnings = stderrSpy.mock.calls.filter(
      (c: any) => typeof c[0] === 'string' && c[0].includes('invalid step value')
    );
    expect(stepWarnings).toHaveLength(0);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('历史 step=complete / step=report / step=gc_failed 全静默跳过', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tstep=complete\n' +
      '2024-01-01T00:00:01Z\tseq=2\ttool_emit\tstep=report\n' +
      '2024-01-01T00:00:02Z\tseq=3\ttool_emit\tstep=gc_failed\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(3);
    expect((recs[0] as any).stepNumber).toBeUndefined();
    expect((recs[1] as any).stepNumber).toBeUndefined();
    expect((recs[2] as any).stepNumber).toBeUndefined();
    const stepWarnings = stderrSpy.mock.calls.filter(
      (c: any) => typeof c[0] === 'string' && c[0].includes('invalid step value')
    );
    expect(stepWarnings).toHaveLength(0);
  });

  it('content_size=<word> row 静默跳过 / contentSize undefined / record 仍返回', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tcontent_size=invalid\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(1);
    const r = recs[0] as any;
    expect(r.contentSize).toBeUndefined();
    expect(r.cols).toContain('content_size=invalid');
    const sizeWarnings = stderrSpy.mock.calls.filter(
      (c: any) => typeof c[0] === 'string' && c[0].includes('invalid content_size value')
    );
    expect(sizeWarnings).toHaveLength(0);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('合法 step=<integer> row 仍 parse 正确 / stepNumber === parsed', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tstep=1\n' +
      '2024-01-01T00:00:01Z\tseq=2\ttool_emit\tstep=42\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(2);
    expect((recs[0] as any).stepNumber).toBe(1);
    expect((recs[1] as any).stepNumber).toBe(42);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('filter --step N 跳过历史 step=enum row（matchesOpts 不 match）', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tstep=1\n' +
      '2024-01-01T00:00:01Z\tseq=2\ttool_emit\tstep=empty_result\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read({ stepNumber: 1 })) recs.push(rec);
    expect(recs).toHaveLength(1);
    expect((recs[0] as any).seq).toBe(1);
    expect((recs[0] as any).stepNumber).toBe(1);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('reader.ts:283 invalid seq stderr 仍触发（不可预期失败保暴露、out of phase 183 scope）', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=NOTANUMBER\ttool_emit\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(0);
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('invalid seq')
    );
  });
});

/**
 * Phase 147 Step A: reader typed ID 字段 + ReadOptions filter 扩展 invariant tests
 */
describe('Phase 147 typed ID parsing', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('parses tool_use_id col into toolUseId', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\ttool_use_id=call_01_abc\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(1);
    expect((recs[0] as any).toolUseId).toBe('call_01_abc');
  });

  // @verifies AuditLog-QUERY-FILTER
  it('parses step col into stepNumber', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tstep=5\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(1);
    expect((recs[0] as any).stepNumber).toBe(5);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('parses all 4 ID cols + content_size into typed fields', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\t' +
      'tool_use_id=call_01_abc\tstep=3\tcontract_id=cid1\tsubtask_id=sid1\tcontent_size=128\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(1);
    const r = recs[0] as any;
    expect(r.toolUseId).toBe('call_01_abc');
    expect(r.stepNumber).toBe(3);
    expect(r.contractId).toBe('cid1');
    expect(r.subtaskId).toBe('sid1');
    expect(r.contentSize).toBe(128);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('silently skips invalid step value (backward observation, phase 183)', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tstep=abc\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(1);
    expect((recs[0] as any).stepNumber).toBeUndefined();
    expect((recs[0] as any).cols).toContain('step=abc');
    const stepWarnings = stderrSpy.mock.calls.filter((c: any) =>
      typeof c[0] === 'string' && c[0].includes('invalid step value')
    );
    expect(stepWarnings).toHaveLength(0);
  });

  it('silently skips invalid content_size value (backward observation, phase 183)', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tcontent_size=xyz\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect(recs).toHaveLength(1);
    expect((recs[0] as any).contentSize).toBeUndefined();
    expect((recs[0] as any).cols).toContain('content_size=xyz');
    const sizeWarnings = stderrSpy.mock.calls.filter((c: any) =>
      typeof c[0] === 'string' && c[0].includes('invalid content_size value')
    );
    expect(sizeWarnings).toHaveLength(0);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('leaves stepNumber undefined when step col absent', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\ttool_use_id=call_01_abc\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    expect((recs[0] as any).stepNumber).toBeUndefined();
  });

  // @verifies AuditLog-QUERY-FILTER
  it('preserves unknown cols without affecting typed fields', async () => {
    const reader = createAuditReader(fs, writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ttool_emit\tunknown_col=X\tstep=2\n',
    ));
    const recs: unknown[] = [];
    for await (const rec of reader.read()) recs.push(rec);
    const r = recs[0] as any;
    expect(r.stepNumber).toBe(2);
    expect(r.cols).toContain('unknown_col=X');
  });
});

describe('Phase 147 typed filter', () => {
  function writeTypedIdAuditFile(): string {
    return writeAuditFile(
      '2024-01-01T00:00:00Z\tseq=1\ta\ttool_use_id=t1\tstep=1\tcontract_id=c1\tsubtask_id=s1\n' +
      '2024-01-01T00:00:01Z\tseq=2\tb\ttool_use_id=t2\tstep=2\tcontract_id=c2\tsubtask_id=s2\n' +
      '2024-01-01T00:00:02Z\tseq=3\tc\ttool_use_id=t1\tstep=2\tcontract_id=c1\tsubtask_id=s2\n',
    );
  }

  // @verifies AuditLog-QUERY-FILTER
  it('filters by toolUseId', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());
    const recs: unknown[] = [];
    for await (const rec of reader.read({ toolUseId: 't1' })) recs.push(rec);
    expect(recs).toHaveLength(2);
    expect((recs[0] as any).seq).toBe(1);
    expect((recs[1] as any).seq).toBe(3);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('filters by stepNumber', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());
    const recs: unknown[] = [];
    for await (const rec of reader.read({ stepNumber: 2 })) recs.push(rec);
    expect(recs).toHaveLength(2);
    expect((recs[0] as any).seq).toBe(2);
    expect((recs[1] as any).seq).toBe(3);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('filters by contractId', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());
    const recs: unknown[] = [];
    for await (const rec of reader.read({ contractId: 'c1' })) recs.push(rec);
    expect(recs).toHaveLength(2);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('filters by subtaskId', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());
    const recs: unknown[] = [];
    for await (const rec of reader.read({ subtaskId: 's2' })) recs.push(rec);
    expect(recs).toHaveLength(2);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('combines typed filters with AND semantics', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());
    const recs: unknown[] = [];
    for await (const rec of reader.read({ toolUseId: 't1', stepNumber: 2 })) recs.push(rec);
    expect(recs).toHaveLength(1);
    expect((recs[0] as any).seq).toBe(3);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('typed filter stepNumber equivalent to colFilter {step: "2"}', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());

    const typedRecs: unknown[] = [];
    for await (const rec of reader.read({ stepNumber: 2 })) typedRecs.push(rec);

    const colRecs: unknown[] = [];
    for await (const rec of reader.read({ colFilter: { step: '2' } })) colRecs.push(rec);

    expect(typedRecs.map((r: any) => r.seq)).toEqual(colRecs.map((r: any) => r.seq));
  });

  // @verifies AuditLog-QUERY-FILTER
  it('typed filter + colFilter together apply AND semantics', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());
    const recs: unknown[] = [];
    for await (const rec of reader.read({ toolUseId: 't1', colFilter: { step: '2' } })) recs.push(rec);
    expect(recs).toHaveLength(1);
    expect((recs[0] as any).seq).toBe(3);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('returns empty when typed filter does not match', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());
    const recs: unknown[] = [];
    for await (const rec of reader.read({ toolUseId: 'nonexistent' })) recs.push(rec);
    expect(recs).toHaveLength(0);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('typed filter works with limit', async () => {
    const reader = createAuditReader(fs, writeTypedIdAuditFile());
    const recs: unknown[] = [];
    for await (const rec of reader.read({ toolUseId: 't1', limit: 1 })) recs.push(rec);
    expect(recs).toHaveLength(1);
    expect((recs[0] as any).seq).toBe(1);
  });

  // @verifies AuditLog-QUERY-FILTER
  it('writer 写入未知列、typed ID 与转义字符后经 typed filter + colFilter 读回', async () => {
    const auditPath = path.join(tmpDir, 'audit.tsv');
    const writer = createAuditWriter(fs, auditPath);
    const payload = 'line1\nline2\\q\tend';
    writer.write(
      'tool_emit',
      'unknown_col=X',
      'tool_use_id=t1',
      'step=2',
      `payload=${payload}`,
      'contract_id=c1',
      'subtask_id=s1',
    );
    writer.write(
      'tool_emit',
      'unknown_col=Y',
      'tool_use_id=t2',
      'step=2',
      `payload=${payload}`,
      'contract_id=c2',
      'subtask_id=s2',
    );
    expect(writer.disposeWithOutcome().observations.every(o => o.kind === 'completed')).toBe(true);

    const reader = createAuditReader(fs, auditPath);
    const recs: AuditRecord[] = [];
    try {
      for await (const rec of reader.read({
        toolUseId: 't1',
        stepNumber: 2,
        colFilter: { unknown_col: 'X', payload },
      })) {
        recs.push(rec);
      }
    } finally {
      reader.close();
    }

    expect(recs).toHaveLength(1);
    expect(recs[0]!.cols).toEqual([
      'unknown_col=X',
      'tool_use_id=t1',
      'step=2',
      `payload=${payload}`,
      'contract_id=c1',
      'subtask_id=s1',
    ]);
    expect(recs[0]!.contractId).toBe('c1');
    expect(recs[0]!.subtaskId).toBe('s1');
  });
});
