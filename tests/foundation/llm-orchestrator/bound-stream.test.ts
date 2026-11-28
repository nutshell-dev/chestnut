import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type {
  InvocationProviderObservation,
  LLMCallOptions,
  LLMEvent,
  LLMStreamChunk,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { ConfiguredProviderCandidate } from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall, llmProviderModelMeasurement } from '../../../src/foundation/llm-provider/index.js';
import { LLMAuthError, LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import {
  durableProviderCandidate,
  legacyProviderFactory,
  providerEntryId,
} from './provider-test-fixtures.js';
import type { ProviderConnection } from './provider-test-fixtures.js';
import { internalsOf, providerStatesOf, replaceProviderStates } from './test-internals.js';

type LLMProvider = llmProviderCall.LLMProvider;
type ModelInputMeter = llmProviderModelMeasurement.ModelInputMeter;
type ProviderCallDefaults = llmProviderCall.ProviderCallDefaults;

/** Distinct bound/reload budgets make sequential-stream ownership explicit; retry uses fake timers. */
const OLD_PRIMARY_TIMEOUT_MS = 1_000;
const OLD_FALLBACK_TIMEOUT_MS = 2_000;
const INITIAL_RETRY_DELAY_MS = 25;
const STREAM_HARD_TIMEOUT_MS = 20_000;
const NEW_PRIMARY_TIMEOUT_MS = 9_000;
const NEW_FALLBACK_TIMEOUT_MS = 8_000;
const LATEST_PRIMARY_TIMEOUT_MS = 10_000;
const LATEST_FALLBACK_TIMEOUT_MS = 7_000;
const LATEST_RETRY_DELAY_MS = 2;
const MUTATED_REQUEST_TIMEOUT_MS = 7_500;
const MUTATED_CALL_DEFAULT_TIMEOUT_MS = 7_000;
const BOUND_RETRY_DELAY_MS = 250;

/** Step J streams use deferred gates; this owner timeout is never used as a test deadline. */
const STEP_J_OWNER_PROVIDER_TIMEOUT_MS = 1_000;
const STEP_J_OWNER_WAITING_HEALTH_MS = 60_000;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function input(providerId: string): ProviderConnection {
  return {
    providerId,
    model: `${providerId}-configured-model`,
    apiFormat: 'anthropic',
    baseUrl: `https://${providerId}.example.test`,
    authentication: { kind: 'api_key', value: `${providerId}-key`, identity: `${providerId}-key` },
  };
}

function candidate(providerId: string, callDefaults: ProviderCallDefaults = {}): ConfiguredProviderCandidate {
  return {
    ...durableProviderCandidate(input(providerId), providerEntryId(providerId)),
    callDefaults,
    displayName: providerId,
  };
}

function meter(model: string, tokens = 0): ModelInputMeter {
  return {
    descriptor: {
      revision: `rev-${model}`, provider: model, model, api: 'test', contextWindow: 1_000_000, profile: 'test',
    },
    capability: { kind: 'complete_only' },
    measure: () => ({ kind: 'estimated', tokens, method: 'deepseek-v41-text', reason: 'bound-stream-test' }),
  };
}

async function drain(stream: AsyncIterableIterator<LLMStreamChunk>): Promise<LLMStreamChunk[]> {
  const chunks: LLMStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

async function settle(stream: AsyncIterableIterator<LLMStreamChunk>): Promise<{
  chunks: LLMStreamChunk[];
  error: unknown;
}> {
  const chunks: LLMStreamChunk[] = [];
  try {
    for await (const chunk of stream) chunks.push(chunk);
    return { chunks, error: undefined };
  } catch (error) {
    return { chunks, error };
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Phase 2265 Step F: bound sequential stream execution', () => {
  it('keeps old candidates, defaults, dynamic timeout, final chunk and observation across a meter-gated reload', async () => {
    const meterStarted = deferred();
    const releaseMeter = deferred();
    const streamOptions: Array<{ provider: string; options: LLMCallOptions }> = [];
    const meterOptions: Array<{ provider: string; options: unknown }> = [];
    const observations: InvocationProviderObservation[] = [];
    const emitted: LLMEvent[] = [];
    const finalDone = { type: 'done' as const };
    const oldPrimary: LLMProvider = {
      name: 'stream-old-primary', model: 'stream-old-primary-adapter-model',
      prepareInputMeter: async options => {
        meterOptions.push({ provider: 'stream-old-primary', options });
        meterStarted.resolve();
        await releaseMeter.promise;
        return meter('stream-old-primary');
      },
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        streamOptions.push({ provider: 'stream-old-primary', options });
        throw new LLMAuthError('stream-old-primary', 401, 'old primary rejected');
      },
    };
    const oldFallback: LLMProvider = {
      name: 'stream-old-fallback', model: 'stream-old-fallback-adapter-model',
      prepareInputMeter: async options => {
        meterOptions.push({ provider: 'stream-old-fallback', options });
        return meter('stream-old-fallback');
      },
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        streamOptions.push({ provider: 'stream-old-fallback', options });
        yield { type: 'text_delta', delta: 'old fallback content' };
        yield finalDone;
      },
    };
    const newPrimary: LLMProvider = {
      name: 'stream-new-primary', model: 'stream-new-primary-adapter-model',
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        streamOptions.push({ provider: 'stream-new-primary', options });
        yield { type: 'text_delta', delta: 'must not run' };
        yield { type: 'done' };
      },
    };
    const newFallback: LLMProvider = {
      name: 'stream-new-fallback', model: 'stream-new-fallback-adapter-model',
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        streamOptions.push({ provider: 'stream-new-fallback', options });
        yield { type: 'text_delta', delta: 'must not run' };
        yield { type: 'done' };
      },
    };
    const adapters: Record<string, LLMProvider> = {
      'stream-old-primary': oldPrimary, 'stream-old-fallback': oldFallback,
      'stream-new-primary': newPrimary, 'stream-new-fallback': newFallback,
    };
    const oldPrimaryDefaults = { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1, maxTokens: 111 };
    const oldFallbackDefaults = { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0, maxTokens: 222 };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('stream-old-primary', oldPrimaryDefaults),
      fallbacks: [candidate('stream-old-fallback', oldFallbackDefaults)],
      maxAttempts: 2,
      retryDelayMs: INITIAL_RETRY_DELAY_MS,
      events: { emit: (event: LLMEvent) => { emitted.push(event); } },
      providerFactory: legacyProviderFactory(connection => adapters[connection.providerId]!),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const messages = [{ role: 'user' as const, content: 'bound stream input' }];
      const onProviderObservation = (fact: InvocationProviderObservation) => { observations.push(fact); };
      const options: LLMCallOptions = {
        messages,
        temperature: 0,
        maxTokens: 321,
        model: 'explicit-stream-model',
        hardTimeoutMs: STREAM_HARD_TIMEOUT_MS,
        onProviderObservation,
      };
      const pending = drain(owner.stream(options));
      await meterStarted.promise;

      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('stream-new-primary', { timeoutMs: NEW_PRIMARY_TIMEOUT_MS, temperature: 0.9, maxTokens: 999 }),
        fallbacks: [candidate('stream-new-fallback', { timeoutMs: NEW_FALLBACK_TIMEOUT_MS, temperature: 0.8, maxTokens: 888 })],
        maxAttempts: 1,
        retryDelayMs: 1,
      });
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('stream-new-primary', { timeoutMs: LATEST_PRIMARY_TIMEOUT_MS, temperature: 0.95, maxTokens: 1_000 }),
        fallbacks: [candidate('stream-new-fallback', { timeoutMs: LATEST_FALLBACK_TIMEOUT_MS, temperature: 0.85, maxTokens: 889 })],
        maxAttempts: 3,
        retryDelayMs: LATEST_RETRY_DELAY_MS,
      });
      options.temperature = 0.75;
      options.maxTokens = 777;
      options.model = 'mutated-stream-model';
      options.timeoutMs = MUTATED_REQUEST_TIMEOUT_MS;
      options.callDefaults = { timeoutMs: MUTATED_CALL_DEFAULT_TIMEOUT_MS, temperature: 0.7 };
      releaseMeter.resolve();

      const chunks = await pending;
      expect(streamOptions.map(entry => entry.provider)).toEqual(['stream-old-primary', 'stream-old-fallback']);
      expect(streamOptions.map(entry => ({
        temperature: entry.options.temperature,
        maxTokens: entry.options.maxTokens,
        model: entry.options.model,
        timeoutMs: entry.options.timeoutMs,
        callDefaults: entry.options.callDefaults,
        hardTimeoutMs: entry.options.hardTimeoutMs,
        messages: entry.options.messages,
        onProviderObservation: entry.options.onProviderObservation,
      }))).toEqual([
        {
          temperature: 0, maxTokens: 321, model: 'explicit-stream-model', timeoutMs: OLD_PRIMARY_TIMEOUT_MS,
          callDefaults: oldPrimaryDefaults, hardTimeoutMs: undefined, messages, onProviderObservation,
        },
        {
          temperature: 0, maxTokens: 321, model: 'explicit-stream-model', timeoutMs: OLD_FALLBACK_TIMEOUT_MS,
          callDefaults: oldFallbackDefaults, hardTimeoutMs: undefined, messages, onProviderObservation,
        },
      ]);
      expect(meterOptions).toEqual([
        { provider: 'stream-old-primary', options: { maxTokens: 321, temperature: 0, callDefaults: oldPrimaryDefaults } },
        { provider: 'stream-old-fallback', options: { maxTokens: 321, temperature: 0, callDefaults: oldFallbackDefaults } },
      ]);
      expect(chunks.filter(chunk => chunk.type === 'provider_failed')).toEqual([
        expect.objectContaining({ provider: 'stream-old-primary', model: 'stream-old-primary-adapter-model' }),
      ]);
      expect(chunks.at(-2)).toEqual(expect.objectContaining({ type: 'text_delta', delta: 'old fallback content' }));
      expect(chunks.at(-1)).toBe(finalDone);
      expect(observations).toEqual([expect.objectContaining({
        name: 'stream-old-fallback', model: 'stream-old-fallback-adapter-model', isFallback: true,
      })]);
      const attemptResults = emitted.filter(event => event.type === 'call_attempt_result');
      expect(attemptResults.map(event => ({
        provider: event.provider, providerId: event.providerId, outcome: event.outcome, attemptIndex: event.attemptIndex,
      }))).toEqual([
        {
          provider: 'stream-old-primary', providerId: oldView.candidates[0]!.providerId,
          outcome: 'failure', attemptIndex: 0,
        },
        {
          provider: 'stream-old-fallback', providerId: oldView.candidates[1]!.providerId,
          outcome: 'success', attemptIndex: 1,
        },
      ]);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'call_selection', outcome: 'selected', provider: 'stream-old-fallback',
        providerId: oldView.candidates[1]!.providerId, attemptIndex: 1,
        providerAttemptId: attemptResults[1]!.providerAttemptId,
      }));
      const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
      expect(evidence.invocations.at(-1)).toMatchObject({
        binding: { kind: 'bound', viewId: oldView.viewId }, terminal: { outcome: 'completed' },
      });
      const selected = evidence.facts.find(fact => fact.kind === 'selected');
      expect(selected?.candidate).toEqual({
        providerId: oldView.candidates[1]!.providerId,
        operationalIdentity: oldView.candidates[1]!.operationalIdentity,
      });
    } finally {
      await owner.close();
    }
  });

  it('binds a lazy iterator at its first next, not at iterator creation', async () => {
    const streams: string[] = [];
    const makeAdapter = (provider: string): LLMProvider => ({
      name: provider, model: `${provider}-model`,
      call: async () => { throw new Error('not used'); },
      stream: async function* () {
        streams.push(provider);
        yield { type: 'text_delta', delta: `${provider} content` };
        yield { type: 'done' };
      },
    });
    const oldAdapter = makeAdapter('lazy-old');
    const newAdapter = makeAdapter('lazy-new');
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('lazy-old'),
      maxAttempts: 1,
      retryDelayMs: 0,
      providerFactory: legacyProviderFactory(connection =>
        connection.providerId === 'lazy-old' ? oldAdapter : newAdapter),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const lazy = owner.stream({ messages: [] });
      expect(streams).toEqual([]);
      expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations).toHaveLength(0);

      owner.reloadConfig({ ...oldConfig, primary: candidate('lazy-new') });
      const newView = internalsOf(owner).providerRuntime.currentView();
      expect(newView.viewId).not.toBe(oldView.viewId);
      const chunks = await drain(lazy);

      expect(streams).toEqual(['lazy-new']);
      expect(chunks.map(chunk => chunk.type)).toEqual(['text_delta', 'done']);
      expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations).toHaveLength(1);
      expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations[0]).toMatchObject({
        binding: { kind: 'bound', viewId: newView.viewId }, terminal: { outcome: 'completed' },
      });
    } finally {
      await owner.close();
    }
  });

  it('uses bound maxAttempts and retryDelayMs after reload without remeasuring or switching adapter', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const meterStarted = deferred();
    const releaseMeter = deferred();
    const retryScheduled = deferred<number>();
    const oldOptions: LLMCallOptions[] = [];
    const newStreams: LLMCallOptions[] = [];
    let oldAttempts = 0;
    let meterCalls = 0;
    const oldAdapter: LLMProvider = {
      name: 'stream-retry-old', model: 'stream-retry-old-model',
      prepareInputMeter: async () => {
        meterCalls++;
        meterStarted.resolve();
        await releaseMeter.promise;
        return meter('stream-retry-old');
      },
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        oldOptions.push(options);
        oldAttempts++;
        if (oldAttempts === 1) throw new LLMNetworkError('stream-retry-old', new Error('temporary old stream failure'));
        yield { type: 'text_delta', delta: 'old retry succeeded' };
        yield { type: 'done' };
      },
    };
    const newAdapter: LLMProvider = {
      name: 'stream-retry-new', model: 'stream-retry-new-model',
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        newStreams.push(options);
        yield { type: 'text_delta', delta: 'must not run' };
        yield { type: 'done' };
      },
    };
    const emitted: LLMEvent[] = [];
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('stream-retry-old', { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.2 }),
      maxAttempts: 2,
      retryDelayMs: BOUND_RETRY_DELAY_MS,
      events: { emit: (event: LLMEvent) => {
        emitted.push(event);
        if (event.type === 'retry_scheduled') retryScheduled.resolve(event.backoffMs);
      } },
      providerFactory: legacyProviderFactory(connection =>
        connection.providerId === 'stream-retry-old' ? oldAdapter : newAdapter),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const pending = drain(owner.stream({ messages: [] }));
      await meterStarted.promise;
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('stream-retry-new', { timeoutMs: NEW_PRIMARY_TIMEOUT_MS, temperature: 0.9 }),
        maxAttempts: 1,
        retryDelayMs: 1,
      });
      releaseMeter.resolve();

      await expect(retryScheduled.promise).resolves.toBe(BOUND_RETRY_DELAY_MS);
      expect(oldOptions).toHaveLength(1);
      expect(newStreams).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(BOUND_RETRY_DELAY_MS - 1);
      expect(oldOptions).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const chunks = await pending;

      expect(oldOptions).toHaveLength(2);
      expect(oldOptions.map(options => options.timeoutMs)).toEqual([OLD_PRIMARY_TIMEOUT_MS, OLD_PRIMARY_TIMEOUT_MS]);
      expect(oldOptions.map(options => options.callDefaults)).toEqual([
        { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.2 }, { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.2 },
      ]);
      expect(newStreams).toHaveLength(0);
      expect(meterCalls).toBe(1);
      expect(chunks.map(chunk => chunk.type)).toEqual(['text_delta', 'done']);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'retry_scheduled', provider: 'stream-retry-old', maxAttempts: 2, backoffMs: BOUND_RETRY_DELAY_MS,
      }));
      expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations[0]!.binding).toMatchObject({
        kind: 'bound', viewId: oldView.viewId, effective: { maxAttempts: 2, retryDelayMs: BOUND_RETRY_DELAY_MS },
      });
    } finally {
      await owner.close();
    }
  });

  for (const interleaving of ['none', 'reload-after-write', 'reload-before-write'] as const) {
    it(`2265-J-2 sequential stream consumes concurrent fallback waiting (${interleaving})`, async () => {
      const primaryAStarted = deferred();
      const primaryBStarted = deferred();
      const releasePrimaryA = deferred();
      const releasePrimaryB = deferred();
      const requests: Array<{ invocation: string; provider: string }> = [];
      const newRequests: string[] = [];
      const primary: LLMProvider = {
        name: 'j-stream-primary', model: 'j-stream-primary-model',
        call: async () => { throw new Error('not used'); },
        stream: async function* (options) {
          const invocation = String(options?.messages[0]?.content);
          requests.push({ invocation, provider: 'primary' });
          if (invocation === 'A') {
            primaryAStarted.resolve();
            await releasePrimaryA.promise;
          } else {
            primaryBStarted.resolve();
            if (interleaving === 'reload-before-write') await releasePrimaryB.promise;
          }
          throw new LLMNetworkError('j-stream-primary', new Error(`${invocation} primary failed`));
        },
      };
      const fallback: LLMProvider = {
        name: 'j-stream-fallback', model: 'j-stream-fallback-model',
        call: async () => { throw new Error('not used'); },
        stream: async function* (options) {
          const invocation = String(options?.messages[0]?.content);
          requests.push({ invocation, provider: 'fallback' });
          throw new LLMNetworkError('j-stream-fallback', new Error(`${invocation} fallback failed`));
        },
      };
      const replacement: LLMProvider = {
        name: 'j-stream-new', model: 'j-stream-new-model',
        call: async () => { throw new Error('not used'); },
        stream: async function* () {
          newRequests.push('new');
          yield { type: 'text_delta', delta: 'new must not run' };
          yield { type: 'done' };
        },
      };
      const oldConfig = {
        lifecycle: { mode: 'ephemeral' as const },
        primary: candidate('j-stream-primary', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
        fallbacks: [candidate('j-stream-fallback', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS })],
        maxAttempts: 1,
        retryDelayMs: 0,
        providerFactory: legacyProviderFactory(connection =>
          connection.providerId === 'j-stream-primary' ? primary
            : connection.providerId === 'j-stream-fallback' ? fallback : replacement),
      };
      const owner = new LLMOrchestratorImpl(oldConfig);
      let pendingB: ReturnType<typeof settle> | undefined;
      try {
        const oldView = internalsOf(owner).providerRuntime.currentView();
        const pendingA = settle(owner.stream({ messages: [{ role: 'user', content: 'A' }] }));
        await primaryAStarted.promise;
        const aInvocationId = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!.invocationId;
        const reload = () => {
          owner.reloadConfig({
            ...oldConfig,
            primary: candidate('j-stream-new', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
            fallbacks: [],
          });
        };

        pendingB = settle(owner.stream({ messages: [{ role: 'user', content: 'B' }] }));
        await primaryBStarted.promise;
        if (interleaving === 'reload-before-write') {
          reload();
          releasePrimaryB.resolve();
        }
        const b = await pendingB;
        expect(b.error).toBeInstanceOf(LLMAllProvidersFailedError);
        if (interleaving === 'reload-after-write') reload();
        const writtenSnapshot = internalsOf(owner).recoveryController.snapshot();
        const writtenFallback = interleaving === 'none'
          ? writtenSnapshot.providers.find(provider => provider.providerId === oldView.candidates[1]!.providerId)
          : writtenSnapshot.configurationEvidence.retiredHealth.find(view => view.viewId === oldView.viewId)
            ?.providers.find(provider => provider.providerId === oldView.candidates[1]!.providerId);
        expect(writtenFallback).toMatchObject({ status: 'waiting', retryAt: expect.any(Number) });
        expect(writtenFallback?.retryAt).toBeGreaterThan(Date.now());
        releasePrimaryA.resolve();
        const a = await pendingA;

        expect(a.error).toBeInstanceOf(LLMAllProvidersFailedError);
        expect(requests.filter(request => request.invocation === 'A')).toEqual([
          { invocation: 'A', provider: 'primary' },
        ]);
        expect(requests.filter(request => request.invocation === 'B')).toEqual([
          { invocation: 'B', provider: 'primary' },
          { invocation: 'B', provider: 'fallback' },
        ]);
        expect(a.chunks.filter(chunk => chunk.type === 'provider_failed')).toEqual([
          expect.objectContaining({ provider: 'j-stream-primary' }),
          expect.objectContaining({ provider: 'j-stream-fallback', error: 'Provider recovery floor not reached' }),
        ]);
        expect(newRequests).toEqual([]);
        const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
        expect(evidence.invocations.find(invocation => invocation.invocationId === aInvocationId)).toMatchObject({
          binding: { kind: 'bound', viewId: oldView.viewId }, terminal: { outcome: 'failed' },
        });
        expect(evidence.facts.filter(fact => fact.invocationId === aInvocationId && fact.kind === 'skipped'))
          .toEqual([expect.objectContaining({
            viewId: oldView.viewId,
            candidate: expect.objectContaining({ providerId: oldView.candidates[1]!.providerId }),
            healthTarget: { kind: interleaving === 'none' ? 'active' : 'retired' },
            payload: { reason: 'provider_recovery_floor' },
          })]);
      } finally {
        releasePrimaryA.resolve();
        releasePrimaryB.resolve();
        if (pendingB !== undefined) await pendingB;
        await owner.close();
      }
    });
  }

  it('2265-J-2 sequential stream allows a fallback cleared by another public stream', async () => {
    const primaryAStarted = deferred();
    const releasePrimaryA = deferred();
    const requests: Array<{ invocation: string; provider: string }> = [];
    const primary: LLMProvider = {
      name: 'j-clear-primary', model: 'j-clear-primary-model',
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        const invocation = String(options?.messages[0]?.content);
        requests.push({ invocation, provider: 'primary' });
        if (invocation === 'A') {
          primaryAStarted.resolve();
          await releasePrimaryA.promise;
        }
        throw new LLMNetworkError('j-clear-primary', new Error(`${invocation} primary failed`));
      },
    };
    const fallback: LLMProvider = {
      name: 'j-clear-fallback', model: 'j-clear-fallback-model',
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        const invocation = String(options?.messages[0]?.content);
        requests.push({ invocation, provider: 'fallback' });
        yield { type: 'text_delta', delta: `${invocation} fallback succeeded` };
        yield { type: 'done', stopReason: 'end_turn' };
      },
    };
    const owner = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: candidate('j-clear-primary', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
      fallbacks: [candidate('j-clear-fallback', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS })],
      maxAttempts: 1,
      retryDelayMs: 0,
      providerFactory: legacyProviderFactory(connection =>
        connection.providerId === 'j-clear-primary' ? primary : fallback),
    });
    try {
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const now = Date.now();
      replaceProviderStates(owner, providerStatesOf(owner).map((provider, index) => index === 1 ? {
        ...provider,
        status: 'waiting' as const,
        retryAt: now + STEP_J_OWNER_WAITING_HEALTH_MS,
        lastError: { class: 'transient' as const, at: now, message: 'fallback initially waiting' },
        consecutiveFailures: 1,
      } : provider));
      const pendingA = settle(owner.stream({ messages: [{ role: 'user', content: 'A' }] }));
      await primaryAStarted.promise;
      const aInvocationId = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!.invocationId;

      const b = await settle(owner.stream({
        messages: [{ role: 'user', content: 'B' }],
        recoveryFacts: { interventionIds: ['j-clear-fallback'] },
      }));
      expect(b.error).toBeUndefined();
      releasePrimaryA.resolve();
      const a = await pendingA;

      expect(a.error).toBeUndefined();
      expect(requests).toEqual([
        { invocation: 'A', provider: 'primary' },
        { invocation: 'B', provider: 'primary' },
        { invocation: 'B', provider: 'fallback' },
        { invocation: 'A', provider: 'fallback' },
      ]);
      expect(a.chunks.filter(chunk => chunk.type === 'provider_failed')).toEqual([
        expect.objectContaining({ provider: 'j-clear-primary' }),
      ]);
      expect(a.chunks.at(-2)).toEqual({ type: 'text_delta', delta: 'A fallback succeeded' });
      const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
      expect(evidence.invocations.find(invocation => invocation.invocationId === aInvocationId)).toMatchObject({
        binding: { kind: 'bound', viewId: oldView.viewId }, terminal: { outcome: 'completed' },
      });
      expect(evidence.facts).toContainEqual(expect.objectContaining({
        invocationId: aInvocationId, kind: 'selected', viewId: oldView.viewId,
        candidate: expect.objectContaining({ providerId: oldView.candidates[1]!.providerId }),
      }));
      expect(providerStatesOf(owner)[1]).toMatchObject({ status: 'available', retryAt: undefined });
    } finally {
      releasePrimaryA.resolve();
      await owner.close();
    }
  });
});
