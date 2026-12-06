import { durableProviderCandidate, legacyProviderFactory, providerEntryId } from './provider-test-fixtures.js';
import { mockProviderFactory } from './provider-test-fixtures.js';
/**
 * phase 320 Step A: LLMOrchestratorImpl.reloadConfig — 原地替换 primary/fallbacks/providerStates，对象引用不变。
 */

import { describe, it, expect } from 'vitest';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createProviderFromInput } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
import { resolveLLMConfig } from '../../../src/core/llm-configuration/index.js';
import { createGlobalConfigSchema } from '../../../src/assembly/config/compose-config.js';
import { toOrchestratorConfig } from '../../../src/assembly/llm-orchestrator-config.js';
import type {
  LLMEventSink,
  LLMEvent,
  LLMOrchestratorConfig,
  LLMResponse,
  LLMCallOptions,
} from '../../../src/foundation/llm-orchestrator/types.js';
import { internalsOf, providerStatesOf, replaceProviderStates, lastSuccessProviderOf } from './test-internals.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';

type ProviderFactory = llmProviderCall.ProviderFactory;
type ProviderInput = llmProviderCall.ProviderInput;

/** Explicit reload fixtures; custom values verify round-trip rather than production defaults. */
const RELOAD_RESET_TIMEOUT_MS = 1_000;
const CHANGED_RESET_TIMEOUT_MS = 2_000;
const RELOAD_PROVIDER_TIMEOUT_MS = 1_000;
const RELOAD_RETRY_DELAY_MS = 20;
const RELOAD_OLD_CALL_TIMEOUT_MS = 1_234;
const RELOAD_NEW_CALL_TIMEOUT_MS = 9_876;
const OLD_REENTRY_PROBE_TIMEOUT_MS = 1_111;
const NEW_REENTRY_PROBE_TIMEOUT_MS = 2_222;
const SHARED_ENTRY_A_PROBE_TIMEOUT_MS = 1_100;
const SHARED_ENTRY_B_PROBE_TIMEOUT_MS = 2_200;

function createSink() {
  const emitted: LLMEvent[] = [];
  const sink: LLMEventSink = { emit(e: LLMEvent) { emitted.push(e); } };
  return { sink, emitted };
}

describe('phase 320 Step A: reloadConfig', () => {
  it('reload 后 primary 指向新 provider config', async () => {
    const { sink } = createSink();
    const orch = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'k1', identity: 'k1' }, model: 'm1', apiFormat: 'anthropic' },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

        providerFactory: mockProviderFactory,
      });

    const beforePrimary = internalsOf(orch).providerRuntime.primary();
    expect(beforePrimary.name).toBe('p1');

    orch.reloadConfig({
      primary: { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'k2', identity: 'k2' }, model: 'm2', apiFormat: 'openai' },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

      providerFactory: mockProviderFactory,
    });

    const afterPrimary = internalsOf(orch).providerRuntime.primary();
    expect(afterPrimary.name).toBe('p2');
    expect(afterPrimary).not.toBe(beforePrimary);
  });

  it('reload 不换 orchestrator 对象引用（持有引用的调用方自动看到新 provider）', () => {
    const { sink } = createSink();
    const orch = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'k1', identity: 'k1' }, model: 'm1', apiFormat: 'anthropic' },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

        providerFactory: mockProviderFactory,
      });

    const ref: { llm: LLMOrchestratorImpl } = { llm: orch };

    ref.llm.reloadConfig({
      primary: { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'k2', identity: 'k2' }, model: 'm2', apiFormat: 'openai' },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

      providerFactory: mockProviderFactory,
    });

    expect(ref.llm).toBe(orch);
    expect(internalsOf(ref.llm).providerRuntime.primary().name).toBe('p2');
  });

  it('fallbacks 数量变更：1 → 0', () => {
    const { sink } = createSink();
    const orch = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'k1', identity: 'k1' }, model: 'm1', apiFormat: 'anthropic' },
      fallbacks: [
        { providerId: 'fb1', authentication: { kind: 'api_key' as const, value: 'kfb', identity: 'kfb' }, model: 'mfb', apiFormat: 'openai' },
      ],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

        providerFactory: mockProviderFactory,
      });

    expect(internalsOf(orch).providerRuntime.fallbacks().length).toBe(1);

    orch.reloadConfig({
      primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'k1', identity: 'k1' }, model: 'm1', apiFormat: 'anthropic' },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

      providerFactory: mockProviderFactory,
    });

    expect(internalsOf(orch).providerRuntime.fallbacks().length).toBe(0);
  });

  it('provider 身份视图重建：reload 后 providerIds 数 = 1 + fallbacks 数，且不重建 breaker', () => {
    const { sink } = createSink();
    const orch = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'k1', identity: 'k1' }, model: 'm1', apiFormat: 'anthropic' },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,
      circuitBreaker: { failureThreshold: 3, resetTimeoutMs: RELOAD_RESET_TIMEOUT_MS },

        providerFactory: mockProviderFactory,
      });

    expect(internalsOf(orch).providerRuntime.providerIds()).toHaveLength(1);
    expect((orch as any).breakers).toBeUndefined();

    orch.reloadConfig({
      primary: { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'k2', identity: 'k2' }, model: 'm2', apiFormat: 'openai' },
      fallbacks: [
        { providerId: 'fb1', authentication: { kind: 'api_key' as const, value: 'kfb1', identity: 'kfb1' }, model: 'mfb1', apiFormat: 'anthropic' },
        { providerId: 'fb2', authentication: { kind: 'api_key' as const, value: 'kfb2', identity: 'kfb2' }, model: 'mfb2', apiFormat: 'openai' },
      ],
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,
      circuitBreaker: { failureThreshold: 3, resetTimeoutMs: RELOAD_RESET_TIMEOUT_MS },

      providerFactory: mockProviderFactory,
    });

    expect(internalsOf(orch).providerRuntime.providerIds()).toHaveLength(3);
    expect((orch as any).breakers).toBeUndefined();
  });

  it('events sink 引用保持（reload 不换 events）', () => {
    const { sink } = createSink();
    const orch = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'k1', identity: 'k1' }, model: 'm1', apiFormat: 'anthropic' },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

        providerFactory: mockProviderFactory,
      });

    const eventsBefore = (orch as any).events;
    orch.reloadConfig({
      primary: { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'k2', identity: 'k2' }, model: 'm2', apiFormat: 'openai' },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

      providerFactory: mockProviderFactory,
    });
    const eventsAfter = (orch as any).events;
    expect(eventsAfter).toBe(eventsBefore);
  });

  it('reloadConfig 缺省不物化旧 circuit breaker 配置', () => {
    const { sink } = createSink();
    const cfgA = createGlobalConfigSchema().parse({
      llm: {
        primary: {
          provider_id: 'custom:anthropic', api_format: 'anthropic', auth_profile: 'api_key',
          api_key: 'kA', model: 'mA', base_url: 'https://api.anthropic.com',
        },
      },
    });
    const orch = new LLMOrchestratorImpl(toOrchestratorConfig(resolveLLMConfig(cfgA), {
      lifecycle: { mode: 'ephemeral' },
      events: sink,
      providerFactory: mockProviderFactory,
    }));
    expect(internalsOf(orch).providerRuntime.providerIds()).toHaveLength(1);
    expect(internalsOf(orch).providerRuntime.config().circuitBreaker).toBeUndefined();
    expect((orch as any).breakers).toBeUndefined();

    const cfgB = createGlobalConfigSchema().parse({
      llm: {
        primary: {
          provider_id: 'custom:openai', api_format: 'openai', auth_profile: 'api_key',
          api_key: 'kB', model: 'mB', base_url: 'https://api.openai.com/v1',
        },
        fallbacks: [
          {
            provider_id: 'custom:anthropic', api_format: 'anthropic', auth_profile: 'api_key',
            api_key: 'kA', model: 'mA', base_url: 'https://api.anthropic.com',
          },
        ],
      },
    });
    orch.reloadConfig(toOrchestratorConfig(resolveLLMConfig(cfgB), {
      lifecycle: { mode: 'ephemeral' },
      events: sink,
      providerFactory: mockProviderFactory,
    }));
    expect(internalsOf(orch).providerRuntime.providerIds()).toHaveLength(2);
    expect((orch as any).breakers).toBeUndefined();
  });

  it('Phase 899: reloadConfig 淘汰不在新 config 中的旧 provider', () => {
    const { sink, emitted } = createSink();
    const cfgA = { providerId: 'pA', authentication: { kind: 'api_key' as const, value: 'kA', identity: 'kA' }, model: 'mA', apiFormat: 'anthropic' as const };
    const cfgB = { providerId: 'pB', authentication: { kind: 'api_key' as const, value: 'kB', identity: 'kB' }, model: 'mB', apiFormat: 'openai' as const };

    const orch = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: cfgA,
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

        providerFactory: mockProviderFactory,
      });
    const pA = internalsOf(orch).providerRuntime.primary();
    const cache: Map<string, unknown> = internalsOf(orch).providerRuntime.clientCache;

    orch.reloadConfig({
      primary: cfgB,
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

      providerFactory: mockProviderFactory,
    });
    const pB = internalsOf(orch).providerRuntime.primary();
    expect(pB).not.toBe(pA);
    // 旧 provider 应从 cache 移除
    expect(Array.from(cache.values()).includes(pA)).toBe(false);

    // 切回旧 config 时，旧实例已被淘汰，应创建新实例（cache miss）
    orch.reloadConfig({
      primary: cfgA,
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
      events: sink,

      providerFactory: mockProviderFactory,
    });
    const pA2 = internalsOf(orch).providerRuntime.primary();
    expect(pA2).not.toBe(pA);

    const misses = emitted.filter(e => e.type === 'sdk_client_cache_miss');
    expect(misses.length).toBeGreaterThanOrEqual(2);
  });

  it('视图准备失败保留最后提交视图与旧 primary', () => {
    const { sink } = createSink();
    let fail = false;
    const providerFactory = {
      create(input: Parameters<typeof mockProviderFactory.create>[0]) {
        if (fail) throw new Error('prepare failed');
        return mockProviderFactory.create(input);
      },
    };
    const orch = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'p1', authentication: { kind: 'api_key' as const, value: 'k1', identity: 'k1' }, model: 'm1', apiFormat: 'anthropic' },
      maxAttempts: 1,
      retryDelayMs: 0,
      events: sink,
      providerFactory,
    });
    const active = internalsOf(orch).providerRuntime.currentView();
    const primary = internalsOf(orch).providerRuntime.primary();
    fail = true;

    expect(() => orch.reloadConfig({
      primary: { providerId: 'p2', authentication: { kind: 'api_key' as const, value: 'k2', identity: 'k2' }, model: 'm2', apiFormat: 'openai' },
      maxAttempts: 3,
      retryDelayMs: RELOAD_RETRY_DELAY_MS,
      events: sink,
      providerFactory,
    })).toThrow('prepare failed');
    expect(internalsOf(orch).providerRuntime.currentView()).toBe(active);
    expect(internalsOf(orch).providerRuntime.primary()).toBe(primary);
    expect(internalsOf(orch).providerRuntime.configGeneration()).toBe(active.generation);
  });
});


describe('Phase 2027 selective runtime reload', () => {
  const policy = { failureThreshold: 3, resetTimeoutMs: RELOAD_RESET_TIMEOUT_MS };
  const primary = { providerId: 'primary', authentication: { kind: 'api_key' as const, value: 'kp', identity: 'kp' }, model: 'mp', apiFormat: 'anthropic' as const, defaults: { temperature: 0, timeoutMs: RELOAD_PROVIDER_TIMEOUT_MS } };
  const fallbackA = { providerId: 'fallback-a', authentication: { kind: 'api_key' as const, value: 'ka', identity: 'ka' }, model: 'ma', apiFormat: 'anthropic' as const, defaults: { temperature: 0, timeoutMs: RELOAD_PROVIDER_TIMEOUT_MS } };
  const fallbackB = { providerId: 'fallback-b', authentication: { kind: 'api_key' as const, value: 'kb', identity: 'kb' }, model: 'mb', apiFormat: 'anthropic' as const, defaults: { temperature: 0, timeoutMs: RELOAD_PROVIDER_TIMEOUT_MS } };
  const baseConfig = (sink: LLMEventSink) => ({
    lifecycle: { mode: 'ephemeral' as const },
    primary,
    fallbacks: [fallbackA, fallbackB],
    maxAttempts: 1,
    retryDelayMs: 0, // 禁用重试等待；reload 测试不真实退避。
    events: sink,
    circuitBreaker: policy,
    providerFactory: mockProviderFactory,
  });

  it('只改 fallback B 时保留 primary/A 的 waiting 与 lastError', () => {
    const { sink } = createSink();
    const orch = new LLMOrchestratorImpl(baseConfig(sink));
    const ids = [...internalsOf(orch).providerRuntime.providerIds()] as string[];
    const records = ids.map((providerId, i) => ({
      providerId,
      operationalIdentity: internalsOf(orch).providerRuntime.operationalIdentities()[i],
      status: 'waiting',
      retryAt: i + 1,
      lastError: { class: 'transient', at: i + 1, message: `offline-${i}` },
    }));
    replaceProviderStates(orch, records);

    orch.reloadConfig({
      ...baseConfig(sink),
      fallbacks: [fallbackA, { ...fallbackB, model: 'mb-new' }],
    });

    expect(providerStatesOf(orch)).toHaveLength(3);
    expect(providerStatesOf(orch)[0]).toEqual(records[0]);
    expect(providerStatesOf(orch)[1]).toEqual(records[1]);
    expect(providerStatesOf(orch)[2]).toMatchObject({ providerId: ids[2], status: 'available' });
    expect(providerStatesOf(orch)[2]).not.toHaveProperty('lastError');
    expect((orch as any).breakers).toBeUndefined();
  });

  it('raw 兼容输入的 adapter behavior 变化清除该条目健康与选择', () => {
    const { sink } = createSink();
    const orch = new LLMOrchestratorImpl(baseConfig(sink));
    const id = internalsOf(orch).providerRuntime.providerIds()[0];
    const adapter = internalsOf(orch).providerRuntime.primary();
    const record = {
      providerId: id,
      operationalIdentity: internalsOf(orch).providerRuntime.operationalIdentities()[0],
      status: 'waiting',
      retryAt: 1,
      lastError: { class: 'transient', at: 1, message: 'offline' },
      lastSuccessAt: 1,
      cacheValidUntil: 2,
    };
    replaceProviderStates(orch, providerStatesOf(orch).map((provider, index) => index === 0 ? record : provider));

    orch.reloadConfig({ ...baseConfig(sink), primary: { ...primary, defaults: { ...primary.defaults, temperature: 1 } } });

    expect(internalsOf(orch).providerRuntime.providerIds()[0]).toBe(id);
    expect(providerStatesOf(orch)[0]).toMatchObject({
      providerId: id,
      status: 'available',
      previousOperationalIdentity: record.operationalIdentity,
      operationalChangeReason: 'operational_identity_changed',
    });
    expect(providerStatesOf(orch)[0]).not.toHaveProperty('lastError');
    expect(providerStatesOf(orch)[0]).not.toHaveProperty('lastSuccessAt');
    expect(lastSuccessProviderOf(orch)).toBeNull();
    expect(internalsOf(orch).providerRuntime.primary()).not.toBe(adapter);
  });

  it('breaker 策略变化只更新配置，providerStates 仍按身份保留', () => {
    const { sink } = createSink();
    const orch = new LLMOrchestratorImpl(baseConfig(sink));
    const ids = [...internalsOf(orch).providerRuntime.providerIds()] as string[];
    const record = {
      providerId: ids[0],
      operationalIdentity: internalsOf(orch).providerRuntime.operationalIdentities()[0],
      status: 'waiting',
      retryAt: 1,
      lastError: { class: 'transient', at: 1, message: 'offline' },
    };
    replaceProviderStates(orch, providerStatesOf(orch).map((provider, index) => index === 0 ? record : provider));

    orch.reloadConfig({
      ...baseConfig(sink),
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: CHANGED_RESET_TIMEOUT_MS },
    });

    expect(internalsOf(orch).providerRuntime.config().circuitBreaker.failureThreshold).toBe(5);
    expect(internalsOf(orch).providerRuntime.config().circuitBreaker.resetTimeoutMs).toBe(CHANGED_RESET_TIMEOUT_MS);
    expect(providerStatesOf(orch)[0]).toEqual(record);
    expect((orch as any).breakers).toBeUndefined();
  });

  it('reload 后旧流正常完成但不写回 last-success', async () => {
    const { sink } = createSink();
    let releaseDone!: () => void;
    const doneGate = new Promise<void>(resolve => { releaseDone = resolve; });
    const adapter = {
      name: 'primary',
      model: 'mp',
      async call() { return { content: [], stop_reason: 'end_turn' } as LLMResponse; },
      async *stream() {
        yield { type: 'text_delta' as const, delta: 'old-stream' };
        await doneGate;
        yield { type: 'done' as const };
      },
    };
    const config = {
      ...baseConfig(sink),
      fallbacks: [],
      providerFactory: legacyProviderFactory((_connection) => adapter),
    };
    const orch = new LLMOrchestratorImpl(config);
    const stream = orch.stream({});
    expect((await stream.next()).value).toMatchObject({ type: 'text_delta' });
    const pending = stream.next();
    const generation = internalsOf(orch).providerRuntime.configGeneration();

    orch.reloadConfig(config);
    expect(internalsOf(orch).providerRuntime.configGeneration()).toBe(generation + 1);
    releaseDone();
    expect((await pending).value).toMatchObject({ type: 'done' });
    expect((await stream.next()).done).toBe(true);
    expect(lastSuccessProviderOf(orch)).toBeNull();
  });

  it('reload 换 entry 后旧 invocation 的失败审计保留旧 ID 且不写新健康', async () => {
    const { sink, emitted } = createSink();
    let markOldCallStarted!: () => void;
    const oldCallStarted = new Promise<void>(resolve => { markOldCallStarted = resolve; });
    let failOldCall!: (error: Error) => void;
    const oldCalls: LLMCallOptions[] = [];
    const oldAdapter = {
      name: 'old-primary',
      model: 'old-model',
      call: (options: LLMCallOptions) => {
        oldCalls.push(options);
        markOldCallStarted();
        return new Promise<LLMResponse>((_resolve, reject) => { failOldCall = reject; });
      },
    };
    const newAdapter = {
      name: 'new-primary',
      model: 'new-model',
      async call() { return { content: [], stop_reason: 'end_turn' } as LLMResponse; },
    };
    const oldInput = { ...primary, providerId: 'old-primary', model: 'old-model' };
    const newInput = { ...primary, providerId: 'new-primary', model: 'new-model' };
    const oldCandidate = {
      ...durableProviderCandidate(oldInput, providerEntryId('reload-old-primary')),
      callDefaults: { timeoutMs: RELOAD_OLD_CALL_TIMEOUT_MS, temperature: 0.25 },
    };
    const newCandidate = {
      ...durableProviderCandidate(newInput, providerEntryId('reload-new-primary')),
      callDefaults: { timeoutMs: RELOAD_NEW_CALL_TIMEOUT_MS, temperature: 0.75 },
    };
    const config = {
      ...baseConfig(sink),
      primary: oldCandidate,
      fallbacks: [],
      providerFactory: legacyProviderFactory(connection =>
        connection.providerId === 'old-primary' ? oldAdapter : newAdapter),
    };
    const orch = new LLMOrchestratorImpl(config);
    const oldProviderId = internalsOf(orch).providerRuntime.providerIds()[0]!;
    const pending = orch.call({
      messages: [], temperature: 0, maxTokens: 77, model: 'bound-request-model',
    });
    await oldCallStarted;

    orch.reloadConfig({
      ...config,
      primary: newCandidate,
    });
    const newProviderId = internalsOf(orch).providerRuntime.providerIds()[0]!;
    expect(newProviderId).not.toBe(oldProviderId);
    failOldCall(new Error('old primary offline'));
    const error = await pending.then(() => undefined, reason => reason);

    expect(error).toMatchObject({
      failures: [expect.objectContaining({ providerId: oldProviderId })],
    });
    expect(oldCalls).toHaveLength(1);
    expect(oldCalls[0]).toMatchObject({
      temperature: 0,
      maxTokens: 77,
      model: 'bound-request-model',
      timeoutMs: RELOAD_OLD_CALL_TIMEOUT_MS,
      callDefaults: { timeoutMs: RELOAD_OLD_CALL_TIMEOUT_MS, temperature: 0.25 },
    });
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'call_attempt_result', outcome: 'failure', providerId: oldProviderId,
    }));
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'call_selection', outcome: 'exhausted',
    }));
    const newState = providerStatesOf(orch).find(provider => provider.providerId === newProviderId);
    expect(newState).toMatchObject({ status: 'available' });
    expect(newState?.lastError).toBeUndefined();
    const evidence = internalsOf(orch).instanceStateStore.state.configurationEvidence;
    const oldViewId = evidence.invocations[0]?.binding.kind === 'bound'
      ? evidence.invocations[0].binding.viewId
      : undefined;
    expect(evidence.retiredHealth.find(entry => entry.viewId === oldViewId)?.providers)
      .toEqual([expect.objectContaining({ providerId: oldProviderId, status: 'waiting' })]);
  });
});


describe('Phase 2272 Step B complete-candidate management probes', () => {
  const probeInput = {
    providerId: 'primary',
    authentication: { kind: 'api_key' as const, value: 'kp', identity: 'kp' },
    model: 'mp', apiFormat: 'anthropic' as const,
    defaults: { temperature: 0, timeoutMs: RELOAD_PROVIDER_TIMEOUT_MS },
  };
  const probeBaseConfig = (sink: LLMEventSink) => ({
    lifecycle: { mode: 'ephemeral' as const },
    primary: probeInput,
    maxAttempts: 1,
    retryDelayMs: 0,
    events: sink,
    providerFactory: mockProviderFactory,
  });

  it('uses the old complete candidate through synchronous reload reentry and leaves new health untouched', async () => {
    const emitted: LLMEvent[] = [];
    const oldRequests: LLMCallOptions[] = [];
    const newRequests: LLMCallOptions[] = [];
    let releaseOld!: () => void;
    const oldAdapter = {
      name: 'old-sdk', model: 'old-model',
      call: (options: LLMCallOptions) => {
        oldRequests.push(options);
        return new Promise<LLMResponse>(resolve => { releaseOld = () => resolve({ content: [], stop_reason: 'end_turn' }); });
      },
    };
    const newAdapter = {
      name: 'new-sdk', model: 'new-model',
      call: async (options: LLMCallOptions) => {
        newRequests.push(options);
        return { content: [], stop_reason: 'end_turn' } as LLMResponse;
      },
    };
    const oldInput = { ...probeInput, providerId: 'old-reentry', model: 'old-model' };
    const newInput = { ...probeInput, providerId: 'new-reentry', model: 'new-model' };
    const oldCandidate = {
      ...durableProviderCandidate(oldInput, providerEntryId('probe-old-reentry')),
      callDefaults: { timeoutMs: OLD_REENTRY_PROBE_TIMEOUT_MS, maxTokens: 11, temperature: 0.1 },
      displayName: 'Old configured',
    };
    const newCandidate = {
      ...durableProviderCandidate(newInput, providerEntryId('probe-new-reentry')),
      callDefaults: { timeoutMs: NEW_REENTRY_PROBE_TIMEOUT_MS, maxTokens: 22, temperature: 0.2 },
      displayName: 'New configured',
    };
    let owner!: LLMOrchestratorImpl;
    let reloaded = false;
    const sink: LLMEventSink = {
      emit(event) {
        emitted.push(event);
        if (event.type === 'probe_target_selected' && !reloaded) {
          reloaded = true;
          owner.reloadConfig({ ...config, primary: newCandidate });
        }
      },
    };
    const config = {
      ...probeBaseConfig(sink),
      primary: oldCandidate,
      fallbacks: [],
      providerFactory: legacyProviderFactory(connection =>
        connection.providerId === 'old-reentry' ? oldAdapter : newAdapter),
    };
    owner = new LLMOrchestratorImpl(config);
    const oldViewId = internalsOf(owner).providerRuntime.currentView().viewId;

    const pending = owner.probe();
    expect(oldRequests).toHaveLength(1);
    expect(reloaded).toBe(true);
    const newViewId = internalsOf(owner).providerRuntime.currentView().viewId;
    expect(newViewId).not.toBe(oldViewId);
    expect(oldRequests[0]).toMatchObject({
      timeoutMs: OLD_REENTRY_PROBE_TIMEOUT_MS,
      maxTokens: 11,
      callDefaults: { timeoutMs: OLD_REENTRY_PROBE_TIMEOUT_MS, maxTokens: 11, temperature: 0.1 },
    });
    releaseOld();
    await expect(pending).resolves.toMatchObject({ ok: true, provider: 'Old configured' });

    const newProviderId = internalsOf(owner).providerRuntime.currentView().candidates[0]!.providerId;
    expect(providerStatesOf(owner).find(provider => provider.providerId === newProviderId)).toMatchObject({
      status: 'available',
    });
    expect(providerStatesOf(owner).find(provider => provider.providerId === newProviderId)?.lastError).toBeUndefined();
    expect(providerStatesOf(owner).find(provider => provider.providerId === newProviderId)?.lastSuccessAt).toBeUndefined();

    await expect(owner.probe()).resolves.toMatchObject({ ok: true, provider: 'New configured' });
    expect(newRequests).toHaveLength(1);
    expect(newRequests[0]).toMatchObject({
      timeoutMs: NEW_REENTRY_PROBE_TIMEOUT_MS,
      maxTokens: 22,
      callDefaults: { timeoutMs: NEW_REENTRY_PROBE_TIMEOUT_MS, maxTokens: 22, temperature: 0.2 },
    });
    const selected = emitted.filter(event => event.type === 'probe_target_selected');
    const terminals = emitted.filter(event => event.type === 'probe_result');
    expect(selected).toEqual([
      expect.objectContaining({ probeId: expect.any(String), viewId: oldViewId, provider: 'Old configured', model: 'old-model' }),
      expect.objectContaining({ probeId: expect.any(String), viewId: newViewId, provider: 'New configured', model: 'new-model' }),
    ]);
    expect(terminals).toEqual([
      expect.objectContaining({
        probeId: selected[0]?.probeId, viewId: oldViewId, provider: 'Old configured', model: 'old-model',
        outcome: 'success', viewStatus: 'retired',
      }),
      expect.objectContaining({
        probeId: selected[1]?.probeId, viewId: newViewId, provider: 'New configured', model: 'new-model',
        outcome: 'success', viewStatus: 'active',
      }),
    ]);
    expect(selected[0]?.probeId).not.toBe(selected[1]?.probeId);
    await owner.close();
  });

  it('keeps labels, limits and defaults independent for reordered candidates sharing one adapter', async () => {
    const { sink, emitted } = createSink();
    const requests: LLMCallOptions[] = [];
    const shared = {
      name: 'shared-sdk', model: 'shared-model',
      call: async (options: LLMCallOptions) => {
        requests.push(options);
        return { content: [], stop_reason: 'end_turn' } as LLMResponse;
      },
    };
    const entryA = {
      input: probeInput,
      callDefaults: { timeoutMs: SHARED_ENTRY_A_PROBE_TIMEOUT_MS, maxTokens: 11, temperature: 0.1 },
      displayName: 'Entry A',
    };
    const entryB = {
      input: probeInput,
      callDefaults: { timeoutMs: SHARED_ENTRY_B_PROBE_TIMEOUT_MS, maxTokens: 22, temperature: 0.2 },
      displayName: 'Entry B',
    };
    const config = {
      ...probeBaseConfig(sink),
      primary: entryA,
      fallbacks: [entryB],
      providerFactory: legacyProviderFactory(() => shared),
    };
    const owner = new LLMOrchestratorImpl(config);
    const initialView = internalsOf(owner).providerRuntime.currentView();
    expect(initialView.candidates.map(candidate => candidate.adapter)).toEqual([shared, shared]);
    expect(initialView.candidates.map(candidate => candidate.probeLimits)).toEqual([
      { timeoutMs: SHARED_ENTRY_A_PROBE_TIMEOUT_MS, maxTokens: 11 },
      { timeoutMs: SHARED_ENTRY_B_PROBE_TIMEOUT_MS, maxTokens: 22 },
    ]);

    await expect(owner.probe()).resolves.toMatchObject({ ok: true, provider: 'Entry A' });
    owner.reloadConfig({ ...config, primary: entryB, fallbacks: [entryA] });
    await expect(owner.probe()).resolves.toMatchObject({ ok: true, provider: 'Entry B' });

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      timeoutMs: SHARED_ENTRY_A_PROBE_TIMEOUT_MS, maxTokens: 11,
      callDefaults: { timeoutMs: SHARED_ENTRY_A_PROBE_TIMEOUT_MS, maxTokens: 11, temperature: 0.1 },
    });
    expect(requests[1]).toMatchObject({
      timeoutMs: SHARED_ENTRY_B_PROBE_TIMEOUT_MS, maxTokens: 22,
      callDefaults: { timeoutMs: SHARED_ENTRY_B_PROBE_TIMEOUT_MS, maxTokens: 22, temperature: 0.2 },
    });
    expect(emitted.filter(event => event.type === 'probe_target_selected')).toEqual([
      expect.objectContaining({ provider: 'Entry A', viewId: initialView.viewId }),
      expect.objectContaining({ provider: 'Entry B', viewId: internalsOf(owner).providerRuntime.currentView().viewId }),
    ]);
    expect(owner.getProviderInfo()).toEqual({ name: 'Entry B', model: 'shared-model', isFallback: false });
    expect(owner.snapshot().providers.map(provider => provider.provider)).toEqual(['Entry B', 'Entry A']);
    await owner.close();
  });
});

describe('Phase 2318 durable omitted-identity credential rotation', () => {
  it('persists the operational identity change and does not inherit old credential health', async () => {
    const dir = createTrackedTempDirSync('chestnut-phase2318-durable-');
    const fs = new NodeFileSystem({ baseDir: dir });
    const { sink } = createSink();
    const calls: string[] = [];
    const providerFactory: ProviderFactory = {
      create(input) {
        const handle = createProviderFromInput(input);
        return {
          descriptor: handle.descriptor,
          provider: {
            ...handle.provider,
            call: async () => {
              calls.push(input.authentication.value);
              return { content: [], stop_reason: 'end_turn' } as LLMResponse;
            },
          },
        };
      },
    };
    const entryId = providerEntryId('phase2318-durable-default-identity');
    const inputFor = (value: string): ProviderInput => ({
      baseUrl: 'https://same-endpoint.test/v1',
      model: 'same-model',
      protocol: 'openai',
      authentication: { kind: 'api_key', value },
    });
    const configFor = (value: string): LLMOrchestratorConfig => ({
      primary: { entryId, input: inputFor(value), callDefaults: {} },
      maxAttempts: 1,
      retryDelayMs: 0, // 禁用重试等待；本 fixture 只测持久化身份变化与健康隔离。
      events: sink,
      providerFactory,
      lifecycle: { mode: 'durable', fs },
    });

    const owner = new LLMOrchestratorImpl(configFor('durable-key-a'));
    const providerId = owner.getProviderIdentities()[0]!;
    const oldIdentity = internalsOf(owner).providerRuntime.operationalIdentities()[0]!;
    await owner.call({ messages: [] });
    expect(calls).toEqual(['durable-key-a']);

    const ledger = internalsOf(owner).recoveryController;
    ledger.noteFailure({ kind: 'management', view: ledger.currentView() }, [{
      providerId,
      providerLabel: 'primary',
      errorClass: 'transient',
      message: 'old credential health',
      occurredAtMs: Date.now(),
    }]);
    const oldState = structuredClone(providerStatesOf(owner)[0]!);
    expect(oldState).toMatchObject({
      providerId,
      operationalIdentity: oldIdentity,
      status: 'waiting',
      lastError: { message: 'old credential health' },
    });
    const oldViewId = internalsOf(owner).providerRuntime.currentView().viewId;

    owner.reloadConfig(configFor('durable-key-b'));

    const newIdentity = internalsOf(owner).providerRuntime.operationalIdentities()[0]!;
    expect(newIdentity).not.toBe(oldIdentity);
    expect(providerStatesOf(owner)[0]).toEqual({
      providerId,
      operationalIdentity: newIdentity,
      status: 'available',
      previousOperationalIdentity: oldIdentity,
      operationalChangeReason: 'operational_identity_changed',
    });
    expect(providerStatesOf(owner)[0]).not.toHaveProperty('lastError');
    expect(providerStatesOf(owner)[0]).not.toHaveProperty('lastSuccessAt');
    const evidence = internalsOf(owner).instanceStateStore.state.configurationEvidence;
    expect(evidence.retiredHealth.find(entry => entry.viewId === oldViewId)?.providers).toEqual([oldState]);

    await owner.call({ messages: [] });
    expect(calls).toEqual(['durable-key-a', 'durable-key-b']);
    await owner.close();
  });
});
