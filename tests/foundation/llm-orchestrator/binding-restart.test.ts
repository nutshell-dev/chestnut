import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLM_INSTANCE_STATE_FILE, type LLMInstanceStateV5 } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { LLMInstanceStateStore } from '../../../src/foundation/llm-orchestrator/instance-state-store.js';
import type { BoundInvocation } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import type { ConfiguredProviderCandidate, LLMCallOptions, LLMEvent, LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import { requestKeyForCall } from '../../../src/foundation/llm-orchestrator/recovery.js';
import { providerEntryId, type ProviderConnection } from './provider-test-fixtures.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { internalsOf } from './test-internals.js';

import { DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
type LLMResponse = llmProviderCall.LLMResponse;
const OK: LLMResponse = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
const CALL = { messages: [{ role: 'user' as const, content: 'step-i' }] };
const STEP_I_ENTRY_ID = '11111111-1111-4111-8111-111111111111';
const BINDING_RESTART_RETRY_DELAY_MS = 5;
const providerFactory = createProviderInputFactory({});
const dirs: string[] = [];
const owners: LLMOrchestratorImpl[] = [];

function candidate(name: string, patch: ConfigPatch = {}): ConfiguredProviderCandidate {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: patch.model ?? 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: patch.authentication ?? { kind: 'api_key', value: `key-${name}`, identity: `key-${name}` },
  };
  return {
    entryId: patch.entryId ?? providerEntryId(name), input,
    callDefaults: patch.callDefaults ?? {}, displayName: name,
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

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

interface ConfigPatch {
  model?: string;
  callDefaults?: ConfiguredProviderCandidate['callDefaults'];
  authentication?: ProviderConnection['authentication'];
  entryId?: string;
}

function config(name: string, fs: FileSystem, patch: ConfigPatch = {}): LLMOrchestratorConfig {
  return {
    primary: candidate(name, patch),
    maxAttempts: 2,
    retryDelayMs: BINDING_RESTART_RETRY_DELAY_MS,
    events: { emit: () => {} },
    providerFactory,
    lifecycle: { mode: 'durable', fs },
  };
}

async function admitted(
  owner: LLMOrchestratorImpl,
  requestKey: string,
  options: LLMCallOptions = { messages: [{ role: 'user', content: requestKey }] },
): Promise<BoundInvocation> {
  const result = await internalsOf(owner).recoveryController.beginBound({
    requestKey,
    facts: options.recoveryFacts ?? { interventionIds: [] },
    options,
  });
  if (result.kind !== 'admitted') throw new Error('expected admission');
  return result.bound;
}

async function fixture() {
  const dir = await createTrackedTempDir('binding-restart-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
  const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: { headers?: unknown; body?: unknown }) => success());
  vi.stubGlobal('fetch', fetchMock);
  const track = <T extends LLMOrchestratorImpl>(owner: T): T => {
    owners.push(owner);
    return owner;
  };
  const makeOwner = (name = 'alpha', patch: ConfigPatch = {}) =>
    track(new LLMOrchestratorImpl({ ...config(name, fs, patch), lifecycle: { mode: 'durable', fs } }));
  const makeCustomOwner = (primary: ConfiguredProviderCandidate, fallbacks: ConfiguredProviderCandidate[] = []) =>
    track(new LLMOrchestratorImpl({
      primary, fallbacks, maxAttempts: 2, retryDelayMs: BINDING_RESTART_RETRY_DELAY_MS,
      events: { emit: () => {} },
      lifecycle: { mode: 'durable', fs },
      providerFactory,
    }));
  const read = () => JSON.parse(fsNative.readFileSync(statePath, 'utf8')) as LLMInstanceStateV5;
  return { fs, makeOwner, makeCustomOwner, read, statePath, fetchMock };
}

describe('Step D restart binding lifecycle', () => {
  it('rebuilds a matching unstarted binding and finish retains its terminal history', async () => {
    const f = await fixture();
    let owner = f.makeOwner();
    const first = await admitted(owner, 'resume-request');
    await owner.close();
    owner = f.makeOwner();

    const restarted = await admitted(owner, 'resume-request');
    expect(restarted.invocationId).toBe(first.invocationId);
    expect(restarted.attemptId).toBe(first.attemptId);
    expect(restarted.view.viewId).toBe(first.view.viewId);
    expect(restarted.view.viewId).not.toBe(internalsOf(owner).recoveryController.currentView().viewId);

    await internalsOf(owner).recoveryController.finish(restarted.invocationId, restarted.attemptId, 'completed');
    const saved = f.read();
    expect(saved.recovery.invocations).toEqual([]);
    expect(saved.configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId))
      .toMatchObject({
        binding: { kind: 'bound', viewId: first.view.viewId },
        terminal: { outcome: 'completed' },
      });
    expect(saved.configurationEvidence.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ invocationId: first.invocationId, kind: 'finished' }),
    ]));
    expect(saved.configurationEvidence.views.length).toBeGreaterThanOrEqual(2);
  });

  // @verifies LLMOrchestrator-RESTART
  it('marks started work unknown and links the next business admission with predecessor', async () => {
    const f = await fixture();
    let owner = f.makeOwner();
    const first = await admitted(owner, 'unknown-request');
    internalsOf(owner).recoveryController.noteAttemptStarted(first);
    await owner.close();
    owner = f.makeOwner();

    const old = f.read().configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId)!;
    expect(old.terminal).toMatchObject({ outcome: 'unknown' });
    expect(f.read().recovery.invocations).toEqual([]);

    const next = await admitted(owner, 'unknown-request');
    expect(next.invocationId).not.toBe(first.invocationId);
    expect(next.attemptId).not.toBe(first.attemptId);
    expect(next.view.viewId).toBe(internalsOf(owner).recoveryController.currentView().viewId);
    const record = f.read().configurationEvidence.invocations.find(entry => entry.invocationId === next.invocationId)!;
    expect(record.predecessor).toEqual({
      invocationId: first.invocationId,
      attemptId: first.attemptId,
      reason: 'prior_started_unknown',
    });
  });

  // @verifies LLMOrchestrator-RESTART
  it('preserves a recorded temperature when restart configuration still matches', async () => {
    const f = await fixture();
    let owner = f.makeOwner('alpha', { callDefaults: { temperature: 0.7 } });
    const first = await admitted(owner, 'same-temperature-request');
    await owner.close();
    owner = f.makeOwner('alpha', { callDefaults: { temperature: 0.7 } });

    const restarted = await admitted(owner, 'same-temperature-request');
    expect(restarted.invocationId).toBe(first.invocationId);
    expect(restarted.attemptId).toBe(first.attemptId);
    expect(restarted.effective).toEqual(first.effective);
    expect(restarted.effective.candidates[0]?.callDefaults.temperature).toBe(0.7);
    await expect(owner.call({ messages: [{ role: 'user', content: 'same-temperature-request' }] }))
      .resolves.toMatchObject(OK);
    const request = f.fetchMock.mock.calls.at(-1)!;
    expect(String(request[0])).toContain('alpha.test');
    expect(new Headers(request[1]?.headers as HeadersInit).get('authorization')).toBe('Bearer key-alpha');
    expect(JSON.parse(String(request[1]?.body))).toMatchObject({ model: 'gpt-4o-mini', temperature: 0.7 });
  });

  it('replaces an unstarted binding when a recorded temperature becomes absent', async () => {
    const f = await fixture();
    let owner = f.makeOwner('alpha', { callDefaults: { temperature: 0.7 } });
    const first = await admitted(owner, 'absent-temperature-request');
    const originalEffective = structuredClone(first.effective);
    await owner.close();
    owner = f.makeOwner('alpha', { callDefaults: {} });

    const old = f.read().configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId)!;
    expect(old.terminal).toMatchObject({ outcome: 'replaced' });
    expect(old.binding).toMatchObject({
      kind: 'bound',
      effective: { candidates: [{ callDefaults: { temperature: 0.7 } }] },
    });
    if (old.binding.kind !== 'bound') throw new Error('expected bound original invocation');
    expect(old.binding.effective).toEqual(originalEffective);

    const replacement = await admitted(owner, 'absent-temperature-request');
    expect(replacement.invocationId).not.toBe(first.invocationId);
    expect(replacement.attemptId).not.toBe(first.attemptId);
    expect(replacement.effective.candidates[0]?.callDefaults).not.toHaveProperty('temperature');
    const record = f.read().configurationEvidence.invocations.find(entry => entry.invocationId === replacement.invocationId)!;
    expect(record.predecessor).toEqual({
      invocationId: first.invocationId,
      attemptId: first.attemptId,
      reason: 'configuration_unavailable',
    });
  });

  // @verifies LLMOrchestrator-RESTART
  it('marks unavailable and legacy bindings replaced without reusing their attempts', async () => {
    const f = await fixture();
    let owner = f.makeOwner();
    const changed = await admitted(owner, 'replace-request');
    await owner.close();
    owner = f.makeOwner('beta');

    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === changed.invocationId)?.terminal)
      .toMatchObject({ outcome: 'replaced' });
    const replacement = await admitted(owner, 'replace-request');
    expect(replacement.attemptId).not.toBe(changed.attemptId);
    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === replacement.invocationId)?.predecessor)
      .toEqual({
        invocationId: changed.invocationId,
        attemptId: changed.attemptId,
        reason: 'configuration_unavailable',
      });

    const raw = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8')) as LLMInstanceStateV5;
    const legacy = raw.configurationEvidence.invocations.find(entry => entry.invocationId === replacement.invocationId)!;
    legacy.binding = { kind: 'legacy_unknown', reason: 'binding_not_recorded' };
    fsNative.writeFileSync(f.statePath, JSON.stringify(raw));
    await owner.close();
    owner = f.makeOwner('beta');

    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === replacement.invocationId)?.terminal)
      .toMatchObject({ outcome: 'replaced' });
    const afterLegacy = await admitted(owner, 'replace-request');
    expect(afterLegacy.attemptId).not.toBe(replacement.attemptId);
    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === afterLegacy.invocationId)?.predecessor)
      .toEqual({
        invocationId: replacement.invocationId,
        attemptId: replacement.attemptId,
        reason: 'legacy_binding_missing',
      });
  });
});


describe('Phase 2265 Step I restart activation', () => {
  it.each([
    {
      change: 'model',
      patch: { model: 'model-alpha-v2' } satisfies ConfigPatch,
    },
    {
      change: 'callDefaults',
      patch: { callDefaults: { temperature: 0.25 } } satisfies ConfigPatch,
    },
    {
      change: 'authentication',
      patch: {
        authentication: { kind: 'api_key' as const, value: 'replacement-key', identity: 'replacement-key' },
      } satisfies ConfigPatch,
    },
  ])('2265-I-1-$change resets only current health and retires the complete old execution version', async ({ patch }) => {
    const f = await fixture();
    const original = f.makeOwner('alpha', { entryId: STEP_I_ENTRY_ID });
    await original.call(CALL);
    const originalLedger = internalsOf(original).recoveryController;
    originalLedger.noteFailure({ kind: 'management', view: originalLedger.currentView() }, [{
      providerId: original.getProviderIdentities()[0]!,
      providerLabel: 'alpha',
      errorClass: 'transient',
      message: 'old version failed after success',
      occurredAtMs: Date.now(),
    }]);
    const before = f.read();
    const oldViewId = before.configurationEvidence.activeViewId!;
    const oldProviders = structuredClone(before.providers);
    const oldView = before.configurationEvidence.views.find(view => view.viewId === oldViewId)!;
    expect(before.providers[0]).toMatchObject({
      status: 'waiting', lastError: { message: 'old version failed after success' },
      lastSuccessAt: expect.any(Number), cacheValidUntil: expect.any(Number), retryAt: expect.any(Number),
    });
    await original.close();

    const restarted = f.makeOwner('alpha', { ...patch, entryId: STEP_I_ENTRY_ID });
    const activated = f.read();
    const currentView = internalsOf(restarted).recoveryController.currentView();
    const currentProvider = activated.providers[0]!;
    expect(activated.revision).toBe(before.revision + 1);
    expect(activated.configurationEvidence.activeViewId).toBe(currentView.viewId);
    expect(currentView.viewId).not.toBe(oldViewId);
    expect(currentView.candidates[0]).toMatchObject({
      providerId: oldProviders[0]!.providerId,
      model: patch.model ?? 'gpt-4o-mini',
      callDefaults: patch.callDefaults ?? {},
    });
    expect(currentProvider.operationalIdentity).not.toBe(oldProviders[0]!.operationalIdentity);
    expect(currentProvider).toEqual({
      providerId: oldProviders[0]!.providerId,
      operationalIdentity: currentView.candidates[0]!.operationalIdentity,
      status: 'available',
      previousOperationalIdentity: oldProviders[0]!.operationalIdentity,
      operationalChangeReason: 'operational_identity_changed',
    });
    expect(currentProvider).not.toHaveProperty('retryAt');
    expect(currentProvider).not.toHaveProperty('cacheValidUntil');
    expect(currentProvider).not.toHaveProperty('lastError');
    expect(activated.configurationEvidence.retiredHealth.find(entry => entry.viewId === oldViewId)?.providers)
      .toEqual(oldProviders);
    expect(activated.configurationEvidence.views.find(view => view.viewId === oldViewId)).toEqual(oldView);

    await restarted.call(CALL);
    const afterSuccess = f.read();
    expect(afterSuccess.providers[0]).toMatchObject({
      operationalIdentity: currentView.candidates[0]!.operationalIdentity,
      status: 'available', lastSuccessAt: expect.any(Number), cacheValidUntil: expect.any(Number),
    });
    expect(afterSuccess.configurationEvidence.retiredHealth.find(entry => entry.viewId === oldViewId)?.providers)
      .toEqual(oldProviders);
  });

  it('2265-I-2-delete add and reorder preserves each retired provider and inherits only the unchanged entry', async () => {
    const f = await fixture();
    const original = f.makeCustomOwner(candidate('alpha'), [candidate('beta')]);
    const ledger = internalsOf(original).recoveryController;
    const [alphaId, betaId] = original.getProviderIdentities();
    ledger.noteProviderSuccess({ kind: 'management', view: ledger.currentView() }, alphaId!, Date.now(), true);
    ledger.noteFailure({ kind: 'management', view: ledger.currentView() }, [{
      providerId: betaId!, providerLabel: 'beta', errorClass: 'permanent',
      message: 'fallback failed', occurredAtMs: Date.now(),
    }]);
    const before = f.read();
    const oldViewId = before.configurationEvidence.activeViewId!;
    const oldProviders = structuredClone(before.providers);
    expect(oldProviders.map(provider => provider.providerId)).toEqual([alphaId, betaId]);
    expect(oldProviders[0]).toMatchObject({ status: 'available', lastSuccessAt: expect.any(Number) });
    expect(oldProviders[1]).toMatchObject({ status: 'waiting', lastError: { message: 'fallback failed' } });
    await original.close();

    const restarted = f.makeCustomOwner(candidate('gamma'), [candidate('alpha')]);
    const activated = f.read();
    const currentView = internalsOf(restarted).recoveryController.currentView();
    expect(currentView.candidates.map(entry => ({
      providerId: entry.providerId, ordinal: entry.ordinal, role: entry.role,
    }))).toEqual([
      { providerId: restarted.getProviderIdentities()[0], ordinal: 0, role: 'primary' },
      { providerId: alphaId, ordinal: 1, role: 'fallback' },
    ]);
    expect(activated.providers.map(provider => provider.providerId))
      .toEqual([restarted.getProviderIdentities()[0], alphaId]);
    expect(activated.providers[0]).toEqual({
      providerId: restarted.getProviderIdentities()[0],
      operationalIdentity: currentView.candidates[0]!.operationalIdentity,
      status: 'available',
    });
    expect(activated.providers[1]).toEqual(oldProviders[0]);
    expect(activated.providers.some(provider => provider.providerId === betaId)).toBe(false);
    const retired = activated.configurationEvidence.retiredHealth.find(entry => entry.viewId === oldViewId);
    expect(retired?.providers).toEqual(oldProviders);
    expect(retired?.providers[0]?.operationalIdentity).toBe(oldProviders[0]!.operationalIdentity);
    expect(retired?.providers[1]?.operationalIdentity).toBe(oldProviders[1]!.operationalIdentity);
  });

  it('2265-I-3-direct load is read-only and same-configuration owners retire each prior view once', async () => {
    const f = await fixture();
    const original = f.makeOwner();
    await original.call(CALL);
    const before = f.read();
    const beforeRaw = fsNative.readFileSync(f.statePath, 'utf8');
    const oldViewId = before.configurationEvidence.activeViewId!;
    const runtime = internalsOf(original).providerRuntime;
    const directEvents: LLMEvent[] = [];
    const directStore = new LLMInstanceStateStore({
      mode: 'durable', fs: f.fs,
      providerIds: ['entry:22222222-2222-4222-8222-222222222222'],
      operationalIdentities: ['new-op'],
      connectionProviderIds: runtime.connectionProviderIds(),
      legacyProviderIds: runtime.legacyProviderIds(),
      events: { emit: event => { directEvents.push(event); } },
    });
    expect(directStore.load()).toEqual(before);
    expect(fsNative.readFileSync(f.statePath, 'utf8')).toBe(beforeRaw);
    expect(directEvents).toEqual([]);
    await original.close();

    const restarted = f.makeOwner();
    const firstActivation = f.read();
    const firstViewId = internalsOf(restarted).recoveryController.currentView().viewId;
    expect(firstActivation.revision).toBe(before.revision + 1);
    expect(firstViewId).not.toBe(oldViewId);
    expect(firstActivation.providers).toEqual(before.providers);
    expect(firstActivation.configurationEvidence.retiredHealth).toEqual([{
      viewId: oldViewId,
      retiredAtRevision: before.revision + 1,
      providers: before.providers,
    }]);
    await restarted.close();

    const sameConfiguration = f.makeOwner();
    const secondActivation = f.read();
    const secondViewId = internalsOf(sameConfiguration).recoveryController.currentView().viewId;
    expect(secondViewId).not.toBe(firstViewId);
    expect(secondActivation.revision).toBe(firstActivation.revision + 1);
    expect(secondActivation.providers).toEqual(firstActivation.providers);
    expect(secondActivation.configurationEvidence.retiredHealth).toEqual([
      {
        viewId: oldViewId,
        retiredAtRevision: before.revision + 1,
        providers: before.providers,
      },
      {
        viewId: firstViewId,
        retiredAtRevision: firstActivation.revision + 1,
        providers: firstActivation.providers,
      },
    ]);
  });
});


describe('Phase 2265 Step K admission-time replacement', () => {
  it('2265-K-1-public call replaces a binding invalidated by reload after constructor recovery', async () => {
    const f = await fixture();
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'step-k-ready' }] };
    const requestKey = requestKeyForCall(options);
    const original = f.makeOwner();
    const first = await admitted(original, requestKey, options);
    const originalBinding = structuredClone(
      f.read().configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId)!.binding,
    );
    await original.close();

    const restarted = f.makeOwner();
    restarted.reloadConfig(config('beta', f.fs));
    const replacementViewId = internalsOf(restarted).recoveryController.currentView().viewId;
    let consumed: BoundInvocation | undefined;
    const execute = internalsOf(restarted).invocationExecutor.call.bind(internalsOf(restarted).invocationExecutor);
    internalsOf(restarted).invocationExecutor.call = vi.fn(async input => {
      consumed = input.bound;
      return execute(input);
    });
    await expect(restarted.call(options)).resolves.toMatchObject(OK);

    expect(consumed).toBeDefined();
    expect(consumed!.view.viewId).toBe(replacementViewId);
    expect(consumed!.view.candidates[0]).toMatchObject({ name: 'beta' });
    const saved = f.read();
    const old = saved.configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId)!;
    expect(old.binding).toEqual(originalBinding);
    expect(old.terminal).toMatchObject({ outcome: 'replaced' });
    expect(saved.configurationEvidence.facts.filter(fact =>
      fact.invocationId === first.invocationId && fact.kind === 'replaced')).toEqual([
      expect.objectContaining({ payload: { reason: 'configuration_unavailable' } }),
    ]);
    const replacements = saved.configurationEvidence.invocations.filter(entry =>
      entry.predecessor?.invocationId === first.invocationId
      && entry.predecessor.attemptId === first.attemptId);
    expect(replacements).toHaveLength(1);
    expect(replacements[0]).toMatchObject({
      invocationId: expect.not.stringMatching(first.invocationId),
      attemptId: expect.not.stringMatching(first.attemptId),
      binding: { kind: 'bound', viewId: replacementViewId },
      predecessor: {
        invocationId: first.invocationId,
        attemptId: first.attemptId,
        reason: 'configuration_unavailable',
      },
      terminal: { outcome: 'completed' },
    });
  });

  // @verifies LLMOrchestrator-RESTART
  it('2265-K-3-matching control still resumes the original identity and view without reload', async () => {
    const f = await fixture();
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'step-k-control' }] };
    const original = f.makeOwner();
    const first = await admitted(original, requestKeyForCall(options), options);
    await original.close();

    const restarted = f.makeOwner();
    await expect(restarted.call(options)).resolves.toMatchObject(OK);
    const request = f.fetchMock.mock.calls.at(-1)!;
    expect(String(request[0])).toContain('alpha.test');
    expect(new Headers(request[1]?.headers as HeadersInit).get('authorization')).toBe('Bearer key-alpha');
    expect(JSON.parse(String(request[1]?.body))).toMatchObject({ model: 'gpt-4o-mini' });
    const saved = f.read();
    expect(saved.configurationEvidence.invocations).toHaveLength(1);
    expect(saved.configurationEvidence.invocations[0]).toMatchObject({
      invocationId: first.invocationId,
      attemptId: first.attemptId,
      binding: { kind: 'bound', viewId: first.view.viewId },
      terminal: { outcome: 'completed' },
    });
    expect(saved.configurationEvidence.facts.filter(fact => fact.kind === 'replaced')).toEqual([]);
  });

  it('2265-K-3-repeated reload and facts replace and authorize only once without cross-key predecessor links', async () => {
    const f = await fixture();
    const options: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-k-repeat' }],
      recoveryFacts: {
        interventionIds: ['step-k-intervention'],
        configurationRevision: 'step-k-config',
        startupId: 'step-k-startup',
      },
    };
    const requestKey = requestKeyForCall(options);
    const original = f.makeOwner();
    const first = await admitted(original, requestKey, options);
    await original.close();

    const restarted = f.makeOwner();
    restarted.reloadConfig(config('beta', f.fs));
    restarted.reloadConfig(config('gamma', f.fs));
    await expect(restarted.call(options)).resolves.toMatchObject(OK);
    const afterReplacement = f.read();
    const batches = afterReplacement.recovery.acceptedFactBatches ?? [];
    expect(batches).toHaveLength(1);
    expect(afterReplacement.configurationEvidence.facts.filter(fact =>
      fact.invocationId === first.invocationId && fact.kind === 'replaced')).toHaveLength(1);
    expect(afterReplacement.recovery.acceptedInterventions).toEqual(['step-k-intervention']);
    expect(afterReplacement.recovery.acceptedConfigRevisions).toEqual(['step-k-config']);
    expect(afterReplacement.recovery.lastStartupProbeId).toBe('step-k-startup');

    await expect(restarted.call(options)).resolves.toMatchObject(OK);
    expect(f.read().recovery.acceptedFactBatches).toEqual(batches);
    const otherOptions: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-k-other-request' }],
      recoveryFacts: options.recoveryFacts,
    };
    await expect(restarted.call(otherOptions)).resolves.toMatchObject(OK);
    const saved = f.read();
    expect(saved.recovery.acceptedFactBatches).toEqual(batches);
    expect(saved.configurationEvidence.facts.filter(fact =>
      fact.invocationId === first.invocationId && fact.kind === 'replaced')).toHaveLength(1);
    expect(saved.configurationEvidence.invocations.filter(entry =>
      entry.predecessor?.invocationId === first.invocationId)).toHaveLength(1);
    const other = saved.configurationEvidence.invocations.find(entry =>
      entry.admission.requestKey === requestKeyForCall(otherOptions))!;
    expect(other.predecessor).toBeUndefined();
  });

  it('2265-K-3-multiple matching restart records still refuse to guess before replacement', async () => {
    const f = await fixture();
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'step-k-ambiguous' }] };
    const requestKey = requestKeyForCall(options);
    const original = f.makeOwner();
    await admitted(original, requestKey, options);
    await admitted(original, requestKey, options);
    await original.close();

    const restarted = f.makeOwner();
    restarted.reloadConfig(config('beta', f.fs));
    const before = f.read();
    await expect(restarted.call(options)).rejects.toThrow(/multiple restart invocations match requestKey/);
    expect(f.read()).toEqual(before);
    expect(f.read().configurationEvidence.facts.filter(fact => fact.kind === 'replaced')).toEqual([]);
  });
});


describe('Phase 2265 Step L committed recovery qualification', () => {
  it('2265-L-1-real waiting candidate consumes the same committed admission returned to the owner', async () => {
    const f = await fixture();
    const originalOptions: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-l-original' }],
      hardTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
    };
    const healthOptions: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-l-health' }],
      hardTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
    };
    const actualCandidateCalls: string[] = [];
    let originalCandidateId = '';
    let releaseProvider!: () => void;
    let providerStarted!: () => void;
    const release = new Promise<void>(resolve => { releaseProvider = resolve; });
    const started = new Promise<void>(resolve => { providerStarted = resolve; });
    f.fetchMock.mockImplementation(async (_input: string | URL | Request, init?: { body?: unknown }) => {
      actualCandidateCalls.push(originalCandidateId);
      if (String(init?.body).includes('step-l-health')) {
        return new Response(JSON.stringify({ error: { message: 'step-l transient health failure' } }), {
          status: 503, headers: { 'content-type': 'application/json' },
        });
      }
      providerStarted();
      await release;
      return success();
    });
    const makeOwner = () => {
      const owner = new LLMOrchestratorImpl({
        primary: candidate('step-l', { model: 'model-step-l' }),
        maxAttempts: 2,
        retryDelayMs: BINDING_RESTART_RETRY_DELAY_MS,
        events: { emit: () => {} },
        providerFactory,
        lifecycle: { mode: 'durable', fs: f.fs },
      });
      owners.push(owner);
      return owner;
    };

    let owner = makeOwner();
    originalCandidateId = owner.getProviderIdentities()[0]!;
    const first = await admitted(owner, requestKeyForCall(originalOptions), originalOptions);
    expect(first.admission).toEqual({ probeOnly: false, allowBreakerProbe: false });

    await expect(owner.call(healthOptions)).rejects.toThrow();
    const waiting = f.read();
    const waitingProvider = waiting.providers.find(provider => provider.providerId === originalCandidateId)!;
    expect(waitingProvider).toMatchObject({ status: 'waiting', retryAt: expect.any(Number) });
    expect(waitingProvider.retryAt!).toBeGreaterThan(Date.now());
    expect(waiting.configurationEvidence.invocations.find(entry =>
      entry.admission.requestKey === requestKeyForCall(healthOptions))?.binding)
      .toMatchObject({ kind: 'bound', viewId: first.view.viewId });
    await owner.close();

    owner = makeOwner();
    actualCandidateCalls.length = 0;
    const recoveredOptions: LLMCallOptions = {
      ...originalOptions,
      recoveryFacts: { interventionIds: ['step-l-intervention'] },
    };
    const begin = vi.spyOn(internalsOf(owner).recoveryController, 'beginBound');
    const pending = owner.call(recoveredOptions);
    await started;

    const returned = await begin.mock.results[0]!.value;
    if (returned.kind !== 'admitted') throw new Error('expected resumed admission');
    const committed = f.read();
    const storedBinding = committed.configurationEvidence.invocations.find(entry =>
      entry.invocationId === first.invocationId && entry.attemptId === first.attemptId)!;
    const activeInvocation = committed.recovery.invocations.find(entry =>
      entry.invocationId === first.invocationId && entry.attemptId === first.attemptId)!;
    expect(storedBinding.admission.allowBreakerProbe).toBe(true);
    expect(activeInvocation.allowBreakerProbe).toBe(true);
    expect(returned.bound.admission).toEqual({
      probeOnly: storedBinding.admission.probeOnly,
      allowBreakerProbe: storedBinding.admission.allowBreakerProbe,
    });
    expect(activeInvocation.allowBreakerProbe).toBe(returned.bound.admission.allowBreakerProbe);
    expect(actualCandidateCalls).toEqual([originalCandidateId]);
    expect(returned.bound).toMatchObject({
      invocationId: first.invocationId,
      attemptId: first.attemptId,
      view: { viewId: first.view.viewId },
    });
    expect(returned.bound.view).toEqual(first.view);
    expect(returned.bound.effective).toEqual(first.effective);
    expect(committed.recovery.acceptedFactBatches).toEqual([
      expect.objectContaining({
        interventionIds: ['step-l-intervention'],
        invocationId: first.invocationId,
        attemptId: first.attemptId,
      }),
    ]);

    releaseProvider();
    await expect(pending).resolves.toMatchObject(OK);
    expect(actualCandidateCalls).toEqual([originalCandidateId]);
  });
});
