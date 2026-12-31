import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import {
  BlockIdIndex,
  DIALOG_AUDIT_EVENTS,
  DialogStore,
  DialogIOError,
} from '../../../src/foundation/dialog-store/index.js';
import { CorruptionError } from '../../../src/foundation/dialog-store/errors.js';
import { applyBlockIdAssignments } from '../../../src/foundation/dialog-store/apply-block-ids.js';
import type { DialogSaveSnapshot } from '../../../src/foundation/dialog-store/index.js';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditReader,
  createAuditWriter,
  makeTraceId,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { makeSession } from '../../helpers/session-fixtures.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

function fault(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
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

async function readAudit(auditFs: NodeFileSystem): Promise<AuditRecord[]> {
  const reader = createAuditReader(auditFs, 'audit.tsv');
  const records: AuditRecord[] = [];
  try {
    for await (const record of reader.read()) records.push(record);
  } finally {
    reader.close();
  }
  return records;
}

function events(records: AuditRecord[], type: string): AuditRecord[] {
  return records.filter(record => record.type === type);
}

const makeSnapshot = (): DialogSaveSnapshot => ({
  systemPrompt: 'sp',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  toolsForLLM: [],
});

describe('DialogStore real persistence and recovery', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('dialog-store-real-');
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

  // @verifies DialogStore-LOAD-SOURCES
  it('propagates current.json I/O errors without isolating the file', async () => {
    await fs.writeAtomic('dialog/current.json', JSON.stringify(makeSession({ clawId: 'c1' })));
    const faultFs = wrapFsFaults(fs, {
      read: async filePath => {
        if (filePath === 'dialog/current.json') throw fault('EIO');
        return fs.read(filePath);
      },
    });

    const result = await makeStore(faultFs).load();

    expect(result).toMatchObject({ source: 'io_error', session: null });
    expect(result.source === 'io_error' && result.error).toContain('EIO');
    expect(await fs.exists('dialog/current.json')).toBe(true);
    expect((await fs.list('dialog')).filter(entry => entry.name.includes('.corrupted.'))).toEqual([]);
    expect(events(await readAudit(auditFs), DIALOG_AUDIT_EVENTS.LOAD_FAILED))
      .toContainEqual(expect.objectContaining({ cols: expect.arrayContaining(['file=current.json']) }));
  });

  // @verifies DialogStore-LOAD-SOURCES
  it('returns a null session on current.json I/O error', async () => {
    await fs.writeAtomic('dialog/current.json', JSON.stringify(makeSession({ clawId: 'c1' })));
    const faultFs = wrapFsFaults(fs, {
      read: async filePath => {
        if (filePath === 'dialog/current.json') throw fault('EIO');
        return fs.read(filePath);
      },
    });

    const result = await makeStore(faultFs).load();

    expect(result.source).toBe('io_error');
    expect(result.session).toBeNull();
  });

  // @verifies DialogStore-CORRUPTION-QUARANTINE
  it('isolates corrupted current.json to a real timestamped file', async () => {
    await fs.writeAtomic('dialog/current.json', 'not valid json {{{');

    const result = await makeStore().load();

    expect(result.source).toBe('empty');
    expect(await fs.exists('dialog/current.json')).toBe(false);
    const isolated = (await fs.list('dialog')).filter(entry =>
      /^current\.json\.corrupted\.\d+_[a-z0-9]+$/.test(entry.name));
    expect(isolated).toHaveLength(1);
    expect(await fs.read(`dialog/${isolated[0].name}`)).toBe('not valid json {{{');
    expect(events(await readAudit(auditFs), DIALOG_AUDIT_EVENTS.CORRUPTED))
      .toContainEqual(expect.objectContaining({ cols: expect.arrayContaining(['file=current.json']) }));
  });

  // @verifies DialogStore-LOAD-SOURCES
  it('returns io_error when the public load path cannot list archives', async () => {
    const faultFs = wrapFsFaults(fs, {
      list: async directory => {
        if (directory === 'dialog/archive') throw fault('EACCES');
        return fs.list(directory);
      },
    });

    const result = await makeStore(faultFs).load();

    expect(result).toMatchObject({ source: 'io_error', session: null });
    expect(events(await readAudit(auditFs), DIALOG_AUDIT_EVENTS.LOAD_FAILED))
      .toContainEqual(expect.objectContaining({ cols: expect.arrayContaining(['file=archive']) }));
  });

  // @verifies DialogStore-CORRUPTION-QUARANTINE
  it('retries current.json after corruption when a valid file reappears', async () => {
    const store = makeStore();
    await fs.writeAtomic('dialog/current.json', 'not valid json {{{');
    expect((await store.load()).source).toBe('empty');
    expect(await fs.exists('dialog/current.json')).toBe(false);

    await fs.writeAtomic('dialog/current.json', JSON.stringify(makeSession({
      clawId: 'c1',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
      systemPrompt: 'recovered',
      messages: [{ role: 'user', content: 'hello' }],
    })));
    const result = await store.load();

    expect(result.source).toBe('current');
    expect(result.session.systemPrompt).toBe('recovered');
  });

  // @verifies DialogStore-LOAD-SOURCES
  it('recovers a valid archive after quarantining damaged current.json', async () => {
    await fs.writeAtomic('dialog/current.json', '{broken');
    await fs.writeAtomic('dialog/archive/1000_recover.json', JSON.stringify(makeSession({
      clawId: 'c1', systemPrompt: 'from archive', messages: [{ role: 'user', content: 'hello' }],
    })));

    const result = await makeStore().load();

    expect(result.source).toBe('archive');
    expect(result.session.systemPrompt).toBe('from archive');
    expect(events(await readAudit(auditFs), DIALOG_AUDIT_EVENTS.RECOVERED)).toHaveLength(1);
  });

  it('readArchive throws DialogIOError on an I/O read failure', async () => {
    await fs.writeAtomic('dialog/archive/1000_archive.json', '{}');
    const faultFs = wrapFsFaults(fs, {
      read: async filePath => {
        if (filePath === 'dialog/archive/1000_archive.json') throw fault('EIO');
        return fs.read(filePath);
      },
    });

    await expect(makeStore(faultFs).readArchive('1000_archive.json')).rejects.toBeInstanceOf(DialogIOError);
  });

  it('readArchive throws CorruptionError on JSON parse failure', async () => {
    await fs.writeAtomic('dialog/archive/1000_archive.json', 'not valid json {{{');

    await expect(makeStore().readArchive('1000_archive.json')).rejects.toBeInstanceOf(CorruptionError);
  });

  // @verifies DialogStore-SAVE
  it('round-trips the complete snapshot and business metadata through a new store', async () => {
    const store = makeStore();
    const cold = await store.load();
    const snapshot: DialogSaveSnapshot = {
      systemPrompt: 'round-trip-system',
      messages: [{
        role: 'user',
        origin: 'user',
        systemSubtype: 'inbox',
        addedAt: '2026-12-30T01:02:03.000Z',
        inboxId: 'inbox-round-trip',
        trimmed: { trimmedAt: '2026-12-30T01:03:00.000Z', originalContentBytes: 128, timesTrimmed: 1 },
        content: [{ type: 'text', text: 'preserve me' }],
      }],
      toolsForLLM: [{ name: 'lookup', description: 'lookup tool', input_schema: { type: 'object' } }],
      trace_id: makeTraceId('trace-round-trip'),
    };

    await store.save(snapshot);
    const raw = await fs.read('dialog/current.json');
    const disk = JSON.parse(raw) as Record<string, unknown>;
    const loaded = await makeStore().load();

    expect(loaded.source).toBe('current');
    expect(loaded.session).toMatchObject({
      version: 2,
      clawId: 'c1',
      createdAt: cold.session.createdAt,
      systemPrompt: snapshot.systemPrompt,
      messages: snapshot.messages,
      toolsForLLM: snapshot.toolsForLLM,
      trace_id: 'trace-round-trip',
    });
    expect(Number.isNaN(Date.parse(loaded.session.updatedAt))).toBe(false);
    expect(disk.createdAt).toBe(cold.session.createdAt);
    expect(disk.trace_id).toBe('trace-round-trip');
    expect(raw).not.toContain('cache_control');
    expect((await fs.list('dialog')).filter(entry => entry.name.startsWith('current.json'))).toHaveLength(1);
  });

  it('commits the main snapshot when index persistence fails and audits exactly once', async () => {
    const faultFs = wrapFsFaults(fs, {
      writeAtomicSync: (filePath, content) => {
        if (filePath === 'dialog/block-index.json') throw fault('EIO', 'EIO index');
        return fs.writeAtomicSync(filePath, content);
      },
    });

    const result = await makeStore(faultFs).save(makeSnapshot());

    expect(result.blockIndexPersisted).toBe(false);
    expect(JSON.parse(await fs.read('dialog/current.json')).messages).toHaveLength(1);
    const records = await readAudit(auditFs);
    expect(events(records, DIALOG_AUDIT_EVENTS.BLOCK_ID_INDEX_SAVE_FAILED)).toHaveLength(1);
    expect(events(records, DIALOG_AUDIT_EVENTS.SAVE_FAILED)).toEqual([]);
  });

  // @verifies DialogStore-SAVE
  it('rejects a main snapshot failure without writing the block index', async () => {
    const faultFs = wrapFsFaults(fs, {
      writeAtomic: async (filePath, content) => {
        if (filePath === 'dialog/current.json') throw fault('EIO', 'EIO current');
        return fs.writeAtomic(filePath, content);
      },
    });

    await expect(makeStore(faultFs).save(makeSnapshot())).rejects.toThrow('EIO current');

    expect(await fs.exists('dialog/current.json')).toBe(false);
    expect(await fs.exists('dialog/block-index.json')).toBe(false);
    const records = await readAudit(auditFs);
    expect(events(records, DIALOG_AUDIT_EVENTS.SAVE_FAILED)).toContainEqual(
      expect.objectContaining({ cols: expect.arrayContaining(['path=dialog/current.json']) }),
    );
    expect(events(records, DIALOG_AUDIT_EVENTS.BLOCK_ID_INDEX_SAVE_FAILED)).toEqual([]);
  });

  it('retries dirty index persistence on the next save', async () => {
    let failIndex = true;
    const faultFs = wrapFsFaults(fs, {
      writeAtomicSync: (filePath, content) => {
        if (failIndex && filePath === 'dialog/block-index.json') {
          failIndex = false;
          throw fault('EIO', 'EIO index');
        }
        return fs.writeAtomicSync(filePath, content);
      },
    });
    const store = makeStore(faultFs);

    expect((await store.save(makeSnapshot())).blockIndexPersisted).toBe(false);
    expect((await store.save(makeSnapshot())).blockIndexPersisted).toBe(true);
    expect(JSON.parse(await fs.read('dialog/block-index.json'))).toEqual(expect.any(Object));
  });

  // @verifies DialogStore-SAVE
  it('keeps caller data immutable and persists matching block IDs and index entries', async () => {
    const store = makeStore();
    const snapshot = makeSnapshot();
    const before = structuredClone(snapshot.messages);
    Object.freeze(snapshot.messages);
    Object.freeze(snapshot.messages[0]);
    Object.freeze((snapshot.messages[0].content as unknown[])[0]);

    const result = await store.save(snapshot);

    expect(snapshot.messages).toEqual(before);
    const callerBlocks = snapshot.messages[0].content as Array<{ blockId?: string }>;
    expect(callerBlocks[0].blockId).toBeUndefined();
    expect(result.assignedBlockIds).toHaveLength(1);
    const disk = JSON.parse(await fs.read('dialog/current.json'));
    expect(disk.messages[0].content[0].blockId).toBe(result.assignedBlockIds[0].blockId);
    const index = new BlockIdIndex(fs, 'dialog');
    index.load();
    expect(index.resolve(result.assignedBlockIds[0].shortId)).toBe(result.assignedBlockIds[0].blockId);
  });

  it('does not reassign IDs after applying returned assignments', async () => {
    const store = makeStore();
    const snapshot = makeSnapshot();

    const first = await store.save(snapshot);
    applyBlockIdAssignments(snapshot.messages, first.assignedBlockIds);
    const callerBlock = (snapshot.messages[0].content as Array<{ blockId?: string }>)[0];
    const second = await store.save(snapshot);

    expect(second.assignedBlockIds).toEqual([]);
    expect(callerBlock.blockId).toBe(first.assignedBlockIds[0].blockId);
  });

  it('assigns a fresh cloned ID when the caller does not apply assignments', async () => {
    const store = makeStore();
    const snapshot = makeSnapshot();

    const first = await store.save(snapshot);
    const second = await store.save(snapshot);

    expect(first.assignedBlockIds).toHaveLength(1);
    expect(second.assignedBlockIds).toHaveLength(1);
    expect(second.assignedBlockIds[0].blockId).not.toBe(first.assignedBlockIds[0].blockId);
  });

  it('does not reassign an existing block ID', async () => {
    const snapshot = makeSnapshot();
    (snapshot.messages[0].content as Array<{ blockId?: string }>)[0].blockId = 'existing-full-id';

    const result = await makeStore().save(snapshot);

    expect(result.assignedBlockIds).toEqual([]);
    const disk = JSON.parse(await fs.read('dialog/current.json'));
    expect(disk.messages[0].content[0].blockId).toBe('existing-full-id');
  });
});
