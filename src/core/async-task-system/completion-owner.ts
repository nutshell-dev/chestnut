/** ATS owns completion submission, recoverable pending work and packet publication. */
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { buildRecord, createTaskCompletionCommitter, type CompletionCommitReceipt, type TaskCompletionCommitOptions } from './completion-commit.js';
import { readTaskCompletionRecord, sameTaskCompletionAuthority, persistTaskCompletionCandidate, type TaskCompletionRecord } from './processed-result-store.js';
import { createDeliveryPacketPreparer } from './delivery-packet-store.js';
import { TaskMutationQueue } from './task-mutation-queue.js';
import { TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR, TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_RESULTS_DIR } from './dirs.js';
import type { TaskCompletionResult } from './result-delivery-types.js';
import { readFullTaskId, type SubAgentTask, type ToolTask, type TaskDeliveryDriverLifecycle } from './types.js';
import { completeMigrationReceipt, readLegacySubmission } from './completion-migration.js';
import { validateTaskShape } from './task-corrupt-helpers.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';

type AnyTask = SubAgentTask | ToolTask;
export interface CompletionOwnerObservation {
  readonly unsafe: readonly string[];
  readonly recoverable: readonly string[];
}
export interface InternalTaskCompletionOwner {
  complete(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt>;
  /** Caller already holds the shared mutation queue; never acquires it again. */
  completeLocked(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt>;
  initialize(): Promise<void>;
  recoverCompletions(): Promise<void>;
  retryPendingCompletions(): Promise<void>;
  requestStop(): void;
  whenIdle(): Promise<void>;
  observe(): CompletionOwnerObservation;
}
interface PendingCompletion {
  readonly task: AnyTask;
  readonly result: TaskCompletionResult;
  readonly options: TaskCompletionCommitOptions;
  receipt?: CompletionCommitReceipt;
}
export interface TaskCompletionOwnerDeps {
  readonly fs: FileSystem;
  readonly auditWriter: AuditLog;
  readonly deliveryDriver: TaskDeliveryDriverLifecycle;
  readonly now?: () => string;
  readonly mutationQueue?: TaskMutationQueue;
}

export function createTaskCompletionOwner(deps: TaskCompletionOwnerDeps): InternalTaskCompletionOwner {
  const { fs, auditWriter, deliveryDriver } = deps;
  const mutationQueue = deps.mutationQueue ?? new TaskMutationQueue();
  const now = deps.now ?? (() => new Date().toISOString());
  const committer = createTaskCompletionCommitter({ fs, auditWriter, mutationQueue, now });
  const preparer = createDeliveryPacketPreparer({ fs });
  const pending = new Map<string, PendingCompletion>();
  const packets = new Map<string, TaskCompletionRecord>();
  // A failed candidate write must retain its payload, not merely a boolean.
  const unsavedCandidates = new Map<string, unknown[]>();
  let recoveryPending = false;
  let retryTail: Promise<void> = Promise.resolve();

  function blocked(taskId: string, stage: string, error: unknown): void {
    auditWriter.write(TASK_AUDIT_EVENTS.DELIVERY_BLOCKED, `taskId=${taskId}`, `stage=${stage}`, `error=${formatErr(error)}`);
  }
  function wake(): void { deliveryDriver.wake?.(); }

  async function readTaskAt(file: string): Promise<AnyTask | undefined> {
    let raw: string;
    try { raw = await fs.read(file); }
    catch (error) {
      if (isFileNotFound(error)) return undefined;
      throw error;
    }
    const task = JSON.parse(raw) as AnyTask;
    if (!validateTaskShape(task) || readFullTaskId(String(task.id)) === undefined) {
      throw new Error(`Invalid completion task record: ${file}`);
    }
    return task;
  }

  async function retainCandidate(taskId: string, payload: unknown): Promise<string | undefined> {
    const values = unsavedCandidates.get(taskId) ?? [];
    values.push(payload);
    unsavedCandidates.set(taskId, values);
    const path = await persistTaskCompletionCandidate(fs, taskId, 'conflict', payload);
    if (path !== undefined) {
      // Candidate persistence's helper does not promise durability; verify it.
      fs.syncSync(path);
      fs.syncSync(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}`);
      values.splice(values.indexOf(payload), 1);
      if (values.length === 0) unsavedCandidates.delete(taskId);
    }
    return path;
  }

  async function commitLocked(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt> {
    const taskId = String(task.id);
    const existing = pending.get(taskId);
    if (existing !== undefined) {
      const fullId = readFullTaskId(taskId);
      const old = fullId && buildRecord(fullId, existing.result, existing.options, now());
      const next = fullId && buildRecord(fullId, result, options, now());
      if (existing.result !== result && (!old?.ok || !next?.ok || !sameTaskCompletionAuthority(old.record, next.record))) {
        const candidatePath = await retainCandidate(taskId, { result, options });
        const error = new Error('Different completion already pending for this task');
        if (!next?.ok) return { kind: 'invalid_result', observedQueue: 'unknown', observedTerminal: null,
          diagnostics: next && !next.ok ? next.diagnostics : [], stage: 'task_identity',
          ...(candidatePath ? { candidatePath } : {}), error };
        return { kind: 'conflict', observedQueue: 'unknown', observedTerminal: null,
          ...(old?.ok ? { existing: old.record } : {}), candidate: next.record,
          ...(candidatePath ? { candidatePath } : {}), error };
      }
    }
    const item = existing ?? { task, result, options };
    pending.set(taskId, item); // Ownership transfers before the first submission await.
    const receipt = await committer.commitTaskCompletionLocked(item.task, item.result, item.options);
    item.receipt = receipt;
    if (receipt.kind === 'committed') {
      pending.delete(taskId);
      if (receipt.record.delivery === 'inbox') packets.set(taskId, receipt.record);
    } else if (receipt.kind === 'conflict' || receipt.kind === 'invalid_result') {
      const candidatePath = await retainCandidate(taskId, { result, options, receipt });
      if (candidatePath !== undefined) pending.delete(taskId);
      blocked(taskId, `completion_${receipt.kind}`, receipt.error);
    }
    return receipt;
  }

  async function publishPendingPackets(errors: unknown[]): Promise<void> {
    for (const [taskId, record] of [...packets]) {
      try {
        const task = await readTaskAt(`${TASKS_QUEUES_DONE_DIR}/${taskId}.json`)
          ?? await readTaskAt(`${TASKS_QUEUES_FAILED_DIR}/${taskId}.json`);
        if (task === undefined) throw new Error('Completed task file is absent');
        await completeMigrationReceipt(fs, record);
        if (!await readLegacySubmission(fs, record)) await preparer.preparePackets([{ task, completion: record }]);
        packets.delete(taskId);
      } catch (error) {
        // silent: retained in the aggregate retry error and audited below.
        errors.push(error);
        blocked(taskId, 'packet_prepare', error);
      }
    }
  }

  async function recover(errors: unknown[]): Promise<void> {
    let entries;
    try { entries = await fs.list(TASKS_QUEUES_RESULTS_DIR, { includeDirs: true }); }
    catch (error) {
      if (isFileNotFound(error)) { recoveryPending = false; return; }
      errors.push(error); blocked('', 'completion_recovery_list', error); return;
    }
    let incomplete = false;
    for (const entry of entries) {
      if (!entry.isDirectory || readFullTaskId(entry.name) === undefined) continue;
      try {
        await mutationQueue.run(entry.name, async () => {
          const record = await readTaskCompletionRecord(fs, entry.name);
          if (!record) return; // Explicitly absent/v1; legacy migration is separate.
          const task = await readTaskAt(`${TASKS_QUEUES_PENDING_DIR}/${entry.name}.json`)
            ?? await readTaskAt(`${TASKS_QUEUES_RUNNING_DIR}/${entry.name}.json`);
          if (task) {
            await commitLocked(task, { content: record.result.content, isError: record.result.is_error,
              ...(record.result.error !== undefined ? { error: record.result.error } : {}),
              ...(record.result.metadata !== undefined ? { metadata: record.result.metadata } : {}) },
            { terminal: record.terminal, disposition: record.disposition, delivery: record.delivery });
          } else if (record.delivery === 'inbox') packets.set(entry.name, record);
        });
      } catch (error) {
        // silent: retained in the aggregate retry error and audited below.
        incomplete = true; errors.push(error); blocked(entry.name, 'completion_recovery', error);
      }
    }
    recoveryPending = incomplete;
  }

  async function retry(): Promise<void> {
    const errors: unknown[] = [];
    if (recoveryPending) await recover(errors);
    for (const [id, item] of [...pending]) {
      try {
        const receipt = await mutationQueue.run(id, () => commitLocked(item.task, item.result, item.options));
        if (receipt.kind !== 'committed') errors.push(receipt.error);
      } catch (error) {
        // silent: retained in the aggregate retry error and audited below.
        errors.push(error); blocked(id, 'completion_retry', error);
      }
    }
    for (const [id, candidates] of [...unsavedCandidates]) {
      for (const payload of [...candidates]) {
        try {
          const path = await persistTaskCompletionCandidate(fs, id, 'conflict', payload);
          if (path === undefined) throw new Error(`Candidate write not confirmed for ${id}`);
          fs.syncSync(path); fs.syncSync(`${TASKS_QUEUES_RESULTS_DIR}/${id}`);
          candidates.splice(candidates.indexOf(payload), 1);
        } catch (error) {
          // silent: candidate stays owned; the aggregate error drives the retry deadline.
          errors.push(error); blocked(id, 'completion_candidate', error);
        }
      }
      if (candidates.length === 0) unsavedCandidates.delete(id);
    }
    await publishPendingPackets(errors);
    if (errors.length) throw new AggregateError(errors, 'Completion work remains pending');
  }
  function retryPendingCompletions(): Promise<void> {
    // A previous scan failure is delivered to its caller; it never skips the next scan.
    const current = retryTail.then(retry, retry);
    retryTail = current;
    return current;
  }
  function observe(): CompletionOwnerObservation {
    const unsafe: string[] = [...unsavedCandidates.keys()].map(id => `candidate:${id}`);
    const recoverable = [...packets.keys()];
    for (const [id, item] of pending) {
      const receipt = item.receipt;
      if (receipt?.kind === 'pending_confirmation' && receipt.record
        && receipt.stage !== 'write_envelope' && receipt.stage !== 'confirm_envelope' && receipt.stage !== 'confirm_existing') recoverable.push(id);
      else unsafe.push(id);
    }
    if (recoveryPending) recoverable.push('completion_recovery');
    return { unsafe, recoverable };
  }
  return {
    async complete(task, result, options) {
      try { return await mutationQueue.run(String(task.id), () => commitLocked(task, result, options)); }
      finally { wake(); }
    },
    async completeLocked(task, result, options) {
      try { return await commitLocked(task, result, options); }
      finally { wake(); }
    },
    async recoverCompletions() {
      recoveryPending = true;
      await recover([]);
    },
    async initialize() {
      recoveryPending = true;
      await recover([]);
      await deliveryDriver.initialize();
    },
    requestStop() { deliveryDriver.requestStop(); },
    async whenIdle() {
      await deliveryDriver.whenIdle();
      if (observe().unsafe.length) throw new Error(`Unsaved completion work: ${observe().unsafe.join(',')}`);
    },
    observe,
    retryPendingCompletions,
  };
}
