import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMAllProvidersFailedError, LLMRecoveryWaitRequiredError } from '../../../src/foundation/llm-orchestrator/errors.js';
import type { BoundInvocation } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import type { ConfiguredProviderCandidate, LLMCallOptions, LLMEvent, LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import { LLM_INSTANCE_STATE_FILE, type LLMInstanceStateV5 } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { requestKeyForCall } from '../../../src/foundation/llm-orchestrator/recovery.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';
import { DEFAULT_LLM_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';

const ADMISSION_RETRY_DELAY_MS = 17;
const ADMISSION_HARD_TIMEOUT_MS = 9_000;
const EARLIEST_RETRY_AFTER_SECONDS = 90;
const LATEST_RETRY_AFTER_SECONDS = 300;
const SECRET_PROMPT = 'SECRET-PROMPT-BODY-XYZ';
const SECRET_KEY = 'sk-secret-key-alpha-999';
const providerFactory = createProviderInputFactory({});
const dirs: string[] = [];
const owners: LLMOrchestratorImpl[] = [];

function candidate(name: string, authentication?: ProviderInput['authentication']): ConfiguredProviderCandidate {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: authentication ?? { kind: 'api_key', value: `key-${name}` },
  };
  return { entryId: providerEntryId(name), input, callDefaults: {}, displayName: name };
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

function httpError(status: number, message: string, retryAfter?: number): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }),
    },
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function requestName(input: string | URL | Request): string {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  return new URL(url).hostname.split('.')[0]!;
}

function requestMessage(init?: RequestInit): string {
  const body = JSON.parse(String(init?.body)) as { input?: Array<{ content?: unknown }> };
  const content = body.input?.[0]?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = content.find(part => typeof part === 'object' && part !== null && 'text' in part);
    return String((text as { text?: unknown } | undefined)?.text ?? '');
  }
  return '';
}

function track(config: LLMOrchestratorConfig): LLMOrchestratorImpl {
  const owner = new LLMOrchestratorImpl(config);
  owners.push(owner);
  return owner;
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

async function fixture(
  behavior: (name: string, init?: RequestInit) => Response | Promise<Response> = () => success(),
  observe: (event: LLMEvent) => void = () => {},
) {
  const dir = await createTrackedTempDir('bound-admission-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
  const emitted: LLMEvent[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    behavior(requestName(input), init));
  vi.stubGlobal('fetch', fetchMock);
  const configFor = (names = ['alpha'], events = emitted, targetFs = fs): LLMOrchestratorConfig => ({
    primary: candidate(names[0]!),
    fallbacks: names.slice(1).map(name => candidate(name)),
    maxAttempts: 1,
    retryDelayMs: ADMISSION_RETRY_DELAY_MS,
    events: { emit: event => { events.push(event); observe(event); } },
    providerFactory,
    lifecycle: { mode: 'durable', fs: targetFs },
  });
  const makeOwner = (names = ['alpha'], events = emitted, targetFs = fs) =>
    track(configFor(names, events, targetFs));
  const read = () => JSON.parse(fsNative.readFileSync(statePath, 'utf8')) as LLMInstanceStateV5;
  return { dir, fs, statePath, emitted, fetchMock, configFor, makeOwner, read };
}

async function prepareDurableInvalidation(
  f: Awaited<ReturnType<typeof fixture>>,
  owner: LLMOrchestratorImpl,
  options: LLMCallOptions,
) {
  const admission = await internalsOf(owner).recoveryController.beginBound({
    requestKey: requestKeyForCall(options),
    facts: { interventionIds: [] },
    options,
  });
  if (admission.kind !== 'admitted') throw new Error('expected initial admission');
  await owner.close();
  const restarted = f.makeOwner();
  restarted.reloadConfig(f.configFor(['beta']));
  return { first: admission.bound, restarted };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-12-01T00:00:00.000Z');
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

describe('atomic bound admission', () => {
  // @verifies LLMOrchestrator-ADMIT
  it('persists started admission and secret-safe evidence before the first HTTP request', async () => {
    const options: LLMCallOptions = {
      messages: [{ role: 'user', content: SECRET_PROMPT }],
      hardTimeoutMs: ADMISSION_HARD_TIMEOUT_MS,
    };
    let owner!: LLMOrchestratorImpl;
    const f = await fixture(() => {
      const disk = f.read();
      expect(disk.recovery.invocations).toHaveLength(1);
      expect(disk.recovery.invocations[0]).toMatchObject({
        started: true,
        invocationId: expect.any(String),
        attemptId: expect.any(String),
        requestKey: requestKeyForCall(options),
      });
      const invocationId = disk.recovery.invocations[0]!.invocationId;
      const evidence = disk.configurationEvidence.invocations.find(entry => entry.invocationId === invocationId)!;
      expect(evidence).toMatchObject({
        attemptId: disk.recovery.invocations[0]!.attemptId,
        binding: {
          kind: 'bound',
          viewId: internalsOf(owner).providerRuntime.currentView().viewId,
          effective: {
            hardTimeoutMs: ADMISSION_HARD_TIMEOUT_MS,
            candidates: [{ providerId: owner.getProviderIdentities()[0]!, operationalIdentity: expect.any(String) }],
          },
        },
        admission: { requestKey: requestKeyForCall(options) },
      });
      const raw = fsNative.readFileSync(f.statePath, 'utf8');
      expect(raw).not.toContain(SECRET_PROMPT);
      expect(raw).not.toContain(SECRET_KEY);
      return success();
    });
    const config = f.configFor();
    config.primary = candidate('alpha', { kind: 'api_key', value: SECRET_KEY });
    owner = track(config);

    await expect(owner.call(options)).resolves.toBeDefined();
    expect(f.fetchMock).toHaveBeenCalledTimes(1);
    const raw = fsNative.readFileSync(f.statePath, 'utf8');
    expect(raw).not.toContain(SECRET_PROMPT);
    expect(raw).not.toContain(SECRET_KEY);
  });

  it.each(['begin', 'noteAttemptStarted'] as const)('does not publish HTTP when %s persistence fails', async stage => {
    const f = await fixture();
    let fail = false;
    const fs = wrapAtomic(f.fs, (original, raw) => {
      if (fail && new RegExp(`"started"\\s*:\\s*${stage === 'begin' ? 'false' : 'true'}`).test(raw)) {
        throw new Error(`injected ${stage} failure`);
      }
      return original();
    });
    const owner = f.makeOwner(['alpha'], f.emitted, fs);
    fail = true;

    await expect(owner.call({ messages: [] })).rejects.toThrow();
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  // @verifies LLMOrchestrator-ADMIT
  it('settles concurrent started calls independently', async () => {
    const firstStarted = deferred();
    const secondStarted = deferred();
    const releaseFirst = deferred();
    const releaseSecond = deferred();
    let f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture(async (_name, init) => {
      const message = requestMessage(init);
      if (message === 'first') {
        firstStarted.resolve();
        await releaseFirst.promise;
        return success('first done');
      }
      secondStarted.resolve();
      await releaseSecond.promise;
      return httpError(503, 'second failed');
    });
    const owner = f.makeOwner();
    const first = owner.call({ messages: [{ role: 'user', content: 'first' }] });
    await firstStarted.promise;
    const second = owner.call({ messages: [{ role: 'user', content: 'second' }] });
    await secondStarted.promise;

    const started = f.read().recovery.invocations;
    expect(started).toHaveLength(2);
    expect(started.map(invocation => invocation.started)).toEqual([true, true]);
    expect(new Set(started.map(invocation => invocation.invocationId)).size).toBe(2);
    const firstId = started[0]!.invocationId;
    const secondId = started[1]!.invocationId;
    releaseFirst.resolve();
    await expect(first).resolves.toBeDefined();
    expect(f.read().recovery.invocations).toEqual([
      expect.objectContaining({ invocationId: secondId, started: true }),
    ]);
    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === firstId)?.terminal)
      .toMatchObject({ outcome: 'completed' });

    releaseSecond.resolve();
    await expect(second).rejects.toThrow();
    expect(f.read().recovery.invocations).toEqual([]);
    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === secondId)?.terminal)
      .toMatchObject({ outcome: 'failed' });
  });

  it('keeps admitted old-view HTTP identity when notification reloads the owner', async () => {
    const requests: string[] = [];
    let owner!: LLMOrchestratorImpl;
    const f = await fixture(
      name => { requests.push(name); return success(); },
      event => {
        if (event.type === 'recovery_attempt_admitted') owner.reloadConfig(f.configFor(['beta']));
      },
    );
    owner = f.makeOwner();
    const oldViewId = internalsOf(owner).providerRuntime.currentView().viewId;

    await expect(owner.call({ messages: [] })).resolves.toBeDefined();
    expect(requests).toEqual(['alpha']);
    expect(internalsOf(owner).providerRuntime.currentView().viewId).not.toBe(oldViewId);
    const binding = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations[0]!;
    expect(binding.binding).toMatchObject({ kind: 'bound', viewId: oldViewId });
    expect(binding.terminal).toMatchObject({ outcome: 'completed' });
  });

  it('defers defensive admission past the commit guard and rejects synchronous reload re-entry', async () => {
    const f = await fixture();
    const owner = f.makeOwner();
    const guarded = owner as unknown as { reloadCommitInProgress: boolean };
    guarded.reloadCommitInProgress = true;
    const pending = owner.call({ messages: [] });
    expect(() => owner.reloadConfig(f.configFor(['beta']))).toThrow(/re-entered.*not executed/);
    guarded.reloadCommitInProgress = false;

    await expect(pending).resolves.toBeDefined();
    expect(internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations).toHaveLength(1);
  });

  it('keeps replacement admission on its committed view across reload reentry', async () => {
    const requests: string[] = [];
    let owner!: LLMOrchestratorImpl;
    let reloadOnReplacement = false;
    let originalInvocationId = '';
    const f = await fixture(
      name => { requests.push(name); return success(); },
      event => {
        if (reloadOnReplacement && event.type === 'recovery_attempt_admitted'
          && event.invocationId !== originalInvocationId) owner.reloadConfig(f.configFor(['gamma']));
      },
    );
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'replacement' }] };
    owner = f.makeOwner();
    const { first, restarted } = await prepareDurableInvalidation(f, owner, options);
    owner = restarted;
    originalInvocationId = first.invocationId;
    const replacementViewId = internalsOf(owner).recoveryController.currentView().viewId;
    reloadOnReplacement = true;

    await expect(owner.call(options)).resolves.toBeDefined();
    const laterViewId = internalsOf(owner).recoveryController.currentView().viewId;
    expect(laterViewId).not.toBe(replacementViewId);
    expect(requests).toEqual(['beta']);
    const saved = f.read();
    expect(saved.configurationEvidence.activeViewId).toBe(laterViewId);
    expect(saved.configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId))
      .toMatchObject({ terminal: { outcome: 'replaced' } });
    const replacements = saved.configurationEvidence.invocations.filter(entry =>
      entry.predecessor?.invocationId === first.invocationId);
    expect(replacements).toHaveLength(1);
    expect(replacements[0]).toMatchObject({
      binding: { kind: 'bound', viewId: replacementViewId }, terminal: { outcome: 'completed' },
    });
  });

  it('does not publish HTTP when admission notification fails', async () => {
    let throwOnAdmission = false;
    let owner!: LLMOrchestratorImpl;
    const f = await fixture(undefined, event => {
      if (throwOnAdmission && event.type === 'recovery_attempt_admitted') {
        throw new Error('admission observer failed');
      }
    });
    const options: LLMCallOptions = { messages: [{ role: 'user', content: 'notification-failure' }] };
    owner = f.makeOwner();
    const { restarted } = await prepareDurableInvalidation(f, owner, options);
    throwOnAdmission = true;

    await expect(restarted.call(options)).rejects.toThrow('admission observer failed');
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it.each(['recovery_facts_accepted', 'recovery_attempt_admitted'] as const)(
    'keeps resumed binding through %s reload reentry',
    async eventType => {
      let owner!: LLMOrchestratorImpl;
      let reloadOnRecovery = false;
      let originalInvocationId = '';
      const f = await fixture(undefined, event => {
        if (reloadOnRecovery && event.type === eventType
          && 'invocationId' in event && event.invocationId === originalInvocationId) {
          owner.reloadConfig(f.configFor(['beta']));
        }
      });
      const options: LLMCallOptions = {
        messages: [{ role: 'user', content: `reentry-${eventType}` }],
        hardTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
      };
      owner = f.makeOwner();
      const initial = await internalsOf(owner).recoveryController.beginBound({
        requestKey: requestKeyForCall(options), facts: { interventionIds: [] }, options,
      });
      if (initial.kind !== 'admitted') throw new Error('expected initial admission');
      const first = initial.bound;
      await owner.close();

      owner = f.makeOwner();
      originalInvocationId = first.invocationId;
      reloadOnRecovery = true;
      const returned = await internalsOf(owner).recoveryController.beginBound({
        requestKey: requestKeyForCall(options),
        facts: { interventionIds: ['reentry'] },
        options: { ...options, hardTimeoutMs: 1 },
      });
      if (returned.kind !== 'admitted') throw new Error('expected resumed admission');

      expect(internalsOf(owner).recoveryController.currentView().viewId).not.toBe(first.view.viewId);
      expect(returned.bound.invocationId).toBe(first.invocationId);
      expect(returned.bound.attemptId).toBe(first.attemptId);
      expect(returned.bound.view).toEqual(first.view);
      expect(returned.bound.effective).toEqual(first.effective);
      expect(returned.bound.admission).toEqual({ probeOnly: false, allowBreakerProbe: true });
    },
  );
});

describe('recovery schedule', () => {
  // @verifies LLMOrchestrator-SCHEDULE
  it('is ready when a fallback remains available and publishes a consistent recovery event chain', async () => {
    const requests: string[] = [];
    const f = await fixture(name => {
      requests.push(name);
      return name === 'alpha' ? httpError(503, 'primary unavailable') : success();
    });
    const owner = f.makeOwner(['alpha', 'beta']);
    await expect(owner.call({ messages: [] })).resolves.toBeDefined();

    const state = f.read();
    expect(await owner.inspectRecoverySchedule()).toEqual({ kind: 'ready', revision: state.revision });
    expect(owner.getSharedRecoveryDecision()).toEqual({ kind: 'ready' });
    expect(requests).toEqual(['alpha', 'beta']);
    const admitted = f.emitted.find(event => event.type === 'recovery_attempt_admitted')!;
    const scheduled = f.emitted.find(event => event.type === 'recovery_scheduled')!;
    const ready = f.emitted.find(event => event.type === 'recovery_ready')!;
    const finished = f.emitted.find(event => event.type === 'recovery_attempt_finished')!;
    expect(admitted).toMatchObject({ invocationId: expect.any(String), attemptId: expect.any(String) });
    for (const event of [scheduled, ready, finished]) {
      expect(event).toMatchObject({
        orchestratorInstance: admitted.orchestratorInstance,
        invocationId: admitted.invocationId,
        attemptId: admitted.attemptId,
      });
    }
    expect(scheduled).toMatchObject({ scheduleKind: 'ready' });
    expect(ready).toMatchObject({ reason: 'success' });
    expect(finished).toMatchObject({ outcome: 'completed' });
  });

  // @verifies LLMOrchestrator-SCHEDULE
  it('uses the earliest retryAt and creates neither started work nor HTTP while waiting', async () => {
    const startedAt = Date.now();
    const f = await fixture(name => name === 'alpha'
      ? httpError(429, 'slow primary', LATEST_RETRY_AFTER_SECONDS)
      : httpError(429, 'faster fallback', EARLIEST_RETRY_AFTER_SECONDS));
    const owner = f.makeOwner(['alpha', 'beta']);
    await expect(owner.call({ messages: [] })).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
    const state = f.read();
    const expectedAt = startedAt + EARLIEST_RETRY_AFTER_SECONDS * 1000;
    expect(state.providers.map(provider => provider.retryAt)).toEqual([
      startedAt + LATEST_RETRY_AFTER_SECONDS * 1000,
      expectedAt,
    ]);
    const schedule = {
      kind: 'at' as const,
      revision: state.revision,
      resumeAt: new Date(expectedAt).toISOString(),
    };
    expect(await owner.inspectRecoverySchedule()).toEqual(schedule);
    expect(owner.getSharedRecoveryDecision()).toEqual({ kind: 'at', nextProbeAt: expectedAt });
    const requests = f.fetchMock.mock.calls.length;

    await expect(owner.call({ messages: [] })).rejects.toMatchObject({ schedule });
    expect(f.read().recovery.invocations).toEqual([]);
    expect(f.fetchMock).toHaveBeenCalledTimes(requests);
  });

  // @verifies LLMOrchestrator-SCHEDULE
  it('uses on_change for waiting without retryAt until explicit intervention', async () => {
    let failing = true;
    const f = await fixture(() => failing ? httpError(503, 'offline') : success());
    const config = f.configFor();
    config.lifecycle = { mode: 'ephemeral' };
    const owner = track(config);
    await expect(owner.call({ messages: [] })).rejects.toThrow();
    delete internalsOf(owner).instanceStateStore.state.providers[0]!.retryAt;
    const schedule = { kind: 'on_change' as const, revision: internalsOf(owner).instanceStateStore.state.revision };
    expect(await owner.inspectRecoverySchedule()).toEqual(schedule);
    expect(owner.getSharedRecoveryDecision()).toEqual({ kind: 'on_change' });
    const requests = f.fetchMock.mock.calls.length;

    await expect(owner.call({ messages: [] })).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(internalsOf(owner).instanceStateStore.state.recovery.invocations).toEqual([]);
    expect(f.fetchMock).toHaveBeenCalledTimes(requests);

    failing = false;
    await expect(owner.call({
      messages: [], recoveryFacts: { interventionIds: ['manual-recovery'] },
    })).resolves.toBeDefined();
    expect(f.fetchMock).toHaveBeenCalledTimes(requests + 1);
  });
});
