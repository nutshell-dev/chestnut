import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import {
  BlockIdIndex,
  createDialogStore,
  DIALOG_AUDIT_EVENTS,
  DialogStore,
  lookupContentByBlockId,
  lookupContentByToolUseId,
  parseSessionData,
  performRegimeSwitch,
} from '../../../src/foundation/dialog-store/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditReader,
  createAuditWriter,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

class ExistsFailureFs extends NodeFileSystem {
  override existsSync(_relativePath: string): boolean {
    throw new Error('denied');
  }
}

function collectSink(rows: (string | number)[][]) {
  return {
    write(type: string, ...cols: (string | number)[]): void {
      rows.push([type, ...cols]);
    },
  };
}

describe('DialogStore write-only audit capability', () => {
  let root: string;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;

  beforeEach(async () => {
    root = await createTrackedTempDir('chestnut-test-');
    auditFs = new NodeFileSystem({ baseDir: path.join(root, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
  });

  afterEach(async () => {
    audit.disposeWithOutcome();
    await cleanupTempDir(root);
  });

  function mirroredSink(rows: (string | number)[][]) {
    const sink = collectSink(rows);
    return {
      write(type: string, ...cols: (string | number)[]): void {
        sink.write(type, ...cols);
        audit.write(type, ...cols);
      },
    };
  }

  async function readAuditRows(): Promise<(string | number)[][]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    const records: AuditRecord[] = [];
    try {
      for await (const record of reader.read()) records.push(record);
    } finally {
      reader.close();
    }
    return records.map(record => [record.type, ...record.cols]);
  }

  // @verifies DialogStore-SAVE
  it('persists, validates and reloads with an unbranded write-only sink', async () => {
    const rows: (string | number)[][] = [];
    const sink = mirroredSink(rows);
    const fs = new NodeFileSystem({ baseDir: root });
    const store = createDialogStore(fs, '', sink, 'current.json', 'claw-a');
    await store.save({
      systemPrompt: 'system', toolsForLLM: [],
      messages: [{ role: 'user', content: 'first' }, { role: 'user', content: 'second' }],
    });
    const loaded = await new DialogStore(fs, '', sink, 'current.json', 'claw-a').load();
    expect(loaded.source).toBe('current');
    if (loaded.source !== 'current') throw new Error('expected current snapshot');
    expect(loaded.session.systemPrompt).toBe('system');
    expect(loaded.session.messages.map(message => message.content)).toEqual(['first', 'second']);
    expect(loaded.session.toolsForLLM).toEqual([]);
    expect(rows.filter(row => row[0] === DIALOG_AUDIT_EVENTS.DIALOG_INVARIANT_VIOLATED)).toEqual([[
      DIALOG_AUDIT_EVENTS.DIALOG_INVARIANT_VIOLATED,
      'kind=consecutive_plain_user_chat', 'prev_idx=0', 'curr_idx=1', 'messages_length=2',
    ]]);
    expect(await readAuditRows()).toEqual(rows);
  });

  describe('public validation entry accepts optional write-only sinks', () => {
    it('parseSessionData rejects a future version with the exact version-unknown row', () => {
      const rows: (string | number)[][] = [];
      const outcome = parseSessionData({ version: 999 }, 'future.json', collectSink(rows));
      expect(outcome).toEqual({ kind: 'rejected', reason: 'future_version' });
      expect(rows).toEqual([[
        DIALOG_AUDIT_EVENTS.VERSION_UNKNOWN,
        'file=future.json', 'actual=999', 'current=2',
      ]]);
    });

    it('parseSessionData fills the clawId fallback and keeps messages unchanged via a sink', () => {
      const rows: (string | number)[][] = [];
      const outcome = parseSessionData({
        version: 2,
        createdAt: '2026-08-09T00:00:00.000Z',
        updatedAt: '2026-08-09T00:00:00.000Z',
        systemPrompt: 'prompt',
        messages: [{ role: 'user', content: 'hello' }],
        toolsForLLM: [],
      }, 'session.json', collectSink(rows), 'fallback-claw');
      if (outcome.kind !== 'ok') throw new Error('expected ok outcome');
      expect(outcome.session.clawId).toBe('fallback-claw');
      expect(outcome.session.messages).toEqual([{ role: 'user', content: 'hello' }]);
      expect(rows).toEqual([]);
    });

    // @verifies DialogStore-PARSE-OPTIONAL-AUDIT
    it('parseSessionData stays callable with the audit argument omitted', () => {
      const outcome = parseSessionData({
        version: 2,
        createdAt: '2026-08-09T00:00:00.000Z',
        updatedAt: '2026-08-09T00:00:00.000Z',
        systemPrompt: 'prompt',
        messages: [{ role: 'user', content: 'hello' }],
        toolsForLLM: [],
      }, 'session.json');
      if (outcome.kind !== 'ok') throw new Error('expected ok outcome');
      expect(outcome.session.version).toBe(2);
      expect(outcome.session.clawId).toBeUndefined();
      expect(outcome.session.messages).toEqual([{ role: 'user', content: 'hello' }]);
    });
  });

  describe('lookup io_error paths when the first existsSync throws', () => {
    it('lookupContentByToolUseId reports io_error with the exact audit row', () => {
      const rows: (string | number)[][] = [];
      const fs = new ExistsFailureFs({ baseDir: root });
      const result = lookupContentByToolUseId(fs, '', 'tool-1', undefined, collectSink(rows));
      expect(result).toEqual({ source: 'unavailable', reason: 'io_error', detail: ['denied'] });
      expect(rows).toEqual([[
        DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
        'dir=dialog', 'toolUseId=tool-1', 'reason=denied',
      ]]);
    });

    it('lookupContentByBlockId reports io_error with its string detail and exact audit row', () => {
      const rows: (string | number)[][] = [];
      const fs = new ExistsFailureFs({ baseDir: root });
      const result = lookupContentByBlockId(fs, '', 'block-1', new BlockIdIndex(fs, ''), collectSink(rows));
      expect(result).toEqual({ source: 'unavailable', reason: 'io_error', detail: 'denied' });
      expect(rows).toEqual([[
        DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
        'dir=dialog', 'blockId=block-1', 'reason=denied',
      ]]);
    });
  });

  // @verifies DialogStore-REGIME-SWITCH
  it('runs a real performRegimeSwitch flow with matching disk audit events', async () => {
    const rows: (string | number)[][] = [];
    const sink = mirroredSink(rows);
    const fs = new NodeFileSystem({ baseDir: root });
    const oldStore = createDialogStore(fs, '', sink, 'current.json', 'claw-regime');
    await oldStore.save({
      systemPrompt: 'old', messages: [{ role: 'user', content: 'old' }], toolsForLLM: [],
    });

    const result = await performRegimeSwitch({
      strategy: 'all',
      newSystemPrompt: 'new',
      currentStore: oldStore,
      dialogStoreFactory: () => new DialogStore(fs, '', sink, 'current.json', 'claw-regime'),
      toolsForLLM: [],
      systemFs: fs,
      audit: sink,
    });

    expect(result.inheritedCount).toBe(1);
    expect(result.discardedCount).toBe(0);
    const loaded = await result.newStore.load();
    expect(loaded.source).toBe('current');
    if (loaded.source !== 'current') throw new Error('expected current snapshot after regime switch');
    expect(loaded.session.systemPrompt).toBe('new');
    expect(loaded.session.messages).toEqual([{ role: 'user', content: 'old' }]);
    expect(fs.listSync('archive').filter(entry => entry.isFile && entry.name.endsWith('.json'))).toHaveLength(1);

    const expectedRegimeRows = [
      [DIALOG_AUDIT_EVENTS.REGIME_SWITCH_COMMITTED, 'strategy=all', 'inherited=1'],
      [DIALOG_AUDIT_EVENTS.REGIME_SWITCH, 'strategy=all', 'inherited=1', 'discarded=0'],
    ];
    expect(rows).toEqual(expectedRegimeRows);
    expect(await readAuditRows()).toEqual(expectedRegimeRows);
  });
});
