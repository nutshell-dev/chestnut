import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type { BoundInvocation } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import type { LLMCallOptions, LLMEvent, LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { LLM_INSTANCE_STATE_FILE, type LLMInstanceStateV5 } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { requestKeyForCall } from '../../../src/foundation/llm-orchestrator/recovery.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  connection,
  durableProviderCandidate,
  legacyProviderFactory,
} from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';

type LLMProvider = llmProviderCall.LLMProvider;
type LLMResponse = llmProviderCall.LLMResponse;

const OK: LLMResponse = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
/** Distinct policy fixtures prove that admission retains the complete bound budget. */
const ADMISSION_RETRY_DELAY_MS = 17;
const ADMISSION_HARD_TIMEOUT_MS = 9_000;
const CALL = { messages: [{ role: 'user' as const, content: 'bound' }], hardTimeoutMs: ADMISSION_HARD_TIMEOUT_MS };
const STEP_L_OWNER_HARD_TIMEOUT_MS = 30_000;
const STEP_L_RELOAD_OWNER_HARD_TIMEOUT_MS = 1;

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
    retryDelayMs: ADMISSION_RETRY_DELAY_MS,
    events: { emit: event => { events.push(event); } },
    providerFactory,
    lifecycle: { mode: 'ephemeral' },
  };
}

function ownerFor(config: LLMOrchestratorConfig): LLMOrchestratorImpl {
  return new LLMOrchestratorImpl({ ...config, lifecycle: { mode: 'ephemeral' } });
}

const durableDirs: string[] = [];
const durableOwners: LLMOrchestratorImpl[] = [];
afterEach(async () => {
  for (const owner of durableOwners.splice(0)) await owner.close();
  for (const dir of durableDirs.splice(0)) await cleanupTempDir(dir);
});

async function durableFixture(observe: (event: LLMEvent) => void = () => {}) {
  const dir = await createTrackedTempDir('bound-admission-step-k-');
  durableDirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
  const adapters = new Map(['alpha', 'beta', 'gamma'].map(name => [name, adapter(name)]));
  const configFor = (name: string): LLMOrchestratorConfig => ({
    ...config(name),
    events: { emit: observe },
    providerFactory: legacyProviderFactory(input => adapters.get(input.providerId ?? name) ?? adapter(input.providerId ?? name)),
    lifecycle: { mode: 'durable', fs },
  });
  const makeOwner = (name = 'alpha') => {
    const owner = new LLMOrchestratorImpl(configFor(name));
    durableOwners.push(owner);
    return owner;
  };
  const read = () => JSON.parse(fsNative.readFileSync(statePath, 'utf8')) as LLMInstanceStateV5;
  return { configFor, makeOwner, read };
}

async function prepareDurableInvalidation(
  f: Awaited<ReturnType<typeof durableFixture>>,
  owner: LLMOrchestratorImpl,
  options: LLMCallOptions,
) {
  const admission = await internalsOf(owner).recoveryController.beginBound({
    requestKey: requestKeyForCall(options),
    facts: { interventionIds: [] },
    options,
  });
  if (admission.kind !== 'admitted') throw new Error('expected initial admission');
  await owner.close();
  const restarted = f.makeOwner();
  restarted.reloadConfig(f.configFor('beta'));
  return { first: admission.bound, restarted };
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
    expect(consumed!.effective).toMatchObject({
      maxAttempts: 3,
      retryDelayMs: ADMISSION_RETRY_DELAY_MS,
      hardTimeoutMs: ADMISSION_HARD_TIMEOUT_MS,
    });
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


describe('Phase 2265 Step K committed admission observation', () => {
  it('2265-K-4-admission reload reentry keeps returned and persisted replacement identity on the admitted view', async () => {
    let owner!: LLMOrchestratorImpl;
    let reloadOnReplacement = false;
    let originalInvocationId = '';
    const f = await durableFixture(event => {
      if (reloadOnReplacement && event.type === 'recovery_attempt_admitted'
        && event.invocationId !== originalInvocationId) {
        owner.reloadConfig(f.configFor('gamma'));
      }
    });
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'step-k-admission-reload' }] };
    owner = f.makeOwner();
    const { first, restarted } = await prepareDurableInvalidation(f, owner, options);
    owner = restarted;
    originalInvocationId = first.invocationId;
    const replacementViewId = internalsOf(owner).recoveryController.currentView().viewId;
    let consumed: BoundInvocation | undefined;
    const execute = internalsOf(owner).invocationExecutor.call.bind(internalsOf(owner).invocationExecutor);
    internalsOf(owner).invocationExecutor.call = vi.fn(async input => {
      consumed = input.bound;
      return execute(input);
    });
    reloadOnReplacement = true;

    await expect(owner.call(options)).resolves.toBe(OK);
    const laterViewId = internalsOf(owner).recoveryController.currentView().viewId;
    expect(laterViewId).not.toBe(replacementViewId);
    expect(consumed).toBeDefined();
    expect(consumed!.invocationId).not.toBe(first.invocationId);
    expect(consumed!.attemptId).not.toBe(first.attemptId);
    expect(consumed!.view.viewId).toBe(replacementViewId);
    expect(consumed!.view.candidates[0]).toMatchObject({ name: 'beta', model: 'model-beta' });

    const saved = f.read();
    expect(saved.configurationEvidence.activeViewId).toBe(laterViewId);
    expect(saved.configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId))
      .toMatchObject({
        binding: { kind: 'bound', viewId: first.view.viewId },
        terminal: { outcome: 'replaced' },
      });
    const persisted = saved.configurationEvidence.invocations.find(entry =>
      entry.invocationId === consumed!.invocationId)!;
    expect(persisted).toMatchObject({
      attemptId: consumed!.attemptId,
      binding: { kind: 'bound', viewId: replacementViewId },
      predecessor: {
        invocationId: first.invocationId,
        attemptId: first.attemptId,
        reason: 'configuration_unavailable',
      },
      terminal: { outcome: 'completed' },
    });
  });

  it('2265-K-4-admission notification failure does not roll back replacement or publish a provider request', async () => {
    const notificationError = new Error('step-k admission observer failed');
    let throwOnAdmission = false;
    const f = await durableFixture(event => {
      if (throwOnAdmission && event.type === 'recovery_attempt_admitted') throw notificationError;
    });
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'step-k-notification-failure' }] };
    const original = f.makeOwner();
    const { first, restarted } = await prepareDurableInvalidation(f, original, options);
    const execute = vi.spyOn(internalsOf(restarted).invocationExecutor, 'call');
    throwOnAdmission = true;

    await expect(restarted.call(options)).rejects.toBe(notificationError);
    expect(execute).not.toHaveBeenCalled();
    const saved = f.read();
    expect(saved.configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId))
      .toMatchObject({
        binding: { kind: 'bound', viewId: first.view.viewId },
        terminal: { outcome: 'replaced' },
      });
    const replacements = saved.configurationEvidence.invocations.filter(entry =>
      entry.predecessor?.invocationId === first.invocationId
      && entry.predecessor.attemptId === first.attemptId);
    expect(replacements).toHaveLength(1);
    expect(replacements[0]).toMatchObject({
      invocationId: expect.any(String),
      attemptId: expect.any(String),
      binding: { kind: 'bound', viewId: internalsOf(restarted).recoveryController.currentView().viewId },
    });
    expect(replacements[0]).not.toHaveProperty('terminal');
    expect(replacements[0]!.invocationId).not.toBe(first.invocationId);
    expect(saved.recovery.invocations).toEqual([
      expect.objectContaining({
        invocationId: replacements[0]!.invocationId,
        attemptId: replacements[0]!.attemptId,
        started: false,
      }),
    ]);
    expect(saved.configurationEvidence.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        invocationId: replacements[0]!.invocationId,
        kind: 'publication_failure',
        payload: expect.objectContaining({ eventType: 'recovery_attempt_admitted' }),
      }),
    ]));
  });
});


describe('Phase 2265 Step L recovery publication reentry', () => {
  it.each(['recovery_facts_accepted', 'recovery_attempt_admitted'] as const)(
    '2265-L-3-%s reload returns the committed original view with merged qualification',
    async eventType => {
      let owner!: LLMOrchestratorImpl;
      let reloadOnRecovery = false;
      let originalInvocationId = '';
      const f = await durableFixture(event => {
        if (reloadOnRecovery && event.type === eventType
          && 'invocationId' in event && event.invocationId === originalInvocationId) {
          owner.reloadConfig(f.configFor('beta'));
        }
      });
      const options: LLMCallOptions = {
        messages: [{ role: 'user', content: `step-l-${eventType}` }],
        hardTimeoutMs: STEP_L_OWNER_HARD_TIMEOUT_MS,
      };
      owner = f.makeOwner();
      const initial = await internalsOf(owner).recoveryController.beginBound({
        requestKey: requestKeyForCall(options), facts: { interventionIds: [] }, options,
      });
      if (initial.kind !== 'admitted') throw new Error('expected initial admission');
      const first = initial.bound;
      internalsOf(owner).recoveryController.noteFailure({
        kind: 'management', view: internalsOf(owner).recoveryController.currentView(),
      }, [{
        providerId: owner.getProviderIdentities()[0]!, errorClass: 'transient',
        message: 'step-l waiting before reentry', occurredAtMs: Date.now(),
      }]);
      await owner.close();

      owner = f.makeOwner();
      originalInvocationId = first.invocationId;
      reloadOnRecovery = true;
      const returned = await internalsOf(owner).recoveryController.beginBound({
        requestKey: requestKeyForCall(options),
        facts: { interventionIds: ['step-l-reentry'] },
        options: { ...options, hardTimeoutMs: STEP_L_RELOAD_OWNER_HARD_TIMEOUT_MS },
      });
      if (returned.kind !== 'admitted') throw new Error('expected resumed admission');

      const laterViewId = internalsOf(owner).recoveryController.currentView().viewId;
      expect(laterViewId).not.toBe(first.view.viewId);
      expect(returned.bound.invocationId).toBe(first.invocationId);
      expect(returned.bound.attemptId).toBe(first.attemptId);
      expect(returned.bound.view).toEqual(first.view);
      expect(returned.bound.view.candidates[0]).toMatchObject({ name: 'alpha', model: 'model-alpha' });
      expect(returned.bound.effective).toEqual(first.effective);
      expect(returned.bound.admission).toEqual({ probeOnly: false, allowBreakerProbe: true });
      const saved = f.read();
      const stored = saved.configurationEvidence.invocations.find(entry =>
        entry.invocationId === first.invocationId && entry.attemptId === first.attemptId)!;
      expect(stored.binding).toMatchObject({ kind: 'bound', viewId: first.view.viewId });
      expect(stored.admission.allowBreakerProbe).toBe(true);
      expect(saved.recovery.invocations[0]).toMatchObject({
        invocationId: first.invocationId, attemptId: first.attemptId, allowBreakerProbe: true,
      });
    },
  );
});
