/** Exact-address operation persistence on L1 named state slots. */
import type {
  ReadonlyVersionEngine,
  SlotCasResult,
  TreeId,
  VersionEngine,
  VersionId,
} from '../version-engine/index.js';
import {
  assertCandidateRecord,
  assertOperationRecord,
  assertWorkspaceLocatorRecord,
  parseRecordBytes,
  serializeRecord,
  type CandidateRecord,
  type OperationHead,
  type OperationRecord,
  type WorkspaceLocatorRecord,
  type WorkspaceOperationRecord,
} from './operation-records.js';
import { VersionStoreError } from './version-types.js';

export const operationSlot = (operationId: string): string => `op:${operationId}`;
export const workspaceSlot = (workspaceId: string): string => `ws:${workspaceId}`;
export const candidateSlot = (candidateId: string): string => `cand:${candidateId}`;

// @verifies VersionStore-READONLY-QUERY-ISOLATION
export async function readOperation(
  engine: ReadonlyVersionEngine,
  operationId: string,
): Promise<OperationHead | null> {
  const slot = await engine.readSlot(operationSlot(operationId));
  if (slot === null) return null;
  return { revision: slot.revision, record: assertOperationRecord(parseRecordBytes(slot.payload), operationId) };
}

// @verifies VersionStore-READONLY-QUERY-ISOLATION
export async function readCandidate(
  engine: ReadonlyVersionEngine,
  candidateId: VersionId,
): Promise<CandidateRecord | null> {
  const slot = await engine.readSlot(candidateSlot(candidateId));
  if (slot === null) return null;
  return assertCandidateRecord(parseRecordBytes(slot.payload), candidateId);
}

// @verifies VersionStore-READONLY-QUERY-ISOLATION
export async function readWorkspaceLocator(
  engine: ReadonlyVersionEngine,
  workspaceId: string,
): Promise<{ record: WorkspaceLocatorRecord; revision: string } | null> {
  const slot = await engine.readSlot(workspaceSlot(workspaceId));
  if (slot === null) return null;
  return {
    record: assertWorkspaceLocatorRecord(parseRecordBytes(slot.payload), workspaceId),
    revision: slot.revision,
  };
}

// @verifies VersionStore-READONLY-QUERY-ISOLATION
export async function readWorkspace(
  engine: ReadonlyVersionEngine,
  workspaceId: string,
): Promise<{
  record: WorkspaceOperationRecord & { status: 'completed' };
  operationRevision: string;
  locatorRevision: string;
}> {
  const locatorSlot = await readWorkspaceLocator(engine, workspaceId);
  if (locatorSlot === null) {
    throw new VersionStoreError('unknown_workspace', `unknown workspace: ${workspaceId}`, {
      context: { stage: 'observe', evidence: [workspaceId], commit: { kind: 'not_applied' } },
    });
  }
  const locator = locatorSlot.record;
  const operation = await readOperation(engine, locator.operationId);
  if (operation === null || operation.record.kind !== 'workspace' ||
    operation.record.status !== 'completed' || operation.record.workspaceId !== workspaceId) {
    throw new VersionStoreError('record_corrupt', `workspace locator has an invalid operation binding: ${workspaceId}`, {
      context: {
        stage: 'observe', operationId: locator.operationId,
        evidence: [workspaceId], commit: { kind: 'unknown' },
      },
    });
  }
  return {
    record: operation.record,
    operationRevision: operation.revision,
    locatorRevision: locatorSlot.revision,
  };
}

export class VersionOperationJournal {
  constructor(private readonly engine: VersionEngine) {}

  write(
    slot: string,
    record: OperationRecord | CandidateRecord | WorkspaceLocatorRecord,
    expectedRevision: string | null,
    options: { retainTrees?: readonly TreeId[]; guardLatestVersion?: VersionId | null } = {},
  ): Promise<SlotCasResult> {
    return this.engine.compareAndSwapSlot({
      slot,
      expectedRevision,
      nextPayload: serializeRecord(record),
      retainTrees: options.retainTrees,
      guardLatestVersion: options.guardLatestVersion,
    });
  }
}
