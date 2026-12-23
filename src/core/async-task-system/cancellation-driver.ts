/**
 * @module L4.AsyncTaskSystem.CancellationDriver
 * Phase 2302 Step D: automatic restart-cancellation recovery.
 *
 * ATS owns the cancel intent, the exact target binding, the recheck cadence and
 * task completion. It calls the SubAgent port only through requestStop/queryStop
 * and consumes a real owner outcome; it never starts, resumes, or takes over a
 * dead owner.
 */

import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import { emitRecoveryFailed } from './audit-emit.js';
import { readCancelIntent } from './cancel-intent.js';
import { TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RESULTS_DIR, TASKS_QUEUES_RUNNING_DIR } from './dirs.js';
import { SubAgentTaskSchema } from './task-schemas.js';
import { readTaskCompletionRecord } from './processed-result-store.js';
import { readTaskExecutionLinkForQuery } from './execution-consumer.js';
import type { PostProcessor } from './post-processors/types.js';
import type { DeliverySink, ExecutionContextNoticeInbox, FullTaskId, SubAgentTask, TaskExecutionPort, TaskExecutionOutcome, TaskExecutionIdentity, TaskSourceOutcome, TaskStopObservation } from './types.js';
import {
  CANCELLATION_BACKOFF_BASE_MS,
  CANCELLATION_ERROR_RECHECK_MS,
  CANCELLATION_RECHECK_CAP_MS,
  nextBackoffMs,
  publishCancellationObservation,
  persistResolvedCancelTarget,
  readLatestCancellationObservation,
  resolveCancellationTarget,
  type CancellationObservationRecord,
} from './cancellation-recovery.js';
import {
  consumeObservedTaskOutcome,
  type ConsumeObservedOutcomeDeps,
  type ObservedOutcomeConsumption,
} from './subagent-executor.js';
import type { UnifiedCompletionPort } from './unified-producer.js';
import type { CompletionProcessingPort } from './completion-owner.js';
import type { TaskMutationQueue } from './task-mutation-queue.js';
import { readCancelTarget } from './cancel-target.js';
import { captureFailureEvidence } from './failure-evidence.js';
import { createCancellationFailureStore, type CancellationFailureStore } from './cancellation-failure-store.js';
import type { CompletionOwnership } from './completion-owner.js';

const PERIODIC_SCAN_MS = 60_000;

export interface CancellationDriverDeps {
  readonly fs: FileSystem;
  readonly execution: TaskExecutionPort;
  readonly auditWriter: AuditLog;
  readonly mutationQueue: TaskMutationQueue;
  readonly completion: UnifiedCompletionPort;
  readonly processing: CompletionProcessingPort;
  /** Fixed read-only owner query; system binds completionOwner.inspect. */
  readonly inspectCompletion: (taskId: string) => Promise<CompletionOwnership>;
  readonly postProcessors: Map<string, PostProcessor>;
  readonly deliverySink: DeliverySink;
  readonly selfInbox?: ExecutionContextNoticeInbox;
  readonly onWaitScheduled?: ConsumeObservedOutcomeDeps['onWaitScheduled'];
  /** Registers the run in ATS held-work so shutdown observes it. */
  readonly hold?: (taskId: string, operation: () => Promise<void>) => Promise<void>;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly backoffBaseMs?: number;
}

export interface CancellationDriverObservation {
  readonly active: readonly string[];
  readonly scheduled: readonly string[];
  readonly stopped: boolean;
  readonly failures: ReadonlyArray<{
    readonly context: string;
    readonly error: unknown;
    readonly taskId?: string;
    readonly auditError?: unknown;
    readonly atMs: number;
  }>;
  readonly unsaved: readonly string[];
}

interface TaskSchedule {
  readonly taskId: string;
  attempt: number;
  action?: 'read_evidence' | 'advance_round';
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  nextAt?: number;
  dueMonoMs?: number;
  initializing?: boolean;
}

function errorCategory(outcome: TaskSourceOutcome): string {
  if (typeof outcome.cause === 'object' && outcome.cause !== null
    && 'name' in outcome.cause && typeof outcome.cause.name === 'string') {
    return outcome.cause.name;
  }
  return outcome.kind === 'interrupted' ? 'TaskExecutionInterrupted' : 'TaskExecutionFailed';
}

function executionContextCode(outcome: TaskSourceOutcome): string {
  const cause = outcome.cause;
  if (typeof cause === 'object' && cause !== null && 'code' in cause
      && typeof cause.code === 'string' && cause.code.length > 0) return cause.code;
  return 'execution_context';
}

/** Map the owner's settled outcome into the shared consumer shape. */
function toExecutionOutcome(outcome: TaskSourceOutcome): TaskExecutionOutcome {
  const base = {
    content: outcome.content,
    sourceIsError: outcome.kind !== 'completed',
    sourceKind: outcome.kind,
    ...(outcome.kind !== 'completed' ? { errorCategory: errorCategory(outcome) } : {}),
  };
  if (outcome.recovery === 'execution_context') {
    return {
      ...base,
      blocked: {
        kind: 'execution_context',
        code: executionContextCode(outcome),
        content: outcome.content,
        ...(outcome.evidenceRef !== undefined ? { evidenceRef: outcome.evidenceRef } : {}),
        execution: outcome.identity,
      },
    };
  }
  if (outcome.kind === 'failed' && outcome.recovery === 'uncertain_side_effect') {
    return { ...base, uncertain: { reason: outcome.content } };
  }
  return base;
}

export class CancellationDriver {
  private readonly schedules = new Map<string, TaskSchedule>();
  private readonly active = new Map<string, Promise<void>>();
  private stopped = false;
  private initialized = false;
  private scanTimer?: ReturnType<typeof setInterval>;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly backoffBaseMs: number;
  private readonly observationSequence = new Map<string, number>();
  private readonly pendingObservation = new Map<string, { readonly path: string; readonly record: CancellationObservationRecord; readonly phase: 'requesting' | 'result'; readonly captureId: string }>();
  private initializePromise?: Promise<void>;
  private scanInFlight?: Promise<void>;
  private readonly failures = new Map<string, { readonly context: string; readonly error: unknown; readonly taskId?: string; readonly auditError?: unknown; readonly atMs: number }>();
  private readonly failureStore: CancellationFailureStore;
  private failureRetryTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: CancellationDriverDeps) {
    this.now = deps.now ?? Date.now;
    this.monotonicNow = deps.monotonicNow ?? (() => performance.now());
    this.backoffBaseMs = deps.backoffBaseMs ?? CANCELLATION_BACKOFF_BASE_MS;
    this.failureStore = createCancellationFailureStore({
      fs: deps.fs, auditWriter: deps.auditWriter, now: this.now,
    });
  }

  observe(): CancellationDriverObservation {
    const scheduled = [...this.schedules.values()]
      .filter(value => value.timer !== undefined || value.running)
      .map(value => value.taskId);
    return {
      active: [...this.active.keys()],
      scheduled,
      stopped: this.stopped,
      failures: [...this.failures.values()].map(failure => ({ ...failure })),
      unsaved: this.failureStore.observe().unsafe,
    };
  }

  async initialize(): Promise<void> {
    if (this.stopped) return;
    if (this.initialized) return;
    if (this.initializePromise === undefined) {
      this.initializePromise = this.initializeOnce().finally(() => {
        this.initializePromise = undefined;
      });
    }
    await this.initializePromise;
  }

  private async initializeOnce(): Promise<void> {
    let failure: unknown;
    try {
      await this.failureStore.recover();
      this.scanInFlight = this.scanRunning('initial');
      await this.scanInFlight;
    } catch (error) {
      // silent: retained and rethrown after the shared promise is cleared.
      failure = error;
    } finally {
      if (this.scanInFlight !== undefined) this.scanInFlight = undefined;
    }
    if (failure !== undefined) {
      // The caller's initialization owns the retry/cleanup contract for a
      // failed initial scan. Do not report a half-initialized driver as ready.
      this.initialized = false;
      throw failure;
    }
    if (this.stopped) return;
    this.initialized = true;
    if (this.scanTimer === undefined) {
      this.scanTimer = setInterval(() => {
        void this.scanNow().catch(error => {
          this.auditFailure('cancellation_scan', error);
        });
      }, PERIODIC_SCAN_MS);
      this.scanTimer.unref?.();
    }
  }

  private scanNow(): Promise<void> {
    if (this.scanInFlight !== undefined) return this.scanInFlight;
    const scan = this.scanRunning('periodic').catch(error => {
      this.auditFailure('cancellation_scan', error);
    }).finally(() => {
      if (this.scanInFlight === scan) this.scanInFlight = undefined;
    });
    this.scanInFlight = scan;
    return scan;
  }

  /** Wake only requests a schedule; a persisted future deadline is never cleared by a wake. */
  wake(taskId: string): void {
    const key = `wake:${taskId}`;
    if (this.active.has(key)) return;
    const work = this.ensureScheduled(taskId).catch(error => {
      this.auditFailure('cancellation_wake', error, taskId);
    }).finally(() => {
      if (this.active.get(key) === work) this.active.delete(key);
    });
    this.active.set(key, work);
  }

  private async ensureScheduled(taskId: string): Promise<void> {
    if (this.stopped) return;
    const schedule = this.scheduleFor(taskId);
    if (schedule.running || schedule.initializing) return;
    if (schedule.timer !== undefined && schedule.dueMonoMs !== undefined && schedule.dueMonoMs > this.monotonicNow()) return;
    schedule.initializing = true;
    try {
      let latest;
      try {
        latest = await readLatestCancellationObservation(this.deps.fs, taskId);
      } catch (error) {
        this.auditFailure('cancellation_deadline_restore', error, taskId);
        this.arm(schedule, CANCELLATION_RECHECK_CAP_MS, 'read_evidence');
        return;
      }
      if (latest.kind === 'ok') {
        if (latest.record.schema_version === 2) {
          this.observationSequence.set(taskId, latest.record.sequence ?? 0);
          schedule.attempt = latest.record.retryOrdinal ?? schedule.attempt;
          const nextAt = latest.record.nextAtMs;
          if (nextAt !== undefined) {
            const remaining = Math.max(0, nextAt - this.now());
            const savedDelay = latest.record.retryDelayMs
              ?? Math.min(remaining, CANCELLATION_RECHECK_CAP_MS);
            const delay = Math.min(savedDelay, remaining, CANCELLATION_RECHECK_CAP_MS);
            schedule.nextAt = this.now() + delay;
            this.arm(schedule, delay, 'advance_round');
            return;
          }
        } else {
          // v1 has no ordering/round fact: use the latest saved deadline, but
          // never wait more than one recheck interval and never rewrite it.
          const savedNext = latest.record.nextAtMs ?? (this.now() + CANCELLATION_RECHECK_CAP_MS);
          const delay = Math.min(Math.max(0, savedNext - this.now()), CANCELLATION_RECHECK_CAP_MS);
          schedule.attempt = Math.max(schedule.attempt, 6);
          schedule.nextAt = this.now() + delay;
          this.arm(schedule, delay, 'advance_round');
          return;
        }
      }
      if (latest.kind === 'unknown') {
        // Unreadable/conflicting evidence authorizes only a later re-read; it
        // must never trigger an external request.
        this.arm(schedule, CANCELLATION_RECHECK_CAP_MS, 'read_evidence');
        return;
      }
      this.arm(schedule, 0, 'advance_round');
    } finally {
      schedule.initializing = false;
    }
  }

  /** Stop admission and timers; already-started held work keeps running. */
  requestStop(): void {
    this.stopped = true;
    if (this.scanTimer !== undefined) {
      clearInterval(this.scanTimer);
      this.scanTimer = undefined;
    }
    if (this.failureRetryTimer !== undefined) {
      clearTimeout(this.failureRetryTimer);
      this.failureRetryTimer = undefined;
    }
    for (const schedule of this.schedules.values()) {
      if (schedule.timer !== undefined) {
        clearTimeout(schedule.timer);
        schedule.timer = undefined;
      }
    }
  }

  async whenIdle(): Promise<void> {
    const initialization = this.initializePromise;
    if (initialization !== undefined) await initialization.catch(() => undefined);
    if (this.scanInFlight !== undefined) await this.scanInFlight.catch(() => undefined);
    while (this.active.size > 0) {
      await Promise.allSettled([...this.active.values()]);
    }
    await this.failureStore.flush();
  }

  /** ATS initialization retry only; callers must drain after requestStop first. */
  resetAfterFailedInitialize(): void {
    if (this.active.size > 0) throw new Error('Cannot reset an active cancellation driver');
    if (this.scanTimer !== undefined) clearInterval(this.scanTimer);
    this.scanTimer = undefined;
    for (const schedule of this.schedules.values()) {
      if (schedule.timer !== undefined) clearTimeout(schedule.timer);
    }
    this.schedules.clear();
    this.observationSequence.clear();
    if (this.failureRetryTimer !== undefined) clearTimeout(this.failureRetryTimer);
    this.failureRetryTimer = undefined;
    this.stopped = false;
    this.initialized = false;
    this.initializePromise = undefined;
    this.scanInFlight = undefined;
  }

  private scheduleFor(taskId: string): TaskSchedule {
    const existing = this.schedules.get(taskId);
    if (existing !== undefined) return existing;
    const created: TaskSchedule = { taskId, attempt: 0, running: false };
    this.schedules.set(taskId, created);
    return created;
  }

  private arm(schedule: TaskSchedule, delayMs: number, action: 'read_evidence' | 'advance_round' = 'advance_round'): void {
    if (this.stopped) return;
    if (schedule.timer !== undefined) clearTimeout(schedule.timer);
    schedule.action = action;
    schedule.nextAt = schedule.nextAt ?? this.now() + delayMs;
    schedule.dueMonoMs = this.monotonicNow() + delayMs;
    const timer = setTimeout(() => {
      schedule.timer = undefined;
      const remaining = (schedule.dueMonoMs ?? 0) - this.monotonicNow();
      if (remaining > 0) {
        this.arm(schedule, remaining, action);
        return;
      }
      if (action === 'read_evidence') {
        void this.readEvidence(schedule);
        return;
      }
      void this.run(schedule);
    }, Math.max(0, delayMs));
    timer.unref?.();
    schedule.timer = timer;
  }

  private async readEvidence(schedule: TaskSchedule): Promise<void> {
    if (this.stopped || schedule.running) return;
    schedule.running = true;
    const operation = async (): Promise<void> => {
      try {
        const latest = await readLatestCancellationObservation(this.deps.fs, schedule.taskId);
        if (latest.kind === 'ok') {
          this.observationSequence.set(schedule.taskId, latest.record.sequence ?? 0);
          schedule.attempt = latest.record.retryOrdinal ?? schedule.attempt;
          const nextAt = latest.record.nextAtMs;
          const remaining = nextAt !== undefined ? Math.max(0, nextAt - this.now()) : 0;
          schedule.action = 'advance_round';
          schedule.nextAt = this.now() + remaining;
          this.arm(schedule, remaining, 'advance_round');
          return;
        }
        if (latest.kind === 'absent') {
          schedule.action = 'advance_round';
          this.arm(schedule, 0, 'advance_round');
          return;
        }
        this.arm(schedule, CANCELLATION_ERROR_RECHECK_MS, 'read_evidence');
      } catch (error) {
        this.auditFailure('cancellation_read_evidence', error, schedule.taskId);
        this.arm(schedule, CANCELLATION_ERROR_RECHECK_MS, 'read_evidence');
      }
    };
    const held = this.deps.hold !== undefined
      ? this.deps.hold(schedule.taskId, operation)
      : operation();
    const tracked = held.catch(error => {
      this.auditFailure('cancellation_read_evidence', error, schedule.taskId);
    });
    this.active.set(schedule.taskId, tracked);
    try {
      await tracked;
    } finally {
      if (this.active.get(schedule.taskId) === tracked) this.active.delete(schedule.taskId);
      schedule.running = false;
    }
  }

  private async run(schedule: TaskSchedule): Promise<void> {
    if (this.stopped || schedule.running) return;
    schedule.running = true;
    const operation = (): Promise<void> => this.runOnce(schedule.taskId).catch(error => {
      this.auditFailure('cancellation_run', error);
    }).finally(() => {
      schedule.running = false;
    });
    const held = this.deps.hold !== undefined
      ? this.deps.hold(schedule.taskId, operation)
      : operation();
    const tracked = held.catch(error => {
      this.auditFailure('cancellation_held', error);
    });
    this.active.set(schedule.taskId, tracked);
    try {
      await tracked;
    } finally {
      if (this.active.get(schedule.taskId) === tracked) this.active.delete(schedule.taskId);
      if (this.stopped) return;
      if (this.schedules.get(schedule.taskId) === schedule && schedule.nextAt === undefined) {
        this.schedules.delete(schedule.taskId);
      }
    }
  }

  private async scanRunning(_mode: 'initial' | 'periodic'): Promise<void> {
    if (this.stopped) return;
    for (const directory of [TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_PENDING_DIR]) {
      let entries;
      try {
        entries = await this.deps.fs.list(directory, { includeDirs: false });
      } catch (error) {
        if (isFileNotFound(error)) continue;
        // A directory failure is recoverable evidence; other directories and the
        // 60-second rescan continue. Fatal protocol activation remains system-owned.
        this.auditFailure('cancellation_scan_directory', error);
        continue;
      }
      for (const entry of entries) {
        if (this.stopped) return;
        if (!entry.isFile || !entry.name.endsWith('.json')) continue;
        const taskId = entry.name.slice(0, -'.json'.length);
        try {
          const raw = await this.deps.fs.read(entry.path);
          const parsed = JSON.parse(raw) as unknown;
          const task = SubAgentTaskSchema.safeParse(parsed);
          if (!task.success || String(task.data.id) !== taskId) continue;
          const intent = await readCancelIntent(this.deps.fs, taskId);
          if (intent === undefined) continue;
          if (directory === TASKS_QUEUES_PENDING_DIR && intent.sourceQueue === 'pending'
              && !(await this.hasExecutionBinding(taskId))) continue;
          if (this.schedules.has(taskId)) continue;
          await this.ensureScheduled(taskId);
        } catch (error) {
          this.auditFailure('cancellation_scan_task', error, taskId);
        }
      }
    }
  }

  private async hasExecutionBinding(taskId: string): Promise<boolean> {
    try {
      if (await readTaskExecutionLinkForQuery(this.deps.fs, taskId as FullTaskId) !== undefined) return true;
    } catch {
      return true;
    }
    const target = await readCancelTarget(this.deps.fs, taskId);
    return target.kind !== 'absent';
  }

  private auditFailure(context: string, error: unknown, taskId?: string): void {
    const key = `${context}:${taskId ?? '-'}`;
    const prior = this.failures.get(key);
    const failureId = this.failureStore.capture(context, error, taskId);
    this.failures.set(key, {
      context, error: prior?.error ?? error, taskId,
      atMs: prior?.atMs ?? this.now(),
      ...(prior?.auditError !== undefined ? { auditError: prior.auditError } : {}),
    });
    void this.failureStore.flush().then(() => {
      const entry = this.failureStore.entries().find(candidate => candidate.id === failureId);
      if (entry?.auditError !== undefined) {
        this.failures.set(key, { ...this.failures.get(key)!, auditError: entry.auditError });
      }
      if (this.failureStore.observe().unsafe.length > 0) this.scheduleFailureRetry();
    }).catch((flushError: unknown) => {
      // silent: the store retains the raw failure; the driver mirrors the cause.
      this.failures.set(key, { ...this.failures.get(key)!, auditError: flushError });
      this.scheduleFailureRetry();
    });
  }

  private scheduleFailureRetry(): void {
    if (this.stopped || this.failureRetryTimer !== undefined) return;
    this.failureRetryTimer = setTimeout(() => {
      this.failureRetryTimer = undefined;
      void this.failureStore.flush().then(() => {
        if (this.failureStore.observe().unsafe.length > 0) this.scheduleFailureRetry();
      }).catch((error: unknown) => {
        // silent: raw facts stay owned; retry remains scheduled.
        this.auditFailureStoreRetry(error);
        this.scheduleFailureRetry();
      });
    }, CANCELLATION_ERROR_RECHECK_MS);
    this.failureRetryTimer.unref?.();
  }

  private auditFailureStoreRetry(error: unknown): void {
    const key = 'failure_store_retry:-';
    this.failures.set(key, { context: 'failure_store_retry', error, atMs: this.now() });
  }

  /** Private fixed entry used by system for direct cancellation failures. */
  reportFailure(context: string, error: unknown, taskId?: string): void {
    this.auditFailure(context, error, taskId);
  }

  clearFailures(taskId?: string): void {
    if (taskId === undefined) this.failures.clear();
    else for (const [key, failure] of this.failures) if (failure.taskId === taskId) this.failures.delete(key);
  }

  private async readRunningTask(taskId: string): Promise<SubAgentTask | undefined> {
    for (const directory of [TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_PENDING_DIR]) {
      let raw: string;
      try {
        raw = await this.deps.fs.read(`${directory}/${taskId}.json`);
      } catch (error) {
        if (isFileNotFound(error)) continue;
        throw error;
      }
      const parsed = JSON.parse(raw) as unknown;
      const task = SubAgentTaskSchema.safeParse(parsed);
      if (!task.success || String(task.data.id) !== taskId) return undefined;
      return task.data as SubAgentTask;
    }
    return undefined;
  }

  private record(
    taskId: string,
    state: CancellationObservationRecord['state'],
    nextAtMs: number | undefined,
    extra: { requestId?: string; attemptId?: string; reason?: string; evidence?: unknown; stage?: string } = {},
  ): CancellationObservationRecord {
    const observedAtMs = this.now();
    return {
      schema_version: 1,
      kind: 'ats_cancellation_observation',
      taskId,
      ...(extra.requestId !== undefined ? { requestId: extra.requestId } : {}),
      ...(extra.attemptId !== undefined ? { attemptId: extra.attemptId } : {}),
      state,
      ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
      ...(extra.evidence !== undefined ? { evidence: extra.evidence } : {}),
      ...(extra.stage !== undefined ? { stage: extra.stage } : {}),
      observedAtMs,
      ...(nextAtMs !== undefined ? { nextAtMs } : {}),
    };
  }

  private async persistObservation(
    schedule: TaskSchedule,
    record: CancellationObservationRecord,
  ): Promise<boolean> {
    const pending = this.pendingObservation.get(schedule.taskId);
    if (pending !== undefined) {
      const retried = await publishCancellationObservation(this.deps.fs, pending.record, { path: pending.path });
      if (retried.kind === 'confirmed') {
        this.pendingObservation.delete(schedule.taskId);
        this.observationSequence.set(schedule.taskId, pending.record.sequence ?? 0);
        if (pending.record.nextAtMs !== undefined) schedule.nextAt = pending.record.nextAtMs;
        return true;
      }
      this.auditFailure('cancellation_observation',
        retried.kind === 'conflict' ? `conflict:${retried.paths.join(',')}` : formatErr(retried.cause),
        schedule.taskId);
      if (retried.kind === 'held') return false;
      // A conflict is a different durable fact at the same sequence. Preserve
      // both files, advance past the disputed slot, and let a later round write
      // a new sequence instead of rewriting the original.
      this.pendingObservation.delete(schedule.taskId);
      this.observationSequence.set(schedule.taskId, Math.max(
        this.observationSequence.get(schedule.taskId) ?? 0, pending.record.sequence ?? 0));
      return false;
    }

    const sequence = (this.observationSequence.get(schedule.taskId) ?? 0) + 1;
    const requesting = (record.stage ?? record.state) === 'requesting';
    const enriched: CancellationObservationRecord = {
      ...record,
      schema_version: 2,
      sequence,
      // A result observation names the next round; the requesting record owns
      // the current round. Restoring a result must not replay this round.
      retryOrdinal: requesting ? schedule.attempt : schedule.attempt + 1,
      ...(record.nextAtMs !== undefined
        ? { retryDelayMs: Math.max(0, record.nextAtMs - this.now()) }
        : {}),
      stage: record.stage ?? record.state,
    };
    const committed = await publishCancellationObservation(this.deps.fs, enriched);
    if (committed.kind !== 'confirmed') {
      this.auditFailure('cancellation_observation',
        committed.kind === 'conflict' ? `conflict:${committed.paths.join(',')}` : formatErr(committed.cause),
        schedule.taskId);
      if (committed.kind === 'held') {
        const phase = requesting ? 'requesting' as const : 'result' as const;
        this.pendingObservation.set(schedule.taskId, {
          path: committed.path, record: enriched, phase, captureId: newUuid(),
        });
      } else {
        this.observationSequence.set(schedule.taskId, sequence);
      }
      if (enriched.nextAtMs !== undefined) schedule.nextAt = enriched.nextAtMs;
      return false;
    }
    this.observationSequence.set(schedule.taskId, sequence);
    if (record.nextAtMs !== undefined) schedule.nextAt = record.nextAtMs;
    return true;
  }

  private async runOnce(taskId: string): Promise<void> {
    try {
      await this.runOnceInner(taskId);
    } catch (error) {
      // A bad task or unreadable record must not block other tasks. The error is
      // observable and the same task is retried on the error cadence.
      this.auditFailure('cancellation_run_task', error, taskId);
      const schedule = this.scheduleFor(taskId);
      await this.persistObservation(schedule, this.record(taskId, 'unknown', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        reason: 'cancellation_driver_error', evidence: { error: formatErr(error) },
      }));
      await this.scheduleNextError(schedule);
    }
  }

  private async runOnceInner(taskId: string): Promise<void> {
    const schedule = this.scheduleFor(taskId);
    const task = await this.readRunningTask(taskId);
    if (this.stopped) return;
    if (task === undefined) {
      const exists = await this.deps.fs.exists(`${TASKS_QUEUES_RUNNING_DIR}/${taskId}.json`)
        || await this.deps.fs.exists(`${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`);
      if (exists) {
        // A visible but unreadable/invalid task is unknown evidence, not absence.
        this.auditFailure('cancellation_task_unreadable', new Error('task file is visible but unreadable/invalid'), taskId);
        await this.scheduleNextError(schedule);
        return;
      }
      this.schedules.delete(taskId);
      return;
    }
    const intent = await readCancelIntent(this.deps.fs, taskId);
    if (this.stopped) return;
    if (intent === undefined) {
      this.schedules.delete(taskId);
      return;
    }
    let completion: CompletionOwnership;
    try {
      completion = await this.deps.inspectCompletion(taskId);
    } catch (error) {
      this.auditFailure('cancellation_completion_inspect', error, taskId);
      await this.scheduleNextError(schedule);
      return;
    }
    if (completion.kind === 'committed') {
      this.schedules.delete(taskId);
      return;
    }
    if (completion.kind === 'pending' || completion.kind === 'held') {
      await this.persistObservation(schedule, this.record(taskId, 'unknown', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        reason: completion.kind === 'pending' ? 'completion_pending' : `completion_${completion.kind}`,
        evidence: completion.kind === 'held' ? { reason: completion.reason } : undefined,
      }));
      if (completion.kind === 'held') {
        this.auditFailure('cancellation_completion_held', new Error(completion.reason), taskId);
      }
      await this.scheduleNextError(schedule);
      return;
    }
    const authority = await readTaskCompletionRecord(this.deps.fs, taskId);
    if (this.stopped) return;
    if (authority !== undefined) {
      // Completion already owns the terminal move; cancellation must not race it.
      this.schedules.delete(taskId);
      return;
    }

    const existingTarget = await readCancelTarget(this.deps.fs, taskId);
    if (this.stopped) return;
    const requestId = existingTarget.kind === 'ok' ? existingTarget.target.requestId : newUuid();
    const resolved = await resolveCancellationTarget({
      fs: this.deps.fs,
      execution: this.deps.execution,
      taskId,
      requestId,
      resultDir: `${TASKS_QUEUES_RESULTS_DIR}/${taskId}`,
      now: this.now,
    });
    if (resolved.kind === 'unconfirmed') {
      await this.persistObservation(schedule, this.record(taskId, 'unconfirmed', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        reason: resolved.reason, evidence: resolved.evidence,
      }));
      this.scheduleNextError(schedule);
      return;
    }
    if (resolved.kind === 'conflict') {
      await this.persistObservation(schedule, this.record(taskId, 'conflict', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId: resolved.existing.requestId,
        attemptId: resolved.existing.identity.attemptId,
        reason: 'cancel_target_conflict',
        evidence: resolved.evidence,
      }));
      await this.scheduleNextError(schedule);
      return;
    }

    const persisted = await this.deps.mutationQueue.run(taskId, async () => {
      const completed = await readTaskCompletionRecord(this.deps.fs, taskId);
      if (completed !== undefined) return { kind: 'terminal' as const };
      return persistResolvedCancelTarget(this.deps.fs, resolved.target);
    });
    if (persisted.kind === 'terminal') {
      this.schedules.delete(taskId);
      return;
    }
    if (persisted.kind === 'conflict') {
      await this.persistObservation(schedule, this.record(taskId, 'conflict', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId: persisted.existing.requestId,
        attemptId: persisted.existing.identity.attemptId,
        reason: 'cancel_target_conflict',
        evidence: { existing: persisted.existing, candidate: persisted.candidate },
      }));
      await this.scheduleNextError(schedule);
      return;
    }
    const target = persisted.target;
    if (this.stopped) return;

    // Persist the conservative requesting deadline before the side-effecting
    // owner call. A crash after this point must wait the saved 60s window.
    const requestingPersisted = await this.persistObservation(schedule, this.record(
      taskId, 'unknown', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId: target.requestId, attemptId: target.identity.attemptId,
        reason: 'stop_request_inflight', stage: 'requesting',
      },
    ));
    if (!requestingPersisted) {
      await this.scheduleNextError(schedule);
      return;
    }

    if (this.stopped) return;
    let observation: TaskStopObservation;
    try {
      observation = await this.deps.execution.requestStop({
        identity: target.identity,
        requestId: target.requestId,
        reason: 'caller_requested',
      });
    } catch (error) {
      const failure = captureFailureEvidence(error);
      await this.persistObservation(schedule, this.record(taskId, 'unknown', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId: target.requestId, attemptId: target.identity.attemptId,
        reason: 'request_stop_threw',
        evidence: { error: failure.evidence, errorUnsafe: failure.unsafe },
      }));
      await this.scheduleNextError(schedule);
      return;
    }

    if (this.stopped) {
      // The returned fact is still owned: save it without issuing a new query
      // or consuming a processor/completion.
      const state = observation.kind === 'settled' ? 'settled'
        : observation.kind === 'blocked' ? 'blocked'
          : observation.kind === 'requested' ? 'requested'
            : observation.kind === 'applied' ? 'applied' : 'unknown';
      await this.persistObservation(schedule, this.record(taskId, state,
        this.now() + CANCELLATION_ERROR_RECHECK_MS, {
          requestId: target.requestId, attemptId: target.identity.attemptId,
          reason: 'stopped_with_returned_observation', evidence: this.safeObservation(observation),
        }));
      return;
    }
    const consumption = await this.consumeObservation(task, target.requestId, target.identity, observation, schedule);
    if (consumption === 'done') {
      this.schedules.delete(taskId);
      return;
    }
    if (consumption === 'retry') {
      schedule.attempt += 1;
      const delay = schedule.nextAt !== undefined ? Math.max(0, schedule.nextAt - this.now()) : 0;
      this.arm(schedule, delay, 'advance_round');
    }
  }

  private async scheduleNextError(schedule: TaskSchedule): Promise<void> {
    schedule.nextAt = this.now() + CANCELLATION_ERROR_RECHECK_MS;
    this.arm(schedule, CANCELLATION_ERROR_RECHECK_MS, 'read_evidence');
  }

  private async queryToObservation(requestId: string, identity: TaskStopObservation['identity']): Promise<TaskStopObservation> {
    try {
      return await this.deps.execution.queryStop({ identity, requestId });
    } catch (error) {
      return {
        kind: 'unknown', identity, requestId,
        reason: `queryStop threw: ${formatErr(error)}`,
      };
    }
  }

  private safeObservation(observation: TaskStopObservation): unknown {
    try {
      return JSON.parse(JSON.stringify(observation)) as unknown;
    } catch (error) {
      // silent: unsupported/cyclic graph is retained as typed evidence.
      const failure = captureFailureEvidence(observation);
      return { evidence: failure.evidence, unsafe: true, encodingError: formatErr(error) };
    }
  }

  private async consumeObservation(
    task: SubAgentTask,
    requestId: string,
    expected: TaskExecutionIdentity,
    observation: TaskStopObservation,
    schedule: TaskSchedule,
  ): Promise<'done' | 'retry'> {
    const taskId = String(task.id);
    const attemptId = expected.attemptId;
    const identityMatches = observation.requestId === requestId
      && observation.identity.runId === expected.runId
      && observation.identity.resultDir === expected.resultDir
      && observation.identity.attemptId === expected.attemptId
      && (observation.kind !== 'settled'
        || (observation.outcome.identity.runId === expected.runId
          && observation.outcome.identity.resultDir === expected.resultDir
          && observation.outcome.identity.attemptId === expected.attemptId));
    if (!identityMatches) {
      await this.persistObservation(schedule, this.record(taskId, 'conflict', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId, attemptId, reason: 'stop_observation_identity_conflict',
        evidence: { requestId, attemptId, observation: this.safeObservation(observation) },
      }));
      await this.scheduleNextError(schedule);
      return 'retry';
    }
    const evidence: Record<string, unknown> = {
      requestObservation: this.safeObservation(observation),
    };
    let queried: TaskStopObservation | undefined;
    if (observation.kind !== 'settled' && observation.kind !== 'blocked') {
      // One pure read after the one side-effecting request. A query success never
      // erases a failed request confirmation, and a query failure never promotes it.
      queried = await this.queryToObservation(requestId, observation.identity);
      evidence.queryObservation = this.safeObservation(queried);
      if (this.stopped) {
        // The query result is now a returned fact; persist it and stop before
        // any completion/processor consumption or next query.
        const state = queried.kind === 'settled' ? 'settled'
          : queried.kind === 'applied' ? 'applied'
            : queried.kind === 'blocked' ? 'blocked'
              : queried.kind === 'requested' ? 'requested' : 'unknown';
        await this.persistObservation(schedule, this.record(taskId, state,
          this.now() + CANCELLATION_ERROR_RECHECK_MS, {
            requestId, attemptId, reason: 'stopped_with_query_result', evidence,
          }));
        this.arm(schedule, CANCELLATION_ERROR_RECHECK_MS, 'read_evidence');
        return 'retry';
      }
    }

    if (observation.kind === 'settled') {
      if (observation.durability?.durable !== true) {
        await this.persistObservation(schedule, this.record(taskId, 'unknown', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
          requestId, attemptId, reason: 'execution_settled_unconfirmed', evidence,
        }));
        await this.scheduleNextError(schedule);
        return 'retry';
      }
      if (!await this.persistObservation(schedule, this.record(taskId, 'settled', undefined, {
        requestId, attemptId, evidence,
      }))) {
        await this.scheduleNextError(schedule);
        return 'retry';
      }
      if (this.stopped) {
        this.arm(schedule, CANCELLATION_ERROR_RECHECK_MS, 'read_evidence');
        return 'retry';
      }
      const consumed = await this.consumeOutcome(task, observation.outcome, attemptId);
      if (consumed === 'held') {
        await this.persistObservation(schedule, this.record(taskId, 'settled', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
          requestId, attemptId, reason: 'outcome_consumption_held', evidence,
        }));
        await this.scheduleNextError(schedule);
        return 'retry';
      }
      return 'done';
    }

    if (observation.kind === 'blocked') {
      await this.persistObservation(schedule, this.record(taskId, 'blocked', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId, attemptId, reason: observation.reason, evidence,
      }));
      await this.scheduleNextError(schedule);
      return 'retry';
    }

    let effective: TaskStopObservation = observation;
    if (queried?.kind === 'settled') {
      if (queried.durability?.durable === true) {
        effective = queried;
      } else {
        await this.persistObservation(schedule, this.record(taskId, 'unknown', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
          requestId, attemptId, reason: 'execution_settled_unconfirmed', evidence,
        }));
        await this.scheduleNextError(schedule);
        return 'retry';
      }
    } else if (queried?.kind === 'applied') {
      effective = queried;
    } else if (queried?.kind === 'unknown' && observation.kind === 'unknown') {
      effective = queried;
    } else if (queried?.kind === 'blocked') {
      await this.persistObservation(schedule, this.record(taskId, 'blocked', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId, attemptId, reason: queried.reason, evidence,
      }));
      await this.scheduleNextError(schedule);
      return 'retry';
    }

    if (effective.kind === 'settled' && effective.durability?.durable === true) {
      if (!await this.persistObservation(schedule, this.record(taskId, 'settled', undefined, {
        requestId, attemptId, evidence,
      }))) {
        await this.scheduleNextError(schedule);
        return 'retry';
      }
      if (this.stopped) {
        this.arm(schedule, CANCELLATION_ERROR_RECHECK_MS, 'read_evidence');
        return 'retry';
      }
      const consumed = await this.consumeOutcome(task, effective.outcome, attemptId);
      if (consumed === 'held') {
        await this.persistObservation(schedule, this.record(taskId, 'settled', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
          requestId, attemptId, reason: 'outcome_consumption_held', evidence,
        }));
        await this.scheduleNextError(schedule);
        return 'retry';
      }
      return 'done';
    }

    if (effective.kind === 'not_found') {
      await this.persistObservation(schedule, this.record(taskId, 'not_found', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId, attemptId, reason: 'stop_request_not_found', evidence,
      }));
      await this.scheduleNextError(schedule);
      return 'retry';
    }

    if (effective.kind === 'unknown') {
      await this.persistObservation(schedule, this.record(taskId, 'unknown', this.now() + CANCELLATION_ERROR_RECHECK_MS, {
        requestId, attemptId, reason: effective.reason, evidence,
      }));
      await this.scheduleNextError(schedule);
      return 'retry';
    }

    const state = effective.kind === 'applied' ? 'applied' : 'requested';
    await this.persistObservation(schedule, this.record(taskId, state, this.now() + nextBackoffMs(schedule.attempt, this.backoffBaseMs), {
      requestId, attemptId, evidence,
    }));
    return 'retry';
  }

  private async consumeOutcome(task: SubAgentTask, outcome: TaskSourceOutcome, attemptId: string): Promise<'done' | 'held'> {
    const consumption: ObservedOutcomeConsumption = await consumeObservedTaskOutcome(
      task,
      toExecutionOutcome(outcome),
      {
        fs: this.deps.fs,
        auditWriter: this.deps.auditWriter,
        postProcessors: this.deps.postProcessors,
        deliverySink: this.deps.deliverySink,
        unifiedCompletion: this.deps.completion,
        processing: this.deps.processing,
        ...(this.deps.selfInbox !== undefined ? { selfInbox: this.deps.selfInbox } : {}),
        ...(this.deps.onWaitScheduled !== undefined ? { onWaitScheduled: this.deps.onWaitScheduled } : {}),
      },
      Date.parse(task.createdAt) || Date.now(),
    );
    if (consumption.kind === 'held') {
      emitRecoveryFailed(this.deps.auditWriter, {
        taskId: task.id,
        context: 'cancel_outcome_consumption_held',
        error: `${consumption.reason}; attempt=${attemptId}`,
      });
      return 'held';
    }
    if (!consumption.unifiedCommitted) {
      emitRecoveryFailed(this.deps.auditWriter, {
        taskId: task.id,
        context: 'cancel_outcome_completion_not_committed',
        error: `completion receipt was not committed; attempt=${attemptId}`,
      });
      return 'held';
    }
    return 'done';
  }
}

export function createCancellationDriver(deps: CancellationDriverDeps): CancellationDriver {
  return new CancellationDriver(deps);
}

export function cancellationTaskIdOf(task: SubAgentTask): FullTaskId {
  return task.id as FullTaskId;
}
