/**
 * Phase 2296 Step B: root queue-protocol admission and rollback baseline.
 *
 * The async task queue stores one root protocol marker at
 * `tasks/queues/protocol.json`. Absence is the pre-2296 protocol 1 (legacy
 * installations have no marker). A supported writer may only act after it has
 * positively established that the marker is absent or not newer than the
 * version it knows how to produce.
 *
 * This module deliberately owns only the technical admission read. It does not
 * interpret task/business semantics, migrate data, or write a new version; the
 * activation writer is introduced by the step that switches all writers to
 * protocol 2. Until then `QUEUE_PROTOCOL_SUPPORTED_VERSION` stays 1, so a queue
 * marked version 2 is refused without any execution or task side effect.
 *
 * Read semantics mirror the ATS record contract: only ENOENT means "absence".
 * Unreadable/invalid JSON is `unavailable` (typed unknown), never defaulted to
 * protocol 1; a higher numeric version is `unsupported`. Both carry the path,
 * observed version (when known) and cause so CLI/audit can locate the failure.
 */

import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { confirmExistingRecordDurability, requireDurableRecordWrite } from './execution-durability.js';

/** Root protocol marker path, owned by ATS; external callers must not read it. */
export const TASKS_QUEUES_PROTOCOL_FILE = 'tasks/queues/protocol.json' as const;

/** Versions this build knows how to produce/consume across the phase. */
export type QueueProtocolVersion = 1 | 2 | 3;

/**
 * Current supported version. R1 raises this to 2 after the fixed production
 * writers/readers switch; a durable version-2 marker is written before the first
 * v2 task/envelope/migration record.
 */
export const QUEUE_PROTOCOL_SUPPORTED_VERSION: QueueProtocolVersion = 3;

/** A queue marker exists but declares a version newer than this build. */
export class QueueProtocolUnsupportedError extends Error {
  readonly name = 'QueueProtocolUnsupportedError';

  constructor(
    readonly path: string,
    readonly version: number,
    readonly supportedVersion: QueueProtocolVersion,
  ) {
    super(JSON.stringify({
      code: 'queue_protocol_unsupported',
      path,
      version,
      supportedVersion,
    }));
  }
}

/**
 * The marker could not be established: IO failure (unreadable) or invalid
 * content (corrupt). Callers must refuse the action; this is not protocol 1.
 */
export class QueueProtocolUnavailableError extends Error {
  readonly name = 'QueueProtocolUnavailableError';

  constructor(
    readonly path: string,
    readonly reason: 'unreadable' | 'corrupt',
    readonly detail: string,
    cause?: unknown,
  ) {
    super(JSON.stringify({
      code: 'queue_protocol_unavailable',
      path,
      reason,
      detail,
    }), cause === undefined ? undefined : { cause });
  }
}

export interface QueueProtocolReadResult {
  /** Established protocol version: 1 for absence, otherwise the marker value. */
  readonly version: number;
  readonly source: 'absent' | 'file';
}

/**
 * Read and validate the root marker. Absence → protocol 1. Never coerces
 * strings/floats or treats corruption as success.
 */
export async function readQueueProtocol(
  fs: Pick<FileSystem, 'read'>,
  protocolPath: string = TASKS_QUEUES_PROTOCOL_FILE,
): Promise<QueueProtocolReadResult> {
  let raw: string;
  try {
    raw = await fs.read(protocolPath);
  } catch (err) {
    if (isFileNotFound(err)) return { version: 1, source: 'absent' };
    throw new QueueProtocolUnavailableError(protocolPath, 'unreadable', formatErr(err), err);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new QueueProtocolUnavailableError(
      protocolPath,
      'corrupt',
      `invalid JSON: ${formatErr(err)}`,
      err,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new QueueProtocolUnavailableError(protocolPath, 'corrupt', 'protocol marker must be a JSON object');
  }
  const version = (parsed as { version?: unknown }).version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new QueueProtocolUnavailableError(
      protocolPath,
      'corrupt',
      `protocol marker version must be a positive integer, got ${JSON.stringify(version)}`,
    );
  }
  return { version, source: 'file' };
}

/**
 * Admission gate for every action that would create/advance queue state.
 * Resolves only when the established version is known and supported; otherwise
 * throws a typed error before the caller mutates disk or starts execution.
 */
export async function assertQueueProtocol(
  fs: Pick<FileSystem, 'read'>,
  supportedVersion: QueueProtocolVersion,
  protocolPath: string = TASKS_QUEUES_PROTOCOL_FILE,
): Promise<void> {
  const read = await readQueueProtocol(fs, protocolPath);
  if (read.version > supportedVersion) {
    throw new QueueProtocolUnsupportedError(protocolPath, read.version, supportedVersion);
  }
}

/**
 * Phase 2296 Step I: persist the activated root version before any v2 data.
 * Idempotent for the same/higher known version; an existing marker is confirmed
 * (file + parent) rather than rewritten. Callers must invoke this before the
 * first v2 task/envelope/migration write.
 */
export async function activateQueueProtocol(
  fs: Pick<FileSystem, 'read' | 'writeAtomic' | 'ensureDir' | 'syncSync'>,
  version: QueueProtocolVersion = 3,
  protocolPath: string = TASKS_QUEUES_PROTOCOL_FILE,
): Promise<void> {
  const current = await readQueueProtocol(fs, protocolPath);
  if (current.source === 'file' && current.version === version) {
    confirmExistingRecordDurability(fs as FileSystem, { kind: 'result_envelope', path: protocolPath });
    return;
  }
  if (current.source === 'file' && current.version > version) {
    throw new QueueProtocolUnsupportedError(protocolPath, current.version, version);
  }
  await fs.ensureDir('tasks/queues');
  const receipt = await fs.writeAtomic(protocolPath, JSON.stringify({ version }));
  requireDurableRecordWrite({ kind: 'result_envelope', path: protocolPath }, receipt);
  confirmExistingRecordDurability(fs as FileSystem, { kind: 'result_envelope', path: protocolPath });
}

function requireExactQueueProtocolVersion(
  current: QueueProtocolReadResult,
  protocolPath: string,
): void {
  if (current.version > QUEUE_PROTOCOL_SUPPORTED_VERSION) {
    throw new QueueProtocolUnsupportedError(
      protocolPath,
      current.version,
      QUEUE_PROTOCOL_SUPPORTED_VERSION,
    );
  }
  if (current.version < QUEUE_PROTOCOL_SUPPORTED_VERSION) {
    throw new QueueProtocolUnavailableError(
      protocolPath,
      'corrupt',
      `protocol ${current.version}; expected ${QUEUE_PROTOCOL_SUPPORTED_VERSION}`,
    );
  }
}

/**
 * Read-only exact-v3 admission. This never activates a marker and never syncs;
 * pure readers therefore retain their zero-write/zero-fsync behavior.
 */
export async function requireActivatedQueueProtocol(
  fs: Pick<FileSystem, 'read'>,
  protocolPath: string = TASKS_QUEUES_PROTOCOL_FILE,
): Promise<void> {
  requireExactQueueProtocolVersion(await readQueueProtocol(fs, protocolPath), protocolPath);
}

/**
 * Writer admission for every new v3 queue record. Only production initialize
 * may activate an older marker; direct writers require the exact durable v3
 * marker and confirm both the existing file and its parent on every call.
 */
export async function requireConfirmedQueueProtocol(
  fs: FileSystem,
  protocolPath: string = TASKS_QUEUES_PROTOCOL_FILE,
): Promise<void> {
  const current = await readQueueProtocol(fs, protocolPath);
  requireExactQueueProtocolVersion(current, protocolPath);
  confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: protocolPath });
}
