import { legacyTestProviderFactory } from '../helpers/llm-provider.js';
/**
 * LLMOrchestrator stream failover 测试
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../src/foundation/llm-orchestrator/orchestrator.js';
import type { LLMEventSink, LLMEvent } from '../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall } from '../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
type ProviderStreamChunk = llmProviderCall.ProviderStreamChunk;
import type { LLMStreamChunk } from '../../src/foundation/llm-orchestrator/index.js';
import { DEFAULT_LLM_TIMEOUT_MS } from '../../src/foundation/llm-orchestrator/index.js';
import {
  LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
  DEFAULT_LLM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS,
  DEFAULT_RETRY_DELAY_MS,
} from '../../src/foundation/llm-orchestrator/defaults.js';
import { LLMAllProvidersFailedError } from '../../src/foundation/llm-orchestrator/errors.js';
import { LLMError, LLMNetworkError, LLMTimeoutError } from '../../src/foundation/llm-provider/errors.js';
import { pauseAutonomousProbe, providerStatesOf, replaceProviderStates } from './llm-orchestrator/test-internals.js';
import { testProviderConnection } from '../helpers/llm-provider.js';

// Mock provider factory

const noopSink: LLMEventSink = { emit: () => {} };

function createMockSink() {
  const emitted: LLMEvent[] = [];
  const sink: LLMEventSink = {
    emit(event: LLMEvent) { emitted.push(event); }
  };
  return { sink, emitted };
}
function createMockProvider(name: string, streamImpl?: () => AsyncGenerator<ProviderStreamChunk>): ProviderAdapter {
  return {
    name,
    model: 'mock-model',
    async call() {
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

// Inject mock providers through the neutral connection factory seam.

describe('LLMOrchestratorImpl - stream failover', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should yield chunks from primary when successful', async () => {
    const primary = createMockProvider('primary', async function* () {
      yield { type: 'text_delta', delta: 'Hello' };
      yield { type: 'text_delta', delta: ' World' };
      yield { type: 'done' };
    });

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((_connection) => primary),});
    
    // Replace internal provider with mock

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [] })) {
      chunks.push(chunk);
    }

    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toEqual({ type: 'text_delta', delta: 'Hello' });
    expect(chunks[1]).toEqual({ type: 'text_delta', delta: ' World' });
    expect(chunks[2]).toEqual({ type: 'done' });
  });

  it('should failover to fallback when primary fails before any chunk', async () => {
    const primary = createMockProvider('primary', async function* () {
      throw new Error('Primary connection failed');  // 无 yield，直接抛
    });

    const fallback = createMockProvider('fallback', async function* () {
      yield { type: 'text_delta', delta: 'Fallback chunk 1' };
      yield { type: 'text_delta', delta: 'Fallback chunk 2' };
      yield { type: 'done' };
    });

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fallback', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary, fallback].find(provider => provider.name === connection.providerId)!),});

    // Replace internal providers with mocks

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [] })) {
      chunks.push(chunk);
    }

    // primary 失败会发一个 provider_failed 通知 chunk，随后 fallback 输出真实流
    expect(chunks).toHaveLength(4);
    expect(chunks[0].type).toBe('provider_failed');
    expect((chunks[0] as { provider?: string }).provider).toBe('primary');
    expect(chunks[1]).toEqual({ type: 'text_delta', delta: 'Fallback chunk 1' });
    expect(chunks[2]).toEqual({ type: 'text_delta', delta: 'Fallback chunk 2' });
    expect(chunks[3]).toEqual({ type: 'done' });

    // currentProviderIndex !== -1 means using fallback
    expect((service as any).currentProviderIndex).not.toBe(-1);
  });

  it('should throw original error when no fallback available', async () => {
    const primary = createMockProvider('primary', async function* () {
      throw new Error('Primary connection failed');  // 无 yield，直接抛
    });

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary].find(provider => provider.name === connection.providerId)!),});
    
    // Replace internal provider with mock (no fallback)
    (service as any).fallback = undefined;

    const chunks: LLMStreamChunk[] = [];
    let caughtError: Error | undefined;

    try {
      for await (const chunk of service.stream({ messages: [] })) {
        chunks.push(chunk);
      }
    } catch (err) {
      caughtError = err as Error;
    }

    // 单独 provider 失败时会 yield 一条 provider_failed 通知，再抛出汇总错误
    expect(chunks).toHaveLength(1);
    expect(chunks[0].type).toBe('provider_failed');
    expect((chunks[0] as { provider?: string }).provider).toBe('primary');

    // Should throw with an error indicating all providers failed
    expect(caughtError).toBeDefined();
    expect(caughtError!.message).toContain('All LLM providers failed');
  });

  it('should yield reset and failover after partial yield on mid-stream error (H4)', async () => {
    const primary = createMockProvider('primary', async function* () {
      yield { type: 'text_delta', delta: 'partial' } as ProviderStreamChunk;
      throw new Error('mid-stream disconnect');
    });

    const fallback = createMockProvider('fallback', async function* () {
      yield { type: 'text_delta', delta: 'fallback' } as ProviderStreamChunk;
      yield { type: 'done' } as ProviderStreamChunk;
    });

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fallback', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 2,   // 即使有重试机会也不应重试 mid-stream
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary, fallback].find(provider => provider.name === connection.providerId)!),});

    const received: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [] })) {
      received.push(chunk);
    }

    // 收到 partial chunk、reset chunk，然后 failover 到 fallback
    expect(received.some(c => c.type === 'text_delta' && c.delta === 'partial')).toBe(true);
    const resetChunk = received.find(c => c.type === 'reset');
    expect(resetChunk).toBeDefined();
    expect(resetChunk).toMatchObject({ provider: 'primary' });
    expect(received.some(c => c.type === 'text_delta' && c.delta === 'fallback')).toBe(true);
    expect(received.some(c => c.type === 'done')).toBe(true);
  });

  it('should retry same provider before first chunk if no chunks yielded (H4)', async () => {
    let attempt = 0;
    const primary = createMockProvider('primary', async function* () {
      attempt++;
      if (attempt === 1) throw new Error('transient connection error');  // 第一次无 yield
      yield { type: 'text_delta', delta: 'retry ok' } as ProviderStreamChunk;
      yield { type: 'done' } as ProviderStreamChunk;
    });

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      maxAttempts: 2,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary].find(provider => provider.name === connection.providerId)!),});

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [] })) {
      chunks.push(chunk);
    }

    expect(attempt).toBe(2);  // 重试了一次
    expect(chunks.some(c => 'delta' in c && c.delta === 'retry ok')).toBe(true);
  });

  // Phase 20: getProviderInfo()
  it('should getProviderInfo() return isFallback=false when primary succeeds', async () => {
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test-model', apiFormat: 'anthropic' as const }),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [createMockProvider('primary')].find(provider => provider.name === connection.providerId)!),});

    await service.call({ messages: [] });

    const info = service.getProviderInfo()!;
    expect(info.isFallback).toBe(false);
    expect(info.name).toBe('primary');
  });

  it('should getProviderInfo() return isFallback=true after fallback takes over', async () => {
    const badPrimary = createMockProvider('bad-primary');
    (badPrimary as any).call = async () => { throw new Error('primary failed'); };

    const goodFallback = createMockProvider('fb');

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fb', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => connection.providerId === 'fb' ? goodFallback : badPrimary),});

    await service.call({ messages: [] });

    const info = service.getProviderInfo()!;
    expect(info.isFallback).toBe(true);
    expect(info.name).toBe('fb');
  });

  it('should throw if stream not supported', async () => {
    const primary = {
      name: 'no-stream-provider',
      model: 'test',
      async call() {
        return { content: [], stop_reason: 'end_turn' };
      },
      // No stream method
    } as any;

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((_connection) => primary),});
    

    let caughtError: Error | undefined;
    try {
      for await (const chunk of service.stream({ messages: [] })) {
        // should not reach here
      }
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).toBeInstanceOf(LLMAllProvidersFailedError);
    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError!.message).toContain('All LLM providers failed');
  });

  it('should yield reset chunk and failover to fallback on mid-stream LLMTimeoutError', async () => {
    const primary = createMockProvider('primary', async function* () {
      yield { type: 'text_delta', delta: 'partial text' } as ProviderStreamChunk;
      throw new LLMTimeoutError('primary', DEFAULT_LLM_TIMEOUT_MS);
    });

    const fallback = createMockProvider('fallback', async function* () {
      yield { type: 'text_delta', delta: 'fallback response' } as ProviderStreamChunk;
      yield { type: 'done' } as ProviderStreamChunk;
    });

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fallback', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary, fallback].find(provider => provider.name === connection.providerId)!),});

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [] })) {
      chunks.push(chunk);
    }

    // Should have: partial text, reset chunk, fallback response, done
    expect(chunks.some(c => c.type === 'reset')).toBe(true);
    const resetChunk = chunks.find(c => c.type === 'reset')!;
    expect(resetChunk.provider).toBe('primary');
    expect(resetChunk.timeoutMs).toBe(DEFAULT_LLM_TIMEOUT_MS);
    expect(chunks.some(c => 'delta' in c && c.delta === 'fallback response')).toBe(true);
  });

  it('should throw LLMAllProvidersFailedError when all providers time out mid-stream', async () => {
    const primary = createMockProvider('primary', async function* () {
      yield { type: 'text_delta', delta: 'partial' } as ProviderStreamChunk;
      throw new LLMTimeoutError('primary', DEFAULT_LLM_TIMEOUT_MS);
    });

    const fallback = createMockProvider('fallback', async function* () {
      yield { type: 'text_delta', delta: 'fallback partial' } as ProviderStreamChunk;
      throw new LLMTimeoutError('fallback', DEFAULT_LLM_TIMEOUT_MS);
    });

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fallback', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary, fallback].find(provider => provider.name === connection.providerId)!),});

    let caughtError: Error | undefined;
    const chunks: LLMStreamChunk[] = [];
    try {
      for await (const chunk of service.stream({ messages: [] })) {
        chunks.push(chunk);
      }
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).toBeInstanceOf(LLMAllProvidersFailedError);
    // Both reset chunks should have been yielded before final error
    expect(chunks.filter(c => c.type === 'reset')).toHaveLength(2);
  });

  it('should try primary again on next call even if previous streaming used fallback', async () => {
    let primaryAttempts = 0;

    const primary = createMockProvider('primary', async function* () {
      primaryAttempts++;
      if (primaryAttempts === 1) {
        throw new Error('primary down');  // 第一次失败
      }
      yield { type: 'text_delta', delta: 'primary back' } as ProviderStreamChunk;
      yield { type: 'done' } as ProviderStreamChunk;
    });

    const fallback = createMockProvider('fallback', async function* () {
      yield { type: 'text_delta', delta: 'fallback ok' } as ProviderStreamChunk;
      yield { type: 'done' } as ProviderStreamChunk;
    });

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fallback', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary, fallback].find(provider => provider.name === connection.providerId)!),});

    // First call: primary fails, fallback succeeds
    const chunks1: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [] })) chunks1.push(chunk);
    expect(chunks1.some(c => 'delta' in c && c.delta === 'fallback ok')).toBe(true);

    // 测试显式隔离选择/健康事实，验证 primary 路径
    isolatePrimaryAttempt(service);

    // Second call: primary must be tried again (regression test for startIndex bug)
    const chunks2: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [] })) chunks2.push(chunk);
    expect(primaryAttempts).toBe(2);  // old bug: primary was skipped, this would be 1
    expect(chunks2.some(c => 'delta' in c && c.delta === 'primary back')).toBe(true);
  });

  describe('Orchestrator getProviderInfo + healthCheck (phase 616)', () => {
    it('全失败 throw 后 getProviderInfo fallback 到 primary（lastSuccessProvider 不更新）', async () => {
      const badPrimary = createMockProvider('p');
      (badPrimary as any).call = async () => { throw new Error('primary failed'); };

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: testProviderConnection({ name: 'p', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
        fallbacks: [],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
        events: noopSink,
      
  providerFactory: legacyTestProviderFactory((connection) => [badPrimary].find(provider => provider.name === connection.providerId)!),});

      await expect(service.call({ messages: [] })).rejects.toThrow();
      expect(service.getProviderInfo()).toEqual({ name: 'p', model: 'mock-model', isFallback: false });
    });

    it('成功 call 后 getProviderInfo 返成功 adapter info', async () => {
      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'foo', apiFormat: 'anthropic' as const }),
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
        events: noopSink,
      
  providerFactory: legacyTestProviderFactory((connection) => [createMockProvider('primary')].find(provider => provider.name === connection.providerId)!),});

      await service.call({ messages: [] });
      expect(service.getProviderInfo()).toEqual({ name: 'primary', model: 'mock-model', isFallback: false });
    });

    it('mid-stream failover 后再失败 / getProviderInfo 仍返之前成功 provider info', async () => {
      const badPrimary = createMockProvider('p');
      (badPrimary as any).call = async () => { throw new Error('primary failed'); };
      const goodFallback = createMockProvider('fb');

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: testProviderConnection({ name: 'p', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
        fallbacks: [testProviderConnection({ name: 'fb', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
        events: noopSink,
      
  providerFactory: legacyTestProviderFactory((connection) => [badPrimary, goodFallback].find(provider => provider.name === connection.providerId)!),});

      await service.call({ messages: [] });
      const beforeFail = service.getProviderInfo();
      expect(beforeFail).toEqual({ name: 'fb', model: 'mock-model', isFallback: true });

      // Now make fallback fail too
      (goodFallback as any).call = async () => { throw new Error('fallback failed'); };
      await expect(service.call({ messages: [] })).rejects.toThrow();
      expect(service.getProviderInfo()).toEqual(beforeFail);
    });

    it('healthCheck primary fail / fallback success → return true + emit healthcheck_failed for primary only', async () => {
      const badPrimary = createMockProvider('p');
      (badPrimary as any).call = async () => { throw new Error('primary failed'); };
      const goodFallback = createMockProvider('fb');

      const { sink, emitted } = createMockSink();
      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: testProviderConnection({ name: 'p', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
        fallbacks: [testProviderConnection({ name: 'fb', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
        events: sink,
      
  providerFactory: legacyTestProviderFactory((connection) => [badPrimary, goodFallback].find(provider => provider.name === connection.providerId)!),});

      expect(await service.healthCheck()).toBe(true);
      const failedEvents = emitted.filter((e: any) => e.type === 'healthcheck_failed');
      expect(failedEvents).toHaveLength(1);
      expect(failedEvents[0].provider).toBe('p');
    });

    it('healthCheck 全失败 → return false + emit healthcheck_failed for each provider', async () => {
      const badPrimary = createMockProvider('p');
      (badPrimary as any).call = async () => { throw new Error('primary failed'); };
      const badFallback1 = createMockProvider('fb1');
      (badFallback1 as any).call = async () => { throw new Error('fb1 failed'); };
      const badFallback2 = createMockProvider('fb2');
      (badFallback2 as any).call = async () => { throw new Error('fb2 failed'); };

      const { sink, emitted } = createMockSink();
      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: testProviderConnection({ name: 'p', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
        fallbacks: [testProviderConnection({ name: 'fb1', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }), testProviderConnection({ name: 'fb2', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
        events: sink,
      
  providerFactory: legacyTestProviderFactory((connection) => [badPrimary, badFallback1, badFallback2].find(provider => provider.name === connection.providerId)!),});

      expect(await service.healthCheck()).toBe(false);
      const failedEvents = emitted.filter((e: any) => e.type === 'healthcheck_failed');
      expect(failedEvents).toHaveLength(3);
    });
  });
});

/** 测试隔离候选选择/恢复 fixture；保留每个候选的完整健康证据，仅清除恢复与 sticky 状态。 */
function isolatePrimaryAttempt(service: LLMOrchestratorImpl): void {
  replaceProviderStates(service, providerStatesOf(service).map(provider => ({
    providerId: provider.providerId,
    operationalIdentity: provider.operationalIdentity,
    status: 'available',
  })));
}

// Phase 2058: unified provider recovery
describe('LLMOrchestratorImpl - provider recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should skip primary until the initial transient retryAt', async () => {
    let primaryCallCount = 0;
    const failingPrimary: ProviderAdapter = {
      name: 'primary',
      model: 'x',
      async call() {
        primaryCallCount++;
        throw new LLMNetworkError('primary', new Error('primary down'));
      },
      async *stream() { throw new Error('primary down'); },
    };

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p', apiKey: 'x', model: 'x', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fb', apiKey: 'x', model: 'x', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => connection.providerId === 'fb' ? createMockProvider('fallback') : failingPrimary),});

    await service.call({ messages: [] });
    pauseAutonomousProbe(service);

    const primaryState = providerStatesOf(service).find(
      (state: any) => state.providerId === service.getProviderIdentities()[0],
    );
    expect(primaryState).toMatchObject({
      status: 'waiting',
      lastError: { class: 'transient' },
      consecutiveFailures: 1,
    });
    expect(primaryState.retryAt).toBe(primaryState.lastError.at + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);

    await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS - 1);
    await service.call({ messages: [] });
    expect(primaryCallCount).toBe(1);
    expect(primaryState.status).toBe('waiting');
  });

  it('should allow a real business probe at retryAt and mark primary available on success', async () => {
    let primaryAttempts = 0;
    let primaryShouldFail = true;
    const probePrimary: ProviderAdapter = {
      name: 'primary',
      model: 'x',
      async call() {
        primaryAttempts++;
        if (primaryShouldFail) throw new LLMNetworkError('primary', new Error('down'));
        return { content: [{ type: 'text' as const, text: 'ok' }], stop_reason: 'end_turn' as const };
      },
      async *stream() { yield { type: 'done' as const }; },
    };

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p', apiKey: 'x', model: 'x', apiFormat: 'anthropic' as const }),
      fallbacks: [],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((_connection) => probePrimary),});

    await expect(service.call({ messages: [] })).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    expect(primaryAttempts).toBe(1);
    pauseAutonomousProbe(service);

    primaryShouldFail = false;
    await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    await service.call({ messages: [] });

    expect(primaryAttempts).toBe(2);
    expect(service.getProviderInfo()!.isFallback).toBe(false);
    expect(providerStatesOf(service)[0]).toMatchObject({
      providerId: service.getProviderIdentities()[0],
      status: 'available',
      retryAt: undefined,
      consecutiveFailures: 0,
    });
  });

  it('should gate real attempts by retryAt and keep waiting after another failure', async () => {
    let primaryAttempts = 0;
    const failingPrimary: ProviderAdapter = {
      name: 'primary',
      model: 'x',
      async call() {
        primaryAttempts++;
        throw new LLMNetworkError('primary', new Error('down'));
      },
      async *stream() { throw new Error('down'); },
    };

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p', apiKey: 'x', model: 'x', apiFormat: 'anthropic' as const }),
      fallbacks: [],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((_connection) => failingPrimary),});

    await expect(service.call({ messages: [] })).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    pauseAutonomousProbe(service);

    await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS - 1);
    await expect(service.call({ messages: [] })).rejects.toThrow();
    expect(primaryAttempts).toBe(1);
    expect(providerStatesOf(service)[0]).toMatchObject({
      status: 'waiting',
      consecutiveFailures: 1,
    });

    await vi.advanceTimersByTimeAsync(1);
    await expect(service.call({ messages: [] })).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    expect(primaryAttempts).toBe(2);
    expect(providerStatesOf(service)[0]).toMatchObject({
      status: 'waiting',
      lastError: { class: 'transient' },
      consecutiveFailures: 2,
    });
  });

  it('should mark primary available after a real probe succeeds at retryAt', async () => {
    let primaryAttempts = 0;
    let primaryShouldFail = true;
    const probePrimary: ProviderAdapter = {
      name: 'primary',
      model: 'x',
      async call() {
        primaryAttempts++;
        if (primaryShouldFail) throw new LLMNetworkError('primary', new Error('down'));
        return { content: [{ type: 'text' as const, text: 'ok' }], stop_reason: 'end_turn' as const };
      },
      async *stream() { yield { type: 'done' as const }; },
    };

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p', apiKey: 'x', model: 'x', apiFormat: 'anthropic' as const }),
      fallbacks: [],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((_connection) => probePrimary),});

    await expect(service.call({ messages: [] })).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    pauseAutonomousProbe(service);

    primaryShouldFail = false;
    await vi.advanceTimersByTimeAsync(LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    await expect(service.probe()).resolves.toMatchObject({ ok: true, provider: 'primary' });

    expect(primaryAttempts).toBe(2);
    expect(providerStatesOf(service)[0]).toMatchObject({
      providerId: service.getProviderIdentities()[0],
      status: 'available',
      retryAt: undefined,
      consecutiveFailures: 0,
    });
  });

  it('should throw LLMAllProvidersFailedError when all providers fail', async () => {
    const badPrimary: ProviderAdapter = {
      name: 'p1', model: 'x',
      async call() { throw new Error('p1 down'); },
      async *stream() { throw new Error('p1 down'); },
    };
    const badFallback: ProviderAdapter = {
      name: 'p2', model: 'x',
      async call() { throw new Error('p2 down'); },
      async *stream() { throw new Error('p2 down'); },
    };

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p1', apiKey: 'x', model: 'x', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'p2', apiKey: 'x', model: 'x', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [badPrimary, badFallback].find(provider => provider.name === connection.providerId)!),});

    await expect(service.call({ messages: [] }))
      .rejects.toBeInstanceOf(LLMAllProvidersFailedError);
  });
});


describe('LLMOrchestratorImpl - external abort signal', () => {
  it('throws AbortError without trying next provider when signal is already aborted', async () => {
    const primary = createMockProvider('primary');
    const fallback = createMockProvider('fallback');

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fallback', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary, fallback].find(provider => provider.name === connection.providerId)!),});

    const ac = new AbortController();
    ac.abort();

    await expect(async () => {
      for await (const _ of service.stream({ messages: [], signal: ac.signal })) {}
    }).rejects.toThrow(/aborted/i);
  });

  it('throws AbortError from mid-stream without yielding reset/provider_failed', async () => {
    const primary = createMockProvider('primary', async function* () {
      yield { type: 'text_delta', delta: 'hi' } as ProviderStreamChunk;
      const err = new Error('Execution aborted');
      err.name = 'AbortError';
      throw err;
    });
    const fallbackStream = vi.fn(async function* () {
      yield { type: 'done' } as ProviderStreamChunk;
    });
    const fallback = createMockProvider('fallback', fallbackStream);

    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fallback', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary, fallback].find(provider => provider.name === connection.providerId)!),});

    const iter = service.stream({ messages: [] });
    const first = await iter.next();
    expect(first.value).toEqual({ type: 'text_delta', delta: 'hi' });

    await expect(iter.next()).rejects.toThrow(/aborted/i);
    expect(fallbackStream).not.toHaveBeenCalled();
  });


  it('aborts immediately during call() backoff delay without waiting', async () => {
    vi.useFakeTimers();
    try {
      const primary: ProviderAdapter = {
        name: 'primary',
        model: 'test',
        async call() { throw new Error('transient'); },
        async *stream() { throw new Error('n/a'); },
      };

      const ac = new AbortController();
      const service = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
        maxAttempts: 3,
        retryDelayMs: DEFAULT_RETRY_DELAY_MS,
        events: { emit(event: LLMEvent) { if (event.type === 'retry_scheduled') ac.abort(); } },
        providerFactory: legacyTestProviderFactory((connection) => [primary].find(provider => provider.name === connection.providerId)!),
      });

      await expect(service.call({ messages: [], signal: ac.signal }))
        .rejects.toThrow(/aborted/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts immediately during stream() backoff delay without waiting', async () => {
    vi.useFakeTimers();
    try {
      const primary: ProviderAdapter = {
        name: 'primary',
        model: 'test',
        async call() { return { content: [], stop_reason: 'end_turn' }; },
        async *stream() {
          throw new Error('transient');
        },
      };

      const ac = new AbortController();
      const service = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: testProviderConnection({ name: 'primary', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
        maxAttempts: 3,
        retryDelayMs: DEFAULT_RETRY_DELAY_MS,
        events: { emit(event: LLMEvent) { if (event.type === 'retry_scheduled') ac.abort(); } },
        providerFactory: legacyTestProviderFactory((connection) => [primary].find(provider => provider.name === connection.providerId)!),
      });

      const runP = (async () => {
        for await (const _ of service.stream({ messages: [], signal: ac.signal })) {}
      })();
      await expect(runP).rejects.toThrow(/aborted/i);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LLMOrchestratorImpl - events (Phase 254)', () => {
  it('emits provider_attempt_failed when primary throws', async () => {
    const { sink, emitted } = createMockSink();
    const failingAdapter = createMockProvider('p1');
    (failingAdapter as any).call = async () => { throw new Error('timeout'); };
    const svc = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p1', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: sink,
    
  providerFactory: legacyTestProviderFactory((connection) => [failingAdapter].find(provider => provider.name === connection.providerId)!),});

    await expect(svc.call({ messages: [] })).rejects.toThrow();
    expect(emitted.some(e => e.type === 'provider_attempt_failed' || e.type === 'provider_exhausted')).toBe(true);
  });

  it('emits retry_scheduled with correct backoffMs', async () => {
    vi.useFakeTimers();
    try {
      const { sink, emitted } = createMockSink();
      let calls = 0;
      const adapter = createMockProvider('p1');
      (adapter as any).call = async () => {
        if (calls++ < 1) throw new Error('transient');
        return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
      };
      const svc = new LLMOrchestratorImpl({
        lifecycle: { mode: 'ephemeral' },
        primary: testProviderConnection({ name: 'p1', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
        fallbacks: [],
        maxAttempts: 2,
        retryDelayMs: DEFAULT_RETRY_DELAY_MS,
        events: sink,
        providerFactory: legacyTestProviderFactory((connection) => [adapter].find(provider => provider.name === connection.providerId)!),
      });

      const callP = svc.call({ messages: [] });
      await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAY_MS * 2);
      await callP;
      const retryEvent = emitted.find(e => e.type === 'retry_scheduled');
      expect(retryEvent).toBeDefined();
      // M4 jitter: backoff = retryDelayMs * 2^attempt * [0.75, 1.25], capped at MAX_BACKOFF_MS
      const backoffMs = (retryEvent as any).backoffMs;
      expect(backoffMs).toBeGreaterThanOrEqual(DEFAULT_RETRY_DELAY_MS * 0.75);
      expect(backoffMs).toBeLessThanOrEqual(DEFAULT_RETRY_DELAY_MS * 1.25);
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits provider_exhausted + fallback_switched when primary exhausted', async () => {
    const { sink, emitted } = createMockSink();
    const primary = createMockProvider('p1');
    (primary as any).call = async () => { throw new Error('fail'); };
    const fallback = createMockProvider('fb1');
    const svc = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p1', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'fb1', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: sink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary, fallback].find(provider => provider.name === connection.providerId)!),});

    await svc.call({ messages: [] });
    expect(emitted.some(e => e.type === 'provider_exhausted')).toBe(true);
    expect(emitted.some(e => e.type === 'fallback_switched')).toBe(true);
  });

  it('emits healthcheck_failed on healthCheck error', async () => {
    const { sink, emitted } = createMockSink();
    const primary = createMockProvider('p1');
    (primary as any).call = async () => { throw new Error('health-fail'); };
    const svc = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p1', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: sink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary].find(provider => provider.name === connection.providerId)!),});

    const result = await svc.healthCheck();
    expect(result).toBe(false);
    expect(emitted.some(e => e.type === 'healthcheck_failed')).toBe(true);
  });

  it('emits stream_reset on mid-stream error', async () => {
    const { sink, emitted } = createMockSink();
    const primary = createMockProvider('p1', async function* () {
      yield { type: 'text_delta', delta: 'hi' };
      throw new Error('mid-stream-fail');
    });
    const svc = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p1', apiKey: 'test', model: 'test', apiFormat: 'anthropic' as const }),
      fallbacks: [],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: sink,
    
  providerFactory: legacyTestProviderFactory((connection) => [primary].find(provider => provider.name === connection.providerId)!),});

    const chunks: any[] = [];
    try {
      for await (const chunk of svc.stream({ messages: [] })) {
        chunks.push(chunk);
      }
    } catch {
      // expected: no fallback available
    }
    expect(emitted.some(e => e.type === 'stream_reset')).toBe(true);
  });
});

function makeSlowAdapter(name: string): ProviderAdapter {
  return {
    name,
    model: 'mock-model',
    async call(opts) {
      await new Promise<never>((_, reject) => {
        if (opts.signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
        opts.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
      throw new Error('unreachable');
    },
    async *stream(opts) {
      await new Promise<never>((_, reject) => {
        if (opts.signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
        opts.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
      throw new Error('unreachable');
    },
  };
}

describe('LLMOrchestratorImpl - idle failover', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('idle timeout on P1 → failover to P2 → success', async () => {
    const { sink, emitted } = createMockSink();
    const p1 = makeSlowAdapter('p1');
    const p2 = createMockProvider('p2', async function* () {
      yield { type: 'text_delta', delta: 'ok' };
      yield { type: 'done' };
    });

    const svc = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p1', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'p2', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: sink,
    
  providerFactory: legacyTestProviderFactory((connection) => [p1, p2].find(provider => provider.name === connection.providerId)!),});

    const chunks: LLMStreamChunk[] = [];
    const runP = (async () => {
      for await (const chunk of svc.stream({
        messages: [],
        streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
        streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS,
      })) {
        chunks.push(chunk);
      }
    })();
    await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS);
    await runP;

    expect(chunks.some(c => c.type === 'text_delta')).toBe(true);
    expect(emitted.filter(e => e.type === 'idle_failover_triggered').length).toBe(1);
    const ev = emitted.find(e => e.type === 'idle_failover_triggered') as any;
    expect(ev.provider).toBe('p1');
    expect(ev.ms).toBe(DEFAULT_LLM_IDLE_TIMEOUT_MS);
  });

  it('all providers idle timeout → LLMAllProvidersFailedError', async () => {
    const { sink, emitted } = createMockSink();
    const p1 = makeSlowAdapter('p1');
    const p2 = makeSlowAdapter('p2');

    const svc = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p1', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'p2', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: sink,
    
  providerFactory: legacyTestProviderFactory((connection) => [p1, p2].find(provider => provider.name === connection.providerId)!),});

    const caughtP = (async () => {
      for await (const _ of svc.stream({
        messages: [],
        streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
        streamIdleProbeTimeoutMs: DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS,
      })) {}
    })().catch(e => e);
    await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS + DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(DEFAULT_LLM_IDLE_TIMEOUT_MS + DEFAULT_STREAM_IDLE_PROBE_TIMEOUT_MS);
    expect(await caughtP).toBeInstanceOf(LLMAllProvidersFailedError);

    expect(emitted.filter(e => e.type === 'idle_failover_triggered').length).toBe(2);
  });

  it('user abort during idle failover → immediate throw, P2 not tried', async () => {
    const { sink, emitted } = createMockSink();
    let enteredResolve!: () => void;
    const entered = new Promise<void>(r => { enteredResolve = r; });
    const baseP1 = makeSlowAdapter('p1');
    const p1: ProviderAdapter = {
      ...baseP1,
      async *stream(opts) {
        enteredResolve();
        yield* baseP1.stream(opts);
      },
    };
    let p2Called = false;
    const p2: ProviderAdapter = {
      name: 'p2',
      model: 'm',
      async call() { return { content: [], stop_reason: 'end_turn' }; },
      async *stream() { p2Called = true; yield { type: 'done' }; },
    };

    const svc = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'p1', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'p2', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: sink,
      providerFactory: legacyTestProviderFactory((connection) => [p1, p2].find(provider => provider.name === connection.providerId)!),
    });

    const userCtrl = new AbortController();
    const runP = (async () => {
      for await (const _ of svc.stream({ messages: [], signal: userCtrl.signal, streamIdleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS })) {}
    })();
    const expectation = expect(runP).rejects.toThrow();

    await entered;
    userCtrl.abort();
    await expectation;

    expect(p2Called).toBe(false);
    expect(emitted.filter(e => e.type === 'idle_failover_triggered').length).toBe(0);
  });
});


describe('LLMOrchestratorImpl - context_exceeded failover (Phase 408)', () => {
  it('should failover when first provider returns context_window_exceeded done chunk', async () => {
    const mockProvider1 = createMockProvider('mock1', function* () {
      yield { type: 'done', stopReason: 'model_context_window_exceeded' };
    });
    const mockProvider2 = createMockProvider('mock2', function* () {
      yield { type: 'text_delta', delta: 'success' };
      yield { type: 'done', stopReason: 'end_turn' };
    });
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'mock1', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'mock2', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [mockProvider1, mockProvider2].find(provider => provider.name === connection.providerId)!),});

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of service.stream({ messages: [] })) {
      chunks.push(chunk);
    }

    expect(chunks).toContainEqual({ type: 'reset', provider: 'mock1' });
    expect(chunks.find(c => c.type === 'done' && c.stopReason === 'end_turn')).toBeDefined();
  });

  it('should throw when all providers return context_window_exceeded', async () => {
    const mockProvider1 = createMockProvider('mock1', function* () {
      yield { type: 'done', stopReason: 'model_context_window_exceeded' };
    });
    const mockProvider2 = createMockProvider('mock2', function* () {
      yield { type: 'done', stopReason: 'context_length_exceeded' };
    });
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'mock1', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'mock2', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: noopSink,
    
  providerFactory: legacyTestProviderFactory((connection) => [mockProvider1, mockProvider2].find(provider => provider.name === connection.providerId)!),});

    await expect(async () => {
      for await (const _ of service.stream({ messages: [] })) {}
    }).rejects.toThrow(LLMAllProvidersFailedError);
  });

  it('should emit context_exceeded_failover event', async () => {
    const { sink, emitted } = createMockSink();
    const mockProvider1 = createMockProvider('mock1', function* () {
      yield { type: 'done', stopReason: 'model_context_window_exceeded' };
    });
    const mockProvider2 = createMockProvider('mock2', function* () {
      yield { type: 'text_delta', delta: 'success' };
      yield { type: 'done', stopReason: 'end_turn' };
    });
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: testProviderConnection({ name: 'mock1', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const }),
      fallbacks: [testProviderConnection({ name: 'mock2', apiKey: 'k', model: 'm', apiFormat: 'anthropic' as const })],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持测试即时推进。
      events: sink,
    
  providerFactory: legacyTestProviderFactory((connection) => [mockProvider1, mockProvider2].find(provider => provider.name === connection.providerId)!),});

    for await (const _ of service.stream({ messages: [] })) {}

    expect(emitted).toContainEqual({
      type: 'context_exceeded_failover',
      provider: 'mock1',
      stopReason: 'model_context_window_exceeded',
    });
  });
});
