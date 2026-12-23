import { describe, expect, it, vi } from 'vitest';
import {
  LLMInvocationExecutor,
  type InvocationExecutorDeps,
} from '../../../src/foundation/llm-orchestrator/invocation-executor.js';
import { LLMProviderAdmission } from '../../../src/foundation/llm-orchestrator/provider-admission.js';
import { LLMAllProvidersFailedError, classifyLLMError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { LLMContextExceededError, LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import type { RecoveryFailureInput } from '../../../src/foundation/llm-orchestrator/recovery-ledger.js';
import type { LLMProviderRecoveryState } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import type {
  LLMEvent,
  LLMEventSink,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall, llmProviderModelMeasurement } from '../../../src/foundation/llm-provider/index.js';
import { computeDynamicCallTimeoutMs } from '../../../src/foundation/llm-orchestrator/utils.js';
import {
  createConfigurationView,
  createEffectivePolicy,
} from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import { DEFAULT_LLM_IDLE_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/index.js';
import { DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
type LLMProvider = llmProviderCall.LLMProvider;
type LLMResponse = llmProviderCall.LLMResponse;
type InputMeasurementObservation = llmProviderModelMeasurement.InputMeasurementObservation;

/** Distinct positive fixture values keep primary/fallback config identity observable. */
const PRIMARY_TIMEOUT_FIXTURE_MS = 1_000;
const FALLBACK_TIMEOUT_FIXTURE_MS = 2_000;

const RESPONSE: LLMResponse = {
  content: [{ type: 'text', text: 'fallback-ok' }],
  stop_reason: 'end_turn',
};

function provider(name: string, call: LLMProvider['call']): LLMProvider {
  return { name, model: `${name}-model`, call };
}

function fixture(primary: LLMProvider, fallbacks: LLMProvider[] = [], ids?: string[], maxAttempts = 1) {
  const events: LLMEvent[] = [];
  const sink: LLMEventSink = { emit: event => { events.push(event); } };
  const noteProviderSuccess = vi.fn();
  const noteFailure = vi.fn<(failures: readonly RecoveryFailureInput[]) => void>();
  const noteSuccess = vi.fn();
  const providerIds = ids ?? [primary.name, ...fallbacks.map(adapter => adapter.name)];
  const adapters = [primary, ...fallbacks];
  const view = createConfigurationView('view-test', 0, adapters.map((adapter, ordinal) => ({
    providerId: providerIds[ordinal]!,
    operationalIdentity: `op-${providerIds[ordinal]}`,
    ordinal,
    role: ordinal === 0 ? 'primary' as const : 'fallback' as const,
    name: adapter.name,
    model: adapter.model,
    adapter,
    input: {} as never,
    callDefaults: {},
    probeLimits: {},
    baseTimeoutMs: ordinal === 0 ? PRIMARY_TIMEOUT_FIXTURE_MS : FALLBACK_TIMEOUT_FIXTURE_MS,
  })), { maxAttempts, retryDelayMs: 0 });
  const bound = Object.freeze({
    invocationId: 'invocation-1',
    attemptId: 'attempt-1',
    view,
    effective: createEffectivePolicy(view, { messages: [] }, false),
    admission: Object.freeze({ probeOnly: false, allowBreakerProbe: false }),
  });
  let providerStates: LLMProviderRecoveryState[] = view.candidates.map(candidate => ({
    providerId: candidate.providerId,
    operationalIdentity: candidate.operationalIdentity,
    status: 'available' as const,
  }));
  const deps: InvocationExecutorDeps = {
    runtime: { currentView: () => view },
    admission: new LLMProviderAdmission(),
    ledger: {
      noteAttemptStarted: vi.fn(),
      attemptContext: () => ({ probeOnly: false, allowBreakerProbe: false, attemptId: 'attempt-1' }),
      noteSuccess,
      snapshot: () => ({ instanceId: 'instance-test', revision: 0, recovery: {} as never, providers: providerStates }),
      healthFor: () => providerStates,
      noteProviderSuccess,
      noteFailure,
      recordInvocationFact: vi.fn(),
    },
    events: sink,
  };
  return {
    executor: new LLMInvocationExecutor(deps),
    events,
    noteProviderSuccess,
    noteFailure,
    noteSuccess,
    bound,
    replaceHealth: (states: LLMProviderRecoveryState[]) => { providerStates = states; },
  };
}

const admitted = { kind: 'admitted', invocationId: 'invocation-1', attemptId: 'attempt-1', factsAccepted: true } as const;

describe('InvocationExecutor failover and attempt audit', () => {
  it('2265-J-4 recovery probes still require health evidence', async () => {
    let calls = 0;
    const f = fixture(provider('primary', async () => { calls++; return RESPONSE; }));
    f.replaceHealth([]);
    const bound = Object.freeze({
      ...f.bound,
      admission: Object.freeze({ probeOnly: false, allowBreakerProbe: true }),
    });

    await expect(f.executor.call({ options: { messages: [] }, bound }))
      .rejects.toThrow('missing health evidence for primary');
    expect(calls).toBe(0);
  });

  it('fails over after the primary attempt and selects the fallback with ordered audit events', async () => {
    const calls: string[] = [];
    const primary = provider('primary', async () => {
      calls.push('primary');
      throw new Error('primary offline');
    });
    const fallback = provider('fallback', async () => {
      calls.push('fallback');
      return RESPONSE;
    });
    const f = fixture(primary, [fallback]);

    await expect(f.executor.call({ options: { messages: [] }, bound: f.bound })).resolves.toBe(RESPONSE);

    expect(calls).toEqual(['primary', 'fallback']);
    expect(f.noteProviderSuccess).toHaveBeenCalledWith(
      { kind: 'invocation', bound: f.bound },
      'fallback',
      expect.any(Number),
      true,
      expect.objectContaining({ attemptIndex: 1 }),
    );
    expect(f.noteSuccess).toHaveBeenCalledWith(f.bound, 'fallback');
    const relevant = f.events.filter(event =>
      event.type === 'provider_attempt_failed'
      || event.type === 'fallback_switched'
      || event.type === 'call_attempt_result'
      || event.type === 'call_selection');
    expect(relevant.map(event => event.type)).toEqual([
      'provider_attempt_failed',
      'call_attempt_result',
      'fallback_switched',
      'call_attempt_result',
      'call_selection',
    ]);
    expect(relevant[1]).toMatchObject({ outcome: 'failure', provider: 'primary', attemptIndex: 0 });
    expect(relevant[3]).toMatchObject({ outcome: 'success', provider: 'fallback', attemptIndex: 1 });
    expect(f.noteFailure).toHaveBeenCalledTimes(1);
  });
});

describe('InvocationExecutor timeout estimate ownership', () => {
  it('keeps retry and fallback estimates candidate-local without rewriting L1 request facts', async () => {
    const observations: InputMeasurementObservation[] = [];
    const primaryTimeouts: number[] = [];
    const fallbackTimeouts: number[] = [];
    const requestMeter = (providerName: string, tokens: number) => ({
      descriptor: {
        revision: `${providerName}-timeout-revision`, provider: providerName, model: `${providerName}-model`,
        api: 'test', contextWindow: 1_000_000, profile: 'test',
      },
      capability: { kind: 'complete_only' as const },
      measure: vi.fn(() => ({ kind: 'estimated' as const, tokens, method: 'deepseek-v41-text' as const, reason: 'test' })),
    });
    const primaryPrepare = vi.fn(async () => requestMeter('primary', 10));
    const fallbackPrepare = vi.fn(async () => requestMeter('fallback', 50_000));
    const artifactRef = (requestId: string) => ({
      artifactId: `input-artifact-${requestId}`, schemaVersion: 1 as const,
      status: 'unavailable' as const, hashAlgorithm: 'sha256' as const, reason: 'test',
    });
    const primary = provider('primary', async options => {
      const requestId = `primary-request-${primaryTimeouts.length + 1}`;
      primaryTimeouts.push(options.timeoutMs!);
      options.onInputMeasurement?.({
        kind: 'failed', requestId, provider: 'primary', model: 'primary-model', reason: 'offline',
        descriptorRevision: `revision-${requestId}`, inputSource: 'unlinked', artifactRef: artifactRef(requestId),
        measurement: { kind: 'estimated', tokens: 17, method: 'deepseek-v41-text', reason: 'request-local' },
      });
      throw new LLMNetworkError('primary', new Error('offline'));
    });
    primary.prepareInputMeter = primaryPrepare;
    const supplierResponse: LLMResponse = {
      ...RESPONSE,
      usage: { inputTokens: 29, outputTokens: 7, totalTokens: 36 },
    };
    const fallback = provider('fallback', async options => {
      const requestId = 'fallback-request-1';
      fallbackTimeouts.push(options.timeoutMs!);
      options.onInputMeasurement?.({
        kind: 'completed', requestId, provider: 'fallback', model: 'fallback-model',
        descriptorRevision: `revision-${requestId}`, inputSource: 'unlinked', artifactRef: artifactRef(requestId),
        measurement: { kind: 'estimated', tokens: 23, method: 'deepseek-v41-text', reason: 'request-local' },
        usage: { unCachedInputTokens: 29, outputTokens: 7, totalTokens: 36 },
        effectiveInputTokens: 29, normalizedUsageInputTokens: 29,
        measuredInputTokens: 23, deltaTokens: 6, reconciliation: 'mismatch',
      });
      return supplierResponse;
    });
    fallback.prepareInputMeter = fallbackPrepare;
    const f = fixture(primary, [fallback], undefined, 2);

    const result = await f.executor.call({
      options: { messages: [], onInputMeasurement: fact => observations.push(fact) },
      bound: f.bound,
    });

    expect(result).toBe(supplierResponse);
    expect(result.usage).toEqual({ inputTokens: 29, outputTokens: 7, totalTokens: 36 });
    expect(primaryTimeouts).toEqual([
      computeDynamicCallTimeoutMs(PRIMARY_TIMEOUT_FIXTURE_MS, 10),
      computeDynamicCallTimeoutMs(PRIMARY_TIMEOUT_FIXTURE_MS, 10),
    ]);
    expect(fallbackTimeouts).toEqual([computeDynamicCallTimeoutMs(FALLBACK_TIMEOUT_FIXTURE_MS, 50_000)]);
    expect(primaryPrepare).toHaveBeenCalledTimes(1);
    expect(fallbackPrepare).toHaveBeenCalledTimes(1);
    expect(observations.map(fact => fact.requestId)).toEqual([
      'primary-request-1', 'primary-request-2', 'fallback-request-1',
    ]);
    expect(observations.every(fact =>
      fact.invocationId === admitted.invocationId
      && fact.attemptId === `${admitted.attemptId}:request:${fact.requestId}`)).toBe(true);
    expect(observations.map(fact => fact.artifactRef?.artifactId)).toEqual([
      'input-artifact-primary-request-1', 'input-artifact-primary-request-2', 'input-artifact-fallback-request-1',
    ]);
    expect(observations.map(fact => fact.measurement)).toEqual([
      { kind: 'estimated', tokens: 17, method: 'deepseek-v41-text', reason: 'request-local' },
      { kind: 'estimated', tokens: 17, method: 'deepseek-v41-text', reason: 'request-local' },
      { kind: 'estimated', tokens: 23, method: 'deepseek-v41-text', reason: 'request-local' },
    ]);
    const attemptResults = f.events.filter(event => event.type === 'call_attempt_result');
    expect(attemptResults[0]).toMatchObject({
      provider: 'primary', outcome: 'failure', requestIds: ['primary-request-1', 'primary-request-2'],
    });
    expect(attemptResults[1]).toMatchObject({
      provider: 'fallback', outcome: 'success', requestIds: ['fallback-request-1'],
    });
    expect(f.events.filter(event => event.type === 'input_measurement')).toHaveLength(3);
  });
});

describe('InvocationExecutor context candidate failover', () => {
  it('call context ends the primary without retry and selects the fallback', async () => {
    const calls: string[] = [];
    const primary = provider('primary', async () => {
      calls.push('primary');
      throw new LLMContextExceededError('primary', 413, 'too large');
    });
    const fallback = provider('fallback', async () => {
      calls.push('fallback');
      return RESPONSE;
    });
    const f = fixture(primary, [fallback], undefined, 3);

    await expect(f.executor.call({ options: { messages: [] }, bound: f.bound })).resolves.toBe(RESPONSE);

    expect(calls).toEqual(['primary', 'fallback']);
    expect(f.events.filter(event => event.type === 'all_providers_context_exceeded')).toHaveLength(0);
    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'call_attempt_result', provider: 'primary', outcome: 'failure', errorClass: 'context_exceeded',
    }));
  });

  it('continues past a small-window fallback context failure to the next fallback', async () => {
    const calls: string[] = [];
    const primary = provider('primary', async () => {
      calls.push('primary');
      throw new LLMNetworkError('primary', new Error('offline'));
    });
    const fallback1 = provider('fallback-1', async () => {
      calls.push('fallback-1');
      throw new LLMContextExceededError('fallback-1', 413, 'small window exceeded');
    });
    const fallback2 = provider('fallback-2', async () => {
      calls.push('fallback-2');
      return RESPONSE;
    });
    const f = fixture(primary, [fallback1, fallback2]);

    await expect(f.executor.call({ options: { messages: [] }, bound: f.bound })).resolves.toBe(RESPONSE);

    expect(calls).toEqual(['primary', 'fallback-1', 'fallback-2']);
    const attempts = f.events.filter(event => event.type === 'call_attempt_result');
    expect(attempts.map(event => [event.provider, event.attemptIndex, event.outcome])).toEqual([
      ['primary', 0, 'failure'],
      ['fallback-1', 1, 'failure'],
      ['fallback-2', 2, 'success'],
    ]);
    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'call_selection', outcome: 'selected', provider: 'fallback-2', attemptIndex: 2,
    }));
  });

  it('all-context call throws an aggregate with ordered typed evidence and no same-provider retries', async () => {
    const calls: string[] = [];
    const context = (name: string) => async () => {
      calls.push(name);
      throw new LLMContextExceededError(name, 413, `${name} too large`);
    };
    const f = fixture(provider('primary', context('primary')), [provider('fallback', context('fallback'))], undefined, 3);

    const caught = await f.executor.call({ options: { messages: [] }, bound: f.bound })
      .then(() => undefined, error => error as LLMAllProvidersFailedError);

    expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
    if (!(caught instanceof LLMAllProvidersFailedError)) throw caught;
    expect(calls).toEqual(['primary', 'fallback']);
    expect(caught.failures.map(failure => failure.provider)).toEqual(['primary', 'fallback']);
    expect(caught.evidence.map(failure => failure.family)).toEqual(['context_exceeded', 'context_exceeded']);
    expect(classifyLLMError(caught)).toBe('context_exceeded');
    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'all_providers_context_exceeded', totalAttempted: 2, skippedCount: 0,
    }));
  });

  it('mixed call failures retain context and transient evidence with existing classification priority', async () => {
    const primaryError = new LLMContextExceededError('primary', 413, 'too large');
    const fallbackError = new LLMNetworkError('fallback', new Error('offline'));
    const primary = provider('primary', async () => { throw primaryError; });
    const fallback = provider('fallback', async () => { throw fallbackError; });
    const f = fixture(primary, [fallback]);

    const caught = await f.executor.call({ options: { messages: [] }, bound: f.bound })
      .then(() => undefined, error => error as LLMAllProvidersFailedError);

    expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
    if (!(caught instanceof LLMAllProvidersFailedError)) throw caught;
    expect(caught.failures.map(failure => failure.error)).toEqual([primaryError, fallbackError]);
    expect(caught.evidence.map(failure => failure.family)).toEqual(['context_exceeded', 'transient']);
    expect(classifyLLMError(caught)).toBe('transient');
    expect(f.events.filter(event => event.type === 'all_providers_context_exceeded')).toHaveLength(0);
  });

  it('stream handshake context fails over without retry or a spurious partial reset', async () => {
    let primaryCalls = 0;
    const primary = provider('primary', async () => RESPONSE);
    primary.stream = async function* () {
      primaryCalls++;
      throw new LLMContextExceededError('primary', 413, 'too large');
    };
    const fallback = provider('fallback', async () => RESPONSE);
    fallback.stream = async function* () {
      yield { type: 'text_delta', delta: 'fallback-ok' };
      yield { type: 'done' };
    };
    const f = fixture(primary, [fallback], undefined, 3);
    const chunks = [];

    for await (const chunk of f.executor.stream({ options: { messages: [] }, bound: f.bound })) {
      chunks.push(chunk);
    }

    expect(primaryCalls).toBe(1);
    expect(chunks).toEqual([
      {
        type: 'provider_failed',
        provider: 'primary',
        model: 'primary-model',
        error: 'LLM context exceeded for primary (HTTP 413): too large',
      },
      { type: 'text_delta', delta: 'fallback-ok' },
      { type: 'done' },
    ]);
  });

  it('stream context-done resets partial output and continues the fallback', async () => {
    let primaryCalls = 0;
    const primary = provider('primary', async () => RESPONSE);
    primary.stream = async function* () {
      primaryCalls++;
      yield { type: 'text_delta', delta: 'partial' };
      yield { type: 'done', stopReason: 'model_context_window_exceeded' };
    };
    const fallback = provider('fallback', async () => RESPONSE);
    fallback.stream = async function* () {
      yield { type: 'text_delta', delta: 'fallback-ok' };
      yield { type: 'done' };
    };
    const f = fixture(primary, [fallback], undefined, 3);
    const chunks = [];

    for await (const chunk of f.executor.stream({ options: { messages: [] }, bound: f.bound })) {
      chunks.push(chunk);
    }

    expect(primaryCalls).toBe(1);
    expect(chunks).toEqual([
      { type: 'text_delta', delta: 'partial' },
      { type: 'reset', provider: 'primary' },
      { type: 'text_delta', delta: 'fallback-ok' },
      { type: 'done' },
    ]);
  });
});

describe('InvocationExecutor stream provider positions', () => {
  it('tries distinct adapters even when their provider identities are duplicated', async () => {
    const primary = provider('primary', async () => RESPONSE);
    primary.stream = async function* () {};
    const fallback = provider('fallback', async () => RESPONSE);
    fallback.stream = async function* () {
      yield { type: 'text_delta', delta: 'fallback-ok' };
      yield { type: 'done' };
    };
    const f = fixture(primary, [fallback], ['duplicate-id', 'duplicate-id']);
    const chunks = [];
    for await (const chunk of f.executor.stream({ options: { messages: [] }, bound: f.bound })) {
      chunks.push(chunk);
    }

    expect(chunks.at(-1)).toMatchObject({ type: 'done' });
    expect(f.noteProviderSuccess).toHaveBeenCalledWith(
      { kind: 'invocation', bound: f.bound },
      'duplicate-id',
      expect.any(Number),
      true,
      expect.objectContaining({ attemptIndex: 1 }),
    );
    expect(f.noteSuccess).toHaveBeenCalledWith(f.bound, 'duplicate-id');
  });
});

describe('InvocationExecutor stream cleanup', () => {
  it('closes the provider iterator and clears the current provider on consumer early return', async () => {
    let providerFinally = 0;
    const primary = provider('primary', async () => RESPONSE);
    primary.stream = async function* () {
      try {
        yield { type: 'text_delta', delta: 'partial' };
        yield { type: 'done' };
      } finally {
        providerFinally += 1;
      }
    };
    const f = fixture(primary);
    const stream = f.executor.stream({
      options: { messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS },
      bound: f.bound,
    });

    expect((await stream.next()).value).toMatchObject({ type: 'text_delta', delta: 'partial' });
    expect(f.executor.getProviderInfo()).toMatchObject({ name: 'primary' });
    expect((await stream.return()).done).toBe(true);

    expect(providerFinally).toBe(1);
    expect(f.executor.getProviderInfo()).toMatchObject({ name: 'primary' });
    expect(f.noteProviderSuccess).not.toHaveBeenCalled();
    expect(f.noteSuccess).not.toHaveBeenCalled();
  });
});

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

/** Resolve when the provided signal aborts; undefined never resolves in these tests. */
function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    signal?.addEventListener('abort', () => resolve(), { once: true });
  });
}

function forcedHedgeHealth(now: number): LLMProviderRecoveryState[] {
  return [
    {
      providerId: 'primary',
      operationalIdentity: 'op-primary',
      status: 'waiting',
      retryAt: now + 60_000,
      consecutiveFailures: 1,
      lastError: { class: 'transient', at: now, message: 'force hedge' },
    },
    { providerId: 'fallback', operationalIdentity: 'op-fallback', status: 'available' },
  ];
}

describe('InvocationExecutor merged abort reason (Phase 2275 Step B)', () => {
  it('delivers the parent reason to the sequential stream adapter through the idle-merge branch', async () => {
    const entered = deferredSignal();
    const parentReason = new Error('parent stream cancelled');
    let receivedSignal: AbortSignal | undefined;
    const primary = provider('primary', async () => RESPONSE);
    primary.stream = async function* (options) {
      receivedSignal = options.signal;
      entered.resolve();
      await waitForAbort(options.signal);
      throw new Error('provider observed abort');
    };
    const f = fixture(primary);
    const bound = Object.freeze({
      ...f.bound,
      effective: createEffectivePolicy(
        f.bound.view,
        { messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS },
        false,
      ),
    });
    const parent = new AbortController();
    const iterator = f.executor.stream({
      options: { messages: [], signal: parent.signal, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS },
      bound,
    });

    const next = iterator.next();
    await entered.promise;
    parent.abort(parentReason);
    await next.catch(() => undefined);

    expect(receivedSignal?.aborted).toBe(true);
    expect(receivedSignal?.reason).toBe(parentReason);
    await iterator.return?.();
  });

  it('delivers the parent reason to minimalProbe', async () => {
    const entered = deferredSignal();
    const parentReason = { kind: 'probe-parent-cancel' };
    let receivedSignal: AbortSignal | undefined;
    const primary = provider('primary', async options => {
      receivedSignal = options.signal;
      entered.resolve();
      await waitForAbort(options.signal);
      throw new Error('probe observed abort');
    });
    const f = fixture(primary);
    const parent = new AbortController();
    const probe = f.executor.minimalProbe(f.bound.view.candidates[0]!, DEFAULT_LLM_TIMEOUT_MS, parent.signal);

    await entered.promise;
    parent.abort(parentReason);
    await probe;

    expect(receivedSignal?.aborted).toBe(true);
    expect(receivedSignal?.reason).toBe(parentReason);
  });

  it('delivers the parent reason to both hedge tracks and releases every parent listener', async () => {
    const primaryEntered = deferredSignal();
    const fallbackEntered = deferredSignal();
    const parentReason = new Error('hedge parent cancelled');
    let primarySignal: AbortSignal | undefined;
    let fallbackSignal: AbortSignal | undefined;
    const primary = provider('primary', async () => RESPONSE);
    primary.stream = async function* (options) {
      primarySignal = options.signal;
      primaryEntered.resolve();
      await waitForAbort(options.signal);
      throw new Error('hedge primary observed abort');
    };
    const fallback = provider('fallback', async options => {
      fallbackSignal = options.signal;
      fallbackEntered.resolve();
      await waitForAbort(options.signal);
      throw new LLMNetworkError('fallback', new Error('hedge fallback observed abort'));
    });
    const f = fixture(primary, [fallback]);
    f.replaceHealth(forcedHedgeHealth(Date.now()));
    const parent = new AbortController();
    const addListener = vi.spyOn(parent.signal, 'addEventListener');
    const removeListener = vi.spyOn(parent.signal, 'removeEventListener');
    const iterator = f.executor.stream({
      options: { messages: [], signal: parent.signal },
      bound: f.bound,
    });

    const next = iterator.next();
    await Promise.all([primaryEntered.promise, fallbackEntered.promise]);
    parent.abort(parentReason);
    await next.catch(() => undefined);

    expect(primarySignal?.reason).toBe(parentReason);
    expect(fallbackSignal?.reason).toBe(parentReason);

    const addedHandlers = addListener.mock.calls
      .filter(call => call[0] === 'abort')
      .map(call => call[1]);
    const removedHandlers = removeListener.mock.calls
      .filter(call => call[0] === 'abort')
      .map(call => call[1]);
    expect(addedHandlers.length).toBeGreaterThanOrEqual(3);
    expect(addedHandlers.every(handler => removedHandlers.includes(handler))).toBe(true);
    await iterator.return?.();
  });
});
