import { durableProviderCandidate, legacyProviderFactory } from './provider-test-fixtures.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMAllProvidersFailedError, LLMRecoveryWaitRequiredError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
type LLMResponse = llmProviderCall.LLMResponse;
import type { ProviderConnection } from './provider-test-fixtures.js';
import type { LLMEvent, LLMInstanceLifecycle } from '../../../src/foundation/llm-orchestrator/types.js';
import { LLM_INSTANCE_STATE_FILE } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { internalsOf, lastSuccessProviderOf } from './test-internals.js';
import { DEFAULT_RESET_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/index.js';
import { LLM_RECOVERY_RETRY_INITIAL_DELAY_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';

const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };
const OK: LLMResponse = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

function config(name: string): ProviderConnection {
  return { providerId: name, authentication: { kind: 'api_key' as const, value: `key-${name}`, identity: `key-${name}` }, model: `model-${name}`, apiFormat: 'anthropic' };
}

function adapter(name: string, call: () => Promise<LLMResponse> = async () => OK): ProviderAdapter {
  return {
    name,
    model: `model-${name}`,
    call: vi.fn(call),
    stream: async function* () { throw new Error('stream not enabled'); },
  };
}

async function fixture() {
  const dir = await createTrackedTempDir('instance-health-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const emitted: LLMEvent[] = [];
  const events = { emit: (event: LLMEvent) => { emitted.push(event); } };
  const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
  const makeOwner = (
    adapters: ProviderAdapter[],
    lifecycle: LLMInstanceLifecycle = { mode: 'durable', fs },
    configure: (value: ProviderConnection) => ProviderConnection = value => value,
  ) => new LLMOrchestratorImpl({
    primary: durableProviderCandidate(configure(config(adapters[0].name))),
    fallbacks: adapters.slice(1).map(item => durableProviderCandidate(configure(config(item.name)))),
    maxAttempts: 1,
    retryDelayMs: 0, // 禁用重试等待；持久化恢复窗口由 fake clock 控制。
    circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
    events,
    lifecycle,
    providerFactory: legacyProviderFactory(provider => adapters.find(item => item.name === provider.providerId)!),
  });
  return { dir, fs, emitted, statePath, makeOwner };
}

function wrapAtomic(fs: FileSystem, write: (original: FileSystem['writeAtomicSync'], raw: string) => AtomicWriteResult): FileSystem {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'writeAtomicSync') {
        return (...args: Parameters<FileSystem['writeAtomicSync']>) => write(target.writeAtomicSync.bind(target, ...args), String(args[1]));
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('LLM instance health persistence', () => {
  it('restores provider waiting and failure state from the independent file', async () => {
    const f = await fixture();
    const failing = adapter('primary', async () => { throw new LLMNetworkError('primary', new Error('offline')); });
    await expect(f.makeOwner([failing]).call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    const disk = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8'));
    expect(disk.schema_version).toBe(5);
    expect(disk.providers[0]).toMatchObject({
      status: 'waiting',
      consecutiveFailures: 1,
      retryAt: expect.any(Number),
      lastError: { class: 'transient', at: expect.any(Number), message: expect.any(String) },
    });
    expect(disk.providers[0].retryAt).toBe(disk.providers[0].lastError.at + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    expect(disk.providers[0]).not.toHaveProperty('breaker');
    expect(disk.providers[0]).not.toHaveProperty('sharedFailure');
    expect(disk).not.toHaveProperty('lastSuccess');

    const healthy = adapter('primary');
    const restarted = f.makeOwner([healthy]);
    expect(restarted.snapshot().providers[0]).toMatchObject({ breakerOpen: true, consecutiveFailures: 1 });
    expect(restarted.getSharedRecoveryDecision().kind).toBe('at');
    await expect(restarted.call(CALL)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(healthy.call).not.toHaveBeenCalled();
  });

  it('restores lastSuccess by providerId and keeps fallback sticky after restart', async () => {
    const f = await fixture();
    const primaryFailure = adapter('primary', async () => { throw new LLMNetworkError('primary', new Error('offline')); });
    const fallback = adapter('fallback');
    await expect(f.makeOwner([primaryFailure, fallback]).call(CALL)).resolves.toBe(OK);
    const disk = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8'));
    expect(disk.providers[1]).toMatchObject({
      providerId: expect.any(String),
      status: 'available',
      lastSuccessAt: expect.any(Number),
      cacheValidUntil: expect.any(Number),
    });
    expect(disk).not.toHaveProperty('lastSuccess');

    const primary = adapter('primary');
    const restartedFallback = adapter('fallback');
    await expect(f.makeOwner([primary, restartedFallback]).call(CALL)).resolves.toBe(OK);
    expect(primary.call).not.toHaveBeenCalled();
    expect(restartedFallback.call).toHaveBeenCalledTimes(1);
  });

  it('keeps old memory when provider outcome rename-before write fails', async () => {
    const dir = await createTrackedTempDir('instance-health-write-failure-');
    dirs.push(dir);
    const baseFs = new NodeFileSystem({ baseDir: dir });
    let failWrites = false;
    const fs = wrapAtomic(baseFs, (original, raw) => {
      const state = JSON.parse(raw);
      const isProviderOutcome = state.providers.some((provider: {
        status: string;
        lastError?: unknown;
        lastSuccessAt?: number;
      }) => provider.status === 'waiting'
        || provider.lastError !== undefined
        || provider.lastSuccessAt !== undefined);
      if (failWrites && isProviderOutcome) throw new Error('injected rename failure');
      return original();
    });
    const emitted: LLMEvent[] = [];
    const primary = adapter('primary');
    const owner = new LLMOrchestratorImpl({
      primary: durableProviderCandidate(config('primary')), maxAttempts: 1, retryDelayMs: 0, // 禁用重试等待；持久化恢复窗口由 fake clock 控制。
      circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
      events: { emit: event => emitted.push(event) },
      lifecycle: { mode: 'durable', fs },
      providerFactory: legacyProviderFactory((_connection) => primary),
    });

    failWrites = true;
    await expect(owner.call(CALL)).rejects.toThrow();
    expect(owner.getProviderInfo().name).toBe('primary');
    expect(lastSuccessProviderOf(owner)).toBeNull();
    expect(emitted.some(event => event.type === 'instance_state_write_failed')).toBe(true);
    const disk = JSON.parse(fsNative.readFileSync(path.join(dir, 'status', LLM_INSTANCE_STATE_FILE), 'utf8'));
    expect(disk.providers).toEqual([
      expect.objectContaining({ providerId: owner.getProviderIdentities()[0]!, status: 'available' }),
    ]);
    expect(disk).not.toHaveProperty('lastSuccess');

    const failure = adapter('failure', async () => { throw new LLMNetworkError('failure', new Error('original')); });
    const failingOwner = new LLMOrchestratorImpl({
      primary: durableProviderCandidate(config('failure')), maxAttempts: 1, retryDelayMs: 0, // 禁用重试等待；持久化恢复窗口由 fake clock 控制。
      circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
      events: { emit: event => emitted.push(event) },
      lifecycle: { mode: 'durable', fs },
      providerFactory: legacyProviderFactory((_connection) => failure),
    });
    await expect(failingOwner.call(CALL)).rejects.toThrow();
    expect(failingOwner.snapshot().providers[0].consecutiveFailures).toBe(0);
  });

  it('commits memory after rename and reports durability degradation', async () => {
    const dir = await createTrackedTempDir('instance-health-degraded-');
    dirs.push(dir);
    const baseFs = new NodeFileSystem({ baseDir: dir });
    const fs = wrapAtomic(baseFs, original => {
      original();
      return { kind: 'committed_durability_unknown', error: new Error('dir fsync unknown') };
    });
    const emitted: LLMEvent[] = [];
    const primary = adapter('primary');
    const owner = new LLMOrchestratorImpl({
      primary: durableProviderCandidate(config('primary')), maxAttempts: 1, retryDelayMs: 0, // 禁用重试等待；持久化恢复窗口由 fake clock 控制。
      events: { emit: event => emitted.push(event) },
      lifecycle: { mode: 'durable', fs },
      providerFactory: legacyProviderFactory((_connection) => primary),
    });
    await expect(owner.call(CALL)).resolves.toBe(OK);
    expect(lastSuccessProviderOf(owner)).not.toBeNull();
    expect(emitted.some(event => event.type === 'instance_state_write_degraded'
      && event.durability === 'committed_durability_unknown')).toBe(true);
    expect(fsNative.existsSync(path.join(dir, 'status', LLM_INSTANCE_STATE_FILE))).toBe(true);
  });

  it('persists the reload identity view before replacing runtime config', async () => {
    const f = await fixture();
    let failing = false;
    const fs = wrapAtomic(f.fs, original => {
      if (failing) throw new Error('reload write failed');
      return original();
    });
    const primary = adapter('primary');
    const next = adapter('next');
    const owner = f.makeOwner([primary, next], { mode: 'durable', fs });
    await owner.call(CALL);
    const generation = internalsOf(owner).providerRuntime.configGeneration();
    failing = true;

    expect(() => owner.reloadConfig({
      primary: durableProviderCandidate(config('next')), maxAttempts: 1, retryDelayMs: 0, // 禁用重试等待；持久化恢复窗口由 fake clock 控制。
      events: { emit: () => {} },
      providerFactory: legacyProviderFactory((_connection) => next),
    })).toThrow('reloadConfig');
    expect(owner.getProviderInfo().name).toBe('primary');
    expect(internalsOf(owner).providerRuntime.configGeneration()).toBe(generation);
  });

  it('does not persist half-open as a successful probe across a crash', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-11-01T00:00:00.000Z');
    const f = await fixture();
    const failing = adapter('primary', async () => { throw new LLMNetworkError('primary', new Error('offline')); });
    await expect(f.makeOwner([failing]).call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    const restarted = f.makeOwner([adapter('primary')]);
    vi.advanceTimersByTime(61_000);

    const internals = internalsOf(restarted);
    expect((internals.invocationExecutor as any).isRecoveryBlocking({
      providerIds: internals.providerRuntime.providerIds(),
      providers: internals.recoveryController.snapshot().providers,
    }, 0, false)).toBe(false);
    expect(JSON.parse(fsNative.readFileSync(f.statePath, 'utf8')).providers[0].status).toBe('waiting');
    const afterCrash = f.makeOwner([adapter('primary')]);
    expect(afterCrash.snapshot().providers[0].breakerOpen).toBe(true);
  });

  it('persists reload identity filtering, retains failure state and clears success cache', async () => {
    const f = await fixture();
    const primary = adapter('primary', async () => { throw new LLMNetworkError('primary', new Error('offline')); });
    const fallback = adapter('fallback');
    const owner = f.makeOwner([primary, fallback]);
    await owner.call(CALL);
    const providerId = internalsOf(owner).providerRuntime.providerIds()[0];
    const controller = internalsOf(owner).recoveryController;
    controller.noteFailure({ kind: 'management', view: controller.currentView() }, [{
      providerId,
      providerLabel: 'primary',
      errorClass: 'transient',
      message: 'shared offline',
    }]);

    owner.reloadConfig({
      primary: durableProviderCandidate(config('primary')), maxAttempts: 1, retryDelayMs: 0, // 禁用重试等待；持久化恢复窗口由 fake clock 控制。
      circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
      events: { emit: () => {} },
      providerFactory: legacyProviderFactory((_connection) => primary),
    });
    const disk = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8'));
    expect(disk.providers).toHaveLength(1);
    expect(disk.providers[0]).toMatchObject({ status: 'waiting', lastError: { class: 'transient' } });
    expect(disk.providers[0]).not.toHaveProperty('lastSuccessAt');
    expect(disk.providers[0]).not.toHaveProperty('cacheValidUntil');
    expect(disk).not.toHaveProperty('lastSuccess');
    expect(lastSuccessProviderOf(owner)).toBeNull();
  });

  it('ephemeral instances never read or write the long-lived state file', async () => {
    const f = await fixture();
    fsNative.mkdirSync(path.dirname(f.statePath), { recursive: true });
    fsNative.writeFileSync(f.statePath, '{not valid durable json');
    const primary = adapter('primary');
    await expect(f.makeOwner([primary], { mode: 'ephemeral' }).call(CALL)).resolves.toBe(OK);
    expect(fsNative.readFileSync(f.statePath, 'utf8')).toBe('{not valid durable json');
  });

  it('locks durable Assembly wiring and both ephemeral CLI probe wiring sites', () => {
    const assembly = fsNative.readFileSync(
      new URL('../../../src/assembly/core-infrastructure.ts', import.meta.url), 'utf8');
    const cli = fsNative.readFileSync(
      new URL('../../../src/cli/llm-probe.ts', import.meta.url), 'utf8');
    expect(assembly).toContain("lifecycle: { mode: 'durable', fs: systemFs, stateDir: STATUS_SUBDIR }");
    expect(cli.match(/lifecycle: \{ mode: 'ephemeral' \}/g)).toHaveLength(2);
  });
});


describe('Phase 2265 Step I constructor persistence', () => {
  it('2265-I-4-constructor write failure leaves the complete old V5 file untouched', async () => {
    const f = await fixture();
    const original = f.makeOwner([adapter('primary')]);
    await original.call(CALL);
    const ledger = internalsOf(original).recoveryController;
    ledger.noteFailure({ kind: 'management', view: ledger.currentView() }, [{
      providerId: original.getProviderIdentities()[0]!, providerLabel: 'primary',
      errorClass: 'transient', message: 'old failure', occurredAtMs: Date.now(),
    }]);
    const beforeRaw = fsNative.readFileSync(f.statePath, 'utf8');
    const before = JSON.parse(beforeRaw);
    const oldViewId = before.configurationEvidence.activeViewId as string;
    await original.close();

    const fs = wrapAtomic(f.fs, () => { throw new Error('synthetic failure'); });
    const changedAdapter = { ...adapter('primary'), model: 'model-primary-v2' };
    expect(() => f.makeOwner(
      [changedAdapter],
      { mode: 'durable', fs },
      value => ({ ...value, model: 'model-primary-v2' }),
    )).toThrow('LLM instance state persistence failed during constructor');

    expect(fsNative.readFileSync(f.statePath, 'utf8')).toBe(beforeRaw);
    const after = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8'));
    expect(after.configurationEvidence.activeViewId).toBe(oldViewId);
    expect(after.configurationEvidence.retiredHealth).toEqual(before.configurationEvidence.retiredHealth);
    expect(after.providers).toEqual(before.providers);
    expect(f.emitted).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'instance_state_write_failed', context: 'constructor' }),
      expect.objectContaining({ type: 'recovery_state_write_failed', context: 'constructor' }),
    ]));
  });

  it.each(['committed_durability_unknown', 'committed_platform_limited'] as const)(
    '2265-I-4-%s keeps the committed constructor conversion and reports degradation',
    async durability => {
      const f = await fixture();
      const original = f.makeOwner([adapter('primary')]);
      await original.call(CALL);
      const before = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8'));
      const oldViewId = before.configurationEvidence.activeViewId as string;
      const oldProviders = structuredClone(before.providers);
      await original.close();

      const fs = wrapAtomic(f.fs, originalWrite => {
        originalWrite();
        return { kind: durability, error: new Error('synthetic durability degradation') };
      });
      const changedAdapter = { ...adapter('primary'), model: 'model-primary-v2' };
      const restarted = f.makeOwner(
        [changedAdapter],
        { mode: 'durable', fs },
        value => ({ ...value, model: 'model-primary-v2' }),
      );
      const currentView = internalsOf(restarted).recoveryController.currentView();
      const after = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8'));

      expect(after.revision).toBe(before.revision + 1);
      expect(after.configurationEvidence.activeViewId).toBe(currentView.viewId);
      expect(after.configurationEvidence.retiredHealth.find(
        (entry: { viewId: string }) => entry.viewId === oldViewId,
      )?.providers).toEqual(oldProviders);
      expect(after.providers[0]).toEqual({
        providerId: before.providers[0].providerId,
        operationalIdentity: currentView.candidates[0]!.operationalIdentity,
        status: 'available',
        previousOperationalIdentity: before.providers[0].operationalIdentity,
        operationalChangeReason: 'operational_identity_changed',
      });
      expect(f.emitted).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'instance_state_write_degraded', context: 'constructor', durability,
          reason: expect.stringContaining('synthetic durability degradation'),
        }),
      ]));
      await restarted.close();
    },
  );
});
