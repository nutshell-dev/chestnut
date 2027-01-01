import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { DEFAULT_LLM_IDLE_TIMEOUT_MS, DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import type { LLMOrchestratorOwner } from '../../../src/foundation/llm-orchestrator/recovery.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';

const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorOwner[] = [];

function candidate(name: string) {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`, model: 'gpt-4o-mini', protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return {
    entryId: providerEntryId(name), input,
    callDefaults: { temperature: 0, timeoutMs: DEFAULT_LLM_TIMEOUT_MS },
    displayName: name,
  };
}

function frames(text: string) {
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  return [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
}

function sse(responseFrames: unknown[]): Response {
  const wire = responseFrames.map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function hangingResponse(
  init: { signal?: AbortSignal } | undefined,
  onAbort: () => void,
): Response {
  const encoder = new TextEncoder();
  const prefix = `${frames('first').slice(0, 4).map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('')}`;
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
      controller.enqueue(encoder.encode(prefix));
    },
    pull() { /* hold the source open until the orchestrator aborts it */ },
  }, { highWaterMark: 0 });
  init?.signal?.addEventListener('abort', () => {
    onAbort();
    source.error(init.signal!.reason);
  }, { once: true });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function buildOrchestrator() {
  const orchestrator = new LLMOrchestratorImpl({
    lifecycle: { mode: 'ephemeral' },
    primary: candidate('primary'),
    maxAttempts: 1,
    retryDelayMs: 0,
    events: { emit: () => {} },
    providerFactory,
  });
  owners.push(orchestrator);
  return orchestrator;
}

function spySignalListeners(signal: AbortSignal) {
  const added: Array<{ type: string; listener: unknown }> = [];
  const removed: Array<{ type: string; listener: unknown }> = [];
  vi.spyOn(signal, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
    added.push({ type, listener });
    EventTarget.prototype.addEventListener.call(signal, type, listener, options);
  });
  vi.spyOn(signal, 'removeEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
    removed.push({ type, listener });
    EventTarget.prototype.removeEventListener.call(signal, type, listener, options);
  });
  return { added, removed };
}

function expectAbortListenersRemoved(captured: ReturnType<typeof spySignalListeners>) {
  const addedAbort = captured.added.filter(entry => entry.type === 'abort').map(entry => entry.listener);
  expect(addedAbort.length).toBeGreaterThan(0);
  for (const listener of addedAbort) {
    expect(captured.removed.some(entry => entry.type === 'abort' && entry.listener === listener)).toBe(true);
  }
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('stream early-return resource cleanup with real SDK fetch', () => {
  // @verifies LLMOrchestrator-ABORT
  it('consumer return aborts upstream, closes the source and leaves a reloaded candidate untouched', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const captured = spySignalListeners(ctrl.signal);
    let upstreamAborts = 0;
    let newStreamCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      if (String(input).includes('new-primary.test')) {
        newStreamCalls++;
        return sse(frames('must not run'));
      }
      return hangingResponse(init, () => { upstreamAborts++; });
    });
    vi.stubGlobal('fetch', fetchMock);
    const orchestrator = buildOrchestrator();
    const oldView = internalsOf(orchestrator).providerRuntime.currentView();
    const iterator = orchestrator.stream({
      messages: [], signal: ctrl.signal, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
    });

    expect(await iterator.next()).toMatchObject({ done: false, value: { type: 'text_delta', delta: 'first' } });
    orchestrator.reloadConfig({
      lifecycle: { mode: 'ephemeral' }, primary: candidate('new-primary'),
      maxAttempts: 1, retryDelayMs: 0, providerFactory,
    });
    expect((await iterator.return()).done).toBe(true);

    expect(upstreamAborts).toBe(1);
    expect(newStreamCalls).toBe(0);
    await orchestrator.close();
    expect(vi.getTimerCount()).toBe(0);
    expectAbortListenersRemoved(captured);
    expect(orchestrator.getProviderInfo()).toEqual({ name: 'new-primary', model: 'gpt-4o-mini', isFallback: false });
    const evidence = internalsOf(orchestrator).instanceStateStore.state.configurationEvidence;
    expect(evidence.invocations.at(-1)).toMatchObject({
      binding: { kind: 'bound', viewId: oldView.viewId }, terminal: { outcome: 'interrupted' },
    });
  });

  // @verifies LLMOrchestrator-ABORT
  it('external user cancellation preserves its reason, skips fallback and leaves shared health clean', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const captured = spySignalListeners(ctrl.signal);
    let fallbackCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      if (String(input).includes('fallback.test')) {
        fallbackCalls++;
        return sse(frames('fallback'));
      }
      return hangingResponse(init, () => {});
    }));
    const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' }, primary: candidate('primary'), fallbacks: [candidate('fallback')],
      maxAttempts: 1, retryDelayMs: 0, events: { emit: () => {} }, providerFactory,
    });
    owners.push(orchestrator);
    const iterator = orchestrator.stream({
      messages: [], signal: ctrl.signal, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
    });
    expect(await iterator.next()).toMatchObject({ done: false, value: { type: 'text_delta', delta: 'first' } });

    ctrl.abort({ type: 'user' });
    await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError', cause: { type: 'user' } });
    expect(fallbackCalls).toBe(0);
    expectAbortListenersRemoved(captured);
    expect(internalsOf(orchestrator).instanceStateStore.state.providers[0]).toMatchObject({ status: 'available' });
    expect(internalsOf(orchestrator).instanceStateStore.state.providers[0]?.consecutiveFailures ?? 0).toBe(0);
    await orchestrator.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('normal real SSE drain also removes timers and abort listeners', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const captured = spySignalListeners(ctrl.signal);
    vi.stubGlobal('fetch', vi.fn(async () => sse(frames('first'))));
    const orchestrator = buildOrchestrator();

    const chunks = [];
    for await (const chunk of orchestrator.stream({
      messages: [], signal: ctrl.signal, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
    })) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ type: 'done' });
    await orchestrator.close();
    expect(vi.getTimerCount()).toBe(0);
    expectAbortListenersRemoved(captured);
  });

  it('real HTTP handshake failure also converges cleanup', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const captured = spySignalListeners(ctrl.signal);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'handshake fail' } }), {
      status: 503, headers: { 'content-type': 'application/json' },
    })));
    const orchestrator = buildOrchestrator();

    await expect(async () => {
      for await (const chunk of orchestrator.stream({
        messages: [], signal: ctrl.signal, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
      })) void chunk;
    }).rejects.toThrow();
    await orchestrator.close();
    expect(vi.getTimerCount()).toBe(0);
    expectAbortListenersRemoved(captured);
  });
});
