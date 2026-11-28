import { legacyTestProviderFactory } from '../../helpers/llm-provider.js';
/** Phase2125 Step E：saved revision 驱动、可跨 Runtime 实例重建的应用恢复。 */
import { describe, expect, it, vi } from 'vitest';
import { Runtime } from '../../../src/core/runtime/runtime.js';
import type {
  RuntimeConfigApplication,
  RuntimeConfigApplicationFact,
  RuntimeConfigApplicationStore,
} from '../../../src/core/runtime/types.js';
import type {
  DurableOrchestratorConfig,
  LLMOrchestratorConfig,
} from '../../../src/foundation/llm-orchestrator/index.js';

class RecoveryRuntime extends Runtime {
  wire(llm: { reloadConfig: ReturnType<typeof vi.fn> }) {
    (this as any).llm = llm;
  }
  recover() {
    return (this as any)._recoverConfigApplication() as Promise<void>;
  }
  apply() {
    return (this as any)._applyConfigReload(1) as Promise<string | undefined>;
  }
  applied() {
    return {
      revision: (this as any).appliedConfigRevision as string | undefined,
      identity: (this as any).appliedConfigIdentity as string | undefined,
      reloadIdentity: (this as any).appliedConfigReloadIdentity as string | undefined,
    };
  }
}

function config(model: string): LLMOrchestratorConfig {
  return {
    primary: {
      providerId: 'mock',
      model,
      authentication: { kind: 'api_key', value: 'secret' },
      apiFormat: 'anthropic',
    },
    fallbacks: [],
    maxAttempts: 1,
    retryDelayMs: 0, // maxAttempts=1；零延迟同时确保恢复测试不真实等待。
    events: { emit: () => {} },
    providerFactory: legacyTestProviderFactory(() => { throw new Error('not used'); }),
  };
}

function durableConfig(model: string): DurableOrchestratorConfig {
  const legacy = config(model);
  if ('input' in legacy.primary) throw new Error('expected raw legacy fixture');
  return {
    ...legacy,
    primary: {
      entryId: '7f0b9273-38f2-4d5b-9f82-4a32853d228e',
      input: legacy.primary,
      callDefaults: {},
    },
    fallbacks: [],
    lifecycle: { mode: 'durable', fs: {} as never },
  };
}

function application(
  value: DurableOrchestratorConfig,
  savedRevision: string,
  applyIdentity: string,
  operationalIdentity: string,
): RuntimeConfigApplication {
  return Object.freeze({
    config: value,
    savedRevision,
    applyIdentity: Object.freeze({ kind: 'apply' as const, value: applyIdentity }),
    operationalIdentity: Object.freeze({ kind: 'operational' as const, value: operationalIdentity }),
  });
}

function buildProduction(opts: {
  initial: RuntimeConfigApplication;
  saved: RuntimeConfigApplication;
  store: RuntimeConfigApplicationStore;
  reload?: ReturnType<typeof vi.fn>;
  publish?: (identity: string) => Promise<{ previousFact: 'missing' }>;
}) {
  const reload = opts.reload ?? vi.fn();
  const load = vi.fn(async () => opts.saved);
  const wideReload = vi.fn();
  const runtime = new RecoveryRuntime({
    clawId: 'claw-a',
    clawDir: '/unused',
    idleTimeoutMs: 0,
    configApplication: {
      initial: opts.initial,
      load,
      reload,
    },
    configApplicationStore: opts.store,
    ...(opts.publish ? { appliedLLMIdentityPublisher: opts.publish } : {}),
    dependencies: { auditWriter: { write: vi.fn() } },
  } as any);
  runtime.wire({ reloadConfig: wideReload });
  return { runtime, reload, load, wideReload };
}

function memoryStore() {
  let fact: (RuntimeConfigApplicationFact & { clawId: string }) | undefined;
  const record = vi.fn(async (input: RuntimeConfigApplicationFact & { clawId: string }) => {
    fact = input;
    return { kind: 'durable' };
  });
  const store: RuntimeConfigApplicationStore = {
    read: vi.fn(() => fact),
    record,
  };
  return { store, record, current: () => fact };
}

function build(opts: {
  initial: LLMOrchestratorConfig;
  saved: LLMOrchestratorConfig;
  revision: string;
  store: RuntimeConfigApplicationStore;
  reload?: ReturnType<typeof vi.fn>;
  publish?: (identity: string) => Promise<{ previousFact: 'missing' }>;
  savedIdentity?: string;
  savedReloadIdentity?: string;
  initialIdentity?: string;
  initialReloadIdentity?: string;
}) {
  const reload = opts.reload ?? vi.fn();
  const llm = { reloadConfig: reload };
  const runtime = new RecoveryRuntime({
    clawId: 'claw-a',
    clawDir: '/unused',
    llmConfig: opts.initial,
    idleTimeoutMs: 0,
    configReloader: () => ({
      config: opts.saved,
      revision: opts.revision,
      identity: opts.savedIdentity,
      reloadIdentity: opts.savedReloadIdentity,
    }),
    configIdentityOf: (value) => `identity-${value.primary.model}`,
    initialConfigIdentity: opts.initialIdentity,
    initialConfigReloadIdentity: opts.initialReloadIdentity,
    configApplicationStore: opts.store,
    ...(opts.publish ? { appliedLLMIdentityPublisher: opts.publish } : {}),
    dependencies: { auditWriter: { write: vi.fn() } },
  } as any);
  runtime.wire(llm);
  return { runtime, reload };
}

describe('LLM configuration reload recovery', () => {
  it('无 inbox 时按 saved revision 应用；下一进程对相同事实幂等', async () => {
    const persistent = memoryStore();
    const first = build({
      initial: config('old'), saved: config('new'), revision: '2', store: persistent.store,
    });
    await first.runtime.recover();
    expect(first.reload).toHaveBeenCalledOnce();
    expect(persistent.current()).toMatchObject({
      revision: '2', identity: 'identity-new', outcome: 'applied', publishPending: false,
    });

    const restarted = build({
      initial: config('new'), saved: config('new'), revision: '2', store: persistent.store,
    });
    await restarted.runtime.recover();
    expect(restarted.reload).not.toHaveBeenCalled();
    expect(persistent.record).toHaveBeenCalledTimes(1);
  });

  it('apply 失败持久化失败事实，重启可重试并成功', async () => {
    const persistent = memoryStore();
    const failed = build({
      initial: config('old'), saved: config('new'), revision: '4', store: persistent.store,
      reload: vi.fn(() => { throw new Error('apply rejected'); }),
    });
    await failed.runtime.recover();
    expect(persistent.current()).toMatchObject({
      revision: '4', identity: 'identity-new', outcome: 'failed', publishPending: false,
    });

    const restarted = build({
      initial: config('old'), saved: config('new'), revision: '4', store: persistent.store,
    });
    await restarted.runtime.recover();
    expect(restarted.reload).toHaveBeenCalledOnce();
    expect(persistent.current()).toMatchObject({
      revision: '4', identity: 'identity-new', outcome: 'applied', publishPending: false,
    });
  });

  it('相同 identity 的新 saved revision 只推进事实，不重复 reload', async () => {
    const persistent = memoryStore();
    await persistent.record({
      clawId: 'claw-a', processId: 1, revision: '4', identity: 'identity-same',
      outcome: 'applied', publishPending: false,
    });
    const runtime = build({
      initial: config('same'), saved: config('same'), revision: '5', store: persistent.store,
    });
    await runtime.runtime.recover();
    expect(runtime.reload).not.toHaveBeenCalled();
    expect(persistent.current()).toMatchObject({ revision: '5', outcome: 'applied' });
  });

  it('credentialRef 变化即使 secret/operational 相同也 reload，ready 只发布 operational identity', async () => {
    const persistent = memoryStore();
    const publish = vi.fn().mockResolvedValue({ previousFact: 'missing' as const });
    const runtime = build({
      initial: config('same'), saved: config('same'), revision: '8', store: persistent.store,
      initialIdentity: 'identity-same', initialReloadIdentity: 'stable-a:identity-same',
      savedIdentity: 'identity-same', savedReloadIdentity: 'stable-b:identity-same', publish,
    });
    await runtime.runtime.recover();
    expect(runtime.reload).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith('identity-same');
    expect(persistent.current()).toMatchObject({ identity: 'identity-same', outcome: 'applied' });

    const restarted = build({
      initial: config('same'), saved: config('same'), revision: '8', store: persistent.store,
      initialIdentity: 'identity-same', initialReloadIdentity: 'stable-b:identity-same',
      savedIdentity: 'identity-same', savedReloadIdentity: 'stable-b:identity-same',
    });
    await restarted.runtime.recover();
    expect(restarted.reload).not.toHaveBeenCalled();
  });

  it('启动与重读共用完整 apply key，幂等返回同一恢复 revision', async () => {
    const persistent = memoryStore();
    const applyIdentity = 'a'.repeat(64);
    const runtime = build({
      initial: config('same'), saved: config('same'), revision: '9', store: persistent.store,
      initialIdentity: 'operational-same', initialReloadIdentity: applyIdentity,
      savedIdentity: 'operational-same', savedReloadIdentity: applyIdentity,
    });
    await runtime.runtime.recover();
    expect(runtime.reload).not.toHaveBeenCalled();
    expect(runtime.runtime.applied()).toEqual({
      revision: applyIdentity.slice(0, 16),
      identity: 'operational-same',
      reloadIdentity: applyIdentity,
    });
    await expect(runtime.runtime.apply()).resolves.toBe(applyIdentity.slice(0, 16));
    expect(runtime.reload).not.toHaveBeenCalled();
  });

  it('相同 16 hex 前缀的不同完整 apply key 仍应用，发布保持 operational identity', async () => {
    const persistent = memoryStore();
    const prefix = '0123456789abcdef';
    const initialApplyIdentity = `${prefix}${'0'.repeat(48)}`;
    const savedApplyIdentity = `${prefix}${'1'.repeat(48)}`;
    const publish = vi.fn().mockResolvedValue({ previousFact: 'missing' as const });
    const runtime = build({
      initial: config('same'), saved: config('same'), revision: '10', store: persistent.store,
      initialIdentity: 'operational-same', initialReloadIdentity: initialApplyIdentity,
      savedIdentity: 'operational-same', savedReloadIdentity: savedApplyIdentity, publish,
    });
    await expect(runtime.runtime.apply()).resolves.toBe(prefix);
    expect(runtime.reload).toHaveBeenCalledOnce();
    expect(runtime.runtime.applied()).toEqual({
      revision: prefix, identity: 'operational-same', reloadIdentity: savedApplyIdentity,
    });
    expect(publish).toHaveBeenCalledWith('operational-same');
    expect(persistent.current()).toMatchObject({
      revision: '10', identity: 'operational-same', outcome: 'applied', publishPending: false,
    });
  });

  it('apply 失败保留旧完整标识，同快照重试成功后幂等', async () => {
    const persistent = memoryStore();
    const initialApplyIdentity = 'b'.repeat(64);
    const savedApplyIdentity = 'c'.repeat(64);
    const reload = vi.fn()
      .mockImplementationOnce(() => { throw new Error('apply rejected'); })
      .mockImplementation(() => {});
    const publish = vi.fn().mockResolvedValue({ previousFact: 'missing' as const });
    const runtime = build({
      initial: config('old'), saved: config('new'), revision: '11', store: persistent.store,
      reload, initialIdentity: 'operational-old', initialReloadIdentity: initialApplyIdentity,
      savedIdentity: 'operational-new', savedReloadIdentity: savedApplyIdentity, publish,
    });
    await runtime.runtime.recover();
    expect(runtime.runtime.applied()).toEqual({
      revision: initialApplyIdentity.slice(0, 16),
      identity: 'operational-old',
      reloadIdentity: initialApplyIdentity,
    });
    expect(persistent.current()).toMatchObject({ outcome: 'failed', identity: 'operational-new' });
    expect(publish).not.toHaveBeenCalled();

    await expect(runtime.runtime.apply()).resolves.toBe(savedApplyIdentity.slice(0, 16));
    expect(runtime.runtime.applied()).toEqual({
      revision: savedApplyIdentity.slice(0, 16),
      identity: 'operational-new',
      reloadIdentity: savedApplyIdentity,
    });
    await expect(runtime.runtime.apply()).resolves.toBe(savedApplyIdentity.slice(0, 16));
    expect(reload).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('publisher 失败保留 pending，下一进程补偿后清除', async () => {
    const persistent = memoryStore();
    const first = build({
      initial: config('old'), saved: config('new'), revision: '7', store: persistent.store,
      publish: vi.fn().mockRejectedValue(new Error('publish failed')),
    });
    await first.runtime.recover();
    expect(persistent.current()).toMatchObject({
      revision: '7', identity: 'identity-new', outcome: 'applied', publishPending: true,
    });

    const publish = vi.fn().mockResolvedValue({ previousFact: 'missing' as const });
    const restarted = build({
      initial: config('new'), saved: config('new'), revision: '7', store: persistent.store,
      publish,
    });
    await restarted.runtime.recover();
    expect(restarted.reload).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith('identity-new');
    expect(persistent.current()).toMatchObject({
      revision: '7', identity: 'identity-new', outcome: 'applied', publishPending: false,
    });
  });

  it('发布失败后的相同快照只补偿发布，不重复 apply', async () => {
    const persistent = memoryStore();
    const initialApplyIdentity = 'd'.repeat(64);
    const savedApplyIdentity = 'e'.repeat(64);
    const publish = vi.fn()
      .mockRejectedValueOnce(new Error('publish failed'))
      .mockResolvedValue({ previousFact: 'missing' as const });
    const runtime = build({
      initial: config('old'), saved: config('new'), revision: '12', store: persistent.store,
      initialIdentity: 'operational-old', initialReloadIdentity: initialApplyIdentity,
      savedIdentity: 'operational-new', savedReloadIdentity: savedApplyIdentity, publish,
    });
    await runtime.runtime.apply();
    expect(persistent.current()).toMatchObject({ outcome: 'applied', publishPending: true });
    await runtime.runtime.apply();
    expect(runtime.reload).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith('operational-new');
    expect(persistent.current()).toMatchObject({ outcome: 'applied', publishPending: false });
  });
});


describe('Runtime production config application port', () => {
  it('uses initial facts for boot deduplication and applies only the loaded durable application', async () => {
    const persistent = memoryStore();
    const prefix = '0123456789abcdef';
    const initial = application(
      durableConfig('old'), '1', `${prefix}${'0'.repeat(48)}`, 'operational-old',
    );
    const saved = application(
      durableConfig('new'), '2', `${prefix}${'1'.repeat(48)}`, 'operational-new',
    );
    const publish = vi.fn().mockResolvedValue({ previousFact: 'missing' as const });
    const runtime = buildProduction({ initial, saved, store: persistent.store, publish });

    await expect(runtime.runtime.recover()).resolves.toBeUndefined();

    expect(runtime.reload).toHaveBeenCalledOnce();
    expect(runtime.reload).toHaveBeenCalledWith(saved.config);
    expect(runtime.wideReload).not.toHaveBeenCalled();
    expect(runtime.runtime.applied()).toEqual({
      revision: prefix,
      identity: 'operational-new',
      reloadIdentity: saved.applyIdentity.value,
    });
    expect(publish).toHaveBeenCalledWith('operational-new');
    expect(persistent.current()).toMatchObject({
      revision: '2', identity: 'operational-new', outcome: 'applied', publishPending: false,
    });

    await expect(runtime.runtime.apply()).resolves.toBe(prefix);
    expect(runtime.reload).toHaveBeenCalledOnce();
    expect(runtime.wideReload).not.toHaveBeenCalled();
  });

  it('keeps the old production baseline after load or narrow apply failure', async () => {
    const persistent = memoryStore();
    const initial = application(durableConfig('old'), '1', 'a'.repeat(64), 'operational-old');
    const saved = application(durableConfig('new'), '2', 'b'.repeat(64), 'operational-new');
    const reload = vi.fn(() => { throw new Error('narrow apply rejected'); });
    const runtime = buildProduction({ initial, saved, store: persistent.store, reload });

    await runtime.runtime.recover();

    expect(runtime.reload).toHaveBeenCalledOnce();
    expect(runtime.wideReload).not.toHaveBeenCalled();
    expect(runtime.runtime.applied()).toEqual({
      revision: 'a'.repeat(16),
      identity: 'operational-old',
      reloadIdentity: initial.applyIdentity.value,
    });
    expect(persistent.current()).toMatchObject({
      revision: '2', identity: 'operational-new', outcome: 'failed',
    });
  });
});
