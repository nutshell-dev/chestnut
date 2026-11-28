import { descriptorFor, durableProviderCandidate, legacyProviderFactory, providerEntryId } from './provider-test-fixtures.js';
/**
 * Phase 2058：恢复策略与持久化统一到 LLMRecoveryControllerImpl / llm-instance-state.json V3。
 * 公共业务入口只有 owner.call/stream；controller 深导入仅用于内部策略与崩溃屏障白盒测试。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fsNative from 'node:fs';
import { vi } from 'vitest';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createLLMOrchestrator } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import {
  deriveLLMRecoverySchedule,
  LLMRecoveryControllerImpl,
  requestKeyForCall,
  type LLMOrchestratorOwner,
} from '../../../src/foundation/llm-orchestrator/recovery.js';
import { createInitialRecoveryState } from '../../../src/foundation/llm-orchestrator/recovery-state.js';
import {
  LLM_INSTANCE_STATE_FILE,
  saveLLMInstanceState,
  type LLMInstanceStateV5,
} from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { legacyProviderIdentity } from '../../../src/foundation/llm-orchestrator/provider-identity.js';
import { LLMAllProvidersFailedError, LLMOrchestratorClosedError, LLMRecoveryWaitRequiredError } from '../../../src/foundation/llm-orchestrator/errors.js';
import type { LLMCallOptions, LLMEvent, LLMEventSink, LLMOrchestratorConfig, LLMRecoveryFacts } from '../../../src/foundation/llm-orchestrator/index.js';
import { LLM_RECOVERY_RATE_LIMIT_BACKOFF_MS } from '../../../src/foundation/llm-orchestrator/index.js';
import {
  LLM_RECOVERY_COOLDOWN_MS,
  LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS,
  LLM_RECOVERY_QUOTA_MAX_DELAY_MS,
  LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
  LLM_RECOVERY_RETRY_MAX_DELAY_MS,
} from '../../../src/foundation/llm-orchestrator/defaults.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
type LLMResponse = llmProviderCall.LLMResponse;
import type { ProviderConnection } from './provider-test-fixtures.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { AtomicWriteResult } from '../../../src/foundation/fs/types.js';
import { internalsOf } from './test-internals.js';

const T0 = Date.parse('2026-09-10T00:00:00.000Z');
const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };
const OK_RESPONSE: LLMResponse = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };

/** Local fixture timing stays short; jumps move fake time beyond every recovery curve. */
const TEST_PROVIDER_TIMEOUT_MS = 1_000;
const TEST_RETRY_DELAY_MS = 1;
const RECOVERY_TIME_JUMP_MS = 1_000_000;
const QUOTA_CURVE_BOUNDARY_MS = 121_000;
const TRANSIENT_CURVE_BOUNDARY_MS = 31_000;
const FAILURE_EVIDENCE_TIME_STEP_MS = 1_000;
const STEP_L_OWNER_HARD_TIMEOUT_MS = 30_000;
/** Rate-limit expectations share the production base and its 1/2/4/10/20× curve. */
const RATE_LIMIT_BACKOFF_BASE_MS = LLM_RECOVERY_RATE_LIMIT_BACKOFF_MS[0]!;

function providerConfig(name: string): ProviderConnection {
  return { providerId: name, authentication: { kind: 'api_key' as const, value: `key-${name}`, identity: `key-${name}` }, model: `model-${name}`, apiFormat: 'anthropic', defaults: { temperature: 0, timeoutMs: TEST_PROVIDER_TIMEOUT_MS } };
}

function makeAdapter(name: string, call: ProviderAdapter['call'], onStream?: () => void): ProviderAdapter {
  return {
    name, model: `model-${name}`, call,
    stream: async function* () {
      onStream?.();
      throw new Error('stream not enabled in this test');
    },
  };
}

const cleanupDirs: string[] = [];
const owners: LLMOrchestratorOwner[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(async () => {
  for (const owner of owners.splice(0)) {
    try { await owner.close(); } catch { /* test cleanup */ }
  }
  vi.useRealTimers();
  for (const dir of cleanupDirs.splice(0)) {
    try { await cleanupTempDir(dir); } catch { /* test cleanup */ }
  }
});

interface FixtureOpts {
  call?: ProviderAdapter['call'];
  onStream?: () => void;
  fallbacks?: Array<{ name: string; call?: () => Promise<LLMResponse> }>;
  maxAttempts?: number;
  circuitBreaker?: { failureThreshold: number; resetTimeoutMs: number };
  wrapFs?: (fs: FileSystem) => FileSystem;
  wrapSink?: (sink: LLMEventSink) => LLMEventSink;
}

function controllerOf(owner: LLMOrchestratorOwner): LLMRecoveryControllerImpl {
  return (owner as unknown as { recoveryController: LLMRecoveryControllerImpl }).recoveryController;
}

async function makeFixture(opts: FixtureOpts = {}) {
  const dir = await createTrackedTempDir('recovery-');
  cleanupDirs.push(dir);
  const baseFs = new NodeFileSystem({ baseDir: dir });
  const fs = opts.wrapFs ? opts.wrapFs(baseFs) : baseFs;
  const emitted: LLMEvent[] = [];
  const baseSink: LLMEventSink = { emit: event => { emitted.push(event); } };
  const sink = opts.wrapSink ? opts.wrapSink(baseSink) : baseSink;
  const primary = makeAdapter('primary', opts.call ?? (async () => OK_RESPONSE), opts.onStream);
  const fallbackAdapters = (opts.fallbacks ?? []).map(fallback =>
    makeAdapter(fallback.name, fallback.call ?? (async () => OK_RESPONSE)));
  const adapters = new Map([primary, ...fallbackAdapters].map(adapter => [adapter.name, adapter]));
  const config: LLMOrchestratorConfig = {
    lifecycle: { mode: 'durable', fs },
    primary: durableProviderCandidate(providerConfig('primary')),
    fallbacks: fallbackAdapters.map(fallback => durableProviderCandidate(providerConfig(fallback.name))),
    maxAttempts: opts.maxAttempts ?? 1,
    retryDelayMs: TEST_RETRY_DELAY_MS,
    events: sink,
    providerFactory: legacyProviderFactory(provider => adapters.get(provider.providerId ?? '') ?? primary),
    ...(opts.circuitBreaker ? { circuitBreaker: opts.circuitBreaker } : {}),
  };
  const makeOwner = (primaryConfig: LLMOrchestratorConfig['primary'] = config.primary) => {
    const owner = createLLMOrchestrator({
      ...config,
      primary: 'input' in primaryConfig
        ? primaryConfig
        : durableProviderCandidate(primaryConfig as ProviderConnection),
    });
    owners.push(owner);
    return owner;
  };
  const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
  const readState = () => JSON.parse(fsNative.readFileSync(statePath, 'utf8')) as LLMInstanceStateV5;
  const owner = makeOwner();
  return {
    dir, fs, sink, emitted, config, owner, controller: controllerOf(owner), makeOwner, readState, statePath,
    advance: (ms: number) => { vi.setSystemTime(Date.now() + ms); },
    reload: (nextPrimary: ProviderConnection) => owner.reloadConfig({
      ...config,
      primary: durableProviderCandidate(nextPrimary),
    }),
  };
}

type Fixture = Awaited<ReturnType<typeof makeFixture>>;
const facts = (partial: Partial<LLMRecoveryFacts> = {}): LLMRecoveryFacts => ({ interventionIds: [], ...partial });

function recordProviderSuccess(f: Fixture, providerIndex = 0): void {
  const internals = internalsOf(f.owner);
  internals.recoveryController.noteProviderSuccess(
    { kind: 'management', view: internals.providerRuntime.currentView() },
    internals.providerRuntime.providerIds()[providerIndex]!,
    Date.now(),
    true,
  );
}

async function restart(f: Fixture): Promise<void> {
  await f.owner.close();
  f.owner = f.makeOwner();
  f.controller = controllerOf(f.owner);
}

async function failOnce(
  f: Fixture,
  errorClass: 'transient' | 'quota' | 'rate_limit' | 'permanent' | 'unknown',
  extra: { retryAfterSec?: number; resetAtMs?: number; inputFacts?: LLMRecoveryFacts } = {},
) {
  const admission = await f.controller.begin({ requestKey: 'fp', facts: extra.inputFacts ?? facts() });
  if (admission.kind !== 'admitted') throw new Error('expected admitted');
  f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
    providerId: f.owner.getProviderIdentities()[0]!, errorClass, message: `${errorClass} failure`,
    ...(extra.retryAfterSec !== undefined ? { retryAfterSec: extra.retryAfterSec } : {}),
    ...(extra.resetAtMs !== undefined ? { resetAtMs: extra.resetAtMs } : {}),
    invocationId: admission.bound.invocationId, attemptId: admission.bound.attemptId, occurredAtMs: Date.now(),
  }]);
  await f.controller.finish(admission.bound.invocationId, admission.bound.attemptId, 'failed');
  return f.controller.inspect();
}

describe('recovery invocation admission and restart', () => {
  it('admits when ready and finish removes only that invocation', async () => {
    const f = await makeFixture();
    const admission = await f.controller.begin({ requestKey: 'fp-1', facts: facts() });
    expect(admission.kind).toBe('admitted');
    if (admission.kind !== 'admitted') return;
    expect(f.readState().recovery.invocations).toEqual([
      expect.objectContaining({ invocationId: admission.bound.invocationId, attemptId: admission.bound.attemptId, started: false }),
    ]);
    await f.controller.finish(admission.bound.invocationId, admission.bound.attemptId, 'completed');
    expect(f.readState().recovery.invocations).toEqual([]);
    expect((await f.controller.inspect()).kind).toBe('ready');
  });

  it('persists started before a real request and recovers it as unknown-result evidence', async () => {
    const f = await makeFixture();
    const first = await f.controller.begin({ requestKey: 'fp-1', facts: facts() });
    if (first.kind !== 'admitted') throw new Error('expected admitted');
    f.controller.noteAttemptStarted(first.bound);
    expect(f.readState().recovery.invocations[0]).toMatchObject({
      invocationId: first.bound.invocationId, started: true, startedAt: expect.any(String),
    });

    await restart(f);
    const saved = f.readState().recovery;
    expect(saved.invocations).toEqual([]);
    expect(saved.failures.at(-1)).toMatchObject({
      invocationId: first.bound.invocationId, attemptId: first.bound.attemptId, errorClass: 'unknown',
      message: expect.stringContaining('result unknown after restart'),
    });
    const next = await f.controller.begin({ requestKey: 'fp-1', facts: facts() });
    expect(next.kind).toBe('admitted');
    if (next.kind === 'admitted') expect(next.bound.attemptId).not.toBe(first.bound.attemptId);
  });

  it('resumes an unstarted invocation with the same invocation/attempt and merges fresh facts', async () => {
    const f = await makeFixture();
    await failOnce(f, 'quota');
    const granted = await f.controller.begin({
      requestKey: 'fp-current', facts: facts({ interventionIds: ['new-user'] }),
    });
    if (granted.kind !== 'admitted') throw new Error('expected admitted');

    await restart(f);
    const merged = await f.controller.begin({
      requestKey: 'fp-current',
      facts: facts({ interventionIds: ['new-user', 'm2'], configurationRevision: 'r2' }),
    });
    expect(merged.kind).toBe('admitted');
    if (merged.kind !== 'admitted') return;
    expect(merged).toMatchObject({
      bound: { invocationId: granted.bound.invocationId, attemptId: granted.bound.attemptId },
    });
    const saved = f.readState().recovery;
    expect(saved.invocations[0]).toMatchObject({
      requestKey: 'fp-current', interventionIds: ['new-user', 'm2'], configurationRevision: 'r2',
    });
    expect(saved.acceptedFactBatches?.at(-1)).toMatchObject({
      interventionIds: ['m2'], configurationRevision: 'r2', attemptId: granted.bound.attemptId,
    });
  });

  it('allows concurrent public calls and persists independent started invocations', async () => {
    const pending = new Map<string, (response: LLMResponse) => void>();
    const f = await makeFixture({
      call: async options => new Promise<LLMResponse>(resolve => {
        const content = options?.messages[0]?.content;
        pending.set(typeof content === 'string' ? content : 'unknown', resolve);
      }),
    });
    const first = f.owner.call({ messages: [{ role: 'user', content: 'first' }] });
    const second = f.owner.call({ messages: [{ role: 'user', content: 'second' }] });
    await vi.advanceTimersByTimeAsync(0);
    const active = f.readState().recovery.invocations;
    expect(active).toHaveLength(2);
    expect(new Set(active.map(item => item.invocationId)).size).toBe(2);
    expect(active.every(item => item.started)).toBe(true);

    pending.get('first')!(OK_RESPONSE);
    await first;
    expect(f.readState().recovery.invocations.map(item => item.invocationId)).toEqual([active[1]!.invocationId]);
    pending.get('second')!(OK_RESPONSE);
    await second;
    expect(f.readState().recovery.invocations).toEqual([]);
  });

  it('owner close rejects public call/stream before creating admission or writing state', async () => {
    const f = await makeFixture();
    await f.owner.close();
    const before = fsNative.readFileSync(f.statePath, 'utf8');
    const eventCount = f.emitted.length;
    await expect(f.owner.call(CALL)).rejects.toBeInstanceOf(LLMOrchestratorClosedError);
    await expect(f.owner.stream(CALL).next()).rejects.toBeInstanceOf(LLMOrchestratorClosedError);
    expect(fsNative.readFileSync(f.statePath, 'utf8')).toBe(before);
    expect(f.emitted.slice(eventCount).filter(event => event.type.startsWith('recovery_'))).toEqual([]);
  });
});

describe('recovery failure policy on unified V4 provider states', () => {
  it('quota uses a per-provider 120s curve capped at 480s without a global budget', async () => {
    const f = await makeFixture();
    const schedule = await failOnce(f, 'quota');
    expect(schedule).toMatchObject({ kind: 'at', resumeAt: new Date(T0 + LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS).toISOString() });
    const saved = f.readState();
    expect(saved.recovery.budget).toEqual({
      retryCount: 0,
      retryDelayMs: LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
      quotaDelayMs: LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS,
    });
    expect(saved.providers[0]).toMatchObject({
      status: 'waiting', retryAt: T0 + LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS, consecutiveFailures: 1,
      lastError: { class: 'quota', at: T0, message: 'quota failure' },
    });
    expect(saved.recovery.providers).toEqual([]);

    const delays = [LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS];
    for (let round = 0; round < 3; round++) {
      f.advance(RECOVERY_TIME_JUMP_MS);
      const next = await failOnce(f, 'quota');
      if (next.kind !== 'at') throw new Error('expected at');
      delays.push(Date.parse(next.resumeAt) - Date.now());
    }
    expect(delays).toEqual([
      LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS,
      LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS * 2,
      LLM_RECOVERY_QUOTA_MAX_DELAY_MS,
      LLM_RECOVERY_QUOTA_MAX_DELAY_MS,
    ]);
    expect(f.emitted.filter(event => event.type === 'recovery_scheduled')).toHaveLength(4);
  });

  it('quota uses typed reset and Retry-After as lower bounds with the quota curve', async () => {
    const f = await makeFixture();
    const schedule = await failOnce(f, 'quota', {
      resetAtMs: T0 + 300_000,
      retryAfterSec: 400,
    });
    expect(schedule).toMatchObject({ kind: 'at', resumeAt: new Date(T0 + 400_000).toISOString() });

    await restart(f);
    expect(f.readState().providers[0]).toMatchObject({
      status: 'waiting',
      retryAt: T0 + 400_000,
      lastError: { retryAfterSec: 400, quotaResetAtMs: T0 + 300_000 },
    });
    expect((await f.controller.inspect()).kind).toBe('at');
  });

  it('waits until the persisted retryAt and then admits a new invocation', async () => {
    const f = await makeFixture();
    await failOnce(f, 'quota');
    expect((await f.controller.begin({ requestKey: 'fp', facts: facts() })).kind).toBe('waiting');
    f.advance(QUOTA_CURVE_BOUNDARY_MS);
    expect((await f.controller.begin({ requestKey: 'fp', facts: facts() })).kind).toBe('admitted');
  });

  it('transient failures use per-provider exponential backoff capped at 300s', async () => {
    const f = await makeFixture();
    const delays: number[] = [];
    for (let round = 0; round < 5; round++) {
      const schedule = await failOnce(f, 'transient');
      if (schedule.kind !== 'at') throw new Error('expected at');
      delays.push(Date.parse(schedule.resumeAt) - Date.now());
      f.advance(RECOVERY_TIME_JUMP_MS);
    }
    expect(delays).toEqual([
      LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
      LLM_RECOVERY_RETRY_INITIAL_DELAY_MS * 2,
      LLM_RECOVERY_RETRY_INITIAL_DELAY_MS * 4,
      LLM_RECOVERY_RETRY_INITIAL_DELAY_MS * 8,
      LLM_RECOVERY_RETRY_MAX_DELAY_MS,
    ]);
    expect(f.emitted.filter(event => event.type === 'recovery_scheduled')).toHaveLength(5);
  });

  it('permanent failures continuously schedule cooldown attempts', async () => {
    const f = await makeFixture();
    for (let round = 0; round < 2; round++) {
      const schedule = await failOnce(f, 'permanent');
      expect(schedule).toMatchObject({ kind: 'at', resumeAt: new Date(Date.now() + LLM_RECOVERY_COOLDOWN_MS).toISOString() });
      expect((await f.controller.begin({ requestKey: 'fp', facts: facts() })).kind).toBe('waiting');
      f.advance(LLM_RECOVERY_COOLDOWN_MS);
    }
  });

  it('rate_limit without Retry-After keeps timed probes after the tenth failure', async () => {
    const f = await makeFixture();
    const delays: number[] = [];
    for (let round = 0; round < 10; round++) {
      const schedule = await failOnce(f, 'rate_limit');
      if (schedule.kind !== 'at') throw new Error('expected at');
      delays.push(Date.parse(schedule.resumeAt) - Date.now());
      if (round < 9) f.advance(RECOVERY_TIME_JUMP_MS);
    }
    expect(delays).toEqual([
      RATE_LIMIT_BACKOFF_BASE_MS,
      RATE_LIMIT_BACKOFF_BASE_MS * 2,
      RATE_LIMIT_BACKOFF_BASE_MS * 4,
      RATE_LIMIT_BACKOFF_BASE_MS * 10,
      RATE_LIMIT_BACKOFF_BASE_MS * 20,
      RATE_LIMIT_BACKOFF_BASE_MS * 20,
      RATE_LIMIT_BACKOFF_BASE_MS * 20,
      RATE_LIMIT_BACKOFF_BASE_MS * 20,
      RATE_LIMIT_BACKOFF_BASE_MS * 20,
      RATE_LIMIT_BACKOFF_BASE_MS * 20,
    ]);

    const retryAt = Date.now() + RATE_LIMIT_BACKOFF_BASE_MS * 20;
    expect(f.readState().providers[0]).toMatchObject({
      status: 'waiting', retryAt, consecutiveFailures: 10,
      lastError: { class: 'rate_limit' },
    });
    expect(f.readState().providers[0]).not.toHaveProperty('rateLimitBlocked');
    expect((await f.controller.begin({ requestKey: 'fp', facts: facts() })).kind).toBe('waiting');

    f.advance(RATE_LIMIT_BACKOFF_BASE_MS * 20);
    const timed = await f.controller.begin({ requestKey: 'fp-timed', facts: facts() });
    expect(timed.kind).toBe('admitted');
    if (timed.kind !== 'admitted') throw new Error('expected admitted');
    expect(f.controller.attemptContext(timed.bound).probeOnly).toBe(true);
    expect((await f.controller.inspect()).kind).toBe('at');

    const released = await f.controller.begin({
      requestKey: 'fp-manual', facts: facts({ interventionIds: ['manual-rate-limit-review'] }),
    });
    expect(released.kind).toBe('admitted');
    expect(f.readState().providers[0]).toMatchObject({ status: 'waiting', retryAt, consecutiveFailures: 10 });
    expect(f.readState().recovery.acceptedInterventions).toContain('manual-rate-limit-review');
  });

  it.each([2, 900])('Retry-After %ss is the exact lower bound, without in-call sleep or a 5min floor', async seconds => {
    const f = await makeFixture();
    const schedule = await failOnce(f, 'rate_limit', { retryAfterSec: seconds });
    expect(schedule).toMatchObject({ kind: 'at', resumeAt: new Date(T0 + seconds * 1_000).toISOString() });
    expect(f.emitted.filter(event => event.type === 'retry_scheduled')).toHaveLength(0);
    expect(f.readState().providers[0]).toMatchObject({
      status: 'waiting', retryAt: T0 + seconds * 1_000,
      lastError: { class: 'rate_limit', retryAfterSec: seconds },
    });
    expect(f.readState().providers[0]).not.toHaveProperty('rateLimitFailures');
  });

  it('owner success clears only the real winner and retains the other provider curve', async () => {
    const f = await makeFixture({ fallbacks: [{ name: 'fallback' }] });
    const [primaryId, fallbackId] = f.owner.getProviderIdentities();
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{ providerId: primaryId!, errorClass: 'transient', message: 'primary down' }]);
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{ providerId: fallbackId!, errorClass: 'transient', message: 'fallback down' }]);
    const admission = await f.controller.begin({
      requestKey: 'fp', facts: facts({ interventionIds: ['manual-retry'] }),
    });
    if (admission.kind !== 'admitted') throw new Error('expected admitted');
    const beforeSuccess = f.readState();
    f.controller.noteSuccess(admission.bound, primaryId!);
    expect(f.readState()).toEqual(beforeSuccess); // noteSuccess 不再拥有健康写入口
    expect(f.emitted.filter(event => event.type === 'recovery_ready')).toHaveLength(0);

    recordProviderSuccess(f);
    f.controller.noteSuccess(admission.bound, primaryId!);

    const saved = f.readState();
    expect(saved.recovery.budget).toEqual({
      retryCount: 0,
      retryDelayMs: LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
      quotaDelayMs: LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS,
    });
    expect(saved.providers).toEqual([
      expect.objectContaining({ providerId: primaryId, status: 'available', consecutiveFailures: 0 }),
      expect.objectContaining({ providerId: fallbackId, status: 'waiting', consecutiveFailures: 1 }),
    ]);
    expect(saved.providers[0]?.retryAt).toBeUndefined();
    expect(saved.providers[1]?.retryAt).toBe(T0 + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    expect(saved.recovery.providers).toEqual([]);
    expect((await f.controller.inspect()).kind).toBe('ready');
    expect(f.emitted.filter(event => event.type === 'recovery_ready').at(-1)).toMatchObject({
      invocationId: admission.bound.invocationId, revision: saved.revision,
    });
  });

  it('local breaker skips persist neither provider health nor failure evidence', async () => {
    const f = await makeFixture();
    const providerId = f.owner.getProviderIdentities()[0]!;
    const before = f.readState();
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
      providerId, errorClass: 'transient', message: 'breaker open', localSkip: true,
      probeAllowedAtMs: T0 + 60_000,
    }]);
    expect(f.readState()).toEqual(before);
    expect(f.readState().providers).toEqual([
      expect.objectContaining({ providerId, status: 'available' }),
    ]);
    expect(f.readState().recovery.failures).toEqual([]);
  });
});

describe('recovery fact combination and dedupe', () => {
  it('a fresh intervention admits early; replay does not; a second fresh id does', async () => {
    const f = await makeFixture();
    await failOnce(f, 'quota');
    const early = await f.controller.begin({ requestKey: 'fp', facts: facts({ interventionIds: ['m1'] }) });
    expect(early.kind).toBe('admitted');
    if (early.kind !== 'admitted') return;
    await f.controller.finish(early.invocationId, early.attemptId, 'interrupted');
    expect((await f.controller.begin({ requestKey: 'fp', facts: facts({ interventionIds: ['m1'] }) })).kind).toBe('waiting');
    expect((await f.controller.begin({
      requestKey: 'fp', facts: facts({ interventionIds: ['m1', 'm2'] }),
    })).kind).toBe('admitted');
  });

  it('combined fresh user/config/startup facts produce one invocation and one accepted batch', async () => {
    const f = await makeFixture();
    await failOnce(f, 'permanent');
    const admittedBefore = f.emitted.filter(event => event.type === 'recovery_attempt_admitted').length;
    const admission = await f.controller.begin({
      requestKey: 'fp',
      facts: facts({ interventionIds: ['m-new'], configurationRevision: 'r2', startupId: 'boot-1' }),
    });
    expect(admission.kind).toBe('admitted');
    if (admission.kind !== 'admitted') return;
    const saved = f.readState().recovery;
    expect(saved.invocations).toHaveLength(1);
    expect(saved.invocations[0]).toMatchObject({
      invocationId: admission.bound.invocationId, interventionIds: ['m-new'],
      configurationRevision: 'r2', startupId: 'boot-1', allowBreakerProbe: true,
    });
    expect(saved.acceptedFactBatches?.at(-1)).toMatchObject({
      interventionIds: ['m-new'], configurationRevision: 'r2', startupId: 'boot-1',
      invocationId: admission.bound.invocationId, attemptId: admission.bound.attemptId,
    });
    expect(f.emitted.filter(event => event.type === 'recovery_attempt_admitted')).toHaveLength(admittedBefore + 1);
  });

  it('new configuration is accepted without shortening an existing at deadline', async () => {
    const f = await makeFixture();
    const before = await failOnce(f, 'quota');
    const waiting = await f.controller.begin({
      requestKey: 'fp', facts: facts({ configurationRevision: 'r-quota-fix' }),
    });
    expect(waiting.kind).toBe('waiting');
    expect(waiting.kind).toBe('waiting');
    if (waiting.kind !== 'waiting' || before.kind !== 'at') throw new Error('expected timed waiting');
    expect(waiting.factsAccepted).toBe(true);
    expect(waiting.schedule).toMatchObject({ kind: 'at', resumeAt: before.resumeAt });
    expect(waiting.schedule.revision).toBeGreaterThan(before.revision);
    expect(f.readState().recovery.acceptedConfigRevisions).toContain('r-quota-fix');
  });

  it('intervention and configuration preserve failure history and quota curve', async () => {
    const f = await makeFixture();
    await failOnce(f, 'quota');
    const admission = await f.controller.begin({
      requestKey: 'fp', facts: facts({ interventionIds: ['m1'], configurationRevision: 'r1' }),
    });
    if (admission.kind !== 'admitted') throw new Error('expected admitted');
    const saved = f.readState();
    expect(saved.recovery.failures).toHaveLength(1);
    expect(saved.providers[0]).toMatchObject({
      status: 'waiting', retryAt: T0 + LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS, consecutiveFailures: 1,
    });
    expect(saved.recovery.invocations[0]).toMatchObject({ probeOnly: true, allowBreakerProbe: true });
  });

  it('all repeated facts are idempotent waiting without a new batch or admission', async () => {
    const f = await makeFixture();
    await failOnce(f, 'permanent', {
      inputFacts: facts({ interventionIds: ['m1'], configurationRevision: 'r1', startupId: 'boot-1' }),
    });
    const before = f.readState();
    const replay = await f.controller.begin({
      requestKey: 'fp', facts: facts({ interventionIds: ['m1'], configurationRevision: 'r1', startupId: 'boot-1' }),
    });
    expect(replay.kind).toBe('waiting');
    expect(f.readState()).toEqual(before);
  });

  it('startup is audited but does not shorten a permanent at hold', async () => {
    const f = await makeFixture();
    await failOnce(f, 'permanent');
    const startup = await f.controller.begin({ requestKey: 'fp', facts: facts({ startupId: 'boot-1' }) });
    expect(startup.kind).toBe('waiting');
    expect(f.readState().recovery.lastStartupProbeId).toBe('boot-1');
    expect(f.readState().providers[0]).toMatchObject({ status: 'waiting', retryAt: T0 + LLM_RECOVERY_COOLDOWN_MS });

    expect((await f.controller.begin({ requestKey: 'fp', facts: facts({ startupId: 'boot-2' }) })).kind).toBe('waiting');
    f.advance(LLM_RECOVERY_COOLDOWN_MS);
    const timed = await f.controller.begin({ requestKey: 'fp', facts: facts({ startupId: 'boot-2' }) });
    expect(timed.kind).toBe('admitted');
    if (timed.kind !== 'admitted') return;
    expect(f.controller.attemptContext(timed.bound).probeOnly).toBe(true);
  });

  it('accepted-id windows and complete batches dedupe old, middle and latest replays', async () => {
    const f = await makeFixture();
    await failOnce(f, 'quota');
    for (let i = 0; i < 65; i++) {
      const admission = await f.controller.begin({
        requestKey: `fp-${i}`, facts: facts({ interventionIds: [`m${i}`] }),
      });
      if (admission.kind !== 'admitted') throw new Error('expected admitted');
      await f.controller.finish(admission.bound.invocationId, admission.bound.attemptId, 'interrupted');
    }
    expect(f.readState().recovery.acceptedInterventions).toHaveLength(64);
    expect(f.readState().recovery.acceptedInterventions).not.toContain('m0');
    const batches = f.readState().recovery.acceptedFactBatches?.length;
    for (const id of ['m0', 'm32', 'm64']) {
      expect((await f.controller.begin({
        requestKey: 'fp-replay', facts: facts({ interventionIds: [id] }),
      })).kind).toBe('waiting');
    }
    expect(f.readState().recovery.acceptedFactBatches).toHaveLength(batches!);
  });

  it('bounds failure evidence and records exactly what was dropped', async () => {
    const f = await makeFixture();
    for (let i = 0; i < 12; i++) {
      if (i > 0) f.advance(FAILURE_EVIDENCE_TIME_STEP_MS);
      f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
        providerId: f.owner.getProviderIdentities()[0]!, errorClass: 'transient', message: `failure-${i}`,
      }]);
    }
    const saved = f.readState().recovery;
    expect(saved.failures.map(failure => failure.message)).toEqual(
      Array.from({ length: 10 }, (_, i) => `failure-${i + 2}`),
    );
    expect(saved.failureEvidenceLoss).toEqual({
      droppedCount: 2, firstDroppedAt: new Date(T0).toISOString(), lastDroppedAt: new Date(T0 + FAILURE_EVIDENCE_TIME_STEP_MS).toISOString(),
      reason: 'bounded_retention', policyVersion: 1, recoverability: 'not_preserved_in_recovery_state',
    });
  });
});

describe('current recovery schedule input', () => {
  it('derives all schedule kinds from current provider states only', () => {
    const waiting = { providerId: 'current', status: 'waiting' as const, retryAt: 60_000 };
    expect(deriveLLMRecoverySchedule([], 1, ['current'])).toEqual({ kind: 'ready', revision: 1 });
    expect(deriveLLMRecoverySchedule([
      waiting,
      { providerId: 'fallback', status: 'available' },
    ], 2, ['current', 'fallback'])).toEqual({ kind: 'ready', revision: 2 });
    expect(deriveLLMRecoverySchedule([waiting], 3, ['current'])).toEqual({
      kind: 'at', revision: 3, resumeAt: '1970-01-01T00:01:00.000Z',
    });
    expect(deriveLLMRecoverySchedule([
      { providerId: 'current', status: 'waiting' },
    ], 4, ['current'])).toEqual({ kind: 'on_change', revision: 4 });
  });

  it('keeps the authoritative schedule and shared projection aligned across durable restarts', async () => {
    const f = await makeFixture({ fallbacks: [{ name: 'fallback' }] });
    const [primaryId, fallbackId] = f.owner.getProviderIdentities();
    const verify = async (
      providers: LLMInstanceStateV5['providers'],
      schedule: Record<string, unknown>,
      decision: Record<string, unknown>,
    ) => {
      const state = f.readState();
      const operational = internalsOf(f.owner).providerRuntime.operationalIdentities();
      state.providers = providers.map(provider => ({
        ...provider,
        operationalIdentity: operational[f.owner.getProviderIdentities().indexOf(provider.providerId)] ?? 'retired-op',
      }));
      saveLLMInstanceState(f.fs, state);
      await restart(f);

      const before = f.readState();
      const current = f.controller.currentSchedule();
      expect(current).toMatchObject(schedule);
      expect(current.revision).toBe(before.revision);
      expect(await f.controller.inspect()).toEqual(current);
      expect(f.owner.getSharedRecoveryDecision()).toEqual(decision);
      expect(f.readState()).toEqual(before);
    };

    await verify([], { kind: 'ready' }, { kind: 'ready' });
    await verify([
      { providerId: primaryId!, status: 'waiting', retryAt: T0 + 60_000 },
      { providerId: fallbackId!, status: 'available' },
    ], { kind: 'ready' }, { kind: 'ready' });
    await verify([
      { providerId: primaryId!, status: 'waiting', retryAt: T0 + 60_000 },
      { providerId: fallbackId!, status: 'waiting', retryAt: T0 + 30_000 },
    ],
    { kind: 'at', resumeAt: new Date(T0 + 30_000).toISOString() },
    { kind: 'at', nextProbeAt: T0 + 30_000 });
  });
});

describe('legacy read-only migration into instance state V5', () => {
  it('imports known EventLoop retry state without modifying it or writing old recovery files', async () => {
    const f = await makeFixture();
    await f.owner.close();
    fsNative.rmSync(f.statePath);
    const legacyPath = path.join(f.dir, 'status', 'llm-retry-state.json');
    // 45_000/120_000ms 是旧状态 round-trip fixture，保留原 payload 与断言值。
    const legacyRaw = JSON.stringify({
      schema_version: 2, llmRetryCount: 3, llmRetryDelayMs: 45_000,
      llmRetryPending: false, waiting: null,
    });
    fsNative.writeFileSync(legacyPath, legacyRaw);

    f.owner = f.makeOwner();
    f.controller = controllerOf(f.owner);
    expect(f.readState()).toMatchObject({
      schema_version: 5,
      recovery: {
        budget: { retryCount: 3, retryDelayMs: 45_000, quotaDelayMs: 120_000 }, // time-fixture: configuration/payload round-trip input, not an independent wait budget
        importedSources: ['status/llm-retry-state.json#schema_version=2'],
      },
    });
    expect(fsNative.readFileSync(legacyPath, 'utf8')).toBe(legacyRaw);
    expect(fsNative.existsSync(path.join(f.dir, 'status', 'llm-recovery-state.json'))).toBe(false);
  });

  it('maps legacy scoped at/on_change facts to blocking providers and derived schedules', async () => {
    const f = await makeFixture();
    await f.owner.close();
    fsNative.rmSync(f.statePath);
    const resumeAt = new Date(T0 + 90_000).toISOString();
    // 60_000/240_000ms 是显式旧 scope fixture，仅验证透传，不代表当前默认值。
    const legacy = createInitialRecoveryState('foreground', {
      retryCount: 2, retryDelayMs: 60_000, quotaDelayMs: 240_000, // time-fixture: configuration/payload round-trip input, not an independent wait budget
    }, T0);
    legacy.schedule = { kind: 'at', revision: 1, resumeAt };
    const legacyId = legacyProviderIdentity(descriptorFor(providerConfig('primary')));
    legacy.providers = [{
      providerId: legacyId, errorClass: 'transient',
      at: new Date(T0).toISOString(), consecutiveFailures: 2, detail: 'offline',
    }];
    const legacyPath = path.join(f.dir, 'status', 'llm-recovery-state.json');
    const raw = JSON.stringify(legacy);
    fsNative.writeFileSync(legacyPath, raw);

    f.owner = f.makeOwner();
    f.controller = controllerOf(f.owner);
    const migrated = f.readState();
    expect(migrated.recovery.providers).toEqual([
      expect.objectContaining({ blocking: true, retryAt: resumeAt }),
    ]);
    expect(migrated.providers).toEqual([
      expect.objectContaining({ status: 'available' }),
    ]);
    expect(migrated.migration?.transitions).toEqual([{
      sourceProviderId: legacyId, classification: 'missing_execution_identity',
    }]);
    expect(await f.controller.inspect()).toMatchObject({ kind: 'ready' });
    expect(fsNative.readFileSync(legacyPath, 'utf8')).toBe(raw);
  });

  it('rejects an unmapped legacy turn admission instead of inventing an invocation', async () => {
    const f = await makeFixture();
    await f.owner.close();
    fsNative.rmSync(f.statePath);
    // 30_000/120_000ms 是旧状态透传 fixture；保留数值以避免改变迁移输入。
    const legacy = createInitialRecoveryState('foreground', {
      retryCount: 0, retryDelayMs: 30_000, quotaDelayMs: 120_000, // time-fixture: configuration/payload round-trip input, not an independent wait budget
    }, T0);
    legacy.activeAdmission = {
      attemptId: 'att-legacy-turn', started: false, requestKey: 'turn-fingerprint', triggerKind: 'intervention',
    };
    const legacyPath = path.join(f.dir, 'status', 'llm-recovery-state.json');
    const raw = JSON.stringify(legacy);
    fsNative.writeFileSync(legacyPath, raw);
    expect(() => f.makeOwner()).toThrow(/legacy turn admission cannot be mapped/);
    expect(fsNative.readFileSync(legacyPath, 'utf8')).toBe(raw);
  });

  it('does not inherit legacy health without execution evidence and keeps old history IDs', async () => {
    const f = await makeFixture();
    await f.owner.close();
    fsNative.rmSync(f.statePath);
    const currentConfig = {
      ...providerConfig('primary'),
      authentication: { kind: 'api_key' as const, value: 'key-primary', identity: 'key-primary', profile: 'oauth' as const },
    };
    const legacyId = legacyProviderIdentity(descriptorFor(currentConfig));
    // 30_000/120_000ms 是旧状态透传 fixture；保留数值以避免改变迁移输入。
    const legacy = createInitialRecoveryState('foreground', {
      retryCount: 0, retryDelayMs: 30_000, quotaDelayMs: 120_000, // time-fixture: configuration/payload round-trip input, not an independent wait budget
    }, T0);
    legacy.providers = [
      {
        providerId: legacyId, errorClass: 'rate_limit', at: new Date(T0).toISOString(), consecutiveFailures: 10,
        detail: 'blocked', rateLimitFailures: 10, rateLimitBlocked: true, rateLimitBlockedAt: new Date(T0).toISOString(),
      },
      {
        providerId: 'unrelated-legacy-id', errorClass: 'permanent', at: new Date(T0).toISOString(),
        consecutiveFailures: 1, detail: 'unrelated',
      },
    ];
    fsNative.writeFileSync(path.join(f.dir, 'status', 'llm-recovery-state.json'), JSON.stringify(legacy));

    f.owner = f.makeOwner(currentConfig);
    f.controller = controllerOf(f.owner);
    const migrated = f.readState();
    expect(migrated.providers).toEqual([
      expect.objectContaining({ status: 'available' }),
    ]);
    expect(migrated.migration?.transitions).toEqual(expect.arrayContaining([
      { sourceProviderId: legacyId, classification: 'missing_execution_identity' },
      { sourceProviderId: 'unrelated-legacy-id', classification: 'unmatched' },
    ]));
    expect(migrated.recovery.providers[0]).toMatchObject({
      providerId: legacyId, rateLimitBlocked: true, rateLimitFailures: 10,
    });
    expect(migrated.recovery.providers[0]).not.toHaveProperty('identityMigrationPending');
    expect(migrated.recovery.providers[1]).toMatchObject({ providerId: 'unrelated-legacy-id' });
    expect(migrated.recovery.providers[1].identityMigrationPending).toBeUndefined();
  });

  it('configuration preserves all legacy history without changing current admission', async () => {
    const f = await makeFixture();
    const currentId = f.owner.getProviderIdentities()[0]!;
    const state = f.readState();
    state.recovery.providers = [
      { providerId: 'old-a', errorClass: 'permanent', at: new Date(T0).toISOString(), consecutiveFailures: 3, detail: 'old', blocking: true },
      { providerId: currentId, errorClass: 'permanent', at: new Date(T0).toISOString(), consecutiveFailures: 3, detail: 'current', blocking: true },
    ];
    state.providers = [currentId].map(providerId => ({
      providerId, operationalIdentity: internalsOf(f.owner).providerRuntime.operationalIdentities()[0]!,
      status: 'waiting' as const, retryAt: T0 + 300_000, consecutiveFailures: 3,
      lastError: { class: 'permanent' as const, at: T0, message: 'current' },
    }));
    saveLLMInstanceState(f.fs, state);
    await restart(f);

    expect((await f.controller.begin({
      requestKey: 'fp', facts: facts({ configurationRevision: 'r1' }),
    })).kind).toBe('waiting');
    const saved = f.readState();
    expect(saved.recovery.providers).toEqual([
      expect.objectContaining({ providerId: 'old-a', consecutiveFailures: 3, blocking: true }),
      expect.objectContaining({ providerId: currentId, consecutiveFailures: 3, blocking: true }),
    ]);
    expect(saved.providers).toEqual([
      expect.objectContaining({ providerId: currentId, status: 'waiting', consecutiveFailures: 3 }),
    ]);
    expect((await f.controller.inspect()).kind).toBe('at');
  });

  it('ready admission no longer deletes retired permanent history or persists a schedule', async () => {
    const f = await makeFixture();
    const state = f.readState();
    state.recovery.providers = ['old-a', 'old-b'].map(providerId => ({
      providerId, errorClass: 'permanent', at: new Date(T0).toISOString(),
      consecutiveFailures: 3, detail: 'old', blocking: true,
    }));
    saveLLMInstanceState(f.fs, state);
    await restart(f);
    expect((await f.controller.begin({
      requestKey: 'fp', facts: facts({ configurationRevision: 'r1' }),
    })).kind).toBe('admitted');
    expect(f.readState().recovery.providers).toEqual([
      expect.objectContaining({ providerId: 'old-a', errorClass: 'permanent', blocking: true }),
      expect.objectContaining({ providerId: 'old-b', errorClass: 'permanent', blocking: true }),
    ]);
    expect(f.readState().providers).toEqual([
      expect.objectContaining({ status: 'available' }),
    ]);
    expect(f.readState().recovery).not.toHaveProperty('schedule');
    expect((await f.controller.inspect()).kind).toBe('ready');
  });
});

function wrapWriteDurability(fs: FileSystem, state: { result: AtomicWriteResult }): FileSystem {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'writeAtomicSync') {
        return (...args: Parameters<FileSystem['writeAtomicSync']>) => {
          target.writeAtomicSync(...args);
          return state.result;
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function wrapWriteFailure(fs: FileSystem, state: { failing: boolean }): FileSystem {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'writeAtomicSync') {
        return (...args: Parameters<FileSystem['writeAtomicSync']>) => {
          if (state.failing) throw new Error('injected write failure');
          return target.writeAtomicSync(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('unified instance durable commit barrier', () => {
  it('begin write failure leaves memory/disk unchanged and accepts the same facts after recovery', async () => {
    const write = { failing: false };
    const f = await makeFixture({ wrapFs: fs => wrapWriteFailure(fs, write) });
    const before = f.readState();
    write.failing = true;
    await expect(f.controller.begin({
      requestKey: 'fp', facts: facts({ interventionIds: ['m1'] }),
    })).rejects.toThrow(/persistence failed during begin/);
    expect(f.readState()).toEqual(before);
    expect(f.emitted.some(event => event.type === 'recovery_facts_accepted')).toBe(false);
    expect(f.emitted.some(event => event.type === 'instance_state_write_failed' && event.context === 'begin')).toBe(true);

    write.failing = false;
    expect((await f.controller.begin({
      requestKey: 'fp', facts: facts({ interventionIds: ['m1'] }),
    })).kind).toBe('admitted');
    expect(f.readState().recovery.acceptedInterventions).toContain('m1');
  });

  it('save succeeds before accepted-fact publication; restart reconstructs invocation and dedupe', async () => {
    const f = await makeFixture({
      wrapSink: sink => ({
        emit: event => {
          if (event.type === 'recovery_facts_accepted') throw new Error('crash before publish');
          sink.emit(event);
        },
      }),
    });
    await expect(f.controller.begin({
      requestKey: 'fp', facts: facts({ interventionIds: ['m1'], configurationRevision: 'r1', startupId: 'boot-1' }),
    })).rejects.toThrow('crash before publish');
    const saved = f.readState().recovery;
    expect(saved.acceptedFactBatches).toHaveLength(1);
    expect(saved.invocations).toHaveLength(1);
    expect(saved).toMatchObject({
      acceptedInterventions: ['m1'], acceptedConfigRevisions: ['r1'], lastStartupProbeId: 'boot-1',
    });

    await restart(f);
    const replay = await f.controller.begin({
      requestKey: 'fp', facts: facts({ interventionIds: ['m1'], configurationRevision: 'r1', startupId: 'boot-1' }),
    });
    expect(replay.kind).toBe('admitted');
    expect(f.readState().recovery.acceptedFactBatches).toHaveLength(1);
  });

  it('noteAttemptStarted write failure preserves the unstarted record and can be retried', async () => {
    const write = { failing: false };
    const f = await makeFixture({ wrapFs: fs => wrapWriteFailure(fs, write) });
    const admission = await f.controller.begin({ requestKey: 'fp', facts: facts() });
    if (admission.kind !== 'admitted') throw new Error('expected admitted');
    const before = f.readState();
    write.failing = true;
    expect(() => f.controller.noteAttemptStarted(admission.bound)).toThrow(/noteAttemptStarted/);
    expect(f.readState()).toEqual(before);
    expect(f.controller.attemptContext(admission.bound).attemptId).toBe(admission.bound.attemptId);

    write.failing = false;
    f.controller.noteAttemptStarted(admission.bound);
    expect(f.readState().recovery.invocations[0]).toMatchObject({ started: true, startedAt: expect.any(String) });
  });

  it('noteFailure write failure publishes no schedule and permits durable resubmission', async () => {
    const write = { failing: false };
    const f = await makeFixture({ wrapFs: fs => wrapWriteFailure(fs, write) });
    const admission = await f.controller.begin({ requestKey: 'fp', facts: facts() });
    if (admission.kind !== 'admitted') throw new Error('expected admitted');
    const before = f.readState();
    const failure = {
      providerId: f.owner.getProviderIdentities()[0]!, errorClass: 'transient' as const,
      message: 'boom', invocationId: admission.bound.invocationId, attemptId: admission.bound.attemptId,
    };
    write.failing = true;
    expect(() => f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [failure])).toThrow(/noteFailure/);
    expect(f.readState()).toEqual(before);
    expect(f.emitted.filter(event => event.type === 'recovery_scheduled')).toHaveLength(0);
    expect(f.emitted.some(event => event.type === 'recovery_state_write_failed' && event.context === 'noteFailure')).toBe(true);

    write.failing = false;
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [failure]);
    const saved = f.readState();
    expect(saved.recovery.failures).toHaveLength(1);
    expect(saved.providers[0]).toMatchObject({
      status: 'waiting', retryAt: T0 + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS, consecutiveFailures: 1,
      lastError: { class: 'transient', message: 'boom' },
    });
    expect(f.emitted.filter(event => event.type === 'recovery_scheduled')[0]).toMatchObject({
      revision: saved.revision, scheduleKind: 'at', invocationId: admission.bound.invocationId,
    });
  });

  it('provider success write failure does not publish ready and can be recommitted', async () => {
    const write = { failing: false };
    const f = await makeFixture({ wrapFs: fs => wrapWriteFailure(fs, write) });
    await failOnce(f, 'transient');
    f.advance(TRANSIENT_CURVE_BOUNDARY_MS);
    const admission = await f.controller.begin({ requestKey: 'fp', facts: facts() });
    if (admission.kind !== 'admitted') throw new Error('expected admitted');
    const before = f.readState();
    const readyBefore = f.emitted.filter(event => event.type === 'recovery_ready').length;

    write.failing = true;
    expect(() => recordProviderSuccess(f)).toThrow(/provider[_ ]success/);
    expect(f.readState()).toEqual(before);
    expect(f.emitted.filter(event => event.type === 'recovery_ready')).toHaveLength(readyBefore);

    write.failing = false;
    recordProviderSuccess(f);
    f.controller.noteSuccess(admission.bound, f.owner.getProviderIdentities()[0]!);
    expect(f.readState().providers[0]).toMatchObject({ status: 'available', consecutiveFailures: 0 });
    expect(f.readState().providers[0]?.retryAt).toBeUndefined();
    expect(f.readState().recovery.providers).toEqual([]);
    expect(f.emitted.filter(event => event.type === 'recovery_ready').at(-1)).toMatchObject({
      revision: f.readState().revision, invocationId: admission.bound.invocationId,
    });
  });

  it('finish write failure retains only that invocation; concurrent admission is still allowed', async () => {
    const write = { failing: false };
    const f = await makeFixture({ wrapFs: fs => wrapWriteFailure(fs, write) });
    const first = await f.controller.begin({ requestKey: 'fp-1', facts: facts() });
    if (first.kind !== 'admitted') throw new Error('expected admitted');
    const before = f.readState();
    write.failing = true;
    await expect(f.controller.finish(first.bound.invocationId, first.bound.attemptId, 'completed')).rejects.toThrow(/finish/);
    expect(f.readState()).toEqual(before);
    expect(f.emitted.filter(event => event.type === 'recovery_attempt_finished' && event.accepted)).toHaveLength(0);

    write.failing = false;
    const second = await f.controller.begin({ requestKey: 'fp-2', facts: facts() });
    expect(second.kind).toBe('admitted');
    await f.controller.finish(first.bound.invocationId, first.bound.attemptId, 'completed');
    expect(f.readState().recovery.invocations.map(item => item.invocationId)).toEqual([
      second.kind === 'admitted' ? second.bound.invocationId : '',
    ]);
  });

  it.each([
    { context: 'begin', kind: 'committed_platform_limited' },
    { context: 'finish', kind: 'committed_durability_unknown' },
    { context: 'noteAttemptStarted', kind: 'committed_platform_limited' },
    { context: 'noteFailure', kind: 'committed_durability_unknown' },
    { context: 'provider_success', kind: 'committed_platform_limited' },
  ] as const)('committed $kind commits $context and emits unified instance evidence', async ({ context, kind }) => {
    const write = { result: { kind: 'durable' } as AtomicWriteResult };
    const f = await makeFixture({ wrapFs: fs => wrapWriteDurability(fs, write) });
    let admission = await f.controller.begin({ requestKey: 'fp', facts: facts() });
    if (admission.kind !== 'admitted') throw new Error('expected admitted');
    if (context === 'provider_success') {
      f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
        providerId: f.owner.getProviderIdentities()[0]!, errorClass: 'transient', message: 'boom',
      }]);
    }
    write.result = { kind, error: Object.assign(new Error(`injected ${context}`), { code: 'EIO' }) };
    if (context === 'begin') {
      admission = await f.controller.begin({ requestKey: 'fp-2', facts: facts() });
    } else if (context === 'finish') {
      await f.controller.finish(admission.bound.invocationId, admission.bound.attemptId, 'completed');
    } else if (context === 'noteAttemptStarted') {
      f.controller.noteAttemptStarted(admission.bound);
    } else if (context === 'noteFailure') {
      f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{ providerId: f.owner.getProviderIdentities()[0]!, errorClass: 'transient', message: 'boom' }]);
    } else {
      recordProviderSuccess(f);
    }
    expect(f.emitted.some(event => event.type === 'instance_state_write_degraded'
      && event.context === context && event.durability === kind)).toBe(true);
    expect(f.emitted.filter(event => event.type === 'recovery_state_write_failed')).toHaveLength(0);
    expect((await f.controller.inspect()).revision).toBe(f.readState().revision);
  });
});


describe('public invocation finish barrier', () => {
  it('preserves both provider failure and finish write failure as an AggregateError', async () => {
    let failFinish = false;
    const f = await makeFixture({
      call: async () => { throw new Error('provider exploded'); },
      wrapFs: fs => new Proxy(fs, {
        get(target, prop, receiver) {
          if (prop === 'writeAtomicSync') {
            return (...args: Parameters<FileSystem['writeAtomicSync']>) => {
              const candidate = JSON.parse(String(args[1])) as LLMInstanceStateV5;
              if (failFinish && candidate.recovery.invocations.length === 0) {
                throw new Error('finish write failed');
              }
              return target.writeAtomicSync(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem,
    });
    failFinish = true;
    let failure: unknown;
    try {
      await f.owner.call(CALL);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError;
    expect(aggregate.errors[0]).toBeInstanceOf(LLMAllProvidersFailedError);
    expect((aggregate.errors[1] as Error).message).toContain('persistence failed during finish');
    expect(aggregate.cause).toBe(aggregate.errors[0]);
    expect(f.emitted.some(event => event.type === 'instance_state_write_failed'
      && event.context === 'finish' && event.reason.includes('finish write failed'))).toBe(true);
    expect(f.readState().recovery.invocations).toHaveLength(1);
  });
});


describe('Phase 2245 entry-keyed scheduling', () => {
  it('keeps equal connections independent across quota failover, disk and restart', async () => {
    const dir = await createTrackedTempDir('recovery-equal-entries-');
    cleanupDirs.push(dir);
    const fs = new NodeFileSystem({ baseDir: dir });
    const input = providerConfig('shared');
    const calls: unknown[] = [];
    const sharedAdapter = makeAdapter('shared', async options => {
      calls.push(options?.callDefaults?.temperature);
      return OK_RESPONSE;
    });
    const entryA = providerEntryId('same-connection-a');
    const entryB = providerEntryId('same-connection-b');
    const config: LLMOrchestratorConfig = {
      lifecycle: { mode: 'durable', fs },
      primary: { entryId: entryA, input, callDefaults: { temperature: 0 }, displayName: 'primary-entry' },
      fallbacks: [{ entryId: entryB, input, callDefaults: { temperature: 1 }, displayName: 'fallback-entry' }],
      maxAttempts: 1, retryDelayMs: TEST_RETRY_DELAY_MS,
      events: { emit: () => {} },
      providerFactory: legacyProviderFactory(() => sharedAdapter),
    };
    const makeOwner = () => {
      const owner = createLLMOrchestrator(config);
      owners.push(owner);
      return owner;
    };
    let owner = makeOwner();
    expect(owner.getProviderIdentities()).toEqual([`entry:${entryA}`, `entry:${entryB}`]);
    controllerOf(owner).noteFailure({ kind: 'management', view: controllerOf(owner).currentView() }, [{
      providerId: `entry:${entryA}`, errorClass: 'quota', message: 'primary quota', occurredAtMs: Date.now(),
    }]);

    await expect(owner.call(CALL)).resolves.toBe(OK_RESPONSE);
    expect(calls).toEqual([1]);
    const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
    const saved = JSON.parse(fsNative.readFileSync(statePath, 'utf8')) as LLMInstanceStateV5;
    expect(saved.providers).toEqual([
      expect.objectContaining({ providerId: `entry:${entryA}`, status: 'waiting', consecutiveFailures: 1 }),
      expect.objectContaining({ providerId: `entry:${entryB}`, status: 'available', consecutiveFailures: 0 }),
    ]);

    await owner.close();
    owner = makeOwner();
    const restarted = JSON.parse(fsNative.readFileSync(statePath, 'utf8')) as LLMInstanceStateV5;
    expect(restarted.providers).toEqual(saved.providers);
    expect(restarted.recovery).toEqual(saved.recovery);
    expect(restarted.configurationEvidence.activeViewId).not.toBe(saved.configurationEvidence.activeViewId);
    expect(controllerOf(owner).currentSchedule().kind).toBe('ready');
    await expect(owner.call(CALL)).resolves.toBe(OK_RESPONSE);
    expect(calls).toEqual([1, 1]);
  });

  it('preserves reordered unchanged entries and resets only an authentication version change', async () => {
    const f = await makeFixture({ fallbacks: [{ name: 'fallback' }] });
    const [primaryId, fallbackId] = f.owner.getProviderIdentities();
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [
      { providerId: primaryId!, errorClass: 'transient', message: 'primary-down' },
      { providerId: fallbackId!, errorClass: 'transient', message: 'fallback-down' },
    ]);
    const before = f.readState().providers;
    const oldPrimary = f.config.primary as Extract<LLMOrchestratorConfig['primary'], { input: unknown }>;
    const oldFallback = f.config.fallbacks![0] as typeof oldPrimary;
    const operational = internalsOf(f.owner).providerRuntime.operationalIdentities();

    f.owner.reloadConfig({ ...f.config, primary: oldFallback, fallbacks: [oldPrimary] });
    const reordered = f.readState().providers;
    expect(reordered.find(provider => provider.providerId === primaryId)).toEqual(before.find(provider => provider.providerId === primaryId));
    expect(reordered.find(provider => provider.providerId === fallbackId)).toEqual(before.find(provider => provider.providerId === fallbackId));
    expect(internalsOf(f.owner).providerRuntime.displayName(internalsOf(f.owner).providerRuntime.primary(), 0)).toBe('fallback');

    f.owner.reloadConfig({
      ...f.config,
      primary: {
        ...oldFallback,
        input: {
          ...oldFallback.input,
          authentication: { kind: 'api_key', value: 'new-auth', identity: 'new-auth' },
        },
      },
      fallbacks: [oldPrimary],
    });
    const changed = f.readState().providers;
    expect(changed.find(provider => provider.providerId === fallbackId)).toMatchObject({
      providerId: fallbackId,
      operationalIdentity: expect.not.stringMatching(operational[1]!),
      previousOperationalIdentity: operational[1],
      operationalChangeReason: 'operational_identity_changed',
      status: 'available',
    });
    expect(changed.find(provider => provider.providerId === primaryId)).toEqual(before.find(provider => provider.providerId === primaryId));
  });
});


describe('Phase 2265 Step K replacement persistence and qualification', () => {
  async function prepareInvalidatedRestart(f: Fixture, options: LLMCallOptions) {
    const admission = await f.controller.beginBound({
      requestKey: requestKeyForCall(options),
      facts: options.recoveryFacts ?? facts(),
      options,
    });
    if (admission.kind !== 'admitted') throw new Error('expected initial admission');
    const first = admission.bound;
    await f.owner.close();
    f.owner = f.makeOwner();
    f.controller = controllerOf(f.owner);
    f.owner.reloadConfig({
      ...f.config,
      primary: durableProviderCandidate({ ...providerConfig('primary'), model: 'model-primary-step-k' }),
    });
    f.controller = controllerOf(f.owner);
    return first;
  }

  it('2265-K-2-waiting commits replacement without inventing admission then consumes predecessor after retryAt', async () => {
    const providerCall = vi.fn(async () => OK_RESPONSE);
    const f = await makeFixture({ call: providerCall });
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'step-k-waiting' }] };
    const first = await prepareInvalidatedRestart(f, options);
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
      providerId: f.owner.getProviderIdentities()[0]!,
      errorClass: 'permanent',
      message: 'step-k future retryAt',
      occurredAtMs: Date.now(),
    }]);

    await expect(f.owner.call(options)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(providerCall).toHaveBeenCalledTimes(0);
    const waiting = f.readState();
    expect(waiting.recovery.invocations).toEqual([]);
    expect(waiting.configurationEvidence.invocations).toHaveLength(1);
    expect(waiting.configurationEvidence.invocations[0]).toMatchObject({
      invocationId: first.invocationId,
      attemptId: first.attemptId,
      binding: { kind: 'bound', viewId: first.view.viewId },
      terminal: { outcome: 'replaced' },
    });
    expect(waiting.configurationEvidence.facts.filter(fact =>
      fact.invocationId === first.invocationId && fact.kind === 'replaced')).toEqual([
      expect.objectContaining({ payload: { reason: 'configuration_unavailable' } }),
    ]);

    f.advance(LLM_RECOVERY_COOLDOWN_MS);
    await expect(f.owner.call(options)).resolves.toBe(OK_RESPONSE);
    expect(providerCall).toHaveBeenCalledTimes(1);
    const saved = f.readState();
    expect(saved.configurationEvidence.invocations.filter(entry =>
      entry.predecessor?.invocationId === first.invocationId
      && entry.predecessor.attemptId === first.attemptId)).toMatchObject([{
      predecessor: {
        invocationId: first.invocationId,
        attemptId: first.attemptId,
        reason: 'configuration_unavailable',
      },
      terminal: { outcome: 'completed' },
    }]);
  });

  it('2265-K-4-precommit write failure leaves disk and provider untouched and can retry', async () => {
    const providerCall = vi.fn(async () => OK_RESPONSE);
    const write = { failing: false };
    const f = await makeFixture({
      call: providerCall,
      wrapFs: fs => wrapWriteFailure(fs, write),
    });
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'step-k-write-failure' }] };
    const first = await prepareInvalidatedRestart(f, options);
    const beforeRaw = fsNative.readFileSync(f.statePath, 'utf8');
    write.failing = true;

    await expect(f.owner.call(options)).rejects.toThrow('LLM instance state persistence failed during begin');
    expect(fsNative.readFileSync(f.statePath, 'utf8')).toBe(beforeRaw);
    expect(providerCall).toHaveBeenCalledTimes(0);

    write.failing = false;
    await expect(f.owner.call(options)).resolves.toBe(OK_RESPONSE);
    expect(providerCall).toHaveBeenCalledTimes(1);
    const saved = f.readState();
    expect(saved.configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId))
      .toMatchObject({ terminal: { outcome: 'replaced' } });
    expect(saved.configurationEvidence.invocations.filter(entry =>
      entry.predecessor?.invocationId === first.invocationId
      && entry.predecessor.attemptId === first.attemptId)).toHaveLength(1);
  });

  it.each(['committed_durability_unknown', 'committed_platform_limited'] as const)(
    '2265-K-4-%s keeps the committed replacement and new identity coherent',
    async durability => {
      const providerCall = vi.fn(async () => OK_RESPONSE);
      const write = { result: { kind: 'durable' } as AtomicWriteResult };
      const f = await makeFixture({
        call: providerCall,
        wrapFs: fs => wrapWriteDurability(fs, write),
      });
      const options: LLMCallOptions = { messages: [{ role: 'user', content: `step-k-${durability}` }] };
      const first = await prepareInvalidatedRestart(f, options);
      write.result = { kind: durability, error: new Error('step-k durability notification') };

      await expect(f.owner.call(options)).resolves.toBe(OK_RESPONSE);
      expect(providerCall).toHaveBeenCalledTimes(1);
      const saved = f.readState();
      const replacement = saved.configurationEvidence.invocations.find(entry =>
        entry.predecessor?.invocationId === first.invocationId)!;
      expect(saved.configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId))
        .toMatchObject({
          binding: { kind: 'bound', viewId: first.view.viewId },
          terminal: { outcome: 'replaced' },
        });
      expect(replacement).toMatchObject({
        invocationId: expect.any(String),
        attemptId: expect.any(String),
        predecessor: {
          invocationId: first.invocationId,
          attemptId: first.attemptId,
          reason: 'configuration_unavailable',
        },
        terminal: { outcome: 'completed' },
      });
      expect(replacement.invocationId).not.toBe(first.invocationId);
      expect(replacement.attemptId).not.toBe(first.attemptId);
      expect(f.emitted).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'instance_state_write_degraded',
          context: 'begin',
          durability,
        }),
      ]));
    },
  );
});


describe('Phase 2265 Step L recovery qualification controls and durability', () => {
  async function prepareMatchingRestart(f: Fixture, options: LLMCallOptions, initialFacts = facts()) {
    const admission = await f.controller.beginBound({
      requestKey: requestKeyForCall(options), facts: initialFacts, options,
    });
    if (admission.kind !== 'admitted') throw new Error('expected initial admission');
    f.controller.noteFailure({ kind: 'management', view: f.controller.currentView() }, [{
      providerId: f.owner.getProviderIdentities()[0]!, errorClass: 'transient',
      message: 'step-l future waiting', occurredAtMs: Date.now(),
    }]);
    await restart(f);
    expect(f.readState().providers[0]).toMatchObject({ status: 'waiting', retryAt: expect.any(Number) });
    expect(f.readState().providers[0]!.retryAt!).toBeGreaterThan(Date.now());
    return admission.bound;
  }

  async function resume(f: Fixture, options: LLMCallOptions) {
    const result = await f.controller.beginBound({
      requestKey: requestKeyForCall(options), facts: options.recoveryFacts ?? facts(), options,
    });
    if (result.kind !== 'admitted') throw new Error('expected resumed admission');
    return result.bound;
  }

  it.each([
    { control: 'no-new-facts', recoveryFacts: facts(), seedDuplicate: false, newBatch: false },
    {
      control: 'duplicate-intervention',
      recoveryFacts: facts({ interventionIds: ['step-l-duplicate'] }), seedDuplicate: true, newBatch: false,
    },
    {
      control: 'configuration-only',
      recoveryFacts: facts({ configurationRevision: 'step-l-config' }), seedDuplicate: false, newBatch: true,
    },
  ])('2265-L-2-$control does not invent early qualification', async ({ recoveryFacts, seedDuplicate, newBatch }) => {
    const f = await makeFixture();
    const options: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-l-controls' }],
      hardTimeoutMs: STEP_L_OWNER_HARD_TIMEOUT_MS,
    };
    if (seedDuplicate) {
      const seed = await f.controller.begin({
        requestKey: 'step-l-seed', facts: facts({ interventionIds: ['step-l-duplicate'] }),
      });
      if (seed.kind !== 'admitted') throw new Error('expected seed admission');
      await f.controller.finish(seed.bound.invocationId, seed.bound.attemptId, 'completed');
    }
    const first = await prepareMatchingRestart(f, options, seedDuplicate ? recoveryFacts : facts());
    expect(first.admission.allowBreakerProbe).toBe(false);
    const batchesBefore = structuredClone(f.readState().recovery.acceptedFactBatches ?? []);

    const bound = await resume(f, { ...options, recoveryFacts });
    const saved = f.readState();
    const stored = saved.configurationEvidence.invocations.find(entry =>
      entry.invocationId === first.invocationId && entry.attemptId === first.attemptId)!;
    const active = saved.recovery.invocations.find(entry =>
      entry.invocationId === first.invocationId && entry.attemptId === first.attemptId)!;
    expect(bound.admission.allowBreakerProbe).toBe(false);
    expect(stored.admission.allowBreakerProbe).toBe(false);
    expect(active.allowBreakerProbe).toBe(false);
    expect(bound.effective).toEqual(first.effective);
    expect(saved.recovery.acceptedFactBatches ?? []).toHaveLength(batchesBefore.length + (newBatch ? 1 : 0));
    if (newBatch) {
      expect(saved.recovery.acceptedFactBatches?.at(-1)).toEqual({
        revision: saved.revision, interventionIds: [], configurationRevision: 'step-l-config',
        invocationId: first.invocationId, attemptId: first.attemptId,
      });
    } else {
      expect(saved.recovery.acceptedFactBatches ?? []).toEqual(batchesBefore);
    }
  });

  it('2265-L-2-startup keeps an at hold closed and an existing true qualification never downgrades', async () => {
    const options: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-l-startup' }],
      hardTimeoutMs: STEP_L_OWNER_HARD_TIMEOUT_MS,
    };
    const atHold = await makeFixture();
    await prepareMatchingRestart(atHold, options);
    const atBound = await resume(atHold, {
      ...options, recoveryFacts: facts({ startupId: 'step-l-boot' }),
    });
    expect(atHold.controller.currentSchedule().kind).toBe('at');
    expect(atBound.admission.allowBreakerProbe).toBe(false);

    const preserve = await makeFixture();
    const preserveFirst = await prepareMatchingRestart(
      preserve, options, facts({ interventionIds: ['step-l-existing'] }),
    );
    expect(preserveFirst.admission.allowBreakerProbe).toBe(true);
    const batches = preserve.readState().recovery.acceptedFactBatches;
    const preserved = await resume(preserve, {
      ...options, recoveryFacts: facts({ interventionIds: ['step-l-existing'] }),
    });
    expect(preserved.admission.allowBreakerProbe).toBe(true);
    expect(preserve.readState().recovery.invocations[0]?.allowBreakerProbe).toBe(true);
    expect(preserve.readState().configurationEvidence.invocations[0]?.admission.allowBreakerProbe).toBe(true);
    expect(preserve.readState().recovery.acceptedFactBatches).toEqual(batches);
  });

  it('2265-L-4-public precommit write failure leaves waiting qualification untouched before retry', async () => {
    const providerCall = vi.fn(async () => OK_RESPONSE);
    const write = { failing: false };
    const f = await makeFixture({ call: providerCall, wrapFs: fs => wrapWriteFailure(fs, write) });
    const options: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-l-write-failure' }],
      hardTimeoutMs: STEP_L_OWNER_HARD_TIMEOUT_MS,
    };
    const first = await prepareMatchingRestart(f, options);
    const recovered = { ...options, recoveryFacts: facts({ interventionIds: ['step-l-retry'] }) };
    const beforeRaw = fsNative.readFileSync(f.statePath, 'utf8');
    write.failing = true;

    await expect(f.owner.call(recovered)).rejects.toThrow('persistence failed during begin');
    expect(providerCall).toHaveBeenCalledTimes(0);
    expect(fsNative.readFileSync(f.statePath, 'utf8')).toBe(beforeRaw);
    expect(f.readState().configurationEvidence.invocations.find(entry =>
      entry.invocationId === first.invocationId)?.admission.allowBreakerProbe).toBe(false);
    expect(f.readState().recovery.acceptedInterventions).not.toContain('step-l-retry');

    write.failing = false;
    await expect(f.owner.call(recovered)).resolves.toBe(OK_RESPONSE);
    expect(providerCall).toHaveBeenCalledTimes(1);
    const saved = f.readState();
    expect(saved.configurationEvidence.invocations.find(entry =>
      entry.invocationId === first.invocationId)?.admission.allowBreakerProbe).toBe(true);
    expect(saved.recovery.acceptedFactBatches).toEqual([
      expect.objectContaining({
        interventionIds: ['step-l-retry'], invocationId: first.invocationId, attemptId: first.attemptId,
      }),
    ]);
  });

  it.each(['committed_durability_unknown', 'committed_platform_limited'] as const)(
    '2265-L-4-%s retains committed qualification through actual provider consumption',
    async durability => {
      const providerCall = vi.fn(async () => OK_RESPONSE);
      const write = { result: { kind: 'durable' } as AtomicWriteResult };
      const f = await makeFixture({ call: providerCall, wrapFs: fs => wrapWriteDurability(fs, write) });
      const options: LLMCallOptions = {
        messages: [{ role: 'user', content: `step-l-${durability}` }],
        hardTimeoutMs: STEP_L_OWNER_HARD_TIMEOUT_MS,
      };
      const first = await prepareMatchingRestart(f, options);
      write.result = { kind: durability, error: new Error('step-l committed notification') };

      await expect(f.owner.call({
        ...options, recoveryFacts: facts({ interventionIds: ['step-l-committed'] }),
      })).resolves.toBe(OK_RESPONSE);
      expect(providerCall).toHaveBeenCalledTimes(1);
      const saved = f.readState();
      expect(saved.configurationEvidence.invocations.find(entry =>
        entry.invocationId === first.invocationId)?.admission.allowBreakerProbe).toBe(true);
      expect(saved.recovery.acceptedInterventions).toContain('step-l-committed');
      expect(f.emitted).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'instance_state_write_degraded', context: 'begin', durability }),
      ]));
      expect(f.emitted.filter(event => event.type === 'recovery_state_write_failed')).toEqual([]);
    },
  );

  it('2265-L-4-notification failure retains committed facts without claiming provider consumption', async () => {
    const providerCall = vi.fn(async () => OK_RESPONSE);
    const notificationError = new Error('step-l facts observer failed');
    let failNotification = false;
    const f = await makeFixture({
      call: providerCall,
      wrapSink: sink => ({
        emit: event => {
          if (failNotification && event.type === 'recovery_facts_accepted') throw notificationError;
          sink.emit(event);
        },
      }),
    });
    const options: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-l-notification' }],
      hardTimeoutMs: STEP_L_OWNER_HARD_TIMEOUT_MS,
    };
    const first = await prepareMatchingRestart(f, options);
    const recovered = { ...options, recoveryFacts: facts({ interventionIds: ['step-l-notified'] }) };
    failNotification = true;

    await expect(f.owner.call(recovered)).rejects.toBe(notificationError);
    expect(providerCall).toHaveBeenCalledTimes(0);
    const committed = f.readState();
    expect(committed.recovery.invocations[0]).toMatchObject({
      invocationId: first.invocationId, attemptId: first.attemptId, allowBreakerProbe: true,
    });
    expect(committed.configurationEvidence.invocations[0]?.admission.allowBreakerProbe).toBe(true);
    expect(committed.recovery.acceptedFactBatches).toEqual([
      expect.objectContaining({
        interventionIds: ['step-l-notified'], invocationId: first.invocationId, attemptId: first.attemptId,
      }),
    ]);

    failNotification = false;
    await restart(f);
    await expect(f.owner.call(recovered)).resolves.toBe(OK_RESPONSE);
    expect(providerCall).toHaveBeenCalledTimes(1);
    expect(f.readState().recovery.acceptedFactBatches?.filter(batch =>
      batch.invocationId === first.invocationId && batch.interventionIds.includes('step-l-notified'))).toHaveLength(1);
  });
});
