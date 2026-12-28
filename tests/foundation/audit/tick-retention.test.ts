/**
 * Phase 1318 Step A: tick.tsv 30 天滚动（按天归档 + prune）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync, existsSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { createTrackedTempDirSync } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createSystemAudit } from '../../../src/foundation/audit/index.js';
import { AuditWriter, TICK_RETENTION_DAYS, _resetFallbackForTest } from '../../../src/foundation/audit/writer.js';

describe('tick.tsv 30-day rolling retention (phase 1318 Step A)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTrackedTempDirSync('phase1318-tick-');
    _resetFallbackForTest();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const makeTypeToFile = () =>
    new Map<string, 'tick'>([['daemon_liveness_heartbeat', 'tick']]);

  function yyyymmdd(d: Date): string {
    return d.toISOString().slice(0, 10).replace(/-/g, '');
  }

  // @verifies AuditLog-DAILY-ROTATION
  it('same-day writes append to tick.tsv without archiving', () => {
    vi.useFakeTimers({ now: new Date('2026-08-07T00:00:00.000Z') });
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const audit = createSystemAudit(fs, tmpDir, { typeToFile: makeTypeToFile() });

    audit.write('daemon_liveness_heartbeat', 'seq=a');
    audit.write('daemon_liveness_heartbeat', 'seq=b');

    expect(existsSync(join(tmpDir, 'tick.tsv'))).toBe(true);
    expect(readdirSync(tmpDir).filter(f => f.startsWith('tick.') && f.endsWith('.tsv') && f !== 'tick.tsv').length).toBe(0);
    const content = readFileSync(join(tmpDir, 'tick.tsv'), 'utf8');
    expect(content).toContain('seq=a');
    expect(content).toContain('seq=b');
  });

  // @verifies AuditLog-DAILY-ROTATION
  it('cross-day write archives previous day and starts a new tick.tsv', () => {
    vi.useFakeTimers({ now: new Date('2026-08-06T23:59:50.000Z') });
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const audit = createSystemAudit(fs, tmpDir, { typeToFile: makeTypeToFile() });

    audit.write('daemon_liveness_heartbeat', 'day1');

    // roll clock to next day
    vi.setSystemTime(new Date('2026-08-07T00:00:05.000Z'));
    audit.write('daemon_liveness_heartbeat', 'day2');

    const files = readdirSync(tmpDir);
    expect(files).toContain('tick.tsv');
    expect(files).toContain(`tick.${yyyymmdd(new Date('2026-08-06T00:00:00Z'))}.tsv`);

    const archived = readFileSync(join(tmpDir, `tick.${yyyymmdd(new Date('2026-08-06T00:00:00Z'))}.tsv`), 'utf8');
    expect(archived).toContain('day1');

    const live = readFileSync(join(tmpDir, 'tick.tsv'), 'utf8');
    expect(live).toContain('day2');
    expect(live).not.toContain('day1');
  });

  // @verifies AuditLog-DAILY-ROTATION
  it('prunes archives older than TICK_RETENTION_DAYS days', () => {
    const today = new Date('2026-08-07T00:00:00.000Z');
    vi.useFakeTimers({ now: today });
    const fs = new NodeFileSystem({ baseDir: tmpDir });

    // seed old archives: 31 days ago should be pruned; 29 days ago should stay.
    const oldDate = new Date(today);
    oldDate.setUTCDate(oldDate.getUTCDate() - TICK_RETENTION_DAYS - 1);
    const recentDate = new Date(today);
    recentDate.setUTCDate(recentDate.getUTCDate() - TICK_RETENTION_DAYS + 1);

    const oldName = `tick.${yyyymmdd(oldDate)}.tsv`;
    const recentName = `tick.${yyyymmdd(recentDate)}.tsv`;

    fs.writeAtomicSync(oldName, '2026-07-07T00:00:00.000Z\tseq=1\told\n');
    fs.writeAtomicSync(recentName, '2026-07-09T00:00:00.000Z\tseq=1\trecent\n');

    const audit = createSystemAudit(fs, tmpDir, { typeToFile: makeTypeToFile() });
    audit.write('daemon_liveness_heartbeat', 'today');

    const filesAfter = readdirSync(tmpDir);
    // debug on failure
    expect(filesAfter, `files after prune: ${filesAfter.join(', ')}`).toContain(recentName);
    expect(filesAfter).not.toContain(oldName);
  });

  // @verifies AuditLog-DAILY-ROTATION
  it('audit.tsv is unaffected by daily rotation', () => {
    vi.useFakeTimers({ now: new Date('2026-08-06T00:00:00.000Z') });
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const audit = createSystemAudit(fs, tmpDir, { typeToFile: makeTypeToFile() });

    audit.write('some_event', 'col=x');
    vi.setSystemTime(new Date('2026-08-07T00:00:00.000Z'));
    audit.write('some_event', 'col=y');

    expect(existsSync(join(tmpDir, 'audit.tsv'))).toBe(true);
    expect(readdirSync(tmpDir).some(f => f.startsWith('audit.') && f.endsWith('.tsv') && f !== 'audit.tsv')).toBe(false);
  });

  // @verifies AuditLog-RETENTION-PRUNE
  it('combines retention days and max archives independently for each physical file', () => {
    vi.useFakeTimers({ now: new Date('2026-08-07T00:00:00.000Z') });
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const expiredName = 'tick.20260701.tsv';
    const oldestRecentName = 'tick.20260804.tsv';
    const retainedNames = ['tick.20260805.tsv', 'tick.20260806.tsv'];
    const tickArchives = [expiredName, oldestRecentName, ...retainedNames];
    const auditArchives = ['audit.tsv.keep1.bak', 'audit.tsv.keep2.bak'];

    for (const [index, name] of [...tickArchives, ...auditArchives].entries()) {
      fs.writeAtomicSync(name, `2026-08-01T00:00:00.000Z\tseq=${index + 1}\tarchive\n`);
      const mtime = new Date(Date.UTC(2026, 7, 1 + index));
      utimesSync(join(tmpDir, name), mtime, mtime);
    }

    new AuditWriter(fs, join(tmpDir, 'tick.tsv'), null, 30, 2)
      .write('daemon_liveness_heartbeat', 'tick_after_prune');

    expect(existsSync(join(tmpDir, expiredName))).toBe(false);
    expect(existsSync(join(tmpDir, oldestRecentName))).toBe(false);
    for (const name of retainedNames) expect(existsSync(join(tmpDir, name))).toBe(true);
    for (const name of auditArchives) expect(existsSync(join(tmpDir, name))).toBe(true);

    new AuditWriter(fs, join(tmpDir, 'audit.tsv'), null, null, 1)
      .write('some_event', 'audit_after_prune');

    expect(existsSync(join(tmpDir, auditArchives[0]))).toBe(false);
    expect(existsSync(join(tmpDir, auditArchives[1]))).toBe(true);
    for (const name of retainedNames) expect(existsSync(join(tmpDir, name))).toBe(true);
  });

  // @verifies AuditLog-RETENTION-PRUNE
  it('returns the original archive delete failure after committing the current row', () => {
    vi.useFakeTimers({ now: new Date('2026-08-07T00:00:00.000Z') });
    const nodeFs = new NodeFileSystem({ baseDir: tmpDir });
    const tickPath = join(tmpDir, 'tick.tsv');
    const oldName = 'tick.20260701.tsv';
    const oldPath = join(tmpDir, oldName);
    nodeFs.writeAtomicSync(oldName, '2026-07-01T00:00:00.000Z\tseq=1\told\n');
    const deleteErr = Object.assign(new Error('EACCES: unlink blocked'), { code: 'EACCES' });
    let hits = 0;
    const fs = new Proxy(nodeFs, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === 'deleteSync') {
          return (path: string) => {
            if (path === oldPath) {
              hits += 1;
              throw deleteErr;
            }
            return target.deleteSync(path);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const outcome = new AuditWriter(fs, tickPath, null, 30, null)
      .write('daemon_liveness_heartbeat', 'after_prune_fail');

    expect(hits).toBe(1);
    if (outcome.kind !== 'committed_with_retention_failure') {
      throw new Error(`Expected retention failure, received ${outcome.kind}`);
    }
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.failures[0]).toMatchObject({ stage: 'archive_delete', path: oldPath });
    expect(outcome.failures[0].error).toBe(deleteErr);
    expect(outcome.error).toBe(deleteErr);
    expect(outcome.row).toContain('after_prune_fail');
    expect(readFileSync(tickPath, 'utf8')).toContain('after_prune_fail');
  });
});
