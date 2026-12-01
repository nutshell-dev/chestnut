/**
 * ATS-owned execution-context resume intent. This record authorizes exactly one
 * idempotent owner resume; it contains no access declaration or owner policy.
 */

import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import {
  confirmExistingRecordDurability,
  requireDurableRecordWrite,
  type ExecutionRecordLocation,
} from './execution-durability.js';

export const EXECUTION_RESUME_INTENT_FILE = 'execution-resume-intent.json' as const;

export interface ExecutionResumeIntent {
  readonly schema_version: 1;
  readonly taskId: string;
  readonly runId: string;
  readonly resultDir: string;
  readonly previousAttemptId: string;
  readonly reason: 'execution_context';
  readonly createdAtMs: number;
}

export interface ExecutionResumeIntentQuery {
  readonly taskId: string;
  readonly runId: string;
  readonly resultDir: string;
}

export type ExecutionResumeIntentLoad =
  | { readonly kind: 'ok'; readonly intent: ExecutionResumeIntent }
  | { readonly kind: 'corrupt'; readonly reason: string };

export class ExecutionResumeIntentError extends Error {
  readonly name = 'ExecutionResumeIntentError';

  constructor(readonly code: 'corrupt' | 'conflict', message: string) {
    super(message);
  }
}

function intentPath(resultDir: string): string {
  return `${resultDir}/${EXECUTION_RESUME_INTENT_FILE}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeIntent(value: unknown, query: ExecutionResumeIntentQuery): ExecutionResumeIntent {
  if (!isRecord(value)) throw new Error('intent is not an object');
  const expectedKeys = [
    'schema_version', 'taskId', 'runId', 'resultDir', 'previousAttemptId', 'reason', 'createdAtMs',
  ];
  const actualKeys = Object.keys(value).sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify([...expectedKeys].sort())) {
    throw new Error('intent keys do not match schema_version 1');
  }
  if (value.schema_version !== 1 || value.taskId !== query.taskId || value.runId !== query.runId
      || value.resultDir !== query.resultDir || value.reason !== 'execution_context'
      || typeof value.previousAttemptId !== 'string' || value.previousAttemptId.length === 0
      || typeof value.createdAtMs !== 'number' || !Number.isSafeInteger(value.createdAtMs)
      || value.createdAtMs < 0) {
    throw new Error('intent identity or field validation failed');
  }
  return {
    schema_version: 1,
    taskId: query.taskId,
    runId: query.runId,
    resultDir: query.resultDir,
    previousAttemptId: value.previousAttemptId,
    reason: 'execution_context',
    createdAtMs: value.createdAtMs,
  };
}

export async function loadExecutionResumeIntent(
  fs: FileSystem,
  query: ExecutionResumeIntentQuery,
): Promise<ExecutionResumeIntentLoad | undefined> {
  const recordPath = intentPath(query.resultDir);
  if (!(await fs.exists(recordPath))) return undefined;
  let raw: string;
  try {
    raw = await fs.read(recordPath);
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw error;
  }
  try {
    return { kind: 'ok', intent: decodeIntent(JSON.parse(raw), query) };
  } catch (error) {
    return { kind: 'corrupt', reason: formatErr(error) };
  }
}

function sameResumeBasis(left: ExecutionResumeIntent, right: ExecutionResumeIntent): boolean {
  return left.schema_version === right.schema_version && left.taskId === right.taskId
    && left.runId === right.runId && left.resultDir === right.resultDir
    && left.previousAttemptId === right.previousAttemptId && left.reason === right.reason;
}

/** Persist before pending migration. A different previous attempt is never overwritten. */
export async function persistExecutionResumeIntent(
  fs: FileSystem,
  intent: ExecutionResumeIntent,
): Promise<ExecutionResumeIntent> {
  // Validate the in-memory writer through the same strict decoder used on restart.
  decodeIntent(intent, intent);
  const existing = await loadExecutionResumeIntent(fs, intent);
  if (existing?.kind === 'corrupt') {
    throw new ExecutionResumeIntentError('corrupt', `execution resume intent for ${intent.taskId} is corrupt: ${existing.reason}`);
  }
  const location: ExecutionRecordLocation = {
    kind: 'resume_intent',
    path: intentPath(intent.resultDir),
  };
  if (existing?.kind === 'ok') {
    if (!sameResumeBasis(existing.intent, intent)) {
      throw new ExecutionResumeIntentError(
        'conflict',
        `execution resume intent for ${intent.taskId} already names ${existing.intent.previousAttemptId}, not ${intent.previousAttemptId}`,
      );
    }
    // Readable is not durable. Reconfirm the existing bytes without rewriting
    // them, preserving createdAtMs and the original write's bytes.
    confirmExistingRecordDurability(fs, location);
    return existing.intent;
  }
  requireDurableRecordWrite(
    location,
    await fs.writeAtomic(location.path, JSON.stringify(intent, null, 2)),
  );
  return intent;
}

export async function clearExecutionResumeIntent(fs: FileSystem, resultDir: string): Promise<void> {
  try {
    await fs.delete(intentPath(resultDir));
  } catch (error) {
    if (!isFileNotFound(error)) throw error;
  }
}
