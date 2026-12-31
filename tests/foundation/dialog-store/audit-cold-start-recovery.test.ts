import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { DialogStore, DIALOG_AUDIT_EVENTS } from '../../../src/foundation/dialog-store/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditReader,
  createAuditWriter,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { makeSession } from '../../helpers/session-fixtures.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

describe('DialogStore audit cold-start and archive recovery', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let store: DialogStore;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('dialog-cold-start-');
    fs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
    store = new DialogStore(fs, 'dialog', audit, 'current.json', 'c1');
  });

  afterEach(async () => {
    audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
  });

  async function readAudit(): Promise<AuditRecord[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    const records: AuditRecord[] = [];
    try {
      for await (const record of reader.read()) records.push(record);
    } finally {
      reader.close();
    }
    return records;
  }

  function archivedSession(createdAt = '2024-01-01T00:00:00Z'): string {
    return JSON.stringify(makeSession({
      clawId: 'c1', createdAt, updatedAt: createdAt,
      systemPrompt: 'sp', messages: [{ role: 'user', content: 'hello' }],
    }));
  }

  // @verifies DialogStore-LOAD-SOURCES
  it('emits COLD_START when neither current.json nor archive exists', async () => {
    const result = await store.load();

    expect(result.source).toBe('empty');
    const records = await readAudit();
    expect(records.filter(record => record.type === DIALOG_AUDIT_EVENTS.COLD_START)).toHaveLength(1);
  });

  // @verifies DialogStore-LOAD-SOURCES
  it('emits ARCHIVE_EMPTY for an archive directory without JSON sessions', async () => {
    await fs.writeAtomic('dialog/archive/readme.txt', 'not a session');

    const result = await store.load();

    expect(result.source).toBe('empty');
    const records = await readAudit();
    expect(records.filter(record => record.type === DIALOG_AUDIT_EVENTS.ARCHIVE_EMPTY)).toHaveLength(1);
  });

  // @verifies DialogStore-LOAD-SOURCES
  // @verifies DialogStore-CORRUPTION-QUARANTINE
  it('quarantines every damaged archive before reporting all corrupted', async () => {
    await fs.writeAtomic('dialog/archive/1700000001_abc.json', 'not json');
    await fs.writeAtomic('dialog/archive/1700000000_def.json', '{ broken');

    const result = await store.load();

    expect(result.source).toBe('empty');
    const quarantined = await fs.list('dialog/archive/corrupted');
    expect(quarantined.map(entry => entry.name).sort()).toEqual([
      '1700000000_def.json', '1700000001_abc.json',
    ]);
    expect((await fs.list('dialog/archive')).filter(entry => entry.name.endsWith('.json'))).toEqual([]);
    const records = await readAudit();
    expect(records.filter(record => record.type === DIALOG_AUDIT_EVENTS.ARCHIVE_ALL_CORRUPTED))
      .toContainEqual(expect.objectContaining({ cols: ['scanned=2'] }));
  });

  // @verifies DialogStore-LOAD-SOURCES
  it('tries archives newest first and recovers the next valid session', async () => {
    await fs.writeAtomic('dialog/archive/1700000002_bad.json', 'not json');
    await fs.writeAtomic('dialog/archive/1700000001_good.json', archivedSession());
    await fs.writeAtomic('dialog/archive/1700000000_older.json', archivedSession('2023-01-01T00:00:00Z'));

    const result = await store.load();

    expect(result.source).toBe('archive');
    expect(result.session.createdAt).toBe('2024-01-01T00:00:00Z');
    expect(await fs.exists('dialog/archive/corrupted/1700000002_bad.json')).toBe(true);
    const records = await readAudit();
    expect(records.filter(record => record.type === DIALOG_AUDIT_EVENTS.RECOVERED))
      .toContainEqual(expect.objectContaining({ cols: expect.arrayContaining(['from=1700000001_good.json']) }));
    expect(records.filter(record => record.type === DIALOG_AUDIT_EVENTS.ARCHIVE_EMPTY)).toEqual([]);
  });

  // @verifies DialogStore-LOAD-SOURCES
  it('reuses createdAt cached from archive recovery on the next real save', async () => {
    const createdAt = '2024-06-15T12:00:00Z';
    await fs.writeAtomic('dialog/archive/1700000001_abc.json', archivedSession(createdAt));

    const result = await store.load();
    expect(result.source).toBe('archive');

    await store.save({ systemPrompt: 'new', messages: [], toolsForLLM: [] });
    const saved = JSON.parse(await fs.read('dialog/current.json'));
    expect(saved.createdAt).toBe(createdAt);
  });
});
