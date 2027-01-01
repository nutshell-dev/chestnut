import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMAllProvidersFailedError, LLMRecoveryWaitRequiredError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import type { LLMEvent, LLMInstanceLifecycle, LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import { LLM_INSTANCE_STATE_FILE } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { internalsOf, lastSuccessProviderOf } from './test-internals.js';
import { DEFAULT_RESET_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/index.js';
import { LLM_RECOVERY_RETRY_INITIAL_DELAY_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import { providerEntryId } from './provider-test-fixtures.js';

const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };
const RECOVERY_CLOCK_SKEW_MS = 1_000;
const providerFactory = createProviderInputFactory({});
const dirs: string[] = [];
const owners: LLMOrchestratorImpl[] = [];

interface ConfigPatch {
  model?: string;
  entryId?: string;
  authentication?: ProviderInput['authentication'];
}

function candidate(name: string, patch: ConfigPatch = {}) {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: patch.model ?? 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: patch.authentication ?? { kind: 'api_key', value: `key-${name}` },
  };
  return {
    entryId: patch.entryId ?? providerEntryId(name),
    input,
    callDefaults: {},
    displayName: name,
  };
}

function success(text = 'ok'): Response {
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const frames = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const wire = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function unavailable(message = 'offline'): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
}

function requestName(input: string | URL | Request): string {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  return new URL(url).hostname.split('.')[0]!;
}

function track<T extends LLMOrchestratorImpl>(owner: T): T {
  owners.push(owner);
  return owner;
}

function configFor(names: string[], events: LLMEvent[], fs?: FileSystem): LLMOrchestratorConfig {
  return {
    primary: candidate(names[0]!),
    fallbacks: names.slice(1).map(name => candidate(name)),
    maxAttempts: 1,
    retryDelayMs: 0,
    circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
    events: { emit: event => { events.push(event); } },
    lifecycle: fs === undefined ? { mode: 'ephemeral' } : { mode: 'durable', fs },
    providerFactory,
  };
}

async function fixture(behavior: (name: string) => Response = () => success()) {
  const dir = await createTrackedTempDir('instance-health-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const emitted: LLMEvent[] = [];
  const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
  const fetchMock = vi.fn(async (input: string | URL | Request) => behavior(requestName(input)));
  vi.stubGlobal('fetch', fetchMock);
  const makeOwner = (
    names = ['primary'],
    lifecycle: LLMInstanceLifecycle = { mode: 'durable', fs },
    configure: (name: string) => ConfigPatch = () => ({}),
  ) => track(new LLMOrchestratorImpl({
    ...configFor(names, emitted, lifecycle.mode === 'durable' ? lifecycle.fs : undefined),
    primary: candidate(names[0]!, configure(names[0]!)),
    fallbacks: names.slice(1).map(name => candidate(name, configure(name))),
    lifecycle,
  }));
  const read = () => JSON.parse(fsNative.readFileSync(statePath, 'utf8'));
  return { dir, fs, emitted, statePath, makeOwner, read, fetchMock };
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

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-11-01T00:00:00.000Z');
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

describe('LLM instance health persistence', () => {
  // @verifies LLMOrchestrator-BREAKER
  it('restores provider waiting and failure state from the independent file', async () => {
    let failing = true;
    const f = await fixture(() => failing ? unavailable() : success());
    const original = f.makeOwner();
    await expect(original.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    const disk = f.read();
    expect(disk.schema_version).toBe(5);
    expect(disk.providers[0]).toMatchObject({
      status: 'waiting', consecutiveFailures: 1, retryAt: expect.any(Number),
      lastError: { class: 'transient', at: expect.any(Number), message: expect.any(String) },
    });
    expect(disk.providers[0].retryAt).toBe(disk.providers[0].lastError.at + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    expect(disk.providers[0]).not.toHaveProperty('breaker');
    expect(disk.providers[0]).not.toHaveProperty('sharedFailure');
    expect(disk).not.toHaveProperty('lastSuccess');
    await original.close();

    const restarted = f.makeOwner();
    expect(restarted.snapshot().providers[0]).toMatchObject({ breakerOpen: true, consecutiveFailures: 1 });
    expect(restarted.getSharedRecoveryDecision().kind).toBe('at');
    const count = f.fetchMock.mock.calls.length;
    await expect(restarted.call(CALL)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(f.fetchMock).toHaveBeenCalledTimes(count);
  });

  it('restores lastSuccess by providerId and keeps fallback sticky after restart', async () => {
    let primaryFails = true;
    const f = await fixture(name => name === 'primary' && primaryFails ? unavailable() : success());
    const original = f.makeOwner(['primary', 'fallback']);
    await expect(original.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    expect(f.read().providers[1]).toMatchObject({
      providerId: expect.any(String), status: 'available',
      lastSuccessAt: expect.any(Number), cacheValidUntil: expect.any(Number),
    });
    expect(f.read()).not.toHaveProperty('lastSuccess');
    await original.close();

    primaryFails = false;
    await expect(f.makeOwner(['primary', 'fallback']).call(CALL)).resolves.toBeDefined();
    expect(f.fetchMock.mock.calls.map(call => requestName(call[0] as string))).toEqual([
      'primary', 'fallback', 'fallback',
    ]);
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
      }) => provider.status === 'waiting' || provider.lastError !== undefined || provider.lastSuccessAt !== undefined);
      if (failWrites && isProviderOutcome) throw new Error('injected rename failure');
      return original();
    });
    const emitted: LLMEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) =>
      requestName(input) === 'failure' ? unavailable('original') : success()));
    const owner = track(new LLMOrchestratorImpl(configFor(['primary'], emitted, fs)));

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

    const failingOwner = track(new LLMOrchestratorImpl(configFor(['failure'], emitted, fs)));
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
    vi.stubGlobal('fetch', vi.fn(async () => success()));
    const owner = track(new LLMOrchestratorImpl(configFor(['primary'], emitted, fs)));
    await expect(owner.call(CALL)).resolves.toBeDefined();
    expect(lastSuccessProviderOf(owner)).not.toBeNull();
    expect(emitted.some(event => event.type === 'instance_state_write_degraded'
      && event.durability === 'committed_durability_unknown')).toBe(true);
    expect(fsNative.existsSync(path.join(dir, 'status', LLM_INSTANCE_STATE_FILE))).toBe(true);
  });

  // @verifies LLMOrchestrator-RELOAD
  it('persists the reload identity view before replacing runtime config', async () => {
    const f = await fixture();
    let failing = false;
    const fs = wrapAtomic(f.fs, original => {
      if (failing) throw new Error('reload write failed');
      return original();
    });
    const owner = f.makeOwner(['primary', 'next'], { mode: 'durable', fs });
    await owner.call(CALL);
    const generation = internalsOf(owner).providerRuntime.configGeneration();
    failing = true;

    expect(() => owner.reloadConfig({
      ...configFor(['next'], f.emitted, fs),
      lifecycle: { mode: 'durable', fs },
    })).toThrow('reloadConfig');
    expect(owner.getProviderInfo().name).toBe('primary');
    expect(internalsOf(owner).providerRuntime.configGeneration()).toBe(generation);
  });

  it.each(['committed_durability_unknown', 'committed_platform_limited'] as const)(
    'activates and persists a committed %s reload while reporting its degradation',
    async durability => {
      const f = await fixture();
      let degrade = false;
      const fs = wrapAtomic(f.fs, original => {
        const result = original();
        return degrade ? { kind: durability, error: new Error(`reload ${durability}`) } : result;
      });
      const owner = f.makeOwner(['primary'], { mode: 'durable', fs });
      await owner.call(CALL);
      const oldViewId = internalsOf(owner).providerRuntime.currentView().viewId;
      degrade = true;

      owner.reloadConfig({
        ...configFor(['next'], f.emitted, fs),
        lifecycle: { mode: 'durable', fs },
      });

      const currentViewId = internalsOf(owner).providerRuntime.currentView().viewId;
      expect(currentViewId).not.toBe(oldViewId);
      expect(owner.getProviderInfo().name).toBe('next');
      expect(f.read().configurationEvidence.activeViewId).toBe(currentViewId);
      expect(f.emitted).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'instance_state_write_degraded', context: 'reload_config', durability,
          reason: expect.stringContaining(`reload ${durability}`),
        }),
      ]));
    },
  );

  // @verifies LLMOrchestrator-BREAKER
  it('persists half-open waiting until a real request recovers the provider', async () => {
    let failing = true;
    const f = await fixture(() => failing ? unavailable() : success());
    const original = f.makeOwner();
    await expect(original.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    await original.close();
    const restarted = f.makeOwner();
    vi.setSystemTime(Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS + RECOVERY_CLOCK_SKEW_MS);

    const internals = internalsOf(restarted);
    expect(internals.invocationExecutor.isRecoveryBlocking({
      bound: { view: internals.providerRuntime.currentView() },
    } as never, 0, false)).toBe(false);
    expect(f.read().providers[0].status).toBe('waiting');
    const afterCrash = f.makeOwner();
    expect(afterCrash.snapshot().providers[0].breakerOpen).toBe(true);

    failing = false;
    await expect(restarted.call(CALL)).resolves.toBeDefined();
    expect(f.read().providers[0]).toMatchObject({ status: 'available', consecutiveFailures: 0 });
    expect(f.read().providers[0].retryAt).toBeUndefined();
    expect(f.read().providers[0].lastSuccessAt).toEqual(expect.any(Number));
  });

  // @verifies LLMOrchestrator-RELOAD
  it('persists reload identity filtering, retains failure state and clears success cache', async () => {
    const f = await fixture(name => name === 'primary' ? unavailable() : success());
    const owner = f.makeOwner(['primary', 'fallback']);
    await owner.call(CALL);
    const primaryBefore = f.read().providers[0];
    expect(primaryBefore).toMatchObject({ status: 'waiting', lastError: { class: 'transient' } });

    owner.reloadConfig(configFor(['primary'], f.emitted, f.fs));

    const disk = f.read();
    expect(disk.providers).toHaveLength(1);
    expect(disk.providers[0]).toMatchObject({ status: 'waiting', lastError: primaryBefore.lastError });
    expect(disk.providers[0].retryAt).toBe(primaryBefore.retryAt);
    expect(disk.providers[0]).not.toHaveProperty('lastSuccessAt');
    expect(disk.providers[0]).not.toHaveProperty('cacheValidUntil');
    expect(disk).not.toHaveProperty('lastSuccess');
    expect(lastSuccessProviderOf(owner)).toBeNull();
  });

  it('ephemeral instances never read or write the long-lived state file', async () => {
    const f = await fixture();
    fsNative.mkdirSync(path.dirname(f.statePath), { recursive: true });
    fsNative.writeFileSync(f.statePath, '{not valid durable json');
    await expect(f.makeOwner(['primary'], { mode: 'ephemeral' }).call(CALL)).resolves.toBeDefined();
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

describe('constructor persistence', () => {
  // @verifies LLMOrchestrator-RELOAD
  it('constructor write failure leaves the complete old V5 file untouched', async () => {
    const f = await fixture();
    const original = f.makeOwner();
    await original.call(CALL);
    const beforeRaw = fsNative.readFileSync(f.statePath, 'utf8');
    const before = JSON.parse(beforeRaw);
    const oldViewId = before.configurationEvidence.activeViewId as string;
    await original.close();

    const fs = wrapAtomic(f.fs, () => { throw new Error('synthetic failure'); });
    expect(() => f.makeOwner(['primary'], { mode: 'durable', fs }, () => ({ model: 'model-primary-v2' })))
      .toThrow('LLM instance state persistence failed during constructor');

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
    'keeps the committed %s constructor conversion and reports degradation',
    async durability => {
      const f = await fixture();
      const original = f.makeOwner();
      await original.call(CALL);
      const before = f.read();
      const oldViewId = before.configurationEvidence.activeViewId as string;
      const oldProviders = structuredClone(before.providers);
      await original.close();

      const fs = wrapAtomic(f.fs, originalWrite => {
        originalWrite();
        return { kind: durability, error: new Error('synthetic durability degradation') };
      });
      const restarted = f.makeOwner(
        ['primary'], { mode: 'durable', fs }, () => ({ model: 'model-primary-v2' }),
      );
      const currentView = internalsOf(restarted).recoveryController.currentView();
      const after = f.read();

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
    },
  );
});
