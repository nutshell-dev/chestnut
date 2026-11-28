/**
 * Single-invocation execution control flow.
 *
 * Provider recovery persistence remains behind the narrow ledger capability; this
 * module owns retry/failover/stream/hedge/idle-probe mechanics and invocation-local facts.
 */
import { llmProviderCall } from '../llm-provider/index.js';
const { LLMContextExceededError, LLMEmptyResponseError, LLMRateLimitError, LLMStreamAbortedError, LLMTimeoutError } = llmProviderCall;
type LLMProvider = llmProviderCall.LLMProvider;
type LLMResponse = llmProviderCall.LLMResponse;
type ProviderStreamChunk = llmProviderCall.ProviderStreamChunk;
import { llmProviderAbort } from '../llm-provider/index.js';
const { isAbortError, makeExternalAbortError, withCombinedAbortSignal } = llmProviderAbort;
import type { llmProviderModelMeasurement } from '../llm-provider/index.js';
import {
  LLMAllProvidersFailedError,
  LLMCircuitBreakerOpenError,
  classifyLLMError,
  getQuotaResetAtMs,
  getRetryAfterSec,
  getUserActionHint,
  type LLMErrorClass,
  type LLMProviderFailure,
} from './errors.js';
import type {
  LLMCallOptions,
  LLMEvent,
  LLMEventSink,
  LLMInstanceSnapshot,
  LLMOrchestratorConfig,
  LLMProviderHealthSnapshot,
  LLMProviderSnapshotEntry,
  LLMStreamChunk,
  InputBudgetRequest,
  InputBudgetResult,
  InvocationProviderObservation,
} from './types.js';
import { formatErr } from '../node-utils/index.js';
import type { EffectiveCallParameter, EffectivePolicy, LLMProviderRecoveryState } from './instance-state.js';
import type { ProviderAdmission } from './provider-admission.js';
import type { ProviderRuntime } from './provider-runtime.js';
import type { RecoveryLedger, RecoveryFailureInput } from './recovery-ledger.js';
import type { BoundCandidate, BoundInvocation } from './configuration-view.js';
import {
  DEFAULT_LLM_TIMEOUT_MS,
  LLM_PROBE_MAX_TOKENS,
} from './defaults.js';
import {
  classifyStreamDone,
  computeDynamicCallTimeoutMs,
  delay,
  deferLegacyEstimate,
  isContentChunk,
  mergeSignals,
  wrapResponseAsStream,
} from './utils.js';
import { observeInputBudget, timeoutInputTokens } from './input-budget.js';

export interface InvocationRecoveryLedger extends Pick<
  RecoveryLedger,
  'snapshot' | 'healthFor' | 'noteAttemptStarted' | 'noteSuccess' | 'noteProviderSuccess' | 'noteFailure' | 'recordInvocationFact'
> {}

export interface InvocationExecutorDeps {
  runtime: ProviderRuntime;
  admission: ProviderAdmission;
  ledger: InvocationRecoveryLedger;
  events: LLMEventSink;
}

export interface InvocationInput {
  options: LLMCallOptions;
  /** Mandatory: no runtime/admission fallback is permitted after the Facade await. */
  bound: BoundInvocation;
}

export interface InvocationExecutor {
  call(input: InvocationInput): Promise<LLMResponse>;
  stream(input: InvocationInput): AsyncIterableIterator<LLMStreamChunk>;
  tryCallProvider(
    candidate: BoundCandidate,
    bound: BoundInvocation,
    options: LLMCallOptions,
    legacyEstimate: () => number,
    correlation?: Pick<CallPathAudit, 'bound' | 'invocationId' | 'attemptId' | 'requestIdsByProvider' | 'providerIds'>,
  ): Promise<LLMResponse>;
  minimalProbe(
    candidate: RequestCandidate,
    timeoutMs: number,
    userSignal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: 'network_timeout' | 'auth_or_model'; error: Error }>;
  computeAttemptDelayMs(attempt: number): number;
  snapshot(): LLMInstanceSnapshot;
  getProviderHealthSnapshot(): LLMProviderHealthSnapshot;
  getProviderInfo(): { name: string; model: string; isFallback: boolean };
  healthCheck(): Promise<boolean>;
  prepareInputBudget(request: InputBudgetRequest): Promise<InputBudgetResult>;
}

/**
 * Maximum exponential backoff delay (ms).
 *
 * Used as cap in `Math.min(retryDelayMs * 2^attempt, MAX_BACKOFF_MS)`
 * across LLM call() / stream() retry paths (line 170, 407).
 *
 * Value: 30_000 (30s) = empirical / 业界 HTTP retry cap 通常 20-60s 区间
 * （AWS SDK BaseRetryStrategy / GCP backoff cap 一般 32s）/ 平衡 server
 * recovery 等 vs user-perceived hang 上限.
 */
const MAX_BACKOFF_MS = 30_000;

/**
 * Default stream-idle probe timeout (ms).
 * Derivation: 5_000ms = 5s / 短 enough 不显著拖延 failover decision / 长 enough
 * 覆盖 typical TCP RTT + first byte（即使 cross-region）.
 */
const DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS = 5_000;

/** 单次调用的局部限制（由 owner 的准入决定；不改变全局配置）。 */
interface CallLimits {
  maxAttempts: number;
  allowBreakerProbe: boolean;
  attemptId?: string;
}

/** Request-local candidate data; bound calls pass their immutable BoundCandidate directly. */
type RequestCandidate = Readonly<Pick<
  BoundCandidate,
  'providerId' | 'ordinal' | 'role' | 'name' | 'model' | 'adapter' | 'callDefaults' | 'baseTimeoutMs'
>>;

/**
 * Phase 1968 Step B：一次 call/stream 调用的审计关联上下文。
 * invocationId 在 scoped 入口铸造；nextAttemptIndex 随实际执行（含跳过）单调递增，
 * 即审计事件 attemptIndex——顺序以实际执行为准，不从配置数组推断。
 */
interface CallPathAudit {
  invocationId: string;
  attemptId: string;
  winnerProviderId?: string;
  failures: LLMProviderFailure[];
  nextAttemptIndex: number;
  /** 准入绑定的完整视图；E–G 之外的健康与事实只能按此视图结算。 */
  bound: BoundInvocation;
  /** 同一视图入口处的最新已提交健康；后续写入仍由 ledger 按 bound 结算。 */
  providers: readonly LLMProviderRecoveryState[];
  /** 兼容既有审计事件字段；身份来自 bound.view，不重新捕获。 */
  generation: number;
  providerIds: readonly string[];
  providerNames: readonly string[];
  /** 已提交但尚未允许外部重入观察的候选结果事件。 */
  pendingAttemptEvents: Map<number, LLMEvent>;
  /** 已在候选失败发生处提交的失败条目；最终聚合只补交尚未记录的候选失败。 */
  recordedFailures: Set<LLMProviderFailure>;
  /** 每个候选实际产生的 requestId；重试保留多个，prepared/terminal 去重。 */
  requestIdsByProvider: Map<string, string[]>;
}

function observeInvocationProvider(
  invocationId: string,
  provider: Pick<InvocationProviderObservation, 'name' | 'model' | 'isFallback'>,
  observer: LLMCallOptions['onProviderObservation'],
  onObserverError: (error: unknown) => void,
): void {
  try {
    observer?.({ invocationId, ...provider });
  } catch (error) {
    onObserverError(error);
  }
}

type HedgeTrackBResult =
  | { winner: 'B'; provider: LLMProvider; providerIndex: number; response: LLMResponse }
  | { winner: 'B-error'; failures: LLMProviderFailure[]; skippedCount: number };


export class LLMInvocationExecutor implements InvocationExecutor {
  private readonly runtime: ProviderRuntime;
  private readonly providerAdmission: ProviderAdmission;
  private readonly recoveryController: InvocationRecoveryLedger;
  private readonly events: LLMEventSink;
  private readonly failureObservedAtMs = new WeakMap<Error, number>();

  constructor(deps: InvocationExecutorDeps) {
    this.runtime = deps.runtime;
    this.providerAdmission = deps.admission;
    this.recoveryController = deps.ledger;
    this.events = deps.events;
  }

  private get primary(): LLMProvider { return this.runtime.primary(); }
  private get fallbacks(): readonly LLMProvider[] { return this.runtime.fallbacks(); }
  private get config(): LLMOrchestratorConfig { return this.runtime.config(); }
  private get providerIds(): readonly string[] { return this.runtime.providerIds(); }
  private get providerStates(): readonly LLMProviderRecoveryState[] { return this.recoveryController.snapshot().providers; }
  private get configGeneration(): number { return this.runtime.configGeneration(); }
  private get instanceId(): string { return this.recoveryController.snapshot().instanceId; }

  private isRecoveryBlocking(inv: CallPathAudit, index: number, allowRecoveryProbe: boolean): boolean {
    if (allowRecoveryProbe) return false;
    const providerId = inv.providerIds[index];
    const state = inv.providers.find(provider => provider.providerId === providerId);
    return state !== undefined && !this.providerAdmission.canProbe(state, Date.now());
  }

  private recordRecoveryFailures(failures: readonly RecoveryFailureInput[], inv: CallPathAudit): void {
    this.recoveryController.noteFailure({ kind: 'invocation', bound: inv.bound }, failures);
  }

  private noteFailureObserved(error: Error): void {
    this.failureObservedAtMs.set(error, Date.now());
  }

  private withCandidateDefaults(candidate: RequestCandidate, options: LLMCallOptions): LLMCallOptions {
    return Object.keys(candidate.callDefaults).length === 0
      ? options
      : { ...options, callDefaults: candidate.callDefaults };
  }

  private materializeCandidateOptions(
    candidate: BoundCandidate,
    effective: EffectivePolicy,
    options: LLMCallOptions,
  ): LLMCallOptions {
    const effectiveCandidate = effective.candidates.find(entry =>
      entry.providerId === candidate.providerId && entry.ordinal === candidate.ordinal);
    if (!effectiveCandidate) {
      throw new Error(`missing effective candidate ${candidate.providerId} at ordinal ${candidate.ordinal}`);
    }
    const explicit = <T>(override: EffectiveCallParameter<T>): T | undefined =>
      override.kind === 'explicit' ? override.value : undefined;
    const materialized: LLMCallOptions = { ...options };
    if (Object.keys(effectiveCandidate.callDefaults).length === 0) delete materialized.callDefaults;
    else materialized.callDefaults = effectiveCandidate.callDefaults;
    const temperature = explicit(effectiveCandidate.overrides.temperature);
    if (temperature === undefined) delete materialized.temperature;
    else materialized.temperature = temperature;
    const maxTokens = explicit(effectiveCandidate.overrides.maxTokens);
    if (maxTokens === undefined) delete materialized.maxTokens;
    else materialized.maxTokens = maxTokens;
    const model = explicit(effectiveCandidate.overrides.model);
    if (model === undefined) delete materialized.model;
    else materialized.model = model;
    const timeoutMs = explicit(effectiveCandidate.overrides.timeoutMs);
    if (timeoutMs === undefined) delete materialized.timeoutMs;
    else materialized.timeoutMs = timeoutMs;
    if (effective.hardTimeoutMs === undefined) delete materialized.hardTimeoutMs;
    else materialized.hardTimeoutMs = effective.hardTimeoutMs;
    if (effective.streamIdleTimeoutMs === undefined) delete materialized.streamIdleTimeoutMs;
    else materialized.streamIdleTimeoutMs = effective.streamIdleTimeoutMs;
    if (effective.streamIdleProbeTimeoutMs === undefined) delete materialized.streamIdleProbeTimeoutMs;
    else materialized.streamIdleProbeTimeoutMs = effective.streamIdleProbeTimeoutMs;
    return materialized;
  }

  private async inputTokensFor(
    candidate: RequestCandidate,
    options: LLMCallOptions,
    legacyEstimate: () => number,
  ): Promise<number> {
    const observation = await observeInputBudget(candidate.adapter, options, legacyEstimate);
    return timeoutInputTokens(observation);
  }

  private inputMeasurementObserver(
    candidate: RequestCandidate,
    options: LLMCallOptions,
    correlation: Pick<CallPathAudit, 'bound' | 'invocationId' | 'attemptId' | 'requestIdsByProvider' | 'providerIds'> | undefined,
    timeout: Readonly<{
      dynamicTimeoutMs?: number;
      timeoutMs?: number;
      hardTimeoutMs?: number;
      streamIdleTimeoutMs?: number;
      streamIdleProbeTimeoutMs?: number;
    }> = {},
  ) {
    return (observation: llmProviderModelMeasurement.InputMeasurementObservation): void => {
      if (correlation?.requestIdsByProvider !== undefined) {
        const requestIds = correlation.requestIdsByProvider.get(candidate.providerId) ?? [];
        if (!requestIds.includes(observation.requestId)) requestIds.push(observation.requestId);
        correlation.requestIdsByProvider.set(candidate.providerId, requestIds);
      }
      if (correlation?.bound !== undefined && observation.kind === 'prepared') {
        this.recoveryController.recordInvocationFact(correlation.bound, {
          kind: 'request_prepared',
          candidateProviderId: candidate.providerId,
          providerAttemptId: `${correlation.attemptId}:request:${observation.requestId}`,
          requestIds: [observation.requestId],
          payload: {
            requestId: observation.requestId,
            descriptorRevision: observation.descriptor.revision,
            inputSource: observation.inputSource,
            ...(observation.inputHash !== undefined ? { inputHash: observation.inputHash } : {}),
            ...timeout,
            baseTimeoutMs: candidate.baseTimeoutMs,
          },
        });
      }
      // A recovery attempt may contain retries, fallbacks, or hedged requests. Bind
      // each request-local observation pair to its own provider-attempt identity.
      const attemptId = correlation?.attemptId === undefined
        ? undefined
        : `${correlation.attemptId}:request:${observation.requestId}`;
      const correlated: llmProviderModelMeasurement.InputMeasurementObservation = {
        ...observation,
        ...(correlation?.invocationId !== undefined ? { invocationId: correlation.invocationId } : {}),
        ...(attemptId !== undefined ? { attemptId } : {}),
      };
      try {
        options.onInputMeasurement?.(correlated);
      } catch (error) {
        console.error( // console: custom observer failure has no guaranteed audit sink; preserve provider result and expose the fact
          `[LLM INPUT MEASUREMENT CRITICAL] observer failed: request=${observation.requestId} phase=${observation.kind} reason=${formatErr(error)}`,
        );
      }
      try {
        this.events.emit({
          type: 'input_measurement',
          schemaVersion: 1,
          ...(correlation?.invocationId !== undefined ? { invocationId: correlation.invocationId } : {}),
          ...(attemptId !== undefined ? { attemptId } : {}),
          provider: candidate.name,
          model: candidate.model,
          observation: correlated,
        });
      } catch (error) {
        // Custom sinks do not inherit createLLMEventSink's isolation; keep the
        // provider result unchanged while exposing the dropped observation.
        console.error( // console: last-resort diagnostic when the event sink itself fails
          `[LLM EVENT SINK CRITICAL] input measurement emit failed: request=${observation.requestId} phase=${observation.kind} reason=${formatErr(error)}`,
        );
      }
    };
  }

  async prepareInputBudget(_request: InputBudgetRequest): Promise<InputBudgetResult> {
    try {
      // Independent management entry: capture the active primary once, not an invocation binding.
      const candidate = this.runtime.currentView().candidates[0]!;
      return {
        kind: 'available',
        meter: await candidate.adapter.prepareInputMeter(
          Object.keys(candidate.callDefaults).length === 0 ? {} : { callDefaults: candidate.callDefaults },
        ),
      };
    } catch {
      // silent: missing primary capability is returned as an explicit unavailable result.
      return { kind: 'unavailable', reason: 'missing_evidence' };
    }
  }

  private toRecoveryFailures(
    failures: ReadonlyArray<LLMProviderFailure>,
    inv: CallPathAudit,
  ): RecoveryFailureInput[] {
    return failures.map(failure => {
      const retryAfterSec = getRetryAfterSec(failure.error);
      const resetAtMs = getQuotaResetAtMs(failure.error);
      const localSkip = failure.localSkip === true || failure.error instanceof LLMCircuitBreakerOpenError;
      return {
        providerId: failure.providerId ?? this.providerIdOf(failure.provider, inv),
        providerLabel: failure.provider,
        configRevision: inv.generation,
        ...(inv.invocationId !== undefined ? { invocationId: inv.invocationId } : {}),
        ...(inv.attemptId !== undefined ? { attemptId: inv.attemptId } : {}),
        ...(failure.attemptIndex !== undefined ? { attemptIndex: failure.attemptIndex } : {}),
        errorClass: failure.errorClass ?? classifyLLMError(failure.error),
        message: failure.error.message,
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
        ...(resetAtMs !== undefined ? { resetAtMs } : {}),
        occurredAtMs: this.failureObservedAtMs.get(failure.error) ?? Date.now(),
        ...(localSkip ? { localSkip } : {}),
      };
    });
  }

  private providerIdOf(providerName: string, inv: CallPathAudit): string {
    const index = inv.providerNames.indexOf(providerName);
    return index >= 0 ? this.identityAt(index, providerName, inv.providerIds) : `unknown:${providerName}`;
  }

  /**
   * phase 287 Step C: extract backoff formula to helper (M#1 共用基础设施单源)
   *
   * Exponential backoff with jitter, capped at MAX_BACKOFF_MS.
   * Formula: retryDelayMs * 2^attempt * (0.75 + random * 0.5) capped at MAX_BACKOFF_MS.
   */
  private computeBackoffMs(attempt: number, retryDelayMs: number): number {
    return Math.min(
      retryDelayMs * Math.pow(2, attempt) * (0.75 + Math.random() * 0.5),
      MAX_BACKOFF_MS,
    );
  }

  /** F/G 尚未迁移的路径显式使用活动策略；bound call 直接传 effective.retryDelayMs。 */
  computeAttemptDelayMs(attempt: number): number {
    return this.computeBackoffMs(attempt, this.config.retryDelayMs);
  }

  snapshot(): LLMInstanceSnapshot {
    const adapters = [this.primary, ...this.fallbacks];
    const providers: LLMProviderSnapshotEntry[] = adapters.map((adapter, index) => {
      const providerId = this.providerIds[index];
      const state = this.providerStates.find(provider => provider.providerId === providerId);
      const waiting = state?.status === 'waiting';
      return {
        provider: adapter.name,
        isFallback: index > 0,
        breakerOpen: waiting,
        openCause: waiting ? state?.lastError?.class ?? 'unknown' : null,
        consecutiveFailures: state?.consecutiveFailures ?? 0,
        ...(waiting && state?.retryAt !== undefined ? { probeAllowedAtMs: state.retryAt } : {}),
      };
    });
    return { takenAtMs: Date.now(), providers };
  }

  getProviderHealthSnapshot(): LLMProviderHealthSnapshot {
    const snapshot = this.recoveryController.snapshot();
    return {
      revision: snapshot.revision,
      providers: this.providerIds.map(providerId => {
        const state = snapshot.providers.find(provider => provider.providerId === providerId);
        const errorClass = state?.status === 'waiting' ? state.lastError?.class ?? 'unknown' : undefined;
        return {
          providerId,
          healthKey: errorClass === undefined ? 'healthy' : `blocked:${errorClass}`,
        };
      }),
    };
  }

  /** 实例最近成功摘要；请求级事实只经 invocation observer 交付。 */
  getProviderInfo(): { name: string; model: string; isFallback: boolean } {
    const latest = this.lastSuccessProvider;
    if (latest) {
      const index = this.providerIds.indexOf(latest.providerId);
      const adapter = index >= 0 ? [this.primary, ...this.fallbacks][index] : undefined;
      return {
        name: adapter ? this.runtime.displayName?.(adapter, index) ?? latest.name : latest.name,
        model: latest.model,
        isFallback: latest.isFallback,
      };
    }
    return {
      name: this.runtime.displayName?.(this.primary, 0) ?? this.primary.name,
      model: this.primary.model,
      isFallback: false,
    };
  }

  private get lastSuccessProvider(): {
    name: string;
    model: string;
    isFallback: boolean;
    providerId: string;
    generation: number;
    lastUsedAt: number;
    cacheValidUntil: number;
  } | null {
    let latest: LLMProviderRecoveryState | undefined;
    for (const provider of this.providerStates) {
      if (provider.lastSuccessAt === undefined || provider.cacheValidUntil === undefined) continue;
      if (latest === undefined || provider.lastSuccessAt > latest.lastSuccessAt!) latest = provider;
    }
    if (!latest) return null;
    const index = this.providerIds.indexOf(latest.providerId);
    const adapter = index >= 0 ? [this.primary, ...this.fallbacks][index] : undefined;
    if (!adapter || index < 0) return null;
    return {
      name: adapter.name,
      model: adapter.model,
      isFallback: index > 0,
      providerId: latest.providerId,
      generation: this.configGeneration,
      lastUsedAt: latest.lastSuccessAt!,
      cacheValidUntil: latest.cacheValidUntil!,
    };
  }

  async healthCheck(): Promise<boolean> {
    // Independent management entry: one explicit view capture, never a synthetic invocation.
    const candidates = this.runtime.currentView().candidates;
    for (const candidate of candidates) {
      const result = await this.minimalProbe(candidate, 10_000);
      if (result.ok) return true;
      this.events.emit({
        type: 'healthcheck_failed',
        provider: candidate.name,
        error: result.error.message,
      });
    }
    return false;
  }

  private observeProvider(
    inv: Pick<CallPathAudit, 'invocationId'>,
    options: LLMCallOptions,
    candidate: RequestCandidate,
  ): void {
    observeInvocationProvider(
      inv.invocationId,
      { name: candidate.name, model: candidate.model, isFallback: candidate.role === 'fallback' },
      options.onProviderObservation,
      error => console.error( // console: request observer failure must not change provider delivery
        `[LLM PROVIDER OBSERVATION CRITICAL] observer failed: invocation=${inv.invocationId} provider=${candidate.name} reason=${formatErr(error)}`,
      ),
    );
  }

  /** Explicit legacy capture for F/G paths whose candidate loops are migrated later. */
  private runtimeCandidate(inv: CallPathAudit, candidateIndex: number, adapter: LLMProvider): RequestCandidate {
    return {
      providerId: this.identityAt(candidateIndex, adapter.name, inv.providerIds),
      ordinal: candidateIndex,
      role: candidateIndex === 0 ? 'primary' : 'fallback',
      name: this.runtime.displayName?.(adapter, candidateIndex) ?? adapter.name,
      model: adapter.model,
      adapter,
      callDefaults: this.runtime.callDefaults?.(adapter, candidateIndex) ?? {},
      baseTimeoutMs: this.baseTimeoutFor(adapter, candidateIndex),
    };
  }

  /**
   * Try a single provider with retries.
   * Returns LLMResponse on success, throws lastError when all retries exhausted.
   * Caller catches to proceed to next provider.
   */
  async tryCallProvider(
    candidate: BoundCandidate,
    bound: BoundInvocation,
    candidateOptions: LLMCallOptions,
    legacyEstimate: () => number,
    correlation?: Pick<CallPathAudit, 'bound' | 'invocationId' | 'attemptId' | 'requestIdsByProvider' | 'providerIds'>,
  ): Promise<LLMResponse> {
    let lastError: Error | undefined;
    const maxAttempts = bound.effective.maxAttempts;
    const candidateInputTokens = await this.inputTokensFor(candidate, candidateOptions, legacyEstimate);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (candidateOptions.signal?.aborted) throw makeExternalAbortError(candidateOptions.signal.reason);

      // The meter and every retry below retain this exact candidate; no runtime lookup is
      // permitted after the measurement await. The existing dynamic formula is unchanged.
      const dynamicTimeoutMs = computeDynamicCallTimeoutMs(
        candidateOptions.timeoutMs ?? candidate.baseTimeoutMs,
        candidateInputTokens,
      );
      const hardTimeoutMs = candidateOptions.hardTimeoutMs ?? dynamicTimeoutMs;
      let providerSignal: AbortSignal | undefined;
      let cleanupSignal: () => void = () => {};
      let hardSignal: AbortSignal | undefined;
      if (hardTimeoutMs) {
        const [handle, cleanup] = withCombinedAbortSignal(candidateOptions.signal, hardTimeoutMs);
        providerSignal = handle.signal;
        cleanupSignal = cleanup;
        hardSignal = handle.signal;
      } else {
        providerSignal = candidateOptions.signal;
      }
      const providerOptions: LLMCallOptions = {
        ...candidateOptions,
        signal: providerSignal,
        hardTimeoutMs: undefined,
        streamIdleTimeoutMs: undefined,
        timeoutMs: candidateOptions.timeoutMs ?? dynamicTimeoutMs,
        onInputMeasurement: this.inputMeasurementObserver(candidate, candidateOptions, correlation, {
          dynamicTimeoutMs,
          timeoutMs: candidateOptions.timeoutMs ?? dynamicTimeoutMs,
          hardTimeoutMs,
        }),
      };

      try {
        const response = await candidate.adapter.call(providerOptions);
        cleanupSignal();
        // 普通 call 只观察成功返回的最终候选，不把 transport 开始误作成功。
        if (correlation) this.observeProvider(correlation, candidateOptions, candidate);
        return response;
      } catch (error) {
        cleanupSignal();
        lastError = error as Error;
        this.noteFailureObserved(lastError);

        if (candidateOptions.signal?.aborted) {
          throw makeExternalAbortError(candidateOptions.signal.reason);
        }
        if (lastError.name === 'AbortError' && hardSignal?.aborted) throw lastError;
        if (lastError.name === 'AbortError' && !hardSignal?.aborted) throw lastError;

        if (classifyLLMError(lastError) === 'context_exceeded') {
          // 保留既有观察事件；候选终态与聚合由调用方统一处理。
          this.events.emit({ type: 'context_exceeded_throwthrough', provider: candidate.name });
        }

        this.events.emit({
          type: 'provider_attempt_failed',
          provider: candidate.name,
          attempt,
          maxAttempts,
          error: lastError.message,
          errorClass: classifyLLMError(lastError),
          userActionHint: getUserActionHint(lastError),
          ...(getRetryAfterSec(lastError) !== undefined ? { retryAfterSec: getRetryAfterSec(lastError) } : {}),
        });

        // 确定性错误（permanent / quota）立刻结束该 provider 本轮尝试，
        // 不消耗剩余轮内预算：重试同 provider 对确定性响应无意义（quota 时间窗
        // 恢复由 owner 的安排承担），仍继续考虑其余候选。
        const errClass = classifyLLMError(lastError);
        // typed Retry-After 是跨候选恢复下界，不是当前 provider 的轮内睡眠时长。
        if (getRetryAfterSec(lastError) !== undefined) break;
        if (errClass === 'context_exceeded') break;
        if (errClass === 'permanent' || errClass === 'quota') {
          this.events.emit({ type: 'permanent_skip_retry', provider: candidate.name, attempt, errorClass: errClass });
          break;
        }

        if (attempt < maxAttempts - 1) {
          const backoffMs = this.computeBackoffMs(attempt, bound.effective.retryDelayMs);
          this.events.emit({ type: 'retry_scheduled', provider: candidate.name, attempt, maxAttempts, backoffMs });
          await delay(backoffMs, candidateOptions.signal);
        }
      }
    }

    // 候选失败由 noteCandidateFailure 统一写入 provider 恢复事实。
    this.events.emit({ type: 'provider_exhausted', provider: candidate.name, error: lastError!.message });
    throw lastError;
  }

  /**
   * Phase 1934 Z-C1：候选索引 → 身份指纹（与 providerIds 同源）。
   * 聚合错误的失败条目在产生处携带该指纹——显示名不是身份（同名不同
   * model/key/endpoint 是不同候选），记账/定位一律按指纹，不按显示名反查。
   */
  private identityAt(index: number, providerName: string, providerIds: readonly string[]): string {
    return providerIds[index] ?? `unknown:${providerName}`;
  }

  /** 一次 call/stream 调用的审计关联上下文（attemptIndex 单调递增）。 */
  private beginCallPath(kind: 'call' | 'stream', bound: BoundInvocation): CallPathAudit {
    const inv: CallPathAudit = {
      invocationId: bound.invocationId,
      attemptId: bound.attemptId,
      bound,
      providers: this.recoveryController.healthFor(bound),
      failures: [],
      nextAttemptIndex: 0,
      pendingAttemptEvents: new Map(),
      generation: bound.view.generation,
      providerIds: bound.view.candidates.map(candidate => candidate.providerId),
      providerNames: bound.view.candidates.map(candidate => candidate.name),
      recordedFailures: new Set<LLMProviderFailure>(),
      requestIdsByProvider: new Map(),
    };
    this.events.emit({
      type: 'call_invocation_started',
      schemaVersion: 1,
      orchestratorInstance: this.instanceId,
      invocationId: inv.invocationId,
      attemptId: inv.attemptId,
      kind,
      configRevision: inv.generation,
      candidates: bound.view.candidates.map(candidate => ({
        name: candidate.name,
        providerId: candidate.providerId,
      })),
    });
    return inv;
  }

  /** 记录单个候选的终态（实际执行序），返回其 attemptIndex。 */
  private recordAttemptResult(
    inv: CallPathAudit,
    provider: string,
    providerId: string,
    outcome: 'success' | 'failure' | 'skipped' | 'discarded',
    detail: { errorClass?: LLMErrorClass; error?: string; reason?: string },
    deferEvent = false,
  ): number {
    const attemptIndex = inv.nextAttemptIndex++;
    const providerAttemptId = `${inv.attemptId}:attempt:${attemptIndex}`;
    if (outcome === 'skipped' || outcome === 'discarded') {
      this.recoveryController.recordInvocationFact(inv.bound, {
        kind: outcome,
        candidateProviderId: providerId,
        providerAttemptId,
        attemptIndex,
        requestIds: [...(inv.requestIdsByProvider.get(providerId) ?? [])],
        ...(detail.reason !== undefined ? { payload: { reason: detail.reason } } : {}),
      });
    }
    const event: LLMEvent = {
      type: 'call_attempt_result',
      schemaVersion: 1,
      invocationId: inv.invocationId,
      ...(inv.attemptId !== undefined ? { attemptId: inv.attemptId } : {}),
      providerAttemptId,
      attemptIndex,
      requestIds: [...(inv.requestIdsByProvider.get(providerId) ?? [])],
      provider,
      providerId,
      outcome,
      ...(detail.errorClass !== undefined ? { errorClass: detail.errorClass } : {}),
      ...(detail.error !== undefined ? { error: detail.error } : {}),
      ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
    };
    if (deferEvent) inv.pendingAttemptEvents.set(attemptIndex, event);
    else this.events.emit(event);
    return attemptIndex;
  }

  private publishAttemptResult(inv: CallPathAudit, attemptIndex: number): void {
    const event = inv.pendingAttemptEvents.get(attemptIndex);
    if (!event) return;
    inv.pendingAttemptEvents.delete(attemptIndex);
    this.events.emit(event);
  }

  /**
   * 候选失败：emit attempt 事件 + 推入聚合失败列表（携带同一 attemptIndex，供
   * LLMAllProvidersFailedError → recovery 证据对齐审计事件）。
   */
  private noteCandidateFailure(
    inv: CallPathAudit,
    failures: LLMProviderFailure[],
    provider: string,
    providerId: string,
    error: Error,
    errorClassOverride?: LLMErrorClass,
    recordImmediately = true,
  ): void {
    const errorClass = errorClassOverride ?? classifyLLMError(error);
    const attemptIndex = this.recordAttemptResult(inv, provider, providerId, 'failure', {
      errorClass,
      error: error.message,
    }, recordImmediately);
    const failure = { provider, error, providerId, attemptIndex, errorClass };
    failures.push(failure);
    inv.failures.push(failure);
    if (recordImmediately && !inv.recordedFailures.has(failure)) {
      inv.recordedFailures.add(failure);
      this.recordRecoveryFailures(this.toRecoveryFailures([failure], inv), inv);
      this.publishAttemptResult(inv, attemptIndex);
    }
  }

  /**
   * 候选跳过：emit skipped 事件（原因必录）；`aggregateError` 提供时同步推入聚合
   * 失败列表（breaker-open 条目保持既有 localSkip 恢复语义），未提供时只留审计事实
   * （如 sticky 重复候选跳过——不是失败）。
   */
  private noteCandidateSkipped(
    inv: CallPathAudit,
    failures: LLMProviderFailure[],
    provider: string,
    providerId: string,
    reason: string,
    aggregateError?: Error,
  ): void {
    const attemptIndex = this.recordAttemptResult(inv, provider, providerId, 'skipped', { reason });
    if (aggregateError) {
      const failure = {
        provider,
        error: aggregateError,
        providerId,
        attemptIndex,
        localSkip: true,
        errorClass: classifyLLMError(aggregateError),
      };
      failures.push(failure);
      inv.failures.push(failure);
    }
  }

  /** 候选成功 + 最终选择：两个事件都先于成功返回上层。 */
  private noteCandidateSuccess(
    inv: CallPathAudit,
    provider: string,
    providerId: string,
  ): void {
    inv.winnerProviderId = providerId;
    const attemptIndex = this.recordAttemptResult(inv, provider, providerId, 'success', {}, true);
    this.recoveryController.noteProviderSuccess(
      { kind: 'invocation', bound: inv.bound },
      providerId,
      Date.now(),
      true,
      {
        providerAttemptId: `${inv.attemptId}:attempt:${attemptIndex}`,
        attemptIndex,
        requestIds: [...(inv.requestIdsByProvider.get(providerId) ?? [])],
      },
    );
    this.publishAttemptResult(inv, attemptIndex);
    this.recoveryController.recordInvocationFact(inv.bound, {
      kind: 'selected',
      candidateProviderId: providerId,
      providerAttemptId: `${inv.attemptId}:attempt:${attemptIndex}`,
      attemptIndex,
      requestIds: [...(inv.requestIdsByProvider.get(providerId) ?? [])],
    });
    this.events.emit({
      type: 'call_selection',
      schemaVersion: 1,
      invocationId: inv.invocationId,
      ...(inv.attemptId !== undefined ? { attemptId: inv.attemptId } : {}),
      providerAttemptId: `${inv.attemptId}:attempt:${attemptIndex}`,
      outcome: 'selected',
      provider,
      providerId,
      attemptIndex,
    });
  }

  /** 全部候选用尽（含全跳过）：成功不可能，发布显式 exhausted 终态后由调用方抛出。 */
  private recordExhausted(inv: CallPathAudit): void {
    this.recoveryController.recordInvocationFact(inv.bound, { kind: 'exhausted' });
    this.events.emit({
      type: 'call_selection',
      schemaVersion: 1,
      invocationId: inv.invocationId,
      ...(inv.attemptId !== undefined ? { attemptId: inv.attemptId } : {}),
      outcome: 'exhausted',
    });
  }

  private contextDoneError(provider: string, stopReason: string): Error {
    const error = new LLMContextExceededError(provider, 0, `stream done with ${stopReason}`);
    this.noteFailureObserved(error);
    return error;
  }

  /** 所有真实候选均为 context 时补充专项观察；错误本身始终保留完整聚合证据。 */
  private throwAllProvidersFailed(
    inv: CallPathAudit,
    failures: LLMProviderFailure[],
    skippedCount = 0,
  ): never {
    const attemptedFailures = failures.filter(failure => failure.localSkip !== true);
    if (attemptedFailures.length > 0 && attemptedFailures.every(failure =>
      (failure.errorClass ?? classifyLLMError(failure.error)) === 'context_exceeded')) {
      this.events.emit({
        type: 'all_providers_context_exceeded',
        totalAttempted: attemptedFailures.length,
        skippedCount,
      });
    }
    this.recordExhausted(inv);
    throw new LLMAllProvidersFailedError(failures);
  }

  async call({ options, bound }: InvocationInput): Promise<LLMResponse> {
    this.recoveryController.noteAttemptStarted(bound);
    const limits = this.resolveCallLimits(bound);
    const inv = this.beginCallPath('call', bound);
    try {
      const response = await this._callCore(options, limits, inv);
      const unrecorded = inv.failures.filter(failure => !inv.recordedFailures.has(failure));
      if (unrecorded.length > 0) {
        this.recordRecoveryFailures(this.toRecoveryFailures(unrecorded, inv), inv);
      }
      if (inv.winnerProviderId === undefined) throw new Error('LLM call succeeded without a selected provider');
      this.recoveryController.noteSuccess(bound, inv.winnerProviderId);
      return response;
    } catch (error) {
      if (error instanceof LLMAllProvidersFailedError) {
        const unrecorded = error.failures.filter(failure => !inv.recordedFailures.has(failure));
        if (unrecorded.length > 0) {
            this.recordRecoveryFailures(this.toRecoveryFailures(unrecorded, inv), inv);
        }
      }
      throw error;
    }
  }

  private resolveCallLimits(bound: BoundInvocation): CallLimits {
    return {
      maxAttempts: bound.effective.maxAttempts,
      allowBreakerProbe: bound.admission.allowBreakerProbe,
      attemptId: bound.attemptId,
    };
  }

  /** provider 配置的基础 timeout（动态 timeout 的起点）。 */
  private baseTimeoutFor(adapter: LLMProvider, candidateIndex: number): number {
    return (this.runtime.callDefaults?.(adapter, candidateIndex) ?? {}).timeoutMs
      ?? this.runtime.descriptors()[candidateIndex]?.timeoutMs
      ?? DEFAULT_LLM_TIMEOUT_MS;
  }

  private async _callCore(options: LLMCallOptions, limits: CallLimits, inv: CallPathAudit): Promise<LLMResponse> {
    // Phase 1969：不做调用前预算 admission；估计值仅用于动态 timeout。
    const legacyEstimate = deferLegacyEstimate(options);
    const candidates = inv.bound.view.candidates;
    const decision = this.providerAdmission.choose({
      providerIds: candidates.map(candidate => candidate.providerId),
      providers: inv.providers,
      nowMs: Date.now(),
    });
    const orderedCandidates = decision.orderedProviderIds.map(providerId => {
      const candidate = candidates.find(entry => entry.providerId === providerId);
      if (!candidate) throw new Error(`admission selected unknown candidate ${providerId}`);
      return candidate;
    });
    const failures: LLMProviderFailure[] = [];
    const attemptedProviderIds = new Set<string>();
    const primary = candidates[0]!;
    let primaryFailed = false;
    let skippedCount = 0;

    for (const [orderIndex, candidate] of orderedCandidates.entries()) {
      if (options.signal?.aborted) throw makeExternalAbortError(options.signal.reason);
      if (attemptedProviderIds.has(candidate.providerId)) {
        this.noteCandidateSkipped(inv, failures, candidate.name, candidate.providerId, 'already_attempted');
        continue;
      }
      if (this.isRecoveryBlocking(inv, candidate.ordinal, limits.allowBreakerProbe)) {
        skippedCount++;
        this.noteCandidateSkipped(inv, failures, candidate.name, candidate.providerId, 'provider_recovery_floor');
        continue;
      }

      attemptedProviderIds.add(candidate.providerId);
      const candidateOptions = this.materializeCandidateOptions(candidate, inv.bound.effective, options);
      try {
        if (candidate.role === 'fallback' && orderIndex > 0) {
          this.events.emit({
            type: 'fallback_switched',
            from: primary.name,
            to: candidate.name,
            reason: primaryFailed ? 'primary_exhausted' : 'primary_breaker_open',
          });
        }
        const response = await this.tryCallProvider(candidate, inv.bound, candidateOptions, legacyEstimate, inv);
        this.noteCandidateSuccess(inv, candidate.name, candidate.providerId);
        return response;
      } catch (err) {
        // User abort is not a provider failure — propagate immediately.
        if (candidateOptions.signal?.aborted || isAbortError(err)) throw err;
        if (candidate.role === 'primary') primaryFailed = true;
        this.noteCandidateFailure(inv, failures, candidate.name, candidate.providerId, err as Error);
      }
    }

    this.throwAllProvidersFailed(inv, failures, skippedCount);
  }

  async* stream({ options, bound }: InvocationInput): AsyncIterableIterator<LLMStreamChunk> {
    this.recoveryController.noteAttemptStarted(bound);
    const limits = this.resolveCallLimits(bound);
    const inv = this.beginCallPath('stream', bound);
    try {
      yield* this._streamCore(options, limits, inv);
    } catch (error) {
      if (error instanceof LLMAllProvidersFailedError) {
        const unrecorded = error.failures.filter(failure => !inv.recordedFailures.has(failure));
        if (unrecorded.length > 0) {
            this.recordRecoveryFailures(this.toRecoveryFailures(unrecorded, inv), inv);
        }
      }
      throw error;
    }
    const unrecorded = inv.failures.filter(failure => !inv.recordedFailures.has(failure));
    if (unrecorded.length > 0) {
      this.recordRecoveryFailures(this.toRecoveryFailures(unrecorded, inv), inv);
    }
    if (inv.winnerProviderId === undefined) throw new Error('LLM stream succeeded without a selected provider');
    this.recoveryController.noteSuccess(bound, inv.winnerProviderId);
  }

  private async* _streamCore(
    options: LLMCallOptions,
    limits: CallLimits,
    inv: CallPathAudit,
  ): AsyncIterableIterator<LLMStreamChunk> {
    // Phase 1969：不做调用前预算 admission；估计值仅用于动态 timeout。
    const legacyEstimate = deferLegacyEstimate(options);
    // primary 的 transient 故障保留双轨 hedge；有效 fallback cache 期间不越过 cache。
    const decision = this.providerAdmission.choose({
      providerIds: inv.providerIds,
      providers: inv.providers,
      nowMs: Date.now(),
    });
    const primaryState = inv.providers.find(provider => provider.providerId === inv.providerIds[0]);
    const primaryWaiting = !decision.primaryAvailable;
    const hasValidFallbackCache = decision.stickyProviderId !== undefined;
    if (primaryWaiting && !hasValidFallbackCache && !limits.allowBreakerProbe
      && primaryState?.lastError?.class === 'transient' && this.fallbacks.length > 0 && this.primary.stream) {
      yield* this._streamHedge(options, inv, legacyEstimate);
      return;
    }

    // 有效 fallback cache 期间保持 sticky；到期后按配置顺序从 primary 重评。
    // 候选按位置构造，重复 identity 的不同 adapter 仍各自执行一次。
    const providers: Array<{ adapter: LLMProvider; breakerIndex: number; isFallback: boolean }> = [
      { adapter: this.primary, breakerIndex: 0, isFallback: false },
      ...this.fallbacks.map((adapter, index) => ({ adapter, breakerIndex: index + 1, isFallback: true })),
    ];
    if (decision.stickyProviderId !== undefined) {
      const stickyIndex = providers.findIndex(provider => this.providerIds[provider.breakerIndex] === decision.stickyProviderId);
      if (stickyIndex > 0) {
        const [sticky] = providers.splice(stickyIndex, 1);
        providers.unshift(sticky!);
      }
    }

    const failures: LLMProviderFailure[] = [];

    // phase 991 B.4: skipped (breaker-open) provider 不计入 totalAttempted 分母
    let skippedCount = 0;

    // phase 686: 跟踪上个失败 provider / 下个 provider 成功首 chunk 时 emit fallback_switched
    // call() 与 stream() 对称（call 在 line 262 已 emit、stream 路径之前缺、本 phase 补）
    let lastFailedProviderName: string | null = null;

    for (let pi = 0; pi < providers.length; pi++) {
      if (options.signal?.aborted) throw makeExternalAbortError(options.signal.reason);
      const { adapter, breakerIndex } = providers[pi];

      if (!adapter.stream) {
        this.noteCandidateFailure(inv, failures, adapter.name, this.identityAt(breakerIndex, adapter.name, inv.providerIds), new Error('Provider does not support streaming'));
        yield { type: 'provider_failed' as const, provider: adapter.name, model: adapter.model, error: 'stream capability missing' };
        lastFailedProviderName = adapter.name;
        continue;
      }

      if (this.isRecoveryBlocking(inv, breakerIndex, limits.allowBreakerProbe)) {
        skippedCount++;
        this.noteCandidateSkipped(inv, failures, adapter.name, this.identityAt(breakerIndex, adapter.name, inv.providerIds), 'provider_recovery_floor');
        yield { type: 'provider_failed' as const, provider: adapter.name, model: adapter.model, error: 'Provider recovery floor not reached' };
        lastFailedProviderName = adapter.name;
        continue;
      }

      let firstChunkAnnounced = false;  // phase 686: 本 provider 内 fallback_switched 只首 chunk 一次
      let providerObservationSent = false;

      // F 的显式 legacy 捕获；主候选循环仍在后续步骤迁移。
      const requestCandidate = this.runtimeCandidate(inv, breakerIndex, adapter);
      const candidateOptions = this.withCandidateDefaults(requestCandidate, options);
      const candidateInputTokens = await this.inputTokensFor(requestCandidate, candidateOptions, legacyEstimate);


      // Retry loop (aligns with call())
      let success = false;
      let hasYielded = false;
      let receivedDone = false;
      let hasContent = false;  // owner predicate: text / thinking / tool-use content
      let lastError: Error | null = null;
      let contextExceededError: Error | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let idleCtrl: AbortController | null = null;
      let cleanupSignal: (() => void) | undefined;
      for (let attempt = 0; attempt < limits.maxAttempts; attempt++) {
        hasYielded = false;
        receivedDone = false;
        hasContent = false;
        idleTimer = undefined;
        idleCtrl = null;
        cleanupSignal = undefined;
        try {
          const idleMs = options.streamIdleTimeoutMs;
          idleCtrl = idleMs ? new AbortController() : null;
          const resetIdleTimer = () => {
            if (!idleCtrl || !idleMs) return;
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => idleCtrl!.abort(), idleMs);
          };

          const merged = mergeSignals(options.signal, idleCtrl?.signal);
          cleanupSignal = merged.cleanup;
          // Phase 1955 Step E：stream timeout 按输入规模动态计算；持续有 chunk 的
          // 长请求由 idle timeout 判定，不按固定 wall-clock 截断。
          const dynamicTimeoutMs = computeDynamicCallTimeoutMs(
            requestCandidate.baseTimeoutMs,
            candidateInputTokens,
          );
          const providerOptions: LLMCallOptions = {
            ...candidateOptions,
            signal: merged.signal,
            hardTimeoutMs: undefined,
            streamIdleTimeoutMs: undefined,
            timeoutMs: options.timeoutMs ?? dynamicTimeoutMs,
            onInputMeasurement: this.inputMeasurementObserver(requestCandidate, options, inv, {
              dynamicTimeoutMs,
              timeoutMs: options.timeoutMs ?? dynamicTimeoutMs,
              ...(options.streamIdleTimeoutMs !== undefined
                ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
              ...(options.streamIdleProbeTimeoutMs !== undefined
                ? { streamIdleProbeTimeoutMs: options.streamIdleProbeTimeoutMs } : {}),
            }),
          };

          let pendingDone: ProviderStreamChunk | null = null;
          resetIdleTimer();
          for await (const chunk of adapter.stream(providerOptions)) {
            resetIdleTimer();
            // phase 686: 首 chunk yield 前 emit fallback_switched
            if (!firstChunkAnnounced) {
              firstChunkAnnounced = true;
              if (lastFailedProviderName !== null && lastFailedProviderName !== adapter.name) {
                this.events.emit({
                  type: 'fallback_switched',
                  from: lastFailedProviderName,
                  to: adapter.name,
                  reason: 'failover_succeeded',
                });
                lastFailedProviderName = null;
              }
            }
            hasYielded = true;
            if (isContentChunk(chunk)) {
              hasContent = true;
              if (!providerObservationSent) {
                providerObservationSent = true;
                this.observeProvider(inv, options, requestCandidate);
              }
            }
            if (chunk.type === 'done') {
              receivedDone = true;
              if (classifyStreamDone(chunk) === 'context_exceeded') {
                contextExceededError = this.contextDoneError(adapter.name, chunk.stopReason!);
                this.events.emit({ type: 'context_exceeded_failover', provider: adapter.name, stopReason: chunk.stopReason! });
                yield {
                  type: 'reset',
                  provider: adapter.name,
                };
                break; // exit inner stream loop early
              }
              // Defer yielding done until we know the stream actually carried content.
              // A done-only stream will be treated as an empty response and failed over.
              pendingDone = chunk;
              continue;
            }
            yield chunk;
          }

          if (contextExceededError) {
            this.noteCandidateFailure(
              inv,
              failures,
              adapter.name,
              this.identityAt(breakerIndex, adapter.name, inv.providerIds),
              contextExceededError,
            );
            lastFailedProviderName = adapter.name;  // phase 686
            break; // exit retry loop → outer loop continues to next provider
          }

          if (pendingDone && hasContent) {
            yield pendingDone;
          }
          success = true;
          break; // Success, exit retry loop
        } catch (error) {
          const err = error as Error;
          lastError = err;
          this.noteFailureObserved(err);
          const isUserAbort = options.signal?.aborted;
          const isIdleTimeout = idleCtrl?.signal.aborted && !isUserAbort;

          if (isUserAbort) throw makeExternalAbortError(options.signal?.reason);

          if (isIdleTimeout) {
            // ⚓4 ε ratified by phase 628 user binary: probe-then-decide
            // (per design/modules/l2_llm_orchestrator.md §B.stream-idle-failover-vs-retry-symmetry / phase 637 兑现)
            // - probe success → idle 是 transient lull / retry same provider stream
            // - probe failure (network/timeout) → failover next provider
            // - probe auth/model 错 → throw user-facing reconfigure
            const probeTimeoutMs = options.streamIdleProbeTimeoutMs ?? DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS;
            this.events.emit({
              type: 'stream_idle_probe_attempted',
              provider: adapter.name,
              timeoutMs: probeTimeoutMs,
            });
            const probe = await this.minimalProbe(requestCandidate, probeTimeoutMs, options.signal);
            if (options.signal?.aborted) {
              // user abort overrides probe result — stop immediately instead of failover/retry
              throw makeExternalAbortError(options.signal.reason);
            }
            if (probe.ok) {
              if (options.signal?.aborted) {
                throw makeExternalAbortError(options.signal.reason);
              }
              this.events.emit({
                type: 'stream_idle_probe_succeeded',
                provider: adapter.name,
              });
              if (hasYielded) {
                // partial output already yielded → reset before retry
                this.events.emit({ type: 'stream_reset', provider: adapter.name, error: 'idle_timeout_probe_retry' });
                yield {
                  type: 'reset',
                  provider: adapter.name,
                };
              }
              continue; // retry same provider stream within retry loop（复用 maxAttempts budget）
            }
            if (probe.reason === 'auth_or_model') {
              if (options.signal?.aborted) {
                throw makeExternalAbortError(options.signal.reason);
              }
              if (hasYielded) {
                this.events.emit({ type: 'stream_reset', provider: adapter.name, error: 'idle_timeout_probe_failed' });
                yield { type: 'reset', provider: adapter.name, timeoutMs: options.streamIdleTimeoutMs };
              }
              // probe auth/model 错 = 用户配置问题 / throw 给 caller decide
              throw probe.error;
            }
            if (hasYielded) {
              this.events.emit({ type: 'stream_reset', provider: adapter.name, error: 'idle_timeout_probe_failed' });
              yield { type: 'reset', provider: adapter.name, timeoutMs: options.streamIdleTimeoutMs };
            }
            // probe network/timeout → failover next provider（既有 idle_failover 路径）
            this.events.emit({
              type: 'idle_failover_triggered',
              provider: adapter.name,
              ms: options.streamIdleTimeoutMs!,
            });
            lastError = new LLMTimeoutError(adapter.name, options.streamIdleTimeoutMs!);
            lastFailedProviderName = adapter.name;  // phase 686
            break; // exit retry loop → outer loop continues to next provider
          }

          // Provider self-thrown AbortError when no signal fired
          if (err.name === 'AbortError') throw err;

          // Mid-stream error: signal caller to discard partial state, then failover to next provider
          if (hasYielded) {
            this.events.emit({ type: 'stream_reset', provider: adapter.name, error: err.message });
            yield {
              type: 'reset',
              provider: adapter.name,
              ...(err instanceof LLMTimeoutError ? { timeoutMs: err.timeoutMs } : {}),
            };
            lastFailedProviderName = adapter.name;  // phase 686
            break; // exit retry loop → outer loop continues to next provider
          }

          if (classifyLLMError(err) === 'context_exceeded') {
            // 保留既有观察事件；握手失败与 done-chunk 一样结束当前候选。
            this.events.emit({ type: 'context_exceeded_throwthrough', provider: adapter.name });
          }

          // Phase 1268 Step C: stream 与 call 对称 — 握手前每次 provider 调用失败
          // 即 emit 真实 attempt/maxAttempts/retryAfterSec；不再有结束后硬编码 0 的补发。
          this.events.emit({
            type: 'provider_attempt_failed',
            provider: adapter.name,
            attempt,
            maxAttempts: limits.maxAttempts,
            error: err.message,
            errorClass: classifyLLMError(err),
            userActionHint: getUserActionHint(err),
            ...(getRetryAfterSec(err) !== undefined ? { retryAfterSec: getRetryAfterSec(err) } : {}),
          });

          // 确定性错误（permanent / quota）立刻结束该 provider 本轮尝试，与 call 路径
          // 使用同一策略：不重试、继续考虑其余候选（quota 时间窗恢复归 owner 安排）。
          const handshakeErrClass = classifyLLMError(err);
          if (getRetryAfterSec(err) !== undefined) {
            lastError = err;
            lastFailedProviderName = adapter.name;
            break;
          }
          if (handshakeErrClass === 'context_exceeded') {
            lastError = err;
            lastFailedProviderName = adapter.name;
            break;
          }
          if (handshakeErrClass === 'permanent' || handshakeErrClass === 'quota') {
            this.events.emit({ type: 'permanent_skip_retry', provider: adapter.name, attempt, errorClass: handshakeErrClass });
            lastError = err;
            lastFailedProviderName = adapter.name;
            break; // exit retry loop → outer loop continues to next provider
          }

          // Don't wait after the last attempt
          if (attempt < limits.maxAttempts - 1) {
            const backoffMs = this.computeAttemptDelayMs(attempt);
            this.events.emit({ type: 'retry_scheduled', provider: adapter.name, attempt, maxAttempts: limits.maxAttempts, backoffMs });
            await delay(backoffMs, options.signal);
          }
        } finally {
          // Phase 2045 Step C：每 attempt 统一在 finally 清理 idle timer 与 merged signal
          // listener——成功、异常、break/continue 与 consumer 在内容 yield 后提前 return
          // （generator return 必经 finally）都恰好执行一次；正常/catch 路径不再各自清理。
          clearTimeout(idleTimer);
          cleanupSignal?.();
        }
      }

      if (success && receivedDone && hasContent) {
        // breaker 与 lastSuccess 在同一候选中提交。
        // Phase 1968 Step B：selection 先于成功返回上层（本 return 即 generator 成功出口）。
        this.noteCandidateSuccess(inv, adapter.name, this.identityAt(breakerIndex, adapter.name, inv.providerIds));
        return; // Success, exit generator
      }

      if (success && receivedDone && !hasContent) {
        // Empty done-only response: stream emitted done without any text/tool content.
        // Treat as a failure and failover to the next provider.
        this.events.emit({ type: 'stream_reset', provider: adapter.name, error: 'empty done-only response' });
        yield {
          type: 'reset',
          provider: adapter.name,
        };
        // phase 1275: breaker_opened emit 由 CircuitBreaker.onTransition 回调
        // 独占（实计数）；此处手动检查与回调判定同一状态转移、重复 emit。
        const err = new LLMEmptyResponseError(adapter.name);
        this.events.emit({
          type: 'provider_attempt_failed',
          provider: adapter.name,
          attempt: 0,
          maxAttempts: 1,  // done-only 单次语义失败，不消耗 retry 预算
          error: err.message,
          errorClass: 'unknown',
          userActionHint: null,
        });
        this.noteCandidateFailure(inv, failures, adapter.name, this.identityAt(breakerIndex, adapter.name, inv.providerIds), err, 'unknown');
        yield { type: 'provider_failed' as const, provider: adapter.name, model: adapter.model, error: err.message };
        lastFailedProviderName = adapter.name;  // phase 686
      }

      if (success && hasYielded && !receivedDone) {
        // Stream ended cleanly but never emitted a done chunk — truncated/interrupted stream.
        // Signal caller to discard partial state, then failover to next provider.
        this.events.emit({ type: 'stream_reset', provider: adapter.name, error: 'stream ended without done chunk' });
        yield {
          type: 'reset',
          provider: adapter.name,
        };
        const err = new LLMStreamAbortedError(adapter.name, 'stream ended without done chunk');
        this.events.emit({
          type: 'provider_attempt_failed',
          provider: adapter.name,
          attempt: 0,
          maxAttempts: 1,  // 截断流单次语义失败，不消耗 retry 预算
          error: err.message,
          errorClass: classifyLLMError(err),
          userActionHint: getUserActionHint(err),
        });
        this.noteCandidateFailure(inv, failures, adapter.name, this.identityAt(breakerIndex, adapter.name, inv.providerIds), err);
        yield { type: 'provider_failed' as const, provider: adapter.name, model: adapter.model, error: err.message };
        lastFailedProviderName = adapter.name;  // phase 686
      }

      if (success && !hasYielded) {
        // ⚓5 α default ratified by phase 628 user binary (default accepted):
        // 0-chunk → onFailure (conservative miss-detect / D5 redundant defense)
        // (per design/modules/l2_llm_orchestrator.md §B.stream-zero-chunk-breaker-sensitivity / phase 637 兑现)
        // Stream completed normally but produced nothing — treat as failure
        // phase 815 P1.34: 显式 pass 'unknown' / 防 half-open probe 失败时 lastFailureClass 保 stale prior class
        // （`if (errClass)` 守卫在 CircuitBreaker.onFailure 不 update lastFailureClass when errClass undefined / 修触发点不动 CB）
        const err = new LLMEmptyResponseError(adapter.name);
        this.events.emit({
          type: 'provider_attempt_failed',
          provider: adapter.name,
          attempt: 0,
          maxAttempts: 1,  // 0-chunk 单次语义失败，不消耗 retry 预算
          error: err.message,
          errorClass: 'unknown',
          userActionHint: null,
        });
        this.noteCandidateFailure(inv, failures, adapter.name, this.identityAt(breakerIndex, adapter.name, inv.providerIds), err, 'unknown');
        yield { type: 'provider_failed' as const, provider: adapter.name, model: adapter.model, error: err.message };
        lastFailedProviderName = adapter.name;  // phase 686
        // Continue to next provider
      } else if (!success && !contextExceededError) {
        // Circuit breaker: record failure（breaker_opened emit 由 onTransition 回调独占）
        // Phase 1268 Step C: 删除 provider 结束后硬编码 attempt: 0 的第二个
        // provider_attempt_failed —— 握手前逐 attempt emit（retry loop catch）已覆盖，
        // provider_failed stream chunk 保留为对调用方的不同语义信号。
        const err = lastError ?? new LLMStreamAbortedError(adapter.name, 'no error captured');
        this.noteCandidateFailure(inv, failures, adapter.name, this.identityAt(breakerIndex, adapter.name, inv.providerIds), err);
        yield { type: 'provider_failed' as const, provider: adapter.name, model: adapter.model, error: err.message };
        lastFailedProviderName = adapter.name;  // phase 686
        // Continue to next provider
      }
    }

    this.throwAllProvidersFailed(inv, failures, skippedCount);
  }

  /**
   * Minimal probe: single non-stream call with explicit timeout.
   * Distinguishes transient network/timeout errors from auth/model config issues.
   */
  async minimalProbe(
    candidate: RequestCandidate,
    timeoutMs: number,
    userSignal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: 'network_timeout' | 'auth_or_model'; error: Error }> {
    const probeCtrl = new AbortController();
    const probeTimer = setTimeout(() => probeCtrl.abort(), timeoutMs);
    const merged = mergeSignals(userSignal, probeCtrl.signal);
    const signal = merged.signal ?? probeCtrl.signal;
    try {
      await candidate.adapter.call({
        messages: [{ role: 'user', content: 'Hi' }],
        maxTokens: LLM_PROBE_MAX_TOKENS,
        ...(Object.keys(candidate.callDefaults).length > 0 ? { callDefaults: candidate.callDefaults } : {}),
        signal,
      });
      return { ok: true };
    } catch (err) {
      const e = err as Error;
      const errorClass = classifyLLMError(e);
      // abort/typed 真实故障可 failover；auth/model/unknown 保持配置错误出口。
      if (
        probeCtrl.signal.aborted ||
        signal.aborted ||
        e.name === 'AbortError' ||
        e instanceof LLMRateLimitError ||
        errorClass === 'transient' ||
        errorClass === 'rate_limit' ||
        errorClass === 'quota'
      ) {
        return { ok: false, reason: 'network_timeout', error: e };
      }
      // 其他（含 auth/model 配置错）→ 非 transient 用户配置问题
      return { ok: false, reason: 'auth_or_model', error: e };
    } finally {
      clearTimeout(probeTimer);
      merged.cleanup();
    }
  }

  /** A 首 chunk 后 context-done：先 reset，再复用已经在运行的 B 链，绝不重试已失败候选。 */
  private async* _failHedgePrimaryContext(
    options: LLMCallOptions,
    inv: CallPathAudit,
    stopReason: string | undefined,
    trackBPromise: Promise<HedgeTrackBResult>,
    contextError?: Error,
  ): AsyncIterableIterator<LLMStreamChunk> {
    if (stopReason !== undefined) {
      this.events.emit({ type: 'context_exceeded_failover', provider: this.primary.name, stopReason });
    } else {
      this.events.emit({ type: 'context_exceeded_throwthrough', provider: this.primary.name });
    }
    const error = contextError ?? this.contextDoneError(this.primary.name, stopReason ?? 'context_exceeded');
    const aFailures: LLMProviderFailure[] = [];
    this.noteCandidateFailure(inv, aFailures, this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), error);
    yield { type: 'reset', provider: this.primary.name };

    const bResult = await trackBPromise;
    if (options.signal?.aborted) throw makeExternalAbortError(options.signal.reason);
    if (bResult.winner === 'B') {
      this.observeProvider(inv, options, this.runtimeCandidate(inv, bResult.providerIndex + 1, bResult.provider));
      this.events.emit({
        type: 'hedge_fallback_committed',
        winnerProvider: bResult.provider.name,
        primaryProvider: this.primary.name,
        primaryError: error.message,
        primaryErrorClass: 'context_exceeded',
        usage: bResult.response.usage,
      });
      this.noteCandidateSuccess(inv, bResult.provider.name, this.identityAt(bResult.providerIndex + 1, bResult.provider.name, inv.providerIds));
      yield* wrapResponseAsStream(bResult.response);
      return;
    }
    this.throwAllProvidersFailed(inv, [...aFailures, ...bResult.failures], bResult.skippedCount);
  }

  /**
   * 2-track hedge on breaker open (phase 737).
   * Track A: primary stream — wait for first content chunk (real recovery evidence).
   * Track B: fallback chain sequential call() — first success wins.
   * Winner-takes-all via Promise.race; loser aborted to avoid resource waste.
   */
  private async* _streamHedge(
    options: LLMCallOptions,
    inv: CallPathAudit,
    legacyEstimate: () => number,
  ): AsyncIterableIterator<LLMStreamChunk> {
    const fallbackNames = this.fallbacks.map(f => f.name);
    this.events.emit({
      type: 'hedge_started',
      primary: this.primary.name,
      fallbackChain: fallbackNames,
      triggerErrorClass: 'transient',
    });

    const primaryCtrl = new AbortController();
    const trackBCtrl = new AbortController();

    const primaryMerged = mergeSignals(options.signal, primaryCtrl.signal);
    const trackBMergedBase = mergeSignals(options.signal, trackBCtrl.signal);
    const cleanupSignals = () => { primaryMerged.cleanup(); trackBMergedBase.cleanup(); };

    // Track A: primary.stream() iter, wait for first content chunk. The estimate
    // stays local to this candidate's timeout; request observations remain L1-owned.
    const primaryCandidate = this.runtimeCandidate(inv, 0, this.primary);
    const primaryOptions = this.withCandidateDefaults(primaryCandidate, options);
    const primaryInputTokens = typeof this.primary.prepareInputMeter === 'function'
      ? await this.inputTokensFor(primaryCandidate, primaryOptions, legacyEstimate)
      : legacyEstimate();
    const primaryDynamicTimeoutMs = computeDynamicCallTimeoutMs(
      primaryCandidate.baseTimeoutMs,
      primaryInputTokens,
    );
    const primaryProviderOpts: LLMCallOptions = {
      ...primaryOptions,
      signal: primaryMerged.signal,
      hardTimeoutMs: undefined,
      streamIdleTimeoutMs: undefined,
      timeoutMs: options.timeoutMs ?? primaryDynamicTimeoutMs,
      onInputMeasurement: this.inputMeasurementObserver(primaryCandidate, options, inv, {
        dynamicTimeoutMs: primaryDynamicTimeoutMs,
        timeoutMs: options.timeoutMs ?? primaryDynamicTimeoutMs,
      }),
    };
    const primaryIter = this.primary.stream!(primaryProviderOpts);
    let primaryClosed = false;
    const closePrimary = async () => {
      if (primaryClosed) return;
      primaryClosed = true;
      try { await primaryIter.return?.(); } catch { /* silent: 已关闭/重复清理不改变原结果 */ }
    };

    try {
      type AResult =
        | { winner: 'A'; chunk: ProviderStreamChunk }
        | { winner: 'A-error'; error: Error };

      const trackAPromise: Promise<AResult> = (async () => {
        try {
          // Manual next() to avoid for-await...return triggering iterator.return()
          // which would terminate the generator and prevent post-race drain.
          while (true) {
            const { done, value: chunk } = await primaryIter.next();
            if (done) break;
            if (isContentChunk(chunk)) return { winner: 'A', chunk };
            // skip metadata chunks (done/reset/thinking_signature/etc.)
          }
          const error = new LLMStreamAbortedError(this.primary.name, 'stream ended without content chunk');
          this.noteFailureObserved(error);
          return { winner: 'A-error', error };
        } catch (e) {
          const error = e as Error;
          this.noteFailureObserved(error);
          return { winner: 'A-error', error };
        }
      })();

      // Track B: fallback chain sequential call()
      const trackBPromise: Promise<HedgeTrackBResult> = (async () => {
        const failures: LLMProviderFailure[] = [];
        let skippedCount = 0;
        for (let i = 0; i < this.fallbacks.length; i++) {
          if (trackBCtrl.signal.aborted) return { winner: 'B-error', failures, skippedCount };
          const fb = this.fallbacks[i];
          if (this.isRecoveryBlocking(inv, i + 1, false)) {
            skippedCount++;
            this.noteCandidateSkipped(inv, failures, fb.name, this.identityAt(i + 1, fb.name, inv.providerIds), 'provider_recovery_floor');
            continue;
          }
          const fallbackCandidate = this.runtimeCandidate(inv, i + 1, fb);
          const fallbackOptions = this.withCandidateDefaults(fallbackCandidate, options);
          const fallbackInputTokens = typeof fb.prepareInputMeter === 'function'
            ? await this.inputTokensFor(fallbackCandidate, fallbackOptions, legacyEstimate)
            : legacyEstimate();
          const fbMerged = mergeSignals(options.signal, trackBCtrl.signal);
          const fallbackDynamicTimeoutMs = computeDynamicCallTimeoutMs(
            fallbackCandidate.baseTimeoutMs,
            fallbackInputTokens,
          );
          const fbOpts: LLMCallOptions = {
            ...fallbackOptions,
            signal: fbMerged.signal,
            hardTimeoutMs: undefined,
            streamIdleTimeoutMs: undefined,
            timeoutMs: options.timeoutMs ?? fallbackDynamicTimeoutMs,
            onInputMeasurement: this.inputMeasurementObserver(fallbackCandidate, options, inv, {
              dynamicTimeoutMs: fallbackDynamicTimeoutMs,
              timeoutMs: options.timeoutMs ?? fallbackDynamicTimeoutMs,
            }),
          };
          try {
            const response = await fb.call(fbOpts);
            fbMerged.cleanup();
            return { winner: 'B', provider: fb, providerIndex: i, response };
          } catch (err) {
            fbMerged.cleanup();
            // User abort takes priority over any provider-internal signal
            if (options.signal?.aborted) {
              throw makeExternalAbortError(options.signal.reason);
            }
            if (trackBCtrl.signal.aborted) return { winner: 'B-error', failures, skippedCount };
            const e = err as Error;
            this.noteFailureObserved(e);
            const errClass = classifyLLMError(e);
            this.events.emit({
              type: 'provider_attempt_failed',
              provider: fb.name,
              attempt: 0,
              maxAttempts: 1,  // hedge track B 每 provider 单次 call，不走 retry 预算
              error: e.message,
              errorClass: errClass,
              userActionHint: getUserActionHint(e),
              ...(getRetryAfterSec(e) !== undefined ? { retryAfterSec: getRetryAfterSec(e) } : {}),
            });
            // Hedge 旁路失败先共享同一 failure 对象到 B 结果与 invocation；由最终
            // 成功/聚合失败统一提交，避免 A 的请求局部终态把已放弃旁路写成共享故障。
            this.noteCandidateFailure(inv, failures, fb.name, this.identityAt(i + 1, fb.name, inv.providerIds), e, errClass, false);
          }
        }
        return { winner: 'B-error', failures, skippedCount };
      })();

      // Race
      const winner = await Promise.race([trackAPromise, trackBPromise]);

      // A 胜（first content chunk）
      if (winner.winner === 'A') {
        // A 只有完整成功才获胜；context-done 时仍需要同一个 B 链接管。
        this.observeProvider(inv, options, this.runtimeCandidate(inv, 0, this.primary));
        yield winner.chunk;
        let receivedDone = false;
        let primaryUsage: ProviderStreamChunk['usage'];
        let contextDoneStopReason: string | undefined;
        let drainError: Error | undefined;
        let drainContextError: Error | undefined;
        try {
          // phase 991 B.2: drain loop user-abort early-exit guard
          for await (const chunk of primaryIter) {
            if (options.signal?.aborted) {
              throw makeExternalAbortError(options.signal.reason);
            }
            if (chunk.type === 'done') {
              if (classifyStreamDone(chunk) === 'context_exceeded') {
                contextDoneStopReason = chunk.stopReason;
                break;
              }
              receivedDone = true;
              primaryUsage = chunk.usage;
            }
            yield chunk;
          }
        } catch (err) {
          this.noteFailureObserved(err as Error);
          // User abort is not a provider failure — don't trip breaker or emit stream_reset
          if (options.signal?.aborted) {
            throw makeExternalAbortError(options.signal.reason);
          }
          if (classifyLLMError(err) === 'context_exceeded') {
            drainContextError = err as Error;
          } else {
            // Phase 1968 Step B：hedge primary 首 chunk 后失败也是 attempt 终态。
            this.noteCandidateFailure(inv, [], this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), err as Error);
            this.events.emit({
              type: 'hedge_primary_post_first_chunk_failure',
              provider: this.primary.name,
              error: err as Error,
            });
            // phase 991 B.6: emit stream_reset + yield reset chunk mirror non-hedge line 442-450
            // caller 收 reset signal 知 discard partial state、与 non-hedge path 对称 invariant
            this.events.emit({ type: 'stream_reset', provider: this.primary.name, error: (err as Error).message });
            yield {
              type: 'reset',
              provider: this.primary.name,
              ...(err instanceof LLMTimeoutError ? { timeoutMs: err.timeoutMs } : {}),
            };
            drainError = err as Error;
          }
        } finally {
          // phase 1374 sub-2: explicit cleanup instead of relying on GC / for-await auto-close
          await closePrimary();
          cleanupSignals();
        }
        if (contextDoneStopReason || drainContextError) {
          yield* this._failHedgePrimaryContext(options, inv, contextDoneStopReason, trackBPromise, drainContextError);
          return;
        }
        if (!receivedDone && !drainError) {
          // Clean EOF without done → truncated stream, treat as provider failure
          this.events.emit({ type: 'stream_reset', provider: this.primary.name, error: 'hedge primary stream ended without done chunk' });
          const error = new LLMStreamAbortedError(this.primary.name, 'stream ended without done chunk');
          this.noteFailureObserved(error);
          this.noteCandidateFailure(inv, [], this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), error, 'transient');
          yield { type: 'reset', provider: this.primary.name };
          yield { type: 'provider_failed', provider: this.primary.name, model: this.primary.model, error: 'stream ended without done chunk' };
          throw error;
        }
        if (drainError) throw drainError;
        if (receivedDone) {
          this.events.emit({
            type: 'hedge_primary_recovered',
            provider: this.primary.name,
            usage: primaryUsage,
          });
          // Phase 1968 Step B：selection 先于成功返回（hedge A 轨恢复成功）。
          this.noteCandidateSuccess(inv, this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds));
        }
        return;
      }

      // B 胜（fallback call success）
      if (winner.winner === 'B') {
        primaryCtrl.abort();
        const aResult = await trackAPromise;

        if (aResult.winner === 'A') {
          // 3 态 race outcome: A 实际 produced content chunk 但 B race 先 settled (rare race window)
          // NEW event explicit observability、不合成假 'primary stream cancelled' Error
          // Phase 1968 Step B：A 已产出内容但未成为最终选择——记 discarded，不伪造成功/失败。
          this.recordAttemptResult(inv, this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), 'discarded', {
            reason: 'race_lost_after_first_chunk',
          });
          this.events.emit({
            type: 'hedge_primary_succeeded_after_race_lost',
            primaryProvider: this.primary.name,
            winnerProvider: winner.provider.name,
          });
          this.events.emit({
            type: 'hedge_fallback_committed',
            winnerProvider: winner.provider.name,
            primaryProvider: this.primary.name,
            primaryError: 'A succeeded but race lost (commit fallback for low latency)',
            primaryErrorClass: 'unknown', // A succeeded、no real error; 'unknown' enum value 不误导 (LLMErrorClass 无 'none')
            usage: winner.response.usage,
          });
        } else {
          // A-error (含 AbortError from primaryCtrl.abort propagated to iterator)
          if (options.signal?.aborted) {
            throw makeExternalAbortError(options.signal.reason);
          }
          const primaryErr = aResult.error;
          const primaryErrClass = classifyLLMError(primaryErr);
          this.noteCandidateFailure(inv, [], this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), primaryErr, primaryErrClass);
          this.events.emit({
            type: 'hedge_fallback_committed',
            winnerProvider: winner.provider.name,
            primaryProvider: this.primary.name,
            primaryError: primaryErr.message,
            primaryErrorClass: primaryErrClass,
            usage: winner.response.usage,
          });
        }

        // Phase 1968 Step B：B 轨成功被 commit——selection 先于 yield* 响应。
        this.observeProvider(inv, options, this.runtimeCandidate(inv, winner.providerIndex + 1, winner.provider));
        this.noteCandidateSuccess(inv, winner.provider.name, this.identityAt(winner.providerIndex + 1, winner.provider.name, inv.providerIds));
        // NEW: drain primary generator (mirror L821 double-fail template)
        await closePrimary();
        this.events.emit({
          type: 'race_loser_cleaned', schemaVersion: 1,
          invocationId: inv.invocationId, attemptId: inv.attemptId,
          provider: this.primary.name, reason: 'hedge_trackB_won',
        });
        cleanupSignals();
        yield* wrapResponseAsStream(winner.response);
        return;
      }

      // A-error 胜（A 早失败）→ 等 B
      if (winner.winner === 'A-error') {
        const bResult = await trackBPromise;
        if (options.signal?.aborted) {
          throw makeExternalAbortError(options.signal.reason);
        }
        if (bResult.winner === 'B') {
          primaryCtrl.abort();
          this.observeProvider(inv, options, this.runtimeCandidate(inv, bResult.providerIndex + 1, bResult.provider));
          // Phase 1968 Step B：A 早失败终态 + B 成功 selection 均先于响应返回。
          this.noteCandidateFailure(inv, [], this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), winner.error);
          this.events.emit({
            type: 'hedge_fallback_committed',
            winnerProvider: bResult.provider.name,
            primaryProvider: this.primary.name,
            primaryError: winner.error.message,
            primaryErrorClass: classifyLLMError(winner.error),
            usage: bResult.response.usage,
          });
          this.noteCandidateSuccess(inv, bResult.provider.name, this.identityAt(bResult.providerIndex + 1, bResult.provider.name, inv.providerIds));
          cleanupSignals();
          yield* wrapResponseAsStream(bResult.response);
          return;
        }
        // 双失败
        // phase 991 B.3: primary breaker accounting mirror line 715 single-fail
        if (options.signal?.aborted) {
          throw makeExternalAbortError(options.signal.reason);
        }
        await closePrimary();
        cleanupSignals();
        // Phase 1968 Step B：双失败终态——A 失败 attempt（B 侧各候选已在 track B 循环记录）。
        const aFailures: LLMProviderFailure[] = [];
        this.noteCandidateFailure(inv, aFailures, this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), winner.error);
        this.throwAllProvidersFailed(inv, [...aFailures, ...bResult.failures], bResult.skippedCount);
      }

      // B-error 胜（B 全失败）→ 等 A
      const aResult = await trackAPromise;
      if (aResult.winner === 'A') {
        trackBCtrl.abort();
        this.observeProvider(inv, options, this.runtimeCandidate(inv, 0, this.primary));
        yield aResult.chunk;
        let receivedDone = false;
        let primaryUsage: ProviderStreamChunk['usage'];
        let contextDoneStopReason: string | undefined;
        let drainError: Error | undefined;
        let drainContextError: Error | undefined;
        try {
          // phase 991 B.2: drain loop user-abort early-exit guard
          for await (const chunk of primaryIter) {
            if (options.signal?.aborted) {
              throw makeExternalAbortError(options.signal.reason);
            }
            if (chunk.type === 'done') {
              if (classifyStreamDone(chunk) === 'context_exceeded') {
                contextDoneStopReason = chunk.stopReason;
                break;
              }
              receivedDone = true;
              primaryUsage = chunk.usage;
            }
            yield chunk;
          }
        } catch (err) {
          this.noteFailureObserved(err as Error);
          // User abort is not a provider failure — don't trip breaker or emit stream_reset
          if (options.signal?.aborted) {
            throw makeExternalAbortError(options.signal.reason);
          }
          if (classifyLLMError(err) === 'context_exceeded') {
            drainContextError = err as Error;
          } else {
            // Phase 1968 Step B：hedge primary 首 chunk 后失败也是 attempt 终态。
            this.noteCandidateFailure(inv, [], this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), err as Error);
            this.events.emit({
              type: 'hedge_primary_post_first_chunk_failure',
              provider: this.primary.name,
              error: err as Error,
            });
            this.events.emit({ type: 'stream_reset', provider: this.primary.name, error: (err as Error).message });
            yield {
              type: 'reset',
              provider: this.primary.name,
              ...(err instanceof LLMTimeoutError ? { timeoutMs: err.timeoutMs } : {}),
            };
            drainError = err as Error;
          }
        } finally {
          cleanupSignals();
        }
        if (contextDoneStopReason || drainContextError) {
          yield* this._failHedgePrimaryContext(options, inv, contextDoneStopReason, trackBPromise, drainContextError);
          return;
        }
        if (!receivedDone && !drainError) {
          // Clean EOF without done → truncated stream, treat as provider failure
          this.events.emit({ type: 'stream_reset', provider: this.primary.name, error: 'hedge primary stream ended without done chunk' });
          const error = new LLMStreamAbortedError(this.primary.name, 'stream ended without done chunk');
          this.noteFailureObserved(error);
          this.noteCandidateFailure(inv, [], this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), error, 'transient');
          yield { type: 'reset', provider: this.primary.name };
          yield { type: 'provider_failed', provider: this.primary.name, model: this.primary.model, error: 'stream ended without done chunk' };
          throw error;
        }
        if (drainError) throw drainError;
        if (receivedDone) {
          this.events.emit({
            type: 'hedge_primary_recovered',
            provider: this.primary.name,
            usage: primaryUsage,
          });
          // Phase 1968 Step B：selection 先于成功返回（B 全败后 A 恢复成功）。
          this.noteCandidateSuccess(inv, this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds));
        }
        return;
      }
      // 双失败
      // phase 991 B.3: primary breaker accounting mirror line 715 single-fail
      if (options.signal?.aborted) {
        throw makeExternalAbortError(options.signal.reason);
      }
      await closePrimary();
      cleanupSignals();
      // Phase 1968 Step B：双失败终态——A 失败 attempt（B 侧各候选已在 track B 循环记录）。
      const aFailures: LLMProviderFailure[] = [];
      this.noteCandidateFailure(inv, aFailures, this.primary.name, this.identityAt(0, this.primary.name, inv.providerIds), aResult.error);
      this.throwAllProvidersFailed(inv, [...aFailures, ...winner.failures], winner.skippedCount);
    } finally {
      // A 首 chunk 只是暂时领先；最终返回/提前退出时才取消仍在运行的 B。
      trackBCtrl.abort();
      await closePrimary();
      cleanupSignals();
    }
  }
}
