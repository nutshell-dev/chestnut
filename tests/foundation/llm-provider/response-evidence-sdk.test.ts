/**
 * Phase 2321 Step B: real pi-ai SDK over synthetic HTTP, real AuditWriter and
 * real disk read-back. The assertions compare SDK terminal facts, Chestnut
 * adapter translation facts and the on-disk evidence rows; no parsed-object-only
 * shortcut is used for the raw rows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import { loadPiAiRuntime } from '../../../src/foundation/llm-provider/pi-ai-support.js';
import { ExternalAbortError } from '../../../src/foundation/llm-provider/abort-helper.js';
import { createAuditWriter } from '../../../src/foundation/audit/factory.js';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { LLMError, LLMEmptyResponseError, LLMNetworkError, LLMAuthError } from '../../../src/foundation/llm-provider/errors.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';

const END_ONLY_TEXT = 'only the terminal event carries this text';
const DELTA_TEXT = 'normal delta text';
const SECOND_TEXT = 'second concurrent response';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Harness {
  dir: string;
  fs: FileSystem;
  writer: ReturnType<typeof createAuditWriter>;
  create: ReturnType<typeof createProviderInputFactory>['create'];
}

function harness(sink?: { write(event: string, ...details: string[]): void }): Harness {
  const dir = createTrackedTempDirSync('chestnut-phase2321-b-');
  const fs = createNoFsyncFileSystem(dir);
  const writer = createAuditWriter(fs, 'audit.tsv');
  const factory = createProviderInputFactory({}, { auditLog: sink ?? writer });
  return { dir, fs, writer, create: factory.create };
}

function providerFor(
  factory: Harness['create'],
  baseUrl = 'https://sdk.test/v1',
  apiKey = 'sk-test-key',
  protocol: 'openai' | 'openai-responses' | 'anthropic' = 'openai-responses',
) {
  return factory({
    model: 'probe-model',
    protocol,
    baseUrl,
    authentication: { kind: 'api_key', value: apiKey },
  }).provider;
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

function framesEndOnly(text: string): unknown[] {
  const item = outputItem(text);
  return [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 7454, output_tokens: 4, total_tokens: 7458 } } },
  ];
}

function framesDelta(text: string): unknown[] {
  const item = outputItem(text);
  return [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } },
  ];
}

function textWire(protocol: 'openai' | 'openai-responses' | 'anthropic', text: string): string {
  if (protocol === 'openai-responses') {
    return framesDelta(text).map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  }
  if (protocol === 'openai') {
    const frames = [
      { id: 'chat_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
      { id: 'chat_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ];
    return `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`;
  }
  const frames = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'probe-model', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
}

function framesEmpty(): unknown[] {
  return [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [], usage: { input_tokens: 7454, output_tokens: 4, total_tokens: 7458 } } },
  ];
}

async function readRows(fs: FileSystem): Promise<AuditRecord[]> {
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

function requestOf(row: AuditRecord): string {
  return col(row, 'request') ?? '';
}

function payloadOf(row: AuditRecord): Record<string, unknown> {
  const raw = col(row, 'payload');
  expect(raw).toBeDefined();
  const parsed = JSON.parse(raw!) as { $encoding: string; value: Record<string, unknown> };
  expect(parsed.$encoding).toBe('tagged-json-v2');
  return parsed.value;
}

function rowsByRequest(rows: AuditRecord[]): Map<string, AuditRecord[]> {
  const grouped = new Map<string, AuditRecord[]>();
  for (const row of rows) {
    const request = requestOf(row);
    const existing = grouped.get(request) ?? [];
    existing.push(row);
    grouped.set(request, existing);
  }
  return grouped;
}

function findKind(rows: AuditRecord[], kind: string): AuditRecord | undefined {
  return rows.find(row => col(row, 'kind') === kind);
}

function textOfSdkDone(row: AuditRecord): string {
  const value = payloadOf(row);
  const message = value.message as { content?: Array<{ text?: string }> } | undefined;
  return (message?.content ?? []).map(block => block.text ?? '').join('');
}

async function collect(provider: { stream: (options: object) => AsyncIterableIterator<unknown> }) {
  const chunks: Array<Record<string, unknown>> = [];
  for await (const chunk of provider.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
    chunks.push(chunk as Record<string, unknown>);
  }
  return chunks;
}

describe('Phase 2321 B — real SDK response evidence on disk', () => {
  it('R01: an empty Responses terminal is retained as SDK content=[] while the adapter still fails empty', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(framesEmpty())));
    const h = harness();
    const provider = providerFor(h.create);

    await expect(provider.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMEmptyResponseError);

    const rows = await readRows(h.fs);
    const groups = rowsByRequest(rows);
    expect(groups.size).toBe(1);
    const requestRows = [...groups.values()][0]!;
    const done = findKind(requestRows, 'done')!;
    expect(done).toBeDefined();
    expect(textOfSdkDone(done)).toBe('');
    expect(col(done, 'layer')).toBe('sdk');
    const empty = findKind(requestRows, 'empty_content')!;
    expect(empty).toBeDefined();
    const close = findKind(requestRows, 'request_closed')!;
    expect(payloadOf(close)).toMatchObject({ outcome: 'failed', sdkTerminal: true, events: expect.any(Number) });
    expect((payloadOf(close).error as Record<string, unknown>).name).toBe('LLMEmptyResponseError');
  });

  it('R02: terminal-only text is fully on disk in the SDK event, while adapter emits no text_delta', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(framesEndOnly(END_ONLY_TEXT))));
    const h = harness();
    const provider = providerFor(h.create);

    const chunks = await collect(provider);
    expect(chunks.some(chunk => chunk.type === 'text_delta')).toBe(false);

    const rows = await readRows(h.fs);
    const requestRows = [...rowsByRequest(rows).values()][0]!;
    const done = findKind(requestRows, 'done')!;
    expect(textOfSdkDone(done)).toBe(END_ONLY_TEXT);
    const textEnd = requestRows.find(row => col(row, 'layer') === 'sdk' && col(row, 'kind') === 'text_end');
    expect(textEnd).toBeDefined();
    expect(JSON.stringify(payloadOf(textEnd!))).toContain(END_ONLY_TEXT);
    const translations = requestRows.filter(row => col(row, 'kind') === 'translation');
    expect(translations.some(row => payloadOf(row).eventType === 'text_end' && payloadOf(row).outputCount === 0)).toBe(true);
    const chunkRows = requestRows.filter(row => col(row, 'kind') === 'chunk');
    expect(chunkRows.some(row => (payloadOf(row).chunk as Record<string, unknown>).type === 'text_delta')).toBe(false);
    const close = findKind(requestRows, 'request_closed')!;
    expect(payloadOf(close)).toMatchObject({ outcome: 'completed', path: 'sdk_stream_finished', sdkTerminal: true });
    expect(payloadOf(close).transport).toMatchObject({ state: 'observed_eof', bytes: expect.any(Number) });
  });

  it('R03: normal delta is delivered unchanged and every SDK event plus translation is retained', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(framesDelta(DELTA_TEXT))));
    const h = harness();
    const provider = providerFor(h.create);

    const chunks = await collect(provider);
    expect(chunks).toContainEqual({ type: 'text_delta', delta: DELTA_TEXT });

    const rows = await readRows(h.fs);
    const requestRows = [...rowsByRequest(rows).values()][0]!;
    const sdkKinds = requestRows.filter(row => col(row, 'layer') === 'sdk').map(row => col(row, 'kind'));
    expect(sdkKinds).toEqual(['start', 'text_start', 'text_delta', 'text_end', 'done']);
    const translations = requestRows.filter(row => col(row, 'kind') === 'translation');
    expect(translations.some(row => payloadOf(row).eventType === 'text_delta' && payloadOf(row).outputCount === 1)).toBe(true);
    const chunkRow = requestRows.find(row => col(row, 'kind') === 'chunk' && (payloadOf(row).chunk as Record<string, unknown>).type === 'text_delta')!;
    expect(payloadOf(chunkRow).chunk).toEqual({ type: 'text_delta', delta: DELTA_TEXT });
    const close = findKind(requestRows, 'request_closed')!;
    expect(payloadOf(close)).toMatchObject({ outcome: 'completed', sdkTerminal: true });
  });


  it('R07: unknown SSE event bytes are retained verbatim while the SDK result is unchanged', async () => {
    const frames = framesDelta(DELTA_TEXT);
    frames.splice(1, 0, {
      type: 'response.future_event',
      future_field: 'preserved-unknown-field',
      payload: { nested: true },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(frames)));
    const h = harness();
    const provider = providerFor(h.create);

    const chunks = await collect(provider);
    expect(chunks).toContainEqual({ type: 'text_delta', delta: DELTA_TEXT });

    const rows = await readRows(h.fs);
    const requestRows = [...rowsByRequest(rows).values()][0]!;
    const body = Buffer.concat(requestRows
      .filter(row => col(row, 'kind') === 'body_chunk')
      .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
    expect(body.toString('utf8')).toContain('event: response.future_event');
    expect(body.toString('utf8')).toContain('preserved-unknown-field');
    expect(requestRows.some(row => col(row, 'layer') === 'sdk' && col(row, 'kind') === 'response.future_event')).toBe(false);
    expect(payloadOf(findKind(requestRows, 'request_closed')!).transport).toMatchObject({ state: 'observed_eof' });
  });

  it('R11: Google custom-fetch rejection is recorded as unavailable while SDK evidence remains', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: { code: 429, message: 'slow down', status: 'RESOURCE_EXHAUSTED' } }),
      { status: 429, headers: { 'content-type': 'application/json' } },
    )));
    const h = harness();
    const provider = h.create({
      model: 'gemini-2.5-pro',
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      authentication: { kind: 'api_key', value: 'sk-test-key' },
    }).provider;

    await expect(provider.call({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(LLMError);

    const rows = await readRows(h.fs);
    const requestRows = [...rowsByRequest(rows).values()][0]!;
    const unavailable = findKind(requestRows, 'unavailable')!;
    expect(unavailable).toBeDefined();
    expect(payloadOf(unavailable)).toMatchObject({
      api: 'google-generative-ai',
      reason: 'sdk_fetch_not_supported',
      fetch_injected: false,
    });
    expect(requestRows.some(row => col(row, 'layer') === 'sdk')).toBe(true);
    expect(payloadOf(findKind(requestRows, 'request_closed')!).transport).toMatchObject({
      state: 'unavailable',
      reason: 'sdk_fetch_not_supported',
    });
    expect(requestRows.some(row => col(row, 'kind') === 'body_chunk')).toBe(false);
  });

  it('R10: two concurrent requests each own an isolated request id and sentinel', async () => {
    const entered: string[] = [];
    const gates = new Map<string, () => void>();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const name = url.includes('one.test') ? 'one' : 'two';
      entered.push(name);
      await new Promise<void>(resolve => { gates.set(name, resolve); });
      return sse(framesEndOnly(name === 'one' ? END_ONLY_TEXT : SECOND_TEXT));
    }));
    const h = harness();
    const first = providerFor(h.create, 'https://one.test/v1');
    const second = providerFor(h.create, 'https://two.test/v1');

    const firstTask = collect(first);
    const secondTask = collect(second);
    await vi.waitFor(() => expect(entered).toHaveLength(2));
    gates.get('two')?.();
    gates.get('one')?.();

    await Promise.all([firstTask, secondTask]);
    const rows = await readRows(h.fs);
    const groups = rowsByRequest(rows);
    expect(groups.size).toBe(2);
    const serialized = [...groups.entries()].map(([request, requestRows]) => ({
      request,
      text: textOfSdkDone(findKind(requestRows, 'done')!),
      close: payloadOf(findKind(requestRows, 'request_closed')!),
    }));
    expect(serialized.map(entry => entry.text).sort()).toEqual([END_ONLY_TEXT, SECOND_TEXT].sort());
    expect(serialized.every(entry => entry.close.outcome === 'completed')).toBe(true);
    expect(new Set(serialized.map(entry => entry.request)).size).toBe(2);
  });

  it('R10: output-budget retry creates a new request id instead of reusing evidence', async () => {
    const budgetMessage = 'maximum context length is 8192 tokens. requested 9000 tokens (8000 in the messages, 1000 in the completion)';
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: budgetMessage } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(sse(framesDelta('retry succeeded'))));
    const h = harness();
    const provider = providerFor(h.create);

    const response = await provider.call({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 9000 });
    expect(response.content).toEqual([{ type: 'text', text: 'retry succeeded' }]);

    const rows = await readRows(h.fs);
    const groups = rowsByRequest(rows);
    expect(groups.size).toBe(2);
    const closed = [...groups.values()].map(requestRows => payloadOf(findKind(requestRows, 'request_closed')!));
    expect(closed.map(value => value.outcome).sort()).toEqual(['completed', 'failed']);
    expect(new Set([...groups.keys()]).size).toBe(2);
  });

  it('R06: consumer return after the first chunk records consumer_closed without claiming SDK completion', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(framesDelta(DELTA_TEXT))));
    const h = harness();
    const provider = providerFor(h.create);

    const iterator = provider.stream({ messages: [{ role: 'user', content: 'hi' }] });
    const first = await iterator.next();
    expect(first.done).toBe(false);
    await iterator.return?.(undefined);

    const rows = await readRows(h.fs);
    const requestRows = [...rowsByRequest(rows).values()][0]!;
    const consumer = findKind(requestRows, 'consumer_closed')!;
    expect(consumer).toBeDefined();
    expect(payloadOf(consumer).path).toBe('consumer_return');
    const close = findKind(requestRows, 'request_closed')!;
    expect(payloadOf(close)).toMatchObject({ outcome: 'consumer_closed', path: 'consumer_return', cleanupStatus: 'complete' });
    expect(findKind(requestRows, 'sdk_stop_requested')).toBeDefined();
    expect(payloadOf(findKind(requestRows, 'sdk_closed')!).sdkTerminal).toBe(requestRows.some(row => col(row, 'kind') === 'done'));
    expect(['done', 'error']).toContain(payloadOf(close).sdkEndKind);
  });

  it('R05: 401 keeps the original capture status/body and the final typed error unchanged', async () => {
    const body = JSON.stringify({ error: { message: 'invalid api key' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })));
    const h = harness();
    const provider = providerFor(h.create);

    await expect(provider.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMAuthError);

    const rows = await readRows(h.fs);
    const requestRows = [...rowsByRequest(rows).values()][0]!;
    const errorRow = requestRows.find(row => {
      const kind = col(row, 'kind');
      return kind === 'sdk_error' || kind === 'thrown_error';
    })!;
    expect(errorRow).toBeDefined();
    const value = payloadOf(errorRow);
    const capture = (value.capture ?? (value.event as Record<string, unknown> | undefined)) as Record<string, unknown> | undefined;
    expect(JSON.stringify(capture)).toContain('401');
    expect(findKind(requestRows, 'request_closed')).toBeDefined();
  });

  it('R05: fetch throw keeps the original cause and does not leak the resolved credential', async () => {
    const secret = 'sk-live-super-secret';
    const cause = new Error('dns lookup failed');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`upstream rejected ${secret}`, { cause })));
    const h = harness();
    const provider = providerFor(h.create, 'https://sdk.test/v1', secret);

    await expect(provider.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMNetworkError);

    const rows = await readRows(h.fs);
    const requestRows = [...rowsByRequest(rows).values()][0]!;
    const thrown = findKind(requestRows, 'thrown_error')!;
    const raw = col(thrown, 'payload')!;
    expect(raw).not.toContain(secret);
    expect(raw).toContain('diagnostic-credential-exclusion-v2');
    const value = payloadOf(thrown);
    const error = value.error as Record<string, unknown>;
    expect(JSON.stringify(error.cause)).toContain('dns lookup failed');
  });

  it('R12: a throwing sink cannot change a successful provider result and keeps the pending row on stderr', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const h = harness({ write(): void { throw new Error('sink exploded'); } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(framesDelta('provider still succeeded'))));
    const provider = providerFor(h.create);

    const response = await provider.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([{ type: 'text', text: 'provider still succeeded' }]);

    const written = stderr.mock.calls.map(call => String(call[0])).join('');
    expect(written).toContain('sink exploded');
    expect(written).toContain('[pending-row]');
  });

  it('[P2321-G07] SDK error, external abort and guard failure preserve business errors over cleanup outcomes', async () => {
    const cleanupFailure = new Error('G07 cleanup drain failed');
    const runtime = await loadPiAiRuntime();
    const realCreate = runtime.createModels;
    vi.spyOn(runtime, 'createModels').mockImplementation((...args) => {
      const models = realCreate(...args);
      const realStream = models.streamSimple.bind(models);
      vi.spyOn(models, 'streamSimple').mockImplementation((model, context, options) => {
        const sdkStream = realStream(model, context, options);
        const realIterator = sdkStream[Symbol.asyncIterator].bind(sdkStream);
        sdkStream[Symbol.asyncIterator] = () => {
          const iterator = realIterator();
          let errorDelivered = false;
          return {
            next: async () => {
              if (errorDelivered) throw cleanupFailure;
              const next = await iterator.next();
              if (!next.done && next.value.type === 'error') errorDelivered = true;
              return next;
            },
            return: iterator.return?.bind(iterator),
          };
        };
        return sdkStream;
      });
      return models;
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'G07 auth' } }), {
      status: 401, headers: { 'content-type': 'application/json' },
    })));
    const sdkFailureHarness = harness();
    const sdkFailureProvider = providerFor(sdkFailureHarness.create);
    await expect(sdkFailureProvider.call({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(LLMAuthError);
    const sdkFailureRows = [...rowsByRequest(await readRows(sdkFailureHarness.fs)).values()][0]!;
    expect(findKind(sdkFailureRows, 'sdk_cleanup_failed')).toBeDefined();
    expect(payloadOf(findKind(sdkFailureRows, 'request_closed')!)).toMatchObject({
      outcome: 'failed', cleanupStatus: 'failed', sdkEndKind: 'cleanup_failed',
    });

    vi.restoreAllMocks();
    const external = new AbortController();
    const prefix = `${textWire('openai-responses', 'G07 external').split('\n\n').slice(0, 4).join('\n\n')}\n\n`;
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(value) { controller = value; value.enqueue(new TextEncoder().encode(prefix)); },
        pull() { /* wait for external abort */ },
      }, { highWaterMark: 0 });
      init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    const abortHarness = harness();
    const abortProvider = providerFor(abortHarness.create);
    const abortIterator = abortProvider.stream({ messages: [{ role: 'user', content: 'hi' }], signal: external.signal });
    expect((await abortIterator.next()).done).toBe(false);
    external.abort(new Error('G07 external reason'));
    await expect(abortIterator.next()).rejects.toBeInstanceOf(ExternalAbortError);
    const abortRows = [...rowsByRequest(await readRows(abortHarness.fs)).values()][0]!;
    expect(payloadOf(findKind(abortRows, 'request_closed')!)).toMatchObject({ outcome: 'failed', cleanupStatus: 'complete' });
    expect(abortRows.filter(row => col(row, 'kind') === 'request_closed')).toHaveLength(1);

    const guardHarness = harness();
    const guardProvider = providerFor(guardHarness.create);
    const guardFailure = new Error('G07 guard rejected');
    vi.spyOn(guardProvider as unknown as { guardSuccessfulContext: (...args: unknown[]) => Promise<void> }, 'guardSuccessfulContext')
      .mockRejectedValue(guardFailure);
    vi.stubGlobal('fetch', vi.fn(async () => sse(framesDelta('G07 guard'))));
    await expect(collect(guardProvider)).rejects.toBe(guardFailure);
    const guardRows = [...rowsByRequest(await readRows(guardHarness.fs)).values()][0]!;
    expect(payloadOf(findKind(guardRows, 'request_closed')!)).toMatchObject({
      outcome: 'failed', cleanupStatus: 'complete', sdkEndKind: 'done',
    });
    expect(guardRows.filter(row => col(row, 'kind') === 'done')).toHaveLength(1);
    expect(guardRows.filter(row => col(row, 'kind') === 'request_closed')).toHaveLength(1);
  });

  it.each(['openai', 'openai-responses', 'anthropic'] as const)('[P2321-G06] %s consumer.return aborts and drains real SDK production before request close', async protocol => {
    const frameCount = protocol === 'openai' ? 1 : protocol === 'anthropic' ? 3 : 4;
    const prefix = `${textWire(protocol, `G06 ${protocol}`).split('\n\n').slice(0, frameCount).join('\n\n')}\n\n`;
    let sourceController!: ReadableStreamDefaultController<Uint8Array>;
    let signal: AbortSignal | undefined;
    let aborted = false;
    let sourceErrors = 0;
    let enqueues = 0;
    let abortObserved!: () => void;
    const abortBarrier = new Promise<void>(resolve => { abortObserved = resolve; });
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          sourceController = controller;
          controller.enqueue(new TextEncoder().encode(prefix));
          enqueues += 1;
        },
        pull() { /* hold the response open until the fetch signal aborts */ },
      }, { highWaterMark: 0 });
      signal?.addEventListener('abort', () => {
        aborted = true;
        sourceErrors += 1;
        sourceController.error(signal!.reason);
        abortObserved();
      }, { once: true });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const h = harness();
    const provider = providerFor(h.create, 'https://sdk.test/v1', 'sk-test-key', protocol);

    const iterator = provider.stream({ messages: [{ role: 'user', content: 'hi' }] });
    const first = await iterator.next();
    expect(first).toEqual({ done: false, value: { type: 'text_delta', delta: `G06 ${protocol}` } });
    if (process.env.CHESTNUT2321_REVERSE_G3_CONTROLLED_STOP === '1') {
      // Reverse-only deadlock guard: with production abort removed, end the
      // source on a deterministic macrotask so the original abort assertion is
      // reached instead of the test timing out inside iterator.return().
      setImmediate(() => {
        if (aborted) return;
        sourceErrors += 1;
        sourceController.error(new DOMException('G3 controlled source stop', 'AbortError'));
        abortObserved();
      });
    }
    await iterator.return?.(undefined);
    await abortBarrier;

    expect(aborted).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(sourceErrors).toBe(1);
    expect(enqueues).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestRows = [...rowsByRequest(await readRows(h.fs)).values()][0]!;
    expect(requestRows.filter(row => col(row, 'kind') === 'sdk_stop_requested')).toHaveLength(1);
    const cleanup = requestRows.filter(row => col(row, 'kind') === 'sdk_event_observed' && payloadOf(row).phase === 'cleanup');
    expect(cleanup.length).toBeGreaterThan(0);
    expect(cleanup.some(row => payloadOf(row).eventType === 'error')).toBe(true);
    const sdkClosed = findKind(requestRows, 'sdk_closed')!;
    const requestClosed = findKind(requestRows, 'request_closed')!;
    expect(Number(col(sdkClosed, 'evidence_seq'))).toBeLessThan(Number(col(requestClosed, 'evidence_seq')));
    expect(payloadOf(requestClosed)).toMatchObject({
      outcome: 'consumer_closed', cleanupStatus: 'complete', sdkEndKind: 'error',
    });
    expect(requestRows.filter(row => col(row, 'kind') === 'chunk')).toHaveLength(1);
    expect(requestRows.filter(row => col(row, 'kind') === 'request_closed')).toHaveLength(1);
  });

  it('[P2321-G08] natural SDK exhaustion does not abort and closes exactly once with complete cleanup', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: { signal?: AbortSignal }) => {
      signal = init?.signal;
      return sse(framesDelta(DELTA_TEXT));
    }));
    const h = harness();
    const provider = providerFor(h.create);

    const chunks = await collect(provider);
    expect(chunks).toContainEqual({ type: 'text_delta', delta: DELTA_TEXT });
    expect(signal?.aborted).toBe(false);
    const requestRows = [...rowsByRequest(await readRows(h.fs)).values()][0]!;
    expect(requestRows.filter(row => col(row, 'kind') === 'sdk_stop_requested')).toHaveLength(0);
    expect(requestRows.filter(row => col(row, 'kind') === 'request_closed')).toHaveLength(1);
    expect(payloadOf(findKind(requestRows, 'request_closed')!)).toMatchObject({
      outcome: 'completed', cleanupStatus: 'complete', sdkEndKind: 'done', sdkTerminal: true,
    });
    expect(payloadOf(findKind(requestRows, 'sdk_closed')!)).toMatchObject({ cleanupStatus: 'complete', sdkEndKind: 'done' });
  });

  it.each(['openai', 'openai-responses', 'anthropic'] as const)('[P2321-F02] %s preserves the response token in SDK, adapter and HTTP evidence', async protocol => {
    const token = `sk-f02-${protocol}-synthetic`;
    const source = textWire(protocol, `response body ${token}`);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(source, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const h = harness();
    const provider = providerFor(h.create, 'https://sdk.test/v1', token, protocol);

    const response = await provider.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([{ type: 'text', text: `response body ${token}` }]);

    const requestRows = [...rowsByRequest(await readRows(h.fs)).values()][0]!;
    const done = findKind(requestRows, 'done')!;
    const callResult = findKind(requestRows, 'call_result')!;
    expect(textOfSdkDone(done)).toBe(`response body ${token}`);
    expect(col(done, 'payload')).toContain(token);
    expect(col(done, 'payload')).toContain('response-verbatim-v1');
    expect(payloadOf(callResult).content).toEqual([{ type: 'text', text: `response body ${token}` }]);
    expect(col(callResult, 'payload')).toContain(token);
    const body = Buffer.concat(requestRows
      .filter(row => col(row, 'kind') === 'body_chunk')
      .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
    expect(body).toEqual(Buffer.from(source, 'utf8'));
  });

  it('[P2321-F04] throwing sink diagnostics exclude the token while pending response rows keep it verbatim', async () => {
    const token = 'sk-f04-synthetic-token';
    const text = `pending response ${token}`;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const h = harness({ write(_event: string, ...cols: string[]): void {
      const kind = cols.find(column => column.startsWith('kind='))?.slice('kind='.length);
      throw new Error(kind === 'done' || kind === 'call_result' ? `sink rejected ${token}` : 'sink rejected before authentication resolution');
    } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(textWire('openai-responses', text), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const provider = providerFor(h.create, 'https://sdk.test/v1', token);

    const response = await provider.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([{ type: 'text', text }]);
    const writes = stderr.mock.calls.map(call => String(call[0])).join('');
    const diagnosticLines = writes.split('\n').filter(line => line.includes('error={"$encoding"'));
    expect(diagnosticLines.length).toBeGreaterThan(0);
    expect(diagnosticLines.every(line => !line.includes(token))).toBe(true);
    const pendingLines = writes.split('\n').filter(line => line.startsWith('[pending-row] '));
    const pendingDone = pendingLines.find(line => line.split('\t').includes('kind=done'))!;
    const pendingResult = pendingLines.find(line => line.split('\t').includes('kind=call_result'))!;
    expect(pendingDone).toContain(token);
    expect(pendingResult).toContain(token);
    expect(pendingResult).toContain('response-verbatim-v1');
  });

  it('[P2321-E09] real SDK success and 401 keep provider outcomes and complete pending rows across healthy and throwing sinks', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const successText = 'E09 provider success';

    for (const scenario of ['success', 'auth'] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => scenario === 'success'
        ? sse(framesDelta(successText))
        : new Response(JSON.stringify({ error: { message: 'E09 invalid key' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })));

      const healthy = harness();
      const healthyProvider = providerFor(healthy.create);
      const healthyOutcome = await healthyProvider.call({ messages: [{ role: 'user', content: 'hi' }] })
        .then(value => ({ value, error: undefined }), error => ({ value: undefined, error: error as unknown }));
      const healthyRows = [...rowsByRequest(await readRows(healthy.fs)).values()][0]!;

      stderr.mockClear();
      const broken = harness({ write(): void { throw new Error('E09 sink rejected'); } });
      const brokenProvider = providerFor(broken.create);
      const brokenOutcome = await brokenProvider.call({ messages: [{ role: 'user', content: 'hi' }] })
        .then(value => ({ value, error: undefined }), error => ({ value: undefined, error: error as unknown }));

      const written = stderr.mock.calls.map(call => String(call[0])).join('');
      const pendingRows = written.split('\n')
        .filter(line => line.startsWith('[pending-row] '))
        .map(line => line.slice('[pending-row] '.length));
      expect(pendingRows.length).toBeGreaterThan(0);
      expect(written).toContain('E09 sink rejected');
      const pendingOf = (kind: string): { raw: string; value: Record<string, unknown> } => {
        const raw = pendingRows.find(row => row.split('\t').includes(`kind=${kind}`));
        expect(raw).toBeDefined();
        const columns = raw!.split('\t');
        expect(columns[0]).toBe('llm_response_evidence');
        for (const name of ['schema', 'request', 'provider', 'model', 'api', 'evidence_seq', 'layer', 'kind', 'payload_encoding', 'payload']) {
          expect(columns.some(column => column.startsWith(`${name}=`))).toBe(true);
        }
        return { raw: raw!, value: payloadOf({ cols: columns } as AuditRecord) };
      };

      if (scenario === 'success') {
        expect(healthyOutcome.error).toBeUndefined();
        expect(brokenOutcome.error).toBeUndefined();
        expect(brokenOutcome.value).toEqual(healthyOutcome.value);
        expect(brokenOutcome.value?.content).toEqual([{ type: 'text', text: successText }]);
        const pendingDone = pendingOf('done');
        expect(textOfSdkDone({ cols: pendingDone.raw.split('\t') } as AuditRecord)).toBe(successText);
        expect(pendingDone.value).toMatchObject({ type: 'done', reason: 'stop' });
        expect(textOfSdkDone(findKind(healthyRows, 'done')!)).toBe(successText);
      } else {
        expect(healthyOutcome.error).toBeInstanceOf(LLMAuthError);
        expect(brokenOutcome.error).toBeInstanceOf(LLMAuthError);
        expect((brokenOutcome.error as Error).name).toBe((healthyOutcome.error as Error).name);
        const pendingThrown = pendingOf('thrown_error');
        expect(JSON.stringify(pendingThrown.value.capture)).toContain('401');
        expect(findKind(healthyRows, 'thrown_error')).toBeDefined();
      }
    }
  });

  it('R02 guard: an SDK throw before any event still records not-started lifecycle evidence', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));
    const h = harness();
    const provider = providerFor(h.create);

    await expect(provider.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMError);

    const rows = await readRows(h.fs);
    const requestRows = [...rowsByRequest(rows).values()][0]!;
    const begin = findKind(requestRows, 'begin')!;
    expect(payloadOf(begin).mode).toBe('call');
    const close = findKind(requestRows, 'request_closed')!;
    expect(payloadOf(close)).toMatchObject({ outcome: 'failed', sdkTerminal: false });
  });
});
