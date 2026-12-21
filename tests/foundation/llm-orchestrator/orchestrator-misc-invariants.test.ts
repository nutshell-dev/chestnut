import { legacyProviderFactory } from './provider-test-fixtures.js';
/**
 * Orchestrator misc invariants — mechanical merge of the following source files
 * (no assertion logic changed):
 *  - breaker-open-transition-audit.test.ts
 *  - timeout-distinction.test.ts
 *  - all-providers-context-exceeded-emit.test.ts
 *  - merge-signals-cleanup.test.ts
 *  - llm-audit-sink-missing-events.test.ts
 *  - race-loser-cleanup.test.ts
 *  - hedge-cache-token-emit.test.ts
 *  - call-retry-provider-attempt-failed-emit.test.ts
 *  - call-retry-symmetry.test.ts
 *  - streaming-fallback-switched-emit.test.ts
 *  - user-action-hint-coverage.test.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { CircuitBreaker } from '../../../src/foundation/llm-orchestrator/circuit-breaker.js';
import { classifyLLMError, getUserActionHint, LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import {
  LLMAuthError,
  LLMModelNotFoundError,
  LLMNetworkError,
  LLMRateLimitError,
  LLMQuotaError,
  LLMTimeoutError,
} from '../../../src/foundation/llm-provider/errors.js';
import { createLLMEventSink } from '../../../src/assembly/llm-event-sink.js';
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
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { internalsOf, providerStatesOf, replaceProviderStates } from './test-internals.js';
import { DEFAULT_RESET_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/index.js';

/** Local timing knob preserves each forced-wait scenario without production waits. */
const FORCED_PROVIDER_WAIT_MS = 60_000;
/** Invocation jitter is 75–100% of this configured base. */
const INVOCATION_BACKOFF_BASE_MS = 30_000;

function providerState(service: LLMOrchestratorImpl, index: number) {
  const providerId = service.getProviderIdentities()[index];
  return providerStatesOf(service).find((state: any) => state.providerId === providerId);
}

function forceProviderWaiting(service: LLMOrchestratorImpl, index: number, cause: 'transient' | 'permanent' | 'rate_limit') {
  const now = Date.now();
  const providerId = service.getProviderIdentities()[index];
  const previous = providerState(service, index);
  const states = providerStatesOf(service).filter((state: any) => state.providerId !== providerId);
  states.push({
    ...previous,
    providerId,
    status: 'waiting',
    retryAt: now + FORCED_PROVIDER_WAIT_MS,
    lastError: { class: cause, at: now, message: `forced ${cause} failure` },
    consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
  });
  replaceProviderStates(service, states);
}

function createDeferred() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { gate, release };
}

function awaitGateOrAbort(gate: Promise<void> | 'pending', signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const settle = (error?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error === undefined) resolve();
      else reject(error);
    };
    const onAbort = () => {
      const error = new Error('AbortError');
      error.name = 'AbortError';
      settle(error);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (gate !== 'pending') gate.then(() => settle(), settle);
  });
}


/**
 * Phase 1013 E.1: breaker_opened transition fire audit
 */
describe('breaker-open-transition-audit', () => {
  /**
   * Default 失败 threshold for primary test fixtures（CircuitBreaker constructor 第 1 param）.
   * Derivation: 3 = 经验值 N 次连续失败 → open / 配 test 用例「N failures reaches threshold」
   * 验 N=threshold 触发 breaker_opened.
   */
  const DEFAULT_FAILURE_THRESHOLD = 3;

  /**
   * Default reset timeout for half-open transition（CircuitBreaker constructor 第 2 param）.
   * Derivation: 1000ms = 1s 给 test 简短 cool-down / 比 production default (~30s) 短 30× 加速 test /
   * 配「already open then additional onFailure」验证 cool-down 内不 re-fire.
   */
  const TEST_BREAKER_RESET_TIMEOUT_MS = 1000;

  describe('phase 1013 E.1: breaker_opened transition fire', () => {
    it('N failures reaches threshold → onTransition fired with breaker_opened and failures count', () => {
      const onTransition = vi.fn();
      const cb = new CircuitBreaker(DEFAULT_FAILURE_THRESHOLD, TEST_BREAKER_RESET_TIMEOUT_MS, onTransition);

      cb.onFailure();
      cb.onFailure();
      cb.onFailure();

      expect(onTransition).toHaveBeenCalledTimes(1);
      expect(onTransition).toHaveBeenCalledWith('breaker_opened', DEFAULT_FAILURE_THRESHOLD);
    });

    it('half-open state then failure → onTransition fired with breaker_opened', () => {
      const onTransition = vi.fn();
      // resetTimeoutMs=0 is sentinel: half-open transition fires immediately
      const cb = new CircuitBreaker(DEFAULT_FAILURE_THRESHOLD, 0, onTransition);

      // Open the breaker
      cb.onFailure();
      cb.onFailure();
      cb.onFailure();
      onTransition.mockClear();

      // isOpen() should transition to half-open since resetTimeoutMs=0
      cb.isOpen(); // transitions to half-open, calls onTransition('breaker_half_open')
      onTransition.mockClear();

      // Failure in half-open should trigger breaker_opened again with failures count = threshold + 1
      cb.onFailure();
      expect(onTransition).toHaveBeenCalledTimes(1);
      expect(onTransition).toHaveBeenCalledWith('breaker_opened', DEFAULT_FAILURE_THRESHOLD + 1);
    });

    it('already open then additional onFailure does NOT re-fire breaker_opened', () => {
      // Per-it lower threshold: terse repro path（2 failures 即 open）
      const LOW_FAILURE_THRESHOLD = 2;
      const onTransition = vi.fn();
      const cb = new CircuitBreaker(LOW_FAILURE_THRESHOLD, TEST_BREAKER_RESET_TIMEOUT_MS, onTransition);

      cb.onFailure();
      cb.onFailure();
      expect(onTransition).toHaveBeenCalledTimes(1);
      onTransition.mockClear();

      cb.onFailure();
      expect(onTransition).not.toHaveBeenCalled();
    });
  });
});

/**
 * LLMOrchestrator timeout distinction tests
 * Phase 538 Step B — D.4
 */
describe('timeout-distinction', () => {
  const noopSink: LLMEventSink = { emit: () => {} };

  function createMockSink() {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = {
      emit(event: LLMEvent) { emitted.push(event); }
    };
    return { sink, emitted };
  }

  function createMockProvider(name: string, streamImpl?: () => AsyncGenerator<ProviderStreamChunk>, callImpl?: () => Promise<any>): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call() {
        if (callImpl) return callImpl();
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


  describe('LLMOrchestratorImpl timeout distinction (Phase 538)', () => {
    const NOMINAL_HARD_TIMEOUT_MS = 10_000;
    const NOMINAL_STREAM_IDLE_TIMEOUT_MS = 10_000;
    const NOMINAL_STREAM_IDLE_PROBE_TIMEOUT_MS = 10_000;
    const CHUNK_RESET_STEP_MS = 7_000; // 70% of idle timeout; two steps = 140% > 100%

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('call() hardTimeoutMs 命中 → 抛 AbortError（不是无限等待）', async () => {
      vi.useFakeTimers();
      try {
        const primary = createMockProvider('primary');
        primary.call = vi.fn((opts: { signal?: AbortSignal }) => {
          return new Promise((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
          });
        });

        const service = new LLMOrchestratorImpl({
          lifecycle: { mode: 'ephemeral' },
          primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
          maxAttempts: 1,
          retryDelayMs: 0,
          events: noopSink,
          providerFactory: legacyProviderFactory((_connection) => primary as any),
        });

        const pending = service.call({ messages: [], hardTimeoutMs: NOMINAL_HARD_TIMEOUT_MS });
        const rejection = expect(pending).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(NOMINAL_HARD_TIMEOUT_MS);
        await rejection;

        expect(primary.call).toHaveBeenCalledTimes(1);
        const passedOptions = (primary.call as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(passedOptions.signal).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('stream() streamIdleTimeoutMs 命中 → probe 失败 → 触发 idle_failover_triggered', async () => {
      vi.useFakeTimers();
      try {
        const { sink, emitted } = createMockSink();
        const firstYielded = createDeferred();
        const primary = createMockProvider('primary', async function* (opts: { signal?: AbortSignal }) {
          yield { type: 'text_delta', delta: 'first' };
          firstYielded.release();
          await new Promise<void>((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
          });
          yield { type: 'done' };
        }, async () => {
          const err = new Error('probe timeout');
          err.name = 'AbortError';
          throw err;
        });

        const service = new LLMOrchestratorImpl({
          lifecycle: { mode: 'ephemeral' },
          primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
          maxAttempts: 1,
          retryDelayMs: 0,
          events: sink,
          providerFactory: legacyProviderFactory((_connection) => primary as any),
        });

        const chunks: LLMStreamChunk[] = [];
        const run = (async () => {
          try {
            for await (const chunk of service.stream({
              messages: [],
              streamIdleTimeoutMs: NOMINAL_STREAM_IDLE_TIMEOUT_MS,
              streamIdleProbeTimeoutMs: NOMINAL_STREAM_IDLE_PROBE_TIMEOUT_MS,
            })) {
              chunks.push(chunk);
            }
          } catch {
            // 预期抛错（所有 provider 失败）
          }
        })();
        await firstYielded.gate;
        await vi.advanceTimersByTimeAsync(NOMINAL_STREAM_IDLE_TIMEOUT_MS);
        await run;

        expect(chunks.some((c) => c.type === 'text_delta' && c.delta === 'first')).toBe(true);
        expect(emitted.some((e) => e.type === 'stream_idle_probe_attempted')).toBe(true);
        const idleEvents = emitted.filter((e) => e.type === 'idle_failover_triggered');
        expect(idleEvents.length).toBeGreaterThanOrEqual(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stream() chunk 到达时 reset idle timer → 正常流不被错杀', async () => {
      vi.useFakeTimers();
      try {
        const gateB = createDeferred();
        const gateC = createDeferred();
        const primary = createMockProvider('primary', async function* (opts: { signal?: AbortSignal }) {
          yield { type: 'text_delta', delta: 'a' };
          await awaitGateOrAbort(gateB.gate, opts.signal);
          yield { type: 'text_delta', delta: 'b' };
          await awaitGateOrAbort(gateC.gate, opts.signal);
          yield { type: 'text_delta', delta: 'c' };
          yield { type: 'done' };
        });

        const service = new LLMOrchestratorImpl({
          lifecycle: { mode: 'ephemeral' },
          primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
          maxAttempts: 1,
          retryDelayMs: 0,
          events: noopSink,
          providerFactory: legacyProviderFactory((_connection) => primary as any),
        });

        const iter = service.stream({ messages: [], streamIdleTimeoutMs: NOMINAL_STREAM_IDLE_TIMEOUT_MS });
        const c1 = await iter.next();
        expect(c1.value).toMatchObject({ type: 'text_delta', delta: 'a' });
        await vi.advanceTimersByTimeAsync(CHUNK_RESET_STEP_MS);
        gateB.release();
        const c2 = await iter.next();
        expect(c2.value).toMatchObject({ type: 'text_delta', delta: 'b' });
        await vi.advanceTimersByTimeAsync(CHUNK_RESET_STEP_MS);
        gateC.release();
        const rest: LLMStreamChunk[] = [];
        for await (const chunk of iter) rest.push(chunk);

        const chunks = [c1.value, c2.value, ...rest];
        const textChunks = chunks.filter((c) => c.type === 'text_delta');
        expect(textChunks.map((c) => (c as any).delta)).toEqual(['a', 'b', 'c']);
      } finally {
        vi.useRealTimers();
      }
    });


  });
});

describe('all-providers-context-exceeded-emit', () => {
  function createMockProvider(
    name: string,
    opts: {
      streamChunks?: ProviderStreamChunk[];
      streamError?: Error;
    } = {},
  ): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call() {
        return { content: [{ type: 'text', text: `Response from ${name}` }], stop_reason: 'end_turn' };
      },
      stream: opts.streamChunks || opts.streamError
        ? async function* () {
            if (opts.streamError) throw opts.streamError;
            for (const chunk of opts.streamChunks ?? []) {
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
      primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const, defaults: { maxTokens: 1024 } },
      fallbacks: fallbacks.map(fb => ({ providerId: fb.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fb.model, apiFormat: 'anthropic' as const, defaults: { maxTokens: 1024 } })),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；各用例另设所需的非零退避。
      events: noopSink,
      circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
      providerFactory: legacyProviderFactory((cfg) => findAdapter(cfg)),
    });
    return service;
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


  describe('orchestrator all-providers context_exceeded emit (phase 1030 / audit-2026-05-18 NEW.P1.principle-2)', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('all 2 providers context_exceeded → emit 1 + throw 1', async () => {
      const primary = createMockProvider('primary', {
        streamChunks: [{ type: 'done', stopReason: 'model_context_window_exceeded' }],
      });
      const fb1 = createMockProvider('fb1', {
        streamChunks: [{ type: 'done', stopReason: 'model_context_window_exceeded' }],
      });
      const service = createOrchestrator(primary, [fb1]);
      const events = attachEventSpy(service);

      await expect(async () => {
        const stream = service.stream({ messages: [], tools: [] });
        for await (const _chunk of stream) { /* drain */ }
      }).rejects.toThrow(LLMAllProvidersFailedError);

      const allCtxExceededEvents = events.filter((e) => e.type === 'all_providers_context_exceeded');
      expect(allCtxExceededEvents.length).toBe(1);
      expect(allCtxExceededEvents[0]).toMatchObject({
        totalAttempted: 2,
        skippedCount: 0,
      });
      const failureEvents = events.filter(event =>
        event.type === 'call_attempt_result' && event.outcome === 'failure');
      expect(failureEvents).toHaveLength(2);
      expect(failureEvents.every(event =>
        event.type === 'call_attempt_result' && event.errorClass === 'context_exceeded')).toBe(true);
    });

    it('1 skipped + 1 attempted context_exceeded → totalAttempted=1 skippedCount=1', async () => {
      const primary = createMockProvider('primary', {
        streamChunks: [{ type: 'done', stopReason: 'model_context_window_exceeded' }],
      });
      const fb1 = createMockProvider('fb1', {
        streamChunks: [{ type: 'done', stopReason: 'model_context_window_exceeded' }],
      });
      const service = createOrchestrator(primary, [fb1]);
      const events = attachEventSpy(service);

      // Keep primary waiting so it gets skipped on next attempt.
      // Use 'permanent' cause to avoid triggering hedge path (phase 737).
      forceProviderWaiting(service, 0, 'permanent');

      await expect(async () => {
        const stream = service.stream({ messages: [], tools: [] });
        for await (const _chunk of stream) { /* drain */ }
      }).rejects.toThrow(LLMAllProvidersFailedError);

      const allCtxExceededEvents = events.filter((e) => e.type === 'all_providers_context_exceeded');
      expect(allCtxExceededEvents.length).toBe(1);
      expect(allCtxExceededEvents[0]).toMatchObject({
        totalAttempted: 1,
        skippedCount: 1,
      });
    });

    it('mixed failure (1 context_exceeded + 1 other) → no emit (走 LLMAllProvidersFailedError path)', async () => {
      const primary = createMockProvider('primary', {
        streamChunks: [{ type: 'done', stopReason: 'model_context_window_exceeded' }],
      });
      const fb1 = createMockProvider('fb1', {
        streamError: new Error('network failed'),
      });
      const service = createOrchestrator(primary, [fb1]);
      const events = attachEventSpy(service);

      await expect(async () => {
        const stream = service.stream({ messages: [], tools: [] });
        for await (const _chunk of stream) { /* drain */ }
      }).rejects.toThrow(/All LLM providers failed/);

      const allCtxExceededEvents = events.filter((e) => e.type === 'all_providers_context_exceeded');
      expect(allCtxExceededEvents.length).toBe(0);  // 不 emit (mixed cause)
    });
  });
});

/**
 * mergeSignals cleanup tests
 * Phase 538 Step B — D.5
 */
describe('merge-signals-cleanup', () => {
  const noopSink: LLMEventSink = { emit: () => {} };

  function createMockProvider(name: string): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call() {
        return {
          content: [{ type: 'text', text: `Response from ${name}` }],
          stop_reason: 'end_turn',
        };
      },
      stream: async function* () {
        yield { type: 'text_delta', delta: `Chunk from ${name}` };
        yield { type: 'done' };
      },
    };
  }


  class TrackedAbortSignal {
    aborted = false;
    reason: unknown = undefined;
    private listeners = new Set<(this: AbortSignal, ev: Event) => void>();

    addEventListener(
      type: string,
      listener: (this: AbortSignal, ev: Event) => void,
      _options?: AddEventListenerOptions,
    ): void {
      if (type === 'abort') this.listeners.add(listener);
    }

    removeEventListener(
      type: string,
      listener: (this: AbortSignal, ev: Event) => void,
    ): void {
      if (type === 'abort') this.listeners.delete(listener);
    }

    get listenerCount(): number {
      return this.listeners.size;
    }

    abort(reason?: unknown): void {
      this.aborted = true;
      this.reason = reason;
      for (const listener of Array.from(this.listeners)) {
        listener.call(this as unknown as AbortSignal, new Event('abort'));
      }
    }

    dispatchEvent(_event: Event): boolean {
      return true;
    }

    onabort: ((this: AbortSignal, ev: Event) => any) | null = null;
  }

  describe('mergeSignals cleanup (Phase 538)', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('100 次成功 call 后 listener 不累积', async () => {
      const primary = createMockProvider('primary');
      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；各用例另设所需的非零退避。
        events: noopSink,
        providerFactory: legacyProviderFactory((_connection) => primary as any),
      });

      const signal = new TrackedAbortSignal() as unknown as AbortSignal;

      /** Five seconds is only a guard; every mocked call resolves immediately. */
      const CALL_HARD_TIMEOUT_MS = 5_000;
      for (let i = 0; i < 100; i++) {
        await service.call({ messages: [], hardTimeoutMs: CALL_HARD_TIMEOUT_MS, signal });
      }

      // 每次 call 都会 mergeSignals → add listener → cleanup 移除
      // 100 次后 listener 数应为 0
      expect((signal as unknown as TrackedAbortSignal).listenerCount).toBe(0);
    });

    it('abort 后 listener 不累积', async () => {
      const primary = createMockProvider('primary');
      const CALL_HARD_TIMEOUT_MS = 5_000;
      primary.call = vi.fn((opts: { signal?: AbortSignal }) => {
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
        });
      });

      const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: 'test', apiFormat: 'anthropic' as const },
        maxAttempts: 1,
        retryDelayMs: 0, // 禁用重试等待；各用例另设所需的非零退避。
        events: noopSink,
        providerFactory: legacyProviderFactory((_connection) => primary as any),
      });

      const signal = new TrackedAbortSignal() as unknown as AbortSignal;

      // 发起 call 但立即 abort
      const callPromise = service.call({ messages: [], hardTimeoutMs: CALL_HARD_TIMEOUT_MS, signal });
      signal.abort({ type: 'user' });

      await expect(callPromise).rejects.toThrow();

      // abort 触发后 mergeSignals 的 cleanup 也应执行（通过 catch 路径）
      expect((signal as unknown as TrackedAbortSignal).listenerCount).toBe(0);
    });
  });
});

describe('llm-audit-sink-missing-events', () => {
  describe('llm-audit-sink phase 952 r118 K fork: 2 missing LLMEvent case (phase 882 S3 continuation)', () => {
    it('emits context_exceeded_failover audit row', () => {
      const writes: any[][] = [];
      const audit: AuditLog = { write: (...args) => writes.push(args) , preview: (s: string) => s, message: (s: string) => s, summary: (s: string) => s} as any;
      const sink = createLLMEventSink(audit, { write: () => {} });
      sink.emit({ type: 'context_exceeded_failover', provider: 'openai', stopReason: 'context_window_exceeded' });
      expect(writes.length).toBe(1);
      expect(writes[0][0]).toBe('llm_context_exceeded_failover');
      expect(writes[0]).toEqual(expect.arrayContaining(['provider=openai', 'stopReason=context_window_exceeded']));
    });

    it('emits permanent_skip_retry audit row', () => {
      const writes: any[][] = [];
      const audit: AuditLog = { write: (...args) => writes.push(args) , preview: (s: string) => s, message: (s: string) => s, summary: (s: string) => s} as any;
      const sink = createLLMEventSink(audit, { write: () => {} });
      sink.emit({ type: 'permanent_skip_retry', provider: 'openai', attempt: 3, errorClass: 'permanent' });
      expect(writes.length).toBe(1);
      expect(writes[0][0]).toBe('llm_permanent_skip_retry');
      expect(writes[0]).toEqual(expect.arrayContaining(['provider=openai', 'attempt=3', 'errorClass=permanent']));
    });
  });
});

/**
 * Phase 1374 sub-2: race loser cleanup explicit finally
 * Reverse test ≥3项: mock 2 provider race + winner 后 loser stream 显式 close + audit emit
 */
describe('race-loser-cleanup', () => {
  function createMockProvider(
    name: string,
    opts: {
      streamChunks?: ProviderStreamChunk[];
      streamError?: Error;
      streamGate?: Promise<void>;
      streamPending?: boolean;
      onStreamEntered?: () => void;
      onStreamError?: (error: Error) => void;
      callResponse?: LLMResponse;
      callError?: Error;
      callGate?: Promise<void>;
      callPending?: boolean;
      onCallEntered?: () => void;
    } = {},
  ): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call(callOpts?: { signal?: AbortSignal }) {
        opts.onCallEntered?.();
        if (opts.callPending || opts.callGate) {
          await awaitGateOrAbort(opts.callPending ? 'pending' : opts.callGate!, callOpts?.signal);
        }
        if (opts.callError) throw opts.callError;
        return opts.callResponse ?? {
          content: [{ type: 'text', text: `Response from ${name}` }],
          stop_reason: 'end_turn',
        };
      },
      stream: opts.streamChunks || opts.streamError || opts.streamGate || opts.streamPending || opts.onStreamEntered || opts.onStreamError
        ? async function* (streamOpts?: { signal?: AbortSignal }) {
            try {
              opts.onStreamEntered?.();
              if (opts.streamPending || opts.streamGate) {
                await awaitGateOrAbort(opts.streamPending ? 'pending' : opts.streamGate!, streamOpts?.signal);
              }
              if (opts.streamError) throw opts.streamError;
              for (const chunk of (opts.streamChunks ?? [])) {
                yield chunk;
              }
            } catch (error) {
              opts.onStreamError?.(error as Error);
              throw error;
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
      retryDelayMs: 0, // 禁用重试等待；各用例另设所需的非零退避。
      events: noopSink,
      circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
      providerFactory: legacyProviderFactory((cfg) => findAdapter(cfg)),
    });
    return service;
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

  function createEventSink() {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = {
      emit(event: LLMEvent) { emitted.push(event); }
    };
    return { sink, emitted };
  }

  describe('phase 1374 sub-2: race loser cleanup explicit finally', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('reverse 1: B wins → primaryIter.return() called + race_loser_cleaned emitted', async () => {
      const primaryEntered = createDeferred();
      const fallbackEntered = createDeferred();
      const fallbackGate = createDeferred();
      const primaryRaw = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'done', stopReason: 'end_turn' },
        ],
        streamPending: true,
        onStreamEntered: primaryEntered.release,
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);

      const fb1 = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
        },
        callGate: fallbackGate.gate,
        onCallEntered: fallbackEntered.release,
      });
      const { sink, emitted } = createEventSink();
      const service = createOrchestrator(primary, [fb1]);
      (service as any).events = sink;
      forceProviderWaiting(service, 0, 'transient');

      try {
        const run = (async () => {
          const chunks: LLMStreamChunk[] = [];
          for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
            chunks.push(c);
          }
          return chunks;
        })();
        await primaryEntered.gate;
        await fallbackEntered.gate;
        fallbackGate.release();
        const chunks = await run;

        expect(chunks.some((c) => c.type === 'text_delta' && c.delta === 'fb response')).toBe(true);
        expect(returnSpy).toHaveBeenCalledTimes(1);
        const cleaned = emitted.filter(e => e.type === 'race_loser_cleaned');
        expect(cleaned.length).toBe(1);
        expect(cleaned[0]).toMatchObject({ provider: 'primary', reason: 'hedge_trackB_won' });
      } finally {
        fallbackGate.release();
      }
    });

    it('reverse 2: A wins → primaryIter.return() called in finally (explicit cleanup)', async () => {
      const primaryRaw = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'done', stopReason: 'end_turn' },
        ],
      });
      const { provider: primary, returnSpy } = wrapProviderStreamWithReturnSpy(primaryRaw);

      const fb1 = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
        },
        callPending: true,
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

    it('reverse 3: B wins + primaryIter.return throws → silent + race_loser_cleaned still emitted', async () => {
      const primaryEntered = createDeferred();
      const fallbackEntered = createDeferred();
      const fallbackGate = createDeferred();
      const primaryRaw = createMockProvider('primary', {
        streamChunks: [
          { type: 'text_delta', delta: 'hello' },
          { type: 'done', stopReason: 'end_turn' },
        ],
        streamPending: true,
        onStreamEntered: primaryEntered.release,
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
        callGate: fallbackGate.gate,
        onCallEntered: fallbackEntered.release,
      });
      const { sink, emitted } = createEventSink();
      const service = createOrchestrator(primary, [fb1]);
      (service as any).events = sink;
      forceProviderWaiting(service, 0, 'transient');

      try {
        const run = (async () => {
          const chunks: LLMStreamChunk[] = [];
          for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
            chunks.push(c);
          }
          return chunks;
        })();
        await primaryEntered.gate;
        await fallbackEntered.gate;
        fallbackGate.release();
        const chunks = await run;

        expect(chunks.some((c) => c.type === 'text_delta' && c.delta === 'fb response')).toBe(true);
        expect(returnSpy).toHaveBeenCalledTimes(1);
        const cleaned = emitted.filter(e => e.type === 'race_loser_cleaned');
        expect(cleaned.length).toBe(1);
      } finally {
        fallbackGate.release();
      }
    });
  });
});

/**
 * hedge cache token emit (phase 1169 α-4)
 * Reverse test 3项: fallback_committed 含 cache cols / primary_recovered 可选 / non-Anthropic absent
 */
describe('hedge-cache-token-emit', () => {
  function createMockProvider(
    name: string,
    opts: {
      streamChunks?: ProviderStreamChunk[];
      streamError?: Error;
      streamGate?: Promise<void>;
      streamPending?: boolean;
      onStreamEntered?: () => void;
      onStreamError?: (error: Error) => void;
      callResponse?: LLMResponse;
      callError?: Error;
      callGate?: Promise<void>;
      callPending?: boolean;
      onCallEntered?: () => void;
    } = {},
  ): ProviderAdapter {
    return {
      name,
      model: 'mock-model',
      async call(callOpts?: { signal?: AbortSignal }) {
        opts.onCallEntered?.();
        if (opts.callPending || opts.callGate) {
          await awaitGateOrAbort(opts.callPending ? 'pending' : opts.callGate!, callOpts?.signal);
        }
        if (opts.callError) throw opts.callError;
        return opts.callResponse ?? {
          content: [{ type: 'text', text: `Response from ${name}` }],
          stop_reason: 'end_turn',
        };
      },
      stream: opts.streamChunks || opts.streamError || opts.streamGate || opts.streamPending || opts.onStreamEntered || opts.onStreamError
        ? async function* (streamOpts?: { signal?: AbortSignal }) {
            try {
              opts.onStreamEntered?.();
              if (opts.streamPending || opts.streamGate) {
                await awaitGateOrAbort(opts.streamPending ? 'pending' : opts.streamGate!, streamOpts?.signal);
              }
              if (opts.streamError) throw opts.streamError;
              for (const chunk of (opts.streamChunks ?? [])) {
                yield chunk;
              }
            } catch (error) {
              opts.onStreamError?.(error as Error);
              throw error;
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
      retryDelayMs: 0, // 禁用重试等待；各用例另设所需的非零退避。
      events: noopSink,
      circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
      providerFactory: legacyProviderFactory((cfg) => findAdapter(cfg)),
    });
    return service;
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

  describe('hedge ProviderUsage emit (phase 2191)', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('preserves the complete winner usage in the event and wrapped stream', async () => {
      const primaryEntered = createDeferred();
      const fallbackEntered = createDeferred();
      const fallbackGate = createDeferred();
      const primary = createMockProvider('primary', {
        streamPending: true,
        onStreamEntered: primaryEntered.release,
      });
      const fallback = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            cacheWriteInputTokens: 20,
            cacheReadInputTokens: 80,
            totalTokens: 150,
            details: { reasoningTokens: 5 },
          },
        },
        callGate: fallbackGate.gate,
        onCallEntered: fallbackEntered.release,
      });
      const service = createOrchestrator(primary, [fallback]);
      forceProviderWaiting(service, 0, 'transient');
      const events = attachEventSpy(service);

      try {
        const run = (async () => {
          const chunks: LLMStreamChunk[] = [];
          for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
            chunks.push(c);
          }
          return chunks;
        })();
        await primaryEntered.gate;
        await fallbackEntered.gate;
        fallbackGate.release();
        const chunks = await run;

        const committed = events.find((e) => e.type === 'hedge_fallback_committed');
        expect(committed).toBeDefined();
        const expectedUsage = {
          inputTokens: 100,
          outputTokens: 50,
          cacheWriteInputTokens: 20,
          cacheReadInputTokens: 80,
          totalTokens: 150,
          details: { reasoningTokens: 5 },
        };
        expect(committed).toMatchObject({ usage: expectedUsage });

        const doneChunk = chunks.find((c) => c.type === 'done');
        expect(doneChunk?.usage).toEqual(expectedUsage);
      } finally {
        fallbackGate.release();
      }
    });

    it('preserves complete winner usage on the A-error wait-B path', async () => {
      const primaryErrored = createDeferred();
      const fallbackEntered = createDeferred();
      const fallbackGate = createDeferred();
      const primary = createMockProvider('primary', {
        streamError: new LLMNetworkError('primary', new Error('ECONNREFUSED')),
        onStreamError: primaryErrored.release,
      });
      const fallback = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
          usage: {
            inputTokens: 200,
            outputTokens: 100,
            cacheWriteInputTokens: 50,
            cacheReadInputTokens: 150,
            totalTokens: 300,
            details: { reasoningTokens: 20 },
          },
        },
        callGate: fallbackGate.gate,
        onCallEntered: fallbackEntered.release,
      });
      const service = createOrchestrator(primary, [fallback]);
      forceProviderWaiting(service, 0, 'transient');
      const events = attachEventSpy(service);

      try {
        const run = (async () => {
          const chunks: LLMStreamChunk[] = [];
          for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
            chunks.push(c);
          }
          return chunks;
        })();
        await primaryErrored.gate;
        await fallbackEntered.gate;
        await new Promise<void>((resolve) => setImmediate(resolve));
        fallbackGate.release();
        await run;

        const committed = events.find((e) => e.type === 'hedge_fallback_committed');
        expect(committed).toBeDefined();
        expect(committed).toMatchObject({
          usage: {
            inputTokens: 200,
            outputTokens: 100,
            cacheWriteInputTokens: 50,
            cacheReadInputTokens: 150,
            totalTokens: 300,
            details: { reasoningTokens: 20 },
          },
        });
      } finally {
        fallbackGate.release();
      }
    });

    it('keeps unreported cache fields absent instead of inventing zeroes', async () => {
      const primaryEntered = createDeferred();
      const fallbackEntered = createDeferred();
      const fallbackGate = createDeferred();
      const primary = createMockProvider('primary', {
        streamPending: true,
        onStreamEntered: primaryEntered.release,
      });
      const fallback = createMockProvider('fb1', {
        callResponse: {
          content: [{ type: 'text', text: 'fb response' }],
          stop_reason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        },
        callGate: fallbackGate.gate,
        onCallEntered: fallbackEntered.release,
      });
      const service = createOrchestrator(primary, [fallback]);
      forceProviderWaiting(service, 0, 'transient');
      const events = attachEventSpy(service);

      try {
        const run = (async () => {
          const chunks: LLMStreamChunk[] = [];
          for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
            chunks.push(c);
          }
          return chunks;
        })();
        await primaryEntered.gate;
        await fallbackEntered.gate;
        fallbackGate.release();
        const chunks = await run;

        const committed = events.find((e) => e.type === 'hedge_fallback_committed');
        expect(committed).toBeDefined();
        expect(committed).toMatchObject({
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        });
        if (committed?.type === 'hedge_fallback_committed') {
          expect(committed.usage?.cacheWriteInputTokens).toBeUndefined();
          expect(committed.usage?.cacheReadInputTokens).toBeUndefined();
        }

        const doneChunk = chunks.find((c) => c.type === 'done');
        expect(doneChunk?.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
      } finally {
        fallbackGate.release();
      }
    });
  });
});

/**
 * Phase 1324 C.2: orchestrator call() retry path provider_attempt_failed emit
 */
describe('call-retry-provider-attempt-failed-emit', () => {
  function createMockSink() {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = {
      emit(event: LLMEvent) { emitted.push(event); }
    };
    return { sink, emitted };
  }

  function createFailingProvider(name: string, failTimes: number): ProviderAdapter {
    let callCount = 0;
    return {
      name,
      model: 'mock-model',
      async call() {
        callCount++;
        if (callCount <= failTimes) {
          throw new Error(`provider error ${callCount}`);
        }
        return {
          content: [{ type: 'text', text: 'success' }],
          stop_reason: 'end_turn',
        } as LLMResponse;
      },
      async *stream() {
        yield { type: 'text_delta', delta: 'chunk' };
        yield { type: 'done' };
      },
    };
  }

  describe('phase 1324 C.2: call() retry path provider_attempt_failed emit', () => {
    it('3 retries all fail → provider_attempt_failed emitted 3 times + 1 retry_scheduled per retry', async () => {
      const { sink, emitted } = createMockSink();
      const primary = createFailingProvider('primary', 999);
      const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
        maxAttempts: 3,
        retryDelayMs: 0,
        events: sink,
        providerFactory: legacyProviderFactory((_connection) => primary as any),
      });

      await expect(orchestrator.call({})).rejects.toThrow();

      const attemptFailedEvents = emitted.filter(e => e.type === 'provider_attempt_failed');
      expect(attemptFailedEvents.length).toBe(3);
      expect(attemptFailedEvents[0]).toMatchObject({
        type: 'provider_attempt_failed',
        provider: 'primary',
        attempt: 0,
        error: 'provider error 1',
      });
      expect(attemptFailedEvents[1]).toMatchObject({
        type: 'provider_attempt_failed',
        provider: 'primary',
        attempt: 1,
        error: 'provider error 2',
      });
      expect(attemptFailedEvents[2]).toMatchObject({
        type: 'provider_attempt_failed',
        provider: 'primary',
        attempt: 2,
        error: 'provider error 3',
      });

      // Each failed attempt (except last) triggers retry_scheduled
      const retryScheduledEvents = emitted.filter(e => e.type === 'retry_scheduled');
      expect(retryScheduledEvents.length).toBe(2);
    });

    it('1 fail then success → 1 provider_attempt_failed + 1 retry_scheduled', async () => {
      const { sink, emitted } = createMockSink();
      const primary = createFailingProvider('primary', 1);
      const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
        maxAttempts: 3,
        retryDelayMs: 0,
        events: sink,
        providerFactory: legacyProviderFactory((_connection) => primary as any),
      });

      const result = await orchestrator.call({});
      expect(result.content[0]).toMatchObject({ type: 'text', text: 'success' });

      const attemptFailedEvents = emitted.filter(e => e.type === 'provider_attempt_failed');
      expect(attemptFailedEvents.length).toBe(1);
      expect(attemptFailedEvents[0]).toMatchObject({
        type: 'provider_attempt_failed',
        provider: 'primary',
        attempt: 0,
      });

      const retryScheduledEvents = emitted.filter(e => e.type === 'retry_scheduled');
      expect(retryScheduledEvents.length).toBe(1);
    });

    it('provider_attempt_failed includes errorClass + userActionHint fields (parity with stream())', async () => {
      const { sink, emitted } = createMockSink();
      const primary = createFailingProvider('primary', 1);
      const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
        maxAttempts: 2,
        retryDelayMs: 0,
        events: sink,
        providerFactory: legacyProviderFactory((_connection) => primary as any),
      });

      await orchestrator.call({});

      const attemptFailedEvents = emitted.filter(e => e.type === 'provider_attempt_failed');
      expect(attemptFailedEvents.length).toBe(1);
      expect(attemptFailedEvents[0]).toHaveProperty('errorClass');
      expect(attemptFailedEvents[0]).toHaveProperty('userActionHint');
    });
  });
});

/**
 * Phase 1374 sub-1: call() fallback retry symmetry
 * Reverse test ≥3项: fallback retry N attempts symmetric with primary + stream
 */
describe('call-retry-symmetry', () => {
  function createMockSink() {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = {
      emit(event: LLMEvent) { emitted.push(event); }
    };
    return { sink, emitted };
  }

  function createFailingProvider(name: string, failTimes: number): ProviderAdapter {
    let callCount = 0;
    return {
      name,
      model: 'mock-model',
      async call() {
        callCount++;
        if (callCount <= failTimes) {
          throw new Error(`provider error ${callCount}`);
        }
        return {
          content: [{ type: 'text', text: 'success' }],
          stop_reason: 'end_turn',
        } as LLMResponse;
      },
      async *stream() {
        yield { type: 'text_delta', delta: 'chunk' };
        yield { type: 'done' };
      },
    };
  }

  describe('phase 1374 sub-1: call() fallback retry symmetry', () => {
    it('fallback gets maxAttempts retry before exhausted (symmetric with primary)', async () => {
      const { sink, emitted } = createMockSink();
      const primary = createFailingProvider('primary', 999);
      const fallback = createFailingProvider('fallback', 999);
      const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
        fallbacks: [{ providerId: fallback.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fallback.model, apiFormat: 'anthropic' as const }],
        maxAttempts: 3,
        retryDelayMs: 0,
        events: sink,
        providerFactory: legacyProviderFactory((cfg) => (cfg.providerId === fallback.name ? fallback : primary) as any),
      });

      await expect(orchestrator.call({})).rejects.toThrow();

      const fallbackAttemptFailed = emitted.filter(
        e => e.type === 'provider_attempt_failed' && e.provider === 'fallback'
      );
      expect(fallbackAttemptFailed.length).toBe(3);
      expect(fallbackAttemptFailed[0]).toMatchObject({ attempt: 0 });
      expect(fallbackAttemptFailed[1]).toMatchObject({ attempt: 1 });
      expect(fallbackAttemptFailed[2]).toMatchObject({ attempt: 2 });

      const fallbackRetryScheduled = emitted.filter(
        e => e.type === 'retry_scheduled' && e.provider === 'fallback'
      );
      expect(fallbackRetryScheduled.length).toBe(2);
    });

    it('fallback retries then succeeds (symmetric pattern with primary)', async () => {
      const { sink, emitted } = createMockSink();
      const primary = createFailingProvider('primary', 999);
      const fallback = createFailingProvider('fallback', 2);
      const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
        fallbacks: [{ providerId: fallback.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fallback.model, apiFormat: 'anthropic' as const }],
        maxAttempts: 3,
        retryDelayMs: 0,
        events: sink,
        providerFactory: legacyProviderFactory((cfg) => (cfg.providerId === fallback.name ? fallback : primary) as any),
      });

      const result = await orchestrator.call({});
      expect(result.content[0]).toMatchObject({ type: 'text', text: 'success' });

      const fallbackAttemptFailed = emitted.filter(
        e => e.type === 'provider_attempt_failed' && e.provider === 'fallback'
      );
      expect(fallbackAttemptFailed.length).toBe(2);

      const fallbackRetryScheduled = emitted.filter(
        e => e.type === 'retry_scheduled' && e.provider === 'fallback'
      );
      expect(fallbackRetryScheduled.length).toBe(2);
    });

    it('fallback permanent error skips retry (symmetric with primary)', async () => {
      const { sink, emitted } = createMockSink();
      const primary = createFailingProvider('primary', 999);
      const fallback: ProviderAdapter = {
        name: 'fallback',
        model: 'mock-model',
        async call() {
          throw new LLMAuthError('fallback', new Error('401 Unauthorized'));
        },
        async *stream() {
          yield { type: 'done' };
        },
      };
      const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
        primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
        fallbacks: [{ providerId: fallback.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fallback.model, apiFormat: 'anthropic' as const }],
        maxAttempts: 3,
        retryDelayMs: 0,
        events: sink,
        providerFactory: legacyProviderFactory((cfg) => (cfg.providerId === fallback.name ? fallback : primary) as any),
      });

      await expect(orchestrator.call({})).rejects.toThrow();

      const fallbackAttemptFailed = emitted.filter(
        e => e.type === 'provider_attempt_failed' && e.provider === 'fallback'
      );
      // Only 1 attempt because permanent error skips retry
      expect(fallbackAttemptFailed.length).toBe(1);

      const permanentSkip = emitted.filter(
        e => e.type === 'permanent_skip_retry' && e.provider === 'fallback'
      );
      expect(permanentSkip.length).toBe(1);

      const fallbackRetryScheduled = emitted.filter(
        e => e.type === 'retry_scheduled' && e.provider === 'fallback'
      );
      expect(fallbackRetryScheduled.length).toBe(0);
    });
  });
});

/**
 * phase 686 Step A: streaming 路径补 fallback_switched emit
 *
 * 反向测试 ≥3 项：
 * - primary 失败 + fallback 成功 → emit fallback_switched { from: primary, to: fallback }
 * - 链式 2 fallback：第一失败、第二也失败、第三成功 → 2 个 fallback_switched
 * - primary 直接成功 → 0 fallback_switched
 */
describe('streaming-fallback-switched-emit', () => {
  function createMockSink() {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = {
      emit(event: LLMEvent) { emitted.push(event); }
    };
    return { sink, emitted };
  }

  function alwaysFailingStreamProvider(name: string): ProviderAdapter {
    return {
      name,
      model: `${name}-model`,
      async call() { throw new Error(`${name} call fail`); },
      async *stream() {
        throw new Error(`${name} stream fail`);
      },
    };
  }

  function successStreamProvider(name: string): ProviderAdapter {
    return {
      name,
      model: `${name}-model`,
      async call() { return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } as any; },
      async *stream() {
        yield { type: 'text_delta', delta: 'hello' };
        yield { type: 'done' };
      },
    };
  }

  function buildOrchestrator(primary: ProviderAdapter, fallbacks: ProviderAdapter[]) {
    const { sink, emitted } = createMockSink();
    const findAdapter = (cfg: ProviderConnection) => {
      if (cfg.providerId === primary.name) return primary;
      return fallbacks.find(fb => fb.name === cfg.providerId) ?? primary;
    };
    const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'k', identity: 'k' }, model: primary.model, apiFormat: 'anthropic' as const },
      fallbacks: fallbacks.map(fb => ({ providerId: fb.name, authentication: { kind: 'api_key' as const, value: 'k', identity: 'k' }, model: fb.model, apiFormat: 'anthropic' as const })),
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；各用例另设所需的非零退避。
      events: sink,
      providerFactory: legacyProviderFactory((cfg) => findAdapter(cfg)),
    });
    return { orchestrator, emitted };
  }

  async function consume(gen: AsyncIterableIterator<any>): Promise<any[]> {
    const chunks: any[] = [];
    for await (const c of gen) chunks.push(c);
    return chunks;
  }

  describe('phase 686 Step A: streaming fallback_switched emit', () => {
    it('primary 失败 + fallback 成功 → emit 1 fallback_switched (from primary, to fallback)', async () => {
      const primary = alwaysFailingStreamProvider('primary');
      const fallback = successStreamProvider('fallback');
      const { orchestrator, emitted } = buildOrchestrator(primary, [fallback]);

      await consume(orchestrator.stream({}));

      const switches = emitted.filter(e => e.type === 'fallback_switched');
      expect(switches).toHaveLength(1);
      expect(switches[0]).toMatchObject({
        type: 'fallback_switched',
        from: 'primary',
        to: 'fallback',
      });
    });

    it('链式失败：primary + fb1 失败、fb2 成功 → 1 fallback_switched (from=fb1, to=fb2)', async () => {
      // lazy announce 语义：fallback_switched 仅在「下个 provider 首 chunk 成功 yield」时 emit
      // primary 失败 0 chunk + fb1 失败 0 chunk → fb2 首 chunk 时只 announce (from=fb1, to=fb2)
      // 中间 fb1 的失败由 provider_failed 事件可见、不需独立 switch 行
      const primary = alwaysFailingStreamProvider('primary');
      const fb1 = alwaysFailingStreamProvider('fb1');
      const fb2 = successStreamProvider('fb2');
      const { orchestrator, emitted } = buildOrchestrator(primary, [fb1, fb2]);

      const chunks = await consume(orchestrator.stream({}));

      const switches = emitted.filter(e => e.type === 'fallback_switched');
      expect(switches).toHaveLength(1);
      expect(switches[0]).toMatchObject({ from: 'fb1', to: 'fb2' });

      // provider_failed yield 在 chunk 流中保留 primary + fb1 失败可见性
      const failedProviders = chunks.filter(c => c.type === 'provider_failed').map(c => c.provider).sort();
      expect(failedProviders).toEqual(['fb1', 'primary']);
    });

    it('primary 直接成功 → 0 fallback_switched', async () => {
      const primary = successStreamProvider('primary');
      const fallback = successStreamProvider('fallback');
      const { orchestrator, emitted } = buildOrchestrator(primary, [fallback]);

      await consume(orchestrator.stream({}));

      const switches = emitted.filter(e => e.type === 'fallback_switched');
      expect(switches).toHaveLength(0);
    });

    it('mid-stream fail then fallback succeeds → emit 1 fallback_switched', async () => {
      const midFailPrimary: ProviderAdapter = {
        name: 'primary',
        model: 'primary-model',
        async call() { return { content: [], stop_reason: 'end_turn' } as any; },
        async *stream() {
          yield { type: 'text_delta', delta: 'partial' };
          throw new Error('mid-stream failure');
        },
      };
      const fallback = successStreamProvider('fallback');
      const { orchestrator, emitted } = buildOrchestrator(midFailPrimary, [fallback]);

      await consume(orchestrator.stream({}));

      const switches = emitted.filter(e => e.type === 'fallback_switched');
      expect(switches).toHaveLength(1);
      expect(switches[0]).toMatchObject({ from: 'primary', to: 'fallback' });
    });

    it('single-provider mid-stream failure preserves the typed error and records provider recovery', async () => {
      const providerError = new LLMNetworkError('primary', new Error('mid-stream'));
      const primary: ProviderAdapter = {
        name: 'primary',
        model: 'primary-model',
        async call() { return { content: [], stop_reason: 'end_turn' } as any; },
        async *stream() {
          yield { type: 'text_delta', delta: 'partial' };
          throw providerError;
        },
      };
      const { orchestrator } = buildOrchestrator(primary, []);
      const chunks: any[] = [];
      let caught: unknown;
      try {
        for await (const chunk of orchestrator.stream({})) chunks.push(chunk);
      } catch (error) {
        caught = error;
      }

      expect(chunks.map(c => c.type)).toEqual(['text_delta', 'reset', 'provider_failed']);
      expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
      const aggregate = caught as LLMAllProvidersFailedError;
      expect(aggregate.failures).toHaveLength(1);
      expect(aggregate.failures[0].error).toBe(providerError);
      expect(aggregate.failures[0].error.message).toContain('mid-stream');
      expect(providerState(orchestrator, 0)).toMatchObject({
        status: 'waiting',
        consecutiveFailures: 1,
        lastError: {
          class: 'transient',
          at: expect.any(Number),
          message: expect.stringContaining('mid-stream'),
        },
      });
    });
  });
});

describe('typed quota ownership', () => {
  it('只有 LLMQuotaError 返回 quota/check_quota', () => {
    const err = new LLMQuotaError('google', 'reached your 5-hour usage limit');
    expect(classifyLLMError(err)).toBe('quota');
    expect(getUserActionHint(err)).toBe('check_quota');
  });

  it('plain Error quota 文本不再伪造 typed 证据', () => {
    const err = new Error('quota exhausted');
    expect(classifyLLMError(err)).toBe('unknown');
    expect(getUserActionHint(err)).toBeNull();
  });
});

describe('user-action-hint-coverage', () => {
  // phase 1425: 反向 coverage 守 getUserActionHint 对所有 LLMError 子类返回非 null
  // （除 base LLMError + 非 LLMError 错走显式 null 设计）

  describe('getUserActionHint coverage (phase 1425)', () => {
    it('LLMTimeoutError → check_endpoint', () => {
      expect(getUserActionHint(new LLMTimeoutError('anthropic', 60_000))).toBe('check_endpoint');
    });

    it('LLMNetworkError → check_network', () => {
      expect(getUserActionHint(new LLMNetworkError('openai', new Error('ECONNRESET')))).toBe('check_network');
    });

    it('LLMAuthError with quota keyword → rotate_api_key（不再文本改判）', () => {
      expect(getUserActionHint(new LLMAuthError('anthropic', 401, 'insufficient credits'))).toBe('rotate_api_key');
    });

    it('LLMAuthError default → rotate_api_key', () => {
      expect(getUserActionHint(new LLMAuthError('anthropic', 401))).toBe('rotate_api_key');
    });

    it('LLMModelNotFoundError → switch_primary', () => {
      expect(getUserActionHint(new LLMModelNotFoundError('anthropic', 'nonexistent-model'))).toBe('switch_primary');
    });

    it('LLMRateLimitError → wait_retry_after', () => {
      expect(getUserActionHint(new LLMRateLimitError('anthropic'))).toBe('wait_retry_after');
    });

    it('non-LLM Error → null (displays as "see audit log" in CLI)', () => {
      expect(getUserActionHint(new Error('unexpected'))).toBeNull();
    });
  });
});

/**
 * Phase 1268 Step C: provider retry event fidelity
 * 反向验收：
 * - stream 3 次握手失败 → attempts 0/1/2、max=3，无第 4 条硬编码 duplicate
 * - rate-limit 秒数结构化进事件（call/stream），普通 error 不出现 retryAfter
 * - call/stream exact event sequence 对称
 */
describe('phase1268-stepC-provider-retry-event-fidelity', () => {
  function createMockSink() {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = {
      emit(event: LLMEvent) { emitted.push(event); }
    };
    return { sink, emitted };
  }

  function makeOrchestrator(
    provider: ProviderAdapter,
    sink: LLMEventSink,
    maxAttempts = 3,
    fallback?: ProviderAdapter,
    retryDelayMs = 0,
  ) {
    const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: provider.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: provider.model, apiFormat: 'anthropic' as const },
      ...(fallback ? { fallbacks: [{ providerId: fallback.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fallback.model, apiFormat: 'anthropic' as const }] } : {}),
      maxAttempts,
      retryDelayMs,
      events: sink,
      providerFactory: legacyProviderFactory(config => (config.providerId === fallback?.name ? fallback : provider) as any),
    });
    return orchestrator;
  }

  it('stream 3 次握手失败 → attempts 0/1/2、max=3，无第 4 条 duplicate', async () => {
    const { sink, emitted } = createMockSink();
    const provider: ProviderAdapter = {
      name: 'primary',
      model: 'mock-model',
      async call() { throw new Error('unreachable'); },
      async *stream() { throw new LLMNetworkError('primary', new Error('ECONNREFUSED')); },
    };
    const orchestrator = makeOrchestrator(provider, sink);

    await expect(async () => {
      for await (const _chunk of orchestrator.stream({ messages: [] })) { /* drain */ }
    }).rejects.toThrow();

    const attemptFailed = emitted.filter(e => e.type === 'provider_attempt_failed');
    expect(attemptFailed.length).toBe(3);  // 无第 4 条硬编码 attempt=0 duplicate
    expect(attemptFailed.map(e => e.type === 'provider_attempt_failed' ? e.attempt : -1)).toEqual([0, 1, 2]);
    for (const e of attemptFailed) {
      expect(e).toMatchObject({ maxAttempts: 3, errorClass: 'transient' });
    }
    const retryScheduled = emitted.filter(e => e.type === 'retry_scheduled');
    expect(retryScheduled.length).toBe(2);
    for (const e of retryScheduled) {
      expect(e).toMatchObject({ maxAttempts: 3 });
    }
  });

  it('stream/call rate_limit 失败 → retryAfterSec 结构化进事件；普通 error 不出现', async () => {
    const { sink, emitted } = createMockSink();
    const rateLimited: ProviderAdapter = {
      name: 'primary',
      model: 'mock-model',
      async call() { throw new LLMRateLimitError('primary', 42); },
      async *stream() { throw new LLMRateLimitError('primary', 42); },
    };
    const orchestrator = makeOrchestrator(rateLimited, sink, 1);

    await expect(orchestrator.call({})).rejects.toThrow();
    const streamOrchestrator = makeOrchestrator(rateLimited, sink, 1);
    await expect(async () => {
      for await (const _chunk of streamOrchestrator.stream({ messages: [] })) { /* drain */ }
    }).rejects.toThrow();

    const attemptFailed = emitted.filter(e => e.type === 'provider_attempt_failed');
    expect(attemptFailed.length).toBe(2);  // call 1 + stream 1
    for (const e of attemptFailed) {
      expect(e).toMatchObject({ errorClass: 'rate_limit', retryAfterSec: 42 });
    }

    const { sink: sink2, emitted: emitted2 } = createMockSink();
    const plain: ProviderAdapter = {
      name: 'primary',
      model: 'mock-model',
      async call() { throw new LLMNetworkError('primary', new Error('ECONNRESET')); },
      async *stream() { throw new LLMNetworkError('primary', new Error('ECONNRESET')); },
    };
    const orchestrator2 = makeOrchestrator(plain, sink2, 1);
    await expect(orchestrator2.call({})).rejects.toThrow();
    const plainStreamOrchestrator = makeOrchestrator(plain, sink2, 1);
    await expect(async () => {
      for await (const _chunk of plainStreamOrchestrator.stream({ messages: [] })) { /* drain */ }
    }).rejects.toThrow();
    const plainFailed = emitted2.filter(e => e.type === 'provider_attempt_failed');
    expect(plainFailed.length).toBe(2);
    for (const e of plainFailed) {
      expect('retryAfterSec' in e).toBe(false);  // 普通 error 不出现 retryAfter
    }
  });

  it('call/stream typed Retry-After 后立即 fallback → exact event sequence 对称', async () => {
    for (const kind of ['call', 'stream'] as const) {
      const { sink, emitted } = createMockSink();
      const provider: ProviderAdapter = {
        name: 'primary', model: 'mock-model',
        async call() { throw new LLMRateLimitError('primary', 7); },
        async *stream() { throw new LLMRateLimitError('primary', 7); },
      };
      const fallback: ProviderAdapter = {
        name: 'fallback', model: 'mock-model',
        async call() { return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } as LLMResponse; },
        async *stream() {
          yield { type: 'text_delta', delta: 'ok' } as ProviderStreamChunk;
          yield { type: 'done' } as ProviderStreamChunk;
        },
      };
      const orchestrator = makeOrchestrator(provider, sink, 3, fallback);
      if (kind === 'call') await orchestrator.call({});
      else for await (const _chunk of orchestrator.stream({ messages: [] })) { /* drain */ }
      expect(emitted.filter(e => e.type === 'provider_attempt_failed')).toHaveLength(1);
      expect(emitted.filter(e => e.type === 'retry_scheduled')).toHaveLength(0);
      await orchestrator.close();
    }
  });

  it('typed Retry-After 不做轮内等待，普通退避仍使用原曲线', async () => {
    const { sink, emitted } = createMockSink();
    const primary: ProviderAdapter = {
      name: 'primary', model: 'mock-model',
      async call() { throw new LLMRateLimitError('primary', 7); },
    };
    const fallback: ProviderAdapter = {
      name: 'fallback', model: 'mock-model',
      async call() { return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } as LLMResponse; },
    };
    const orchestrator = makeOrchestrator(primary, sink, 2, fallback);
    await orchestrator.call({});
    expect(emitted.filter(e => e.type === 'retry_scheduled')).toHaveLength(0);
    const backoffOrchestrator = makeOrchestrator(primary, sink, 2, fallback, INVOCATION_BACKOFF_BASE_MS);
    expect(internalsOf(backoffOrchestrator).invocationExecutor.computeAttemptDelayMs(0)).toBeGreaterThanOrEqual(INVOCATION_BACKOFF_BASE_MS * 0.75);
    expect(internalsOf(backoffOrchestrator).invocationExecutor.computeAttemptDelayMs(0)).toBeLessThanOrEqual(INVOCATION_BACKOFF_BASE_MS);
    await backoffOrchestrator.close();
    await orchestrator.close();
  });
});
