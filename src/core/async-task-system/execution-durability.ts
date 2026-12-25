/**
 * Phase 2286 Step B: ATS-private durability gate for execution recovery records.
 *
 * These records authorize only ATS-owned recovery actions. The gate does not
 * interpret task or permission semantics; it turns the existing FileSystem
 * `AtomicWriteResult` contract and `syncSync` capability into one observable
 * failure boundary for callers that would otherwise treat a committed-but-
 * unconfirmed rename or a merely readable record as durable.
 */

import { posixPath } from '../../foundation/fs/index.js';
import type { AtomicWriteResult, FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';

export type ExecutionRecordKind =
  | 'resume_intent'
  | 'execution_link'
  | 'execution_exit'
  | 'post_process_input'
  | 'result_envelope'
  | 'sent_marker'
  | 'task_file'
  | 'task_dir'
  | 'delivery_packet'
  | 'delivery_result'
  | 'delivery_attempt'
  | 'delivery_submission';

export interface ExecutionRecordLocation {
  readonly kind: ExecutionRecordKind;
  readonly path: string;
}

type ExecutionRecordDurabilityStage = 'write_receipt' | 'sync_file' | 'sync_parent';

interface ExecutionRecordErrorDiagnostic {
  readonly name?: string;
  readonly message: string;
  readonly code?: unknown;
  readonly errno?: unknown;
  readonly syscall?: unknown;
  readonly path?: unknown;
  readonly dest?: unknown;
  readonly stack?: string;
}

function diagnosticFromCause(cause: unknown): ExecutionRecordErrorDiagnostic {
  if (!(cause instanceof Error)) return { message: formatErr(cause) };
  const error = cause as NodeJS.ErrnoException;
  const record = cause as unknown as Record<string, unknown>;
  const fields = ['code', 'errno', 'syscall', 'path', 'dest'] as const;
  return {
    name: error.name,
    message: error.message,
    ...(fields.reduce<Record<string, unknown>>((acc, field) => {
      if (record[field] !== undefined) acc[field] = record[field];
      return acc;
    }, {})),
    ...(error.stack !== undefined ? { stack: error.stack } : {}),
  };
}

export class ExecutionRecordDurabilityError extends Error {
  readonly name = 'ExecutionRecordDurabilityError';

  constructor(
    readonly location: ExecutionRecordLocation,
    readonly stage: ExecutionRecordDurabilityStage,
    readonly receipt: AtomicWriteResult | undefined,
    cause: unknown,
  ) {
    super(JSON.stringify({
      recordKind: location.kind,
      recordPath: location.path,
      stage,
      ...(receipt !== undefined ? { receiptKind: receipt.kind } : {}),
      error: diagnosticFromCause(cause),
    }), { cause });
  }
}

/**
 * A receipt is usable only when the atomic write reported fully durable.
 * Legacy/narrow callers may return no receipt at all; that is an explicit
 * durability failure, never an unchecked property access.
 */
export function requireDurableRecordWrite(
  location: ExecutionRecordLocation,
  receipt: AtomicWriteResult | undefined,
): void {
  const candidate = receipt as Partial<AtomicWriteResult> | undefined;
  if (candidate === undefined || candidate === null || typeof candidate !== 'object'
      || (candidate.kind !== 'durable'
        && candidate.kind !== 'committed_platform_limited'
        && candidate.kind !== 'committed_durability_unknown')) {
    throw new ExecutionRecordDurabilityError(
      location,
      'write_receipt',
      undefined,
      new Error('writeAtomic returned no AtomicWriteResult receipt'),
    );
  }
  const validated = candidate as AtomicWriteResult;
  if (validated.kind !== 'durable') {
    throw new ExecutionRecordDurabilityError(location, 'write_receipt', validated, validated.error);
  }
}

/**
 * Confirm an already visible record by syncing the file and then its parent
 * directory. No write is attempted: a committed-but-unconfirmed rename must
 * not be overwritten merely because the record is readable.
 */
export function confirmExistingRecordDurability(
  fs: FileSystem,
  location: ExecutionRecordLocation,
): void {
  try {
    fs.syncSync(location.path);
  } catch (cause) {
    throw new ExecutionRecordDurabilityError(location, 'sync_file', undefined, cause);
  }
  try {
    fs.syncSync(posixPath.dirname(location.path));
  } catch (cause) {
    throw new ExecutionRecordDurabilityError(location, 'sync_parent', undefined, cause);
  }
}
