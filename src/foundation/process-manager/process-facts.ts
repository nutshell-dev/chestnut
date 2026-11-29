import {
  captureOwnedProcessRef,
  decodeProcessRef,
  encodeProcessEvidence,
  inspectProcessRef as inspectL1ProcessRef,
  terminateProcessRef as terminateL1ProcessRef,
  type ProcessEvidence,
  type ProcessRef,
  type ProcessRefCapture,
  type ProcessRefDecode,
  type ProcessRefObservation,
  type ProcessTerminationOptions,
  type ProcessTerminationOutcome,
} from '../process-exec/index.js';
import { isFileNotFound } from '../fs/index.js';
import type { ProcessPidRecord } from './types.js';
import type { ProcessManagerContext } from './types.js';

export type PersistentProcessFact = Pick<
  ProcessPidRecord,
  'pid' | 'start_time' | 'process_ref'
>;

function isPidRecord(value: unknown): value is ProcessPidRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<ProcessPidRecord>;
  return record.schema_version === 1
    && typeof record.generation_id === 'string' && record.generation_id.length > 0
    && typeof record.pid === 'number' && Number.isSafeInteger(record.pid) && record.pid > 0
    && (record.process_ref === undefined || typeof record.process_ref === 'string')
    && (record.start_time === undefined || typeof record.start_time === 'string')
    && typeof record.created_at === 'string';
}

/**
 * Phase 2280 E01: read one persisted PID fact without collapsing read/parse/shape
 * failures into "absent". Only a provable ENOENT is `missing`; every other
 * failure is delivered with structured evidence and its original source.
 */
export type PersistentPidFactRead =
  | { readonly kind: 'ok'; readonly record: ProcessPidRecord }
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'failed';
      readonly source: string;
      readonly stage: 'read' | 'parse' | 'shape';
      readonly evidence: ProcessEvidence;
    };

export function readPersistentPidFact(
  ctx: ProcessManagerContext,
  filePath: string,
): PersistentPidFactRead {
  let raw: string;
  try {
    raw = ctx.fs.readSync(filePath);
  } catch (error) {
    // silent: every non-ENOENT read failure is encoded into the returned evidence.
    if (isFileNotFound(error)) return { kind: 'missing' };
    return {
      kind: 'failed',
      source: filePath,
      stage: 'read',
      evidence: encodeProcessEvidence(Date.now(), [{
        operation: 'persistent_pid_fact', outcome: 'read_failed', source: filePath, error,
      }]),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // silent: the parse failure is encoded into the returned evidence.
    return {
      kind: 'failed',
      source: filePath,
      stage: 'parse',
      evidence: encodeProcessEvidence(Date.now(), [{
        operation: 'persistent_pid_fact', outcome: 'parse_failed', source: filePath, error,
      }]),
    };
  }
  if (!isPidRecord(parsed)) {
    return {
      kind: 'failed',
      source: filePath,
      stage: 'shape',
      evidence: encodeProcessEvidence(Date.now(), [{
        operation: 'persistent_pid_fact', outcome: 'shape_mismatch', source: filePath, value: parsed,
      }]),
    };
  }
  return { kind: 'ok', record: parsed };
}

/** The only PM-side persistent identity decode, including the legacy v0 adapter. */
export function decodeProcessFact(record: PersistentProcessFact): ProcessRefDecode {
  return decodeProcessRef(record.process_ref ?? {
    version: 0,
    pid: record.pid,
    ...(record.start_time !== undefined ? { startTime: record.start_time } : {}),
  });
}

function decodedFailure(decoded: Exclude<ProcessRefDecode, { kind: 'decoded' }>): ProcessRefObservation {
  return {
    kind: 'unknown',
    reason: decoded.kind === 'unsupported_version' ? 'unsupported' : 'identity_unverifiable',
    evidence: decoded.evidence,
  };
}

export function inspectProcessRefValue(
  ctx: ProcessManagerContext,
  ref: ProcessRef,
): ProcessRefObservation {
  const decoded = decodeProcessRef(ref);
  if (decoded.kind !== 'decoded') return decodedFailure(decoded);
  return (ctx.inspectProcessRef ?? inspectL1ProcessRef)(decoded.value);
}

/** Decode and inspect one persistent fact without exposing its JSON internals. */
export function observeProcessFact(
  ctx: ProcessManagerContext,
  record: PersistentProcessFact,
): ProcessRefObservation {
  const decoded = decodeProcessFact(record);
  if (decoded.kind !== 'decoded') return decodedFailure(decoded);
  return (ctx.inspectProcessRef ?? inspectL1ProcessRef)(decoded.value);
}

export function captureProcessFactRef(
  ctx: ProcessManagerContext,
  pid: number,
): ProcessRefCapture {
  return (ctx.captureProcessRef ?? captureOwnedProcessRef)(pid);
}

/** PM supplies timing policy; L1 owns identity checks, signals and settle evidence. */
export function terminateProcessFact(
  ctx: ProcessManagerContext,
  record: PersistentProcessFact,
  options: ProcessTerminationOptions,
): Promise<ProcessTerminationOutcome> {
  const decoded = decodeProcessFact(record);
  if (decoded.kind !== 'decoded') {
    return Promise.resolve({
      kind: 'indeterminate',
      stage: 'observe',
      error: decoded,
      termSent: false,
      killSent: false,
      evidence: decoded.evidence,
    });
  }
  if (ctx.terminateProcessRef !== undefined) {
    return ctx.terminateProcessRef(decoded.value, options);
  }
  return terminateL1ProcessRef(decoded.value, options, {
    signal: ctx.kill,
    inspect: ctx.inspectProcessRef,
  });
}
