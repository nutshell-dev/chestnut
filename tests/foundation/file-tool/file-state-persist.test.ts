/** Phase 2281 Step C: strict v2 read-state recovery and evidence-preserving upgrades. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import * as path from 'path';
import { promises as fs } from 'fs';
import { NodeFileSystem, type AtomicWriteResult, type FileSystem } from '../../../src/foundation/fs/index.js';
import {
  persistReadFileState,
  loadReadFileState,
  clearReadFileState,
  READ_STATE_FILE,
  READ_STATE_HISTORY_DIR,
} from '../../../src/foundation/file-tool/file-state-persist.js';
import { FILE_TOOL_AUDIT_EVENTS } from '../../../src/foundation/file-tool/audit-events.js';
import type { ExecContext, FileState } from '../../../src/foundation/tools/types.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { makeAudit } from '../../helpers/audit.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('file-state-persist v2', () => {
  let tempDir: string;
  let nfs: NodeFileSystem;
  let auditHelper: ReturnType<typeof makeAudit>;
  let baseCtx: Pick<ExecContext, 'fs' | 'auditWriter' | 'readFileState' | 'persistReadFileState'>;

  beforeEach(async () => {
    tempDir = await createTempDir();
    nfs = new NodeFileSystem({ baseDir: tempDir });
    auditHelper = makeAudit();
    baseCtx = {
      fs: nfs,
      auditWriter: auditHelper.audit,
      readFileState: new Map(),
      persistReadFileState: true,
    };
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  function statePath(): string {
    return path.join(tempDir, READ_STATE_FILE);
  }

  function archivePath(raw: string): string {
    return `${READ_STATE_HISTORY_DIR}/${sha256(raw)}.json`;
  }

  function loadEvents(): ReturnType<typeof makeAudit>['events'] {
    return auditHelper.events.filter((e) => e[0] === FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_LOADED);
  }

  function persistFailures(): ReturnType<typeof makeAudit>['events'] {
    return auditHelper.events.filter((e) => e[0] === FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_PERSIST_FAILED);
  }

  it('writes strict JSON v2 with only hash/isFullRead credentials', async () => {
    baseCtx.readFileState.set('clawspace/notes.md', { hash: HASH_A, isFullRead: true });

    await persistReadFileState(baseCtx as ExecContext);

    const parsed = JSON.parse(await fs.readFile(statePath(), 'utf8'));
    expect(parsed.version).toBe(2);
    expect(parsed.entries['clawspace/notes.md']).toEqual({ hash: HASH_A, isFullRead: true });
    expect(parsed.entries['clawspace/notes.md']).not.toHaveProperty('timestamp');
    expect(parsed.updated_at).toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(persistFailures()).toEqual([]);
  });

  it('is a no-op when persist flag is false (subagent semantic)', async () => {
    baseCtx.persistReadFileState = false;
    baseCtx.readFileState.set('foo.md', { hash: HASH_A, isFullRead: false });
    await persistReadFileState(baseCtx as ExecContext);
    await expect(fs.access(statePath())).rejects.toThrow();
  });

  it('returns empty Map silently when the source is missing', async () => {
    expect((await loadReadFileState(nfs, auditHelper.audit)).size).toBe(0);
    expect(loadEvents()).toEqual([]);
  });

  it('round-trips a valid v2 snapshot and records version and entry count', async () => {
    const original: FileState = { hash: HASH_A, isFullRead: false };
    baseCtx.readFileState.set('clawspace/big.md', original);
    await persistReadFileState(baseCtx as ExecContext);

    expect((await loadReadFileState(nfs, auditHelper.audit)).get('clawspace/big.md')).toEqual(original);
    expect(loadEvents()).toHaveLength(1);
    expect(loadEvents()[0].join(' ')).toContain('result=ok version=2 entry_count=1');
  });

  it('returns empty and audits parse_failed for corrupt JSON without changing it', async () => {
    const raw = '{not valid json';
    await fs.writeFile(statePath(), raw);
    expect((await loadReadFileState(nfs, auditHelper.audit)).size).toBe(0);
    expect(loadEvents()[0].join(' ')).toContain('result=parse_failed');
    expect(await fs.readFile(statePath(), 'utf8')).toBe(raw);
  });

  it.each([
    ['v1', JSON.stringify({
      version: 1,
      updated_at: '2024-01-01T00:00:00.000Z',
      entries: { 'clawspace/old.md': { hash: HASH_A, timestamp: 1, isFullRead: true } },
    })],
    ['unknown version', JSON.stringify({ version: 99, updated_at: '', entries: {} })],
  ])('C08: %s is never authorized; durable raw-text archive precedes the v2 upgrade', async (_label, raw) => {
    await fs.writeFile(statePath(), raw);
    expect((await loadReadFileState(nfs, auditHelper.audit)).size).toBe(0);
    expect(await fs.readFile(statePath(), 'utf8')).toBe(raw);
    expect(loadEvents()[0].join(' ')).toContain('result=skipped_unknown_version');

    const inMemory = new Map([['clawspace/new.md', { hash: HASH_B, isFullRead: true }]]);
    baseCtx.readFileState = inMemory;
    await persistReadFileState(baseCtx as ExecContext);

    expect(await nfs.read(archivePath(raw))).toBe(raw);
    const upgradedRaw = await fs.readFile(statePath(), 'utf8');
    expect(JSON.parse(upgradedRaw).version).toBe(2);
    expect((await loadReadFileState(nfs, auditHelper.audit)).get('clawspace/new.md')).toEqual({
      hash: HASH_B,
      isFullRead: true,
    });
    expect(baseCtx.readFileState).toBe(inMemory);
  });

  it('valid v2 updates do not create per-step history', async () => {
    baseCtx.readFileState.set('a.md', { hash: HASH_A, isFullRead: true });
    await persistReadFileState(baseCtx as ExecContext);
    baseCtx.readFileState.set('b.md', { hash: HASH_B, isFullRead: false });
    await persistReadFileState(baseCtx as ExecContext);

    const parsed = JSON.parse(await fs.readFile(statePath(), 'utf8'));
    expect(parsed.version).toBe(2);
    expect(Object.keys(parsed.entries).sort()).toEqual(['a.md', 'b.md']);
    await expect(fs.access(path.join(tempDir, READ_STATE_HISTORY_DIR))).rejects.toThrow();
  });

  it.each([
    ['invalid hash', 'bad.md', { hash: 'xyz', isFullRead: true }, 'invalid_hash'],
    ['truthy string false', 'bad.md', { hash: HASH_A, isFullRead: 'false' }, 'isFullRead_must_be_a_boolean'],
    ['array entry', 'bad.md', [], 'entry_must_be_an_object'],
    ['absolute path', '/tmp/escape.md', { hash: HASH_A, isFullRead: true }, 'invalid_path'],
    ['escaping path', '../escape.md', { hash: HASH_A, isFullRead: true }, 'invalid_path'],
  ])('C10: %s invalidates the entire v2 document and is archived before replacement', async (_label, badPath, badEntry, reason) => {
    const raw = JSON.stringify({
      version: 2,
      updated_at: '2026-01-01T00:00:00.000Z',
      entries: {
        'good.md': { hash: HASH_B, isFullRead: true },
        [badPath]: badEntry,
      },
    });
    await fs.writeFile(statePath(), raw);

    const loaded = await loadReadFileState(nfs, auditHelper.audit);
    expect(loaded.size).toBe(0);
    expect(loaded.has('good.md')).toBe(false);
    const event = loadEvents()[0].join(' ');
    expect(event).toContain('result=skipped_entry_invalid');
    expect(event).toContain('version=2');
    expect(event).toContain(`path=${badPath}`);
    expect(event).toContain(`reason=${reason}`);

    baseCtx.readFileState.set('new.md', { hash: HASH_A, isFullRead: false });
    await persistReadFileState(baseCtx as ExecContext);
    expect(await nfs.read(archivePath(raw))).toBe(raw);
    expect(JSON.parse(await fs.readFile(statePath(), 'utf8')).version).toBe(2);
  });

  it('C10: invalid v2 outer shape is not authorized and its raw source is archived', async () => {
    const raw = JSON.stringify({ version: 2, updated_at: 1, entries: {} });
    await fs.writeFile(statePath(), raw);
    expect((await loadReadFileState(nfs, auditHelper.audit)).size).toBe(0);
    expect(loadEvents()[0].join(' ')).toContain('updated_at_must_be_a_string');

    await persistReadFileState(baseCtx as ExecContext);
    expect(await nfs.read(archivePath(raw))).toBe(raw);
  });

  it('C09: archive throw preserves the old main file and current Map with full audit facts', async () => {
    const raw = JSON.stringify({ version: 1, updated_at: '', entries: {} });
    await fs.writeFile(statePath(), raw);
    baseCtx.readFileState.set('current.md', { hash: HASH_A, isFullRead: true });
    const before = new Map(baseCtx.readFileState);
    let mainWrites = 0;
    const error = Object.assign(new Error('archive EIO'), { code: 'EIO' });
    baseCtx.fs = new Proxy(nfs, {
      get(target, prop) {
        if (prop === 'writeAtomic') return async (p: string, content: string) => {
          if (p === archivePath(raw)) throw error;
          if (p === READ_STATE_FILE) mainWrites++;
          return target.writeAtomic(p, content);
        };
        return Reflect.get(target, prop, target);
      },
    }) as FileSystem;

    await persistReadFileState(baseCtx as ExecContext);
    expect(await fs.readFile(statePath(), 'utf8')).toBe(raw);
    expect(baseCtx.readFileState).toEqual(before);
    expect(mainWrites).toBe(0);
    const event = persistFailures()[0];
    expect(event).toContain('op=archive_before_upgrade');
    expect(event).toContain(`path=${READ_STATE_FILE}`);
    expect(event).toContain(`archive_path=${archivePath(raw)}`);
    expect(event).toContain('commit=failed');
    expect(event.join(' ')).toContain('EIO');
  });

  it.each(['committed_platform_limited', 'committed_durability_unknown'] as const)(
    'C09: archive %s is committed but not durable, so the old main file is not replaced',
    async (kind) => {
      const raw = '{broken legacy evidence';
      await fs.writeFile(statePath(), raw);
      baseCtx.readFileState.set('current.md', { hash: HASH_A, isFullRead: true });
      const before = new Map(baseCtx.readFileState);
      const error = Object.assign(new Error(`synthetic ${kind}`), { code: 'EIO' });
      let mainWrites = 0;
      baseCtx.fs = new Proxy(nfs, {
        get(target, prop) {
          if (prop === 'writeAtomic') return async (p: string, content: string) => {
            if (p === archivePath(raw)) {
              await target.writeAtomic(p, content);
              return { kind, error } as AtomicWriteResult;
            }
            if (p === READ_STATE_FILE) mainWrites++;
            return target.writeAtomic(p, content);
          };
          return Reflect.get(target, prop, target);
        },
      }) as FileSystem;

      await persistReadFileState(baseCtx as ExecContext);
      expect(await nfs.read(archivePath(raw))).toBe(raw);
      expect(await fs.readFile(statePath(), 'utf8')).toBe(raw);
      expect(baseCtx.readFileState).toEqual(before);
      expect(mainWrites).toBe(0);
      const event = persistFailures()[0];
      expect(event).toContain('op=archive_before_upgrade');
      expect(event).toContain('stage=durability');
      expect(event).toContain(`archive_path=${archivePath(raw)}`);
      expect(event).toContain(`commit=${kind}`);
      expect(event.join(' ')).toContain('EIO');
    },
  );

  it('C09: an old-source read error is not treated as absence and never writes v2', async () => {
    const raw = JSON.stringify({ version: 1, updated_at: '', entries: {} });
    await fs.writeFile(statePath(), raw);
    baseCtx.readFileState.set('current.md', { hash: HASH_A, isFullRead: true });
    const before = new Map(baseCtx.readFileState);
    let writes = 0;
    baseCtx.fs = new Proxy(nfs, {
      get(target, prop) {
        if (prop === 'read') return async (p: string) => {
          if (p === READ_STATE_FILE) throw Object.assign(new Error('source EACCES'), { code: 'EACCES' });
          return target.read(p);
        };
        if (prop === 'writeAtomic') return async (p: string, content: string) => {
          writes++;
          return target.writeAtomic(p, content);
        };
        return Reflect.get(target, prop, target);
      },
    }) as FileSystem;

    await persistReadFileState(baseCtx as ExecContext);
    expect(writes).toBe(0);
    expect(await fs.readFile(statePath(), 'utf8')).toBe(raw);
    expect(baseCtx.readFileState).toEqual(before);
    const event = persistFailures()[0];
    expect(event).toContain('op=read_existing');
    expect(event).toContain(`path=${READ_STATE_FILE}`);
    expect(event).toContain('commit=not_attempted');
    expect(event.join(' ')).toContain('EACCES');
  });

  it.each(['committed_platform_limited', 'committed_durability_unknown'] as const)(
    'a v2 main-file %s is recorded as committed and is not retried or deleted',
    async (kind) => {
      baseCtx.readFileState.set('current.md', { hash: HASH_A, isFullRead: true });
      let writes = 0;
      const error = Object.assign(new Error(`synthetic ${kind}`), { code: 'EIO' });
      baseCtx.fs = new Proxy(nfs, {
        get(target, prop) {
          if (prop === 'writeAtomic') return async (p: string, content: string) => {
            if (p !== READ_STATE_FILE) return target.writeAtomic(p, content);
            writes++;
            await target.writeAtomic(p, content);
            return { kind, error } as AtomicWriteResult;
          };
          return Reflect.get(target, prop, target);
        },
      }) as FileSystem;

      await persistReadFileState(baseCtx as ExecContext);
      expect(writes).toBe(1);
      expect(JSON.parse(await fs.readFile(statePath(), 'utf8')).version).toBe(2);
      const event = persistFailures()[0];
      expect(event).toContain('op=write');
      expect(event).toContain('stage=durability');
      expect(event).toContain(`commit=${kind}`);
    },
  );

  it('clear empties the Map and deletes only the current state file', async () => {
    baseCtx.readFileState.set('a.md', { hash: HASH_A, isFullRead: true });
    await persistReadFileState(baseCtx as ExecContext);
    await clearReadFileState(baseCtx as ExecContext);
    expect(baseCtx.readFileState.size).toBe(0);
    await expect(fs.access(statePath())).rejects.toThrow();
  });

  it('clear handles missing files and subagent contexts without persistence errors', async () => {
    baseCtx.readFileState.set('a.md', { hash: HASH_A, isFullRead: true });
    await clearReadFileState(baseCtx as ExecContext);
    expect(baseCtx.readFileState.size).toBe(0);
    expect(persistFailures()).toEqual([]);

    baseCtx.persistReadFileState = false;
    baseCtx.readFileState.set('a.md', { hash: HASH_A, isFullRead: true });
    await clearReadFileState(baseCtx as ExecContext);
    expect(baseCtx.readFileState.size).toBe(0);
  });
});
