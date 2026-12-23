import { connection, durableProviderCandidate, legacyProviderFactory } from './provider-test-fixtures.js';
/**
 * Stream idle probe tests (⚓4 ε ratified by phase 628)
 * Phase 637 Step A
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type { LLMEventSink, LLMEvent } from '../../../src/foundation/llm-orchestrator/types.js';
import { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
const { createProviderFromInput } = llmProviderCall;
import { providerInputFromResolvedConfig } from '../../../src/foundation/llm-provider/provider-connection.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
type ProviderStreamChunk = llmProviderCall.ProviderStreamChunk;
import type { LLMStreamChunk } from '../../../src/foundation/llm-orchestrator/index.js';
import { LLMAuthError, LLMNetworkError, LLMRateLimitError } from '../../../src/foundation/llm-provider/errors.js';
import { DEFAULT_LLM_IDLE_TIMEOUT_MS, DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';

/** Bound defaults must survive reload even when the replacement uses a different budget. */
const BOUND_IDLE_PROVIDER_TIMEOUT_MS = 1_000;
const RELOADED_IDLE_PROVIDER_TIMEOUT_MS = 9_000;

afterEach(() => {
  vi.useRealTimers();
});

function createMockSink() {
  const emitted: LLMEvent[] = [];
  const sink: LLMEventSink = {
    emit(event: LLMEvent) { emitted.push(event); }
  };
  return { sink, emitted };
}

function createMockProvider(
  name: string,
  streamImpl?: (opts: { signal?: AbortSignal }) => AsyncGenerator<ProviderStreamChunk>,
  callImpl?: (opts?: { signal?: AbortSignal }) => Promise<any>,
): ProviderAdapter {
  return {
    name,
    model: 'mock-model',
    async call(opts?: { signal?: AbortSignal }) {
      if (callImpl) return callImpl(opts);
      return {
        content: [{ type: 'text', text: `Response from ${name}` }],
        stop_reason: 'end_turn',
      };
    },
    stream: streamImpl
      ? streamImpl
      : async function* () {
          yield { type: 'text_delta', delta: `Chunk from ${name}` };
          yield { type: 'done' };
        },
  };
}

describe('Stream idle probe (⚓4 ε ratified by phase 628)', () => {
  it('probe success → retry same provider stream', async () => {
    vi.useFakeTimers();
    try {
      const { sink, emitted } = createMockSink();

      let streamCallCount = 0;
      const primary = createMockProvider(
        'primary',
        async function* (opts: { signal?: AbortSignal }) {
          streamCallCount++;
          if (streamCallCount === 1) {
            // first stream: idle timeout
            yield { type: 'text_delta', delta: 'first' };
            await new Promise<void>((_, reject) => {
              opts.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
            });
            yield { type: 'done' };
          } else {
            // retry stream: success
            yield { type: 'text_delta', delta: 'retry-ok' };
            yield { type: 'done' };
          }
        },
        async () => ({ content: [{ type: 'text', text: 'probe-ok' }], stop_reason: 'end_turn' }),
      );

      const service = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
        maxAttempts: 2,
        retryDelayMs: 0, // 禁用重试等待，保留既有 idle/probe 时序窗口。
        events: sink,
        providerFactory: legacyProviderFactory((_connection) => primary),
      });

      const chunks: LLMStreamChunk[] = [];
      const runP = (async () => {
        for await (const chunk of service.stream({ messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS })) {
          chunks.push(chunk);
        }
      })();
      await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
      await runP;

      // 应收到 retry 成功后的内容
      expect(chunks.some((c) => c.type === 'text_delta' && (c as any).delta === 'retry-ok')).toBe(true);

      // probe attempted + succeeded 事件应被 emit
      expect(emitted.some((e) => e.type === 'stream_idle_probe_attempted')).toBe(true);
      expect(emitted.some((e) => e.type === 'stream_idle_probe_succeeded')).toBe(true);

      // 不应 failover 到 fallback（没有 fallback）
      expect(emitted.some((e) => e.type === 'idle_failover_triggered')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { label: 'network', error: new LLMNetworkError('primary', new Error('ECONNRESET')) },
    { label: 'rate-limit', error: new LLMRateLimitError('primary', 1) },
  ])('probe typed $label failure → failover next provider', async ({ error: probeError }) => {
    vi.useFakeTimers();
    try {
      const { sink, emitted } = createMockSink();

      const primary = createMockProvider(
        'primary',
        async function* (opts: { signal?: AbortSignal }) {
          yield { type: 'text_delta', delta: 'first' };
          await new Promise<void>((_, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
          });
          yield { type: 'done' };
        },
        async () => { throw probeError; },
      );

      const fallback = createMockProvider('fallback');

      const service = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
        fallbacks: [{ providerId: 'fallback', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const }],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待，保留既有 idle/probe 时序窗口。
        events: sink,
        providerFactory: legacyProviderFactory(config => config.providerId === 'fallback' ? fallback : primary),
      });

      const chunks: LLMStreamChunk[] = [];
      const runP = (async () => {
        for await (const chunk of service.stream({ messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS, streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS })) {
          chunks.push(chunk);
        }
      })();
      await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
      await runP;

      expect(chunks.map(c => c.type)).toEqual([
        'text_delta', 'reset', 'provider_failed', 'text_delta', 'done',
      ]);
      expect(chunks.filter(c => c.type === 'text_delta').map(c => c.delta)).toEqual([
        'first', 'Chunk from fallback',
      ]);

      // probe attempted 事件应被 emit
      expect(emitted.some((e) => e.type === 'stream_idle_probe_attempted')).toBe(true);

      // idle_failover_triggered 应被 emit（probe network/timeout → failover）
      expect(emitted.some((e) => e.type === 'idle_failover_triggered')).toBe(true);

      // probe succeeded 不应被 emit
      expect(emitted.some((e) => e.type === 'stream_idle_probe_succeeded')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('probe auth/model 错 → throw user-facing', async () => {
    vi.useFakeTimers();
    try {
      const { sink, emitted } = createMockSink();

      const primary = createMockProvider(
        'primary',
        async function* (opts: { signal?: AbortSignal }) {
          yield { type: 'text_delta', delta: 'first' };
          await new Promise<void>((_, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
          });
          yield { type: 'done' };
        },
        async () => {
          throw new LLMAuthError('primary', 401, 'Invalid API key');
        },
      );

      const service = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待，保留既有 idle/probe 时序窗口。
        events: sink,
        providerFactory: legacyProviderFactory((_connection) => primary),
      });

      const chunks: LLMStreamChunk[] = [];
      const runP = (async () => {
        for await (const chunk of service.stream({ messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS })) {
          chunks.push(chunk);
        }
      })();
      const expectation = expect(runP).rejects.toThrow('Invalid API key');
      await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
      await expectation;
      expect(chunks.map(c => c.type)).toEqual(['text_delta', 'reset']);

      // probe attempted 事件应被 emit
      expect(emitted.some((e) => e.type === 'stream_idle_probe_attempted')).toBe(true);

      // probe succeeded 不应被 emit
      expect(emitted.some((e) => e.type === 'stream_idle_probe_succeeded')).toBe(false);

      // idle_failover_triggered 不应被 emit（auth/model 直接 throw）
      expect(emitted.some((e) => e.type === 'idle_failover_triggered')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('Stream idle probe reset + done-guard + signal propagation (phase 893)', () => {
  it('emits reset before retry when idle probe succeeds after partial output', async () => {
    vi.useFakeTimers();
    try {
      const { sink, emitted } = createMockSink();

      let streamCallCount = 0;
      const primary = createMockProvider(
        'primary',
        async function* (opts: { signal?: AbortSignal }) {
          streamCallCount++;
          if (streamCallCount === 1) {
            yield { type: 'text_delta', delta: 'partial' };
            // hang until idle abort fires
            await new Promise<void>((_, reject) => {
              opts.signal?.addEventListener('abort', () => {
                reject(new Error('AbortError'));
              });
            });
            yield { type: 'done' };
          } else {
            yield { type: 'text_delta', delta: 'retry-ok' };
            yield { type: 'done' };
          }
        },
        async () => ({ content: [{ type: 'text', text: 'probe-ok' }], stop_reason: 'end_turn' }),
      );

      const service = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
        maxAttempts: 2,
        retryDelayMs: 0, // 禁用重试等待，保留既有 idle/probe 时序窗口。
        events: sink,
        providerFactory: legacyProviderFactory((_connection) => primary),
      });

      const chunks: LLMStreamChunk[] = [];
      const runP = (async () => {
        for await (const chunk of service.stream({ messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS, streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS })) {
          chunks.push(chunk);
        }
      })();
      await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
      await runP;

      // reset chunk emitted before retry
      expect(chunks.some((c) => c.type === 'reset')).toBe(true);

      // partial output is not duplicated; retry content present
      expect(chunks.filter((c) => c.type === 'text_delta').map((c: any) => c.delta)).toEqual(['partial', 'retry-ok']);

      // probe succeeded event emitted
      expect(emitted.some((e) => e.type === 'stream_idle_probe_succeeded')).toBe(true);

      // stream_reset event emitted with idle_timeout_probe_retry reason
      expect(emitted.some((e) => e.type === 'stream_reset' && (e as any).error === 'idle_timeout_probe_retry')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('failovers when stream ends without done chunk', async () => {
    const { sink, emitted } = createMockSink();

    const primary = createMockProvider(
      'primary',
      async function* () {
        yield { type: 'text_delta', delta: 'partial' };
        // clean EOF, no done chunk
      },
    );

    const fallback = createMockProvider(
      'fallback',
      async function* () {
        yield { type: 'text_delta', delta: 'full' };
        yield { type: 'done' };
      },
    );

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
      fallbacks: [{ providerId: 'fallback', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const }],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保留既有 idle/probe 时序窗口。
      events: sink,
      providerFactory: legacyProviderFactory(config => config.providerId === 'fallback' ? fallback : primary),
    });

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS })) {
      chunks.push(chunk);
    }

    // partial yielded first, then reset from primary tells caller to discard partial state
    const textDeltas = chunks.filter((c) => c.type === 'text_delta').map((c: any) => c.delta);
    expect(textDeltas).toEqual(['partial', 'full']);

    // reset from primary
    expect(chunks.some((c) => c.type === 'reset')).toBe(true);

    // done from fallback
    expect(chunks.some((c) => c.type === 'done')).toBe(true);

    // failover event emitted
    expect(emitted.some((e) => e.type === 'fallback_switched')).toBe(true);
  });

  it('keeps an in-flight idle probe on the retired candidate without autonomous view timers', async () => {
    vi.useFakeTimers();
    const oldProbeOptions: Array<{ callDefaults?: unknown; signal?: AbortSignal }> = [];
    let oldStreamCalls = 0;
    let newStreamCalls = 0;
    let newProbeCalls = 0;
    const oldPrimary = createMockProvider(
      'idle-old',
      async function* (opts: { signal?: AbortSignal }) {
        oldStreamCalls++;
        if (oldStreamCalls === 1) {
          yield { type: 'text_delta', delta: 'old-partial' };
          await new Promise<void>((_, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
          });
          yield { type: 'done' };
        } else {
          yield { type: 'text_delta', delta: 'old-retry' };
          yield { type: 'done' };
        }
      },
      async (opts?: { signal?: AbortSignal; callDefaults?: unknown }) => {
        oldProbeOptions.push({ callDefaults: opts?.callDefaults, signal: opts?.signal });
        return { content: [{ type: 'text', text: 'old-probe-ok' }], stop_reason: 'end_turn' };
      },
    );
    const newPrimary = createMockProvider(
      'idle-new',
      async function* () {
        newStreamCalls++;
        yield { type: 'text_delta', delta: 'must not run' };
        yield { type: 'done' };
      },
      async () => {
        newProbeCalls++;
        return { content: [{ type: 'text', text: 'must not run' }], stop_reason: 'end_turn' };
      },
    );
    const oldDefaults = { timeoutMs: BOUND_IDLE_PROVIDER_TIMEOUT_MS, temperature: 0.1 };
    const oldConfig = {
      lifecycle: { mode: 'ephemeral' as const },
      primary: { ...durableProviderCandidate(connection('idle-old')), callDefaults: oldDefaults },
      maxAttempts: 2,
      retryDelayMs: 0,
      providerFactory: legacyProviderFactory(config => config.providerId === 'idle-old' ? oldPrimary : newPrimary),
    };
    const service = new LLMOrchestratorImpl(oldConfig);
    const iterator = service.stream({ messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS, streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS });
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false, value: { type: 'text_delta', delta: 'old-partial' },
      });
      expect(vi.getTimerCount()).toBe(1); // 仅旧流的 idle watchdog。

      service.reloadConfig({
        ...oldConfig,
        primary: {
          ...durableProviderCandidate(connection('idle-new')),
          callDefaults: { timeoutMs: RELOADED_IDLE_PROVIDER_TIMEOUT_MS, temperature: 0.9 },
        },
        maxAttempts: 1,
      });
      // reload 不给退休/活动视图新增自主 probe；仍只有原 idle watchdog。
      expect(vi.getTimerCount()).toBe(1);

      const reset = iterator.next();
      await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
      await expect(reset).resolves.toMatchObject({
        done: false, value: { type: 'reset', provider: 'idle-old' },
      });
      expect(oldProbeOptions).toHaveLength(1);
      expect(oldProbeOptions[0]!.callDefaults).toEqual(oldDefaults);
      expect(oldProbeOptions[0]!.signal?.aborted).toBe(false);
      expect(newProbeCalls).toBe(0);
      expect(newStreamCalls).toBe(0);

      await expect(iterator.next()).resolves.toMatchObject({
        done: false, value: { type: 'text_delta', delta: 'old-retry' },
      });
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'done' } });
      await expect(iterator.next()).resolves.toMatchObject({ done: true });
      expect(oldStreamCalls).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await iterator.return();
      await service.close();
    }
  });

  it('stops probe immediately on user abort', async () => {
    vi.useFakeTimers();
    try {
      const { sink } = createMockSink();
      const abortCtrl = new AbortController();

      const primary = createMockProvider(
        'primary',
        async function* (opts: { signal?: AbortSignal }) {
          yield { type: 'text_delta', delta: 'first' };
          // hang until idle abort fires
          await new Promise<void>((_, reject) => {
            opts.signal?.addEventListener('abort', () => {
              reject(new Error('AbortError'));
            });
          });
          yield { type: 'done' };
        },
        async (opts?: { signal?: AbortSignal }) => {
          abortCtrl.abort();
          return new Promise((_, reject) => {
            if (opts?.signal?.aborted) {
              const err = new Error('AbortError');
              err.name = 'AbortError';
              reject(err);
              return;
            }
            opts?.signal?.addEventListener('abort', () => {
              const err = new Error('AbortError');
              err.name = 'AbortError';
              reject(err);
            });
          });
        },
      );

      const service = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
        maxAttempts: 2,
        retryDelayMs: 0, // 禁用重试等待，保留既有 idle/probe 时序窗口。
        events: sink,
        providerFactory: legacyProviderFactory((_connection) => primary),
      });

      const promise = (async () => {
        const chunks: LLMStreamChunk[] = [];
        for await (const chunk of service.stream({ messages: [], streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS, streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS, signal: abortCtrl.signal })) {
          chunks.push(chunk);
        }
        return chunks;
      })();
      const expectation = expect(promise).rejects.toThrow();

      await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Phase 1941 (D1) 真实 adapter 边界组合：timeout owner 分层回归。
 *
 * 与本文件其余用例不同，这里 primary 是真实 PiAiAdapter（createLLMProvider +
 * 手搓可控滴流 SSE body，协议解析走 pi-ai 真实现），不是 mock adapter ——
 * 只有跨过真实 adapter/orchestrator 边界，才能证明“持续有 chunk 超过 provider
 * timeout_ms 仍不被 adapter 内部总时长 timer 误杀”（2026-10-16 缺陷登记形态）。
 */
describe('Phase 1941 真实 adapter 边界：stream timeout owner 分层', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * 可控滴流 SSE Response：按 delays 逐帧 enqueue；signal abort 时以 AbortError 终止 body。
   *
   * syncFirst（phase 1965 Step C）：首帧同步入队而非走 timer。全量并发下真实 timer
   * 可能晚于 provider 握手窗触发，导致首事件超时与调度顺序相关；syncFirst 使进入流
   * 消费时首帧已可读。syncFirst 下 delays[0] 不参与调度，后续帧间隔不变。
   */
  function dripSseResponse(lines: string[], delays: number[], signal?: AbortSignal, syncFirst = false): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let i = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          if (timer) clearTimeout(timer);
          controller.error(new DOMException('The operation was aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const push = () => {
          if (i >= lines.length) {
            signal?.removeEventListener('abort', onAbort);
            controller.close();
            return;
          }
          const idx = i++;
          const enqueue = () => {
            controller.enqueue(encoder.encode(`${lines[idx]}\n\n`));
            push();
          };
          if (syncFirst && idx === 0) enqueue();
          else timer = setTimeout(enqueue, delays[idx] ?? 0);
        };
        push();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  function openaiSse(frames: unknown[]): string[] {
    return [...frames.map((f) => `data: ${JSON.stringify(f)}`), 'data: [DONE]'];
  }

  function dripFrames(): unknown[] {
    return [
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'a' }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'b' }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ];
  }

  function realPrimaryAdapter(timeoutMs: number): ProviderAdapter {
    return createProviderFromInput(providerInputFromResolvedConfig({ name: 'primary', apiKey: 'sk-test-key', baseUrl: 'https://api.test.invalid/v1', model: 'test-model', timeoutMs, apiFormat: 'openai', temperature: 0.7 })).provider;
  }

  it('持续 chunk 总时长超过 provider timeoutMs、间隔 < idleMs → 成功，无 idle 事件（缺陷回归）', async () => {
    const STREAM_IDLE_TIMEOUT_MS = 15000;
    const { sink, emitted } = createMockSink();
    // phase 1988：首帧同步（syncFirst）消除首个 timer 依赖；随后每 1600ms 一帧，
    // 总时长 ~3.2s > provider timeoutMs=3000，帧间隔 1.6s < streamIdleTimeoutMs=15000。
    // 为什么放大：该用例在 fast project 全量高并发下 N=3 超时（phase 1960 N=2 +
    // 2026-10-24 phase 1986 复现）；infra（maxWorkers:1）+ 3s provider 窗 + 15s
    // 握手窗给调度留足余量，语义（总时长 > timeout、间隔 < idle）与断言不变。
    // 旧行为：adapter 内部总时长 timer 在流中段误 abort → stream_reset/恢复循环。
    // phase 1965 Step C：首帧同步入队，握手窗不再被满载下的 timer 调度延迟消耗
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) =>
      dripSseResponse(openaiSse(dripFrames()), [20, 1600, 1600, 5], init.signal ?? undefined, true)));

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保留既有 idle/probe 时序窗口。
      events: sink,
      providerFactory: legacyProviderFactory((_connection) => realPrimaryAdapter(3000)),
    });

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [], streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS })) {
      chunks.push(chunk);
    }

    const deltas = chunks.filter((c) => c.type === 'text_delta').map((c: any) => c.delta);
    expect(deltas).toEqual(['a', 'b']);
    expect(chunks.some((c) => c.type === 'done')).toBe(true);
    // 无 idle probe / failover / reset —— adapter 内部 timer 未介入流中段
    expect(emitted.some((e) => e.type === 'stream_idle_probe_attempted')).toBe(false);
    expect(emitted.some((e) => e.type === 'idle_failover_triggered')).toBe(false);
    expect(emitted.some((e) => e.type === 'stream_reset')).toBe(false);
  });

  it('首事件后 chunk 间隔超过 streamIdleTimeoutMs → orchestrator idle probe/failover 接管（非 adapter timer）', async () => {
    const STREAM_IDLE_TIMEOUT_MS = 150;
    const STREAM_IDLE_PROBE_TIMEOUT_MS = 200;
    const { sink, emitted } = createMockSink();
    let fetchCount = 0;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) => {
      fetchCount++;
      if (fetchCount === 1) {
        // stream：首帧 20ms 即到，随后 600ms 空窗 > streamIdleTimeoutMs=150
        return dripSseResponse(openaiSse(dripFrames()), [20, 600, 10, 5], init.signal ?? undefined);
      }
      // probe（adapter.call）：body 迟迟不出，probe 200ms 超时 → network_timeout
      return dripSseResponse(openaiSse(dripFrames()), [10_000, 10, 10, 5], init.signal ?? undefined);
    }));

    const fallback = createMockProvider('fallback');
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
      fallbacks: [{ providerId: 'fallback', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const }],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保留既有 idle/probe 时序窗口。
      events: sink,
      // provider timeoutMs 远大于 idleMs：若触发 idle 路径，必为 orchestrator idle watchdog 所为
      providerFactory: legacyProviderFactory(config => config.providerId === 'fallback' ? fallback : realPrimaryAdapter(5_000)),
    });

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [], streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS, streamIdleProbeTimeoutMs: STREAM_IDLE_PROBE_TIMEOUT_MS })) {
      chunks.push(chunk);
    }

    // orchestrator idle 路径可观测：probe attempted + probe 超时失败 → idle failover
    expect(emitted.some((e) => e.type === 'stream_idle_probe_attempted')).toBe(true);
    expect(emitted.some((e) => e.type === 'idle_failover_triggered' && (e as any).ms === STREAM_IDLE_TIMEOUT_MS)).toBe(true);
    // fallback 接管并完成
    const deltas = chunks.filter((c) => c.type === 'text_delta').map((c: any) => c.delta);
    expect(deltas).toContain('Chunk from fallback');
    expect(chunks.some((c) => c.type === 'done')).toBe(true);
  });
});
