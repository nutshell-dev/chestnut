import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import { createInboxReader } from '../../../src/foundation/messaging/index.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const MESSAGE = '---\nid: msg-1\ntype: message\nfrom: "sender"\nto: "receiver"\npriority: normal\ntimestamp: 2026-05-27T00:00:00Z\n---\n\nbody\n';
const OLD_MTIME_OFFSET_MS = 10 * 60 * 1000;

let root: string;
let pendingDir: string;
let pendingPath: string;
let fs: FileSystem;
let auditFs: NodeFileSystem;
let audit: ReturnType<typeof createAuditWriter>;

beforeEach(async () => {
  root = await createTrackedTempDir('inbox-mtime-reset-');
  pendingDir = path.join(root, 'inbox/pending');
  pendingPath = path.join(pendingDir, 'msg.md');
  fs = createNoFsyncFileSystem(root);
  auditFs = new NodeFileSystem({ baseDir: path.join(root, '_audit') });
  audit = createAuditWriter(auditFs, 'audit.tsv', null);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await audit.disposeWithOutcome();
  await cleanupTempDir(root);
});

async function seedPending(): Promise<void> {
  await Promise.all([
    fsAsync.mkdir(pendingDir, { recursive: true }),
    fsAsync.mkdir(path.join(root, 'inbox/inflight'), { recursive: true }),
    fsAsync.mkdir(path.join(root, 'inbox/done'), { recursive: true }),
    fsAsync.mkdir(path.join(root, 'inbox/failed'), { recursive: true }),
  ]);
  await fsAsync.writeFile(pendingPath, MESSAGE, 'utf8');
}

async function readAuditEvents(): Promise<AuditRecord[]> {
  const reader = createAuditReader(auditFs, 'audit.tsv');
  try {
    const events: AuditRecord[] = [];
    for await (const event of reader.read()) events.push(event);
    return events;
  } finally {
    reader.close();
  }
}

// @verifies Messaging-LEASE
describe('inbox-reader drainAndDeliver mtime reset (phase 1372 sub-2)', () => {
  it('resets the real inflight mtime after moving a ten-minute-old pending file', async () => {
    await seedPending();
    const oldMtimeMs = Date.now() - OLD_MTIME_OFFSET_MS;
    const oldMtime = new Date(oldMtimeMs);
    await fsAsync.utimes(pendingPath, oldMtime, oldMtime);
    const reader = createInboxReader(fs, audit, root);

    const before = Date.now();
    const result = await reader.drainAndDeliver();
    const after = Date.now();

    expect(result.kind).toBe('complete');
    expect(result.entries).toHaveLength(1);
    expect(result.handles).toHaveLength(1);
    const inflightPath = result.handles[0].filePath;
    const stat = await fsAsync.stat(inflightPath);
    expect(stat.mtimeMs).toBeGreaterThan(oldMtimeMs);
    expect(stat.mtimeMs).toBeGreaterThanOrEqual(before);
    expect(stat.mtimeMs).toBeLessThanOrEqual(after);
    await expect(fsAsync.stat(pendingPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not call utimes when move fails and retains the pending file', async () => {
    await seedPending();
    const move = vi.spyOn(fs, 'move').mockRejectedValueOnce(Object.assign(new Error('move EIO'), { code: 'EIO' }));
    const utimes = vi.spyOn(fs, 'utimes');
    const reader = createInboxReader(fs, audit, root);

    const result = await reader.drainAndDeliver();

    expect(move.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(result.kind).toBe('partial_failure');
    if (result.kind !== 'partial_failure') throw new Error('unreachable');
    expect(result.stage).toBe('move');
    expect(result.entries).toEqual([]);
    expect(result.handles).toEqual([]);
    expect(utimes).not.toHaveBeenCalled();
    await expect(fsAsync.readFile(pendingPath, 'utf8')).resolves.toBe(MESSAGE);
  });

  it('returns the handle and audits deliver_utimes when the real post-move utimes fails', async () => {
    await seedPending();
    const utimes = vi.spyOn(fs, 'utimes').mockRejectedValueOnce(Object.assign(new Error('utimes EIO'), { code: 'EIO' }));
    const reader = createInboxReader(fs, audit, root);

    const result = await reader.drainAndDeliver();

    expect(utimes.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(result.kind).toBe('complete');
    expect(result.entries).toHaveLength(1);
    expect(result.handles).toHaveLength(1);
    expect(result.handles[0].filePath).toMatch(/inbox\/inflight\/mclaim_1_[0-9a-f-]{36}\.md$/i);
    await expect(fsAsync.readFile(result.handles[0].filePath, 'utf8')).resolves.toBe(MESSAGE);
    const events = await readAuditEvents();
    expect(events.some(event =>
      event.type === 'inbox_move_failed' && event.cols.some(column => column.includes('op=deliver_utimes'))
    )).toBe(true);
  });
});
