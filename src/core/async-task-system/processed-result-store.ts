/**
 * @module L4.AsyncTaskSystem.ProcessedResultStore
 * Phase 1396 Step L: single-file authoritative store for processed task outcomes.
 *
 * `result-envelope.json` (one atomic write) is the ONLY authority for the final
 * outcome: delivery content, `is_error`, and done/failed terminal classification.
 * `result.txt` remains a rebuildable, non-authoritative CLI/human projection.
 *
 * This module owns the only disk codec: in-memory `ProcessedTaskResult` is
 * camelCase (`isError`); disk JSON is snake_case (`is_error`) via the strict
 * Zod schema below. No other module may parse/serialize the envelope JSON.
 *
 * Read semantics: only `absent` returns undefined. I/O failure, schema
 * corruption, and future schema versions all throw typed errors — callers
 * (recovery) audit and keep the task in running; never default to success.
 */

import { z } from 'zod';
import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import { TASKS_QUEUES_RESULTS_DIR, RESULT_META_FILE, RESULT_ENVELOPE_FILE } from './dirs.js';
import type { JsonValue, ProcessedTaskResult, TaskCompletionResult } from './result-delivery-types.js';
import type { FullTaskId, SubAgentTask, TaskId } from './types.js';
import {
  confirmExistingRecordDurability,
  requireDurableRecordWrite,
} from './execution-durability.js';

/** Authoritative disk schema (snake_case). Strict: unknown keys are corruption. */
export const ProcessedTaskResultSchema = z.object({
  schema_version: z.literal(1),
  content: z.string(),
  is_error: z.boolean(),
  metadata: z.record(z.string()).optional(),
}).strict();

/** Step J legacy intermediate meta (result-meta.json) — read-only, recovery migration only. */
const LegacyResultMetaSchema = z.object({
  schema_version: z.literal(1),
  is_error: z.boolean(),
  metadata: z.record(z.string()).optional(),
}).strict();

/** Envelope file exists but cannot be read (I/O failure). */
export class ProcessedResultReadError extends Error {
  constructor(taskId: string, cause: unknown) {
    super(`processed result envelope unreadable for task ${taskId}: ${formatErr(cause)}`);
    this.name = 'ProcessedResultReadError';
  }
}

/** Envelope file exists but is not valid JSON or violates the strict schema. */
export class ProcessedResultCorruptError extends Error {
  constructor(taskId: string, detail: string) {
    super(`processed result envelope corrupt for task ${taskId}: ${detail}`);
    this.name = 'ProcessedResultCorruptError';
  }
}

/** Envelope was written by a newer schema version — never guess its meaning. */
export class ProcessedResultUnsupportedVersionError extends Error {
  constructor(taskId: string, version: unknown) {
    super(`processed result envelope for task ${taskId} has unsupported schema_version=${String(version)}`);
    this.name = 'ProcessedResultUnsupportedVersionError';
  }
}

/** A different result already owns this task's envelope; never overwrite it. */
export class ProcessedResultConflictError extends Error {
  readonly name = 'ProcessedResultConflictError';

  constructor(readonly taskId: TaskId, readonly candidateJson: string) {
    super(JSON.stringify({
      taskId,
      path: `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`,
      candidate: candidateJson,
    }));
  }
}

/** Semantic equality; metadata insertion order is not part of the value. */
function sameResult(a: ProcessedTaskResult, b: ProcessedTaskResult): boolean {
  if (a.schema_version !== b.schema_version || a.content !== b.content || a.isError !== b.isError) return false;
  if ((a.metadata === undefined) !== (b.metadata === undefined)) return false;
  const keysA = Object.keys(a.metadata ?? {}).sort();
  const keysB = Object.keys(b.metadata ?? {}).sort();
  return keysA.length === keysB.length
    && keysA.every((key, i) => key === keysB[i] && a.metadata?.[key] === b.metadata?.[key]);
}

/** In-memory → disk codec (snake_case). The only envelope serializer. */
function envelopeToDiskJson(result: ProcessedTaskResult): string {
  return JSON.stringify({
    schema_version: 1,
    content: result.content,
    is_error: result.isError,
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
  });
}

export function parseEnvelope(raw: string, taskId: TaskId): ProcessedTaskResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ProcessedResultCorruptError(taskId, `invalid JSON: ${formatErr(err)}`);
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const version = (parsed as { schema_version?: unknown }).schema_version;
    if (typeof version === 'number' && version !== 1) {
      throw new ProcessedResultUnsupportedVersionError(taskId, version);
    }
  }
  const result = ProcessedTaskResultSchema.safeParse(parsed);
  if (!result.success) {
    throw new ProcessedResultCorruptError(taskId, result.error.issues.map(i => i.message).join('; '));
  }
  return {
    schema_version: 1,
    content: result.data.content,
    isError: result.data.is_error,
    ...(result.data.metadata !== undefined ? { metadata: result.data.metadata } : {}),
  };
}

export interface ProcessedResultStore {
  /** Single atomic commit of the final envelope — the only business commit point. */
  commit(taskId: TaskId, result: ProcessedTaskResult): Promise<void>;
  /** absent → undefined; I/O failure / corruption / future version → typed error. */
  read(taskId: TaskId): Promise<ProcessedTaskResult | undefined>;
  /** Rebuildable non-authoritative projection; failure must never rewrite the envelope. */
  projectText(taskId: TaskId, result: ProcessedTaskResult): Promise<void>;
  /**
   * Step J compatibility: combine a strictly-validated `result-meta.json` +
   * `result.txt` pair into a committed envelope. Corrupt/unknown/half-written
   * intermediates are 'indeterminate' — never defaulted to success.
   */
  migrateIntermediate(task: SubAgentTask): Promise<'migrated' | 'absent' | 'indeterminate'>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase 2296 Step C: v2 completion authority codec
//
// The v1 processed-result envelope remains the legacy recovery reader. The v2
// record is a separate, strictly validated document written only by the new
// completion committer. It is never inferred from v1 and v1 is never rewritten
// by this codec (the explicit migration entry owns that conversion).
// ─────────────────────────────────────────────────────────────────────────────

export const TASK_COMPLETION_SCHEMA_VERSION = 2 as const;

export type TaskCompletionTerminal = 'done' | 'failed';
export type TaskCompletionDisposition =
  | 'returned'
  | 'execution_failed'
  | 'cancelled'
  | 'rejected'
  | 'wait_expired';
export type TaskCompletionDelivery = 'inbox' | 'foreground';

export const TASK_COMPLETION_TERMINALS: readonly TaskCompletionTerminal[] = ['done', 'failed'];
export const TASK_COMPLETION_DISPOSITIONS: readonly TaskCompletionDisposition[] = [
  'returned',
  'execution_failed',
  'cancelled',
  'rejected',
  'wait_expired',
];
export const TASK_COMPLETION_DELIVERIES: readonly TaskCompletionDelivery[] = ['inbox', 'foreground'];

export interface TaskCompletionRecordResult {
  readonly content: string;
  readonly is_error: boolean;
  readonly error?: string;
  readonly metadata?: Record<string, JsonValue>;
}

/** D02: the single authoritative completion record persisted at result-envelope.json. */
export interface TaskCompletionRecord {
  readonly schema_version: 2;
  readonly taskId: FullTaskId;
  readonly terminal: TaskCompletionTerminal;
  readonly disposition: TaskCompletionDisposition;
  readonly completedAt: string;
  readonly delivery: TaskCompletionDelivery;
  readonly result: TaskCompletionRecordResult;
}

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(),
  z.boolean(),
  z.number().finite(),
  z.string(),
  z.array(JsonValueSchema),
  z.record(JsonValueSchema),
]));

/** Strict v2 disk schema: unknown fields are corruption, not silently dropped. */
export const TaskCompletionRecordSchema = z.object({
  schema_version: z.literal(TASK_COMPLETION_SCHEMA_VERSION),
  taskId: z.string(),
  terminal: z.enum(['done', 'failed']),
  disposition: z.enum(['returned', 'execution_failed', 'cancelled', 'rejected', 'wait_expired']),
  completedAt: z.string(),
  delivery: z.enum(['inbox', 'foreground']),
  result: z.object({
    content: z.string(),
    is_error: z.boolean(),
    error: z.string().optional(),
    metadata: z.record(JsonValueSchema).optional(),
  }).strict(),
}).strict();

export interface TaskCompletionDiagnostic {
  readonly path: string;
  readonly reason:
    | 'missing'
    | 'non_string'
    | 'non_boolean'
    | 'non_finite_number'
    | 'bigint'
    | 'function'
    | 'symbol'
    | 'undefined_array_element'
    | 'circular_reference'
    | 'non_plain_object'
    | 'unknown_field'
    | 'unsupported_type';
  readonly type?: string;
  readonly detail?: string;
}

export type TaskCompletionValidation =
  | { readonly ok: true; readonly value: TaskCompletionResult }
  | { readonly ok: false; readonly diagnostics: readonly TaskCompletionDiagnostic[] };

const OMIT = Symbol('omit');
type WalkResult = JsonValue | typeof OMIT;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeJson(
  value: unknown,
  path: string,
  seen: Map<object, string>,
  diagnostics: TaskCompletionDiagnostic[],
  inArray: boolean,
): WalkResult {
  if (value === undefined) {
    if (inArray) diagnostics.push({ path, reason: 'undefined_array_element' });
    return OMIT;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;
    diagnostics.push({ path, reason: 'non_finite_number', type: 'number' });
    return OMIT;
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    diagnostics.push({ path, reason: typeof value as 'bigint' | 'function' | 'symbol', type: typeof value });
    return OMIT;
  }
  if (typeof value !== 'object') {
    diagnostics.push({ path, reason: 'unsupported_type', type: typeof value });
    return OMIT;
  }
  const prior = seen.get(value);
  if (prior !== undefined) {
    diagnostics.push({ path, reason: 'circular_reference', type: 'object', detail: `already seen at ${prior}` });
    return OMIT;
  }
  seen.set(value, path);
  try {
    if (Array.isArray(value)) {
      const out: JsonValue[] = [];
      for (let i = 0; i < value.length; i++) {
        const normalized = normalizeJson(value[i], `${path}[${i}]`, seen, diagnostics, true);
        if (normalized !== OMIT) out.push(normalized);
      }
      return out;
    }
    if (!isPlainRecord(value)) {
      const name = (value as { constructor?: { name?: string } }).constructor?.name;
      diagnostics.push({ path, reason: 'non_plain_object', type: name ?? 'object' });
      return OMIT;
    }
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(value)) {
      const normalized = normalizeJson(value[key], `${path}.${key}`, seen, diagnostics, false);
      if (normalized !== OMIT) out[key] = normalized;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Validate and normalize a final result without lossy coercion.
 * Objects may omit optional properties whose value is undefined; array holes,
 * NaN/Infinity, bigint/function/symbol, non-plain objects and cycles are
 * rejected with the offending field path. No `String()`/`JSON.stringify`
 * fallback is used for the result content.
 */
export function validateTaskCompletionResult(result: unknown): TaskCompletionValidation {
  const diagnostics: TaskCompletionDiagnostic[] = [];
  if (!isPlainRecord(result)) {
    return {
      ok: false,
      diagnostics: [{ path: '$', reason: 'non_plain_object', type: Array.isArray(result) ? 'array' : typeof result }],
    };
  }
  const allowed = new Set(['content', 'isError', 'error', 'metadata']);
  for (const key of Object.keys(result)) {
    if (!allowed.has(key)) diagnostics.push({ path: `$.${key}`, reason: 'unknown_field' });
  }
  if (typeof result.content !== 'string') {
    diagnostics.push({ path: '$.content', reason: result.content === undefined ? 'missing' : 'non_string', type: typeof result.content });
  }
  if (typeof result.isError !== 'boolean') {
    diagnostics.push({ path: '$.isError', reason: result.isError === undefined ? 'missing' : 'non_boolean', type: typeof result.isError });
  }
  if (result.error !== undefined && typeof result.error !== 'string') {
    diagnostics.push({ path: '$.error', reason: 'non_string', type: typeof result.error });
  }

  let metadata: Record<string, JsonValue> | undefined;
  if (result.metadata !== undefined) {
    if (!isPlainRecord(result.metadata)) {
      diagnostics.push({ path: '$.metadata', reason: 'non_plain_object', type: Array.isArray(result.metadata) ? 'array' : typeof result.metadata });
    } else {
      const seen = new Map<object, string>();
      const normalized = normalizeJson(result.metadata, '$.metadata', seen, diagnostics, false);
      if (normalized !== OMIT) metadata = normalized as Record<string, JsonValue>;
    }
  }

  if (diagnostics.length > 0) return { ok: false, diagnostics };
  return {
    ok: true,
    value: {
      content: result.content as string,
      isError: result.isError as boolean,
      ...(typeof result.error === 'string' ? { error: result.error } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    },
  };
}

/** Deterministic JSON used only for semantic equality, never as a lossy result codec. */
function canonicalJson(value: JsonValue): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/**
 * Same authority comparison: completedAt is intentionally excluded so a retry
 * does not fabricate a conflict just because it observed a new clock value.
 * taskId identity is checked separately by the reader/committer.
 */
export function sameTaskCompletionAuthority(a: TaskCompletionRecord, b: TaskCompletionRecord): boolean {
  if (a.terminal !== b.terminal || a.disposition !== b.disposition || a.delivery !== b.delivery) return false;
  return canonicalJson(a.result as unknown as JsonValue) === canonicalJson(b.result as unknown as JsonValue);
}

export function completionEnvelopePath(taskId: TaskId | string): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`;
}

export function serializeTaskCompletionRecord(record: TaskCompletionRecord): string {
  return JSON.stringify(record);
}

/**
 * Pure read: never fsyncs, migrates, or treats the record's existence as proof
 * that the task directory is terminal (queries combine both facts themselves).
 * ENOENT → undefined; IO/corruption/future version → typed error.
 */
export async function readTaskCompletionRecord(
  fs: FileSystem,
  taskId: TaskId | string,
): Promise<TaskCompletionRecord | undefined> {
  const path = completionEnvelopePath(taskId);
  let raw: string;
  try {
    raw = await fs.read(path);
  } catch (err) {
    if (isFileNotFound(err)) return undefined;
    throw new ProcessedResultReadError(String(taskId), err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ProcessedResultCorruptError(String(taskId), `invalid JSON: ${formatErr(err)}`);
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const version = (parsed as { schema_version?: unknown }).schema_version;
    if (version === 1) {
      parseEnvelope(raw, taskId as TaskId); // validate historical bytes; malformed v1 is still unknown
      return undefined;
    }
    if (typeof version === 'number' && version !== TASK_COMPLETION_SCHEMA_VERSION) {
      throw new ProcessedResultUnsupportedVersionError(String(taskId), version);
    }
  }
  const decoded = TaskCompletionRecordSchema.safeParse(parsed);
  if (!decoded.success) {
    throw new ProcessedResultCorruptError(String(taskId), decoded.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  if (decoded.data.taskId !== String(taskId)) {
    throw new ProcessedResultCorruptError(
      String(taskId),
      `identity mismatch: record taskId=${decoded.data.taskId}`,
    );
  }
  return {
    schema_version: 2,
    taskId: decoded.data.taskId as FullTaskId,
    terminal: decoded.data.terminal,
    disposition: decoded.data.disposition,
    completedAt: decoded.data.completedAt,
    delivery: decoded.data.delivery,
    result: {
      content: decoded.data.result.content,
      is_error: decoded.data.result.is_error,
      ...(decoded.data.result.error !== undefined ? { error: decoded.data.result.error } : {}),
      ...(decoded.data.result.metadata !== undefined ? { metadata: decoded.data.result.metadata } : {}),
    },
  };
}

/** Write the v2 authority without overwriting anything; caller decides idempotency/conflict. */
export async function writeTaskCompletionRecord(
  fs: FileSystem,
  record: TaskCompletionRecord,
): Promise<Awaited<ReturnType<FileSystem['writeAtomic']>>> {
  const dir = `${TASKS_QUEUES_RESULTS_DIR}/${record.taskId}`;
  await fs.ensureDir(dir);
  return fs.writeAtomic(completionEnvelopePath(record.taskId), serializeTaskCompletionRecord(record));
}

/** Confirm an already visible v2 record (file + parent directory). */
export function confirmTaskCompletionDurability(fs: FileSystem, taskId: TaskId | string): void {
  confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: completionEnvelopePath(taskId) });
}

/**
 * Persist a conflict/invalid candidate next to the authority without ever
 * overwriting the authority. Best effort: the returned path is evidence only.
 */
export async function persistTaskCompletionCandidate(
  fs: FileSystem,
  taskId: TaskId | string,
  kind: 'conflict' | 'invalid',
  payload: unknown,
): Promise<string | undefined> {
  const dir = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}`;
  const path = `${dir}/completion-${kind}-${newUuid()}.json`;
  try {
    await fs.ensureDir(dir);
    await fs.writeAtomic(path, JSON.stringify(payload, null, 2));
    return path;
  } catch {
    // silent: candidate evidence is best-effort; the caller keeps the typed
    // receipt/error and never treats the missing candidate as completion.
    return undefined;
  }
}

export function createProcessedResultStore(fs: FileSystem): ProcessedResultStore {
  const resultDir = (taskId: TaskId): string => `${TASKS_QUEUES_RESULTS_DIR}/${taskId}`;
  const envelopePath = (taskId: TaskId): string => `${resultDir(taskId)}/${RESULT_ENVELOPE_FILE}`;

  async function read(taskId: TaskId): Promise<ProcessedTaskResult | undefined> {
    let raw: string;
    try {
      raw = await fs.read(envelopePath(taskId));
    } catch (err) {
      if (isFileNotFound(err)) return undefined;
      throw new ProcessedResultReadError(taskId, err);
    }
    const parsed = parseEnvelope(raw, taskId);
    // A merely visible envelope authorizes nothing until the file and parent
    // directory are confirmed. Durability errors pass through unwrapped so the
    // stage/receipt/cause evidence survives.
    confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: envelopePath(taskId) });
    return parsed;
  }

  async function commit(taskId: TaskId, result: ProcessedTaskResult): Promise<void> {
    // Read (and confirm) any existing authority first. Same semantics is a
    // no-op; a different result is a typed conflict and the old bytes stay.
    const current = await read(taskId);
    if (current !== undefined) {
      if (!sameResult(current, result)) {
        throw new ProcessedResultConflictError(taskId, envelopeToDiskJson(result));
      }
      return;
    }
    await fs.ensureDir(resultDir(taskId));
    requireDurableRecordWrite(
      { kind: 'result_envelope', path: envelopePath(taskId) },
      await fs.writeAtomic(envelopePath(taskId), envelopeToDiskJson(result)),
    );
  }

  return {
    commit,

    read,

    async projectText(taskId: TaskId, result: ProcessedTaskResult): Promise<void> {
      await fs.writeAtomic(`${resultDir(taskId)}/result.txt`, result.content);
    },

    async migrateIntermediate(task: SubAgentTask): Promise<'migrated' | 'absent' | 'indeterminate'> {
      const dir = resultDir(task.id);
      let metaRaw: string;
      try {
        metaRaw = await fs.read(`${dir}/${RESULT_META_FILE}`);
      } catch (err) {
        // silent: absent meta is the normal non-Step-J case; unreadable meta is
        // surfaced to the caller as 'indeterminate', which recovery audits.
        if (isFileNotFound(err)) return 'absent'; // no Step J intermediate (bare legacy result.txt is not ours)
        return 'indeterminate';
      }
      let metaParsed: unknown;
      try {
        metaParsed = JSON.parse(metaRaw);
      } catch {
        // silent: unparseable meta is surfaced as 'indeterminate'; recovery audits it.
        return 'indeterminate';
      }
      if (typeof metaParsed === 'object' && metaParsed !== null) {
        const version = (metaParsed as { schema_version?: unknown }).schema_version;
        if (typeof version === 'number' && version !== 1) return 'indeterminate';
      }
      const meta = LegacyResultMetaSchema.safeParse(metaParsed);
      if (!meta.success) return 'indeterminate';
      let content: string;
      try {
        content = await fs.read(`${dir}/result.txt`);
      } catch {
        // silent: meta without text means content is unknowable — surfaced as
        // 'indeterminate' (never guessed); recovery audits it.
        return 'indeterminate';
      }
      await commit(task.id, {
        schema_version: 1,
        content,
        isError: meta.data.is_error,
        ...(meta.data.metadata !== undefined ? { metadata: meta.data.metadata } : {}),
      });
      return 'migrated';
    },
  };
}
