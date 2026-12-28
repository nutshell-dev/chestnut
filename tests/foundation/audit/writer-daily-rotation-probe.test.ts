/**
 * Phase 1801: daily rotation typed probe —— 首行读取与 archive list 的非 ENOENT 故障
 * 不得折叠为 null/return（rotation/prune 静默停用）。
 *
 * - ENOENT → absent（正常缺失、静默）
 * - EACCES/EIO → failed：console CRITICAL 携带 stage/path/error，本轮 rotation/prune 跳过
 * - append 连续性：probe 失败不阻断当前 write
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditWriter, _resetFallbackForTest } from '../../../src/foundation/audit/writer.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

function injectFailure(
  target: NodeFileSystem,
  method: 'readBytesSync' | 'listSync',
  failingPath: string,
  error: NodeJS.ErrnoException,
): { fs: FileSystem; hitCount: () => number } {
  let hits = 0;
  const fs = new Proxy<FileSystem>(target, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === method && typeof value === 'function') {
        return (...args: unknown[]) => {
          if (args[0] === failingPath) {
            hits++;
            throw error;
          }
          return Reflect.apply(value, target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { fs, hitCount: () => hits };
}

describe('AuditWriter daily rotation probe (phase 1801)', () => {
  let consoleErrSpy: ReturnType<typeof vi.spyOn>;
  let tmpDir: string;
  let nodeFs: NodeFileSystem;
  let tickPath: string;

  beforeEach(() => {
    tmpDir = createTrackedTempDirSync('phase1801-probe-');
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
    tickPath = join(tmpDir, 'tick.tsv');
    consoleErrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    _resetFallbackForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const archiveNames = () => readdirSync(tmpDir).filter((name) => /^tick\.\d{8}\.tsv$/.test(name));
  const currentDayRow = () => `${new Date().toISOString()}\tseq=1\texisting\n`;

  // @verifies AuditLog-PROBE-FAILURE
  it('ENOENT 首行读取 → absent：静默、append 正常、不归档', () => {
    const writer = new AuditWriter(nodeFs, tickPath, null, 30);

    const outcome = writer.write('daemon_liveness_heartbeat', 'seq=a');

    expect(outcome).toEqual({ kind: 'durable' });
    expect(consoleErrSpy).not.toHaveBeenCalled();
    expect(readFileSync(tickPath, 'utf8')).toContain('daemon_liveness_heartbeat');
    expect(readFileSync(tickPath, 'utf8')).toContain('seq=a');
    expect(archiveNames()).toEqual([]);
  });

  // @verifies AuditLog-PROBE-FAILURE
  it('EACCES 首行读取 → failed{stage:read_first_line}：CRITICAL 证据 + 跳过本轮 rotation、append 不受阻', () => {
    const existingRow = currentDayRow();
    writeFileSync(tickPath, existingRow);
    const readErr = errno('EACCES');
    const { fs, hitCount } = injectFailure(nodeFs, 'readBytesSync', tickPath, readErr);
    const writer = new AuditWriter(fs, tickPath, null, 30);

    const outcome = writer.write('daemon_liveness_heartbeat', 'seq=a');

    expect(outcome.kind).toBe('committed_with_retention_failure');
    if (outcome.kind === 'committed_with_retention_failure') {
      expect(outcome.failures).toHaveLength(1);
      expect(outcome.failures[0]).toMatchObject({ stage: 'rotation_probe', path: tickPath });
      expect(outcome.failures[0].error).toContain('EACCES');
      expect(readFileSync(tickPath, 'utf8')).toBe(existingRow + outcome.row);
    }
    expect(hitCount()).toBe(1);
    expect(consoleErrSpy).toHaveBeenCalledWith(
      expect.stringContaining('[AUDIT CRITICAL] daily rotation probe failed: stage=read_first_line'),
    );
    expect(consoleErrSpy).toHaveBeenCalledWith(expect.stringContaining(`path=${tickPath}`));
    expect(archiveNames()).toEqual([]);
  });

  // @verifies AuditLog-PROBE-FAILURE
  // @verifies AuditLog-RETENTION-PRUNE
  it('EACCES archive list → failed{stage:list_archives}：CRITICAL 证据 + prune 跳过、append 不受阻', () => {
    const existingRow = currentDayRow();
    const archiveRow = '2026-07-01T00:00:00.000Z\tseq=1\tarchived\n';
    const archivePath = join(tmpDir, 'tick.20260701.tsv');
    writeFileSync(tickPath, existingRow);
    writeFileSync(archivePath, archiveRow);
    const listErr = errno('EACCES');
    const { fs, hitCount } = injectFailure(nodeFs, 'listSync', tmpDir, listErr);
    const writer = new AuditWriter(fs, tickPath, null, 30);

    const outcome = writer.write('daemon_liveness_heartbeat', 'seq=a');

    expect(outcome.kind).toBe('committed_with_retention_failure');
    if (outcome.kind === 'committed_with_retention_failure') {
      expect(outcome.failures).toHaveLength(1);
      expect(outcome.failures[0]).toMatchObject({ stage: 'archive_list', path: tmpDir });
      expect(outcome.failures[0].error).toBe(listErr);
      expect(readFileSync(tickPath, 'utf8')).toBe(existingRow + outcome.row);
    }
    expect(hitCount()).toBe(1);
    expect(consoleErrSpy).toHaveBeenCalledWith(expect.stringContaining('stage=list_archives'));
    expect(existsSync(archivePath)).toBe(true);
    expect(readFileSync(archivePath, 'utf8')).toBe(archiveRow);
  });

  // @verifies AuditLog-PROBE-FAILURE
  it('ENOENT archive list → 目录缺席静默跳过（无 CRITICAL、append 正常）', () => {
    const existingRow = currentDayRow();
    const archiveRow = '2026-07-01T00:00:00.000Z\tseq=1\tarchived\n';
    const archivePath = join(tmpDir, 'tick.20260701.tsv');
    writeFileSync(tickPath, existingRow);
    writeFileSync(archivePath, archiveRow);
    const { fs, hitCount } = injectFailure(nodeFs, 'listSync', tmpDir, errno('ENOENT'));
    const writer = new AuditWriter(fs, tickPath, null, 30);

    const outcome = writer.write('daemon_liveness_heartbeat', 'seq=a');

    expect(outcome).toEqual({ kind: 'durable' });
    expect(hitCount()).toBe(1);
    expect(consoleErrSpy).not.toHaveBeenCalled();
    expect(readFileSync(tickPath, 'utf8')).toContain('daemon_liveness_heartbeat');
    expect(existsSync(archivePath)).toBe(true);
    expect(readFileSync(archivePath, 'utf8')).toBe(archiveRow);
  });

  it('正常路径回归：首行昨日日期 → 归档 moveSync 照常（typed probe 不改变成功语义）', () => {
    vi.useFakeTimers({ now: new Date('2026-08-07T00:00:05.000Z') });
    const yesterdayRow = '2026-08-06T23:59:50.000Z\tseq=1\tevt\n';
    const archivePath = join(tmpDir, 'tick.20260806.tsv');
    writeFileSync(tickPath, yesterdayRow);
    const writer = new AuditWriter(nodeFs, tickPath, null, 30);

    const outcome = writer.write('daemon_liveness_heartbeat', 'seq=a');

    expect(outcome).toEqual({ kind: 'durable' });
    expect(readFileSync(archivePath, 'utf8')).toBe(yesterdayRow);
    expect(readFileSync(tickPath, 'utf8')).toContain('daemon_liveness_heartbeat');
    expect(readFileSync(tickPath, 'utf8')).toContain('seq=a');
    expect(archiveNames()).toEqual(['tick.20260806.tsv']);
    expect(consoleErrSpy).not.toHaveBeenCalled();
  });
});
