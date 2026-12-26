import { getClawConfigPath, getChestnutRoot, withTestRootConfigHost } from '../helpers/instance-root.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import { assemble, createRootConfig, type Instances } from '../../src/assembly/index.js';
import {
  loadClawConfig,
  saveClawConfig,
} from '../../src/assembly/config/config-load.js';
import type { ClawConfig } from '../../src/assembly/config/compose-config.js';
import { LLM_REQUEST_BLOCKED_STATE_FILE } from '../../src/core/event-loop/constants.js';
import type {
  LLMRequestBlockedState,
  LLMRequestGateDecision,
  LlmGateReleaseBaseline,
} from '../../src/core/event-loop/types.js';
import {
  createAuthenticationCapability,
  createLLMApplicationStore,
  createLLMConfiguration,
  createLLMConfigurationDocumentStore,
  snapshotLLMConfig,
  type LLMConfigSnapshot,
  type SharedLLMInput,
} from '../../src/core/llm-configuration/index.js';
import { createAuthenticationSetup } from '../../src/core/llm-configuration/setup.js';
import { RELOAD_LLM_CONFIG_MESSAGE_TYPE } from '../../src/core/runtime/inbox-message-types.js';

import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type {
  DurableLLMOrchestratorOwner,
  DurableOrchestratorConfig,
  LLMOrchestratorConfig,
} from '../../src/foundation/llm-orchestrator/index.js';
import {
  loadLLMInstanceState,
  type InvocationBindingRecord,
  type LLMInstanceStateV5,
  type RecordedView,
} from '../../src/foundation/llm-orchestrator/instance-state.js';
import type {
  llmProviderCall,
  llmProviderModelMeasurement,
} from '../../src/foundation/llm-provider/index.js';
import {
  AUDIT_FILE,
  createAuditReader,
  type AuditRecord,
} from '../../src/foundation/audit/index.js';
import { readAll, STREAM_FILE } from '../../src/foundation/stream/index.js';
import { writeInboxAsync } from '../../src/foundation/messaging/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';
import { SUBAGENT_SHORT_TIMEOUT_MS } from '../helpers/test-timeouts.js';

const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });
const CLAW_ID = 'phase2267-step-d';
const CREDENTIAL_REF = 'PHASE2267_STEP_D_KEY';
const INITIAL_SECRET = 'phase2267-secret-one';
const ROTATED_SECRET = 'phase2267-secret-two';
const INITIAL_TEMPERATURE = 0.125;
const CHANGED_TEMPERATURE = 0.375;

type ProviderInput = llmProviderCall.ProviderInput;
type ProviderDescriptor = llmProviderCall.ProviderDescriptor;
type ProviderCallOptions = llmProviderCall.LLMCallOptions;
type InputMeasurementObservation = llmProviderModelMeasurement.InputMeasurementObservation;
type CallFailure = 'transient' | 'rate_limit';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

interface BoundCallControl {
  readonly oldMarker: string;
  readonly newMarker: string;
  readonly oldPrimaryProviderId: string;
  readonly newPrimaryProviderId: string;
  readonly oldPrimaryReached: Deferred;
  readonly oldPrimaryRelease: Deferred;
}

interface ProviderReceipt {
  readonly input: ProviderInput;
  readonly descriptor: ProviderDescriptor;
}

interface CallReceipt extends ProviderReceipt {
  readonly options: ProviderCallOptions;
  readonly marker: string;
  readonly requestId?: string;
}

const state = vi.hoisted(() => ({
  owners: [] as DurableLLMOrchestratorOwner[],
  initialConfigs: [] as DurableOrchestratorConfig[],
  reloadAttempts: [] as DurableOrchestratorConfig[],
  reloadSuccesses: [] as DurableOrchestratorConfig[],
  providerInputs: [] as ProviderInput[],
  providerReceipts: [] as ProviderReceipt[],
  callRecords: [] as ProviderCallOptions[],
  callReceipts: [] as CallReceipt[],
  callFailures: [] as CallFailure[],
  boundCall: null as BoundCallControl | null,
  failPrepare: false,
}));

function messageMarker(options: ProviderCallOptions): string {
  const content = options.messages[0]?.content;
  return typeof content === 'string' ? content : '';
}

// Keep the real owner and its reload transaction. The wrapper only retains test receipts.
vi.mock('../../src/foundation/llm-orchestrator/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/llm-orchestrator/index.js')>();
  return {
    ...actual,
    createDurableLLMOrchestrator: (config: Parameters<typeof actual.createDurableLLMOrchestrator>[0]) => {
      state.initialConfigs.push(config);
      const owner = actual.createDurableLLMOrchestrator(config);
      const reload = owner.reloadConfig.bind(owner);
      Object.defineProperty(owner, 'reloadConfig', {
        value: (next: DurableOrchestratorConfig) => {
          state.reloadAttempts.push(next);
          reload(next);
          state.reloadSuccesses.push(next);
        },
      });
      state.owners.push(owner);
      return owner;
    },
  };
});

// The sole production replacement is the L1 network adapter. Descriptors and input
// metering still come from the real L1 factory; no L2/Runtime/Assembly code is faked.
vi.mock('../../src/foundation/llm-provider/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/llm-provider/index.js')>();
  const wrapProviderHandle = (
    input: ProviderInput,
    real: ReturnType<typeof actual.llmProviderCall.createProviderFromInput>,
  ): ReturnType<typeof actual.llmProviderCall.createProviderFromInput> => {
    const providerInput = {
      ...input,
      authentication: { ...input.authentication },
    };
    state.providerInputs.push(providerInput);
    if (state.failPrepare) throw new Error('phase2267 injected L2 prepare rejection');
    const descriptor = actual.llmProviderCall.describeProviderInput(input);
    state.providerReceipts.push({ input: providerInput, descriptor });
    let latestMeter: llmProviderModelMeasurement.ModelInputMeter | undefined;
    const provider: llmProviderCall.LLMProvider = {
      name: real.provider.name,
      model: real.provider.model,
      prepareInputMeter: async options => {
        latestMeter = await real.provider.prepareInputMeter(options);
        return latestMeter;
      },
      call: async (options) => {
        state.callRecords.push(options);
        const marker = messageMarker(options);
        const bound = state.boundCall;
        const boundMarker = bound && (marker === bound.oldMarker || marker === bound.newMarker)
          ? marker
          : undefined;
        const role = boundMarker === undefined
          ? undefined
          : descriptor.providerId === bound.oldPrimaryProviderId
            ? 'old-primary'
            : descriptor.providerId === bound.newPrimaryProviderId
              ? 'new-primary'
              : boundMarker === bound.oldMarker ? 'old-fallback' : 'new-fallback';
        const requestId = role === undefined ? undefined : `phase2267-${role}-request`;
        state.callReceipts.push({ input: providerInput, descriptor, options, marker, ...(requestId ? { requestId } : {}) });

        let measurement: llmProviderModelMeasurement.InputMeasurement | undefined;
        if (requestId !== undefined) {
          if (!latestMeter) throw new Error('phase2267 S6 provider call missing its real L1 meter');
          measurement = latestMeter.measure(options);
          options.onInputMeasurement?.({
            kind: 'prepared', requestId, provider: real.provider.name, model: real.provider.model,
            descriptor: latestMeter.descriptor, measurement,
            inputHash: 'e'.repeat(64), inputSource: 'unlinked',
          });
        }

        let failure = state.callFailures.shift();
        if (role === 'old-primary') {
          if (!bound) throw new Error('phase2267 S6 old primary missing its gate control');
          bound.oldPrimaryReached.resolve();
          await bound.oldPrimaryRelease.promise;
          failure = 'transient';
        } else if (role === 'new-primary') {
          failure = 'transient';
        } else if (role !== undefined) {
          failure = undefined;
        }
        if (failure === 'transient' || failure === 'rate_limit') {
          if (requestId !== undefined && latestMeter && measurement) {
            options.onInputMeasurement?.({
              kind: 'failed', requestId, provider: real.provider.name, model: real.provider.model,
              descriptorRevision: latestMeter.descriptor.revision,
              inputHash: 'e'.repeat(64), inputSource: 'unlinked', measurement,
              reason: 'phase2267 controlled provider failure',
            });
          }
          if (failure === 'transient') {
            throw new actual.llmProviderCall.LLMNetworkError(descriptor.providerId, new Error('fixture offline'));
          }
          throw new actual.llmProviderCall.LLMRateLimitError(descriptor.providerId);
        }
        if (requestId !== undefined && latestMeter && measurement) {
          options.onInputMeasurement?.({
            kind: 'completed', requestId, provider: real.provider.name, model: real.provider.model,
            descriptorRevision: latestMeter.descriptor.revision,
            inputHash: 'e'.repeat(64), inputSource: 'unlinked', measurement,
            reconciliation: 'no_usage',
          });
        }
        return {
          content: [{ type: 'text', text: boundMarker ? `phase2267-${role}-ok` : 'phase2267-ok' }],
          stop_reason: 'end_turn',
        };
      },
    };
    return { provider, descriptor };
  };
  return {
    ...actual,
    llmProviderCall: {
      ...actual.llmProviderCall,
      createProviderFromInput: (input: ProviderInput) =>
        wrapProviderHandle(input, actual.llmProviderCall.createProviderFromInput(input)),
    },
    llmProviderCredentialRuntime: {
      ...actual.llmProviderCredentialRuntime,
      createProviderInputFactory: (
        ...args: Parameters<typeof actual.llmProviderCredentialRuntime.createProviderInputFactory>
      ) => {
        const ownerFactory = actual.llmProviderCredentialRuntime.createProviderInputFactory(...args);
        return {
          create: (input: ProviderInput) => wrapProviderHandle(input, ownerFactory.create(input)),
        };
      },
    },
  };
});

function provider(label: string): NonNullable<SharedLLMInput['primary']> {
  return {
    provider_id: 'custom:openai',
    api_format: 'openai',
    auth_profile: 'api_key',
    api_key: `\${${CREDENTIAL_REF}}`,
    model: 'phase2267-model',
    label,
    base_url: 'https://phase2267.example.test/v1',
    temperature: INITIAL_TEMPERATURE,
    timeout_ms: SUBAGENT_SHORT_TIMEOUT_MS,
  };
}

function sharedSource(dualFallback = false): SharedLLMInput {
  return {
    primary: provider('shared-primary'),
    ...(dualFallback
      ? { fallbacks: [provider('fallback-b'), provider('fallback-c')] }
      : {}),
    retry_attempts: 1,
    retry_delay_ms: 0,
  };
}

function clawSource(override: boolean): ClawConfig {
  return {
    name: CLAW_ID,
    tool_profile: 'full',
    max_steps: 2,
    max_concurrent_tasks: 1,
    ...(override ? { llm: { primary: provider('claw-primary') } } : {}),
  };
}

interface Fixture {
  readonly clawDir: string;
  readonly clawPath: string;
  readonly instances: Instances;
  readonly owner: LLMOrchestratorOwner;
  readonly store: ReturnType<typeof createLLMConfigurationDocumentStore>;
  readonly applications: ReturnType<typeof createLLMApplicationStore>;
  readonly authentication: ReturnType<typeof createAuthenticationSetup>;
  readonly notify: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const roots = new Set<string>();
const closers = new Set<() => Promise<void>>();

async function makeFixture(options: {
  dualFallback?: boolean;
  clawOverride?: boolean;
  initialShared?: SharedLLMInput;
} = {}): Promise<Fixture> {
  const root = await createTrackedTempDir('phase2267-assembly-apply-');
  roots.add(root);
  vi.stubEnv('CHESTNUT_ROOT', root);
  vi.stubEnv(CREDENTIAL_REF, undefined);
  const authentication = createAuthenticationSetup({ fsFactory, env: {}, get chestnutRoot(): string { return getChestnutRoot(); } });
  await authentication.set(CREDENTIAL_REF, INITIAL_SECRET);

  const rootConfig = createRootConfig(withTestRootConfigHost({ fsFactory }));
  rootConfig.saveGlobalExclusive({
    version: '1',
    llm: options.initialShared ?? sharedSource(options.dualFallback ?? false),
  });
  const globalConfig = rootConfig.loadGlobal();
  const store = createLLMConfigurationDocumentStore({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } });
  await store.ensureEntryIds();

  const clawPath = getClawConfigPath(CLAW_ID);
  const clawDir = path.dirname(clawPath);
  const persisted = saveClawConfig(
    { fsFactory },
    clawPath,
    clawSource(options.clawOverride ?? true),
  );
  expect(persisted.kind).toBe('durable');
  const clawConfig = loadClawConfig(withTestRootConfigHost({ fsFactory }), clawPath);
  if (!clawConfig) throw new Error('fixture claw config was not persisted');

  const instances = await assemble({
    identity: 'claw',
    clawId: CLAW_ID,
    clawDir,
    globalConfig,
    clawConfig,
  });
  await instances.runtime.initialize();
  const owner = state.owners.at(-1);
  if (!owner) throw new Error('real L2 owner was not captured');
  let messageSequence = 0;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await instances.dispose('phase2267-test-finally');
    } finally {
      closers.delete(close);
    }
  };
  closers.add(close);
  return {
    clawDir,
    clawPath,
    instances,
    owner,
    store,
    applications: createLLMApplicationStore({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } }),
    authentication,
    notify: async () => {
      messageSequence += 1;
      await writeInboxAsync(fsFactory(clawDir), clawDir, {
        id: `phase2267-reload-${messageSequence}`,
        type: RELOAD_LLM_CONFIG_MESSAGE_TYPE,
        from: 'phase2267-test',
        to: CLAW_ID,
        content: store.readRevision().id,
        priority: 'high',
        timestamp: new Date().toISOString(),
      }, instances.auditWriter);
    },
    close,
  };
}

beforeEach(() => {
  state.owners.length = 0;
  state.initialConfigs.length = 0;
  state.reloadAttempts.length = 0;
  state.reloadSuccesses.length = 0;
  state.providerInputs.length = 0;
  state.providerReceipts.length = 0;
  state.callRecords.length = 0;
  state.callReceipts.length = 0;
  state.callFailures.length = 0;
  state.boundCall = null;
  state.failPrepare = false;
});

afterEach(async () => {
  state.boundCall?.oldPrimaryRelease.resolve();
  const errors: unknown[] = [];
  for (const close of [...closers]) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.unstubAllEnvs();
  for (const root of roots) {
    try { await cleanupTempDir(root); } catch (error) { errors.push(error); }
  }
  roots.clear();
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'phase2267 fixture cleanup failed');
});

function readClaw(fixture: Fixture): ClawConfig {
  const claw = loadClawConfig(withTestRootConfigHost({ fsFactory }), fixture.clawPath);
  if (!claw) throw new Error('claw config disappeared');
  return claw;
}

function currentSnapshot(fixture: Fixture): LLMConfigSnapshot {
  return snapshotLLMConfig(
    createLLMConfiguration({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } }).loadSnapshot(),
    readClaw(fixture),
    {
      clawId: CLAW_ID,
      credentials: createAuthenticationCapability({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } }),
    },
  );
}

function configuredCandidate(candidate: LLMOrchestratorConfig['primary']) {
  if (!('input' in candidate)) throw new Error('expected a configured durable candidate');
  return candidate;
}

function revisionOf(snapshot: LLMConfigSnapshot): string {
  expect(snapshot.applyIdentity).toMatch(/^[0-9a-f]{64}$/);
  return snapshot.applyIdentity.slice(0, 16);
}

function expectAppliedFact(fixture: Fixture, snapshot: LLMConfigSnapshot): void {
  expect(fixture.applications.read(CLAW_ID)).toMatchObject({
    claw_id: CLAW_ID,
    revision: snapshot.scope.workspaceRevision.toString(),
    identity: snapshot.operationalIdentity,
    outcome: 'applied',
    publish_pending: false,
    last_applied_revision: snapshot.scope.workspaceRevision.toString(),
    last_applied_identity: snapshot.operationalIdentity,
  });
}

async function applyAndDrain(fixture: Fixture, expected = currentSnapshot(fixture)) {
  await fixture.notify();
  const applied = await fixture.instances.runtime.consumePendingControls();
  expect(applied).toEqual({ consumed: 1, configRevision: revisionOf(expected) });
  expect((await fixture.instances.runtime.peekLlmGateFacts()).configurationRevision)
    .toBe(revisionOf(expected));
  expectAppliedFact(fixture, expected);

  const drained = await fixture.instances.runtime.drainInbox();
  expect(drained.count).toBe(0);
  expect(drained.addressedHandles).toEqual([]);
  expect(await fixture.instances.runtime.consumePendingControls()).toEqual({ consumed: 0 });
  return applied;
}

interface GateHarness {
  readonly statePath: string;
  readonly enter: (baseline: LlmGateReleaseBaseline, fingerprint: string) => Promise<void>;
  readonly check: () => Promise<LLMRequestGateDecision>;
}

function gateHarness(fixture: Fixture): GateHarness {
  const internals = fixture.instances.eventLoop as unknown as {
    _enterLlmRequestBlocked(state: LLMRequestBlockedState): Promise<void>;
    _checkLlmRequestGate(): Promise<LLMRequestGateDecision>;
  };
  const blockedState = (
    baseline: LlmGateReleaseBaseline,
    fingerprint: string,
  ): LLMRequestBlockedState => ({
    version: 2,
    reason: 'recovery_required',
    detail: 'phase2267 integration gate',
    requestFingerprint: fingerprint,
    blockedAt: new Date().toISOString(),
    releaseBaseline: structuredClone(baseline),
  });
  return {
    statePath: path.join(fixture.clawDir, 'status', LLM_REQUEST_BLOCKED_STATE_FILE),
    enter: async (baseline, fingerprint) => {
      await internals._enterLlmRequestBlocked(blockedState(baseline, fingerprint));
    },
    check: () => internals._checkLlmRequestGate(),
  };
}

function currentBaseline(fixture: Fixture): Promise<LlmGateReleaseBaseline> {
  return fixture.instances.runtime.peekLlmGateFacts();
}

async function saveClaw(fixture: Fixture, claw: ClawConfig): Promise<void> {
  // loadClawConfig resolves the workspace credential for runtime use. Persist the
  // original reference rather than accidentally writing that fixture secret back.
  const rawClaw: ClawConfig = {
    ...claw,
    ...(claw.llm?.primary !== undefined
      ? { llm: { primary: { ...claw.llm.primary, api_key: `\${${CREDENTIAL_REF}}` } } }
      : {}),
  };
  const result = saveClawConfig({ fsFactory }, fixture.clawPath, rawClaw);
  expect(result.kind).toBe('durable');
}

function candidateList(config: LLMOrchestratorConfig) {
  return [config.primary, ...(config.fallbacks ?? [])].map(configuredCandidate);
}

function loadedState(fixture: Fixture): LLMInstanceStateV5 {
  const loaded = loadLLMInstanceState(fsFactory(fixture.clawDir));
  expect(loaded.kind).toBe('ok');
  if (loaded.kind !== 'ok') throw new Error(`expected real V5 instance state, got ${loaded.kind}`);
  return loaded.state;
}

function bindingFor(state: LLMInstanceStateV5, invocationId: string): InvocationBindingRecord {
  const record = state.configurationEvidence.invocations.find(item => item.invocationId === invocationId);
  expect(record).toBeDefined();
  if (!record) throw new Error(`missing invocation binding ${invocationId}`);
  return record;
}

function viewFor(state: LLMInstanceStateV5, viewId: string): RecordedView {
  const view = state.configurationEvidence.views.find(item => item.viewId === viewId);
  expect(view).toBeDefined();
  if (!view) throw new Error(`missing configuration view ${viewId}`);
  return view;
}

function auditColumn(record: AuditRecord | undefined, name: string): string | undefined {
  return record?.cols.find(column => column.startsWith(`${name}=`))?.slice(name.length + 1);
}

function expectBoundEvidence(
  state: LLMInstanceStateV5,
  record: InvocationBindingRecord,
  view: RecordedView,
  requests: { readonly primary: string; readonly fallback: string },
  healthKind: 'active' | 'retired',
): void {
  expect(record).toMatchObject({
    binding: { kind: 'bound', viewId: view.viewId, effective: { maxAttempts: 1 } },
    terminal: { outcome: 'completed' },
  });
  const facts = state.configurationEvidence.facts.filter(fact => fact.invocationId === record.invocationId);
  expect(facts.every(fact => fact.viewId === view.viewId)).toBe(true);
  const prepared = facts.filter(fact => fact.kind === 'request_prepared');
  expect(prepared).toHaveLength(2);
  expect(prepared).toEqual(expect.arrayContaining([
    expect.objectContaining({
      attemptId: record.attemptId, viewId: view.viewId,
      providerAttemptId: `${record.attemptId}:request:${requests.primary}`, requestIds: [requests.primary],
      candidate: expect.objectContaining({ providerId: view.candidates[0]!.providerId }),
    }),
    expect.objectContaining({
      attemptId: record.attemptId, viewId: view.viewId,
      providerAttemptId: `${record.attemptId}:request:${requests.fallback}`, requestIds: [requests.fallback],
      candidate: expect.objectContaining({ providerId: view.candidates[1]!.providerId }),
    }),
  ]));
  expect(facts.filter(fact => fact.kind === 'failure')).toEqual([
    expect.objectContaining({
      viewId: view.viewId,
      candidate: expect.objectContaining({ providerId: view.candidates[0]!.providerId }),
      providerAttemptId: `${record.attemptId}:attempt:0`, attemptIndex: 0,
      payload: expect.objectContaining({ error: expect.objectContaining({ class: 'transient' }) }),
      healthTarget: { kind: healthKind },
    }),
  ]);
  expect(facts.filter(fact => fact.kind === 'success')).toEqual([
    expect.objectContaining({
      viewId: view.viewId,
      candidate: expect.objectContaining({ providerId: view.candidates[1]!.providerId }),
      providerAttemptId: `${record.attemptId}:attempt:1`, attemptIndex: 1,
      requestIds: [requests.fallback], healthTarget: { kind: healthKind },
    }),
  ]);
  expect(facts.filter(fact => fact.kind === 'selected')).toEqual([
    expect.objectContaining({
      viewId: view.viewId,
      candidate: expect.objectContaining({ providerId: view.candidates[1]!.providerId }),
      providerAttemptId: `${record.attemptId}:attempt:1`, attemptIndex: 1,
      requestIds: [requests.fallback], healthTarget: { kind: healthKind },
    }),
  ]);
  expect(facts.filter(fact => fact.kind === 'finished')).toEqual([
    expect.objectContaining({
      viewId: view.viewId, payload: { reason: 'completed' }, healthTarget: { kind: healthKind },
    }),
  ]);
}

function boundProvider(label: string, temperature: number, maxTokens: number) {
  return {
    ...provider(label),
    model: `phase2267-${label}-model`,
    base_url: `https://phase2267-${label}.example.test/v1`,
    temperature,
    max_tokens: maxTokens,
    timeout_ms: 30_000, // time-fixture: the deferred old primary must not time out while reload is applied.
  };
}

describe('Phase 2267 Steps D-E: real Assembly LLM configuration application', () => {
  it('S1: startup reread and replayed controls are idempotent and persist the real application fact', async () => {
    const fixture = await makeFixture();
    try {
      const initial = currentSnapshot(fixture);
      expect(fixture.store.readRevision().id).toBe(initial.scope.workspaceRevision.toString());
      expect(state.reloadAttempts).toHaveLength(0);
      expect(fixture.owner.getProviderIdentities()).toEqual([
        `entry:${configuredCandidate(state.initialConfigs[0]!.primary).entryId}`,
      ]);
      expectAppliedFact(fixture, initial);
      const before = await fixture.instances.runtime.peekLlmGateFacts();
      expect(before.configurationRevision).toBe(revisionOf(initial));

      await applyAndDrain(fixture, initial);
      await applyAndDrain(fixture, initial);

      expect(state.reloadAttempts).toHaveLength(0);
      expect(state.reloadSuccesses).toHaveLength(0);
      expect((await fixture.instances.runtime.peekLlmGateFacts()).configurationRevision)
        .toBe(before.configurationRevision);
      expectAppliedFact(fixture, initial);
    } finally {
      await fixture.close();
    }
  });

  it('S2: fixed shared revision with only a claw primary entry ID change reaches L2 and Runtime', async () => {
    const fixture = await makeFixture();
    try {
      const beforeSnapshot = currentSnapshot(fixture);
      const beforeFacts = await fixture.instances.runtime.peekLlmGateFacts();
      const beforeClaw = readClaw(fixture);
      const beforeShared = fixture.store.read();
      const oldEntryId = beforeClaw.llm?.primary?.entry_id;
      expect(oldEntryId).toMatch(/^[0-9a-f-]{36}$/);
      const oldProviderId = `entry:${oldEntryId}`;
      expect(beforeFacts.providerHealth.map(provider => provider.providerId)).toContain(oldProviderId);
      const savedRevision = fixture.store.readRevision().id;
      const nextEntryId = randomUUID();
      const nextClaw: ClawConfig = {
        ...beforeClaw,
        llm: { primary: { ...beforeClaw.llm!.primary!, entry_id: nextEntryId } },
      };
      await saveClaw(fixture, nextClaw);

      expect(fixture.store.readRevision().id).toBe(savedRevision);
      expect(fixture.store.read()).toEqual(beforeShared);
      const persisted = readClaw(fixture);
      expect(persisted).toEqual(nextClaw);
      expect({ ...persisted.llm!.primary!, entry_id: oldEntryId })
        .toEqual(beforeClaw.llm!.primary!);

      const afterSnapshot = currentSnapshot(fixture);
      expect(afterSnapshot.operationalIdentity).toBe(beforeSnapshot.operationalIdentity);
      expect(afterSnapshot.applyIdentity).not.toBe(beforeSnapshot.applyIdentity);
      const beforeL1Input = state.providerInputs.at(-1);
      const applied = await applyAndDrain(fixture, afterSnapshot);
      const afterFacts = await fixture.instances.runtime.peekLlmGateFacts();

      expect(afterFacts.configurationRevision).toBe(applied.configRevision);
      expect(afterFacts.configurationRevision).not.toBe(beforeFacts.configurationRevision);
      expect(afterFacts.providerHealth.map(provider => provider.providerId))
        .toEqual([`entry:${nextEntryId}`]);
      expect(afterFacts.providerHealth.map(provider => provider.providerId)).not.toContain(oldProviderId);
      expect(state.reloadSuccesses).toHaveLength(1);
      const reloaded = configuredCandidate(state.reloadSuccesses[0]!.primary);
      expect(reloaded.entryId).toBe(nextEntryId);
      expect(reloaded.input).toEqual(beforeL1Input);
      expect(reloaded.callDefaults).toEqual(configuredCandidate(state.initialConfigs[0]!.primary).callDefaults);
      expect(reloaded.displayName).toBe('claw-primary');
      expectAppliedFact(fixture, afterSnapshot);
      expect(fixture.applications.read(CLAW_ID)?.identity)
        .toBe(beforeSnapshot.operationalIdentity);
    } finally {
      await fixture.close();
    }
  });

  it('S3: same-connection fallback reorder preserves active order and health by persistent entry ID', async () => {
    const fixture = await makeFixture({ dualFallback: true, clawOverride: false });
    try {
      const beforeCandidates = candidateList(state.initialConfigs[0]!);
      expect(new Set(beforeCandidates.map(candidate => candidate.displayName)).size).toBe(3);
      expect(new Set(beforeCandidates.map(candidate => JSON.stringify(candidate.input))).size).toBe(1);
      expect(new Set(beforeCandidates.map(candidate => JSON.stringify(candidate.callDefaults))).size).toBe(1);
      const ids = beforeCandidates.map(candidate => `entry:${candidate.entryId}`);
      const [primaryId, fallbackBId, fallbackCId] = ids;
      expect(new Set(ids).size).toBe(3);

      state.callFailures.push('transient', 'rate_limit');
      await expect(fixture.owner.call({
        messages: [{ role: 'user', content: 'phase2267 health seed' }],
      })).resolves.toMatchObject({ stop_reason: 'end_turn' });
      expect(state.callRecords).toHaveLength(3);
      expect(state.callRecords.map(record => record.callDefaults)).toEqual([
        beforeCandidates[0]!.callDefaults,
        beforeCandidates[1]!.callDefaults,
        beforeCandidates[2]!.callDefaults,
      ]);

      const healthBefore = fixture.owner.getProviderHealthSnapshot!();
      expect(healthBefore.providers.map(provider => provider.providerId)).toEqual(ids);
      expect(healthBefore.providers.map(provider => provider.healthKey)).toEqual([
        'blocked:transient',
        'blocked:rate_limit',
        'healthy',
      ]);
      const healthById = new Map(healthBefore.providers.map(provider => [provider.providerId, provider.healthKey]));
      const beforeDocument = fixture.store.read();
      const write = await fixture.store.mutate(fresh => ({
        ...fresh,
        fallbacks: [fresh.fallbacks![1]!, fresh.fallbacks![0]!],
      }));
      expect(write.kind).toBe('durable');
      expect(fixture.store.read()).toEqual({
        ...beforeDocument,
        fallbacks: [beforeDocument.fallbacks![1]!, beforeDocument.fallbacks![0]!],
        revision: beforeDocument.revision + 1,
      });

      const afterSnapshot = currentSnapshot(fixture);
      await applyAndDrain(fixture, afterSnapshot);
      const healthAfter = fixture.owner.getProviderHealthSnapshot!();
      const expectedOrder = [primaryId, fallbackCId, fallbackBId];
      expect(healthAfter.providers.map(provider => provider.providerId)).toEqual(expectedOrder);
      expect(fixture.owner.getProviderIdentities()).toEqual(expectedOrder);
      for (const provider of healthAfter.providers) {
        expect(provider.healthKey).toBe(healthById.get(provider.providerId));
      }
      expect(healthAfter.providers.map(provider => provider.healthKey)).toEqual([
        'blocked:transient',
        'healthy',
        'blocked:rate_limit',
      ]);
      expect(state.reloadSuccesses).toHaveLength(1);
      expect(candidateList(state.reloadSuccesses[0]!).map(candidate => `entry:${candidate.entryId}`))
        .toEqual(expectedOrder);

      const runtimeHealth = await fixture.instances.runtime.peekLlmGateFacts();
      expect(runtimeHealth.providerHealth).toEqual(healthAfter.providers.map(provider => ({
        providerId: provider.providerId,
        epoch: healthAfter.revision,
        healthKey: provider.healthKey,
      })));
      expectAppliedFact(fixture, afterSnapshot);
    } finally {
      await fixture.close();
    }
  });

  it('S4: temperature, credential resource, shared revision and label each apply as a single variable', async () => {
    const fixture = await makeFixture();
    const gate = gateHarness(fixture);
    try {
      // Temperature-only uses the real EventLoop gate while the shared saved revision is fixed.
      const temperatureBefore = currentSnapshot(fixture);
      const beforeFacts = await currentBaseline(fixture);
      const beforeFingerprint = await fixture.instances.runtime.computeTurnRequestFingerprint();
      const beforeClaw = readClaw(fixture);
      const beforeShared = fixture.store.read();
      await gate.enter(beforeFacts, beforeFingerprint);
      expect(fs.existsSync(gate.statePath)).toBe(true);
      const temperatureClaw: ClawConfig = {
        ...beforeClaw,
        llm: { primary: { ...beforeClaw.llm!.primary!, temperature: CHANGED_TEMPERATURE } },
      };
      await saveClaw(fixture, temperatureClaw);
      expect(readClaw(fixture)).toEqual(temperatureClaw);
      expect(fixture.store.read()).toEqual(beforeShared);
      const temperatureAfter = currentSnapshot(fixture);
      expect(temperatureAfter.operationalIdentity).not.toBe(temperatureBefore.operationalIdentity);
      await fixture.notify();
      const temperatureRelease = await gate.check();
      expect(temperatureRelease).toMatchObject({
        kind: 'released',
        releaseFact: { kind: 'config_applied', revision: revisionOf(temperatureAfter) },
      });
      expect(fs.existsSync(gate.statePath)).toBe(false);
      expect(await gate.check()).toMatchObject({ kind: 'open' });
      expect((await fixture.instances.runtime.peekLlmGateFacts()).configurationRevision)
        .toBe(revisionOf(temperatureAfter));
      expectAppliedFact(fixture, temperatureAfter);
      expect(state.reloadSuccesses).toHaveLength(1);
      const temperatureCandidate = configuredCandidate(state.reloadSuccesses.at(-1)!.primary);
      expect(temperatureCandidate.callDefaults.temperature).toBe(CHANGED_TEMPERATURE);
      expect(temperatureCandidate.input).toEqual(configuredCandidate(state.initialConfigs[0]!.primary).input);
      await fixture.instances.runtime.drainInbox();
      expect(await fixture.instances.runtime.consumePendingControls()).toEqual({ consumed: 0 });

      // Rotate only the workspace credential resource: neither YAML document changes.
      const credentialBefore = currentSnapshot(fixture);
      const credentialShared = fixture.store.read();
      const credentialClawRaw = fs.readFileSync(fixture.clawPath, 'utf8');
      await fixture.authentication.set(CREDENTIAL_REF, ROTATED_SECRET);
      expect(fixture.store.read()).toEqual(credentialShared);
      expect(fs.readFileSync(fixture.clawPath, 'utf8')).toBe(credentialClawRaw);
      const credentialAfter = currentSnapshot(fixture);
      expect(credentialAfter.scope.workspaceRevision).toBe(credentialBefore.scope.workspaceRevision);
      expect(credentialAfter.operationalIdentity).not.toBe(credentialBefore.operationalIdentity);
      await applyAndDrain(fixture, credentialAfter);
      expect(state.reloadSuccesses).toHaveLength(2);
      expect(state.providerInputs.at(-1)?.authentication.value).toBe(ROTATED_SECRET);
      expect(configuredCandidate(state.reloadSuccesses.at(-1)!.primary).callDefaults)
        .toEqual(temperatureCandidate.callDefaults);

      // A no-op owner mutation changes only the persisted shared revision.
      const revisionBefore = currentSnapshot(fixture);
      const revisionDocument = fixture.store.read();
      const revisionClaw = readClaw(fixture);
      const revisionWrite = await fixture.store.mutate(fresh => ({ ...fresh }));
      expect(revisionWrite.kind).toBe('durable');
      expect(fixture.store.read()).toEqual({
        ...revisionDocument,
        revision: revisionDocument.revision + 1,
      });
      expect(readClaw(fixture)).toEqual(revisionClaw);
      const revisionAfter = currentSnapshot(fixture);
      expect(revisionAfter.config).toEqual(revisionBefore.config);
      expect(revisionAfter.operationalIdentity).not.toBe(revisionBefore.operationalIdentity);
      await applyAndDrain(fixture, revisionAfter);
      expect(state.reloadSuccesses).toHaveLength(3);
      expect(candidateList(state.reloadSuccesses.at(-1)!))
        .toEqual(candidateList(state.reloadSuccesses.at(-2)!));

      // Display label changes the apply view but not the operational identity or L1 input.
      const labelBefore = currentSnapshot(fixture);
      const labelShared = fixture.store.read();
      const labelClaw = readClaw(fixture);
      const renamedClaw: ClawConfig = {
        ...labelClaw,
        llm: { primary: { ...labelClaw.llm!.primary!, label: 'claw-primary-renamed' } },
      };
      await saveClaw(fixture, renamedClaw);
      expect(readClaw(fixture)).toEqual(renamedClaw);
      expect(fixture.store.read()).toEqual(labelShared);
      const labelAfter = currentSnapshot(fixture);
      expect(labelAfter.operationalIdentity).toBe(labelBefore.operationalIdentity);
      expect(labelAfter.applyIdentity).not.toBe(labelBefore.applyIdentity);
      const beforeLabelReload = configuredCandidate(state.reloadSuccesses.at(-1)!.primary);
      await applyAndDrain(fixture, labelAfter);
      expect(state.reloadSuccesses).toHaveLength(4);
      const afterLabelReload = configuredCandidate(state.reloadSuccesses.at(-1)!.primary);
      expect(afterLabelReload.displayName).toBe('claw-primary-renamed');
      expect(afterLabelReload.entryId).toBe(beforeLabelReload.entryId);
      expect(afterLabelReload.input).toEqual(beforeLabelReload.input);
      expect(afterLabelReload.callDefaults).toEqual(beforeLabelReload.callDefaults);
      expectAppliedFact(fixture, labelAfter);
    } finally {
      await fixture.close();
    }
  });

  it('S5: failed L2 prepare retains the old revision, retries the same snapshot, and releases legacy 16 hex baselines once', async () => {
    const fixture = await makeFixture();
    const gate = gateHarness(fixture);
    try {
      const beforeSnapshot = currentSnapshot(fixture);
      const beforeFacts = await currentBaseline(fixture);
      const beforeFingerprint = await fixture.instances.runtime.computeTurnRequestFingerprint();
      const beforeDocument = fixture.store.read();
      const beforeClaw = readClaw(fixture);
      const successfulReloads = state.reloadSuccesses.length;
      const write = await fixture.store.mutate(fresh => ({ ...fresh }));
      expect(write.kind).toBe('durable');
      const failedSnapshot = currentSnapshot(fixture);
      expect(failedSnapshot.scope.workspaceRevision).not.toBe(beforeSnapshot.scope.workspaceRevision);
      expect(failedSnapshot.config).toEqual(beforeSnapshot.config);

      await gate.enter(beforeFacts, beforeFingerprint);
      state.failPrepare = true;
      await fixture.notify();
      const failed = await fixture.instances.runtime.consumePendingControls();
      expect(failed).toEqual({ consumed: 1 });
      expect((await fixture.instances.runtime.peekLlmGateFacts()).configurationRevision)
        .toBe(beforeFacts.configurationRevision);
      expect(fixture.applications.read(CLAW_ID)).toMatchObject({
        revision: failedSnapshot.scope.workspaceRevision.toString(),
        identity: failedSnapshot.operationalIdentity,
        outcome: 'failed',
        publish_pending: false,
        last_applied_revision: beforeSnapshot.scope.workspaceRevision.toString(),
        last_applied_identity: beforeSnapshot.operationalIdentity,
      });
      expect(state.reloadSuccesses).toHaveLength(successfulReloads);
      expect(fixture.owner.getProviderIdentities())
        .toEqual(candidateList(state.initialConfigs[0]!).map(candidate => `entry:${candidate.entryId}`));

      // The real gate retries the still-pending control, but prepare keeps failing:
      // no fingerprint fallback or health release may masquerade as config_applied.
      expect(await gate.check()).toMatchObject({ kind: 'blocked' });
      expect(fs.existsSync(gate.statePath)).toBe(true);
      await fixture.instances.runtime.drainInbox();
      expect(await fixture.instances.runtime.consumePendingControls()).toEqual({ consumed: 0 });
      expect((await fixture.instances.runtime.peekLlmGateFacts()).configurationRevision)
        .toBe(beforeFacts.configurationRevision);

      // The saved YAML and claw YAML are untouched after all failed attempts.
      expect(fixture.store.read()).toEqual({
        ...beforeDocument,
        revision: beforeDocument.revision + 1,
      });
      expect(readClaw(fixture)).toEqual(beforeClaw);

      state.failPrepare = false;
      await fixture.notify();
      const recovered = await fixture.instances.runtime.consumePendingControls();
      expect(recovered).toEqual({ consumed: 1, configRevision: revisionOf(failedSnapshot) });
      expect(state.reloadSuccesses).toHaveLength(successfulReloads + 1);
      expect((await fixture.instances.runtime.peekLlmGateFacts()).configurationRevision)
        .toBe(recovered.configRevision);
      expectAppliedFact(fixture, failedSnapshot);
      expect(fixture.store.read()).toEqual({
        ...beforeDocument,
        revision: beforeDocument.revision + 1,
      });
      expect(readClaw(fixture)).toEqual(beforeClaw);
      expect(await gate.check()).toMatchObject({
        kind: 'released',
        releaseFact: { kind: 'config_applied', revision: recovered.configRevision },
      });
      expect(fs.existsSync(gate.statePath)).toBe(false);
      expect(await gate.check()).toMatchObject({ kind: 'open' });
      await fixture.instances.runtime.drainInbox();
      expect(await fixture.instances.runtime.consumePendingControls()).toEqual({ consumed: 0 });

      // A v2 blocked record may carry the historical 16 hex runtime revision.
      // The initialized real EventLoop must release from a typed config_applied fact,
      // not from startup cleanup or a fingerprint-only comparison.
      const recoveredFacts = await currentBaseline(fixture);
      const recoveredFingerprint = await fixture.instances.runtime.computeTurnRequestFingerprint();
      const currentRevision = recoveredFacts.configurationRevision;
      expect(currentRevision).toMatch(/^[0-9a-f]{16}$/);
      const legacyRevision = currentRevision === '0123456789abcdef'
        ? 'fedcba9876543210'
        : '0123456789abcdef';
      await gate.enter({ ...recoveredFacts, configurationRevision: legacyRevision }, recoveredFingerprint);
      const legacyRelease = await gate.check();
      expect(legacyRelease).toMatchObject({
        kind: 'released',
        releaseFact: { kind: 'config_applied', revision: currentRevision },
      });
      if (legacyRelease.kind !== 'released' || legacyRelease.releaseFact?.kind !== 'config_applied') {
        throw new Error('expected typed config_applied release for legacy baseline');
      }
      expect(legacyRelease.releaseFact.revision).toBe(recovered.configRevision);
      expect(legacyRelease.releaseFact.revision).not.toBe(legacyRevision);
      expect(fs.existsSync(gate.statePath)).toBe(false);
      expect(await gate.check()).toMatchObject({ kind: 'open' });
      expect(fixture.store.readRevision().id).toBe(failedSnapshot.scope.workspaceRevision.toString());
      expectAppliedFact(fixture, failedSnapshot);
    } finally {
      await fixture.close();
    }
  });

  it('S6: one real reload splits an in-flight old invocation and a new invocation across bound views', async () => {
    const oldMarker = 'phase2267-s6-old-call';
    const newMarker = 'phase2267-s6-new-call';
    const oldPrimaryProviderId = 'phase2267-old-primary.example.test';
    const oldFallbackProviderId = 'phase2267-old-fallback.example.test';
    const newPrimaryProviderId = 'phase2267-new-primary.example.test';
    const newFallbackProviderId = 'phase2267-new-fallback.example.test';
    const oldRequests = { primary: 'phase2267-old-primary-request', fallback: 'phase2267-old-fallback-request' };
    const newRequests = { primary: 'phase2267-new-primary-request', fallback: 'phase2267-new-fallback-request' };
    const fixture = await makeFixture({
      clawOverride: false,
      initialShared: {
        primary: boundProvider('old-primary', 0.125, 111),
        fallbacks: [boundProvider('old-fallback', 0.25, 222)],
        retry_attempts: 1,
        retry_delay_ms: 0,
      },
    });
    const beforeSnapshot = currentSnapshot(fixture);
    const oldCandidates = candidateList(state.initialConfigs[0]!);
    const oldPrimaryReached = deferred();
    const oldPrimaryRelease = deferred();
    const oldMeasurements: InputMeasurementObservation[] = [];
    const newMeasurements: InputMeasurementObservation[] = [];
    let oldInvocationId: string | undefined;
    let newInvocationId: string | undefined;
    let oldViewId: string | undefined;
    let newViewId: string | undefined;
    let newRuntimeRevision: string | undefined;
    state.boundCall = {
      oldMarker, newMarker, oldPrimaryProviderId, newPrimaryProviderId,
      oldPrimaryReached, oldPrimaryRelease,
    };
    const pendingOld = fixture.owner.call({
      messages: [{ role: 'user', content: oldMarker }],
      onInputMeasurement: observation => { oldMeasurements.push(observation); },
    });
    const settledOld = Promise.allSettled([pendingOld]);
    try {
      await oldPrimaryReached.promise;
      oldInvocationId = oldMeasurements[0]?.invocationId;
      expect(oldInvocationId).toEqual(expect.any(String));
      if (!oldInvocationId) throw new Error('old primary reached L1 without an invocation ID');
      const admittedOld = bindingFor(loadedState(fixture), oldInvocationId);
      expect(admittedOld.binding).toMatchObject({ kind: 'bound', effective: { maxAttempts: 1 } });
      expect(admittedOld.terminal).toBeUndefined();
      if (admittedOld.binding.kind !== 'bound') throw new Error('old invocation was not bound');
      oldViewId = admittedOld.binding.viewId;
      expect(state.callReceipts.map(receipt => receipt.descriptor.providerId)).toEqual([oldPrimaryProviderId]);

      const nextPrimary = {
        ...boundProvider('new-primary', 0.625, 333),
        entry_id: randomUUID(),
      };
      const nextFallback = {
        ...boundProvider('new-fallback', 0.75, 444),
        entry_id: randomUUID(),
      };
      const beforeDocument = fixture.store.read();
      const write = await fixture.store.mutate(fresh => ({
        ...fresh,
        primary: nextPrimary,
        fallbacks: [nextFallback],
        retry_attempts: 1,
        retry_delay_ms: 0,
      }));
      expect(write.kind).toBe('durable');
      expect(fixture.store.read()).toEqual({
        ...beforeDocument,
        primary: nextPrimary,
        fallbacks: [nextFallback],
        retry_attempts: 1,
        retry_delay_ms: 0,
        revision: beforeDocument.revision + 1,
      });
      const afterSnapshot = currentSnapshot(fixture);
      const applied = await applyAndDrain(fixture, afterSnapshot);
      newRuntimeRevision = applied.configRevision;
      expect(applied.configRevision).not.toBe(revisionOf(beforeSnapshot));
      expect(state.reloadSuccesses).toHaveLength(1);

      await expect(fixture.owner.call({
        messages: [{ role: 'user', content: newMarker }],
        onInputMeasurement: observation => { newMeasurements.push(observation); },
      })).resolves.toMatchObject({
        content: [{ type: 'text', text: 'phase2267-new-fallback-ok' }],
        stop_reason: 'end_turn',
      });
      newInvocationId = newMeasurements[0]?.invocationId;
      expect(newInvocationId).toEqual(expect.any(String));
      if (!newInvocationId) throw new Error('new primary reached L1 without an invocation ID');
      expect(newInvocationId).not.toBe(oldInvocationId);
      const admittedNew = bindingFor(loadedState(fixture), newInvocationId);
      expect(admittedNew).toMatchObject({
        binding: { kind: 'bound', effective: { maxAttempts: 1 } },
        terminal: { outcome: 'completed' },
      });
      if (admittedNew.binding.kind !== 'bound') throw new Error('new invocation was not bound');
      newViewId = admittedNew.binding.viewId;
      expect(newViewId).not.toBe(oldViewId);
      // The old primary is still physically blocked while the new invocation finishes on new fallback.
      expect(state.callReceipts.map(receipt => receipt.descriptor.providerId)).toEqual([
        oldPrimaryProviderId, newPrimaryProviderId, newFallbackProviderId,
      ]);
    } finally {
      oldPrimaryRelease.resolve();
      await settledOld;
      await fixture.close();
    }

    if (!oldInvocationId || !newInvocationId || !oldViewId || !newViewId || !newRuntimeRevision) {
      throw new Error('S6 did not capture both invocation, view and runtime revision identities');
    }
    await expect(pendingOld).resolves.toMatchObject({
      content: [{ type: 'text', text: 'phase2267-old-fallback-ok' }],
      stop_reason: 'end_turn',
    });
    const newCandidates = candidateList(state.reloadSuccesses[0]!);
    const deliveredCandidates = [
      oldCandidates[0]!, newCandidates[0]!, newCandidates[1]!, oldCandidates[1]!,
    ];
    expect(state.providerReceipts.map(receipt => receipt.descriptor.providerId)).toEqual([
      oldPrimaryProviderId, oldFallbackProviderId, newPrimaryProviderId, newFallbackProviderId,
    ]);
    expect(state.callReceipts.map(receipt => ({
      providerId: receipt.descriptor.providerId,
      input: receipt.input,
      requestId: receipt.requestId,
    }))).toEqual([
      { providerId: oldPrimaryProviderId, input: oldCandidates[0]!.input, requestId: oldRequests.primary },
      { providerId: newPrimaryProviderId, input: newCandidates[0]!.input, requestId: newRequests.primary },
      { providerId: newFallbackProviderId, input: newCandidates[1]!.input, requestId: newRequests.fallback },
      { providerId: oldFallbackProviderId, input: oldCandidates[1]!.input, requestId: oldRequests.fallback },
    ]);
    expect(state.callRecords.map(record => record.messages[0]?.content)).toEqual([
      oldMarker, newMarker, newMarker, oldMarker,
    ]);
    expect(state.callRecords.map(record => ({
      callDefaults: record.callDefaults,
      temperature: record.temperature,
      maxTokens: record.maxTokens,
    }))).toEqual(deliveredCandidates.map(candidate => ({
      callDefaults: candidate.callDefaults,
      temperature: undefined,
      maxTokens: undefined,
    })));
    expect(state.callRecords.map(record => ({
      temperature: record.callDefaults?.temperature,
      maxTokens: record.callDefaults?.maxTokens,
    }))).toEqual([
      { temperature: 0.125, maxTokens: 111 },
      { temperature: 0.625, maxTokens: 333 },
      { temperature: 0.75, maxTokens: 444 },
      { temperature: 0.25, maxTokens: 222 },
    ]);
    expect(oldMeasurements.map(observation => ({
      kind: observation.kind, requestId: observation.requestId, invocationId: observation.invocationId,
    }))).toEqual([
      { kind: 'prepared', requestId: oldRequests.primary, invocationId: oldInvocationId },
      { kind: 'failed', requestId: oldRequests.primary, invocationId: oldInvocationId },
      { kind: 'prepared', requestId: oldRequests.fallback, invocationId: oldInvocationId },
      { kind: 'completed', requestId: oldRequests.fallback, invocationId: oldInvocationId },
    ]);
    expect(newMeasurements.map(observation => ({
      kind: observation.kind, requestId: observation.requestId, invocationId: observation.invocationId,
    }))).toEqual([
      { kind: 'prepared', requestId: newRequests.primary, invocationId: newInvocationId },
      { kind: 'failed', requestId: newRequests.primary, invocationId: newInvocationId },
      { kind: 'prepared', requestId: newRequests.fallback, invocationId: newInvocationId },
      { kind: 'completed', requestId: newRequests.fallback, invocationId: newInvocationId },
    ]);

    // Reload the actual status FS, not the owner or an in-memory facade, for all final evidence.
    const disk = loadedState(fixture);
    const oldRecord = bindingFor(disk, oldInvocationId);
    const newRecord = bindingFor(disk, newInvocationId);
    const oldView = viewFor(disk, oldViewId);
    const newView = viewFor(disk, newViewId);
    for (const [record, observations] of [
      [oldRecord, oldMeasurements], [newRecord, newMeasurements],
    ] as const) {
      expect(observations.every(observation =>
        observation.attemptId === `${record.attemptId}:request:${observation.requestId}`)).toBe(true);
    }
    expect(oldViewId).toMatch(/^[0-9a-f-]{36}$/);
    expect(newViewId).toMatch(/^[0-9a-f-]{36}$/);
    expect(oldView.viewId).not.toBe(revisionOf(beforeSnapshot));
    expect(newView.viewId).not.toBe(newRuntimeRevision);
    expect(newView.generation).not.toBe(oldView.generation);
    expect(oldView.candidates.map(candidate => candidate.providerId)).toEqual(
      oldCandidates.map(candidate => `entry:${candidate.entryId}`));
    expect(newView.candidates.map(candidate => candidate.providerId)).toEqual(
      newCandidates.map(candidate => `entry:${candidate.entryId}`));
    expect(new Set([...oldView.candidates, ...newView.candidates]
      .map(candidate => candidate.providerId)).size).toBe(4);
    expect(newView.candidates[1]!.providerId).toBe(`entry:${newCandidates[1]!.entryId}`);
    expect(newView.candidates[1]!.providerId).not.toBe(oldView.candidates[1]!.providerId);
    expect(newView.candidates[1]!.callDefaults).toMatchObject({ temperature: 0.75, maxTokens: 444 });
    expect(oldView.candidates[1]!.callDefaults).toMatchObject({ temperature: 0.25, maxTokens: 222 });
    expect(disk.configurationEvidence.views).toHaveLength(2);
    expectBoundEvidence(disk, oldRecord, oldView, oldRequests, 'retired');
    expectBoundEvidence(disk, newRecord, newView, newRequests, 'active');
    expect(disk.configurationEvidence.facts.filter(fact =>
      fact.invocationId === oldInvocationId && fact.kind === 'request_prepared')
      .map(fact => fact.healthTarget)).toEqual([{ kind: 'active' }, { kind: 'retired' }]);
    expect(disk.configurationEvidence.facts.filter(fact =>
      fact.invocationId === newInvocationId && fact.kind === 'request_prepared')
      .map(fact => fact.healthTarget)).toEqual([{ kind: 'active' }, { kind: 'active' }]);
    expect(disk.configurationEvidence.activeViewId).toBe(newView.viewId);
    expect(disk.configurationEvidence.retiredHealth).toHaveLength(1);
    expect(disk.configurationEvidence.retiredHealth[0]).toMatchObject({
      viewId: oldView.viewId,
      providers: [
        { providerId: oldView.candidates[0]!.providerId, status: 'waiting', lastError: { class: 'transient' } },
        { providerId: oldView.candidates[1]!.providerId, status: 'available' },
      ],
    });
    expect(disk.providers).toEqual([
      expect.objectContaining({
        providerId: newView.candidates[0]!.providerId, status: 'waiting',
        lastError: expect.objectContaining({ class: 'transient' }),
      }),
      expect.objectContaining({ providerId: newView.candidates[1]!.providerId, status: 'available' }),
    ]);
    expect(disk.providers.map(provider => provider.providerId)).not.toContain(oldView.candidates[0]!.providerId);
    expect(disk.providers.map(provider => provider.providerId)).not.toContain(oldView.candidates[1]!.providerId);

    const systemFs = fsFactory(fixture.clawDir);
    const streamEvents = await readAll(systemFs, STREAM_FILE, fixture.instances.auditWriter);
    const auditReader = createAuditReader(systemFs, AUDIT_FILE);
    const auditEvents: AuditRecord[] = [];
    for await (const record of auditReader.read()) auditEvents.push(record);
    auditReader.close();
    expect(streamEvents.filter(event => event.type === 'retry_scheduled')).toEqual([]);
    for (const [record, view, requests] of [
      [oldRecord, oldView, oldRequests], [newRecord, newView, newRequests],
    ] as const) {
      expect(streamEvents.find(event =>
        event.type === 'call_invocation_started' && event.invocationId === record.invocationId))
        .toMatchObject({
          attemptId: record.attemptId, kind: 'call', configRevision: view.generation,
          candidates: view.candidates.map(candidate => ({ name: candidate.name, providerId: candidate.providerId })),
        });
      expect(streamEvents.filter(event =>
        event.type === 'call_attempt_result' && event.invocationId === record.invocationId))
        .toEqual([
          expect.objectContaining({
            attemptId: record.attemptId, providerAttemptId: `${record.attemptId}:attempt:0`,
            attemptIndex: 0, requestIds: [requests.primary], provider: view.candidates[0]!.name,
            providerId: view.candidates[0]!.providerId, outcome: 'failure', errorClass: 'transient',
          }),
          expect.objectContaining({
            attemptId: record.attemptId, providerAttemptId: `${record.attemptId}:attempt:1`,
            attemptIndex: 1, requestIds: [requests.fallback], provider: view.candidates[1]!.name,
            providerId: view.candidates[1]!.providerId, outcome: 'success',
          }),
        ]);
      expect(streamEvents.find(event =>
        event.type === 'call_selection' && event.invocationId === record.invocationId))
        .toMatchObject({
          attemptId: record.attemptId, providerAttemptId: `${record.attemptId}:attempt:1`,
          attemptIndex: 1, provider: view.candidates[1]!.name,
          providerId: view.candidates[1]!.providerId, outcome: 'selected',
        });

      const auditStarted = auditEvents.find(audit =>
        audit.type === 'llm_call_invocation_started'
        && auditColumn(audit, 'invocation') === record.invocationId);
      expect(auditStarted?.cols).toEqual(expect.arrayContaining([
        `attempt=${record.attemptId}`, `config_rev=${view.generation}`,
        `candidates=${view.candidates.map(candidate => `${candidate.name}:${candidate.providerId}`).join(',')}`,
      ]));
      const auditAttempts = auditEvents.filter(audit =>
        audit.type === 'llm_call_attempt_result'
        && auditColumn(audit, 'invocation') === record.invocationId);
      expect(auditAttempts).toHaveLength(2);
      const auditFailure = auditAttempts.find(audit => auditColumn(audit, 'outcome') === 'failure');
      const auditSuccess = auditAttempts.find(audit => auditColumn(audit, 'outcome') === 'success');
      expect(auditFailure?.cols).toEqual(expect.arrayContaining([
        `attempt=${record.attemptId}`, `provider_attempt=${record.attemptId}:attempt:0`,
        'attempt_index=0', `request_ids=${JSON.stringify([requests.primary])}`,
        `provider=${view.candidates[0]!.name}`, `provider_id=${view.candidates[0]!.providerId}`,
        'outcome=failure', 'error_class=transient',
      ]));
      expect(auditSuccess?.cols).toEqual(expect.arrayContaining([
        `attempt=${record.attemptId}`, `provider_attempt=${record.attemptId}:attempt:1`,
        'attempt_index=1', `request_ids=${JSON.stringify([requests.fallback])}`,
        `provider=${view.candidates[1]!.name}`, `provider_id=${view.candidates[1]!.providerId}`,
        'outcome=success',
      ]));
      const auditSelection = auditEvents.find(audit =>
        audit.type === 'llm_call_selection'
        && auditColumn(audit, 'invocation') === record.invocationId);
      expect(auditSelection?.cols).toEqual(expect.arrayContaining([
        `attempt=${record.attemptId}`, `provider_attempt=${record.attemptId}:attempt:1`,
        'attempt_index=1', `provider=${view.candidates[1]!.name}`,
        `provider_id=${view.candidates[1]!.providerId}`, 'outcome=selected',
      ]));
    }
  });
});
