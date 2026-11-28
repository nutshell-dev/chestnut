import { afterEach, describe, expect, it } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  LLMInstanceStateStore,
  type InstanceStateStoreOptions,
} from '../../../src/foundation/llm-orchestrator/instance-state-store.js';
import {
  LLM_INSTANCE_STATE_FILE,
  createEmptyConfigurationEvidence,
  type ConfigurationEvidence,
  type InvocationFact,
} from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { LLMRecoveryControllerImpl } from '../../../src/foundation/llm-orchestrator/recovery-ledger.js';
import { createConfigurationView } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import { LLMProviderAdmission } from '../../../src/foundation/llm-orchestrator/provider-admission.js';
import type { LLMEvent } from '../../../src/foundation/llm-orchestrator/types.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

// Static view fixture metadata; no timer or retry behavior is scheduled by this test.
const STEP_I_CONFIGURATION_VIEW_BASE_TIMEOUT_MS = 1_000;
// Disable retry waiting in the synchronous Ledger-only fixture.
const STEP_I_CONFIGURATION_VIEW_RETRY_DELAY_MS = 0;
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

async function fixture() {
  const dir = await createTrackedTempDir('configuration-evidence-store-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const events: LLMEvent[] = [];
  const makeStore = (options: Partial<InstanceStateStoreOptions> = {}) => new LLMInstanceStateStore({
    mode: 'durable', fs, providerIds: ['entry:a'], operationalIdentities: ['op-a'],
    connectionProviderIds: ['provider-a'], legacyProviderIds: ['provider-a'],
    events: { emit: event => { events.push(event); } }, now: () => 100_000,
    ...options,
  });
  return { dir, fs, events, makeStore, statePath: path.join(dir, 'status', LLM_INSTANCE_STATE_FILE) };
}

function evidence(): ConfigurationEvidence {
  const candidate = {
    providerId: 'entry:a', operationalIdentity: 'op-a', ordinal: 0, role: 'primary' as const,
    name: 'Primary', model: 'model-a', callDefaults: { temperature: 0, dropThinkingBlocks: false },
    baseTimeoutMs: 0,
  };
  return {
    activeViewId: 'view-a',
    views: [{ viewId: 'view-a', generation: 0, createdAtMs: 1, candidates: [candidate], maxAttempts: 1, retryDelayMs: 0 }],
    retiredHealth: [],
    invocations: [{
      invocationId: 'inv-a', attemptId: 'att-a',
      binding: {
        kind: 'bound', viewId: 'view-a',
        effective: {
          maxAttempts: 1, retryDelayMs: 0,
          candidates: [{
            ...candidate,
            overrides: {
              temperature: { kind: 'explicit', value: 0 },
              maxTokens: { kind: 'l1_default', reason: 'not_explicitly_provided' },
              model: { kind: 'l1_default', reason: 'not_explicitly_provided' },
              timeoutMs: { kind: 'explicit', value: 0 },
            },
          }],
          timeoutMs: 0, hardTimeoutMs: 0, streamIdleTimeoutMs: 0, streamIdleProbeTimeoutMs: 0,
        },
      },
      admission: {
        requestKey: 'request-a', triggerKind: 'intervention', triggerId: 'trigger-a',
        interventionIds: ['intervention-a'], configurationRevision: 'config-a', startupId: 'startup-a',
        probeOnly: false, allowBreakerProbe: true, admittedAt: new Date(1).toISOString(), revision: 1,
      },
    }],
    facts: [{
      factId: 'fact-prepared', invocationId: 'inv-a', attemptId: 'att-a', viewId: 'view-a',
      kind: 'request_prepared', observedAt: new Date(2).toISOString(), revision: 1,
      candidate: { providerId: 'entry:a', operationalIdentity: 'op-a' },
      providerAttemptId: 'provider-attempt-a', attemptIndex: 0, requestIds: ['request-id-a'],
      payload: {
        baseTimeoutMs: 0, dynamicTimeoutMs: 0, timeoutMs: 0, hardTimeoutMs: 0,
        requestId: 'request-id-a', inputHash: 'input-hash', descriptorRevision: 'descriptor-v1',
        inputSource: 'unlinked',
      },
      healthTarget: { kind: 'none', reason: 'preparation_has_no_health_outcome' },
    }],
  };
}

describe('ConfigurationEvidence Store persistence', () => {
  it('round-trips, projects, clones and compares all evidence using the real Node filesystem', async () => {
    const f = await fixture();
    const store = f.makeStore();
    const empty = store.load();
    expect(empty.configurationEvidence).toEqual(createEmptyConfigurationEvidence());

    const initialEvidence = evidence();
    expect(store.commit('bind', {
      providers: [{ providerId: 'entry:a', operationalIdentity: 'op-a', status: 'available' }],
      recovery: empty.recovery,
      configurationEvidence: initialEvidence,
    })).toEqual({ kind: 'durable', revision: 1, notifications: [] });
    expect(JSON.parse(fsNative.readFileSync(f.statePath, 'utf8')).configurationEvidence).toEqual(initialEvidence);

    const reloaded = f.makeStore().load();
    expect(reloaded).toEqual(store.state);
    const snapshot = store.snapshot();
    expect(snapshot.configurationEvidence).toEqual(initialEvidence);
    snapshot.configurationEvidence.invocations[0]!.admission.interventionIds.push('mutation');
    snapshot.configurationEvidence.views[0]!.candidates[0]!.callDefaults.temperature = 1;
    expect(store.state.configurationEvidence).toEqual(initialEvidence);

    const healthOnly = store.commit('health_only_without_D_evidence_argument', {
      providers: [{
        providerId: 'entry:a', operationalIdentity: 'op-a', status: 'available',
        lastSuccessAt: 10, cacheValidUntil: 20,
      }],
      recovery: store.state.recovery,
    });
    expect(healthOnly).toEqual({ kind: 'durable', revision: 2, notifications: [] });
    expect(store.state.configurationEvidence).toEqual(initialEvidence);

    const withFact = structuredClone(store.state.configurationEvidence);
    const fact: InvocationFact = {
      factId: 'fact-finished', invocationId: 'inv-a', attemptId: 'att-a', viewId: 'view-a',
      kind: 'finished', observedAt: new Date(3).toISOString(), revision: 3,
      healthTarget: { kind: 'none', reason: 'terminal_observation_only' },
    };
    withFact.facts.push(fact);
    withFact.invocations[0]!.terminal = { outcome: 'completed', at: new Date(3).toISOString() };
    expect(store.commit('fact_only', {
      providers: store.state.providers,
      recovery: store.state.recovery,
      configurationEvidence: withFact,
    })).toEqual({ kind: 'durable', revision: 3, notifications: [] });
    expect(store.state.configurationEvidence.facts).toHaveLength(2);
    expect(store.commit('same_evidence', {
      providers: store.state.providers,
      recovery: store.state.recovery,
      configurationEvidence: withFact,
    })).toEqual({ kind: 'unchanged', revision: 3, notifications: [] });
    expect(f.makeStore().load().configurationEvidence).toEqual(withFact);
  });

  it('retains migrated invocation history through recovery construction and finish', async () => {
    const f = await fixture();
    const store = f.makeStore();
    const empty = store.load();
    const historical = createEmptyConfigurationEvidence();
    historical.invocations.push({
      invocationId: 'legacy-inv', attemptId: 'legacy-att',
      binding: { kind: 'legacy_unknown', reason: 'binding_not_recorded' },
      admission: {
        requestKey: 'legacy-request', triggerKind: 'automatic', interventionIds: [],
        probeOnly: false, allowBreakerProbe: false, admittedAt: new Date(0).toISOString(), revision: 1,
      },
    });
    const recovery = structuredClone(empty.recovery);
    recovery.invocations.push({
      invocationId: 'legacy-inv', attemptId: 'legacy-att', started: false,
      requestKey: 'legacy-request', triggerKind: 'automatic',
    });
    expect(store.commit('seed_legacy', {
      providers: [], recovery, configurationEvidence: historical,
    })).toEqual({ kind: 'durable', revision: 1, notifications: [] });

    const initialView = createConfigurationView('view-restart', 1, [{
      providerId: 'entry:a', operationalIdentity: 'op-a', ordinal: 0, role: 'primary',
      name: 'a', model: 'model-a',
      adapter: { name: 'a', model: 'model-a', call: async () => { throw new Error('not used'); } },
      input: {} as never, callDefaults: {}, probeLimits: {}, baseTimeoutMs: 1_000,
    }], { maxAttempts: 1, retryDelayMs: 0 });
    const ledger = new LLMRecoveryControllerImpl({
      store, providerIds: ['entry:a'], operationalIdentities: ['op-a'], initialView,
      admission: new LLMProviderAdmission(), now: () => 100_000,
      emit: event => { f.events.push(event); },
    });
    await ledger.finish('legacy-inv', 'legacy-att', 'completed');

    expect(store.state.recovery.invocations).toEqual([]);
    expect(store.state.configurationEvidence.invocations[0]).toMatchObject({
      invocationId: 'legacy-inv',
      binding: { kind: 'legacy_unknown' },
      terminal: { outcome: 'replaced' },
    });
    expect(store.state.configurationEvidence.facts).toEqual([
      expect.objectContaining({ invocationId: 'legacy-inv', kind: 'replaced' }),
    ]);
    expect(f.makeStore().load().configurationEvidence).toEqual(store.state.configurationEvidence);
  });

  it('fails closed on a broken evidence reference and preserves the original bytes', async () => {
    const f = await fixture();
    const store = f.makeStore();
    store.load();
    const raw = fsNative.readFileSync(f.statePath, 'utf8');
    const broken = JSON.parse(raw) as { configurationEvidence: { activeViewId: string } };
    broken.configurationEvidence.activeViewId = 'not-recorded';
    const brokenRaw = JSON.stringify(broken);
    fsNative.writeFileSync(f.statePath, brokenRaw);

    expect(() => f.makeStore().load()).toThrow(/schema_invalid/);
    expect(fsNative.readFileSync(f.statePath, 'utf8')).toBe(brokenRaw);
  });
});


describe('Phase 2265 Step I configuration evidence', () => {
  it('2265-I-1-real ledger retires the old view with complete health and preserves failure evidence on disk', async () => {
    const makeView = (viewId: string, operationalIdentity: string) => createConfigurationView(viewId, 1, [{
      providerId: 'entry:a', operationalIdentity, ordinal: 0, role: 'primary',
      name: 'a', model: operationalIdentity === 'op-a' ? 'model-a' : 'model-b',
      adapter: { name: 'a', model: 'model-a', call: async () => { throw new Error('not used'); } },
      input: {} as never, callDefaults: {}, baseTimeoutMs: STEP_I_CONFIGURATION_VIEW_BASE_TIMEOUT_MS,
    }], { maxAttempts: 1, retryDelayMs: STEP_I_CONFIGURATION_VIEW_RETRY_DELAY_MS });
    const makeLedger = (store: LLMInstanceStateStore, view: ReturnType<typeof makeView>, operationalIdentity: string) =>
      new LLMRecoveryControllerImpl({
        store, providerIds: ['entry:a'], operationalIdentities: [operationalIdentity], initialView: view,
        admission: new LLMProviderAdmission(), now: () => 100_000,
        emit: event => { f.events.push(event); },
      });

    const f = await fixture();
    const originalStore = f.makeStore();
    originalStore.load();
    const original = makeLedger(originalStore, makeView('view-old', 'op-a'), 'op-a');
    original.noteProviderSuccess({ kind: 'management', view: original.currentView() }, 'entry:a', 10, true);
    original.noteFailure({ kind: 'management', view: original.currentView() }, [{
      providerId: 'entry:a', providerLabel: 'a', errorClass: 'transient',
      message: 'original failure', occurredAtMs: 20,
    }]);
    const before = structuredClone(originalStore.state);
    const beforeRaw = fsNative.readFileSync(f.statePath, 'utf8');
    expect(before.providers[0]).toMatchObject({
      status: 'waiting', retryAt: expect.any(Number), lastSuccessAt: 10,
      cacheValidUntil: expect.any(Number), lastError: { message: 'original failure' },
    });
    expect(before.recovery.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'entry:a', message: 'original failure' }),
    ]));

    const restartedStore = f.makeStore({ operationalIdentities: ['op-b'] });
    expect(restartedStore.load()).toEqual(before);
    expect(fsNative.readFileSync(f.statePath, 'utf8')).toBe(beforeRaw);
    makeLedger(restartedStore, makeView('view-new', 'op-b'), 'op-b');

    const disk = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8')) as typeof before;
    expect(disk.configurationEvidence.activeViewId).toBe('view-new');
    expect(disk.configurationEvidence.views.find(view => view.viewId === 'view-old'))
      .toEqual(before.configurationEvidence.views[0]);
    expect(disk.configurationEvidence.retiredHealth.find(entry => entry.viewId === 'view-old')?.providers)
      .toEqual(before.providers);
    expect(disk.recovery.failures).toEqual(before.recovery.failures);
    expect(disk.providers[0]).toEqual({
      providerId: 'entry:a', operationalIdentity: 'op-b', status: 'available',
      previousOperationalIdentity: 'op-a', operationalChangeReason: 'operational_identity_changed',
    });
  });
});
