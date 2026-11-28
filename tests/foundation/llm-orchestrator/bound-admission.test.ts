import { describe, expect, it, vi } from 'vitest';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type { BoundInvocation } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import type { LLMEvent, LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import {
  connection,
  durableProviderCandidate,
  legacyProviderFactory,
} from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';

type LLMProvider = llmProviderCall.LLMProvider;
type LLMResponse = llmProviderCall.LLMResponse;

const OK: LLMResponse = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
const CALL = { messages: [{ role: 'user' as const, content: 'bound' }], hardTimeoutMs: 9_000 };

function adapter(name: string): LLMProvider {
  return { name, model: `model-${name}`, call: async () => OK };
}

function config(
  name: string,
  events: LLMEvent[] = [],
  providerFactory = legacyProviderFactory(() => adapter(name)),
): LLMOrchestratorConfig {
  return {
    primary: durableProviderCandidate(connection(name, { model: `model-${name}`, baseUrl: `https://${name}.test` })),
    maxAttempts: 3,
    retryDelayMs: 17,
    events: { emit: event => { events.push(event); } },
    providerFactory,
    lifecycle: { mode: 'ephemeral' },
  };
}

function ownerFor(config: LLMOrchestratorConfig): LLMOrchestratorImpl {
  return new LLMOrchestratorImpl({ ...config, lifecycle: { mode: 'ephemeral' } });
}

describe('Step D atomic bound admission', () => {
  it('publishes admission only after the complete bound commit and consumes only that bound after await', async () => {
    const events: LLMEvent[] = [];
    let owner!: LLMOrchestratorImpl;
    const initial = config('alpha', events);
    initial.events = {
      emit: event => {
        events.push(event);
        if (event.type === 'recovery_attempt_admitted') owner.reloadConfig(config('beta'));
      },
    };
    owner = ownerFor(initial);
    const oldViewId = internalsOf(owner).providerRuntime.currentView().viewId;
    let consumed: BoundInvocation | undefined;
    internalsOf(owner).invocationExecutor.call = vi.fn(async input => {
      consumed = input.bound;
      return OK;
    });

    await expect(owner.call(CALL)).resolves.toBe(OK);

    expect(consumed).toBeDefined();
    expect(consumed!.view.viewId).toBe(oldViewId);
    expect(consumed!.view.candidates[0]).toMatchObject({ name: 'alpha', model: 'model-alpha' });
    expect(consumed!.effective).toMatchObject({ maxAttempts: 3, retryDelayMs: 17, hardTimeoutMs: 9_000 });
    expect(internalsOf(owner).providerRuntime.currentView().viewId).not.toBe(oldViewId);
    const binding = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations[0]!;
    expect(binding.binding).toMatchObject({ kind: 'bound', viewId: oldViewId });
    expect(binding.terminal).toMatchObject({ outcome: 'completed' });
    await owner.close();
  });

  it('rejects an outer prepared reload after a factory re-entry commits another view', async () => {
    let owner!: LLMOrchestratorImpl;
    let nested = false;
    const outerFactory = legacyProviderFactory(input => {
      if (input.providerId === 'gamma' && !nested) {
        nested = true;
        owner.reloadConfig(config('beta'));
      }
      return adapter(input.providerId);
    });
    owner = ownerFor(config('alpha', [], outerFactory));
    const baseViewId = internalsOf(owner).providerRuntime.currentView().viewId;

    let outerError: unknown;
    try { owner.reloadConfig(config('gamma')); } catch (error) { outerError = error; }
    expect(nested).toBe(true);
    expect(outerError).toMatchObject({ message: expect.stringMatching(/configuration changed during reload preparation/) });

    const active = internalsOf(owner).providerRuntime.currentView();
    expect(active.viewId).not.toBe(baseViewId);
    expect(active.candidates[0]).toMatchObject({ name: 'beta' });
    expect(internalsOf(owner).recoveryController.currentView()).toBe(active);
    await owner.close();
  });

  it('defers defensive admission past the commit guard and rejects synchronous reload re-entry', async () => {
    const owner = ownerFor(config('alpha'));
    const guarded = owner as unknown as { reloadCommitInProgress: boolean };
    guarded.reloadCommitInProgress = true;
    const pending = owner.call(CALL);
    expect(() => owner.reloadConfig(config('beta'))).toThrow(/re-entered.*not executed/);
    guarded.reloadCommitInProgress = false;

    await expect(pending).resolves.toBe(OK);
    expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations).toHaveLength(1);
    await owner.close();
  });
});
