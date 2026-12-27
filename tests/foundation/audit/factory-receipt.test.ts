import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAuditWriter,
  createSystemAudit,
  type AuditWriteOutcome,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';

describe('audit factory persistence receipts (Phase 2257 Step I)', () => {
  let tmpDir: string;
  let fs: NodeFileSystem;
  let audits: ConfirmedAuditLog[];

  beforeEach(() => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = mkdtempSync(join(tmpdir(), 'phase2257-audit-receipt-'));
    fs = new NodeFileSystem({ baseDir: tmpDir });
    audits = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const audit of audits) {
      for (const observation of audit.disposeWithOutcome().observations) {
        if (observation.kind === 'completed' && observation.result && observation.result.kind !== 'failed_retained') {
          rmSync(observation.result.path, { force: true });
        }
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function systemAudit(options?: Parameters<typeof createSystemAudit>[2]): ConfirmedAuditLog {
    const audit = createSystemAudit(fs, tmpDir, options);
    audits.push(audit);
    return audit;
  }

  // @verifies AuditLog-DURABLE-RECEIPT
  it('I1: the real single-file factory publicly returns the actual write receipt', () => {
    const audit = systemAudit();

    const outcome: AuditWriteOutcome = audit.write('factory_single', 'value=1');

    expect(outcome).toEqual({ kind: 'durable' });
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations).toHaveLength(1);
    // Fallback is a shared existing owner: a dump from another writer may be
    // reported here. Null is not a durability assertion or a required fixture.
    expect(disposal.observations[0]?.kind).toBe('completed');
  });

  // @verifies AuditLog-DURABLE-RECEIPT
  it('I1: the real routing factory publicly returns each routed writer receipt', () => {
    const audit = systemAudit({ typeToFile: new Map([['factory_tick', 'tick']]) });

    const tickOutcome: AuditWriteOutcome = audit.write('factory_tick', 'value=2');
    const auditOutcome: AuditWriteOutcome = audit.write('factory_default', 'value=3');

    expect(tickOutcome).toEqual({ kind: 'durable' });
    expect(auditOutcome).toEqual({ kind: 'durable' });
    expect(readFileSync(join(tmpDir, 'tick.tsv'), 'utf8')).toContain('factory_tick');
    expect(readFileSync(join(tmpDir, 'audit.tsv'), 'utf8')).toContain('factory_default');
  });

  it('I1: createAuditWriter exposes the same confirmed public capability', () => {
    const audit = createAuditWriter(fs, join(tmpDir, 'direct.tsv'));
    audits.push(audit);

    expect(audit.write('factory_direct')).toEqual({ kind: 'durable' });
    expect(audit.disposeWithOutcome().observations).toHaveLength(1);
  });

  it('I2: append failure returns pending_fallback without a duplicate append', () => {
    const appendError = new Error('append EIO');
    const append = vi.spyOn(fs, 'appendSync').mockImplementation(() => { throw appendError; });
    const sync = vi.spyOn(fs, 'syncSync');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const audit = systemAudit();

    const outcome = audit.write('factory_append_failure', 'value=4');

    expect(outcome.kind).toBe('pending_fallback');
    if (outcome.kind === 'pending_fallback') {
      expect(outcome.path).toBe(join(tmpDir, 'audit.tsv'));
      expect(outcome.error).toBe(appendError);
      expect(outcome.row).toContain('factory_append_failure');
    }
    expect(append).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();
  });

  // @verifies AuditLog-SYNC-FAILURE
  it('I2: sync failure returns committed_platform_limited without appending again', () => {
    const syncError = new Error('sync EIO');
    const append = vi.spyOn(fs, 'appendSync');
    const sync = vi.spyOn(fs, 'syncSync').mockImplementation(() => { throw syncError; });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const audit = systemAudit();

    const outcome = audit.write('factory_sync_failure', 'value=5');

    expect(outcome.kind).toBe('committed_platform_limited');
    if (outcome.kind === 'committed_platform_limited') {
      expect(outcome.path).toBe(join(tmpDir, 'audit.tsv'));
      expect(outcome.error).toBe(syncError);
      expect(outcome.row).toContain('factory_sync_failure');
    }
    expect(append).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
  });

  // @verifies AuditLog-ROTATION-FAILURE
  it('I2: retention failure preserves both row durability and the original failure', () => {
    const auditPath = join(tmpDir, 'audit.tsv');
    writeFileSync(auditPath, 'existing row\n');
    const retentionError = new Error('rotation EIO');
    const append = vi.spyOn(fs, 'appendSync');
    const sync = vi.spyOn(fs, 'syncSync');
    vi.spyOn(fs, 'moveSync').mockImplementation(() => { throw retentionError; });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const audit = systemAudit({ maxSizeMb: 0.000001 });

    const outcome = audit.write('factory_retention_failure', 'value=6');

    expect(outcome.kind).toBe('committed_with_retention_failure');
    if (outcome.kind === 'committed_with_retention_failure') {
      expect(outcome.path).toBe(auditPath);
      expect(outcome.error).toBe(retentionError);
      expect(outcome.row).toContain('factory_retention_failure');
      expect(outcome.failures).toEqual([
        { stage: 'size_rotation', path: auditPath, error: retentionError },
      ]);
    }
    expect(append).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
  });
});
