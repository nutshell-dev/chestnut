import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { createLLMEventSink } from '../../../src/assembly/llm-event-sink.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { readAll, StreamWriter } from '../../../src/foundation/stream/index.js';
import { InputMeasurementLedger } from '../../../src/foundation/llm-orchestrator/input-measurement-ledger.js';
import { InvocationSelectionLedger } from '../../../src/foundation/llm-orchestrator/invocation-selection-ledger.js';
import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { loadLLMInstanceState } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import type {
  ConfiguredProviderCandidate,
  LLMCallOptions,
  LLMOrchestratorConfig,
  LLMStreamChunk,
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

const SECRET = 'BOUND-LIFECYCLE-SECRET-SENTINEL';
const HEADER = 'BOUND-LIFECYCLE-HEADER-SENTINEL';
const REQUEST_BODY = 'BOUND-LIFECYCLE-REQUEST-BODY-SENTINEL';
const INPUT_HASH = 'd'.repeat(64);
/** Provider-default fixture used to verify delivery through the bound lifecycle. */
const LIFECYCLE_PROVIDER_TIMEOUT_MS = 1_000;
const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) close();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

async function realLogs() {
  const dir = await createTrackedTempDir('bound-lifecycle-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const audit = createAuditWriter(fs, 'audit.tsv', null);
  const stream = new StreamWriter(fs, audit);
  stream.open();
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
      const reader = createAuditReader(fs, 'audit.tsv');
      const auditEvents: AuditRecord[] = [];
      for await (const record of reader.read()) auditEvents.push(record);
      reader.close();
      return { raw, streamEvents, auditEvents };
    },
  };
}

function candidate(providerId: string): ConfiguredProviderCandidate {
  const input = connection(providerId, {
    model: `${providerId}-configured-model`,
    baseUrl: `https://${providerId}.example.test`,
    authentication: { kind: 'api_key', value: SECRET, identity: SECRET },
    defaults: { extraHeaders: { 'x-lifecycle-secret': HEADER } },
  });
  return {
    ...durableProviderCandidate(input, providerEntryId(providerId)),
    callDefaults: { timeoutMs: LIFECYCLE_PROVIDER_TIMEOUT_MS, temperature: 0.2 },
    displayName: providerId,
  };
}

function config(
  providerId: string,
  adapters: Record<string, LLMProvider>,
  sink: LLMOrchestratorConfig['events'],
  fs: NodeFileSystem,
): LLMOrchestratorConfig & { lifecycle: { mode: 'durable'; fs: NodeFileSystem } } {
  return {
    lifecycle: { mode: 'durable', fs },
    primary: candidate(providerId),
    maxAttempts: 1,
    retryDelayMs: 0,
    events: sink,
    providerFactory: legacyProviderFactory(input => adapters[input.providerId]!),
  };
}

function meter(provider: string): llmProviderModelMeasurement.ModelInputMeter {
  return {
    descriptor: {
      revision: `descriptor-${provider}-v1`, provider, model: `${provider}-adapter-model`,
      api: 'test', contextWindow: 1_000_000, profile: 'bound-lifecycle-test',
    },
    capability: { kind: 'complete_only' },
    measure: () => ({ kind: 'estimated', tokens: 9, method: 'deepseek-v41-text', reason: 'bound-lifecycle-test' }),
  };
}

function measurement(provider: string, requestId: string, kind: 'prepared' | 'failed'): InputMeasurementObservation {
  if (kind === 'prepared') {
    return {
      kind, requestId, provider, model: `${provider}-adapter-model`,
      descriptor: {
        revision: `descriptor-${provider}-v1`, provider, model: `${provider}-adapter-model`,
        api: 'test', contextWindow: 1_000_000, profile: 'bound-lifecycle-test',
      },
      measurement: { kind: 'estimated', tokens: 9, method: 'deepseek-v41-text', reason: 'bound-lifecycle-test' },
      inputHash: INPUT_HASH, inputSource: 'unlinked',
    };
  }
  return {
    kind, requestId, provider, model: `${provider}-adapter-model`,
    descriptorRevision: `descriptor-${provider}-v1`, inputHash: INPUT_HASH, inputSource: 'unlinked',
    measurement: { kind: 'estimated', tokens: 9, method: 'deepseek-v41-text', reason: 'bound-lifecycle-test' },
    measuredInputTokens: 9, reason: 'provider_failed',
  };
}

interface AdapterTrack {
  starts: number;
  finalizes: number;
  closes: number;
}

function trackedAdapter(provider: string, requestId: string, mode: 'return' | 'throw' | 'unused') {
  const track: AdapterTrack = { starts: 0, finalizes: 0, closes: 0 };
  const adapter: LLMProvider = {
    name: provider,
    model: `${provider}-adapter-model`,
    prepareInputMeter: async () => meter(provider),
    call: async () => { throw new Error('not used'); },
    stream: async function* (options: LLMCallOptions) {
      track.starts++;
      options.onInputMeasurement?.(measurement(provider, requestId, 'prepared'));
      try {
        if (mode === 'throw') throw new Error('synthetic failure');
        if (mode === 'return') {
          yield { type: 'text_delta', delta: `${provider} first content` };
          yield { type: 'done', stopReason: 'end_turn' };
        }
      } finally {
        track.finalizes++;
        options.onInputMeasurement?.(measurement(provider, requestId, 'failed'));
      }
    },
    close: async () => { track.closes++; },
  };
  return { adapter, track };
}

async function drain(stream: AsyncIterableIterator<LLMStreamChunk>): Promise<LLMStreamChunk[]> {
  const chunks: LLMStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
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


describe('Phase 2265 Step H: bound stream lifecycle across retired views', () => {
  it('finalizes old consumer-return/provider-throw streams and closes every old/new handle once', async () => {
    const logs = await realLogs();
    const returnRequestId = 'req-bound-lifecycle-return';
    const throwRequestId = 'req-bound-lifecycle-throw';
    const returned = trackedAdapter('lifecycle-return', returnRequestId, 'return');
    const thrown = trackedAdapter('lifecycle-throw', throwRequestId, 'throw');
    const intermediate = trackedAdapter('lifecycle-intermediate', 'req-unused-intermediate', 'unused');
    const current = trackedAdapter('lifecycle-current', 'req-unused-current', 'unused');
    const tracked = [returned, thrown, intermediate, current];
    const adapters = {
      'lifecycle-return': returned.adapter,
      'lifecycle-throw': thrown.adapter,
      'lifecycle-intermediate': intermediate.adapter,
      'lifecycle-current': current.adapter,
    };
    const owner = new LLMOrchestratorImpl(config('lifecycle-return', adapters, logs.sink, logs.fs));
    try {
      const returnView = internalsOf(owner).providerRuntime.currentView();
      const returning = owner.stream({ messages: [{ role: 'user', content: REQUEST_BODY }] });
      expect(await returning.next()).toMatchObject({
        done: false, value: { type: 'text_delta', delta: 'lifecycle-return first content' },
      });
      const returnedAdmission = internalsOf(owner).instanceStateStore.state
        .configurationEvidence.invocations.at(-1)!;
      const returnedInvocationId = returnedAdmission.invocationId;
      const returnedAttemptId = returnedAdmission.attemptId;
      expect(returnedAdmission.binding).toMatchObject({ kind: 'bound', viewId: returnView.viewId });

      owner.reloadConfig(config('lifecycle-throw', adapters, logs.sink, logs.fs));
      const throwView = internalsOf(owner).providerRuntime.currentView();
      const failing = owner.stream({ messages: [{ role: 'user', content: REQUEST_BODY }] });
      expect(await failing.next()).toMatchObject({
        done: false,
        value: { type: 'provider_failed', provider: 'lifecycle-throw', error: 'synthetic failure' },
      });
      const thrownAdmission = internalsOf(owner).instanceStateStore.state
        .configurationEvidence.invocations.at(-1)!;
      const thrownInvocationId = thrownAdmission.invocationId;
      const thrownAttemptId = thrownAdmission.attemptId;
      expect(thrownAdmission.binding).toMatchObject({ kind: 'bound', viewId: throwView.viewId });

      owner.reloadConfig(config('lifecycle-intermediate', adapters, logs.sink, logs.fs));
      owner.reloadConfig(config('lifecycle-current', adapters, logs.sink, logs.fs));

      expect((await returning.return()).done).toBe(true);
      await expect(drain(failing)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);
      expect(tracked.map(item => item.track.starts)).toEqual([1, 1, 0, 0]);
      expect(tracked.map(item => item.track.finalizes)).toEqual([1, 1, 0, 0]);
      expect(tracked.map(item => item.track.closes)).toEqual([0, 0, 0, 0]);

      await owner.close();
      expect(tracked.map(item => item.track.closes)).toEqual([1, 1, 1, 1]);
      await owner.close();
      expect(tracked.map(item => item.track.closes)).toEqual([1, 1, 1, 1]);

      const loaded = loadLLMInstanceState(logs.fs);
      expect(loaded.kind).toBe('ok');
      if (loaded.kind !== 'ok') throw new Error(`expected V5 state, got ${loaded.kind}`);
      const evidence = loaded.state.configurationEvidence;
      expect(evidence.invocations.find(item => item.invocationId === returnedInvocationId)).toMatchObject({
        attemptId: returnedAttemptId,
        binding: { kind: 'bound', viewId: returnView.viewId },
        terminal: { outcome: 'interrupted' },
      });
      expect(evidence.invocations.find(item => item.invocationId === thrownInvocationId)).toMatchObject({
        attemptId: thrownAttemptId,
        binding: { kind: 'bound', viewId: throwView.viewId },
        terminal: { outcome: 'failed' },
      });
      expect(evidence.views.map(view => view.viewId)).toEqual(expect.arrayContaining([
        returnView.viewId, throwView.viewId,
      ]));
      const returnedFacts = evidence.facts.filter(fact => fact.invocationId === returnedInvocationId);
      expect(returnedFacts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'request_prepared', viewId: returnView.viewId,
          providerAttemptId: `${returnedAttemptId}:request:${returnRequestId}`, requestIds: [returnRequestId],
          candidate: expect.objectContaining({ providerId: returnView.candidates[0]!.providerId }),
        }),
        expect.objectContaining({ kind: 'cancelled', payload: { reason: 'interrupted' } }),
        expect.objectContaining({ kind: 'finished', payload: { reason: 'interrupted' } }),
      ]));
      const thrownFacts = evidence.facts.filter(fact => fact.invocationId === thrownInvocationId);
      expect(thrownFacts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'request_prepared', viewId: throwView.viewId,
          providerAttemptId: `${thrownAttemptId}:request:${throwRequestId}`, requestIds: [throwRequestId],
          candidate: expect.objectContaining({ providerId: throwView.candidates[0]!.providerId }),
        }),
        expect.objectContaining({
          kind: 'failure', providerAttemptId: `${thrownAttemptId}:attempt:0`, attemptIndex: 0,
          candidate: expect.objectContaining({ providerId: throwView.candidates[0]!.providerId }),
        }),
        expect.objectContaining({ kind: 'exhausted' }),
        expect.objectContaining({ kind: 'finished', payload: { reason: 'failed' } }),
      ]));

      const { raw, streamEvents, auditEvents } = await logs.read();
      const selectionReplay = InvocationSelectionLedger.replayJsonl(raw);
      const measurementReplay = InputMeasurementLedger.replayJsonl(raw);
      expect(selectionReplay.invocations.get(returnedInvocationId)).toMatchObject({ status: 'open' });
      expect(selectionReplay.invocations.get(returnedInvocationId)?.attempts.size).toBe(0);
      expect(selectionReplay.invocations.get(thrownInvocationId)).toMatchObject({ status: 'exhausted' });
      expect(selectionReplay.invocations.get(thrownInvocationId)?.attempts.get(`${thrownAttemptId}:attempt:0`))
        .toMatchObject({
          provider: 'lifecycle-throw', providerId: throwView.candidates[0]!.providerId,
          requestIds: [throwRequestId], status: 'failed', attemptIndex: 0,
        });
      expect(selectionReplay.diagnostics).toEqual([
        expect.objectContaining({ code: 'incomplete_invocation', invocationId: returnedInvocationId }),
      ]);

      const returnedRequestAttemptId = `${returnedAttemptId}:request:${returnRequestId}`;
      const thrownRequestAttemptId = `${thrownAttemptId}:request:${throwRequestId}`;
      const returnedRequestKey = JSON.stringify([
        returnedInvocationId, returnedRequestAttemptId, returnRequestId,
      ]);
      const thrownRequestKey = JSON.stringify([
        thrownInvocationId, thrownRequestAttemptId, throwRequestId,
      ]);
      expect(measurementReplay.diagnostics).toEqual([]);
      for (const [key, invocationId, attemptId, requestId] of [
        [returnedRequestKey, returnedInvocationId, returnedRequestAttemptId, returnRequestId],
        [thrownRequestKey, thrownInvocationId, thrownRequestAttemptId, throwRequestId],
      ]) {
        expect(measurementReplay.requests.get(key)).toMatchObject({
          status: 'failed',
          prepared: { invocationId, attemptId, requestId, descriptor: { revision: expect.any(String) } },
          terminal: { invocationId, attemptId, requestId, kind: 'failed', reason: 'provider_failed' },
        });
      }

      for (const [invocationId, attemptId, view] of [
        [returnedInvocationId, returnedAttemptId, returnView],
        [thrownInvocationId, thrownAttemptId, throwView],
      ]) {
        expect(streamEvents.find(event =>
          event.type === 'call_invocation_started' && event.invocationId === invocationId,
        )).toMatchObject({ attemptId, kind: 'stream', configRevision: view.generation });
      }
      expect(streamEvents.filter(event =>
        event.type === 'call_attempt_result' && event.invocationId === returnedInvocationId,
      )).toEqual([]);
      expect(streamEvents.find(event =>
        event.type === 'call_attempt_result' && event.invocationId === thrownInvocationId,
      )).toMatchObject({
        attemptId: thrownAttemptId, providerAttemptId: `${thrownAttemptId}:attempt:0`,
        requestIds: [throwRequestId], provider: 'lifecycle-throw',
        providerId: throwView.candidates[0]!.providerId, outcome: 'failure', attemptIndex: 0,
      });
      expect(streamEvents.find(event =>
        event.type === 'call_selection' && event.invocationId === thrownInvocationId,
      )).toMatchObject({ attemptId: thrownAttemptId, outcome: 'exhausted' });
      expect(streamEvents.filter(event => event.type === 'call_selection'
        && event.invocationId === returnedInvocationId)).toEqual([]);
      for (const [invocationId, attemptId, requestId] of [
        [returnedInvocationId, returnedRequestAttemptId, returnRequestId],
        [thrownInvocationId, thrownRequestAttemptId, throwRequestId],
      ]) {
        const events = streamEvents.filter(event =>
          event.type === 'input_measurement' && event.invocationId === invocationId);
        expect(events.map(event => event.attemptId)).toEqual([attemptId, attemptId]);
        expect(events.map(event => (event.observation as { requestId?: string }).requestId))
          .toEqual([requestId, requestId]);
        expect(events.map(event => (event.observation as { kind?: string }).kind))
          .toEqual(['prepared', 'failed']);
      }

      const auditStarted = auditEvents.find(record =>
        record.type === 'llm_call_invocation_started'
        && auditColumn(record, 'invocation') === returnedInvocationId);
      expect(auditStarted?.cols).toEqual(expect.arrayContaining([
        `attempt=${returnedAttemptId}`, `config_rev=${returnView.generation}`,
      ]));
      const auditAttempt = auditEvents.find(record =>
        record.type === 'llm_call_attempt_result' && auditColumn(record, 'invocation') === thrownInvocationId);
      expect(auditAttempt?.cols).toEqual(expect.arrayContaining([
        `attempt=${thrownAttemptId}`, `provider_attempt=${thrownAttemptId}:attempt:0`,
        `request_ids=${JSON.stringify([throwRequestId])}`,
        `provider_id=${throwView.candidates[0]!.providerId}`, 'outcome=failure',
      ]));
      const auditSelection = auditEvents.find(record =>
        record.type === 'llm_call_selection' && auditColumn(record, 'invocation') === thrownInvocationId);
      expect(auditSelection?.cols).toEqual(expect.arrayContaining([
        `attempt=${thrownAttemptId}`, 'outcome=exhausted',
      ]));
      for (const [invocationId, attemptId, requestId] of [
        [returnedInvocationId, returnedRequestAttemptId, returnRequestId],
        [thrownInvocationId, thrownRequestAttemptId, throwRequestId],
      ]) {
        const records = auditEvents.filter(record =>
          record.type === 'llm_input_measurement' && auditColumn(record, 'invocation') === invocationId);
        expect(records.map(record => auditColumn(record, 'request'))).toEqual([requestId, requestId]);
        expect(records.map(record => auditColumn(record, 'attempt'))).toEqual([attemptId, attemptId]);
        expect(records.map(record => auditColumn(record, 'phase'))).toEqual(['prepared', 'failed']);
      }
      const finishes = auditEvents.filter(record => record.type === 'llm_recovery_attempt_finished');
      expect(finishes.map(record => [
        auditColumn(record, 'invocation'), auditColumn(record, 'attempt'), auditColumn(record, 'outcome'),
      ])).toEqual(expect.arrayContaining([
        [returnedInvocationId, returnedAttemptId, 'interrupted'],
        [thrownInvocationId, thrownAttemptId, 'failed'],
      ]));

      const diskText = allDiskText(logs.dir);
      for (const sentinel of [SECRET, HEADER, REQUEST_BODY]) {
        expect(diskText).not.toContain(sentinel);
      }
      expect(diskText).toContain(returnRequestId);
      expect(diskText).toContain(throwRequestId);
    } finally {
      await owner.close();
    }
  });
});
