/**
 * Phase 2296 Step C: the single commit point for a task's final result + terminal.
 *
 * Ordering (D02/D03):
 *   1. validate + build the v2 record (never coerce non-JSON results);
 *   2. read the existing authority — same value is idempotent (completedAt
 *      frozen), a different value is a conflict with the old bytes preserved;
 *   3. persist the record and require a durable receipt;
 *   4. move the task to done/failed (content already safe on disk);
 *   5. explicitly sync target file and both directories; a sync/rename failure
 *      returns `pending_confirmation` with the actually observed queue, never
 *      a rolled-back claim of still-running.
 *
 * The commit never sends a message and never decides task terminal from
 * `is_error`; the producer supplies terminal/disposition/delivery explicitly.
 * It is intentionally not wired into producers in this step.
 *
 * The mutation queue serializes the whole transition per task; disk records are
 * the recovery authority, not this in-memory handle.
 */

import { posixPath } from '../../foundation/fs/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from './dirs.js';
import type { TaskCompletionResult } from './result-delivery-types.js';
import type { FullTaskId, SubAgentTask, ToolTask } from './types.js';
import { readFullTaskId } from './types.js';
import {
  confirmTaskCompletionDurability,
  persistTaskCompletionCandidate,
  readTaskCompletionRecord,
  sameTaskCompletionAuthority,
  TaskCompletionRecordSchema,
  writeTaskCompletionRecord,
  type TaskCompletionDelivery,
  type TaskCompletionDiagnostic,
  type TaskCompletionDisposition,
  type TaskCompletionRecord,
  type TaskCompletionTerminal,
  validateTaskCompletionResult,
} from './processed-result-store.js';
import { ExecutionRecordDurabilityError } from './execution-durability.js';
import { TaskMutationQueue } from './task-mutation-queue.js';

export type TaskCompletionQueueState = 'pending' | 'running' | 'done' | 'failed' | 'absent' | 'unknown';

export interface TaskCompletionCommitOptions {
  readonly terminal: TaskCompletionTerminal;
  readonly disposition: TaskCompletionDisposition;
  readonly delivery: TaskCompletionDelivery;
}

export type CompletionCommitStage =
  | 'task_identity'
  | 'read_existing'
  | 'confirm_existing'
  | 'write_envelope'
  | 'confirm_envelope'
  | 'locate_task'
  | 'move_task'
  | 'sync_target_file'
  | 'sync_source_dir'
  | 'sync_target_dir';

interface ReceiptObservation {
  readonly observedQueue: TaskCompletionQueueState;
  readonly observedTerminal: 'done' | 'failed' | null;
}

export type CompletionCommitReceipt =
  | (ReceiptObservation & {
      readonly kind: 'committed';
      readonly record: TaskCompletionRecord;
      readonly observedQueue: 'done' | 'failed';
      readonly confirmed: true;
    })
  | (ReceiptObservation & {
      readonly kind: 'pending_confirmation';
      readonly record?: TaskCompletionRecord;
      readonly stage: CompletionCommitStage;
      readonly error: unknown;
      readonly confirmationPending: true;
    })
  | (ReceiptObservation & {
      readonly kind: 'conflict';
      readonly existing?: TaskCompletionRecord;
      readonly candidate: TaskCompletionRecord;
      readonly candidatePath?: string;
      readonly error: unknown;
    })
  | (ReceiptObservation & {
      readonly kind: 'invalid_result';
      readonly diagnostics: readonly TaskCompletionDiagnostic[];
      readonly stage: CompletionCommitStage;
      readonly candidatePath?: string;
      readonly error: unknown;
    });

export interface TaskCompletionCommitterDeps {
  readonly fs: FileSystem;
  /** Defaults to a process-local queue; production shares one instance. */
  readonly mutationQueue?: TaskMutationQueue;
  readonly auditWriter?: AuditLog;
  /** Clock injection for deterministic completedAt tests. */
  readonly now?: () => string;
}

export interface TaskCompletionCommitter {
  /** ATS-internal: caller already owns the shared task mutation queue. */
  commitTaskCompletionLocked(
    task: SubAgentTask | ToolTask,
    finalResult: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
  ): Promise<CompletionCommitReceipt>;
  commitTaskCompletion(
    task: SubAgentTask | ToolTask,
    finalResult: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
  ): Promise<CompletionCommitReceipt>;
  /** Step R2A: commit an already validated, fixed candidate under the caller's lock. */
  commitPreparedLocked(
    task: SubAgentTask | ToolTask,
    record: TaskCompletionRecord,
  ): Promise<CompletionCommitReceipt>;
}

interface LocatedTask {
  readonly queue: TaskCompletionQueueState;
  readonly path?: string;
  readonly activePaths: readonly string[];
  readonly terminalPaths: readonly string[];
}

const UNKNOWN_OBSERVATION: ReceiptObservation = { observedQueue: 'unknown', observedTerminal: null };
const ABSENT_OBSERVATION: ReceiptObservation = { observedQueue: 'absent', observedTerminal: null };

async function locateTask(fs: FileSystem, taskId: FullTaskId): Promise<LocatedTask> {
  const candidates = [
    { queue: 'pending' as const, dir: TASKS_QUEUES_PENDING_DIR },
    { queue: 'running' as const, dir: TASKS_QUEUES_RUNNING_DIR },
    { queue: 'done' as const, dir: TASKS_QUEUES_DONE_DIR },
    { queue: 'failed' as const, dir: TASKS_QUEUES_FAILED_DIR },
  ];
  const present: Array<{ queue: 'pending' | 'running' | 'done' | 'failed'; path: string }> = [];
  for (const candidate of candidates) {
    const taskPath = `${candidate.dir}/${taskId}.json`;
    if (await fs.exists(taskPath)) present.push({ queue: candidate.queue, path: taskPath });
  }
  const activePaths = present.filter(p => p.queue === 'pending' || p.queue === 'running');
  const terminalPaths = present.filter(p => p.queue === 'done' || p.queue === 'failed');
  if (present.length === 0) return { queue: 'absent', activePaths: [], terminalPaths: [] };
  if (present.length > 1) {
    return { queue: 'unknown', activePaths: activePaths.map(p => p.path), terminalPaths: terminalPaths.map(p => p.path) };
  }
  return { queue: present[0].queue, path: present[0].path, activePaths: [], terminalPaths: [] };
}

function observationOf(located: LocatedTask): ReceiptObservation {
  switch (located.queue) {
    case 'done':
    case 'failed':
      return { observedQueue: located.queue, observedTerminal: located.queue };
    case 'pending':
    case 'running':
      return { observedQueue: located.queue, observedTerminal: null };
    case 'absent':
      return ABSENT_OBSERVATION;
    default:
      return { observedQueue: 'unknown', observedTerminal: null };
  }
}

function isTerminalDispositionValid(terminal: TaskCompletionTerminal, disposition: TaskCompletionDisposition): boolean {
  // D01: returned is a completed tool call; every failure disposition is failed.
  return disposition === 'returned' ? terminal === 'done' : terminal === 'failed';
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function validatePreparedRecord(
  taskId: FullTaskId,
  finalResult: TaskCompletionResult,
  options: TaskCompletionCommitOptions,
  preparedRecord: TaskCompletionRecord,
): ReturnType<typeof buildRecord> {
  const decoded = TaskCompletionRecordSchema.safeParse(preparedRecord);
  if (!decoded.success) {
    return { ok: false, diagnostics: [{ path: '$.record', reason: 'unsupported_type', detail: formatErr(decoded.error) }] };
  }
  const built = buildRecord(taskId, finalResult, options, preparedRecord.completedAt);
  if (!built.ok) return built;
  if (canonicalJson(built.record) !== canonicalJson(decoded.data)) {
    return { ok: false, diagnostics: [{ path: '$.record', reason: 'unsupported_type', detail: 'prepared record does not match task/result/options/completedAt' }] };
  }
  return { ok: true, record: preparedRecord };
}

export function buildRecord(
  taskId: FullTaskId,
  finalResult: TaskCompletionResult,
  options: TaskCompletionCommitOptions,
  completedAt: string,
):
  | { readonly ok: true; readonly record: TaskCompletionRecord }
  | { readonly ok: false; readonly diagnostics: readonly TaskCompletionDiagnostic[] } {
  const validated = validateTaskCompletionResult(finalResult);
  if (!validated.ok) return { ok: false, diagnostics: validated.diagnostics };
  if (!isTerminalDispositionValid(options.terminal, options.disposition)) {
    return {
      ok: false,
      diagnostics: [{
        path: '$.disposition',
        reason: 'unsupported_type',
        detail: `disposition ${options.disposition} is not valid for terminal ${options.terminal}`,
      }],
    };
  }
  const result = validated.value;
  return {
    ok: true,
    record: {
      schema_version: 2,
      taskId,
      terminal: options.terminal,
      disposition: options.disposition,
      completedAt,
      delivery: options.delivery,
      result: {
        content: result.content,
        is_error: result.isError,
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
      },
    },
  };
}

function moveTargetDir(terminal: TaskCompletionTerminal): string {
  return terminal === 'done' ? TASKS_QUEUES_DONE_DIR : TASKS_QUEUES_FAILED_DIR;
}

interface SyncMoveFailure {
  readonly stage: CompletionCommitStage;
  readonly error: unknown;
}

function syncMove(fs: FileSystem, targetPath: string, sourcePath: string): SyncMoveFailure | undefined {
  const stages: Array<{ stage: CompletionCommitStage; path: string }> = [
    { stage: 'sync_target_file', path: targetPath },
    { stage: 'sync_source_dir', path: posixPath.dirname(sourcePath) },
    { stage: 'sync_target_dir', path: posixPath.dirname(targetPath) },
  ];
  for (const step of stages) {
    try {
      fs.syncSync(step.path);
    } catch (error) {
      // silent: the original sync failure is returned in the typed receipt.
      return { stage: step.stage, error };
    }
  }
  return undefined;
}

export function createTaskCompletionCommitter(deps: TaskCompletionCommitterDeps): TaskCompletionCommitter {
  const { fs } = deps;
  const queue = deps.mutationQueue ?? new TaskMutationQueue();
  const now = deps.now ?? (() => new Date().toISOString());

  return {
    commitTaskCompletion(task, finalResult, options) {
      return queue.run(String(task.id), () => commitLocked(task, finalResult, options));
    },
    commitTaskCompletionLocked: commitLocked,
    commitPreparedLocked: (task, record) => commitLocked(task, {
      content: record.result.content,
      isError: record.result.is_error,
      ...(record.result.error !== undefined ? { error: record.result.error } : {}),
      ...(record.result.metadata !== undefined ? { metadata: record.result.metadata } : {}),
    }, {
      terminal: record.terminal,
      disposition: record.disposition,
      delivery: record.delivery,
    }, record),
  };

  async function commitLocked(
    task: SubAgentTask | ToolTask,
    finalResult: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
    preparedRecord?: TaskCompletionRecord,
  ): Promise<CompletionCommitReceipt> {
      const taskId = readFullTaskId(String(task.id));
      if (taskId === undefined) {
        return {
          ...UNKNOWN_OBSERVATION,
          kind: 'invalid_result',
          stage: 'task_identity',
          diagnostics: [{ path: '$.taskId', reason: 'non_string', type: 'invalid_full_task_id' }],
          error: new Error(`completion requires a full UUID task id, got ${String(task.id)}`),
        };
      }
      if (task.completionProtocol !== undefined && task.completionProtocol !== 2) {
        return {
          ...UNKNOWN_OBSERVATION,
          kind: 'invalid_result',
          stage: 'task_identity',
          diagnostics: [{ path: '$.completionProtocol', reason: 'unsupported_type', type: 'completionProtocol' }],
          error: new Error(`task ${taskId} has unsupported completionProtocol=${String(task.completionProtocol)}`),
        };
      }
      if (task.deliveryMode !== undefined && task.deliveryMode !== options.delivery) {
        return {
          ...UNKNOWN_OBSERVATION,
          kind: 'invalid_result',
          stage: 'task_identity',
          diagnostics: [{ path: '$.delivery', reason: 'unsupported_type', detail: `task deliveryMode=${task.deliveryMode}` }],
          error: new Error(`completion delivery ${options.delivery} does not match task deliveryMode ${task.deliveryMode}`),
        };
      }

      {
        // A prepared record is a fixed candidate, never trusted merely because
        // its TypeScript shape looks right. Rebuild from the same completedAt
        // and require exact task/result/options/record consistency.
        const built = preparedRecord !== undefined
          ? validatePreparedRecord(taskId, finalResult, options, preparedRecord)
          : buildRecord(taskId, finalResult, options, now());
        if (!built.ok) {
          const located = await locateTask(fs, taskId);
          const candidatePath = await persistTaskCompletionCandidate(fs, taskId, 'invalid', {
            schema_version: 2,
            taskId,
            terminal: options.terminal,
            disposition: options.disposition,
            delivery: options.delivery,
            diagnostics: built.diagnostics,
          });
          return {
            ...observationOf(located),
            kind: 'invalid_result',
            stage: 'task_identity',
            diagnostics: built.diagnostics,
            ...(candidatePath !== undefined ? { candidatePath } : {}),
            error: new Error(`final result is not serializable as a v2 completion record: ${built.diagnostics.map(d => `${d.path}:${d.reason}`).join('; ')}`),
          };
        }
        const candidate = built.record;

        // 1. Existing authority wins. A visible-but-unconfirmed same record is
        //    retried (pending_confirmation); a different one is a conflict and
        //    the candidate is preserved as evidence.
        let existing: TaskCompletionRecord | undefined;
        try {
          existing = await readTaskCompletionRecord(fs, taskId);
        } catch (error) {
          const located = await locateTask(fs, taskId);
          const candidatePath = await persistTaskCompletionCandidate(fs, taskId, 'conflict', {
            schema_version: 2,
            taskId,
            existingError: formatErr(error),
            candidate,
            candidatePathHint: 'candidate',
          });
          return {
            ...observationOf(located),
            kind: 'conflict',
            candidate,
            ...(candidatePath !== undefined ? { candidatePath } : {}),
            error,
          };
        }

        if (existing !== undefined) {
          if (!sameTaskCompletionAuthority(existing, candidate)) {
            const located = await locateTask(fs, taskId);
            const candidatePath = await persistTaskCompletionCandidate(fs, taskId, 'conflict', {
              schema_version: 2,
              taskId,
              existing,
              candidate,
            });
            return {
              ...observationOf(located),
              kind: 'conflict',
              existing,
              candidate,
              ...(candidatePath !== undefined ? { candidatePath } : {}),
              error: new Error(`completion conflict for task ${taskId}: existing authority differs from candidate`),
            };
          }
          try {
            confirmTaskCompletionDurability(fs, taskId);
          } catch (error) {
            // silent: the original confirmation error is returned in the receipt.
            const located = await locateTask(fs, taskId);
            return {
              ...observationOf(located),
              kind: 'pending_confirmation',
              record: existing,
              stage: 'confirm_existing',
              error,
              confirmationPending: true,
            };
          }
          return advance(existing);
        }

        // 2. Establish the lifecycle source before publishing authority: an
        //    absent/ambiguous/legacy-terminal task must not gain a fabricated
        //    v2 record merely because a caller claimed completion.
        const pre = await locateTask(fs, taskId);
        if (pre.queue === 'absent') {
          return {
            ...ABSENT_OBSERVATION,
            kind: 'pending_confirmation',
            stage: 'locate_task',
            error: new Error(`task ${taskId} is absent from all queue directories`),
            confirmationPending: true,
          };
        }
        if (pre.queue === 'unknown' || pre.activePaths.length > 1 || pre.terminalPaths.length > 0) {
          const candidatePath = await persistTaskCompletionCandidate(fs, taskId, 'conflict', {
            schema_version: 2,
            taskId,
            candidate,
            activePaths: pre.activePaths,
            terminalPaths: pre.terminalPaths,
          });
          return {
            ...observationOf(pre),
            kind: 'conflict',
            candidate,
            ...(candidatePath !== undefined ? { candidatePath } : {}),
            error: new Error(`task ${taskId} has ambiguous lifecycle directories: ${[...pre.activePaths, ...pre.terminalPaths].join(', ')}`),
          };
        }
        if (pre.queue === 'done' || pre.queue === 'failed') {
          const candidatePath = await persistTaskCompletionCandidate(fs, taskId, 'conflict', {
            schema_version: 2,
            taskId,
            candidate,
            observedQueue: pre.queue,
          });
          return {
            ...observationOf(pre),
            kind: 'conflict',
            candidate,
            ...(candidatePath !== undefined ? { candidatePath } : {}),
            error: new Error(`task ${taskId} is already terminal (${pre.queue}) without a v2 completion record`),
          };
        }

        // 3. Persist authority, then move the task directory.
        let receipt;
        try {
          receipt = await writeTaskCompletionRecord(fs, candidate);
        } catch (error) {
          // silent: the original write error is returned in the receipt.
          const located = await locateTask(fs, taskId);
          return {
            ...observationOf(located),
            kind: 'pending_confirmation',
            stage: 'write_envelope',
            error,
            confirmationPending: true,
          };
        }
        if (receipt?.kind !== 'durable') {
          const located = await locateTask(fs, taskId);
          return {
            ...observationOf(located),
            kind: 'pending_confirmation',
            record: candidate,
            stage: 'write_envelope',
            error: receipt?.error ?? new Error(`completion envelope write receipt is ${receipt?.kind ?? "missing"}`),
            confirmationPending: true,
          };
        }
        try {
          confirmTaskCompletionDurability(fs, taskId);
        } catch (error) {
          // silent: the original confirmation error is returned in the receipt.
          const located = await locateTask(fs, taskId);
          return {
            ...observationOf(located),
            kind: 'pending_confirmation',
            record: candidate,
            stage: 'confirm_envelope',
            error,
            confirmationPending: true,
          };
        }

        // 4. Only now advance the lifecycle directory.
        return advance(candidate);
      }
  }

  async function advance(record: TaskCompletionRecord): Promise<CompletionCommitReceipt> {
    const taskId = record.taskId;
    const located = await locateTask(fs, taskId);
    if (located.queue === 'done' || located.queue === 'failed') {
      if (located.queue === record.terminal) {
        return { ...observationOf(located), kind: 'committed', record, observedQueue: located.queue, confirmed: true };
      }
      const candidatePath = await persistTaskCompletionCandidate(fs, taskId, 'conflict', {
        schema_version: 2,
        taskId,
        existing: record,
        observedQueue: located.queue,
      });
      return {
        ...observationOf(located),
        kind: 'conflict',
        existing: record,
        candidate: record,
        ...(candidatePath !== undefined ? { candidatePath } : {}),
        error: new Error(`task ${taskId} is already ${located.queue}, requested ${record.terminal}`),
      };
    }
    if (located.queue === 'unknown' || located.activePaths.length > 1 || located.terminalPaths.length > 0) {
      const candidatePath = await persistTaskCompletionCandidate(fs, taskId, 'conflict', {
        schema_version: 2,
        taskId,
        existing: record,
        activePaths: located.activePaths,
        terminalPaths: located.terminalPaths,
      });
      return {
        ...observationOf(located),
        kind: 'conflict',
        existing: record,
        candidate: record,
        ...(candidatePath !== undefined ? { candidatePath } : {}),
        error: new Error(`task ${taskId} has ambiguous lifecycle directories: ${[...located.activePaths, ...located.terminalPaths].join(', ')}`),
      };
    }
    if (located.queue === 'absent' || located.path === undefined) {
      return {
        ...ABSENT_OBSERVATION,
        kind: 'pending_confirmation',
        record,
        stage: 'locate_task',
        error: new Error(`task ${taskId} is absent from all queue directories`),
        confirmationPending: true,
      };
    }

    const sourcePath = located.path;
    const targetDir = moveTargetDir(record.terminal);
    const targetPath = `${targetDir}/${taskId}.json`;
    try {
      await fs.move(sourcePath, targetPath);
    } catch (error) {
      // silent: the original move error is returned in the receipt.
      // move has no receipt: observe the actual directory before claiming a state.
      const observed = await locateTask(fs, taskId);
      if (observed.queue === record.terminal) {
        const failedSync = syncMove(fs, targetPath, sourcePath);
        if (failedSync !== undefined) {
          return {
            ...observationOf(observed),
            kind: 'pending_confirmation',
            record,
            stage: failedSync.stage,
            error,
            confirmationPending: true,
          };
        }
        return { ...observationOf(observed), kind: 'committed', record, observedQueue: record.terminal, confirmed: true };
      }
      return {
        ...observationOf(observed),
        kind: 'pending_confirmation',
        record,
        stage: 'move_task',
        error,
        confirmationPending: true,
      };
    }

    const syncFailure = syncMove(fs, targetPath, sourcePath);
    if (syncFailure !== undefined) {
      const observed = await locateTask(fs, taskId);
      return {
        ...observationOf(observed),
        kind: 'pending_confirmation',
        record,
        stage: syncFailure.stage,
        error: new ExecutionRecordDurabilityError(
          { kind: syncFailure.stage === 'sync_target_file' ? 'task_file' : 'task_dir', path: syncFailure.stage === 'sync_target_file' ? targetPath : posixPath.dirname(targetPath) },
          syncFailure.stage === 'sync_target_file' ? 'sync_file' : 'sync_parent',
          undefined,
          syncFailure.error,
        ),
        confirmationPending: true,
      };
    }
    return { observedQueue: record.terminal, observedTerminal: record.terminal, kind: 'committed', record, confirmed: true };
  }
}
