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
export const CANCELLATION_BACKOFF_BASE_MS = 1_000;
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
  | { readonly kind: 'ok'; readonly record: CancellationObservationRecord; readonly path: string; readonly basisPaths?: readonly string[] }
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

export type ObservationCommit =
  | { readonly kind: 'confirmed'; readonly path: string }
  | { readonly kind: 'held'; readonly path: string; readonly cause: unknown }
  | { readonly kind: 'conflict'; readonly paths: readonly string[] };

function canonicalObservationJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${value.map(canonicalObservationJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalObservationJson(record[key])}`).join(',')}}`;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as NodeJS.ErrnoException).code === 'EEXIST';
}

type ParsedObservation =
  | { readonly ok: true; readonly record: CancellationObservationRecord }
  | { readonly ok: false; readonly reason: string };

function parseObservation(value: unknown, taskId: string): ParsedObservation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'observation is not an object' };
  }
  const record = value as Record<string, unknown>;
  if (record.schema_version !== 1 && record.schema_version !== 2) {
    return { ok: false, reason: 'observation schema_version' };
  }
  if (record.kind !== 'ats_cancellation_observation') {
    return { ok: false, reason: 'observation kind' };
  }
  if (record.taskId !== taskId) return { ok: false, reason: 'observation task identity' };
  if (!['requested', 'applied', 'settled', 'blocked', 'unknown', 'not_found', 'unconfirmed', 'conflict']
    .includes(String(record.state))) {
    return { ok: false, reason: 'observation state' };
  }
  if (!isFiniteTime(record.observedAtMs)) return { ok: false, reason: 'observation observedAtMs' };
  if (record.nextAtMs !== undefined && !isFiniteTime(record.nextAtMs)) {
    return { ok: false, reason: 'observation nextAtMs' };
  }
  if (record.requestId !== undefined && typeof record.requestId !== 'string') {
    return { ok: false, reason: 'observation requestId' };
  }
  if (record.attemptId !== undefined && typeof record.attemptId !== 'string') {
    return { ok: false, reason: 'observation attemptId' };
  }
  if (record.reason !== undefined && typeof record.reason !== 'string') {
    return { ok: false, reason: 'observation reason' };
  }
  if (record.stage !== undefined && typeof record.stage !== 'string') {
    return { ok: false, reason: 'observation stage' };
  }
  if (record.previousRef !== undefined && typeof record.previousRef !== 'string') {
    return { ok: false, reason: 'observation previousRef' };
  }
  if (record.schema_version === 2) {
    if (!isNonNegativeSafeInteger(record.sequence)) return { ok: false, reason: 'observation sequence' };
    if (!isNonNegativeSafeInteger(record.retryOrdinal)) return { ok: false, reason: 'observation retryOrdinal' };
    if (record.retryDelayMs !== undefined
        && (!isFiniteTime(record.retryDelayMs) || record.retryDelayMs > CANCELLATION_RECHECK_CAP_MS)) {
      return { ok: false, reason: 'observation retryDelayMs' };
    }
    const allowedStages = new Set([
      'requesting', 'requested', 'applied', 'settled', 'blocked',
      'unknown', 'not_found', 'unconfirmed', 'conflict', 'result',
    ]);
    if (record.stage !== undefined && !allowedStages.has(String(record.stage))) {
      return { ok: false, reason: 'observation stage' };
    }
    if ((record.requestId === undefined) !== (record.attemptId === undefined)) {
      return { ok: false, reason: 'observation request/attempt pairing' };
    }
  }
  return { ok: true, record: record as unknown as CancellationObservationRecord };
}

/**
 * Publish one immutable observation. The caller may pin the exact path after a
 * failed attempt; retrying that path never allocates a second sequence record.
 */
export async function publishCancellationObservation(
  fs: FileSystem,
  record: CancellationObservationRecord,
  options: { readonly path?: string } = {},
): Promise<ObservationCommit> {
  const directory = cancellationAttemptsDir(record.taskId);
  const sequence = record.sequence ?? 0;
  const path = options.path ?? `${directory}/${String(sequence).padStart(8, '0')}-${newUuid()}.json`;
  const staging = `${directory}/.${newUuid()}.staging.json`;
  try {
    // The fixed candidate/path exists before the gate: a gate failure is a held
    // commit carrying the same path and original cause, not a lost throw.
    await requireConfirmedQueueProtocol(fs);
    await fs.ensureDir(directory);
    const receipt = await fs.writeAtomic(staging, JSON.stringify(record, null, 2));
    if (receipt.kind !== 'durable') throw new Error(`observation staging was not durable (${receipt.kind})`);
    fs.syncSync(staging);
    fs.syncSync(directory);
    try {
      fs.linkExclusiveSync(staging, path);
    } catch (error) {
      if (!isEexist(error)) throw error;
      const existing = JSON.parse(await fs.read(path)) as unknown;
      if (canonicalObservationJson(existing) !== canonicalObservationJson(record)) {
        return { kind: 'conflict', paths: [path] };
      }
      fs.syncSync(path);
      fs.syncSync(directory);
      return { kind: 'confirmed', path };
    }
    fs.syncSync(path);
    fs.syncSync(directory);
    return { kind: 'confirmed', path };
  } catch (error) {
    // silent: the typed held commit carries the original cause and path.
    return { kind: 'held', path, cause: error };
  } finally {
    // silent: staging has no authority; the pinned record path is untouched.
    await fs.delete(staging).catch(() => { /* silent: staging has no authority */ });
  }
}

/** Legacy-compatible wrapper; returns a typed commit without overwriting. */
export async function persistCancellationObservation(
  fs: FileSystem,
  record: CancellationObservationRecord,
  options: { readonly path?: string } = {},
): Promise<{ readonly ok: boolean; readonly path?: string; readonly error?: string; readonly commit: ObservationCommit }> {
  const commit = await publishCancellationObservation(fs, record, options);
  if (commit.kind === 'confirmed') return { ok: true, path: commit.path, commit };
  if (commit.kind === 'conflict') {
    return { ok: false, path: commit.paths[0], error: `observation conflict at ${commit.paths.join(',')}`, commit };
  }
  // The legacy direct writer keeps its typed rejection; the driver-facing
  // publish entry exposes the same cause as a held commit.
  throw commit.cause;
}

/** Pure read of the latest visible observation; corruption/conflict is explicit. */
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
  const v2: Array<{ record: CancellationObservationRecord; path: string }> = [];
  const v1: Array<{ record: CancellationObservationRecord; path: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(await fs.read(entry.path)) as unknown;
    } catch (error) {
      return { kind: 'unknown', reason: `cancellation observation unreadable: ${formatErr(error)}`, path: entry.path };
    }
    const parsed = parseObservation(parsedValue, taskId);
    if (!parsed.ok) {
      return { kind: 'unknown', reason: `cancellation observation ${parsed.reason}`, path: entry.path };
    }
    if (parsed.record.schema_version === 2) v2.push({ record: parsed.record, path: entry.path });
    else v1.push({ record: parsed.record, path: entry.path });
  }

  if (v2.length > 0) {
    const bySequence = new Map<number, { record: CancellationObservationRecord; path: string; signature: string }>();
    for (const item of v2) {
      const sequence = item.record.sequence as number;
      const signature = canonicalObservationJson(item.record);
      const prior = bySequence.get(sequence);
      if (prior !== undefined && prior.signature !== signature) {
        return { kind: 'unknown', reason: `conflicting cancellation observation sequence ${sequence}`, path: item.path };
      }
      if (prior === undefined) bySequence.set(sequence, { ...item, signature });
    }
    const selected = [...bySequence.values()].sort((left, right) => (left.record.sequence ?? 0) - (right.record.sequence ?? 0)).at(-1);
    if (selected === undefined) return { kind: 'absent' };
    return {
      kind: 'ok', record: selected.record, path: selected.path,
      basisPaths: [...v2, ...v1].map(item => item.path),
    };
  }

  if (v1.length === 0) return { kind: 'absent' };
  // v1 has no ordering fact. Use the latest saved deadline conservatively and
  // let the driver cap the wait at one recheck interval.
  const selected = [...v1].sort((left, right) => {
    const leftNext = left.record.nextAtMs ?? left.record.observedAtMs;
    const rightNext = right.record.nextAtMs ?? right.record.observedAtMs;
    return rightNext - leftNext || right.record.observedAtMs - left.record.observedAtMs;
  })[0];
  return {
    kind: 'ok', record: selected.record, path: selected.path,
    basisPaths: v1.map(item => item.path),
  };
}

export function nextBackoffMs(
  previousAttempts: number,
  baseMs: number = CANCELLATION_BACKOFF_BASE_MS,
): number {
  const exponent = Math.min(Math.max(previousAttempts, 0), 6);
  return Math.min(baseMs * 2 ** exponent, CANCELLATION_RECHECK_CAP_MS);
}

export function targetIdentity(target: CancelTarget): TaskExecutionIdentity {
  return identityOf(target);
}
