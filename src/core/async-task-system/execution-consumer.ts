/**
 * Phase 2248 F: consume owner execution references without interpreting SubAgent
 * private cursors or importing upper-layer business owners.
 */

import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { TASKS_QUEUES_RESULTS_DIR } from './dirs.js';
import {
  confirmExistingRecordDurability,
  requireDurableRecordWrite,
  ExecutionRecordDurabilityError,
} from './execution-durability.js';
import type { OwnedExecutionInputStore } from './execution-input-store.js';
import { clearLLMWait, loadLLMWait } from './llm-wait-state.js';
import {
  clearExecutionResumeIntent,
  loadExecutionResumeIntent,
  persistExecutionResumeIntent,
} from './execution-resume-intent.js';
import type {
  FullTaskId,
  SubAgentTask,
  TaskExecutionIdentity,
  TaskExecutionLink,
  TaskExecutionObservation,
  TaskExecutionObserver,
  TaskExecutionPort,
  TaskExecutionRef,
  TaskExecutionState,
  TaskExecutionOutcome,
  TaskSharedRecovery,
  TaskSourceOutcome,
  TaskStopReceipt,
} from './types.js';

export const EXECUTION_LINK_FILE = 'execution-link.json' as const;

export class TaskExecutionConsumptionError extends Error {
  constructor(
    readonly code:
      | 'link_corrupt'
      | 'observation_unavailable'
      | 'resume_identity_missing'
      | 'execution_resume_intent_corrupt'
      | 'execution_resume_intent_conflict'
      | 'shared_recovery_unavailable',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'TaskExecutionConsumptionError';
  }
}

export interface ConsumeTaskExecutionDeps {
  readonly fs: FileSystem;
  readonly execution: TaskExecutionPort;
  readonly inputStore: OwnedExecutionInputStore;
  readonly sharedRecovery?: TaskSharedRecovery;
  readonly onReference?: (ref: TaskExecutionRef) => void;
}

function linkPath(taskId: FullTaskId): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${EXECUTION_LINK_FILE}`;
}

function resultDir(task: SubAgentTask): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${task.id}`;
}

async function readLink(fs: FileSystem, task: SubAgentTask): Promise<TaskExecutionLink | undefined> {
  let raw: string;
  try {
    raw = await fs.read(linkPath(task.id as FullTaskId));
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.schema_version !== 1 || parsed.runId !== task.id || parsed.resultDir !== resultDir(task)
      || typeof parsed.attemptId !== 'string' || parsed.attemptId.length === 0) {
      throw new Error('identity_or_schema_mismatch');
    }
    return {
      schema_version: 1,
      runId: task.id,
      resultDir: resultDir(task),
      attemptId: parsed.attemptId,
    };
  } catch (error) {
    throw new TaskExecutionConsumptionError('link_corrupt', `execution link for ${task.id} is corrupt`, { cause: error });
  }
}

/** Read-only link query for the completion/CLI consumer; same decoder as recovery. */
export async function readTaskExecutionLinkForQuery(
  fs: FileSystem,
  taskId: FullTaskId,
): Promise<TaskExecutionLink | undefined> {
  return readLink(fs, { id: taskId } as SubAgentTask);
}

export async function persistTaskExecutionLink(fs: FileSystem, task: SubAgentTask, identity: TaskExecutionIdentity): Promise<void> {
  if (identity.runId !== task.id || identity.resultDir !== resultDir(task)) {
    throw new TaskExecutionConsumptionError('observation_unavailable', `execution owner returned a different identity for ${task.id}`);
  }
  const location = { kind: 'execution_link' as const, path: linkPath(task.id as FullTaskId) };
  const current = await readLink(fs, task);
  if (current && current.runId === identity.runId
      && current.resultDir === identity.resultDir && current.attemptId === identity.attemptId) {
    // A visible identical link is only reusable after file + parent confirmation;
    // it must never be rewritten just because it can be read.
    confirmExistingRecordDurability(fs, location);
    return;
  }
  const link: TaskExecutionLink = { schema_version: 1, ...identity };
  requireDurableRecordWrite(
    location,
    await fs.writeAtomic(location.path, JSON.stringify(link, null, 2)),
  );
}

function stoppedReceipt(state: TaskExecutionState): TaskStopReceipt {
  return { accepted: false, state, persisted: false, durable: false };
}

/** Open is read-only at the owner boundary; ATS derives completion from observations. */
function referenceFromObserver(observer: TaskExecutionObserver, initial: TaskExecutionObservation & { readonly kind: 'found' }): TaskExecutionRef {
  let unsubscribe: (() => void) | undefined;
  let settled = false;
  const completion = new Promise<TaskSourceOutcome>(resolve => {
    const publish = (view: import('./types.js').TaskExecutionView): void => {
      if (settled || view.outcome === undefined) return;
      settled = true;
      resolve(view.outcome);
      unsubscribe?.();
    };
    publish(initial.view);
    if (!settled) {
      unsubscribe = observer.observe(publish);
      void observer.read().then(publish).catch(() => { // silent: later observer events/restart retain the failure boundary
      });
    }
  });
  if (settled) unsubscribe?.();
  return {
    identity: observer.identity,
    completion,
    read: () => observer.read(),
    observe: listener => observer.observe(listener),
    // A read-only open reference must not gain control authority. The false receipt
    // keeps cancellation pending instead of pretending the owner accepted a stop.
    requestStop: reason => observer.read().then(view => stoppedReceipt(view.state), error => {
      throw new TaskExecutionConsumptionError('observation_unavailable', `cannot stop read-only execution ${observer.identity.attemptId}: ${formatErr(reason)}`, { cause: error });
    }),
  };
}

async function openReference(
  execution: TaskExecutionPort,
  task: SubAgentTask,
): Promise<TaskExecutionRef> {
  const observation = await execution.open({ runId: task.id, resultDir: resultDir(task) });
  if (observation.kind !== 'found') {
    throw new TaskExecutionConsumptionError(
      'observation_unavailable',
      `cannot attach execution for ${task.id}: ${observation.kind}${'reason' in observation ? ` (${observation.reason})` : ''}`,
    );
  }
  return referenceFromObserver(observation.ref, observation);
}

function originalDeadline(task: SubAgentTask): number | undefined {
  const created = Date.parse(task.createdAt);
  return Number.isFinite(created) ? created + task.timeoutMs : undefined;
}

async function acquireReference(
  task: SubAgentTask,
  signal: AbortSignal,
  deps: ConsumeTaskExecutionDeps,
): Promise<TaskExecutionRef> {
  const { fs, execution, inputStore } = deps;
  const input = await inputStore.readPreparedInput(task.id as FullTaskId);
  const link = await readLink(fs, task);
  const wait = await loadLLMWait(fs, resultDir(task));
  if (wait?.kind === 'corrupt') {
    throw new TaskExecutionConsumptionError('link_corrupt', `cannot resume ${task.id} with corrupt LLM wait state: ${wait.detail}`);
  }
  const resumeIntent = wait?.kind === 'ok' ? wait.fact.resumeIntent : undefined;
  const waitIdentity = wait?.kind === 'ok' ? wait.fact.execution : undefined;
  const executionResume = await loadExecutionResumeIntent(fs, {
    taskId: task.id,
    runId: task.id,
    resultDir: resultDir(task),
  });
  if (executionResume?.kind === 'corrupt') {
    throw new TaskExecutionConsumptionError(
      'execution_resume_intent_corrupt',
      `cannot resume ${task.id} with corrupt execution-context intent: ${executionResume.reason}`,
    );
  }
  const executionIntent = executionResume?.kind === 'ok' ? executionResume.intent : undefined;
  if (executionIntent && resumeIntent && waitIdentity?.attemptId !== executionIntent.previousAttemptId) {
    throw new TaskExecutionConsumptionError(
      'execution_resume_intent_conflict',
      `task ${task.id} has conflicting LLM and execution-context resume intents`,
    );
  }
  const request = {
    runId: task.id,
    resultDir: resultDir(task),
    input,
    signal,
    ...(originalDeadline(task) !== undefined ? { deadlineAtMs: originalDeadline(task) } : {}),
  };

  if (executionIntent) {
    // Only this ATS-owned intent authorizes execution-context resume. Confirm the
    // already visible intent (or the receipt of this write) before the owner is
    // asked to attach a successor; readability alone cannot cross the barrier.
    const confirmedIntent = await persistExecutionResumeIntent(fs, executionIntent);
    const ref = await execution.resume({ ...request, previousAttemptId: confirmedIntent.previousAttemptId });
    deps.onReference?.(ref);
    await persistTaskExecutionLink(fs, task, ref.identity);
    // Both cleanup operations happen only after the successor link is durable.
    if (resumeIntent) await clearLLMWait(fs, resultDir(task));
    await clearExecutionResumeIntent(fs, resultDir(task));
    return ref;
  }

  if (link && resumeIntent) {
    // The wait names the predecessor that actually produced the waiting fact. A
    // crash after link replacement can leave a newer link beside the old wait;
    // that is not an identity conflict. Validate the wait's own identity against
    // this task and let the owner attach the same successor idempotently.
    if (!waitIdentity || waitIdentity.attemptId.length === 0
      || waitIdentity.runId !== task.id || waitIdentity.resultDir !== resultDir(task)) {
      throw new TaskExecutionConsumptionError('resume_identity_missing', `waiting task ${task.id} has no matching previous execution identity`);
    }
    const ref = await execution.resume({ ...request, previousAttemptId: waitIdentity.attemptId });
    deps.onReference?.(ref);
    // Link first: a crash before wait cleanup must recover by the new link while
    // the old wait remains a valid predecessor identity.
    await persistTaskExecutionLink(fs, task, ref.identity);
    await clearLLMWait(fs, resultDir(task));
    return ref;
  }
  if (resumeIntent) {
    throw new TaskExecutionConsumptionError('resume_identity_missing', `waiting task ${task.id} has no execution link to resume`);
  }
  if (link) {
    const ref = await openReference(execution, task);
    deps.onReference?.(ref);
    // The linked attempt and a start/link-crash successor are both found by the
    // deterministic runId/resultDir query; persist the actual observed identity.
    await persistTaskExecutionLink(fs, task, ref.identity);
    return ref;
  }

  try {
    const ref = await execution.start(request);
    deps.onReference?.(ref);
    await persistTaskExecutionLink(fs, task, ref.identity);
    return ref;
  } catch (startOrLinkError) {
    // A record that committed but was not confirmed is not a reason to re-enter
    // the owner in the same catch: the first link write or its confirmation has
    // already failed. Restart/retry must confirm the link or open the owner.
    if (startOrLinkError instanceof ExecutionRecordDurabilityError) throw startOrLinkError;
    // start() may have acquired a real attempt before this process failed to return
    // or persist its link. Re-open the deterministic location instead of starting
    // a second loop or reporting a fictitious task failure.
    let observation: TaskExecutionObservation;
    try {
      observation = await execution.open(request);
    } catch (openError) {
      throw new AggregateError([startOrLinkError, openError], `start/link recovery failed for ${task.id}`);
    }
    if (observation.kind !== 'found') throw startOrLinkError;
    const ref = referenceFromObserver(observation.ref, observation);
    deps.onReference?.(ref);
    try {
      await persistTaskExecutionLink(fs, task, ref.identity);
    } catch (linkError) {
      throw new AggregateError([startOrLinkError, linkError], `start/link recovery could not persist ${task.id}`);
    }
    return ref;
  }
}

function executionContextCode(outcome: TaskSourceOutcome): string {
  const cause = outcome.cause;
  if (typeof cause === 'object' && cause !== null && 'code' in cause
      && typeof cause.code === 'string' && cause.code.length > 0) {
    return cause.code;
  }
  return 'execution_context';
}

function errorCategory(outcome: TaskSourceOutcome): string {
  if (typeof outcome.cause === 'object' && outcome.cause !== null
    && 'name' in outcome.cause && typeof outcome.cause.name === 'string') {
    return outcome.cause.name;
  }
  return outcome.kind === 'interrupted' ? 'TaskExecutionInterrupted' : 'TaskExecutionFailed';
}

/** Start/open/resume and await the actual owner completion before task handling. */
export async function consumeTaskExecution(
  task: SubAgentTask,
  signal: AbortSignal,
  deps: ConsumeTaskExecutionDeps,
): Promise<TaskExecutionOutcome> {
  const ref = await acquireReference(task, signal, deps);
  const outcome = await ref.completion;
  const base = {
    content: outcome.content,
    sourceIsError: outcome.kind !== 'completed',
    sourceKind: outcome.kind,
    ...(outcome.kind !== 'completed' ? { errorCategory: errorCategory(outcome) } : {}),
  };
  if (outcome.recovery === 'execution_context') {
    const settled = await ref.read();
    if (settled.state !== 'settled' || settled.outcome?.recovery !== 'execution_context') {
      throw new TaskExecutionConsumptionError(
        'observation_unavailable',
        `execution-context outcome for ${task.id} was not durably published`,
      );
    }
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
  if (outcome.kind !== 'failed') return base;

  if (outcome.recovery === 'uncertain_side_effect') {
    return { ...base, uncertain: { reason: outcome.content } };
  }
  if (outcome.recovery !== 'shared_dependency') return base;
  if (!deps.sharedRecovery) {
    throw new TaskExecutionConsumptionError(
      'shared_recovery_unavailable',
      `shared recovery decision is required for task ${task.id}`,
      { cause: outcome.cause },
    );
  }

  // Only ATS calls the injected owner decision. Timeout/cancel/interrupted outcomes
  // returned above can never enter LLM waiting, and uncertain never auto-resumes.
  const decision = deps.sharedRecovery.getSharedRecoveryDecision();
  if (decision.kind === 'ready') return base;
  const recordedAt = Date.now();
  return {
    ...base,
    waiting: {
      orchestratorInstance: 'claw-process',
      nextProbeAt: decision.kind === 'at' ? Math.max(recordedAt, decision.nextProbeAt) : recordedAt,
      recordedAt,
      expiresAt: recordedAt + task.timeoutMs,
      reason: outcome.content,
      execution: outcome.identity,
    },
  };
}
