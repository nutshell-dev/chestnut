import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import { resolveLLMConfig } from '../../../src/core/llm-configuration/index.js';
import { createGlobalConfigSchema } from '../../../src/assembly/config/compose-config.js';
import { toOrchestratorConfig } from '../../../src/assembly/llm-orchestrator-config.js';
import type {
  LLMEventSink,
  LLMEvent,
  LLMOrchestratorConfig,
  LLMStreamChunk,
  ConfiguredProviderCandidate,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { internalsOf, providerStatesOf, lastSuccessProviderOf } from './test-internals.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { providerEntryId } from './provider-test-fixtures.js';

const RELOAD_RESET_TIMEOUT_MS = 1_000;
const CHANGED_RESET_TIMEOUT_MS = 2_000;
const RELOAD_PROVIDER_TIMEOUT_MS = 1_000;
const RELOAD_RETRY_DELAY_MS = 20;
const RELOAD_OLD_CALL_TIMEOUT_MS = 1_234;
const RELOAD_NEW_CALL_TIMEOUT_MS = 9_876;
const OLD_REENTRY_PROBE_TIMEOUT_MS = 1_111;
const NEW_REENTRY_PROBE_TIMEOUT_MS = 2_222;
const SHARED_ENTRY_A_PROBE_TIMEOUT_MS = 1_100;
const SHARED_ENTRY_B_PROBE_TIMEOUT_MS = 2_200;
const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorImpl[] = [];
const dirs: string[] = [];

interface CandidatePatch {
  model?: string;
  entryId?: string;
  displayName?: string;
  authentication?: ProviderInput['authentication'];
  callDefaults?: ConfiguredProviderCandidate['callDefaults'];
}

function candidate(name: string, patch: CandidatePatch = {}): ConfiguredProviderCandidate {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: patch.model ?? 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: patch.authentication ?? { kind: 'api_key', value: `key-${name}` },
  };
  return {
    entryId: patch.entryId ?? providerEntryId(name),
    input,
    callDefaults: patch.callDefaults ?? {},
    displayName: patch.displayName ?? name,
  };
}

function configFor(
  primary: ConfiguredProviderCandidate,
  fallbacks: ConfiguredProviderCandidate[] = [],
  events: LLMEvent[] = [],
  patch: Partial<LLMOrchestratorConfig> = {},
): LLMOrchestratorConfig {
  return {
    lifecycle: { mode: 'ephemeral' },
    primary,
    fallbacks,
    maxAttempts: 1,
    retryDelayMs: 0,
    events: { emit: event => { events.push(event); } },
    providerFactory,
    ...patch,
  };
}

function success(text = 'ok'): Response {
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const frames = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const wire = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function httpError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function requestName(input: string | URL | Request): string {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  return new URL(url).hostname.split('.')[0]!;
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function controlledSuccess(text: string, release: Promise<void>): Response {
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const initial = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
  ];
  const final = [
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const encode = (frame: unknown) => new TextEncoder().encode(
    `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`,
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of initial) controller.enqueue(encode(frame));
      void release.then(() => {
        for (const frame of final) controller.enqueue(encode(frame));
        controller.close();
      });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function track(config: LLMOrchestratorConfig): LLMOrchestratorImpl {
  const owner = new LLMOrchestratorImpl(config);
  owners.push(owner);
  return owner;
}

async function drain(stream: AsyncIterableIterator<LLMStreamChunk>): Promise<LLMStreamChunk[]> {
  const chunks: LLMStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

describe('reloadConfig runtime replacement', () => {
  // @verifies LLMOrchestrator-RELOAD
  it('replaces primary and fallback views without replacing the orchestrator or events sink', () => {
    vi.stubGlobal('fetch', vi.fn());
    const events: LLMEvent[] = [];
    const owner = track(configFor(candidate('p1'), [candidate('fb1')], events));
    const reference = { llm: owner };
    const beforePrimary = internalsOf(owner).providerRuntime.primary();
    const eventsBefore = (owner as unknown as { events: unknown }).events;

    reference.llm.reloadConfig(configFor(candidate('p2'), [], events));

    expect(reference.llm).toBe(owner);
    expect(internalsOf(owner).providerRuntime.primary()).not.toBe(beforePrimary);
    expect(internalsOf(owner).providerRuntime.primary().name).toBe('p2.test');
    expect(internalsOf(owner).providerRuntime.fallbacks()).toHaveLength(0);
    expect(internalsOf(owner).providerRuntime.providerIds()).toHaveLength(1);
    expect((owner as unknown as { events: unknown }).events).toBe(eventsBefore);

    owner.reloadConfig(configFor(candidate('p2'), [candidate('fb1'), candidate('fb2')], events));
    expect(internalsOf(owner).providerRuntime.providerIds()).toHaveLength(3);
    expect((owner as unknown as { breakers?: unknown }).breakers).toBeUndefined();
  });

  it('does not materialize legacy circuit breaker state for compatible assembly input', () => {
    vi.stubGlobal('fetch', vi.fn());
    const events: LLMEvent[] = [];
    const cfgA = createGlobalConfigSchema().parse({
      llm: {
        primary: {
          provider_id: 'custom:anthropic', api_format: 'anthropic', auth_profile: 'api_key',
          api_key: 'kA', model: 'mA', base_url: 'https://api.anthropic.com',
        },
      },
    });
    const owner = track(toOrchestratorConfig(resolveLLMConfig(cfgA), {
      lifecycle: { mode: 'ephemeral' },
      events: { emit: event => { events.push(event); } },
      providerFactory,
    }));
    expect(internalsOf(owner).providerRuntime.providerIds()).toHaveLength(1);
    expect(internalsOf(owner).providerRuntime.config().circuitBreaker).toBeUndefined();

    const cfgB = createGlobalConfigSchema().parse({
      llm: {
        primary: {
          provider_id: 'custom:openai', api_format: 'openai', auth_profile: 'api_key',
          api_key: 'kB', model: 'mB', base_url: 'https://api.openai.com/v1',
        },
        fallbacks: [{
          provider_id: 'custom:anthropic', api_format: 'anthropic', auth_profile: 'api_key',
          api_key: 'kA', model: 'mA', base_url: 'https://api.anthropic.com',
        }],
      },
    });
    owner.reloadConfig(toOrchestratorConfig(resolveLLMConfig(cfgB), {
      lifecycle: { mode: 'ephemeral' },
      events: { emit: event => { events.push(event); } },
      providerFactory,
    }));
    expect(internalsOf(owner).providerRuntime.providerIds()).toHaveLength(2);
    expect((owner as unknown as { breakers?: unknown }).breakers).toBeUndefined();
  });

  it('evicts old providers from the runtime cache on reload', () => {
    vi.stubGlobal('fetch', vi.fn());
    const events: LLMEvent[] = [];
    const owner = track(configFor(candidate('pA'), [], events));
    const pA = internalsOf(owner).providerRuntime.primary();
    const cache: Map<string, unknown> = internalsOf(owner).providerRuntime.clientCache;

    owner.reloadConfig(configFor(candidate('pB'), [], events));
    expect(Array.from(cache.values()).includes(pA)).toBe(false);
    owner.reloadConfig(configFor(candidate('pA'), [], events));
    expect(internalsOf(owner).providerRuntime.primary()).not.toBe(pA);
    expect(events.filter(event => event.type === 'sdk_client_cache_miss').length).toBeGreaterThanOrEqual(2);
  });

  // @verifies LLMOrchestrator-RELOAD
  it.each(['invalid-entry', 'empty-key'] as const)('keeps the committed view after %s prepare failure', failure => {
    vi.stubGlobal('fetch', vi.fn());
    const owner = track(configFor(candidate('p1')));
    const active = internalsOf(owner).providerRuntime.currentView();
    const primary = internalsOf(owner).providerRuntime.primary();
    const bad = candidate('p2', failure === 'invalid-entry'
      ? { entryId: 'invalid-entry-id' }
      : { authentication: { kind: 'api_key', value: '' } });

    expect(() => owner.reloadConfig(configFor(bad, [], [], {
      maxAttempts: 3,
      retryDelayMs: RELOAD_RETRY_DELAY_MS,
    }))).toThrow();
    expect(internalsOf(owner).providerRuntime.currentView()).toBe(active);
    expect(internalsOf(owner).providerRuntime.primary()).toBe(primary);
    expect(internalsOf(owner).providerRuntime.configGeneration()).toBe(active.generation);
  });
});

describe('selective runtime reload', () => {
  // @verifies LLMOrchestrator-RELOAD
  // @verifies LLMOrchestrator-BREAKER
  it('inherits real waiting health for unchanged primary/A and resets only fallback B model', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, 'offline')));
    const primary = candidate('primary', { callDefaults: { temperature: 0, timeoutMs: RELOAD_PROVIDER_TIMEOUT_MS } });
    const fallbackA = candidate('fallback-a', { callDefaults: { temperature: 0, timeoutMs: RELOAD_PROVIDER_TIMEOUT_MS } });
    const fallbackB = candidate('fallback-b', { callDefaults: { temperature: 0, timeoutMs: RELOAD_PROVIDER_TIMEOUT_MS } });
    const events: LLMEvent[] = [];
    const base = configFor(primary, [fallbackA, fallbackB], events, {
      circuitBreaker: { failureThreshold: 3, resetTimeoutMs: RELOAD_RESET_TIMEOUT_MS },
    });
    const owner = track(base);
    await expect(owner.call({ messages: [] })).rejects.toThrow();
    const before = structuredClone(providerStatesOf(owner));
    expect(before.every(provider => provider.status === 'waiting')).toBe(true);

    owner.reloadConfig({
      ...base,
      fallbacks: [fallbackA, candidate('fallback-b', {
        model: 'model-b-new', callDefaults: fallbackB.callDefaults,
      })],
    });

    const after = providerStatesOf(owner);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toMatchObject({
      providerId: before[2]!.providerId,
      status: 'available',
      previousOperationalIdentity: before[2]!.operationalIdentity,
      operationalChangeReason: 'operational_identity_changed',
    });
    expect(after[2]).not.toHaveProperty('lastError');
  });

  // @verifies LLMOrchestrator-RELOAD
  it('resets only the entry whose callDefaults temperature changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, 'offline')));
    const primary = candidate('primary', { callDefaults: { temperature: 0 } });
    const fallback = candidate('fallback', { callDefaults: { temperature: 0 } });
    const owner = track(configFor(primary, [fallback]));
    await expect(owner.call({ messages: [] })).rejects.toThrow();
    const before = structuredClone(providerStatesOf(owner));

    owner.reloadConfig(configFor(candidate('primary', { callDefaults: { temperature: 1 } }), [fallback]));
    expect(providerStatesOf(owner)[0]).toMatchObject({
      providerId: before[0]!.providerId,
      status: 'available',
      previousOperationalIdentity: before[0]!.operationalIdentity,
      operationalChangeReason: 'operational_identity_changed',
    });
    expect(providerStatesOf(owner)[1]).toEqual(before[1]);
    expect(lastSuccessProviderOf(owner)).toBeNull();
  });

  // @verifies LLMOrchestrator-BREAKER
  it('changes breaker policy without resetting identical provider health', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, 'offline')));
    const primary = candidate('primary');
    const owner = track(configFor(primary, [], [], {
      circuitBreaker: { failureThreshold: 3, resetTimeoutMs: RELOAD_RESET_TIMEOUT_MS },
    }));
    await expect(owner.call({ messages: [] })).rejects.toThrow();
    const before = structuredClone(providerStatesOf(owner));

    owner.reloadConfig(configFor(primary, [], [], {
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: CHANGED_RESET_TIMEOUT_MS },
    }));
    expect(internalsOf(owner).providerRuntime.config().circuitBreaker).toEqual({
      failureThreshold: 5, resetTimeoutMs: CHANGED_RESET_TIMEOUT_MS,
    });
    expect(providerStatesOf(owner)).toEqual(before);
  });

  // @verifies LLMOrchestrator-RELOAD
  it('inherits health by entryId across reorder and displayName changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => httpError(503, 'offline')));
    const a = candidate('a');
    const b = candidate('b');
    const c = candidate('c');
    const owner = track(configFor(a, [b, c]));
    await expect(owner.call({ messages: [] })).rejects.toThrow();
    const before = structuredClone(providerStatesOf(owner));

    owner.reloadConfig(configFor(
      candidate('b', { displayName: 'renamed-b' }),
      [candidate('c', { displayName: 'renamed-c' }), candidate('a', { displayName: 'renamed-a' })],
    ));
    expect(providerStatesOf(owner).map(provider => provider.providerId)).toEqual([
      before[1]!.providerId, before[2]!.providerId, before[0]!.providerId,
    ]);
    expect(providerStatesOf(owner)).toEqual([before[1], before[2], before[0]]);
    expect(owner.snapshot().providers.map(provider => provider.provider)).toEqual([
      'renamed-b', 'renamed-c', 'renamed-a',
    ]);
  });

  // @verifies LLMOrchestrator-VIEW
  it('lets an old stream finish without writing last-success into the reloaded view', async () => {
    const release = deferred();
    vi.stubGlobal('fetch', vi.fn(async () => controlledSuccess('old-stream', release.promise)));
    const owner = track(configFor(candidate('primary')));
    const stream = owner.stream({ messages: [] });
    expect((await stream.next()).value).toMatchObject({ type: 'text_delta' });
    const pending = drain(stream);
    const generation = internalsOf(owner).providerRuntime.configGeneration();

    owner.reloadConfig(configFor(candidate('primary')));
    expect(internalsOf(owner).providerRuntime.configGeneration()).toBe(generation + 1);
    release.resolve();
    const chunks = await pending;
    expect(chunks.at(-1)).toMatchObject({ type: 'done' });
    expect(lastSuccessProviderOf(owner)).toBeNull();
  });

  // @verifies LLMOrchestrator-VIEW
  // @verifies LLMOrchestrator-BREAKER
  it('settles an old invocation failure into retiredHealth without touching new health', async () => {
    const started = deferred();
    const release = deferred();
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const name = requestName(input);
      requests.push(name);
      if (name === 'old-primary') {
        started.resolve();
        await release.promise;
        return httpError(503, 'old primary offline');
      }
      return success();
    }));
    const oldCandidate = candidate('old-primary', {
      callDefaults: { timeoutMs: RELOAD_OLD_CALL_TIMEOUT_MS, temperature: 0.25 },
    });
    const newCandidate = candidate('new-primary', {
      callDefaults: { timeoutMs: RELOAD_NEW_CALL_TIMEOUT_MS, temperature: 0.75 },
    });
    const owner = track(configFor(oldCandidate));
    const oldProviderId = internalsOf(owner).providerRuntime.providerIds()[0]!;
    const oldViewId = internalsOf(owner).providerRuntime.currentView().viewId;
    const pending = owner.call({ messages: [], temperature: 0, maxTokens: 77, model: 'bound-request-model' });
    await started.promise;

    owner.reloadConfig(configFor(newCandidate));
    const newProviderId = internalsOf(owner).providerRuntime.providerIds()[0]!;
    release.resolve();
    await expect(pending).rejects.toThrow();

    expect(requests).toEqual(['old-primary']);
    expect(providerStatesOf(owner)).toEqual([
      expect.objectContaining({ providerId: newProviderId, status: 'available' }),
    ]);
    const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
    expect(evidence.retiredHealth.find(entry => entry.viewId === oldViewId)?.providers)
      .toEqual([expect.objectContaining({ providerId: oldProviderId, status: 'waiting' })]);
  });
});

describe('management probes across reload', () => {
  it('uses the old complete candidate through probe reload reentry', async () => {
    const started = deferred();
    const release = deferred();
    const requests: Array<{ name: string; body: Record<string, unknown> }> = [];
    let owner!: LLMOrchestratorImpl;
    const events: LLMEvent[] = [];
    let reloaded = false;
    const sink: LLMEventSink = {
      emit(event) {
        events.push(event);
        if (event.type === 'probe_target_selected' && !reloaded) {
          reloaded = true;
          owner.reloadConfig(configFor(candidate('new-reentry', {
            callDefaults: { timeoutMs: NEW_REENTRY_PROBE_TIMEOUT_MS, maxTokens: 64, temperature: 0.2 },
            displayName: 'New configured',
          }), [], events));
        }
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const name = requestName(input);
      requests.push({ name, body: requestBody(init) });
      if (name === 'old-reentry') {
        started.resolve();
        await release.promise;
      }
      return success();
    }));
    const oldConfig = configFor(candidate('old-reentry', {
      callDefaults: { timeoutMs: OLD_REENTRY_PROBE_TIMEOUT_MS, maxTokens: 32, temperature: 0.1 },
      displayName: 'Old configured',
    }), [], events);
    oldConfig.events = sink;
    owner = track(oldConfig);
    const oldViewId = internalsOf(owner).providerRuntime.currentView().viewId;

    const pending = owner.probe();
    await started.promise;
    expect(reloaded).toBe(true);
    release.resolve();
    await expect(pending).resolves.toMatchObject({ ok: true, provider: 'Old configured' });
    await expect(owner.probe()).resolves.toMatchObject({ ok: true, provider: 'New configured' });

    expect(requests.map(request => request.name)).toEqual(['old-reentry', 'new-reentry']);
    expect(requests.map(request => request.body)).toEqual([
      expect.objectContaining({ temperature: 0.1, max_output_tokens: 32 }),
      expect.objectContaining({ temperature: 0.2, max_output_tokens: 64 }),
    ]);
    expect(internalsOf(owner).providerRuntime.currentView().viewId).not.toBe(oldViewId);
  });

  it('keeps labels, limits and defaults independent for reordered candidates sharing one adapter', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(requestBody(init));
      return success();
    }));
    const sharedInput = candidate('shared').input;
    const entryA = {
      ...candidate('entry-a', {
        callDefaults: { timeoutMs: SHARED_ENTRY_A_PROBE_TIMEOUT_MS, maxTokens: 32, temperature: 0.1 },
        displayName: 'Entry A',
      }),
      input: sharedInput,
    };
    const entryB = {
      ...candidate('entry-b', {
        callDefaults: { timeoutMs: SHARED_ENTRY_B_PROBE_TIMEOUT_MS, maxTokens: 64, temperature: 0.2 },
        displayName: 'Entry B',
      }),
      input: sharedInput,
    };
    const owner = track(configFor(entryA, [entryB]));
    const initialView = internalsOf(owner).providerRuntime.currentView();
    expect(initialView.candidates[0]!.adapter).toBe(initialView.candidates[1]!.adapter);
    expect(initialView.candidates.map(item => item.probeLimits)).toEqual([
      { timeoutMs: SHARED_ENTRY_A_PROBE_TIMEOUT_MS, maxTokens: 32 },
      { timeoutMs: SHARED_ENTRY_B_PROBE_TIMEOUT_MS, maxTokens: 64 },
    ]);

    await expect(owner.probe()).resolves.toMatchObject({ ok: true, provider: 'Entry A' });
    owner.reloadConfig(configFor(entryB, [entryA]));
    await expect(owner.probe()).resolves.toMatchObject({ ok: true, provider: 'Entry B' });

    expect(bodies).toEqual([
      expect.objectContaining({ temperature: 0.1, max_output_tokens: 32 }),
      expect.objectContaining({ temperature: 0.2, max_output_tokens: 64 }),
    ]);
    expect(owner.getProviderInfo()).toEqual({ name: 'Entry B', model: 'gpt-4o-mini', isFallback: false });
    expect(owner.snapshot().providers.map(provider => provider.provider)).toEqual(['Entry B', 'Entry A']);
  });
});

describe('durable credential rotation', () => {
  // @verifies LLMOrchestrator-RELOAD
  it('changes Authorization and does not inherit old credential health', async () => {
    const dir = await createTrackedTempDir('reload-durable-');
    dirs.push(dir);
    const fs = new NodeFileSystem({ baseDir: dir });
    const authorizations: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get('authorization'));
      return success();
    }));
    const entryId = providerEntryId('durable-default-identity');
    const configWithKey = (value: string): LLMOrchestratorConfig => configFor(
      candidate('same-endpoint', { entryId, authentication: { kind: 'api_key', value } }),
      [], [], { lifecycle: { mode: 'durable', fs } },
    );
    const owner = track(configWithKey('durable-key-a'));
    const providerId = owner.getProviderIdentities()[0]!;
    const oldIdentity = internalsOf(owner).providerRuntime.operationalIdentities()[0]!;
    await owner.call({ messages: [] });
    const ledger = internalsOf(owner).recoveryController;
    ledger.noteFailure({ kind: 'management', view: ledger.currentView() }, [{
      providerId, providerLabel: 'primary', errorClass: 'transient',
      message: 'old credential health', occurredAtMs: Date.now(),
    }]);
    const oldState = structuredClone(providerStatesOf(owner)[0]!);
    const oldViewId = internalsOf(owner).providerRuntime.currentView().viewId;

    owner.reloadConfig(configWithKey('durable-key-b'));

    const newIdentity = internalsOf(owner).providerRuntime.operationalIdentities()[0]!;
    expect(newIdentity).not.toBe(oldIdentity);
    expect(providerStatesOf(owner)[0]).toEqual({
      providerId,
      operationalIdentity: newIdentity,
      status: 'available',
      previousOperationalIdentity: oldIdentity,
      operationalChangeReason: 'operational_identity_changed',
    });
    expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.retiredHealth
      .find(entry => entry.viewId === oldViewId)?.providers).toEqual([oldState]);

    await owner.call({ messages: [] });
    expect(authorizations).toEqual(['Bearer durable-key-a', 'Bearer durable-key-b']);
    const persisted = JSON.parse(fsNative.readFileSync(path.join(dir, 'status', 'llm-instance-state.json'), 'utf8'));
    expect(persisted.configurationEvidence.activeViewId).toBe(internalsOf(owner).providerRuntime.currentView().viewId);
  });
});
