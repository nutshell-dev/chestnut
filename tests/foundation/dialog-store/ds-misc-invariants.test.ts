import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { makeSession } from '../../helpers/session-fixtures.js';
import {
  DIALOG_AUDIT_EVENTS,
  DialogStore,
  parseSessionData,
  performRegimeSwitch,
  type Message,
} from '../../../src/foundation/dialog-store/index.js';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditReader,
  createAuditWriter,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

function fault(code: string): Error {
  return Object.assign(new Error(`${code}: injected failure`), { code });
}

function wrapFsFaults(fs: FileSystem, overrides: Partial<FileSystem>): FileSystem {
  return new Proxy(fs, {
    get(target, property) {
      if (Reflect.has(overrides, property)) return Reflect.get(overrides, property);
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('DialogStore miscellaneous invariants with real persistence', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('dialog-misc-');
    fs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
  });

  afterEach(async () => {
    audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
  });

  function makeStore(fileSystem: FileSystem = fs): DialogStore {
    return new DialogStore(fileSystem, 'dialog', audit, 'current.json', 'c1');
  }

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

  async function writeRecoveryArchive(): Promise<void> {
    await fs.writeAtomic('dialog/archive/1000_recover.json', JSON.stringify(makeSession({
      clawId: 'c1',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'recovered' }],
    })));
  }

  describe('corruption re-entry and poisoned-state reset', () => {
    // @verifies DialogStore-CORRUPTION-QUARANTINE
    it('falls back to a real archive and audits when quarantine move fails', async () => {
      await fs.writeAtomic('dialog/current.json', '{ invalid json');
      await writeRecoveryArchive();
      const faultFs = wrapFsFaults(fs, {
        move: async (from, to) => {
          if (from === 'dialog/current.json' && to.includes('.corrupted.')) throw fault('EPERM');
          return fs.move(from, to);
        },
      });

      const result = await makeStore(faultFs).load();

      expect(result.source).toBe('archive');
      expect(result.session.messages).toHaveLength(1);
      const records = await readAudit();
      expect(records.filter(record => record.type === DIALOG_AUDIT_EVENTS.CORRUPTED)).toHaveLength(1);
      expect(records.filter(record => record.type === DIALOG_AUDIT_EVENTS.CORRUPTED_ISOLATE_FAILED)).toHaveLength(1);
      expect(await fs.exists('dialog/current.json')).toBe(true);
    });

    // @verifies DialogStore-CORRUPTION-QUARANTINE
    it('short-circuits a missing poisoned current.json without repeated corruption events', async () => {
      await fs.writeAtomic('dialog/current.json', '{ invalid json');
      await writeRecoveryArchive();
      const store = makeStore();

      const first = await store.load();
      expect(first.source).toBe('archive');
      expect(await fs.exists('dialog/current.json')).toBe(false);
      const firstRecords = await readAudit();
      expect(firstRecords.filter(record => record.type === DIALOG_AUDIT_EVENTS.CORRUPTED)).toHaveLength(1);
      expect(firstRecords.filter(record => record.type === DIALOG_AUDIT_EVENTS.RECOVERED)).toHaveLength(1);

      const second = await store.load();
      expect(second.source).toBe('archive');
      const secondRecords = await readAudit();
      expect(secondRecords.filter(record => record.type === DIALOG_AUDIT_EVENTS.CORRUPTED)).toHaveLength(1);
      expect(secondRecords.filter(record => record.type === DIALOG_AUDIT_EVENTS.RECOVERED)).toHaveLength(2);
    });

    // @verifies DialogStore-CORRUPTION-QUARANTINE
    it('resets a naturally poisoned state after save writes a fresh current.json', async () => {
      const store = makeStore();
      await fs.writeAtomic('dialog/current.json', '{broken');
      expect((await store.load()).source).toBe('empty');
      expect(await fs.exists('dialog/current.json')).toBe(false);

      await store.save({
        systemPrompt: 'test prompt', messages: [{ role: 'user', content: 'test msg' }], toolsForLLM: [],
      });
      const result = await store.load();

      expect(result.source).toBe('current');
      expect(result.session.systemPrompt).toBe('test prompt');
      expect(result.session.messages).toEqual([{ role: 'user', content: 'test msg' }]);
    });

    // @verifies DialogStore-CORRUPTION-QUARANTINE
    it('resets a naturally poisoned state across archive and the following save', async () => {
      const store = makeStore();
      await fs.writeAtomic('dialog/current.json', '{broken');
      expect((await store.load()).source).toBe('empty');

      await store.save({ systemPrompt: 'pre-archive', messages: [], toolsForLLM: [] });
      await store.archive();
      await store.save({ systemPrompt: 'post-archive', messages: [], toolsForLLM: [] });
      const result = await store.load();

      expect(result.source).toBe('current');
      expect(result.session.systemPrompt).toBe('post-archive');
    });
  });

  describe('readArchive path containment', () => {
    it.each(['../../current.json', 'foo/../../current.json', '..'])(
      'rejects traversal archive name %s', async filename => {
        await expect(makeStore().readArchive(filename)).rejects.toThrow(/Invalid archive filename/);
      },
    );
  });

  describe('public session validation', () => {
    it('normalizes version < 1 and persists the invariant audit', async () => {
      const outcome = parseSessionData({
        version: 0,
        clawId: 'c1',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
        systemPrompt: '',
        messages: [],
        toolsForLLM: [],
      }, 'session.json', audit);

      if (outcome.kind !== 'ok') throw new Error('expected ok outcome');
      expect(outcome.session.version).toBe(2);
      expect(await readAudit()).toContainEqual(expect.objectContaining({
        type: DIALOG_AUDIT_EVENTS.INVARIANT_FAILED,
        cols: ['field=version', 'got=0', 'fallback=2'],
      }));
    });

    it('filters damaged message entries and writes real invariant events', async () => {
      await fs.writeAtomic('dialog/current.json', JSON.stringify({
        version: 2,
        clawId: 'c1',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
        systemPrompt: '',
        messages: [
          { role: 'user', content: 'valid' },
          null,
          { role: 'assistant', content: 'also valid' },
          'not-an-object',
          { role: 'user', content: 'last valid' },
        ],
        toolsForLLM: [],
      }));

      const result = await makeStore().load();

      expect(result.session.messages.map(message => message.content))
        .toEqual(['valid', 'also valid', 'last valid']);
      const records = await readAudit();
      expect(records.filter(record =>
        record.type === DIALOG_AUDIT_EVENTS.INVARIANT_FAILED
        && record.cols.some(col => col.includes('messages.entry')),
      ).length).toBeGreaterThanOrEqual(2);
    });

    it('accepts explicitly shaped v1 and v2 sessions without invariant events', async () => {
      const store = makeStore();
      for (const version of [1, 2]) {
        await fs.writeAtomic('dialog/current.json', JSON.stringify({
          version,
          clawId: 'c1',
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-01T00:00:00.000Z',
          systemPrompt: '',
          messages: [],
          toolsForLLM: [],
        }));

        const result = await store.load();
        expect(result.session.version).toBe(version);
      }
      expect((await readAudit()).filter(record => record.type === DIALOG_AUDIT_EVENTS.INVARIANT_FAILED)).toEqual([]);
    });
  });

  describe('regime switch atomicity', () => {
    const oldMessages: Message[] = [{ role: 'user', content: 'hello from old regime' }];

    async function saveOldSession(): Promise<DialogStore> {
      const currentStore = makeStore();
      await currentStore.save({ systemPrompt: 'old-system-prompt', messages: oldMessages, toolsForLLM: [] });
      return currentStore;
    }

    // @verifies DialogStore-REGIME-SWITCH
    it('writes a readable recovery dump after new-session save failure and retries idempotently', async () => {
      const currentStore = await saveOldSession();
      let failNewWrite = true;
      const faultFs = wrapFsFaults(fs, {
        writeAtomic: async (filePath, content) => {
          if (failNewWrite && filePath === 'dialog/current.json') {
            failNewWrite = false;
            throw fault('EIO');
          }
          return fs.writeAtomic(filePath, content);
        },
      });
      const switchOpts = {
        strategy: 'all' as const,
        newSystemPrompt: 'new-system-prompt',
        currentStore,
        dialogStoreFactory: () => makeStore(faultFs),
        toolsForLLM: [],
        systemFs: faultFs,
        audit,
      };

      await expect(performRegimeSwitch(switchOpts)).rejects.toThrow('EIO');

      const recoveryEntries = (await fs.list('dialog'))
        .filter(entry => /^regime-switch-recovery-\d+\.json$/.test(entry.name));
      expect(recoveryEntries).toHaveLength(1);
      const recovery = JSON.parse(await fs.read(`dialog/${recoveryEntries[0].name}`));
      expect(recovery).toMatchObject({
        systemPrompt: 'new-system-prompt', repaired: oldMessages, original: oldMessages,
        strategy: 'all', reason: expect.stringContaining('EIO'),
      });
      const failedRecords = (await readAudit()).filter(record =>
        record.type === DIALOG_AUDIT_EVENTS.REGIME_SWITCH_FAILED);
      expect(failedRecords).toContainEqual(expect.objectContaining({
        cols: expect.arrayContaining(['phase=save', `recovery_path=dialog/${recoveryEntries[0].name}`]),
      }));

      const result = await performRegimeSwitch(switchOpts);
      expect(result).toMatchObject({ inheritedCount: 1, discardedCount: 0 });
      const loaded = await result.newStore.load();
      expect(loaded.session).toMatchObject({ systemPrompt: 'new-system-prompt', messages: oldMessages });
      expect(await currentStore.listArchives()).toHaveLength(1);
      expect((await readAudit()).filter(record =>
        record.type === DIALOG_AUDIT_EVENTS.ARCHIVE_ALREADY_ARCHIVED)).toHaveLength(1);
    });

    // @verifies DialogStore-REGIME-SWITCH
    it('stops immediately on archive failure without creating a new store or changing current.json', async () => {
      await saveOldSession();
      const before = await fs.read('dialog/current.json');
      const faultFs = wrapFsFaults(fs, {
        move: async (from, to) => {
          if (from === 'dialog/current.json') throw fault('EACCES');
          return fs.move(from, to);
        },
      });
      const dialogStoreFactory = vi.fn(() => makeStore());

      await expect(performRegimeSwitch({
        strategy: 'all', newSystemPrompt: 'new-system-prompt', currentStore: makeStore(faultFs),
        dialogStoreFactory, toolsForLLM: [], systemFs: fs, audit,
      })).rejects.toThrow('EACCES');

      expect(dialogStoreFactory).not.toHaveBeenCalled();
      expect(await fs.read('dialog/current.json')).toBe(before);
      expect(await readAudit()).toContainEqual(expect.objectContaining({
        type: DIALOG_AUDIT_EVENTS.REGIME_SWITCH_HARD_FAIL,
        cols: expect.arrayContaining(['phase=archive']),
      }));
    });

    // @verifies DialogStore-REGIME-SWITCH
    it('preserves the original save error and audits when both save and recovery dump fail', async () => {
      const currentStore = await saveOldSession();
      const faultFs = wrapFsFaults(fs, {
        writeAtomic: async (filePath, content) => {
          if (filePath === 'dialog/current.json' || filePath.startsWith('dialog/regime-switch-recovery-')) {
            throw fault(filePath === 'dialog/current.json' ? 'EIO' : 'EPERM');
          }
          return fs.writeAtomic(filePath, content);
        },
      });

      await expect(performRegimeSwitch({
        strategy: 'all', newSystemPrompt: 'new-system-prompt', currentStore,
        dialogStoreFactory: () => makeStore(faultFs), toolsForLLM: [], systemFs: faultFs, audit,
      })).rejects.toThrow('EIO');

      expect((await fs.list('dialog')).filter(entry => entry.name.startsWith('regime-switch-recovery-'))).toEqual([]);
      const records = await readAudit();
      expect(records).toContainEqual(expect.objectContaining({
        type: DIALOG_AUDIT_EVENTS.REGIME_SWITCH_FAILED,
        cols: expect.arrayContaining([
          'phase=save_and_dump',
          expect.stringMatching(/^recovery_path=dialog\/regime-switch-recovery-\d+\.json$/),
          expect.stringMatching(/^save_reason=.*EIO/),
          expect.stringMatching(/^dump_reason=.*EPERM/),
        ]),
      }));
    });
  });
});
