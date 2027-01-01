import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import type {
  LLMCallOptions,
  LLMEvent,
  LLMResponse,
  InvocationProviderObservation,
  ConfiguredProviderCandidate,
  LLMOrchestratorConfig,
} from '../../../src/foundation/llm-orchestrator/types.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { internalsOf, providerStatesOf } from './test-internals.js';
import { DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';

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
const OLD_MAX_TOKENS = 111;
const FALLBACK_MAX_TOKENS = 222;
const REQUEST_MAX_TOKENS = 321;
const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorImpl[] = [];

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function providerInput(name: string): ProviderInput {
  return {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
}

function candidate(
  name: string,
  callDefaults: ConfiguredProviderCandidate['callDefaults'] = {},
  displayName = name,
): ConfiguredProviderCandidate {
  return {
    entryId: providerEntryId(name),
    input: providerInput(name),
    callDefaults,
    displayName,
  };
}

function success(text = 'ok'): Response {
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const frames = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const wire = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function httpError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function requestName(input: string | URL | Request): string {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  return new URL(url).hostname.split('.')[0]!;
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function requestMessage(init?: RequestInit): string {
  const body = requestBody(init);
  const content = (body.input as Array<{ content?: unknown }> | undefined)?.[0]?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = content.find(part => typeof part === 'object' && part !== null && 'text' in part);
    return String((text as { text?: unknown } | undefined)?.text ?? '');
  }
  return '';
}

function track(config: LLMOrchestratorConfig): LLMOrchestratorImpl {
  const owner = new LLMOrchestratorImpl(config);
  owners.push(owner);
  return owner;
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('bound call execution', () => {
  // @verifies LLMOrchestrator-VIEW
  it('keeps candidates, effective parameters and final identity on the old view across a fetch-gated reload', async () => {
    const primaryStarted = deferred();
    const releasePrimary = deferred();
    const requests: Array<{ name: string; body: Record<string, unknown>; authorization: string | null }> = [];
    const emitted: LLMEvent[] = [];
    const observations: InvocationProviderObservation[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const name = requestName(input);
      requests.push({
        name,
        body: requestBody(init),
        authorization: new Headers(init?.headers).get('authorization'),
      });
      if (name === 'old-primary') {
        primaryStarted.resolve();
        await releasePrimary.promise;
        return httpError(401, 'old primary rejected');
      }
      return success();
    });
    vi.stubGlobal('fetch', fetchMock);
    const oldPrimaryDefaults = { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1, maxTokens: OLD_MAX_TOKENS };
    const oldFallbackDefaults = { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0, maxTokens: FALLBACK_MAX_TOKENS };
    const oldConfig: LLMOrchestratorConfig = {
      lifecycle: { mode: 'ephemeral' },
      primary: candidate('old-primary', oldPrimaryDefaults),
      fallbacks: [candidate('old-fallback', oldFallbackDefaults)],
      maxAttempts: 2,
      retryDelayMs: INITIAL_RETRY_DELAY_MS,
      events: { emit: event => { emitted.push(event); } },
      providerFactory,
    };
    const owner = track(oldConfig);
    const oldView = internalsOf(owner).providerRuntime.currentView();
    const messages = [{ role: 'user' as const, content: 'bound input' }];
    const onProviderObservation = (fact: InvocationProviderObservation) => { observations.push(fact); };
    const options: LLMCallOptions = {
      messages,
      temperature: 0,
      maxTokens: REQUEST_MAX_TOKENS,
      model: 'explicit-request-model',
      timeoutMs: EXPLICIT_REQUEST_TIMEOUT_MS,
      hardTimeoutMs: REQUEST_HARD_TIMEOUT_MS,
      onProviderObservation,
    };
    const pending = owner.call(options);
    await primaryStarted.promise;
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
    options.temperature = 0.75;
    options.maxTokens = 777;
    options.model = 'mutated-request-model';
    options.timeoutMs = MUTATED_REQUEST_TIMEOUT_MS;
    options.callDefaults = { timeoutMs: MUTATED_CALL_DEFAULT_TIMEOUT_MS, temperature: 0.7 };
    releasePrimary.resolve();

    await expect(pending).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    expect(requests.map(request => request.name)).toEqual(['old-primary', 'old-fallback']);
    expect(requests.map(request => request.body)).toEqual([
      expect.objectContaining({ model: 'gpt-4o-mini', temperature: 0, max_output_tokens: REQUEST_MAX_TOKENS, stream: true }),
      expect.objectContaining({ model: 'gpt-4o-mini', temperature: 0, max_output_tokens: REQUEST_MAX_TOKENS, stream: true }),
    ]);
    expect(requests.map(request => request.authorization)).toEqual([
      'Bearer key-old-primary', 'Bearer key-old-fallback',
    ]);
    expect(boundEffective).toMatchObject({
      maxAttempts: 2,
      retryDelayMs: INITIAL_RETRY_DELAY_MS,
      hardTimeoutMs: REQUEST_HARD_TIMEOUT_MS,
    });
    expect(boundEffective.candidates[0]?.overrides).toEqual({
      model: { kind: 'explicit', value: 'explicit-request-model' },
      timeoutMs: { kind: 'explicit', value: EXPLICIT_REQUEST_TIMEOUT_MS },
      temperature: { kind: 'explicit', value: 0 },
      maxTokens: { kind: 'explicit', value: REQUEST_MAX_TOKENS },
    });
    expect(boundEffective.candidates.map(entry => entry.callDefaults)).toEqual([
      oldPrimaryDefaults, oldFallbackDefaults,
    ]);
    expect(observations).toEqual([expect.objectContaining({
      name: 'old-fallback', model: 'gpt-4o-mini', isFallback: true,
    })]);
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'call_invocation_started',
      candidates: oldView.candidates.map(entry => ({ name: entry.name, providerId: entry.providerId })),
    }));
  });

  // @verifies LLMOrchestrator-VIEW
  it('uses bound maxAttempts and retryDelayMs for retries after reload without switching URL', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const primaryStarted = deferred();
    const releasePrimary = deferred();
    const retryScheduled = deferred<number>();
    const requests: string[] = [];
    const emitted: LLMEvent[] = [];
    let oldAttempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const name = requestName(input);
      requests.push(name);
      if (name === 'retry-old') {
        oldAttempts++;
        if (oldAttempts === 1) {
          primaryStarted.resolve();
          await releasePrimary.promise;
          return httpError(503, 'temporary old failure');
        }
      }
      return success();
    }));
    const oldConfig: LLMOrchestratorConfig = {
      lifecycle: { mode: 'ephemeral' },
      primary: candidate('retry-old', { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.2 }),
      maxAttempts: 2,
      retryDelayMs: BOUND_RETRY_DELAY_MS,
      events: { emit: event => {
        emitted.push(event);
        if (event.type === 'retry_scheduled') retryScheduled.resolve(event.backoffMs);
      } },
      providerFactory,
    };
    const owner = track(oldConfig);
    const oldView = internalsOf(owner).providerRuntime.currentView();
    const pending = owner.call({ messages: [] });
    await primaryStarted.promise;
    owner.reloadConfig({
      ...oldConfig,
      primary: candidate('retry-new', { timeoutMs: NEW_PRIMARY_TIMEOUT_MS, temperature: 0.9 }),
      maxAttempts: 1,
      retryDelayMs: 1,
    });
    releasePrimary.resolve();
    await expect(retryScheduled.promise).resolves.toBe(BOUND_RETRY_DELAY_MS);
    expect(requests).toEqual(['retry-old']);

    await vi.advanceTimersByTimeAsync(BOUND_RETRY_DELAY_MS - 1);
    expect(requests).toEqual(['retry-old']);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeDefined();

    expect(requests).toEqual(['retry-old', 'retry-old']);
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'retry_scheduled', provider: 'retry-old', maxAttempts: 2, backoffMs: BOUND_RETRY_DELAY_MS,
    }));
    const binding = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations[0]!.binding;
    expect(binding).toMatchObject({
      kind: 'bound', viewId: oldView.viewId,
      effective: { maxAttempts: 2, retryDelayMs: BOUND_RETRY_DELAY_MS },
    });
  });

  it('shares one real adapter while preserving per-entry callDefaults', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(requestBody(init));
      calls++;
      return calls === 1 ? httpError(401, 'first rejected') : success();
    }));
    const sharedInput = providerInput('shared');
    const primary = {
      ...candidate('shared-primary', { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1 }, 'same-name'),
      input: sharedInput,
    };
    const fallback = {
      ...candidate('shared-fallback', { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0 }, 'same-name'),
      input: sharedInput,
    };
    const owner = track({
      lifecycle: { mode: 'ephemeral' },
      primary,
      fallbacks: [fallback],
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: () => {} },
      providerFactory,
    });
    const view = internalsOf(owner).providerRuntime.currentView();
    expect(view.candidates[0]!.adapter).toBe(view.candidates[1]!.adapter);
    expect(view.candidates[0]!.providerId).not.toBe(view.candidates[1]!.providerId);

    await expect(owner.call({ messages: [] })).resolves.toBeDefined();
    expect(bodies.map(body => body.temperature)).toEqual([0.1, 0]);
  });

  // @verifies LLMOrchestrator-VIEW
  it('exhausts only old candidates and admits the new view on the next public call', async () => {
    const primaryStarted = deferred();
    const releasePrimary = deferred();
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const name = requestName(input);
      requests.push(name);
      if (name === 'exhaust-old-primary') {
        primaryStarted.resolve();
        await releasePrimary.promise;
      }
      return name === 'next-new' ? success() : httpError(401, `${name} exhausted`);
    }));
    const oldConfig: LLMOrchestratorConfig = {
      lifecycle: { mode: 'ephemeral' },
      primary: candidate('exhaust-old-primary', { timeoutMs: OLD_PRIMARY_TIMEOUT_MS }),
      fallbacks: [candidate('exhaust-old-fallback', { timeoutMs: OLD_FALLBACK_TIMEOUT_MS })],
      maxAttempts: 3,
      retryDelayMs: 0,
      events: { emit: () => {} },
      providerFactory,
    };
    const owner = track(oldConfig);
    const oldView = internalsOf(owner).providerRuntime.currentView();
    const pending = owner.call({ messages: [] });
    await primaryStarted.promise;
    owner.reloadConfig({
      ...oldConfig,
      primary: candidate('next-new', { timeoutMs: NEW_PRIMARY_TIMEOUT_MS }),
      fallbacks: [],
      maxAttempts: 1,
    });
    const newView = internalsOf(owner).providerRuntime.currentView();
    releasePrimary.resolve();

    const error = await pending.then(() => undefined, reason => reason as LLMAllProvidersFailedError);
    expect(error).toBeInstanceOf(LLMAllProvidersFailedError);
    expect(requests).toEqual(['exhaust-old-primary', 'exhaust-old-fallback']);
    expect(error.failures.map(failure => failure.providerId)).toEqual(
      oldView.candidates.map(entry => entry.providerId),
    );
    expect(providerStatesOf(owner)).toEqual([
      expect.objectContaining({ providerId: newView.candidates[0]!.providerId, status: 'available' }),
    ]);

    await expect(owner.call({ messages: [] })).resolves.toBeDefined();
    expect(requests).toEqual(['exhaust-old-primary', 'exhaust-old-fallback', 'next-new']);
  });

  for (const interleaving of ['none', 'reload-after-write', 'reload-before-write'] as const) {
    // @verifies LLMOrchestrator-VIEW
    // @verifies LLMOrchestrator-BREAKER
    it(`public call consumes concurrent fallback health (${interleaving})`, async () => {
      const primaryAStarted = deferred();
      const primaryBStarted = deferred();
      const releasePrimaryA = deferred();
      const releasePrimaryB = deferred();
      const requests: Array<{ invocation: string; provider: string }> = [];
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const invocation = requestMessage(init);
        const provider = requestName(input).includes('fallback') ? 'fallback' : 'primary';
        requests.push({ invocation, provider });
        if (provider === 'primary' && invocation === 'A') {
          primaryAStarted.resolve();
          await releasePrimaryA.promise;
        }
        if (provider === 'primary' && invocation === 'B') {
          primaryBStarted.resolve();
          if (interleaving === 'reload-before-write') await releasePrimaryB.promise;
        }
        return requestName(input) === 'j-call-new' ? success() : httpError(503, `${invocation} failed`);
      }));
      const oldConfig: LLMOrchestratorConfig = {
        lifecycle: { mode: 'ephemeral' },
        primary: candidate('j-call-primary', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS }),
        fallbacks: [candidate('j-call-fallback', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS })],
        maxAttempts: 1,
        retryDelayMs: 0,
        events: { emit: () => {} },
        providerFactory,
      };
      const owner = track(oldConfig);
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const pendingA = owner.call({ messages: [{ role: 'user', content: 'A' }] });
      await primaryAStarted.promise;
      const aInvocationId = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!.invocationId;
      const reload = () => {
        owner.reloadConfig({
          ...oldConfig,
          primary: candidate('j-call-new', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS }),
          fallbacks: [],
        });
      };

      const pendingB = owner.call({ messages: [{ role: 'user', content: 'B' }] });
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
      expect(requests.filter(request => request.provider === 'primary' && request.invocation === '')).toEqual([]);
      const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
      expect(evidence.invocations.find(invocation => invocation.invocationId === aInvocationId)).toMatchObject({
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
    });
  }

  for (const corruption of ['missing-health', 'operational-identity', 'missing-view'] as const) {
    it(`public call rejects ${corruption} before any provider request`, async () => {
      const fetchMock = vi.fn(async () => success());
      vi.stubGlobal('fetch', fetchMock);
      const owner = track({
        lifecycle: { mode: 'ephemeral' },
        primary: candidate('j-invalid-primary', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS }),
        fallbacks: [candidate('j-invalid-fallback', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS })],
        maxAttempts: 1,
        retryDelayMs: 0,
        events: { emit: () => {} },
        providerFactory,
      });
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
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});
