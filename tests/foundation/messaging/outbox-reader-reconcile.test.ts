import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { createOutboxReader } from '../../../src/foundation/messaging/index.js';
import {
  CLAIM_STALE_THRESHOLD_MS,
  ClaimObservationPersistenceError,
  type ClaimRecord,
} from '../../../src/foundation/messaging/claim-observation-store.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { captureCurrentProcessRef } from '../../../src/foundation/process-exec/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const NOW = 1_700_000_000_000;
const STALE_MS = CLAIM_STALE_THRESHOLD_MS + 1_000;
const DEAD_PID = 99_999_999;
const DEAD_CLAIM = `cli_${DEAD_PID}_0_abc123_msg.md`;
const STAGE_NAME = '.tmp_deadbeef_msg.md.staging';

let root: string;
let clawRoot: string;
let pendingDir: string;
let processingDir: string;
let doneDir: string;
let failedDir: string;
let fs: NodeFileSystem;
let auditFs: NodeFileSystem;
let audit: ReturnType<typeof createAuditWriter>;

beforeEach(async () => {
  root = await createTrackedTempDir('outbox-reader-reconcile-');
  clawRoot = path.join(root, 'claw');
  pendingDir = path.join(clawRoot, 'outbox/pending');
  processingDir = path.join(clawRoot, 'outbox/processing');
  doneDir = path.join(clawRoot, 'outbox/done');
  failedDir = path.join(clawRoot, 'outbox/failed');
  await fsAsync.mkdir(pendingDir, { recursive: true });
  await fsAsync.mkdir(processingDir, { recursive: true });
  fs = new NodeFileSystem({ baseDir: root });
  auditFs = new NodeFileSystem({ baseDir: path.join(root, '_audit') });
  audit = createAuditWriter(auditFs, 'audit.tsv', null);
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await audit.disposeWithOutcome();
  await cleanupTempDir(root);
});

function makeReader() {
  return createOutboxReader({ clawRoot, fs, audit });
}

async function readEvents(): Promise<AuditRecord[]> {
  const reader = createAuditReader(auditFs, 'audit.tsv');
  try {
    const events: AuditRecord[] = [];
    for await (const event of reader.read()) events.push(event);
    return events;
  } finally {
    reader.close();
  }
}

async function seedProcessing(name = DEAD_CLAIM, content = 'message content', stale = false) {
  const sourcePath = path.join(processingDir, name);
  await fsAsync.writeFile(sourcePath, content, 'utf8');
  const mtime = new Date(stale ? NOW - STALE_MS : NOW);
  await fsAsync.utimes(sourcePath, mtime, mtime);
  return sourcePath;
}

async function seedPending(name: string, content: string) {
  const targetPath = path.join(pendingDir, name);
  await fsAsync.writeFile(targetPath, content, 'utf8');
  return targetPath;
}

async function seedStage(content: string, name = STAGE_NAME) {
  const stagePath = path.join(pendingDir, name);
  await fsAsync.writeFile(stagePath, content, 'utf8');
  return stagePath;
}

async function mdFiles(dir: string): Promise<string[]> {
  try {
    return (await fsAsync.readdir(dir)).filter(name => name.endsWith('.md')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function observationRecords(): Promise<ClaimRecord[]> {
  const observationDir = `${processingDir}-observations`;
  const records: ClaimRecord[] = [];
  for (const entry of await fsAsync.readdir(observationDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const attemptDir = path.join(observationDir, entry.name);
    for (const name of await fsAsync.readdir(attemptDir)) {
      if (name.endsWith('.json')) {
        records.push(JSON.parse(await fsAsync.readFile(path.join(attemptDir, name), 'utf8')) as ClaimRecord);
      }
    }
  }
  return records.sort((left, right) => left.sequence - right.sequence);
}

function currentStartTimeHex(): string {
  const capture = captureCurrentProcessRef();
  expect(capture.kind).toBe('captured');
  if (capture.kind !== 'captured') throw new Error('expected current process capture');
  const reference = JSON.parse(capture.value) as { startTime: string };
  return Buffer.from(reference.startTime).toString('hex');
}

describe('OutboxReader processing reconciliation with real process inspection', () => {
  it('reclaims a stale legacy filename without a PID by elapsed lease', async () => {
    await seedProcessing('cli_legacy_msg.md', 'legacy body', true);

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 1 });

    expect(await fsAsync.readFile(path.join(pendingDir, 'msg.md'), 'utf8')).toBe('legacy body');
    expect(await mdFiles(processingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records.at(-1)?.decision).toEqual({ kind: 'reclaim', reason: 'lease_elapsed' });
    const events = await readEvents();
    expect(events.some(event => event.type === 'outbox_processing_orphan_cleaned')).toBe(true);
  });

  it('retains a stale v0 live PID because identity is unverifiable', async () => {
    const rawName = `cli_${process.pid}_0_abc123_msg.md`;
    const sourcePath = await seedProcessing(rawName, 'live v0 body', true);

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 0 });

    expect(await fsAsync.readFile(sourcePath, 'utf8')).toBe('live v0 body');
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records.at(-1)?.decision).toEqual({ kind: 'retain', reason: 'unknown' });
    expect(records.at(-1)?.process?.observed).toMatchObject({
      kind: 'unknown',
      reason: 'identity_unverifiable',
    });
  });

  it('reclaims a dead v0 PID immediately with a fresh mtime', async () => {
    await seedProcessing(DEAD_CLAIM, 'dead owner body', false);
    const move = vi.spyOn(fs, 'move');
    const publish = vi.spyOn(fs, 'writeExclusiveSync');

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 1 });

    expect(await fsAsync.readFile(path.join(pendingDir, 'msg.md'), 'utf8')).toBe('dead owner body');
    expect(move).toHaveBeenCalledWith(
      path.join(processingDir, DEAD_CLAIM),
      expect.stringMatching(/\.tmp_[0-9a-f]{8}_msg\.md\.staging$/),
    );
    expect(publish).toHaveBeenCalledWith(path.join(pendingDir, 'msg.md'), 'dead owner body');
    const records = await observationRecords();
    expect(records.at(-1)?.decision).toEqual({ kind: 'reclaim', reason: 'process_gone' });
  });

  it('retains a live v0 owner with a captured start time while its lease is fresh', async () => {
    const rawName = `cli_${process.pid}_${currentStartTimeHex()}_abc123_msg.md`;
    const sourcePath = await seedProcessing(rawName, 'verified live body', false);

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 0 });

    expect(await fsAsync.readFile(sourcePath, 'utf8')).toBe('verified live body');
    const records = await observationRecords();
    expect(records.at(-1)?.decision).toEqual({ kind: 'retain', reason: 'unknown' });
  });

  it('retains an over-age v0 live owner with a captured start time', async () => {
    const rawName = `cli_${process.pid}_${currentStartTimeHex()}_abc123_msg.md`;
    const sourcePath = await seedProcessing(rawName, 'expired live body', true);

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 0 });

    expect(await fsAsync.readFile(sourcePath, 'utf8')).toBe('expired live body');
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records.at(-1)?.decision).toEqual({ kind: 'retain', reason: 'unknown' });
  });

  it('retains an old-token claim when process identity cannot be verified', async () => {
    const oldStartTime = 'Mon Jan 01 00:00:00 2020';
    const rawName = `cli_${process.pid}_${Buffer.from(oldStartTime).toString('hex')}_abc123_msg.md`;
    const sourcePath = await seedProcessing(rawName, 'unknown old-token body', true);

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 0 });

    expect(await fsAsync.readFile(sourcePath, 'utf8')).toBe('unknown old-token body');
    const records = await observationRecords();
    expect(records.at(-1)?.decision).toEqual({ kind: 'retain', reason: 'unknown' });
  });

  // @verifies Messaging-IO
  it('returns degraded when pending list fails and audits the original error', async () => {
    await seedProcessing();
    const listError = Object.assign(new Error('EACCES pending list'), { code: 'EACCES' });
    const realList = fs.list.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'list').mockImplementation(async targetPath => {
      if (targetPath === pendingDir) {
        faultHits += 1;
        throw listError;
      }
      return realList(targetPath);
    });

    await expect(makeReader().init()).resolves.toEqual({
      kind: 'degraded',
      stage: 'list',
      path: pendingDir,
      error: listError,
      recovered: 0,
    });

    expect(faultHits).toBe(1);
    const events = await readEvents();
    expect(events.some(event => event.type === 'outbox_list_failed')).toBe(true);
    expect(events.some(event => event.type === 'outbox_init_degraded')).toBe(true);
  });

  it('dedupes an existing identical pending target into done', async () => {
    await seedProcessing(DEAD_CLAIM, 'same content');
    await seedPending('msg.md', 'same content');

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 0 });

    expect(await mdFiles(doneDir)).toEqual([DEAD_CLAIM]);
    expect(await mdFiles(failedDir)).toEqual([]);
    expect(await fsAsync.readFile(path.join(pendingDir, 'msg.md'), 'utf8')).toBe('same content');
  });

  // @verifies Messaging-OUT-STAGE
  it('quarantines a conflicting pending target into failed without overwriting it', async () => {
    await seedProcessing(DEAD_CLAIM, 'processing content');
    await seedPending('msg.md', 'pending content');

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 0 });

    expect(await mdFiles(doneDir)).toEqual([]);
    expect(await mdFiles(failedDir)).toEqual([DEAD_CLAIM]);
    expect(await fsAsync.readFile(path.join(failedDir, DEAD_CLAIM), 'utf8')).toBe('processing content');
    expect(await fsAsync.readFile(path.join(pendingDir, 'msg.md'), 'utf8')).toBe('pending content');
  });

  it.each([
    ['different', 'stale content', 'fresh content', 'failed'],
    ['identical', 'same content', 'same content', 'done'],
  ] as const)('handles a real EEXIST with %s content without overwriting the target', async (
    _label,
    stagedContent,
    targetContent,
    expectedDir,
  ) => {
    const sourcePath = await seedProcessing(DEAD_CLAIM, stagedContent);
    const targetPath = path.join(pendingDir, 'msg.md');
    const realPublish = fs.writeExclusiveSync.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'writeExclusiveSync').mockImplementation((target, content) => {
      if (target === targetPath) {
        faultHits += 1;
        writeFileSync(target, targetContent, 'utf8');
      }
      realPublish(target, content);
    });

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 0 });

    expect(faultHits).toBe(1);
    expect(await fsAsync.readFile(targetPath, 'utf8')).toBe(targetContent);
    expect(await mdFiles(expectedDir === 'failed' ? failedDir : doneDir)).toEqual([DEAD_CLAIM]);
    expect(await mdFiles(processingDir)).toEqual([]);
    await expect(fsAsync.stat(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('skips a real ENOENT race when the source disappears before staging', async () => {
    const sourcePath = await seedProcessing();
    const realMove = fs.move.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (from === sourcePath) {
        faultHits += 1;
        await fsAsync.rm(sourcePath);
      }
      return realMove(from, to);
    });

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 0 });

    expect(faultHits).toBe(1);
    expect(await mdFiles(pendingDir)).toEqual([]);
    expect(await mdFiles(doneDir)).toEqual([]);
    expect(await mdFiles(failedDir)).toEqual([]);
  });

  it('returns degraded when an init directory cannot be ensured', async () => {
    const ensureError = Object.assign(new Error('EACCES ensure'), { code: 'EACCES' });
    const realEnsureDir = fs.ensureDir.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'ensureDir').mockImplementation(async targetPath => {
      if (targetPath === pendingDir) {
        faultHits += 1;
        throw ensureError;
      }
      return realEnsureDir(targetPath);
    });

    await expect(makeReader().init()).resolves.toEqual({
      kind: 'degraded',
      stage: 'ensure_dir',
      path: pendingDir,
      error: ensureError,
      recovered: 0,
    });
    expect(faultHits).toBe(1);
  });

  it('returns degraded when a crash-leftover stage cannot be read', async () => {
    const stagePath = await seedStage('staged content');
    const readError = Object.assign(new Error('EIO stage read'), { code: 'EIO' });
    const realRead = fs.read.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'read').mockImplementation(async targetPath => {
      if (targetPath === stagePath) {
        faultHits += 1;
        throw readError;
      }
      return realRead(targetPath);
    });

    await expect(makeReader().init()).resolves.toEqual({
      kind: 'degraded',
      stage: 'read',
      path: stagePath,
      error: readError,
      recovered: 0,
    });
    expect(faultHits).toBe(1);
  });

  it('audits a non-ENOENT staging move failure without touching pending', async () => {
    const sourcePath = await seedProcessing();
    const moveError = Object.assign(new Error('EIO staging move'), { code: 'EIO' });
    const realMove = fs.move.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (from === sourcePath) {
        faultHits += 1;
        throw moveError;
      }
      return realMove(from, to);
    });

    await expect(makeReader().init()).resolves.toEqual({
      kind: 'degraded',
      stage: 'move',
      path: sourcePath,
      error: moveError,
      recovered: 0,
    });

    expect(faultHits).toBe(1);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_claim_failed'
      && event.cols.some(column => column.includes('op=reconcile_pending'))
    )).toBe(true);
  });

  // @verifies Messaging-RESTART
  it('reports partial recovery and completes the remainder on idempotent retry', async () => {
    const firstName = 'cli_99999999_0_abc123_first.md';
    const secondName = 'cli_99999999_0_def456_second.md';
    await seedProcessing(firstName, 'first body');
    const secondPath = await seedProcessing(secondName, 'second body');
    const moveError = Object.assign(new Error('EIO second staging move'), { code: 'EIO' });
    const realMove = fs.move.bind(fs);
    let fail = true;
    let faultHits = 0;
    vi.spyOn(fs, 'move').mockImplementation(async (from, to) => {
      if (fail && from === secondPath) {
        faultHits += 1;
        throw moveError;
      }
      return realMove(from, to);
    });
    const reader = makeReader();

    await expect(reader.init()).resolves.toEqual({
      kind: 'degraded',
      stage: 'move',
      path: secondPath,
      error: moveError,
      recovered: 1,
    });
    expect(await mdFiles(pendingDir)).toEqual(['first.md']);
    expect(await fsAsync.readFile(secondPath, 'utf8')).toBe('second body');
    let events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_init_degraded'
      && event.cols.some(column => column === 'recovered=1')
    )).toBe(true);

    fail = false;
    await expect(reader.init()).resolves.toEqual({ kind: 'ready', recovered: 1 });

    expect(faultHits).toBe(1);
    expect(await mdFiles(pendingDir)).toEqual(['first.md', 'second.md']);
    expect(await mdFiles(processingDir)).toEqual([]);
    events = await readEvents();
    expect(events.some(event => event.type === 'outbox_processing_orphan_cleaned')).toBe(true);
  });

  it('blocks init when the recovery decision observation cannot be persisted', async () => {
    const sourcePath = await seedProcessing(DEAD_CLAIM, 'barrier body');
    const storageError = Object.assign(new Error('decision write failed'), { code: 'ENOSPC' });
    const realWrite = fs.writeAtomic.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      if (content.includes('"event":"decision"')) {
        faultHits += 1;
        throw storageError;
      }
      return realWrite(targetPath, content);
    });

    let thrown: unknown;
    try {
      await makeReader().init();
    } catch (error) {
      thrown = error;
    }

    expect(faultHits).toBe(1);
    expect(thrown).toBeInstanceOf(ClaimObservationPersistenceError);
    expect((thrown as ClaimObservationPersistenceError).cause).toBe(storageError);
    expect((thrown as ClaimObservationPersistenceError).pendingRecord.event).toBe('decision');
    expect(await fsAsync.readFile(sourcePath, 'utf8')).toBe('barrier body');
    expect(await mdFiles(pendingDir)).toEqual([]);
  });
});

describe('OutboxReader startup staging recovery with real files', () => {
  it('restores a crash-leftover stage when the pending target is missing', async () => {
    await seedStage('staged content');

    await expect(makeReader().init()).resolves.toEqual({ kind: 'ready', recovered: 1 });

    expect(await fsAsync.readFile(path.join(pendingDir, 'msg.md'), 'utf8')).toBe('staged content');
    await expect(fsAsync.stat(path.join(pendingDir, STAGE_NAME))).rejects.toMatchObject({ code: 'ENOENT' });
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_reconcile'
      && event.cols.some(column => column.includes('reason=startup_stage_recover'))
    )).toBe(true);
  });

  it('re-reads a real EEXIST startup target and dedupes without overwriting it', async () => {
    const stagePath = await seedStage('same content');
    const targetPath = path.join(pendingDir, 'msg.md');
    const realPublish = fs.writeExclusiveSync.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'writeExclusiveSync').mockImplementation((target, content) => {
      if (target === targetPath) {
        faultHits += 1;
        writeFileSync(target, 'same content', 'utf8');
      }
      realPublish(target, content);
    });

    await makeReader().init();

    expect(faultHits).toBe(1);
    expect(await fsAsync.readFile(targetPath, 'utf8')).toBe('same content');
    await expect(fsAsync.stat(stagePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await mdFiles(doneDir)).toHaveLength(1);
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_reconcile'
      && event.cols.some(column => column.includes('reason=startup_stage_recover_dedupe'))
    )).toBe(true);
  });

  it('archives an identical startup stage and quarantines a conflicting one', async () => {
    await seedStage('same content');
    await seedPending('msg.md', 'same content');

    await makeReader().init();

    expect(await mdFiles(doneDir)).toHaveLength(1);
    expect(await mdFiles(failedDir)).toEqual([]);
    expect(await fsAsync.readFile(path.join(pendingDir, 'msg.md'), 'utf8')).toBe('same content');
  });

  it('quarantines a conflicting startup stage without replacing pending content', async () => {
    await seedStage('staged content');
    await seedPending('msg.md', 'pending content');

    await makeReader().init();

    expect(await mdFiles(doneDir)).toEqual([]);
    expect(await mdFiles(failedDir)).toHaveLength(1);
    expect(await fsAsync.readFile(path.join(pendingDir, 'msg.md'), 'utf8')).toBe('pending content');
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_stage_quarantine'
      && event.cols.some(column => column.includes('reason=conflict'))
    )).toBe(true);
  });

  it('quarantines an unparseable staging filename with audit', async () => {
    const stagePath = await seedStage('bad stage', '.tmp_not-a-stage.staging');
    const read = vi.spyOn(fs, 'read');

    await makeReader().init();

    expect(read).not.toHaveBeenCalledWith(stagePath);
    expect(await mdFiles(failedDir)).toEqual([]);
    const failedNames = await fsAsync.readdir(failedDir);
    expect(failedNames.some(name => name.includes('quarantine_staging_'))).toBe(true);
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'outbox_stage_quarantine'
      && event.cols.some(column => column.includes('reason=unparseable_staging_format'))
    )).toBe(true);
  });
});
