import { describe, expect, it } from 'vitest';
import {
  llmOrchestratorConfigSchema,
  snapshotLLMDurableConfig,
  type LLMResolvedConfiguration,
} from '../../src/core/llm-configuration/index.js';
import {
  assembleConfigApplication,
  toOrchestratorConfig,
  type DurableOrchestratorAssemblyDeps,
  type OrchestratorAssemblyDeps,
} from '../../src/assembly/llm-orchestrator-config.js';

/** Explicit configuration round-trip fixtures; these are not production defaults. */
const RETRY_DELAY_FIXTURE_MS = 1234;
const CIRCUIT_RESET_FIXTURE_MS = 120000;

const primary = {
  baseUrl: 'https://primary.example.test',
  authentication: { kind: 'api_key' as const, value: 'key', identity: 'key' },
  model: 'primary-model',
  protocol: 'anthropic' as const,
};
const fallbackA = { ...primary, baseUrl: 'https://fallback-a.example.test', model: 'fallback-a-model' };
const fallbackB = { ...primary, baseUrl: 'https://fallback-b.example.test', model: 'fallback-b-model' };

function deps(): OrchestratorAssemblyDeps {
  return {
    events: { emit: () => {} },
    providerFactory: { create: () => { throw new Error('not used'); } },
    lifecycle: { mode: 'ephemeral' },
  };
}

describe('Assembly toOrchestratorConfig', () => {
  it('maps retry, copies fallbacks in order, and injects runtime dependencies', () => {
    const resolved: LLMResolvedConfiguration = {
      primary,
      fallbacks: [fallbackA, fallbackB],
      retry: { maxAttempts: 4, delayMs: RETRY_DELAY_FIXTURE_MS },
      legacyCircuitBreaker: { failureThreshold: 5, resetTimeoutMs: CIRCUIT_RESET_FIXTURE_MS },
    };
    const runtimeDeps = deps();

    const config = toOrchestratorConfig(resolved, runtimeDeps);

    expect(config.primary).toBe(primary);
    expect(config.fallbacks).toEqual([fallbackA, fallbackB]);
    expect(config.fallbacks).not.toBe(resolved.fallbacks);
    expect(config.maxAttempts).toBe(4);
    expect(config.retryDelayMs).toBe(RETRY_DELAY_FIXTURE_MS);
    expect(config.circuitBreaker).toEqual(resolved.legacyCircuitBreaker);
    expect(config.circuitBreaker).not.toBe(resolved.legacyCircuitBreaker);
    expect(config.events).toBe(runtimeDeps.events);
    expect(config.providerFactory).toBe(runtimeDeps.providerFactory);
    expect(config.lifecycle).toBe(runtimeDeps.lifecycle);
  });

  it('forwards entry IDs as scheduler metadata without adding them to ProviderInput', () => {
    const withIdentity = {
      entryId: '7f0b9273-38f2-4d5b-9f82-4a32853d228e',
      input: primary,
      callDefaults: { temperature: 0 },
      displayName: 'named-entry',
    };
    const resolved: LLMResolvedConfiguration = {
      primary: withIdentity,
      fallbacks: [],
      retry: { maxAttempts: 3, delayMs: 1000 },
    };
    const config = toOrchestratorConfig(resolved, deps());
    expect(config.primary).toBe(withIdentity);
    if (!('input' in config.primary)) throw new Error('expected configured candidate');
    expect(config.primary.entryId).toBe(withIdentity.entryId);
    expect(config.primary.input).toBe(primary);
    expect(config.primary.input).not.toHaveProperty('entryId');
  });

  it('omits circuitBreaker when the legacy configuration is absent', () => {
    const resolved: LLMResolvedConfiguration = {
      primary,
      fallbacks: [],
      retry: { maxAttempts: 3, delayMs: 1000 },
    };

    const config = toOrchestratorConfig(resolved, deps());

    expect(config.circuitBreaker).toBeUndefined();
    expect('circuitBreaker' in config).toBe(false);
    expect(resolved).toEqual({
      primary,
      fallbacks: [],
      retry: { maxAttempts: 3, delayMs: 1000 },
    });
  });
});


const durableRaw = {
  primary: {
    entry_id: '7f0b9273-38f2-4d5b-9f82-4a32853d228e',
    provider_id: 'custom:anthropic',
    api_format: 'anthropic',
    auth_profile: 'api_key',
    api_key: 'key',
    label: 'primary-entry',
    model: 'primary-model',
    base_url: 'https://primary.example.test',
    temperature: 0.25,
  },
  fallbacks: [{
    entry_id: 'cd63136a-2ea2-45ae-a02c-719d2f50523e',
    provider_id: 'custom:anthropic',
    api_format: 'anthropic',
    auth_profile: 'api_key',
    api_key: 'key',
    model: 'fallback-a-model',
    base_url: 'https://fallback-a.example.test',
    temperature: 0.5,
  }],
  retry_attempts: 4,
  retry_delay_ms: RETRY_DELAY_FIXTURE_MS,
  circuit_breaker: { failure_threshold: 5, reset_timeout_ms: CIRCUIT_RESET_FIXTURE_MS },
} as const;

function durableSnapshot(revision = 7, primaryModel = 'primary-model') {
  const raw = {
    ...durableRaw,
    primary: { ...durableRaw.primary, model: primaryModel },
  };
  return snapshotLLMDurableConfig({
    llm: llmOrchestratorConfigSchema.parse(raw),
    raw,
    revision: { id: `saved-revision-${revision}`, revision },
  });
}

describe('Assembly durable snapshot application', () => {
  it('maps config, saved revision and tagged identities from one snapshot with copied frozen candidates', () => {
    const snapshot = durableSnapshot();
    const runtimeDeps: DurableOrchestratorAssemblyDeps = {
      ...deps(),
      lifecycle: { mode: 'durable', fs: {} as never, stateDir: 'status' },
    };

    const application = assembleConfigApplication(snapshot, runtimeDeps);

    expect(application.savedRevision).toBe(snapshot.savedRevision);
    expect(application.applyIdentity).toEqual({ kind: 'apply', value: snapshot.applyIdentity });
    expect(application.operationalIdentity).toEqual({ kind: 'operational', value: snapshot.operationalIdentity });
    expect(application.config.primary).toEqual(snapshot.config.primary);
    expect(application.config.primary).not.toBe(snapshot.config.primary);
    expect(application.config.primary.input).not.toBe(snapshot.config.primary.input);
    expect(application.config.primary.callDefaults).not.toBe(snapshot.config.primary.callDefaults);
    expect(application.config.fallbacks).toEqual(snapshot.config.fallbacks);
    expect(application.config.events).toBe(runtimeDeps.events);
    expect(application.config.providerFactory).toBe(runtimeDeps.providerFactory);
    expect(application.config.lifecycle.fs).toBe(runtimeDeps.lifecycle.fs);
    expect(Object.isFrozen(runtimeDeps.events)).toBe(false);
    expect(Object.isFrozen(runtimeDeps.providerFactory)).toBe(false);
    expect(Object.isFrozen(runtimeDeps.lifecycle.fs)).toBe(false);
    expect(Object.isFrozen(application)).toBe(true);
    expect(Object.isFrozen(application.config)).toBe(true);
    expect(Object.isFrozen(application.config.primary)).toBe(true);
    expect(Object.isFrozen(application.config.primary.input)).toBe(true);
    expect(Object.isFrozen(application.config.primary.callDefaults)).toBe(true);
    expect(Object.isFrozen(application.config.fallbacks)).toBe(true);
    expect(Object.isFrozen(application.applyIdentity)).toBe(true);
    expect(Object.isFrozen(application.operationalIdentity)).toBe(true);
    expect({ ...application }).toEqual({});
  });

  it('keeps two real snapshot applications isolated across changed candidates, revisions and summaries', () => {
    const runtimeDeps: DurableOrchestratorAssemblyDeps = {
      ...deps(),
      lifecycle: { mode: 'durable', fs: {} as never, stateDir: 'status' },
    };
    const firstSnapshot = durableSnapshot();
    const secondSnapshot = durableSnapshot(8, 'changed-primary-model');
    const first = assembleConfigApplication(firstSnapshot, runtimeDeps);
    const second = assembleConfigApplication(secondSnapshot, runtimeDeps);

    expect(first.savedRevision).toBe('saved-revision-7');
    expect(second.savedRevision).toBe('saved-revision-8');
    expect(first.applyIdentity.value).toBe(firstSnapshot.applyIdentity);
    expect(second.applyIdentity.value).toBe(secondSnapshot.applyIdentity);
    expect(first.applyIdentity.value).not.toBe(second.applyIdentity.value);
    expect(first.operationalIdentity.value).not.toBe(second.operationalIdentity.value);
    expect(first.config.primary.input.model).toBe('primary-model');
    expect(second.config.primary.input.model).toBe('changed-primary-model');
    expect(first.config.primary).not.toBe(second.config.primary);
    expect(first.applyIdentity).not.toBe(second.applyIdentity);
    expect(Object.isFrozen(first.config.primary)).toBe(true);
    expect(Object.isFrozen(second.config.primary)).toBe(true);
  });
});
