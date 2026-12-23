import { legacyTestProviderFactory } from '../helpers/llm-provider.js';
/**
 * LLM Orchestrator tests（Phase 1925 Step D 重构）
 *
 * 旧 Anthropic/OpenAI/Gemini/custom adapter 直测段已随旧实现一并删除；
 * 适配器行为等价证据在 tests/foundation/llm-provider/pi-ai-adapter.test.ts。
 * 本文件保留：LLMOrchestratorImpl 重试/failover/backoff/provider-info 语义
 * （经 providerFactory DI seam 或 fetch 级 anthropic SSE 驱动真实 PiAiAdapter）
 * 与 createLLMOrchestrator factory 透传。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { llmProviderCall } from '../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
type ProviderStreamChunk = llmProviderCall.ProviderStreamChunk;
import type { ProviderConnection } from '../helpers/llm-provider.js';
import { LLMOrchestratorImpl } from '../../src/foundation/llm-orchestrator/orchestrator.js';
import { createLLMOrchestrator } from '../../src/foundation/llm-orchestrator/index.js';
import type { LLMStreamChunk } from '../../src/foundation/llm-orchestrator/index.js';
import {
  LLMAllProvidersFailedError,
} from '../../src/foundation/llm-orchestrator/errors.js';
import { SUBAGENT_LONG_TIMEOUT_MS, TEST_LLM_TIMEOUT_MS } from '../helpers/test-timeouts.js';
import { LLM_RECOVERY_RETRY_INITIAL_DELAY_MS } from '../../src/foundation/llm-orchestrator/defaults.js';
import { providerStatesOf } from './llm-orchestrator/test-internals.js';
import { testProviderConnection, testProviderFactory } from '../helpers/llm-provider.js';

/**
 * Phase 1925 Step C: LLMOrchestratorImpl 测试的 fetch 级 anthropic-messages SSE
 * 响应（factory 已切 PiAiAdapter，SDK mock 不再被触达）。事件块空行分隔。
 */
function createAnthropicSseResponse(text: string): Response {
  const events: Array<[string, unknown]> = [
    ['message_start', { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 10 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  const body = events.map(([t, d]) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

  describe('LLMOrchestratorImpl', () => {
    const primaryConfig = testProviderConnection({
      name: 'primary',
      apiKey: 'primary-key',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3-test',
      maxTokens: 4096,
      temperature: 0.7,
      timeoutMs: TEST_LLM_TIMEOUT_MS,
      apiFormat: 'anthropic' as const,
    });

    const fallbackConfig = testProviderConnection({
      name: 'fallback',
      apiKey: 'fallback-key',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3-fallback',
      maxTokens: 4096,
      temperature: 0.7,
      timeoutMs: TEST_LLM_TIMEOUT_MS,
      apiFormat: 'anthropic' as const,
    });

    beforeEach(() => {
      // Phase 1925 Step C: factory 路由 PiAiAdapter → mock 层移到 fetch（SSE）
      vi.stubGlobal('fetch', vi.fn());
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function fetchMock(): ReturnType<typeof vi.fn> {
      return globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    }

    it('should use primary provider on success', async () => {
      fetchMock().mockResolvedValue(createAnthropicSseResponse('Primary response'));

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        maxAttempts: 3,
        retryDelayMs: 0,
      events: { emit: () => {} },
        providerFactory: testProviderFactory,
      });

      const response = await service.call({
        messages: [{ role: 'user', content: 'Hi' }],
      });

      expect((response.content[0] as { text: string }).text).toBe('Primary response');
      expect(service.getProviderInfo()!.name).toBe('api.anthropic.com');
    });

    it('should failover to fallback when primary fails', async () => {
      // Primary fails, fallback succeeds
      fetchMock()
        .mockRejectedValueOnce(new Error('Primary error'))
        .mockResolvedValueOnce(createAnthropicSseResponse('Fallback response'));

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        fallbacks: [fallbackConfig],
        maxAttempts: 1,
        retryDelayMs: 0,
      events: { emit: () => {} },
        providerFactory: testProviderFactory,
      });

      const response = await service.call({
        messages: [{ role: 'user', content: 'Hi' }],
      });

      expect((response.content[0] as { text: string }).text).toBe('Fallback response');
      expect(service.getProviderInfo()!.isFallback).toBe(true);
    });

    it('should throw LLMAllProvidersFailedError when both fail', async () => {
      fetchMock().mockRejectedValue(new Error('Both failed'));

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        fallbacks: [fallbackConfig],
        maxAttempts: 1,
        retryDelayMs: 0,
      events: { emit: () => {} },
        providerFactory: testProviderFactory,
      });

      await expect(service.call({
        messages: [{ role: 'user', content: 'Hi' }],
      })).rejects.toThrow(LLMAllProvidersFailedError);
    });

    it('should retry primary before failover', async () => {
      // Fail twice, succeed on third
      fetchMock()
        .mockRejectedValueOnce(new Error('Attempt 1'))
        .mockRejectedValueOnce(new Error('Attempt 2'))
        .mockResolvedValueOnce(createAnthropicSseResponse('Success'));

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        fallbacks: [fallbackConfig],
        maxAttempts: 3,
        retryDelayMs: 0,
      events: { emit: () => {} },
        providerFactory: testProviderFactory,
      });

      const response = await service.call({
        messages: [{ role: 'user', content: 'Hi' }],
      });

      expect((response.content[0] as { text: string }).text).toBe('Success');
      expect(fetchMock()).toHaveBeenCalledTimes(3); // 3 retries
    });

    it('should keep the successful fallback within the selection TTL', async () => {
      // First call fails (uses fallback)
      fetchMock()
        .mockRejectedValueOnce(new Error('Primary down'))
        .mockResolvedValueOnce(createAnthropicSseResponse('Fallback'))
        .mockResolvedValueOnce(createAnthropicSseResponse('Fallback again'));

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        fallbacks: [fallbackConfig],
        maxAttempts: 1,
        retryDelayMs: 0,
      events: { emit: () => {} },
        providerFactory: testProviderFactory,
      });

      // First call - should use fallback
      const response1 = await service.call({
        messages: [{ role: 'user', content: 'Hi' }],
      });
      expect((response1.content[0] as { text: string }).text).toBe('Fallback');
      expect(service.getProviderInfo()!.isFallback).toBe(true);

      // 有效缓存内不反复回 primary
      const response2 = await service.call({
        messages: [{ role: 'user', content: 'Hi' }],
      });
      expect((response2.content[0] as { text: string }).text).toBe('Fallback again');
      expect(service.getProviderInfo()!.isFallback).toBe(true);
    });

    it('should cap backoff at 30 seconds', async () => {
      const SUB_CAP_STEP_MS = LLM_RECOVERY_RETRY_INITIAL_DELAY_MS - 1;
      const events: Array<{ type: string; backoffMs?: number }> = [];

      vi.useFakeTimers();
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5); // jitter factor = 0.75 + 0.5 * 0.5 = 1.0
      try {
        fetchMock()
          .mockRejectedValueOnce(new Error('Error 1'))
          .mockRejectedValueOnce(new Error('Error 2'))
          .mockRejectedValueOnce(new Error('Error 3'))
          .mockResolvedValueOnce(createAnthropicSseResponse('Success'));

        const service = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
          primary: primaryConfig,
          maxAttempts: 5,
          retryDelayMs: LLM_RECOVERY_RETRY_INITIAL_DELAY_MS - SUBAGENT_LONG_TIMEOUT_MS,
          events: { emit: (event) => { events.push(event as { type: string; backoffMs?: number }); } },
          providerFactory: testProviderFactory,
        });

        const callPromise = service.call({
          messages: [{ role: 'user', content: 'Hi' }],
        });

        // Retry 1: min(20_000 * 2^0 * 1.0, 30_000) = 20_000ms
        await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS - SUBAGENT_LONG_TIMEOUT_MS);
        expect(fetchMock()).toHaveBeenCalledTimes(2);

        // Retry 2: min(20_000 * 2^1 * 1.0, 30_000) = 30_000ms (actually hits 30s cap!)
        await vi.advanceTimersByTimeAsync(SUB_CAP_STEP_MS);
        expect(fetchMock()).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(fetchMock()).toHaveBeenCalledTimes(3);

        // Retry 3: min(20_000 * 2^2 * 1.0, 30_000) = 30_000ms (still capped at 30s)
        await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
        await callPromise;

        expect(fetchMock()).toHaveBeenCalledTimes(4);
        const scheduled = events
          .filter((event) => event.type === 'retry_scheduled')
          .map((event) => event.backoffMs);
        expect(scheduled).toEqual([
          LLM_RECOVERY_RETRY_INITIAL_DELAY_MS - SUBAGENT_LONG_TIMEOUT_MS,
          LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
          LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
        ]);
      } finally {
        randomSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('should report correct provider info', async () => {
      fetchMock().mockResolvedValue(createAnthropicSseResponse('OK'));

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        fallbacks: [fallbackConfig],
        maxAttempts: 1,
        retryDelayMs: 0,
      events: { emit: () => {} },
        providerFactory: testProviderFactory,
      });

      await service.call({ messages: [{ role: 'user', content: 'Hi' }] });
      const info = service.getProviderInfo()!;
      expect(info.name).toBe('api.anthropic.com');
      expect(info.model).toBe('claude-3-test');
      expect(info.isFallback).toBe(false);
    });

    it('should pass maxTokens and temperature to adapter', async () => {
      fetchMock().mockResolvedValue(createAnthropicSseResponse('OK'));

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        maxAttempts: 1,
        retryDelayMs: 0,
      events: { emit: () => {} },
        providerFactory: testProviderFactory,
      });

      await service.call({
        messages: [{ role: 'user', content: 'Hi' }],
        maxTokens: 500,
        temperature: 0.5,
      });

      const body = JSON.parse(fetchMock().mock.calls[0][1].body as string);
      expect(body.max_tokens).toBe(500);
      expect(body.temperature).toBe(0.5);
    });

    it('should yield reset and failover on mid-stream non-timeout error', async () => {
      // mock primary adapter: yield 2 deltas then throw
      const primaryAdapter: ProviderAdapter = {
        name: 'primary',
        model: 'test-model',
        async* stream() {
          yield { type: 'text_delta', delta: 'Hello ' };
          yield { type: 'text_delta', delta: 'world' };
          throw new Error('network disconnect');
        },
        async call() { throw new Error('not used'); },
        healthCheck: async () => true,
        getProviderInfo: () => ({ name: 'primary', model: 'test-model' }),
      };

      // mock fallback adapter: succeeds
      const fallbackAdapter: ProviderAdapter = {
        name: 'fallback',
        model: 'fallback-model',
        async* stream() {
          yield { type: 'text_delta', delta: 'Fallback' };
          yield { type: 'done', stopReason: 'end_turn' };
        },
        async call() { throw new Error('not used'); },
        healthCheck: async () => true,
        getProviderInfo: () => ({ name: 'fallback', model: 'fallback-model' }),
      };

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        fallbacks: [fallbackConfig],
        maxAttempts: 1,
        retryDelayMs: 0,
        events: { emit: () => {} },
        providerFactory: legacyTestProviderFactory((connection) =>
            connection.providerId === fallbackConfig.providerId ? fallbackAdapter : primaryAdapter,),
      });

      const chunks: LLMStreamChunk[] = [];
      for await (const chunk of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(chunk);
      }

      // 应收到 primary 的 partial 内容
      expect(chunks.some(c => c.type === 'text_delta' && c.delta === 'Hello ')).toBe(true);
      expect(chunks.some(c => c.type === 'text_delta' && c.delta === 'world')).toBe(true);

      // 应收到 reset chunk（标记 mid-stream 失败）
      const resetChunk = chunks.find(c => c.type === 'reset');
      expect(resetChunk).toBeDefined();
      expect(resetChunk).toMatchObject({ provider: 'primary' });
      // 非超时错误不应有 timeoutMs
      expect((resetChunk as any).timeoutMs).toBeUndefined();

      // 应收到 fallback 的内容
      expect(chunks.some(c => c.type === 'text_delta' && c.delta === 'Fallback')).toBe(true);

      // reset 使旧内容失效，provider_failed 独立保留真实候选失败事实。
      expect(chunks.some(c => c.type === 'provider_failed' && c.provider === 'primary')).toBe(true);
    });

    it('should failover when primary stream yields 0 chunks', async () => {
      const primaryAdapter: ProviderAdapter = {
        name: 'primary',
        model: 'test-model',
        async* stream() {
          // immediately return, yield nothing
          return;
        },
        async call() { throw new Error('not used'); },
        healthCheck: async () => true,
        getProviderInfo: () => ({ name: 'primary', model: 'test-model' }),
      };

      const fallbackAdapter: ProviderAdapter = {
        name: 'fallback',
        model: 'fallback-model',
        async* stream() {
          yield { type: 'text_delta', delta: 'Fallback' };
          yield { type: 'done', stopReason: 'end_turn' };
        },
        async call() { throw new Error('not used'); },
        healthCheck: async () => true,
        getProviderInfo: () => ({ name: 'fallback', model: 'fallback-model' }),
      };

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        fallbacks: [fallbackConfig],
        maxAttempts: 1,
        retryDelayMs: 0,
        events: { emit: () => {} },
        providerFactory: legacyTestProviderFactory((connection) =>
            connection.providerId === fallbackConfig.providerId ? fallbackAdapter : primaryAdapter,),
      });

      const chunks: LLMStreamChunk[] = [];
      for await (const chunk of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(chunk);
      }

      // 应收到 primary 的 provider_failed
      expect(chunks.some(c => c.type === 'provider_failed' && c.provider === 'primary')).toBe(true);

      // 应收到 fallback 的内容
      expect(chunks.some(c => c.type === 'text_delta' && c.delta === 'Fallback')).toBe(true);
      expect(chunks.some(c => c.type === 'done')).toBe(true);

      // 0-chunk 统一记为 primary 的 unknown 恢复事实，不再发射 breaker 事件。
      const primaryState = providerStatesOf(service).find(
        (state: any) => state.providerId === service.getProviderIdentities()[0],
      );
      expect(primaryState).toMatchObject({
        status: 'waiting',
        lastError: { class: 'unknown' },
        consecutiveFailures: 1,
      });
    });

    it('should throw LLMAllProvidersFailedError when all providers yield 0 chunks', async () => {
      const emptyAdapter: ProviderAdapter = {
        name: 'primary',
        model: 'test-model',
        async* stream() { return; },
        async call() { throw new Error('not used'); },
        healthCheck: async () => true,
        getProviderInfo: () => ({ name: 'primary', model: 'test-model' }),
      };

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: primaryConfig,
        fallbacks: [],
        maxAttempts: 1,
        retryDelayMs: 0,
        events: { emit: () => {} },
        providerFactory: legacyTestProviderFactory((_connection) => emptyAdapter),
      });

      await expect(async () => {
        for await (const _ of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
          // drain
        }
      }).rejects.toThrow(LLMAllProvidersFailedError);
    });
  });

describe('createLLMOrchestrator factory', () => {
  const mockAdapter: ProviderAdapter = {
    name: 'mock',
    model: 'mock-model',
    call: async () => ({} as any),
    stream: async function* () {},
    healthCheck: async () => true,
    getProviderInfo: () => ({ name: 'mock', model: 'mock-model' }),
  };

  const mockConfig: ProviderConnection = testProviderConnection({
    name: 'mock',
    apiKey: 'test-key',
    model: 'mock-model',
    temperature: 0.7,
    timeoutMs: TEST_LLM_TIMEOUT_MS,
    apiFormat: 'anthropic',
  });

  it('returns LLMOrchestratorImpl instance', () => {
    const orchestrator = createLLMOrchestrator({
      lifecycle: { mode: 'ephemeral' },
      primary: mockConfig,
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: () => {} },
      providerFactory: legacyTestProviderFactory((_connection) => mockAdapter),
    });
    expect(orchestrator).toBeInstanceOf(LLMOrchestratorImpl);
  });

  it('forwards config through to underlying impl', async () => {
    const configAdapter: ProviderAdapter = {
      ...mockAdapter,
      name: 'config-test',
      model: 'test-model',
      call: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
      }),
    };
    const orchestrator = createLLMOrchestrator({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({
        name: 'config-test',
        apiKey: 'test-key',
        model: 'test-model',
        temperature: 0.7,
        timeoutMs: TEST_LLM_TIMEOUT_MS,
        apiFormat: 'anthropic',
      }),
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: () => {} },
      providerFactory: legacyTestProviderFactory((_connection) => configAdapter),
    });
    await orchestrator.call({ messages: [{ role: 'user', content: 'hi' }] });
    const info = orchestrator.getProviderInfo();
    expect(info).toEqual(expect.objectContaining({
      name: 'config-test',
      model: 'test-model',
    }));
  });
});
