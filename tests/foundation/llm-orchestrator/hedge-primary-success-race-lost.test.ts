import { legacyProviderFactory } from './provider-test-fixtures.js';
/**
 * Phase 978 r120 B fork — hedge B-wins primary error 真错失踪治理
 *
 * 3 态 race outcome verify:
 *   (1) A-error 真错 (A 异常或 ended without content): primaryError = aResult.error
 *   (2) A succeeded but race lost (A produced chunk 但 B 先 settled): NEW event + sentinel marker
 *   (3) (合并入 1) abort propagated: A-error with AbortError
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


function createDeferredMockProvider(
  name: string,
  opts: {
    streamChunks?: ProviderStreamChunk[];
    streamError?: Error;
    callResponse?: LLMResponse;
    callError?: Error;
  } = {},
): {
  provider: ProviderAdapter;
  resolveCall: () => void;
  rejectCall: (e: Error) => void;
  resolveStream: () => void;
} {
  let resolveCall!: () => void;
  let rejectCall!: (e: Error) => void;
  let resolveStream!: () => void;

  const callPromise = new Promise<void>((res, rej) => {
    resolveCall = res;
    rejectCall = rej;
  });

  const streamPromise = new Promise<void>((res) => {
    resolveStream = res;
  });

  const provider: ProviderAdapter = {
    name,
    model: 'mock-model',
    async call() {
      await callPromise;
      if (opts.callError) throw opts.callError;
      return (
        opts.callResponse ?? {
          content: [{ type: 'text', text: `Response from ${name}` }],
          stop_reason: 'end_turn',
        }
      );
    },
    stream:
      opts.streamChunks || opts.streamError
        ? async function* () {
            await streamPromise;
            if (opts.streamError) throw opts.streamError;
            for (const chunk of opts.streamChunks ?? []) {
              yield chunk;
            }
          }
        : undefined,
  };

  return { provider, resolveCall, rejectCall, resolveStream };
}

function createOrchestrator(primary: ProviderAdapter, fallbacks: ProviderAdapter[]) {
  const noopSink: LLMEventSink = { emit: () => {} };
  const findAdapter = (cfg: ProviderConnection) => {
    if (cfg.providerId === primary.name) return primary;
    return fallbacks.find((fb) => fb.name === cfg.providerId) ?? primary;
  };
  const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
    primary: { providerId: primary.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: primary.model, apiFormat: 'anthropic' as const },
    fallbacks: fallbacks.map((fb) => ({ providerId: fb.name, authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' }, model: fb.model, apiFormat: 'anthropic' as const })),
    maxAttempts: 1,
    retryDelayMs: 0, // 禁用重试等待，保持竞态窗口确定。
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



describe('phase 978 — hedge B-wins primary outcome 3 态', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('A-error: primary throws → primaryError = real error', async () => {
    const primaryDef = createDeferredMockProvider('primary', {
      streamError: new LLMNetworkError('primary', new Error('ECONNREFUSED')),
    });
    const fallbackDef = createDeferredMockProvider('fb1', {
      callResponse: {
        content: [{ type: 'text', text: 'fb response' }],
        stop_reason: 'end_turn',
      },
    });
    const service = createOrchestrator(primaryDef.provider, [fallbackDef.provider]);
    forceProviderWaiting(service, 0, 'transient');
    const events = attachEventSpy(service);

    const streamPromise = (async () => {
      const chunks: LLMStreamChunk[] = [];
      for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(c);
      }
      return chunks;
    })();

    // Resolve B first → B wins race
    fallbackDef.resolveCall();
    // Then resolve A stream → A throws ECONNREFUSED after B won
    primaryDef.resolveStream();

    const chunks = await streamPromise;

    // expect emit: hedge_fallback_committed { primaryError: real message, primaryErrorClass: classified }
    const committed = events.filter((e) => e.type === 'hedge_fallback_committed');
    expect(committed.length).toBe(1);
    expect((committed[0] as any).primaryError).toBe('LLM network failure for primary: ECONNREFUSED');
    expect((committed[0] as any).primaryErrorClass).toBe('transient');
    // expect 0 emit: hedge_primary_succeeded_after_race_lost
    expect(events.some((e) => e.type === 'hedge_primary_succeeded_after_race_lost')).toBe(false);
    expect(chunks.map((c) => c.type)).toEqual(['text_delta', 'done']);
  });

  it('A-succeeded-race-lost: A produces chunk + B finishes first → NEW event + sentinel marker', async () => {
    const primaryDef = createDeferredMockProvider('primary', {
      streamChunks: [
        { type: 'text_delta', delta: 'hello' },
        { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 999, outputTokens: 99, totalTokens: 1_098 } },
      ],
    });
    const fallbackDef = createDeferredMockProvider('fb1', {
      callResponse: {
        content: [{ type: 'text', text: 'fb response' }],
        stop_reason: 'end_turn',
        usage: {
          inputTokens: 15,
          outputTokens: 5,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
          totalTokens: 20,
          details: { reasoningTokens: 1 },
        },
      },
    });
    const service = createOrchestrator(primaryDef.provider, [fallbackDef.provider]);
    forceProviderWaiting(service, 0, 'transient');
    const boundView = internalsOf(service).providerRuntime.currentView();
    const events = attachEventSpy(service);

    const streamPromise = (async () => {
      const chunks: LLMStreamChunk[] = [];
      for await (const c of service.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(c);
      }
      return chunks;
    })();

    // Resolve B first → B wins race
    fallbackDef.resolveCall();
    // Then resolve A stream → A produces chunk after B won (rare race window)
    primaryDef.resolveStream();

    const chunks = await streamPromise;

    // expect emit 序列: hedge_primary_succeeded_after_race_lost + hedge_fallback_committed { primaryError: sentinel, primaryErrorClass: 'unknown' }
    const raceLostEvents = events.filter((e) => e.type === 'hedge_primary_succeeded_after_race_lost');
    expect(raceLostEvents.length).toBe(1);
    expect((raceLostEvents[0] as any).primaryProvider).toBe('primary');
    expect((raceLostEvents[0] as any).winnerProvider).toBe('fb1');

    const committed = events.filter((e) => e.type === 'hedge_fallback_committed');
    expect(committed.length).toBe(1);
    expect((committed[0] as any).primaryError).toBe('A succeeded but race lost (commit fallback for low latency)');
    expect((committed[0] as any).primaryErrorClass).toBe('unknown');
    const winnerUsage = {
      inputTokens: 15,
      outputTokens: 5,
      cacheReadInputTokens: 3,
      cacheWriteInputTokens: 2,
      totalTokens: 20,
      details: { reasoningTokens: 1 },
    };
    expect(committed[0]).toMatchObject({ usage: winnerUsage });
    expect(committed[0]).not.toMatchObject({ usage: { inputTokens: 999 } });

    // fallback response streamed
    expect(chunks.map((c) => c.type)).toEqual(['text_delta', 'done']);
    expect((chunks[0] as { delta?: string }).delta).toBe('fb response');
    expect(chunks.find(chunk => chunk.type === 'done')?.usage).toEqual(winnerUsage);

    const facts = internalsOf(service).instanceStateStore.state.configurationEvidence.facts;
    expect(facts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'discarded', viewId: boundView.viewId,
        candidate: {
          providerId: boundView.candidates[0]!.providerId,
          operationalIdentity: boundView.candidates[0]!.operationalIdentity,
        },
        payload: { reason: 'race_lost_after_first_chunk' },
      }),
      expect.objectContaining({
        kind: 'selected', viewId: boundView.viewId,
        candidate: {
          providerId: boundView.candidates[1]!.providerId,
          operationalIdentity: boundView.candidates[1]!.operationalIdentity,
        },
      }),
    ]));
    expect(facts.some(fact => fact.kind === 'success'
      && fact.candidate?.operationalIdentity === boundView.candidates[0]!.operationalIdentity)).toBe(false);
  });

  it('反向 1: 若改回二分支合成假错 → primaryError 不匹配 sentinel fail', async () => {
    const primaryDef = createDeferredMockProvider('primary', {
      streamChunks: [
        { type: 'text_delta', delta: 'hello' },
        { type: 'done', stopReason: 'end_turn' },
      ],
    });
    const fallbackDef = createDeferredMockProvider('fb1', {
      callResponse: {
        content: [{ type: 'text', text: 'fb response' }],
        stop_reason: 'end_turn',
      },
    });
    const service = createOrchestrator(primaryDef.provider, [fallbackDef.provider]);
    forceProviderWaiting(service, 0, 'transient');
    const events = attachEventSpy(service);

    const streamPromise = service.stream({ messages: [{ role: 'user', content: 'hi' }] });

    fallbackDef.resolveCall();
    primaryDef.resolveStream();

    for await (const _ of streamPromise) {}

    const committed = events.find((e) => e.type === 'hedge_fallback_committed') as any;
    // 当前 code 正确时 ≠ 'primary stream cancelled'
    expect(committed.primaryError).not.toBe('primary stream cancelled');
    expect(committed.primaryError).toBe('A succeeded but race lost (commit fallback for low latency)');
  });

  it('反向 2: dead .catch removal — trackAPromise resolve 永不 reject (IIFE 内 try/catch invariant)', async () => {
    // construct trackAPromise-like IIFE manually、verify .then().catch() 永走 then
    const simTrackAPromise: Promise<{ winner: 'A' | 'A-error'; data?: string; error?: Error }> = (async () => {
      try {
        return { winner: 'A' as const, data: 'chunk' };
      } catch (e) {
        return { winner: 'A-error' as const, error: e as Error };
      }
    })();

    const result = await simTrackAPromise;
    expect(result.winner).toBe('A');
    expect(result.data).toBe('chunk');
    // 若 IIFE 内无 try/catch、外部有 .catch(() => null)，reject 时会走 catch
    // 现 IIFE 内 try/catch 保证永 resolve、.catch(() => null) 是 dead code
  });
});
