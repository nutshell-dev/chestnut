/** ATS owns completion submission, recoverable pending work and packet publication. */
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr, newUuid, sha256Hex } from '../../foundation/node-utils/index.js';
import {
  buildRecord,
  createTaskCompletionCommitter,
  type CompletionCommitReceipt,
  type CompletionCommitStage,
  type TaskCompletionCommitOptions,
} from './completion-commit.js';
import {
  buildCompletionSubmission,
  confirmCompletionSubmission,
  publishCompletionSubmission,
  readCompletionSubmission,
  type CompletionSubmission,
} from './completion-submission.js';
import { requireConfirmedQueueProtocol } from './queue-protocol.js';
import { confirmExistingRecordDurability } from './execution-durability.js';
import {
  createProcessedResultStore,
  persistTaskCompletionCandidate,
  readTaskCompletionRecord,
  sameTaskCompletionAuthority,
  validateTaskCompletionResult,
  type TaskCompletionDiagnostic,
  type TaskCompletionRecord,
} from './processed-result-store.js';
import { createDeliveryPacketPreparer } from './delivery-packet-store.js';
import { TaskMutationQueue } from './task-mutation-queue.js';
import { MAX_POST_PROCESSOR_DEFERS } from './constants.js';
import { readPostProcessInput, writePostProcessInput } from './post-process-input-store.js';
import { captureFailureEvidence, projectFailureEvidence, type CapturedFailureEvidence } from './failure-evidence.js';
import { postProcessFailureResult } from './post-process-failure-result.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from './dirs.js';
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

export type ProcessingAdmission =
  | { readonly kind: 'run'; readonly token: string }
  | { readonly kind: 'owned'; readonly state: 'running' | 'pending' | 'committed' }
  | { readonly kind: 'held'; readonly reason: string; readonly error?: unknown };

export type DeferDisposition =
  | { readonly kind: 'retry'; readonly count: number }
  | { readonly kind: 'exhausted'; readonly count: number; readonly completion?: CompletionCommitReceipt }
  | { readonly kind: 'held'; readonly reason: string };

export interface CompletionProcessingPort {
  /** Confirm the source input and publish the started record under one task lock. */
  prepareAndBeginProcessing(
    task: AnyTask,
    source: { readonly content: string; readonly sourceIsError: boolean },
  ): Promise<ProcessingAdmission>;
  beginProcessing(task: AnyTask, sourceDigest: string): Promise<ProcessingAdmission>;
  finishProcessingDefer(taskId: string, token: string, reason: string, task?: AnyTask): Promise<DeferDisposition>;
  finishProcessingFailure(taskId: string, token: string, error: unknown): Promise<void>;
  completeProcessing(
    task: AnyTask,
    token: string,
    result: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
  ): Promise<CompletionCommitReceipt>;
}

export interface InternalTaskCompletionOwner extends CompletionProcessingPort {
  complete(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt>;
  /** Caller already holds the shared mutation queue; never acquires it again. */
  completeLocked(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt>;
  completeTerminal(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt>;
  completeTerminalLocked(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt>;
  initialize(): Promise<void>;
  recoverCompletions(): Promise<void>;
  retryPendingCompletions(): Promise<void>;
  requestStop(): void;
  whenIdle(): Promise<void>;
  observe(): CompletionOwnerObservation;
  /** Pure read of the completion ownership for one task. */
  inspect(taskId: string): Promise<CompletionOwnership>;
}

interface UnsafeCompletionInput {
  readonly task: unknown;
  readonly result: unknown;
  readonly options: unknown;
  readonly processingToken?: unknown;
}

interface CapturedCompletion {
  readonly captureId: string;
  readonly id: string;
  readonly task: AnyTask;
  readonly result: TaskCompletionResult;
  readonly options: TaskCompletionCommitOptions;
  readonly completedAt: string;
  readonly processingToken?: string;
  readonly unsafe?: UnsafeCompletionInput;
  readonly diagnostics?: readonly TaskCompletionDiagnostic[];
  readonly captureError?: unknown;
  readonly recovered?: boolean;
  record?: TaskCompletionRecord;
  submission?: CompletionSubmission;
  submissionPath?: string;
  receipt?: CompletionCommitReceipt;
  candidatePayload?: unknown;
  candidatePath?: string;
  candidateError?: unknown;
  processingConfirmed?: boolean;
}

interface PendingProjection {
  readonly record: TaskCompletionRecord;
}

interface PendingProcessingExit {
  readonly taskId: string;
  readonly token: string;
  readonly kind: 'defer' | 'failure';
  readonly name: string;
  readonly document: Record<string, unknown>;
  readonly countPath?: string;
  readonly count?: number;
  readonly original?: unknown;
}

export interface TaskCompletionOwnerDeps {
  readonly fs: FileSystem;
  readonly auditWriter: AuditLog;
  readonly deliveryDriver: TaskDeliveryDriverLifecycle;
  readonly now?: () => string;
  readonly mutationQueue?: TaskMutationQueue;
}

class CaptureJsonError extends Error {
  constructor(readonly diagnostic: TaskCompletionDiagnostic) {
    super(`completion input is not immutable JSON data at ${diagnostic.path}: ${diagnostic.reason}`);
    this.name = 'CaptureJsonError';
  }
}

function cloneJson(value: unknown, path = '$', seen = new Set<object>()): unknown {
  if (value === undefined || value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;
    throw new CaptureJsonError({ path, reason: 'non_finite_number', type: 'number' });
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new CaptureJsonError({
      path,
      reason: typeof value as 'bigint' | 'function' | 'symbol',
      type: typeof value as 'bigint' | 'function' | 'symbol',
    });
  }
  if (typeof value !== 'object') throw new CaptureJsonError({ path, reason: 'unsupported_type', type: typeof value });
  if (seen.has(value)) throw new CaptureJsonError({ path, reason: 'circular_reference', type: 'object' });
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry, index) => {
        if (entry === undefined) throw new CaptureJsonError({ path: `${path}[${index}]`, reason: 'undefined_array_element' });
        return cloneJson(entry, `${path}[${index}]`, seen);
      });
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new CaptureJsonError({ path, reason: 'non_plain_object', type: (value as { constructor?: { name?: string } }).constructor?.name });
    }
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) output[key] = cloneJson(entry, `${path}.${key}`, seen);
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function sameTaskIdentity(left: AnyTask, right: AnyTask): boolean {
  return left.id === right.id && left.shortId === right.shortId && left.kind === right.kind
    && left.parentClawId === right.parentClawId
    && (left.kind !== 'tool' || right.kind !== 'tool' || left.toolName === right.toolName);
}

export function createTaskCompletionOwner(deps: TaskCompletionOwnerDeps): InternalTaskCompletionOwner {
  const { fs, auditWriter, deliveryDriver } = deps;
  const mutationQueue = deps.mutationQueue ?? new TaskMutationQueue();
  const now = deps.now ?? (() => new Date().toISOString());
  const committer = createTaskCompletionCommitter({ fs, auditWriter, mutationQueue, now });
  const preparer = createDeliveryPacketPreparer({ fs });
  const resultStore = createProcessedResultStore(fs);
  const pending = new Map<string, CapturedCompletion>();
  const captures = new Map<string, CapturedCompletion>();
  const packets = new Map<string, TaskCompletionRecord>();
  const projections = new Map<string, PendingProjection>();
  const projectionErrors = new Map<string, unknown>();
  const runningProcessing = new Map<string, string>();
  const failedProcessing = new Map<string, string>();
  const processingMeta = new Map<string, { readonly sourceDigest: string; readonly processorName: string }>();
  const pendingDeferCounts = new Map<string, number>();
  const pendingExits = new Map<string, PendingProcessingExit>();
  const pendingDeferSeeds = new Map<string, { readonly taskId: string; readonly token: string; readonly reason: string; readonly capturedAtMs: number; readonly capturedAt: string; readonly task?: AnyTask }>();
  const unsafeFailureSlots = new Set<string>();
  const active = new Set<Promise<unknown>>();
  let processingStopped = false;
  let recoveryPending = false;
  let retryTail: Promise<void> = Promise.resolve();

  function blocked(taskId: string, stage: string, error: unknown): void {
    auditWriter.write(TASK_AUDIT_EVENTS.DELIVERY_BLOCKED, `taskId=${taskId}`, `stage=${stage}`, `error=${formatErr(error)}`);
  }
  function wake(): void { deliveryDriver.wake?.(); }
  function track<T>(promise: Promise<T>): Promise<T> {
    active.add(promise);
    void promise.then(() => { active.delete(promise); }, () => { active.delete(promise); });
    return promise;
  }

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

  function capture(
    task: AnyTask,
    result: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
    processingToken?: string,
    fixedCompletedAt?: string,
    recovered = false,
  ): CapturedCompletion {
    const id = String((task as { id?: unknown })?.id);
    const completedAt = fixedCompletedAt ?? now();
    const diagnostics: TaskCompletionDiagnostic[] = [];
    let snapshot: { task: AnyTask; result: TaskCompletionResult; options: TaskCompletionCommitOptions } | undefined;
    let captureError: unknown;
    try {
      const clonedTask = cloneJson(task, '$.task');
      if (!validateTaskShape(clonedTask) || String(clonedTask.id) !== id) {
        diagnostics.push({ path: '$.task', reason: 'unsupported_type', detail: 'invalid task snapshot' });
      }
      const validatedResult = validateTaskCompletionResult(result);
      if (!validatedResult.ok) diagnostics.push(...validatedResult.diagnostics);
      const clonedOptions = cloneJson(options, '$.options') as TaskCompletionCommitOptions;
      const optionKeys = Object.keys(clonedOptions as object).sort().join(',');
      if (optionKeys !== 'delivery,disposition,terminal'
          || !['done', 'failed'].includes(clonedOptions.terminal)
          || !['returned', 'execution_failed', 'cancelled', 'rejected', 'wait_expired'].includes(clonedOptions.disposition)
          || !['inbox', 'foreground'].includes(clonedOptions.delivery)) {
        diagnostics.push({ path: '$.options', reason: 'unsupported_type', detail: 'invalid completion options' });
      }
      if (processingToken !== undefined && (typeof processingToken !== 'string' || processingToken.length === 0)) {
        diagnostics.push({ path: '$.processingToken', reason: 'non_string', type: typeof processingToken });
      }
      if (diagnostics.length === 0 && validatedResult.ok) {
        snapshot = {
          task: deepFreeze(clonedTask as AnyTask),
          result: deepFreeze(validatedResult.value),
          options: deepFreeze(clonedOptions),
        };
      }
    } catch (error) {
      captureError = error;
      if (error instanceof CaptureJsonError) diagnostics.push(error.diagnostic);
      else diagnostics.push({ path: '$', reason: 'unsupported_type', detail: formatErr(error) });
    }

    const captured: CapturedCompletion = {
      captureId: newUuid(),
      id,
      task: snapshot?.task ?? task,
      result: snapshot?.result ?? result,
      options: snapshot?.options ?? options,
      completedAt,
      ...(processingToken !== undefined ? { processingToken } : {}),
      ...(snapshot === undefined ? { unsafe: { task, result, options, ...(processingToken !== undefined ? { processingToken } : {}) } } : {}),
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
      ...(captureError !== undefined ? { captureError } : {}),
      ...(recovered ? { recovered: true } : {}),
    };
    if (snapshot !== undefined) {
      const fullId = readFullTaskId(id);
      const built = fullId === undefined ? undefined : buildRecord(fullId, snapshot.result, snapshot.options, completedAt);
      if (built?.ok === true) {
        captured.record = deepFreeze(built.record);
        captured.submission = deepFreeze(buildCompletionSubmission({
          task: snapshot.task,
          result: snapshot.result,
          options: snapshot.options,
          completedAt,
          ...(processingToken !== undefined ? { processingToken } : {}),
          record: built.record,
        }));
      } else {
        const buildDiagnostics = built?.ok === false ? built.diagnostics : [{ path: '$.taskId', reason: 'non_string' as const, type: 'invalid_full_task_id' }];
        (captured as { diagnostics?: readonly TaskCompletionDiagnostic[] }).diagnostics = buildDiagnostics;
        (captured as { unsafe?: UnsafeCompletionInput }).unsafe = { task, result, options, ...(processingToken !== undefined ? { processingToken } : {}) };
      }
    }
    captures.set(captured.captureId, captured);
    if (!pending.has(id)) pending.set(id, captured);
    return captured;
  }

  function invalidReceipt(captured: CapturedCompletion): CompletionCommitReceipt {
    const diagnostics = captured.diagnostics ?? [{ path: '$', reason: 'unsupported_type' as const }];
    return {
      kind: 'invalid_result', observedQueue: 'unknown', observedTerminal: null,
      diagnostics, stage: 'task_identity',
      error: captured.captureError ?? new Error(`invalid completion capture: ${diagnostics.map(d => `${d.path}:${d.reason}`).join('; ')}`),
    };
  }

  function pendingReceipt(
    captured: CapturedCompletion,
    error: unknown,
    stage: CompletionCommitStage = 'write_envelope',
  ): CompletionCommitReceipt {
    return {
      kind: 'pending_confirmation', observedQueue: 'unknown', observedTerminal: null,
      ...(captured.record !== undefined ? { record: captured.record } : {}),
      stage, error, confirmationPending: true,
    };
  }

  function samePending(left: CapturedCompletion, right: CapturedCompletion): boolean {
    return left.record !== undefined && right.record !== undefined
      && left.processingToken === right.processingToken
      && sameTaskCompletionAuthority(left.record, right.record);
  }

  async function retainCandidate(captured: CapturedCompletion, detail: unknown): Promise<string | undefined> {
    captured.candidatePayload ??= {
      captureId: captured.captureId,
      taskId: captured.id,
      task: captured.task,
      result: captured.result,
      options: captured.options,
      completedAt: captured.completedAt,
      ...(captured.processingToken !== undefined ? { processingToken: captured.processingToken } : {}),
      ...(captured.record !== undefined ? { candidate: captured.record } : {}),
      ...(captured.diagnostics !== undefined ? { diagnostics: captured.diagnostics } : {}),
      detail,
    };
    try {
      if (captured.candidatePath === undefined) {
        const path = await persistTaskCompletionCandidate(fs, captured.id,
          captured.diagnostics === undefined ? 'conflict' : 'invalid', captured.candidatePayload);
        if (path === undefined) throw new Error(`Candidate write not confirmed for ${captured.id}/${captured.captureId}`);
        captured.candidatePath = path;
      }
      fs.syncSync(captured.candidatePath);
      fs.syncSync(`${TASKS_QUEUES_RESULTS_DIR}/${captured.id}`);
      captured.candidateError = undefined;
      return captured.candidatePath;
    } catch (error) {
      // silent: the candidate and original cause stay owned for delivery retry.
      captured.candidateError = error;
      blocked(captured.id, 'completion_candidate', error);
      return captured.candidatePath;
    }
  }

  async function flushProjection(taskId: string, errors?: unknown[]): Promise<void> {
    const item = projections.get(taskId);
    if (item === undefined) return;
    try {
      await resultStore.projectText(item.record.taskId, {
        schema_version: 1,
        content: item.record.result.content,
        isError: item.record.result.is_error,
      });
      projections.delete(taskId);
      projectionErrors.delete(taskId);
    } catch (error) {
      // silent: projection is rebuildable; its pending record and cause are retained.
      projectionErrors.set(taskId, error);
      errors?.push(error);
      blocked(taskId, 'result_projection', error);
    }
  }

  async function finish(captured: CapturedCompletion, receipt: CompletionCommitReceipt): Promise<CompletionCommitReceipt> {
    captured.receipt = receipt;
    if (receipt.kind === 'committed') {
      if (pending.get(captured.id) === captured) pending.delete(captured.id);
      captures.delete(captured.captureId);
      for (const [captureId, other] of [...captures]) {
        if (other.id === captured.id && samePending(captured, other)) captures.delete(captureId);
      }
      projections.set(captured.id, { record: receipt.record });
      if (receipt.record.delivery === 'inbox') packets.set(captured.id, receipt.record);
      await flushProjection(captured.id);
      return receipt;
    }
    if (receipt.kind === 'conflict' || receipt.kind === 'invalid_result') {
      const candidatePath = await retainCandidate(captured, receipt);
      const withEvidence = candidatePath !== undefined
        ? { ...receipt, candidatePath } : receipt;
      captured.receipt = withEvidence;
      blocked(captured.id, `completion_${receipt.kind}`, receipt.error);
      return withEvidence;
    }
    return receipt;
  }

  async function confirmProcessing(captured: CapturedCompletion): Promise<CompletionCommitReceipt | undefined> {
    if (captured.processingToken === undefined || captured.processingConfirmed === true) return undefined;
    const records = await listProcessing(captured.id);
    confirmProcessingRecords(records);
    const latest = records.started.at(-1);
    if (latest === undefined || latest.token !== captured.processingToken) {
      return pendingReceipt(captured,
        new Error(`post-processing token ${captured.processingToken} is not the current started record for ${captured.id}`));
    }
    if (records.failed.has(captured.processingToken)) {
      return pendingReceipt(captured,
        new Error(`post-processing token ${captured.processingToken} belongs to a failed run for ${captured.id}`));
    }
    if (latest.processorName !== undefined && latest.processorName !== processingProcessorName(captured.task)) {
      return pendingReceipt(captured,
        new Error(`post-processing processor identity changed for ${captured.id}`));
    }
    captured.processingConfirmed = true;
    return undefined;
  }

  async function commitCaptured(captured: CapturedCompletion): Promise<CompletionCommitReceipt> {
    if (captured.diagnostics !== undefined || captured.record === undefined || captured.submission === undefined) {
      return finish(captured, invalidReceipt(captured));
    }
    const tokenFailure = await confirmProcessing(captured);
    if (tokenFailure !== undefined) {
      captured.receipt = tokenFailure;
      // A stale/foreign processing token is evidence, not the primary candidate:
      // the current run must still be able to submit its own result.
      if (pending.get(captured.id) === captured) pending.delete(captured.id);
      return tokenFailure;
    }

    // The durable authority is checked before any in-memory primary/conflict:
    // a later capture can never hide or replace an already authoritative result.
    let authority: TaskCompletionRecord | undefined;
    try {
      authority = await readTaskCompletionRecord(fs, captured.id);
    } catch (error) {
      // silent: unreadable authority becomes a typed conflict with candidate evidence.
      return finish(captured, {
        kind: 'conflict', observedQueue: 'unknown', observedTerminal: null,
        candidate: captured.record, error,
      });
    }
    if (authority !== undefined) {
      if (!sameTaskCompletionAuthority(authority, captured.record)) {
        return finish(captured, {
          kind: 'conflict', observedQueue: 'unknown', observedTerminal: null,
          existing: authority, candidate: captured.record,
          error: new Error(`completion conflict for task ${captured.id}: existing authority differs from candidate`),
        });
      }
      try {
        await requireConfirmedQueueProtocol(fs);
        return finish(captured, await committer.commitPreparedLocked(captured.task, authority));
      } catch (error) {
        // silent: the typed pending receipt preserves the confirmation cause.
        captured.receipt = pendingReceipt(captured, error, 'confirm_existing');
        return captured.receipt;
      }
    }

    const primary = pending.get(captured.id);
    if (primary !== undefined && primary !== captured) {
      if (samePending(primary, captured)) {
        captures.delete(captured.captureId);
        return commitCaptured(primary);
      }
      if (captured.receipt?.kind === 'conflict') return captured.receipt;
      const receipt: CompletionCommitReceipt = {
        kind: 'conflict', observedQueue: 'unknown', observedTerminal: null,
        ...(primary.record !== undefined ? { existing: primary.record } : {}),
        candidate: captured.record,
        error: new Error('Different completion already pending for this task'),
      };
      return finish(captured, receipt);
    }
    if (captured.receipt?.kind === 'conflict' || captured.receipt?.kind === 'invalid_result') return captured.receipt;

    if (captured.submissionPath !== undefined) {
      try {
        confirmCompletionSubmission(fs, captured.id);
      } catch (error) {
        // silent: the typed pending receipt preserves the confirmation cause.
        captured.receipt = pendingReceipt(captured, error, 'confirm_existing');
        return captured.receipt;
      }
    } else {
      let published: Awaited<ReturnType<typeof publishCompletionSubmission>>;
      try {
        published = await publishCompletionSubmission(fs, captured.submission);
      } catch (error) {
        // silent: publication failure is returned with the fixed captured input.
        captured.receipt = pendingReceipt(captured, error);
        return captured.receipt;
      }
      if (published.kind === 'unknown') {
        captured.receipt = pendingReceipt(captured,
          published.error ?? new Error(`completion submission publish failed: ${published.reason}`));
        return captured.receipt;
      }
      if (published.kind === 'conflict') {
        return finish(captured, {
          kind: 'conflict', observedQueue: 'unknown', observedTerminal: null,
          existing: published.existing.record, candidate: captured.record,
          error: new Error(`completion submission conflict for task ${captured.id}`),
        });
      }
      captured.submissionPath = published.path;
    }

    try {
      return await finish(captured, await committer.commitPreparedLocked(captured.task, captured.record));
    } catch (error) {
      // silent: commit failure is a typed pending receipt, never a lost result.
      captured.receipt = pendingReceipt(captured, error);
      return captured.receipt;
    }
  }

  async function advance(captured: CapturedCompletion): Promise<CompletionCommitReceipt> {
    try {
      return await commitCaptured(captured);
    } catch (error) {
      // silent: the outer capture remains the owner of any unexpected failure.
      captured.receipt = pendingReceipt(captured, error);
      return captured.receipt;
    }
  }

  async function publishPendingPackets(errors: unknown[]): Promise<void> {
    if (packets.size > 0) await requireConfirmedQueueProtocol(fs);
    for (const [taskId, record] of [...packets]) {
      try {
        const task = await readTaskAt(`${TASKS_QUEUES_DONE_DIR}/${taskId}.json`)
          ?? await readTaskAt(`${TASKS_QUEUES_FAILED_DIR}/${taskId}.json`);
        if (task === undefined) throw new Error('Completed task file is absent');
        await completeMigrationReceipt(fs, record);
        if (!await readLegacySubmission(fs, record)) await preparer.preparePackets([{ task, completion: record }]);
        packets.delete(taskId);
      } catch (error) {
        // silent: packet remains queued and its error joins the retry aggregate.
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
            projections.set(entry.name, { record });
            const task = await readTaskAt(`${TASKS_QUEUES_PENDING_DIR}/${entry.name}.json`)
              ?? await readTaskAt(`${TASKS_QUEUES_RUNNING_DIR}/${entry.name}.json`);
            if (task) {
              const restored = capture(task, {
                content: record.result.content,
                isError: record.result.is_error,
                ...(record.result.error !== undefined ? { error: record.result.error } : {}),
                ...(record.result.metadata !== undefined ? { metadata: record.result.metadata } : {}),
              }, {
                terminal: record.terminal, disposition: record.disposition, delivery: record.delivery,
              }, undefined, record.completedAt, true);
              restored.record = record;
              const receipt = await advance(restored);
              if (receipt.kind !== 'committed') {
                incomplete = true;
                if (receipt.kind === 'pending_confirmation') errors.push(receipt.error);
              }
            } else if (record.delivery === 'inbox') packets.set(entry.name, record);
            await flushProjection(entry.name, errors);
            return;
          }
          const submission = await readCompletionSubmission(fs, entry.name);
          if (submission.kind === 'unknown') {
            incomplete = true;
            throw submission.error ?? new Error(`completion submission unreadable for ${entry.name}: ${submission.reason}`);
          }
          if (submission.kind === 'ok') {
            const current = await readTaskAt(`${TASKS_QUEUES_PENDING_DIR}/${entry.name}.json`)
              ?? await readTaskAt(`${TASKS_QUEUES_RUNNING_DIR}/${entry.name}.json`);
            if (current !== undefined && !sameTaskIdentity(current, submission.submission.task)) {
              throw new Error(`completion submission task snapshot conflicts with the current queue task for ${entry.name}`);
            }
            const restored = capture(
              submission.submission.task,
              submission.submission.result,
              submission.submission.options,
              submission.submission.processingToken,
              submission.submission.completedAt,
              true,
            );
            restored.submissionPath = submission.path;
            const receipt = await advance(restored);
            if (receipt.kind !== 'committed') {
              incomplete = true;
              if (receipt.kind === 'pending_confirmation') errors.push(receipt.error);
            }
            return;
          }
          // No submission/record: a confirmed third defer is an exhausted exit.
          // The owner itself must turn it into the fixed failure completion so a
          // fresh instance never publishes a fourth started record.
          const records = await listProcessing(entry.name);
          const exhausted = [...records.deferCounts.entries()].find(([, count]) => count >= MAX_POST_PROCESSOR_DEFERS);
          if (exhausted === undefined) return;
          const [token] = exhausted;
          const task = await readTaskAt(`${TASKS_QUEUES_PENDING_DIR}/${entry.name}.json`)
            ?? await readTaskAt(`${TASKS_QUEUES_RUNNING_DIR}/${entry.name}.json`);
          if (task === undefined) {
            throw new Error(`exhausted defer has no queue task for ${entry.name}`);
          }
          const reason = records.deferReasons.get(token) ?? 'post processor deferred';
          const completedAt = records.deferTimes.get(token) ?? now();
          const failure = postProcessFailureResult(reason);
          const restored = capture(task, failure.result, failure.options, token, completedAt, true);
          const receipt = await advance(restored);
          if (receipt.kind !== 'committed') {
            incomplete = true;
            if (receipt.kind === 'pending_confirmation') errors.push(receipt.error);
          }
        });
      } catch (error) {
        // silent: this entry remains recoveryPending and other entries continue.
        incomplete = true; errors.push(error); blocked(entry.name, 'completion_recovery', error);
      }
    }
    recoveryPending = incomplete;
  }

  interface ProcessingStartedRecord {
    readonly token: string;
    readonly sequence: number;
    readonly sourceDigest: string;
    readonly processorName?: string;
    readonly path: string;
  }

  interface ProcessingRecords {
    readonly started: ReadonlyArray<ProcessingStartedRecord>;
    readonly deferred: ReadonlySet<string>;
    readonly deferCounts: ReadonlyMap<string, number>;
    readonly deferReasons: ReadonlyMap<string, string>;
    readonly deferTimes: ReadonlyMap<string, string>;
    readonly failed: ReadonlySet<string>;
    readonly paths: ReadonlyArray<string>;
  }

  function isSafePositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  }

  function requireProcessingString(value: unknown, field: string, recordPath: string): string {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`invalid post-processing record ${recordPath}: ${field}`);
    }
    return value;
  }

  async function listProcessing(taskId: string): Promise<ProcessingRecords> {
    const directory = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/post-processing`;
    let entries;
    try {
      entries = await fs.list(directory, { includeDirs: false });
    } catch (error) {
      if (isFileNotFound(error)) return { started: [], deferred: new Set(), deferCounts: new Map(), deferReasons: new Map(), deferTimes: new Map(), failed: new Set(), paths: [] };
      throw error;
    }
    const started: ProcessingStartedRecord[] = [];
    const deferred = new Set<string>();
    const deferCounts = new Map<string, number>();
    const deferReasons = new Map<string, string>();
    const deferTimes = new Map<string, string>();
    const failed = new Set<string>();
    const sequenceSignatures = new Map<number, string>();
    const tokenSequences = new Map<string, number>();
    const paths: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile || entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
      paths.push(entry.path);
      const parsed: unknown = JSON.parse(await fs.read(entry.path));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`invalid post-processing record ${entry.path}: not an object`);
      }
      const value = parsed as Record<string, unknown>;
      if (value.schema_version !== 1) {
        throw new Error(`invalid post-processing record ${entry.path}: schema_version`);
      }
      if (value.taskId !== taskId) {
        throw new Error(`invalid post-processing record ${entry.path}: taskId`);
      }
      const token = requireProcessingString(value.token, 'token', entry.path);
      const kind = requireProcessingString(value.kind, 'kind', entry.path);
      if (kind === 'ats_post_processing_started') {
        if (!entry.name.endsWith('-started.json')) throw new Error(`invalid started record name ${entry.path}`);
        if (!isSafePositiveInteger(value.sequence)) throw new Error(`invalid started record ${entry.path}: sequence`);
        if (typeof value.sourceDigest !== 'string' || value.sourceDigest.length === 0) {
          throw new Error(`invalid started record ${entry.path}: sourceDigest`);
        }
        const processorName = typeof value.processorName === 'string' && value.processorName.length > 0
          ? value.processorName : undefined;
        requireProcessingString(value.startedAt, 'startedAt', entry.path);
        const sequence = value.sequence;
        const signature = `${token}\u0000${value.sourceDigest}\u0000${processorName ?? ''}`;
        const priorSignature = sequenceSignatures.get(sequence);
        if (priorSignature !== undefined && priorSignature !== signature) {
          throw new Error(`conflicting post-processing started sequence ${sequence} for ${taskId}`);
        }
        const priorSequence = tokenSequences.get(token);
        if (priorSequence !== undefined && priorSequence !== sequence) {
          throw new Error(`conflicting post-processing token ${token} sequences ${priorSequence}/${sequence}`);
        }
        sequenceSignatures.set(sequence, signature);
        tokenSequences.set(token, sequence);
        started.push({
          token, sequence, sourceDigest: value.sourceDigest,
          ...(processorName !== undefined ? { processorName } : {}),
          path: entry.path,
        });
      } else if (kind === 'ats_post_processing_defer') {
        if (!entry.name.endsWith('.defer.json')) throw new Error(`invalid defer record name ${entry.path}`);
        if (value.count === undefined) {
          // Historical no-count defer only proves that a defer happened; it is
          // not a numeric count and cannot be multiplied from record count.
        } else {
          const count = value.count;
          if (!isSafePositiveInteger(count)) throw new Error(`invalid defer record ${entry.path}: count`);
          deferCounts.set(token, Math.max(deferCounts.get(token) ?? 0, count));
        }
        if (value.sequence !== undefined && !isSafePositiveInteger(value.sequence)) {
          throw new Error(`invalid defer record ${entry.path}: sequence`);
        }
        deferred.add(token);
        if (typeof value.reason === 'string') deferReasons.set(token, value.reason);
        if (typeof value.deferredAt === 'string') deferTimes.set(token, value.deferredAt);
      } else if (kind === 'ats_post_processing_failure') {
        if (!entry.name.endsWith('.failure.json')) throw new Error(`invalid failure record name ${entry.path}`);
        if (typeof value.error !== 'object' || value.error === null) {
          throw new Error(`invalid failure record ${entry.path}: error`);
        }
        if (value.sequence !== undefined && !isSafePositiveInteger(value.sequence)) {
          throw new Error(`invalid failure record ${entry.path}: sequence`);
        }
        failed.add(token);
      } else {
        throw new Error(`unknown post-processing record kind ${kind} at ${entry.path}`);
      }
    }
    const startedTokens = new Set(started.map(record => record.token));
    for (const token of deferred) {
      if (failed.has(token)) throw new Error(`conflicting post-processing exits for token ${token} of ${taskId}`);
    }
    for (const token of [...deferred, ...failed]) {
      if (!startedTokens.has(token)) throw new Error(`orphan post-processing exit for token ${token} of ${taskId}`);
    }
    started.sort((left, right) => left.sequence - right.sequence);
    return { started, deferred, deferCounts, deferReasons, deferTimes, failed, paths };
  }

  function confirmProcessingRecords(records: ProcessingRecords): void {
    for (const recordPath of records.paths) {
      confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: recordPath });
    }
  }

  function isEexist(error: unknown): boolean {
    return typeof error === 'object' && error !== null
      && (error as NodeJS.ErrnoException).code === 'EEXIST';
  }

  function canonicalRecordJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
    if (Array.isArray(value)) return `[${value.map(canonicalRecordJson).join(',')}]`;
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalRecordJson(record[key])}`).join(',')}}`;
  }

  /** Publish one immutable processing record; never overwrite an existing exit. */
  async function publishProcessingRecordExclusive(
    taskId: string,
    name: string,
    document: Record<string, unknown>,
  ): Promise<void> {
    await requireConfirmedQueueProtocol(fs);
    const directory = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/post-processing`;
    const recordPath = `${directory}/${name}`;
    await fs.ensureDir(directory);
    const bytes = JSON.stringify(document, null, 2);
    const stagingPath = `${directory}/.${name}.staging-${newUuid()}`;
    try {
      const receipt = await fs.writeAtomic(stagingPath, bytes);
      if (receipt.kind !== 'durable') throw new Error(`post-processing staging was not durable (${receipt.kind})`);
      fs.syncSync(stagingPath);
      fs.syncSync(directory);
      try {
        fs.linkExclusiveSync(stagingPath, recordPath);
      } catch (error) {
        if (!isEexist(error)) throw error;
        const existing = JSON.parse(await fs.read(recordPath)) as unknown;
        if (canonicalRecordJson(existing) !== canonicalRecordJson(document)) {
          throw new Error(`post-processing record conflict at ${recordPath}`);
        }
        fs.syncSync(recordPath);
        fs.syncSync(directory);
        return;
      }
      fs.syncSync(recordPath);
      fs.syncSync(directory);
    } finally {
      await fs.delete(stagingPath).catch(() => { /* silent: staging has no authority */ });
    }
  }

  async function writeDurableDeferCount(taskId: string, count: number): Promise<void> {
    await requireConfirmedQueueProtocol(fs);
    const directory = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}`;
    const recordPath = `${directory}/post-process.defer-count`;
    await fs.ensureDir(directory);
    const receipt = await fs.writeAtomic(recordPath, String(count));
    if (receipt.kind !== 'durable') throw new Error(`defer count was not durable (${receipt.kind})`);
    fs.syncSync(recordPath);
    fs.syncSync(directory);
  }

  async function readDeferCount(taskId: string): Promise<number | 'corrupt' | 'unreadable'> {
    try {
      const raw = await fs.read(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/post-process.defer-count`);
      if (!/^(0|[1-9][0-9]*)$/.test(raw)) return 'corrupt';
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 0) return 'corrupt';
      return parsed;
    } catch (error) {
      if (isFileNotFound(error)) return 0;
      return 'unreadable';
    }
  }

  function processingProcessorName(task: AnyTask): string {
    return (task as { postProcessor?: string }).postProcessor ?? 'identity';
  }

  async function beginProcessingLocked(task: AnyTask, sourceDigest: string): Promise<ProcessingAdmission> {
    if (processingStopped) return { kind: 'held', reason: 'completion_owner_stopping' };
    const taskId = String(task.id);
    const ownership = await inspect(taskId);
    if (ownership.kind === 'committed') return { kind: 'owned', state: 'committed' };
    if (ownership.kind === 'pending') return { kind: 'owned', state: 'pending' };
    if (ownership.kind === 'held') return { kind: 'held', reason: ownership.reason };
    if (failedProcessing.has(taskId)) {
      return { kind: 'held', reason: failedProcessing.get(taskId) ?? 'post_process_failed' };
    }
    const records = await listProcessing(taskId);
    confirmProcessingRecords(records);
    if (records.failed.size > 0) return { kind: 'held', reason: 'post_process_failed' };
    const last = records.started.at(-1);
    const processorName = processingProcessorName(task);
    if (last !== undefined) {
      if (runningProcessing.get(taskId) === last.token) return { kind: 'owned', state: 'running' };
      if (!records.deferred.has(last.token)) {
        return { kind: 'held', reason: 'post_process_outcome_unconfirmed' };
      }
      if ((records.deferCounts.get(last.token) ?? 0) >= MAX_POST_PROCESSOR_DEFERS) {
        // An exhausted defer is a terminal decision; never publish a fourth
        // started record before the fixed failure completion is committed.
        return { kind: 'held', reason: 'post_process_defer_exhausted' };
      }
      if (last.sourceDigest !== sourceDigest) return { kind: 'held', reason: 'post_process_input_changed' };
      if (last.processorName !== undefined && last.processorName !== processorName) {
        return { kind: 'held', reason: 'post_process_processor_changed' };
      }
    }
    const token = newUuid();
    const sequence = (last?.sequence ?? 0) + 1;
    await publishProcessingRecordExclusive(taskId, `${String(sequence).padStart(8, '0')}-${token}-started.json`, {
      schema_version: 1,
      kind: 'ats_post_processing_started',
      taskId,
      token,
      sequence,
      sourceDigest,
      processorName,
      startedAt: now(),
    });
    processingMeta.set(token, { sourceDigest, processorName });
    runningProcessing.set(taskId, token);
    return { kind: 'run', token };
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
      if (item.receipt?.kind === 'conflict') {
        return { kind: 'held', reason: formatErr(item.receipt.error), ...(item.submissionPath !== undefined ? { evidencePath: item.submissionPath } : {}) };
      }
      return { kind: 'pending', ...(item.submissionPath !== undefined ? { evidencePath: item.submissionPath } : {}) };
    }
    const retained = [...captures.values()].find(item => item.id === taskId);
    if (retained !== undefined) {
      const error = retained.receipt !== undefined && retained.receipt.kind !== 'committed'
        ? retained.receipt.error : retained.captureError ?? 'completion capture retained';
      return { kind: 'held', reason: formatErr(error), ...(retained.candidatePath !== undefined ? { evidencePath: retained.candidatePath } : {}) };
    }
    const submission = await readCompletionSubmission(fs, taskId);
    if (submission.kind === 'unknown') {
      return { kind: 'held', reason: submission.reason, evidencePath: submission.path };
    }
    if (submission.kind === 'ok') {
      const current = await readTaskAt(`${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`)
        ?? await readTaskAt(`${TASKS_QUEUES_RUNNING_DIR}/${taskId}.json`);
      if (current !== undefined && !sameTaskIdentity(current, submission.submission.task)) {
        return { kind: 'held', reason: `completion submission task snapshot conflicts with current queue task ${taskId}`, evidencePath: submission.path };
      }
      return { kind: 'pending', evidencePath: submission.path };
    }
    return { kind: 'absent' };
  }

  async function retry(): Promise<void> {
    const errors: unknown[] = [];
    if (recoveryPending) await recover(errors);
    for (const [id, item] of [...pending]) {
      if (item.receipt?.kind === 'conflict' || item.receipt?.kind === 'invalid_result') continue;
      try {
        const receipt = await mutationQueue.run(id, () => advance(item));
        if (receipt.kind === 'pending_confirmation') errors.push(receipt.error);
      } catch (error) {
        // silent: pending capture survives and the aggregate schedules retry.
        errors.push(error); blocked(id, 'completion_retry', error);
      }
    }
    for (const item of [...captures.values()]) {
      if (item.candidatePayload === undefined || item.candidateError === undefined) continue;
      try {
        const path = await retainCandidate(item, item.receipt ?? 'retry candidate');
        if (path === undefined || item.candidateError !== undefined) {
          errors.push(item.candidateError ?? new Error(`Candidate write not confirmed for ${item.id}`));
        }
      } catch (error) {
        // silent: candidate payload survives and the aggregate schedules retry.
        errors.push(error); blocked(item.id, 'completion_candidate', error);
      }
    }
    for (const seed of [...pendingDeferSeeds.values()]) {
      try {
        const disposition = await advanceDefer(seed);
        if (disposition.kind === 'held') {
          errors.push(new Error(disposition.reason));
        }
      } catch (error) {
        // silent: the seed and original reason stay owned for the next retry.
        errors.push(error); blocked(seed.taskId, 'post_process_defer', error);
      }
    }
    for (const [key, exit] of [...pendingExits]) {
      try {
        if (exit.kind === 'failure') {
          await advanceExit(exit.taskId, key);
          continue;
        }
        await mutationQueue.run(exit.taskId, async () => {
          if (exit.countPath !== undefined && exit.count !== undefined) {
            await writeDurableDeferCount(exit.taskId, exit.count);
          }
          await publishProcessingRecordExclusive(exit.taskId, exit.name, exit.document);
          pendingExits.delete(key);
          pendingDeferCounts.delete(`${exit.taskId}:${exit.token}:defer`);
          pendingDeferSeeds.delete(key);
          if (runningProcessing.get(exit.taskId) === exit.token) runningProcessing.delete(exit.taskId);
        });
      } catch (error) {
        // silent: the same fixed exit stays owned and the aggregate schedules retry.
        errors.push(error); blocked(exit.taskId, `post_process_${exit.kind}`, error);
      }
    }
    for (const id of [...projections.keys()]) await flushProjection(id, errors);
    await publishPendingPackets(errors);
    if (errors.length) throw new AggregateError(errors, 'Completion work remains pending');
  }

  function retryPendingCompletions(): Promise<void> {
    const current = retryTail.then(retry, retry);
    retryTail = current;
    return track(current);
  }

  function observe(): CompletionOwnerObservation {
    const unsafe: string[] = [];
    const recoverable = [...packets.keys()];
    for (const item of captures.values()) {
      if (item.candidateError !== undefined) unsafe.push(`candidate:${item.id}/${item.captureId}`);
      if (item.receipt?.kind === 'pending_confirmation' && pending.get(item.id) !== item) {
        unsafe.push(`capture:${item.id}/${item.captureId}`);
      }
    }
    for (const [id, item] of pending) {
      const receipt = item.receipt;
      if (receipt?.kind === 'conflict') continue;
      if (receipt?.kind === 'invalid_result') {
        unsafe.push(id);
        continue;
      }
      if (receipt?.kind === 'pending_confirmation' && receipt.record
        && receipt.stage !== 'write_envelope' && receipt.stage !== 'confirm_envelope' && receipt.stage !== 'confirm_existing') {
        recoverable.push(id);
      } else {
        unsafe.push(id);
      }
    }
    for (const id of projections.keys()) recoverable.push(`projection:${id}`);
    for (const exit of pendingExits.values()) unsafe.push(`exit:${exit.taskId}:${exit.token}:${exit.kind}`);
    for (const seed of pendingDeferSeeds.values()) unsafe.push(`exit:${seed.taskId}:${seed.token}:defer`);
    for (const slot of unsafeFailureSlots) unsafe.push(`unsafe-failure:${slot}`);
    if (recoveryPending) recoverable.push('completion_recovery');
    return { unsafe: [...new Set(unsafe)], recoverable: [...new Set(recoverable)] };
  }

  async function beginProcessing(task: AnyTask, sourceDigest: string): Promise<ProcessingAdmission> {
    try {
      // Keep the direct writer's protocol refusal ahead of any input probe.
      await requireConfirmedQueueProtocol(fs);
      return await mutationQueue.run(String(task.id), async () => {
        // The legacy entry may not bypass input confirmation: a started record
        // authorizes handler execution only when the exact input is visible and
        // confirmed. Production uses prepareAndBeginProcessing for digesting.
        const input = await readPostProcessInput(fs, `${TASKS_QUEUES_RESULTS_DIR}/${String(task.id)}`);
        if (input === undefined) return { kind: 'held', reason: 'post_process_input_missing' };
        return beginProcessingLocked(task, sourceDigest);
      });
    } catch (error) {
      return { kind: 'held', reason: `post_process_admission_unconfirmed: ${formatErr(error)}`, error };
    }
  }

  async function prepareAndBeginProcessing(
    task: AnyTask,
    source: { readonly content: string; readonly sourceIsError: boolean },
  ): Promise<ProcessingAdmission> {
    const taskId = String(task.id);
    const captured = { content: source.content, sourceIsError: source.sourceIsError };
    try {
      return await mutationQueue.run(taskId, async () => {
        const ownership = await inspect(taskId);
        if (ownership.kind === 'committed') return { kind: 'owned', state: 'committed' };
        if (ownership.kind === 'pending') return { kind: 'owned', state: 'pending' };
        if (ownership.kind === 'held') return { kind: 'held', reason: ownership.reason };
        const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}`;
        try {
          await writePostProcessInput(fs, resultDir, captured.content, captured.sourceIsError);
          const confirmed = await readPostProcessInput(fs, resultDir);
          if (confirmed === undefined
              || confirmed.content !== captured.content
              || confirmed.source_is_error !== captured.sourceIsError) {
            return { kind: 'held', reason: 'post_process_input_unconfirmed' };
          }
        } catch (error) {
          return { kind: 'held', reason: `post_process_input_unconfirmed: ${formatErr(error)}`, error };
        }
        const digest = sha256Hex(JSON.stringify({
          content: captured.content,
          sourceIsError: captured.sourceIsError,
          postProcessor: (task as { postProcessor?: string }).postProcessor ?? null,
        }));
        return beginProcessingLocked(task, digest);
      });
    } catch (error) {
      return { kind: 'held', reason: `post_process_admission_unconfirmed: ${formatErr(error)}`, error };
    }
  }

  function finishProcessingDefer(taskId: string, token: string, reason: string, task?: AnyTask): Promise<DeferDisposition> {
    const key = `${taskId}:${token}:defer`;
    if (!pendingDeferSeeds.has(key)) {
      pendingDeferSeeds.set(key, {
        taskId, token, reason,
        capturedAtMs: Date.now(),
        capturedAt: now(),
        ...(task !== undefined ? { task } : {}),
      });
    }
    return track(Promise.resolve().then(() => advanceDefer(pendingDeferSeeds.get(key)!)).finally(wake));
  }

  async function advanceDefer(seed: { readonly taskId: string; readonly token: string; readonly reason: string; readonly capturedAtMs: number; readonly capturedAt: string; readonly task?: AnyTask }): Promise<DeferDisposition> {
    const { taskId, token } = seed;
    const key = `${taskId}:${token}:defer`;
    // The seed is owned before this first await; a gate failure rejects the
    // caller but never loses the reason.
    await requireConfirmedQueueProtocol(fs);
    return mutationQueue.run(taskId, async (): Promise<DeferDisposition> => {
      try {
        const records = await listProcessing(taskId);
        confirmProcessingRecords(records);
        if (records.failed.has(token)) {
          pendingDeferSeeds.delete(key);
          return { kind: 'held', reason: 'post_process_failed' };
        }
        const latest = records.started.at(-1);
        if (latest === undefined || latest.token !== token) {
          return { kind: 'held', reason: 'post_process_outcome_unconfirmed' };
        }
        const existing = records.deferCounts.get(token);
        if (existing !== undefined) {
          pendingDeferSeeds.delete(key);
          if (runningProcessing.get(taskId) === token) runningProcessing.delete(taskId);
          return existing >= MAX_POST_PROCESSOR_DEFERS
            ? { kind: 'exhausted', count: existing }
            : { kind: 'retry', count: existing };
        }
        let count = pendingDeferCounts.get(key);
        if (count === undefined) {
          const legacy = await readDeferCount(taskId);
          if (legacy === 'corrupt') return { kind: 'held', reason: 'defer_counter_corrupt' };
          if (legacy === 'unreadable') return { kind: 'held', reason: 'defer_counter_unreadable' };
          count = Math.max(legacy, ...records.deferCounts.values()) + 1;
          pendingDeferCounts.set(key, count);
        }
        let pending = pendingExits.get(key);
        if (pending === undefined) {
          pending = {
            taskId, token, kind: 'defer', name: `${token}.defer.json`,
            document: {
              schema_version: 1, kind: 'ats_post_processing_defer',
              taskId, token, sequence: latest.sequence, count,
              reason: seed.reason, deferredAt: seed.capturedAt,
            },
            countPath: `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/post-process.defer-count`, count,
          };
          pendingExits.set(key, pending);
        }
        await writeDurableDeferCount(taskId, count);
        await publishProcessingRecordExclusive(taskId, pending.name, pending.document);
        pendingExits.delete(key);
        pendingDeferCounts.delete(key);
        pendingDeferSeeds.delete(key);
        if (runningProcessing.get(taskId) === token) runningProcessing.delete(taskId);
        if (count < MAX_POST_PROCESSOR_DEFERS) return { kind: 'retry', count };
        if (seed.task !== undefined) {
          const failure = postProcessFailureResult(seed.reason);
          const captured = capture(seed.task, failure.result, failure.options, token,
            seed.capturedAt, true);
          const completion = await advance(captured);
          return { kind: 'exhausted', count, completion };
        }
        return { kind: 'exhausted', count };
      } catch (error) {
        // silent: the fixed seed/exit stays owned and retry resumes the same count.
        blocked(taskId, 'post_process_defer', error);
        return { kind: 'held', reason: formatErr(error) };
      }
    });
  }

  function finishProcessingFailure(taskId: string, token: string, error: unknown): Promise<void> {
    const key = `${taskId}:${token}:failure`;
    if (!pendingExits.has(key)) {
      // The raw value is registered first; the encoder may fail without
      // replacing the original error or removing its unsafe obligation.
      let capture;
      try {
        capture = captureFailureEvidence(error);
      } catch (encodeError) {
        capture = {
          evidence: {
            schema_version: 2 as const,
            root: { kind: 'unsupported' as const, path: '$', type: 'encoder_failed' },
            nodes: [],
          },
          unsafe: true,
          diagnostics: [`encoder_failed:${formatErr(encodeError)}`],
          original: error,
        };
      }
      pendingExits.set(key, {
        taskId, token, kind: 'failure', name: `${token}.failure.json`,
        document: {
          schema_version: 1, kind: 'ats_post_processing_failure',
          taskId, token, error: capture.evidence,
          errorUnsafe: capture.unsafe,
          ...(capture.diagnostics.length > 0 ? { errorDiagnostics: capture.diagnostics } : {}),
          failedAt: now(),
        },
        original: error,
      });
    }
    return track(Promise.resolve().then(() => advanceExit(taskId, key)).finally(wake));
  }

  async function advanceExit(taskId: string, key: string): Promise<void> {
    // The candidate is already owned; this is the first await.
    await requireConfirmedQueueProtocol(fs);
    await mutationQueue.run(taskId, async () => {
      const pending = pendingExits.get(key);
      if (pending === undefined) return;
      const records = await listProcessing(taskId);
      confirmProcessingRecords(records);
      const latest = records.started.at(-1);
      if (latest === undefined || latest.token !== pending.token) {
        throw new Error(`post-processing exit token ${pending.token} is not the current started record`);
      }
      if (records.failed.has(pending.token)) {
        pendingExits.delete(key);
        return;
      }
      const fixed = pending.document.sequence === undefined
        ? { ...pending, document: { ...pending.document, sequence: latest.sequence } }
        : pending;
      if (fixed !== pending) pendingExits.set(key, fixed);
      await publishProcessingRecordExclusive(taskId, fixed.name, fixed.document);
      pendingExits.delete(key);
      if (fixed.document.errorUnsafe === true) unsafeFailureSlots.add(`${taskId}:${pending.token}`);
      const evidence = fixed.document.error as CapturedFailureEvidence;
      failedProcessing.set(taskId, `post_process_failure: ${projectFailureEvidence(evidence, pending.token)}`);
    });
  }

  function completeProcessing(
    task: AnyTask,
    token: string,
    result: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
  ): Promise<CompletionCommitReceipt> {
    const captured = capture(task, result, options, token);
    return track(mutationQueue.run(captured.id, async () => {
      const receipt = await advance(captured);
      if (receipt.kind === 'committed' && runningProcessing.get(captured.id) === token) {
        runningProcessing.delete(captured.id);
        processingMeta.delete(token);
      }
      return receipt;
    }).finally(wake));
  }

  function complete(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt> {
    const captured = capture(task, result, options);
    return track(mutationQueue.run(captured.id, () => advance(captured)).finally(wake));
  }

  function completeLocked(task: AnyTask, result: TaskCompletionResult, options: TaskCompletionCommitOptions): Promise<CompletionCommitReceipt> {
    const captured = capture(task, result, options);
    return track(Promise.resolve().then(() => advance(captured)).finally(wake));
  }

  async function recoverCompletions(): Promise<void> {
    recoveryPending = true;
    const errors: unknown[] = [];
    await recover(errors);
    if (errors.length > 0) throw new AggregateError(errors, 'Completion recovery remains pending');
  }

  async function initialize(): Promise<void> {
    recoveryPending = true;
    const errors: unknown[] = [];
    await recover(errors);
    // Initialization still starts the existing delivery retry driver. The scan
    // errors remain represented by recoveryPending and are reported by retry().
    await deliveryDriver.initialize();
  }

  return {
    complete,
    completeLocked,
    completeTerminal: complete,
    completeTerminalLocked: completeLocked,
    async recoverCompletions() { return track(recoverCompletions()); },
    async initialize() { return track(initialize()); },
    requestStop() {
      processingStopped = true;
      deliveryDriver.requestStop();
    },
    async whenIdle() {
      while (active.size > 0) await Promise.allSettled([...active]);
      // silent: observe() below reports the retained unsafe/recoverable work.
      await retryTail.catch(() => undefined);
      await deliveryDriver.whenIdle();
      if (active.size > 0) {
        await Promise.allSettled([...active]);
        await deliveryDriver.whenIdle();
      }
      const observation = observe();
      if (observation.unsafe.length) throw new Error(`Unsaved completion work: ${observation.unsafe.join(',')}`);
    },
    observe,
    inspect,
    prepareAndBeginProcessing,
    beginProcessing,
    finishProcessingDefer,
    finishProcessingFailure,
    completeProcessing,
    retryPendingCompletions,
  };
}
