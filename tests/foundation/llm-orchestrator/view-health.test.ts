import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type { LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import type { BoundInvocation } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';

const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorImpl[] = [];

function config(name: string): LLMOrchestratorConfig {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return {
    primary: { entryId: providerEntryId(name), input, callDefaults: {}, displayName: name },
    maxAttempts: 1,
    retryDelayMs: 0,
    events: { emit: () => {} },
    providerFactory,
    lifecycle: { mode: 'ephemeral' },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function unavailable(): Response {
  return new Response(JSON.stringify({ error: { message: 'late old failure' } }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
}

function track(configValue: LLMOrchestratorConfig): LLMOrchestratorImpl {
  const owner = new LLMOrchestratorImpl(configValue);
  owners.push(owner);
  return owner;
}

async function admitted(owner: LLMOrchestratorImpl, requestKey: string): Promise<BoundInvocation> {
  const result = await internalsOf(owner).recoveryController.beginBound({
    requestKey,
    facts: { interventionIds: [] },
    options: { messages: [{ role: 'user', content: requestKey }] },
  });
  if (result.kind !== 'admitted') throw new Error('expected admission');
  return result.bound;
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('per-view health and facts', () => {
  // @verifies LLMOrchestrator-VIEW
  // @verifies LLMOrchestrator-BREAKER
  it('settles a real late A-B-A failure into retired health without overwriting the latest A view', async () => {
    const started = deferred();
    const release = deferred();
    const fetchMock = vi.fn(async () => {
      started.resolve();
      await release.promise;
      return unavailable();
    });
    vi.stubGlobal('fetch', fetchMock);
    const owner = track(config('alpha'));
    const ledger = internalsOf(owner).recoveryController;
    const bound = await admitted(owner, 'old-view');
    const oldViewId = bound.view.viewId;
    const providerId = bound.view.candidates[0]!.providerId;
    const pending = owner.call({ messages: [{ role: 'user', content: 'old-view' }] });
    await started.promise;
    const record = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!;
    const invocationId = record.invocationId;
    const currentBound: BoundInvocation = { ...bound, invocationId, attemptId: record.attemptId };

    owner.reloadConfig(config('beta'));
    const betaViewId = ledger.currentView().viewId;
    owner.reloadConfig(config('alpha'));
    const currentViewId = ledger.currentView().viewId;
    expect(new Set([oldViewId, betaViewId, currentViewId]).size).toBe(3);

    release.resolve();
    await expect(pending).rejects.toThrow();
    let snapshot = ledger.snapshot();
    expect(snapshot.providers[0]).toMatchObject({ providerId, status: 'available' });
    expect(snapshot.providers[0]?.retryAt).toBeUndefined();
    expect(owner.getProviderInfo()).toMatchObject({ name: 'alpha', isFallback: false });
    const retired = snapshot.configurationEvidence.retiredHealth.find(entry => entry.viewId === oldViewId)!;
    expect(retired.providers[0]).toMatchObject({ providerId, status: 'waiting', retryAt: expect.any(Number) });
    expect(snapshot.configurationEvidence.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        invocationId,
        viewId: oldViewId,
        kind: 'failure',
        healthTarget: { kind: 'retired' },
      }),
    ]));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    ledger.noteProviderSuccess({ kind: 'invocation', bound: currentBound }, providerId, Date.now(), true);
    snapshot = ledger.snapshot();
    expect(snapshot.providers[0]).toMatchObject({ status: 'available' });
    expect(snapshot.configurationEvidence.retiredHealth.find(entry => entry.viewId === oldViewId)?.providers[0])
      .toMatchObject({ status: 'available', lastSuccessAt: Date.now() });
    expect(snapshot.configurationEvidence.activeViewId).toBe(currentViewId);
  });

  // @verifies LLMOrchestrator-BREAKER
  it('persists cancelled/local-skip facts without ordinary backoff and rejects missing view evidence', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const owner = track(config('alpha'));
    const ledger = internalsOf(owner).recoveryController;
    const bound = await admitted(owner, 'non-health-facts');
    const providerId = bound.view.candidates[0]!.providerId;
    const before = ledger.snapshot().providers;

    ledger.noteFailure({ kind: 'invocation', bound }, [
      { providerId, errorClass: 'abort', message: 'cancelled', localSkip: false },
      { providerId, errorClass: 'context_exceeded', message: 'too large' },
      { providerId, errorClass: 'transient', message: 'local skip', localSkip: true },
    ]);

    const snapshot = ledger.snapshot();
    expect(snapshot.providers).toEqual(before);
    expect(snapshot.configurationEvidence.facts.filter(fact => fact.invocationId === bound.invocationId))
      .toHaveLength(3);
    expect(snapshot.configurationEvidence.facts.map(fact => fact.kind)).toEqual(['cancelled', 'failure', 'failure']);

    const missing = Object.freeze({ ...bound, view: Object.freeze({ ...bound.view, viewId: 'missing-view' }) });
    expect(() => ledger.healthFor(missing)).toThrow(/missing configuration view evidence/);
    expect(() => ledger.noteFailure({ kind: 'invocation', bound }, [{
      providerId: 'not-a-candidate', errorClass: 'transient', message: 'bad identity',
    }])).toThrow(/missing candidate/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // @verifies LLMOrchestrator-VIEW
  it('healthFor snapshots complete unique active and retired candidate health', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const owner = track(config('alpha'));
    const ledger = internalsOf(owner).recoveryController;
    const bound = await admitted(owner, 'j-health-contract');
    const providerId = bound.view.candidates[0]!.providerId;
    ledger.noteFailure({ kind: 'invocation', bound }, [{
      providerId, errorClass: 'transient', message: 'active waiting', occurredAtMs: 10_000,
    }]);
    expect(ledger.healthFor(bound)).toEqual([
      expect.objectContaining({ providerId, status: 'waiting' }),
    ]);
    ledger.noteProviderSuccess({ kind: 'invocation', bound }, providerId, 20_000, true);
    expect(ledger.healthFor(bound)).toEqual([
      expect.objectContaining({ providerId, status: 'available' }),
    ]);

    owner.reloadConfig(config('beta'));
    ledger.noteFailure({ kind: 'invocation', bound }, [{
      providerId, errorClass: 'transient', message: 'retired waiting', occurredAtMs: 30_000,
    }]);
    expect(ledger.healthFor(bound)).toEqual([
      expect.objectContaining({ providerId, status: 'waiting' }),
    ]);
    expect(ledger.snapshot().providers[0]).toMatchObject({ status: 'available' });

    const state = internalsOf(owner).instanceStateStore.state;
    const recorded = state.configurationEvidence.views.find(view => view.viewId === bound.view.viewId)!;
    const originalOperation = recorded.candidates[0]!.operationalIdentity;
    recorded.candidates[0]!.operationalIdentity = 'conflicting-operation';
    expect(() => ledger.healthFor(bound)).toThrow(/missing or inconsistent health evidence/);
    recorded.candidates[0]!.operationalIdentity = originalOperation;

    const retired = state.configurationEvidence.retiredHealth.find(view => view.viewId === bound.view.viewId)!;
    retired.providers.push({ ...retired.providers[0]! });
    expect(() => ledger.healthFor(bound)).toThrow(/missing or inconsistent health evidence/);
    retired.providers.pop();
    retired.providers.splice(0);
    expect(() => ledger.healthFor(bound)).toThrow(/missing or inconsistent health evidence/);

    const unknownCandidate = Object.freeze({
      ...bound,
      view: Object.freeze({
        ...bound.view,
        candidates: [{ ...bound.view.candidates[0]!, providerId: 'unknown-candidate' }],
      }),
    });
    expect(() => ledger.healthFor(unknownCandidate)).toThrow(/missing candidate unknown-candidate/);
    const missingView = Object.freeze({
      ...bound,
      view: Object.freeze({ ...bound.view, viewId: 'j-missing-view' }),
    });
    expect(() => ledger.healthFor(missingView)).toThrow(/missing configuration view evidence j-missing-view/);
  });
});
