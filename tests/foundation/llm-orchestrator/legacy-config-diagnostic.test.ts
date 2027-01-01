import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { llmOrchestratorConfigSchema } from '../../../src/core/llm-configuration/config-schema.js';
import type {
  LLMEvent,
  LLMEventSink,
  LLMOrchestratorConfig,
} from '../../../src/foundation/llm-orchestrator/types.js';
import {
  llmConfigIdentity,
  resolveLLMConfig,
  snapshotLLMConfig,
  snapshotLLMConfigInput,
} from '../../../src/core/llm-configuration/index.js';
import { createGlobalConfigSchema } from '../../../src/assembly/config/compose-config.js';
import { toOrchestratorConfig } from '../../../src/assembly/llm-orchestrator-config.js';
import { DEFAULT_RESET_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/index.js';
import { LLM_RECOVERY_RETRY_INITIAL_DELAY_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { providerStatesOf } from './test-internals.js';

const LEGACY_SHORT_RESET_TIMEOUT_MS = 1_000;
const LEGACY_LONG_RESET_TIMEOUT_MS = 3_600_000;
const LEGACY_RELOAD_RESET_TIMEOUT_MS = 120_000;
const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorImpl[] = [];

function candidate(name: string, patch: Partial<ProviderInput> = {}) {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
    ...patch,
  };
  return { entryId: providerEntryId(name), input, callDefaults: {}, displayName: name };
}

function unavailable(): Response {
  return new Response(JSON.stringify({ error: { message: 'offline' } }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
}

function makeConfig(
  sink: LLMEventSink,
  circuitBreaker?: { failureThreshold: number; resetTimeoutMs: number },
): LLMOrchestratorConfig {
  return {
    lifecycle: { mode: 'ephemeral' },
    primary: candidate('primary'),
    fallbacks: [candidate('fallback')],
    maxAttempts: 1,
    retryDelayMs: 0,
    events: sink,
    providerFactory,
    ...(circuitBreaker ? { circuitBreaker } : {}),
  };
}

function makeOwner(config: LLMOrchestratorConfig): LLMOrchestratorImpl {
  const owner = new LLMOrchestratorImpl(config);
  owners.push(owner);
  return owner;
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('legacy circuitBreaker diagnostics', () => {
  // @verifies LLMOrchestrator-BREAKER
  it('omits diagnostics for absent config and diagnoses explicit empty objects with parsed defaults', () => {
    const emitted: LLMEvent[] = [];
    const sink = { emit: (event: LLMEvent) => { emitted.push(event); } };
    const primary = {
      provider_id: 'custom:anthropic',
      api_format: 'anthropic',
      auth_profile: 'api_key',
      api_key: 'key',
      model: 'model',
      base_url: 'https://api.anthropic.com',
    };

    expect(llmOrchestratorConfigSchema.parse({ primary }).circuit_breaker).toBeUndefined();
    makeOwner(makeConfig(sink));
    expect(emitted.filter(event => event.type === 'legacy_config_ignored')).toEqual([]);

    const parsed = createGlobalConfigSchema().parse({ llm: { primary, circuit_breaker: {} } });
    const resolved = resolveLLMConfig(parsed);
    makeOwner(toOrchestratorConfig(resolved, {
      events: sink,
      lifecycle: { mode: 'ephemeral' },
      providerFactory,
    }));
    expect(emitted.filter(event => event.type === 'legacy_config_ignored')).toEqual([{
      type: 'legacy_config_ignored', field: 'circuitBreaker', reason: 'provider_retry_at_policy',
      value: { failureThreshold: 3, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
    }]);
    expect(JSON.stringify(emitted)).not.toContain('api_key');
  });

  // @verifies LLMOrchestrator-BREAKER
  it('does not change retryAt or selection when only legacy values differ', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-10T00:00:00.000Z'));
    vi.stubGlobal('fetch', vi.fn(async () => unavailable()));
    const firstEvents: LLMEvent[] = [];
    const secondEvents: LLMEvent[] = [];
    const first = makeOwner(makeConfig(
      { emit: event => { firstEvents.push(event); } },
      { failureThreshold: 1, resetTimeoutMs: LEGACY_SHORT_RESET_TIMEOUT_MS },
    ));
    const second = makeOwner(makeConfig(
      { emit: event => { secondEvents.push(event); } },
      { failureThreshold: 20, resetTimeoutMs: LEGACY_LONG_RESET_TIMEOUT_MS },
    ));

    await expect(first.call({ messages: [] })).rejects.toThrow();
    await expect(second.call({ messages: [] })).rejects.toThrow();

    expect(await first.inspectRecoverySchedule()).toEqual(await second.inspectRecoverySchedule());
    expect(providerStatesOf(first).map(provider => provider.retryAt)).toEqual([
      Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
      Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
    ]);
    expect(providerStatesOf(second).map(provider => provider.retryAt)).toEqual(
      providerStatesOf(first).map(provider => provider.retryAt),
    );
    const selections = (events: LLMEvent[]) => events
      .filter((event): event is Extract<LLMEvent, { type: 'call_selection' }> => event.type === 'call_selection')
      .map(event => ({
        outcome: event.outcome,
        provider: event.provider,
        providerId: event.providerId,
        attemptIndex: event.attemptIndex,
      }));
    expect(selections(firstEvents)).toEqual(selections(secondEvents));
  });

  // @verifies LLMOrchestrator-BREAKER
  it('publishes reload diagnostics only after the new config is accepted', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-11-10T00:00:00.000Z');
    vi.stubGlobal('fetch', vi.fn(async () => unavailable()));
    const emitted: LLMEvent[] = [];
    const sink = { emit: (event: LLMEvent) => { emitted.push(event); } };
    const config = makeConfig(sink);
    const owner = makeOwner(config);
    const diagnostic = { failureThreshold: 5, resetTimeoutMs: LEGACY_RELOAD_RESET_TIMEOUT_MS };

    expect(() => owner.reloadConfig({
      ...config,
      primary: candidate('bad', { authentication: { kind: 'api_key', value: '' } }),
      circuitBreaker: diagnostic,
    })).toThrow('authentication.value is required');
    expect(emitted.filter(event => event.type === 'legacy_config_ignored')).toEqual([]);

    owner.reloadConfig({
      ...config,
      primary: candidate('accepted'),
      circuitBreaker: diagnostic,
    });
    expect(emitted.filter(event => event.type === 'legacy_config_ignored')).toEqual([{
      type: 'legacy_config_ignored', field: 'circuitBreaker', reason: 'provider_retry_at_policy',
      value: diagnostic,
    }]);
    await expect(owner.call({ messages: [] })).rejects.toThrow();
    expect(providerStatesOf(owner)[0]?.retryAt).toBe(Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    expect(JSON.stringify(emitted)).not.toContain('key-accepted');
    expect(JSON.stringify(emitted)).not.toContain('api_key');
  });

  it('keeps snapshot identity stable and includes explicit legacy values', () => {
    const input = {
      llm: {
        primary: {
          provider_id: 'custom:anthropic',
          api_format: 'anthropic',
          auth_profile: 'api_key',
          api_key: 'key',
          model: 'model',
          base_url: 'https://api.anthropic.com',
        },
        circuit_breaker: { failure_threshold: 4, reset_timeout_ms: 90_000 },
      },
    } as const;
    const fromInput = snapshotLLMConfigInput(input);
    const fromDiskShape = snapshotLLMConfig(createGlobalConfigSchema().parse(input));

    expect(fromInput.identity).toBe(fromDiskShape.identity);
    expect(fromInput.operationalIdentity).toBe(llmConfigIdentity(fromInput.config));
    expect(fromInput.identity).not.toBe(snapshotLLMConfigInput({
      llm: {
        ...input.llm,
        circuit_breaker: { failure_threshold: 5, reset_timeout_ms: 90_000 },
      },
    }).identity);
    expect(snapshotLLMConfigInput({ llm: { primary: input.llm.primary } }).identity)
      .not.toBe(fromInput.identity);
  });
});
