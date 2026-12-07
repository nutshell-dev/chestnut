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
import type { ProviderInput } from '../../src/foundation/llm-provider/provider-connection.js';
import { createProviderInputFactory } from '../../src/foundation/llm-provider/provider-factory.js';
import {
  providerStatesOf,
  replaceProviderStates,
} from '../foundation/llm-orchestrator/test-internals.js';
import { providerEntryId } from '../foundation/llm-orchestrator/provider-test-fixtures.js';
import { evidenceResponse, evidenceWire } from '../helpers/response-evidence-wire.js';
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
      expect(bodyBytes(failed.rows)).toEqual(Buffer.from(emptyWire, 'utf8'));
      expect(bodyBytes(recovered.rows)).toEqual(Buffer.from(successWire, 'utf8'));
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
      await vi.waitFor(() => expect(entered).toHaveLength(2));
      expect(new Set(entered)).toEqual(new Set<Side>(['primary', 'fallback']));
      gates[winner].resolve();
      await expect(delivered).resolves.toBe(text[winner]);
      expect(signals[loser]?.aborted).toBe(true);
      await vi.waitFor(() => expect(settled).toContain(loser));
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
    expect(bodyBytes(winning.rows)).toEqual(Buffer.from(wire[winner], 'utf8'));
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
