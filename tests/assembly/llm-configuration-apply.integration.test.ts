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
import { getClawConfigPath } from '../../src/foundation/claw-identity/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type {
  LLMOrchestratorConfig,
  LLMOrchestratorOwner,
} from '../../src/foundation/llm-orchestrator/index.js';
import type { llmProviderCall } from '../../src/foundation/llm-provider/index.js';
import { writeInboxAsync } from '../../src/foundation/messaging/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });
const CLAW_ID = 'phase2267-step-d';
const CREDENTIAL_REF = 'PHASE2267_STEP_D_KEY';
const INITIAL_SECRET = 'phase2267-secret-one';
const ROTATED_SECRET = 'phase2267-secret-two';
const INITIAL_TEMPERATURE = 0.125;
const CHANGED_TEMPERATURE = 0.375;
const PROVIDER_TIMEOUT_MS = 1_000; // time-fixture: provider payload default, not a test wait budget.

type ProviderInput = llmProviderCall.ProviderInput;
type ProviderCallOptions = llmProviderCall.LLMCallOptions;
type CallFailure = 'transient' | 'rate_limit';

const state = vi.hoisted(() => ({
  owners: [] as LLMOrchestratorOwner[],
  initialConfigs: [] as LLMOrchestratorConfig[],
  reloadAttempts: [] as LLMOrchestratorConfig[],
  reloadSuccesses: [] as LLMOrchestratorConfig[],
  providerInputs: [] as ProviderInput[],
  callRecords: [] as ProviderCallOptions[],
  callFailures: [] as CallFailure[],
  failPrepare: false,
}));

// Keep the real owner and its reload transaction. The wrapper only retains test receipts.
vi.mock('../../src/foundation/llm-orchestrator/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/llm-orchestrator/index.js')>();
  return {
    ...actual,
    createLLMOrchestrator: (config: Parameters<typeof actual.createLLMOrchestrator>[0]) => {
      state.initialConfigs.push(config);
      const owner = actual.createLLMOrchestrator(config);
      const reload = owner.reloadConfig.bind(owner);
      owner.reloadConfig = (next) => {
        state.reloadAttempts.push(next);
        reload(next);
        state.reloadSuccesses.push(next);
      };
      state.owners.push(owner);
      return owner;
    },
  };
});

// The sole production replacement is the L1 network adapter. Descriptors and input
// metering still come from the real L1 factory; no L2/Runtime/Assembly code is faked.
vi.mock('../../src/foundation/llm-provider/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/llm-provider/index.js')>();
  return {
    ...actual,
    llmProviderCall: {
      ...actual.llmProviderCall,
      createProviderFromInput: (input: ProviderInput) => {
        state.providerInputs.push({
          ...input,
          authentication: { ...input.authentication },
        });
        if (state.failPrepare) throw new Error('phase2267 injected L2 prepare rejection');
        const real = actual.llmProviderCall.createProviderFromInput(input);
        const descriptor = actual.llmProviderCall.describeProviderInput(input);
        const provider: llmProviderCall.LLMProvider = {
          name: real.provider.name,
          model: real.provider.model,
          prepareInputMeter: options => real.provider.prepareInputMeter(options),
          call: async (options) => {
            state.callRecords.push(options);
            const failure = state.callFailures.shift();
            if (failure === 'transient') {
              throw new actual.llmProviderCall.LLMNetworkError(descriptor.providerId, new Error('fixture offline'));
            }
            if (failure === 'rate_limit') {
              throw new actual.llmProviderCall.LLMRateLimitError(descriptor.providerId);
            }
            return { content: [{ type: 'text', text: 'phase2267-ok' }], stop_reason: 'end_turn' };
          },
        };
        return { provider, descriptor };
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
    timeout_ms: PROVIDER_TIMEOUT_MS,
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

async function makeFixture(options: { dualFallback?: boolean; clawOverride?: boolean } = {}): Promise<Fixture> {
  const root = await createTrackedTempDir('phase2267-assembly-apply-');
  roots.add(root);
  vi.stubEnv('CHESTNUT_ROOT', root);
  vi.stubEnv(CREDENTIAL_REF, undefined);
  const authentication = createAuthenticationSetup({ fsFactory, env: {} });
  await authentication.set(CREDENTIAL_REF, INITIAL_SECRET);

  const rootConfig = createRootConfig({ fsFactory });
  rootConfig.saveGlobalExclusive({
    version: '1',
    llm: sharedSource(options.dualFallback ?? false),
  });
  const globalConfig = rootConfig.loadGlobal();
  const store = createLLMConfigurationDocumentStore({ fsFactory });
  await store.ensureEntryIds();

  const clawPath = getClawConfigPath(CLAW_ID);
  const clawDir = path.dirname(clawPath);
  const persisted = saveClawConfig(
    { fsFactory },
    clawPath,
    clawSource(options.clawOverride ?? true),
  );
  expect(persisted.kind).toBe('durable');
  const clawConfig = loadClawConfig({ fsFactory }, clawPath);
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
    applications: createLLMApplicationStore({ fsFactory }),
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
  state.callRecords.length = 0;
  state.callFailures.length = 0;
  state.failPrepare = false;
});

afterEach(async () => {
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
  const claw = loadClawConfig({ fsFactory }, fixture.clawPath);
  if (!claw) throw new Error('claw config disappeared');
  return claw;
}

function currentSnapshot(fixture: Fixture): LLMConfigSnapshot {
  return snapshotLLMConfig(
    createLLMConfiguration({ fsFactory }).loadSnapshot(),
    readClaw(fixture),
    {
      clawId: CLAW_ID,
      credentials: createAuthenticationCapability({ fsFactory }),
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

describe('Phase 2267 Step D: real Assembly LLM configuration application', () => {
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
});
