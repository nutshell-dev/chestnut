import { legacyProviderFactory } from './provider-test-fixtures.js';
import { mockProviderFactory } from './provider-test-fixtures.js';
/**
 * SDK client cache invariants — mechanical merge of the following source files
 * (no assertion logic changed):
 *  - sdk-client-cache.test.ts
 *  - sdk-client-cache-key.test.ts
 */

import { describe, it, expect } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type {
  LLMEventSink,
  LLMEvent,
  LLMResponse,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
import type { ProviderConnection } from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';
import { DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/index.js';

/** Cache-identity fixture only; no request waits on this positive provider timeout. */

/**
 * Phase 1374 sub-3: SDK client cache (instance-lifetime)
 * Reverse test ≥3项: 2 call sequential same config + cache hit verify + audit emit
 */
describe('sdk-client-cache', () => {
  function createMockSink() {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = {
      emit(event: LLMEvent) { emitted.push(event); }
    };
    return { sink, emitted };
  }

  function createMockProvider(name: string): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call() {
        return {
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
        } as LLMResponse;
      },
      async *stream() {
        yield { type: 'done' };
      },
    };
  }

  describe('phase 1374 sub-3: SDK client cache', () => {
    it('cache miss on first creation + cache hit on same config', () => {
      const { sink, emitted } = createMockSink();
      const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'anthropic' },
        fallbacks: [
          { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'anthropic' },
        ],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
        events: sink,

        providerFactory: mockProviderFactory,
      });

      // primary = miss, fallback = hit (same config)
      const misses = emitted.filter(e => e.type === 'sdk_client_cache_miss');
      const hits = emitted.filter(e => e.type === 'sdk_client_cache_hit');
      expect(misses.length).toBe(1);
      expect(hits.length).toBe(1);
      expect(misses[0]).toMatchObject({ protocol: 'anthropic', model: 'm1' });
      expect(hits[0]).toMatchObject({ protocol: 'anthropic', model: 'm1' });

      // Verify same provider instance is reused
      const primary = internalsOf(orchestrator).providerRuntime.primary();
      const fallback = internalsOf(orchestrator).providerRuntime.fallbacks()[0];
      expect(primary).toBe(fallback);
    });

    it('cache miss for different configs', () => {
      const { sink, emitted } = createMockSink();
      new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'anthropic' },
        fallbacks: [
          { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'key-def', identity: 'key-def' }, model: 'm2', apiFormat: 'openai' },
        ],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
        events: sink,

        providerFactory: mockProviderFactory,
      });

      const misses = emitted.filter(e => e.type === 'sdk_client_cache_miss');
      expect(misses.length).toBe(2);
      expect(misses[0]).toMatchObject({ protocol: 'anthropic', model: 'm1' });
      expect(misses[1]).toMatchObject({ protocol: 'openai', model: 'm2' });

      const hits = emitted.filter(e => e.type === 'sdk_client_cache_hit');
      expect(hits.length).toBe(0);
    });

    it('cache is instance-local (different orchestrators do not share)', () => {
      const { sink: sink1 } = createMockSink();
      const { sink: sink2 } = createMockSink();

      const orch1 = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'anthropic' },
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
        events: sink1,

        providerFactory: mockProviderFactory,
      });

      const orch2 = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'anthropic' },
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
        events: sink2,

        providerFactory: mockProviderFactory,
      });

      const p1 = internalsOf(orch1).providerRuntime.primary();
      const p2 = internalsOf(orch2).providerRuntime.primary();
      // Different orchestrator instances should have different provider objects
      // because cache is per-instance
      expect(p1).not.toBe(p2);
    });
  });
});

/**
 * Phase 450 (review-round3 §3): SDK client cache key 含全部 endpoint-determining
 * 字段（apiFormat / model / baseUrl / apiKey hash）反向测试。
 *
 * 改前 key = ${apiFormat}:${model}:${apiKey.slice(-8)}、缺 baseUrl + 末 8 位明文。
 * 改后 key = ${apiFormat}:${model}:${baseUrl ?? 'default'}:${sha256(apiKey).slice(0,8)}。
 */
describe('sdk-client-cache-key', () => {
  function createMockSink() {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = {
      emit(event: LLMEvent) { emitted.push(event); },
    };
    return { sink, emitted };
  }

  describe('SDK client cache key (phase 450 review)', () => {
    it('不同 baseUrl 不共享 client（同 apiFormat+model+apiKey）', () => {
      const { sink, emitted } = createMockSink();
      new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'openai', baseUrl: 'https://api.openai.com/v1' },
        fallbacks: [
          { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'openai', baseUrl: 'https://my-proxy.example/v1' },
        ],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
        events: sink,

        providerFactory: mockProviderFactory,
      });
      // 改前会 cache_hit（key 不含 baseUrl）；改后 2 miss
      const misses = emitted.filter(e => e.type === 'sdk_client_cache_miss');
      const hits = emitted.filter(e => e.type === 'sdk_client_cache_hit');
      expect(misses.length).toBe(2);
      expect(hits.length).toBe(0);
    });

    it('不同 apiKey 不共享 client（hash 区分末位 collision）', () => {
      const { sink, emitted } = createMockSink();
      // 两个末 8 位相同的 apiKey、前缀不同 → 改前 key 同（slice(-8)）、改后 hash 不同
      new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'aaaaaaaa-coll-1234', identity: 'aaaaaaaa-coll-1234' }, model: 'm1', apiFormat: 'openai' },
        fallbacks: [
          { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'bbbbbbbb-coll-1234', identity: 'bbbbbbbb-coll-1234' }, model: 'm1', apiFormat: 'openai' },
        ],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
        events: sink,

        providerFactory: mockProviderFactory,
      });
      const misses = emitted.filter(e => e.type === 'sdk_client_cache_miss');
      expect(misses.length).toBe(2);
    });

    it('同 cfg（apiFormat+model+baseUrl+apiKey）复用 cache：1 miss + N-1 hit', () => {
      const { sink, emitted } = createMockSink();
      const cfg = { providerId: 'p', authentication: { kind: 'api_key' as const, value: 'k', identity: 'k' }, model: 'm', apiFormat: 'anthropic' as const, baseUrl: 'https://x.com' };
      new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: cfg,
        fallbacks: [cfg, cfg, cfg],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
        events: sink,

        providerFactory: mockProviderFactory,
      });
      const misses = emitted.filter(e => e.type === 'sdk_client_cache_miss');
      const hits = emitted.filter(e => e.type === 'sdk_client_cache_hit');
      expect(misses.length).toBe(1);
      expect(hits.length).toBe(3);
    });

    it('Phase 899: 不同 name 不共享 client（同 apiFormat+model+baseUrl+apiKey）', () => {
      const { sink, emitted } = createMockSink();
      new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com' },
        fallbacks: [
          { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'key-abc', identity: 'key-abc' }, model: 'm1', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com' },
        ],
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
        events: sink,

        providerFactory: mockProviderFactory,
      });
      // 改前 name 不参与 key；改后不同 name → 2 miss
      const misses = emitted.filter(e => e.type === 'sdk_client_cache_miss');
      const hits = emitted.filter(e => e.type === 'sdk_client_cache_hit');
      expect(misses.length).toBe(2);
      expect(hits.length).toBe(0);
    });
  });
});


function createExtendedSink() {
  const emitted: LLMEvent[] = [];
  const sink: LLMEventSink = { emit(event: LLMEvent) { emitted.push(event); } };
  return { sink, emitted };
}

function createExtendedProvider(config: ProviderConnection): ProviderAdapter {
  return {
    name: config.providerId,
    model: config.model,
    async call() { return { content: [], stop_reason: 'end_turn' } as LLMResponse; },
  };
}

describe('Phase 2027 extended provider identity cache', () => {
  const base: ProviderConnection = { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'key', identity: 'key' }, model: 'model-a', apiFormat: 'anthropic', defaults: { temperature: 0, timeoutMs: DEFAULT_LLM_TIMEOUT_MS } };

  it.each([
    ['authentication.profile', { authentication: { kind: 'api_key' as const, value: 'key', identity: 'key', profile: 'oauth' as const } }],
    ['authentication.identity', { authentication: { kind: 'api_key' as const, value: 'key', identity: 'account-a' } }],
    ['providerId', { providerId: 'metadata-a' }],
    ['baseUrl', { baseUrl: 'https://metadata.example.test/v1' }],
  ])('%s 变化不复用保存旧完整连接的 adapter', (_field, patch) => {
    const { sink, emitted } = createExtendedSink();
    const created: unknown[] = [];
    const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: base,
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
      events: sink,
      providerFactory: legacyProviderFactory((config) => {
        created.push(config);
        return createExtendedProvider(config);
      }),
    });
    const before = internalsOf(orchestrator).providerRuntime.primary();
    const beforeId = internalsOf(orchestrator).providerRuntime.providerIds()[0];
    const beforeOperationalId = internalsOf(orchestrator).providerRuntime.operationalIdentities()[0];

    orchestrator.reloadConfig({
      primary: { ...base, ...patch },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；本 fixture 只测 cache/config 身份。
      events: sink,
      providerFactory: legacyProviderFactory((config) => {
        created.push(config);
        return createExtendedProvider(config);
      }),
    });

    expect(internalsOf(orchestrator).providerRuntime.primary()).not.toBe(before);
    // Ephemeral entry identity is positional; the execution version and SDK
    // adapter still change for every operational input change above.
    expect(internalsOf(orchestrator).providerRuntime.providerIds()[0]).toBe(beforeId);
    expect(internalsOf(orchestrator).providerRuntime.operationalIdentities()[0]).not.toBe(beforeOperationalId);
    expect(created).toHaveLength(2);
    expect(created[1]).toMatchObject(patch);
    expect(emitted.filter(event => event.type === 'sdk_client_cache_miss')).toHaveLength(2);
  });
});
