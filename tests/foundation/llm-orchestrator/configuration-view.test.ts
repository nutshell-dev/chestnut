import { describe, expect, it, vi } from 'vitest';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type LLMProvider = llmProviderCall.LLMProvider;
type ProviderFactory = llmProviderCall.ProviderFactory;
type ProviderInput = llmProviderCall.ProviderInput;
import {
  connection,
  durableProviderCandidate,
  handleForProvider,
  providerEntryId,
} from './provider-test-fixtures.js';
import { LLMProviderRuntime } from '../../../src/foundation/llm-orchestrator/provider-runtime.js';
import { projectConfigurationView } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import type {
  LLMEvent,
  LLMEventSink,
  LLMOrchestratorConfig,
  ProviderCandidateConfig,
} from '../../../src/foundation/llm-orchestrator/types.js';

/** Distinct configuration fixtures make projected and inherited timeout ownership observable. */
const CONFIG_RETRY_DELAY_MS = 10;
const SHARED_PROVIDER_TIMEOUT_MS = 1_000;
const PROJECTION_PROVIDER_TIMEOUT_MS = 1_200;

function sink() {
  const events: LLMEvent[] = [];
  return { events, sink: { emit: (event: LLMEvent) => { events.push(event); } } satisfies LLMEventSink };
}

function config(
  primary: ProviderCandidateConfig,
  providerFactory: ProviderFactory,
  events: LLMEventSink,
  fallbacks: ProviderCandidateConfig[] = [],
): LLMOrchestratorConfig {
  return { primary, fallbacks, maxAttempts: 2, retryDelayMs: CONFIG_RETRY_DELAY_MS, events, providerFactory };
}

function adapter(input: ProviderInput, close?: () => void | Promise<void>): LLMProvider {
  return {
    name: 'providerId' in input ? String(input.providerId) : 'adapter',
    model: input.model,
    call: async () => ({ content: [], stop_reason: 'end_turn' }),
    ...(close ? { close } : {}),
  };
}

function factory(create: (input: ProviderInput) => LLMProvider): ProviderFactory {
  return { create: input => handleForProvider(input, create(input)) };
}

describe('ProviderRuntime immutable configuration views', () => {
  it('copies nested input before the factory and freezes only owned pure data', async () => {
    const eventSink = sink();
    const input = Object.assign(connection('nested'), {
      headers: { trace: { parent: 'before' }, authorization: 'header-secret' },
    });
    const candidate = {
      ...durableProviderCandidate(input, providerEntryId('nested')),
      callDefaults: { temperature: 0.25, timeoutMs: 0 },
      displayName: 'Nested display',
    };
    const sdk = adapter(input);
    let received: ProviderInput | undefined;
    const providerFactory = factory(receivedInput => {
      received = receivedInput;
      return sdk;
    });
    const runtime = new LLMProviderRuntime(config(connection('initial'), providerFactory, eventSink.sink));
    const prepared = runtime.prepareReload({
      ...config(candidate, providerFactory, eventSink.sink),
      maxAttempts: 7,
      retryDelayMs: 0,
      lifecycle: { mode: 'durable', fs: {} as never },
    });
    const bound = prepared.view.candidates[0]!;

    expect(received).toBe(bound.input);
    expect(bound.input).not.toBe(input);
    expect(bound.callDefaults).not.toBe(candidate.callDefaults);
    expect(bound.baseTimeoutMs).toBe(0);
    expect(prepared.view.policy).toEqual({ maxAttempts: 7, retryDelayMs: 0 });
    expect(Object.isFrozen(bound.input)).toBe(true);
    expect(Object.isFrozen(bound.input.authentication)).toBe(true);
    expect(Object.isFrozen(bound.callDefaults)).toBe(true);
    expect(Object.isFrozen(input)).toBe(false);
    expect(Object.isFrozen(input.authentication)).toBe(false);
    expect(Object.isFrozen(sdk)).toBe(false);

    const mutableInput = input as unknown as {
      authentication: { value: string };
      headers: { trace: { parent: string }; authorization: string };
    };
    mutableInput.authentication.value = 'after';
    mutableInput.headers.trace.parent = 'after';
    mutableInput.headers.authorization = 'after-header';
    (candidate.callDefaults as { temperature: number }).temperature = 0.9;

    expect(bound.input.authentication.value).toBe('test');
    expect((bound.input as unknown as typeof mutableInput).headers).toEqual({
      trace: { parent: 'before' }, authorization: 'header-secret',
    });
    expect(bound.callDefaults).toEqual({ temperature: 0.25, timeoutMs: 0 });
    expect(prepared.operationalIdentities[0]).toBe(bound.operationalIdentity);
    await runtime.close();
  });

  it('keeps same-adapter entries distinct and gives every activation a fresh view ID', () => {
    const eventSink = sink();
    const input = connection('shared', {
      defaults: { timeoutMs: SHARED_PROVIDER_TIMEOUT_MS, maxTokens: 64 },
    });
    const shared = adapter(input);
    const providerFactory = factory(() => shared);
    const first = {
      ...durableProviderCandidate(input, providerEntryId('shared-a')),
      callDefaults: { timeoutMs: 0, temperature: 0, maxTokens: 32 }, displayName: 'first',
    };
    const second = {
      ...durableProviderCandidate(input, providerEntryId('shared-b')),
      callDefaults: { dropThinkingBlocks: false }, displayName: 'second',
    };
    const viewConfig = {
      ...config(first, providerFactory, eventSink.sink, [second]),
      lifecycle: { mode: 'durable' as const, fs: {} as never },
    };
    const runtime = new LLMProviderRuntime(viewConfig);
    const initial = runtime.currentView();

    expect(runtime.currentView()).toBe(initial);
    expect(initial.candidates.map(candidate => candidate.adapter)).toEqual([shared, shared]);
    expect(initial.candidates.map(candidate => candidate.providerId)).toEqual([
      `entry:${providerEntryId('shared-a')}`, `entry:${providerEntryId('shared-b')}`,
    ]);
    expect(initial.candidates[0]!.operationalIdentity).not.toBe(initial.candidates[1]!.operationalIdentity);
    expect(initial.candidates.map(candidate => candidate.name)).toEqual(['first', 'second']);
    expect(initial.candidates.map(candidate => candidate.role)).toEqual(['primary', 'fallback']);
    expect(initial.candidates.map(candidate => candidate.ordinal)).toEqual([0, 1]);
    expect(initial.candidates.map(candidate => candidate.baseTimeoutMs)).toEqual([0, SHARED_PROVIDER_TIMEOUT_MS]);
    expect(initial.candidates.map(candidate => candidate.probeLimits)).toEqual([
      { timeoutMs: 0, maxTokens: 32 },
      { timeoutMs: SHARED_PROVIDER_TIMEOUT_MS, maxTokens: 64 },
    ]);
    expect(initial.candidates.every(candidate => Object.isFrozen(candidate.probeLimits))).toBe(true);
    expect(initial.candidates[1]!.callDefaults).toEqual({ dropThinkingBlocks: false });

    const prepared = runtime.prepareReload(viewConfig);
    runtime.commitReload(prepared);
    expect(runtime.currentView()).not.toBe(initial);
    expect(runtime.currentView().viewId).not.toBe(initial.viewId);
    expect(runtime.currentView().generation).toBe(initial.generation + 1);
    expect(initial.candidates[0]!.name).toBe('first');
  });

  it('projects only non-sensitive persisted fields with whitelisted defaults', () => {
    const eventSink = sink();
    const input = connection('projection', {
      authentication: { kind: 'api_key', value: 'raw-secret', identity: 'safe-identity' },
      defaults: { timeoutMs: PROJECTION_PROVIDER_TIMEOUT_MS, extraHeaders: { Authorization: 'header-secret' } },
    });
    const candidate = {
      ...durableProviderCandidate(input, providerEntryId('projection')),
      callDefaults: { temperature: 0, timeoutMs: 0, dropThinkingBlocks: false },
      displayName: 'Projected',
    };
    const runtime = new LLMProviderRuntime(config(
      candidate,
      factory(received => adapter(received)),
      eventSink.sink,
    ));
    const recorded = projectConfigurationView(runtime.currentView(), 123);
    const serialized = JSON.stringify(recorded);

    expect(recorded).toEqual({
      viewId: runtime.currentView().viewId,
      generation: 0,
      createdAtMs: 123,
      candidates: [{
        providerId: `entry:${providerEntryId('projection')}`,
        operationalIdentity: runtime.currentView().candidates[0]!.operationalIdentity,
        ordinal: 0,
        role: 'primary',
        name: 'Projected',
        model: input.model,
        callDefaults: { temperature: 0, timeoutMs: 0, dropThinkingBlocks: false },
        baseTimeoutMs: 0,
      }],
      maxAttempts: 2,
      retryDelayMs: CONFIG_RETRY_DELAY_MS,
    });
    expect(serialized).not.toContain('raw-secret');
    expect(serialized).not.toContain('header-secret');
    expect(serialized).not.toContain('authentication');
    expect(serialized).not.toContain('extraHeaders');
    expect(serialized).not.toContain('adapter');
    expect(Object.keys(recorded.candidates[0]!)).not.toContain('input');
    expect(Object.isFrozen(recorded.candidates[0]!.callDefaults)).toBe(true);
  });

  it('cleans only newly created handles after prepare failure and preserves the original error', async () => {
    const eventSink = sink();
    const oldClose = vi.fn();
    const newClose = vi.fn(() => { throw new Error('cleanup failed'); });
    const providerFactory = factory(input => {
      if (input.model === 'bad') throw new Error('factory failed');
      return adapter(input, input.model === 'old' ? oldClose : newClose);
    });
    const oldInput = connection('old', { model: 'old' });
    const newInput = connection('new', { model: 'new' });
    const badInput = connection('bad', { model: 'bad' });
    const runtime = new LLMProviderRuntime(config(oldInput, providerFactory, eventSink.sink));
    const active = runtime.currentView();

    expect(() => runtime.prepareReload(config(
      newInput,
      providerFactory,
      eventSink.sink,
      [badInput],
    ))).toThrow('factory failed');

    expect(runtime.currentView()).toBe(active);
    expect(runtime.primary().model).toBe('old');
    expect(oldClose).not.toHaveBeenCalled();
    expect(newClose).toHaveBeenCalledTimes(1);
    expect(runtime.clientCache.size).toBe(1);
    expect(eventSink.events).toContainEqual({
      type: 'provider_close_failed', error: 'Error: cleanup failed',
    });
    await runtime.close();
    expect(oldClose).toHaveBeenCalledTimes(1);
  });

  it('rejects a stale prepared view after reentrant activation without replacing the inner view', () => {
    const eventSink = sink();
    let runtime!: LLMProviderRuntime;
    let entered = false;
    const providerFactory = factory(input => {
      if (input.model === 'outer' && !entered) {
        entered = true;
        const inner = runtime.prepareReload(config(
          connection('inner', { model: 'inner' }),
          providerFactory,
          eventSink.sink,
        ));
        runtime.commitReload(inner);
      }
      return adapter(input);
    });
    runtime = new LLMProviderRuntime(config(connection('initial'), providerFactory, eventSink.sink));
    const outer = runtime.prepareReload(config(
      connection('outer', { model: 'outer' }),
      providerFactory,
      eventSink.sink,
    ));
    const innerView = runtime.currentView();

    expect(outer.baseViewId).not.toBe(innerView.viewId);
    expect(innerView.candidates[0]!.model).toBe('inner');
    expect(() => runtime.commitReload(outer)).toThrow('configuration changed during reload preparation');
    expect(runtime.currentView()).toBe(innerView);
    expect(runtime.currentView().candidates[0]!.model).toBe('inner');
  });

  it('tracks asynchronous discard cleanup without closing it again at owner close', async () => {
    const eventSink = sink();
    let releaseClose!: () => void;
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
    const discardedClose = vi.fn(() => closeGate);
    const providerFactory = factory(input => adapter(
      input,
      input.model === 'next' ? discardedClose : undefined,
    ));
    const runtime = new LLMProviderRuntime(config(connection('initial'), providerFactory, eventSink.sink));
    const prepared = runtime.prepareReload(config(
      connection('next', { model: 'next' }),
      providerFactory,
      eventSink.sink,
    ));

    runtime.discardPrepared(prepared);
    runtime.discardPrepared(prepared);
    expect(discardedClose).toHaveBeenCalledTimes(1);
    expect(runtime.clientCache.size).toBe(1);

    let closed = false;
    const closing = runtime.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    releaseClose();
    await closing;
    expect(discardedClose).toHaveBeenCalledTimes(1);
  });
});
