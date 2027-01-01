import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../src/foundation/llm-orchestrator/orchestrator.js';
import type { LLMEvent } from '../../src/foundation/llm-orchestrator/types.js';
import type { LLMStreamChunk } from '../../src/foundation/llm-orchestrator/index.js';
import type { LLMOrchestratorOwner } from '../../src/foundation/llm-orchestrator/recovery.js';
import {
  DEFAULT_LLM_IDLE_TIMEOUT_MS,
  DEFAULT_LLM_TIMEOUT_MS,
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS,
  LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
} from '../../src/foundation/llm-orchestrator/defaults.js';
import { LLMAllProvidersFailedError, LLMRecoveryWaitRequiredError } from '../../src/foundation/llm-orchestrator/errors.js';
import { createProviderInputFactory } from '../../src/foundation/llm-provider/provider-factory.js';
import { describeProviderInput, type ProviderInput } from '../../src/foundation/llm-provider/provider-connection.js';
import { LLMError, LLMTimeoutError } from '../../src/foundation/llm-provider/errors.js';
import { providerEntryId } from './llm-orchestrator/provider-test-fixtures.js';
import { pauseAutonomousProbe, providerStatesOf } from './llm-orchestrator/test-internals.js';

const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };
const T0 = Date.parse('2026-11-04T00:00:00.000Z');
const CONTEXT_INPUT_TOKENS = 200_000;
const MID_STREAM_ERROR_DELAY_MS = 0;
const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorOwner[] = [];

function candidate(name: string, model = 'gpt-4o-mini') {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`, model, protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return {
    entryId: providerEntryId(name), input,
    callDefaults: { temperature: 0, timeoutMs: DEFAULT_LLM_TIMEOUT_MS }, displayName: name,
  };
}

function responseFrames(textParts: string[], inputTokens = 1): unknown[] {
  const text = textParts.join('');
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const frames: unknown[] = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    ...textParts.map(delta => ({ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta })),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: inputTokens, output_tokens: 1, total_tokens: inputTokens + 1 } } },
  ];
  return frames;
}

function wire(frames: unknown[]): string {
  return frames.map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
}

function success(text = 'ok', inputTokens = 1): Response {
  return new Response(wire(responseFrames([text], inputTokens)), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });
}

function httpError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status, headers: { 'content-type': 'application/json' },
  });
}

function disconnectedResponse(text: string): Response {
  const prefix = wire(responseFrames([text]).slice(0, -1));
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(prefix));
      setTimeout(() => controller.error(new Error('mid-stream disconnect')), MID_STREAM_ERROR_DELAY_MS);
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function hangingResponse(init?: { signal?: AbortSignal }): Response {
  const prefix = wire(responseFrames(['first']).slice(0, 4));
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
      controller.enqueue(new TextEncoder().encode(prefix));
    },
    pull() { /* hold the response open until abort */ },
  }, { highWaterMark: 0 });
  init?.signal?.addEventListener('abort', () => source.error(init.signal!.reason), { once: true });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function pendingResponse(init?: { signal?: AbortSignal }): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (init?.signal?.aborted) {
      abort();
      return;
    }
    init?.signal?.addEventListener('abort', abort, { once: true });
  });
}

function makeOwner(names: string[], options: { maxAttempts?: number; retryDelayMs?: number; events?: LLMEvent[] } = {}) {
  const owner = new LLMOrchestratorImpl({
    lifecycle: { mode: 'ephemeral' },
    primary: candidate(names[0]!),
    fallbacks: names.slice(1).map(name => candidate(name)),
    maxAttempts: options.maxAttempts ?? 1,
    retryDelayMs: options.retryDelayMs ?? 0,
    events: { emit: event => { options.events?.push(event); } },
    providerFactory,
  });
  owners.push(owner);
  return owner;
}

async function collect(owner: LLMOrchestratorOwner, options: Parameters<LLMOrchestratorOwner['stream']>[0] = CALL) {
  const chunks: LLMStreamChunk[] = [];
  for await (const chunk of owner.stream(options)) chunks.push(chunk);
  return chunks;
}

function primaryState(owner: LLMOrchestratorImpl) {
  return providerStatesOf(owner).find(state => state.providerId === owner.getProviderIdentities()[0]);
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('real stream failover and provider information', () => {
  // @verifies LLMOrchestrator-STREAM
  it('yields all primary text deltas and done from a real Responses stream', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(wire(responseFrames(['Hello', ' World'])), {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })));
    const service = makeOwner(['primary']);
    const chunks = await collect(service);
    expect(chunks.slice(0, 2)).toEqual([
      { type: 'text_delta', delta: 'Hello' },
      { type: 'text_delta', delta: ' World' },
    ]);
    expect(chunks[2]).toMatchObject({ type: 'done', stopReason: 'end_turn' });
  });

  // @verifies LLMOrchestrator-SWITCH
  // @verifies LLMOrchestrator-STREAM
  it('fails over after real primary 503 and yields fallback chunks', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => String(input).includes('primary.test')
      ? httpError(503, 'primary connection failed')
      : new Response(wire(responseFrames(['Fallback chunk 1', 'Fallback chunk 2'])), {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      }));
    vi.stubGlobal('fetch', fetchMock);
    const service = makeOwner(['primary', 'fallback']);
    const chunks = await collect(service);
    expect(chunks[0]).toMatchObject({ type: 'provider_failed', provider: 'primary' });
    expect(chunks.filter(chunk => chunk.type === 'text_delta')).toEqual([
      { type: 'text_delta', delta: 'Fallback chunk 1' },
      { type: 'text_delta', delta: 'Fallback chunk 2' },
    ]);
    expect(chunks.at(-1)).toMatchObject({ type: 'done' });
    expect(service.getProviderInfo()).toEqual({ name: 'fallback', model: 'gpt-4o-mini', isFallback: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // @verifies LLMOrchestrator-STREAM
  it('single provider handshake failure yields provider_failed then aggregate error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, 'primary connection failed')));
    const service = makeOwner(['primary']);
    const chunks: LLMStreamChunk[] = [];
    let caught: unknown;
    await (async () => { for await (const chunk of service.stream(CALL)) chunks.push(chunk); })()
      .catch(error => { caught = error; });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ type: 'provider_failed', provider: 'primary' });
    expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
    expect((caught as LLMAllProvidersFailedError).failures[0]?.error).toBeInstanceOf(LLMError);
    expect(service.getProviderInfo()).toEqual({ name: 'primary', model: 'gpt-4o-mini', isFallback: false });
  });

  // @verifies LLMOrchestrator-STREAM
  // @verifies LLMOrchestrator-STREAM-RESET
  it('mid-stream disconnect yields reset before real fallback content', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).includes('primary.test')
      ? disconnectedResponse('partial') : success('fallback')));
    const service = makeOwner(['primary', 'fallback'], { maxAttempts: 2 });
    const chunks = await collect(service);
    expect(chunks[0]).toEqual({ type: 'text_delta', delta: 'partial' });
    const resetIndex = chunks.findIndex(chunk => chunk.type === 'reset');
    const failedIndex = chunks.findIndex(chunk => chunk.type === 'provider_failed');
    expect(resetIndex).toBeGreaterThan(0);
    expect(failedIndex).toBeGreaterThan(resetIndex);
    expect(chunks).toContainEqual({ type: 'text_delta', delta: 'fallback' });
    expect(chunks.at(-1)).toMatchObject({ type: 'done' });
  });

  // @verifies LLMOrchestrator-STREAM-RESET
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('all real mid-stream failures retain aggregate causes and emit one reset per candidate', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => disconnectedResponse('partial')));
    const service = makeOwner(['primary', 'fallback']);
    const chunks: LLMStreamChunk[] = [];
    let caught: unknown;
    await (async () => { for await (const chunk of service.stream(CALL)) chunks.push(chunk); })()
      .catch(error => { caught = error; });
    expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
    expect((caught as LLMAllProvidersFailedError).failures).toHaveLength(2);
    expect(chunks.filter(chunk => chunk.type === 'reset')).toHaveLength(2);
    expect(providerStatesOf(service).map(state => state.consecutiveFailures)).toEqual([1, 1]);
  });

  // @verifies LLMOrchestrator-RETRY
  it('retries the same real provider before the first chunk', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(httpError(503, 'transient connection error'))
      .mockResolvedValueOnce(success('retry ok'));
    vi.stubGlobal('fetch', fetchMock);
    const service = makeOwner(['primary'], { maxAttempts: 2 });
    expect(await collect(service)).toContainEqual({ type: 'text_delta', delta: 'retry ok' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('getProviderInfo reports primary after a real successful call', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => success()));
    const service = makeOwner(['primary']);
    await service.call(CALL);
    expect(service.getProviderInfo()).toEqual({ name: 'primary', model: 'gpt-4o-mini', isFallback: false });
  });

  it('getProviderInfo retains the last real fallback success after a later failure', async () => {
    let fallbackCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes('primary.test')) return httpError(503, 'primary failed');
      fallbackCalls++;
      return fallbackCalls === 1 ? success('fallback ok') : httpError(503, 'fallback failed');
    }));
    const service = makeOwner(['primary', 'fallback']);
    await service.call(CALL);
    const before = service.getProviderInfo();
    expect(before).toEqual({ name: 'fallback', model: 'gpt-4o-mini', isFallback: true });
    await expect(service.call(CALL)).rejects.toThrow();
    expect(service.getProviderInfo()).toEqual(before);
  });

  it('should throw if stream not supported', async () => {
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' }, primary: candidate('primary'),
      maxAttempts: 1, retryDelayMs: 0, events: { emit: () => {} },
      providerFactory: {
        create: input => ({
          descriptor: describeProviderInput(input),
          provider: {
            name: 'no-stream-provider', model: 'test',
            async call() { return { content: [], stop_reason: 'end_turn' as const }; },
          },
        }),
      },
    });
    owners.push(service);
    await expect(async () => { for await (const chunk of service.stream(CALL)) void chunk; })
      .rejects.toBeInstanceOf(LLMAllProvidersFailedError);
  });
});

describe('real health checks', () => {
  // @verifies LLMOrchestrator-HEALTH
  it('probes in order, stops at fb1 success and emits only primary health failure', async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      return url.includes('primary.test') ? httpError(503, 'primary health failed') : success('healthy');
    });
    vi.stubGlobal('fetch', fetchMock);
    const emitted: LLMEvent[] = [];
    const service = makeOwner(['primary', 'fb1', 'fb2'], { events: emitted });

    await expect(service.healthCheck()).resolves.toBe(true);
    expect(requests.map(url => new URL(url).hostname)).toEqual(['primary.test', 'fb1.test']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const failures = emitted.filter(event => event.type === 'healthcheck_failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ provider: 'primary', error: expect.stringContaining('primary health failed') });
  });

  // @verifies LLMOrchestrator-HEALTH
  it('all failed health checks probe all three candidates and retain each real reason', async () => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      return httpError(503, `${new URL(url).hostname} health failed`);
    }));
    const emitted: LLMEvent[] = [];
    const service = makeOwner(['primary', 'fb1', 'fb2'], { events: emitted });

    await expect(service.healthCheck()).resolves.toBe(false);
    expect(requests.map(url => new URL(url).hostname)).toEqual(['primary.test', 'fb1.test', 'fb2.test']);
    const failures = emitted.filter(event => event.type === 'healthcheck_failed');
    expect(failures.map(event => event.provider)).toEqual(['primary', 'fb1', 'fb2']);
    expect(failures.map(event => event.error)).toEqual([
      expect.stringContaining('primary.test health failed'),
      expect.stringContaining('fb1.test health failed'),
      expect.stringContaining('fb2.test health failed'),
    ]);
  });
});

describe('fake-clock provider recovery and retry events', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  // @verifies LLMOrchestrator-RETRY
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('skips primary until initial transient retryAt and admits one real probe at the boundary', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(httpError(503, 'primary down'))
      .mockImplementation(async () => success('recovered'));
    vi.stubGlobal('fetch', fetchMock);
    const service = makeOwner(['primary']);
    await expect(service.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    pauseAutonomousProbe(service);
    expect(primaryState(service)).toMatchObject({
      status: 'waiting', lastError: { class: 'transient' }, consecutiveFailures: 1,
    });
    expect(primaryState(service)?.retryAt).toBe(T0 + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);

    await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS - 1);
    await expect(service.call(CALL)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(service.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'recovered' }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(primaryState(service)).toMatchObject({ status: 'available' });
    expect(primaryState(service)?.consecutiveFailures ?? 0).toBe(0);
  });

  // @verifies LLMOrchestrator-RETRY
  it('another real failure at retryAt keeps waiting and increments failure count', async () => {
    const fetchMock = vi.fn(async () => httpError(503, 'down'));
    vi.stubGlobal('fetch', fetchMock);
    const service = makeOwner(['primary']);
    await expect(service.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    pauseAutonomousProbe(service);
    await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    await expect(service.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(primaryState(service)).toMatchObject({ status: 'waiting', consecutiveFailures: 2 });
  });

  // @verifies LLMOrchestrator-RETRY
  it('emits retry_scheduled with jitter bounded by the configured delay', async () => {
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(httpError(503, 'transient'))
      .mockResolvedValueOnce(success('ok')));
    const service = makeOwner(['primary'], { maxAttempts: 2, retryDelayMs: DEFAULT_RETRY_DELAY_MS, events: emitted });
    const pending = service.call(CALL);
    await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAY_MS * 2);
    await pending;
    const retry = emitted.find(event => event.type === 'retry_scheduled');
    expect(retry).toBeDefined();
    if (retry?.type === 'retry_scheduled') {
      expect(retry.backoffMs).toBeGreaterThanOrEqual(DEFAULT_RETRY_DELAY_MS * 0.75);
      expect(retry.backoffMs).toBeLessThanOrEqual(DEFAULT_RETRY_DELAY_MS * 1.25);
    }
  });

  // @verifies LLMOrchestrator-ABORT
  it('aborts immediately during call backoff', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, 'transient')));
    const ctrl = new AbortController();
    const service = makeOwner(['primary'], {
      maxAttempts: 3, retryDelayMs: DEFAULT_RETRY_DELAY_MS,
      events: [],
    });
    const originalEmit = (service as unknown as { events: { emit: (event: LLMEvent) => void } }).events.emit;
    (service as unknown as { events: { emit: (event: LLMEvent) => void } }).events.emit = event => {
      originalEmit(event);
      if (event.type === 'retry_scheduled') ctrl.abort({ type: 'user' });
    };
    await expect(service.call({ ...CALL, signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  // @verifies LLMOrchestrator-ABORT
  it('aborts immediately during stream backoff', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, 'transient')));
    const ctrl = new AbortController();
    const emitted: LLMEvent[] = [];
    const service = makeOwner(['primary'], { maxAttempts: 3, retryDelayMs: DEFAULT_RETRY_DELAY_MS, events: emitted });
    const originalEmit = (service as unknown as { events: { emit: (event: LLMEvent) => void } }).events.emit;
    (service as unknown as { events: { emit: (event: LLMEvent) => void } }).events.emit = event => {
      originalEmit(event);
      if (event.type === 'retry_scheduled') ctrl.abort({ type: 'user' });
    };
    await expect(collect(service, { ...CALL, signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('real-clock events and external cancellation', () => {
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('emits provider failure events for a real HTTP error', async () => {
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, 'provider down')));
    const service = makeOwner(['primary'], { events: emitted });
    await expect(service.call(CALL)).rejects.toThrow();
    expect(emitted.some(event => event.type === 'provider_attempt_failed' || event.type === 'provider_exhausted')).toBe(true);
  });

  // @verifies LLMOrchestrator-SWITCH
  it('emits provider_exhausted and fallback_switched after real primary failure', async () => {
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) =>
      String(input).includes('primary.test') ? httpError(503, 'fail') : success('fallback')));
    const service = makeOwner(['primary', 'fallback'], { events: emitted });
    await service.call(CALL);
    expect(emitted.some(event => event.type === 'provider_exhausted')).toBe(true);
    expect(emitted.some(event => event.type === 'fallback_switched')).toBe(true);
  });

  // @verifies LLMOrchestrator-STREAM-RESET
  it('emits stream_reset for a real mid-stream disconnect', async () => {
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => disconnectedResponse('hi')));
    const service = makeOwner(['primary'], { events: emitted });
    await expect(collect(service)).rejects.toThrow();
    expect(emitted.some(event => event.type === 'stream_reset')).toBe(true);
  });

  // @verifies LLMOrchestrator-ABORT
  it('already aborted stream sends no request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = makeOwner(['primary', 'fallback']);
    const ctrl = new AbortController();
    ctrl.abort({ type: 'user' });
    await expect(collect(service, { ...CALL, signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // @verifies LLMOrchestrator-ABORT
  it('external mid-stream abort yields no reset/provider_failed and never calls fallback', async () => {
    let fallbackCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      if (String(input).includes('fallback.test')) {
        fallbackCalls++;
        return success('fallback');
      }
      return hangingResponse(init);
    }));
    const service = makeOwner(['primary', 'fallback']);
    const ctrl = new AbortController();
    const iterator = service.stream({ ...CALL, signal: ctrl.signal });
    expect(await iterator.next()).toMatchObject({ done: false, value: { type: 'text_delta', delta: 'first' } });
    ctrl.abort({ type: 'user' });
    await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError', cause: { type: 'user' } });
    expect(fallbackCalls).toBe(0);
    expect(primaryState(service)).toMatchObject({ status: 'available' });
    expect(primaryState(service)?.consecutiveFailures ?? 0).toBe(0);
  });
});

describe('fake-clock idle failover', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  it('idle timeout on primary fails over to a real fallback stream', async () => {
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: { signal?: AbortSignal }) =>
      String(input).includes('primary.test') ? pendingResponse(init) : success('ok')));
    const service = makeOwner(['primary', 'fallback'], { events: emitted });
    const run = collect(service, {
      ...CALL, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
      streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS,
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS);
    expect(await run).toContainEqual({ type: 'text_delta', delta: 'ok' });
    expect(emitted.filter(event => event.type === 'idle_failover_triggered')).toHaveLength(1);
  });

  it('all idle candidates fail with LLMAllProvidersFailedError', async () => {
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: { signal?: AbortSignal }) => pendingResponse(init)));
    const service = makeOwner(['primary', 'fallback'], { events: emitted });
    const run = collect(service, {
      ...CALL, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
      streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS,
    }).catch(error => error);
    await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS + DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS + DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS);
    const caught = await run;
    expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
    expect((caught as LLMAllProvidersFailedError).failures.some(failure => failure.error instanceof LLMTimeoutError)).toBe(true);
    expect(emitted.filter(event => event.type === 'idle_failover_triggered')).toHaveLength(2);
  });

  // @verifies LLMOrchestrator-ABORT
  it('user abort during idle wait throws immediately without fallback', async () => {
    const emitted: LLMEvent[] = [];
    let fallbackCalls = 0;
    let entered!: () => void;
    const primaryEntered = new Promise<void>(resolve => { entered = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      if (String(input).includes('fallback.test')) {
        fallbackCalls++;
        return success('fallback');
      }
      entered();
      return pendingResponse(init);
    }));
    const service = makeOwner(['primary', 'fallback'], { events: emitted });
    const ctrl = new AbortController();
    const run = collect(service, {
      ...CALL, signal: ctrl.signal, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
    });
    await primaryEntered;
    ctrl.abort({ type: 'user' });
    await expect(run).rejects.toMatchObject({ name: 'AbortError', cause: { type: 'user' } });
    expect(fallbackCalls).toBe(0);
    expect(emitted.filter(event => event.type === 'idle_failover_triggered')).toHaveLength(0);
  });
});

describe('real context_exceeded failover', () => {
  // @verifies LLMOrchestrator-CONTEXT
  // @verifies LLMOrchestrator-STREAM-RESET
  it('completion-time usage overflow resets primary and fails over to real fallback', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => String(input).includes('primary.test')
      ? success('partial', CONTEXT_INPUT_TOKENS) : success('success'));
    vi.stubGlobal('fetch', fetchMock);
    const service = makeOwner(['primary', 'fallback']);
    const chunks = await collect(service);
    expect(chunks).toContainEqual({ type: 'reset', provider: 'primary' });
    expect(chunks).toContainEqual({ type: 'text_delta', delta: 'success' });
    expect(chunks.at(-1)).toMatchObject({ type: 'done', stopReason: 'end_turn' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // @verifies LLMOrchestrator-CONTEXT
  it('all real 413 responses throw LLMAllProvidersFailedError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(413, 'request too large')));
    const service = makeOwner(['primary', 'fallback']);
    await expect(collect(service)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
  });

  // @verifies LLMOrchestrator-CONTEXT
  it('completion-time context overflow emits stream_reset with the real guard error', async () => {
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).includes('primary.test')
      ? success('partial', CONTEXT_INPUT_TOKENS) : success('success')));
    const service = makeOwner(['primary', 'fallback'], { events: emitted });
    await collect(service);
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'stream_reset', provider: 'primary', error: expect.stringContaining('successful stop response over context window'),
    }));
  });
});
