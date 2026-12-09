/**
 * @module L1.LLMProvider.PiAi
 *
 * PiAiAdapter —— pi-ai 作为唯一 L1 provider 实现（Phase 1925 Step C）。
 *
 * 对外保持既有 ProviderAdapter 契约（call/stream/chunk 语义/typed errors）；
 * pi-ai 只在模块内部可见（动态 import，见 pi-ai-runtime.ts）。职责四件
 * （设计稿 D1）：wire 映射（pi-ai-wire.ts）、事件翻译（pi-ai-events.ts）、
 * 失败构造（pi-ai-classify.ts）、配置语义（apiFormat 显式协议 + catalog/自建 Model）。
 *
 * 中止/超时语义对齐旧 fetch 适配器：外部 signal aborted → ExternalAbortError；
 * 内部超时（withCombinedAbortSignal 定时器）→ LLMTimeoutError；
 * 流传输层非 LLMError 异常 → LLMNetworkError。
 * Phase 1941 (D1) 时限分层：call() 的内部 timer 覆盖整次调用的 wall-clock；
 * stream() 的内部 timer 只覆盖发起到首个 provider event，首 event 到达即清除
 * （clearInternalTimeout），后续 chunk 间 idle 由上层（orchestrator
 * streamIdleTimeoutMs）经外部 signal 唯一负责。
 * output budget：OpenAI 族 400 budget 文本可解析时自动调低 maxTokens 重试一次
 * （stream 已产出 chunk 则不重试）——沿用旧 anthropic 适配器纪律。
 */

import type * as PiAi from '@earendil-works/pi-ai';
import type {
  LLMCallOptions,
  LLMResponse,
  ProviderAdapter,
  ProviderConfig,
  ProviderCallDefaults,
  ProviderStreamChunk,
} from './types.js';
import {
  LLMError,
  LLMAuthError,
  LLMEmptyResponseError,
  LLMContextExceededError,
  LLMNetworkError,
  LLMOutputBudgetExceededError,
  LLMTimeoutError,
  type InputBudgetEvidence,
} from './errors.js';
import { makeToolUseId } from './tool-use-id.js';
import {
  classifyFetchAbortError,
  ExternalAbortError,
  makeExternalAbortError,
  withCombinedAbortSignal,
} from './abort-helper.js';
import { createPiAiEndpoint, loadPiAiRuntime, type PiAiEndpoint } from './pi-ai-support.js';
import { resolvePiAiModel } from './pi-ai-model.js';
import { createInputMeter, type ModelInputMeter } from './input-meter.js';
import { buildEffectiveCallOptions } from './pi-ai-call-options.js';
import type { PiAiCredentialStore } from './pi-ai-credentials.js';
import { buildPiAiContext } from './pi-ai-wire.js';
import {
  createEventTranslationState,
  mapStopReason,
  mapUsage,
  translatePiAiEvent,
} from './pi-ai-events.js';
import {
  classifyCapturedHttpError,
  classifyTextualError,
  createCapturingFetch,
  inspectSuccessfulMessage,
  isPiAiContextOverflowText,
  piAiFetchCapability,
  type HttpErrorCapture,
  type SuccessContextSignal,
} from './pi-ai-errors.js';
import { LLM_PROVIDER_AUDIT_EVENTS } from './audit-events.js';
import { createRequestEvidence, type RequestEvidence, type SdkEndKind } from './response-evidence.js';
import { formatErr, newUuid } from '../node-utils/index.js';
import {
  emitInputMeasurement,
  inputProjectionHash,
  type InputArtifactRef,
  type InputMeasurementUsage,
} from './input-measurement-observer.js';
import {
  captureInputArtifact,
  unavailableInputArtifact,
  type InputArtifactOwner,
} from './input-artifact.js';
import type { InputMeasurement } from './input-meter-types.js';
import type { ProviderAuthentication } from './provider-connection.js';

/** Phase 1927 Step E：adapter 实例级注入面（装配根传入固定 CredentialStore）。 */
export interface PiAiAdapterOptions {
  credentialStore?: PiAiCredentialStore;
  inputArtifactOwner?: InputArtifactOwner;
  /** @internal Handle-bound neutral-connection authentication; not a legacy config field. */
  authentication?: Extract<ProviderAuthentication, { kind: 'capability' }>;
}

interface SdkClosureFacts {
  cleanupStatus: 'complete' | 'failed';
  sdkEndKind: SdkEndKind;
}

export class PiAiAdapter implements ProviderAdapter {
  readonly name: string;
  readonly model: string;

  private readonly config: ProviderConfig;
  private readonly options: PiAiAdapterOptions | undefined;
  private readonly authenticationPromise?: Promise<string | undefined>;
  private endpointPromise?: Promise<PiAiEndpoint>;

  constructor(config: ProviderConfig, options?: PiAiAdapterOptions) {
    this.config = config;
    this.options = options;
    this.name = config.name;
    this.model = config.model;
    if (options?.authentication) {
      this.authenticationPromise = this.requestApiKey();
      // Observe eagerly so an unused handle cannot emit an unhandled rejection.
      void this.authenticationPromise.catch(() => {
        // silent: the stored promise still surfaces the typed authentication failure on request.
      });
    }
  }

  private async endpoint(callDefaults?: ProviderCallDefaults): Promise<PiAiEndpoint> {
    this.endpointPromise ??= createPiAiEndpoint(this.config, {
      ...(this.options?.credentialStore && { credentials: this.options.credentialStore }),
    });
    const endpoint = await this.endpointPromise;
    if (callDefaults === undefined) return endpoint;
    const resolved = resolvePiAiModel(await loadPiAiRuntime(), {
      ...this.config,
      catalogResolution: this.config.catalogResolution,
      thinking: callDefaults.thinking,
      thinkingMode: callDefaults.thinkingMode,
      thinkingEffort: callDefaults.thinkingEffort,
      reasoningEffort: callDefaults.reasoningEffort,
    });
    return { ...endpoint, ...resolved };
  }

  private async requestApiKey(): Promise<string | undefined> {
    if (this.authenticationPromise) return this.authenticationPromise;
    const authentication = this.options?.authentication;
    if (!authentication) return this.config.apiKey;
    try {
      const result = await authentication.resolve();
      if (!result.accessToken.trim()) throw new Error('empty access token');
      return result.accessToken;
    } catch {
      throw new LLMAuthError(
        this.name,
        0,
        `Provider authentication capability "${authentication.identity}" could not resolve an access token`,
      );
    }
  }

  async prepareInputMeter(options: Pick<LLMCallOptions, 'maxTokens' | 'temperature' | 'callDefaults'> = {}): Promise<ModelInputMeter> {
    const { model, resolution } = await this.endpoint(options.callDefaults);
    const effective = buildEffectiveCallOptions(this.config, options);
    return createInputMeter(this.config, model, effective, resolution, options.callDefaults);
  }

  async call(options: LLMCallOptions): Promise<LLMResponse> {
    try {
      return await this.callOnce(options, undefined);
    } catch (err) {
      // output budget 自动调低重试一次（OpenAI 族；沿用旧适配器纪律）
      if (err instanceof LLMOutputBudgetExceededError) {
        const adjusted = this.adjustedBudgetMaxTokens(err);
        if (adjusted !== undefined) {
          return await this.callOnce(options, adjusted);
        }
      }
      throw err;
    }
  }

  async *stream(options: LLMCallOptions): AsyncIterableIterator<ProviderStreamChunk> {
    let yielded = false;
    try {
      yield* this.streamOnce(options, undefined, () => { yielded = true; });
    } catch (err) {
      // 已产出 chunk 不重试（部分内容已交付，重试会重复）
      if (!yielded && err instanceof LLMOutputBudgetExceededError) {
        const adjusted = this.adjustedBudgetMaxTokens(err);
        if (adjusted !== undefined) {
          yield* this.streamOnce(options, adjusted, () => { yielded = true; });
          return;
        }
      }
      throw err;
    }
  }

  // ── 内部实现 ─────────────────────────────────────────────────────────────

  /** output budget 自动重试的调整 maxTokens（>0 才重试；call/stream 共用）。 */
  private adjustedBudgetMaxTokens(err: LLMOutputBudgetExceededError): number | undefined {
    const adjusted = err.contextLimit - err.inputTokens;
    return adjusted > 0 ? adjusted : undefined;
  }

  /** 成功响应 context 检查（call/stream 共用）：所有 overflow kind 都抛 typed error。 */
  private async inputBudgetEvidence(
    inputTokens?: number,
    requestedMaxTokens?: number,
    temperature?: number,
    callDefaults?: ProviderCallDefaults,
  ): Promise<InputBudgetEvidence | undefined> {
    try {
      const meter = await this.prepareInputMeter({ maxTokens: requestedMaxTokens, temperature, callDefaults });
      return {
        descriptor: meter.descriptor,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(requestedMaxTokens !== undefined ? { requestedMaxTokens } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private async guardSuccessfulContext(
    message: PiAi.AssistantMessage,
    options: LLMCallOptions,
    maxTokensOverride?: number,
  ): Promise<void> {
    const runtime = await loadPiAiRuntime();
    const signal = inspectSuccessfulMessage(
      runtime.isContextOverflow,
      message,
      (await this.endpoint()).model.contextWindow,
    );
    if (!signal) return;

    if (signal.kind === 'silent_overflow') {
      this.observeContextOverflow(signal, message.stopReason);
    }
    const detail = signal.kind === 'length_stop_no_output'
      ? `length-stop with zero output (input ${signal.inputTokens} at/over 99% of ${signal.contextWindow})`
      : `successful ${message.stopReason} response over context window (input ${signal.inputTokens} > ${signal.contextWindow})`;
    throw new LLMContextExceededError(
      this.name,
      0,
      detail,
      await this.inputBudgetEvidence(
        signal.inputTokens,
        maxTokensOverride ?? options.maxTokens,
        options.temperature,
        options.callDefaults,
      ),
    );
  }

  private async callOnce(options: LLMCallOptions, maxTokensOverride: number | undefined): Promise<LLMResponse> {
    let evidence!: RequestEvidence;
    let outcome: 'completed' | 'failed' = 'failed';
    let closure: SdkClosureFacts = { cleanupStatus: 'complete', sdkEndKind: 'not_started' };
    let failure: unknown;
    try {
      let finalMessage: PiAi.AssistantMessage | undefined;
      for await (const event of this.runEvents('call', options, maxTokensOverride, value => { evidence = value; }, value => { closure = value; })) {
        if (event.type === 'done') {
          finalMessage = event.message;
        }
      }
      if (!finalMessage) {
        evidence.record('adapter', 'final_missing', { reason: 'sdk_stream_ended_without_done' });
        throw new LLMEmptyResponseError(this.name);
      }
      // context overflow 先于空响应检查：output=0 的 provider 截断必须进 reactive trim
      try {
        await this.guardSuccessfulContext(finalMessage, options, maxTokensOverride);
      } catch (error) {
        evidence.record('adapter', 'guard_failed', { error });
        throw error;
      }
      if (finalMessage.content.length === 0) {
        evidence.record('adapter', 'empty_content', { stopReason: finalMessage.stopReason });
        throw new LLMEmptyResponseError(this.name);
      }
      const response = assistantMessageToLLMResponse(finalMessage);
      evidence.recordResponse('adapter', 'call_result', response);
      outcome = 'completed';
      return response;
    } catch (error) {
      failure = error;
      evidence.record('adapter', 'call_failed', { error });
      throw error;
    } finally {
      evidence.finishRequest({
        outcome,
        path: outcome === 'completed' ? 'call_returned' : 'call_threw',
        ...closure,
        ...(failure !== undefined ? { error: failure } : {}),
      });
    }
  }

  /** silent overflow：只写 audit observation；调用方随后抛 typed error。 */
  private observeContextOverflow(signal: SuccessContextSignal, stopReason: string): void {
    if (signal.kind !== 'silent_overflow') return;
    this.config.auditLog?.write(
      LLM_PROVIDER_AUDIT_EVENTS.CONTEXT_OVERFLOW_OBSERVED,
      `provider=${this.name}`,
      `model=${this.model}`,
      'kind=silent_overflow',
      `input_tokens=${signal.inputTokens}`,
      `context_window=${signal.contextWindow}`,
      `stop_reason=${stopReason}`,
    );
  }

  private async *streamOnce(
    options: LLMCallOptions,
    maxTokensOverride: number | undefined,
    markYielded: () => void,
  ): AsyncIterableIterator<ProviderStreamChunk> {
    let evidence!: RequestEvidence;
    const state = createEventTranslationState();
    let outcome: 'completed' | 'failed' | 'consumer_closed' = 'consumer_closed';
    let closure: SdkClosureFacts = { cleanupStatus: 'complete', sdkEndKind: 'not_started' };
    let failure: unknown;
    try {
      for await (const event of this.runEvents('stream', options, maxTokensOverride, value => { evidence = value; }, value => { closure = value; })) {
        if (event.type === 'done') {
          await this.guardSuccessfulContext(event.message, options, maxTokensOverride);
        }
        const chunks = translatePiAiEvent(event, state);
        evidence.record('adapter', 'translation', {
          eventType: event.type,
          translated: chunks !== undefined,
          outputCount: chunks?.length ?? 0,
        });
        if (!chunks) continue; // error 事件已由 runEvents 抛错
        for (const chunk of chunks) {
          evidence.recordResponse('adapter', 'chunk', { chunk });
          markYielded();
          yield chunk;
        }
      }
      outcome = 'completed';
    } catch (error) {
      failure = error;
      outcome = 'failed';
      evidence.record('adapter', 'stream_failed', { error });
      throw error;
    } finally {
      if (outcome === 'consumer_closed') {
        evidence.record('lifecycle', 'consumer_closed', { path: 'consumer_return' });
      }
      evidence.finishRequest({
        outcome,
        path: outcome === 'completed' ? 'sdk_stream_finished' : outcome === 'failed' ? 'stream_threw' : 'consumer_return',
        ...closure,
        ...(failure !== undefined ? { error: failure } : {}),
      });
    }
  }

  /**
   * 单趟请求：endpoint → context → streamSimple → 事件流（含错误面构造）。
   * error 事件/传输异常在此统一转 typed error 抛出。
   *
   * Phase 1941 (D1)：mode 显式区分调用形态的 timeout 生命周期——
   * - 'call'：内部 timer 覆盖完整事件流（wall-clock 总时长保护）；
   * - 'stream'：内部 timer 只保护首事件前握手阶段，首个内容/终止事件到达即
   *   clearInternalTimeout()，后续生命周期由外部 signal 唯一决定。
   *   注意：pi-ai 的 'start' 事件在拿到响应头时即推送，不代表 provider 已产出
   *   （不得把“请求返回 Response”当作首事件），故首事件判定排除 'start'。
   */
  private async *runEvents(
    mode: 'call' | 'stream',
    options: LLMCallOptions,
    maxTokensOverride: number | undefined,
    onEvidence?: (evidence: RequestEvidence) => void,
    onClosed?: (facts: SdkClosureFacts) => void,
  ): AsyncGenerator<PiAi.AssistantMessageEvent> {
    const requestId = newUuid();
    const evidence = createRequestEvidence(this.config.auditLog, {
      requestId,
      provider: this.name,
      model: this.model,
      api: this.config.apiFormat ?? 'unknown',
    });
    onEvidence?.(evidence);
    const timeout = options.timeoutMs ?? options.callDefaults?.timeoutMs ?? this.config.timeoutMs;
    evidence.record('lifecycle', 'begin', {
      mode,
      configuredModel: this.model,
      configuredApi: this.config.apiFormat ?? 'unknown',
      timeoutMs: timeout,
      transport: evidence.facts().transport,
    });

    let measuredInputTokens: number | undefined;
    let measurement: InputMeasurement | undefined;
    let descriptorRevision: string | undefined;
    let inputHash: string | undefined;
    let artifactRef: InputArtifactRef = unavailableInputArtifact(requestId, 'artifact_projection_unavailable');
    let inputSource: 'unlinked' | 'artifact' = 'unlinked';
    let model: PiAi.Model<PiAi.Api> | undefined;
    let models: PiAi.Models | undefined;
    let context: PiAi.Context | undefined;
    let inputBudget: InputBudgetEvidence | undefined;
    let sdkStarted = false;
    let terminalObserved = false;
    let failureObserved = false;
    let sdkEndKind: SdkEndKind = 'not_started';
    let cleanupStatus: SdkClosureFacts['cleanupStatus'] = 'complete';
    let sdkIterator: AsyncIterator<PiAi.AssistantMessageEvent> | undefined;
    let sdkExhausted = false;
    const capture: HttpErrorCapture = {};

    try {
      try {
        const endpoint = await this.endpoint(options.callDefaults);
        model = endpoint.model;
        models = endpoint.models;
        evidence.record('lifecycle', 'identity_resolved', {
          wireModel: model.id,
          wireApi: model.api,
          fromCatalog: endpoint.fromCatalog,
        });
        context = buildPiAiContext(options.callDefaults === undefined ? this.config : {
          ...this.config,
          dropThinkingBlocks: options.callDefaults.dropThinkingBlocks,
        }, options, model);
        inputBudget = await this.inputBudgetEvidence(
          undefined,
          maxTokensOverride ?? options.maxTokens,
          options.temperature,
          options.callDefaults,
        );
      } catch (error) {
        evidence.record('lifecycle', 'prepare_failed', { stage: 'endpoint_or_context', error });
        throw error;
      }

      if (model === undefined || models === undefined || context === undefined) {
        // Unreachable: the endpoint/context block above either assigns all three or rethrows.
        throw new Error('LLM request preparation did not produce an endpoint/context');
      }

      try {
        const meter = await this.prepareInputMeter({
          maxTokens: maxTokensOverride ?? options.maxTokens,
          temperature: options.temperature,
          callDefaults: options.callDefaults,
        });
        descriptorRevision = meter.descriptor.revision;
        inputHash = inputProjectionHash(context);
        measurement = meter.measure(options);
        measuredInputTokens = measurement.kind === 'estimated' ? measurement.tokens : undefined;
        artifactRef = await captureInputArtifact(this.options?.inputArtifactOwner, {
          requestId,
          provider: this.name,
          model: model.id,
          input: context,
          ...(options.inputArtifactPolicy !== undefined ? { policy: options.inputArtifactPolicy } : {}),
        });
        inputSource = artifactRef.status === 'available' ? 'artifact' : 'unlinked';
        emitInputMeasurement(options.onInputMeasurement, {
          kind: 'prepared',
          requestId,
          provider: this.name,
          model: model.id,
          descriptor: meter.descriptor,
          measurement,
          ...(inputHash !== undefined ? { inputHash } : {}),
          inputSource,
          artifactRef,
        });
      } catch (error) {
        // silent: meter setup is not an SDK terminal; the request keeps going with
        // unavailable measurement while the failure is retained as explicit evidence.
        evidence.record('lifecycle', 'prepare_failed', { stage: 'measurement', error });
        measurement = {
          kind: 'unavailable',
          reason: error instanceof Error ? error.message : 'input_meter_failed',
        };
      }

      const resolvedModel = model;
      const resolvedModels = models;
      const resolvedContext = context;

      // Transport capability is explicit: Google rejects custom fetch and Bedrock has
      // no fetch option; unverified APIs are not silently treated as observed.
      const fetchCapability = piAiFetchCapability(resolvedModel.api);
      if (fetchCapability.kind !== 'supported') {
        evidence.record('transport', 'unavailable', {
          api: String(resolvedModel.api),
          reason: fetchCapability.reason,
          fetch_injected: false,
        });
        evidence.noteTransport('unavailable', { reason: fetchCapability.reason });
      }
      const [abortHandle, cleanupFn] = withCombinedAbortSignal(options.signal, timeout);
      const observeSdkEvent = (event: PiAi.AssistantMessageEvent, phase: 'delivery' | 'cleanup'): void => {
        evidence.recordResponse('sdk', event.type, event);
        evidence.record('lifecycle', 'sdk_event_observed', { phase, eventType: event.type });
        if (event.type === 'done') {
          evidence.noteSdkTerminal();
          sdkEndKind = 'done';
        } else if (event.type === 'error') {
          sdkEndKind = 'error';
        }
      };

      try {
        const requestApiKey = await this.requestApiKey();
        evidence.setSecret(requestApiKey);
        const sdkStream = resolvedModels.streamSimple(resolvedModel, resolvedContext, {
          signal: abortHandle.signal,
          apiKey: requestApiKey,
          ...(fetchCapability.kind === 'supported' ? { fetch: createCapturingFetch(capture, evidence) } : {}),
          ...(this.config.extraHeaders && { headers: this.config.extraHeaders }),
          ...buildEffectiveCallOptions(this.config, options, maxTokensOverride),
        });
        sdkIterator = sdkStream[Symbol.asyncIterator]();
        sdkStarted = true;
        evidence.noteSdkStarted();

        let firstEventPending = mode === 'stream';
        for (;;) {
          const next = await sdkIterator.next();
          if (next.done) {
            sdkExhausted = true;
            if (sdkEndKind === 'not_started') sdkEndKind = 'exhausted_without_terminal';
            break;
          }
          const event = next.value;
          // Record the raw SDK event before any interpretation, await or error classification.
          observeSdkEvent(event, 'delivery');
          // Phase 1941 (D1)：stream 首个内容/终止事件到达 → 内部总时长 timer 职责
          // 终止；此后不得再作为流式总时长触发 abort。'start' 仅表示响应头到达，
          // 不算 provider 产出。
          if (firstEventPending && event.type !== 'start') {
            firstEventPending = false;
            abortHandle.clearInternalTimeout();
          }
          if (event.type === 'error') {
            evidence.record('lifecycle', 'sdk_error', { error: event.error, capture });
            throw await this.constructStreamError(event, capture, options.signal, timeout, inputBudget);
          }
          if (event.type === 'done' && !terminalObserved) {
            terminalObserved = true;
            const usage = rawMeasurementUsage(event.message.usage);
            const { effectiveInputTokens, invalidFields } = normalizeProviderUsageForMeasurement(usage);
            emitInputMeasurement(options.onInputMeasurement, {
              kind: 'completed',
              requestId,
              provider: this.name,
              model: resolvedModel.id,
              ...(descriptorRevision !== undefined ? { descriptorRevision } : {}),
              ...(inputHash !== undefined ? { inputHash } : {}),
              inputSource,
              artifactRef,
              ...(measurement !== undefined ? { measurement } : {}),
              ...(usage !== undefined ? { usage } : {}),
              ...(effectiveInputTokens !== undefined ? {
                effectiveInputTokens,
                normalizedUsageInputTokens: effectiveInputTokens,
              } : {}),
              ...(measuredInputTokens !== undefined ? { measuredInputTokens } : {}),
              ...(effectiveInputTokens !== undefined && measuredInputTokens !== undefined
                ? { deltaTokens: effectiveInputTokens - measuredInputTokens } : {}),
              reconciliation: usage === undefined || invalidFields.length > 0
                ? 'no_usage'
                : measuredInputTokens === undefined
                  ? 'unavailable'
                  : effectiveInputTokens === measuredInputTokens ? 'matched' : 'mismatch',
              ...(invalidFields.length > 0 ? { reason: `invalid_usage:${invalidFields.join(',')}` } : {}),
            });
          }
          yield event;
        }
      } catch (err) {
        if (!failureObserved && !terminalObserved) {
          failureObserved = true;
          emitInputMeasurement(options.onInputMeasurement, {
            kind: 'failed',
            requestId,
            provider: this.name,
            model: resolvedModel.id,
            reason: formatErr(err),
            ...(descriptorRevision !== undefined ? { descriptorRevision } : {}),
            ...(inputHash !== undefined ? { inputHash } : {}),
            inputSource,
            artifactRef,
            ...(measurement !== undefined ? { measurement } : {}),
            ...(measuredInputTokens !== undefined ? { measuredInputTokens } : {}),
          });
        }
        evidence.record('lifecycle', 'thrown_error', { error: err, capture, sdkStarted });
        throw await this.constructThrownError(err, capture, options.signal, timeout, inputBudget);
      } finally {
        if (!terminalObserved && !failureObserved) {
          emitInputMeasurement(options.onInputMeasurement, {
            kind: 'failed',
            requestId,
            provider: this.name,
            model: resolvedModel.id,
            reason: 'stream_ended_without_done',
            ...(descriptorRevision !== undefined ? { descriptorRevision } : {}),
            ...(inputHash !== undefined ? { inputHash } : {}),
            inputSource,
            artifactRef,
            ...(measurement !== undefined ? { measurement } : {}),
            ...(measuredInputTokens !== undefined ? { measuredInputTokens } : {}),
          });
        }
        if (sdkIterator && !sdkExhausted) {
          evidence.record('lifecycle', 'sdk_stop_requested', { reason: 'consumer_or_adapter_closed' });
          try {
            abortHandle.abort();
            for (;;) {
              const next = await sdkIterator.next();
              if (next.done) {
                sdkExhausted = true;
                if (sdkEndKind === 'not_started') sdkEndKind = 'exhausted_without_terminal';
                break;
              }
              observeSdkEvent(next.value, 'cleanup');
            }
          } catch (error) {
            // silent: cleanup failure is audited and never replaces the business result.
            cleanupStatus = 'failed';
            sdkEndKind = 'cleanup_failed';
            evidence.record('lifecycle', 'sdk_cleanup_failed', { stage: 'drain', error });
          }
        }
        try {
          await sdkIterator?.return?.();
        } catch (error) {
          // silent: iterator release failure is audited and never replaces the business result.
          cleanupStatus = 'failed';
          sdkEndKind = 'cleanup_failed';
          evidence.record('lifecycle', 'sdk_cleanup_failed', { stage: 'return', error });
        } finally {
          cleanupFn();
        }
      }
    } finally {
      const facts = evidence.facts();
      evidence.record('lifecycle', 'sdk_closed', {
        sdkStarted,
        sdkTerminal: facts.sdkTerminal,
        sdkFailure: failureObserved,
        sdkEndKind,
        cleanupStatus,
        events: facts.events,
        transport: facts.transport,
        wireModel: model?.id ?? 'unresolved',
        wireApi: model?.api ?? 'unresolved',
      });
      onClosed?.({ cleanupStatus, sdkEndKind });
    }
  }

  /** capture → typed error（stream/thrown 共同尾段；contextWindow 单源）。 */
  private async classifyCapturedFailure(
    capture: HttpErrorCapture,
    eventError: PiAi.AssistantMessage | undefined,
    inputBudget?: InputBudgetEvidence,
  ): Promise<Error | undefined> {
    return classifyCapturedHttpError(
      this.name,
      this.model,
      capture,
      eventError,
      (await this.endpoint()).model.contextWindow,
      inputBudget,
    );
  }

  /** 退化族文本分类（Google / 无 status）：共享 pi-ai predicate，替换本地 context 正则。 */
  private async classifyTextualFailure(message: string, inputBudget?: InputBudgetEvidence): Promise<Error> {
    const runtime = await loadPiAiRuntime();
    return classifyTextualError(
      this.name,
      this.model,
      message,
      (provider, text) => isPiAiContextOverflowText(runtime.isContextOverflow, provider, text),
      inputBudget,
    );
  }

  /** error 事件 → typed error。 */
  private async constructStreamError(
    event: Extract<PiAi.AssistantMessageEvent, { type: 'error' }>,
    capture: HttpErrorCapture,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    inputBudget?: InputBudgetEvidence,
  ): Promise<Error> {
    if (event.reason === 'aborted') {
      if (signal?.aborted) return makeExternalAbortError(signal.reason);
      return this.timeoutOrAbortError(timeoutMs);
    }
    const message = event.error.errorMessage ?? 'unknown provider error';
    const captured = await this.classifyCapturedFailure(capture, event.error, inputBudget);
    if (captured) return captured;
    return this.classifyTextualFailure(message, inputBudget);
  }

  /** 事件循环抛出的异常 → typed error（abort/网络/已分类透传）。 */
  private async constructThrownError(
    err: unknown,
    capture: HttpErrorCapture,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    inputBudget?: InputBudgetEvidence,
  ): Promise<Error> {
    if (err instanceof LLMError) return err;
    // ExternalAbortError 非 LLMError 子类：constructStreamError 已分类的外部中止
    // 经事件循环 rethrow 时不得被包成 LLMNetworkError
    if (err instanceof ExternalAbortError) return err;
    const abortClassified = classifyFetchAbortError(err, signal, timeoutMs, this.name);
    if (abortClassified) return abortClassified;
    const captured = await this.classifyCapturedFailure(capture, undefined, inputBudget);
    if (captured) return captured;
    return new LLMNetworkError(
      this.name,
      err instanceof Error ? err : new Error(String(err)),
    );
  }

  private timeoutOrAbortError(timeoutMs: number): Error {
    // aborted 事件但外部 signal 未 abort → 本适配器超时控制器触发
    return new LLMTimeoutError(this.name, timeoutMs);
  }
}

/** Copy PiAi usage facts without replacing them with derived or local measurements. */
function rawMeasurementUsage(usage: PiAi.Usage | undefined): InputMeasurementUsage | undefined {
  if (!usage) return undefined;
  return {
    unCachedInputTokens: usage.input,
    outputTokens: usage.output,
    ...(usage.cacheWrite !== undefined ? { cacheWriteInputTokens: usage.cacheWrite } : {}),
    ...(usage.cacheRead !== undefined ? { cacheReadInputTokens: usage.cacheRead } : {}),
    ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
    ...(usage.reasoning !== undefined ? { reasoningTokens: usage.reasoning } : {}),
  };
}

/** The single owner of measurement usage validation and effective-input normalization. */
export function normalizeProviderUsageForMeasurement(usage: InputMeasurementUsage | undefined): {
  effectiveInputTokens?: number;
  invalidFields: string[];
} {
  if (!usage) return { invalidFields: [] };
  const fields = [
    'unCachedInputTokens',
    'outputTokens',
    'cacheWriteInputTokens',
    'cacheReadInputTokens',
    'totalTokens',
    'reasoningTokens',
  ] as const;
  const invalidFields: string[] = fields.filter(field => {
    const value = usage[field];
    return value !== undefined && (!Number.isSafeInteger(value) || value < 0);
  });
  if (invalidFields.length > 0) return { invalidFields };
  const effectiveInputTokens = usage.unCachedInputTokens
    + (usage.cacheReadInputTokens ?? 0)
    + (usage.cacheWriteInputTokens ?? 0);
  if (!Number.isSafeInteger(effectiveInputTokens)) {
    return { invalidFields: ['effectiveInputTokens'] };
  }
  return { effectiveInputTokens, invalidFields: [] };
}

/** pi-ai AssistantMessage → chestnut LLMResponse（call 路径）。 */
function assistantMessageToLLMResponse(message: PiAi.AssistantMessage): LLMResponse {
  const content: LLMResponse['content'] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      content.push({ type: 'text', text: block.text });
    } else if (block.type === 'thinking') {
      content.push({
        type: 'thinking',
        thinking: block.thinking,
        ...(block.thinkingSignature !== undefined && { signature: block.thinkingSignature }),
      });
    } else if (block.type === 'toolCall') {
      content.push({
        type: 'tool_use',
        id: makeToolUseId(block.id),
        name: block.name,
        input: block.arguments as Record<string, unknown>,
      });
    }
  }
  const usage = mapUsage(message.usage);
  return {
    content,
    stop_reason: mapStopReason(message.stopReason),
    ...(usage ? { usage } : {}),
    ...(message.responseModel && { model: message.responseModel }),
  };
}
