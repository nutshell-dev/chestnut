/**
 * Phase 2296 Step E: durable delivery attempt/submission records (ATS-owned).
 *
 * Layout per packet:
 *   <packetDir>/attempts/<attemptId>/begin.json
 *   <packetDir>/attempts/<attemptId>/outcome.json
 *   <packetDir>/submission.json
 *
 * These records are evidence, not a second membership authority. The packet is
 * the assignment authority; submission is the durable confirmation that the
 * message was resolved by Messaging. Error projections retain cause chains,
 * AggregateError members and own diagnostic fields without throwing on cycles
 * or non-JSON values, and are never used in place of the business result.
 */

import { z } from 'zod';
import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import { formatErr, sha256Hex } from '../../foundation/node-utils/index.js';
import { deliveryPacketDir, type DeliveryPacket } from './delivery-packet-store.js';
import { requireDurableRecordWrite } from './execution-durability.js';

export const DELIVERY_BEGIN_FILE = 'begin.json' as const;
export const DELIVERY_OUTCOME_FILE = 'outcome.json' as const;
export const DELIVERY_SUBMISSION_FILE = 'submission.json' as const;

export type DeliveryOperation = 'send' | 'ack';

export interface DeliveryBeginRecord {
  readonly version: 1;
  readonly packetId: string;
  readonly packetSha256: string;
  readonly attemptId: string;
  readonly operation: DeliveryOperation;
  readonly startedAt: string;
}

export interface DeliveryOutcomeRecord {
  readonly version: 1;
  readonly packetId: string;
  readonly attemptId: string;
  /** Optional for backward compatibility; new outcomes always carry it. */
  readonly operation?: DeliveryOperation;
  readonly endedAt: string;
  readonly nextAt: string | null;
  readonly result: 'submitted' | 'failed';
  readonly error?: unknown;
}

export interface DeliverySubmissionRecord {
  readonly version: 1;
  readonly packetId: string;
  readonly packetSha256: string;
  readonly attemptId: string;
  readonly submittedAt: string;
}

export type DiagnosticValue =
  | null
  | boolean
  | number
  | string
  | DiagnosticValue[]
  | { [key: string]: DiagnosticValue }
  | { readonly kind: 'undefined' | 'bigint' | 'symbol' | 'function' | 'non_finite'; readonly value?: string }
  | { readonly kind: 'circular'; readonly ref: string };

export interface DeliveryErrorProjection {
  readonly name?: string;
  readonly message: string;
  readonly code?: DiagnosticValue;
  readonly errno?: DiagnosticValue;
  readonly syscall?: DiagnosticValue;
  readonly path?: DiagnosticValue;
  readonly dest?: DiagnosticValue;
  readonly stack?: string;
  readonly cause?: DiagnosticValue | DeliveryErrorProjection;
  readonly errors?: Array<DiagnosticValue | DeliveryErrorProjection>;
  readonly own?: { readonly [key: string]: DiagnosticValue };
}

const BeginSchema = z.object({
  version: z.literal(1),
  packetId: z.string(),
  packetSha256: z.string(),
  attemptId: z.string(),
  operation: z.enum(['send', 'ack']),
  startedAt: z.string(),
}).strict();

const OutcomeSchema = z.object({
  version: z.literal(1),
  packetId: z.string(),
  attemptId: z.string(),
  operation: z.enum(['send', 'ack']).optional(),
  endedAt: z.string(),
  nextAt: z.string().nullable(),
  result: z.enum(['submitted', 'failed']),
  error: z.unknown().optional(),
}).strict();

const SubmissionSchema = z.object({
  version: z.literal(1),
  packetId: z.string(),
  packetSha256: z.string(),
  attemptId: z.string(),
  submittedAt: z.string(),
}).strict();

export function deliveryPacketSha256(packet: DeliveryPacket): string {
  return sha256Hex(JSON.stringify(packet));
}

export function deliveryAttemptDir(packetId: string, attemptId: string): string {
  return `${deliveryPacketDir(packetId)}/attempts/${attemptId}`;
}

export function deliveryBeginPath(packetId: string, attemptId: string): string {
  return `${deliveryAttemptDir(packetId, attemptId)}/${DELIVERY_BEGIN_FILE}`;
}

export function deliveryOutcomePath(packetId: string, attemptId: string): string {
  return `${deliveryAttemptDir(packetId, attemptId)}/${DELIVERY_OUTCOME_FILE}`;
}

export function deliverySubmissionPath(packetId: string): string {
  return `${deliveryPacketDir(packetId)}/${DELIVERY_SUBMISSION_FILE}`;
}

function diagnosticNumberOrString(value: unknown): DiagnosticValue {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return { kind: 'undefined' };
}

function toDiagnosticValue(value: unknown, seen: Map<object, string>, path: string, depth: number): DiagnosticValue {
  if (value === undefined) return { kind: 'undefined' };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : { kind: 'non_finite', value: String(value) };
  }
  if (typeof value === 'bigint') return { kind: 'bigint', value: String(value) };
  if (typeof value === 'symbol' || typeof value === 'function') return { kind: typeof value };
  if (typeof value !== 'object') return { kind: 'undefined' };
  const prior = seen.get(value);
  if (prior !== undefined) return { kind: 'circular', ref: prior };
  if (depth > 6) return { kind: 'circular', ref: path };
  seen.set(value, path);
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => toDiagnosticValue(item, seen, `${path}[${index}]`, depth + 1));
    }
    const out: Record<string, DiagnosticValue> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      out[key] = toDiagnosticValue((value as Record<string, unknown>)[key], seen, `${path}.${key}`, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

const STD_ERROR_KEYS = new Set([
  'name', 'message', 'stack', 'cause', 'errors', 'code', 'errno', 'syscall', 'path', 'dest',
]);

/**
 * Project any thrown value into JSON-safe evidence. Cycles become reference
 * paths; AggregateError members remain in order; own non-standard fields are
 * retained as diagnostics. This function must never throw.
 */
type DiagnosticErrorLike = Error & { code?: unknown; errno?: unknown; syscall?: unknown; path?: unknown; dest?: unknown; errors?: unknown; cause?: unknown };

export function projectDeliveryError(error: unknown, path = 'error'): DeliveryErrorProjection {
  try {
    const seen = new Map<object, string>();
    const build = (value: unknown, currentPath: string, depth: number): DeliveryErrorProjection => {
      if (!(value instanceof Error)) {
        return { message: formatErr(value) };
      }
      if (seen.has(value)) {
        return { message: `[circular error -> ${seen.get(value)!}]` };
      }
      seen.set(value, currentPath);
      try {
        const err = value as DiagnosticErrorLike;
        const own: Record<string, DiagnosticValue> = {};
        for (const key of Object.keys(value)) {
          if (STD_ERROR_KEYS.has(key)) continue;
          own[key] = toDiagnosticValue((value as unknown as Record<string, unknown>)[key], seen, `${currentPath}.${key}`, depth + 1);
        }
        const aggregate = Array.isArray(err.errors)
          ? err.errors.map((item, index) => item instanceof Error
            ? build(item, `${currentPath}.errors[${index}]`, depth + 1)
            : toDiagnosticValue(item, seen, `${currentPath}.errors[${index}]`, depth + 1))
          : undefined;
        return {
          name: err.name,
          message: err.message,
          ...(err.code !== undefined ? { code: diagnosticNumberOrString(err.code) } : {}),
          ...(err.errno !== undefined ? { errno: diagnosticNumberOrString(err.errno) } : {}),
          ...(typeof err.syscall === 'string' ? { syscall: err.syscall } : {}),
          ...(typeof err.path === 'string' ? { path: err.path } : {}),
          ...(typeof (err as unknown as Record<string, unknown>).dest === 'string'
            ? { dest: (err as unknown as Record<string, unknown>).dest as string }
            : {}),
          ...(typeof err.stack === 'string' ? { stack: err.stack } : {}),
          ...(err.cause !== undefined
            ? {
                cause: err.cause instanceof Error
                  ? build(err.cause, `${currentPath}.cause`, depth + 1)
                  : toDiagnosticValue(err.cause, seen, `${currentPath}.cause`, depth + 1),
              }
            : {}),
          ...(aggregate !== undefined ? { errors: aggregate } : {}),
          ...(Object.keys(own).length > 0 ? { own } : {}),
        };
      } finally {
        seen.delete(value);
      }
    };
    return build(error, path, 0);
  } catch (projectionError) {
    return { message: `error projection failed: ${formatErr(projectionError)}` };
  }
}

export async function writeDeliveryBegin(fs: FileSystem, record: DeliveryBeginRecord): Promise<void> {
  await fs.ensureDir(deliveryAttemptDir(record.packetId, record.attemptId));
  const receipt = await fs.writeAtomic(deliveryBeginPath(record.packetId, record.attemptId), JSON.stringify(record));
  requireDurableRecordWrite(
    { kind: 'delivery_attempt', path: deliveryBeginPath(record.packetId, record.attemptId) },
    receipt,
  );
}

export async function writeDeliveryOutcome(fs: FileSystem, record: DeliveryOutcomeRecord): Promise<void> {
  await fs.ensureDir(deliveryAttemptDir(record.packetId, record.attemptId));
  const receipt = await fs.writeAtomic(deliveryOutcomePath(record.packetId, record.attemptId), JSON.stringify(record));
  requireDurableRecordWrite(
    { kind: 'delivery_attempt', path: deliveryOutcomePath(record.packetId, record.attemptId) },
    receipt,
  );
}

export async function writeDeliverySubmission(fs: FileSystem, record: DeliverySubmissionRecord): Promise<void> {
  await fs.ensureDir(deliveryPacketDir(record.packetId));
  const receipt = await fs.writeAtomic(deliverySubmissionPath(record.packetId), JSON.stringify(record));
  requireDurableRecordWrite(
    { kind: 'delivery_submission', path: deliverySubmissionPath(record.packetId) },
    receipt,
  );
}

export type DeliverySubmissionRead =
  | { readonly kind: 'found'; readonly record: DeliverySubmissionRecord }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown'; readonly path: string; readonly reason: string };

export async function readDeliverySubmission(fs: FileSystem, packetId: string): Promise<DeliverySubmissionRead> {
  const path = deliverySubmissionPath(packetId);
  let raw: string;
  try {
    raw = await fs.read(path);
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'absent' };
    return { kind: 'unknown', path, reason: formatErr(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: 'unknown', path, reason: `invalid JSON: ${formatErr(error)}` };
  }
  const decoded = SubmissionSchema.safeParse(parsed);
  if (!decoded.success) {
    return { kind: 'unknown', path, reason: decoded.error.issues.map(i => i.message).join('; ') };
  }
  if (decoded.data.packetId !== packetId) {
    return { kind: 'unknown', path, reason: 'submission packetId mismatch' };
  }
  return { kind: 'found', record: decoded.data };
}

export interface DeliveryAttemptsRead {
  readonly begins: readonly DeliveryBeginRecord[];
  readonly outcomes: readonly DeliveryOutcomeRecord[];
  readonly unknown: readonly { readonly path: string; readonly reason: string }[];
}

export async function readDeliveryAttempts(fs: FileSystem, packetId: string): Promise<DeliveryAttemptsRead> {
  const attemptsDir = `${deliveryPacketDir(packetId)}/attempts`;
  let entries;
  try {
    entries = await fs.list(attemptsDir, { includeDirs: true });
  } catch (error) {
    if (isFileNotFound(error)) return { begins: [], outcomes: [], unknown: [] };
    return { begins: [], outcomes: [], unknown: [{ path: attemptsDir, reason: formatErr(error) }] };
  }

  const begins: DeliveryBeginRecord[] = [];
  const outcomes: DeliveryOutcomeRecord[] = [];
  const unknown: Array<{ path: string; reason: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const attemptId = entry.name;
    const beginPath = deliveryBeginPath(packetId, attemptId);
    try {
      const decoded = BeginSchema.safeParse(JSON.parse(await fs.read(beginPath)));
      if (!decoded.success || decoded.data.packetId !== packetId || decoded.data.attemptId !== attemptId) {
        unknown.push({ path: beginPath, reason: 'invalid begin record' });
      } else {
        begins.push(decoded.data);
      }
    } catch (error) {
      if (!isFileNotFound(error)) unknown.push({ path: beginPath, reason: formatErr(error) });
    }
    const outcomePath = deliveryOutcomePath(packetId, attemptId);
    try {
      const decoded = OutcomeSchema.safeParse(JSON.parse(await fs.read(outcomePath)));
      if (!decoded.success || decoded.data.packetId !== packetId || decoded.data.attemptId !== attemptId) {
        unknown.push({ path: outcomePath, reason: 'invalid outcome record' });
      } else {
        outcomes.push(decoded.data);
      }
    } catch (error) {
      if (!isFileNotFound(error)) unknown.push({ path: outcomePath, reason: formatErr(error) });
    }
  }
  begins.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.attemptId.localeCompare(b.attemptId));
  outcomes.sort((a, b) => a.endedAt.localeCompare(b.endedAt) || a.attemptId.localeCompare(b.attemptId));
  return { begins, outcomes, unknown };
}
