import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMAllProvidersFailedError, LLMRecoveryWaitRequiredError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import {
  DEFAULT_LLM_IDLE_TIMEOUT_MS,
  DEFAULT_LLM_TIMEOUT_MS,
  DEFAULT_RESET_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS,
  LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
} from '../../../src/foundation/llm-orchestrator/defaults.js';
import type { LLMEvent, LLMResponse } from '../../../src/foundation/llm-orchestrator/types.js';
import type { LLMStreamChunk } from '../../../src/foundation/llm-orchestrator/index.js';
import type { LLMOrchestratorOwner } from '../../../src/foundation/llm-orchestrator/recovery.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import { describeProviderInput, type ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { lastSuccessProviderOf, pauseAutonomousProbe, providerStatesOf, replaceProviderStates } from './test-internals.js';

type ProviderAdapter = llmProviderCall.ProviderAdapter;
type ProviderStreamChunk = llmProviderCall.ProviderStreamChunk;
const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };
const MID_STREAM_ERROR_DELAY_MS = 0;
const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorOwner[] = [];

function candidate(name: string, protocol: ProviderInput['protocol'] = 'openai-responses', model = 'gpt-4o-mini') {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`, model, protocol,
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return {
    entryId: providerEntryId(name), input,
    callDefaults: { temperature: 0, timeoutMs: DEFAULT_LLM_TIMEOUT_MS }, displayName: name,
  };
}

function outputItem(text: string) {
  return {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function responseFrames(text: string, complete = true): unknown[] {
  const item = outputItem(text);
  const frames: unknown[] = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
  ];
  if (complete) frames.push({
    type: 'response.completed', response: {
      id: 'r_1', status: 'completed', output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  });
  return frames;
}

function sse(frames: unknown[]): Response {
  const wire = frames.map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function doneOnly(): Response {
  return sse([
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } },
  ]);
}

function httpError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status, headers: { 'content-type': 'application/json' },
  });
}

function thinkingResponse(): Response {
  const frames = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-test', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoning' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return sse(frames);
}

function toolResponse(): Response {
  return sse([
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'tool-1', id: 'fc_1', name: 'read', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{}' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'tool-1', id: 'fc_1', name: 'read', arguments: '{}' } },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [{ type: 'function_call', call_id: 'tool-1', id: 'fc_1', name: 'read', arguments: '{}' }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]);
}

function hangingResponse(init?: { signal?: AbortSignal }): Response {
  const prefix = responseFrames('first', false).slice(0, 4)
    .map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
      controller.enqueue(new TextEncoder().encode(prefix));
    },
    pull() { /* wait for cancellation */ },
  }, { highWaterMark: 0 });
  init?.signal?.addEventListener('abort', () => source.error(init.signal!.reason), { once: true });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeOwner(names: string[], maxAttempts = 1) {
  const emitted: LLMEvent[] = [];
  const owner = new LLMOrchestratorImpl({
    lifecycle: { mode: 'ephemeral' },
    primary: candidate(names[0]!),
    fallbacks: names.slice(1).map(name => candidate(name)),
    maxAttempts,
    retryDelayMs: 0,
    events: { emit: event => { emitted.push(event); } },
    circuitBreaker: { failureThreshold: 3, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
    providerFactory,
  });
  owners.push(owner);
  return { owner, emitted };
}

function providerState(owner: LLMOrchestratorImpl, index: number) {
  const providerId = owner.getProviderIdentities()[index];
  return providerStatesOf(owner).find(state => state.providerId === providerId);
}

async function collect(owner: LLMOrchestratorOwner, options: Parameters<LLMOrchestratorOwner['stream']>[0] = CALL) {
  const chunks: LLMStreamChunk[] = [];
  for await (const chunk of owner.stream(options)) chunks.push(chunk);
  return chunks;
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('real provider retry, recovery and switching', () => {
  // @verifies LLMOrchestrator-ABORT
  it('pre-aborted call preserves the user reason and sends no fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { owner } = makeOwner(['primary', 'fallback']);
    const ctrl = new AbortController();
    ctrl.abort({ type: 'user' });
    await expect(owner.call({ ...CALL, signal: ctrl.signal })).rejects.toMatchObject({
      name: 'AbortError', cause: { type: 'user' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // @verifies LLMOrchestrator-SWITCH
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('a naturally waiting primary is skipped on the next call and fallback success is recorded', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('primary.test') ? httpError(503, 'primary down') : sse(responseFrames('fallback ok')));
    vi.stubGlobal('fetch', fetchMock);
    const { owner } = makeOwner(['primary', 'fallback']);
    await expect(owner.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'fallback ok' }] });
    await expect(owner.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'fallback ok' }] });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.slice(2).map(call => String(call[0])).join('')).toContain('fallback.test');
    expect(providerState(owner, 0)).toMatchObject({ status: 'waiting', consecutiveFailures: 1 });
  });

  // @verifies LLMOrchestrator-SWITCH
  it('announces the fallback actually attempted after filtering a waiting primary', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(responseFrames('fallback ok'))));
    const { owner, emitted } = makeOwner(['primary', 'fallback']);
    forcePrimaryWaiting(owner);
    await expect(owner.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'fallback ok' }] });
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'call_attempt_result', provider: 'primary', outcome: 'skipped', reason: 'provider_recovery_floor',
    }));
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'fallback_switched', from: 'primary', to: 'fallback', reason: 'primary_breaker_open',
    }));
  });

  // @verifies LLMOrchestrator-SWITCH
  it('three-candidate stream switch reports the actual failed intermediate provider', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('primary.test')) return httpError(503, 'primary down');
      if (url.includes('fb1.test')) return httpError(503, 'fb1 down');
      return sse(responseFrames('fb2 ok'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { owner, emitted } = makeOwner(['primary', 'fb1', 'fb2']);
    const chunks = await collect(owner);

    expect(chunks).toContainEqual({ type: 'text_delta', delta: 'fb2 ok' });
    const switches = emitted.filter(event => event.type === 'fallback_switched');
    expect(switches.at(-1)).toMatchObject({ from: 'fb1', to: 'fb2' });
    expect(switches.filter(event => event.to === 'fb2')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // @verifies LLMOrchestrator-RETRY
  it('real permanent 401 makes one request and records permanent health', async () => {
    const fetchMock = vi.fn(async () => httpError(401, 'invalid api key'));
    vi.stubGlobal('fetch', fetchMock);
    const { owner } = makeOwner(['primary'], 3);
    await expect(owner.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(providerState(owner, 0)).toMatchObject({
      status: 'waiting', consecutiveFailures: 1, lastError: { class: 'permanent' },
    });
  });

  // @verifies LLMOrchestrator-RETRY
  it.each([402, 429])('real quota HTTP %s makes one request and records quota health', async status => {
    const fetchMock = vi.fn(async () => httpError(status, 'AccountQuotaExceeded: usage limit reached'));
    vi.stubGlobal('fetch', fetchMock);
    const { owner } = makeOwner(['primary'], 3);
    await expect(owner.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(providerState(owner, 0)).toMatchObject({
      status: 'waiting', consecutiveFailures: 1, lastError: { class: 'quota' },
    });
  });

  // @verifies LLMOrchestrator-RETRY
  it('waiting provider admits a real request at retryAt and recovers available', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(httpError(503, 'temporary outage'))
      .mockResolvedValueOnce(sse(responseFrames('recovered')));
    vi.stubGlobal('fetch', fetchMock);
    const { owner } = makeOwner(['primary']);
    await expect(owner.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    pauseAutonomousProbe(owner);
    await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS - 1);
    await expect(owner.call(CALL)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(owner.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'recovered' }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(providerState(owner, 0)).toMatchObject({ status: 'available' });
    expect(providerState(owner, 0)?.consecutiveFailures ?? 0).toBe(0);
  });

  // @verifies LLMOrchestrator-RETRY
  it('quota wait admits no implicit request and one fresh intervention request', async () => {
    const fetchMock = vi.fn(async () => httpError(402, 'AccountQuotaExceeded'));
    vi.stubGlobal('fetch', fetchMock);
    const { owner } = makeOwner(['primary']);
    await expect(owner.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    await expect(owner.call(CALL)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(owner.call({ ...CALL, recoveryFacts: { interventionIds: ['retry-quota'] } })).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('real SDK stream contracts', () => {
  // @verifies LLMOrchestrator-STREAM
  // @verifies LLMOrchestrator-EVIDENCE
  it('completes a thinking-only Anthropic stream and preserves its signature', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => thinkingResponse()));
    const emitted: LLMEvent[] = [];
    const owner = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' }, primary: candidate('primary', 'anthropic', 'claude-test'),
      maxAttempts: 1, retryDelayMs: 0, events: { emit: event => { emitted.push(event); } }, providerFactory,
    });
    owners.push(owner);
    const chunks = await collect(owner);
    expect(chunks.slice(0, 2)).toEqual([
      { type: 'thinking_delta', delta: 'reasoning' },
      { type: 'thinking_signature', signature: 'signed' },
    ]);
    expect(chunks[2]).toMatchObject({ type: 'done', stopReason: 'end_turn' });
    expect(providerState(owner, 0)).toMatchObject({ status: 'available' });
    expect(providerState(owner, 0)?.consecutiveFailures ?? 0).toBe(0);
    expect(lastSuccessProviderOf(owner)).toMatchObject({ name: 'primary', generation: 0 });
  });

  // @verifies LLMOrchestrator-STREAM
  it('keeps a real Responses tool-use stream as valid content', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => toolResponse()));
    const { owner } = makeOwner(['primary']);
    const chunks = await collect(owner);
    expect(chunks.map(chunk => chunk.type)).toEqual(['tool_use_start', 'tool_use_delta', 'done']);
    expect(chunks.some(chunk => chunk.type === 'reset' || chunk.type === 'provider_failed')).toBe(false);
  });

  // @verifies LLMOrchestrator-STREAM
  // @verifies LLMOrchestrator-STREAM-RESET
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('done-only empty completion emits reset and provider failure before real fallback content', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('primary.test') ? doneOnly() : sse(responseFrames('fallback content')));
    vi.stubGlobal('fetch', fetchMock);
    const { owner, emitted } = makeOwner(['primary', 'fallback']);
    const chunks = await collect(owner);

    const resetIndex = chunks.findIndex(chunk => chunk.type === 'reset');
    const failedIndex = chunks.findIndex(chunk => chunk.type === 'provider_failed');
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    expect(failedIndex).toBeGreaterThan(resetIndex);
    expect(chunks).toContainEqual({ type: 'text_delta', delta: 'fallback content' });
    expect(providerState(owner, 0)).toMatchObject({ status: 'waiting', consecutiveFailures: 1 });
    expect(emitted.some(event => event.type === 'fallback_switched')).toBe(true);
  });

  // @verifies LLMOrchestrator-STREAM
  // @verifies LLMOrchestrator-STREAM-RESET
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it.each(['eof', 'disconnect'] as const)('partial real stream %s yields reset before provider_failed and records failure', async mode => {
    const partial = sse(responseFrames('partial', false));
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (!String(input).includes('primary.test')) return sse(responseFrames('fallback'));
      if (mode === 'eof') return partial;
      const encoder = new TextEncoder();
      const wire = await partial.clone().text();
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(wire));
          setTimeout(() => controller.error(new Error('mid-stream disconnect')), MID_STREAM_ERROR_DELAY_MS);
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { owner } = makeOwner(['primary', 'fallback']);
    const chunks = await collect(owner);

    const resetIndex = chunks.findIndex(chunk => chunk.type === 'reset');
    const failedIndex = chunks.findIndex(chunk => chunk.type === 'provider_failed');
    expect(resetIndex).toBeGreaterThan(0);
    expect(failedIndex).toBeGreaterThan(resetIndex);
    expect(chunks).toContainEqual({ type: 'text_delta', delta: 'fallback' });
    expect(providerState(owner, 0)).toMatchObject({ status: 'waiting', consecutiveFailures: 1 });
  });

  // @verifies LLMOrchestrator-ABORT
  it('external cancellation after real content does not retry or switch fallback', async () => {
    let fallbackCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      if (String(input).includes('fallback.test')) {
        fallbackCalls++;
        return sse(responseFrames('fallback'));
      }
      return hangingResponse(init);
    }));
    const { owner } = makeOwner(['primary', 'fallback']);
    const ctrl = new AbortController();
    const iterator = owner.stream({ ...CALL, signal: ctrl.signal });
    expect(await iterator.next()).toMatchObject({ done: false, value: { type: 'text_delta', delta: 'first' } });
    ctrl.abort({ type: 'user' });
    await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError', cause: { type: 'user' } });
    expect(fallbackCalls).toBe(0);
    expect(providerState(owner, 0)).toMatchObject({ status: 'available' });
    expect(providerState(owner, 0)?.consecutiveFailures ?? 0).toBe(0);
  });

  // @verifies LLMOrchestrator-ABORT
  it('user abort during a real idle probe preserves AbortError and reason', async () => {
    vi.useFakeTimers();
    let probeEntered!: () => void;
    const probe = new Promise<void>(resolve => { probeEntered = resolve; });
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      requests++;
      if (requests === 2) probeEntered();
      return hangingResponse(init);
    }));
    const { owner } = makeOwner(['primary']);
    const ctrl = new AbortController();
    const run = (async () => {
      await collect(owner, {
        ...CALL, signal: ctrl.signal,
        streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
        streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS,
      });
    })().catch(error => error as Error);

    await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
    await probe;
    ctrl.abort({ type: 'user' });
    const caught = await run;
    expect(caught).toMatchObject({ name: 'AbortError', cause: { type: 'user' } });
  });
});

function createMockProvider(name: string, chunks: ProviderStreamChunk[], error?: Error): ProviderAdapter {
  return {
    name, model: 'mock-model',
    async call() { return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }; },
    async *stream() {
      for (const chunk of chunks) yield chunk;
      if (error) throw error;
    },
  };
}

function createHedgeOwner(primary: ProviderAdapter, fallback: ProviderAdapter) {
  const emitted: LLMEvent[] = [];
  const owner = new LLMOrchestratorImpl({
    lifecycle: { mode: 'ephemeral' },
    primary: candidate('primary'), fallbacks: [candidate('fallback')],
    maxAttempts: 1, retryDelayMs: 0,
    events: { emit: event => { emitted.push(event); } },
    providerFactory: {
      create: input => ({
        descriptor: describeProviderInput(input),
        provider: input.baseUrl.includes('fallback.test') ? fallback : primary,
      }),
    },
  });
  owners.push(owner);
  return { owner, emitted };
}

function forcePrimaryWaiting(owner: LLMOrchestratorImpl) {
  const primaryId = owner.getProviderIdentities()[0]!;
  replaceProviderStates(owner, providerStatesOf(owner).map(state => state.providerId === primaryId ? {
    ...state, status: 'waiting' as const, retryAt: Date.now() + 60_000,
    lastError: { class: 'transient' as const, at: Date.now(), message: 'forced transient failure' },
    consecutiveFailures: 1,
  } : state));
}

describe('hedge regressions', () => {
  it('hedge A-win drain without done emits reset and provider_failed', async () => {
    const primary = createMockProvider('primary', [{ type: 'text_delta', delta: 'hello' }]);
    const fallback = createMockProvider('fallback', []);
    fallback.call = async (options?: { signal?: AbortSignal }) => {
      await new Promise<void>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
      return { content: [{ type: 'text' as const, text: 'late fallback' }], stop_reason: 'end_turn' as const };
    };
    const { owner } = createHedgeOwner(primary, fallback);
    forcePrimaryWaiting(owner);
    const before = providerState(owner, 0)?.consecutiveFailures ?? 0;
    const chunks: LLMStreamChunk[] = [];
    let caught: unknown;
    await (async () => { for await (const chunk of owner.stream(CALL)) chunks.push(chunk); })().catch(error => { caught = error; });
    expect(chunks.some(chunk => chunk.type === 'reset')).toBe(true);
    expect(chunks.some(chunk => chunk.type === 'provider_failed')).toBe(true);
    expect(caught).toBeDefined();
    expect(providerState(owner, 0)).toMatchObject({ status: 'waiting', consecutiveFailures: before + 1 });
  });

  it('hedge B-all-failed A-wins drain error emits reset and records provider failure', async () => {
    const primary = createMockProvider('primary', [{ type: 'text_delta', delta: 'hello' }], new LLMNetworkError('primary', new Error('ECONNRESET')));
    const fallback = createMockProvider('fallback', [], new LLMNetworkError('fallback', new Error('ECONNREFUSED')));
    fallback.call = async () => { throw new LLMNetworkError('fallback', new Error('ECONNREFUSED')); };
    const { owner, emitted } = createHedgeOwner(primary, fallback);
    forcePrimaryWaiting(owner);
    const before = providerState(owner, 0)?.consecutiveFailures ?? 0;
    const chunks: LLMStreamChunk[] = [];
    let caught: unknown;
    await (async () => { for await (const chunk of owner.stream(CALL)) chunks.push(chunk); })().catch(error => { caught = error; });
    expect(chunks.some(chunk => chunk.type === 'reset')).toBe(true);
    expect(emitted.some(event => event.type === 'hedge_primary_post_first_chunk_failure')).toBe(true);
    expect(caught).toBeDefined();
    expect(providerState(owner, 0)).toMatchObject({ status: 'waiting', consecutiveFailures: before + 1 });
  });
});
