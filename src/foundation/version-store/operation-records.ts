/** Private persisted operation shapes and their non-trusting deserializers. */
import { hostPath } from '../fs/index.js';
import type { TreeId, VersionId } from '../version-engine/index.js';
import { encodeUtf8Bytes, decodeUtf8BytesStrict } from '../node-utils/index.js';
import {
  VersionStoreError,
  type OperationId,
  type PublishResult,
} from './version-types.js';

export const OPERATION_RECORD_MAX_ATTEMPTS = 3;

interface WorkspaceOperationBase {
  readonly kind: 'workspace';
  readonly operationId: OperationId;
  readonly workspaceId: string;
  readonly base: VersionId;
  readonly path: string;
}

export type WorkspaceOperationRecord =
  | (WorkspaceOperationBase & { readonly status: 'prepared' })
  | (WorkspaceOperationBase & { readonly status: 'completed' });

interface SaveOperationBase {
  readonly kind: 'save';
  readonly operationId: OperationId;
  readonly workspaceId: string;
  readonly message: string;
}

export type SaveOperationRecord =
  | (SaveOperationBase & { readonly status: 'prepared' })
  | (SaveOperationBase & {
      readonly status: 'completed';
      readonly version: VersionId;
      readonly tree: TreeId;
    });

interface PublishOperationBase {
  readonly kind: 'publish';
  readonly operationId: OperationId;
  readonly candidate: VersionId;
  readonly expected: VersionId;
  readonly metadata: string;
}

export type PublishOperationRecord =
  | (PublishOperationBase & { readonly status: 'prepared' })
  | (PublishOperationBase & { readonly status: 'completed'; readonly result: PublishResult });

// @verifies VersionStore-STATE-TYPE-SAFETY
export type OperationRecord =
  | WorkspaceOperationRecord
  | SaveOperationRecord
  | PublishOperationRecord;

export interface CandidateRecord {
  readonly kind: 'candidate';
  readonly candidateId: VersionId;
  readonly base: VersionId;
  readonly tree: TreeId;
  readonly operationId: OperationId;
  readonly workspaceId: string;
}

export interface WorkspaceLocatorRecord {
  readonly kind: 'workspace_locator';
  readonly workspaceId: string;
  readonly operationId: OperationId;
}

export interface OperationHead<T = OperationRecord> {
  readonly revision: string;
  readonly record: T;
}

function corrupt(message: string, operationId?: string): VersionStoreError {
  return new VersionStoreError('record_corrupt', message, {
    context: {
      stage: 'operation_record', operationId, evidence: [], commit: { kind: 'unknown' },
    },
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  return required.every(key => Object.hasOwn(value, key)) &&
    keys.every(key => required.includes(key) || optional.includes(key));
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

function validOperationId(value: unknown): value is OperationId {
  return validId(value);
}

function validVersion(value: unknown): value is VersionId {
  return validId(value);
}

function validTree(value: unknown): value is TreeId {
  return validId(value);
}

export function validateOperationIdentity(operationId: string): void {
  if (!validOperationId(operationId)) {
    throw new VersionStoreError('invalid_input', 'operationId must be non-empty and contain no NUL', {
      context: { stage: 'validate', operationId, evidence: [], commit: { kind: 'not_applied' } },
    });
  }
}

function assertPublishResult(raw: unknown, operationId: string): asserts raw is PublishResult {
  if (!isObject(raw) || !validId(raw.kind)) throw corrupt('publish result is invalid', operationId);
  if (raw.kind === 'published') {
    if (!hasKeys(raw, ['kind', 'version']) || !validVersion(raw.version)) {
      throw corrupt('published result is invalid', operationId);
    }
  } else if (raw.kind === 'conflict') {
    if (!hasKeys(raw, ['kind', 'current', 'retainedCandidate']) ||
      !validVersion(raw.current) || !validVersion(raw.retainedCandidate)) {
      throw corrupt('publish conflict result is invalid', operationId);
    }
  } else if (raw.kind === 'busy') {
    if (!hasKeys(raw, ['kind', 'operationId']) || raw.operationId !== operationId) {
      throw corrupt('publish busy result is invalid', operationId);
    }
  } else {
    throw corrupt('publish result kind is invalid', operationId);
  }
}

export function assertOperationRecord(raw: unknown, expectedOperationId?: string): OperationRecord {
  if (!isObject(raw) || !validOperationId(raw.operationId) ||
    (expectedOperationId !== undefined && raw.operationId !== expectedOperationId)) {
    throw corrupt('operation record envelope is invalid', expectedOperationId);
  }
  const operationId = raw.operationId;
  if (raw.kind === 'workspace') {
    if (!hasKeys(raw, ['kind', 'operationId', 'workspaceId', 'base', 'path', 'status']) ||
      !validId(raw.workspaceId) || !validVersion(raw.base) ||
      typeof raw.path !== 'string' || !hostPath.isAbsolute(raw.path) || hostPath.normalize(raw.path) !== raw.path ||
      (raw.status !== 'prepared' && raw.status !== 'completed')) {
      throw corrupt('workspace operation is invalid', operationId);
    }
    return raw as unknown as WorkspaceOperationRecord;
  }
  if (raw.kind === 'save') {
    const common = ['kind', 'operationId', 'workspaceId', 'message', 'status'] as const;
    if (!validId(raw.workspaceId) || typeof raw.message !== 'string') {
      throw corrupt('save operation input is invalid', operationId);
    }
    if (raw.status === 'prepared') {
      if (!hasKeys(raw, common)) throw corrupt('prepared save has terminal or unknown fields', operationId);
      return raw as unknown as SaveOperationRecord;
    }
    if (raw.status === 'completed') {
      if (!hasKeys(raw, [...common, 'version', 'tree']) ||
        !validVersion(raw.version) || !validTree(raw.tree)) {
        throw corrupt('completed save is invalid', operationId);
      }
      return raw as unknown as SaveOperationRecord;
    }
    throw corrupt('save operation status is invalid', operationId);
  }
  if (raw.kind === 'publish') {
    const common = ['kind', 'operationId', 'candidate', 'expected', 'metadata', 'status'] as const;
    if (!validVersion(raw.candidate) || !validVersion(raw.expected) || typeof raw.metadata !== 'string') {
      throw corrupt('publish operation input is invalid', operationId);
    }
    if (raw.status === 'prepared') {
      if (!hasKeys(raw, common)) throw corrupt('prepared publish has a result or unknown fields', operationId);
      return raw as unknown as PublishOperationRecord;
    }
    if (raw.status === 'completed') {
      if (!hasKeys(raw, [...common, 'result'])) throw corrupt('completed publish has no result', operationId);
      assertPublishResult(raw.result, operationId);
      return raw as unknown as PublishOperationRecord;
    }
    throw corrupt('publish operation status is invalid', operationId);
  }
  throw corrupt('operation kind is invalid', operationId);
}

export function assertCandidateRecord(raw: unknown, expectedCandidateId?: string): CandidateRecord {
  if (!isObject(raw) || !hasKeys(raw, [
    'kind', 'candidateId', 'base', 'tree', 'operationId', 'workspaceId',
  ]) || raw.kind !== 'candidate' || !validVersion(raw.candidateId) ||
    (expectedCandidateId !== undefined && raw.candidateId !== expectedCandidateId) ||
    !validVersion(raw.base) || !validTree(raw.tree) || !validOperationId(raw.operationId) ||
    !validId(raw.workspaceId)) {
    throw corrupt('candidate record is invalid', expectedCandidateId);
  }
  return raw as unknown as CandidateRecord;
}

export function assertWorkspaceLocatorRecord(
  raw: unknown,
  expectedWorkspaceId?: string,
): WorkspaceLocatorRecord {
  if (!isObject(raw) || !hasKeys(raw, ['kind', 'workspaceId', 'operationId']) ||
    raw.kind !== 'workspace_locator' || !validId(raw.workspaceId) ||
    (expectedWorkspaceId !== undefined && raw.workspaceId !== expectedWorkspaceId) ||
    !validOperationId(raw.operationId)) {
    throw corrupt('workspace locator record is invalid');
  }
  return raw as unknown as WorkspaceLocatorRecord;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) result[key] = canonical(value[key]);
  return result;
}

export function serializeRecord(record: OperationRecord | CandidateRecord | WorkspaceLocatorRecord): Uint8Array {
  return encodeUtf8Bytes(JSON.stringify(canonical(record)));
}

export function parseRecordBytes(payload: Uint8Array): unknown {
  try {
    return JSON.parse(decodeUtf8BytesStrict(payload));
  } catch (cause) {
    throw new VersionStoreError('record_corrupt', 'operation slot is not valid UTF-8 JSON', {
      cause,
      context: { stage: 'operation_record', evidence: [], commit: { kind: 'unknown' } },
    });
  }
}

export function workspaceInputsMatch(
  record: WorkspaceOperationRecord,
  input: { operationId: OperationId; base: VersionId; workspaceId: string; path: string },
): boolean {
  return record.operationId === input.operationId && record.base === input.base &&
    record.workspaceId === input.workspaceId && record.path === input.path;
}

export function saveInputsMatch(
  record: SaveOperationRecord,
  input: { operationId: OperationId; workspaceId: string; message: string },
): boolean {
  return record.operationId === input.operationId && record.workspaceId === input.workspaceId &&
    record.message === input.message;
}

export function publishInputsMatch(
  record: PublishOperationRecord,
  input: { operationId: OperationId; candidate: VersionId; expected: VersionId; metadata: string },
): boolean {
  return record.operationId === input.operationId && record.candidate === input.candidate &&
    record.expected === input.expected && record.metadata === input.metadata;
}
