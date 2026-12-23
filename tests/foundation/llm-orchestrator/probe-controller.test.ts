import { legacyProviderFactory } from './provider-test-fixtures.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { LLMInstanceStateStore } from '../../../src/foundation/llm-orchestrator/instance-state-store.js';
import { LLMProbeController } from '../../../src/foundation/llm-orchestrator/probe-controller.js';
import { LLMProviderRuntime } from '../../../src/foundation/llm-orchestrator/provider-runtime.js';
import { LLMProviderAdmission } from '../../../src/foundation/llm-orchestrator/provider-admission.js';
import { DEFAULT_RETRY_DELAY_MS, LLM_PROVIDER_SELECTION_TTL_MS, LLM_RECOVERY_COOLDOWN_MS, LLM_RECOVERY_RETRY_INITIAL_DELAY_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import { LLMRecoveryControllerImpl } from '../../../src/foundation/llm-orchestrator/recovery-ledger.js';
import { LLM_INSTANCE_STATE_FILE } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import type { LLMCallOptions, LLMEvent, LLMInstanceLifecycle, LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type LLMProvider = llmProviderCall.LLMProvider;
type LLMResponse = llmProviderCall.LLMResponse;
import type { ProviderConnection } from './provider-test-fixtures.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const OK: LLMResponse = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
const PROBE_TIMEOUT_MS = 1_000;
const EXPIRED_FAILURE_AGE_MS = 1_000_000;
const controllers: LLMProbeController[] = [];
const dirs: string[] = [];

function providerConfig(name: string, extra: Partial<ProviderConnection> = {}): ProviderConnection {
  return { providerId: name, model: `model-${name}`, authentication: { kind: 'api_key' as const, value: `key-${name}`, identity: `key-${name}` }, apiFormat: 'anthropic', ...extra };
}

function fixture(
  primary: LLMProvider,
  fallbacks: LLMProvider[] = [],
  configExtra: Partial<ProviderConnection> = {},
  mode: LLMInstanceLifecycle['mode'] = 'durable',
  storeLifecycle?: LLMInstanceLifecycle,
) {
  const events: LLMEvent[] = [];
  const config: LLMOrchestratorConfig = {
    primary: providerConfig(primary.name, configExtra),
    fallbacks: fallbacks.map(provider => providerConfig(provider.name)),
    maxAttempts: 1,
    retryDelayMs: 0, // 禁用重试等待；probe 调度由 fake timers 控制。
    events: { emit: event => { events.push(event); } },
    providerFactory: legacyProviderFactory(provider => [primary, ...fallbacks].find(adapter => adapter.name === provider.providerId)!),
  };
  const runtime = new LLMProviderRuntime(config);
  const store = new LLMInstanceStateStore({
    ...(storeLifecycle ?? { mode: 'ephemeral' as const }),
    providerIds: runtime.providerIds(),
    operationalIdentities: runtime.operationalIdentities(),
    connectionProviderIds: runtime.connectionProviderIds(),
    legacyProviderIds: runtime.legacyProviderIds(),
    events: { emit: event => { events.push(event); } },
  });
  store.load();
  const ledger = new LLMRecoveryControllerImpl({
    store,
    providerIds: runtime.providerIds(),
    operationalIdentities: runtime.operationalIdentities(),
    initialView: runtime.currentView(),
    admission: new LLMProviderAdmission(),
    emit: event => { events.push(event); },
  });
  const controller = new LLMProbeController({ runtime, ledger, events: { emit: event => { events.push(event); } }, mode });
  controllers.push(controller);
  return { config, controller, events, ledger, runtime, store };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-11-10T00:00:00.000Z');
});

afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.close();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

function wrapAtomic(fs: FileSystem, write: (original: () => AtomicWriteResult) => AtomicWriteResult): FileSystem {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'writeAtomicSync') {
        return (...args: Parameters<FileSystem['writeAtomicSync']>) => write(() => target.writeAtomicSync(...args));
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function seedExpiredFailure(f: ReturnType<typeof fixture>): void {
  f.ledger.noteFailure({ kind: 'management', view: f.runtime.currentView() }, [{
    providerId: f.runtime.providerIds()[0]!,
    errorClass: 'transient',
    message: 'expired primary failure',
    occurredAtMs: Date.now() - EXPIRED_FAILURE_AGE_MS,
  }]);
}

describe('ProbeController request and success semantics', () => {
  it('does not create an initial or reload autonomous schedule for ephemeral lifecycle', async () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary, [], {}, 'ephemeral');

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS);
    expect(primary.call).not.toHaveBeenCalled();

    f.controller.reload();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS);
    expect(primary.call).not.toHaveBeenCalled();
  });

  it('consumes the ledger decision and only converts its timer representation', () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary);
    const resumeAtMs = Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS;
    const currentSchedule = vi.spyOn(f.ledger, 'currentSchedule')
      .mockReturnValueOnce({ kind: 'ready', revision: 1 })
      .mockReturnValueOnce({ kind: 'at', revision: 2, resumeAt: new Date(resumeAtMs).toISOString() })
      .mockReturnValueOnce({ kind: 'on_change', revision: 3 });

    expect(f.controller.getSharedRecoveryDecision()).toEqual({ kind: 'ready' });
    expect(f.controller.getSharedRecoveryDecision()).toEqual({ kind: 'at', nextProbeAt: resumeAtMs });
    expect(f.controller.getSharedRecoveryDecision()).toEqual({ kind: 'on_change' });
    expect(currentSchedule).toHaveBeenCalledTimes(3);
  });

  it('keeps probing an unavailable candidate while the instance decision is ready', async () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const fallback: LLMProvider = { name: 'fallback', model: 'model-fallback', call: vi.fn(async () => OK) };
    const f = fixture(primary, [fallback]);
    f.ledger.noteFailure({ kind: 'management', view: f.ledger.currentView() }, [{
      providerId: f.runtime.providerIds()[0]!, errorClass: 'transient', message: 'primary offline',
      occurredAtMs: Date.now() - LLM_RECOVERY_COOLDOWN_MS * 2,
    }]);

    expect(f.controller.getSharedRecoveryDecision()).toEqual({ kind: 'ready' });
    await expect(f.controller.probe()).resolves.toMatchObject({ ok: true, provider: 'primary' });

    expect(primary.call).toHaveBeenCalledTimes(1);
    expect(fallback.call).not.toHaveBeenCalled();
    expect(f.ledger.snapshot().providers[0]).toMatchObject({ status: 'available', consecutiveFailures: 0 });
    expect(f.controller.getSharedRecoveryDecision()).toEqual({ kind: 'ready' });
  });

  it('pings one candidate with target limits and clears health without refreshing selection', async () => {
    let observed: LLMCallOptions | undefined;
    const primary: LLMProvider = {
      name: 'primary', model: 'model-primary',
      call: vi.fn(async options => { observed = options; return OK; }),
    };
    const fallback: LLMProvider = { name: 'fallback', model: 'model-fallback', call: vi.fn(async () => OK) };
    const f = fixture(primary, [fallback], { defaults: { maxTokens: 32, timeoutMs: PROBE_TIMEOUT_MS } });

    await expect(f.controller.probe()).resolves.toMatchObject({ ok: true, provider: 'primary' });

    expect(primary.call).toHaveBeenCalledTimes(1);
    expect(fallback.call).not.toHaveBeenCalled();
    expect(observed).toMatchObject({
      messages: [{ role: 'user', content: 'ping' }], maxTokens: 32, timeoutMs: PROBE_TIMEOUT_MS,
    });
    expect(observed?.hardTimeoutMs).toBeUndefined();
    expect(f.ledger.snapshot().providers[0]).toMatchObject({ providerId: f.runtime.providerIds()[0], status: 'available' });
    expect(f.ledger.snapshot().providers[0]).not.toHaveProperty('lastSuccessAt');
    expect(f.ledger.snapshot().providers[0]).not.toHaveProperty('cacheValidUntil');
    const selected = f.events.find(event => event.type === 'probe_target_selected');
    const terminal = f.events.find(event => event.type === 'probe_result');
    expect(selected).toMatchObject({
      provider: 'primary', providerId: 'ephemeral:0', model: 'model-primary',
      viewId: f.runtime.currentView().viewId, probeId: expect.any(String),
    });
    expect(terminal).toMatchObject({
      outcome: 'success', viewStatus: 'active',
      provider: 'primary', providerId: 'ephemeral:0', model: 'model-primary',
      viewId: f.runtime.currentView().viewId,
      probeId: selected?.type === 'probe_target_selected' ? selected.probeId : undefined,
    });
  });

  it('cancels a scheduled probe on close without emitting ready', async () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary);
    const ready = vi.fn();
    f.controller.subscribeReady(ready);
    f.controller.scheduleProbe(Date.now() + DEFAULT_RETRY_DELAY_MS);

    await f.controller.close();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(primary.call).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
  });
});

describe('ProbeController terminal evidence', () => {
  it('emits an aborted terminal only for an actual aborted L1 attempt', async () => {
    const primary: LLMProvider = {
      name: 'primary', model: 'model-primary',
      call: vi.fn(async () => {
        const error = new Error('cancelled');
        error.name = 'AbortError';
        throw error;
      }),
    };
    const f = fixture(primary, [], {}, 'ephemeral');

    await expect(f.controller.probe()).resolves.toMatchObject({ ok: false, errorClass: 'abort' });

    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'probe_result', outcome: 'aborted', errorClass: 'abort', viewStatus: 'active',
    }));
    expect(f.events.filter(event => event.type === 'probe_result')).toHaveLength(1);
  });

  it('keeps the typed recovery floor without fabricating selection or terminal events', async () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary, [], {}, 'ephemeral');
    f.ledger.noteFailure({ kind: 'management', view: f.runtime.currentView() }, [{
      providerId: f.runtime.providerIds()[0]!, errorClass: 'rate_limit', message: 'limited',
      occurredAtMs: Date.now(), retryAfterSec: 60,
    }]);

    await expect(f.controller.probe()).resolves.toMatchObject({ ok: false, reason: 'recovery_floor' });

    expect(primary.call).not.toHaveBeenCalled();
    expect(f.events.some(event => event.type === 'probe_target_selected' || event.type === 'probe_result')).toBe(false);
  });
});

describe('ProbeController health commit persistence', () => {
  it('F-1 rejects a successful physical probe when the only health write fails before rename', async () => {
    const dir = await createTrackedTempDir('probe-health-success-write-failure-');
    dirs.push(dir);
    const persistenceError = new Error('injected probe health rename failure');
    let armed = false;
    let injectedFailures = 0;
    let writesAfterArming = 0;
    const baseFs = new NodeFileSystem({ baseDir: dir });
    const fs = wrapAtomic(baseFs, original => {
      if (!armed) return original();
      writesAfterArming += 1;
      if (injectedFailures === 0) {
        injectedFailures += 1;
        throw persistenceError;
      }
      return original();
    });
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary, [], {}, 'durable', { mode: 'durable', fs });
    seedExpiredFailure(f);
    const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
    const beforeRaw = fsNative.readFileSync(statePath, 'utf8');
    armed = true;

    await expect(f.controller.probe()).rejects.toMatchObject({
      message: 'LLM instance state persistence failed during probe_provider_health_clear',
      cause: persistenceError,
    });

    expect(primary.call).toHaveBeenCalledTimes(1);
    const selected = f.events.find(event => event.type === 'probe_target_selected');
    const terminals = f.events.filter(event => event.type === 'probe_result');
    expect(terminals).toEqual([expect.objectContaining({
      outcome: 'success', viewStatus: 'active', probeId: selected?.type === 'probe_target_selected' ? selected.probeId : undefined,
    })]);
    expect(f.events.filter(event => event.type === 'provider_attempt_failed' || event.type === 'provider_exhausted')).toEqual([]);
    expect(f.events.filter(event => event.type === 'instance_state_write_failed')).toEqual([
      expect.objectContaining({
        context: 'probe_provider_health_clear', reason: expect.stringContaining(persistenceError.message),
      }),
    ]);
    expect(f.events.filter(event => event.type === 'recovery_state_write_failed')).toEqual([
      expect.objectContaining({
        context: 'probe_provider_health_clear', reason: expect.stringContaining(persistenceError.message),
      }),
    ]);
    expect(f.ledger.snapshot().providers[0]?.lastError).toMatchObject({ message: 'expired primary failure' });
    expect(fsNative.readFileSync(statePath, 'utf8')).toBe(beforeRaw);
    expect(injectedFailures).toBe(1);
    expect(writesAfterArming).toBe(1);
  });

  it('F-2 keeps the real supplier terminal separate from a failed health write', async () => {
    const dir = await createTrackedTempDir('probe-health-failure-write-failure-');
    dirs.push(dir);
    const supplierError = new Error('real supplier offline');
    const persistenceError = new Error('injected probe failure rename failure');
    let armed = false;
    let injectedFailures = 0;
    let writesAfterArming = 0;
    const baseFs = new NodeFileSystem({ baseDir: dir });
    const fs = wrapAtomic(baseFs, original => {
      if (!armed) return original();
      writesAfterArming += 1;
      if (injectedFailures === 0) {
        injectedFailures += 1;
        throw persistenceError;
      }
      return original();
    });
    const primary: LLMProvider = {
      name: 'primary', model: 'model-primary',
      call: vi.fn(async () => { throw supplierError; }),
    };
    const f = fixture(primary, [], {}, 'durable', { mode: 'durable', fs });
    seedExpiredFailure(f);
    const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
    const beforeRaw = fsNative.readFileSync(statePath, 'utf8');
    armed = true;

    await expect(f.controller.probe()).rejects.toMatchObject({
      message: 'LLM instance state persistence failed during noteFailure',
      cause: persistenceError,
    });

    expect(primary.call).toHaveBeenCalledTimes(1);
    const selected = f.events.find(event => event.type === 'probe_target_selected');
    const terminals = f.events.filter(event => event.type === 'probe_result');
    expect(terminals).toEqual([expect.objectContaining({
      outcome: 'failure', errorClass: 'unknown', viewStatus: 'active',
      probeId: selected?.type === 'probe_target_selected' ? selected.probeId : undefined,
    })]);
    expect(f.events.filter(event => event.type === 'provider_attempt_failed')).toEqual([
      expect.objectContaining({ error: supplierError.message, errorClass: 'unknown' }),
    ]);
    expect(f.events.filter(event => event.type === 'provider_exhausted')).toEqual([
      expect.objectContaining({ error: supplierError.message }),
    ]);
    expect(f.events.filter(event => event.type === 'instance_state_write_failed')).toEqual([
      expect.objectContaining({ context: 'noteFailure', reason: expect.stringContaining(persistenceError.message) }),
    ]);
    expect(f.events.filter(event => event.type === 'recovery_state_write_failed')).toEqual([
      expect.objectContaining({ context: 'noteFailure', reason: expect.stringContaining(persistenceError.message) }),
    ]);
    expect(f.ledger.snapshot().providers[0]?.lastError).toMatchObject({ message: 'expired primary failure' });
    expect(fsNative.readFileSync(statePath, 'utf8')).toBe(beforeRaw);
    expect(injectedFailures).toBe(1);
    expect(writesAfterArming).toBe(1);
  });

  it('F-3 preserves a committed degraded health write and its single physical success', async () => {
    const dir = await createTrackedTempDir('probe-health-degraded-');
    dirs.push(dir);
    const durabilityError = new Error('injected probe health fsync degradation');
    let armed = false;
    let degradedWrites = 0;
    let writesAfterArming = 0;
    const baseFs = new NodeFileSystem({ baseDir: dir });
    const fs = wrapAtomic(baseFs, original => {
      if (!armed) return original();
      writesAfterArming += 1;
      const result = original();
      if (degradedWrites === 0 && result.kind === 'durable') {
        degradedWrites += 1;
        return { kind: 'committed_durability_unknown', error: durabilityError };
      }
      return result;
    });
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary, [], {}, 'durable', { mode: 'durable', fs });
    seedExpiredFailure(f);
    const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
    const beforeRaw = fsNative.readFileSync(statePath, 'utf8');
    armed = true;

    await expect(f.controller.probe()).resolves.toMatchObject({ ok: true, provider: 'primary' });

    expect(primary.call).toHaveBeenCalledTimes(1);
    const selected = f.events.find(event => event.type === 'probe_target_selected');
    const terminals = f.events.filter(event => event.type === 'probe_result');
    expect(terminals).toEqual([expect.objectContaining({
      outcome: 'success', viewStatus: 'active', probeId: selected?.type === 'probe_target_selected' ? selected.probeId : undefined,
    })]);
    expect(f.events.filter(event => event.type === 'instance_state_write_degraded')).toEqual([
      expect.objectContaining({
        context: 'probe_provider_health_clear', durability: 'committed_durability_unknown',
        reason: expect.stringContaining(durabilityError.message),
      }),
    ]);
    expect(f.events.some(event => event.type === 'instance_state_write_failed'
      || event.type === 'recovery_state_write_failed'
      || event.type === 'provider_attempt_failed'
      || event.type === 'provider_exhausted')).toBe(false);
    expect(f.ledger.snapshot().providers[0]).toMatchObject({
      status: 'available', consecutiveFailures: 0, lastError: { message: 'expired primary failure' },
    });
    const afterRaw = fsNative.readFileSync(statePath, 'utf8');
    expect(afterRaw).not.toBe(beforeRaw);
    expect(JSON.parse(afterRaw).providers[0]).toMatchObject({
      status: 'available', consecutiveFailures: 0, lastError: { message: 'expired primary failure' },
    });
    expect(degradedWrites).toBe(1);
    expect(writesAfterArming).toBe(1);
  });
});

describe('ProbeController lifecycle-aware autonomous re-arm', () => {
  it('keeps ephemeral failure facts and events without creating an autonomous timer', () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary, [], {}, 'ephemeral');

    f.ledger.noteFailure({ kind: 'management', view: f.ledger.currentView() }, [{
      providerId: f.runtime.providerIds()[0]!, errorClass: 'transient', message: 'offline',
      occurredAtMs: Date.now(), retryAfterSec: 30,
    }]);

    expect(vi.getTimerCount()).toBe(0);
    expect(f.ledger.snapshot().providers[0]).toMatchObject({
      status: 'waiting', lastError: { message: 'offline' },
    });
    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'recovery_scheduled', errorClass: 'transient', failureCount: 1,
    }));
  });

  it('preserves durable failure backoff after a failure commit', async () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary);
    vi.clearAllTimers(); // 移除构造期初始安排，只观察 failure callback。

    f.ledger.noteFailure({ kind: 'management', view: f.ledger.currentView() }, [{
      providerId: f.runtime.providerIds()[0]!, errorClass: 'transient', message: 'offline',
      occurredAtMs: Date.now(), retryAfterSec: 30,
    }]);

    const retryAt = f.ledger.snapshot().providers[0]?.retryAt;
    expect(retryAt).toBe(Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    expect(vi.getTimerCount()).toBe(1);
    expect(f.ledger.snapshot().providers[0]).toMatchObject({ status: 'waiting' });

    await vi.advanceTimersByTimeAsync(30_000 - 1);
    expect(primary.call).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0); // Flush the continuation's microtasks.
    expect(primary.call).toHaveBeenCalledTimes(1);
  });

  it('runs an explicit ephemeral schedule once on success without a ready continuation', async () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary, [], {}, 'ephemeral');
    const ready = vi.fn();
    f.controller.subscribeReady(ready);

    f.controller.scheduleProbe(Date.now());
    await vi.advanceTimersByTimeAsync(0);

    expect(primary.call).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS * 2);
    expect(primary.call).toHaveBeenCalledTimes(1);
  });

  it('runs an explicit ephemeral schedule once on failure without a retry continuation', async () => {
    const primary: LLMProvider = {
      name: 'primary', model: 'model-primary',
      call: vi.fn(async () => { throw new Error('offline'); }),
    };
    const f = fixture(primary, [], {}, 'ephemeral');

    f.controller.scheduleProbe(Date.now());
    await vi.advanceTimersByTimeAsync(0);

    expect(primary.call).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.ledger.snapshot().providers[0]).toMatchObject({
      status: 'waiting', lastError: { message: 'offline' },
    });
    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'provider_exhausted', provider: 'primary', error: 'offline',
    }));
    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'probe_result', outcome: 'failure', errorClass: 'unknown', viewStatus: 'active',
      provider: 'primary', viewId: f.runtime.currentView().viewId,
    }));
    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS * 2);
    expect(primary.call).toHaveBeenCalledTimes(1);
  });

  it('does not re-arm an ephemeral explicit schedule when the recovery floor moves at timer fire', async () => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary, [], {}, 'ephemeral');
    f.controller.scheduleProbe(Date.now());
    f.ledger.noteFailure({ kind: 'management', view: f.ledger.currentView() }, [{
      providerId: f.runtime.providerIds()[0]!, errorClass: 'rate_limit', message: 'limited',
      occurredAtMs: Date.now(), retryAfterSec: 60,
    }]);

    await vi.advanceTimersByTimeAsync(0);

    expect(primary.call).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(f.ledger.snapshot().providers[0]).toMatchObject({ status: 'waiting' });
  });

  it.each([
    { mode: 'ephemeral' as const, expectedTimers: 0 },
    { mode: 'durable' as const, expectedTimers: 1 },
  ])('emits timer rejection facts and applies the $mode continuation policy', async ({ mode, expectedTimers }) => {
    const primary: LLMProvider = { name: 'primary', model: 'model-primary', call: vi.fn(async () => OK) };
    const f = fixture(primary, [], {}, mode);
    vi.clearAllTimers();
    const probe = vi.spyOn(f.controller, 'probe').mockRejectedValueOnce(new Error('timer probe failed'));

    f.controller.scheduleProbe(Date.now());
    await vi.advanceTimersByTimeAsync(0);

    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'instance_state_write_failed', context: 'probe_timer', reason: 'timer probe failed',
    }));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(primary.call).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(expectedTimers);

    await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS - 1);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(primary.call).not.toHaveBeenCalled();

    if (mode === 'durable') {
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0); // Flush the rejected timer's continuation.
      expect(probe).toHaveBeenCalledTimes(2);
      expect(primary.call).toHaveBeenCalledTimes(1);
    } else {
      await vi.advanceTimersByTimeAsync(LLM_PROVIDER_SELECTION_TTL_MS);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(primary.call).not.toHaveBeenCalled();
    }
  });
});


describe('ProbeController close, reload and late results', () => {
  it('aborts inflight work, waits for its exit and closes idempotently without publishing success', async () => {
    let release!: () => void;
    let signal: AbortSignal | undefined;
    const primary: LLMProvider = {
      name: 'primary', model: 'model-primary',
      call: vi.fn((options: LLMCallOptions) => new Promise<LLMResponse>(resolve => {
        signal = options.signal;
        release = () => resolve(OK);
      })),
    };
    const f = fixture(primary);
    const pending = f.controller.probe();
    await Promise.resolve();

    const closing = f.controller.close();
    let closed = false;
    void closing.then(() => { closed = true; });
    expect(signal?.aborted).toBe(true);
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(f.controller.close()).toBe(closing);

    release();
    await closing;
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(f.ledger.snapshot().providers).toEqual([
      expect.objectContaining({ providerId: 'ephemeral:0', status: 'available' }),
    ]);
  });

  it('invalidates an old-generation success across reload', async () => {
    let release!: () => void;
    const primary: LLMProvider = {
      name: 'primary', model: 'model-primary',
      call: vi.fn(() => new Promise<LLMResponse>(resolve => { release = () => resolve(OK); })),
    };
    const f = fixture(primary);
    const pending = f.controller.probe();
    await Promise.resolve();

    const nextConfig: LLMOrchestratorConfig = {
      ...f.config,
      primary: { ...f.config.primary, model: 'next-model' },
    };
    const prepared = f.runtime.prepareReload(nextConfig);
    const result = f.ledger.reloadConfiguration(prepared.baseViewId, prepared.view);
    if (result.kind === 'failed') throw result.error;
    f.runtime.commitReload(prepared);
    f.ledger.publish(result);
    f.controller.reload();
    release();

    await expect(pending).resolves.toMatchObject({ ok: true, provider: 'primary' });
    expect(f.ledger.snapshot().providers).toEqual([
      expect.objectContaining({ providerId: 'ephemeral:0', status: 'available' }),
    ]);
  });

  it('does not overwrite a newer failure when an earlier probe fails late', async () => {
    let rejectProbe!: (error: Error) => void;
    const primary: LLMProvider = {
      name: 'primary', model: 'model-primary',
      call: vi.fn(() => new Promise<LLMResponse>((_resolve, reject) => { rejectProbe = reject; })),
    };
    const f = fixture(primary, [], {}, 'ephemeral');
    const pending = f.controller.probe();
    await Promise.resolve();
    f.ledger.noteFailure({ kind: 'management', view: f.runtime.currentView() }, [{
      providerId: f.runtime.providerIds()[0]!, errorClass: 'transient', message: 'newer failure',
      occurredAtMs: Date.now() + 1,
    }]);
    rejectProbe(new Error('older probe failure'));

    await expect(pending).resolves.toMatchObject({ ok: false, error: 'older probe failure' });
    expect(f.ledger.snapshot().providers[0]).toMatchObject({
      status: 'waiting', lastError: { at: Date.now() + 1, message: 'newer failure' },
    });
    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'probe_result', outcome: 'failure', viewStatus: 'active',
    }));
  });

  it('does not clear a newer failure when an earlier probe succeeds late', async () => {
    let release!: () => void;
    const primary: LLMProvider = {
      name: 'primary', model: 'model-primary',
      call: vi.fn(() => new Promise<LLMResponse>(resolve => { release = () => resolve(OK); })),
    };
    const f = fixture(primary);
    const pending = f.controller.probe();
    await Promise.resolve();
    f.ledger.noteFailure({ kind: 'management', view: f.ledger.currentView() }, [{
      providerId: f.runtime.providerIds()[0]!, errorClass: 'transient', message: 'new failure',
      occurredAtMs: Date.now() + 1,
    }]);
    release();

    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(f.ledger.snapshot().providers[0]).toMatchObject({
      status: 'waiting', lastError: { at: Date.now() + 1, message: 'new failure' },
    });
  });
});
