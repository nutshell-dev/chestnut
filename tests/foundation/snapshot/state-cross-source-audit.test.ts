import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditSnapshotStateCrossSource } from '../../../src/foundation/snapshot/state-cross-source-audit.js';
import { SNAPSHOT_AUDIT_EVENTS } from '../../../src/foundation/snapshot/audit-events.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const TEST_DIR = 'test-snapshot-dir';
const EVENT = SNAPSHOT_AUDIT_EVENTS.STATE_CROSS_SOURCE_MISMATCH;

describe('snapshot state-internal cross-source audit (phase 275 Step B + phase 285 Step A)', () => {
  let tempDir: string;
  let fs: FileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('snapshot-cross-source-audit-');
    fs = createNoFsyncFileSystem(tempDir);
    audit = createAuditWriter(fs, 'audit.tsv', null);
    reader = createAuditReader(fs, 'audit.tsv');
  });

  afterEach(async () => {
    reader.close();
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
  });

  async function readEvents(): Promise<Array<[string, ...string[]]>> {
    const events: Array<[string, ...string[]]> = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  }

  describe('ok branch', () => {
    // @verifies Snapshot-STATE-INVARIANTS
    it('{ kind: "ok" } → 0 emit', async () => {
      auditSnapshotStateCrossSource({ kind: 'ok' }, audit, 1000, TEST_DIR);
      expect(await readEvents()).toEqual([]);
    });
  });

  describe('SC-1: degraded 时 failures >= 0 整数', () => {
    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=0 → 0 emit', async () => {
      auditSnapshotStateCrossSource({ kind: 'degraded', failures: 0, degradedAt: 500 }, audit, 1000, TEST_DIR);
      expect(await readEvents()).toEqual([]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=3 → 0 emit', async () => {
      auditSnapshotStateCrossSource({ kind: 'degraded', failures: 3, degradedAt: 500 }, audit, 1000, TEST_DIR);
      expect(await readEvents()).toEqual([]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=-1 → emit sc1', async () => {
      auditSnapshotStateCrossSource({ kind: 'degraded', failures: -1, degradedAt: 500 }, audit, 1000, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=sc1_failures_invalid', 'actual=-1']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=1.5 → emit sc1', async () => {
      auditSnapshotStateCrossSource({ kind: 'degraded', failures: 1.5, degradedAt: 500 }, audit, 1000, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=sc1_failures_invalid', 'actual=1.5']]);
    });
  });

  describe('SC-3: degraded 时 degradedAt <= now', () => {
    // @verifies Snapshot-STATE-INVARIANTS
    it('degradedAt < now → 0 emit', async () => {
      auditSnapshotStateCrossSource({ kind: 'degraded', failures: 3, degradedAt: 500 }, audit, 1000, TEST_DIR);
      expect(await readEvents()).toEqual([]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('degradedAt == now → 0 emit', async () => {
      auditSnapshotStateCrossSource({ kind: 'degraded', failures: 3, degradedAt: 1000 }, audit, 1000, TEST_DIR);
      expect(await readEvents()).toEqual([]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('degradedAt > now → emit sc3', async () => {
      auditSnapshotStateCrossSource({ kind: 'degraded', failures: 3, degradedAt: 1500 }, audit, 1000, TEST_DIR);
      expect(await readEvents()).toEqual([
        [EVENT, `dir=${TEST_DIR}`, 'kind=sc3_degradedAt_in_future', 'degradedAt=1500', 'now=1000'],
      ]);
    });
  });

  describe('2 check 同时 trip', () => {
    // @verifies Snapshot-STATE-INVARIANTS
    it('SC-1 + SC-3 全违例 → 2 emit', async () => {
      auditSnapshotStateCrossSource(
        { kind: 'degraded', failures: -1.5, degradedAt: 9999 },
        audit,
        1000,
        TEST_DIR,
      );
      expect(await readEvents()).toEqual([
        [EVENT, `dir=${TEST_DIR}`, 'kind=sc1_failures_invalid', 'actual=-1.5'],
        [EVENT, `dir=${TEST_DIR}`, 'kind=sc3_degradedAt_in_future', 'degradedAt=9999', 'now=1000'],
      ]);
    });
  });
});
