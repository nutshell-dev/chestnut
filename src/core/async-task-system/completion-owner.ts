/** ATS owns completion submission, recoverable pending work and packet publication. */
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { buildRecord, createTaskCompletionCommitter, type CompletionCommitReceipt, type TaskCompletionCommitOptions } from './completion-commit.js';
import {
  buildCompletionSubmission,
  publishCompletionSubmission,
  readCompletionSubmission,
  type CompletionSubmission,
} from './completion-submission.js';
import { readQueueProtocol, QUEUE_PROTOCOL_SUPPORTED_VERSION } from './queue-protocol.js';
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
export type CompletionOwnership =
  | { readonly kind: 'absent' }
  | { readonly kind: 'pending'; readonly evidencePath?: string }
  | { readonly kind: 'committed'; readonly record: TaskCompletionRecord }
  | { readonly kind: 'held'; readonly reason: string; readonly evidencePath?: string };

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
  /** R2A: pure read of the completion ownership for one task. */
  inspect(taskId: string): Promise<CompletionOwnership>;
}
interface PendingCompletion {
  readonly task: AnyTask;
  readonly result: TaskCompletionResult;
  readonly options: TaskCompletionCommitOptions;
  readonly record?: TaskCompletionRecord;
  submissionPath?: string;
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

  async function commitLocked(
    task: AnyTask,
    result: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
    preparedRecord?: TaskCompletionRecord,
  ): Promise<CompletionCommitReceipt> {
    const taskId = String(task.id);
    const existing = pending.get(taskId);
    const fullId = readFullTaskId(taskId);
    const nextRecord = preparedRecord
      ?? (fullId !== undefined
        ? (() => {
            const built = buildRecord(fullId, result, options, now());
            return built.ok ? built.record : undefined;
          })()
        : undefined);
    if (existing !== undefined) {
      const oldRecord = existing.record;
      if (existing.result !== result && (!oldRecord || !nextRecord
          || !sameTaskCompletionAuthority(oldRecord, nextRecord))) {
        if (!nextRecord) {
          return {
            kind: 'invalid_result', observedQueue: 'unknown', observedTerminal: null,
            diagnostics: [], stage: 'task_identity',
            error: new Error('completion candidate could not be built for pending conflict'),
          };
        }
        const candidatePath = await retainCandidate(taskId, { result, options, candidate: nextRecord });
        return { kind: 'conflict', observedQueue: 'unknown', observedTerminal: null,
          ...(oldRecord ? { existing: oldRecord } : {}),
          candidate: nextRecord,
          ...(candidatePath ? { candidatePath } : {}),
          error: new Error('Different completion already pending for this task') };
      }
    }
    const item: PendingCompletion = existing ?? {
      task, result, options,
      ...(nextRecord !== undefined ? { record: nextRecord } : {}),
    };
    pending.set(taskId, item); // Ownership transfers before the first submission await.
    const receipt = item.record !== undefined
      ? await committer.commitPreparedLocked(item.task, item.record)
      : await committer.commitTaskCompletionLocked(item.task, item.result, item.options);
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
          if (record) {
            const task = await readTaskAt(`${TASKS_QUEUES_PENDING_DIR}/${entry.name}.json`)
              ?? await readTaskAt(`${TASKS_QUEUES_RUNNING_DIR}/${entry.name}.json`);
            if (task) {
              await commitLocked(task, { content: record.result.content, isError: record.result.is_error,
                ...(record.result.error !== undefined ? { error: record.result.error } : {}),
                ...(record.result.metadata !== undefined ? { metadata: record.result.metadata } : {}) },
              { terminal: record.terminal, disposition: record.disposition, delivery: record.delivery }, record);
            } else if (record.delivery === 'inbox') packets.set(entry.name, record);
            return;
          }
          const submission = await readCompletionSubmission(fs, entry.name);
          if (submission.kind === 'unknown') {
            incomplete = true;
            throw new Error(`completion submission unreadable for ${entry.name}: ${submission.reason}`);
          }
          if (submission.kind === 'ok') {
            const receipt = await commitLocked(
              submission.submission.task,
              submission.submission.result,
              submission.submission.options,
              submission.submission.record,
            );
            if (receipt.kind !== 'committed') incomplete = true;
          }
        });
      } catch (error) {
        // silent: retained in the aggregate retry error and audited below.
        incomplete = true; errors.push(error); blocked(entry.name, 'completion_recovery', error);
      }
    }
    recoveryPending = incomplete;
  }

  async function ensureSubmission(
    task: AnyTask,
    result: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
  ): Promise<
    | { readonly kind: 'record'; readonly record: TaskCompletionRecord; readonly path: string }
    | { readonly kind: 'receipt'; readonly receipt: CompletionCommitReceipt }
  > {
    const taskId = String(task.id);
    const fullId = readFullTaskId(taskId);
    if (fullId === undefined) {
      return { kind: 'receipt', receipt: await commitLocked(task, result, options) };
    }
    const built = buildRecord(fullId, result, options, now());
    if (!built.ok) {
      return { kind: 'receipt', receipt: await commitLocked(task, result, options) };
    }
    const candidate = built.record;
    try {
      const protocol = await readQueueProtocol(fs);
      if (protocol.version !== QUEUE_PROTOCOL_SUPPORTED_VERSION) {
        return { kind: 'receipt', receipt: {
          kind: 'pending_confirmation', observedQueue: 'unknown', observedTerminal: null,
          record: candidate, stage: 'write_envelope',
          error: new Error(`completion submission requires queue protocol ${QUEUE_PROTOCOL_SUPPORTED_VERSION}, observed ${protocol.version}`),
          confirmationPending: true,
        } };
      }
    } catch (error) {
      return { kind: 'receipt', receipt: {
        kind: 'pending_confirmation', observedQueue: 'unknown', observedTerminal: null,
        record: candidate, stage: 'write_envelope', error, confirmationPending: true,
      } };
    }

    const existing = await readCompletionSubmission(fs, taskId);
    if (existing.kind === 'unknown') {
      return { kind: 'receipt', receipt: {
        kind: 'pending_confirmation', observedQueue: 'unknown', observedTerminal: null,
        record: candidate, stage: 'write_envelope',
        error: new Error(`completion submission is unreadable: ${existing.reason}`),
        confirmationPending: true,
      } };
    }
    if (existing.kind === 'ok') {
      if (!sameTaskCompletionAuthority(existing.submission.record, candidate)) {
        const candidatePath = await retainCandidate(taskId, { result, options, existing: existing.submission.record, candidate });
        return { kind: 'receipt', receipt: {
          kind: 'conflict', observedQueue: 'unknown', observedTerminal: null,
          existing: existing.submission.record, candidate,
          ...(candidatePath ? { candidatePath } : {}),
          error: new Error(`completion submission conflict for task ${taskId}`),
        } };
      }
      const item = pending.get(taskId);
      if (item !== undefined) item.submissionPath = existing.path;
      return { kind: 'record', record: existing.submission.record, path: existing.path };
    }

    const candidateSubmission: CompletionSubmission = buildCompletionSubmission({
      task, result, options, completedAt: candidate.completedAt, record: candidate,
    });
    const published = await publishCompletionSubmission(fs, candidateSubmission);
    if (published.kind === 'unknown') {
      // Keep the complete in-memory candidate; a later retry must republish the
      // same fixed submission rather than rebuild it or skip the input record.
      pending.set(taskId, { task, result, options, record: candidate });
      return { kind: 'receipt', receipt: {
        kind: 'pending_confirmation', observedQueue: 'unknown', observedTerminal: null,
        record: candidate, stage: 'write_envelope',
        error: new Error(`completion submission publish failed: ${published.reason}`),
        confirmationPending: true,
      } };
    }
    if (published.kind === 'conflict') {
      const candidatePath = await retainCandidate(taskId, { result, options, existing: published.existing.record, candidate });
      return { kind: 'receipt', receipt: {
        kind: 'conflict', observedQueue: 'unknown', observedTerminal: null,
        existing: published.existing.record, candidate,
        ...(candidatePath ? { candidatePath } : {}),
        error: new Error(`completion submission conflict for task ${taskId}`),
      } };
    }
    return { kind: 'record', record: published.submission.record, path: published.path };
  }

  async function commitWithSubmission(
    task: AnyTask,
    result: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
  ): Promise<CompletionCommitReceipt> {
    const prepared = await ensureSubmission(task, result, options);
    if (prepared.kind === 'receipt') return prepared.receipt;
    const item = pending.get(String(task.id));
    if (item !== undefined) item.submissionPath = prepared.path;
    else pending.set(String(task.id), { task, result, options, record: prepared.record, submissionPath: prepared.path });
    return commitLocked(task, result, options, prepared.record);
  }

  async function inspect(taskId: string): Promise<CompletionOwnership> {
    let record: TaskCompletionRecord | undefined;
    try {
      record = await readTaskCompletionRecord(fs, taskId);
    } catch (error) {
      return { kind: 'held', reason: `completion authority unreadable: ${formatErr(error)}` };
    }
    if (record !== undefined) return { kind: 'committed', record };
    const item = pending.get(taskId);
    if (item !== undefined) {
      return { kind: 'pending', ...(item.submissionPath !== undefined ? { evidencePath: item.submissionPath } : {}) };
    }
    const submission = await readCompletionSubmission(fs, taskId);
    if (submission.kind === 'unknown') {
      return { kind: 'held', reason: submission.reason, evidencePath: submission.path };
    }
    if (submission.kind === 'ok') return { kind: 'pending', evidencePath: submission.path };
    return { kind: 'absent' };
  }

  async function retry(): Promise<void> {
    const errors: unknown[] = [];
    if (recoveryPending) await recover(errors);
    for (const [id, item] of [...pending]) {
      try {
        const receipt = await mutationQueue.run(id, () => item.submissionPath === undefined
          ? commitWithSubmission(item.task, item.result, item.options)
          : commitLocked(item.task, item.result, item.options, item.record));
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
      try { return await mutationQueue.run(String(task.id), () => commitWithSubmission(task, result, options)); }
      finally { wake(); }
    },
    async completeLocked(task, result, options) {
      try { return await commitWithSubmission(task, result, options); }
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
    inspect,
    retryPendingCompletions,
  };
}
