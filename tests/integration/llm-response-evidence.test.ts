/**
 * Phase 2321 Step D: real production composition.
 *
 * Real LLMOrchestrator (ephemeral lifecycle) + real provider factory + real
 * pi-ai SDK over synthetic HTTP + production createLLMEventSink + real
 * AuditWriter -> new AuditReader. The assertions join L1 request evidence to L2
 * input_measurement/call_attempt_result rows on disk by request ID only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createLLMOrchestrator } from '../../src/foundation/llm-orchestrator/index.js';
import { createProviderInputFactory } from '../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../src/foundation/llm-provider/provider-connection.js';
import { createLLMEventSink } from '../../src/assembly/llm-event-sink.js';
import { createAuditWriter, type AuditWriter } from '../../src/foundation/audit/factory.js';
import { createAuditReader, type AuditRecord } from '../../src/foundation/audit/reader.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { createTrackedTempDirSync } from '../utils/temp.js';
import type { FileSystem } from '../../src/foundation/fs/types.js';
import { _resetFallbackForTest } from '../../src/foundation/audit/writer.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../helpers/test-timeouts.js';
import { expectBuffersEqual } from '../helpers/buffer-assert.js';

const PRIMARY_TEXT = 'primary production text';
const FALLBACK_TEXT = 'fallback production text';
const SECOND_TEXT = 'second concurrent production text';
const H10_TEST_TIMEOUT_MS = 60_000; // 1MiB partial JSON snapshots under the full integration-io load.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Harness {
  dir: string;
  fs: NodeFileSystem;
  writer: AuditWriter;
  orchestrator: ReturnType<typeof createLLMOrchestrator>;
  streamEvents: Array<Record<string, unknown>>;
}

function sse(frames: unknown[]): Response {
  const wire = frames.map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function outputItem(text: string): Record<string, unknown> {
  return {
    type: 'message',
    id: 'msg_1',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function deltaFrames(text: string, id = 'r_1'): unknown[] {
  const item = outputItem(text);
  return [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } },
  ];
}

function emptyFrames(): unknown[] {
  return [
    { type: 'response.created', response: { id: 'r_empty' } },
    { type: 'response.completed', response: { id: 'r_empty', status: 'completed', output: [], usage: { input_tokens: 7454, output_tokens: 4, total_tokens: 7458 } } },
  ];
}

function proxyFs(inner: NodeFileSystem, overrides: Partial<Record<keyof FileSystem, unknown>>): FileSystem {
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (typeof property === 'string' && property in overrides) {
        return overrides[property as keyof FileSystem];
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function candidate(model: string, baseUrl: string): ProviderInput {
  return {
    baseUrl,
    model,
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: 'sk-test-key' },
  };
}

function harness(primary: ProviderInput, fallbacks: ProviderInput[] = []): Harness {
  const dir = createTrackedTempDirSync('chestnut-phase2321-d-');
  const fs = new NodeFileSystem({ baseDir: dir });
  const writer = createAuditWriter(fs, 'audit.tsv');
  const streamEvents: Array<Record<string, unknown>> = [];
  const events = createLLMEventSink(writer, {
    write(event): void { streamEvents.push(event as unknown as Record<string, unknown>); },
  });
  const providerFactory = createProviderInputFactory({}, { auditLog: writer });
  const orchestrator = createLLMOrchestrator({
    primary,
    fallbacks,
    maxAttempts: 1,
    retryDelayMs: 0,
    events,
    providerFactory,
    lifecycle: { mode: 'ephemeral' },
  });
  return { dir, fs, writer, orchestrator, streamEvents };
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
  const parsed = JSON.parse(col(row, 'payload')!) as { value: Record<string, unknown> };
  return parsed.value;
}

function typeRows(rows: AuditRecord[], type: string): AuditRecord[] {
  return rows.filter(row => row.type === type);
}

function l1Requests(rows: AuditRecord[]): Map<string, AuditRecord[]> {
  const grouped = new Map<string, AuditRecord[]>();
  for (const row of rows) {
    if (row.type !== 'llm_response_evidence') continue;
    const request = col(row, 'request')!;
    const list = grouped.get(request) ?? [];
    list.push(row);
    grouped.set(request, list);
  }
  return grouped;
}

function closeOf(requestRows: AuditRecord[]): Record<string, unknown> {
  const row = requestRows.find(candidate => col(candidate, 'kind') === 'request_closed')!;
  return payloadOf(row);
}

function doneText(requestRows: AuditRecord[]): string {
  const done = requestRows.find(row => col(row, 'layer') === 'sdk' && col(row, 'kind') === 'done');
  if (!done) return '';
  const value = payloadOf(done);
  const message = value.message as { content?: Array<{ text?: string }> };
  return (message.content ?? []).map(block => block.text ?? '').join('');
}

function bodyBytes(requestRows: AuditRecord[]): Buffer {
  return Buffer.concat(requestRows
    .filter(row => col(row, 'kind') === 'body_chunk')
    .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
}

function promptOf(init: RequestInit | undefined): string {
  if (init?.body === undefined || init.body === null) return '';
  if (typeof init.body === 'string') return init.body;
  if (init.body instanceof Uint8Array) return Buffer.from(init.body).toString('utf8');
  return '';
}

describe('Phase 2321 D — production composition to disk', () => {
  it('R13/R14: real orchestrator success joins L2 request ids to complete L1 evidence on disk', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(deltaFrames(PRIMARY_TEXT))));
    const h = harness(candidate('primary-model', 'https://primary.test/v1'));

    const response = await h.orchestrator.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([{ type: 'text', text: PRIMARY_TEXT }]);
    await h.orchestrator.close();

    const rows = await readRows(h.fs);
    const evidence = l1Requests(rows);
    expect(evidence.size).toBe(1);
    const [requestId, requestRows] = [...evidence.entries()][0]!;
    expect(doneText(requestRows)).toBe(PRIMARY_TEXT);
    expect(closeOf(requestRows)).toMatchObject({ outcome: 'completed', sdkTerminal: true });
    expect(closeOf(requestRows).transport).toMatchObject({ state: 'observed_eof' });
    expect(bodyBytes(requestRows).toString('utf8')).toContain(PRIMARY_TEXT);

    const prepared = typeRows(rows, 'llm_input_measurement').filter(row => col(row, 'phase') === 'prepared');
    expect(prepared).toHaveLength(1);
    expect(col(prepared[0]!, 'request')).toBe(requestId);
    expect(col(prepared[0]!, 'invocation')).toBeTruthy();
    expect(col(prepared[0]!, 'attempt')).toBeTruthy();

    const attempts = typeRows(rows, 'llm_call_attempt_result');
    expect(attempts).toHaveLength(1);
    expect(JSON.parse(col(attempts[0]!, 'request_ids')!)).toEqual([requestId]);
    expect(col(attempts[0]!, 'outcome')).toMatch(/success/);
  });

  it('R14: real failover keeps winner and loser request ids separate', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('primary.test')) {
        return new Response(JSON.stringify({ error: { message: 'primary exploded' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return sse(deltaFrames(FALLBACK_TEXT));
    }));
    const h = harness(
      candidate('primary-model', 'https://primary.test/v1'),
      [candidate('fallback-model', 'https://fallback.test/v1')],
    );

    const response = await h.orchestrator.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([{ type: 'text', text: FALLBACK_TEXT }]);
    await h.orchestrator.close();

    const rows = await readRows(h.fs);
    const evidence = l1Requests(rows);
    expect(evidence.size).toBe(2);
    const entries = [...evidence.entries()].map(([request, requestRows]) => ({
      request,
      rows: requestRows,
      provider: col(requestRows[0]!, 'provider')!,
    }));
    const fallback = entries.find(entry => doneText(entry.rows) === FALLBACK_TEXT)!;
    const primary = entries.find(entry => entry !== fallback)!;
    expect(primary).toBeDefined();
    expect(closeOf(primary.rows)).toMatchObject({ outcome: 'failed' });
    expect(closeOf(fallback.rows)).toMatchObject({ outcome: 'completed' });

    const attempts = typeRows(rows, 'llm_call_attempt_result');
    const ids = attempts.flatMap(row => JSON.parse(col(row, 'request_ids')!) as string[]);
    expect(ids).toEqual(expect.arrayContaining([primary.request, fallback.request]));
    const attemptFor = (entry: typeof primary) => attempts.find(row =>
      (JSON.parse(col(row, 'request_ids')!) as string[]).includes(entry.request))!;
    const primaryAttempt = attemptFor(primary);
    const fallbackAttempt = attemptFor(fallback);
    expect(primaryAttempt).toBeDefined();
    expect(fallbackAttempt).toBeDefined();
    expect(col(primaryAttempt, 'provider')).toBe(primary.provider);
    expect(col(fallbackAttempt, 'provider')).toBe(fallback.provider);
    expect(col(primaryAttempt, 'outcome')).not.toBe(col(fallbackAttempt, 'outcome'));
  });

  it('R10: adapter output-budget retry stays inside one L2 attempt and preserves both request ids', async () => {
    const budgetMessage = 'maximum context length is 8192 tokens. requested 9000 tokens (8000 in the messages, 1000 in the completion)';
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: budgetMessage } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(sse(deltaFrames('retry text'))));
    const h = harness(candidate('primary-model', 'https://primary.test/v1'));

    const response = await h.orchestrator.call({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 9000 });
    expect(response.content).toEqual([{ type: 'text', text: 'retry text' }]);
    await h.orchestrator.close();

    const rows = await readRows(h.fs);
    const evidence = l1Requests(rows);
    expect(evidence.size).toBe(2);
    const outcomes = [...evidence.values()].map(closeOf).map(value => value.outcome).sort();
    expect(outcomes).toEqual(['completed', 'failed']);
    const attempts = typeRows(rows, 'llm_call_attempt_result');
    expect(attempts).toHaveLength(1);
    expect((JSON.parse(col(attempts[0]!, 'request_ids')!) as string[]).sort())
      .toEqual([...evidence.keys()].sort());
  });

  it('R10: two concurrent production calls own distinct request evidence under one factory', async () => {
    const gates = new Map<string, () => void>();
    const entered: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = promptOf(init);
      const name = body.includes('first-prompt') ? 'first' : 'second';
      entered.push(name);
      await new Promise<void>(resolve => { gates.set(name, resolve); });
      return sse(deltaFrames(name === 'first' ? PRIMARY_TEXT : SECOND_TEXT, name));
    }));
    const h = harness(candidate('primary-model', 'https://primary.test/v1'));

    const first = h.orchestrator.call({ messages: [{ role: 'user', content: 'first-prompt' }] });
    const second = h.orchestrator.call({ messages: [{ role: 'user', content: 'second-prompt' }] });
    await vi.waitFor(
      () => expect(entered).toHaveLength(2),
      { timeout: WAIT_FOR_DEFAULT_BUDGET_MS },
    );
    gates.get('second')?.();
    gates.get('first')?.();

    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.content).toEqual([{ type: 'text', text: PRIMARY_TEXT }]);
    expect(secondResponse.content).toEqual([{ type: 'text', text: SECOND_TEXT }]);
    await h.orchestrator.close();

    const rows = await readRows(h.fs);
    const evidence = l1Requests(rows);
    expect(evidence.size).toBe(2);
    expect([...evidence.values()].map(doneText).sort()).toEqual([PRIMARY_TEXT, SECOND_TEXT].sort());
    expect([...evidence.values()].every(requestRows => closeOf(requestRows).outcome === 'completed')).toBe(true);
    expect(new Set([...evidence.keys()]).size).toBe(2);
  });

  it('R01/R14: real orchestrator keeps the empty terminal fact while L2 still fails the call', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(emptyFrames())));
    const h = harness(candidate('primary-model', 'https://primary.test/v1'));

    await expect(h.orchestrator.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(Error);
    await h.orchestrator.close();

    const rows = await readRows(h.fs);
    const requestRows = [...l1Requests(rows).values()][0]!;
    expect(doneText(requestRows)).toBe('');
    expect(closeOf(requestRows)).toMatchObject({ outcome: 'failed' });
    const done = requestRows.find(row => col(row, 'layer') === 'sdk' && col(row, 'kind') === 'done')!;
    const message = payloadOf(done).message as { content?: unknown[] };
    expect(message.content).toEqual([]);
    const attempts = typeRows(rows, 'llm_call_attempt_result');
    expect(attempts).toHaveLength(1);
    expect(col(attempts[0]!, 'outcome')).not.toMatch(/success/);
  });

  it('R15: append failure goes to the existing fallback path without changing the provider result', async () => {
    _resetFallbackForTest();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const dir = createTrackedTempDirSync('chestnut-phase2321-append-');
      const dirFs = new NodeFileSystem({ baseDir: dir });
      const failingFs = proxyFs(dirFs, {
        appendSync: () => { throw new Error('EIO disk full'); },
      });
      const writer = createAuditWriter(failingFs, 'audit.tsv');
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(deltaFrames(PRIMARY_TEXT))));
      const provider = createProviderInputFactory({}, { auditLog: writer }).create({
        model: 'probe-model',
        protocol: 'openai-responses',
        baseUrl: 'https://primary.test/v1',
        authentication: { kind: 'api_key', value: 'sk-test-key' },
      }).provider;

      const response = await provider.call({ messages: [{ role: 'user', content: 'hi' }] });
      expect(response.content).toEqual([{ type: 'text', text: PRIMARY_TEXT }]);
      const outcome = writer.write('phase2321_append_probe', 'probe=1');
      expect(outcome.kind).toBe('pending_fallback');
      expect(outcome.row).toContain('phase2321_append_probe');
      const messages = consoleError.mock.calls.map(call => String(call[0])).join('\n');
      expect(messages).toContain('[AUDIT CRITICAL] write failed: type=llm_response_evidence');
      expect(outcome.kind).not.toBe('durable');
    } finally {
      _resetFallbackForTest();
      vi.restoreAllMocks();
    }
  });

  it('R15: sync failure is exposed as committed_platform_limited while bytes remain on disk', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dir = createTrackedTempDirSync('chestnut-phase2321-sync-');
    const dirFs = new NodeFileSystem({ baseDir: dir });
    const failingFs = proxyFs(dirFs, {
      syncSync: () => { throw new Error('EIO fsync'); },
    });
    const writer = createAuditWriter(failingFs, 'audit.tsv');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(deltaFrames(PRIMARY_TEXT))));
    const provider = createProviderInputFactory({}, { auditLog: writer }).create({
      model: 'probe-model',
      protocol: 'openai-responses',
      baseUrl: 'https://primary.test/v1',
      authentication: { kind: 'api_key', value: 'sk-test-key' },
    }).provider;

    const response = await provider.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([{ type: 'text', text: PRIMARY_TEXT }]);
    const outcome = writer.write('phase2321_sync_probe', 'probe=1');
    expect(outcome.kind).toBe('committed_platform_limited');
    const rows = await readRows(dirFs);
    expect(rows.some(row => row.type === 'llm_response_evidence')).toBe(true);
    expect(rows.some(row => row.type === 'phase2321_sync_probe')).toBe(true);
    const messages = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(messages).toContain('[AUDIT WARNING] sync failed: type=llm_response_evidence');
  });

  it('[P2321-H10] sixteen growing partial snapshots precede upstream completion and retain the full 1MiB text', async () => {
    const deltas = Array.from({ length: 16 }, (_, index) => {
      const marker = `P2321-H10-CHUNK-${String(index).padStart(2, '0')}:`;
      return marker + 'x'.repeat(65_536 - Buffer.byteLength(marker));
    });
    const fullText = deltas.join('');
    expect(Buffer.byteLength(fullText)).toBe(1_048_576);
    const head = [
      { type: 'response.created', response: { id: 'h10' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...outputItem(''), content: [], status: 'in_progress' } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    ];
    const deltaFrames = deltas.map(delta => ({ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta }));
    const tail = [
      { type: 'response.output_item.done', output_index: 0, item: outputItem(fullText) },
      { type: 'response.completed', response: { id: 'h10', status: 'completed', output: [outputItem(fullText)], usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } },
    ];
    const encodeFrames = (frames: unknown[]): string => frames
      .map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
    const prefixWire = encodeFrames([...head, deltaFrames[0]!]);
    const restWire = encodeFrames([...deltaFrames.slice(1), ...tail]);
    const sourceWireBytes = Buffer.byteLength(prefixWire) + Buffer.byteLength(restWire);
    const encoder = new TextEncoder();
    let releaseRest!: () => void;
    const restGate = new Promise<void>(resolve => { releaseRest = resolve; });
    let restReleased = false;
    let upstreamClosed = false;
    let enqueuedBytes = 0;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const prefix = encoder.encode(prefixWire);
        enqueuedBytes += prefix.byteLength;
        controller.enqueue(prefix);
        await restGate;
        restReleased = true;
        const rest = encoder.encode(restWire);
        enqueuedBytes += rest.byteLength;
        controller.enqueue(rest);
        upstreamClosed = true;
        controller.close();
      },
    }, { highWaterMark: 0 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })));
    const h = harness(candidate('primary-model', 'https://primary.test/v1'));
    const startedAt = performance.now();
    const iterator = h.orchestrator.stream({ messages: [{ role: 'user', content: 'H10' }] });
    let firstChunkMs = 0;
    let closed = false;
    try {
      const first = await iterator.next();
      firstChunkMs = performance.now() - startedAt;
      expect(first.done).toBe(false);
      expect((first.value as { delta?: string }).delta).toBe(deltas[0]);
      expect(restReleased).toBe(false);
      expect(upstreamClosed).toBe(false);
      expect(enqueuedBytes).toBeLessThan(sourceWireBytes);

      releaseRest();
      let deliveredText = deltas[0]!;
      let deliveredDeltaCount = 1;
      for await (const chunk of iterator) {
        const value = chunk as { type: string; delta?: string };
        if (value.type === 'text_delta') {
          deliveredText += value.delta ?? '';
          deliveredDeltaCount += 1;
        }
      }
      expect(deliveredDeltaCount).toBe(16);
      expect(deliveredText).toBe(fullText);
      await h.orchestrator.close();
      closed = true;
      const wallMs = performance.now() - startedAt;

      const rows = await readRows(h.fs);
      const requestRows = [...l1Requests(rows).values()][0]!;
      const partialRows = requestRows.filter(row => col(row, 'layer') === 'sdk' && col(row, 'kind') === 'text_delta');
      expect(partialRows.length).toBeGreaterThan(0);
      expect(partialRows.length).toBeLessThanOrEqual(16);
      const partialTexts = partialRows.map(row => {
        const partial = payloadOf(row).partial as { content: Array<{ text?: string }> };
        return partial.content.map(block => block.text ?? '').join('');
      });
      partialTexts.forEach((text, index) => {
        expect(Buffer.byteLength(text) % 65_536).toBe(0);
        if (index > 0) expect(Buffer.byteLength(text)).toBeGreaterThanOrEqual(Buffer.byteLength(partialTexts[index - 1]!));
      });
      expect(partialTexts.some((text, index) => index > 0 && Buffer.byteLength(text) > Buffer.byteLength(partialTexts[index - 1]!))).toBe(true);
      expect(partialTexts[0]).toContain('P2321-H10-CHUNK-00');
      expect(partialTexts[0]).not.toContain('P2321-H10-CHUNK-01');
      expect(partialTexts[15]).toBe(fullText);
      expect(doneText(requestRows)).toBe(fullText);
      expectBuffersEqual(bodyBytes(requestRows), Buffer.from(`${prefixWire}${restWire}`));
      const close = closeOf(requestRows);
      const sdkEvents = requestRows.filter(row => col(row, 'layer') === 'sdk').length;
      const bodyChunks = requestRows.filter(row => col(row, 'kind') === 'body_chunk').length;
      expect(close.events).toBe(sdkEvents);
      expect(close.transport).toMatchObject({ chunks: bodyChunks, bytes: sourceWireBytes });
      const auditBytes = fsNative.statSync(path.join(h.dir, 'audit.tsv')).size;
      const metrics = {
        testId: 'P2321-H10', wallMs, firstChunkMs, sourceWireBytes,
        finalTextBytes: Buffer.byteLength(fullText), auditBytes, sdkEvents, bodyChunks,
      };
      expect(wallMs).toBeGreaterThanOrEqual(firstChunkMs);
      expect(firstChunkMs).toBeGreaterThanOrEqual(0);
      expect(auditBytes).toBeGreaterThan(0);
      expect(bodyChunks).toBeGreaterThan(0);
      const metricsPath = process.env.CHESTNUT2321_METRICS_PATH;
      if (metricsPath) {
        fsNative.mkdirSync(path.dirname(metricsPath), { recursive: true });
        fsNative.writeFileSync(metricsPath, `${JSON.stringify(metrics, null, 2)}\n`);
      }
    } finally {
      releaseRest();
      if (!closed) await h.orchestrator.close();
    }
  }, H10_TEST_TIMEOUT_MS);

  it('R15: a >=1MiB stream is not read before the first delivered chunk and is retained byte-exactly', async () => {
    const padding = 'P'.repeat(1_048_576);
    const firstFrame = { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'A' };
    const head = [
      { type: 'response.created', response: { id: 'big' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...outputItem(''), content: [], status: 'in_progress' } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    ];
    const tail = [
      { type: 'response.future_padding', padding },
      { type: 'response.output_item.done', output_index: 0, item: outputItem('A') },
      { type: 'response.completed', response: { id: 'big', status: 'completed', output: [outputItem('A')], usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } },
    ];
    const wire = [...head, firstFrame, ...tail]
      .map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`)
      .join('');
    const wireBytes = Buffer.from(wire);
    expect(wireBytes.length).toBeGreaterThanOrEqual(1_048_576);
    const encoder = new TextEncoder();
    let releaseRest!: () => void;
    const restGate = new Promise<void>(resolve => { releaseRest = resolve; });
    let restReleased = false;
    let enqueuedBytes = 0;
    const firstSlice = `event: response.output_text.delta\ndata: ${JSON.stringify(firstFrame)}\n\n`;
    const firstSliceEnd = wire.indexOf(firstSlice) + firstSlice.length;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(wire.slice(0, firstSliceEnd)));
        enqueuedBytes = firstSliceEnd;
        await restGate;
        restReleased = true;
        const rest = encoder.encode(wire.slice(firstSliceEnd));
        enqueuedBytes += rest.byteLength;
        controller.enqueue(rest);
        controller.close();
      },
    }, { highWaterMark: 0 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const h = harness(candidate('primary-model', 'https://primary.test/v1'));

    const iterator = h.orchestrator.stream({ messages: [{ role: 'user', content: 'big' }] });
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(restReleased).toBe(false);
    expect(enqueuedBytes).toBeLessThan(wireBytes.length);
    expect((first.value as { type: string; delta?: string }).type).toBe('text_delta');
    expect((first.value as { delta: string }).delta).toBe('A');

    releaseRest();
    let text = 'A';
    for await (const chunk of iterator) {
      const value = chunk as { type: string; delta?: string };
      if (value.type === 'text_delta') text += value.delta ?? '';
    }
    expect(text).toBe('A');
    await h.orchestrator.close();

    const rows = await readRows(h.fs);
    const requestRows = [...l1Requests(rows).values()][0]!;
    const bytes = bodyBytes(requestRows);
    expect(bytes.length).toBeGreaterThanOrEqual(1_048_576);
    expectBuffersEqual(bytes, wireBytes);
    expect(bytes.toString('utf8')).toContain('P'.repeat(1000));
    console.info('[phase2321-d] large response retained', {
      bodyBytes: bytes.length,
      chunks: requestRows.filter(row => col(row, 'kind') === 'body_chunk').length,
    });
  });
});
