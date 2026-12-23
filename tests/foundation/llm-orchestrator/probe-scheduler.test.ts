import { durableProviderCandidate, legacyProviderFactory } from './provider-test-fixtures.js';
/**
 * Phase 1933 Step F：进程内探针唤醒调度（scheduleProbe / subscribeReady / close 取消）。
 *
 * 用例：
 * 1. 时间下界：scheduleProbe(t+1000) 在 999ms 时不触发，到点恰触发一次 probe。
 * 2. 重复安排替换：连续 scheduleProbe(t1)/scheduleProbe(t2>t1) → 只按 t2 触发一次。
 * 3. 并发去重：probe 进行中再次 scheduleProbe（已到点）→ 不产生第二次真实 adapter
 *    调用（inflight 去重语义保持），唤醒投递由首发 continuation 承担（恰一次）。
 * 4. 失败退避：持续失败 → probe 失败后自动安排下一次（不早于 probeAllowedAtMs）；
 *    typed Retry-After 由 breaker probeAllowedAtMs 覆盖时下一次不早于其下界。
 * 5. 成功唤醒：失败一次后恢复 → probe 成功 → subscribeReady listener 恰一次。
 * 6. ready 后继续按统一 TTL 自主复检。
 * 7. close 取消：scheduleProbe 后 close() → 任意时长 0 调用 0 投递；close 幂等。
 *
 * 风格：不用 vi.mock，走 providerFactory DI seam（同 in-process-sharing.test.ts）；
 * 定时器用 vi.useFakeTimers + advanceTimersByTimeAsync（async timer 惯例）。
 * durable 用例仅验证进程内调度，使用免刷盘文件系统，不验证磁盘耐久。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createLLMOrchestrator } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../../utils/temp.js';
import { LLM_PROVIDER_SELECTION_TTL_MS } from '../../../src/foundation/llm-orchestrator/index.js';
import { DEFAULT_RETRY_DELAY_MS, LLM_RECOVERY_RETRY_INITIAL_DELAY_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import type {
  LLMEvent,
  LLMEventSink,
  LLMInstanceLifecycle,
  LLMResponse,
} from '../../../src/foundation/llm-orchestrator/index.js';
import {
  LLMNetworkError,
  LLMRateLimitError,
} from '../../../src/foundation/llm-provider/errors.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
import type { ProviderConnection } from './provider-test-fixtures.js';
import { DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/index.js';

const OK_RESPONSE: LLMResponse = {
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
};

/** breaker resetTimeoutMs：测试内统一 5s（退避下界的时间基准）。 */
const RESET_MS = 5_000;
/** transient/rate-limit 无 header 的 recovery owner 初始下界。 */
const RECOVERY_MS = LLM_RECOVERY_RETRY_INITIAL_DELAY_MS;
/** Positive provider fixture; probe timing itself is driven by fake timers. */

function createMockSink() {
  const emitted: LLMEvent[] = [];
  const sink: LLMEventSink = { emit: (event: LLMEvent) => { emitted.push(event); } };
  return { sink, emitted };
}

function providerConfig(name: string): ProviderConnection {
  return { providerId: name, authentication: { kind: 'api_key' as const, value: `key-${name}`, identity: `key-${name}` }, model: `model-${name}`, apiFormat: 'anthropic', defaults: { temperature: 0, timeoutMs: DEFAULT_LLM_TIMEOUT_MS } };
}

type Behavior = 'fail' | 'ok' | 'hang' | 'rate_limit' | 'rate_limit_bounded';

/** 可控行为的 mock adapter（同 in-process-sharing.test.ts 惯例；rate_limit 携带 typed Retry-After）。 */
function createControllableAdapter(name: string, initial: Behavior) {
  let behavior: Behavior = initial;
  let calls = 0;
  let releaseHang: (() => void) | null = null;
  const adapter: ProviderAdapter = {
    name,
    model: `model-${name}`,
    call: async () => {
      calls++;
      if (behavior === 'hang') {
        await new Promise<void>((resolve) => { releaseHang = resolve; });
        return OK_RESPONSE;
      }
      if (behavior === 'fail') throw new LLMNetworkError(name, new Error('offline'));
      if (behavior === 'rate_limit') throw new LLMRateLimitError(name, 2);  // typed Retry-After = 2s
      if (behavior === 'rate_limit_bounded') throw new LLMRateLimitError(name);
      return OK_RESPONSE;
    },
  };
  return {
    adapter,
    setBehavior: (b: Behavior) => { behavior = b; },
    calls: () => calls,
    /** 释放挂起中的调用（使其成功返回）。 */
    release: () => { releaseHang?.(); },
  };
}

function createOwner(
  adapterOrAdapters: ProviderAdapter | ProviderAdapter[],
  lifecycle: LLMInstanceLifecycle = { mode: 'ephemeral' },
) {
  const adapters = Array.isArray(adapterOrAdapters) ? adapterOrAdapters : [adapterOrAdapters];
  const primary = adapters[0]!;
  const { sink, emitted } = createMockSink();
  const owner = createLLMOrchestrator({
    lifecycle,
    primary: lifecycle.mode === 'durable'
      ? durableProviderCandidate(providerConfig(primary.name))
      : providerConfig(primary.name),
    fallbacks: adapters.slice(1).map(adapter => lifecycle.mode === 'durable'
      ? durableProviderCandidate(providerConfig(adapter.name))
      : providerConfig(adapter.name)),
    maxAttempts: 1,
    retryDelayMs: 0, // 禁用调用内重试等待；probe 调度由 fake timers 控制。
    events: sink,
    circuitBreaker: { failureThreshold: 1, resetTimeoutMs: RESET_MS },
    providerFactory: legacyProviderFactory(config => adapters.find(adapter => adapter.name === config.providerId) ?? primary),
  });
  return { owner, emitted };
}

const durableDirs: string[] = [];

function durableFs() {
  // 同步创建：不在 fake timers 下跑真实异步目录创建。
  const dir = createTrackedTempDirSync('probe-scheduler-durable-');
  durableDirs.push(dir);
  return createNoFsyncFileSystem(dir);
}

function createDurableOwner(adapterOrAdapters: ProviderAdapter | ProviderAdapter[]) {
  return createOwner(adapterOrAdapters, { mode: 'durable', fs: durableFs() });
}

/** 触发 0ms 定时器并冲刷 microtask 队列（probe 异步 continuation 落点）。 */
function flush(): Promise<void> {
  return vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  for (const dir of durableDirs.splice(0)) cleanupTempDirSync(dir);
});

describe('Phase 1933 Step F：进程内探针唤醒调度', () => {
  it('ephemeral 构造后推进 TTL 不产生自主 probe', async () => {
    const mock = createControllableAdapter('primary', 'ok');
    const { owner } = createOwner(mock.adapter);

    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS);
    expect(mock.calls()).toBe(0);
    await owner.close();
  });

  it('durable 构造后保留初始自主 probe', async () => {
    const mock = createControllableAdapter('primary', 'ok');
    const { owner } = createOwner(mock.adapter, { mode: 'durable', fs: durableFs() });

    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS - 1);
    expect(mock.calls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.calls()).toBe(1);
    await owner.close();
  });

  it('时间下界：到点前不触发，到点恰触发一次 probe', async () => {
    const mock = createControllableAdapter('primary', 'ok');
    const { owner } = createOwner(mock.adapter);

    owner.scheduleProbe(Date.now() + DEFAULT_RETRY_DELAY_MS);
    await vi.advanceTimersByTimeAsync(999);
    expect(mock.calls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.calls()).toBe(1);
    // 60s 未到统一 TTL：本窗口内不追加调用
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.calls()).toBe(1);
    await owner.close();
  });

  it('重复安排替换：连续 scheduleProbe(t1)/scheduleProbe(t2>t1) → 只按 t2 触发一次', async () => {
    const mock = createControllableAdapter('primary', 'ok');
    const { owner } = createOwner(mock.adapter);

    owner.scheduleProbe(Date.now() + DEFAULT_RETRY_DELAY_MS);
    owner.scheduleProbe(Date.now() + DEFAULT_RETRY_DELAY_MS * 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mock.calls()).toBe(0);  // t1 已被替换
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mock.calls()).toBe(1);  // 仅 t2 触发一次
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.calls()).toBe(1);
    await owner.close();
  });

  it('并发去重：probe 进行中再次 scheduleProbe（已到点）→ 不产生第二次真实 adapter 调用', async () => {
    const mock = createControllableAdapter('primary', 'ok');
    const { owner } = createOwner(mock.adapter);
    const listener = vi.fn();
    owner.subscribeReady(listener);

    owner.scheduleProbe(Date.now());
    mock.setBehavior('hang');  // probe 的真实调用挂起，制造并发窗口
    await flush();
    expect(mock.calls()).toBe(1);  // 首次 probe 已发起

    // probe 进行中再次安排（已到点）：inflight 去重，不产生第二次真实调用
    owner.scheduleProbe(Date.now());
    await flush();
    expect(mock.calls()).toBe(1);

    mock.release();
    await flush();
    // 唤醒投递由首发 continuation 承担：listener 恰一次，adapter 仍 1 次真实调用
    expect(mock.calls()).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    await owner.close();
  });

  it('失败退避：持续失败 → durable probe 失败后按统一 retryAt 自动安排下一次', async () => {
    const mock = createControllableAdapter('primary', 'fail');
    const { owner } = createDurableOwner(mock.adapter);

    owner.scheduleProbe(Date.now());
    await flush();
    expect(mock.calls()).toBe(1);  // 首次 probe 失败 → retryAt = t0+30s

    await vi.advanceTimersByTimeAsync(RECOVERY_MS - 1);
    expect(mock.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.calls()).toBe(2);
    // 第二次连续失败使用同一 provider 的 60s 退避。
    await vi.advanceTimersByTimeAsync(RECOVERY_MS * 2 - 1);
    expect(mock.calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.calls()).toBe(3);
    await owner.close();
  });

  it('失败退避（Retry-After）：durable typed Retry-After 直接决定统一 retryAt', async () => {
    const mock = createControllableAdapter('primary', 'rate_limit');  // Retry-After = 2s < RESET_MS
    const { owner } = createDurableOwner(mock.adapter);

    owner.scheduleProbe(Date.now());
    await flush();
    expect(mock.calls()).toBe(1);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(mock.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.calls()).toBe(2);
    await owner.close();
  });

  it('成功唤醒：durable 失败一次后恢复 → probe 成功 → subscribeReady listener 恰一次', async () => {
    const mock = createControllableAdapter('primary', 'fail');
    const { owner } = createDurableOwner(mock.adapter);
    const listener = vi.fn();
    owner.subscribeReady(listener);

    owner.scheduleProbe(Date.now());
    await flush();
    expect(mock.calls()).toBe(1);  // 首次失败 → 自动重排到 t0+30s
    expect(listener).not.toHaveBeenCalled();

    mock.setBehavior('ok');
    await vi.advanceTimersByTimeAsync(RECOVERY_MS - 1);
    expect(mock.calls()).toBe(1);
    expect(listener).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.calls()).toBe(2);  // 第二次 probe 成功
    expect(listener).toHaveBeenCalledTimes(1);

    // 探针成功按既有语义记账 breaker（不新增记账路径）→ 快照显示恢复
    expect(owner.snapshot().providers[0].breakerOpen).toBe(false);
    // 成功后的就绪投递不重复；持续 probe 的 TTL 尚未到
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.calls()).toBe(2);
    expect(listener).toHaveBeenCalledTimes(1);
    await owner.close();
  });

  it('durable ready 后也按统一 TTL 持续自主 probe', async () => {
    const mock = createControllableAdapter('primary', 'ok');
    const { owner } = createDurableOwner(mock.adapter);
    owner.scheduleProbe(Date.now());
    await flush();
    expect(mock.calls()).toBe(1);

    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS - 1);
    expect(mock.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS);
    expect(mock.calls()).toBe(3);
    await owner.close();
  });

  it('Phase 2056：滚动故障 fallback 不再饿死已恢复 primary，选择原因可审计', async () => {
    const primary = createControllableAdapter('primary', 'fail');
    const fallback = createControllableAdapter('fallback', 'fail');
    const { owner, emitted } = createOwner([primary.adapter, fallback.adapter]);
    await expect(owner.call({ messages: [{ role: 'user', content: 'work' }] })).rejects.toThrow();
    expect(primary.calls()).toBe(1);
    expect(fallback.calls()).toBe(1);

    primary.setBehavior('ok');
    await vi.setSystemTime(Date.now() + RECOVERY_MS);
    const first = await owner.probe();
    expect(first).toMatchObject({ ok: true, provider: 'primary' });

    await vi.setSystemTime(Date.now() + RECOVERY_MS);
    const second = await owner.probe();
    expect(second).toMatchObject({ ok: false, provider: 'fallback', errorClass: 'transient' });
    await vi.setSystemTime(Date.now() + RECOVERY_MS);
    const third = await owner.probe();
    expect(third).toMatchObject({ ok: true, provider: 'primary' });
    await vi.setSystemTime(Date.now() + RECOVERY_MS * 4);
    const fourth = await owner.probe();
    expect(fourth).toMatchObject({ ok: false, provider: 'fallback' });

    expect(primary.calls()).toBe(3);
    expect(fallback.calls()).toBe(3);
    expect(emitted.filter(event => event.type === 'probe_target_selected')).toEqual([
      expect.objectContaining({ provider: 'primary', reason: 'expired_failure' }),
      expect.objectContaining({ provider: 'fallback', reason: 'expired_failure' }),
      expect.objectContaining({ provider: 'primary', reason: 'fairness_rotation' }),
      expect.objectContaining({ provider: 'fallback', reason: 'expired_failure' }),
    ]);
    await owner.close();
  });

  it('Phase 2058：rate-limit 没有独立 blocked 状态，第 10 次后仍持续 probe', async () => {
    const mock = createControllableAdapter('primary', 'rate_limit_bounded');
    const { owner, emitted } = createOwner(mock.adapter);
    const delays = [30_000, 60_000, 120_000, 300_000, 600_000, 600_000, 600_000, 600_000, 600_000, 600_000];

    for (let round = 0; round < 10; round++) {
      if (round > 0) await vi.setSystemTime(Date.now() + delays[round - 1]!);
      const result = await owner.probe();
      expect(result).toMatchObject({ ok: false, provider: 'primary', errorClass: 'rate_limit' });
      expect(mock.calls()).toBe(round + 1);
    }
    expect(await owner.inspectRecoverySchedule()).toMatchObject({ kind: 'at' });

    await vi.setSystemTime(Date.now() + delays[9]!);
    const continued = await owner.probe();
    expect(continued).toMatchObject({ ok: false, provider: 'primary', errorClass: 'rate_limit' });
    expect(mock.calls()).toBe(11);
    expect(emitted.filter(event => event.type === 'probe_target_selected')).toHaveLength(11);
    await owner.close();
  });

  it('close 取消：scheduleProbe 后 close() → 0 调用 0 投递；close 幂等；close 后 scheduleProbe 为 no-op', async () => {
    const mock = createControllableAdapter('primary', 'ok');
    const { owner } = createOwner(mock.adapter);
    const listener = vi.fn();
    owner.subscribeReady(listener);

    owner.scheduleProbe(Date.now() + DEFAULT_RETRY_DELAY_MS);
    await owner.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mock.calls()).toBe(0);
    expect(listener).not.toHaveBeenCalled();

    // close 幂等
    await owner.close();
    // close 后安排为 no-op
    owner.scheduleProbe(Date.now());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mock.calls()).toBe(0);
    expect(listener).not.toHaveBeenCalled();
  });
});
