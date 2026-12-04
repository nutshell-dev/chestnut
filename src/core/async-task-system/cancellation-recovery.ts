/**
 * @module L4.AsyncTaskSystem.CancellationRecovery
 * Phase 2302 Step D: bind a durable ATS cancellation to one exact attempt and
 * keep every unknown state observable. No function here executes a task.
 */

import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import { TASKS_QUEUES_RESULTS_DIR } from './dirs.js';
import { readTaskExecutionLinkForQuery } from './execution-consumer.js';
import type { FullTaskId, TaskExecutionIdentity, TaskExecutionPort } from './types.js';
import {
  persistCancelTarget,
  readCancelTarget,
  type CancelTarget,
} from './cancel-target.js';
import { requireConfirmedQueueProtocol } from './queue-protocol.js';


export const CANCELLATION_ATTEMPTS_DIR = 'cancellation-attempts' as const;
export const CANCELLATION_RECHECK_CAP_MS = 60_000;
export const CANCELLATION_ERROR_RECHECK_MS = 60_000;

export type CancellationObservationState =
  | 'requested'
  | 'applied'
  | 'settled'
  | 'blocked'
  | 'unknown'
  | 'not_found'
  | 'unconfirmed'
  | 'conflict';

export interface CancellationObservationRecord {
  readonly schema_version: 1 | 2;
  readonly kind: 'ats_cancellation_observation';
  readonly taskId: string;
  readonly requestId?: string;
  readonly attemptId?: string;
  readonly state: CancellationObservationState;
  readonly reason?: string;
  readonly evidence?: unknown;
  readonly observedAtMs: number;
  readonly nextAtMs?: number;
  /** R1 v2 ordering/backoff facts; v1 records remain readable and immutable. */
  readonly sequence?: number;
  readonly retryOrdinal?: number;
  readonly retryDelayMs?: number;
  readonly stage?: string;
  readonly previousRef?: string;
}

export type CancellationRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly record: CancellationObservationRecord; readonly path: string }
  | { readonly kind: 'unknown'; readonly reason: string; readonly path?: string };

export function cancellationAttemptsDir(taskId: string): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${CANCELLATION_ATTEMPTS_DIR}`;
}

export type BindCancellationTargetResult =
  | { readonly kind: 'bound'; readonly target: CancelTarget; readonly source: 'target' | 'link' | 'open' }
  | { readonly kind: 'unconfirmed'; readonly reason: string; readonly evidence: unknown }
  | {
      readonly kind: 'conflict';
      readonly existing: CancelTarget;
      readonly link?: TaskExecutionIdentity;
      readonly evidence: unknown;
    };

export interface BindCancellationTargetDeps {
  readonly fs: FileSystem;
  readonly execution: TaskExecutionPort;
  readonly taskId: string;
  readonly requestId: string;
  readonly resultDir: string;
  readonly now?: () => number;
}

function identityOf(target: CancelTarget): TaskExecutionIdentity {
  return target.identity;
}

/**
 * Resolve the exact attempt once. An existing immutable target always wins; a
 * valid link is used when no target exists; only complete absence authorizes a
 * single read-only `open`. The caller persists the target under its task lock.
 */
export async function resolveCancellationTarget(
  deps: BindCancellationTargetDeps,
): Promise<BindCancellationTargetResult> {
  const existing = await readCancelTarget(deps.fs, deps.taskId);
  if (existing.kind === 'corrupt') {
    return {
      kind: 'unconfirmed',
      reason: 'cancel_target_corrupt',
      evidence: { path: existing.path, reason: existing.reason },
    };
  }

  let link: TaskExecutionIdentity | undefined;
  try {
    link = await readTaskExecutionLinkForQuery(deps.fs, deps.taskId as FullTaskId);
  } catch (error) {
    if (existing.kind === 'ok') {
      return {
        kind: 'conflict', existing: existing.target,
        evidence: { reason: 'execution_link_corrupt', error: formatErr(error) },
      };
    }
    return {
      kind: 'unconfirmed',
      reason: 'execution_link_corrupt',
      evidence: { error: formatErr(error) },
    };
  }

  if (existing.kind === 'ok') {
    if (link !== undefined && (link.attemptId !== existing.target.identity.attemptId
        || link.runId !== existing.target.identity.runId
        || link.resultDir !== existing.target.identity.resultDir)) {
      return {
        kind: 'conflict', existing: existing.target, link,
        evidence: { reason: 'target_and_link_differ' },
      };
    }
    return { kind: 'bound', target: existing.target, source: 'target' };
  }

  let identity: TaskExecutionIdentity | undefined;
  let source: 'link' | 'open' = 'link';
  if (link !== undefined) {
    identity = link;
  } else {
    let observation;
    try {
      observation = await deps.execution.open({ runId: deps.taskId, resultDir: deps.resultDir });
    } catch (error) {
      return {
        kind: 'unconfirmed', reason: 'execution_open_failed',
        evidence: { error: formatErr(error) },
      };
    }
    if (observation.kind !== 'found') {
      return {
        kind: 'unconfirmed',
        reason: `execution_open_${observation.kind}`,
        evidence: 'reason' in observation ? { reason: observation.reason } : { kind: observation.kind },
      };
    }
    identity = observation.identity;
    source = 'open';
  }

  const candidate: CancelTarget = {
    version: 1,
    kind: 'ats_cancel_target',
    taskId: deps.taskId,
    requestId: deps.requestId,
    identity,
    reason: 'caller_requested',
    boundAt: new Date(deps.now?.() ?? Date.now()).toISOString(),
  };
  return { kind: 'bound', target: candidate, source };
}

/** Must be called under the same task's mutation queue. */
export async function persistResolvedCancelTarget(
  fs: FileSystem,
  target: CancelTarget,
): Promise<
  | { readonly kind: 'persisted'; readonly target: CancelTarget }
  | { readonly kind: 'conflict'; readonly existing: CancelTarget; readonly candidate: CancelTarget }
> {
  const persisted = await persistCancelTarget(fs, target);
  if (persisted.kind === 'conflict') return { kind: 'conflict', existing: persisted.existing, candidate: persisted.candidate };
  return { kind: 'persisted', target: persisted.target };
}

const observationSchema = (value: unknown): value is CancellationObservationRecord => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (record.schema_version === 1 || record.schema_version === 2)
    && record.kind === 'ats_cancellation_observation'
    && typeof record.taskId === 'string'
    && typeof record.observedAtMs === 'number'
    && (record.sequence === undefined || typeof record.sequence === 'number')
    && ['requested', 'applied', 'settled', 'blocked', 'unknown', 'not_found', 'unconfirmed', 'conflict']
      .includes(String(record.state));
};

/** Every round is a new record; prior observations are never overwritten. */
export async function persistCancellationObservation(
  fs: FileSystem,
  record: CancellationObservationRecord,
): Promise<{ readonly ok: boolean; readonly path?: string; readonly error?: string }> {
  await requireConfirmedQueueProtocol(fs);
  const directory = cancellationAttemptsDir(record.taskId);
  const path = `${directory}/${newUuid()}.json`;
  try {
    // writeAtomic creates the parent; an explicit ensureDir is unnecessary.
    const receipt = await fs.writeAtomic(path, JSON.stringify(record, null, 2));
    try {
      fs.syncSync(path);
      fs.syncSync(directory);
    } catch (error) {
      return { ok: false, path, error: `observation confirm failed: ${formatErr(error)}` };
    }
    return { ok: receipt.kind === 'durable' || receipt.kind === 'committed_platform_limited'
      || receipt.kind === 'committed_durability_unknown', path };
  } catch (error) {
    return { ok: false, path, error: formatErr(error) };
  }
}

/** Pure read of the latest visible observation; corruption is explicit. */
export async function readLatestCancellationObservation(
  fs: Pick<FileSystem, 'read' | 'list'>,
  taskId: string,
): Promise<CancellationRead> {
  const directory = cancellationAttemptsDir(taskId);
  let entries;
  try {
    entries = await fs.list(directory, { includeDirs: false });
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'absent' };
    return { kind: 'unknown', reason: `cancellation observation list failed: ${formatErr(error)}`, path: directory };
  }
  let latest: { record: CancellationObservationRecord; path: string } | undefined;
  for (const entry of entries) {
    if (!entry.isFile || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    try {
      const parsed = JSON.parse(await fs.read(entry.path)) as unknown;
      if (!observationSchema(parsed) || parsed.taskId !== taskId) {
        return { kind: 'unknown', reason: 'cancellation observation schema or identity mismatch', path: entry.path };
      }
      if (latest === undefined
          || (parsed.sequence ?? -1) > (latest.record.sequence ?? -1)
          || ((parsed.sequence ?? -1) === (latest.record.sequence ?? -1)
            && parsed.observedAtMs >= latest.record.observedAtMs)) {
        latest = { record: parsed, path: entry.path };
      }
    } catch (error) {
      return { kind: 'unknown', reason: `cancellation observation unreadable: ${formatErr(error)}`, path: entry.path };
    }
  }
  if (latest === undefined) return { kind: 'absent' };
  return { kind: 'ok', record: latest.record, path: latest.path };
}

export function nextBackoffMs(previousAttempts: number): number {
  const exponent = Math.min(Math.max(previousAttempts, 0), 6);
  return Math.min(1000 * 2 ** exponent, CANCELLATION_RECHECK_CAP_MS);
}

export function targetIdentity(target: CancelTarget): TaskExecutionIdentity {
  return identityOf(target);
}
