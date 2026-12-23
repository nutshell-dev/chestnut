import { describe, expect, it } from 'vitest';
import { LLMRecoveryControllerImpl } from '../../../src/foundation/llm-orchestrator/recovery-ledger.js';
import { LLMProviderAdmission } from '../../../src/foundation/llm-orchestrator/provider-admission.js';
import {
  createEmptyLLMInstanceState,
  type LLMInstanceStateV5,
} from '../../../src/foundation/llm-orchestrator/instance-state.js';
import type { LLMEvent } from '../../../src/foundation/llm-orchestrator/types.js';
import type { InstanceStateStore } from '../../../src/foundation/llm-orchestrator/instance-state-store.js';

import { DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import {
  createConfigurationView,
  createEffectivePolicy,
  projectConfigurationView,
} from '../../../src/foundation/llm-orchestrator/configuration-view.js';

function fixture(
  initial: LLMInstanceStateV5 = createEmptyLLMInstanceState('instance-a'),
  providerIds: readonly string[] = ['current'],
  legacyProviderIds: readonly string[] = ['legacy'],
  completeBindings = false,
) {
  void legacyProviderIds;
  const initialView = createConfigurationView('view-current', 0, providerIds.map((providerId, ordinal) => ({
    providerId,
    operationalIdentity: `op-${providerId}`,
    ordinal,
    role: ordinal === 0 ? 'primary' as const : 'fallback' as const,
    name: providerId,
    model: `model-${providerId}`,
    adapter: { name: providerId, model: `model-${providerId}`, call: async () => { throw new Error('not used'); } },
    input: {} as never,
    callDefaults: {},
    probeLimits: {},
    baseTimeoutMs: 1_000,
  })), { maxAttempts: 1, retryDelayMs: 0 });
  let state = structuredClone(initial);
  if (state.configurationEvidence.activeViewId === null) {
    state.configurationEvidence.activeViewId = initialView.viewId;
    state.configurationEvidence.views.push(projectConfigurationView(initialView, 0));
    if (state.providers.length === 0) {
      state.providers = initialView.candidates.map(candidate => ({
        providerId: candidate.providerId,
        operationalIdentity: candidate.operationalIdentity,
        status: 'available',
      }));
    }
  }
  for (const invocation of state.recovery.invocations) {
    if (state.configurationEvidence.invocations.some(entry => entry.invocationId === invocation.invocationId)) continue;
    state.configurationEvidence.invocations.push({
      invocationId: invocation.invocationId,
      attemptId: invocation.attemptId,
      binding: completeBindings && !invocation.started
        ? { kind: 'bound', viewId: initialView.viewId, effective: createEffectivePolicy(initialView, { messages: [] }, false) }
        : { kind: 'legacy_unknown', reason: 'binding_not_recorded' },
      admission: {
        requestKey: invocation.requestKey,
        triggerKind: invocation.triggerKind,
        interventionIds: [],
        probeOnly: invocation.probeOnly ?? false,
        allowBreakerProbe: invocation.allowBreakerProbe ?? false,
        admittedAt: new Date(0).toISOString(),
        revision: state.revision,
      },
    });
  }
  const events: LLMEvent[] = [];
  const contexts: string[] = [];
  let failCommits = false;
  let committedDurability: 'committed_platform_limited' | 'committed_durability_unknown' | undefined;
  const store: InstanceStateStore = {
    load: () => state,
    snapshot: () => structuredClone({
      instanceId: state.instanceId,
      recovery: state.recovery,
      revision: state.revision,
      providers: state.providers,
      configurationEvidence: state.configurationEvidence,
    }),
    get revision() { return state.revision; },
    get state() { return state; },
    commit: (context, candidate) => {
      if (failCommits) {
        contexts.push(context);
        return {
          kind: 'failed',
          error: new Error('commit failed'),
          notifications: [{ type: 'instance_state_write_failed', context, reason: 'commit failed' }],
        };
      }
      const nextEvidence = candidate.configurationEvidence ?? state.configurationEvidence;
      if (JSON.stringify(candidate.providers) === JSON.stringify(state.providers)
        && JSON.stringify(candidate.recovery) === JSON.stringify(state.recovery)
        && JSON.stringify(nextEvidence) === JSON.stringify(state.configurationEvidence)) {
        return { kind: 'unchanged', revision: state.revision, notifications: [] };
      }
      contexts.push(context);
      state = {
        ...state,
        revision: state.revision + 1,
        recovery: candidate.recovery,
        providers: candidate.providers as LLMInstanceStateV5['providers'],
        configurationEvidence: nextEvidence,
      };
      if (committedDurability) {
        return {
          kind: committedDurability,
          revision: state.revision,
          error: new Error(`injected ${committedDurability}`),
          notifications: [{
            type: 'instance_state_write_degraded', context, durability: committedDurability,
            reason: `injected ${committedDurability}`,
          }],
        };
      }
      return { kind: 'ephemeral', revision: state.revision, notifications: [] };
    },
    publish: result => { events.push(...result.notifications); },
  };
  const controller = new LLMRecoveryControllerImpl({
    store,
    providerIds,
    operationalIdentities: providerIds.map(providerId => `op-${providerId}`),
    initialView,
    admission: new LLMProviderAdmission(),
    now: () => 10_000,
    emit: event => { events.push(event); },
  });
  return {
    controller, events, contexts, initialView,
    read: () => state,
    failCommits: (failing = true) => { failCommits = failing; },
    commitAs: (durability: 'committed_platform_limited' | 'committed_durability_unknown') => {
      committedDurability = durability;
    },
  };
}

describe('RecoveryLedger construction and admission', () => {
  it('keeps legacy recovery facts untouched while recovering V4 invocations', () => {
    const initial = createEmptyLLMInstanceState('instance-a');
    initial.providers = [{ providerId: 'current', operationalIdentity: 'op-current', status: 'waiting', retryAt: 40_000 }];
    initial.recovery.providers = [{
      providerId: 'legacy', errorClass: 'transient', at: '1970-01-01T00:00:01.000Z',
      consecutiveFailures: 1, detail: 'offline', blocking: true, retryAt: '1970-01-01T00:00:40.000Z',
    }];
    initial.recovery.invocations = [
      { invocationId: 'started', attemptId: 'attempt-started', started: true, requestKey: 'a', triggerKind: 'automatic' },
      { invocationId: 'pending', attemptId: 'attempt-pending', started: false, requestKey: 'b', triggerKind: 'automatic' },
    ];

    const f = fixture(initial);
    expect(f.contexts).toEqual(['constructor']);
    expect(f.read().providers).toEqual([{
      providerId: 'current', operationalIdentity: 'op-current', status: 'waiting', retryAt: 40_000,
    }]);
    expect(f.read().recovery.providers[0]).toMatchObject({ providerId: 'legacy' });
    expect(f.read().recovery.providers[0]).not.toHaveProperty('identityMigrationPending');
    expect(f.read().recovery.invocations).toEqual([]);
    expect(f.read().configurationEvidence.invocations).toEqual([
      expect.objectContaining({ invocationId: 'started', terminal: expect.objectContaining({ outcome: 'unknown' }) }),
      expect.objectContaining({ invocationId: 'pending', terminal: expect.objectContaining({ outcome: 'replaced' }) }),
    ]);
    expect(f.read().recovery.failures).toEqual([expect.objectContaining({
      providerId: 'unknown', invocationId: 'started', attemptId: 'attempt-started', errorClass: 'unknown',
    })]);
  });

  it('records accepted fact batches and emits facts before admission', async () => {
    const f = fixture();
    const admission = await f.controller.begin({
      requestKey: 'request-a',
      facts: { interventionIds: ['intervention-a'], configurationRevision: 'config-a', startupId: 'startup-a' },
    });
    expect(admission.kind).toBe('admitted');
    if (admission.kind !== 'admitted') return;
    expect(f.read().recovery.invocations[0]).toMatchObject({
      invocationId: admission.bound.invocationId,
      attemptId: admission.bound.attemptId,
      interventionIds: ['intervention-a'],
      configurationRevision: 'config-a', startupId: 'startup-a',
    });
    expect(f.read().recovery.acceptedFactBatches).toEqual([{
      revision: 1, interventionIds: ['intervention-a'], configurationRevision: 'config-a', startupId: 'startup-a',
      attemptId: admission.bound.attemptId, invocationId: admission.bound.invocationId,
    }]);
    expect(f.events.map(event => event.type)).toEqual(['recovery_facts_accepted', 'recovery_attempt_admitted']);
    expect(f.events[1]).toMatchObject({ revision: 1, invocationId: admission.bound.invocationId, attemptId: admission.bound.attemptId });
  });

  it('resumes the original unstarted invocation after restart', async () => {
    const initial = createEmptyLLMInstanceState('instance-a');
    initial.recovery.invocations = [{
      invocationId: 'invocation-a', attemptId: 'attempt-a', started: false,
      requestKey: 'request-a', triggerKind: 'automatic',
    }];
    const f = fixture(initial, ['current'], ['legacy'], true);
    expect(f.contexts).toEqual(['constructor']);
    const admission = await f.controller.begin({ requestKey: 'request-a', facts: { interventionIds: [] } });
    expect(admission).toMatchObject({
      kind: 'admitted',
      bound: { invocationId: 'invocation-a', attemptId: 'attempt-a', view: { viewId: 'view-current' } },
      factsAccepted: true,
    });
    expect(f.read().recovery.invocations[0]?.resumedFromRestart).toBeUndefined();
    expect(f.events.at(-1)).toMatchObject({ type: 'recovery_attempt_admitted', trigger: 'resumed' });
  });
  it('begin persists facts without invoking legacy release or rewriting old provider IDs', async () => {
    const initial = createEmptyLLMInstanceState('instance-a');
    initial.providers = [{ providerId: 'current', operationalIdentity: 'op-current', status: 'available' }];
    initial.recovery.providers = [
      {
        providerId: 'retired', errorClass: 'permanent', at: '1970-01-01T00:00:01.000Z',
        consecutiveFailures: 3, detail: 'retired', blocking: true,
      },
      {
        providerId: 'current', errorClass: 'transient', at: '1970-01-01T00:00:02.000Z',
        consecutiveFailures: 2, detail: 'current failure', blocking: true,
      },
    ];
    const before = structuredClone(initial);
    const f = fixture(initial);

    const admission = await f.controller.begin({
      requestKey: 'request-current-entry',
      facts: { interventionIds: [], configurationRevision: 'config-current-entry' },
    });

    expect(admission.kind).toBe('admitted');
    if (admission.kind !== 'admitted') return;
    expect(f.read().revision).toBe(1);
    expect(f.read().providers).toEqual(before.providers);
    expect(f.read().recovery.providers).toEqual([
      expect.objectContaining({ providerId: 'retired', errorClass: 'permanent', blocking: true }),
      expect.objectContaining({ providerId: 'current', errorClass: 'transient', blocking: true }),
    ]);
    expect(f.read().recovery.acceptedConfigRevisions).toEqual(['config-current-entry']);
    expect(f.read().recovery.acceptedFactBatches).toEqual([{
      revision: 1, interventionIds: [], configurationRevision: 'config-current-entry',
      attemptId: admission.bound.attemptId, invocationId: admission.bound.invocationId,
    }]);
    expect(f.contexts).toEqual(['begin']);
  });
});

describe('RecoveryLedger failure evidence', () => {
  it('uses ProviderAdmission retryAt and preserves invocation evidence and event order', () => {
    const f = fixture();
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
      providerId: 'current', errorClass: 'rate_limit', message: 'limited', providerLabel: 'Primary',
      occurredAtMs: 10_000, retryAfterSec: 45,
      invocationId: 'invocation-a', attemptId: 'attempt-a', attemptIndex: 2, configRevision: 3,
    }]);
    expect(f.read().providers[0]).toMatchObject({
      providerId: 'current', status: 'waiting', retryAt: 55_000, consecutiveFailures: 1,
      lastError: { class: 'rate_limit', at: 10_000, retryAfterSec: 45 },
    });
    expect(f.read().recovery.failures).toEqual([{
      at: '1970-01-01T00:00:10.000Z', providerId: 'current', errorClass: 'rate_limit', message: 'limited',
      providerLabel: 'Primary', invocationId: 'invocation-a', attemptId: 'attempt-a', attemptIndex: 2, configRevision: 3,
    }]);
    expect(f.events).toEqual([expect.objectContaining({
      type: 'recovery_scheduled', revision: 1, scheduleKind: 'at', resumeAt: '1970-01-01T00:00:55.000Z',
      invocationId: 'invocation-a', attemptId: 'attempt-a', failureCount: 1,
    })]);
  });

  it('reports ready with failure evidence when another current provider remains available', () => {
    const initial = createEmptyLLMInstanceState('instance-a');
    initial.providers = [
      { providerId: 'primary', operationalIdentity: 'op-primary', status: 'available' },
      { providerId: 'fallback', operationalIdentity: 'op-fallback', status: 'available' },
    ];
    const f = fixture(initial, ['primary', 'fallback'], ['legacy-primary', 'legacy-fallback']);

    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
      providerId: 'primary', errorClass: 'transient', message: 'primary offline',
      occurredAtMs: 10_000, invocationId: 'invocation-a', attemptId: 'attempt-a',
    }]);

    expect(f.events).toEqual([expect.objectContaining({
      type: 'recovery_scheduled', revision: f.read().revision,
      scheduleKind: 'ready', resumeAt: '',
      invocationId: 'invocation-a', attemptId: 'attempt-a',
      errorClass: 'transient', failureCount: 1,
    })]);
    expect(f.read().recovery.failures[0]).toMatchObject({
      providerId: 'primary', message: 'primary offline', invocationId: 'invocation-a',
    });
  });

  it('reports ready when fallback fails but primary remains available', () => {
    const initial = createEmptyLLMInstanceState('instance-a');
    initial.providers = [
      { providerId: 'primary', operationalIdentity: 'op-primary', status: 'available' },
      { providerId: 'fallback', operationalIdentity: 'op-fallback', status: 'available' },
    ];
    const f = fixture(initial, ['primary', 'fallback'], ['legacy-primary', 'legacy-fallback']);

    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
      providerId: 'fallback', errorClass: 'transient', message: 'fallback offline',
      occurredAtMs: 10_000, invocationId: 'invocation-fallback', attemptId: 'attempt-fallback',
    }]);

    expect(f.events).toEqual([expect.objectContaining({
      type: 'recovery_scheduled', revision: f.read().revision,
      scheduleKind: 'ready', resumeAt: '',
      invocationId: 'invocation-fallback', attemptId: 'attempt-fallback',
      errorClass: 'transient', failureCount: 1,
    })]);
    expect(f.read().providers).toEqual([
      expect.objectContaining({ providerId: 'primary', operationalIdentity: 'op-primary', status: 'available' }),
      expect.objectContaining({ providerId: 'fallback', status: 'waiting' }),
    ]);
    expect(f.read().recovery.failures[0]).toMatchObject({
      providerId: 'fallback', message: 'fallback offline', invocationId: 'invocation-fallback',
    });
  });

  it('ignores local skips and reports commit failure without publishing the candidate', () => {
    const f = fixture();
    const before = f.read();
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [
      { providerId: 'current', errorClass: 'transient', message: 'skip', localSkip: true },
      { providerId: 'current', errorClass: 'abort', message: 'abort' },
    ]);
    expect(f.read()).toEqual(before);
    expect(f.events).toEqual([]);

    f.failCommits();
    expect(() => f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
      providerId: 'current', errorClass: 'transient', message: 'offline', occurredAtMs: 10_000,
    }])).toThrow('persistence failed during noteFailure');
    expect(f.read()).toEqual(before);
    expect(f.events).toEqual([
      expect.objectContaining({ type: 'instance_state_write_failed', context: 'noteFailure' }),
      expect.objectContaining({
        type: 'recovery_state_write_failed', context: 'noteFailure',
        reason: expect.stringContaining('LLM instance state persistence failed during noteFailure'),
      }),
    ]);
  });
});


describe('RecoveryLedger provider facts', () => {
  it('commits business selection separately from probe health and exposes a detached snapshot', () => {
    const f = fixture();
    const commits: string[] = [];
    f.controller.subscribeCommits(context => commits.push(context));

    f.controller.noteProviderSuccess({ kind: 'management', view: f.controller.currentView() }, 'current', 20_000, true);
    expect(f.controller.snapshot()).toMatchObject({
      instanceId: 'instance-a', revision: 1,
      providers: [{ providerId: 'current', status: 'available', lastSuccessAt: 20_000 }],
    });
    const snapshot = f.controller.snapshot();
    (snapshot.providers[0] as { lastSuccessAt?: number }).lastSuccessAt = 1;
    expect(f.controller.snapshot().providers[0]?.lastSuccessAt).toBe(20_000);

    f.controller.noteProviderSuccess({ kind: 'management', view: f.controller.currentView() }, 'current', 30_000, false);
    expect(f.controller.snapshot().providers[0]).toMatchObject({
      lastSuccessAt: 20_000, cacheValidUntil: 320_000, consecutiveFailures: 0,
    });
    expect(commits).toEqual(['provider_success']);
  });

  it('persists reload filtering and preserves unchanged health and selection', () => {
    const initial = createEmptyLLMInstanceState('instance-a');
    initial.providers = [
      { providerId: 'current', operationalIdentity: 'op-current', status: 'waiting', retryAt: 50_000, lastSuccessAt: 1, cacheValidUntil: 2 },
      { providerId: 'removed', operationalIdentity: 'op-removed', status: 'available', lastSuccessAt: 3, cacheValidUntil: 4 },
    ];
    const f = fixture(initial);
    const reloaded = createConfigurationView('view-reloaded', 1, f.initialView.candidates, f.initialView.policy);
    const result = f.controller.reloadConfiguration(f.initialView.viewId, reloaded);
    f.controller.publish(result);
    expect(result.kind).not.toBe('failed');
    expect(f.controller.snapshot().providers).toEqual([{
      providerId: 'current', operationalIdentity: 'op-current', status: 'waiting', retryAt: 50_000,
      lastSuccessAt: 1, cacheValidUntil: 2,
    }]);
    expect(f.contexts).toEqual(['reload_config']);
  });

  it('clears only the entry whose execution version changed', () => {
    const initial = createEmptyLLMInstanceState('instance-a');
    initial.providers = [
      { providerId: 'current', operationalIdentity: 'op-current', status: 'waiting', retryAt: 50_000, lastSuccessAt: 1, cacheValidUntil: 2 },
      { providerId: 'fallback', operationalIdentity: 'op-fallback', status: 'waiting', retryAt: 60_000, consecutiveFailures: 2 },
    ];
    const f = fixture(initial, ['current', 'fallback']);
    const reloaded = createConfigurationView('view-reloaded', 1, f.initialView.candidates.map(candidate =>
      candidate.providerId === 'current' ? { ...candidate, operationalIdentity: 'op-new' } : candidate), f.initialView.policy);
    const result = f.controller.reloadConfiguration(f.initialView.viewId, reloaded);
    f.controller.publish(result);
    expect(result.kind).not.toBe('failed');
    expect(f.controller.snapshot().providers).toEqual([
      {
        providerId: 'current', operationalIdentity: 'op-new', status: 'available',
        previousOperationalIdentity: 'op-current', operationalChangeReason: 'operational_identity_changed',
      },
      { providerId: 'fallback', operationalIdentity: 'op-fallback', status: 'waiting', retryAt: 60_000, consecutiveFailures: 2 },
    ]);
  });
});


describe('Phase 2265 Step L private resumed binding contract', () => {
  function resumableFixture(schedule: 'at' | 'on_change' = 'at') {
    const initial = createEmptyLLMInstanceState('instance-a');
    initial.providers = [{
      providerId: 'current', operationalIdentity: 'op-current', status: 'waiting',
      ...(schedule === 'at' ? { retryAt: 40_000 } : {}),
    }];
    initial.recovery.invocations = [{
      invocationId: 'invocation-l', attemptId: 'attempt-l', started: false,
      requestKey: 'request-l', triggerKind: 'automatic', probeOnly: true, allowBreakerProbe: false,
    }];
    return fixture(initial, ['current'], ['legacy'], true);
  }

  it('2265-L-2-returned bound is the unique merged admission committed to both records', async () => {
    const f = resumableFixture();
    const original = f.read().configurationEvidence.invocations[0]!;
    if (original.binding.kind !== 'bound') throw new Error('expected original binding');
    const originalEffective = structuredClone(original.binding.effective);
    const originalViewId = f.initialView.viewId;

    const admission = await f.controller.beginBound({
      requestKey: 'request-l',
      facts: {
        interventionIds: ['intervention-l'], configurationRevision: 'config-l', startupId: 'startup-l',
      },
      options: { messages: [], hardTimeoutMs: DEFAULT_LLM_TIMEOUT_MS },
    });
    if (admission.kind !== 'admitted') throw new Error('expected resumed admission');

    const saved = f.read();
    const storedBinding = saved.configurationEvidence.invocations[0]!;
    const activeInvocation = saved.recovery.invocations[0]!;
    expect(admission.bound.invocationId).toBe('invocation-l');
    expect(admission.bound.attemptId).toBe('attempt-l');
    expect(admission.bound.view.viewId).toBe(originalViewId);
    expect(admission.bound.effective).toEqual(originalEffective);
    expect(admission.bound.effective.hardTimeoutMs).toBe(originalEffective.hardTimeoutMs);
    expect(admission.bound.admission).toEqual({ probeOnly: true, allowBreakerProbe: true });
    expect(admission.bound.admission).toEqual({
      probeOnly: storedBinding.admission.probeOnly,
      allowBreakerProbe: storedBinding.admission.allowBreakerProbe,
    });
    expect(activeInvocation).toMatchObject({
      invocationId: 'invocation-l', attemptId: 'attempt-l', requestKey: 'request-l',
      probeOnly: true, allowBreakerProbe: true,
      interventionIds: ['intervention-l'], configurationRevision: 'config-l', startupId: 'startup-l',
      resumedFromRestart: undefined,
    });
    expect(activeInvocation.allowBreakerProbe).toBe(admission.bound.admission.allowBreakerProbe);
    expect(storedBinding.binding).toEqual(original.binding);
    expect(storedBinding.admission).toMatchObject({
      interventionIds: ['intervention-l'], configurationRevision: 'config-l', startupId: 'startup-l',
    });
    expect(saved.recovery.acceptedFactBatches).toEqual([{
      revision: saved.revision, interventionIds: ['intervention-l'], configurationRevision: 'config-l', startupId: 'startup-l',
      invocationId: 'invocation-l', attemptId: 'attempt-l',
    }]);
    expect(f.events.map(event => event.type)).toEqual(['recovery_facts_accepted', 'recovery_attempt_admitted']);
  });

  it('2265-L-2-startup grants early qualification only for the original on_change rule', async () => {
    const onChange = resumableFixture('on_change');
    const startup = await onChange.controller.begin({
      requestKey: 'request-l', facts: { interventionIds: [], startupId: 'startup-l' },
    });
    if (startup.kind !== 'admitted') throw new Error('expected startup admission');
    expect(startup.bound.admission.allowBreakerProbe).toBe(true);
    expect(onChange.read().recovery.acceptedFactBatches).toEqual([
      expect.objectContaining({
        startupId: 'startup-l', invocationId: 'invocation-l', attemptId: 'attempt-l',
      }),
    ]);

    const atHold = resumableFixture('at');
    const timed = await atHold.controller.begin({
      requestKey: 'request-l', facts: { interventionIds: [], startupId: 'startup-l' },
    });
    if (timed.kind !== 'admitted') throw new Error('expected resumed admission');
    expect(timed.bound.admission.allowBreakerProbe).toBe(false);
  });

  it('2265-L-4-precommit failure preserves the old returned qualification inputs and accepts retry', async () => {
    const f = resumableFixture();
    const before = structuredClone(f.read());
    f.failCommits();
    await expect(f.controller.beginBound({
      requestKey: 'request-l', facts: { interventionIds: ['intervention-l'] }, options: { messages: [] },
    })).rejects.toThrow('persistence failed during begin');
    expect(f.read()).toEqual(before);
    expect(f.events.map(event => event.type)).toEqual([
      'instance_state_write_failed', 'recovery_state_write_failed',
    ]);

    f.failCommits(false);
    const retry = await f.controller.beginBound({
      requestKey: 'request-l', facts: { interventionIds: ['intervention-l'] }, options: { messages: [] },
    });
    if (retry.kind !== 'admitted') throw new Error('expected resumed retry');
    expect(retry.bound.admission.allowBreakerProbe).toBe(true);
    expect(f.read().recovery.acceptedFactBatches).toHaveLength(1);
  });

  it.each(['committed_durability_unknown', 'committed_platform_limited'] as const)(
    '2265-L-4-%s publishes degraded notification without rolling back merged qualification',
    async durability => {
      const f = resumableFixture();
      f.commitAs(durability);
      const admission = await f.controller.beginBound({
        requestKey: 'request-l', facts: { interventionIds: ['intervention-l'] }, options: { messages: [] },
      });
      if (admission.kind !== 'admitted') throw new Error('expected resumed admission');
      expect(admission.bound.admission.allowBreakerProbe).toBe(true);
      expect(f.read().recovery.invocations[0]?.allowBreakerProbe).toBe(true);
      expect(f.read().configurationEvidence.invocations[0]?.admission.allowBreakerProbe).toBe(true);
      expect(f.events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'instance_state_write_degraded', context: 'begin', durability,
        }),
      ]));
      expect(f.events.filter(event => event.type === 'recovery_state_write_failed')).toEqual([]);
    },
  );
});
