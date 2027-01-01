import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import { ClaimObservationPersistenceError, ClaimObservationStore } from '../../../src/foundation/messaging/claim-observation-store.js';
import type {
  ClaimLease,
  ClaimRecord,
} from '../../../src/foundation/messaging/claim-observation-store.js';
import type { ClaimProcessFacts } from '../../../src/foundation/messaging/claim-process-observation.js';
import { ClaimRecordUnavailableError } from '../../../src/foundation/messaging/claim-record.js';
import { encodeRecoveryIoEvidence } from '../../../src/foundation/messaging/recovery-io-evidence.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { ProcessRef } from '../../../src/foundation/process-exec/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const NOW = 1_700_000_000_000;
const RAW_NAME = '42_0_original.md';
const ORIGINAL_NAME = 'original.md';
const PROCESS: ClaimProcessFacts = {
  decoded: { kind: 'decoded', value: 'legacy-reference' as ProcessRef },
  observed: {
    kind: 'unknown',
    reason: 'query_failed',
    evidence: {
      version: 1,
      atMs: NOW - 2,
      facts: [
        { operation: 'signal0', outcome: 'error', error: { code: 'EIO' } },
        { id: 0, type: 'Buffer', properties: [], bytesBase64: 'AAE=' },
      ],
    },
  },
};
const LEASE: ClaimLease = {
  thresholdMs: 300_000,
  observedAtMs: NOW - 1,
  valueMs: NOW - 300_001,
};

let root: string;
let sourceDir: string;
let fs: NodeFileSystem;

beforeEach(async () => {
  root = await createTrackedTempDir('claim-observation-store-');
  sourceDir = path.join(root, 'inbox/inflight');
  await fsAsync.mkdir(sourceDir, { recursive: true });
  fs = new NodeFileSystem({ baseDir: root });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTempDir(root);
});

function observationInput() {
  return { rawName: RAW_NAME, originalName: ORIGINAL_NAME, process: PROCESS };
}

function decisionInput() {
  return {
    ...observationInput(),
    lease: LEASE,
    decision: { kind: 'reclaim', reason: 'lease_elapsed' } as const,
  };
}

async function catchPersistenceError(promise: Promise<unknown>): Promise<ClaimObservationPersistenceError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ClaimObservationPersistenceError);
    return error as ClaimObservationPersistenceError;
  }
  throw new Error('expected ClaimObservationPersistenceError');
}

async function readPersisted(): Promise<{
  attemptId: string;
  index: unknown;
  indexPath: string;
  records: ClaimRecord[];
  recordPaths: string[];
}> {
  const observationDir = `${sourceDir}-observations`;
  const entries = await fsAsync.readdir(observationDir, { withFileTypes: true });
  const indexEntry = entries.find(entry => entry.isFile() && entry.name.endsWith('.json'));
  expect(indexEntry).toBeDefined();
  const attemptId = indexEntry!.name.slice(0, -'.json'.length);
  const indexPath = path.join(observationDir, indexEntry!.name);
  const attemptDir = path.join(observationDir, attemptId);
  const recordNames = (await fsAsync.readdir(attemptDir))
    .filter(name => name.endsWith('.json'))
    .sort();
  const recordPaths = recordNames.map(name => path.join(attemptDir, name));
  const records = await Promise.all(recordPaths.map(async recordPath =>
    JSON.parse(await fsAsync.readFile(recordPath, 'utf8')) as ClaimRecord));
  return {
    attemptId,
    index: JSON.parse(await fsAsync.readFile(indexPath, 'utf8')) as unknown,
    indexPath,
    records,
    recordPaths,
  };
}

// @verifies Messaging-STORE
describe('ClaimObservationStore', () => {
  it('lazily creates no observation resources before the first record', () => {
    new ClaimObservationStore(fs, sourceDir);

    expect(existsSync(`${sourceDir}-observations`)).toBe(false);
  });

  it('durably persists complete JSON records, index first, with advancing sequences', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const write = vi.spyOn(fs, 'writeAtomic');
    const store = new ClaimObservationStore(fs, sourceDir);

    await store.recordObservation(observationInput());
    await store.recordDecision(decisionInput());

    const persisted = await readPersisted();
    expect(write.mock.calls.map(([targetPath]) => targetPath)).toEqual([
      persisted.indexPath,
      persisted.recordPaths[0],
      persisted.recordPaths[1],
    ]);
    expect(persisted.index).toEqual({
      version: 1,
      attemptId: persisted.attemptId,
      sourceDir,
    });
    expect(persisted.records).toEqual([
      {
        version: 1,
        attemptId: persisted.attemptId,
        sequence: 1,
        atMs: NOW,
        sourceDir,
        rawName: RAW_NAME,
        originalName: ORIGINAL_NAME,
        event: 'process_observed',
        process: PROCESS,
      },
      {
        version: 1,
        attemptId: persisted.attemptId,
        sequence: 2,
        atMs: NOW,
        sourceDir,
        rawName: RAW_NAME,
        originalName: ORIGINAL_NAME,
        event: 'decision',
        process: PROCESS,
        lease: LEASE,
        decision: { kind: 'reclaim', reason: 'lease_elapsed' },
      },
    ]);
    expect(persisted.records[0].process).toEqual(PROCESS);
  });

  it('keeps independent attempt directories and per-attempt sequences on one source', async () => {
    const first = new ClaimObservationStore(fs, sourceDir);
    const second = new ClaimObservationStore(fs, sourceDir);

    await first.recordObservation(observationInput());
    await second.recordObservation(observationInput());
    await first.recordDecision(decisionInput());
    await second.recordDecision(decisionInput());

    const observationDir = `${sourceDir}-observations`;
    const indexNames = (await fsAsync.readdir(observationDir))
      .filter(name => name.endsWith('.json'))
      .sort();
    expect(indexNames).toHaveLength(2);
    const attempts = await Promise.all(indexNames.map(async indexName => {
      const attemptId = path.basename(indexName, '.json');
      const index = JSON.parse(await fsAsync.readFile(path.join(observationDir, indexName), 'utf8')) as {
        attemptId: string;
        sourceDir: string;
      };
      const recordNames = (await fsAsync.readdir(path.join(observationDir, attemptId))).sort();
      const records = await Promise.all(recordNames.map(async name =>
        JSON.parse(await fsAsync.readFile(path.join(observationDir, attemptId, name), 'utf8')) as ClaimRecord));
      return { attemptId, index, recordNames, records };
    }));
    expect(attempts[0].attemptId).not.toBe(attempts[1].attemptId);
    for (const attempt of attempts) {
      expect(attempt.index).toMatchObject({ attemptId: attempt.attemptId, sourceDir });
      expect(attempt.recordNames).toEqual(['000001.json', '000002.json']);
      expect(attempt.records.map(record => record.sequence)).toEqual([1, 2]);
      expect(attempt.records.every(record => record.attemptId === attempt.attemptId)).toBe(true);
    }
  });

  // @verifies Messaging-ANCESTOR
  it('fsyncs first-created multi-level ancestors before writing the index', async () => {
    const sync = vi.spyOn(fs, 'syncSync');
    const write = vi.spyOn(fs, 'writeAtomic');
    const store = new ClaimObservationStore(fs, sourceDir);

    await store.recordObservation(observationInput());

    const observationDir = `${sourceDir}-observations`;
    await readPersisted();
    expect(sync.mock.calls.map(([targetPath]) => targetPath)).toEqual([
      observationDir,
      path.dirname(observationDir),
    ]);
    expect(sync.mock.invocationCallOrder[1]).toBeLessThan(write.mock.invocationCallOrder[0]);
  });

  it('fsyncs only the new attempt and its existing observation root', async () => {
    const observationDir = `${sourceDir}-observations`;
    await fsAsync.mkdir(observationDir, { recursive: true });
    const sync = vi.spyOn(fs, 'syncSync');
    const store = new ClaimObservationStore(fs, sourceDir);

    await store.recordObservation(observationInput());

    await readPersisted();
    expect(sync.mock.calls.map(([targetPath]) => targetPath)).toEqual([observationDir]);
  });

  it('retains a directory fsync cause and stops before index and record writes', async () => {
    const observationDir = `${sourceDir}-observations`;
    const cause = Object.assign(new Error('observation directory fsync failed'), { code: 'EIO' });
    const realSync = fs.syncSync.bind(fs);
    const sync = vi.spyOn(fs, 'syncSync').mockImplementation(targetPath => {
      if (targetPath === observationDir) throw cause;
      realSync(targetPath);
    });
    const write = vi.spyOn(fs, 'writeAtomic');
    const store = new ClaimObservationStore(fs, sourceDir);

    const error = await catchPersistenceError(store.recordObservation(observationInput()));

    expect(error.cause).toBe(cause);
    expect(error.stage).toBe('claim_directory');
    expect(error.targetPath).toBe(observationDir);
    expect(sync.mock.calls.map(([targetPath]) => targetPath)).toEqual([observationDir]);
    expect(write).not.toHaveBeenCalled();
    expect(existsSync(error.recordPath)).toBe(false);
    expect(existsSync(`${observationDir}/${error.pendingRecord.attemptId}.json`)).toBe(false);
    await expect(store.recordDecision(decisionInput())).rejects.toBe(error);
    expect(write).not.toHaveBeenCalled();
  });

  it('retains an outer newly-created ancestor fsync failure and poisons the store', async () => {
    sourceDir = path.join(root, 'deep/nested/inflight');
    const observationDir = `${sourceDir}-observations`;
    const outerParent = path.dirname(observationDir);
    const cause = Object.assign(new Error('outer ancestor fsync failed'), { code: 'EIO' });
    const realSync = fs.syncSync.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'syncSync').mockImplementation(targetPath => {
      if (targetPath === outerParent) {
        faultHits += 1;
        throw cause;
      }
      realSync(targetPath);
    });
    const write = vi.spyOn(fs, 'writeAtomic');
    const store = new ClaimObservationStore(fs, sourceDir);

    const error = await catchPersistenceError(store.recordObservation(observationInput()));

    expect(faultHits).toBe(1);
    expect(error.stage).toBe('claim_directory');
    expect(error.targetPath).toBe(outerParent);
    expect(error.cause).toBe(cause);
    expect(error.recordPath).toContain(observationDir);
    expect(write).not.toHaveBeenCalled();
    expect(existsSync(error.recordPath)).toBe(false);
    expect(existsSync(path.join(observationDir, `${error.pendingRecord.attemptId}.json`))).toBe(false);
    await expect(store.recordDecision(decisionInput())).rejects.toBe(error);
    expect(write).not.toHaveBeenCalled();
  });

  it('preserves the pending decision, both errors, and poisons the store after a record throw', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const originalStatError = Object.assign(new Error('stat EIO'), { code: 'EIO', detail: 'original' });
    const writeError = new Error('record write failed');
    const realWrite = fs.writeAtomic.bind(fs);
    const write = vi.spyOn(fs, 'writeAtomic')
      .mockImplementationOnce(async (targetPath, content) => realWrite(targetPath, content))
      .mockRejectedValueOnce(writeError);
    const store = new ClaimObservationStore(fs, sourceDir);

    const error = await catchPersistenceError(store.recordDecision({
      rawName: RAW_NAME,
      originalName: ORIGINAL_NAME,
      process: PROCESS,
      decision: { kind: 'skip', reason: 'stat_failed' },
    }, { originalStatError }));

    expect(error.code).toBe('CLAIM_OBSERVATION_PERSISTENCE_FAILED');
    expect(error.entry).toBe(RAW_NAME);
    expect(error.rawName).toBe(RAW_NAME);
    expect(error.cause).toBe(writeError);
    expect(error.originalStatError).toBe(originalStatError);
    expect(error.writeResult).toBeUndefined();
    expect(error.stage).toBe('write_record');
    expect(error.targetPath).toBe(error.recordPath);
    expect(error.recordPath).toMatch(/000001\.json$/);
    expect(error.pendingRecord).toEqual({
      version: 1,
      attemptId: error.pendingRecord.attemptId,
      sequence: 1,
      atMs: NOW,
      sourceDir,
      rawName: RAW_NAME,
      originalName: ORIGINAL_NAME,
      event: 'decision',
      process: PROCESS,
      decision: { kind: 'skip', reason: 'stat_failed' },
    });
    expect(error.message).toContain('write_record');
    expect(error.message).toContain(error.recordPath);
    await expect(store.recordObservation(observationInput())).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(2);
  });

  // @verifies Messaging-RECORD-FAIL
  it('retains both original recovery and recovery-record write errors', async () => {
    const originalRecoveryError = Object.assign(new Error('original recovery EIO'), { code: 'EIO' });
    const writeError = Object.assign(new Error('recovery record write failed'), { code: 'ENOSPC' });
    const realWrite = fs.writeAtomic.bind(fs);
    let faultHits = 0;
    const write = vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      if (content.includes('"event":"recovery_io"')) {
        faultHits += 1;
        throw writeError;
      }
      return realWrite(targetPath, content);
    });
    const store = new ClaimObservationStore(fs, sourceDir);
    const recovery = encodeRecoveryIoEvidence({
      operation: 'read',
      stage: 'recover_stage',
      path: path.join(sourceDir, RAW_NAME),
      error: originalRecoveryError,
    });

    const error = await catchPersistenceError(store.recordRecoveryIo({
      rawName: RAW_NAME,
      originalName: ORIGINAL_NAME,
      recovery,
    }, { originalRecoveryError }));

    expect(faultHits).toBe(1);
    expect(error.originalRecoveryError).toBe(originalRecoveryError);
    expect(error.cause).toBe(writeError);
    expect(error.stage).toBe('write_record');
    expect(error.pendingRecord.event).toBe('recovery_io');
    expect(error.pendingRecord.recovery).toEqual(recovery);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it.each([
    'committed_platform_limited',
    'committed_durability_unknown',
  ] as const)('stops after a %s record without rewriting committed bytes', async kind => {
    const durabilityError = Object.assign(new Error(`directory fsync: ${kind}`), { code: 'EIO' });
    const writeResult = { kind, error: durabilityError };
    const realWrite = fs.writeAtomic.bind(fs);
    const write = vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      const actual = await realWrite(targetPath, content);
      return content.includes('"event":"process_observed"') ? writeResult : actual;
    });
    const store = new ClaimObservationStore(fs, sourceDir);

    const error = await catchPersistenceError(store.recordObservation(observationInput()));

    expect(error.cause).toBe(durabilityError);
    expect(error.writeResult).toBe(writeResult);
    expect(error.pendingRecord.sequence).toBe(1);
    expect(error.stage).toBe('write_record');
    expect(error.targetPath).toBe(error.recordPath);
    expect(error.message).toContain(kind);
    expect(write).toHaveBeenCalledTimes(2);
    await expect(fsAsync.readFile(error.recordPath, 'utf8'))
      .resolves.toBe(JSON.stringify(error.pendingRecord));
    await expect(store.recordDecision(decisionInput())).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(2);
    await expect(fsAsync.readFile(error.recordPath, 'utf8'))
      .resolves.toBe(JSON.stringify(error.pendingRecord));
  });

  it('distinguishes index and pending-record paths when index durability is not accepted', async () => {
    const durabilityError = Object.assign(new Error('index directory fsync failed'), { code: 'EINVAL' });
    const writeResult = { kind: 'committed_platform_limited' as const, error: durabilityError };
    const realWrite = fs.writeAtomic.bind(fs);
    const write = vi.spyOn(fs, 'writeAtomic')
      .mockImplementationOnce(async (targetPath, content) => {
        await realWrite(targetPath, content);
        return writeResult;
      });
    const store = new ClaimObservationStore(fs, sourceDir);

    const error = await catchPersistenceError(store.recordObservation(observationInput()));

    expect(error.cause).toBe(durabilityError);
    expect(error.writeResult).toBe(writeResult);
    expect(error.stage).toBe('write_index');
    expect(error.targetPath).toMatch(/\/[^/]+\.json$/);
    expect(error.targetPath).not.toBe(error.recordPath);
    expect(error.recordPath).toMatch(/000001\.json$/);
    expect(error.pendingRecord).toMatchObject({
      attemptId: path.basename(error.targetPath, '.json'),
      sequence: 1,
      event: 'process_observed',
      process: PROCESS,
    });
    expect(error.message).toContain('write_index');
    expect(error.message).toContain(error.targetPath);
    expect(error.message).toContain(error.recordPath);
    await expect(fsAsync.readFile(error.targetPath, 'utf8')).resolves.toBe(JSON.stringify({
      version: 1,
      attemptId: error.pendingRecord.attemptId,
      sourceDir,
    }));
    expect(existsSync(error.recordPath)).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('retries an EEXIST directory claim with fresh UUIDs and then initializes once', async () => {
    const realMkdir = fs.mkdirExclusiveSync.bind(fs);
    const collision = () => Object.assign(new Error('attempt already exists'), { code: 'EEXIST' });
    const mkdir = vi.spyOn(fs, 'mkdirExclusiveSync')
      .mockImplementationOnce(() => { throw collision(); })
      .mockImplementationOnce(() => { throw collision(); })
      .mockImplementation(realMkdir);
    const store = new ClaimObservationStore(fs, sourceDir);

    await store.recordObservation(observationInput());
    await store.recordDecision(decisionInput());

    const persisted = await readPersisted();
    const claimedPaths = mkdir.mock.calls.map(([targetPath]) => targetPath);
    expect(claimedPaths).toHaveLength(3);
    expect(new Set(claimedPaths).size).toBe(3);
    expect(claimedPaths[2]).toBe(path.join(`${sourceDir}-observations`, persisted.attemptId));
    expect(persisted.records.map(record => record.sequence)).toEqual([1, 2]);
    expect(persisted.records.every(record => record.attemptId === persisted.attemptId)).toBe(true);
  });

  it('fails with the complete pending record after three EEXIST claims and stays poisoned', async () => {
    const collision = Object.assign(new Error('attempt already exists'), { code: 'EEXIST' });
    const mkdir = vi.spyOn(fs, 'mkdirExclusiveSync').mockImplementation(() => { throw collision; });
    const write = vi.spyOn(fs, 'writeAtomic');
    const store = new ClaimObservationStore(fs, sourceDir);

    const error = await catchPersistenceError(store.recordObservation(observationInput()));

    expect(mkdir).toHaveBeenCalledTimes(3);
    expect(write).not.toHaveBeenCalled();
    expect(error.cause).toBe(collision);
    expect(error.stage).toBe('claim_directory');
    expect(error.targetPath).toBe(mkdir.mock.calls[2][0]);
    expect(error.recordPath).toBe(path.join(error.targetPath, '000001.json'));
    expect(error.pendingRecord).toEqual({
      version: 1,
      attemptId: path.basename(error.targetPath),
      sequence: 1,
      atMs: error.pendingRecord.atMs,
      sourceDir,
      rawName: RAW_NAME,
      originalName: ORIGINAL_NAME,
      event: 'process_observed',
      process: PROCESS,
    });
    expect(error.message).toContain('claim_directory');
    expect(error.message).toContain(error.targetPath);
    expect(error.message).toContain(error.recordPath);
    await expect(store.recordDecision(decisionInput())).rejects.toBe(error);
    expect(mkdir).toHaveBeenCalledTimes(3);
    expect(write).not.toHaveBeenCalled();
  });
});


describe('ClaimObservationStore claim record evidence', () => {
  const CLAIM_RAW_NAME = 'mclaim_1_123e4567-e89b-42d3-a456-426614174000.md';
  const CLAIM_RECORD_PATH = 'custom-inflight-claims/123e4567-e89b-42d3-a456-426614174000/record.json';
  const CLAIM = {
    recordPath: CLAIM_RECORD_PATH,
    raw: '{"version":1,"unknown":{"retained":true}}',
    issue: { kind: 'io' as const, detail: 'descriptor EIO', code: 'EIO' },
  };

  function makeClaimReadError(): ClaimRecordUnavailableError {
    return new ClaimRecordUnavailableError(CLAIM_RAW_NAME, CLAIM.issue, {
      recordPath: CLAIM_RECORD_PATH,
      cause: Object.assign(new Error('original descriptor EIO'), { code: 'EIO' }),
    });
  }

  it('attaches claim evidence to a normal process observation without changing its event', async () => {
    const store = new ClaimObservationStore(fs, sourceDir);

    await store.recordObservation({
      rawName: CLAIM_RAW_NAME,
      originalName: ORIGINAL_NAME,
      process: PROCESS,
      claim: { recordPath: CLAIM_RECORD_PATH, raw: CLAIM.raw },
    });

    const persisted = await readPersisted();
    expect(persisted.records).toHaveLength(1);
    expect(persisted.records[0]).toMatchObject({
      event: 'process_observed',
      process: PROCESS,
      claim: { recordPath: CLAIM_RECORD_PATH, raw: CLAIM.raw },
    });
  });

  it('persists process-free claim issues and decision evidence without inventing process facts', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const originalClaimReadError = makeClaimReadError();
    const store = new ClaimObservationStore(fs, sourceDir);

    await store.recordObservation({
      rawName: CLAIM_RAW_NAME,
      originalName: ORIGINAL_NAME,
      claim: CLAIM,
    }, { originalClaimReadError });
    await store.recordDecision({
      rawName: CLAIM_RAW_NAME,
      originalName: ORIGINAL_NAME,
      claim: CLAIM,
      decision: { kind: 'retain', reason: 'unknown' },
    });

    const persisted = await readPersisted();
    expect(persisted.records).toEqual([
      {
        version: 1,
        attemptId: persisted.attemptId,
        sequence: 1,
        atMs: NOW,
        sourceDir,
        rawName: CLAIM_RAW_NAME,
        originalName: ORIGINAL_NAME,
        event: 'claim_observed',
        claim: CLAIM,
      },
      {
        version: 1,
        attemptId: persisted.attemptId,
        sequence: 2,
        atMs: NOW,
        sourceDir,
        rawName: CLAIM_RAW_NAME,
        originalName: ORIGINAL_NAME,
        event: 'decision',
        claim: CLAIM,
        decision: { kind: 'retain', reason: 'unknown' },
      },
    ]);
    expect(persisted.records[0]).not.toHaveProperty('process');
    expect(persisted.records[0]).not.toHaveProperty('originalClaimReadError');
    expect(persisted.records[0].claim?.raw).toBe(CLAIM.raw);
  });

  it('retains the identical descriptor and record-write errors when both fail', async () => {
    const originalClaimReadError = makeClaimReadError();
    const writeError = new Error('claim issue record write failed');
    const realWrite = fs.writeAtomic.bind(fs);
    const write = vi.spyOn(fs, 'writeAtomic')
      .mockImplementationOnce(async (targetPath, content) => realWrite(targetPath, content))
      .mockRejectedValueOnce(writeError);
    const store = new ClaimObservationStore(fs, sourceDir);

    const error = await catchPersistenceError(store.recordObservation({
      rawName: CLAIM_RAW_NAME,
      originalName: ORIGINAL_NAME,
      claim: CLAIM,
    }, { originalClaimReadError }));

    expect(error.cause).toBe(writeError);
    expect(error.originalClaimReadError).toBe(originalClaimReadError);
    expect(error.originalClaimReadError).not.toBe(error.cause);
    expect(error.stage).toBe('write_record');
    expect(error.pendingRecord).toMatchObject({
      rawName: CLAIM_RAW_NAME,
      event: 'claim_observed',
      claim: CLAIM,
    });
    expect(error.pendingRecord).not.toHaveProperty('process');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it.each([
    'committed_platform_limited',
    'committed_durability_unknown',
  ] as const)('retains both errors and committed bytes after %s', async kind => {
    const originalClaimReadError = makeClaimReadError();
    const durabilityError = Object.assign(new Error(`claim record fsync: ${kind}`), { code: 'EIO' });
    const writeResult = { kind, error: durabilityError };
    const realWrite = fs.writeAtomic.bind(fs);
    const write = vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      const actual = await realWrite(targetPath, content);
      return content.includes('"event":"claim_observed"') ? writeResult : actual;
    });
    const store = new ClaimObservationStore(fs, sourceDir);

    const error = await catchPersistenceError(store.recordObservation({
      rawName: CLAIM_RAW_NAME,
      originalName: ORIGINAL_NAME,
      claim: CLAIM,
    }, { originalClaimReadError }));

    expect(error.cause).toBe(durabilityError);
    expect(error.originalClaimReadError).toBe(originalClaimReadError);
    expect(error.writeResult).toBe(writeResult);
    expect(error.stage).toBe('write_record');
    await expect(fsAsync.readFile(error.recordPath, 'utf8'))
      .resolves.toBe(JSON.stringify(error.pendingRecord));
    await expect(store.recordObservation(observationInput())).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(2);
    await expect(fsAsync.readFile(error.recordPath, 'utf8'))
      .resolves.toBe(JSON.stringify(error.pendingRecord));
  });
});
