import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type {
  LLMEventSink,
  LLMEvent,
  LLMStreamChunk,
} from '../../../src/foundation/llm-orchestrator/types.js';
import { LLM_PROVIDER_SELECTION_TTL_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { providerStatesOf, lastSuccessProviderOf } from './test-internals.js';

const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorImpl[] = [];

function candidate(name: string, displayName = name) {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return { entryId: providerEntryId(name), input, callDefaults: {}, displayName };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function outputItem(text: string) {
  return {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function frames(text: string, complete: boolean): unknown[] {
  const item = outputItem(text);
  const initial: unknown[] = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
  ];
  if (!complete) return initial;
  return [
    ...initial,
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
}

function wire(frame: unknown): Uint8Array {
  const value = frame as { type: string };
  return new TextEncoder().encode(`event: ${value.type}\ndata: ${JSON.stringify(frame)}\n\n`);
}

function success(text = 'ok'): Response {
  const all = frames(text, true);
  return new Response(all.map(frame => String.fromCharCode(...wire(frame))).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function controlledSuccess(text: string, release: Promise<void>): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames(text, false)) controller.enqueue(wire(frame));
      void release.then(() => {
        for (const frame of frames(text, true).slice(4)) controller.enqueue(wire(frame));
        controller.close();
      });
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function unavailable(): Response {
  return new Response(JSON.stringify({ error: { message: 'offline' } }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
}

function requestName(input: string | URL | Request): string {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  return new URL(url).hostname.split('.')[0]!;
}

function buildOrchestrator(primary: string, fallbacks: string[], displayNames?: Map<string, string>) {
  const emitted: LLMEvent[] = [];
  const sink: LLMEventSink = { emit(event) { emitted.push(event); } };
  const orchestrator = new LLMOrchestratorImpl({
    lifecycle: { mode: 'ephemeral' },
    primary: candidate(primary, displayNames?.get(primary)),
    fallbacks: fallbacks.map(name => candidate(name, displayNames?.get(name))),
    maxAttempts: 1,
    retryDelayMs: 0,
    events: sink,
    providerFactory,
  });
  owners.push(orchestrator);
  return { orchestrator, emitted };
}

async function drain(stream: AsyncIterableIterator<LLMStreamChunk>): Promise<LLMStreamChunk[]> {
  const chunks: LLMStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('getProviderInfo streaming summary', () => {
  // @verifies LLMOrchestrator-STICKY
  it('keeps the primary summary during its first streamed delta', async () => {
    const release = deferred();
    vi.stubGlobal('fetch', vi.fn(async () => controlledSuccess('first', release.promise)));
    const { orchestrator } = buildOrchestrator('primary', []);

    expect(orchestrator.getProviderInfo()).toEqual({ name: 'primary', model: 'gpt-4o-mini', isFallback: false });
    const gen = orchestrator.stream({ messages: [] });
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(orchestrator.getProviderInfo()).toEqual({ name: 'primary', model: 'gpt-4o-mini', isFallback: false });

    release.resolve();
    await drain(gen);
  });

  // @verifies LLMOrchestrator-STICKY
  it('derives the completed primary summary and exact cache TTL from success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => success('x')));
    const { orchestrator } = buildOrchestrator('primary', []);

    await drain(orchestrator.stream({ messages: [] }));

    expect(orchestrator.getProviderInfo()).toEqual({ name: 'primary', model: 'gpt-4o-mini', isFallback: false });
    const successState = providerStatesOf(orchestrator).find(
      state => state.providerId === orchestrator.getProviderIdentities()[0],
    )!;
    expect(successState).toMatchObject({
      status: 'available', consecutiveFailures: 0,
      lastSuccessAt: expect.any(Number), cacheValidUntil: expect.any(Number),
    });
    expect(successState.cacheValidUntil! - successState.lastSuccessAt!).toBe(LLM_PROVIDER_SELECTION_TTL_MS);
  });

  // @verifies LLMOrchestrator-STICKY
  it('notifies fallback observation immediately but refreshes the instance summary only after done', async () => {
    const release = deferred();
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const name = requestName(input);
      requests.push(name);
      return name === 'primary' ? unavailable() : controlledSuccess('fb-first', release.promise);
    }));
    const { orchestrator } = buildOrchestrator('primary', ['fallback']);
    const observations: Array<{ name: string; model: string; isFallback: boolean }> = [];

    const gen = orchestrator.withProviderObserver(fact => { observations.push(fact); }).stream({ messages: [] });
    let firstContentChunk: LLMStreamChunk | undefined;
    while (firstContentChunk === undefined) {
      const { value, done } = await gen.next();
      if (done) break;
      if (value.type !== 'provider_failed' && value.type !== 'reset') firstContentChunk = value;
    }
    expect(firstContentChunk).toMatchObject({ type: 'text_delta', delta: 'fb-first' });
    expect(observations).toEqual([
      expect.objectContaining({ name: 'fallback', model: 'gpt-4o-mini', isFallback: true }),
    ]);
    expect(orchestrator.getProviderInfo()).toEqual({ name: 'primary', model: 'gpt-4o-mini', isFallback: false });
    expect(lastSuccessProviderOf(orchestrator)).toBeNull();

    release.resolve();
    await drain(gen);
    expect(requests).toEqual(['primary', 'fallback']);
    expect(orchestrator.getProviderInfo()).toEqual({ name: 'fallback', model: 'gpt-4o-mini', isFallback: true });
  });

  it('returns the primary default summary after all streams fail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => unavailable()));
    const { orchestrator } = buildOrchestrator('primary', ['fallback']);

    expect(orchestrator.getProviderInfo()).toEqual({ name: 'primary', model: 'gpt-4o-mini', isFallback: false });
    await expect(drain(orchestrator.stream({ messages: [] }))).rejects.toThrow();
    expect(orchestrator.getProviderInfo()).toEqual({ name: 'primary', model: 'gpt-4o-mini', isFallback: false });
  });
});

describe('last-success provider identity', () => {
  // @verifies LLMOrchestrator-STICKY
  it('keeps same-display-name fallback sticky by providerId', async () => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const name = requestName(input);
      requests.push(name);
      return name === 'second' ? success() : unavailable();
    }));
    const { orchestrator } = buildOrchestrator(
      'primary', ['first', 'second'], new Map([['first', 'same-name'], ['second', 'same-name']]),
    );

    await orchestrator.call({ messages: [] });
    const secondProviderId = orchestrator.getProviderIdentities()[2];
    expect(lastSuccessProviderOf(orchestrator).providerId).toBe(secondProviderId);
    expect(providerStatesOf(orchestrator)).toContainEqual(expect.objectContaining({
      providerId: secondProviderId,
      status: 'available',
      lastSuccessAt: expect.any(Number),
      cacheValidUntil: expect.any(Number),
    }));
    expect(orchestrator.getProviderInfo()).toEqual({ name: 'same-name', model: 'gpt-4o-mini', isFallback: true });

    await orchestrator.call({ messages: [] });
    expect(requests).toEqual(['primary', 'first', 'second', 'second']);
  });
});
