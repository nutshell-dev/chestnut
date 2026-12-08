import { afterEach, describe, expect, it, vi } from 'vitest';

import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type {
  LLMEvent,
  LLMEventSink,
  LLMResponse,
  LLMStreamChunk,
} from '../../../src/foundation/llm-orchestrator/types.js';
import {
  LLMContextExceededError,
  LLMNetworkError,
  LLMStreamAbortedError,
} from '../../../src/foundation/llm-provider/errors.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
import { legacyProviderFactory } from './provider-test-fixtures.js';
import type { ProviderConnection } from './provider-test-fixtures.js';
import { providerStatesOf, replaceProviderStates } from './test-internals.js';

type ProviderAdapter = llmProviderCall.ProviderAdapter;
type LLMCallOptions = llmProviderCall.LLMCallOptions;
type AttemptEvent = Extract<LLMEvent, { type: 'call_attempt_result' }>;
type SelectionEvent = Extract<LLMEvent, { type: 'call_selection' }>;

const CALL = { messages: [{ role: 'user' as const, content: 'P2321 J terminal completeness' }] };
const services = new Set<LLMOrchestratorImpl>();

afterEach(async () => {
  for (const service of services) await service.close();
  services.clear();
  vi.restoreAllMocks();
});

function response(name: string): LLMResponse {
  return { content: [{ type: 'text', text: `Response from ${name}` }], stop_reason: 'end_turn' };
}

function observeRequest(options: LLMCallOptions | undefined, provider: string, requestId: string): void {
  options?.onInputMeasurement?.({
    kind: 'completed', requestId, provider, model: 'mock-model',
    inputSource: 'unlinked', reconciliation: 'no_usage',
  });
}

async function waitGate(
  gate: Promise<void>,
  signal: AbortSignal | undefined,
  ignoreAbort = false,
): Promise<void> {
  if (ignoreAbort || !signal) return gate;
  if (signal.aborted) throw signal.reason ?? new DOMException('P2321 aborted', 'AbortError');
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('P2321 aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([gate, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

interface PrimaryOptions {
  firstError?: Error;
  finishError?: Error;
  stopReason?: 'end_turn' | 'model_context_window_exceeded' | 'context_length_exceeded';
  eof?: boolean;
  ignoreAbort?: boolean;
}

function createPrimary(options: PrimaryOptions = {}) {
  const first = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const cleaned = vi.fn();
  const provider: ProviderAdapter = {
    name: 'primary',
    model: 'mock-model',
    call: async () => response('primary'),
    async *stream(streamOptions?: LLMCallOptions) {
      try {
        observeRequest(streamOptions, 'primary', 'request-primary');
        started.resolve();
        await waitGate(first.promise, streamOptions?.signal, options.ignoreAbort);
        if (options.firstError) throw options.firstError;
        yield { type: 'text_delta' as const, delta: 'primary partial' };
        await waitGate(finish.promise, streamOptions?.signal, options.ignoreAbort);
        if (options.finishError) throw options.finishError;
        if (!options.eof) {
          yield { type: 'done' as const, stopReason: options.stopReason ?? 'end_turn' };
        }
      } finally {
        cleaned();
      }
    },
  };
  return { provider, first, finish, started, cleaned };
}

interface FallbackOptions {
  error?: Error;
  ignoreAbort?: boolean;
  meterGate?: Promise<void>;
  meterEntered?: PromiseWithResolvers<void>;
}

function createFallback(name: string, options: FallbackOptions = {}) {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
  const call = vi.fn(async (callOptions?: LLMCallOptions): Promise<LLMResponse> => {
    entered.resolve();
    observeRequest(callOptions, name, `request-${name}`);
    try {
      await waitGate(gate.promise, callOptions?.signal, options.ignoreAbort);
      if (options.error) throw options.error;
      return response(name);
    } finally {
      returned.resolve();
    }
  });
  const provider: ProviderAdapter = {
    name,
    model: 'mock-model',
    call,
    ...(options.meterGate ? {
      prepareInputMeter: async () => {
        options.meterEntered?.resolve();
        await options.meterGate;
        throw new Error('fixture meter unavailable');
      },
    } : {}),
  };
  return { provider, call, gate, entered, returned };
}

function createOrchestrator(primary: ProviderAdapter, fallbacks: ProviderAdapter[]) {
  const events: LLMEvent[] = [];
  const eventSink: LLMEventSink = { emit: event => events.push(event) };
  const findAdapter = (config: ProviderConnection) => {
    if (config.providerId === primary.name) return primary;
    const fallback = fallbacks.find(candidate => candidate.name === config.providerId);
    if (!fallback) throw new Error(`missing fixture provider ${config.providerId}`);
    return fallback;
  };
  const service = new LLMOrchestratorImpl({
    lifecycle: { mode: 'ephemeral' },
    primary: {
      providerId: primary.name,
      authentication: { kind: 'api_key', value: 'test', identity: 'test' },
      model: primary.model, apiFormat: 'anthropic',
    },
    fallbacks: fallbacks.map(fallback => ({
      providerId: fallback.name,
      authentication: { kind: 'api_key', value: 'test', identity: 'test' },
      model: fallback.model, apiFormat: 'anthropic',
    })),
    maxAttempts: 1,
    retryDelayMs: 0,
    events: eventSink,
    providerFactory: legacyProviderFactory(findAdapter),
  });
  services.add(service);
  const now = Date.now();
  replaceProviderStates(service, providerStatesOf(service).map((provider, index) => index === 0 ? {
    ...provider,
    status: 'waiting' as const,
    retryAt: now + 60_000,
    lastError: { class: 'transient' as const, at: now, message: 'fixture primary recovery floor' },
    consecutiveFailures: 1,
  } : provider));
  return { service, events };
}

function streamOf(service: LLMOrchestratorImpl, signal?: AbortSignal) {
  return service.stream({ ...CALL, ...(signal ? { signal } : {}) });
}

function attemptsOf(events: LLMEvent[], provider?: string): AttemptEvent[] {
  return events.filter((event): event is AttemptEvent => event.type === 'call_attempt_result'
    && (provider === undefined || event.provider === provider));
}

function terminalOf(
  events: LLMEvent[],
  provider: string,
  outcome: AttemptEvent['outcome'],
  reason?: string,
): AttemptEvent {
  const attempts = attemptsOf(events, provider);
  expect(attempts, `${provider} must have one terminal`).toHaveLength(1);
  expect(attempts[0]).toMatchObject({ outcome, ...(reason ? { reason } : {}) });
  return attempts[0]!;
}

function selectionsOf(events: LLMEvent[]): SelectionEvent[] {
  return events.filter((event): event is SelectionEvent => event.type === 'call_selection');
}

async function fallbackCompleted(fallback: ReturnType<typeof createFallback>): Promise<void> {
  fallback.gate.resolve();
  await fallback.returned.promise;
  await Promise.resolve();
}

async function collectRest(iter: AsyncIterableIterator<LLMStreamChunk>) {
  const chunks: LLMStreamChunk[] = [];
  let caught: unknown;
  try {
    for await (const chunk of iter) chunks.push(chunk);
  } catch (error) {
    caught = error;
  }
  return { chunks, caught };
}

describe('Phase 2321 Step J — started hedge attempts have exactly one terminal', () => {
  it('[P2321-J01] completed B is discarded after A succeeds without changing B health', async () => {
    const primary = createPrimary();
    const fallback = createFallback('fallback');
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const healthBefore = structuredClone(providerStatesOf(service)[1]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await expect(first).resolves.toMatchObject({ value: { type: 'text_delta', delta: 'primary partial' } });
      await fallbackCompleted(fallback);
      primary.finish.resolve();
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      expect(result.chunks.map(chunk => chunk.type)).toEqual(['done']);
      terminalOf(events, 'primary', 'success');
      terminalOf(events, 'fallback', 'discarded', 'hedge_completed_not_selected');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toEqual([
        expect.objectContaining({ outcome: 'selected', provider: 'primary' }),
      ]);
      expect(providerStatesOf(service)[1]).toEqual(healthBefore);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.();
    }
  });

  it('[P2321-J02] consumer return closes A and discards completed B without selection', async () => {
    const primary = createPrimary();
    const fallback = createFallback('fallback');
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const healthBefore = structuredClone(providerStatesOf(service));
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await fallbackCompleted(fallback);
      await iter.return?.();
      terminalOf(events, 'primary', 'discarded', 'hedge_consumer_closed');
      terminalOf(events, 'fallback', 'discarded', 'hedge_completed_not_selected');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toHaveLength(0);
      expect(primary.cleaned).toHaveBeenCalledTimes(1);
      expect(fallback.call).toHaveBeenCalledTimes(1);
      await expect(fallback.returned.promise).resolves.toBeUndefined();
      expect(providerStatesOf(service)).toEqual(healthBefore);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.();
    }
  });

  it('[P2321-J03] external abort records both decisions without provider failure or health penalty', async () => {
    const primary = createPrimary();
    const fallback = createFallback('fallback');
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const healthBefore = structuredClone(providerStatesOf(service));
    const abort = new AbortController();
    const iter = streamOf(service, abort.signal);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await fallbackCompleted(fallback);
      abort.abort(new Error('P2321 J03 external abort'));
      await expect(iter.next()).rejects.toMatchObject({ name: 'AbortError', message: 'Execution aborted' });
      terminalOf(events, 'primary', 'discarded', 'hedge_external_abort');
      terminalOf(events, 'fallback', 'discarded', 'hedge_completed_not_selected');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toHaveLength(0);
      expect(events.some(event => event.type === 'provider_attempt_failed')).toBe(false);
      expect(providerStatesOf(service)).toEqual(healthBefore);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.().catch(() => undefined);
    }
  });

  it('[P2321-J04] A success does not wait for unsettled B and records race cancellation once', async () => {
    const primary = createPrimary();
    const fallback = createFallback('fallback', { ignoreAbort: true });
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await fallback.entered.promise;
      primary.finish.resolve();
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      terminalOf(events, 'primary', 'success');
      terminalOf(events, 'fallback', 'discarded', 'hedge_race_lost_cancelled');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toHaveLength(1);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await fallback.returned.promise;
      await Promise.resolve();
      await iter.return?.();
    }
    expect(attemptsOf(events)).toHaveLength(2);
  });

  it.each([
    ['model_context_window_exceeded'],
    ['context_length_exceeded'],
    ['throw'],
  ] as const)('[P2321-J05] A context exit %s reuses completed B exactly once', async variant => {
    const contextError = new LLMContextExceededError('primary', 413, 'P2321 context throw');
    const primary = createPrimary(variant === 'throw'
      ? { finishError: contextError }
      : { stopReason: variant });
    const fallback = createFallback('fallback');
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await fallbackCompleted(fallback);
      primary.finish.resolve();
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      expect(result.chunks).toEqual([
        { type: 'reset', provider: 'primary' },
        { type: 'text_delta', delta: 'Response from fallback' },
        { type: 'done', stopReason: 'end_turn', usage: undefined },
      ]);
      terminalOf(events, 'primary', 'failure');
      terminalOf(events, 'fallback', 'success');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toEqual([
        expect.objectContaining({ outcome: 'selected', provider: 'fallback' }),
      ]);
      expect(fallback.call).toHaveBeenCalledTimes(1);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.();
    }
  });

  it.each([
    ['network'],
    ['eof'],
  ] as const)('[P2321-J06] A post-content %s keeps its failure and discards completed B', async variant => {
    const networkError = new LLMNetworkError('primary', new Error('P2321 network'));
    const primary = createPrimary(variant === 'network' ? { finishError: networkError } : { eof: true });
    const fallback = createFallback('fallback');
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await fallbackCompleted(fallback);
      primary.finish.resolve();
      const result = await collectRest(iter);
      if (variant === 'network') expect(result.caught).toBe(networkError);
      else expect(result.caught).toBeInstanceOf(LLMStreamAbortedError);
      expect(result.chunks.some(chunk => chunk.type === 'reset')).toBe(true);
      expect(result.chunks.some(chunk => chunk.type === 'text_delta')).toBe(false);
      terminalOf(events, 'primary', 'failure');
      terminalOf(events, 'fallback', 'discarded', 'hedge_completed_not_selected');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toHaveLength(0);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.().catch(() => undefined);
    }
  });

  it('[P2321-J07] B1 failure, B2 completion and A success retain three distinct terminals', async () => {
    const primary = createPrimary();
    const b1 = createFallback('fallback-1', { error: new LLMNetworkError('fallback-1', new Error('offline')) });
    const b2 = createFallback('fallback-2');
    const { service, events } = createOrchestrator(primary.provider, [b1.provider, b2.provider]);
    const b1HealthBefore = structuredClone(providerStatesOf(service)[1]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await fallbackCompleted(b1);
      await b2.entered.promise;
      await fallbackCompleted(b2);
      primary.finish.resolve();
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      terminalOf(events, 'primary', 'success');
      terminalOf(events, 'fallback-1', 'failure');
      terminalOf(events, 'fallback-2', 'discarded', 'hedge_completed_not_selected');
      expect(attemptsOf(events)).toHaveLength(3);
      expect(events.filter(event => event.type === 'provider_attempt_failed')).toHaveLength(1);
      expect(selectionsOf(events)).toEqual([
        expect.objectContaining({ outcome: 'selected', provider: 'primary' }),
      ]);
      expect(providerStatesOf(service)[1]).toMatchObject({
        ...b1HealthBefore,
        status: 'waiting',
        consecutiveFailures: 1,
        lastError: {
          class: 'transient',
          message: 'LLM network failure for fallback-1: offline',
        },
      });
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      b1.gate.resolve();
      b2.gate.resolve();
      await iter.return?.();
    }
  });

  it('[P2321-J08] recovery-floor skip has no HTTP and does not duplicate B2 terminal', async () => {
    const primary = createPrimary();
    const b1 = createFallback('fallback-1');
    const b2 = createFallback('fallback-2');
    const { service, events } = createOrchestrator(primary.provider, [b1.provider, b2.provider]);
    const now = Date.now();
    replaceProviderStates(service, providerStatesOf(service).map((provider, index) => index === 1 ? {
      ...provider,
      status: 'waiting' as const,
      retryAt: now + 60_000,
      lastError: { class: 'transient' as const, at: now, message: 'fixture fallback recovery floor' },
      consecutiveFailures: 1,
    } : provider));
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await fallbackCompleted(b2);
      primary.finish.resolve();
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      expect(b1.call).toHaveBeenCalledTimes(0);
      terminalOf(events, 'primary', 'success');
      terminalOf(events, 'fallback-1', 'skipped', 'provider_recovery_floor');
      terminalOf(events, 'fallback-2', 'discarded', 'hedge_completed_not_selected');
      expect(attemptsOf(events)).toHaveLength(3);
      expect(terminalOf(events, 'fallback-1', 'skipped').requestIds).toEqual([]);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      b1.gate.resolve();
      b2.gate.resolve();
      await iter.return?.();
    }
  });

  it('[P2321-J09] B win followed by A content preserves race_lost_after_first_chunk', async () => {
    const primary = createPrimary({ ignoreAbort: true });
    const fallback = createFallback('fallback');
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      await fallbackCompleted(fallback);
      primary.first.resolve();
      await expect(first).resolves.toMatchObject({ value: { type: 'text_delta', delta: 'Response from fallback' } });
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      terminalOf(events, 'primary', 'discarded', 'race_lost_after_first_chunk');
      terminalOf(events, 'fallback', 'success');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toEqual([
        expect.objectContaining({ outcome: 'selected', provider: 'fallback' }),
      ]);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.();
    }
  });

  it('[P2321-J10] B win followed by A abort rejection retains primary failure classification', async () => {
    const abortError = new Error('P2321 primary abort rejection');
    abortError.name = 'AbortError';
    const primary = createPrimary({ firstError: abortError, ignoreAbort: true });
    const fallback = createFallback('fallback');
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const healthBefore = structuredClone(providerStatesOf(service)[0]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      await fallbackCompleted(fallback);
      primary.first.resolve();
      await first;
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      const primaryTerminal = terminalOf(events, 'primary', 'failure');
      expect(primaryTerminal.error).toBe('P2321 primary abort rejection');
      terminalOf(events, 'fallback', 'success');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(primaryTerminal.errorClass).toBe('abort');
      expect(providerStatesOf(service)[0]).toEqual(healthBefore);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.();
    }
  });

  it.each(['A-early-B-all-fail', 'B-all-fail-A-success'] as const)('[P2321-J11] %s has terminals only for real starts', async scenario => {
    const primaryError = new LLMNetworkError('primary', new Error('P2321 early primary'));
    const primary = createPrimary(scenario === 'A-early-B-all-fail' ? { firstError: primaryError } : {});
    const b1 = createFallback('fallback-1', { error: new LLMNetworkError('fallback-1', new Error('offline 1')) });
    const b2 = createFallback('fallback-2', { error: new LLMNetworkError('fallback-2', new Error('offline 2')) });
    const { service, events } = createOrchestrator(primary.provider, [b1.provider, b2.provider]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      if (scenario === 'A-early-B-all-fail') primary.first.resolve();
      await fallbackCompleted(b1);
      await b2.entered.promise;
      await fallbackCompleted(b2);
      if (scenario === 'B-all-fail-A-success') primary.first.resolve();
      if (scenario === 'A-early-B-all-fail') {
        await expect(first).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
        terminalOf(events, 'primary', 'failure');
        expect(selectionsOf(events)).toEqual([
          expect.objectContaining({ outcome: 'exhausted' }),
        ]);
      } else {
        primary.finish.resolve();
        await expect(first).resolves.toMatchObject({ value: { type: 'text_delta', delta: 'primary partial' } });
        const result = await collectRest(iter);
        expect(result.caught).toBeUndefined();
        terminalOf(events, 'primary', 'success');
        expect(selectionsOf(events)).toEqual([
          expect.objectContaining({ outcome: 'selected', provider: 'primary' }),
        ]);
      }
      terminalOf(events, 'fallback-1', 'failure');
      terminalOf(events, 'fallback-2', 'failure');
      expect(attemptsOf(events)).toHaveLength(3);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      b1.gate.resolve();
      b2.gate.resolve();
      await iter.return?.().catch(() => undefined);
    }
  });

  it.each(['resolve', 'reject'] as const)('[P2321-J12] late B %s cannot alter terminal, health or launch B2', async settlement => {
    const primary = createPrimary();
    const b1 = createFallback('fallback-1', {
      ignoreAbort: true,
      ...(settlement === 'reject' ? { error: new LLMNetworkError('fallback-1', new Error('late failure')) } : {}),
    });
    const b2 = createFallback('fallback-2');
    const { service, events } = createOrchestrator(primary.provider, [b1.provider, b2.provider]);
    const iter = streamOf(service);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await b1.entered.promise;
      primary.finish.resolve();
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      const terminalsBefore = structuredClone(attemptsOf(events));
      const healthBefore = structuredClone(providerStatesOf(service));
      b1.gate.resolve();
      await b1.returned.promise;
      await Promise.resolve();
      await new Promise<void>(resolve => { setImmediate(resolve); });
      expect(attemptsOf(events)).toEqual(terminalsBefore);
      expect(providerStatesOf(service)).toEqual(healthBefore);
      expect(b2.call).toHaveBeenCalledTimes(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      primary.first.resolve();
      primary.finish.resolve();
      b1.gate.resolve();
      b2.gate.resolve();
      await iter.return?.();
    }
  });

  it.each(['completed', 'pending'] as const)('[P2321-J13] return after context reset finalizes %s B once', async bState => {
    const primary = createPrimary({ stopReason: 'model_context_window_exceeded' });
    const fallback = createFallback('fallback', { ignoreAbort: bState === 'pending' });
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      if (bState === 'completed') await fallbackCompleted(fallback);
      else await fallback.entered.promise;
      primary.finish.resolve();
      await expect(iter.next()).resolves.toMatchObject({ value: { type: 'reset', provider: 'primary' } });
      await iter.return?.();
      terminalOf(events, 'primary', 'failure');
      terminalOf(events, 'fallback', 'discarded', bState === 'completed'
        ? 'hedge_completed_not_selected'
        : 'hedge_consumer_closed');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toHaveLength(0);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.();
    }
  });

  it('[P2321-J14] abort before A content gives both started tracks external-abort terminals', async () => {
    const primary = createPrimary();
    const fallback = createFallback('fallback');
    const { service, events } = createOrchestrator(primary.provider, [fallback.provider]);
    const abort = new AbortController();
    const iter = streamOf(service, abort.signal);
    try {
      const first = iter.next();
      await primary.started.promise;
      await fallback.entered.promise;
      abort.abort(new Error('P2321 J14 external abort'));
      await expect(first).rejects.toMatchObject({ name: 'AbortError', message: 'Execution aborted' });
      terminalOf(events, 'primary', 'discarded', 'hedge_external_abort');
      terminalOf(events, 'fallback', 'discarded', 'hedge_external_abort');
      expect(attemptsOf(events)).toHaveLength(2);
      expect(selectionsOf(events)).toHaveLength(0);
      expect(events.some(event => event.type === 'provider_attempt_failed')).toBe(false);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      fallback.gate.resolve();
      await iter.return?.().catch(() => undefined);
    }
  });

  it('[P2321-J15] meter preparation pending at A success never starts B or B2 HTTP', async () => {
    const primary = createPrimary();
    const meterGate = Promise.withResolvers<void>();
    const meterEntered = Promise.withResolvers<void>();
    const b1 = createFallback('fallback-1', { meterGate: meterGate.promise, meterEntered });
    const b2 = createFallback('fallback-2');
    const { service, events } = createOrchestrator(primary.provider, [b1.provider, b2.provider]);
    const iter = streamOf(service);
    try {
      const first = iter.next();
      primary.first.resolve();
      await first;
      await meterEntered.promise;
      primary.finish.resolve();
      const result = await collectRest(iter);
      expect(result.caught).toBeUndefined();
      expect(b1.call).toHaveBeenCalledTimes(0);
      expect(b2.call).toHaveBeenCalledTimes(0);
      expect(attemptsOf(events)).toHaveLength(1);
      terminalOf(events, 'primary', 'success');
      meterGate.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(b1.call).toHaveBeenCalledTimes(0);
      expect(b2.call).toHaveBeenCalledTimes(0);
      expect(attemptsOf(events)).toHaveLength(1);
      expect(attemptsOf(events)[0]?.requestIds).toEqual(['request-primary']);
    } finally {
      primary.first.resolve();
      primary.finish.resolve();
      meterGate.resolve();
      b1.gate.resolve();
      b2.gate.resolve();
      await iter.return?.();
    }
  });

  it('[P2321-J16] ordinary non-hedge same-provider retry keeps two distinct attempt indexes', async () => {
    const events: LLMEvent[] = [];
    let calls = 0;
    const provider: ProviderAdapter = {
      name: 'retry-provider',
      model: 'mock-model',
      async call(options?: LLMCallOptions) {
        calls += 1;
        observeRequest(options, 'retry-provider', `request-retry-${calls}`);
        if (calls === 1) throw new LLMNetworkError('retry-provider', new Error('retry once'));
        return response('retry-provider');
      },
    };
    const config = {
      providerId: provider.name,
      authentication: { kind: 'api_key' as const, value: 'test', identity: 'test' },
      model: provider.model, apiFormat: 'anthropic' as const,
    };
    const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: config,
      fallbacks: [config],
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: event => events.push(event) },
      providerFactory: legacyProviderFactory(() => provider),
    });
    services.add(service);
    await expect(service.call(CALL)).resolves.toEqual(response('retry-provider'));
    const attempts = attemptsOf(events);
    expect(attempts.map(attempt => attempt.outcome)).toEqual(['failure', 'success']);
    expect(attempts.map(attempt => attempt.attemptIndex)).toEqual([0, 1]);
    expect(attempts[0]?.requestIds).toEqual(['request-retry-1']);
    expect(attempts[1]?.requestIds).toEqual(['request-retry-2']);
    expect(new Set(attempts.map(attempt => attempt.providerAttemptId)).size).toBe(2);
  });
});
