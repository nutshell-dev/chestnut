import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertSnapshotStateShape } from '../../../src/foundation/snapshot/invariants.js';
import { SNAPSHOT_AUDIT_EVENTS } from '../../../src/foundation/snapshot/audit-events.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const TEST_DIR = 'test-snapshot-dir';
const EVENT = SNAPSHOT_AUDIT_EVENTS.STATE_INVARIANT_VIOLATED;

describe('snapshot state shape invariant (phase 275 Step A + phase 285 Step A)', () => {
  let tempDir: string;
  let fs: FileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('snapshot-invariants-audit-');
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

  describe('state 根 check', () => {
    // @verifies Snapshot-STATE-INVARIANTS
    it('state=null → emit kind=state_not_object', async () => {
      assertSnapshotStateShape(null, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=state_not_object', 'actual=object']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('state=42 → emit kind=state_not_object', async () => {
      assertSnapshotStateShape(42, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=state_not_object', 'actual=number']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('state=字符串 → emit kind=state_not_object', async () => {
      assertSnapshotStateShape('bad', audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=state_not_object', 'actual=string']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('state={kind: 1} → emit kind=kind_invalid', async () => {
      assertSnapshotStateShape({ kind: 1 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=kind_invalid', 'actual=1']]);
    });
  });

  describe('ok branch', () => {
    // @verifies Snapshot-STATE-INVARIANTS
    it('{ kind: "ok" } → 0 emit', async () => {
      assertSnapshotStateShape({ kind: 'ok' }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([]);
    });
  });

  describe('degraded branch', () => {
    // @verifies Snapshot-STATE-INVARIANTS
    it('合法 degraded → 0 emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: 3, degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=0 → 0 emit（边界合法）', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: 0, degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures 缺省 → emit kind=failures_invalid', async () => {
      assertSnapshotStateShape({ kind: 'degraded', degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=failures_invalid', 'actual=undefined']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=NaN → emit kind=failures_invalid', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: NaN, degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=failures_invalid', 'actual=NaN']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=Infinity → emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: Infinity, degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=failures_invalid', 'actual=Infinity']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=-Infinity → emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: -Infinity, degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=failures_invalid', 'actual=-Infinity']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=-1 → emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: -1, degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=failures_invalid', 'actual=-1']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=1.5 → emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: 1.5, degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=failures_invalid', 'actual=1.5']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('failures=字符串 → emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: '3', degradedAt: 12345 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=failures_invalid', 'actual=3']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('degradedAt 缺省 → emit kind=degradedAt_invalid', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: 1 }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=degradedAt_invalid', 'actual=undefined']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('degradedAt=NaN → emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: 1, degradedAt: NaN }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=degradedAt_invalid', 'actual=NaN']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('degradedAt=Infinity → emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: 1, degradedAt: Infinity }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=degradedAt_invalid', 'actual=Infinity']]);
    });

    // @verifies Snapshot-STATE-INVARIANTS
    it('degradedAt=字符串 → emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: 1, degradedAt: 'now' }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([[EVENT, `dir=${TEST_DIR}`, 'kind=degradedAt_invalid', 'actual=now']]);
    });
  });

  describe('多违例独立 emit', () => {
    // @verifies Snapshot-STATE-INVARIANTS
    it('failures + degradedAt 均非法 → 2 emit', async () => {
      assertSnapshotStateShape({ kind: 'degraded', failures: 'bad', degradedAt: 'worse' }, audit, TEST_DIR);
      expect(await readEvents()).toEqual([
        [EVENT, `dir=${TEST_DIR}`, 'kind=failures_invalid', 'actual=bad'],
        [EVENT, `dir=${TEST_DIR}`, 'kind=degradedAt_invalid', 'actual=worse'],
      ]);
    });
  });
});
