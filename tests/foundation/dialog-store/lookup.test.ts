/**
 * Phase 147 Step B: dialog-store lookupContentByToolUseId + 4 级降级路径 invariant tests
 * （Phase 2470：真实 NodeFileSystem + 独立 auditDir 真实 AuditWriter/AuditReader）
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  lookupContentByToolUseId,
  lookupContentByBlockId,
  type LookupResult,
} from '../../../src/foundation/dialog-store/lookup.js';
import { DialogStore } from '../../../src/foundation/dialog-store/store.js';
import { BlockIdIndex } from '../../../src/foundation/dialog-store/block-id-index.js';
import { DIALOG_AUDIT_EVENTS } from '../../../src/foundation/dialog-store/audit-events.js';
import { DialogIOError } from '../../../src/foundation/dialog-store/errors.js';
import { makeToolUseId } from '../../../src/foundation/llm-provider/tool-use-id.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

type AuditEventTuple = [string, ...string[]];

async function readAuditTuples(auditFs: FileSystem): Promise<AuditEventTuple[]> {
  const reader = createAuditReader(auditFs, 'audit.tsv');
  try {
    const events: AuditEventTuple[] = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  } finally {
    reader.close();
  }
}

function currentJson(messages: unknown[]) {
  return JSON.stringify({ version: 2, messages });
}

async function seedDialog(
  fs: NodeFileSystem,
  dialogDir: string,
  opts: { dirs?: string[]; files?: Record<string, string> },
): Promise<void> {
  await fs.ensureDir(dialogDir);
  for (const dir of opts.dirs ?? []) {
    await fs.ensureDir(path.join(dialogDir, dir));
  }
  for (const [relPath, content] of Object.entries(opts.files ?? {})) {
    await fs.writeAtomic(path.join(dialogDir, relPath), content);
  }
}

function useRealLookupEnv() {
  const env = {
    dataDir: '',
    auditDir: '',
    dialogDir: '',
    fs: null as unknown as NodeFileSystem,
    auditFs: null as unknown as NodeFileSystem,
    audit: null as unknown as ReturnType<typeof createAuditWriter>,
    stderrSpy: null as unknown as ReturnType<typeof vi.spyOn>,
  };

  beforeEach(async () => {
    env.stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    env.dataDir = await createTrackedTempDir('chestnut-lookup-data-');
    env.auditDir = await createTrackedTempDir('chestnut-lookup-audit-');
    env.dialogDir = path.join(env.dataDir, 'dialog');
    env.fs = new NodeFileSystem({ baseDir: env.dataDir });
    env.auditFs = new NodeFileSystem({ baseDir: env.auditDir });
    env.audit = createAuditWriter(env.auditFs, 'audit.tsv', null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const outcome = await env.audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(env.dataDir);
    await cleanupTempDir(env.auditDir);
  });

  return env;
}

describe('lookupContentByToolUseId', () => {
  const env = useRealLookupEnv();

  it('level 1: finds content in current.json', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1' }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hello current' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('current');
    expect((result as Extract<LookupResult, { source: 'current' }>).content).toBe('hello current');
  });

  it('uses the DialogStore-injected filename and archive directory', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['history'],
      files: {
        'messages.json': currentJson([]),
        'history/1704067200000_abc123.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'custom layout' }] },
        ]),
      },
    });

    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', {
      filename: 'messages.json',
      archiveDir: 'history',
    }, env.audit);

    expect(result).toMatchObject({
      source: 'archive',
      content: 'custom layout',
      degradationNotes: ['messages.json: not_found'],
    });
  });

  it('level 2: falls back to archive when missing in current', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([]),
        'archive/1704067200000_abc123.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hello archive' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('archive');
    const ar = result as Extract<LookupResult, { source: 'archive'; archivedAt: string }>;
    expect(ar.content).toBe('hello archive');
    expect(ar.archivedAt).toBe('1704067200000');
  });

  it('level 2: picks latest archive entry by ts desc', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([]),
        'archive/1704067200000_abc123.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'old' }] },
        ]),
        'archive/1706745600000_def456.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'latest' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('archive');
    const ar = result as Extract<LookupResult, { source: 'archive'; archivedAt: string }>;
    expect(ar.content).toBe('latest');
    expect(ar.archivedAt).toBe('1706745600000');
  });

  it('level 2: skips corrupted archive entry and continues scanning', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([]),
        'archive/1706745600000_bad1.json': 'not-valid-json',
        'archive/1704067200000_good2.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'from-second' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('archive');
    // phase 1850 Step G: 腐化走 owner 事件，stderr 零输出
    const events = await readAuditTuples(env.auditFs);
    expect(events).toEqual([
      [
        DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION,
        'file=1706745600000_bad1.json',
        'toolUseId=t1',
        expect.any(String),
      ],
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
    const ar = result as Extract<LookupResult, { source: 'archive'; archivedAt: string }>;
    expect(ar.content).toBe('from-second');
  });

  it('level 4: unavailable when not in current nor archive', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['archive'],
      files: { 'current.json': currentJson([]) },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('all_failed');
  });

  it('level 3: hash match returns archive with hashVerified', async () => {
    // @verifies DialogStore-LOOKUP
    const content = 'hello archive';
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([]),
        'archive/1704067200000_abc123.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] },
        ]),
      },
    });
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 8);
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', { contentHash: hash }, env.audit);
    expect(result.source).toBe('archive');
    const ar = result as Extract<LookupResult, { source: 'archive'; hashVerified: true }>;
    expect(ar.hashVerified).toBe(true);
    expect(ar.content).toBe(content);
  });

  it('level 3: hash mismatch returns unavailable hash_mismatch', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([]),
        'archive/1704067200000_abc123.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hello archive' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', { contentHash: '00000000' }, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('hash_mismatch');
  });

  it('accepts ToolUseId brand type', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'branded' }] },
        ]),
      },
    });
    const branded = makeToolUseId('t1');
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, branded, undefined, env.audit);
    expect(result.source).toBe('current');
    expect((result as Extract<LookupResult, { source: 'current' }>).content).toBe('branded');
  });

  it('unavailable when dialog dir does not exist', async () => {
    // @verifies DialogStore-LOOKUP
    // 不创建 dialogDir（仅创建独立 dataDir）
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('all_failed');
  });

  it('phase 918: returns not_in_current when current.json does not exist', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, { dirs: ['archive'] });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('not_in_current');
  });

  it('phase 1850 Step G: returns corrupted when current.json is corrupted', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['archive'],
      files: { 'current.json': 'not-valid-json' },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    const ua = result as Extract<LookupResult, { source: 'unavailable'; reason: 'corrupted' }>;
    expect(ua.reason).toBe('corrupted');
    expect(ua.detail).toEqual(['current.json']);
    const events = await readAuditTuples(env.auditFs);
    expect(events).toEqual([
      [
        DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION,
        'file=current.json',
        'toolUseId=t1',
        expect.any(String),
      ],
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('phase 1850 Step G: current corrupted + archive hit returns archive and emits one corruption row', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': 'not-valid-json',
        'archive/1704067200000_abc123.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'from-archive' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('archive');
    const ar = result as Extract<LookupResult, { source: 'archive'; archivedAt: string }>;
    expect(ar.content).toBe('from-archive');
    expect(ar.degradationNotes).toEqual(['current.json: parse_failed']);
    const events = await readAuditTuples(env.auditFs);
    expect(events).toEqual([
      [
        DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION,
        'file=current.json',
        'toolUseId=t1',
        expect.any(String),
      ],
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('phase 1850 Step G: current + all archive entries corrupted → corrupted with all failed filenames', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': 'not-valid-json',
        'archive/1706745600000_bad1.json': 'not-valid-json',
        'archive/1704067200000_bad2.json': '{broken',
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    const ua = result as Extract<LookupResult, { source: 'unavailable'; reason: 'corrupted' }>;
    expect(ua.reason).toBe('corrupted');
    expect(ua.detail).toEqual(['current.json', '1706745600000_bad1.json', '1704067200000_bad2.json']);
    const events = await readAuditTuples(env.auditFs);
    expect(events).toHaveLength(3);
    expect(events.every(e => e[0] === DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION)).toBe(true);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('phase 1850 Step G: archive-only corruption (current valid, id absent) → corrupted without current.json in detail', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([]),
        'archive/1704067200000_bad1.json': 'not-valid-json',
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    const ua = result as Extract<LookupResult, { source: 'unavailable'; reason: 'corrupted' }>;
    expect(ua.reason).toBe('corrupted');
    expect(ua.detail).toEqual(['1704067200000_bad1.json']);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('phase 1850 Step G: io_error takes precedence over corrupted', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['archive'],
      files: { 'current.json': 'not-valid-json' },
    });
    const archiveDir = path.join(env.dialogDir, 'archive');
    const originalListSync = env.fs.listSync.bind(env.fs);
    vi.spyOn(env.fs, 'listSync').mockImplementation((p, opts) => {
      if (p === archiveDir) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originalListSync(p, opts);
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('io_error');
    const events = await readAuditTuples(env.auditFs);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION,
      'file=current.json',
      'toolUseId=t1',
      expect.any(String),
    ]);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'dir=archive',
      'toolUseId=t1',
      expect.stringContaining('EACCES'),
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('phase 919: returns all_failed when current.json is valid but id not found and archive is empty', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['archive'],
      files: {
        'current.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'other', content: 'ok' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('all_failed');
  });

  it('phase 990: returns io_error when archive directory list fails', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['archive'],
      files: { 'current.json': currentJson([]) },
    });
    const archiveDir = path.join(env.dialogDir, 'archive');
    const originalListSync = env.fs.listSync.bind(env.fs);
    vi.spyOn(env.fs, 'listSync').mockImplementation((p, opts) => {
      if (p === archiveDir) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return originalListSync(p, opts);
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('io_error');
    const events = await readAuditTuples(env.auditFs);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'dir=archive',
      'toolUseId=t1',
      expect.stringContaining('EACCES'),
    ]);
  });

  it('serializes object content via JSON.stringify', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: { key: 'value' } }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('current');
    expect((result as Extract<LookupResult, { source: 'current' }>).content).toBe('{"key":"value"}');
  });

  it('skips string content messages (tool_result only in array content)', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([
          { role: 'user', content: 'plain text' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1' }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'found' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('current');
    expect((result as Extract<LookupResult, { source: 'current' }>).content).toBe('found');
  });

  it('skips non-array content messages', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([
          { role: 'user', content: null },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'found' }] },
        ]),
      },
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('current');
    expect((result as Extract<LookupResult, { source: 'current' }>).content).toBe('found');
  });

  it('phase 985: current.json EACCES read returns io_error and audits LOOKUP_IO_ERROR', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: { 'current.json': currentJson([]) },
    });
    const currentPath = path.join(env.dialogDir, 'current.json');
    const originalReadSync = env.fs.readSync.bind(env.fs);
    vi.spyOn(env.fs, 'readSync').mockImplementation((p) => {
      if (p === currentPath) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originalReadSync(p);
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('io_error');
    const events = await readAuditTuples(env.auditFs);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'file=current.json',
      'toolUseId=t1',
      expect.stringContaining('EACCES'),
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('phase 985: archive list EACCES returns io_error and audits LOOKUP_IO_ERROR', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['archive'],
      files: { 'current.json': currentJson([]) },
    });
    const archiveDir = path.join(env.dialogDir, 'archive');
    const originalListSync = env.fs.listSync.bind(env.fs);
    vi.spyOn(env.fs, 'listSync').mockImplementation((p, opts) => {
      if (p === archiveDir) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originalListSync(p, opts);
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('io_error');
    const events = await readAuditTuples(env.auditFs);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'dir=archive',
      'toolUseId=t1',
      expect.stringContaining('EACCES'),
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('phase 985: archive file EACCES read returns io_error and audits LOOKUP_IO_ERROR', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'current.json': currentJson([]),
        'archive/1704067200000_abc123.json': currentJson([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hello archive' }] },
        ]),
      },
    });
    const archiveFilePath = path.join(env.dialogDir, 'archive/1704067200000_abc123.json');
    const originalReadSync = env.fs.readSync.bind(env.fs);
    vi.spyOn(env.fs, 'readSync').mockImplementation((p) => {
      if (p === archiveFilePath) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originalReadSync(p);
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('io_error');
    const events = await readAuditTuples(env.auditFs);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'file=1704067200000_abc123.json',
      'toolUseId=t1',
      expect.stringContaining('EACCES'),
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('Phase 990: DialogIOError from current.json read returns unavailable io_error', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      files: { 'current.json': currentJson([]) },
    });
    const currentPath = path.join(env.dialogDir, 'current.json');
    const originalReadSync = env.fs.readSync.bind(env.fs);
    vi.spyOn(env.fs, 'readSync').mockImplementation((p) => {
      if (p === currentPath) {
        throw new DialogIOError('EIO', new Error('EIO'));
      }
      return originalReadSync(p);
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('io_error');
    const events = await readAuditTuples(env.auditFs);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'file=current.json',
      'toolUseId=t1',
      expect.stringContaining('EIO'),
    ]);
  });

  it('phase 987: dialogDir existsSync EACCES returns unavailable io_error and audits LOOKUP_IO_ERROR', async () => {
    // @verifies DialogStore-LOOKUP
    const originalExistsSync = env.fs.existsSync.bind(env.fs);
    vi.spyOn(env.fs, 'existsSync').mockImplementation((p) => {
      if (p === env.dialogDir) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originalExistsSync(p);
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('io_error');
    const events = await readAuditTuples(env.auditFs);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'dir=dialog',
      'toolUseId=t1',
      expect.stringContaining('EACCES'),
    ]);
  });

  it('Phase 1001: accumulates both current and archive error details on dual I/O failure', async () => {
    // @verifies DialogStore-LOOKUP
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['archive'],
      files: { 'current.json': currentJson([]) },
    });
    const currentPath = path.join(env.dialogDir, 'current.json');
    const archiveDir = path.join(env.dialogDir, 'archive');
    const originalReadSync = env.fs.readSync.bind(env.fs);
    const originalListSync = env.fs.listSync.bind(env.fs);
    vi.spyOn(env.fs, 'readSync').mockImplementation((p) => {
      if (p === currentPath) {
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      }
      return originalReadSync(p);
    });
    vi.spyOn(env.fs, 'listSync').mockImplementation((p, opts) => {
      if (p === archiveDir) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originalListSync(p, opts);
    });
    const result = lookupContentByToolUseId(env.fs, env.dialogDir, 't1', undefined, env.audit);
    expect(result.source).toBe('unavailable');
    expect((result as Extract<LookupResult, { source: 'unavailable' }>).reason).toBe('io_error');
    const detail = (result as Extract<LookupResult, { source: 'unavailable'; reason: 'io_error' }>).detail;
    expect(detail).toHaveLength(2);
    expect(detail[0]).toContain('current');
    expect(detail[0]).toContain('EIO');
    expect(detail[1]).toContain('archive');
    expect(detail[1]).toContain('EACCES');
  });
});

describe('lookupContentByBlockId', () => {
  const env = useRealLookupEnv();

  it('uses the DialogStore-injected archive directory with persisted BlockIdIndex', async () => {
    // @verifies DialogStore-BLOCK-LOOKUP
    const fullId = '12345678-1234-1234-1234-123456789abc';
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'history/1704067200000_abc123.json': currentJson([
          { role: 'assistant', content: [{ type: 'text', text: 'custom block layout', blockId: fullId }] },
        ]),
      },
    });
    const seedIndex = new BlockIdIndex(env.fs, env.dialogDir);
    seedIndex.add('12345678', fullId);
    seedIndex.save();
    const reloadedIndex = new BlockIdIndex(env.fs, env.dialogDir);
    reloadedIndex.load(env.audit);

    const result = lookupContentByBlockId(
      env.fs,
      env.dialogDir,
      '12345678',
      reloadedIndex,
      env.audit,
      { archiveDir: 'history' },
    );

    expect(result).toMatchObject({
      source: 'archive',
      content: 'custom block layout',
      blockId: fullId,
    });
  });

  it('经真实 DialogStore.save/archive 与重开 BlockIdIndex 定位归档原块', async () => {
    // @verifies DialogStore-BLOCK-LOOKUP
    const store = new DialogStore(env.fs, env.dialogDir, env.audit, 'current.json', 'claw-block-lookup');
    const saveResult = await store.save({
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: [
          { type: 'text', text: 'original archived block body' },
          { type: 'tool_use', id: 'tu_lookup_block', name: 'search', input: { query: 'chestnut' } },
        ] },
      ],
      toolsForLLM: [],
    });
    const textAssign = saveResult.assignedBlockIds.find(a => a.blockIndex === 0)!;
    const toolAssign = saveResult.assignedBlockIds.find(a => a.blockIndex === 1)!;

    await store.archive();
    expect(await store.hasCurrent()).toBe(false);

    const reopenedIndex = new BlockIdIndex(env.fs, env.dialogDir);
    reopenedIndex.load(env.audit);

    const textResult = lookupContentByBlockId(
      env.fs, env.dialogDir, textAssign.shortId, reopenedIndex, env.audit,
    );
    expect(textResult).toMatchObject({
      source: 'archive',
      content: 'original archived block body',
      blockType: 'text',
      blockId: textAssign.blockId,
    });

    const toolResult = lookupContentByBlockId(
      env.fs, env.dialogDir, toolAssign.shortId, reopenedIndex, env.audit,
    );
    expect(toolResult).toMatchObject({
      source: 'archive',
      content: JSON.stringify({ query: 'chestnut' }),
      blockType: 'tool_use',
      toolUseId: 'tu_lookup_block',
      blockId: toolAssign.blockId,
    });
  });

  it('未命中索引映射或归档无目标块时返回 not_found', async () => {
    // @verifies DialogStore-BLOCK-LOOKUP
    const missingDirResult = lookupContentByBlockId(
      env.fs, env.dialogDir, '12345678', new BlockIdIndex(env.fs, env.dialogDir), env.audit,
    );
    expect(missingDirResult).toEqual({ source: 'unavailable', reason: 'not_found' });

    const fullId = '12345678-1234-1234-1234-123456789abc';
    await seedDialog(env.fs, env.dialogDir, {
      dirs: ['archive'],
      files: {
        'archive/1704067200000_other.json': currentJson([
          { role: 'assistant', content: [{ type: 'text', text: 'other block', blockId: '99999999-1234-1234-1234-123456789abc' }] },
        ]),
      },
    });
    const index = new BlockIdIndex(env.fs, env.dialogDir);
    index.add('12345678', fullId);

    // shortId 在索引中但归档无此 full blockId
    expect(lookupContentByBlockId(env.fs, env.dialogDir, '12345678', index, env.audit)).toEqual({
      source: 'unavailable',
      reason: 'not_found',
    });
    // shortId 不在索引中
    expect(lookupContentByBlockId(env.fs, env.dialogDir, 'unknown1', index, env.audit)).toEqual({
      source: 'unavailable',
      reason: 'not_found',
    });
  });

  it('phase 1850 Step G: returns corrupted when all archive entries fail to parse', async () => {
    // @verifies DialogStore-BLOCK-LOOKUP
    const fullId = '12345678-1234-1234-1234-123456789abc';
    await seedDialog(env.fs, env.dialogDir, {
      files: {
        'archive/1706745600000_bad1.json': 'not-valid-json',
        'archive/1704067200000_bad2.json': '{broken',
      },
    });
    const index = new BlockIdIndex(env.fs, env.dialogDir);
    index.add('12345678', fullId);

    const result = lookupContentByBlockId(env.fs, env.dialogDir, '12345678', index, env.audit);

    expect(result.source).toBe('unavailable');
    if (result.source !== 'unavailable' || result.reason !== 'corrupted') {
      throw new Error('expected corrupted');
    }
    expect(result.detail).toEqual(['1706745600000_bad1.json', '1704067200000_bad2.json']);
    const events = await readAuditTuples(env.auditFs);
    expect(events).toHaveLength(2);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION,
      'file=1706745600000_bad1.json',
      `blockId=${fullId}`,
      expect.any(String),
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });

  it('phase 1850 Step G: block-id io_error takes precedence over corrupted', async () => {
    // @verifies DialogStore-BLOCK-LOOKUP
    const fullId = '12345678-1234-1234-1234-123456789abc';
    await seedDialog(env.fs, env.dialogDir, {
      files: { 'archive/1706745600000_bad1.json': 'not-valid-json' },
    });
    const index = new BlockIdIndex(env.fs, env.dialogDir);
    index.add('12345678', fullId);
    const badFilePath = path.join(env.dialogDir, 'archive/1706745600000_bad1.json');
    const originalReadSync = env.fs.readSync.bind(env.fs);
    vi.spyOn(env.fs, 'readSync').mockImplementation((p) => {
      if (p === badFilePath) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originalReadSync(p);
    });

    const result = lookupContentByBlockId(env.fs, env.dialogDir, '12345678', index, env.audit);

    expect(result.source).toBe('unavailable');
    if (result.source !== 'unavailable') throw new Error('expected unavailable');
    expect(result.reason).toBe('io_error');
    const events = await readAuditTuples(env.auditFs);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'file=1706745600000_bad1.json',
      `blockId=${fullId}`,
      expect.stringContaining('EACCES'),
    ]);
    expect(env.stderrSpy).not.toHaveBeenCalled();
  });
});
