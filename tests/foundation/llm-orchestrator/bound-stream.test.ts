import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type {
  InvocationProviderObservation,
  LLMCallOptions,
  LLMEvent,
  LLMStreamChunk,
  ConfiguredProviderCandidate,
  LLMOrchestratorConfig,
} from '../../../src/foundation/llm-orchestrator/types.js';
import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { internalsOf, providerStatesOf } from './test-internals.js';
import { DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';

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
const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorImpl[] = [];

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function candidate(name: string, callDefaults: ConfiguredProviderCandidate['callDefaults'] = {}): ConfiguredProviderCandidate {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return { entryId: providerEntryId(name), input, callDefaults, displayName: name };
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

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('bound sequential stream execution', () => {
  // @verifies LLMOrchestrator-VIEW
  it('keeps old candidates, frozen defaults, final chunks and observation across two fetch-gated reloads', async () => {
    const primaryStarted = deferred();
    const releasePrimary = deferred();
    const requests: Array<{ name: string; body: Record<string, unknown> }> = [];
    const observations: InvocationProviderObservation[] = [];
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const name = requestName(input);
      requests.push({ name, body: requestBody(init) });
      if (name === 'stream-old-primary') {
        primaryStarted.resolve();
        await releasePrimary.promise;
        return httpError(401, 'old primary rejected');
      }
      return success('old fallback content');
    }));
    const oldPrimaryDefaults = { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.1, maxTokens: 111 };
    const oldFallbackDefaults = { timeoutMs: OLD_FALLBACK_TIMEOUT_MS, temperature: 0, maxTokens: 222 };
    const oldConfig: LLMOrchestratorConfig = {
      lifecycle: { mode: 'ephemeral' },
      primary: candidate('stream-old-primary', oldPrimaryDefaults),
      fallbacks: [candidate('stream-old-fallback', oldFallbackDefaults)],
      maxAttempts: 2,
      retryDelayMs: INITIAL_RETRY_DELAY_MS,
      events: { emit: event => { emitted.push(event); } },
      providerFactory,
    };
    const owner = track(oldConfig);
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
    await primaryStarted.promise;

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
    releasePrimary.resolve();

    const chunks = await pending;
    expect(requests.map(entry => entry.name)).toEqual(['stream-old-primary', 'stream-old-fallback']);
    expect(requests.map(entry => entry.body)).toEqual([
      expect.objectContaining({ model: 'gpt-4o-mini', temperature: 0, max_output_tokens: 321, stream: true }),
      expect.objectContaining({ model: 'gpt-4o-mini', temperature: 0, max_output_tokens: 321, stream: true }),
    ]);
    expect(chunks.filter(chunk => chunk.type === 'provider_failed')).toEqual([
      expect.objectContaining({ provider: 'stream-old-primary', model: 'gpt-4o-mini' }),
    ]);
    expect(chunks.at(-2)).toEqual(expect.objectContaining({ type: 'text_delta', delta: 'old fallback content' }));
    expect(chunks.at(-1)).toMatchObject({ type: 'done' });
    expect(observations).toEqual([expect.objectContaining({
      name: 'stream-old-fallback', model: 'gpt-4o-mini', isFallback: true,
    })]);
    const attemptResults = emitted.filter(event => event.type === 'call_attempt_result');
    expect(attemptResults.map(event => ({
      provider: event.provider, providerId: event.providerId, outcome: event.outcome, attemptIndex: event.attemptIndex,
    }))).toEqual([
      { provider: 'stream-old-primary', providerId: oldView.candidates[0]!.providerId, outcome: 'failure', attemptIndex: 0 },
      { provider: 'stream-old-fallback', providerId: oldView.candidates[1]!.providerId, outcome: 'success', attemptIndex: 1 },
    ]);
    const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
    expect(evidence.invocations.at(-1)).toMatchObject({
      binding: { kind: 'bound', viewId: oldView.viewId }, terminal: { outcome: 'completed' },
    });
  });

  // @verifies LLMOrchestrator-VIEW
  it('binds a lazy iterator at its first next, not at iterator creation', async () => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      requests.push(requestName(input));
      return success('lazy content');
    }));
    const oldConfig: LLMOrchestratorConfig = {
      lifecycle: { mode: 'ephemeral' },
      primary: candidate('lazy-old'),
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: () => {} },
      providerFactory,
    };
    const owner = track(oldConfig);
    const oldView = internalsOf(owner).providerRuntime.currentView();
    const lazy = owner.stream({ messages: [] });
    expect(requests).toEqual([]);
    expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations).toHaveLength(0);

    owner.reloadConfig({ ...oldConfig, primary: candidate('lazy-new') });
    const newView = internalsOf(owner).providerRuntime.currentView();
    expect(newView.viewId).not.toBe(oldView.viewId);
    const chunks = await drain(lazy);

    expect(requests).toEqual(['lazy-new']);
    expect(chunks.map(chunk => chunk.type)).toEqual(['text_delta', 'done']);
    expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations[0]).toMatchObject({
      binding: { kind: 'bound', viewId: newView.viewId }, terminal: { outcome: 'completed' },
    });
  });

  // @verifies LLMOrchestrator-VIEW
  it('uses bound maxAttempts and retryDelayMs after reload without switching adapter URL', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const primaryStarted = deferred();
    const releasePrimary = deferred();
    const retryScheduled = deferred<number>();
    const requests: string[] = [];
    let oldAttempts = 0;
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const name = requestName(input);
      requests.push(name);
      if (name === 'stream-retry-old') {
        oldAttempts++;
        if (oldAttempts === 1) {
          primaryStarted.resolve();
          await releasePrimary.promise;
          return httpError(503, 'temporary old stream failure');
        }
      }
      return success('old retry succeeded');
    }));
    const oldConfig: LLMOrchestratorConfig = {
      lifecycle: { mode: 'ephemeral' },
      primary: candidate('stream-retry-old', { timeoutMs: OLD_PRIMARY_TIMEOUT_MS, temperature: 0.2 }),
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
    const pending = drain(owner.stream({ messages: [] }));
    await primaryStarted.promise;
    owner.reloadConfig({
      ...oldConfig,
      primary: candidate('stream-retry-new', { timeoutMs: NEW_PRIMARY_TIMEOUT_MS, temperature: 0.9 }),
      maxAttempts: 1,
      retryDelayMs: 1,
    });
    releasePrimary.resolve();

    await expect(retryScheduled.promise).resolves.toBe(BOUND_RETRY_DELAY_MS);
    expect(requests).toEqual(['stream-retry-old']);
    await vi.advanceTimersByTimeAsync(BOUND_RETRY_DELAY_MS - 1);
    expect(requests).toEqual(['stream-retry-old']);
    await vi.advanceTimersByTimeAsync(1);
    const chunks = await pending;

    expect(requests).toEqual(['stream-retry-old', 'stream-retry-old']);
    expect(chunks.map(chunk => chunk.type)).toEqual(['text_delta', 'done']);
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'retry_scheduled', provider: 'stream-retry-old', maxAttempts: 2, backoffMs: BOUND_RETRY_DELAY_MS,
    }));
    expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations[0]!.binding).toMatchObject({
      kind: 'bound', viewId: oldView.viewId, effective: { maxAttempts: 2, retryDelayMs: BOUND_RETRY_DELAY_MS },
    });
  });

  for (const interleaving of ['none', 'reload-after-write', 'reload-before-write'] as const) {
    // @verifies LLMOrchestrator-VIEW
    it(`sequential stream consumes concurrent fallback waiting (${interleaving})`, async () => {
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
        return requestName(input) === 'j-stream-new' ? success() : httpError(503, `${invocation} failed`);
      }));
      const oldConfig: LLMOrchestratorConfig = {
        lifecycle: { mode: 'ephemeral' },
        primary: candidate('j-stream-primary', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS }),
        fallbacks: [candidate('j-stream-fallback', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS })],
        maxAttempts: 1,
        retryDelayMs: 0,
        events: { emit: () => {} },
        providerFactory,
      };
      const owner = track(oldConfig);
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const pendingA = settle(owner.stream({ messages: [{ role: 'user', content: 'A' }] }));
      await primaryAStarted.promise;
      const aInvocationId = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!.invocationId;
      const reload = () => {
        owner.reloadConfig({
          ...oldConfig,
          primary: candidate('j-stream-new', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS }),
          fallbacks: [],
        });
      };

      const pendingB = settle(owner.stream({ messages: [{ role: 'user', content: 'B' }] }));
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
    });
  }

  // @verifies LLMOrchestrator-VIEW
  it('inherits real fallback waiting across reload and allows a fallback cleared by another public stream', async () => {
    const primaryAStarted = deferred();
    const releasePrimaryA = deferred();
    const requests: Array<{ invocation: string; provider: string }> = [];
    let fallbackRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const name = requestName(input);
      const invocation = requestMessage(init);
      const provider = name.includes('fallback') ? 'fallback' : 'primary';
      requests.push({ invocation, provider });
      if (provider === 'fallback') {
        fallbackRequests++;
        return fallbackRequests === 1 ? httpError(503, 'fallback initially waiting') : success(`${invocation} fallback succeeded`);
      }
      if (invocation === 'A') {
        primaryAStarted.resolve();
        await releasePrimaryA.promise;
      }
      return httpError(503, `${invocation} primary failed`);
    }));
    const fallback = candidate('j-clear-fallback', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS });
    const initialConfig: LLMOrchestratorConfig = {
      lifecycle: { mode: 'ephemeral' },
      primary: fallback,
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: () => {} },
      providerFactory,
    };
    const owner = track(initialConfig);
    expect((await settle(owner.stream({ messages: [] }))).error).toBeInstanceOf(LLMAllProvidersFailedError);
    expect(providerStatesOf(owner)[0]).toMatchObject({ status: 'waiting', retryAt: expect.any(Number) });

    owner.reloadConfig({
      ...initialConfig,
      primary: candidate('j-clear-primary', { timeoutMs: DEFAULT_LLM_TIMEOUT_MS }),
      fallbacks: [fallback],
    });
    expect(providerStatesOf(owner)[1]).toMatchObject({ status: 'waiting', retryAt: expect.any(Number) });
    const oldView = internalsOf(owner).providerRuntime.currentView();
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
      { invocation: '', provider: 'fallback' },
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
    expect(providerStatesOf(owner)[1]).toMatchObject({ status: 'available', retryAt: undefined });
  });
});
