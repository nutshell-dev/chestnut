import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import type {
  ConfiguredProviderCandidate,
  InvocationProviderObservation,
  LLMCallOptions,
  LLMEvent,
  LLMResponse,
  LLMStreamChunk,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall, llmProviderModelMeasurement } from '../../../src/foundation/llm-provider/index.js';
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

/** Unique fixture budgets identify the admitted candidate across every replacement view. */
const OLD_PRIMARY_TIMEOUT_MS = 1_100;
const OLD_FALLBACK_TIMEOUT_MS = 2_200;
const FIRST_RELOAD_PRIMARY_TIMEOUT_MS = 9_000;
const SECOND_RELOAD_PRIMARY_TIMEOUT_MS = 8_000;
const SECOND_RELOAD_FALLBACK_TIMEOUT_MS = 7_000;
const SECOND_RELOAD_EXTRA_FALLBACK_TIMEOUT_MS = 6_000;
const POST_WIN_PRIMARY_TIMEOUT_MS = 5_000;
const POST_WIN_FALLBACK_TIMEOUT_MS = 4_000;
const MUTATED_REQUEST_TIMEOUT_MS = 7_777;
const OLD_FIRST_FALLBACK_TIMEOUT_MS = 1_250;
const OLD_SECOND_FALLBACK_TIMEOUT_MS = 2_500;

/** Step J races are deferred-gated; owner values below never become real test deadlines. */
const STEP_J_OWNER_PROVIDER_TIMEOUT_MS = 1_000;
const STEP_J_OWNER_WAITING_HEALTH_MS = 60_000;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function input(providerId: string, operation: string): ProviderConnection {
  return {
    providerId,
    model: `${operation}-configured-model`,
    apiFormat: 'anthropic',
    baseUrl: `https://${operation}.example.test`,
    authentication: { kind: 'api_key', value: operation, identity: operation },
  };
}

function candidate(
  providerId: string,
  operation: string,
  callDefaults: ProviderCallDefaults = {},
): ConfiguredProviderCandidate {
  return {
    ...durableProviderCandidate(input(providerId, operation), providerEntryId(providerId)),
    callDefaults,
    displayName: providerId,
  };
}

function meter(model: string): ModelInputMeter {
  return {
    descriptor: {
      revision: `rev-${model}`, provider: model, model, api: 'test', contextWindow: 1_000_000, profile: 'test',
    },
    capability: { kind: 'complete_only' },
    measure: () => ({ kind: 'estimated', tokens: 0, method: 'deepseek-v41-text', reason: 'bound-hedge-test' }),
  };
}

function response(text: string): LLMResponse {
  return { content: [{ type: 'text', text }], stop_reason: 'end_turn' };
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

function forcePrimaryWaiting(owner: LLMOrchestratorImpl): void {
  const now = Date.now();
  replaceProviderStates(owner, providerStatesOf(owner).map((provider, index) => index === 0 ? {
    ...provider,
    status: 'waiting' as const,
    retryAt: now + 60_000,
    lastError: { class: 'transient' as const, at: now, message: 'force bound hedge' },
    consecutiveFailures: 1,
  } : provider));
}

function unusedAdapter(operation: string, calls: string[]): LLMProvider {
  return {
    name: operation,
    model: `${operation}-adapter-model`,
    call: async () => {
      calls.push(operation);
      return response('new operation must not win');
    },
    stream: async function* () {
      calls.push(operation);
      yield { type: 'text_delta', delta: 'new operation must not stream' };
      yield { type: 'done' };
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 2265 Step G: bound hedge execution', () => {
  it('keeps A and B on the admitted view across meter-gated reloads and A post-first-chunk drain', async () => {
    const meterStarted = deferred();
    const releaseMeter = deferred();
    const firstChunk = deferred();
    const releaseDrain = deferred();
    const fallbackStarted = deferred();
    const fallbackAborted = deferred<unknown>();
    const requests: Array<{ operation: string; options: LLMCallOptions }> = [];
    const meterRequests: Array<{ operation: string; options: unknown }> = [];
    const newCalls: string[] = [];
    const emitted: LLMEvent[] = [];
    const observations: InvocationProviderObservation[] = [];
    const oldPrimaryDefaults = { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1, maxTokens: 111 };
    const oldFallbackDefaults = { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0.2, maxTokens: 222 };
    const oldPrimary: LLMProvider = {
      name: 'shared-primary', model: 'old-primary-op-adapter-model',
      prepareInputMeter: async options => {
        meterRequests.push({ operation: 'old-primary-op', options });
        meterStarted.resolve();
        await releaseMeter.promise;
        return meter('old-primary-op');
      },
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        requests.push({ operation: 'old-primary-op', options: options ?? {} });
        yield { type: 'text_delta', delta: 'old primary first' };
        firstChunk.resolve();
        await releaseDrain.promise;
        yield { type: 'text_delta', delta: 'old primary drained' };
        yield { type: 'done', stopReason: 'end_turn' };
      },
    };
    const oldFallback: LLMProvider = {
      name: 'old-fallback', model: 'old-fallback-op-adapter-model',
      prepareInputMeter: async options => {
        meterRequests.push({ operation: 'old-fallback-op', options });
        return meter('old-fallback-op');
      },
      call: options => {
        requests.push({ operation: 'old-fallback-op', options: options ?? {} });
        fallbackStarted.resolve();
        return new Promise<LLMResponse>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            fallbackAborted.resolve(options.signal?.reason);
            reject(new LLMNetworkError('old-fallback', new Error('late cancelled fallback')));
          }, { once: true });
        });
      },
    };
    const adapters: Record<string, LLMProvider> = {
      'old-primary-op': oldPrimary,
      'old-fallback-op': oldFallback,
      'new-primary-op': unusedAdapter('new-primary-op', newCalls),
      'new-fallback-op': unusedAdapter('new-fallback-op', newCalls),
      'extra-fallback-op': unusedAdapter('extra-fallback-op', newCalls),
    };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('shared-primary', 'old-primary-op', oldPrimaryDefaults),
      fallbacks: [candidate('old-fallback', 'old-fallback-op', oldFallbackDefaults)],
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: (event: LLMEvent) => { emitted.push(event); } },
      providerFactory: legacyProviderFactory(connection => adapters[connection.authentication.value]!),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      forcePrimaryWaiting(owner);
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const options: LLMCallOptions = {
        messages: [{ role: 'user', content: 'bound hedge A' }],
        temperature: 0,
        maxTokens: 333,
        model: 'admitted-model',
        onProviderObservation: fact => { observations.push(fact); },
      };
      const pending = drain(owner.stream(options));
      await meterStarted.promise;

      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('shared-primary', 'new-primary-op', {
          timeoutMs: FIRST_RELOAD_PRIMARY_TIMEOUT_MS, temperature: 0.9,
        }),
        fallbacks: [],
      });
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('shared-primary', 'new-primary-op', {
          timeoutMs: SECOND_RELOAD_PRIMARY_TIMEOUT_MS, temperature: 0.8,
        }),
        fallbacks: [
          candidate('new-fallback', 'new-fallback-op', { timeoutMs: SECOND_RELOAD_FALLBACK_TIMEOUT_MS }),
          candidate('extra-fallback', 'extra-fallback-op', { timeoutMs: SECOND_RELOAD_EXTRA_FALLBACK_TIMEOUT_MS }),
        ],
      });
      const activeBeforeSettlement = structuredClone(providerStatesOf(owner));
      options.temperature = 0.75;
      options.maxTokens = 777;
      options.model = 'mutated-model';
      options.timeoutMs = MUTATED_REQUEST_TIMEOUT_MS;
      releaseMeter.resolve();
      await firstChunk.promise;
      await fallbackStarted.promise;

      // Reload again after A has won the race but before its remaining stream drains.
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('shared-primary', 'new-primary-op', { timeoutMs: POST_WIN_PRIMARY_TIMEOUT_MS }),
        fallbacks: [candidate('new-fallback', 'new-fallback-op', { timeoutMs: POST_WIN_FALLBACK_TIMEOUT_MS })],
      });
      const activeBeforeDrain = structuredClone(providerStatesOf(owner));
      releaseDrain.resolve();
      const chunks = await pending;
      await fallbackAborted.promise;

      expect(chunks).toEqual([
        { type: 'text_delta', delta: 'old primary first' },
        { type: 'text_delta', delta: 'old primary drained' },
        { type: 'done', stopReason: 'end_turn' },
      ]);
      expect(requests.map(entry => entry.operation)).toEqual(['old-primary-op', 'old-fallback-op']);
      expect(requests.map(entry => ({
        temperature: entry.options.temperature,
        maxTokens: entry.options.maxTokens,
        model: entry.options.model,
        timeoutMs: entry.options.timeoutMs,
        callDefaults: entry.options.callDefaults,
      }))).toEqual([
        {
          temperature: 0, maxTokens: 333, model: 'admitted-model', timeoutMs: OLD_PRIMARY_TIMEOUT_MS,
          callDefaults: oldPrimaryDefaults,
        },
        {
          temperature: 0, maxTokens: 333, model: 'admitted-model', timeoutMs: OLD_FALLBACK_TIMEOUT_MS,
          callDefaults: oldFallbackDefaults,
        },
      ]);
      expect(meterRequests).toEqual([
        { operation: 'old-primary-op', options: { maxTokens: 333, temperature: 0, callDefaults: oldPrimaryDefaults } },
        { operation: 'old-fallback-op', options: { maxTokens: 333, temperature: 0, callDefaults: oldFallbackDefaults } },
      ]);
      expect(newCalls).toEqual([]);
      expect(observations).toEqual([expect.objectContaining({
        name: 'shared-primary', model: 'old-primary-op-adapter-model', isFallback: false,
      })]);
      expect(providerStatesOf(owner)).toEqual(activeBeforeDrain);
      expect(activeBeforeSettlement).toHaveLength(3);
      const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
      expect(evidence.invocations[0]).toMatchObject({
        binding: { kind: 'bound', viewId: oldView.viewId }, terminal: { outcome: 'completed' },
      });
      expect(evidence.facts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'selected', viewId: oldView.viewId, healthTarget: { kind: 'retired' },
          candidate: {
            providerId: oldView.candidates[0]!.providerId,
            operationalIdentity: oldView.candidates[0]!.operationalIdentity,
          },
        }),
      ]));
      expect(evidence.facts.filter(fact => fact.kind === 'selected')).toHaveLength(1);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'hedge_primary_recovered', provider: 'shared-primary',
      }));
    } finally {
      releaseMeter.resolve();
      releaseDrain.resolve();
      await owner.close();
    }
  });

  it('uses the next admitted fallback after a post-failure reload removes and reorders the active list', async () => {
    const firstFallbackFailed = deferred();
    const secondFallbackMeter = deferred();
    const releaseSecondFallback = deferred();
    const primaryAborted = deferred();
    const calls: Array<{ operation: string; options: LLMCallOptions }> = [];
    const newCalls: string[] = [];
    const emitted: LLMEvent[] = [];
    const observations: InvocationProviderObservation[] = [];
    const oldFirstDefaults = { timeoutMs: OLD_FIRST_FALLBACK_TIMEOUT_MS, temperature: 0.15 };
    const oldSecondDefaults = { timeoutMs: OLD_SECOND_FALLBACK_TIMEOUT_MS, temperature: 0.25 };
    const oldPrimary: LLMProvider = {
      name: 'next-old-primary', model: 'next-old-primary-model',
      call: async () => { throw new Error('not used'); },
      stream: async function* (options) {
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            primaryAborted.resolve();
            reject(new LLMNetworkError('next-old-primary', new Error('primary cancelled')));
          }, { once: true });
        });
      },
    };
    const makeFallback = (operation: string, fail: boolean, gate: boolean): LLMProvider => ({
      name: operation, model: `${operation}-model`,
      prepareInputMeter: async () => {
        if (gate) {
          secondFallbackMeter.resolve();
          await releaseSecondFallback.promise;
        }
        return meter(operation);
      },
      call: async options => {
        calls.push({ operation, options: options ?? {} });
        if (fail) {
          firstFallbackFailed.resolve();
          throw new LLMNetworkError(operation, new Error('first old fallback failed'));
        }
        return response('second old fallback won');
      },
    });
    const adapters: Record<string, LLMProvider> = {
      'next-old-primary-op': oldPrimary,
      'next-old-first-op': makeFallback('next-old-first-op', true, false),
      'next-old-second-op': makeFallback('next-old-second-op', false, true),
      'next-new-primary-op': unusedAdapter('next-new-primary-op', newCalls),
      'next-new-only-op': unusedAdapter('next-new-only-op', newCalls),
    };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('next-old-primary', 'next-old-primary-op'),
      fallbacks: [
        candidate('next-old-first', 'next-old-first-op', oldFirstDefaults),
        candidate('next-old-second', 'next-old-second-op', oldSecondDefaults),
      ],
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: (event: LLMEvent) => {
        emitted.push(event);
        if (event.type === 'provider_attempt_failed' && event.provider === 'next-old-first-op') {
          firstFallbackFailed.resolve();
        }
      } },
      providerFactory: legacyProviderFactory(connection => adapters[connection.authentication.value]!),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      forcePrimaryWaiting(owner);
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const pending = drain(owner.stream({
        messages: [], temperature: 0, maxTokens: 444,
        onProviderObservation: fact => { observations.push(fact); },
      }));
      await secondFallbackMeter.promise;
      await firstFallbackFailed.promise;

      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('next-old-primary', 'next-new-primary-op'),
        fallbacks: [],
      });
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('next-old-primary', 'next-new-primary-op'),
        fallbacks: [candidate('next-new-only', 'next-new-only-op')],
      });
      const activeBeforeSettlement = structuredClone(providerStatesOf(owner));
      releaseSecondFallback.resolve();
      const chunks = await pending;
      await primaryAborted.promise;

      expect(calls.map(entry => entry.operation)).toEqual(['next-old-first-op', 'next-old-second-op']);
      expect(calls.map(entry => entry.options.timeoutMs)).toEqual([
        OLD_FIRST_FALLBACK_TIMEOUT_MS, OLD_SECOND_FALLBACK_TIMEOUT_MS,
      ]);
      expect(calls.map(entry => entry.options.callDefaults)).toEqual([oldFirstDefaults, oldSecondDefaults]);
      expect(newCalls).toEqual([]);
      expect(chunks).toEqual([
        { type: 'text_delta', delta: 'second old fallback won' },
        { type: 'done', stopReason: 'end_turn', usage: undefined },
      ]);
      expect(observations).toEqual([expect.objectContaining({
        name: 'next-old-second', model: 'next-old-second-op-model', isFallback: true,
      })]);
      expect(providerStatesOf(owner)).toEqual(activeBeforeSettlement);
      const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
      const invocationFacts = evidence.facts.filter(fact => fact.invocationId === evidence.invocations[0]!.invocationId);
      expect(invocationFacts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'failure', viewId: oldView.viewId, healthTarget: { kind: 'retired' },
          candidate: {
            providerId: oldView.candidates[1]!.providerId,
            operationalIdentity: oldView.candidates[1]!.operationalIdentity,
          },
        }),
        expect.objectContaining({
          kind: 'selected', viewId: oldView.viewId, healthTarget: { kind: 'retired' },
          candidate: {
            providerId: oldView.candidates[2]!.providerId,
            operationalIdentity: oldView.candidates[2]!.operationalIdentity,
          },
        }),
      ]));
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'hedge_fallback_committed', winnerProvider: 'next-old-second', primaryProvider: 'next-old-primary',
      }));
      expect(invocationFacts.filter(fact => fact.kind === 'selected')).toHaveLength(1);
    } finally {
      releaseSecondFallback.resolve();
      await owner.close();
    }
  });

  it('records a late primary result as discarded on the old view after same-entry new-operation reloads', async () => {
    const primaryStarted = deferred();
    const releasePrimary = deferred();
    const fallbackCalled = deferred();
    const newCalls: string[] = [];
    const emitted: LLMEvent[] = [];
    const observations: InvocationProviderObservation[] = [];
    let primaryReturns = 0;
    const oldPrimary: LLMProvider = {
      name: 'same-primary', model: 'late-old-primary-model',
      call: async () => { throw new Error('not used'); },
      stream: options => {
        const iterator = (async function* () {
          primaryStarted.resolve();
          // Deliberately finish the old operation even after B aborts its signal.
          await releasePrimary.promise;
          yield { type: 'text_delta', delta: 'late old primary content' };
          yield { type: 'done', stopReason: 'end_turn' };
        })();
        const originalReturn = iterator.return.bind(iterator);
        iterator.return = async value => {
          primaryReturns++;
          return originalReturn(value);
        };
        void options;
        return iterator;
      },
    };
    const oldFallback: LLMProvider = {
      name: 'same-fallback', model: 'late-old-fallback-model',
      call: async () => {
        fallbackCalled.resolve();
        return response('bound fallback winner');
      },
    };
    const adapters: Record<string, LLMProvider> = {
      'late-old-primary-op': oldPrimary,
      'late-old-fallback-op': oldFallback,
      'late-new-primary-op': unusedAdapter('late-new-primary-op', newCalls),
      'late-new-fallback-op': unusedAdapter('late-new-fallback-op', newCalls),
    };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('same-primary', 'late-old-primary-op'),
      fallbacks: [candidate('same-fallback', 'late-old-fallback-op')],
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: (event: LLMEvent) => { emitted.push(event); } },
      providerFactory: legacyProviderFactory(connection => adapters[connection.authentication.value]!),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      forcePrimaryWaiting(owner);
      const oldView = internalsOf(owner).providerRuntime.currentView();
      let settled = false;
      const pending = drain(owner.stream({
        messages: [],
        onProviderObservation: fact => { observations.push(fact); },
      })).then(chunks => { settled = true; return chunks; });
      await primaryStarted.promise;
      await fallbackCalled.promise;

      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('same-primary', 'late-new-primary-op'),
        fallbacks: [candidate('same-fallback', 'late-new-fallback-op')],
      });
      const newView = internalsOf(owner).providerRuntime.currentView();
      expect(newView.candidates[0]!.providerId).toBe(oldView.candidates[0]!.providerId);
      expect(newView.candidates[0]!.operationalIdentity).not.toBe(oldView.candidates[0]!.operationalIdentity);
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('same-primary', 'late-new-primary-op'),
        fallbacks: [],
      });
      const activeBeforeLateResult = structuredClone(providerStatesOf(owner));
      await Promise.resolve();
      expect(settled).toBe(false);

      releasePrimary.resolve();
      const chunks = await pending;

      expect(chunks).toEqual([
        { type: 'text_delta', delta: 'bound fallback winner' },
        { type: 'done', stopReason: 'end_turn', usage: undefined },
      ]);
      expect(primaryReturns).toBe(1);
      expect(newCalls).toEqual([]);
      expect(observations).toEqual([expect.objectContaining({
        name: 'same-fallback', model: 'late-old-fallback-model', isFallback: true,
      })]);
      expect(providerStatesOf(owner)).toEqual(activeBeforeLateResult);
      const attemptResults = emitted.filter(event => event.type === 'call_attempt_result');
      expect(attemptResults.map(event => ({
        provider: event.provider, providerId: event.providerId, outcome: event.outcome, attemptIndex: event.attemptIndex,
      }))).toEqual([
        {
          provider: 'same-primary', providerId: oldView.candidates[0]!.providerId,
          outcome: 'discarded', attemptIndex: 0,
        },
        {
          provider: 'same-fallback', providerId: oldView.candidates[1]!.providerId,
          outcome: 'success', attemptIndex: 1,
        },
      ]);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'call_selection', outcome: 'selected', providerId: oldView.candidates[1]!.providerId,
        attemptIndex: 1, providerAttemptId: attemptResults[1]!.providerAttemptId,
      }));
      const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
      const invocationFacts = evidence.facts.filter(fact => fact.invocationId === evidence.invocations[0]!.invocationId);
      expect(invocationFacts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'discarded', viewId: oldView.viewId, healthTarget: { kind: 'retired' },
          candidate: {
            providerId: oldView.candidates[0]!.providerId,
            operationalIdentity: oldView.candidates[0]!.operationalIdentity,
          },
          payload: { reason: 'race_lost_after_first_chunk' },
        }),
        expect.objectContaining({
          kind: 'selected', viewId: oldView.viewId, healthTarget: { kind: 'retired' },
          candidate: {
            providerId: oldView.candidates[1]!.providerId,
            operationalIdentity: oldView.candidates[1]!.operationalIdentity,
          },
        }),
      ]));
      expect(invocationFacts.some(fact => fact.kind === 'success'
        && fact.candidate?.operationalIdentity === oldView.candidates[0]!.operationalIdentity)).toBe(false);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'hedge_primary_succeeded_after_race_lost',
        primaryProvider: 'same-primary', winnerProvider: 'same-fallback',
      }));
    } finally {
      releasePrimary.resolve();
      await owner.close();
    }
  });

  it('hands context-done to the same in-flight bound B chain after an A-drain reload', async () => {
    const primaryFirstChunk = deferred();
    const releaseContextDone = deferred();
    const secondFallbackStarted = deferred();
    const releaseSecondFallback = deferred();
    const newCalls: string[] = [];
    const emitted: LLMEvent[] = [];
    const oldPrimary: LLMProvider = {
      name: 'context-old-primary', model: 'context-old-primary-model',
      call: async () => { throw new Error('not used'); },
      stream: async function* () {
        yield { type: 'text_delta', delta: 'old context partial' };
        primaryFirstChunk.resolve();
        await releaseContextDone.promise;
        yield { type: 'done', stopReason: 'model_context_window_exceeded' };
      },
    };
    const oldFirstFallback: LLMProvider = {
      name: 'context-old-first', model: 'context-old-first-model',
      call: async () => { throw new LLMNetworkError('context-old-first', new Error('old first offline')); },
    };
    const oldSecondFallback: LLMProvider = {
      name: 'context-old-second', model: 'context-old-second-model',
      call: async () => {
        secondFallbackStarted.resolve();
        await releaseSecondFallback.promise;
        return response('old context fallback winner');
      },
    };
    const adapters: Record<string, LLMProvider> = {
      'context-old-primary-op': oldPrimary,
      'context-old-first-op': oldFirstFallback,
      'context-old-second-op': oldSecondFallback,
      'context-new-primary-op': unusedAdapter('context-new-primary-op', newCalls),
      'context-new-fallback-op': unusedAdapter('context-new-fallback-op', newCalls),
    };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('context-old-primary', 'context-old-primary-op'),
      fallbacks: [
        candidate('context-old-first', 'context-old-first-op'),
        candidate('context-old-second', 'context-old-second-op'),
      ],
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: (event: LLMEvent) => { emitted.push(event); } },
      providerFactory: legacyProviderFactory(connection => adapters[connection.authentication.value]!),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      forcePrimaryWaiting(owner);
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const pending = drain(owner.stream({ messages: [] }));
      await primaryFirstChunk.promise;
      await secondFallbackStarted.promise;
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('context-old-primary', 'context-new-primary-op'),
        fallbacks: [candidate('context-new-fallback', 'context-new-fallback-op')],
      });
      const activeBeforeSettlement = structuredClone(providerStatesOf(owner));
      releaseContextDone.resolve();
      await vi.waitFor(() => {
        expect(emitted).toContainEqual(expect.objectContaining({
          type: 'context_exceeded_failover', provider: 'context-old-primary',
        }));
      });
      releaseSecondFallback.resolve();
      const chunks = await pending;

      expect(chunks).toEqual([
        { type: 'text_delta', delta: 'old context partial' },
        { type: 'reset', provider: 'context-old-primary' },
        { type: 'text_delta', delta: 'old context fallback winner' },
        { type: 'done', stopReason: 'end_turn', usage: undefined },
      ]);
      expect(newCalls).toEqual([]);
      expect(providerStatesOf(owner)).toEqual(activeBeforeSettlement);
      const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
      const invocationFacts = evidence.facts.filter(fact => fact.invocationId === evidence.invocations[0]!.invocationId);
      expect(invocationFacts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'failure', viewId: oldView.viewId, healthTarget: { kind: 'retired' },
          candidate: {
            providerId: oldView.candidates[0]!.providerId,
            operationalIdentity: oldView.candidates[0]!.operationalIdentity,
          },
          payload: expect.objectContaining({
            error: expect.objectContaining({ class: 'context_exceeded' }),
          }),
        }),
        expect.objectContaining({
          kind: 'selected', viewId: oldView.viewId, healthTarget: { kind: 'retired' },
          candidate: {
            providerId: oldView.candidates[2]!.providerId,
            operationalIdentity: oldView.candidates[2]!.operationalIdentity,
          },
        }),
      ]));
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'hedge_fallback_committed',
        primaryProvider: 'context-old-primary', winnerProvider: 'context-old-second',
        primaryErrorClass: 'context_exceeded',
      }));
    } finally {
      releaseContextDone.resolve();
      releaseSecondFallback.resolve();
      await owner.close();
    }
  });

  for (const direction of ['skip', 'allow'] as const) {
    it(`2265-J-3 hedge B reads the next fallback's latest health (${direction})`, async () => {
      const primaryStarted = deferred();
      const primaryAborted = deferred();
      const releasePrimary = deferred();
      const firstFallbackStarted = deferred();
      const releaseFirstFallback = deferred();
      const secondDecision = deferred<'success' | 'skipped'>();
      const requests: Array<{ invocation: string; provider: string }> = [];
      const emitted: LLMEvent[] = [];
      let aInvocationId = '';
      let secondProviderId = '';
      const primary: LLMProvider = {
        name: 'j-hedge-primary', model: 'j-hedge-primary-model',
        call: async options => {
          const invocation = String(options?.messages[0]?.content);
          requests.push({ invocation, provider: 'primary-call' });
          throw new LLMNetworkError('j-hedge-primary', new Error(`${invocation} primary call failed`));
        },
        stream: async function* (options) {
          requests.push({ invocation: 'A', provider: 'primary-stream' });
          primaryStarted.resolve();
          await new Promise<void>((_resolve, reject) => {
            void releasePrimary.promise.then(() => {
              reject(new LLMNetworkError('j-hedge-primary', new Error('A primary failed')));
            });
            options?.signal?.addEventListener('abort', () => {
              primaryAborted.resolve();
              reject(new LLMNetworkError('j-hedge-primary', new Error('A primary aborted')));
            }, { once: true });
          });
        },
      };
      const firstFallback: LLMProvider = {
        name: 'j-hedge-first', model: 'j-hedge-first-model',
        call: async options => {
          const invocation = String(options?.messages[0]?.content);
          requests.push({ invocation, provider: 'first' });
          if (invocation === 'A') {
            firstFallbackStarted.resolve();
            await releaseFirstFallback.promise;
          }
          throw new LLMNetworkError('j-hedge-first', new Error(`${invocation} first fallback failed`));
        },
      };
      const secondFallback: LLMProvider = {
        name: 'j-hedge-second', model: 'j-hedge-second-model',
        call: async options => {
          const invocation = String(options?.messages[0]?.content);
          requests.push({ invocation, provider: 'second' });
          if (direction === 'skip') {
            throw new LLMNetworkError('j-hedge-second', new Error(`${invocation} second fallback failed`));
          }
          return response(`${invocation} second fallback succeeded`);
        },
      };
      const oldConfig = {
        lifecycle: { mode: 'ephemeral' as const },
        primary: candidate('j-hedge-primary', 'j-hedge-primary-op', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
        fallbacks: [
          candidate('j-hedge-first', 'j-hedge-first-op', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
          candidate('j-hedge-second', 'j-hedge-second-op', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
        ],
        maxAttempts: 1,
        retryDelayMs: 0,
        events: { emit: (event: LLMEvent) => {
          emitted.push(event);
          if (event.type === 'call_attempt_result' && event.invocationId === aInvocationId
            && event.providerId === secondProviderId) {
            if (event.outcome === 'success' || event.outcome === 'skipped') secondDecision.resolve(event.outcome);
          }
        } },
        providerFactory: legacyProviderFactory(connection => {
          if (connection.authentication.value === 'j-hedge-primary-op') return primary;
          if (connection.authentication.value === 'j-hedge-first-op') return firstFallback;
          return secondFallback;
        }),
      };
      const owner = new LLMOrchestratorImpl(oldConfig);
      try {
        forcePrimaryWaiting(owner);
        if (direction === 'allow') {
          const now = Date.now();
          replaceProviderStates(owner, providerStatesOf(owner).map((provider, index) => index === 2 ? {
            ...provider,
            status: 'waiting' as const,
            retryAt: now + STEP_J_OWNER_WAITING_HEALTH_MS,
            lastError: { class: 'transient' as const, at: now, message: 'second fallback initially waiting' },
            consecutiveFailures: 1,
          } : provider));
        }
        const oldView = internalsOf(owner).providerRuntime.currentView();
        secondProviderId = oldView.candidates[2]!.providerId;
        const pendingA = settle(owner.stream({ messages: [{ role: 'user', content: 'A' }] }));
        await primaryStarted.promise;
        await firstFallbackStarted.promise;
        aInvocationId = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!.invocationId;

        const update = owner.call({
          messages: [{ role: 'user', content: 'B' }],
          ...(direction === 'allow' ? { recoveryFacts: { interventionIds: ['j-clear-second-fallback'] } } : {}),
        });
        if (direction === 'skip') await expect(update).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
        else await expect(update).resolves.toMatchObject({ stop_reason: 'end_turn' });
        const updatedNextHealth = providerStatesOf(owner)[2]!;
        expect(updatedNextHealth.status).toBe(direction === 'skip' ? 'waiting' : 'available');
        if (direction === 'skip') expect(updatedNextHealth.retryAt).toBeGreaterThan(Date.now());
        releaseFirstFallback.resolve();
        await expect(secondDecision.promise).resolves.toBe(direction === 'skip' ? 'skipped' : 'success');
        if (direction === 'skip') releasePrimary.resolve();
        const a = await pendingA;

        expect(requests.filter(request => request.invocation === 'A' && request.provider === 'second'))
          .toHaveLength(direction === 'skip' ? 0 : 1);
        expect(requests.filter(request => request.invocation === 'B' && request.provider === 'second')).toHaveLength(1);
        expect(internalsOf(owner).providerRuntime.currentView().viewId).toBe(oldView.viewId);
        const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
        expect(evidence.invocations.find(invocation => invocation.invocationId === aInvocationId)).toMatchObject({
          binding: { kind: 'bound', viewId: oldView.viewId },
          terminal: { outcome: direction === 'skip' ? 'failed' : 'completed' },
        });
        if (direction === 'skip') {
          expect(a.error).toBeInstanceOf(LLMAllProvidersFailedError);
          expect(evidence.facts).toContainEqual(expect.objectContaining({
            invocationId: aInvocationId, kind: 'skipped', viewId: oldView.viewId,
            candidate: expect.objectContaining({ providerId: oldView.candidates[2]!.providerId }),
            payload: { reason: 'provider_recovery_floor' },
          }));
          expect(emitted).toContainEqual(expect.objectContaining({ type: 'call_selection', outcome: 'exhausted' }));
        } else {
          expect(a.error).toBeUndefined();
          expect(a.chunks).toEqual([
            { type: 'text_delta', delta: 'A second fallback succeeded' },
            { type: 'done', stopReason: 'end_turn', usage: undefined },
          ]);
          expect(evidence.facts).toContainEqual(expect.objectContaining({
            invocationId: aInvocationId, kind: 'selected', viewId: oldView.viewId,
            candidate: expect.objectContaining({ providerId: oldView.candidates[2]!.providerId }),
          }));
          expect(emitted).toContainEqual(expect.objectContaining({
            type: 'hedge_fallback_committed', winnerProvider: 'j-hedge-second',
          }));
          expect(emitted).toContainEqual(expect.objectContaining({ type: 'race_loser_cleaned' }));
          await primaryAborted.promise;
        }
      } finally {
        releasePrimary.resolve();
        releaseFirstFallback.resolve();
        await owner.close();
      }
    });
  }
});
