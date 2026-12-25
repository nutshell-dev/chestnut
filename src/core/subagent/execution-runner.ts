/**
 * @module L3.SubAgent.ExecutionRunner
 * Phase 2248 Step D: claim-backed, self-owned SubAgent execution.
 *
 * The runner retains the actual attempt promise. Stop only records/signals;
 * outcome commit, writer close and completion are deliberately separate steps.
 */

import { hostPath } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { ToolTimeoutError } from '../../foundation/tools/index.js';
import { llmProviderAbort } from '../../foundation/llm-provider/index.js';
import { isStepAbortError } from '../step-executor/index.js';
import { RecoveryUncertainSideEffectError } from './recovery-state.js';
import { SubagentAccessBindingError } from './access-binding.js';
import type { SubagentTransitionResult } from './execution-store.js';
import {
  SubagentRunnerImpl,
  SubagentExecutionReference,
  type SubagentRunnerExecutionHooks,
} from './execution-reference.js';
import type { SubagentStopRequestDriver } from './stop-request-driver.js';
import type {
  SubagentArtifactReference,
  SubagentExecutionDegraded,
  SubagentExecutionOptions,
  SubagentExecutionRef,
  SubagentFinalOutcome,
  SubagentJsonValue,
  SubagentObservation,
  SubagentOutcomeKind,
  SubagentRecoveryFact,
  SubagentRecoveryReadiness,
  SubagentResumeRequest,
  SubagentRunner,
  SubagentSettlementInput,
  SubagentStartRequest,
  SubagentExecutionQuery,
  SubagentStopObservation,
  SubagentStopQuery,
  SubagentStopRequest,
} from './execution-types.js';
import { writeHostStderr } from '../../foundation/process-exec/index.js';

const { ExternalAbortError, isAbortError } = llmProviderAbort;

export interface SubagentAttemptResult {
  readonly content: string;
  readonly rawResult?: SubagentJsonValue;
  readonly artifacts?: readonly SubagentArtifactReference[];
}

export interface SubagentAttempt {
  /** The real runReact/tool/persistence promise, already owned by this attempt. */
  readonly completion: Promise<SubagentAttemptResult>;
  /** Close this attempt's writer. Called after outcome commit, before completion. */
  close(): void;
  /** A real late result observed while the original stop cause remains authoritative. */
  lateResult?(): SubagentAttemptResult | undefined;
  /** Includes failures; called only after the real execution has converged. */
  degraded?(): readonly SubagentExecutionDegraded[];
}

export interface SubagentExecutionDriver {
  /** Pure admission check; the runner persists its fact before createAttempt. */
  inspectInput(request: {
    readonly input: SubagentJsonValue;
    readonly resume: boolean;
  }): import('./access-binding.js').SubagentInputInspection;
  createAttempt(request: {
    readonly input: SubagentJsonValue;
    readonly signal: AbortSignal;
    readonly deadlineAtMs?: number;
    readonly resume: boolean;
    /** Dynamic logical identity; fixed infrastructure must never reuse one task's values. */
    readonly runId: string;
    readonly resultDir: string;
  }): SubagentAttempt;
  /** Shared LLM dependency classification stays behind the fixed runtime capability. */
  recoveryFor?(error: unknown): SubagentRecoveryFact;
}

export class SubagentAdmissionPersistenceError extends Error {
  readonly name = 'SubagentAdmissionPersistenceError';

  constructor(readonly receipt: SubagentTransitionResult) {
    super(
      `input admission was not durable: event=${receipt.event.kind}/${receipt.event.error ?? 'ok'} ` +
      `state=${receipt.state?.kind ?? 'missing'}/${receipt.state?.error ?? 'ok'}`,
    );
  }
}

function assertDurableAdmissionReceipt(receipt: SubagentTransitionResult): void {
  if (receipt.event.persisted && receipt.event.durable && receipt.event.kind === 'durable'
      && receipt.state?.persisted && receipt.state.durable && receipt.state.kind === 'durable') return;
  throw new SubagentAdmissionPersistenceError(receipt);
}

export interface SubagentExecutionRunnerOptions extends SubagentExecutionOptions {
  readonly driver: SubagentExecutionDriver;
}

function isInterruption(error: unknown): boolean {
  return error instanceof ToolTimeoutError || isStepAbortError(error) || isAbortError(error);
}

function settlementCause(error: unknown, evidenceRef: string): unknown {
  if (!(error instanceof SubagentAccessBindingError)) return error;
  // Error's own enumerable fields do not include the typed recovery facts. Persist
  // the complete public cause rather than JSON.stringify(Error) producing `{}`.
  return {
    name: error.name,
    code: error.reason,
    stage: error.stage,
    evidenceRef,
  };
}

export class SubagentExecutionRunner implements SubagentRunner {
  private readonly runner: SubagentRunnerImpl;

  constructor(private readonly options: SubagentExecutionRunnerOptions) {
    const hooks: SubagentRunnerExecutionHooks = {
      start: (ref, request) => { this.own(ref, request); },
    };
    this.runner = new SubagentRunnerImpl(options, hooks);
  }

  start(request: SubagentStartRequest): Promise<SubagentExecutionRef> {
    return this.runner.start(request);
  }

  open(identity: SubagentExecutionQuery): Promise<SubagentObservation> {
    return this.runner.open(identity);
  }

  resume(request: SubagentResumeRequest): Promise<SubagentExecutionRef> {
    return this.runner.resume(request);
  }

  inspectRecoveryReadiness(query: SubagentExecutionQuery): Promise<SubagentRecoveryReadiness> {
    return this.runner.inspectRecoveryReadiness(query);
  }

  requestStop(request: SubagentStopRequest): Promise<SubagentStopObservation> {
    return this.runner.requestStop(request);
  }

  queryStop(query: SubagentStopQuery): Promise<SubagentStopObservation> {
    return this.runner.queryStop(query);
  }

  private own(
    ref: SubagentExecutionReference,
    request: {
      readonly input: SubagentJsonValue;
      readonly signal?: AbortSignal;
      readonly deadlineAtMs?: number;
      readonly resume: boolean;
    },
  ): void {
    const controller = new AbortController();
    const disposers = new Set<() => void>();
    let attempt: SubagentAttempt | undefined;
    let receiver: SubagentStopRequestDriver | undefined;
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      try {
        attempt?.close();
      } finally {
        for (const dispose of disposers) dispose();
        disposers.clear();
      }
    };
    ref.bindRuntime({
      stop: reason => { if (!closed) controller.abort(reason); },
      addSignal: signal => {
        if (closed) return;
        if (signal.aborted) {
          controller.abort(signal.reason);
          return;
        }
        const onAbort = () => { controller.abort(signal.reason); };
        signal.addEventListener('abort', onAbort, { once: true });
        const dispose = () => { signal.removeEventListener('abort', onAbort); };
        disposers.add(dispose);
      },
      close,
    });
    ref.attachSignal(request.signal);

    const startReceiver = (): void => {
      if (closed || receiver !== undefined) return;
      receiver = ref.createStopRequestReceiver({
        fs: this.options.fs,
        input: request.input,
        ...(this.options.boundAccess !== undefined ? { boundAccess: this.options.boundAccess } : {}),
        ...(this.options.createWatcher !== undefined ? { createWatcher: this.options.createWatcher } : {}),
        ...(this.options.stopRequestRecheckMs !== undefined ? { recheckMs: this.options.stopRequestRecheckMs } : {}),
        ...(this.options.auditWriter !== undefined ? { auditWriter: this.options.auditWriter } : {}),
        onError: error => { this.settlementError(error, ref); },
      });
      receiver.start();
    };
    const closeReceiver = async (): Promise<SubagentExecutionDegraded | undefined> => {
      const current = receiver;
      receiver = undefined;
      if (current === undefined) return undefined;
      const closedResult = await current.close();
      return closedResult.ok ? undefined : {
        stage: 'artifact',
        artifact: 'stop-request-receiver',
        error: closedResult.error ?? 'stop request receiver close failed',
      };
    };

    // Intentionally not awaited by start: claim/input/prepared are committed, while
    // this owner keeps running until the actual attempt and final settlement finish.
    void this.drive(ref, controller, request, () => attempt, value => { attempt = value; }, startReceiver, closeReceiver)
      .catch(error => { // silent: routed to structured observer evidence or stderr; never presented as success
        this.settlementError(error, ref);
      });
  }

  private settlementError(error: unknown, ref: SubagentExecutionReference): void {
    // Settlement/close failures cannot be rewritten into a fictitious outcome.
    if (this.options.onObserverError) this.options.onObserverError(error, ref.identity);
    else writeHostStderr(`[subagent] execution settlement failed for ${ref.identity.runId}/${ref.identity.attemptId}: ${formatErr(error)}\n`);
  }

  private async drive(
    ref: SubagentExecutionReference,
    controller: AbortController,
    request: {
      readonly input: SubagentJsonValue;
      readonly deadlineAtMs?: number;
      readonly resume: boolean;
    },
    getAttempt: () => SubagentAttempt | undefined,
    setAttempt: (attempt: SubagentAttempt) => void,
    startReceiver: () => void,
    closeReceiver: () => Promise<SubagentExecutionDegraded | undefined>,
  ): Promise<SubagentFinalOutcome> {
    let result: SubagentAttemptResult | undefined;
    let failure: unknown;
    let failed = false;
    try {
      const checked = this.options.driver.inspectInput({ input: request.input, resume: request.resume });
      const admissionState = ref.view.state;
      if (admissionState === 'settled') throw new Error('cannot inspect input after settlement');
      const admission = await ref.transition({
        state: admissionState,
        reason: {
          kind: 'input_admission',
          inputDigest: ref.claimedInputDigest,
          runId: ref.identity.runId,
          attemptId: ref.identity.attemptId,
          actorId: ref.identity.runId,
          inspection: checked.fact,
        },
      });
      assertDurableAdmissionReceipt(admission);
      if (checked.kind === 'rejected') throw checked.error;
      const running = await ref.transition({ state: 'running', reason: { kind: request.resume ? 'resume' : 'start' } });
      if (!running.event.persisted) {
        throw new Error(`running event commit failed: ${running.event.error ?? 'unknown'}`);
      }
      // Step C: the live owner starts consuming stop requests before the actual
      // attempt is created, and closes the receiver before settlement.
      startReceiver();
      const attempt = this.options.driver.createAttempt({
        input: request.input,
        signal: controller.signal,
        ...(request.deadlineAtMs !== undefined ? { deadlineAtMs: request.deadlineAtMs } : {}),
        resume: request.resume,
        runId: ref.identity.runId,
        resultDir: ref.identity.resultDir,
      });
      setAttempt(attempt);
      result = await attempt.completion;
    } catch (error) {
      // silent: retained verbatim and normalized into the typed final outcome below.
      failed = true;
      failure = error;
    }

    const stopped = controller.signal.aborted;
    const interrupted = stopped || (failed && isInterruption(failure));
    let cause = failure;
    let lateFailure: SubagentJsonValue | undefined;
    if (stopped && (!failed || !isInterruption(failure))) {
      cause = new ExternalAbortError(controller.signal.reason);
      if (failed) lateFailure = { error: formatErr(failure) };
    }

    const kind: SubagentOutcomeKind = interrupted ? 'interrupted' : failed ? 'failed' : 'completed';
    let recovery: SubagentRecoveryFact = 'none';
    if (failed && !interrupted) {
      recovery = failure instanceof RecoveryUncertainSideEffectError
        ? 'uncertain_side_effect'
        : failure instanceof SubagentAccessBindingError
          ? 'execution_context'
          : this.options.driver.recoveryFor?.(failure) ?? 'none';
    }
    // The receiver must not scan after the real attempt is about to settle. Its
    // close error is degraded evidence, never the execution/stop cause.
    const receiverDegraded = await closeReceiver();
    const attempt = getAttempt();
    const late = result === undefined && interrupted ? attempt?.lateResult?.() : undefined;
    const presented = result ?? late;
    const evidenceRef = hostPath.join(
      ref.identity.resultDir,
      'execution',
      'attempts',
      String(ref.view.ordinal),
      'outcome.json',
    );
    const outcome: SubagentSettlementInput = {
      kind,
      content: presented?.content ?? formatErr(cause),
      evidenceRef,
      ...(presented?.rawResult !== undefined
        ? { rawResult: presented.rawResult }
        : lateFailure !== undefined ? { rawResult: lateFailure } : {}),
      ...(kind !== 'completed' ? { cause: settlementCause(cause, evidenceRef) } : {}),
      recovery,
      artifacts: presented?.artifacts ?? [],
      degraded: [...(attempt?.degraded?.() ?? []), ...(receiverDegraded !== undefined ? [receiverDegraded] : [])],
    };
    return ref.settle(outcome);
  }
}

export function createSubagentExecutionRunner(options: SubagentExecutionRunnerOptions): SubagentExecutionRunner {
  return new SubagentExecutionRunner(options);
}
