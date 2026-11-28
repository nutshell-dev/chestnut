import { legacyProviderFactory } from './provider-test-fixtures.js';
/**
 * Hedge cleanup invariants — mechanical merge of the following source files
 * (no assertion logic changed):
 *  - hedge-post-first-chunk-failure.test.ts
 *  - hedge-double-fail-generator-cleanup.test.ts
 *  - hedge-bwins-cleanup.test.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import type {
  LLMEventSink,
  LLMEvent,
  LLMResponse,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
type ProviderStreamChunk = llmProviderCall.ProviderStreamChunk;
import type { ProviderConnection } from './provider-test-fixtures.js';
import type { LLMStreamChunk } from '../../../src/foundation/llm-orchestrator/index.js';
import { internalsOf, providerStatesOf, replaceProviderStates } from './test-internals.js';

/** Named real-timer tracks used to construct each hedge winner/loser ordering. */
const HEDGE_SLOW_CALL_DELAY_MS = 500;
const HEDGE_FAST_CALL_DELAY_MS = 50;
const HEDGE_SLOW_STREAM_DELAY_MS = 500;
const HEDGE_PRIMARY_ERROR_STREAM_DELAY_MS = 50;
const HEDGE_QUICK_STREAM_DELAY_MS = 10;
const HEDGE_B_ERROR_STREAM_DELAY_MS = 20;

/**
 * Hedge drain post-first-chunk failure — reverse test for phase 903 B2
 *
 * When primary wins (first chunk) but drain throws mid-stream,
 * providerStates must record the failure + audit event emitted + error rethrown.
 */
describe('hedge-post-first-chunk-failure', () => {
  function createMockProvider(
    name: string,
    opts: {
      streamChunks?: ProviderStreamChunk[];
      streamError?: Error;
      streamErrorAfter?: number; // throw after N chunks
      callResponse?: any;
      callDelayMs?: number;
    } = {},
  ): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call(callOpts?: { signal?: AbortSignal }) {
        if (opts.callDelayMs) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, opts.callDelayMs);
            callOpts?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('AbortError'));
            });
          });
        }
        return opts.callResponse ?? {
          content: [{ type: 'text', text: `Response from ${name}` }],
          stop_reason: 'end_turn',
        };
      },
      stream: opts.streamChunks || opts.streamError || opts.streamErrorAfter !== undefined
        ? async function* (streamOpts?: { signal?: AbortSignal }) {
            const chunks = opts.streamChunks ?? [];
            let count = 0;
            for (const chunk of chunks) {
              yield chunk;
              count++;
              if (opts.streamErrorAfter !== undefined && count >= opts.streamErrorAfter) {
                throw opts.streamError ?? new Error('stream error');
              }
            }
            if (opts.streamError && chunks.length === 0) {
              throw opts.streamError;
            }
          }
        : undefined,
    };
  }

  function createOrchestrator(primary: ProviderAdapter, fallbacks: ProviderAdapter[]) {
    const noopSink: LLMEventSink = { emit: () => {} };
    const findAdapter = (cfg: ProviderConnection) => {
      if (cfg.providerId === primary.name) return primary;
      return fallbacks.find(fb => fb.name === cfg.providerId) ?? primary;
    };
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
      fallbacks: fallbacks.map(fb => ({ providerId: fb.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fb.model, apiFormat: 'anthropic' as const })),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持清理竞态即时推进。
      events: noopSink,
      providerFactory: legacyProviderFactory((cfg) => findAdapter(cfg)),
    });
    return service;
  }

  function forceProviderWaiting(service: LLMOrchestratorImpl, index: number, cause: 'transient' | 'permanent' | 'rate_limit') {
    const now = Date.now();
    replaceProviderStates(service, providerStatesOf(service).map((provider, providerIndex) => providerIndex === index ? {
      ...provider,
      status: 'waiting' as const,
      retryAt: now + 60_000,
      lastError: { class: cause, at: now, message: 'forced provider failure' },
      consecutiveFailures: 1,
    } : provider));
  }

  function attachEventSpy(service: LLMOrchestratorImpl) {
    const emitted: LLMEvent[] = [];
    const sink = (service as any).events as LLMEventSink;
    const originalEmit = sink.emit.bind(sink);
    sink.emit = (event: LLMEvent) => {
      emitted.push(event);
      originalEmit(event);
    };
    return emitted;
  }


  describe('LLMOrchestratorImpl hedge drain post-first-chunk failure (phase 903 B2)', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
      vi.clearAllMocks();
    });

    it('records provider failure + emits audit event + rethrows when drain throws', async () => {
      const drainErr = new LLMNetworkError('primary', new Error('ECONNRESET'));
      const primary = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'text_delta', delta: ' world' },
        ],
        streamErrorAfter: 1, // throw after yielding 1 chunk (post-first-chunk)
        streamError: drainErr,
      });
      const fallback = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
        },
        callDelayMs: HEDGE_SLOW_CALL_DELAY_MS,
      });
      const service = createOrchestrator(primary, [fallback]);
      forceProviderWaiting(service, 0, 'transient');
      const events = attachEventSpy(service);

      const failuresBefore = providerStatesOf(service)[0].consecutiveFailures;

      const chunks: LLMStreamChunk[] = [];
      let caught: Error | undefined;
      try {
        for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
          chunks.push(c);
        }
      } catch (e) {
        caught = e as Error;
      }

      // first chunk yielded before drain throws + reset chunk from B.6
      expect(chunks).toEqual([
        { type: 'text_delta', delta: 'hello' },
        { type: 'reset', provider: 'primary' },
      ]);

      // error rethrown
      expect(caught).toBeDefined();
      expect(caught!.message).toContain('ECONNRESET');

      // 候选提交后，统一 provider 状态恰好增加一次失败并保留错误分类。
      const primaryState = providerStatesOf(service)[0];
      expect(primaryState.status).toBe('waiting');
      expect(primaryState.retryAt).toEqual(expect.any(Number));
      expect(primaryState.consecutiveFailures).toBe(failuresBefore + 1);
      expect(primaryState.lastError.class).toBe('transient');
      expect(primaryState.lastError.message).toContain('ECONNRESET');

      // audit event emitted
      const auditEvent = events.find(e => e.type === 'hedge_primary_post_first_chunk_failure');
      expect(auditEvent).toBeDefined();
      expect((auditEvent as any).provider).toBe('primary');
      expect((auditEvent as any).error).toBeDefined();
    });
  });
});

/**
 * hedge double-fail primaryIter generator cleanup (phase 984)
 * Reverse test 3项: 双失败 path 显式 cleanup generator / happy drain 不触发
 */
describe('hedge-double-fail-generator-cleanup', () => {
  function createMockProvider(
    name: string,
    opts: {
      streamChunks?: ProviderStreamChunk[];
      streamError?: Error;
      streamDelayMs?: number;
      callResponse?: LLMResponse;
      callError?: Error;
      callDelayMs?: number;
    } = {},
  ): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call(callOpts?: { signal?: AbortSignal }) {
        if (opts.callDelayMs) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, opts.callDelayMs);
            callOpts?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('AbortError'));
            });
          });
        }
        if (opts.callError) throw opts.callError;
        return opts.callResponse ?? {
          content: [{ type: 'text', text: `Response from ${name}` }],
          stop_reason: 'end_turn',
        };
      },
      stream: opts.streamChunks || opts.streamError
        ? async function* (streamOpts?: { signal?: AbortSignal }) {
            if (opts.streamDelayMs) {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, opts.streamDelayMs);
                streamOpts?.signal?.addEventListener('abort', () => {
                  clearTimeout(timer);
                  reject(new Error('AbortError'));
                });
              });
            }
            if (opts.streamError) throw opts.streamError;
            for (const chunk of (opts.streamChunks ?? [])) {
              yield chunk;
            }
          }
        : undefined,
    };
  }

  function createOrchestrator(primary: ProviderAdapter, fallbacks: ProviderAdapter[]) {
    const noopSink: LLMEventSink = { emit: () => {} };
    const findAdapter = (cfg: ProviderConnection) => {
      if (cfg.providerId === primary.name) return primary;
      return fallbacks.find(fb => fb.name === cfg.providerId) ?? primary;
    };
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
      fallbacks: fallbacks.map(fb => ({ providerId: fb.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fb.model, apiFormat: 'anthropic' as const })),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持清理竞态即时推进。
      events: noopSink,
      providerFactory: legacyProviderFactory((cfg) => findAdapter(cfg)),
    });
    return service;
  }

  function forceProviderWaiting(service: LLMOrchestratorImpl, index: number, cause: 'transient' | 'permanent' | 'rate_limit') {
    const now = Date.now();
    replaceProviderStates(service, providerStatesOf(service).map((provider, providerIndex) => providerIndex === index ? {
      ...provider,
      status: 'waiting' as const,
      retryAt: now + 60_000,
      lastError: { class: cause, at: now, message: 'forced provider failure' },
      consecutiveFailures: 1,
    } : provider));
  }

  /**
   * Wrap a provider's stream generator so that .return() calls are spyable.
   */
  function wrapProviderStreamWithReturnSpy(provider: ProviderAdapter) {
    const returnSpy = vi.fn(async () => ({ done: true as const, value: undefined }));
    if (!provider.stream) return { provider, returnSpy };

    const originalStream = provider.stream.bind(provider);
    provider.stream = function (opts?: { signal?: AbortSignal }) {
      const gen = originalStream(opts);
      const originalReturn = gen.return.bind(gen);
      gen.return = async function (value?: unknown) {
        returnSpy(value);
        return originalReturn(value);
      };
      return gen;
    };

    return { provider, returnSpy };
  }

  describe('hedge double-fail primaryIter generator cleanup (phase 984)', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('A-error → B-error 双失败 → primaryIter.return called', async () => {
      const primaryRaw = createMockProvider('primary', {
        streamError: new LLMNetworkError('primary', new Error('ECONNREFUSED')),
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);

      const fb1 = createMockProvider('fb1', {
        callError: new LLMNetworkError('fb1', new Error('ECONNREFUSED')),
        callDelayMs: HEDGE_FAST_CALL_DELAY_MS,
      });
      const service = createOrchestrator(primary, [fb1]);
      forceProviderWaiting(service, 0, 'transient');

      await expect(async () => {
        for await (const _ of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {}
      }).rejects.toThrow();

      expect(returnSpy).toHaveBeenCalledTimes(1);
    });

    it('B-error → A-error 双失败 → primaryIter.return called', async () => {
      const primaryRaw = createMockProvider('primary', {
        streamError: new LLMNetworkError('primary', new Error('ECONNREFUSED')),
        streamDelayMs: HEDGE_PRIMARY_ERROR_STREAM_DELAY_MS,
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);

      const fb1 = createMockProvider('fb1', {
        callError: new LLMNetworkError('fb1', new Error('ECONNREFUSED')),
      });
      const service = createOrchestrator(primary, [fb1]);
      forceProviderWaiting(service, 0, 'transient');

      await expect(async () => {
        for await (const _ of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {}
      }).rejects.toThrow();

      expect(returnSpy).toHaveBeenCalledTimes(1);
    });

    it('A 胜 drain → primaryIter.return explicitly called in finally (phase 1374 sub-2)', async () => {
      const primaryRaw = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'done', stopReason: 'end_turn' },
        ],
        streamDelayMs: HEDGE_QUICK_STREAM_DELAY_MS,
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);

      const fb1 = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
        },
        callDelayMs: HEDGE_SLOW_CALL_DELAY_MS,
      });
      const service = createOrchestrator(primary, [fb1]);
      forceProviderWaiting(service, 0, 'transient');

      const chunks: LLMStreamChunk[] = [];
      for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(c);
      }

      expect(chunks.some((c) => c.type === 'text_delta' && c.delta === 'hello')).toBe(true);
      expect(returnSpy).toHaveBeenCalledTimes(1);
    });
  });
});

/**
 * hedge B-wins primaryIter generator cleanup (phase 1169 α-3)
 * Reverse test 3项: B-wins path 显式 cleanup generator / throw silent / A-win 不触发
 */
describe('hedge-bwins-cleanup', () => {
  function createMockProvider(
    name: string,
    opts: {
      streamChunks?: ProviderStreamChunk[];
      streamError?: Error;
      streamDelayMs?: number;
      callResponse?: LLMResponse;
      callError?: Error;
      callDelayMs?: number;
    } = {},
  ): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call(callOpts?: { signal?: AbortSignal }) {
        if (opts.callDelayMs) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, opts.callDelayMs);
            callOpts?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('AbortError'));
            });
          });
        }
        if (opts.callError) throw opts.callError;
        return opts.callResponse ?? {
          content: [{ type: 'text', text: `Response from ${name}` }],
          stop_reason: 'end_turn',
        };
      },
      stream: opts.streamChunks || opts.streamError
        ? async function* (streamOpts?: { signal?: AbortSignal }) {
            if (opts.streamDelayMs) {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, opts.streamDelayMs);
                streamOpts?.signal?.addEventListener('abort', () => {
                  clearTimeout(timer);
                  reject(new Error('AbortError'));
                });
              });
            }
            if (opts.streamError) throw opts.streamError;
            for (const chunk of (opts.streamChunks ?? [])) {
              yield chunk;
            }
          }
        : undefined,
    };
  }

  function createOrchestrator(primary: ProviderAdapter, fallbacks: ProviderAdapter[]) {
    const noopSink: LLMEventSink = { emit: () => {} };
    const findAdapter = (cfg: ProviderConnection) => {
      if (cfg.providerId === primary.name) return primary;
      return fallbacks.find(fb => fb.name === cfg.providerId) ?? primary;
    };
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
      fallbacks: fallbacks.map(fb => ({ providerId: fb.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fb.model, apiFormat: 'anthropic' as const })),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待，保持清理竞态即时推进。
      events: noopSink,
      providerFactory: legacyProviderFactory((cfg) => findAdapter(cfg)),
    });
    return service;
  }

  function forceProviderWaiting(service: LLMOrchestratorImpl, index: number, cause: 'transient' | 'permanent' | 'rate_limit') {
    const now = Date.now();
    replaceProviderStates(service, providerStatesOf(service).map((provider, providerIndex) => providerIndex === index ? {
      ...provider,
      status: 'waiting' as const,
      retryAt: now + 60_000,
      lastError: { class: cause, at: now, message: 'forced provider failure' },
      consecutiveFailures: 1,
    } : provider));
  }

  /**
   * Wrap a provider's stream generator so that .return() calls are spyable.
   */
  function wrapProviderStreamWithReturnSpy(provider: ProviderAdapter) {
    const returnSpy = vi.fn(async () => ({ done: true as const, value: undefined }));
    if (!provider.stream) return { provider, returnSpy };

    const originalStream = provider.stream.bind(provider);
    provider.stream = function (opts?: { signal?: AbortSignal }) {
      const gen = originalStream(opts);
      const originalReturn = gen.return.bind(gen);
      gen.return = async function (value?: unknown) {
        returnSpy(value);
        return originalReturn(value);
      };
      return gen;
    };

    return { provider, returnSpy };
  }

  describe('hedge B-wins primaryIter generator cleanup (phase 1169 α-3)', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('reverse 1: B wins → primaryIter.return() called once before cleanupSignals', async () => {
      const primaryRaw = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'done', stopReason: 'end_turn' },
        ],
        streamDelayMs: HEDGE_SLOW_STREAM_DELAY_MS,
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);

      const fb1 = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
        },
        callDelayMs: HEDGE_FAST_CALL_DELAY_MS,
      });
      const service = createOrchestrator(primary, [fb1]);
      forceProviderWaiting(service, 0, 'transient');
      const boundView = internalsOf(service).providerRuntime.currentView();

      const chunks: LLMStreamChunk[] = [];
      for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(c);
      }

      expect(chunks.some((c) => c.type === 'text_delta' && c.delta === 'fb response')).toBe(true);
      expect(returnSpy).toHaveBeenCalledTimes(1);
      const evidence = internalsOf(service).instanceStateStore.state.configurationEvidence;
      expect(evidence.facts).toContainEqual(expect.objectContaining({
        kind: 'selected', viewId: boundView.viewId,
        candidate: {
          providerId: boundView.candidates[1]!.providerId,
          operationalIdentity: boundView.candidates[1]!.operationalIdentity,
        },
      }));
      expect(evidence.facts.some(fact => fact.kind === 'success'
        && fact.candidate?.operationalIdentity === boundView.candidates[0]!.operationalIdentity)).toBe(false);
      expect(evidence.invocations[0]).toMatchObject({
        binding: { kind: 'bound', viewId: boundView.viewId }, terminal: { outcome: 'completed' },
      });
    });

    it('reverse 2: B wins + primaryIter.return throws → silent (no rethrow)', async () => {
      const primaryRaw = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'done', stopReason: 'end_turn' },
        ],
        streamDelayMs: HEDGE_SLOW_STREAM_DELAY_MS,
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);
      returnSpy.mockImplementation(async () => {
        throw new Error('generator return explosion');
      });

      const fb1 = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
        },
        callDelayMs: HEDGE_FAST_CALL_DELAY_MS,
      });
      const service = createOrchestrator(primary, [fb1]);
      forceProviderWaiting(service, 0, 'transient');

      const chunks: LLMStreamChunk[] = [];
      for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(c);
      }

      expect(chunks.some((c) => c.type === 'text_delta' && c.delta === 'fb response')).toBe(true);
      expect(returnSpy).toHaveBeenCalledTimes(1);
    });

    it('reverse 3: A wins → primaryIter explicitly returned in finally (phase 1374 sub-2)', async () => {
      const primaryRaw = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'done', stopReason: 'end_turn' },
        ],
        streamDelayMs: HEDGE_QUICK_STREAM_DELAY_MS,
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);

      const fb1 = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
        },
        callDelayMs: HEDGE_SLOW_CALL_DELAY_MS,
      });
      const service = createOrchestrator(primary, [fb1]);
      forceProviderWaiting(service, 0, 'transient');

      const chunks: LLMStreamChunk[] = [];
      for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(c);
      }

      expect(chunks.some((c) => c.type === 'text_delta' && c.delta === 'hello')).toBe(true);
      expect(returnSpy).toHaveBeenCalledTimes(1);
    });

    it.each(['A-first', 'B-error-then-A'] as const)('consumer early return cleans iterator and signals: %s', async (mode) => {
      const primaryRaw = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'text_delta', delta: 'must-not-be-yielded' },
          { type: 'done', stopReason: 'end_turn' },
        ],
        streamDelayMs: mode === 'B-error-then-A' ? 20 : undefined,
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);
      const fb1 = createMockProvider('fb1', mode === 'A-first'
        ? { callDelayMs: HEDGE_SLOW_CALL_DELAY_MS }
        : { callError: new LLMNetworkError('fb1', new Error('offline')) });
      const service = createOrchestrator(primary, [fb1]);
      forceProviderWaiting(service, 0, 'transient');
      const userCtrl = new AbortController();
      const addSpy = vi.spyOn(userCtrl.signal, 'addEventListener');
      const removeSpy = vi.spyOn(userCtrl.signal, 'removeEventListener');
      const stream = service.stream({ messages: [], signal: userCtrl.signal });

      const first = await stream.next();
      expect(first).toEqual({ done: false, value: { type: 'text_delta', delta: 'hello' } });
      await stream.return?.();

      expect(returnSpy).toHaveBeenCalledTimes(1);
      expect(await stream.next()).toEqual({ done: true, value: undefined });
      const abortAdds = addSpy.mock.calls.filter(call => call[0] === 'abort').length;
      const abortRemoves = removeSpy.mock.calls.filter(call => call[0] === 'abort').length;
      expect(abortAdds).toBeGreaterThanOrEqual(2);
      expect(abortRemoves).toBe(abortAdds);
    });
  });
});
