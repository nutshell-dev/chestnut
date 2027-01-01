import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import { createInboxReader } from '../../../src/foundation/messaging/index.js';
import {
  CLAIM_STALE_THRESHOLD_MS,
  ClaimObservationPersistenceError,
  type ClaimRecord,
} from '../../../src/foundation/messaging/claim-observation-store.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { decodeProcessRef } from '../../../src/foundation/process-exec/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const NOW = 1_700_000_000_000;
const DEAD_PID = 99_999_999;
const LEGACY_START_TIME = 'Mon Jan 01 00:00:00 2020';
const FRESH_MTIME_MS = NOW - 1_000;

let root: string;
let clawRoot: string;
let pendingDir: string;
let inflightDir: string;
let fs: NodeFileSystem;
let auditFs: NodeFileSystem;
let audit: ReturnType<typeof createAuditWriter>;

beforeEach(async () => {
  root = await createTrackedTempDir('inbox-claim-observation-');
  clawRoot = path.join(root, 'claw');
  pendingDir = path.join(clawRoot, 'inbox/pending');
  inflightDir = path.join(clawRoot, 'inbox/inflight');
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

function makeReader(targetFs: NodeFileSystem = fs) {
  return createInboxReader(targetFs, audit, clawRoot);
}

async function seedClaim(rawName: string, mtimeMs = FRESH_MTIME_MS, content = 'message content') {
  await fsAsync.mkdir(inflightDir, { recursive: true });
  const sourcePath = path.join(inflightDir, rawName);
  await fsAsync.writeFile(sourcePath, content, 'utf8');
  const mtime = new Date(mtimeMs);
  await fsAsync.utimes(sourcePath, mtime, mtime);
  return { rawName, sourcePath, content, targetPath: path.join(pendingDir, originalName(rawName)) };
}

function originalName(rawName: string): string {
  const match = rawName.match(/^\d+_(?:0|[0-9a-f]+)_(.+\.md)$/i);
  return match?.[1] ?? rawName;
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
  const observationRoot = `${inflightDir}-observations`;
  let entries;
  try {
    entries = await fsAsync.readdir(observationRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: ClaimRecord[] = [];
  const attempts = entries.filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  for (const attempt of attempts) {
    const attemptDir = path.join(observationRoot, attempt.name);
    const names = (await fsAsync.readdir(attemptDir))
      .filter(name => /^\d+\.json$/.test(name))
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
    for (const name of names) {
      records.push(JSON.parse(await fsAsync.readFile(path.join(attemptDir, name), 'utf8')) as ClaimRecord);
    }
  }
  return records;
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

function expectUnknownV0(record: ClaimRecord, pid: number, startTime?: string): void {
  expect(record.process?.decoded).toEqual(decodeProcessRef({
    version: 0,
    pid,
    ...(startTime !== undefined && { startTime }),
  }));
  expect(record.process?.observed?.kind).toBe('unknown');
  expect(['identity_unverifiable', 'permission_denied']).toContain(record.process?.observed?.reason);
  const encodedEvidence = JSON.stringify(record.process?.observed?.evidence);
  expect(encodedEvidence).toContain('"value":"inspect"');
  expect(encodedEvidence).toContain('"value":"legacy-v0"');
  if (startTime !== undefined) expect(encodedEvidence).toContain(`"value":${JSON.stringify(startTime)}`);
}

async function persistenceError(promise: Promise<unknown>): Promise<ClaimObservationPersistenceError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ClaimObservationPersistenceError);
    return error as ClaimObservationPersistenceError;
  }
  throw new Error('expected claim observation persistence failure');
}

// @verifies Messaging-V0
// @verifies Messaging-LEASE
// @verifies Messaging-BARRIER
// @verifies Messaging-RECORD-FAIL
describe('InboxReader claim observation and recovery decisions', () => {
  it('retains a fresh live v0 claim and persists unknown facts before its lease decision', async () => {
    const claim = await seedClaim(`${process.pid}_0_msg.md`);

    const result = await makeReader().init();

    expect(result).toEqual({ kind: 'ready', recovered: 0 });
    expect(await mdFiles(inflightDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records.map(record => record.event)).toEqual(['process_observed', 'decision']);
    expectUnknownV0(records[0], process.pid);
    expect(records[1]).toMatchObject({
      version: 1,
      sequence: 2,
      atMs: NOW,
      sourceDir: inflightDir,
      rawName: claim.rawName,
      originalName: 'msg.md',
      event: 'decision',
      lease: { thresholdMs: CLAIM_STALE_THRESHOLD_MS, observedAtMs: NOW, valueMs: FRESH_MTIME_MS },
      decision: { kind: 'retain', reason: 'lease_active' },
    });
    expect(records[1].process).toEqual(records[0].process);
  });

  it('retains an over-age live v0 startTime=0 claim as unknown with lease evidence', async () => {
    const mtimeMs = NOW - CLAIM_STALE_THRESHOLD_MS;
    const claim = await seedClaim(`${process.pid}_0_msg.md`, mtimeMs);

    const result = await makeReader().init();

    expect(result).toEqual({ kind: 'ready', recovered: 0 });
    expect(await mdFiles(inflightDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expectUnknownV0(records[1], process.pid);
    expect(records[1].lease).toEqual({
      thresholdMs: CLAIM_STALE_THRESHOLD_MS,
      observedAtMs: NOW,
      valueMs: mtimeMs,
    });
    expect(records[1].decision).toEqual({ kind: 'retain', reason: 'unknown' });
  });

  it('does not stat or reclaim an over-age live v0 nonzero-startTime claim', async () => {
    const startTimeHex = Buffer.from(LEGACY_START_TIME).toString('hex');
    const claim = await seedClaim(
      `${process.pid}_${startTimeHex}_msg.md`,
      NOW - CLAIM_STALE_THRESHOLD_MS,
    );
    const stat = vi.spyOn(fs, 'stat');

    await makeReader().init();

    expect(stat).not.toHaveBeenCalled();
    expect(await mdFiles(inflightDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expectUnknownV0(records[0], process.pid, LEGACY_START_TIME);
    expect(records[1].process).toEqual(records[0].process);
    expect(records[1].lease).toBeUndefined();
    expect(records[1].decision).toEqual({ kind: 'retain', reason: 'unknown' });
  });

  it.each([
    ['zero startTime', '0'],
    ['nonzero startTime', Buffer.from(LEGACY_START_TIME).toString('hex')],
  ])('reclaims a gone owner with %s only after observation and decision records are durable', async (_label, startTimeHex) => {
    const claim = await seedClaim(`${DEAD_PID}_${startTimeHex}_msg.md`);
    const stat = vi.spyOn(fs, 'stat');
    const move = vi.spyOn(fs, 'move');

    const result = await makeReader().init();

    expect(result).toEqual({ kind: 'ready', recovered: 1 });
    expect(stat).not.toHaveBeenCalled();
    expect(move).toHaveBeenCalledTimes(1);
    expect(await mdFiles(inflightDir)).toEqual([]);
    expect(await mdFiles(pendingDir)).toEqual(['msg.md']);
    await expect(fsAsync.readFile(claim.targetPath, 'utf8')).resolves.toBe(claim.content);
    const records = await observationRecords();
    expect(records.map(record => record.event)).toEqual(['process_observed', 'decision']);
    expect(records[0].process?.observed).toMatchObject({ kind: 'gone', reason: 'absent' });
    expect(records[1].process).toEqual(records[0].process);
    expect(records[1].lease).toBeUndefined();
    expect(records[1].decision).toEqual({ kind: 'reclaim', reason: 'process_gone' });
  });

  it.each([
    ['fresh', FRESH_MTIME_MS, { kind: 'retain', reason: 'lease_active' }],
    ['exactly five minutes old', NOW - CLAIM_STALE_THRESHOLD_MS, { kind: 'reclaim', reason: 'lease_elapsed' }],
  ] as const)('applies the mtime-only lease to a %s no-PID legacy name', async (_label, mtimeMs, expected) => {
    const claim = await seedClaim('legacy-no-pid.md', mtimeMs);
    const kill = vi.spyOn(process, 'kill');

    await makeReader().init();

    expect(kill).not.toHaveBeenCalled();
    expect(await mdFiles(inflightDir)).toEqual(expected.kind === 'reclaim' ? [] : [claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual(expected.kind === 'reclaim' ? [claim.rawName] : []);
    const records = await observationRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: 'decision',
      lease: { thresholdMs: CLAIM_STALE_THRESHOLD_MS, observedAtMs: NOW, valueMs: mtimeMs },
      decision: expected,
    });
    expect(records[0].process).toBeUndefined();
  });

  it('retains an invalid legacy PID without stat, OS probing, or lease fallback', async () => {
    const claim = await seedClaim('9007199254740992_0_msg.md', NOW - CLAIM_STALE_THRESHOLD_MS);
    const stat = vi.spyOn(fs, 'stat');
    const kill = vi.spyOn(process, 'kill');

    await makeReader().init();

    expect(stat).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(await mdFiles(inflightDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records).toHaveLength(2);
    expect(records[0].process).toEqual({
      decoded: decodeProcessRef({ version: 0, pid: 9_007_199_254_740_992 }),
    });
    expect(records[1].lease).toBeUndefined();
    expect(records[1].decision).toEqual({ kind: 'retain', reason: 'invalid_reference' });
  });

  it('records source_absent without restoring when stat reports ENOENT', async () => {
    const claim = await seedClaim(`${process.pid}_0_msg.md`);
    const realStat = fs.stat.bind(fs);
    const absent = Object.assign(new Error('inflight source vanished'), { code: 'ENOENT' });
    let faultHits = 0;
    vi.spyOn(fs, 'stat').mockImplementation(async targetPath => {
      if (targetPath === claim.sourcePath) {
        faultHits += 1;
        throw absent;
      }
      return realStat(targetPath);
    });

    const result = await makeReader().init();

    expect(faultHits).toBeGreaterThanOrEqual(1);
    expect(result).toEqual({ kind: 'ready', recovered: 0 });
    expect(await mdFiles(inflightDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records.map(record => record.event)).toEqual(['process_observed', 'decision']);
    expect(records[1].lease).toBeUndefined();
    expect(records[1].decision).toEqual({ kind: 'skip', reason: 'source_absent' });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'does not expire a non-finite mtime (%s)',
    async mtimeMs => {
      const claim = await seedClaim(`${process.pid}_0_msg.md`);
      const realStat = fs.stat.bind(fs);
      let faultHits = 0;
      vi.spyOn(fs, 'stat').mockImplementation(async targetPath => {
        const stat = await realStat(targetPath);
        if (targetPath === claim.sourcePath) {
          faultHits += 1;
          return { ...stat, mtime: { getTime: () => mtimeMs } as Date };
        }
        return stat;
      });

      await makeReader().init();

      expect(faultHits).toBeGreaterThanOrEqual(1);
      expect(await mdFiles(inflightDir)).toEqual([claim.rawName]);
      expect(await mdFiles(pendingDir)).toEqual([]);
      const records = await observationRecords();
      expect(records[1].lease).toEqual({
        thresholdMs: CLAIM_STALE_THRESHOLD_MS,
        observedAtMs: NOW,
        valueMsText: String(mtimeMs),
      });
      expect(records[1].decision).toEqual({ kind: 'retain', reason: 'lease_active' });
    },
  );

  it('does not expire a future real mtime', async () => {
    const futureMs = NOW + CLAIM_STALE_THRESHOLD_MS;
    const claim = await seedClaim(`${process.pid}_0_msg.md`, futureMs);

    await makeReader().init();

    expect(await mdFiles(inflightDir)).toEqual([claim.rawName]);
    const records = await observationRecords();
    expect(records[1].lease).toEqual({
      thresholdMs: CLAIM_STALE_THRESHOLD_MS,
      observedAtMs: NOW,
      valueMs: futureMs,
    });
    expect(records[1].decision).toEqual({ kind: 'retain', reason: 'lease_active' });
  });

  it('blocks source and target changes when the process observation record throws', async () => {
    const claim = await seedClaim(`${DEAD_PID}_0_msg.md`);
    const writeError = new Error('record write failed');
    const realWrite = fs.writeAtomic.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      if (targetPath.includes('-observations') && content.includes('"event":"process_observed"')) {
        faultHits += 1;
        throw writeError;
      }
      return realWrite(targetPath, content);
    });

    const error = await persistenceError(makeReader().init());

    expect(faultHits).toBeGreaterThanOrEqual(1);
    expect(error.cause).toBe(writeError);
    expect(error.pendingRecord.event).toBe('process_observed');
    expect(error.pendingRecord.process?.observed).toMatchObject({ kind: 'gone', reason: 'absent' });
    await expect(fsAsync.readFile(claim.sourcePath, 'utf8')).resolves.toBe(claim.content);
    expect(await mdFiles(pendingDir)).toEqual([]);
  });

  it.each([
    'committed_platform_limited',
    'committed_durability_unknown',
  ] as const)('blocks source and target changes after a %s reclaim decision', async kind => {
    const claim = await seedClaim(`${DEAD_PID}_0_msg.md`);
    const durabilityError = Object.assign(new Error(`directory fsync: ${kind}`), { code: 'EIO' });
    const realWrite = fs.writeAtomic.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      if (targetPath.includes('-observations') && content.includes('"event":"decision"')) {
        faultHits += 1;
        await realWrite(targetPath, content);
        return { kind, error: durabilityError };
      }
      return realWrite(targetPath, content);
    });

    const error = await persistenceError(makeReader().init());

    expect(faultHits).toBeGreaterThanOrEqual(1);
    expect(error.cause).toBe(durabilityError);
    expect(error.writeResult).toEqual({ kind, error: durabilityError });
    expect(error.pendingRecord.event).toBe('decision');
    expect(error.pendingRecord.decision).toEqual({ kind: 'reclaim', reason: 'process_gone' });
    await expect(fsAsync.readFile(claim.sourcePath, 'utf8')).resolves.toBe(claim.content);
    expect(await mdFiles(pendingDir)).toEqual([]);
  });

  it('preserves stat and storage errors and writes a real reconcile_stat audit event', async () => {
    const claim = await seedClaim('legacy-no-pid.md');
    const originalStatError = Object.assign(new Error('stat EIO'), {
      code: 'EIO',
      detail: 'original-stat-fact',
    });
    const storageError = new Error('decision record failed');
    const realStat = fs.stat.bind(fs);
    const realWrite = fs.writeAtomic.bind(fs);
    let statFaultHits = 0;
    let writeFaultHits = 0;
    vi.spyOn(fs, 'stat').mockImplementation(async targetPath => {
      if (targetPath === claim.sourcePath) {
        statFaultHits += 1;
        throw originalStatError;
      }
      return realStat(targetPath);
    });
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      if (targetPath.includes('-observations') && content.includes('"event":"decision"')) {
        writeFaultHits += 1;
        throw storageError;
      }
      return realWrite(targetPath, content);
    });

    const error = await persistenceError(makeReader().init());

    expect(statFaultHits).toBeGreaterThanOrEqual(1);
    expect(writeFaultHits).toBeGreaterThanOrEqual(1);
    expect(error.originalStatError).toBe(originalStatError);
    expect(error.cause).toBe(storageError);
    expect(error.pendingRecord).toMatchObject({
      rawName: claim.rawName,
      originalName: claim.rawName,
      event: 'decision',
      decision: { kind: 'skip', reason: 'stat_failed' },
    });
    await expect(fsAsync.readFile(claim.sourcePath, 'utf8')).resolves.toBe(claim.content);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const events = await readAuditEvents();
    expect(events.some(event =>
      event.type === 'inbox_move_failed' && event.cols.some(column => column.includes('op=reconcile_stat'))
    )).toBe(true);
  });

  it('returns typed claim partial_failure from active drain without changing source or target', async () => {
    const claim = await seedClaim(`${DEAD_PID}_0_msg.md`);
    const writeError = new Error('active decision record failed');
    const realWrite = fs.writeAtomic.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      if (targetPath.includes('-observations') && content.includes('"event":"decision"')) {
        faultHits += 1;
        throw writeError;
      }
      return realWrite(targetPath, content);
    });
    const list = vi.spyOn(fs, 'list');

    const result = await makeReader().drainAndDeliver();

    expect(faultHits).toBeGreaterThanOrEqual(1);
    expect(result.kind).toBe('partial_failure');
    if (result.kind !== 'partial_failure' || result.stage !== 'claim') throw new Error('unreachable');
    expect(result.entry).toBe(claim.rawName);
    expect(result.error).toBeInstanceOf(ClaimObservationPersistenceError);
    expect((result.error as ClaimObservationPersistenceError).cause).toBe(writeError);
    expect(result.entries).toEqual([]);
    expect(result.handles).toEqual([]);
    expect(result.transientErrors).toBe(0);
    expect(result.permanentErrors).toBe(0);
    expect(list).not.toHaveBeenCalledWith(pendingDir, { includeDirs: false });
    await expect(fsAsync.readFile(claim.sourcePath, 'utf8')).resolves.toBe(claim.content);
    expect(await mdFiles(pendingDir)).toEqual([]);
  });

  it('keeps the first completed restore and stops when the second entry decision fails', async () => {
    const startTimeHex = Buffer.from(LEGACY_START_TIME).toString('hex');
    const first = await seedClaim(`${DEAD_PID}_${startTimeHex}_first.md`, FRESH_MTIME_MS, 'first body');
    const second = await seedClaim(`${DEAD_PID}_${startTimeHex}_second.md`, FRESH_MTIME_MS, 'second body');
    const writeError = new Error('second decision record failed');
    const realWrite = fs.writeAtomic.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      if (targetPath.includes('-observations')
          && content.includes(second.rawName)
          && content.includes('"event":"decision"')) {
        faultHits += 1;
        throw writeError;
      }
      return realWrite(targetPath, content);
    });

    const error = await persistenceError(makeReader().init());

    expect(faultHits).toBeGreaterThanOrEqual(1);
    expect(error.entry).toBe(second.rawName);
    expect(error.cause).toBe(writeError);
    await expect(fsAsync.readFile(first.targetPath, 'utf8')).resolves.toBe(first.content);
    await expect(fsAsync.readFile(second.sourcePath, 'utf8')).resolves.toBe(second.content);
    expect(await mdFiles(pendingDir)).toEqual(['first.md']);
    expect(await mdFiles(inflightDir)).toEqual([second.rawName]);
  });
});
