import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { createLLMEventSink } from '../../../src/assembly/llm-event-sink.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { readAll, StreamWriter } from '../../../src/foundation/stream/index.js';
import {
  loadLLMInstanceState,
  type InvocationBindingRecord,
  type LLMInstanceStateV5,
} from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { requestKeyForCall } from '../../../src/foundation/llm-orchestrator/recovery.js';
import type {
  ConfiguredProviderCandidate,
  LLMCallOptions,
  LLMOrchestratorConfig,
  LLMResponse,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall, llmProviderModelMeasurement } from '../../../src/foundation/llm-provider/index.js';
import {
  connection,
  durableProviderCandidate,
  legacyProviderFactory,
  providerEntryId,
} from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

type LLMProvider = llmProviderCall.LLMProvider;
type InputMeasurementObservation = llmProviderModelMeasurement.InputMeasurementObservation;

const SECRET = 'BOUND-DELIVERY-SECRET-SENTINEL';
const SECRET_IDENTITY = 'BOUND-DELIVERY-IDENTITY-SENTINEL';
const HEADER = 'BOUND-DELIVERY-HEADER-SENTINEL';
const REQUEST_BODY = 'BOUND-DELIVERY-REQUEST-BODY-SENTINEL';
const INPUT_HASH = 'c'.repeat(64);
const OK: LLMResponse = { content: [{ type: 'text', text: 'delivered' }], stop_reason: 'end_turn' };
/** Distinct request/config budgets prove that delivery keeps the originally bound values. */
const OLD_DELIVERY_TIMEOUT_MS = 2_000;
const NEW_DELIVERY_TIMEOUT_MS = 9_000;
const DELIVERY_HARD_TIMEOUT_MS = 30_000;
const DEGRADED_DELIVERY_TIMEOUT_MS = 1_500;
const STEP_L_OWNER_STREAM_IDLE_TIMEOUT_MS = 30_000;
const STEP_L_OWNER_STREAM_IDLE_PROBE_TIMEOUT_MS = 5_000;

const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) close();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

async function realLogs(prefix: string, degradeAudit = false) {
  const dir = await createTrackedTempDir(prefix);
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const audit = createAuditWriter(fs, 'audit.tsv', null);
  const stream = new StreamWriter(fs, audit);
  stream.open();
  if (degradeAudit) {
    const sync = fs.syncSync.bind(fs);
    fs.syncSync = filePath => {
      if (filePath === 'audit.tsv') throw new Error('synthetic failure');
      sync(filePath);
    };
  }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stream.close();
    audit.dispose();
  };
  closers.push(close);
  return {
    dir,
    fs,
    sink: createLLMEventSink(audit, stream),
    close,
    async read() {
      close();
      const raw = fs.readSync('stream.jsonl');
      const streamEvents = await readAll(fs, 'stream.jsonl', audit);
      const auditReader = createAuditReader(fs, 'audit.tsv');
      const auditEvents: AuditRecord[] = [];
      for await (const record of auditReader.read()) auditEvents.push(record);
      auditReader.close();
      return { raw, streamEvents, auditEvents };
    },
  };
}

function candidate(providerId: string, callDefaults: llmProviderCall.ProviderCallDefaults) {
  const input = connection(providerId, {
    model: `${providerId}-configured-model`,
    baseUrl: `https://${providerId}.example.test`,
    authentication: { kind: 'api_key', value: SECRET, identity: SECRET_IDENTITY },
    defaults: { extraHeaders: { 'x-bound-secret': HEADER } },
  });
  return {
    ...durableProviderCandidate(input, providerEntryId(providerId)),
    callDefaults,
    displayName: providerId,
  } satisfies ConfiguredProviderCandidate;
}

function meter(provider: string): llmProviderModelMeasurement.ModelInputMeter {
  return {
    descriptor: {
      revision: `descriptor-${provider}-v1`, provider, model: `${provider}-adapter-model`,
      api: 'test', contextWindow: 1_000_000, profile: 'bound-delivery-test',
    },
    capability: { kind: 'complete_only' },
    measure: () => ({ kind: 'estimated', tokens: 17, method: 'deepseek-v41-text', reason: 'bound-delivery-test' }),
  };
}

function emitMeasurements(options: LLMCallOptions, provider: string, requestId: string): void {
  const prepared: InputMeasurementObservation = {
    kind: 'prepared', requestId, provider, model: `${provider}-adapter-model`,
    descriptor: {
      revision: `descriptor-${provider}-v1`, provider, model: `${provider}-adapter-model`,
      api: 'test', contextWindow: 1_000_000, profile: 'bound-delivery-test',
    },
    measurement: { kind: 'estimated', tokens: 17, method: 'deepseek-v41-text', reason: 'bound-delivery-test' },
    inputHash: INPUT_HASH, inputSource: 'unlinked',
  };
  options.onInputMeasurement?.(prepared);
  options.onInputMeasurement?.({
    kind: 'completed', requestId, provider, model: `${provider}-adapter-model`,
    descriptorRevision: `descriptor-${provider}-v1`, inputHash: INPUT_HASH, inputSource: 'unlinked',
    measurement: prepared.kind === 'prepared' ? prepared.measurement : undefined,
    usage: { unCachedInputTokens: 17, outputTokens: 3 },
    totalUsageInputTokens: 17, normalizedUsageInputTokens: 17, measuredInputTokens: 17,
    deltaTokens: 0, reconciliation: 'matched',
  });
}

function config(
  primary: string,
  adapters: Record<string, LLMProvider>,
  sink: LLMOrchestratorConfig['events'],
  fs: NodeFileSystem,
  defaults: llmProviderCall.ProviderCallDefaults,
): LLMOrchestratorConfig & { lifecycle: { mode: 'durable'; fs: NodeFileSystem } } {
  return {
    lifecycle: { mode: 'durable', fs },
    primary: candidate(primary, defaults),
    maxAttempts: 1,
    retryDelayMs: 0,
    events: sink,
    providerFactory: legacyProviderFactory(input => adapters[input.providerId]!),
  };
}

function loadedV5(fs: NodeFileSystem): LLMInstanceStateV5 {
  const loaded = loadLLMInstanceState(fs);
  expect(loaded.kind).toBe('ok');
  if (loaded.kind !== 'ok') throw new Error(`expected V5 state, got ${loaded.kind}`);
  return loaded.state;
}

function bindingFor(state: LLMInstanceStateV5, invocationId: string): InvocationBindingRecord {
  const record = state.configurationEvidence.invocations.find(item => item.invocationId === invocationId);
  expect(record).toBeDefined();
  if (!record) throw new Error(`missing binding ${invocationId}`);
  return record;
}

function auditColumn(record: AuditRecord | undefined, name: string): string | undefined {
  return record?.cols.find(column => column.startsWith(`${name}=`))?.slice(name.length + 1);
}

function allDiskText(dir: string): string {
  const files: string[] = [];
  const visit = (current: string) => {
    for (const entry of fsNative.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else files.push(full);
    }
  };
  visit(dir);
  return files.sort().map(file => fsNative.readFileSync(file, 'utf8')).join('\n');
}

describe('Phase 2265 Step H: bound delivery through real persistence consumers', () => {
  it('joins the pre-request V5 binding to actual defaults, request facts, Stream and Audit evidence', async () => {
    const logs = await realLogs('bound-delivery-join-');
    const meterStarted = deferred();
    const releaseMeter = deferred();
    const requestId = 'req-bound-delivery-old';
    const oldDefaults = { timeoutMs: OLD_DELIVERY_TIMEOUT_MS, temperature: 0.25, maxTokens: 256, dropThinkingBlocks: false };
    const newDefaults = { timeoutMs: NEW_DELIVERY_TIMEOUT_MS, temperature: 0.9, maxTokens: 999, dropThinkingBlocks: true };
    let actualOptions: LLMCallOptions | undefined;
    const newCalls: LLMCallOptions[] = [];
    const oldAdapter: LLMProvider = {
      name: 'delivery-old', model: 'delivery-old-adapter-model',
      prepareInputMeter: async () => {
        meterStarted.resolve();
        await releaseMeter.promise;
        return meter('delivery-old');
      },
      call: async options => {
        actualOptions = options;
        emitMeasurements(options, 'delivery-old', requestId);
        return OK;
      },
    };
    const newAdapter: LLMProvider = {
      name: 'delivery-new', model: 'delivery-new-adapter-model',
      call: async options => { newCalls.push(options); return OK; },
    };
    const adapters = { 'delivery-old': oldAdapter, 'delivery-new': newAdapter };
    const owner = new LLMOrchestratorImpl(config('delivery-old', adapters, logs.sink, logs.fs, oldDefaults));
    try {
      const oldView = internalsOf(owner).providerRuntime.currentView();
      const pending = owner.call({
        messages: [{ role: 'user', content: REQUEST_BODY }],
        temperature: 0,
        maxTokens: 321,
        model: 'delivery-request-model',
        hardTimeoutMs: DELIVERY_HARD_TIMEOUT_MS,
      });
      await meterStarted.promise;

      // The owner binding is durable before any provider request or measurement exists.
      const admittedState = loadedV5(logs.fs);
      const admitted = admittedState.configurationEvidence.invocations.at(-1)!;
      expect(admitted.binding).toMatchObject({ kind: 'bound', viewId: oldView.viewId });
      if (admitted.binding.kind !== 'bound') throw new Error('expected bound admission');
      expect(admittedState.configurationEvidence.facts.filter(fact =>
        fact.invocationId === admitted.invocationId && fact.kind === 'request_prepared')).toEqual([]);
      expect(admitted.binding.effective.candidates[0]).toMatchObject({
        providerId: oldView.candidates[0]!.providerId,
        model: 'delivery-old-adapter-model',
        callDefaults: oldDefaults,
        overrides: {
          temperature: { kind: 'explicit', value: 0 },
          maxTokens: { kind: 'explicit', value: 321 },
          model: { kind: 'explicit', value: 'delivery-request-model' },
        },
      });
      const { invocationId, attemptId } = admitted;

      owner.reloadConfig(config('delivery-new', adapters, logs.sink, logs.fs, newDefaults));
      releaseMeter.resolve();
      await expect(pending).resolves.toBe(OK);
      expect(newCalls).toEqual([]);
      expect(actualOptions).toMatchObject({
        temperature: 0,
        maxTokens: 321,
        model: 'delivery-request-model',
        callDefaults: oldDefaults,
        // L2 applies hardTimeoutMs through its combined abort signal, not as an L1 wire option.
        hardTimeoutMs: undefined,
      });

      await owner.close();
      const disk = loadedV5(logs.fs);
      const binding = bindingFor(disk, invocationId);
      expect(binding).toMatchObject({
        attemptId,
        binding: { kind: 'bound', viewId: oldView.viewId },
        terminal: { outcome: 'completed' },
      });
      if (binding.binding.kind !== 'bound') throw new Error('expected persisted bound invocation');
      const effectiveCandidate = binding.binding.effective.candidates[0]!;
      expect(actualOptions?.callDefaults).toEqual(effectiveCandidate.callDefaults);
      const preparedFact = disk.configurationEvidence.facts.find(fact =>
        fact.invocationId === invocationId && fact.kind === 'request_prepared');
      expect(preparedFact).toMatchObject({
        attemptId,
        viewId: oldView.viewId,
        providerAttemptId: `${attemptId}:request:${requestId}`,
        requestIds: [requestId],
        candidate: {
          providerId: oldView.candidates[0]!.providerId,
          operationalIdentity: oldView.candidates[0]!.operationalIdentity,
        },
        payload: {
          requestId,
          descriptorRevision: 'descriptor-delivery-old-v1',
          inputHash: INPUT_HASH,
          baseTimeoutMs: oldDefaults.timeoutMs,
          hardTimeoutMs: DELIVERY_HARD_TIMEOUT_MS,
        },
      });
      expect(actualOptions?.timeoutMs).toBe(preparedFact?.payload?.timeoutMs);

      const { streamEvents, auditEvents } = await logs.read();
      expect(streamEvents.filter(event =>
        event.type === 'call_invocation_started' && event.invocationId === invocationId)).toHaveLength(1);
      expect(streamEvents.filter(event =>
        event.type === 'call_attempt_result' && event.invocationId === invocationId)).toHaveLength(1);
      expect(streamEvents.filter(event =>
        event.type === 'call_selection' && event.invocationId === invocationId)).toHaveLength(1);

      const started = streamEvents.find(event =>
        event.type === 'call_invocation_started' && event.invocationId === invocationId);
      const attempt = streamEvents.find(event =>
        event.type === 'call_attempt_result' && event.invocationId === invocationId);
      const selected = streamEvents.find(event =>
        event.type === 'call_selection' && event.invocationId === invocationId);
      expect(started).toMatchObject({ attemptId, kind: 'call', configRevision: oldView.generation });
      expect(attempt).toMatchObject({
        attemptId, providerAttemptId: `${attemptId}:attempt:0`, requestIds: [requestId],
        provider: 'delivery-old', providerId: oldView.candidates[0]!.providerId, outcome: 'success',
      });
      expect(selected).toMatchObject({
        attemptId, providerAttemptId: `${attemptId}:attempt:0`, outcome: 'selected',
        provider: 'delivery-old', providerId: oldView.candidates[0]!.providerId,
      });
      expect(selected?.providerAttemptId).toBe(attempt?.providerAttemptId);

      const requestAttemptId = `${attemptId}:request:${requestId}`;
      const measurementEvents = streamEvents.filter(event =>
        event.type === 'input_measurement' && event.invocationId === invocationId);
      expect(measurementEvents).toHaveLength(2);
      expect(measurementEvents).toMatchObject([
        { attemptId: requestAttemptId, observation: {
          kind: 'prepared', invocationId, attemptId: requestAttemptId, requestId,
          descriptor: { revision: 'descriptor-delivery-old-v1' },
        } },
        { attemptId: requestAttemptId, observation: {
          kind: 'completed', invocationId, attemptId: requestAttemptId, requestId,
          reconciliation: 'matched', measuredInputTokens: 17,
        } },
      ]);

      const auditStarted = auditEvents.find(record =>
        record.type === 'llm_call_invocation_started' && auditColumn(record, 'invocation') === invocationId);
      const auditAttempt = auditEvents.find(record =>
        record.type === 'llm_call_attempt_result' && auditColumn(record, 'invocation') === invocationId);
      const auditSelection = auditEvents.find(record =>
        record.type === 'llm_call_selection' && auditColumn(record, 'invocation') === invocationId);
      expect(auditStarted?.cols).toEqual(expect.arrayContaining([
        `attempt=${attemptId}`, `config_rev=${oldView.generation}`,
      ]));
      expect(auditAttempt?.cols).toEqual(expect.arrayContaining([
        `attempt=${attemptId}`, `provider_attempt=${attemptId}:attempt:0`,
        `request_ids=${JSON.stringify([requestId])}`, `provider_id=${oldView.candidates[0]!.providerId}`,
        'outcome=success',
      ]));
      expect(auditSelection?.cols).toEqual(expect.arrayContaining([
        `attempt=${attemptId}`, `provider_attempt=${attemptId}:attempt:0`, 'outcome=selected',
      ]));
      const auditMeasurements = auditEvents.filter(record =>
        record.type === 'llm_input_measurement' && auditColumn(record, 'invocation') === invocationId);
      expect(auditMeasurements.map(record => auditColumn(record, 'request'))).toEqual([requestId, requestId]);
      expect(auditMeasurements.map(record => auditColumn(record, 'attempt')))
        .toEqual([requestAttemptId, requestAttemptId]);
      expect(auditMeasurements.map(record => auditColumn(record, 'phase'))).toEqual(['prepared', 'completed']);

      const selectedFact = disk.configurationEvidence.facts.find(fact =>
        fact.invocationId === invocationId && fact.kind === 'selected');
      expect(selectedFact).toMatchObject({
        attemptId, providerAttemptId: `${attemptId}:attempt:0`, requestIds: [requestId],
        candidate: { providerId: oldView.candidates[0]!.providerId },
      });

      const diskText = allDiskText(logs.dir);
      for (const sentinel of [SECRET, SECRET_IDENTITY, HEADER, REQUEST_BODY]) {
        expect(diskText).not.toContain(sentinel);
      }
      // Secret exclusion must not remove required non-sensitive model/policy evidence.
      expect(diskText).toContain('delivery-old-adapter-model');
      expect(diskText).toContain('"temperature": 0.25');
      expect(diskText).toContain(requestId);
    } finally {
      releaseMeter.resolve();
      await owner.close();
    }
  });

  it('degrades Audit durability without changing the delivered request or losing binding and Stream evidence', async () => {
    const logs = await realLogs('bound-delivery-degraded-', true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const requestId = 'req-bound-delivery-degraded';
    const defaults = { timeoutMs: DEGRADED_DELIVERY_TIMEOUT_MS, temperature: 0.4, maxTokens: 144 };
    let actualOptions: LLMCallOptions | undefined;
    const adapter: LLMProvider = {
      name: 'delivery-degraded', model: 'delivery-degraded-adapter-model',
      prepareInputMeter: async () => meter('delivery-degraded'),
      call: async options => {
        actualOptions = options;
        emitMeasurements(options, 'delivery-degraded', requestId);
        return OK;
      },
    };
    const owner = new LLMOrchestratorImpl(config(
      'delivery-degraded', { 'delivery-degraded': adapter }, logs.sink, logs.fs, defaults,
    ));
    try {
      await expect(owner.call({ messages: [{ role: 'user', content: REQUEST_BODY }] })).resolves.toBe(OK);
      const inMemory = internalsOf(owner).instanceStateStore.state.configurationEvidence.invocations.at(-1)!;
      const { invocationId, attemptId } = inMemory;
      await owner.close();

      const disk = loadedV5(logs.fs);
      expect(bindingFor(disk, invocationId)).toMatchObject({
        attemptId,
        binding: { kind: 'bound', viewId: inMemory.binding.kind === 'bound' ? inMemory.binding.viewId : 'missing' },
        terminal: { outcome: 'completed' },
      });
      expect(actualOptions).toMatchObject({ callDefaults: defaults, timeoutMs: expect.any(Number) });
      const preparedFact = disk.configurationEvidence.facts.find(fact =>
        fact.invocationId === invocationId && fact.kind === 'request_prepared');
      expect(preparedFact?.payload?.baseTimeoutMs).toBe(defaults.timeoutMs);
      expect(actualOptions?.timeoutMs).toBe(preparedFact?.payload?.timeoutMs);
      const { streamEvents, auditEvents } = await logs.read();
      expect(streamEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'call_audit_write_failed', eventType: 'call_attempt_result', invocationId,
          reason: expect.stringContaining('synthetic failure'),
        }),
        expect.objectContaining({
          type: 'call_attempt_result', invocationId, attemptId,
          providerAttemptId: `${attemptId}:attempt:0`, requestIds: [requestId], outcome: 'success',
        }),
        expect.objectContaining({
          type: 'call_selection', invocationId, attemptId,
          providerAttemptId: `${attemptId}:attempt:0`, outcome: 'selected',
        }),
      ]));
      // The real AuditWriter appended before sync failed; readers retain those rows and
      // the independent Stream marker makes the durability loss explicit.
      expect(auditEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'llm_call_attempt_result' }),
        expect.objectContaining({ type: 'llm_call_audit_write_failed' }),
      ]));
      const degradedSelections = streamEvents.filter(event =>
        event.type === 'call_selection' && event.invocationId === invocationId);
      expect(degradedSelections).toHaveLength(1);
      const degradedSuccesses = streamEvents.filter(event =>
        event.type === 'call_attempt_result' && event.invocationId === invocationId
        && event.outcome === 'success');
      expect(degradedSuccesses).toHaveLength(1);
      expect(degradedSelections[0]).toMatchObject({
        outcome: 'selected', providerAttemptId: degradedSuccesses[0]!.providerAttemptId,
      });
      expect(degradedSuccesses[0]!.providerAttemptId).toBe(`${attemptId}:attempt:0`);
      const diskText = allDiskText(logs.dir);
      for (const sentinel of [SECRET, SECRET_IDENTITY, HEADER, REQUEST_BODY]) {
        expect(diskText).not.toContain(sentinel);
      }
    } finally {
      await owner.close();
    }
  });
});


describe('Phase 2265 Step L real recovered Stream delivery', () => {
  it('2265-L-3-admission reload keeps the original inv att view provider and final Stream selection joined', async () => {
    const logs = await realLogs('bound-delivery-step-l-');
    const actualStreamProviders: string[] = [];
    const oldDefaults = { temperature: 0.25, timeoutMs: OLD_DELIVERY_TIMEOUT_MS };
    const newDefaults = { temperature: 0.9, timeoutMs: NEW_DELIVERY_TIMEOUT_MS };
    const oldAdapter: LLMProvider = {
      name: 'delivery-old', model: 'delivery-old-adapter-model',
      prepareInputMeter: async () => meter('delivery-old'),
      call: async () => OK,
      stream: async function* (options) {
        actualStreamProviders.push('delivery-old');
        emitMeasurements(options, 'delivery-old', 'req-step-l-stream');
        yield { type: 'text_delta' as const, delta: 'step-l-old' };
        yield { type: 'done' as const, stopReason: 'end_turn' as const };
      },
    };
    const newAdapter: LLMProvider = {
      name: 'delivery-new', model: 'delivery-new-adapter-model',
      call: async () => OK,
      stream: async function* () {
        actualStreamProviders.push('delivery-new');
        yield { type: 'done' as const, stopReason: 'end_turn' as const };
      },
    };
    const adapters = { 'delivery-old': oldAdapter, 'delivery-new': newAdapter };
    let owner!: LLMOrchestratorImpl;
    let reloadOnRecovery = false;
    const events: LLMOrchestratorConfig['events'] = {
      emit: event => {
        logs.sink.emit(event);
        if (reloadOnRecovery && event.type === 'recovery_attempt_admitted') {
          owner.reloadConfig(config('delivery-new', adapters, events, logs.fs, newDefaults));
        }
      },
    };
    const options: LLMCallOptions = {
      messages: [{ role: 'user', content: 'step-l-stream' }],
      streamIdleTimeoutMs: STEP_L_OWNER_STREAM_IDLE_TIMEOUT_MS,
      streamIdleProbeTimeoutMs: STEP_L_OWNER_STREAM_IDLE_PROBE_TIMEOUT_MS,
    };

    owner = new LLMOrchestratorImpl(config('delivery-old', adapters, events, logs.fs, oldDefaults));
    try {
      const initial = await internalsOf(owner).recoveryController.beginBound({
        requestKey: requestKeyForCall(options), facts: { interventionIds: [] }, options,
      });
      if (initial.kind !== 'admitted') throw new Error('expected initial admission');
      const first = initial.bound;
      internalsOf(owner).recoveryController.noteFailure({
        kind: 'management', view: internalsOf(owner).recoveryController.currentView(),
      }, [{
        providerId: owner.getProviderIdentities()[0]!, errorClass: 'transient',
        message: 'step-l stream waiting', occurredAtMs: Date.now(),
      }]);
      await owner.close();

      owner = new LLMOrchestratorImpl(config('delivery-old', adapters, events, logs.fs, oldDefaults));
      const begin = vi.spyOn(internalsOf(owner).recoveryController, 'beginBound');
      reloadOnRecovery = true;
      const chunks: unknown[] = [];
      for await (const chunk of owner.stream({
        ...options, recoveryFacts: { interventionIds: ['step-l-stream-intervention'] },
      })) chunks.push(chunk);

      expect(chunks).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'text_delta', delta: 'step-l-old' }),
      ]));
      expect(actualStreamProviders).toEqual(['delivery-old']);
      const returned = await begin.mock.results[0]!.value;
      if (returned.kind !== 'admitted') throw new Error('expected resumed admission');
      const laterViewId = internalsOf(owner).recoveryController.currentView().viewId;
      expect(laterViewId).not.toBe(first.view.viewId);
      expect(returned.bound.invocationId).toBe(first.invocationId);
      expect(returned.bound.attemptId).toBe(first.attemptId);
      expect(returned.bound.view).toEqual(first.view);
      expect(returned.bound.effective).toEqual(first.effective);
      expect(returned.bound.admission.allowBreakerProbe).toBe(true);

      const disk = loadedV5(logs.fs);
      const stored = bindingFor(disk, first.invocationId);
      expect(stored).toMatchObject({
        attemptId: first.attemptId,
        binding: { kind: 'bound', viewId: first.view.viewId },
        admission: { allowBreakerProbe: true },
        terminal: { outcome: 'completed' },
      });
      const { streamEvents } = await logs.read();
      expect(streamEvents.filter(event =>
        event.type === 'call_selection' && event.invocationId === first.invocationId)).toHaveLength(1);
      expect(streamEvents.filter(event =>
        event.type === 'call_attempt_result' && event.invocationId === first.invocationId
        && event.outcome === 'success')).toHaveLength(1);
      const selected = streamEvents.find(event =>
        event.type === 'call_selection' && event.invocationId === first.invocationId);
      expect(selected).toMatchObject({
        attemptId: first.attemptId, providerAttemptId: `${first.attemptId}:attempt:0`,
        outcome: 'selected', provider: 'delivery-old',
        providerId: first.view.candidates[0]!.providerId,
      });
      const success = streamEvents.find(event =>
        event.type === 'call_attempt_result' && event.invocationId === first.invocationId
        && event.outcome === 'success');
      expect(success).toMatchObject({
        attemptId: first.attemptId, providerAttemptId: `${first.attemptId}:attempt:0`,
        provider: 'delivery-old', providerId: first.view.candidates[0]!.providerId, outcome: 'success',
      });
      expect(selected?.providerAttemptId).toBe(success?.providerAttemptId);
    } finally {
      await owner.close();
    }
  });
});
