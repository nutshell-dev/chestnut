/**
 * Phase 2321 H05-H07: production recovery and hedge evidence joined on disk.
 * Only HTTP bytes and the explicitly documented initial hedge health are fixtures;
 * both L1 providers, L2 owners, event sink, AuditWriter and AuditReader are real.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLLMEventSink } from '../../src/assembly/llm-event-sink.js';
import { createAuditWriter, type AuditWriter } from '../../src/foundation/audit/factory.js';
import { createAuditReader, type AuditRecord } from '../../src/foundation/audit/reader.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import {
  createDurableLLMOrchestrator,
  LLMRecoveryWaitRequiredError,
  type DurableOrchestratorConfig,
  type LLMCallOptions,
  type LLMOrchestratorOwner,
} from '../../src/foundation/llm-orchestrator/index.js';
import { LLMOrchestratorImpl } from '../../src/foundation/llm-orchestrator/orchestrator.js';
import type { LLMStreamChunk } from '../../src/foundation/llm-orchestrator/types.js';
import type { ProviderInput } from '../../src/foundation/llm-provider/provider-connection.js';
import { createProviderInputFactory } from '../../src/foundation/llm-provider/provider-factory.js';
import {
  internalsOf,
  providerStatesOf,
  replaceProviderStates,
} from '../foundation/llm-orchestrator/test-internals.js';
import { providerEntryId } from '../foundation/llm-orchestrator/provider-test-fixtures.js';
import { archiveResponseEvidence } from '../helpers/response-evidence-archive.js';
import { evidenceResponse, evidenceWire } from '../helpers/response-evidence-wire.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../helpers/test-timeouts.js';
import { expectBuffersEqual } from '../helpers/buffer-assert.js';
import { createTrackedTempDirSync } from '../utils/temp.js';

type Mode = 'call' | 'stream';
type Side = 'primary' | 'fallback';

const PRIMARY_TEXT = 'P2321-HEDGE-PRIMARY-中文';
const FALLBACK_TEXT = 'P2321-HEDGE-FALLBACK-中文';
const RECOVERED_TEXT = 'P2321-RECOVERED-中文';

const owners = new Set<LLMOrchestratorOwner>();
const writers = new Set<AuditWriter>();

function trackOwner<T extends LLMOrchestratorOwner>(owner: T): T {
  owners.add(owner);
  return owner;
}

async function closeOwner(owner: LLMOrchestratorOwner): Promise<void> {
  try {
    await owner.close();
  } finally {
    owners.delete(owner);
  }
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const owner of [...owners]) {
    try { await closeOwner(owner); } catch (error) { errors.push(error); }
  }
  for (const writer of writers) {
    try { writer.dispose(); } catch (error) { errors.push(error); }
  }
  writers.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'P2321 recovery fixture cleanup failed');
});

interface Harness {
  readonly dir: string;
  readonly fs: NodeFileSystem;
  readonly writer: AuditWriter;
}

function harness(prefix: string): Harness {
  const dir = createTrackedTempDirSync(prefix);
  const fs = new NodeFileSystem({ baseDir: dir });
  const writer = createAuditWriter(fs, 'audit.tsv');
  writers.add(writer);
  return { dir, fs, writer };
}

function providerInput(baseUrl: string): ProviderInput {
  return {
    baseUrl,
    model: 'p2321-recovery-model',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: 'p2321-synthetic-key' },
  };
}

function candidate(name: string, baseUrl: string) {
  return {
    entryId: providerEntryId(`p2321-${name}`),
    input: providerInput(baseUrl),
    callDefaults: {},
    displayName: name,
  };
}

function durableConfig(h: Harness, primaryUrl: string): DurableOrchestratorConfig {
  return {
    primary: candidate('primary', primaryUrl),
    maxAttempts: 1,
    retryDelayMs: 0,
    lifecycle: { mode: 'durable', fs: h.fs, stateDir: 'status' },
    events: createLLMEventSink(h.writer, { write: () => undefined }),
    providerFactory: createProviderInputFactory({}, { auditLog: h.writer }),
  };
}

function request(): LLMCallOptions {
  return { messages: [{ role: 'user', content: 'P2321 identical recovery input' }] };
}

async function invoke(owner: LLMOrchestratorOwner, mode: Mode): Promise<string> {
  if (mode === 'call') {
    const response = await owner.call(request());
    return response.content.map(block => block.type === 'text' ? block.text : '').join('');
  }
  let text = '';
  for await (const chunk of owner.stream(request())) {
    if (chunk.type === 'text_delta') text += chunk.delta;
  }
  return text;
}

function emptyResponsesWire(): string {
  const frames = [
    { type: 'response.created', response: { id: 'p2321_empty' } },
    {
      type: 'response.completed',
      response: {
        id: 'p2321_empty',
        status: 'completed',
        output: [],
        usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 },
      },
    },
  ];
  return frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
}

async function readRows(fs: NodeFileSystem): Promise<AuditRecord[]> {
  const reader = createAuditReader(fs, 'audit.tsv');
  const rows: AuditRecord[] = [];
  try {
    for await (const row of reader.read()) rows.push(row);
  } finally {
    reader.close();
  }
  return rows;
}

function col(row: AuditRecord, name: string): string | undefined {
  return row.cols.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function payloadOf(row: AuditRecord): Record<string, unknown> {
  const raw = col(row, 'payload');
  expect(raw).toBeDefined();
  return (JSON.parse(raw!) as { value: Record<string, unknown> }).value;
}

function typeRows(rows: AuditRecord[], type: string): AuditRecord[] {
  return rows.filter(row => row.type === type);
}

function only(rows: AuditRecord[], description: string): AuditRecord {
  expect(rows, description).toHaveLength(1);
  return rows[0]!;
}

function requestGroups(rows: AuditRecord[]): Map<string, AuditRecord[]> {
  const groups = new Map<string, AuditRecord[]>();
  for (const row of rows) {
    if (row.type !== 'llm_response_evidence') continue;
    const requestId = col(row, 'request');
    expect(requestId).toBeTruthy();
    const group = groups.get(requestId!) ?? [];
    group.push(row);
    groups.set(requestId!, group);
  }
  return groups;
}

function kindRow(rows: AuditRecord[], layer: string, kind: string): AuditRecord {
  return only(rows.filter(row => col(row, 'layer') === layer && col(row, 'kind') === kind),
    `${layer}/${kind}`);
}

function closeOf(rows: AuditRecord[]): Record<string, unknown> {
  return payloadOf(kindRow(rows, 'lifecycle', 'request_closed'));
}

function sdkDoneText(rows: AuditRecord[]): string {
  const done = rows.find(row => col(row, 'layer') === 'sdk' && col(row, 'kind') === 'done');
  if (!done) return '';
  const message = payloadOf(done).message as { content?: Array<{ text?: string }> };
  return (message.content ?? []).map(block => block.text ?? '').join('');
}

function bodyBytes(rows: AuditRecord[]): Buffer {
  return Buffer.concat(rows
    .filter(row => col(row, 'layer') === 'transport' && col(row, 'kind') === 'body_chunk')
    .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
}

function requestIds(row: AuditRecord): string[] {
  const raw = col(row, 'request_ids');
  expect(raw).toBeDefined();
  const parsed = JSON.parse(raw!) as unknown;
  expect(Array.isArray(parsed) && parsed.every(value => typeof value === 'string')).toBe(true);
  return parsed as string[];
}

function attemptFor(attempts: AuditRecord[], requestId: string): AuditRecord {
  return only(attempts.filter(row => requestIds(row).includes(requestId)),
    `call_attempt_result for ${requestId}`);
}

function eventFor(
  rows: AuditRecord[],
  type: string,
  invocation: string,
): AuditRecord {
  return only(typeRows(rows, type).filter(row => col(row, 'invocation') === invocation),
    `${type} for ${invocation}`);
}

function transportOf(rows: AuditRecord[]): Record<string, unknown> {
  return closeOf(rows).transport as Record<string, unknown>;
}

describe('Phase 2321 Step H05-H07 — durable recovery and production hedge', () => {
  it.each(['call', 'stream'] as const)('[P2321-H05] %s recovers after restart and joins both requests to recovery revisions', async mode => {
    const h = harness(`chestnut-p2321-h05-${mode}-`);
    const config = durableConfig(h, 'https://p2321-recovery.invalid/v1');
    const successWire = evidenceWire('openai-responses', 'text', RECOVERED_TEXT);
    const emptyWire = emptyResponsesWire();
    let fetches = 0;
    const fetchMock = vi.fn(async () => {
      fetches += 1;
      return fetches === 1
        ? new Response(emptyWire, { headers: { 'content-type': 'text/event-stream' } })
        : evidenceResponse('openai-responses', 'text', RECOVERED_TEXT);
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = trackOwner(createDurableLLMOrchestrator(config));
    await expect(invoke(first, mode)).rejects.toBeInstanceOf(Error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const schedule = await first.inspectRecoverySchedule();
    expect(schedule.kind).toBe('at');
    if (schedule.kind !== 'at') throw new Error('H05 fixture must persist an at schedule');

    // Same input before resumeAt is rejected by the public owner without any HTTP.
    await expect(invoke(first, mode)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await closeOwner(first);

    // Recovery captures Date.now at owner construction, so install the clock before rebuild.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(schedule.resumeAt));
    const second = trackOwner(createDurableLLMOrchestrator(config));
    try {
      expect(Date.now()).toBe(Date.parse(schedule.resumeAt));
      const reopenedSchedule = await second.inspectRecoverySchedule();
      expect(reopenedSchedule.kind).toBe('at');
      if (reopenedSchedule.kind !== 'at') throw new Error('H05 restarted schedule must remain at');
      expect(reopenedSchedule.resumeAt).toBe(schedule.resumeAt);
      await expect(invoke(second, mode)).resolves.toBe(RECOVERED_TEXT);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const finalSchedule = await second.inspectRecoverySchedule();
      expect(finalSchedule.kind).toBe('ready');

      await closeOwner(second);
      const rows = await readRows(h.fs);
      const groups = requestGroups(rows);
      expect(groups.size).toBe(2);
      const entries = [...groups.entries()].map(([requestId, requestRows]) => ({
        requestId,
        rows: requestRows,
      }));
      // The empty SDK response is terminal at L1 even though L2 rejects it; use L2 for outcome.
      const failed = only(entries.filter(entry => sdkDoneText(entry.rows) === ''), 'empty-response request');
      const recovered = only(entries.filter(entry => sdkDoneText(entry.rows) === RECOVERED_TEXT), 'recovered request');
      expect(failed.requestId).not.toBe(recovered.requestId);
      expect(sdkDoneText(failed.rows)).toBe('');
      expect(sdkDoneText(recovered.rows)).toBe(RECOVERED_TEXT);
      expectBuffersEqual(bodyBytes(failed.rows), Buffer.from(emptyWire, 'utf8'));
      expectBuffersEqual(bodyBytes(recovered.rows), Buffer.from(successWire, 'utf8'));
      expect(closeOf(failed.rows)).toMatchObject({ sdkTerminal: true });
      expect(closeOf(recovered.rows)).toMatchObject({ sdkTerminal: true });

      const attempts = typeRows(rows, 'llm_call_attempt_result');
      expect(attempts).toHaveLength(2);
      const failedAttempt = attemptFor(attempts, failed.requestId);
      const recoveredAttempt = attemptFor(attempts, recovered.requestId);
      expect(requestIds(failedAttempt)).toEqual([failed.requestId]);
      expect(requestIds(recoveredAttempt)).toEqual([recovered.requestId]);
      expect(col(failedAttempt, 'outcome')).not.toMatch(/success/);
      expect(col(recoveredAttempt, 'outcome')).toMatch(/success/);

      for (const [entry, attempt] of [[failed, failedAttempt], [recovered, recoveredAttempt]] as const) {
        const measurements = typeRows(rows, 'llm_input_measurement')
          .filter(row => col(row, 'request') === entry.requestId);
        expect(measurements.map(row => col(row, 'phase'))).toEqual(
          expect.arrayContaining(['prepared', 'completed']),
        );
        for (const measurement of measurements) {
          expect(col(measurement, 'invocation')).toBe(col(attempt, 'invocation'));
          expect(col(measurement, 'attempt'))
            .toBe(`${col(attempt, 'attempt')}:request:${entry.requestId}`);
        }
      }

      const firstInvocation = col(failedAttempt, 'invocation')!;
      const secondInvocation = col(recoveredAttempt, 'invocation')!;
      const scheduled = eventFor(rows, 'llm_recovery_scheduled', firstInvocation);
      expect(col(scheduled, 'attempt')).toBe(col(failedAttempt, 'attempt'));
      expect(Number(col(scheduled, 'revision'))).toBeLessThan(schedule.revision);
      expect(col(scheduled, 'resumeAt')).toBe(schedule.resumeAt);
      expect(col(eventFor(rows, 'llm_recovery_attempt_finished', firstInvocation), 'outcome')).toBe('failed');

      const admitted = eventFor(rows, 'llm_recovery_attempt_admitted', secondInvocation);
      const finished = eventFor(rows, 'llm_recovery_attempt_finished', secondInvocation);
      const ready = eventFor(rows, 'llm_recovery_ready', secondInvocation);
      expect(col(admitted, 'attempt')).toBe(col(recoveredAttempt, 'attempt'));
      expect(col(finished, 'attempt')).toBe(col(recoveredAttempt, 'attempt'));
      expect(col(finished, 'outcome')).toBe('completed');
      expect(col(ready, 'reason')).toBe('success');
      expect(Number(col(ready, 'revision'))).toBeLessThan(finalSchedule.revision);
      expect(Number(col(finished, 'revision'))).toBe(finalSchedule.revision);
      expect(admitted.seq).toBeLessThan(recoveredAttempt.seq);
      expect(finished.seq).toBeGreaterThan(recoveredAttempt.seq);
      expect(ready.seq).toBeGreaterThan(recoveredAttempt.seq);
    } finally {
      await closeOwner(second);
    }
  });

  it.each([
    ['H06', 'primary'],
    ['H07', 'fallback'],
  ] as const)('[P2321-%s] %s wins a real ephemeral hedge; loser closes and both request_ids remain linked', async (_id, winner) => {
    const h = harness(`chestnut-p2321-${winner}-hedge-`);
    const loser: Side = winner === 'primary' ? 'fallback' : 'primary';
    const text = { primary: PRIMARY_TEXT, fallback: FALLBACK_TEXT };
    const wire = {
      primary: evidenceWire('openai-responses', 'text', PRIMARY_TEXT),
      fallback: evidenceWire('openai-responses', 'text', FALLBACK_TEXT),
    };
    const gates = {
      primary: Promise.withResolvers<void>(),
      fallback: Promise.withResolvers<void>(),
    };
    const entered: Side[] = [];
    const settled: Side[] = [];
    const signals: Partial<Record<Side, AbortSignal>> = {};
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const side: Side = url.includes('primary.invalid') ? 'primary' : 'fallback';
      entered.push(side);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      expect(signal).toBeDefined();
      signals[side] = signal!;
      const aborted = new Promise<never>((_resolve, reject) => {
        const rejectAbort = () => reject(new DOMException(`P2321 ${side} cancelled`, 'AbortError'));
        if (signal!.aborted) rejectAbort();
        else signal!.addEventListener('abort', rejectAbort, { once: true });
      });
      try {
        await Promise.race([gates[side].promise, aborted]);
        return evidenceResponse('openai-responses', 'text', text[side]);
      } finally {
        settled.push(side);
      }
    });
    vi.stubGlobal('fetch', fetchMock);

    const owner = trackOwner(new LLMOrchestratorImpl({
      primary: candidate('primary', 'https://p2321-primary.invalid/v1'),
      fallbacks: [candidate('fallback', 'https://p2321-fallback.invalid/v1')],
      maxAttempts: 1,
      retryDelayMs: 0,
      lifecycle: { mode: 'ephemeral' },
      events: createLLMEventSink(h.writer, { write: () => undefined }),
      providerFactory: createProviderInputFactory({}, { auditLog: h.writer }),
    }));
    // Fixture only: establish the documented pre-existing health, never a result/audit row.
    const now = Date.now();
    replaceProviderStates(owner, providerStatesOf(owner).map((provider, index) => index === 0 ? {
      ...provider,
      status: 'waiting',
      retryAt: now + 60_000,
      lastError: { class: 'transient', at: now, message: 'fixture' },
      consecutiveFailures: 1,
    } : provider));
    expect(providerStatesOf(owner)[1]).toMatchObject({ status: 'available' });
    expect(providerStatesOf(owner)[1]?.cacheValidUntil).toBeUndefined();

    let rows: AuditRecord[];
    try {
      const delivered = invoke(owner, 'stream');
      await vi.waitFor(
        () => expect(entered).toHaveLength(2),
        { timeout: WAIT_FOR_DEFAULT_BUDGET_MS },
      );
      expect(new Set(entered)).toEqual(new Set<Side>(['primary', 'fallback']));
      gates[winner].resolve();
      await expect(delivered).resolves.toBe(text[winner]);
      expect(signals[loser]?.aborted).toBe(true);
      await vi.waitFor(
        () => expect(settled).toContain(loser),
        { timeout: WAIT_FOR_DEFAULT_BUDGET_MS },
      );
      // Let the real aborted adapter finish its own SDK/request close before owner.close.
      await new Promise<void>(resolve => { setImmediate(resolve); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      gates.primary.reject(new DOMException('P2321 test cleanup', 'AbortError'));
      gates.fallback.reject(new DOMException('P2321 test cleanup', 'AbortError'));
      await closeOwner(owner);
      rows = await readRows(h.fs);
    }

    const groups = requestGroups(rows);
    expect(groups.size).toBe(2);
    const entries = [...groups.entries()].map(([requestId, requestRows]) => ({ requestId, rows: requestRows }));
    const winning = only(entries.filter(entry => sdkDoneText(entry.rows) === text[winner]), 'winner request');
    const losing = only(entries.filter(entry => entry.requestId !== winning.requestId), 'loser request');
    expectBuffersEqual(bodyBytes(winning.rows), Buffer.from(wire[winner], 'utf8'));
    expect(bodyBytes(losing.rows)).toHaveLength(0);
    expect(closeOf(winning.rows)).toMatchObject({ outcome: 'completed', cleanupStatus: 'complete' });
    expect(closeOf(losing.rows)).toMatchObject({ cleanupStatus: 'complete' });
    expect(closeOf(losing.rows).outcome).not.toBe('completed');
    expect(transportOf(losing.rows)).toMatchObject({ state: 'fetch_failed' });
    for (const entry of entries) {
      kindRow(entry.rows, 'lifecycle', 'sdk_closed');
      expect(entry.rows.filter(row => col(row, 'kind') === 'request_closed')).toHaveLength(1);
    }

    // Keep this strict for H06 too: an aborted fallback still needs its own L2 terminal fact.
    const attempts = typeRows(rows, 'llm_call_attempt_result');
    expect(attempts).toHaveLength(2);
    const winnerAttempt = attemptFor(attempts, winning.requestId);
    const loserAttempt = attemptFor(attempts, losing.requestId);
    expect(col(winnerAttempt, 'provider')).toBe(winner);
    expect(col(loserAttempt, 'provider')).toBe(loser);
    expect(col(winnerAttempt, 'outcome')).toBe('success');
    expect(col(loserAttempt, 'outcome')).not.toBe('success');
    expect(requestIds(winnerAttempt)).toEqual([winning.requestId]);
    expect(requestIds(loserAttempt)).toEqual([losing.requestId]);

    const measurements = typeRows(rows, 'llm_input_measurement');
    for (const [entry, attempt] of [[winning, winnerAttempt], [losing, loserAttempt]] as const) {
      const linked = measurements.filter(row => col(row, 'request') === entry.requestId);
      expect(linked.length).toBeGreaterThan(0);
      for (const measurement of linked) {
        expect(col(measurement, 'invocation')).toBe(col(attempt, 'invocation'));
        expect(col(measurement, 'attempt'))
          .toBe(`${col(attempt, 'attempt')}:request:${entry.requestId}`);
      }
    }

    // A second fresh read after close must be byte-for-byte stable at the record level.
    await new Promise<void>(resolve => { setImmediate(resolve); });
    expect(await readRows(h.fs)).toEqual(rows);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});


type KCaseId = 'K01' | 'K02' | 'K03' | 'K04' | 'K05';

interface KTerminalMetadata {
  providerAttemptId: string;
  requestIds: string[];
  outcome: string;
  reason?: string;
}

interface KCaseMetadata {
  requestIds: string[];
  terminals: KTerminalMetadata[];
  selectionProviderIds: string[];
  assertionsCompleted: boolean;
}

interface KCaseContext {
  readonly h: Harness;
  readonly owner: LLMOrchestratorOwner;
  readonly config: DurableOrchestratorConfig;
  readonly metadata: KCaseMetadata;
  readonly fallbackGate: PromiseWithResolvers<void>;
  readonly fallbackReturned: Promise<void>;
  readonly fetchMock: ReturnType<typeof vi.fn>;
  readonly healthBefore: ReturnType<typeof providerStatesOf>;
  iterator?: AsyncIterableIterator<LLMStreamChunk>;
  reopen: () => LLMOrchestratorOwner;
}

function requiredCol(row: AuditRecord, name: string): string {
  const value = col(row, name);
  expect(value, `required audit column ${name}`).toBeTruthy();
  return value!;
}

function captureKMetadata(metadata: KCaseMetadata, rows: AuditRecord[]): void {
  metadata.requestIds = [...requestGroups(rows).keys()];
  metadata.terminals = typeRows(rows, 'llm_call_attempt_result').map(row => {
    const reason = col(row, 'reason');
    return {
      providerAttemptId: requiredCol(row, 'provider_attempt'),
      requestIds: requestIds(row),
      outcome: requiredCol(row, 'outcome'),
      ...(reason !== undefined && reason !== 'none' ? { reason } : {}),
    };
  });
  metadata.selectionProviderIds = typeRows(rows, 'llm_call_selection')
    .map(row => requiredCol(row, 'provider_id'));
}

function entryWithText(groups: Map<string, AuditRecord[]>, text: string) {
  const entries = [...groups.entries()]
    .map(([requestId, rows]) => ({ requestId, rows }))
    .filter(entry => sdkDoneText(entry.rows) === text);
  return only(entries, `request containing ${text}`);
}

function expectK01Evidence(rows: AuditRecord[]) {
  const groups = requestGroups(rows);
  expect(groups.size).toBe(2);
  const primary = entryWithText(groups, PRIMARY_TEXT);
  const fallback = entryWithText(groups, FALLBACK_TEXT);
  expect(primary.requestId).not.toBe(fallback.requestId);
  expect(closeOf(primary.rows)).toMatchObject({ outcome: 'completed', cleanupStatus: 'complete' });
  expect(closeOf(fallback.rows)).toMatchObject({ outcome: 'completed', cleanupStatus: 'complete' });
  expectBuffersEqual(bodyBytes(primary.rows), Buffer.from(evidenceWire('openai-responses', 'text', PRIMARY_TEXT), 'utf8'));
  expectBuffersEqual(bodyBytes(fallback.rows), Buffer.from(evidenceWire('openai-responses', 'text', FALLBACK_TEXT), 'utf8'));
  expect(sdkDoneText(primary.rows)).toBe(PRIMARY_TEXT);
  expect(sdkDoneText(fallback.rows)).toBe(FALLBACK_TEXT);

  const attempts = typeRows(rows, 'llm_call_attempt_result');
  expect(attempts).toHaveLength(2);
  const primaryAttempt = attemptFor(attempts, primary.requestId);
  const fallbackAttempt = attemptFor(attempts, fallback.requestId);
  expect(col(primaryAttempt, 'provider')).toBe('primary');
  expect(col(primaryAttempt, 'outcome')).toBe('success');
  expect(col(fallbackAttempt, 'provider')).toBe('fallback');
  expect(col(fallbackAttempt, 'outcome')).toBe('discarded');
  expect(col(fallbackAttempt, 'reason')).toBe('hedge_completed_not_selected');
  expect(requestIds(primaryAttempt)).toEqual([primary.requestId]);
  expect(requestIds(fallbackAttempt)).toEqual([fallback.requestId]);
  const selections = typeRows(rows, 'llm_call_selection');
  expect(selections).toHaveLength(1);
  expect(col(selections[0]!, 'outcome')).toBe('selected');
  expect(col(selections[0]!, 'provider')).toBe('primary');
  expect(col(selections[0]!, 'provider_attempt')).toBe(col(primaryAttempt, 'provider_attempt'));
  return { primary, fallback, primaryAttempt, fallbackAttempt };
}

async function runKCase(
  caseId: KCaseId,
  durable: boolean,
  body: (context: KCaseContext) => Promise<void>,
): Promise<void> {
  const h = harness(`chestnut-p2321-${caseId.toLowerCase()}-`);
  const metadata: KCaseMetadata = {
    requestIds: [], terminals: [], selectionProviderIds: [], assertionsCompleted: false,
  };
  const fallbackGate = Promise.withResolvers<void>();
  const fallbackReturned = Promise.withResolvers<void>();
  const productionFactory = createProviderInputFactory({}, { auditLog: h.writer });
  const observedFactory: typeof productionFactory = {
    create(input) {
      const handle = productionFactory.create(input);
      const observed = caseId === 'K05' ? 'fallback-2.invalid' : 'fallback.invalid';
      if (input.baseUrl?.includes(observed)) {
        const originalCall = handle.provider.call.bind(handle.provider);
        handle.provider.call = async options => {
          const result = await originalCall(options);
          fallbackReturned.resolve();
          return result;
        };
      }
      return handle;
    },
  };
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('fallback-1.invalid')) {
      return new Response('P2321-K05-UPSTREAM-503', { status: 503, headers: { 'content-type': 'text/plain' } });
    }
    if (url.includes('fallback.invalid') || url.includes('fallback-2.invalid')) {
      await fallbackGate.promise;
      return evidenceResponse('openai-responses', 'text', FALLBACK_TEXT);
    }
    return evidenceResponse('openai-responses', 'text', PRIMARY_TEXT);
  });
  vi.stubGlobal('fetch', fetchMock);
  const primaryUrl = `https://p2321-${caseId.toLowerCase()}-primary.invalid/v1`;
  const fallbackCandidates = caseId === 'K05'
    ? [
        candidate('fallback-1', `https://p2321-k05-fallback-1.invalid/v1`),
        candidate('fallback-2', `https://p2321-k05-fallback-2.invalid/v1`),
      ]
    : [candidate('fallback', `https://p2321-${caseId.toLowerCase()}-fallback.invalid/v1`)];
  const config: DurableOrchestratorConfig = {
    primary: candidate('primary', primaryUrl),
    fallbacks: fallbackCandidates,
    maxAttempts: 1,
    retryDelayMs: 0,
    lifecycle: durable ? { mode: 'durable', fs: h.fs, stateDir: 'status' } : { mode: 'ephemeral' },
    events: createLLMEventSink(h.writer, { write: () => undefined }),
    providerFactory: observedFactory,
  };
  const owner = trackOwner(durable
    ? createDurableLLMOrchestrator(config)
    : new LLMOrchestratorImpl(config));
  // Fixture only: force the pre-existing primary recovery floor. No fallback success
  // is manufactured, so the production hedge path rather than sticky success is used.
  const now = Date.now();
  replaceProviderStates(owner, providerStatesOf(owner).map((provider, index) => index === 0 ? {
    ...provider,
    status: 'waiting',
    retryAt: now + 60_000,
    lastError: { class: 'transient', at: now, message: 'P2321 K fixture recovery floor' },
    consecutiveFailures: 1,
  } : provider));
  const healthBefore = structuredClone(providerStatesOf(owner));
  const context: KCaseContext = {
    h, owner, config, metadata, fallbackGate,
    fallbackReturned: fallbackReturned.promise,
    fetchMock, healthBefore,
    reopen: () => trackOwner(createDurableLLMOrchestrator(config)),
  };
  try {
    await body(context);
  } finally {
    try {
      fallbackGate.resolve();
      await context.iterator?.return?.();
    } finally {
      try {
        if (owners.has(owner)) await closeOwner(owner);
        for (const extra of [...owners]) {
          if (extra !== owner) await closeOwner(extra);
        }
      } finally {
        try {
          h.writer.dispose();
          writers.delete(h.writer);
        } finally {
          archiveResponseEvidence(caseId, h.dir, metadata);
        }
      }
    }
  }
}


describe('Phase 2321 Step K — real hedge terminal evidence on disk', () => {
  it('[P2321-K01] completed fallback is discarded and both original responses stay byte-exact', async () => {
    await runKCase('K01', false, async context => {
      const iter = context.owner.stream(request());
      context.iterator = iter;
      const first = await iter.next();
      expect(first).toMatchObject({ done: false, value: { type: 'text_delta', delta: PRIMARY_TEXT } });
      if (first.done || first.value.type !== 'text_delta') throw new Error('K01 primary first chunk missing');
      context.fallbackGate.resolve();
      await context.fallbackReturned;
      await Promise.resolve();
      let delivered = first.value.delta;
      for await (const chunk of iter) {
        if (chunk.type === 'text_delta') delivered += chunk.delta;
      }
      expect(delivered).toBe(PRIMARY_TEXT);
      await closeOwner(context.owner);
      const rows = await readRows(context.h.fs);
      captureKMetadata(context.metadata, rows);
      expectK01Evidence(rows);
      expect(providerStatesOf(context.owner)[1]).toEqual(context.healthBefore[1]);
      expect(context.fetchMock).toHaveBeenCalledTimes(2);
      expect(await readRows(context.h.fs)).toEqual(rows);
      context.metadata.assertionsCompleted = true;
    });
  });

  it('[P2321-K02] consumer return persists primary consumer_closed and both discarded decisions', async () => {
    await runKCase('K02', false, async context => {
      const iter = context.owner.stream(request());
      context.iterator = iter;
      const first = await iter.next();
      expect(first).toMatchObject({ done: false, value: { type: 'text_delta', delta: PRIMARY_TEXT } });
      context.fallbackGate.resolve();
      await context.fallbackReturned;
      await Promise.resolve();
      await iter.return?.();
      await closeOwner(context.owner);
      const rows = await readRows(context.h.fs);
      captureKMetadata(context.metadata, rows);
      const groups = requestGroups(rows);
      expect(groups.size).toBe(2);
      const primary = entryWithText(groups, PRIMARY_TEXT);
      const fallback = entryWithText(groups, FALLBACK_TEXT);
      expect(closeOf(primary.rows)).toMatchObject({ outcome: 'consumer_closed', cleanupStatus: 'complete' });
      expect(closeOf(fallback.rows)).toMatchObject({ outcome: 'completed', cleanupStatus: 'complete' });
      expectBuffersEqual(bodyBytes(fallback.rows), Buffer.from(evidenceWire('openai-responses', 'text', FALLBACK_TEXT), 'utf8'));
      const attempts = typeRows(rows, 'llm_call_attempt_result');
      expect(attempts).toHaveLength(2);
      const primaryAttempt = attemptFor(attempts, primary.requestId);
      const fallbackAttempt = attemptFor(attempts, fallback.requestId);
      expect(primaryAttempt).toBeDefined();
      expect(col(primaryAttempt, 'outcome')).toBe('discarded');
      expect(col(primaryAttempt, 'reason')).toBe('hedge_consumer_closed');
      expect(col(fallbackAttempt, 'outcome')).toBe('discarded');
      expect(col(fallbackAttempt, 'reason')).toBe('hedge_completed_not_selected');
      expect(requestIds(primaryAttempt)).toEqual([primary.requestId]);
      expect(requestIds(fallbackAttempt)).toEqual([fallback.requestId]);
      expect(typeRows(rows, 'llm_call_selection')).toHaveLength(0);
      expect(providerStatesOf(context.owner)).toEqual(context.healthBefore);
      expect(await readRows(context.h.fs)).toEqual(rows);
      context.metadata.assertionsCompleted = true;
    });
  });

  it('[P2321-K03] external abort persists explicit discarded reasons without provider failure or selection', async () => {
    await runKCase('K03', false, async context => {
      const abort = new AbortController();
      const iter = context.owner.stream({ ...request(), signal: abort.signal });
      context.iterator = iter;
      const first = await iter.next();
      expect(first).toMatchObject({ done: false, value: { type: 'text_delta', delta: PRIMARY_TEXT } });
      context.fallbackGate.resolve();
      await context.fallbackReturned;
      await Promise.resolve();
      abort.abort(new Error('P2321 external abort'));
      await expect(iter.next()).rejects.toMatchObject({ name: 'AbortError', message: 'Execution aborted' });
      await closeOwner(context.owner);
      const rows = await readRows(context.h.fs);
      captureKMetadata(context.metadata, rows);
      const groups = requestGroups(rows);
      expect(groups.size).toBe(2);
      const primary = entryWithText(groups, PRIMARY_TEXT);
      const fallback = entryWithText(groups, FALLBACK_TEXT);
      expect(closeOf(primary.rows).outcome).not.toBe('completed');
      expect(closeOf(fallback.rows)).toMatchObject({ outcome: 'completed', cleanupStatus: 'complete' });
      expectBuffersEqual(bodyBytes(fallback.rows), Buffer.from(evidenceWire('openai-responses', 'text', FALLBACK_TEXT), 'utf8'));
      const attempts = typeRows(rows, 'llm_call_attempt_result');
      expect(attempts).toHaveLength(2);
      const primaryAttempt = attemptFor(attempts, primary.requestId);
      const fallbackAttempt = attemptFor(attempts, fallback.requestId);
      expect(col(primaryAttempt, 'outcome')).toBe('discarded');
      expect(col(primaryAttempt, 'reason')).toBe('hedge_external_abort');
      expect(col(fallbackAttempt, 'outcome')).toBe('discarded');
      expect(col(fallbackAttempt, 'reason')).toBe('hedge_completed_not_selected');
      expect(requestIds(primaryAttempt)).toEqual([primary.requestId]);
      expect(requestIds(fallbackAttempt)).toEqual([fallback.requestId]);
      expect(typeRows(rows, 'llm_provider_attempt_failed')).toHaveLength(0);
      expect(typeRows(rows, 'llm_call_selection')).toHaveLength(0);
      expect(providerStatesOf(context.owner)).toEqual(context.healthBefore);
      expect(await readRows(context.h.fs)).toEqual(rows);
      context.metadata.assertionsCompleted = true;
    });
  });

  it('[P2321-K04] durable reopen reads back the exact completed-loser fact without new HTTP or decisions', async () => {
    await runKCase('K04', true, async context => {
      const iter = context.owner.stream(request());
      context.iterator = iter;
      const first = await iter.next();
      expect(first).toMatchObject({ done: false, value: { type: 'text_delta', delta: PRIMARY_TEXT } });
      if (first.done || first.value.type !== 'text_delta') throw new Error('K04 primary first chunk missing');
      context.fallbackGate.resolve();
      await context.fallbackReturned;
      await Promise.resolve();
      let delivered = first.value.delta;
      for await (const chunk of iter) {
        if (chunk.type === 'text_delta') delivered += chunk.delta;
      }
      expect(delivered).toBe(PRIMARY_TEXT);
      await closeOwner(context.owner);
      const rowsBeforeReopen = await readRows(context.h.fs);
      const evidence = expectK01Evidence(rowsBeforeReopen);

      const reopened = context.reopen();
      expect(context.fetchMock).toHaveBeenCalledTimes(2);
      const facts = internalsOf(reopened).recoveryController.snapshot().configurationEvidence.facts;
      const discarded = facts.filter(fact => fact.kind === 'discarded'
        && fact.providerAttemptId === col(evidence.fallbackAttempt, 'provider_attempt'));
      expect(discarded).toHaveLength(1);
      const fact = discarded[0]!;
      expect(fact.attemptIndex).toBe(Number(requiredCol(evidence.fallbackAttempt, 'attempt_index')));
      expect(fact.requestIds).toEqual([evidence.fallback.requestId]);
      expect(fact.candidate?.providerId).toBe(requiredCol(evidence.fallbackAttempt, 'provider_id'));
      expect(fact.payload).toMatchObject({ reason: 'hedge_completed_not_selected' });
      const primaryProviderId = requiredCol(evidence.primaryAttempt, 'provider_id');
      expect(facts.filter(candidateFact => candidateFact.kind === 'success'
        && candidateFact.candidate?.providerId === primaryProviderId)).toHaveLength(1);
      expect(facts.filter(candidateFact => candidateFact.kind === 'selected'
        && candidateFact.candidate?.providerId === primaryProviderId)).toHaveLength(1);
      expect(facts.filter(candidateFact => candidateFact.kind === 'selected'
        && candidateFact.candidate?.providerId === fact.candidate?.providerId)).toHaveLength(0);

      await closeOwner(reopened);
      const rows = await readRows(context.h.fs);
      expect(typeRows(rows, 'llm_call_attempt_result'))
        .toEqual(typeRows(rowsBeforeReopen, 'llm_call_attempt_result'));
      expect(typeRows(rows, 'llm_call_selection'))
        .toEqual(typeRows(rowsBeforeReopen, 'llm_call_selection'));
      captureKMetadata(context.metadata, rows);
      expectK01Evidence(rows);
      expect(context.fetchMock).toHaveBeenCalledTimes(2);
      expect(providerStatesOf(reopened)[1]).toEqual(context.healthBefore[1]);
      expect(await readRows(context.h.fs)).toEqual(rows);
      context.metadata.assertionsCompleted = true;
    });
  });

  it('[P2321-K05] real B1 HTTP 503 and completed B2 keep three request-linked terminals', async () => {
    await runKCase('K05', false, async context => {
      const iter = context.owner.stream(request());
      context.iterator = iter;
      const first = await iter.next();
      expect(first).toMatchObject({ done: false, value: { type: 'text_delta', delta: PRIMARY_TEXT } });
      if (first.done || first.value.type !== 'text_delta') throw new Error('K05 primary first chunk missing');
      context.fallbackGate.resolve();
      await context.fallbackReturned;
      await Promise.resolve();
      let delivered = first.value.delta;
      for await (const chunk of iter) {
        if (chunk.type === 'text_delta') delivered += chunk.delta;
      }
      expect(delivered).toBe(PRIMARY_TEXT);
      await closeOwner(context.owner);
      const rows = await readRows(context.h.fs);
      captureKMetadata(context.metadata, rows);
      const groups = requestGroups(rows);
      expect(groups.size).toBe(3);
      const primary = entryWithText(groups, PRIMARY_TEXT);
      const fallback2 = entryWithText(groups, FALLBACK_TEXT);
      const fallback1 = only([...groups.entries()]
        .map(([requestId, requestRows]) => ({ requestId, rows: requestRows }))
        .filter(entry => entry.requestId !== primary.requestId && entry.requestId !== fallback2.requestId),
      'B1 HTTP 503 request');
      expect(closeOf(fallback1.rows).outcome).not.toBe('completed');
      expect(closeOf(fallback2.rows)).toMatchObject({ outcome: 'completed', cleanupStatus: 'complete' });
      expectBuffersEqual(bodyBytes(fallback1.rows), Buffer.from('P2321-K05-UPSTREAM-503', 'utf8'));
      expectBuffersEqual(bodyBytes(fallback2.rows), Buffer.from(evidenceWire('openai-responses', 'text', FALLBACK_TEXT), 'utf8'));

      const attempts = typeRows(rows, 'llm_call_attempt_result');
      expect(attempts).toHaveLength(3);
      const primaryAttempt = attemptFor(attempts, primary.requestId);
      const fallback1Attempt = attemptFor(attempts, fallback1.requestId);
      const fallback2Attempt = attemptFor(attempts, fallback2.requestId);
      expect(col(primaryAttempt, 'provider')).toBe('primary');
      expect(col(primaryAttempt, 'outcome')).toBe('success');
      expect(col(fallback1Attempt, 'provider')).toBe('fallback-1');
      expect(col(fallback1Attempt, 'outcome')).toBe('failure');
      expect(col(fallback1Attempt, 'error')).toMatch(/503/);
      expect(col(fallback2Attempt, 'provider')).toBe('fallback-2');
      expect(col(fallback2Attempt, 'outcome')).toBe('discarded');
      expect(col(fallback2Attempt, 'reason')).toBe('hedge_completed_not_selected');
      expect(requestIds(primaryAttempt)).toEqual([primary.requestId]);
      expect(requestIds(fallback1Attempt)).toEqual([fallback1.requestId]);
      expect(requestIds(fallback2Attempt)).toEqual([fallback2.requestId]);
      const selections = typeRows(rows, 'llm_call_selection');
      expect(selections).toHaveLength(1);
      expect(col(selections[0]!, 'provider')).toBe('primary');
      expect(col(selections[0]!, 'provider_attempt')).toBe(col(primaryAttempt, 'provider_attempt'));
      expect(providerStatesOf(context.owner)[1]).toMatchObject({
        status: 'waiting', consecutiveFailures: 1,
        lastError: { class: 'transient' },
      });
      expect(providerStatesOf(context.owner)[2]).toEqual(context.healthBefore[2]);
      expect(context.fetchMock).toHaveBeenCalledTimes(3);
      expect(await readRows(context.h.fs)).toEqual(rows);
      context.metadata.assertionsCompleted = true;
    });
  });
});
