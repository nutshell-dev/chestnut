/**
 * 窄依赖 RecoveryLedger：只处理 provider 恢复事实、invocation 和失败证据。
 * 文件读写由 InstanceStateStore 提交接口隔离；本模块不引用 orchestrator 或宽 owner。
 */
import { formatErr, newUuid } from '../node-utils/index.js';
import type { LLMCallOptions, LLMEvent, LLMRecoveryFacts } from './types.js';
import type { LLMErrorClass } from './errors.js';
import type { ProviderAdmission } from './provider-admission.js';
import type {
  InstanceStateCommitResult,
  InstanceStateSnapshot,
  InstanceStateStore,
} from './instance-state-store.js';
import {
  LLM_RECOVERY_ACCEPTED_IDS_MAX,
  LLM_RECOVERY_FAILURE_EVIDENCE_MAX,
  LLM_RECOVERY_FAILURE_EVIDENCE_POLICY_VERSION,
  type LLMRecoveryFailureEvidence,
  type LLMRecoverySchedule,
} from './recovery-state.js';
import type {
  ConfigurationEvidence,
  InvocationBindingRecord,
  InvocationFact,
  InvocationFactKind,
  InvocationFactPayload,
  LLMInstanceAcceptedFactBatch,
  LLMInstanceInvocation,
  LLMInstanceRecoveryState,
  LLMProviderRecoveryState,
} from './instance-state.js';
import {
  cloneConfigurationData,
  createConfigurationView,
  createEffectivePolicy,
  projectConfigurationView,
  type BoundInvocation,
  type ConfigurationView,
  type InvocationCompletionOutcome,
  type RecordedView,
} from './configuration-view.js';

export interface RecoveryFailureInput {
  providerId: string;
  errorClass: LLMErrorClass;
  message: string;
  retryAfterSec?: number;
  /** L1 已解析并校验时区的 quota reset 下界。 */
  resetAtMs?: number;
  localSkip?: boolean;
  probeAllowedAtMs?: number;
  providerLabel?: string;
  invocationId?: string;
  attemptId?: string;
  attemptIndex?: number;
  configRevision?: number;
  /** 错误发生时刻（ms epoch）；typed Retry-After 下界以此为准。 */
  occurredAtMs?: number;
}

export type RecoveryOrigin =
  | Readonly<{ kind: 'invocation'; bound: BoundInvocation }>
  | Readonly<{ kind: 'management'; view: ConfigurationView }>;

export type BoundAdmission =
  | { kind: 'admitted'; bound: BoundInvocation; factsAccepted: true }
  | { kind: 'waiting'; schedule: LLMRecoverySchedule; factsAccepted: boolean };

export type LLMRecoveryAdmission = BoundAdmission;

export interface InvocationFactInput {
  kind: InvocationFactKind;
  candidateProviderId?: string;
  providerAttemptId?: string;
  attemptIndex?: number;
  requestIds?: readonly string[];
  payload?: InvocationFactPayload;
  observedAtMs?: number;
}

export type RecoveryLedgerSnapshot = InstanceStateSnapshot;

export interface RecoveryLedgerDeps {
  store: InstanceStateStore;
  providerIds: readonly string[];
  operationalIdentities: readonly string[];
  initialView: ConfigurationView;
  emit(event: LLMEvent): void;
  admission: ProviderAdmission;
  now?: () => number;
}

export interface RecoveryLedger {
  snapshot(): RecoveryLedgerSnapshot;
  currentView(): ConfigurationView;
  currentSchedule(): LLMRecoverySchedule;
  healthFor(bound: BoundInvocation): readonly LLMProviderRecoveryState[];
  canProbe(providerId: string, nowMs: number): boolean;
  subscribeCommits(listener: (context: string) => void): () => void;
  publish(result: InstanceStateCommitResult): void;
  reloadConfiguration(baseViewId: string, view: ConfigurationView): InstanceStateCommitResult;
  noteProviderSuccess(
    origin: RecoveryOrigin,
    providerId: string,
    nowMs: number,
    updateSelection: boolean,
    fact?: Omit<InvocationFactInput, 'kind' | 'candidateProviderId'>,
  ): void;
  noteAttemptStarted(bound: BoundInvocation): void;
  attemptContext(bound: BoundInvocation): { probeOnly: boolean; allowBreakerProbe: boolean; attemptId: string };
  noteSuccess(bound: BoundInvocation, winnerProviderId: string): void;
  recordInvocationFact(bound: BoundInvocation, fact: InvocationFactInput): void;
  inspect(): Promise<LLMRecoverySchedule>;
  begin(input: { requestKey: string; facts: LLMRecoveryFacts; options?: LLMCallOptions }): Promise<BoundAdmission>;
  beginBound(input: { requestKey: string; facts: LLMRecoveryFacts; options: LLMCallOptions }): Promise<BoundAdmission>;
  finish(invocationId: string, attemptId: string, outcome: InvocationCompletionOutcome): Promise<void>;
  noteFailure(origin: RecoveryOrigin, failures: readonly RecoveryFailureInput[]): void;
}

interface AcceptedFacts {
  interventionIds: readonly string[];
  configurationRevision?: string;
  startupId?: string;
}

function appendBounded(existing: string[], additions: readonly string[], max: number): string[] {
  const next = [...existing, ...additions];
  return next.length > max ? next.slice(next.length - max) : next;
}

function cloneRecovery(state: LLMInstanceRecoveryState): LLMInstanceRecoveryState {
  return {
    ...state,
    budget: { ...state.budget },
    providers: state.providers.map(fact => ({ ...fact })),
    acceptedInterventions: [...state.acceptedInterventions],
    acceptedConfigRevisions: [...state.acceptedConfigRevisions],
    invocations: state.invocations.map(invocation => ({
      ...invocation,
      ...(invocation.interventionIds ? { interventionIds: [...invocation.interventionIds] } : {}),
    })),
    failures: [...state.failures],
    importedSources: [...state.importedSources],
    ...(state.failureEvidenceLoss ? { failureEvidenceLoss: { ...state.failureEvidenceLoss } } : {}),
    ...(state.acceptedFactBatches
      ? { acceptedFactBatches: state.acceptedFactBatches.map(batch => ({ ...batch, interventionIds: [...batch.interventionIds] })) }
      : {}),
  };
}

/** 当前 schedule 只接受每个 provider 唯一的运行期事实，不进入磁盘 schema。 */
export function deriveLLMRecoverySchedule(
  providers: readonly LLMProviderRecoveryState[],
  revision: number,
  currentProviderIds: readonly string[] = [],
): LLMRecoverySchedule {
  const byId = new Map(providers.map(provider => [provider.providerId, provider]));
  const current = currentProviderIds.length > 0
    ? currentProviderIds.map(providerId => byId.get(providerId))
    : providers;
  const blocked = current.filter((provider): provider is LLMProviderRecoveryState => provider?.status === 'waiting');
  if (blocked.length === 0 || current.some(provider => provider === undefined || provider.status === 'available')) {
    return { kind: 'ready', revision };
  }
  let earliest: number | undefined;
  for (const provider of blocked) {
    if (provider.retryAt === undefined) continue;
    if (earliest === undefined || provider.retryAt < earliest) earliest = provider.retryAt;
  }
  return earliest === undefined
    ? { kind: 'on_change', revision }
    : { kind: 'at', revision, resumeAt: new Date(earliest).toISOString() };
}

function hasAcceptedFact(
  state: LLMInstanceRecoveryState,
  kind: 'intervention' | 'configuration',
  id: string,
): boolean {
  if (kind === 'intervention' && state.acceptedInterventions.includes(id)) return true;
  if (kind === 'configuration' && state.acceptedConfigRevisions.includes(id)) return true;
  return (state.acceptedFactBatches ?? []).some(batch =>
    kind === 'intervention'
      ? batch.interventionIds.includes(id)
      : batch.configurationRevision === id,
  );
}

function cloneEvidence(evidence: ConfigurationEvidence): ConfigurationEvidence {
  return structuredClone(evidence);
}

function availableProvider(providerId: string, operationalIdentity: string): LLMProviderRecoveryState {
  return { providerId, operationalIdentity, status: 'available' };
}

function inheritProvider(
  candidate: ConfigurationView['candidates'][number],
  previousProviders: readonly LLMProviderRecoveryState[],
): LLMProviderRecoveryState {
  const previous = previousProviders.find(provider => provider.providerId === candidate.providerId);
  if (previous?.operationalIdentity === candidate.operationalIdentity) return { ...previous };
  return {
    ...availableProvider(candidate.providerId, candidate.operationalIdentity),
    ...(previous?.operationalIdentity !== undefined ? {
      previousOperationalIdentity: previous.operationalIdentity,
      operationalChangeReason: 'operational_identity_changed' as const,
    } : {}),
  };
}

function sameConfiguration(recorded: RecordedView, current: ConfigurationView): boolean {
  if (recorded.maxAttempts !== current.policy.maxAttempts || recorded.retryDelayMs !== current.policy.retryDelayMs) {
    return false;
  }
  if (recorded.candidates.length !== current.candidates.length) return false;
  return recorded.candidates.every((candidate, index) => {
    const active = current.candidates[index];
    return active !== undefined
      && candidate.providerId === active.providerId
      && candidate.operationalIdentity === active.operationalIdentity
      && candidate.ordinal === active.ordinal
      && candidate.role === active.role
      && candidate.name === active.name
      && candidate.model === active.model
      && candidate.baseTimeoutMs === active.baseTimeoutMs
      && JSON.stringify(candidate.callDefaults) === JSON.stringify(active.callDefaults);
  });
}

export class LLMRecoveryControllerImpl implements RecoveryLedger {
  private readonly instanceId: string;
  private providerIds: readonly string[];
  private operationalIdentities: readonly string[];
  private readonly store: InstanceStateStore;
  private readonly commitListeners = new Set<(context: string) => void>();
  private readonly emitEvent: RecoveryLedgerDeps['emit'];
  private readonly admission: ProviderAdmission;
  private readonly now: () => number;
  private activeView: ConfigurationView;

  constructor(deps: RecoveryLedgerDeps) {
    this.instanceId = deps.store.state.instanceId;
    this.providerIds = [...deps.providerIds];
    this.operationalIdentities = [...deps.operationalIdentities];
    this.store = deps.store;
    this.emitEvent = deps.emit;
    this.admission = deps.admission;
    this.now = deps.now ?? Date.now;
    this.activeView = deps.initialView;
    this.activateInitialViewAndRecover(deps.initialView);
  }

  snapshot(): RecoveryLedgerSnapshot {
    return this.store.snapshot();
  }

  currentView(): ConfigurationView {
    return this.activeView;
  }

  canProbe(providerId: string, nowMs: number): boolean {
    const state = this.getProviders().find(provider => provider.providerId === providerId);
    return state === undefined || this.admission.canProbe(state, nowMs);
  }

  subscribeCommits(listener: (context: string) => void): () => void {
    this.commitListeners.add(listener);
    return () => { this.commitListeners.delete(listener); };
  }

  publish(result: InstanceStateCommitResult): void {
    this.store.publish(result);
  }

  private getEvidence(): ConfigurationEvidence {
    return this.store.state.configurationEvidence;
  }

  private getRevision(): number {
    return this.store.revision;
  }

  private getProviders(): readonly LLMProviderRecoveryState[] {
    return this.store.state.providers;
  }

  currentSchedule(): LLMRecoverySchedule {
    return deriveLLMRecoverySchedule(this.getProviders(), this.getRevision(), this.providerIds);
  }

  async inspect(): Promise<LLMRecoverySchedule> {
    return this.currentSchedule();
  }

  healthFor(bound: BoundInvocation): readonly LLMProviderRecoveryState[] {
    const target = this.healthForView(bound.view.viewId);
    return bound.view.candidates.map(candidate => {
      const recorded = this.candidateFor(target.view, candidate.providerId);
      const matches = target.providers.filter(provider => provider.providerId === candidate.providerId);
      if (recorded.operationalIdentity !== candidate.operationalIdentity
        || matches.length !== 1
        || matches[0]!.operationalIdentity !== candidate.operationalIdentity) {
        throw new Error(`missing or inconsistent health evidence for ${candidate.providerId} in view ${bound.view.viewId}`);
      }
      return structuredClone(matches[0]!);
    });
  }

  private healthForView(viewId: string): {
    kind: 'active' | 'retired';
    providers: readonly LLMProviderRecoveryState[];
    view: RecordedView;
  } {
    const current = this.store.state;
    const view = current.configurationEvidence.views.find(candidate => candidate.viewId === viewId);
    if (!view) throw new Error(`missing configuration view evidence ${viewId}`);
    if (current.configurationEvidence.activeViewId === viewId) {
      return { kind: 'active', providers: current.providers, view };
    }
    const retired = current.configurationEvidence.retiredHealth.find(candidate => candidate.viewId === viewId);
    if (!retired) throw new Error(`missing retired health evidence for view ${viewId}`);
    return { kind: 'retired', providers: retired.providers, view };
  }

  private candidateFor(view: RecordedView, providerId: string) {
    const candidate = view.candidates.find(entry => entry.providerId === providerId);
    if (!candidate) throw new Error(`missing candidate ${providerId} in configuration view ${view.viewId}`);
    return candidate;
  }

  private setViewHealth(
    evidence: ConfigurationEvidence,
    target: ReturnType<LLMRecoveryControllerImpl['healthForView']>,
    providers: readonly LLMProviderRecoveryState[],
  ): LLMProviderRecoveryState[] {
    if (target.kind === 'active') return [...providers];
    const retired = evidence.retiredHealth.find(entry => entry.viewId === target.view.viewId);
    if (!retired) throw new Error(`missing retired health evidence for view ${target.view.viewId}`);
    retired.providers = structuredClone(providers) as typeof retired.providers;
    return this.getProviders().map(provider => ({ ...provider }));
  }

  private activateInitialViewAndRecover(view: ConfigurationView): void {
    const current = this.store.state;
    const previousEvidence = current.configurationEvidence;
    const previousActiveId = previousEvidence.activeViewId;
    if (previousActiveId !== null && !previousEvidence.views.some(entry => entry.viewId === previousActiveId)) {
      throw new Error(`missing active configuration view evidence ${previousActiveId}`);
    }
    const evidence = cloneEvidence(previousEvidence);
    const activatingNewView = previousActiveId !== view.viewId;
    if (activatingNewView && previousActiveId !== null
      && !evidence.retiredHealth.some(entry => entry.viewId === previousActiveId)) {
      evidence.retiredHealth.push({
        viewId: previousActiveId,
        retiredAtRevision: current.revision + 1,
        providers: structuredClone(current.providers) as typeof evidence.retiredHealth[number]['providers'],
      });
    }
    if (activatingNewView) evidence.views.push(projectConfigurationView(view, this.now()));
    evidence.activeViewId = view.viewId;
    const providers = activatingNewView
      ? view.candidates.map(candidate => inheritProvider(candidate, current.providers))
      : current.providers.map(provider => ({ ...provider }));

    const next = cloneRecovery(current.recovery);
    const retained: LLMInstanceInvocation[] = [];
    for (const invocation of next.invocations) {
      const binding = evidence.invocations.find(entry =>
        entry.invocationId === invocation.invocationId && entry.attemptId === invocation.attemptId);
      if (!binding) throw new Error(`missing invocation binding ${invocation.invocationId}/${invocation.attemptId}`);
      if (invocation.started) {
        binding.terminal = { outcome: 'unknown', at: new Date(this.now()).toISOString() };
        this.appendFact(evidence, binding, {
          kind: 'unknown',
          payload: { reason: 'prior_started_unknown' },
        }, current.revision + 1, this.now());
        this.pushFailure(next, {
          at: new Date(this.now()).toISOString(),
          providerId: 'unknown',
          errorClass: 'unknown',
          message: `invocation ${invocation.invocationId} attempt ${invocation.attemptId} result unknown after restart`,
          invocationId: invocation.invocationId,
          attemptId: invocation.attemptId,
        });
        continue;
      }
      if (this.rebuildBound(binding, view) !== undefined) {
        retained.push({ ...invocation, resumedFromRestart: true });
        continue;
      }
      const reason = binding.binding.kind === 'legacy_unknown'
        ? 'legacy_binding_missing'
        : 'configuration_unavailable';
      binding.terminal = { outcome: 'replaced', at: new Date(this.now()).toISOString() };
      this.appendFact(evidence, binding, { kind: 'replaced', payload: { reason } }, current.revision + 1, this.now());
    }
    next.invocations = retained;
    this.commitNext(next, 'constructor', providers, evidence);
    this.activeView = view;
  }

  private rebuildBound(binding: InvocationBindingRecord, current: ConfigurationView): BoundInvocation | undefined {
    if (binding.binding.kind !== 'bound' || binding.terminal !== undefined) return undefined;
    const viewId = binding.binding.viewId;
    const recorded = this.getEvidence().views.find(view => view.viewId === viewId);
    if (!recorded || !sameConfiguration(recorded, current)) return undefined;
    const view = createConfigurationView(recorded.viewId, recorded.generation, current.candidates, {
      maxAttempts: recorded.maxAttempts,
      retryDelayMs: recorded.retryDelayMs,
    });
    return Object.freeze({
      invocationId: binding.invocationId,
      attemptId: binding.attemptId,
      view,
      effective: cloneConfigurationData(binding.binding.effective),
      admission: Object.freeze({
        probeOnly: binding.admission.probeOnly,
        allowBreakerProbe: binding.admission.allowBreakerProbe,
      }),
    });
  }

  /** Store projection only. Facade activates runtime, then publishes this receipt. */
  reloadConfiguration(baseViewId: string, view: ConfigurationView): InstanceStateCommitResult {
    if (baseViewId !== this.activeView.viewId) {
      throw new Error(`configuration changed during reload preparation (base ${baseViewId}, active ${this.activeView.viewId})`);
    }
    const current = this.store.state;
    const oldView = current.configurationEvidence.views.find(entry => entry.viewId === baseViewId);
    if (!oldView) throw new Error(`missing active configuration view evidence ${baseViewId}`);
    const evidence = cloneEvidence(current.configurationEvidence);
    evidence.retiredHealth = evidence.retiredHealth.filter(entry => entry.viewId !== baseViewId);
    evidence.retiredHealth.push({
      viewId: baseViewId,
      retiredAtRevision: current.revision + 1,
      providers: structuredClone(current.providers) as typeof evidence.retiredHealth[number]['providers'],
    });
    evidence.views.push(projectConfigurationView(view, this.now()));
    evidence.activeViewId = view.viewId;
    const providers = view.candidates.map(candidate => inheritProvider(candidate, current.providers));
    const result = this.store.commit('reload_config', {
      providers,
      recovery: current.recovery,
      configurationEvidence: evidence,
    }, {
      providerIds: view.candidates.map(candidate => candidate.providerId),
      operationalIdentities: view.candidates.map(candidate => candidate.operationalIdentity),
      force: true,
    });
    if (result.kind !== 'failed') {
      this.activeView = view;
      this.providerIds = view.candidates.map(candidate => candidate.providerId);
      this.operationalIdentities = view.candidates.map(candidate => candidate.operationalIdentity);
    }
    return result;
  }

  async begin(input: { requestKey: string; facts: LLMRecoveryFacts; options?: LLMCallOptions }): Promise<BoundAdmission> {
    return this.beginBound({ ...input, options: input.options ?? { messages: [] } });
  }

  async beginBound(input: {
    requestKey: string;
    facts: LLMRecoveryFacts;
    options: LLMCallOptions;
  }): Promise<BoundAdmission> {
    // No await occurs before this complete capture and its atomic Store commit.
    const view = this.activeView;
    const nowMs = this.now();
    const current = this.store.state;
    const currentHealth = this.healthForView(view.viewId);
    for (const candidate of view.candidates) {
      const recorded = this.candidateFor(currentHealth.view, candidate.providerId);
      const matches = currentHealth.providers.filter(provider => provider.providerId === candidate.providerId);
      if (recorded.operationalIdentity !== candidate.operationalIdentity
        || matches.length !== 1
        || matches[0]!.operationalIdentity !== candidate.operationalIdentity) {
        throw new Error(`missing or inconsistent health evidence for ${candidate.providerId} in view ${view.viewId}`);
      }
    }
    const state = current.recovery;
    const entrySchedule = deriveLLMRecoverySchedule(current.providers, current.revision, this.providerIds);
    const dedupedIds = dedupeStrings(input.facts.interventionIds);
    const resumableMatches = state.invocations.filter(invocation =>
      invocation.resumedFromRestart === true && !invocation.started && invocation.requestKey === input.requestKey,
    );
    if (resumableMatches.length > 1) {
      throw new Error(`multiple restart invocations match requestKey ${input.requestKey}; refusing to guess`);
    }
    const next = cloneRecovery(state);
    const evidence = cloneEvidence(current.configurationEvidence);
    let stateChanged = false;
    const acceptedFacts: AcceptedFacts = { interventionIds: [] };

    const configRevision = input.facts.configurationRevision;
    const configurationChanged = configRevision !== undefined
      && !hasAcceptedFact(next, 'configuration', configRevision);
    const freshIds = dedupedIds.filter(id => !hasAcceptedFact(next, 'intervention', id));
    if (configurationChanged && configRevision !== undefined) {
      next.acceptedConfigRevisions = appendBounded(next.acceptedConfigRevisions, [configRevision], LLM_RECOVERY_ACCEPTED_IDS_MAX);
      acceptedFacts.configurationRevision = configRevision;
      stateChanged = true;
    }
    if (freshIds.length > 0) {
      next.acceptedInterventions = appendBounded(next.acceptedInterventions, freshIds, LLM_RECOVERY_ACCEPTED_IDS_MAX);
      acceptedFacts.interventionIds = freshIds;
      stateChanged = true;
    }
    const hasUserQualification = freshIds.length > 0;

    let hasStartupQualification = false;
    const startupId = input.facts.startupId;
    if (startupId !== undefined && startupId !== next.lastStartupProbeId) {
      next.lastStartupProbeId = startupId;
      acceptedFacts.startupId = startupId;
      stateChanged = true;
      if (entrySchedule.kind === 'on_change') hasStartupQualification = true;
    }

    const hasNewFacts = acceptedFacts.interventionIds.length > 0
      || acceptedFacts.configurationRevision !== undefined
      || acceptedFacts.startupId !== undefined;
    const acceptedBatchRevision = current.revision + 1;

    let active: LLMInstanceInvocation | undefined = resumableMatches[0];
    let resumableBound: BoundInvocation | undefined;
    if (active) {
      const recovering = active;
      const record = evidence.invocations.find(entry =>
        entry.invocationId === recovering.invocationId && entry.attemptId === recovering.attemptId);
      if (!record) throw new Error(`missing invocation binding ${active.invocationId}/${active.attemptId}`);
      resumableBound = this.rebuildBound(record, view);
      if (!resumableBound) {
        const reason = record.binding.kind === 'legacy_unknown'
          ? 'legacy_binding_missing' : 'configuration_unavailable';
        record.terminal = { outcome: 'replaced', at: new Date(nowMs).toISOString() };
        this.appendFact(evidence, record, { kind: 'replaced', payload: { reason } },
          acceptedBatchRevision, nowMs);
        const oldInvocationId = active.invocationId;
        const oldAttemptId = active.attemptId;
        next.invocations = next.invocations.filter(invocation =>
          invocation.invocationId !== oldInvocationId || invocation.attemptId !== oldAttemptId);
        stateChanged = true;
        active = undefined;
      }
    }

    if (active && resumableBound) {
      const recovering = active;
      const record = evidence.invocations.find(entry =>
        entry.invocationId === recovering.invocationId && entry.attemptId === recovering.attemptId);
      if (!record) throw new Error(`missing invocation binding ${recovering.invocationId}/${recovering.attemptId}`);
      const admission = Object.freeze({
        probeOnly: resumableBound.admission.probeOnly,
        allowBreakerProbe: resumableBound.admission.allowBreakerProbe
          || hasUserQualification || hasStartupQualification,
      });
      const bound: BoundInvocation = Object.freeze({ ...resumableBound, admission });
      next.invocations = next.invocations.map(invocation =>
        invocation.invocationId === recovering.invocationId && invocation.attemptId === recovering.attemptId
          ? {
            ...invocation,
            requestKey: input.requestKey,
            resumedFromRestart: undefined,
            interventionIds: mergeIds(invocation.interventionIds ?? [], acceptedFacts.interventionIds),
            ...(acceptedFacts.configurationRevision !== undefined
              ? { configurationRevision: acceptedFacts.configurationRevision } : {}),
            ...(acceptedFacts.startupId !== undefined ? { startupId: acceptedFacts.startupId } : {}),
            ...admission,
          } : invocation);
      record.admission = {
        ...record.admission,
        interventionIds: mergeIds(record.admission.interventionIds, acceptedFacts.interventionIds),
        ...(acceptedFacts.configurationRevision !== undefined
          ? { configurationRevision: acceptedFacts.configurationRevision } : {}),
        ...(acceptedFacts.startupId !== undefined ? { startupId: acceptedFacts.startupId } : {}),
        ...admission,
        revision: acceptedBatchRevision,
      };
      if (hasNewFacts) {
        next.acceptedFactBatches = appendFactBatch(next, acceptedFacts, active.attemptId, active.invocationId, acceptedBatchRevision);
      }
      const revision = this.commitNext(next, 'begin', current.providers, evidence, bound);
      if (hasNewFacts) this.emitFactsAccepted(revision, acceptedFacts, active.attemptId, active.invocationId);
      this.emit({
        type: 'recovery_attempt_admitted',
        orchestratorInstance: this.instanceId,
        invocationId: active.invocationId,
        revision,
        attemptId: active.attemptId,
        trigger: 'resumed',
        interventionCount: acceptedFacts.interventionIds.length,
      });
      return { kind: 'admitted', bound, factsAccepted: true };
    }

    const schedule = deriveLLMRecoverySchedule(current.providers, current.revision, this.providerIds);
    let admitted = false;
    if (schedule.kind === 'ready') admitted = true;
    else if (schedule.kind === 'at') admitted = nowMs >= Date.parse(schedule.resumeAt) || hasUserQualification || hasStartupQualification;
    else admitted = hasUserQualification || hasStartupQualification;

    if (!admitted) {
      if (!stateChanged) return { kind: 'waiting', schedule: entrySchedule, factsAccepted: true };
      if (hasNewFacts) next.acceptedFactBatches = appendFactBatch(next, acceptedFacts, undefined, undefined, acceptedBatchRevision);
      const revision = this.commitNext(next, 'begin', current.providers, evidence);
      if (hasNewFacts) this.emitFactsAccepted(revision, acceptedFacts, undefined, undefined);
      return {
        kind: 'waiting',
        schedule: deriveLLMRecoverySchedule(this.getProviders(), revision, this.providerIds),
        factsAccepted: true,
      };
    }

    const invocationId = `inv-${newUuid()}`;
    const attemptId = `att-${newUuid()}`;
    const probeOnly = entrySchedule.kind !== 'ready';
    const allowBreakerProbe = hasUserQualification || hasStartupQualification;
    const summary = summarizeAdmission(acceptedFacts, { user: hasUserQualification, startup: hasStartupQualification });
    const effective = createEffectivePolicy(view, input.options, probeOnly);
    const bound: BoundInvocation = Object.freeze({
      invocationId,
      attemptId,
      view,
      effective,
      admission: Object.freeze({ probeOnly, allowBreakerProbe }),
    });
    const predecessor = this.findPredecessor(evidence, input.requestKey);
    next.invocations.push({
      invocationId,
      attemptId,
      started: false,
      requestKey: input.requestKey,
      triggerKind: summary.kind,
      ...(summary.id !== undefined ? { triggerId: summary.id } : {}),
      interventionIds: [...acceptedFacts.interventionIds],
      ...(acceptedFacts.configurationRevision !== undefined ? { configurationRevision: acceptedFacts.configurationRevision } : {}),
      ...(acceptedFacts.startupId !== undefined ? { startupId: acceptedFacts.startupId } : {}),
      probeOnly,
      allowBreakerProbe,
    });
    evidence.invocations.push({
      invocationId,
      attemptId,
      binding: { kind: 'bound', viewId: view.viewId, effective: cloneConfigurationData(effective) },
      admission: {
        requestKey: input.requestKey,
        triggerKind: summary.kind,
        ...(summary.id !== undefined ? { triggerId: summary.id } : {}),
        interventionIds: [...acceptedFacts.interventionIds],
        ...(acceptedFacts.configurationRevision !== undefined
          ? { configurationRevision: acceptedFacts.configurationRevision } : {}),
        ...(acceptedFacts.startupId !== undefined ? { startupId: acceptedFacts.startupId } : {}),
        probeOnly,
        allowBreakerProbe,
        admittedAt: new Date(nowMs).toISOString(),
        revision: acceptedBatchRevision,
      },
      ...(predecessor ? { predecessor } : {}),
    });
    if (hasNewFacts) next.acceptedFactBatches = appendFactBatch(next, acceptedFacts, attemptId, invocationId, acceptedBatchRevision);
    const revision = this.commitNext(next, 'begin', current.providers, evidence, bound);
    if (hasNewFacts) this.emitFactsAccepted(revision, acceptedFacts, attemptId, invocationId);
    this.emit({
      type: 'recovery_attempt_admitted',
      orchestratorInstance: this.instanceId,
      invocationId,
      revision,
      attemptId,
      trigger: summary.kind,
      interventionCount: acceptedFacts.interventionIds.length,
    });
    return { kind: 'admitted', bound, factsAccepted: true };
  }

  private findPredecessor(evidence: ConfigurationEvidence, requestKey: string): InvocationBindingRecord['predecessor'] | undefined {
    const consumed = new Set(evidence.invocations.flatMap(entry => entry.predecessor
      ? [`${entry.predecessor.invocationId}/${entry.predecessor.attemptId}`] : []));
    const matches = evidence.invocations.filter(entry =>
      entry.admission.requestKey === requestKey
      && (entry.terminal?.outcome === 'unknown' || entry.terminal?.outcome === 'replaced')
      && !consumed.has(`${entry.invocationId}/${entry.attemptId}`));
    if (matches.length > 1) {
      throw new Error(`multiple restart invocations match requestKey ${requestKey}; refusing to guess`);
    }
    const match = matches[0];
    if (!match || match.terminal === undefined) return undefined;
    return {
      invocationId: match.invocationId,
      attemptId: match.attemptId,
      reason: match.terminal.outcome === 'unknown'
        ? 'prior_started_unknown'
        : match.binding.kind === 'legacy_unknown' ? 'legacy_binding_missing' : 'configuration_unavailable',
    };
  }

  async finish(
    invocationId: string,
    attemptId: string,
    outcome: InvocationCompletionOutcome,
  ): Promise<void> {
    const current = this.store.state;
    const active = current.recovery.invocations.find(invocation =>
      invocation.invocationId === invocationId && invocation.attemptId === attemptId);
    if (!active) {
      this.emit({
        type: 'recovery_attempt_finished', orchestratorInstance: this.instanceId, invocationId,
        revision: current.revision, attemptId, outcome, accepted: false,
      });
      return;
    }
    const next = cloneRecovery(current.recovery);
    next.invocations = next.invocations.filter(invocation => invocation.invocationId !== invocationId);
    const evidence = cloneEvidence(current.configurationEvidence);
    const binding = evidence.invocations.find(entry =>
      entry.invocationId === invocationId && entry.attemptId === attemptId);
    if (!binding) throw new Error(`missing invocation binding ${invocationId}/${attemptId}`);
    binding.terminal = { outcome, at: new Date(this.now()).toISOString() };
    if (outcome === 'interrupted') {
      this.appendFact(evidence, binding, { kind: 'cancelled', payload: { reason: 'interrupted' } }, current.revision + 1, this.now());
    }
    this.appendFact(evidence, binding, { kind: 'finished', payload: { reason: outcome } }, current.revision + 1, this.now());
    const revision = this.commitNext(next, 'finish', current.providers, evidence, { invocationId, attemptId });
    this.emit({
      type: 'recovery_attempt_finished', orchestratorInstance: this.instanceId, invocationId,
      revision, attemptId, outcome, accepted: true,
    });
  }

  attemptContext(bound: BoundInvocation): { probeOnly: boolean; allowBreakerProbe: boolean; attemptId: string } {
    return {
      probeOnly: bound.admission.probeOnly,
      allowBreakerProbe: bound.admission.allowBreakerProbe,
      attemptId: bound.attemptId,
    };
  }

  noteProviderSuccess(
    origin: RecoveryOrigin,
    providerId: string,
    nowMs: number,
    updateSelection: boolean,
    fact?: Omit<InvocationFactInput, 'kind' | 'candidateProviderId'>,
  ): void {
    const current = this.store.state;
    const viewId = origin.kind === 'invocation' ? origin.bound.view.viewId : origin.view.viewId;
    const target = this.healthForView(viewId);
    const candidate = this.candidateFor(target.view, providerId);
    const providers = target.providers.map(provider => ({ ...provider }));
    const index = providers.findIndex(provider => provider.providerId === providerId);
    if (index < 0) throw new Error(`missing health evidence for ${providerId} in view ${viewId}`);
    const previous = providers[index]!;
    if (previous.operationalIdentity !== candidate.operationalIdentity) {
      throw new Error(`operational identity mismatch for ${providerId} in view ${viewId}`);
    }
    providers[index] = this.admission.recordSuccess(previous, { nowMs, updateSelection });
    const evidence = cloneEvidence(current.configurationEvidence);
    const activeProviders = this.setViewHealth(evidence, target, providers);
    if (origin.kind === 'invocation' && fact) {
      const binding = this.bindingFor(evidence, origin.bound);
      this.appendFact(evidence, binding, {
        ...fact,
        kind: 'success',
        candidateProviderId: providerId,
        observedAtMs: fact.observedAtMs ?? nowMs,
      }, current.revision + 1, nowMs);
    }
    const context = updateSelection ? 'provider_success' : 'probe_provider_health_clear';
    this.commitNext(current.recovery, context, activeProviders, evidence,
      origin.kind === 'invocation' ? origin.bound : undefined);
    if (target.kind === 'active' && updateSelection) this.notifyCommit(context);
  }

  noteAttemptStarted(bound: BoundInvocation): void {
    const current = this.store.state;
    const active = current.recovery.invocations.find(invocation =>
      invocation.invocationId === bound.invocationId && invocation.attemptId === bound.attemptId);
    if (!active || active.started) return;
    const next = cloneRecovery(current.recovery);
    next.invocations = next.invocations.map(invocation =>
      invocation.invocationId === bound.invocationId && invocation.attemptId === bound.attemptId
        ? { ...invocation, started: true, startedAt: new Date(this.now()).toISOString() }
        : invocation);
    const evidence = cloneEvidence(current.configurationEvidence);
    const binding = this.bindingFor(evidence, bound);
    this.appendFact(evidence, binding, { kind: 'attempt_started' }, current.revision + 1, this.now());
    this.commitNext(next, 'noteAttemptStarted', current.providers, evidence, bound);
  }

  noteSuccess(bound: BoundInvocation, _winnerProviderId: string): void {
    const current = this.store.state;
    if (current.configurationEvidence.activeViewId !== bound.view.viewId) return;
    const schedule = deriveLLMRecoverySchedule(current.providers, current.revision, this.providerIds);
    if (schedule.kind === 'ready') {
      this.emit({
        type: 'recovery_ready', orchestratorInstance: this.instanceId, invocationId: bound.invocationId,
        attemptId: bound.attemptId, revision: current.revision, reason: 'success',
      });
    }
  }

  recordInvocationFact(bound: BoundInvocation, fact: InvocationFactInput): void {
    const current = this.store.state;
    const currentBinding = this.bindingFor(current.configurationEvidence, bound);
    const factId = this.factId(currentBinding, fact);
    if (current.configurationEvidence.facts.some(entry => entry.factId === factId)) return;

    const observedAtMs = fact.observedAtMs ?? this.now();
    const evidence = cloneEvidence(current.configurationEvidence);
    const binding = this.bindingFor(evidence, bound);
    this.appendFact(evidence, binding, fact, current.revision + 1, observedAtMs);
    this.commitNext(current.recovery, 'invocation_fact', current.providers, evidence, bound);
  }

  noteFailure(origin: RecoveryOrigin, failures: readonly RecoveryFailureInput[]): void {
    if (failures.length === 0) return;
    const current = this.store.state;
    const viewId = origin.kind === 'invocation' ? origin.bound.view.viewId : origin.view.viewId;
    const target = this.healthForView(viewId);
    const evidence = cloneEvidence(current.configurationEvidence);
    const binding = origin.kind === 'invocation' ? this.bindingFor(evidence, origin.bound) : undefined;
    if (binding) {
      for (const failure of failures) {
        this.appendFact(evidence, binding, {
          kind: failure.errorClass === 'abort' ? 'cancelled' : 'failure',
          candidateProviderId: failure.providerId,
          attemptIndex: failure.attemptIndex,
          ...(failure.attemptIndex !== undefined
            ? { providerAttemptId: `${binding.attemptId}:attempt:${failure.attemptIndex}` } : {}),
          payload: {
            error: {
              class: failure.errorClass,
              message: failure.message,
              ...(failure.providerLabel !== undefined ? { providerLabel: failure.providerLabel } : {}),
              ...(failure.retryAfterSec !== undefined ? { retryAfterSec: failure.retryAfterSec } : {}),
              ...(failure.resetAtMs !== undefined ? { resetAtMs: failure.resetAtMs } : {}),
              ...(failure.localSkip !== undefined ? { localSkip: failure.localSkip } : {}),
              occurredAtMs: failure.occurredAtMs ?? this.now(),
            },
          },
          observedAtMs: failure.occurredAtMs,
        }, current.revision + 1, failure.occurredAtMs ?? this.now());
      }
    }

    const realFailures = failures.filter(failure => failure.localSkip !== true
      && failure.errorClass !== 'abort' && failure.errorClass !== 'context_exceeded');
    const next = cloneRecovery(current.recovery);
    const providers = target.providers.map(provider => ({ ...provider }));
    let lastErrorClass = 'unknown';
    for (const failure of realFailures) {
      lastErrorClass = failure.errorClass;
      const nowMs = failure.occurredAtMs ?? this.now();
      const candidate = this.candidateFor(target.view, failure.providerId);
      const index = providers.findIndex(provider => provider.providerId === failure.providerId);
      if (index < 0) throw new Error(`missing health evidence for ${failure.providerId} in view ${viewId}`);
      const previous = providers[index]!;
      if (previous.operationalIdentity !== candidate.operationalIdentity) {
        throw new Error(`operational identity mismatch for ${failure.providerId} in view ${viewId}`);
      }
      providers[index] = this.admission.recordFailure(previous, {
        errorClass: failure.errorClass,
        message: failure.message,
        occurredAtMs: nowMs,
        ...(failure.providerLabel !== undefined ? { providerLabel: failure.providerLabel } : {}),
        ...(failure.retryAfterSec !== undefined ? { retryAfterSec: failure.retryAfterSec } : {}),
        ...(failure.resetAtMs !== undefined ? { resetAtMs: failure.resetAtMs } : {}),
      });
      this.pushFailure(next, {
        at: new Date(nowMs).toISOString(),
        providerId: failure.providerId,
        errorClass: failure.errorClass,
        message: failure.message,
        ...(failure.providerLabel !== undefined ? { providerLabel: failure.providerLabel } : {}),
        ...(failure.invocationId !== undefined ? { invocationId: failure.invocationId } : {}),
        ...(failure.attemptId !== undefined ? { attemptId: failure.attemptId } : {}),
        ...(failure.attemptIndex !== undefined ? { attemptIndex: failure.attemptIndex } : {}),
        ...(failure.configRevision !== undefined ? { configRevision: failure.configRevision } : {}),
      });
    }
    if (realFailures.length === 0 && !binding) return;
    const activeProviders = this.setViewHealth(evidence, target, providers);
    const revision = this.commitNext(next, 'noteFailure', activeProviders, evidence,
      origin.kind === 'invocation' ? origin.bound : undefined);
    if (target.kind === 'retired' || realFailures.length === 0) return;
    const first = realFailures[0];
    const schedule = deriveLLMRecoverySchedule(providers, revision, this.providerIds);
    this.emit({
      type: 'recovery_scheduled', orchestratorInstance: this.instanceId,
      ...(first?.invocationId !== undefined ? { invocationId: first.invocationId } : {}),
      ...(first?.attemptId !== undefined ? { attemptId: first.attemptId } : {}),
      revision,
      scheduleKind: schedule.kind,
      resumeAt: schedule.kind === 'at' ? schedule.resumeAt : '',
      errorClass: lastErrorClass,
      providerCount: providers.length,
      failureCount: next.failures.length,
    });
    this.notifyCommit('noteFailure');
  }

  private bindingFor(evidence: ConfigurationEvidence, bound: BoundInvocation): InvocationBindingRecord {
    const binding = evidence.invocations.find(entry =>
      entry.invocationId === bound.invocationId && entry.attemptId === bound.attemptId);
    if (!binding) throw new Error(`missing invocation binding ${bound.invocationId}/${bound.attemptId}`);
    if (binding.binding.kind !== 'bound' || binding.binding.viewId !== bound.view.viewId) {
      throw new Error(`invocation binding view mismatch ${bound.invocationId}/${bound.attemptId}`);
    }
    return binding;
  }

  private factId(binding: InvocationBindingRecord, fact: InvocationFactInput): string {
    const providerAttempt = fact.providerAttemptId
      ?? (fact.attemptIndex !== undefined ? `${binding.attemptId}:attempt:${fact.attemptIndex}` : undefined);
    const invocationScope = providerAttempt ?? [
      'invocation',
      fact.candidateProviderId ?? 'none',
      fact.observedAtMs ?? 'unclocked',
      JSON.stringify(fact.payload ?? {}),
    ].join(':');
    return [
      binding.invocationId,
      binding.attemptId,
      invocationScope,
      fact.kind,
    ].join(':');
  }

  private appendFact(
    evidence: ConfigurationEvidence,
    binding: InvocationBindingRecord,
    fact: InvocationFactInput,
    revision: number,
    observedAtMs: number,
  ): void {
    const factId = this.factId(binding, fact);
    if (evidence.facts.some(entry => entry.factId === factId)) return;
    const target = binding.binding.kind === 'bound'
      ? (() => {
        const viewId = binding.binding.kind === 'bound' ? binding.binding.viewId : undefined;
        const view = evidence.views.find(entry => entry.viewId === viewId);
        if (!view) throw new Error(`missing configuration view evidence ${viewId}`);
        if (evidence.activeViewId === viewId) return { kind: 'active' as const, view };
        if (!evidence.retiredHealth.some(entry => entry.viewId === viewId)) {
          throw new Error(`missing retired health evidence for view ${viewId}`);
        }
        return { kind: 'retired' as const, view };
      })()
      : undefined;
    const candidateProviderId = fact.candidateProviderId;
    let candidate: InvocationFact['candidate'];
    if (candidateProviderId !== undefined) {
      if (!target) throw new Error(`legacy invocation ${binding.invocationId} has no candidate health target`);
      const recorded = this.candidateFor(target.view, candidateProviderId);
      candidate = {
        providerId: recorded.providerId,
        operationalIdentity: recorded.operationalIdentity,
      };
    }
    evidence.facts.push({
      factId,
      invocationId: binding.invocationId,
      attemptId: binding.attemptId,
      ...(binding.binding.kind === 'bound' ? { viewId: binding.binding.viewId } : {}),
      kind: fact.kind,
      observedAt: new Date(observedAtMs).toISOString(),
      revision,
      ...(candidate ? { candidate } : {}),
      ...(fact.providerAttemptId !== undefined ? { providerAttemptId: fact.providerAttemptId } : {}),
      ...(fact.attemptIndex !== undefined ? { attemptIndex: fact.attemptIndex } : {}),
      ...(fact.requestIds !== undefined ? { requestIds: [...fact.requestIds] } : {}),
      ...(fact.payload !== undefined ? { payload: cloneConfigurationData(fact.payload) } : {}),
      healthTarget: target
        ? { kind: target.kind }
        : { kind: 'none', reason: binding.binding.kind === 'legacy_unknown' ? binding.binding.reason : 'missing_view' },
    });
  }

  private notifyCommit(context: string): void {
    for (const listener of this.commitListeners) listener(context);
  }

  private pushFailure(state: LLMInstanceRecoveryState, evidence: LLMRecoveryFailureEvidence): void {
    state.failures.push(evidence);
    if (state.failures.length > LLM_RECOVERY_FAILURE_EVIDENCE_MAX) {
      const droppedCount = state.failures.length - LLM_RECOVERY_FAILURE_EVIDENCE_MAX;
      const dropped = state.failures.slice(0, droppedCount);
      state.failures = state.failures.slice(droppedCount);
      const previous = state.failureEvidenceLoss;
      const firstDroppedAt = previous?.firstDroppedAt ?? dropped[0]?.at;
      const lastDroppedAt = dropped.at(-1)?.at ?? previous?.lastDroppedAt;
      state.failureEvidenceLoss = {
        droppedCount: (previous?.droppedCount ?? 0) + dropped.length,
        ...(firstDroppedAt !== undefined ? { firstDroppedAt } : {}),
        ...(lastDroppedAt !== undefined ? { lastDroppedAt } : {}),
        reason: 'bounded_retention',
        policyVersion: LLM_RECOVERY_FAILURE_EVIDENCE_POLICY_VERSION,
        recoverability: 'not_preserved_in_recovery_state',
      };
    }
  }

  private commitNext(
    next: LLMInstanceRecoveryState,
    context: string,
    providers: readonly LLMProviderRecoveryState[],
    evidence: ConfigurationEvidence,
    publicationTarget?: { invocationId: string; attemptId: string },
  ): number {
    const result = this.store.commit(context, {
      providers: [...providers],
      recovery: next,
      configurationEvidence: evidence,
    }, { providerIds: this.providerIds, operationalIdentities: this.operationalIdentities });
    if (result.kind === 'failed') {
      const persistenceError = new Error(`LLM instance state persistence failed during ${context}`, { cause: result.error });
      let publicationError: unknown;
      try {
        this.store.publish(result);
      } catch (error) {
        // silent: retained below in the persistence failure AggregateError.
        publicationError = error;
      }
      try {
        this.emit({
          type: 'recovery_state_write_failed', orchestratorInstance: this.instanceId,
          reason: formatErr(persistenceError), context,
        });
      } catch (eventError) {
        throw new AggregateError(
          [persistenceError, ...(publicationError === undefined ? [] : [publicationError]), eventError],
          `LLM persistence and failure publication failed during ${context}`,
          { cause: persistenceError },
        );
      }
      if (publicationError !== undefined) {
        throw new AggregateError([persistenceError, publicationError],
          `LLM persistence and Store notification failed during ${context}`, { cause: persistenceError });
      }
      throw persistenceError;
    }
    // Committed degraded receipts are successful commits; never reclassify them as failed.
    try {
      this.store.publish(result);
    } catch (error) {
      if (publicationTarget) this.recordPublicationFailure(publicationTarget, context, error);
      throw error;
    }
    return result.revision;
  }

  private emitFactsAccepted(
    revision: number,
    accepted: AcceptedFacts,
    attemptId: string | undefined,
    invocationId: string | undefined,
  ): void {
    this.emit({
      type: 'recovery_facts_accepted', orchestratorInstance: this.instanceId, revision,
      ...(invocationId !== undefined ? { invocationId } : {}),
      interventionIds: [...accepted.interventionIds],
      ...(accepted.configurationRevision !== undefined ? { configurationRevision: accepted.configurationRevision } : {}),
      ...(accepted.startupId !== undefined ? { startupId: accepted.startupId } : {}),
      ...(attemptId !== undefined ? { attemptId } : {}),
    });
  }

  private recordPublicationFailure(
    target: { invocationId: string; attemptId: string },
    eventType: string,
    publicationError: unknown,
  ): void {
    const current = this.store.state;
    const currentBinding = current.configurationEvidence.invocations.find(entry =>
      entry.invocationId === target.invocationId && entry.attemptId === target.attemptId);
    if (!currentBinding) return;
    const evidence = cloneEvidence(current.configurationEvidence);
    const binding = evidence.invocations.find(entry =>
      entry.invocationId === target.invocationId && entry.attemptId === target.attemptId);
    if (!binding) return;
    try {
      this.appendFact(evidence, binding, {
        kind: 'publication_failure',
        payload: { eventType, reason: formatErr(publicationError) },
      }, current.revision + 1, this.now());
      const result = this.store.commit('publication_failure', {
        providers: [...current.providers],
        recovery: current.recovery,
        configurationEvidence: evidence,
      }, { providerIds: this.providerIds, operationalIdentities: this.operationalIdentities });
      if (result.kind === 'failed') throw result.error;
      this.store.publish(result);
    } catch (saveError) {
      throw new AggregateError([publicationError, saveError],
        'LLM observation and publication-failure persistence both failed', { cause: publicationError });
    }
  }

  private emit(event: LLMEvent): void {
    try {
      this.emitEvent(event);
    } catch (error) {
      if ('invocationId' in event && typeof event.invocationId === 'string'
        && 'attemptId' in event && typeof event.attemptId === 'string') {
        this.recordPublicationFailure(
          { invocationId: event.invocationId, attemptId: event.attemptId },
          event.type,
          error,
        );
      }
      throw error;
    }
  }
}

function appendFactBatch(
  next: LLMInstanceRecoveryState,
  accepted: AcceptedFacts,
  attemptId: string | undefined,
  invocationId: string | undefined,
  revision: number,
): LLMInstanceAcceptedFactBatch[] {
  return [...(next.acceptedFactBatches ?? []), {
    revision,
    interventionIds: [...accepted.interventionIds],
    ...(accepted.configurationRevision !== undefined ? { configurationRevision: accepted.configurationRevision } : {}),
    ...(accepted.startupId !== undefined ? { startupId: accepted.startupId } : {}),
    ...(attemptId !== undefined ? { attemptId } : {}),
    ...(invocationId !== undefined ? { invocationId } : {}),
  }];
}

function summarizeAdmission(
  accepted: AcceptedFacts,
  qualifications: { user: boolean; startup: boolean },
): { kind: string; id?: string } {
  if (qualifications.user) return { kind: 'intervention' };
  if (qualifications.startup) return accepted.startupId !== undefined
    ? { kind: 'startup', id: accepted.startupId }
    : { kind: 'startup' };
  if (accepted.configurationRevision !== undefined) return { kind: 'configuration', id: accepted.configurationRevision };
  return { kind: 'automatic' };
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function mergeIds(existing: readonly string[], additions: readonly string[]): string[] {
  return dedupeStrings([...existing, ...additions]);
}
