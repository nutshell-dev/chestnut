/**
 * Phase 2284 F2: ATS-owned, non-terminal execution-context notifications.
 *
 * The persisted intent precedes the inbox call. The receipt records Messaging
 * acceptance only; it is not a durability or exactly-once claim. A restart may
 * therefore deliver the same stable message id again when no receipt was saved.
 */

import { isFileNotFound, type AtomicWriteResult, type FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr, sha256Hex } from '../../foundation/node-utils/index.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';
import { TASKS_QUEUES_RESULTS_DIR } from './dirs.js';
import type {
  ExecutionContextNoticeInbox,
  SubAgentTask,
  TaskExecutionIdentity,
} from './types.js';
export type { ExecutionContextNoticeInbox } from './types.js';

export const EXECUTION_CONTEXT_NOTICE_FILE = 'execution-context-notice.json' as const;
export const EXECUTION_CONTEXT_NOTICE_ARCHIVE_DIR = 'execution-context-notices' as const;

export interface ExecutionContextBlockedNotice {
  readonly code: string;
  readonly content: string;
  readonly evidenceRef: string;
  readonly execution: TaskExecutionIdentity;
}

export interface ExecutionContextNoticeFailure {
  readonly stage: 'inbox' | 'receipt';
  readonly error: string;
  readonly atMs: number;
}

export interface ExecutionContextNotice {
  readonly schema_version: 1;
  readonly taskId: string;
  readonly attemptId: string;
  readonly evidenceRef: string;
  readonly code: string;
  readonly messageId: string;
  readonly content: string;
  /** First intent timestamp, reused verbatim by every retry. */
  readonly timestamp: string;
  readonly receipt?: { readonly kind: 'accepted'; readonly atMs: number };
  readonly lastFailure?: ExecutionContextNoticeFailure;
}

export interface ExecutionContextNoticeDeps {
  readonly fs: FileSystem;
  readonly auditWriter: AuditLog;
  readonly selfInbox?: ExecutionContextNoticeInbox;
  /** Test seam only; production uses the wall clock. */
  readonly now?: () => number;
}

export type ExecutionContextNoticeResult = 'accepted' | 'already_accepted' | 'failed';

export class ExecutionContextNoticeError extends Error {
  readonly name = 'ExecutionContextNoticeError';

  constructor(readonly code: 'corrupt' | 'conflict', message: string) {
    super(message);
  }
}

interface LoadedNotice {
  readonly notice: ExecutionContextNotice;
  readonly raw: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  if (keys.some(key => !allowed.has(key)) || required.some(key => !Object.hasOwn(value, key))) {
    throw new Error('notice keys do not match schema_version 1');
  }
}

function validAtMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function executionContextNoticeMessageId(taskId: string, attemptId: string, code: string): string {
  return `execution-context-${sha256Hex(JSON.stringify([taskId, attemptId, code]))}`;
}

function decodeNotice(value: unknown, taskId: string): ExecutionContextNotice {
  if (!isRecord(value)) throw new Error('notice is not an object');
  exactKeys(
    value,
    ['schema_version', 'taskId', 'attemptId', 'evidenceRef', 'code', 'messageId', 'content', 'timestamp'],
    ['receipt', 'lastFailure'],
  );
  if (value.schema_version !== 1 || value.taskId !== taskId
      || typeof value.attemptId !== 'string' || value.attemptId.length === 0
      || typeof value.evidenceRef !== 'string' || value.evidenceRef.length === 0
      || typeof value.code !== 'string' || value.code.length === 0
      || typeof value.messageId !== 'string'
      || value.messageId !== executionContextNoticeMessageId(taskId, value.attemptId, value.code)
      || typeof value.content !== 'string' || value.content.length === 0
      || typeof value.timestamp !== 'string' || !Number.isFinite(Date.parse(value.timestamp))) {
    throw new Error('notice identity or field validation failed');
  }
  let receipt: ExecutionContextNotice['receipt'];
  if (value.receipt !== undefined) {
    if (!isRecord(value.receipt)) throw new Error('notice receipt is not an object');
    exactKeys(value.receipt, ['kind', 'atMs']);
    if (value.receipt.kind !== 'accepted' || !validAtMs(value.receipt.atMs)) {
      throw new Error('notice receipt validation failed');
    }
    receipt = { kind: 'accepted', atMs: value.receipt.atMs };
  }
  let lastFailure: ExecutionContextNoticeFailure | undefined;
  if (value.lastFailure !== undefined) {
    if (!isRecord(value.lastFailure)) throw new Error('notice failure is not an object');
    exactKeys(value.lastFailure, ['stage', 'error', 'atMs']);
    if ((value.lastFailure.stage !== 'inbox' && value.lastFailure.stage !== 'receipt')
        || typeof value.lastFailure.error !== 'string' || value.lastFailure.error.length === 0
        || !validAtMs(value.lastFailure.atMs)) {
      throw new Error('notice failure validation failed');
    }
    lastFailure = { stage: value.lastFailure.stage, error: value.lastFailure.error, atMs: value.lastFailure.atMs };
  }
  return {
    schema_version: 1,
    taskId,
    attemptId: value.attemptId,
    evidenceRef: value.evidenceRef,
    code: value.code,
    messageId: value.messageId,
    content: value.content,
    timestamp: value.timestamp,
    ...(receipt !== undefined ? { receipt } : {}),
    ...(lastFailure !== undefined ? { lastFailure } : {}),
  };
}

function noticePath(task: SubAgentTask): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${task.id}/${EXECUTION_CONTEXT_NOTICE_FILE}`;
}

function encodeNotice(notice: ExecutionContextNotice): string {
  return JSON.stringify(notice, null, 2);
}

async function readActiveNotice(fs: FileSystem, task: SubAgentTask): Promise<LoadedNotice | undefined> {
  let raw: string;
  try {
    raw = await fs.read(noticePath(task));
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw error;
  }
  return { raw, notice: decodeNotice(JSON.parse(raw), String(task.id)) };
}

function sameIntent(left: ExecutionContextNotice, right: ExecutionContextNotice): boolean {
  return left.schema_version === right.schema_version && left.taskId === right.taskId
    && left.attemptId === right.attemptId && left.evidenceRef === right.evidenceRef
    && left.code === right.code && left.messageId === right.messageId && left.content === right.content;
}

async function writeExclusivePreserving(path: string, raw: string, fs: FileSystem): Promise<void> {
  try {
    await fs.writeExclusive(path, raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (await fs.read(path) !== raw) {
      throw new ExecutionContextNoticeError('conflict', `notice archive already contains different evidence: ${path}`);
    }
  }
}

async function preserveConflict(fs: FileSystem, task: SubAgentTask, incoming: ExecutionContextNotice): Promise<void> {
  const raw = encodeNotice(incoming);
  const conflictPath = `${TASKS_QUEUES_RESULTS_DIR}/${task.id}/${EXECUTION_CONTEXT_NOTICE_ARCHIVE_DIR}/conflict-${incoming.messageId}-${sha256Hex(raw)}.json`;
  await writeExclusivePreserving(conflictPath, raw, fs);
}

function archivePath(task: SubAgentTask, notice: ExecutionContextNotice): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${task.id}/${EXECUTION_CONTEXT_NOTICE_ARCHIVE_DIR}/${notice.messageId}.json`;
}

async function readArchivedNotice(
  fs: FileSystem,
  task: SubAgentTask,
  incoming: ExecutionContextNotice,
): Promise<LoadedNotice | undefined> {
  let raw: string;
  try {
    raw = await fs.read(archivePath(task, incoming));
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw error;
  }
  const notice = decodeNotice(JSON.parse(raw), String(task.id));
  if (notice.attemptId !== incoming.attemptId || !sameIntent(notice, incoming)) {
    throw new ExecutionContextNoticeError('conflict', `archived notice identity conflicts for ${task.id}/${incoming.attemptId}`);
  }
  return { raw, notice };
}

async function deleteRedundantArchive(fs: FileSystem, task: SubAgentTask, notice: ExecutionContextNotice): Promise<void> {
  const path = archivePath(task, notice);
  let raw: string;
  try {
    raw = await fs.read(path);
  } catch (error) {
    if (isFileNotFound(error)) return;
    throw error;
  }
  const archived = decodeNotice(JSON.parse(raw), String(task.id));
  if (!sameIntent(archived, notice)) {
    throw new ExecutionContextNoticeError('conflict', `active and archived notices differ for ${task.id}/${notice.attemptId}`);
  }
  await fs.delete(path);
}

async function archiveActiveNotice(fs: FileSystem, task: SubAgentTask, active: LoadedNotice): Promise<void> {
  await writeExclusivePreserving(archivePath(task, active.notice), active.raw, fs);
  // The no-replace archive copy is complete before the active name is released.
  await fs.delete(noticePath(task));
}

function auditColumns(task: SubAgentTask, notice: ExecutionContextNotice): string[] {
  return [`taskId=${task.id}`, `attemptId=${notice.attemptId}`, `messageId=${notice.messageId}`];
}

function auditDurability(
  auditWriter: AuditLog,
  event: string,
  result: AtomicWriteResult,
  columns: readonly string[],
): void {
  if (result.kind === 'durable') return;
  auditWriter.write(event, ...columns, `durability=${result.kind}`, `error=${formatErr(result.error)}`);
}

async function writeNotice(
  deps: ExecutionContextNoticeDeps,
  task: SubAgentTask,
  notice: ExecutionContextNotice,
  successEvent: string,
  failureEvent: string,
): Promise<AtomicWriteResult> {
  // Validate every write through the restart decoder before publishing it.
  decodeNotice(notice, String(task.id));
  try {
    const result = await deps.fs.writeAtomic(noticePath(task), encodeNotice(notice));
    auditDurability(deps.auditWriter, failureEvent, result, auditColumns(task, notice));
    deps.auditWriter.write(successEvent, ...auditColumns(task, notice));
    return result;
  } catch (error) {
    deps.auditWriter.write(
      failureEvent,
      ...auditColumns(task, notice),
      `error=${formatErr(error)}`,
    );
    throw error;
  }
}

async function prepareNotice(
  deps: ExecutionContextNoticeDeps,
  task: SubAgentTask,
  incoming: ExecutionContextNotice,
): Promise<ExecutionContextNotice> {
  let active: LoadedNotice | undefined;
  try {
    active = await readActiveNotice(deps.fs, task);
  } catch (error) {
    // Neither malformed nor unreadable historical evidence is ever overwritten.
    await preserveConflict(deps.fs, task, incoming);
    throw new ExecutionContextNoticeError('corrupt', `cannot read execution-context notice for ${task.id}: ${formatErr(error)}`);
  }
  if (active?.notice.attemptId === incoming.attemptId) {
    if (!sameIntent(active.notice, incoming)) {
      await preserveConflict(deps.fs, task, incoming);
      throw new ExecutionContextNoticeError(
        'conflict',
        `execution-context notice for ${task.id}/${incoming.attemptId} conflicts with the persisted intent`,
      );
    }
    // A crash may have restored the active record before removing its redundant
    // archive. The active record is the complete later state, including receipt.
    await deleteRedundantArchive(deps.fs, task, active.notice);
    return active.notice;
  }

  // Never resurrect an archived attempt without checking its receipt. This also
  // makes a delayed retry for an older attempt stop after its original receipt.
  const archived = await readArchivedNotice(deps.fs, task, incoming);
  if (archived?.notice.receipt !== undefined) return archived.notice;
  if (active !== undefined) await archiveActiveNotice(deps.fs, task, active);
  const restored = archived?.notice ?? incoming;
  await writeNotice(
    deps,
    task,
    restored,
    TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_INTENT_PERSISTED,
    TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_INTENT_FAILED,
  );
  if (archived !== undefined) await deleteRedundantArchive(deps.fs, task, archived.notice);
  return restored;
}

async function retainFailure(
  deps: ExecutionContextNoticeDeps,
  task: SubAgentTask,
  notice: ExecutionContextNotice,
  failure: ExecutionContextNoticeFailure,
): Promise<void> {
  try {
    await writeNotice(
      deps,
      task,
      { ...notice, lastFailure: failure },
      TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_INTENT_PERSISTED,
      TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_INTENT_FAILED,
    );
  } catch {
    // The original intent remains untouched; writeNotice already retained the
    // secondary persistence error in audit. The original stage failure remains
    // visible in its own delivery/receipt audit event.
  }
}

/**
 * Deliver one owner-confirmed blocked fact. This function never changes queue
 * state and never calls start/resume, a result processor, or final delivery.
 */
export async function deliverExecutionContextNotice(
  deps: ExecutionContextNoticeDeps,
  task: SubAgentTask,
  blocked: ExecutionContextBlockedNotice,
): Promise<ExecutionContextNoticeResult> {
  const now = deps.now ?? Date.now;
  const incoming: ExecutionContextNotice = {
    schema_version: 1,
    taskId: String(task.id),
    attemptId: blocked.execution.attemptId,
    evidenceRef: blocked.evidenceRef,
    code: blocked.code,
    messageId: executionContextNoticeMessageId(String(task.id), blocked.execution.attemptId, blocked.code),
    content: blocked.content,
    timestamp: new Date(now()).toISOString(),
  };
  let notice: ExecutionContextNotice;
  try {
    notice = await prepareNotice(deps, task, incoming);
  } catch (error) {
    deps.auditWriter.write(
      TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_INTENT_FAILED,
      `taskId=${task.id}`,
      `attemptId=${blocked.execution.attemptId}`,
      `messageId=${incoming.messageId}`,
      `error=${formatErr(error)}`,
    );
    return 'failed';
  }
  if (notice.receipt !== undefined) return 'already_accepted';

  try {
    if (deps.selfInbox === undefined) throw new Error('self inbox is not configured');
    await deps.selfInbox.write({
      id: notice.messageId,
      type: 'task_execution_blocked',
      from: 'system',
      to: task.parentClawId,
      content: notice.content,
      priority: 'normal',
      timestamp: notice.timestamp,
      metadata: {
        taskId: String(task.id),
        attemptId: notice.attemptId,
        evidenceRef: notice.evidenceRef,
        status: 'blocked',
      },
    }, undefined, { dedupeByMessageId: true });
  } catch (error) {
    const reason = formatErr(error);
    deps.auditWriter.write(
      TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_DELIVERY_FAILED,
      ...auditColumns(task, notice),
      `error=${reason}`,
    );
    await retainFailure(deps, task, notice, { stage: 'inbox', error: reason, atMs: now() });
    return 'failed';
  }
  // void means accepted by Messaging, not durable and not consumed.
  deps.auditWriter.write(TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_DELIVERED, ...auditColumns(task, notice));

  const receipt = { kind: 'accepted' as const, atMs: now() };
  try {
    await writeNotice(
      deps,
      task,
      { ...notice, receipt },
      TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_RECEIPT_PERSISTED,
      TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_RECEIPT_FAILED,
    );
  } catch (error) {
    await retainFailure(deps, task, notice, { stage: 'receipt', error: formatErr(error), atMs: now() });
    return 'failed';
  }
  return 'accepted';
}
