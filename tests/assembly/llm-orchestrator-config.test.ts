import { describe, expect, it } from 'vitest';
import type {
  LLMDurableConfigSnapshot,
  LLMResolvedConfiguration,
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


describe('Assembly durable snapshot application', () => {
  it('maps config, saved revision and tagged identities from one snapshot with copied frozen candidates', () => {
    const snapshot: LLMDurableConfigSnapshot = {
      savedRevision: 'saved-revision-7',
      config: {
        primary: {
          entryId: '7f0b9273-38f2-4d5b-9f82-4a32853d228e',
          input: primary,
          callDefaults: { temperature: 0.25 },
          displayName: 'primary-entry',
        },
        fallbacks: [{
          entryId: 'cd63136a-2ea2-45ae-a02c-719d2f50523e',
          input: fallbackA,
          callDefaults: { temperature: 0.5 },
        }],
        retry: { maxAttempts: 4, delayMs: RETRY_DELAY_FIXTURE_MS },
        legacyCircuitBreaker: { failureThreshold: 5, resetTimeoutMs: CIRCUIT_RESET_FIXTURE_MS },
      },
      scope: {
        workspaceRevision: 7,
        primarySource: 'workspace',
        documentSource: 'document',
      },
      credentials: [],
      auth: [],
      credentialFacts: {},
      identity: 'stable-summary',
      operationalIdentity: 'operational-summary',
      applyIdentity: 'apply-summary',
    };
    const runtimeDeps: DurableOrchestratorAssemblyDeps = {
      ...deps(),
      lifecycle: { mode: 'durable', fs: {} as never, stateDir: 'status' },
    };

    const application = assembleConfigApplication(snapshot, runtimeDeps);

    expect(application.savedRevision).toBe('saved-revision-7');
    expect(application.applyIdentity).toEqual({ kind: 'apply', value: 'apply-summary' });
    expect(application.operationalIdentity).toEqual({ kind: 'operational', value: 'operational-summary' });
    expect(application.config.primary).toEqual(snapshot.config.primary);
    expect(application.config.primary).not.toBe(snapshot.config.primary);
    expect(application.config.primary.input).not.toBe(snapshot.config.primary.input);
    expect(application.config.primary.callDefaults).not.toBe(snapshot.config.primary.callDefaults);
    expect(application.config.fallbacks).toEqual(snapshot.config.fallbacks);
    expect(application.config.events).toBe(runtimeDeps.events);
    expect(application.config.providerFactory).toBe(runtimeDeps.providerFactory);
    expect(application.config.lifecycle.fs).toBe(runtimeDeps.lifecycle.fs);
    expect(Object.isFrozen(application)).toBe(true);
    expect(Object.isFrozen(application.config)).toBe(true);
    expect(Object.isFrozen(application.config.primary)).toBe(true);
    expect(Object.isFrozen(application.config.primary.input)).toBe(true);
    expect(Object.isFrozen(application.config.primary.callDefaults)).toBe(true);
    expect(Object.isFrozen(application.config.fallbacks)).toBe(true);
  });
});
