import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import {
  DialogStore,
  DIALOG_AUDIT_EVENTS,
  loadSessionFile,
  parseSessionData,
} from '../../../src/foundation/dialog-store/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditReader,
  createAuditWriter,
  makeTraceId,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

describe('DialogStore version invariants with real persistence', () => {
  let tempDir: string;
  let nodeFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let store: DialogStore;
  const filename = 'current.json';
  const clawId = 'test-claw';
  const base = {
    clawId,
    createdAt: '2026-05-18T00:00:00Z',
    updatedAt: '2026-05-18T00:00:00Z',
    systemPrompt: '',
    messages: [],
    toolsForLLM: [],
  };

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('dialog-version-');
    nodeFs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
    store = new DialogStore(nodeFs, '', audit, filename, clawId);
  });

  afterEach(async () => {
    expect(audit.disposeWithOutcome().observations.every(observation => observation.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
  });

  async function auditRows(): Promise<(string | number)[][]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    const records: AuditRecord[] = [];
    try {
      for await (const record of reader.read()) records.push(record);
    } finally {
      reader.close();
    }
    return records.map(record => [record.type, ...record.cols]);
  }

  describe('stored session version invariant', () => {
    // @verifies DialogStore-VERSION-MIGRATION
    it('rejects a future version and falls back to cold start', async () => {
      await nodeFs.writeAtomic(filename, JSON.stringify({ ...base, version: 999 }));

      const result = await store.load();

      expect(result.source).toBe('empty');
      expect(await auditRows()).toContainEqual([
        DIALOG_AUDIT_EVENTS.VERSION_UNKNOWN,
        'file=current.json', 'actual=999', 'current=2',
      ]);
    });

    // @verifies DialogStore-VERSION-MIGRATION
    it('migrates a stored v1 session to v2 with a real audit row', async () => {
      const { toolsForLLM: _omitted, ...v1 } = base;
      await nodeFs.writeAtomic(filename, JSON.stringify({
        ...v1, version: 1, systemPrompt: 'v1 prompt', messages: [{ role: 'user', content: 'hello' }],
      }));

      const result = await store.load();

      expect(result.source).toBe('current');
      expect(result.session.version).toBe(2);
      expect(result.session.toolsForLLM).toEqual([]);
      expect(result.session.systemPrompt).toBe('v1 prompt');
      expect(await auditRows()).toContainEqual([
        DIALOG_AUDIT_EVENTS.VERSION_MIGRATE, 'file=current.json', 'from=1', 'to=2',
      ]);
    });

    // @verifies DialogStore-VERSION-MIGRATION
    it('does not misidentify a future version without toolsForLLM as v1', async () => {
      const { toolsForLLM: _omitted, ...withoutTools } = base;
      await nodeFs.writeAtomic(filename, JSON.stringify({ ...withoutTools, version: 999 }));

      const result = await store.load();

      expect(result.source).toBe('empty');
      expect(result.session.createdAt).not.toBe(base.createdAt);
      expect(result.session.version).toBe(2);
      expect(await auditRows()).toContainEqual([
        DIALOG_AUDIT_EVENTS.VERSION_UNKNOWN,
        'file=current.json', 'actual=999', 'current=2',
      ]);
    });

    // @verifies DialogStore-VERSION-MIGRATION
    it('loadSessionFile agrees with store.load and parseSessionData on migration and rejection', async () => {
      const { toolsForLLM: _omitted, ...v1 } = base;
      const v1Session = {
        ...v1, version: 1, systemPrompt: 'v1 via file query', messages: [{ role: 'user', content: 'hi' }],
      };
      await nodeFs.writeAtomic('v1.json', JSON.stringify(v1Session));
      const storeV1 = await new DialogStore(nodeFs, '', audit, 'v1.json', clawId).load();
      const fileV1 = loadSessionFile(nodeFs, 'v1.json');
      expect(fileV1.kind).toBe('ok');
      if (fileV1.kind !== 'ok') throw new Error('expected ok session file outcome');
      expect(fileV1.session).toEqual(storeV1.session);
      expect(fileV1.session.version).toBe(2);
      expect(fileV1.session.toolsForLLM).toEqual([]);

      const future = { ...v1Session, version: 999, toolsForLLM: [] };
      await nodeFs.writeAtomic('future.json', JSON.stringify(future));
      expect(loadSessionFile(nodeFs, 'future.json')).toEqual({ kind: 'rejected', source: 'current' });
      expect(parseSessionData(future, 'future.json', audit)).toEqual({ kind: 'rejected', reason: 'future_version' });
      const storeFuture = await new DialogStore(nodeFs, '', audit, 'future.json', clawId).load();
      expect(storeFuture.source).toBe('empty');
      expect(storeFuture.session.version).toBe(2);

      const rows = await auditRows();
      expect(rows.some(row => row[0] === DIALOG_AUDIT_EVENTS.VERSION_MIGRATE)).toBe(true);
      expect(rows.filter(row => row[0] === DIALOG_AUDIT_EVENTS.VERSION_UNKNOWN).length).toBeGreaterThanOrEqual(2);
    });

    // @verifies DialogStore-SAVE
    it('preserves trace_id across save and load', async () => {
      await store.save({
        systemPrompt: '', messages: [], toolsForLLM: [], trace_id: makeTraceId('trace-abc-123'),
      });

      const result = await store.load();

      expect(result.session.trace_id).toBe('trace-abc-123');
      expect(JSON.parse(await nodeFs.read(filename)).trace_id).toBe('trace-abc-123');
    });
  });

  describe('parseSessionData version adjudication matrix', () => {
    // @verifies DialogStore-VERSION-MIGRATION
    it('rejects a future version with VERSION_UNKNOWN', async () => {
      const outcome = parseSessionData({ ...base, version: 999 }, 'future.json', audit);
      expect(outcome).toEqual({ kind: 'rejected', reason: 'future_version' });
      expect(await auditRows()).toEqual([[
        DIALOG_AUDIT_EVENTS.VERSION_UNKNOWN, 'file=future.json', 'actual=999', 'current=2',
      ]]);
    });

    // @verifies DialogStore-VERSION-MIGRATION
    it('rejects a future version without toolsForLLM before migration', async () => {
      const { toolsForLLM: _omitted, ...withoutTools } = base;
      const outcome = parseSessionData({ ...withoutTools, version: 999 }, 'future.json', audit);
      expect(outcome).toEqual({ kind: 'rejected', reason: 'future_version' });
      const rows = await auditRows();
      expect(rows.filter(row => row[0] === DIALOG_AUDIT_EVENTS.VERSION_MIGRATE)).toEqual([]);
      expect(rows.filter(row => row[0] === DIALOG_AUDIT_EVENTS.VERSION_UNKNOWN)).toHaveLength(1);
    });

    // @verifies DialogStore-VERSION-MIGRATION
    it('falls back to the current version for version < 1', async () => {
      const outcome = parseSessionData({ ...base, version: 0 }, 'session.json', audit);
      if (outcome.kind !== 'ok') throw new Error('expected ok outcome');
      expect(outcome.session.version).toBe(2);
      expect(await auditRows()).toEqual([[
        DIALOG_AUDIT_EVENTS.INVARIANT_FAILED, 'field=version', 'got=0', 'fallback=2',
      ]]);
    });

    // @verifies DialogStore-VERSION-MIGRATION
    it('falls back to the current version for a non-integer version', async () => {
      const outcome = parseSessionData({ ...base, version: 1.5 }, 'session.json', audit);
      if (outcome.kind !== 'ok') throw new Error('expected ok outcome');
      expect(outcome.session.version).toBe(2);
      expect(await auditRows()).toEqual([[
        DIALOG_AUDIT_EVENTS.INVARIANT_FAILED, 'field=version', 'got=1.5', 'reason=non_integer',
      ]]);
    });

    // @verifies DialogStore-VERSION-MIGRATION
    it('migrates v1 data through the public parser', async () => {
      const { toolsForLLM: _omitted, ...v1 } = base;
      const outcome = parseSessionData({ ...v1, version: 1 }, 'v1.json', audit);
      if (outcome.kind !== 'ok') throw new Error('expected ok outcome');
      expect(outcome.session.version).toBe(2);
      expect(outcome.session.toolsForLLM).toEqual([]);
      expect(await auditRows()).toEqual([[
        DIALOG_AUDIT_EVENTS.VERSION_MIGRATE, 'file=v1.json', 'from=1', 'to=2',
      ]]);
    });

    it('rejects non-object and array input without an audit row', async () => {
      for (const raw of [null, undefined, 42, 'str', [{ version: 2 }]]) {
        expect(parseSessionData(raw, 'bad.json', audit))
          .toEqual({ kind: 'rejected', reason: 'invalid_shape' });
      }
      expect(await auditRows()).toEqual([]);
    });
  });
});
