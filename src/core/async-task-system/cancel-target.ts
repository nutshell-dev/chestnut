/**
 * @module L4.AsyncTaskSystem.CancelTarget
 * Phase 2302 Step D: ATS-owned immutable binding of a durable cancellation to
 * one exact SubAgent attempt. Only ATS reads or writes this record.
 */

import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { TASKS_QUEUES_RESULTS_DIR } from './dirs.js';
import {
  confirmExistingRecordDurability,
  requireDurableRecordWrite,
} from './execution-durability.js';
import type { TaskExecutionIdentity } from './types.js';
import { requireConfirmedQueueProtocol } from './queue-protocol.js';

export const CANCEL_TARGET_FILE = 'cancel-target.json' as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CancelTarget {
  readonly version: 1;
  readonly kind: 'ats_cancel_target';
  readonly taskId: string;
  readonly requestId: string;
  readonly identity: TaskExecutionIdentity;
  readonly reason: 'caller_requested';
  readonly boundAt: string;
}

export type CancelTargetRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly target: CancelTarget; readonly path: string }
  | { readonly kind: 'corrupt'; readonly path: string; readonly reason: string };

export type CancelTargetPersist =
  | { readonly kind: 'created'; readonly target: CancelTarget }
  | { readonly kind: 'existing'; readonly target: CancelTarget }
  | { readonly kind: 'conflict'; readonly existing: CancelTarget; readonly candidate: CancelTarget };

export function cancelTargetPath(taskId: string): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${CANCEL_TARGET_FILE}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeTarget(raw: string, taskId: string, path: string): CancelTargetRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: 'corrupt', path, reason: `cancel target is not JSON: ${formatErr(error)}` };
  }
  if (!isRecord(parsed) || parsed.version !== 1 || parsed.kind !== 'ats_cancel_target'
      || parsed.taskId !== taskId || typeof parsed.requestId !== 'string'
      || !UUID_RE.test(parsed.requestId) || parsed.reason !== 'caller_requested'
      || typeof parsed.boundAt !== 'string' || !Number.isFinite(Date.parse(parsed.boundAt))
      || !isRecord(parsed.identity)
      || parsed.identity.runId !== taskId
      || typeof parsed.identity.resultDir !== 'string'
      || typeof parsed.identity.attemptId !== 'string' || parsed.identity.attemptId.length === 0) {
    return { kind: 'corrupt', path, reason: 'cancel target schema or identity mismatch' };
  }
  return {
    kind: 'ok',
    path,
    target: {
      version: 1,
      kind: 'ats_cancel_target',
      taskId,
      requestId: parsed.requestId,
      identity: {
        runId: parsed.identity.runId,
        resultDir: parsed.identity.resultDir,
        attemptId: parsed.identity.attemptId,
      },
      reason: 'caller_requested',
      boundAt: parsed.boundAt,
    },
  };
}

/** Read-only: ENOENT is absence, every other read/parse failure is explicit. */
export async function readCancelTarget(fs: Pick<FileSystem, 'read'>, taskId: string): Promise<CancelTargetRead> {
  const path = cancelTargetPath(taskId);
  let raw: string;
  try {
    raw = await fs.read(path);
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'absent' };
    return { kind: 'corrupt', path, reason: `cancel target is unreadable: ${formatErr(error)}` };
  }
  return decodeTarget(raw, taskId, path);
}

function sameTarget(left: CancelTarget, right: CancelTarget): boolean {
  return left.taskId === right.taskId
    && left.requestId === right.requestId
    && left.identity.runId === right.identity.runId
    && left.identity.resultDir === right.identity.resultDir
    && left.identity.attemptId === right.identity.attemptId;
}

/**
 * The first complete target is immutable. A visible identical target is only
 * confirmed (file + parent); a different target keeps the original and reports
 * a conflict with both sides. Never rebinds to a later attempt.
 */
export async function persistCancelTarget(
  fs: FileSystem,
  candidate: CancelTarget,
): Promise<CancelTargetPersist> {
  await requireConfirmedQueueProtocol(fs);
  const path = cancelTargetPath(candidate.taskId);
  const location = { kind: 'execution_link' as const, path };
  const existing = await readCancelTarget(fs, candidate.taskId);
  if (existing.kind === 'corrupt') {
    return { kind: 'conflict', existing: candidate, candidate };
  }
  if (existing.kind === 'ok') {
    if (sameTarget(existing.target, candidate)) {
      confirmExistingRecordDurability(fs, location);
      return { kind: 'existing', target: existing.target };
    }
    return { kind: 'conflict', existing: existing.target, candidate };
  }
  await fs.ensureDir(`${TASKS_QUEUES_RESULTS_DIR}/${candidate.taskId}`);
  requireDurableRecordWrite(location, await fs.writeAtomic(path, JSON.stringify(candidate, null, 2)));
  return { kind: 'created', target: candidate };
}
