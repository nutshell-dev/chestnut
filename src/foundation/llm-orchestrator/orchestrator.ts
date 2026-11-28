/** Assembly and public recovery wrapper for the LLM orchestrator. */
import type { llmProviderCall } from '../llm-provider/index.js';
type LLMResponse = llmProviderCall.LLMResponse;
import { llmProviderAbort } from '../llm-provider/index.js';
const { isAbortError } = llmProviderAbort;
import { classifyLLMError } from './errors.js';
import type {
  DurableOrchestratorConfig,
  LLMOrchestratorConfig,
  LLMCallOptions,
  LLMEventSink,
  LLMInstanceSnapshot,
  LLMInstanceLifecycle,
  LLMOrchestrator,
  LLMProbeResult,
  LLMProviderHealthSnapshot,
  LLMRuntimeCapability,
  LLMFailureDisposition,
  LLMStreamChunk,
  InputBudgetRequest,
  InputBudgetResult,
  InvocationProviderObserver,
} from './types.js';
import {
  LLMRecoveryControllerImpl,
  requestKeyForCall,
  type DurableLLMOrchestratorOwner,
  type LLMOrchestratorOwner,
  type SharedRecoveryDecision,
} from './recovery.js';
import { LLMOrchestratorClosedError, LLMRecoveryWaitRequiredError } from './errors.js';
import { LLMInvocationExecutor, type InvocationExecutor } from './invocation-executor.js';
import { LLMProviderRuntime } from './provider-runtime.js';
import { LLMProviderAdmission } from './provider-admission.js';
import { LLMInstanceStateStore } from './instance-state-store.js';
import { LLMProbeController } from './probe-controller.js';
import type { InvocationCompletionOutcome } from './configuration-view.js';

type InstanceConfig = LLMOrchestratorConfig & { lifecycle: LLMInstanceLifecycle };

export class LLMOrchestratorImpl implements LLMOrchestrator, LLMOrchestratorOwner, LLMRuntimeCapability {
  private readonly events: LLMEventSink;
  private readonly instanceStateStore: LLMInstanceStateStore;
  private readonly recoveryController: LLMRecoveryControllerImpl;
  private readonly providerRuntime: LLMProviderRuntime;
  private readonly invocationExecutor: InvocationExecutor;
  private readonly probeController: LLMProbeController;
  private closed = false;
  private reloadCommitInProgress = false;

  constructor(config: InstanceConfig) {
    this.events = config.events;
    const events: LLMEventSink = { emit: event => this.events?.emit(event) };
    this.providerRuntime = new LLMProviderRuntime({ ...config, events });
    const initialView = this.providerRuntime.currentView();
    this.instanceStateStore = new LLMInstanceStateStore({
      ...config.lifecycle,
      providerIds: initialView.candidates.map(candidate => candidate.providerId),
      operationalIdentities: initialView.candidates.map(candidate => candidate.operationalIdentity),
      connectionProviderIds: this.providerRuntime.connectionProviderIds(),
      legacyProviderIds: this.providerRuntime.legacyProviderIds(),
      events,
    });
    this.instanceStateStore.load();
    const admission = new LLMProviderAdmission();
    this.recoveryController = new LLMRecoveryControllerImpl({
      store: this.instanceStateStore,
      providerIds: initialView.candidates.map(candidate => candidate.providerId),
      operationalIdentities: initialView.candidates.map(candidate => candidate.operationalIdentity),
      initialView,
      admission,
      emit: event => events.emit(event),
    });
    this.invocationExecutor = new LLMInvocationExecutor({
      runtime: this.providerRuntime,
      admission,
      ledger: this.recoveryController,
      events,
    });
    this.probeController = new LLMProbeController({
      runtime: this.providerRuntime,
      ledger: this.recoveryController,
      events,
      mode: config.lifecycle.mode,
    });
    this.emitLegacyConfigIgnored(config);
  }

  private emitLegacyConfigIgnored(config: LLMOrchestratorConfig): void {
    if (config.circuitBreaker === undefined) return;
    this.events.emit({
      type: 'legacy_config_ignored',
      field: 'circuitBreaker',
      reason: 'provider_retry_at_policy',
      value: {
        failureThreshold: config.circuitBreaker.failureThreshold,
        resetTimeoutMs: config.circuitBreaker.resetTimeoutMs,
      },
    });
  }

  snapshot(): LLMInstanceSnapshot {
    return this.invocationExecutor.snapshot();
  }

  getProviderHealthSnapshot(): LLMProviderHealthSnapshot {
    return this.invocationExecutor.getProviderHealthSnapshot();
  }

  probe(): Promise<LLMProbeResult> {
    this.assertOpen();
    return this.probeController.probe();
  }

  subscribeReady(listener: () => void): () => void {
    return this.probeController.subscribeReady(listener);
  }

  scheduleProbe(atMs: number): void {
    this.probeController.scheduleProbe(atMs);
  }

  getSharedRecoveryDecision(): SharedRecoveryDecision {
    return this.probeController.getSharedRecoveryDecision();
  }

  getProviderIdentities(): readonly string[] {
    return this.providerRuntime.currentView().candidates.map(candidate => candidate.providerId);
  }

  getLegacyProviderIdentities(): readonly string[] {
    return [...this.providerRuntime.legacyProviderIds()];
  }

  async call(options: LLMCallOptions): Promise<LLMResponse> {
    this.assertOpen();
    const admission = await this.beginBound(options);
    if (admission.kind === 'waiting') {
      throw new LLMRecoveryWaitRequiredError(admission.schedule, admission.factsAccepted);
    }
    let outcome: InvocationCompletionOutcome = 'completed';
    let invocationError: unknown;
    let hasInvocationError = false;
    try {
      try {
        return await this.invocationExecutor.call({ options, bound: admission.bound });
      } catch (error) {
        hasInvocationError = true;
        invocationError = error;
        outcome = isAbortError(error) ? 'interrupted' : 'failed';
        throw error;
      }
    } finally {
      try {
        await this.recoveryController.finish(admission.bound.invocationId, admission.bound.attemptId, outcome);
      } catch (finishError) {
        if (hasInvocationError) {
          throw new AggregateError([invocationError, finishError], 'LLM invocation and recovery finish both failed', { cause: invocationError });
        }
        throw finishError;
      }
    }
  }

  async inspectRecoverySchedule() {
    return this.recoveryController.inspect();
  }

  private assertOpen(): void {
    if (this.closed) throw new LLMOrchestratorClosedError();
  }

  isClosed(): boolean {
    return this.closed;
  }

  async* stream(options: LLMCallOptions): AsyncIterableIterator<LLMStreamChunk> {
    this.assertOpen();
    const admission = await this.beginBound(options);
    if (admission.kind === 'waiting') {
      throw new LLMRecoveryWaitRequiredError(admission.schedule, admission.factsAccepted);
    }
    let outcome: InvocationCompletionOutcome = 'interrupted';
    let invocationError: unknown;
    let hasInvocationError = false;
    try {
      try {
        yield* this.invocationExecutor.stream({ options, bound: admission.bound });
        outcome = 'completed';
      } catch (error) {
        hasInvocationError = true;
        invocationError = error;
        outcome = isAbortError(error) ? 'interrupted' : 'failed';
        throw error;
      }
    } finally {
      try {
        await this.recoveryController.finish(admission.bound.invocationId, admission.bound.attemptId, outcome);
      } catch (finishError) {
        if (hasInvocationError) {
          throw new AggregateError([invocationError, finishError], 'LLM invocation and recovery finish both failed', { cause: invocationError });
        }
        throw finishError;
      }
    }
  }

  /** 实例最近成功摘要；不得用于推断任何进行中 invocation 的候选。 */
  getProviderInfo(): { name: string; model: string; isFallback: boolean } {
    return this.invocationExecutor.getProviderInfo();
  }

  withProviderObserver(observer: InvocationProviderObserver): LLMOrchestrator {
    const observedOptions = (options: LLMCallOptions): LLMCallOptions => ({
      ...options,
      onProviderObservation: observer,
    });
    return {
      call: options => this.call(observedOptions(options)),
      stream: options => this.stream(observedOptions(options)),
      getProviderInfo: () => this.getProviderInfo(),
    };
  }

  getFailureDisposition(error: unknown): LLMFailureDisposition {
    switch (classifyLLMError(error)) {
      case 'transient':
      case 'rate_limit':
      case 'quota':
      case 'permanent':
        return 'provider_recovery_scheduled';
      case 'context_exceeded':
        return 'context_exceeded';
      case 'abort':
        return 'abort';
      default:
        return 'unknown';
    }
  }

  prepareInputBudget(request: InputBudgetRequest): Promise<InputBudgetResult> {
    return this.invocationExecutor.prepareInputBudget(request);
  }

  async healthCheck(): Promise<boolean> {
    this.assertOpen();
    return this.invocationExecutor.healthCheck();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.probeController.close();
    await this.providerRuntime.close();
  }

  private async beginBound(options: LLMCallOptions) {
    // A synchronous reload commit cannot be interleaved by ordinary JS callers. If a
    // defensive re-entrant admission does arrive, yield once and capture afterwards.
    if (this.reloadCommitInProgress) await Promise.resolve();
    return this.recoveryController.beginBound({
      requestKey: requestKeyForCall(options),
      facts: options.recoveryFacts ?? { interventionIds: [] },
      options,
    });
  }

  reloadConfig(newConfig: LLMOrchestratorConfig): void {
    this.assertOpen();
    if (this.reloadCommitInProgress) {
      throw new Error('LLM reloadConfig re-entered during its atomic commit; reload was not executed');
    }
    const prepared = this.providerRuntime.prepareReload(newConfig);
    let result: ReturnType<LLMRecoveryControllerImpl['reloadConfiguration']> | undefined;
    this.reloadCommitInProgress = true;
    try {
      result = this.recoveryController.reloadConfiguration(prepared.baseViewId, prepared.view);
      if (result.kind !== 'failed') this.providerRuntime.commitReload(prepared);
    } catch (error) {
      this.providerRuntime.discardPrepared(prepared);
      throw error;
    } finally {
      this.reloadCommitInProgress = false;
    }
    if (result.kind === 'failed') {
      const persistenceError = new Error('LLM instance state persistence failed during reloadConfig', { cause: result.error });
      const errors: unknown[] = [persistenceError];
      try { this.recoveryController.publish(result); } catch (error) {
        // silent: retained below in the reload failure AggregateError.
        errors.push(error);
      }
      try { this.providerRuntime.discardPrepared(prepared); } catch (error) {
        // silent: retained below in the reload failure AggregateError.
        errors.push(error);
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'LLM reload persistence and failure delivery both failed', { cause: persistenceError });
      }
      throw persistenceError;
    }
    this.recoveryController.publish(result);
    this.probeController.reload();
    this.emitLegacyConfigIgnored(newConfig);
  }
}

export function createLLMOrchestrator(config: InstanceConfig): LLMOrchestratorOwner {
  return new LLMOrchestratorImpl(config);
}

export function createDurableLLMOrchestrator(config: DurableOrchestratorConfig): DurableLLMOrchestratorOwner {
  return new LLMOrchestratorImpl(config);
}
