/**
 * Private VersionStore operation identity and persisted record shapes.
 *
 * This module is deliberately shared by the legacy importer, the Git journal and
 * the production store. None of these types are part of the public barrel.
 */
import * as path from 'path';
import { sha256Hex } from '../node-utils/index.js';
import { VersionStoreError } from './version-types.js';

export type { RefGuard } from './git-ref-transaction.js';

export const OPERATION_RECORD_MAX_ATTEMPTS = 3;
export const SHA1_RE = /^[0-9a-f]{40}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;

export interface WorkspaceRecord {
  schema: 1;
  kind: 'workspace';
  workspaceId: string;
  operationId: string;
  base: string;
  branch: string;
  path: string;
  gitDir: string;
}

export type SaveRecordStatus = 'claimed' | 'captured' | 'candidate' | 'completed' | 'prepared';

export interface SaveRecord {
  schema: 1;
  kind: 'save';
  operationId: string;
  workspaceId: string;
  messageSha256: string;
  /** prepared is the pre-G persisted shape; new writes use the explicit stage names. */
  status: SaveRecordStatus;
  tree?: string;
  baseTip?: string;
  candidate?: string;
  version?: string;
  noChange?: boolean;
}

/** Derive the stage of a legacy prepared record without changing its persisted bytes. */
export function saveRecordStage(record: SaveRecord): Exclude<SaveRecordStatus, 'prepared'> {
  if (record.status !== 'prepared') return record.status;
  if (record.candidate !== undefined) return 'candidate';
  if (record.tree !== undefined) return 'captured';
  return 'claimed';
}

export type PublishRecordResult =
  | { kind: 'published'; version: string }
  | { kind: 'conflict'; current: string; retainedCandidate: string };

export interface PublishRecord {
  schema: 1;
  kind: 'publish';
  operationId: string;
  candidate: string;
  prefix: string;
  expectedPathRevision: string | null;
  metadataSha256: string;
  metadata?: string;
  status: 'prepared' | 'completed';
  attempts: Array<{ commit: string; base: string }>;
  result?: PublishRecordResult;
}

/** Format-2 envelope payload; schema 1 matches the existing publication payload version. */
export interface RootPublishRecord {
  schema: 1;
  kind: 'root_publish';
  operationId: string;
  candidate: string;
  expected: string;
  metadataSha256: string;
  metadata?: string;
  status: 'prepared' | 'completed';
  attempts: Array<{ commit: string; base: string }>;
  result?: PublishRecordResult;
}

export type OperationInput =
  | { kind: 'begin'; operationId: string; base: string }
  | {
      kind: 'save'; operationId: string; workspaceId: string;
      message: string | null; messageSha256: string;
    }
  | {
      kind: 'publish'; operationId: string; candidate: string; prefix: string;
      expectedPathRevision: string | null; metadata: string | null; metadataSha256: string;
    }
  | {
      kind: 'root_publish'; operationId: string; candidate: string; expected: string;
      metadata: string | null; metadataSha256: string;
    };

export type OperationRecord =
  | {
      schema: 2; kind: 'begin'; operationId: string;
      input: Extract<OperationInput, { kind: 'begin' }>;
      state: 'planned'; workspaceId: string; path: string;
    }
  | {
      schema: 2; kind: 'begin'; operationId: string;
      input: Extract<OperationInput, { kind: 'begin' }>;
      state: 'ready'; data: WorkspaceRecord;
    }
  | {
      schema: 2; kind: 'save'; operationId: string;
      input: Extract<OperationInput, { kind: 'save' }>; data: SaveRecord;
    }
  | {
      schema: 2; kind: 'publish'; operationId: string;
      input: Extract<OperationInput, { kind: 'publish' }>; data: PublishRecord;
    }
  | {
      schema: 2; kind: 'root_publish'; operationId: string;
      input: Extract<OperationInput, { kind: 'root_publish' }>; data: RootPublishRecord;
    };

export interface OperationHead<T = OperationRecord> {
  revision: string;
  record: T;
}

export type ReplaceResult<T = OperationRecord> =
  | { kind: 'written'; head: OperationHead<T> }
  | { kind: 'advanced'; head: OperationHead<T> };

export type GuardedReplaceResult<T = OperationRecord> = ReplaceResult<T> | {
  kind: 'retry'; head: OperationHead<T>;
  reason: 'guard_changed' | 'ref_locked';
};

function failure(message: string, operationId?: string, evidence: readonly string[] = []): VersionStoreError {
  return new VersionStoreError('record_corrupt', message, {
    context: {
      stage: 'operation_record',
      operationId,
      evidence,
      commit: { kind: 'unknown' },
    },
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validOperationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

function validInputIdentity(value: unknown): value is { kind: string; operationId: string } {
  return isObject(value) && validOperationId(value.operationId) &&
    (value.kind === 'begin' || value.kind === 'save' || value.kind === 'publish' || value.kind === 'root_publish');
}

export function validateOperationIdentity(operationId: string): void {
  if (!validOperationId(operationId)) {
    throw new VersionStoreError('invalid_argument', 'operationId must be non-empty and contain no NUL', {
      context: { stage: 'validate', operationId, evidence: [], commit: { kind: 'not_applied' } },
    });
  }
}

function validateInput(input: unknown, kind: OperationRecord['kind'], operationId: string): void {
  if (!validInputIdentity(input) || input.kind !== kind || input.operationId !== operationId) {
    throw failure('operation input identity is inconsistent', operationId);
  }
  if (kind === 'begin') {
    if (!SHA1_RE.test((input as { base?: unknown }).base as string)) {
      throw failure('begin input base is invalid', operationId);
    }
    return;
  }
  if (kind === 'save') {
    const value = input as Extract<OperationInput, { kind: 'save' }>;
    if (typeof value.workspaceId !== 'string' || value.workspaceId.length === 0 ||
      !SHA256_RE.test(value.messageSha256) ||
      (value.message !== null && (typeof value.message !== 'string' || sha256Hex(value.message) !== value.messageSha256))) {
      throw failure('save input is invalid', operationId);
    }
    return;
  }
  if (kind === 'publish') {
    const value = input as Extract<OperationInput, { kind: 'publish' }>;
    if (!SHA1_RE.test(value.candidate) || typeof value.prefix !== 'string' || value.prefix.length === 0 ||
      (value.expectedPathRevision !== null && !SHA1_RE.test(value.expectedPathRevision)) ||
      !SHA256_RE.test(value.metadataSha256) ||
      (value.metadata !== null && (typeof value.metadata !== 'string' || sha256Hex(value.metadata) !== value.metadataSha256))) {
      throw failure('publish input is invalid', operationId);
    }
    return;
  }
  const value = input as Extract<OperationInput, { kind: 'root_publish' }>;
  if (!SHA1_RE.test(value.candidate) || !SHA1_RE.test(value.expected) ||
    !SHA256_RE.test(value.metadataSha256) ||
    (value.metadata !== null && (typeof value.metadata !== 'string' || sha256Hex(value.metadata) !== value.metadataSha256))) {
    throw failure('root publish input is invalid', operationId);
  }
}

function validateWorkspace(data: unknown, operationId: string, input: Extract<OperationInput, { kind: 'begin' }>): void {
  if (!isObject(data) || data.schema !== 1 || data.kind !== 'workspace' ||
    data.operationId !== operationId || data.base !== input.base ||
    typeof data.workspaceId !== 'string' || data.workspaceId.length === 0 ||
    data.branch !== `refs/version/workspaces/${data.workspaceId}` ||
    typeof data.path !== 'string' || !path.isAbsolute(data.path) ||
    typeof data.gitDir !== 'string' || data.gitDir.length === 0) {
    throw failure('workspace operation data is invalid', operationId);
  }
}

function validateSave(data: unknown, operationId: string, input: Extract<OperationInput, { kind: 'save' }>): void {
  if (!isObject(data) || data.schema !== 1 || data.kind !== 'save' || data.operationId !== operationId ||
    data.workspaceId !== input.workspaceId || data.messageSha256 !== input.messageSha256 ||
    (data.status !== 'claimed' && data.status !== 'captured' && data.status !== 'candidate' &&
      data.status !== 'completed' && data.status !== 'prepared')) {
    throw failure('save operation data is invalid', operationId);
  }
  for (const key of ['tree', 'baseTip', 'candidate', 'version'] as const) {
    const value = data[key];
    if (value !== undefined && (typeof value !== 'string' || !SHA1_RE.test(value))) {
      throw failure(`save operation ${key} is invalid`, operationId);
    }
  }
  if (data.noChange !== undefined && typeof data.noChange !== 'boolean') {
    throw failure('save operation noChange is invalid', operationId);
  }
  if (data.status === 'completed') {
    // Legacy completed records may omit noChange; every G write records it.
    if (!SHA1_RE.test(data.version as string)) {
      throw failure('completed save has no version', operationId);
    }
    // Format-1 completed records may contain only version/noChange. Whenever the
    // captured facts are present, they must agree with the terminal fact.
    if (data.noChange === true && data.baseTip !== undefined && data.version !== data.baseTip) {
      throw failure('completed noChange save does not name its captured baseTip', operationId);
    }
    if (data.noChange === false && data.candidate !== undefined && data.version !== data.candidate) {
      throw failure('completed save does not name its candidate', operationId);
    }
    return;
  }
  if (data.version !== undefined || data.noChange !== undefined) {
    throw failure('unfinished save has a terminal result', operationId);
  }
  const legacyCandidateWithoutTree = data.status === 'prepared' && data.candidate !== undefined &&
    data.tree === undefined && data.baseTip !== undefined;
  if ((data.tree === undefined) !== (data.baseTip === undefined) && !legacyCandidateWithoutTree) {
    throw failure('captured save tree/baseTip must be recorded as a pair', operationId);
  }
  if (data.status === 'claimed' && (data.tree !== undefined || data.candidate !== undefined)) {
    throw failure('claimed save has captured facts', operationId);
  }
  if (data.status === 'captured' && (data.tree === undefined || data.candidate !== undefined)) {
    throw failure('captured save shape is invalid', operationId);
  }
  if (data.status === 'candidate' &&
    (data.tree === undefined || data.baseTip === undefined || data.candidate === undefined)) {
    throw failure('candidate save shape is invalid', operationId);
  }
  // Legacy prepared candidate records did not always retain tree. All other
  // prepared shapes follow the same pair invariants as their derived G stage.
  if (data.status === 'prepared' && data.candidate !== undefined && data.baseTip === undefined) {
    throw failure('prepared save candidate has no baseTip', operationId);
  }
}

function validatePublish(data: unknown, operationId: string, input: Extract<OperationInput, { kind: 'publish' }>): void {
  if (!isObject(data) || data.schema !== 1 || data.kind !== 'publish' || data.operationId !== operationId ||
    data.candidate !== input.candidate || data.prefix !== input.prefix ||
    data.expectedPathRevision !== input.expectedPathRevision || data.metadataSha256 !== input.metadataSha256 ||
    (data.status !== 'prepared' && data.status !== 'completed') || !Array.isArray(data.attempts) ||
    (data.metadata !== undefined && data.metadata !== input.metadata)) {
    throw failure('publish operation data is invalid', operationId);
  }
  for (const attempt of data.attempts) {
    if (!isObject(attempt) || !SHA1_RE.test(attempt.commit as string) || !SHA1_RE.test(attempt.base as string)) {
      throw failure('publish operation attempt is invalid', operationId);
    }
  }
  if (data.status === 'prepared') {
    if (data.result !== undefined) throw failure('prepared publish has a result', operationId);
    return;
  }
  const result = data.result;
  if (!isObject(result)) throw failure('completed publish has no result', operationId);
  if (result.kind === 'published') {
    if (!SHA1_RE.test(result.version as string)) throw failure('published result is invalid', operationId);
  } else if (result.kind === 'conflict') {
    if (!SHA1_RE.test(result.current as string) || !SHA1_RE.test(result.retainedCandidate as string)) {
      throw failure('publish conflict result is invalid', operationId);
    }
  } else {
    throw failure('publish result kind is invalid', operationId);
  }
}

function validateRootPublish(
  data: unknown, operationId: string, input: Extract<OperationInput, { kind: 'root_publish' }>,
): void {
  if (!isObject(data) || data.schema !== 1 || data.kind !== 'root_publish' || data.operationId !== operationId ||
    data.candidate !== input.candidate || data.expected !== input.expected ||
    data.metadataSha256 !== input.metadataSha256 ||
    (data.status !== 'prepared' && data.status !== 'completed') || !Array.isArray(data.attempts) ||
    (data.metadata !== undefined && data.metadata !== input.metadata)) {
    throw failure('root publish operation data is invalid', operationId);
  }
  if (data.attempts.length > 1) throw failure('root publish has multiple attempts', operationId);
  for (const attempt of data.attempts) {
    if (!isObject(attempt) || !SHA1_RE.test(attempt.commit as string) || !SHA1_RE.test(attempt.base as string) ||
      attempt.commit !== data.candidate || attempt.base !== data.expected) {
      throw failure('root publish operation attempt is invalid', operationId);
    }
  }
  if (data.status === 'prepared') {
    if (data.result !== undefined) throw failure('prepared root publish has a result', operationId);
    return;
  }
  const result = data.result;
  if (!isObject(result)) throw failure('completed root publish has no result', operationId);
  if (result.kind === 'published') {
    if (!SHA1_RE.test(result.version as string)) throw failure('published root result is invalid', operationId);
  } else if (result.kind === 'conflict') {
    if (!SHA1_RE.test(result.current as string) || !SHA1_RE.test(result.retainedCandidate as string)) {
      throw failure('root publish conflict result is invalid', operationId);
    }
  } else {
    throw failure('root publish result kind is invalid', operationId);
  }
}

/** Full structural and identity validation; never use an unchecked cast at a journal boundary. */
export function assertOperationRecord(raw: unknown, expectedOperationId?: string): OperationRecord {
  if (!isObject(raw) || raw.schema !== 2 || !validOperationId(raw.operationId) ||
    (expectedOperationId !== undefined && raw.operationId !== expectedOperationId) ||
    (raw.kind !== 'begin' && raw.kind !== 'save' && raw.kind !== 'publish' && raw.kind !== 'root_publish')) {
    throw failure('operation record envelope is invalid', expectedOperationId);
  }
  const operationId = raw.operationId;
  validateInput(raw.input, raw.kind, operationId);
  if (raw.kind === 'begin') {
    const input = raw.input as Extract<OperationInput, { kind: 'begin' }>;
    if (raw.state === 'planned') {
      if (raw.workspaceId !== `ws-${sha256Hex(`begin:${operationId}`).slice(0, 24)}` ||
        typeof raw.path !== 'string' || !path.isAbsolute(raw.path) || raw.data !== undefined) {
        throw failure('planned begin operation is invalid', operationId);
      }
    } else if (raw.state === 'ready') {
      validateWorkspace(raw.data, operationId, input);
      const data = raw.data as WorkspaceRecord;
      if (data.workspaceId !== `ws-${sha256Hex(`begin:${operationId}`).slice(0, 24)}`) {
        throw failure('ready begin workspace identity is invalid', operationId);
      }
    } else {
      throw failure('begin operation state is invalid', operationId);
    }
  } else if (raw.kind === 'save') {
    if (raw.state !== undefined) throw failure('save operation has an unexpected state', operationId);
    validateSave(raw.data, operationId, raw.input as Extract<OperationInput, { kind: 'save' }>);
  } else if (raw.kind === 'publish') {
    if (raw.state !== undefined) throw failure('publish operation has an unexpected state', operationId);
    validatePublish(raw.data, operationId, raw.input as Extract<OperationInput, { kind: 'publish' }>);
  } else {
    if (raw.state !== undefined) throw failure('root publish operation has an unexpected state', operationId);
    validateRootPublish(raw.data, operationId, raw.input as Extract<OperationInput, { kind: 'root_publish' }>);
  }
  return raw as OperationRecord;
}

/** Explicit field comparison; a ref hash is only an address, never proof of input equality. */
export function operationInputsMatch(persisted: OperationInput, incoming: OperationInput): boolean {
  if (persisted.kind !== incoming.kind || persisted.operationId !== incoming.operationId) return false;
  if (persisted.kind === 'begin' && incoming.kind === 'begin') return persisted.base === incoming.base;
  if (persisted.kind === 'save' && incoming.kind === 'save') {
    return persisted.workspaceId === incoming.workspaceId && persisted.messageSha256 === incoming.messageSha256 &&
      (persisted.message === null || persisted.message === incoming.message);
  }
  if (persisted.kind === 'publish' && incoming.kind === 'publish') {
    return persisted.candidate === incoming.candidate && persisted.prefix === incoming.prefix &&
      persisted.expectedPathRevision === incoming.expectedPathRevision &&
      persisted.metadataSha256 === incoming.metadataSha256 &&
      (persisted.metadata === null || persisted.metadata === incoming.metadata);
  }
  if (persisted.kind === 'root_publish' && incoming.kind === 'root_publish') {
    return persisted.candidate === incoming.candidate && persisted.expected === incoming.expected &&
      persisted.metadataSha256 === incoming.metadataSha256 &&
      (persisted.metadata === null || persisted.metadata === incoming.metadata);
  }
  return false;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) result[key] = canonical(value[key]);
  }
  return result;
}

export function canonicalOperationRecord(record: OperationRecord): string {
  return JSON.stringify(canonical(record));
}

/** Commit parents that this record newly needs to keep reachable. */
export function retainedContentVersions(record: OperationRecord): string[] {
  const versions: string[] = [];
  if (record.kind === 'begin') {
    versions.push(record.input.base);
  } else if (record.kind === 'save') {
    for (const value of [record.data.baseTip, record.data.candidate, record.data.version]) {
      if (value !== undefined) versions.push(value);
    }
  } else if (record.kind === 'publish') {
    versions.push(record.input.candidate);
    if (record.input.expectedPathRevision !== null) versions.push(record.input.expectedPathRevision);
    for (const attempt of record.data.attempts) versions.push(attempt.base, attempt.commit);
    const result = record.data.result;
    if (result?.kind === 'published') versions.push(result.version);
    if (result?.kind === 'conflict') versions.push(result.current, result.retainedCandidate);
  } else {
    versions.push(record.input.candidate, record.input.expected);
    for (const attempt of record.data.attempts) versions.push(attempt.base, attempt.commit);
    const result = record.data.result;
    if (result?.kind === 'published') versions.push(result.version);
    if (result?.kind === 'conflict') versions.push(result.current, result.retainedCandidate);
  }
  return versions.filter((value, index) => versions.indexOf(value) === index);
}
