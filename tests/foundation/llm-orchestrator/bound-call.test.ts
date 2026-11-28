import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { LLMAuthError, LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import type {
  LLMCallOptions,
  LLMEvent,
  LLMResponse,
  InvocationProviderObservation,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall, llmProviderModelMeasurement } from '../../../src/foundation/llm-provider/index.js';
import type { ConfiguredProviderCandidate } from '../../../src/foundation/llm-orchestrator/types.js';
import { durableProviderCandidate, legacyProviderFactory, providerEntryId } from './provider-test-fixtures.js';
import type { ProviderConnection } from './provider-test-fixtures.js';
import { internalsOf, providerStatesOf } from './test-internals.js';

type LLMProvider = llmProviderCall.LLMProvider;
type ModelInputMeter = llmProviderModelMeasurement.ModelInputMeter;
type ProviderCallDefaults = llmProviderCall.ProviderCallDefaults;

const OK: LLMResponse = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
/**
 * Distinct config/request budgets make bound-vs-reloaded ownership observable.
 * The retry budget is advanced with fake timers rather than wall-clock waiting.
 */
const OLD_PRIMARY_TIMEOUT_MS = 1_000;
const OLD_FALLBACK_TIMEOUT_MS = 2_000;
const INITIAL_RETRY_DELAY_MS = 25;
const EXPLICIT_REQUEST_TIMEOUT_MS = 1_500;
const REQUEST_HARD_TIMEOUT_MS = 20_000;
const NEW_PRIMARY_TIMEOUT_MS = 9_000;
const NEW_FALLBACK_TIMEOUT_MS = 8_000;
const MUTATED_REQUEST_TIMEOUT_MS = 7_500;
const MUTATED_CALL_DEFAULT_TIMEOUT_MS = 7_000;
const BOUND_RETRY_DELAY_MS = 250;
/** Step J adapters are gate-controlled; this owner timeout is configuration, never a real test wait. */
const STEP_J_OWNER_PROVIDER_TIMEOUT_MS = 1_000;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function input(providerId: string, model = `${providerId}-model`): ProviderConnection {
  return {
    providerId,
    model,
    apiFormat: 'anthropic',
    baseUrl: `https://${providerId}.example.test`,
    authentication: { kind: 'api_key', value: `${providerId}-key`, identity: `${providerId}-key` },
  };
}

function candidate(
  providerId: string,
  callDefaults: ProviderCallDefaults,
  displayName = providerId,
): ConfiguredProviderCandidate {
  return {
    ...durableProviderCandidate(input(providerId), providerEntryId(providerId)),
    callDefaults,
    displayName,
  };
}

function meter(model: string, tokens = 0): ModelInputMeter {
  return {
    descriptor: {
      revision: `rev-${model}`, provider: model, model, api: 'test', contextWindow: 1_000_000, profile: 'test',
    },
    capability: { kind: 'complete_only' },
    measure: () => ({ kind: 'estimated', tokens, method: 'deepseek-v41-text', reason: 'bound-call-test' }),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Phase 2265 Step E: bound call execution', () => {
  it('keeps candidates, effective parameters and final identity on the old view across a meter-gated reload', async () => {
    const meterStarted = deferred();
    const releaseMeter = deferred();
    const calls: Array<{ provider: string; options: LLMCallOptions }> = [];
    const meterOptions: Array<{ provider: string; options: unknown }> = [];
    const emitted: LLMEvent[] = [];
    const observations: InvocationProviderObservation[] = [];
    const makeAdapter = (provider: string, fail = false, gate = false): LLMProvider => ({
      name: provider,
      model: `${provider}-adapter-model`,
      prepareInputMeter: async options => {
        meterOptions.push({ provider, options });
        if (gate) {
          meterStarted.resolve();
          await releaseMeter.promise;
        }
        return meter(provider);
      },
      call: async options => {
        calls.push({ provider, options });
        if (fail) throw new LLMAuthError(provider, 401, 'old primary rejected');
        return OK;
      },
    });
    const oldPrimary = makeAdapter('old-primary', true, true);
    const oldFallback = makeAdapter('old-fallback');
    const newPrimary = makeAdapter('new-primary');
    const newFallback = makeAdapter('new-fallback');
    const adapters: Record<string, LLMProvider> = {
      'old-primary': oldPrimary, 'old-fallback': oldFallback,
      'new-primary': newPrimary, 'new-fallback': newFallback,
    };
    const oldPrimaryDefaults = { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1, maxTokens: 111 };
    const oldFallbackDefaults = { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0, maxTokens: 222 };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('old-primary', oldPrimaryDefaults),
      fallbacks: [candidate('old-fallback', oldFallbackDefaults)],
      maxAttempts: 2,
      retryDelayMs: INITIAL_RETRY_DELAY_MS,
      events: { emit: (event: LLMEvent) => { emitted.push(event); } },
      providerFactory: legacyProviderFactory(connection => adapters[connection.providerId]!),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const messages = [{ role: 'user' as const, content: 'bound input' }];
      const onProviderObservation = (fact: InvocationProviderObservation) => { observations.push(fact); };
      const options: LLMCallOptions = {
        messages,
        temperature: 0,
        maxTokens: 321,
        model: 'explicit-request-model',
        timeoutMs: EXPLICIT_REQUEST_TIMEOUT_MS,
        hardTimeoutMs: REQUEST_HARD_TIMEOUT_MS,
        onProviderObservation,
      };
      const pending = owner.call(options);
      await meterStarted.promise;
      const bindingRecord = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!;
      expect(bindingRecord.binding).toMatchObject({ kind: 'bound', viewId: oldView.viewId });
      if (bindingRecord.binding.kind !== 'bound') throw new Error('expected bound invocation');
      const boundEffective = bindingRecord.binding.effective;

      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('new-primary', { timeoutMs: NEW_PRIMARY_TIMEOUT_MS, temperature: 0.9, maxTokens: 999 }),
        fallbacks: [candidate('new-fallback', { timeoutMs: NEW_FALLBACK_TIMEOUT_MS, temperature: 0.8, maxTokens: 888 })],
        maxAttempts: 1,
        retryDelayMs: 1,
      });
      // Mutation after admission must not rewrite the captured effective policy.
      options.temperature = 0.75;
      options.maxTokens = 777;
      options.model = 'mutated-request-model';
      options.timeoutMs = MUTATED_REQUEST_TIMEOUT_MS;
      options.callDefaults = { timeoutMs: MUTATED_CALL_DEFAULT_TIMEOUT_MS, temperature: 0.7 };
      releaseMeter.resolve();

      await expect(pending).resolves.toBe(OK);
      expect(calls.map(call => call.provider)).toEqual(['old-primary', 'old-fallback']);
      expect(calls.every(call => call.options.messages === messages)).toBe(true);
      expect(calls.every(call => call.options.onProviderObservation === onProviderObservation)).toBe(true);
      expect(calls.map(call => ({
        temperature: call.options.temperature,
        maxTokens: call.options.maxTokens,
        model: call.options.model,
        timeoutMs: call.options.timeoutMs,
        callDefaults: call.options.callDefaults,
      }))).toEqual([
        {
          temperature: 0, maxTokens: 321, model: 'explicit-request-model', timeoutMs: EXPLICIT_REQUEST_TIMEOUT_MS,
          callDefaults: oldPrimaryDefaults,
        },
        {
          temperature: 0, maxTokens: 321, model: 'explicit-request-model', timeoutMs: EXPLICIT_REQUEST_TIMEOUT_MS,
          callDefaults: oldFallbackDefaults,
        },
      ]);
      expect(meterOptions.map(entry => entry.provider)).toEqual(['old-primary', 'old-fallback']);
      expect(meterOptions.map(entry => entry.options)).toEqual([
        { maxTokens: 321, temperature: 0, callDefaults: oldPrimaryDefaults },
        { maxTokens: 321, temperature: 0, callDefaults: oldFallbackDefaults },
      ]);
      expect(boundEffective.candidates.map(entry => ({
        providerId: entry.providerId,
        operationalIdentity: entry.operationalIdentity,
        callDefaults: entry.callDefaults,
      }))).toEqual(oldView.candidates.map(entry => ({
        providerId: entry.providerId,
        operationalIdentity: entry.operationalIdentity,
        callDefaults: entry.callDefaults,
      })));

      const oldFallbackId = oldView.candidates[1]!.providerId;
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'call_selection', outcome: 'selected', provider: 'old-fallback', providerId: oldFallbackId,
      }));
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'call_invocation_started',
        candidates: oldView.candidates.map(entry => ({ name: entry.name, providerId: entry.providerId })),
      }));
      expect(observations).toEqual([expect.objectContaining({
        name: 'old-fallback', model: 'old-fallback-adapter-model', isFallback: true,
      })]);
      const selected = internalsOf(owner).instanceStateStore.state.configurationEvidence.facts
        .find(fact => fact.kind === 'selected');
      expect(selected?.candidate).toEqual({
        providerId: oldFallbackId,
        operationalIdentity: oldView.candidates[1]!.operationalIdentity,
      });
      expect(calls.filter(call => call.provider.startsWith('new-'))).toEqual([]);
    } finally {
      await owner.close();
    }
  });

  it('uses bound maxAttempts and retryDelayMs for retries after reload without remeasuring or switching adapter', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const meterStarted = deferred();
    const releaseMeter = deferred();
    const retryScheduled = deferred<number>();
    const oldCalls: LLMCallOptions[] = [];
    const newCalls: LLMCallOptions[] = [];
    let oldAttempts = 0;
    let meterCalls = 0;
    const emitted: LLMEvent[] = [];
    const oldAdapter: LLMProvider = {
      name: 'retry-old', model: 'retry-old-model',
      prepareInputMeter: async () => {
        meterCalls++;
        meterStarted.resolve();
        await releaseMeter.promise;
        return meter('retry-old');
      },
      call: async options => {
        oldCalls.push(options);
        oldAttempts++;
        if (oldAttempts === 1) throw new LLMNetworkError('retry-old', new Error('temporary old failure'));
        return OK;
      },
    };
    const newAdapter: LLMProvider = {
      name: 'retry-new', model: 'retry-new-model',
      call: async options => { newCalls.push(options); return OK; },
    };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('retry-old', { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.2 }),
      maxAttempts: 2,
      retryDelayMs: BOUND_RETRY_DELAY_MS,
      events: { emit: (event: LLMEvent) => {
        emitted.push(event);
        if (event.type === 'retry_scheduled') retryScheduled.resolve(event.backoffMs);
      } },
      providerFactory: legacyProviderFactory(connection =>
        connection.providerId === 'retry-old' ? oldAdapter : newAdapter),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const pending = owner.call({ messages: [] });
      await meterStarted.promise;
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('retry-new', { timeoutMs: NEW_PRIMARY_TIMEOUT_MS, temperature: 0.9 }),
        maxAttempts: 1,
        retryDelayMs: 1,
      });
      releaseMeter.resolve();
      await expect(retryScheduled.promise).resolves.toBe(BOUND_RETRY_DELAY_MS);
      expect(oldCalls).toHaveLength(1);
      expect(newCalls).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(BOUND_RETRY_DELAY_MS - 1);
      expect(oldCalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBe(OK);

      expect(oldCalls).toHaveLength(2);
      expect(newCalls).toHaveLength(0);
      expect(meterCalls).toBe(1);
      expect(oldCalls[1]).toMatchObject({
        timeoutMs: OLD_PRIMARY_TIMEOUT_MS,
        callDefaults: { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.2 },
      });
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'retry_scheduled', provider: 'retry-old', maxAttempts: 2, backoffMs: BOUND_RETRY_DELAY_MS,
      }));
      const binding = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations[0]!.binding;
      expect(binding).toMatchObject({
        kind: 'bound', viewId: oldView.viewId,
        effective: { maxAttempts: 2, retryDelayMs: BOUND_RETRY_DELAY_MS },
      });
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'call_selection', outcome: 'selected', providerId: oldView.candidates[0]!.providerId,
      }));
    } finally {
      await owner.close();
    }
  });

  it('distinguishes same-name candidates sharing one adapter and delivers each candidate defaults', async () => {
    const calls: LLMCallOptions[] = [];
    const meterOptions: unknown[] = [];
    let callsCount = 0;
    const sharedAdapter: LLMProvider = {
      name: 'shared-adapter', model: 'shared-model',
      prepareInputMeter: async options => { meterOptions.push(options); return meter('shared'); },
      call: async options => {
        calls.push(options);
        callsCount++;
        if (callsCount === 1) throw new LLMAuthError('shared-adapter', 401);
        return OK;
      },
    };
    const emitted: LLMEvent[] = [];
    const owner = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: candidate('shared-primary', { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1 }, 'same-name'),
      fallbacks: [candidate('shared-fallback', { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0 }, 'same-name')],
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: (event: LLMEvent) => { emitted.push(event); } },
      providerFactory: legacyProviderFactory(() => sharedAdapter),
    });
    try {
      const view = internalsOf(owner).providerRuntime.currentView();
      expect(view.candidates[0]!.adapter).toBe(sharedAdapter);
      expect(view.candidates[1]!.adapter).toBe(sharedAdapter);
      expect(view.candidates[0]!.providerId).not.toBe(view.candidates[1]!.providerId);

      await expect(owner.call({ messages: [] })).resolves.toBe(OK);
      expect(calls.map(options => options.callDefaults)).toEqual([
        { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1 },
        { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0 },
      ]);
      expect(calls.map(options => options.timeoutMs)).toEqual([OLD_PRIMARY_TIMEOUT_MS, OLD_FALLBACK_TIMEOUT_MS]);
      expect(meterOptions).toEqual([
        { maxTokens: undefined, temperature: undefined, callDefaults: { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1 } },
        { maxTokens: undefined, temperature: undefined, callDefaults: { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0 } },
      ]);
      const attemptResults = emitted.filter(event => event.type === 'call_attempt_result');
      expect(attemptResults).toEqual([
        expect.objectContaining({
          outcome: 'failure', provider: 'same-name', providerId: view.candidates[0]!.providerId, attemptIndex: 0,
        }),
        expect.objectContaining({
          outcome: 'success', provider: 'same-name', providerId: view.candidates[1]!.providerId, attemptIndex: 1,
        }),
      ]);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'call_selection', outcome: 'selected', provider: 'same-name', providerId: view.candidates[1]!.providerId,
        attemptIndex: 1, providerAttemptId: attemptResults[1]!.providerAttemptId,
      }));
    } finally {
      await owner.close();
    }
  });

  it('exhausts only old candidates and admits the new view on the next public call', async () => {
    const meterStarted = deferred();
    const releaseMeter = deferred();
    const oldCalls: string[] = [];
    const newCalls: string[] = [];
    const emitted: LLMEvent[] = [];
    const oldAdapter = (provider: string, gated = false): LLMProvider => ({
      name: provider, model: `${provider}-model`,
      prepareInputMeter: async () => {
        if (gated) {
          meterStarted.resolve();
          await releaseMeter.promise;
        }
        return meter(provider);
      },
      call: async () => {
        oldCalls.push(provider);
        throw new LLMAuthError(provider, 401, `${provider} exhausted`);
      },
    });
    const newAdapter: LLMProvider = {
      name: 'next-new', model: 'next-new-model',
      call: async () => { newCalls.push('next-new'); return OK; },
    };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: candidate('exhaust-old-primary', { timeoutMs: OLD_PRIMARY_TIMEOUT_MS }),
      fallbacks: [candidate('exhaust-old-fallback', { timeoutMs: OLD_FALLBACK_TIMEOUT_MS })],
      maxAttempts: 3,
      retryDelayMs: 0,
      events: { emit: (event: LLMEvent) => { emitted.push(event); } },
      providerFactory: legacyProviderFactory(connection => {
        if (connection.providerId === 'exhaust-old-primary') return oldAdapter(connection.providerId, true);
        if (connection.providerId === 'exhaust-old-fallback') return oldAdapter(connection.providerId);
        return newAdapter;
      }),
    };
    const owner = new LLMOrchestratorImpl(oldConfig);
    try {
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const pending = owner.call({ messages: [] });
      await meterStarted.promise;
      owner.reloadConfig({
        ...oldConfig,
        primary: candidate('next-new', { timeoutMs: NEW_PRIMARY_TIMEOUT_MS }),
        fallbacks: [],
        maxAttempts: 1,
      });
      const newView = internalsOf(owner).providerRuntime.currentView();
      releaseMeter.resolve();

      const error = await pending.then(() => undefined, reason => reason as LLMAllProvidersFailedError);
      expect(error).toBeInstanceOf(LLMAllProvidersFailedError);
      expect(oldCalls).toEqual(['exhaust-old-primary', 'exhaust-old-fallback']);
      expect(newCalls).toEqual([]);
      expect(error.failures.map(failure => failure.providerId)).toEqual(
        oldView.candidates.map(entry => entry.providerId),
      );
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'call_selection', outcome: 'exhausted',
      }));
      expect(emitted.filter(event => event.type === 'provider_exhausted').map(event =>
        event.type === 'provider_exhausted' ? event.provider : '')).toEqual([
        'exhaust-old-primary', 'exhaust-old-fallback',
      ]);
      expect(providerStatesOf(owner)).toEqual([
        expect.objectContaining({ providerId: newView.candidates[0]!.providerId, status: 'available' }),
      ]);

      await expect(owner.call({ messages: [] })).resolves.toBe(OK);
      expect(newCalls).toEqual(['next-new']);
      expect(oldCalls).toEqual(['exhaust-old-primary', 'exhaust-old-fallback']);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'call_selection', outcome: 'selected', providerId: newView.candidates[0]!.providerId,
      }));
    } finally {
      await owner.close();
    }
  });

  for (const interleaving of ['none', 'reload-after-write', 'reload-before-write'] as const) {
    it(`2265-J-1 public call consumes concurrent fallback health (${interleaving})`, async () => {
      const primaryAStarted = deferred();
      const primaryBStarted = deferred();
      const releasePrimaryA = deferred();
      const releasePrimaryB = deferred();
      const requests: Array<{ invocation: string; provider: string }> = [];
      const newRequests: string[] = [];
      const primary: LLMProvider = {
        name: 'j-call-primary', model: 'j-call-primary-model',
        call: async options => {
          const invocation = String(options?.messages[0]?.content);
          requests.push({ invocation, provider: 'primary' });
          if (invocation === 'A') {
            primaryAStarted.resolve();
            await releasePrimaryA.promise;
          } else {
            primaryBStarted.resolve();
            if (interleaving === 'reload-before-write') await releasePrimaryB.promise;
          }
          throw new LLMNetworkError('j-call-primary', new Error(`${invocation} primary failed`));
        },
      };
      const fallback: LLMProvider = {
        name: 'j-call-fallback', model: 'j-call-fallback-model',
        call: async options => {
          const invocation = String(options?.messages[0]?.content);
          requests.push({ invocation, provider: 'fallback' });
          throw new LLMNetworkError('j-call-fallback', new Error(`${invocation} fallback failed`));
        },
      };
      const replacement: LLMProvider = {
        name: 'j-call-new', model: 'j-call-new-model',
        call: async () => { newRequests.push('new'); return OK; },
      };
      const oldConfig = {
        lifecycle: { mode: 'ephemeral' as const },
        primary: candidate('j-call-primary', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
        fallbacks: [candidate('j-call-fallback', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS })],
        maxAttempts: 1,
        retryDelayMs: 0,
        providerFactory: legacyProviderFactory(connection =>
          connection.providerId === 'j-call-primary' ? primary
            : connection.providerId === 'j-call-fallback' ? fallback : replacement),
      };
      const owner = new LLMOrchestratorImpl(oldConfig);
      let pendingB: Promise<LLMResponse> | undefined;
      try {
        const oldView = internalsOf(owner).providerRuntime.currentView();
        const pendingA = owner.call({ messages: [{ role: 'user', content: 'A' }] });
        await primaryAStarted.promise;
        const aInvocationId = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!.invocationId;
        const reload = () => {
          owner.reloadConfig({
            ...oldConfig,
            primary: candidate('j-call-new', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
            fallbacks: [],
          });
        };

        pendingB = owner.call({ messages: [{ role: 'user', content: 'B' }] });
        await primaryBStarted.promise;
        if (interleaving === 'reload-before-write') {
          reload();
          releasePrimaryB.resolve();
        }
        await expect(pendingB).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
        if (interleaving === 'reload-after-write') reload();
        const writtenSnapshot = internalsOf(owner).recoveryController.snapshot();
        const writtenFallback = interleaving === 'none'
          ? writtenSnapshot.providers.find(provider => provider.providerId === oldView.candidates[1]!.providerId)
          : writtenSnapshot.configurationEvidence.retiredHealth.find(view => view.viewId === oldView.viewId)
            ?.providers.find(provider => provider.providerId === oldView.candidates[1]!.providerId);
        expect(writtenFallback).toMatchObject({ status: 'waiting', retryAt: expect.any(Number) });
        expect(writtenFallback?.retryAt).toBeGreaterThan(Date.now());
        releasePrimaryA.resolve();
        await expect(pendingA).rejects.toBeInstanceOf(LLMAllProvidersFailedError);

        expect(requests.filter(request => request.invocation === 'A')).toEqual([
          { invocation: 'A', provider: 'primary' },
        ]);
        expect(requests.filter(request => request.invocation === 'B')).toEqual([
          { invocation: 'B', provider: 'primary' },
          { invocation: 'B', provider: 'fallback' },
        ]);
        expect(newRequests).toEqual([]);
        const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
        const aBinding = evidence.invocations.find(invocation => invocation.invocationId === aInvocationId);
        expect(aBinding).toMatchObject({
          binding: { kind: 'bound', viewId: oldView.viewId }, terminal: { outcome: 'failed' },
        });
        expect(evidence.facts.filter(fact => fact.invocationId === aInvocationId && fact.kind === 'skipped'))
          .toEqual([expect.objectContaining({
            viewId: oldView.viewId,
            candidate: {
              providerId: oldView.candidates[1]!.providerId,
              operationalIdentity: oldView.candidates[1]!.operationalIdentity,
            },
            healthTarget: { kind: interleaving === 'none' ? 'active' : 'retired' },
            payload: { reason: 'provider_recovery_floor' },
          })]);
      } finally {
        releasePrimaryA.resolve();
        releasePrimaryB.resolve();
        if (pendingB !== undefined) await pendingB.catch(() => undefined);
        await owner.close();
      }
    });
  }

  for (const corruption of ['missing-health', 'operational-identity', 'missing-view'] as const) {
    it(`2265-J-4 public call rejects ${corruption} before any provider request`, async () => {
      const requests: string[] = [];
      const adapter = (name: string): LLMProvider => ({
        name, model: `${name}-model`,
        call: async () => { requests.push(name); return OK; },
      });
      const primary = adapter('j-invalid-primary');
      const fallback = adapter('j-invalid-fallback');
      const owner = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: candidate('j-invalid-primary', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS }),
        fallbacks: [candidate('j-invalid-fallback', { timeoutMs: STEP_J_OWNER_PROVIDER_TIMEOUT_MS })],
        maxAttempts: 1,
        retryDelayMs: 0,
        providerFactory: legacyProviderFactory(connection =>
          connection.providerId === 'j-invalid-primary' ? primary : fallback),
      });
      try {
        const state = internalsOf(owner).instanceStateStore.state;
        if (corruption === 'missing-health') state.providers.splice(0, 1);
        if (corruption === 'operational-identity') {
          state.providers[0]!.operationalIdentity = 'j-conflicting-operation';
          const store = internalsOf(owner).instanceStateStore;
          const snapshot = store.snapshot.bind(store);
          vi.spyOn(store, 'snapshot').mockImplementation(() => {
            const next = snapshot();
            next.providers[0]!.operationalIdentity = 'j-conflicting-operation';
            return next;
          });
        }
        if (corruption === 'missing-view') state.configurationEvidence.views.splice(0);

        const error = await owner.call({ messages: [] }).then(() => undefined, reason => reason as unknown);
        expect(error).toBeDefined();
        if (corruption === 'missing-view') {
          expect(String(error)).toMatch(/AggregateError|missing configuration view evidence/);
        } else {
          expect((error as Error).message).toMatch(/missing or inconsistent health evidence/);
        }
        expect(requests).toEqual([]);
      } finally {
        await owner.close();
      }
    });
  }
});
