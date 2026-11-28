import { describe, expect, it } from 'vitest';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type { LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import type { BoundInvocation } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import {
  connection,
  durableProviderCandidate,
  legacyProviderFactory,
} from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';

type LLMProvider = llmProviderCall.LLMProvider;
type LLMResponse = llmProviderCall.LLMResponse;
const OK: LLMResponse = { content: [], stop_reason: 'end_turn' };

function config(name: string): LLMOrchestratorConfig {
  const adapter: LLMProvider = { name, model: `model-${name}`, call: async () => OK };
  return {
    primary: durableProviderCandidate(connection(name, { model: `model-${name}`, baseUrl: `https://${name}.test` })),
    maxAttempts: 1,
    retryDelayMs: 0,
    events: { emit: () => {} },
    providerFactory: legacyProviderFactory(() => adapter),
    lifecycle: { mode: 'ephemeral' },
  };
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

describe('Step D per-view health and facts', () => {
  it('settles late failure and success into retired health without generation dropping or A-B-A aliasing', async () => {
    const owner = new LLMOrchestratorImpl({ ...config('alpha'), lifecycle: { mode: 'ephemeral' } });
    const ledger = internalsOf(owner).recoveryController;
    const bound = await admitted(owner, 'old-view');
    const oldViewId = bound.view.viewId;
    const providerId = bound.view.candidates[0]!.providerId;

    owner.reloadConfig(config('beta'));
    const betaViewId = ledger.currentView().viewId;
    owner.reloadConfig(config('alpha'));
    const currentViewId = ledger.currentView().viewId;
    expect(new Set([oldViewId, betaViewId, currentViewId]).size).toBe(3);

    ledger.noteFailure({ kind: 'invocation', bound }, [{
      providerId,
      errorClass: 'transient',
      message: 'late old failure',
      invocationId: bound.invocationId,
      attemptId: bound.attemptId,
      attemptIndex: 0,
      occurredAtMs: 10_000,
    }]);

    let snapshot = ledger.snapshot();
    expect(snapshot.providers[0]).toMatchObject({ providerId, status: 'available' });
    expect(snapshot.providers[0]?.retryAt).toBeUndefined();
    const retired = snapshot.configurationEvidence.retiredHealth.find(entry => entry.viewId === oldViewId)!;
    expect(retired.providers[0]).toMatchObject({ providerId, status: 'waiting', retryAt: expect.any(Number) });
    expect(snapshot.configurationEvidence.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        invocationId: bound.invocationId,
        viewId: oldViewId,
        kind: 'failure',
        healthTarget: { kind: 'retired' },
      }),
    ]));

    ledger.noteProviderSuccess({ kind: 'invocation', bound }, providerId, 20_000, true);
    snapshot = ledger.snapshot();
    expect(snapshot.providers[0]).toMatchObject({ status: 'available' });
    expect(snapshot.providers[0]?.lastSuccessAt).toBeUndefined();
    expect(snapshot.configurationEvidence.retiredHealth.find(entry => entry.viewId === oldViewId)?.providers[0])
      .toMatchObject({ status: 'available', lastSuccessAt: 20_000 });
    expect(snapshot.configurationEvidence.retiredHealth.find(entry => entry.viewId === oldViewId)?.providers[0]?.retryAt)
      .toBeUndefined();
    expect(snapshot.configurationEvidence.activeViewId).toBe(currentViewId);
    await owner.close();
  });

  it('persists cancelled/local-skip facts without ordinary backoff and rejects missing view evidence', async () => {
    const owner = new LLMOrchestratorImpl({ ...config('alpha'), lifecycle: { mode: 'ephemeral' } });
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
    await owner.close();
  });

  it('2265-J-4 healthFor snapshots complete unique active and retired candidate health', async () => {
    const owner = new LLMOrchestratorImpl(config('alpha'));
    const ledger = internalsOf(owner).recoveryController;
    try {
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
    } finally {
      await owner.close();
    }
  });
});
