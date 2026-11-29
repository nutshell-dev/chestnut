/**
 * Watchdog-owned disposition records (phase 2280 B07).
 *
 * Watchdog keeps its own request/target/step/final journal under
 * `watchdog/operations`; it never reuses the PM's private journal. Publication
 * is a complete staging write, a no-replace link and a parent-directory sync.
 * L1 checkpoints and evidence stay opaque raw values.
 */
import * as path from 'node:path';
import { isFileNotFound, type FileSystem } from '../foundation/fs/index.js';
import { newUuid, sha256Hex } from '../foundation/node-utils/index.js';
import { WATCHDOG_PATHS } from './layout.js';

const RECORD_VERSION = 1;
const OPERATIONS_DIR = 'operations';
const STAGING_DIR = 'staging';
const REQUESTS_DIR = 'requests';
const TARGETS_DIR = 'targets';
const STEPS_DIR = 'steps';
const FINALS_DIR = 'finals';
const REQUEST_FILE = 'request.json';
const TARGET_FILE = 'target.json';
const DIGEST_PREFIX = 'sha256:';
const STEP_FILE_PATTERN = /^[1-9][0-9]*\.json$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

export interface WatchdogDispositionRequestRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'request';
  readonly requestId: string;
  readonly workspaceRoot: string;
  readonly watchdogGenerationId: string;
  readonly actorRef: string;
  readonly cause: string;
  readonly targetIds: readonly string[];
  readonly createdAt: string;
}

export interface WatchdogDispositionTargetRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'target';
  readonly requestId: string;
  readonly targetId: string;
  readonly attemptId: string;
  readonly workspaceRoot: string;
  readonly watchdogGenerationId: string;
  readonly processRef: string;
  readonly ownership: { readonly kind: 'owned'; readonly evidenceId: string };
  readonly createdAt: string;
}

export type WatchdogStepReturnKind = 'progress' | 'complete' | 'blocked' | 'failed';

export interface WatchdogDispositionStepRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'step';
  readonly requestId: string;
  readonly targetId: string;
  readonly attemptId: string;
  readonly seq: number;
  readonly workspaceRoot: string;
  readonly watchdogGenerationId: string;
  readonly returnKind: WatchdogStepReturnKind;
  readonly checkpoint: unknown;
  readonly evidence: unknown;
  readonly previousDigest: string | null;
  readonly createdAt: string;
}

export interface WatchdogDispositionFinalRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'final';
  readonly requestId: string;
  readonly workspaceRoot: string;
  readonly watchdogGenerationId: string;
  readonly outcome: 'complete' | 'blocked';
  readonly summary: string;
  readonly targets: readonly {
    readonly targetId: string;
    readonly outcome: 'gone' | 'still_alive' | 'unknown' | 'retained';
    readonly evidenceId: string;
  }[];
  readonly createdAt: string;
}

export type WatchdogDispositionRecord =
  | WatchdogDispositionRequestRecord
  | WatchdogDispositionTargetRecord
  | WatchdogDispositionStepRecord
  | WatchdogDispositionFinalRecord;

export type WatchdogPublishResult =
  | { readonly kind: 'durable'; readonly recordId: string }
  | { readonly kind: 'existing_same'; readonly recordId: string }
  | {
      readonly kind: 'blocked';
      readonly stage: 'prepare' | 'publish' | 'sync';
      readonly visible: boolean;
      readonly cause: unknown;
    };

export class WatchdogRecordValidationError extends Error {
  constructor(readonly detail: string) {
    super(`Invalid watchdog disposition record: ${detail}`);
    this.name = 'WatchdogRecordValidationError';
  }
}

export class WatchdogRecordConflictError extends Error {
  constructor(readonly recordPath: string) {
    super(`Watchdog disposition record already exists with different bytes: ${recordPath}`);
    this.name = 'WatchdogRecordConflictError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function safeSegment(value: unknown): value is string {
  return typeof value === 'string' && SEGMENT_PATTERN.test(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.includes(key));
}

function validateRecord(record: unknown): string | undefined {
  if (!isRecord(record)) return 'record must be an object';
  if (record.version !== RECORD_VERSION) return 'record version is not supported';
  switch (record.kind) {
    case 'request': {
      if (!hasOnlyKeys(record, ['version', 'kind', 'requestId', 'workspaceRoot',
        'watchdogGenerationId', 'actorRef', 'cause', 'targetIds', 'createdAt'])) {
        return 'request has unknown keys';
      }
      if (!safeSegment(record.requestId)) return 'requestId is invalid';
      if (!nonEmpty(record.workspaceRoot) || !nonEmpty(record.watchdogGenerationId)) {
        return 'workspace/watchdog generation are required';
      }
      if (!nonEmpty(record.actorRef) || !nonEmpty(record.cause) || !nonEmpty(record.createdAt)) {
        return 'request actor/cause/createdAt are required';
      }
      if (!Array.isArray(record.targetIds) || !record.targetIds.every(safeSegment)) {
        return 'request targetIds are invalid';
      }
      return undefined;
    }
    case 'target': {
      if (!hasOnlyKeys(record, ['version', 'kind', 'requestId', 'targetId', 'attemptId',
        'workspaceRoot', 'watchdogGenerationId', 'processRef', 'ownership', 'createdAt'])) {
        return 'target has unknown keys';
      }
      if (!safeSegment(record.requestId) || !safeSegment(record.targetId)
        || !safeSegment(record.attemptId)) {
        return 'target identities are invalid';
      }
      if (!nonEmpty(record.workspaceRoot) || !nonEmpty(record.watchdogGenerationId)
        || !nonEmpty(record.processRef) || !nonEmpty(record.createdAt)) {
        return 'target facts are incomplete';
      }
      if (!isRecord(record.ownership) || record.ownership.kind !== 'owned'
        || !nonEmpty(record.ownership.evidenceId)) {
        return 'target ownership is invalid';
      }
      return undefined;
    }
    case 'step': {
      if (!hasOnlyKeys(record, ['version', 'kind', 'requestId', 'targetId', 'attemptId', 'seq',
        'workspaceRoot', 'watchdogGenerationId', 'returnKind', 'checkpoint', 'evidence',
        'previousDigest', 'createdAt'])) {
        return 'step has unknown keys';
      }
      if (!safeSegment(record.requestId) || !safeSegment(record.targetId)
        || !safeSegment(record.attemptId)) {
        return 'step identities are invalid';
      }
      if (typeof record.seq !== 'number' || !Number.isSafeInteger(record.seq) || record.seq < 1) {
        return 'step seq is invalid';
      }
      if (record.returnKind !== 'progress' && record.returnKind !== 'complete'
        && record.returnKind !== 'blocked' && record.returnKind !== 'failed') {
        return 'step returnKind is invalid';
      }
      if (record.previousDigest !== null
        && !(typeof record.previousDigest === 'string'
          && record.previousDigest.startsWith(DIGEST_PREFIX))) {
        return 'step previousDigest is invalid';
      }
      if (!nonEmpty(record.workspaceRoot) || !nonEmpty(record.watchdogGenerationId)
        || !nonEmpty(record.createdAt)) {
        return 'step facts are incomplete';
      }
      return undefined;
    }
    case 'final': {
      if (!hasOnlyKeys(record, ['version', 'kind', 'requestId', 'workspaceRoot',
        'watchdogGenerationId', 'outcome', 'summary', 'targets', 'createdAt'])) {
        return 'final has unknown keys';
      }
      if (!safeSegment(record.requestId)) return 'final requestId is invalid';
      if (record.outcome !== 'complete' && record.outcome !== 'blocked') return 'final outcome is invalid';
      if (!nonEmpty(record.summary) || !nonEmpty(record.createdAt)
        || !nonEmpty(record.workspaceRoot) || !nonEmpty(record.watchdogGenerationId)) {
        return 'final facts are incomplete';
      }
      if (!Array.isArray(record.targets)) return 'final targets are invalid';
      for (const target of record.targets) {
        if (!isRecord(target) || !safeSegment(target.targetId)
          || (target.outcome !== 'gone' && target.outcome !== 'still_alive'
            && target.outcome !== 'unknown' && target.outcome !== 'retained')
          || !nonEmpty(target.evidenceId)) {
          return 'final target is invalid';
        }
      }
      return undefined;
    }
    default:
      return 'record kind is not supported';
  }
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortValue(value[key]);
    return sorted;
  }
  return value;
}

export function digestWatchdogRecord(content: string): string {
  return `${DIGEST_PREFIX}${sha256Hex(content)}`;
}

export function getWatchdogOperationsDir(): string {
  return path.join(WATCHDOG_PATHS.root, OPERATIONS_DIR);
}

export function getWatchdogRequestPath(requestId: string): string {
  if (!safeSegment(requestId)) throw new Error(`Unsafe watchdog requestId: ${requestId}`);
  return path.join(getWatchdogOperationsDir(), REQUESTS_DIR, requestId, REQUEST_FILE);
}

export function getWatchdogTargetPath(requestId: string, targetId: string, attemptId: string): string {
  if (!safeSegment(requestId) || !safeSegment(targetId) || !safeSegment(attemptId)) {
    throw new Error('Unsafe watchdog target identity');
  }
  return path.join(
    getWatchdogOperationsDir(), REQUESTS_DIR, requestId, TARGETS_DIR, targetId, attemptId, TARGET_FILE,
  );
}

export function getWatchdogStepPath(
  requestId: string, targetId: string, attemptId: string, seq: number,
): string {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`Invalid watchdog step seq: ${seq}`);
  if (!safeSegment(requestId) || !safeSegment(targetId) || !safeSegment(attemptId)) {
    throw new Error('Unsafe watchdog step identity');
  }
  return path.join(
    getWatchdogOperationsDir(), REQUESTS_DIR, requestId, TARGETS_DIR, targetId, attemptId,
    STEPS_DIR, `${seq}.json`,
  );
}

export function getWatchdogFinalPath(requestId: string): string {
  if (!safeSegment(requestId)) throw new Error(`Unsafe watchdog requestId: ${requestId}`);
  return path.join(getWatchdogOperationsDir(), FINALS_DIR, `${requestId}.json`);
}

function removeStaging(fs: FileSystem, stagingPath: string): void {
  try {
    fs.deleteSync(stagingPath);
  } catch {
    // silent: staging carries no authority; readers never treat its presence as committed.
  }
}

export function publishWatchdogRecord(
  fs: FileSystem,
  recordPath: string,
  record: WatchdogDispositionRecord,
): WatchdogPublishResult {
  const invalid = validateRecord(record);
  if (invalid !== undefined) {
    return { kind: 'blocked', stage: 'prepare', visible: false, cause: new WatchdogRecordValidationError(invalid) };
  }
  let content: string;
  try {
    content = JSON.stringify(sortValue(record), null, 2);
  } catch (error) {
    // silent: serialization failure is returned as a typed blocked publish outcome.
    return { kind: 'blocked', stage: 'prepare', visible: false, cause: error };
  }
  const stagingDir = path.join(getWatchdogOperationsDir(), STAGING_DIR);
  const stagingPath = path.join(stagingDir, `${newUuid()}.json`);
  try {
    fs.ensureDirSync(stagingDir);
    fs.writeExclusiveSync(stagingPath, content);
  } catch (error) {
    // silent: staging failure is returned with its publish stage and cause.
    return { kind: 'blocked', stage: 'prepare', visible: false, cause: error };
  }

  try {
    fs.linkExclusiveSync(stagingPath, recordPath);
  } catch (linkError) {
    let existing: string | undefined;
    try {
      existing = fs.readSync(recordPath);
    } catch {
      // silent: the original link error is delivered; an unreadable target proves nothing.
    }
    if (existing === content) {
      removeStaging(fs, stagingPath);
      return { kind: 'existing_same', recordId: recordPath };
    }
    if (existing !== undefined) {
      removeStaging(fs, stagingPath);
      return {
        kind: 'blocked', stage: 'publish', visible: true,
        cause: new WatchdogRecordConflictError(recordPath),
      };
    }
    removeStaging(fs, stagingPath);
    return { kind: 'blocked', stage: 'publish', visible: false, cause: linkError };
  }

  try {
    fs.syncSync(path.dirname(recordPath));
  } catch (syncError) {
    // silent: committed-but-not-durable is surfaced as a visible sync failure.
    removeStaging(fs, stagingPath);
    return { kind: 'blocked', stage: 'sync', visible: true, cause: syncError };
  }
  removeStaging(fs, stagingPath);
  return { kind: 'durable', recordId: recordPath };
}

export type WatchdogRecordRead =
  | { readonly kind: 'ok'; readonly record: WatchdogDispositionRecord; readonly content: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed'; readonly cause: unknown };

export type WatchdogDurabilityResult =
  | { readonly kind: 'durable'; readonly recordId: string }
  | {
      readonly kind: 'blocked';
      readonly stage: 'publish' | 'sync';
      readonly visible: boolean;
      readonly cause: unknown;
    };

/**
 * Phase 2280 E02: an already-published record is usable for recovery only after
 * its bytes parse and its parent directory confirms durability. Confirmation
 * never rewrites the record, so original bytes and timestamps stay authoritative.
 */
export function confirmWatchdogRecordDurable(
  fs: FileSystem,
  recordPath: string,
): WatchdogDurabilityResult {
  const existing = readWatchdogRecord(fs, recordPath);
  if (existing.kind !== 'ok') {
    return {
      kind: 'blocked',
      stage: 'publish',
      visible: existing.kind === 'malformed',
      cause: existing.kind === 'malformed'
        ? existing.cause
        : new Error(`watchdog record disappeared before durability confirmation: ${recordPath}`),
    };
  }
  try {
    fs.syncSync(path.dirname(recordPath));
  } catch (error) {
    // silent: a visible record whose parent sync fails stays durability-unknown.
    return { kind: 'blocked', stage: 'sync', visible: true, cause: error };
  }
  return { kind: 'durable', recordId: recordPath };
}

export function readWatchdogRecord(fs: FileSystem, recordPath: string): WatchdogRecordRead {
  let content: string;
  try {
    content = fs.readSync(recordPath);
  } catch (error) {
    // silent: read failure becomes a typed none/malformed outcome.
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'malformed', cause: error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    // silent: the parse error is delivered as typed malformed evidence.
    return { kind: 'malformed', cause: error };
  }
  const invalid = validateRecord(parsed);
  if (invalid !== undefined) return { kind: 'malformed', cause: invalid };
  return { kind: 'ok', record: parsed as WatchdogDispositionRecord, content };
}

export interface WatchdogStepRecovery {
  readonly record: WatchdogDispositionStepRecord;
  readonly digest: string;
}

export type WatchdogStepRecoveryRead =
  | { readonly kind: 'ok'; readonly steps: readonly WatchdogStepRecovery[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed'; readonly record: string; readonly cause: unknown };

export function readWatchdogSteps(
  fs: FileSystem,
  requestId: string,
  targetId: string,
  attemptId: string,
): WatchdogStepRecoveryRead {
  const stepsDir = path.dirname(getWatchdogStepPath(requestId, targetId, attemptId, 1));
  let entries;
  try {
    entries = fs.listSync(stepsDir, { includeDirs: false });
  } catch (error) {
    // silent: an absent steps directory means no step has been published yet.
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'malformed', record: stepsDir, cause: error };
  }
  const unexpected = entries.find(entry => !entry.isFile || !STEP_FILE_PATTERN.test(entry.name));
  if (unexpected !== undefined) {
    return {
      kind: 'malformed',
      record: path.join(stepsDir, unexpected.name),
      cause: 'unexpected step directory entry',
    };
  }
  const steps: WatchdogStepRecovery[] = [];
  const ordered = [...entries]
    .sort((left, right) => Number(left.name.split('.')[0]) - Number(right.name.split('.')[0]));
  for (const [index, entry] of ordered.entries()) {
    const stepPath = path.join(stepsDir, entry.name);
    const read = readWatchdogRecord(fs, stepPath);
    if (read.kind === 'none') {
      return { kind: 'malformed', record: stepPath, cause: 'step missing' };
    }
    if (read.kind === 'malformed') {
      return { kind: 'malformed', record: stepPath, cause: read.cause };
    }
    if (read.record.kind !== 'step') {
      return { kind: 'malformed', record: stepPath, cause: 'record kind is not step' };
    }
    const record = read.record;
    const expectedSeq = index + 1;
    if (record.seq !== expectedSeq) {
      return {
        kind: 'malformed',
        record: stepPath,
        cause: `step sequence gap: expected ${expectedSeq}`,
      };
    }
    if (record.requestId !== requestId || record.targetId !== targetId
      || record.attemptId !== attemptId) {
      return { kind: 'malformed', record: stepPath, cause: 'step identity does not match this target' };
    }
    const expectedPrevious = index === 0 ? null : steps[index - 1].digest;
    if (record.previousDigest !== expectedPrevious) {
      return { kind: 'malformed', record: stepPath, cause: 'step previous digest chain is broken' };
    }
    steps.push({ record, digest: digestWatchdogRecord(read.content) });
  }
  return steps.length === 0 ? { kind: 'none' } : { kind: 'ok', steps };
}
