import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import {
  createOutboxReader,
  OutboxClaimBindingError,
  OutboxMoveFailed,
  type OutboxClaimHandle,
  type OutboxReader,
} from '../../../src/foundation/messaging/index.js';
import { encodeOutbox } from '../../../src/foundation/messaging/codec-outbox.js';
import type { OutboxMessage } from '../../../src/foundation/messaging/types.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const CLOCK_TOLERANCE_MS = 1_000;
const FILENAME = '1717480000000_normal_aaa.md';
const DEAD_PID = 99_999_999;

type Claimed = Extract<Awaited<ReturnType<OutboxReader['claimNext']>>, { status: 'claimed' }>;

function makeMsg(content: string, timestamp = '2026-06-04T10:00:00Z'): OutboxMessage {
  return {
    id: `m-${timestamp}`,
    type: 'response',
    from: 'clawA',
    to: 'motion',
    content,
    timestamp,
    priority: 'normal',
  };
}

describe('OutboxReader.claimNext and settlement with real files', () => {
  let root: string;
  let clawDir: string;
  let pendingDir: string;
  let processingDir: string;
  let doneDir: string;
  let failedDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let reader: OutboxReader;

  beforeEach(async () => {
    root = await createTrackedTempDir('outbox-claim-next-');
    clawDir = path.join(root, 'claws/clawA');
    pendingDir = path.join(clawDir, 'outbox/pending');
    processingDir = path.join(clawDir, 'outbox/processing');
    doneDir = path.join(clawDir, 'outbox/done');
    failedDir = path.join(clawDir, 'outbox/failed');
    await fsAsync.mkdir(pendingDir, { recursive: true });
    await fsAsync.mkdir(processingDir, { recursive: true });
    await fsAsync.mkdir(doneDir, { recursive: true });
    fs = new NodeFileSystem({ baseDir: root });
    auditFs = new NodeFileSystem({ baseDir: path.join(root, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createOutboxReader({ clawRoot: clawDir, fs, audit });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await audit.disposeWithOutcome();
    await cleanupTempDir(root);
  });

  async function readEvents(): Promise<AuditRecord[]> {
    const auditReader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const events: AuditRecord[] = [];
      for await (const event of auditReader.read()) events.push(event);
      return events;
    } finally {
      auditReader.close();
    }
  }

  async function writePending(filename = FILENAME, content = 'message body') {
    const raw = encodeOutbox(makeMsg(content));
    const originalPath = path.join(pendingDir, filename);
    await fsAsync.writeFile(originalPath, raw, 'utf8');
    return { raw, originalPath };
  }

  async function claim(options: { readContent?: boolean } = {}): Promise<Claimed> {
    const result = await reader.claimNext(options);
    expect(result.status).toBe('claimed');
    if (result.status !== 'claimed') throw new Error(`expected claim: ${JSON.stringify(result)}`);
    return result;
  }

  async function mdFiles(dir: string): Promise<string[]> {
    try {
      return (await fsAsync.readdir(dir)).filter(name => name.endsWith('.md')).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  it('returns empty when pending is empty', async () => {
    expect(await reader.claimNext()).toEqual({ status: 'empty' });
  });

  it('claims the oldest pending message and moves it to processing', async () => {
    const later = '1717480000001_normal_bbb.md';
    await writePending(later, 'later');
    const { raw } = await writePending(FILENAME, 'earlier');

    const claimed = await claim();

    expect(claimed.filename).toBe(FILENAME);
    expect(claimed.content).toBe(raw);
    expect(claimed.claimPath).toMatch(/^outbox\/processing\/mclaim_1_[0-9a-f-]+\.md$/);
    expect(await mdFiles(pendingDir)).toEqual([later]);
    expect(await mdFiles(processingDir)).toEqual([path.basename(claimed.claimPath)]);
  });

  it('anchors the claimed file mtime at claim time', async () => {
    const { originalPath } = await writePending();
    const old = new Date('2000-01-01T00:00:00Z');
    await fsAsync.utimes(originalPath, old, old);

    const before = Date.now();
    const claimed = await claim();
    const after = Date.now();

    const stat = await fsAsync.stat(path.join(clawDir, claimed.claimPath));
    expect(stat.mtimeMs).toBeGreaterThan(old.getTime());
    expect(stat.mtimeMs).toBeGreaterThanOrEqual(before - CLOCK_TOLERANCE_MS);
    expect(stat.mtimeMs).toBeLessThanOrEqual(after + CLOCK_TOLERANCE_MS);
  });

  it('rejects a forged bare-path settlement handle before any move', async () => {
    const forged = { claimPath: '../../../etc', filename: 'test.md' } as unknown as OutboxClaimHandle;
    await expect(reader.markDone(forged)).rejects.toBeInstanceOf(OutboxClaimBindingError);
  });

  it('markDone moves processing to done and emits deliveredAt audit', async () => {
    await writePending();
    const claimed = await claim();

    const before = Date.now();
    await claimed.markDone();
    const after = Date.now();

    expect(await mdFiles(processingDir)).toEqual([]);
    const doneFiles = await mdFiles(doneDir);
    expect(doneFiles).toHaveLength(1);
    expect(doneFiles[0].endsWith(`_${FILENAME}`)).toBe(true);
    const events = await readEvents();
    const delivered = events.find(event => event.type === 'outbox_delivered');
    expect(delivered).toBeDefined();
    expect(delivered?.cols).toContain(`file=${FILENAME}`);
    const deliveredAtColumn = delivered?.cols.find(column => column.startsWith('deliveredAt='));
    expect(deliveredAtColumn).toBeDefined();
    const deliveredAt = Number(deliveredAtColumn!.slice('deliveredAt='.length));
    expect(deliveredAt).toBeGreaterThanOrEqual(before);
    expect(deliveredAt).toBeLessThanOrEqual(after);
  });

  // @verifies Messaging-OUT-CLAIM
  it('returns race_lost when a real source disappearance causes ENOENT', async () => {
    const { originalPath } = await writePending();
    const realMove = fs.move.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (from === originalPath) {
        faultHits += 1;
        await fsAsync.rm(originalPath);
      }
      return realMove(from, to);
    });

    const result = await reader.claimNext();

    expect(faultHits).toBe(1);
    expect(result).toEqual({ status: 'race_lost', error: 'file already claimed by concurrent consumer' });
  });

  it('reconciles a dead processing owner back to pending on init', async () => {
    const raw = encodeOutbox(makeMsg('orphan'));
    const processingFile = `cli_${DEAD_PID}_0_abc123_${FILENAME}`;
    await fsAsync.writeFile(path.join(processingDir, processingFile), raw, 'utf8');

    await reader.init();

    expect(await mdFiles(pendingDir)).toEqual([FILENAME]);
    expect(await mdFiles(processingDir)).toEqual([]);
    const events = await readEvents();
    expect(events.some(event => event.type === 'outbox_processing_orphan_cleaned')).toBe(true);
  });

  it('audits a non-ENOENT claim move error', async () => {
    const { originalPath } = await writePending();
    const moveError = Object.assign(new Error('EACCES claim move'), { code: 'EACCES' });
    const realMove = fs.move.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (from === originalPath) {
        faultHits += 1;
        throw moveError;
      }
      return realMove(from, to);
    });

    const result = await reader.claimNext();

    expect(faultHits).toBe(1);
    expect(result).toEqual({ status: 'io_error', error: expect.stringContaining('EACCES') });
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_claim_failed'
      && event.cols.some(column => column.includes('op=move'))
    )).toBe(true);
  });

  it('rolls back through staging when reading the claimed file fails', async () => {
    const { raw, originalPath } = await writePending();
    const readError = Object.assign(new Error('EIO claimed read'), { code: 'EIO' });
    const realRead = fs.read.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'read').mockImplementation(async targetPath => {
      if (targetPath.startsWith(`${processingDir}${path.sep}`)) {
        faultHits += 1;
        throw readError;
      }
      return realRead(targetPath);
    });
    const move = vi.spyOn(fs, 'move');

    const result = await reader.claimNext();

    expect(faultHits).toBe(1);
    expect(result).toEqual({ status: 'io_error', error: expect.stringContaining('EIO claimed read') });
    expect(move).toHaveBeenCalledTimes(2);
    expect(await fsAsync.readFile(originalPath, 'utf8')).toBe(raw);
    expect(await mdFiles(processingDir)).toEqual([]);
    expect((await fsAsync.readdir(pendingDir)).some(name => name.includes('.staging'))).toBe(false);
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_claim_failed'
      && event.cols.some(column => column.includes('op=read'))
    )).toBe(true);
  });

  it('keeps a successful claim when lease utimes fails and audits the degradation', async () => {
    await writePending();
    const utimesError = Object.assign(new Error('EPERM utimes'), { code: 'EPERM' });
    const realUtimes = fs.utimes.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'utimes').mockImplementation(async (targetPath, atime, mtime) => {
      if (targetPath.startsWith(`${processingDir}${path.sep}`)) {
        faultHits += 1;
        throw utimesError;
      }
      return realUtimes(targetPath, atime, mtime);
    });

    const result = await reader.claimNext();

    expect(faultHits).toBe(1);
    expect(result.status).toBe('claimed');
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_claim_failed'
      && event.cols.some(column => column.includes('op=claim_utimes'))
    )).toBe(true);
  });

  it('returns io_error when pending list fails', async () => {
    const listError = Object.assign(new Error('EACCES list'), { code: 'EACCES' });
    const realList = fs.list.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'list').mockImplementation(async targetPath => {
      if (targetPath === pendingDir) {
        faultHits += 1;
        throw listError;
      }
      return realList(targetPath);
    });

    const result = await reader.claimNext();

    expect(faultHits).toBe(1);
    expect(result).toEqual({ status: 'io_error', error: expect.stringContaining('EACCES list') });
    const events = await readEvents();
    expect(events.some(event => event.type === 'outbox_list_failed')).toBe(true);
  });

  it('returns recovery_required with both errors, claim identity, and handle when rollback fails', async () => {
    const { raw } = await writePending();
    const readError = Object.assign(new Error('EIO claimed read'), { code: 'EIO' });
    const rollbackError = Object.assign(new Error('EPERM rollback'), { code: 'EPERM' });
    const realRead = fs.read.bind(fs);
    const realMove = fs.move.bind(fs);
    let readFaultHits = 0;
    let rollbackFaultHits = 0;
    vi.spyOn(fs, 'read').mockImplementation(async targetPath => {
      if (targetPath.startsWith(`${processingDir}${path.sep}`)) {
        readFaultHits += 1;
        throw readError;
      }
      return realRead(targetPath);
    });
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (from.startsWith(`${processingDir}${path.sep}`) && to.includes('.staging')) {
        rollbackFaultHits += 1;
        throw rollbackError;
      }
      return realMove(from, to);
    });

    const result = await reader.claimNext();

    expect(readFaultHits).toBe(1);
    expect(rollbackFaultHits).toBe(1);
    expect(result.status).toBe('recovery_required');
    if (result.status !== 'recovery_required') throw new Error('unreachable');
    expect(result.readError).toContain('EIO claimed read');
    expect(result.rollbackError).toContain('EPERM rollback');
    expect(result.filename).toBe(FILENAME);
    expect(result.claimPath).toMatch(/^outbox\/processing\/mclaim_1_[0-9a-f-]+\.md$/);
    expect(result.handle.claimPath).toBe(result.claimPath);
    expect(result.handle.filename).toBe(FILENAME);
    expect(await fsAsync.readFile(path.join(clawDir, result.claimPath), 'utf8')).toBe(raw);
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_claim_failed'
      && event.cols.some(column => column.includes('op=read_rollback'))
    )).toBe(true);
  });

  it('maps a real rollback ENOENT to recovery_required', async () => {
    await writePending();
    const readError = Object.assign(new Error('EIO claimed read'), { code: 'EIO' });
    const realRead = fs.read.bind(fs);
    const realMove = fs.move.bind(fs);
    let readFaultHits = 0;
    let rollbackFaultHits = 0;
    vi.spyOn(fs, 'read').mockImplementation(async targetPath => {
      if (targetPath.startsWith(`${processingDir}${path.sep}`)) {
        readFaultHits += 1;
        throw readError;
      }
      return realRead(targetPath);
    });
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (from.startsWith(`${processingDir}${path.sep}`) && to.includes('.staging')) {
        rollbackFaultHits += 1;
        await fsAsync.rm(from);
      }
      return realMove(from, to);
    });

    const result = await reader.claimNext();

    expect(readFaultHits).toBe(1);
    expect(rollbackFaultHits).toBe(1);
    expect(result.status).toBe('recovery_required');
    if (result.status !== 'recovery_required') throw new Error('unreachable');
    expect(result.readError).toContain('EIO claimed read');
    expect(result.rollbackError).toMatch(/ENOENT|FS_NOT_FOUND/);
    expect(result.claimPath).toContain('outbox/processing/');
  });

  it('dedupes a same-content rollback target without overwriting pending', async () => {
    const { raw, originalPath } = await writePending();
    const readError = Object.assign(new Error('EIO claimed read'), { code: 'EIO' });
    const realRead = fs.read.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'read').mockImplementation(async targetPath => {
      if (targetPath.startsWith(`${processingDir}${path.sep}`)) {
        faultHits += 1;
        await fsAsync.writeFile(originalPath, raw, 'utf8');
        throw readError;
      }
      return realRead(targetPath);
    });

    const result = await reader.claimNext();

    expect(faultHits).toBe(1);
    expect(result.status).toBe('io_error');
    expect(await fsAsync.readFile(originalPath, 'utf8')).toBe(raw);
    expect(await mdFiles(doneDir)).toHaveLength(1);
    expect(await mdFiles(failedDir)).toEqual([]);
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_reconcile'
      && event.cols.some(column => column.includes('reason=claim_rollback_dedupe'))
    )).toBe(true);
  });

  // @verifies Messaging-OUT-STAGE
  it('quarantines a conflicting rollback copy without overwriting pending', async () => {
    const { raw, originalPath } = await writePending();
    const conflictingBytes = 'different pending content';
    const readError = Object.assign(new Error('EIO claimed read'), { code: 'EIO' });
    const realRead = fs.read.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'read').mockImplementation(async targetPath => {
      if (targetPath.startsWith(`${processingDir}${path.sep}`)) {
        faultHits += 1;
        await fsAsync.writeFile(originalPath, conflictingBytes, 'utf8');
        throw readError;
      }
      return realRead(targetPath);
    });

    const result = await reader.claimNext();

    expect(faultHits).toBe(1);
    expect(result.status).toBe('io_error');
    expect(await fsAsync.readFile(originalPath, 'utf8')).toBe(conflictingBytes);
    expect(await mdFiles(doneDir)).toEqual([]);
    const failedFiles = await mdFiles(failedDir);
    expect(failedFiles).toHaveLength(1);
    expect(await fsAsync.readFile(path.join(failedDir, failedFiles[0]), 'utf8')).toBe(raw);
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_stage_quarantine'
      && event.cols.some(column => column.includes('reason=conflict'))
    )).toBe(true);
  });

  it('releases the settlement lock after markDone failure and succeeds on retry', async () => {
    const { raw } = await writePending();
    const claimed = await claim();
    const moveError = Object.assign(new Error('EPERM archive'), { code: 'EPERM' });
    const realMove = fs.move.bind(fs);
    let fail = true;
    let faultHits = 0;
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (fail && from === path.join(clawDir, claimed.claimPath) && path.dirname(to) === doneDir) {
        faultHits += 1;
        throw moveError;
      }
      return realMove(from, to);
    });

    await expect(claimed.markDone()).rejects.toBeInstanceOf(OutboxMoveFailed);
    let events = await readEvents();
    expect(events.some(event => event.type === 'outbox_delivered')).toBe(false);

    fail = false;
    await claimed.markDone();

    expect(faultHits).toBe(1);
    const doneFiles = await mdFiles(doneDir);
    expect(doneFiles).toHaveLength(1);
    expect(await fsAsync.readFile(path.join(doneDir, doneFiles[0]), 'utf8')).toBe(raw);
    events = await readEvents();
    expect(events.filter(event => event.type === 'outbox_delivered')).toHaveLength(1);
  });

  it('audits markSkipped move failure and throws OutboxMoveFailed', async () => {
    await writePending();
    const claimed = await claim({ readContent: false });
    const moveError = Object.assign(new Error('EPERM skipped archive'), { code: 'EPERM' });
    const realMove = fs.move.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (from === path.join(clawDir, claimed.claimPath) && path.dirname(to) === doneDir) {
        faultHits += 1;
        throw moveError;
      }
      return realMove(from, to);
    });

    await expect(claimed.markSkipped()).rejects.toBeInstanceOf(OutboxMoveFailed);

    expect(faultHits).toBe(1);
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_claim_failed'
      && event.cols.some(column => column.includes('op=skipped'))
    )).toBe(true);
    expect(events.some(event => event.type === 'outbox_skipped')).toBe(false);
  });

  it('settles markSkipped into done with skippedAt and no delivered audit', async () => {
    const { raw } = await writePending();
    const claimed = await claim({ readContent: false });

    const before = Date.now();
    await claimed.markSkipped();
    const after = Date.now();

    const doneFiles = await mdFiles(doneDir);
    expect(doneFiles).toHaveLength(1);
    expect(await fsAsync.readFile(path.join(doneDir, doneFiles[0]), 'utf8')).toBe(raw);
    const events = await readEvents();
    const skipped = events.find(event => event.type === 'outbox_skipped');
    expect(skipped).toBeDefined();
    expect(skipped?.cols).toContain(`file=${FILENAME}`);
    const skippedAtColumn = skipped?.cols.find(column => column.startsWith('skippedAt='));
    expect(skippedAtColumn).toBeDefined();
    const skippedAt = Number(skippedAtColumn!.slice('skippedAt='.length));
    expect(skippedAt).toBeGreaterThanOrEqual(before);
    expect(skippedAt).toBeLessThanOrEqual(after);
    expect(events.some(event => event.type === 'outbox_delivered')).toBe(false);
  });
});
