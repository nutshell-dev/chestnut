/**
 * @module L2a.ProcessManager.ChildAdmission
 *
 * Immutable child arrival input published before business assembly (phase 2280
 * B03). An arrival names the explicit spawn generation and the child's own
 * persistent ProcessRef. It never changes the active/spawning slots: generation
 * ownership stays with the parent's commit. A generation that is retired or no
 * longer spawning is rejected, and conflicting identities under the same
 * generation block instead of creating a second child.
 */
import { isFileNotFound, type FileSystem, hostPath } from '../fs/index.js';
import { sha256Hex } from '../node-utils/index.js';
import type { ProcessRef } from '../process-exec/index.js';
import { inspectSpawning } from './generation.js';
import { getArrivalsDir } from './paths.js';
import type { DaemonDir, ProcessManagerContext } from './types.js';

const ARRIVAL_VERSION = 1;
const ARRIVAL_KIND = 'arrival';
const ARRIVAL_FILE_PATTERN = /^(?:[0-9a-f]{64})\.json$/;

export interface ChildArrivalRecord {
  readonly version: typeof ARRIVAL_VERSION;
  readonly kind: typeof ARRIVAL_KIND;
  readonly daemonDir: string;
  readonly generationId: string;
  readonly identityDigest: string;
  readonly processRef: string;
  readonly pid: number;
  readonly createdAt: string;
}

export type ChildAdmissionStage =
  | 'generation_missing'
  | 'identity_missing'
  | 'spawning_not_found'
  | 'generation_id_mismatch';

export type ChildAdmissionOutcome =
  | {
      readonly kind: 'registered';
      readonly generationId: string;
      readonly identityDigest: string;
      readonly evidenceId: string;
    }
  | {
      readonly kind: 'rejected';
      readonly stage: ChildAdmissionStage;
      readonly evidenceId: string;
    }
  | {
      readonly kind: 'blocked';
      readonly stage: 'conflict' | 'arrival_write' | 'arrival_sync';
      readonly evidenceId: string;
      readonly cause?: unknown;
    };

export interface ChildAdmissionInput {
  readonly generationId: string | undefined;
  readonly pid: number;
  readonly processRef: ProcessRef | undefined;
}

export function childIdentityDigest(processRef: ProcessRef): string {
  return sha256Hex(processRef);
}

function getGenerationArrivalsDir(daemonDir: DaemonDir, generationId: string): string {
  return hostPath.join(getArrivalsDir(daemonDir), generationId);
}

export function getChildArrivalPath(
  daemonDir: DaemonDir, generationId: string, identityDigest: string,
): string {
  return hostPath.join(getGenerationArrivalsDir(daemonDir, generationId), `${identityDigest}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeArrival(content: string): ChildArrivalRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // silent: a damaged arrival file is reported as an unreadable identity conflict.
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.version !== ARRIVAL_VERSION || parsed.kind !== ARRIVAL_KIND
    || typeof parsed.daemonDir !== 'string' || parsed.daemonDir.length === 0
    || typeof parsed.generationId !== 'string' || parsed.generationId.length === 0
    || typeof parsed.identityDigest !== 'string' || !ARRIVAL_FILE_PATTERN.test(`${parsed.identityDigest}.json`)
    || typeof parsed.processRef !== 'string' || parsed.processRef.length === 0
    || typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0
    || typeof parsed.createdAt !== 'string' || parsed.createdAt.length === 0) {
    return undefined;
  }
  return parsed as unknown as ChildArrivalRecord;
}

export type ChildArrivalRead =
  | { readonly kind: 'ok'; readonly record: ChildArrivalRecord }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed'; readonly path: string; readonly cause: unknown };

export function readChildArrival(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  generationId: string,
  identityDigest: string,
): ChildArrivalRead {
  const arrivalPath = getChildArrivalPath(daemonDir, generationId, identityDigest);
  let content: string;
  try {
    content = ctx.fs.readSync(arrivalPath);
  } catch (error) {
    // silent: a missing arrival is a typed none outcome; other read failures are malformed.
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'malformed', path: arrivalPath, cause: error };
  }
  const record = decodeArrival(content);
  if (record === undefined) return { kind: 'malformed', path: arrivalPath, cause: 'arrival_shape_mismatch' };
  if (record.generationId !== generationId || record.identityDigest !== identityDigest) {
    return { kind: 'malformed', path: arrivalPath, cause: 'arrival_identity_mismatch' };
  }
  return { kind: 'ok', record };
}

interface ArrivalConflict {
  readonly path: string;
  readonly cause: unknown;
}

function findConflictingArrival(
  fs: FileSystem,
  daemonDir: DaemonDir,
  generationId: string,
  identityDigest: string,
): ArrivalConflict | undefined {
  const dir = getGenerationArrivalsDir(daemonDir, generationId);
  let entries;
  try {
    entries = fs.listSync(dir, { includeDirs: false });
  } catch (error) {
    // silent: no directory means this is the first arrival for the generation.
    if (isFileNotFound(error)) return undefined;
    return { path: dir, cause: error };
  }
  for (const entry of entries) {
    if (!entry.isFile || !ARRIVAL_FILE_PATTERN.test(entry.name)) {
      return { path: hostPath.join(dir, entry.name), cause: 'unexpected_arrival_entry' };
    }
    if (entry.name === `${identityDigest}.json`) continue;
    return { path: hostPath.join(dir, entry.name), cause: 'conflicting_child_identity' };
  }
  return undefined;
}

function arrivalContent(record: ChildArrivalRecord): string {
  return JSON.stringify(record, null, 2);
}

/**
 * Publish this child's arrival before any business assembly. Repeating the same
 * identity is idempotent; a different identity under the same generation is a
 * typed conflict, and disk failures keep the arrival unpublished.
 */
export async function registerChildArrival(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  input: ChildAdmissionInput,
): Promise<ChildAdmissionOutcome> {
  const evidencePrefix = `daemon_dir=${daemonDir}`;
  if (input.generationId === undefined || input.generationId.length === 0) {
    return { kind: 'rejected', stage: 'generation_missing', evidenceId: `${evidencePrefix} generation_env_missing` };
  }
  if (input.processRef === undefined) {
    return { kind: 'rejected', stage: 'identity_missing', evidenceId: `${evidencePrefix} process_ref_missing` };
  }
  const generationId = input.generationId;
  const spawning = inspectSpawning(ctx, daemonDir);
  if (spawning.status !== 'ok') {
    return {
      kind: 'rejected', stage: 'spawning_not_found',
      evidenceId: `${evidencePrefix} generation=${generationId} spawning=${spawning.status}`,
    };
  }
  if (spawning.record.generation_id !== generationId) {
    return {
      kind: 'rejected', stage: 'generation_id_mismatch',
      evidenceId: `${evidencePrefix} generation=${generationId} winner=${spawning.record.generation_id}`,
    };
  }

  const identityDigest = childIdentityDigest(input.processRef);
  const arrivalPath = getChildArrivalPath(daemonDir, generationId, identityDigest);
  const conflict = findConflictingArrival(ctx.fs, daemonDir, generationId, identityDigest);
  if (conflict !== undefined) {
    return {
      kind: 'blocked', stage: 'conflict',
      evidenceId: `arrival_conflict:${conflict.path}`,
      cause: conflict.cause,
    };
  }

  const record: ChildArrivalRecord = {
    version: ARRIVAL_VERSION,
    kind: ARRIVAL_KIND,
    daemonDir,
    generationId,
    identityDigest,
    processRef: input.processRef,
    pid: input.pid,
    createdAt: new Date().toISOString(),
  };
  const existing = readChildArrival(ctx, daemonDir, generationId, identityDigest);
  if (existing.kind === 'ok') {
    if (existing.record.processRef === input.processRef && existing.record.pid === input.pid) {
      try {
        ctx.fs.syncSync(hostPath.dirname(arrivalPath));
      } catch (error) {
        // silent: a visible arrival whose directory sync fails stays unconfirmed.
        return {
          kind: 'blocked', stage: 'arrival_sync',
          evidenceId: `arrival_not_durable:${arrivalPath}`,
          cause: error,
        };
      }
      return {
        kind: 'registered', generationId, identityDigest,
        evidenceId: `arrival:${arrivalPath}`,
      };
    }
    return {
      kind: 'blocked', stage: 'conflict',
      evidenceId: `arrival_conflict:${arrivalPath}`,
      cause: 'arrival_identity_mismatch',
    };
  }
  if (existing.kind === 'malformed') {
    return {
      kind: 'blocked', stage: 'conflict',
      evidenceId: `arrival_conflict:${arrivalPath}`,
      cause: existing.cause,
    };
  }

  try {
    ctx.fs.ensureDirSync(hostPath.dirname(arrivalPath));
    ctx.fs.writeExclusiveSync(arrivalPath, arrivalContent(record));
  } catch (error) {
    // silent: the write failure is delivered as a typed blocked outcome unless
    // an identical arrival is already visible AND its directory sync succeeds.
    const reread = readChildArrival(ctx, daemonDir, generationId, identityDigest);
    if (reread.kind === 'ok'
      && reread.record.processRef === input.processRef && reread.record.pid === input.pid) {
      try {
        ctx.fs.syncSync(hostPath.dirname(arrivalPath));
      } catch (syncError) {
        // silent: the earlier sync failure is not swallowed by the reread.
        return {
          kind: 'blocked', stage: 'arrival_sync',
          evidenceId: `arrival_not_durable:${arrivalPath}`,
          cause: syncError,
        };
      }
      return {
        kind: 'registered', generationId, identityDigest,
        evidenceId: `arrival:${arrivalPath}`,
      };
    }
    return {
      kind: 'blocked', stage: 'arrival_write',
      evidenceId: `arrival_write_failed:${arrivalPath}`,
      cause: error,
    };
  }
  try {
    ctx.fs.syncSync(hostPath.dirname(arrivalPath));
  } catch (error) {
    // silent: a visible arrival whose directory sync fails is never registered.
    return {
      kind: 'blocked', stage: 'arrival_sync',
      evidenceId: `arrival_not_durable:${arrivalPath}`,
      cause: error,
    };
  }
  return {
    kind: 'registered', generationId, identityDigest,
    evidenceId: `arrival:${arrivalPath}`,
  };
}
