/**
 * @module L4.AsyncTaskSystem.CompletionSubmission
 * Phase 2302 Step R2A: ATS-private durable completion input.
 *
 * `completion-submission.json` is the complete input a completion owner took
 * over before its first await. It is not a second terminal authority: the
 * result envelope remains the only completed authority. Reading unknown is
 * never treated as absence.
 */

import { hostPath, posixPath } from '../../foundation/fs/index.js';
import { z } from 'zod';
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import { TASKS_QUEUES_RESULTS_DIR } from './dirs.js';
import { confirmExistingRecordDurability, requireDurableRecordWrite } from './execution-durability.js';
import {
  TaskCompletionRecordSchema,
  validateTaskCompletionResult,
  type TaskCompletionRecord,
} from './processed-result-store.js';
import type { TaskCompletionResult } from './result-delivery-types.js';
import { buildRecord, type TaskCompletionCommitOptions } from './completion-commit.js';
import { readFullTaskId, type SubAgentTask, type ToolTask } from './types.js';
import { validateTaskShape } from './task-corrupt-helpers.js';
import { requireConfirmedQueueProtocol } from './queue-protocol.js';

export const COMPLETION_SUBMISSION_FILE = 'completion-submission.json' as const;

const submissionSchema = z.object({
  schema_version: z.literal(1),
  kind: z.literal('ats_completion_submission'),
  taskId: z.string(),
  task: z.unknown(),
  result: z.unknown(),
  options: z.object({
    terminal: z.enum(['done', 'failed']),
    disposition: z.enum(['returned', 'execution_failed', 'cancelled', 'rejected', 'wait_expired']),
    delivery: z.enum(['inbox', 'foreground']),
  }).strict(),
  completedAt: z.string().min(1),
  processingToken: z.string().min(1).optional(),
  record: TaskCompletionRecordSchema,
}).strict();

export interface CompletionSubmission {
  readonly schema_version: 1;
  readonly kind: 'ats_completion_submission';
  readonly taskId: string;
  readonly task: SubAgentTask | ToolTask;
  readonly result: TaskCompletionResult;
  readonly options: TaskCompletionCommitOptions;
  readonly completedAt: string;
  readonly processingToken?: string;
  readonly record: TaskCompletionRecord;
}

export type CompletionSubmissionRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly submission: CompletionSubmission; readonly path: string }
  | { readonly kind: 'unknown'; readonly path: string; readonly reason: string; readonly error?: unknown };

export type CompletionSubmissionPublish =
  | { readonly kind: 'created'; readonly submission: CompletionSubmission; readonly path: string }
  | { readonly kind: 'existing'; readonly submission: CompletionSubmission; readonly path: string }
  | { readonly kind: 'conflict'; readonly existing: CompletionSubmission; readonly candidate: CompletionSubmission; readonly path: string }
  | { readonly kind: 'unknown'; readonly path: string; readonly reason: string; readonly error?: unknown };

function isTerminalDispositionValid(terminal: 'done' | 'failed', disposition: string): boolean {
  return disposition === 'returned' ? terminal === 'done' : terminal === 'failed';
}

export function completionSubmissionPath(taskId: string): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${COMPLETION_SUBMISSION_FILE}`;
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'EEXIST';
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function unknownSubmission(path: string, reason: string, error?: unknown): CompletionSubmissionRead {
  return { kind: 'unknown', path, reason, ...(error !== undefined ? { error } : {}) };
}

function parseSubmission(raw: string, taskId: string, path: string): CompletionSubmissionRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return unknownSubmission(path, `completion submission is not JSON: ${formatErr(error)}`, error);
  }
  const result = submissionSchema.safeParse(parsed);
  if (!result.success) {
    return unknownSubmission(path, `completion submission schema mismatch: ${formatErr(result.error)}`, result.error);
  }
  const submission = result.data;
  if (submission.taskId !== taskId || submission.record.taskId !== taskId) {
    return unknownSubmission(path, 'completion submission task identity does not match its path');
  }
  if (!isTerminalDispositionValid(submission.record.terminal, submission.record.disposition)) {
    return unknownSubmission(path, 'completion submission terminal/disposition mismatch');
  }
  const fullId = readFullTaskId(String((submission.task as { id?: unknown }).id));
  if (fullId === undefined || String((submission.task as { id?: unknown }).id) !== taskId
      || !validateTaskShape(submission.task)) {
    return unknownSubmission(path, 'completion submission contains an invalid task snapshot');
  }
  const resultValidation = validateTaskCompletionResult(submission.result);
  if (!resultValidation.ok) {
    return unknownSubmission(path, `completion submission result is invalid: ${resultValidation.diagnostics.map(d => `${d.path}:${d.reason}`).join('; ')}`);
  }
  const built = buildRecord(fullId, resultValidation.value, submission.options, submission.completedAt);
  if (!built.ok) {
    return unknownSubmission(path, `completion submission options are invalid: ${built.diagnostics.map(d => `${d.path}:${d.reason}`).join('; ')}`);
  }
  if (submission.completedAt !== submission.record.completedAt
      || canonicalJson(built.record) !== canonicalJson(submission.record)) {
    return unknownSubmission(path, 'completion submission result/options/record are not self-consistent');
  }
  return { kind: 'ok', submission: submission as unknown as CompletionSubmission, path };
}

/** Pure read: ENOENT is absent; EIO/EACCES/bad schema are typed unknown. */
export async function readCompletionSubmission(
  fs: Pick<FileSystem, 'read'>,
  taskId: string,
): Promise<CompletionSubmissionRead> {
  const path = completionSubmissionPath(taskId);
  let raw: string;
  try {
    raw = await fs.read(path);
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'absent' };
    return { kind: 'unknown', path, reason: `completion submission unreadable: ${formatErr(error)}`, error };
  }
  return parseSubmission(raw, taskId, path);
}

function sameSubmission(left: CompletionSubmission, right: CompletionSubmission): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

/** Confirm a visible submission without creating or replacing any bytes. */
export function confirmCompletionSubmission(fs: FileSystem, taskId: string): void {
  confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: completionSubmissionPath(taskId) });
}

/**
 * First complete submission is immutable. An existing identical submission is
 * only confirmed (file + parent); a different one keeps the original bytes and
 * reports a conflict. Never overwrites.
 */
export async function publishCompletionSubmission(
  fs: FileSystem,
  candidate: CompletionSubmission,
): Promise<CompletionSubmissionPublish> {
  // This low-level entry is also directly callable; owner-level checks are not
  // a substitute for enforcing exact durable v3 admission at the write itself.
  await requireConfirmedQueueProtocol(fs);
  const recordPath = completionSubmissionPath(candidate.taskId);
  const existing = await readCompletionSubmission(fs, candidate.taskId);
  if (existing.kind === 'unknown') {
    return { kind: 'unknown', path: recordPath, reason: existing.reason, ...(existing.error !== undefined ? { error: existing.error } : {}) };
  }
  if (existing.kind === 'ok') {
    if (sameSubmission(existing.submission, candidate)) {
      confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: recordPath });
      return { kind: 'existing', submission: existing.submission, path: recordPath };
    }
    return { kind: 'conflict', existing: existing.submission, candidate, path: recordPath };
  }

  const location = { kind: 'result_envelope' as const, path: recordPath };
  const directory = posixPath.dirname(recordPath);
  await fs.ensureDir(directory);
  const stagingPath = hostPath.join(directory, `.${COMPLETION_SUBMISSION_FILE}.staging-${newUuid()}`);
  try {
    const staged = await fs.writeAtomic(stagingPath, JSON.stringify(candidate, null, 2));
    requireDurableRecordWrite(location, staged);
    try {
      fs.linkExclusiveSync(stagingPath, recordPath);
    } catch (error) {
      if (!isEexist(error)) throw error;
      const winner = await readCompletionSubmission(fs, candidate.taskId);
      if (winner.kind === 'ok' && sameSubmission(winner.submission, candidate)) {
        confirmExistingRecordDurability(fs, location);
        return { kind: 'existing', submission: winner.submission, path: recordPath };
      }
      if (winner.kind === 'unknown') return { kind: 'unknown', path: recordPath, reason: winner.reason, ...(winner.error !== undefined ? { error: winner.error } : {}) };
      if (winner.kind === 'absent') return { kind: 'unknown', path: recordPath, reason: 'submission raced to a non-visible state' };
      return { kind: 'conflict', existing: winner.submission, candidate, path: recordPath };
    }
    requireDurableRecordWrite(location, { kind: 'durable' });
    confirmExistingRecordDurability(fs, location);
    return { kind: 'created', submission: candidate, path: recordPath };
  } catch (error) {
    return { kind: 'unknown', path: recordPath, reason: `completion submission publish failed: ${formatErr(error)}`, error };
  } finally {
    await fs.delete(stagingPath).catch(() => { /* silent: staging has no authority */ });
  }
}

export function buildCompletionSubmission(input: {
  readonly task: SubAgentTask | ToolTask;
  readonly result: TaskCompletionResult;
  readonly options: { readonly terminal: 'done' | 'failed'; readonly disposition: 'returned' | 'execution_failed' | 'cancelled' | 'rejected' | 'wait_expired'; readonly delivery: 'inbox' | 'foreground' };
  readonly completedAt: string;
  readonly processingToken?: string;
  readonly record: TaskCompletionRecord;
}): CompletionSubmission {
  return {
    schema_version: 1,
    kind: 'ats_completion_submission',
    taskId: String(input.task.id),
    task: input.task,
    result: input.result,
    options: input.options,
    completedAt: input.completedAt,
    ...(input.processingToken !== undefined ? { processingToken: input.processingToken } : {}),
    record: input.record,
  };
}
