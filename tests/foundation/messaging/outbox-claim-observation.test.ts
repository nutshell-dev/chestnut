import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import { createOutboxReader } from '../../../src/foundation/messaging/index.js';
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
let processingDir: string;
let fs: NodeFileSystem;
let auditFs: NodeFileSystem;
let audit: ReturnType<typeof createAuditWriter>;

beforeEach(async () => {
  root = await createTrackedTempDir('outbox-claim-observation-');
  clawRoot = path.join(root, 'claw');
  pendingDir = path.join(clawRoot, 'outbox/pending');
  processingDir = path.join(clawRoot, 'outbox/processing');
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
  return createOutboxReader({ clawRoot, fs: targetFs, audit });
}

async function seedClaim(rawName: string, mtimeMs = FRESH_MTIME_MS, content = 'message content') {
  await fsAsync.mkdir(processingDir, { recursive: true });
  const sourcePath = path.join(processingDir, rawName);
  await fsAsync.writeFile(sourcePath, content, 'utf8');
  const mtime = new Date(mtimeMs);
  await fsAsync.utimes(sourcePath, mtime, mtime);
  return { rawName, sourcePath, content, targetPath: path.join(pendingDir, originalName(rawName)) };
}

function originalName(rawName: string): string {
  const current = rawName.match(/^cli_\d+_(?:0|[0-9a-f]+)_[0-9a-z]+_(.+\.md)$/i);
  const pidOnly = rawName.match(/^cli_(\d+)_[0-9a-z]+_(.+\.md)$/i);
  return current?.[1] ?? pidOnly?.[2] ?? rawName.replace(/^cli_[^_]+_/, '');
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
  const observationRoot = `${processingDir}-observations`;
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
describe('OutboxReader claim observation and recovery decisions', () => {
  it('retains a fresh live PID-only claim and persists unknown facts before its lease decision', async () => {
    const claim = await seedClaim(`cli_${process.pid}_abc123_msg.md`);

    const result = await makeReader().init();

    expect(result).toEqual({ kind: 'ready', recovered: 0 });
    expect(await mdFiles(processingDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records.map(record => record.event)).toEqual(['process_observed', 'decision']);
    expectUnknownV0(records[0], process.pid);
    expect(records[1]).toMatchObject({
      version: 1,
      sequence: 2,
      atMs: NOW,
      sourceDir: processingDir,
      rawName: claim.rawName,
      originalName: 'msg.md',
      event: 'decision',
      lease: { thresholdMs: CLAIM_STALE_THRESHOLD_MS, observedAtMs: NOW, valueMs: FRESH_MTIME_MS },
      decision: { kind: 'retain', reason: 'lease_active' },
    });
    expect(records[1].process).toEqual(records[0].process);
  });

  it.each([
    ['zero startTime', `cli_${process.pid}_0_abc123_msg.md`],
    ['PID-only token', `cli_${process.pid}_abc123_msg.md`],
  ])('retains an over-age live %s claim as unknown with lease evidence', async (_label, rawName) => {
    const mtimeMs = NOW - CLAIM_STALE_THRESHOLD_MS;
    const claim = await seedClaim(rawName, mtimeMs);

    const result = await makeReader().init();

    expect(result).toEqual({ kind: 'ready', recovered: 0 });
    expect(await mdFiles(processingDir)).toEqual([claim.rawName]);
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

  it.each([
    ['zero startTime', `cli_${DEAD_PID}_0_abc123_msg.md`],
    ['nonzero startTime', `cli_${DEAD_PID}_${Buffer.from(LEGACY_START_TIME).toString('hex')}_abc123_msg.md`],
    ['PID-only token', `cli_${DEAD_PID}_abc123_msg.md`],
  ])('reclaims a gone %s owner only after both observation and decision records are durable', async (_label, rawName) => {
    const claim = await seedClaim(rawName);

    const result = await makeReader().init();

    expect(result).toEqual({ kind: 'ready', recovered: 1 });
    expect(await mdFiles(processingDir)).toEqual([]);
    expect(await mdFiles(pendingDir)).toEqual(['msg.md']);
    await expect(fsAsync.readFile(claim.targetPath, 'utf8')).resolves.toBe(claim.content);
    const records = await observationRecords();
    expect(records.map(record => record.event)).toEqual(['process_observed', 'decision']);
    expect(records[0].process?.observed).toMatchObject({ kind: 'gone', reason: 'absent' });
    expect(records[1].process).toEqual(records[0].process);
    expect(records[1].decision).toEqual({ kind: 'reclaim', reason: 'process_gone' });
  });

  it('does not turn an over-age live nonzero-startTime claim into a lease recovery', async () => {
    const startTimeHex = Buffer.from(LEGACY_START_TIME).toString('hex');
    const mtimeMs = NOW - CLAIM_STALE_THRESHOLD_MS;
    const claim = await seedClaim(`cli_${process.pid}_${startTimeHex}_abc123_msg.md`, mtimeMs);

    await makeReader().init();

    expect(await mdFiles(processingDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expectUnknownV0(records[0], process.pid, LEGACY_START_TIME);
    expect(records[1].lease).toEqual({
      thresholdMs: CLAIM_STALE_THRESHOLD_MS,
      observedAtMs: NOW,
      valueMs: mtimeMs,
    });
    expect(records[1].decision).toEqual({ kind: 'retain', reason: 'unknown' });
  });

  it.each([
    ['fresh', FRESH_MTIME_MS, { kind: 'retain', reason: 'lease_active' }],
    ['exactly five minutes old', NOW - CLAIM_STALE_THRESHOLD_MS, { kind: 'reclaim', reason: 'lease_elapsed' }],
  ] as const)('applies the mtime-only lease to a %s no-PID legacy name', async (_label, mtimeMs, expected) => {
    const claim = await seedClaim('cli_legacy_msg.md', mtimeMs);
    const kill = vi.spyOn(process, 'kill');

    await makeReader().init();

    expect(kill).not.toHaveBeenCalled();
    expect(await mdFiles(processingDir)).toEqual(expected.kind === 'reclaim' ? [] : [claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual(expected.kind === 'reclaim' ? ['msg.md'] : []);
    const records = await observationRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: 'decision',
      lease: { thresholdMs: CLAIM_STALE_THRESHOLD_MS, observedAtMs: NOW, valueMs: mtimeMs },
      decision: expected,
    });
    expect(records[0].process).toBeUndefined();
  });

  it.each([
    { label: 'non-finite', mtimeMs: Number.NaN, leaseValue: { valueMsText: 'NaN' } },
    { label: 'future', mtimeMs: NOW + CLAIM_STALE_THRESHOLD_MS, leaseValue: { valueMs: NOW + CLAIM_STALE_THRESHOLD_MS } },
  ])('does not expire a $label mtime', async ({ mtimeMs, leaseValue }) => {
    const claim = await seedClaim(`cli_${process.pid}_0_abc123_msg.md`, mtimeMs);
    let faultHits = 0;
    if (!Number.isFinite(mtimeMs)) {
      const realStat = fs.stat.bind(fs);
      vi.spyOn(fs, 'stat').mockImplementation(async targetPath => {
        const stat = await realStat(targetPath);
        if (targetPath === claim.sourcePath) {
          faultHits += 1;
          return { ...stat, mtime: { getTime: () => mtimeMs } as Date };
        }
        return stat;
      });
    }

    await makeReader().init();

    if (!Number.isFinite(mtimeMs)) expect(faultHits).toBeGreaterThanOrEqual(1);
    expect(await mdFiles(processingDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records[1].lease).toEqual({
      thresholdMs: CLAIM_STALE_THRESHOLD_MS,
      observedAtMs: NOW,
      ...leaseValue,
    });
    expect(records[1].decision).toEqual({ kind: 'retain', reason: 'lease_active' });
  });

  it('retains an invalid legacy PID without OS probing or lease fallback', async () => {
    const claim = await seedClaim(
      'cli_9007199254740992_0_abc123_msg.md',
      NOW - CLAIM_STALE_THRESHOLD_MS,
    );
    const kill = vi.spyOn(process, 'kill');

    await makeReader().init();

    expect(kill).not.toHaveBeenCalled();
    expect(await mdFiles(processingDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records).toHaveLength(2);
    expect(records[0].process).toEqual({
      decoded: decodeProcessRef({ version: 0, pid: 9_007_199_254_740_992 }),
    });
    expect(records[1].decision).toEqual({ kind: 'retain', reason: 'invalid_reference' });
  });

  it('records source_absent without observing or restoring when stat reports ENOENT', async () => {
    const claim = await seedClaim(`cli_${process.pid}_0_abc123_msg.md`);
    const realStat = fs.stat.bind(fs);
    const absent = Object.assign(new Error('processing source vanished'), { code: 'ENOENT' });
    const kill = vi.spyOn(process, 'kill');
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
    expect(kill).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: 'ready', recovered: 0 });
    expect(await mdFiles(processingDir)).toEqual([claim.rawName]);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const records = await observationRecords();
    expect(records).toHaveLength(1);
    expect(records[0].decision).toEqual({ kind: 'skip', reason: 'source_absent' });
  });

  it('blocks source and target changes when the process observation record throws', async () => {
    const claim = await seedClaim(`cli_${DEAD_PID}_0_abc123_msg.md`);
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
    const claim = await seedClaim(`cli_${DEAD_PID}_0_abc123_msg.md`);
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

  it('does not inspect or move after stat failure and preserves stat, storage, and audit evidence', async () => {
    const claim = await seedClaim(`cli_${process.pid}_0_abc123_msg.md`);
    const originalStatError = Object.assign(new Error('stat EIO'), {
      code: 'EIO',
      detail: 'original-stat-fact',
    });
    const storageError = new Error('decision record failed');
    const realStat = fs.stat.bind(fs);
    const realWrite = fs.writeAtomic.bind(fs);
    const kill = vi.spyOn(process, 'kill');
    const move = vi.spyOn(fs, 'move');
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
    expect(kill).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(error.originalStatError).toBe(originalStatError);
    expect(error.cause).toBe(storageError);
    expect(error.pendingRecord).toMatchObject({
      rawName: claim.rawName,
      originalName: 'msg.md',
      event: 'decision',
      decision: { kind: 'skip', reason: 'stat_failed' },
    });
    await expect(fsAsync.readFile(claim.sourcePath, 'utf8')).resolves.toBe(claim.content);
    expect(await mdFiles(pendingDir)).toEqual([]);
    const events = await readAuditEvents();
    expect(events.some(event =>
      event.type === 'outbox_claim_failed' && event.cols.some(column => column.includes('op=reconcile_stat'))
    )).toBe(true);
  });
});
