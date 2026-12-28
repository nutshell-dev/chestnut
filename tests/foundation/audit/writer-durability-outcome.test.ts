/**
 * phase 1765: AuditWriter 主 append 路径 durability outcome 测试。
 *
 * 冻结设计（Phase 1764）：
 * - append + sync 成功 → durable；
 * - sync 失败 → committed_platform_limited（原始 error/path/row identity），
 *   不得伪装成功、不得重复 append、不得进 fallback（reconcile 会双份）；
 * - append 失败 → pending_fallback（row 进 fallback 池，证据保留）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditWriter, _resetFallbackForTest } from '../../../src/foundation/audit/writer.js';
import { DispatchingAuditWriter } from '../../../src/foundation/audit/dispatching-writer.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';

function injectFailure(
  target: NodeFileSystem,
  method: 'appendSync' | 'syncSync' | 'moveSync' | 'deleteSync',
  failingPath: string,
  error: Error,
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

describe('AuditWriter durability outcome（phase 1765）', () => {
  let tmpDir: string;
  let nodeFs: NodeFileSystem;
  let filePath: string;
  let consoleErrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = createTrackedTempDirSync('phase1765-durability-');
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
    filePath = join(tmpDir, 'audit.tsv');
    consoleErrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    _resetFallbackForTest();
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('append + sync 成功返回 durable', () => {
    const writer = new AuditWriter(nodeFs, filePath);

    const outcome = writer.write('test_event', 'k=v');

    expect(outcome).toEqual({ kind: 'durable' });
    const content = readFileSync(filePath, 'utf8');
    expect(content).toContain('test_event');
    expect(content).toContain('k=v');
    expect(content.trim().split('\n')).toHaveLength(1);
  });

  it('sync 失败返回 committed_platform_limited：原始 error/path/row identity 保留，且不重复 append、不进 fallback', () => {
    const syncErr = Object.assign(new Error('fsync EIO'), { code: 'EIO' });
    const { fs, hitCount } = injectFailure(nodeFs, 'syncSync', filePath, syncErr);
    const writer = new AuditWriter(fs, filePath);

    const outcome = writer.write('test_event', 'k=v');

    expect(outcome.kind).toBe('committed_platform_limited');
    if (outcome.kind === 'committed_platform_limited') {
      expect(outcome.path).toBe(filePath);
      expect(outcome.error).toBe(syncErr);
      expect(outcome.row).toContain('test_event');
      expect(outcome.row).toContain('seq=1');
      expect(outcome.row.endsWith('\n')).toBe(true);
      expect(readFileSync(filePath, 'utf8')).toBe(outcome.row);
    }
    expect(hitCount()).toBe(1);
    const firstContent = readFileSync(filePath, 'utf8');
    const secondOutcome = writer.write('next_event');
    expect(secondOutcome.kind).toBe('committed_platform_limited');
    if (secondOutcome.kind === 'committed_platform_limited') {
      expect(secondOutcome.row).toContain('seq=2');
      expect(readFileSync(filePath, 'utf8')).toBe(firstContent + secondOutcome.row);
    }
    expect(hitCount()).toBe(2);
    expect(consoleErrSpy).toHaveBeenCalledWith(expect.stringContaining('[AUDIT WARNING] sync failed'));
  });

  it('sync 失败仍返回结构化 outcome（非仅 warning 后正常返回）——warning 只是并行观测通道', () => {
    const syncErr = new Error('fsync EPERM');
    const { fs, hitCount } = injectFailure(nodeFs, 'syncSync', filePath, syncErr);
    const writer = new AuditWriter(fs, filePath);

    const outcome = writer.write('evt');

    expect(outcome.kind).not.toBe('durable');
    expect(outcome.kind).toBe('committed_platform_limited');
    expect(hitCount()).toBe(1);
    expect(readFileSync(filePath, 'utf8')).toContain('evt');
  });

  it('append 失败返回 pending_fallback：row 进 fallback 池且证据保留', () => {
    const appendErr = Object.assign(new Error('append ENOSPC'), { code: 'ENOSPC' });
    const { fs, hitCount } = injectFailure(nodeFs, 'appendSync', filePath, appendErr);
    const writer = new AuditWriter(fs, filePath);

    const outcome = writer.write('test_event', 'k=v');

    expect(outcome.kind).toBe('pending_fallback');
    if (outcome.kind === 'pending_fallback') {
      expect(outcome.path).toBe(filePath);
      expect(outcome.error).toBe(appendErr);
      expect(outcome.row).toContain('test_event');
      expect(outcome.row).toContain('seq=1');
    }
    expect(hitCount()).toBe(1);
    expect(existsSync(filePath)).toBe(false);
    expect(consoleErrSpy).toHaveBeenCalledWith(expect.stringContaining('[AUDIT CRITICAL] write failed'));
    // fallback 池证据：dispose dump 含该行（tmpdir dump + drop frontmatter 通道）
  });

  it('row identity 含 trace_id（设置 traceId 时）', () => {
    const { fs, hitCount } = injectFailure(nodeFs, 'syncSync', filePath, new Error('fsync EIO'));
    const writer = new AuditWriter(fs, filePath);
    writer.traceId = '7b922f1afc4859e5' as import('../../../src/foundation/audit/types.js').TraceId;

    const outcome = writer.write('traced_event');

    expect(outcome.kind).toBe('committed_platform_limited');
    if (outcome.kind === 'committed_platform_limited') {
      expect(outcome.row).toContain('trace_id=7b922f1afc4859e5');
      expect(outcome.row).toContain('traced_event');
      expect(readFileSync(filePath, 'utf8')).toBe(outcome.row);
    }
    expect(hitCount()).toBe(1);
  });

  it('rotation failure keeps writing but returns typed retention evidence', () => {
    const rotationError = Object.assign(new Error('rotation ENOSPC'), { code: 'ENOSPC' });
    const initialContent = 'x'.repeat(2 * 1024 * 1024);
    writeFileSync(filePath, initialContent);
    const { fs, hitCount } = injectFailure(nodeFs, 'moveSync', filePath, rotationError);
    const writer = new AuditWriter(fs, filePath, 1);

    const outcome = writer.write('viewport_render_batch', 'count=1');

    expect(outcome.kind).toBe('committed_with_retention_failure');
    if (outcome.kind === 'committed_with_retention_failure') {
      expect(outcome.failures).toEqual([{ stage: 'size_rotation', path: filePath, error: rotationError }]);
      expect(outcome.row).toContain('viewport_render_batch');
      expect(readFileSync(filePath, 'utf8')).toBe(initialContent + outcome.row);
    }
    expect(hitCount()).toBe(1);
  });

  it('DispatchingAuditWriter 透传路由 writer 的 outcome（sync 失败携带目标文件 path）', () => {
    const syncErr = new Error('fsync EIO');
    const tickPath = join(tmpDir, 'tick.tsv');
    const { fs, hitCount } = injectFailure(nodeFs, 'syncSync', tickPath, syncErr);
    const writer = new DispatchingAuditWriter(
      fs,
      tmpDir,
      new Map([['tick_event', 'tick']]),
    );

    const tickOutcome = writer.write('tick_event', 'k=v');
    expect(tickOutcome.kind).toBe('committed_platform_limited');
    if (tickOutcome.kind === 'committed_platform_limited') {
      expect(tickOutcome.path).toBe(tickPath);
      expect(tickOutcome.error).toBe(syncErr);
      expect(tickOutcome.row).toContain('tick_event');
      expect(readFileSync(tickPath, 'utf8')).toBe(tickOutcome.row);
    }

    const auditOutcome = writer.write('other_event', 'k=v');
    expect(auditOutcome).toEqual({ kind: 'durable' });
    expect(readFileSync(filePath, 'utf8')).toContain('other_event');
    expect(hitCount()).toBe(1);
  });

  // @verifies AuditLog-RETENTION-PRUNE
  it('archive_delete 清理失败保留原始错误且当前行仍真实落盘', () => {
    const oldestArchivePath = join(tmpDir, 'audit.tsv.001.bak');
    const newestArchivePath = join(tmpDir, 'audit.tsv.002.bak');
    writeFileSync(oldestArchivePath, 'oldest\n');
    writeFileSync(newestArchivePath, 'newest\n');
    const oldestMtime = new Date('2026-08-01T00:00:00.000Z');
    const newestMtime = new Date('2026-08-02T00:00:00.000Z');
    utimesSync(oldestArchivePath, oldestMtime, oldestMtime);
    utimesSync(newestArchivePath, newestMtime, newestMtime);
    const deleteErr = Object.assign(new Error('prune EIO'), { code: 'EIO' });
    const { fs, hitCount } = injectFailure(nodeFs, 'deleteSync', oldestArchivePath, deleteErr);
    const writer = new AuditWriter(fs, filePath, null, null, 1);

    const outcome = writer.write('archive_prune_event', 'k=v');

    expect(outcome.kind).toBe('committed_with_retention_failure');
    if (outcome.kind === 'committed_with_retention_failure') {
      expect(outcome.failures).toHaveLength(1);
      expect(outcome.failures[0]).toMatchObject({ stage: 'archive_delete', path: oldestArchivePath });
      expect(outcome.failures[0].error).toBe(deleteErr);
      expect(outcome.row).toContain('archive_prune_event');
      expect(readFileSync(filePath, 'utf8')).toBe(outcome.row);
    }
    expect(hitCount()).toBe(1);
    expect(existsSync(oldestArchivePath)).toBe(true);
    expect(existsSync(newestArchivePath)).toBe(true);
  });
});
