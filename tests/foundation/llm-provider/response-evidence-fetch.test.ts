import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRequestEvidence,
  type RequestEvidence,
} from '../../../src/foundation/llm-provider/response-evidence.js';
import {
  observeResponseBody,
  observeResponseHeaders,
  RESPONSE_HEADER_POLICY,
} from '../../../src/foundation/llm-provider/response-evidence-fetch.js';
import { piAiFetchCapability } from '../../../src/foundation/llm-provider/pi-ai-capture.js';
import type { AuditSink } from '../../../src/foundation/llm-provider/types.js';
import { expectBuffersEqual } from '../../helpers/buffer-assert.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Row {
  event: string;
  cols: string[];
}

function fixture() {
  const rows: Row[] = [];
  const sink: AuditSink = {
    write(event: string, ...cols: string[]): void {
      rows.push({ event, cols });
    },
  };
  const evidence: RequestEvidence = createRequestEvidence(sink, {
    requestId: 'req-fetch',
    provider: 'fetch-provider',
    model: 'fetch-model',
    api: 'openai-responses',
  });
  return { rows, evidence };
}

function col(row: Row, name: string): string | undefined {
  return row.cols.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function payload(row: Row): Record<string, unknown> {
  const parsed = JSON.parse(col(row, 'payload')!) as { value: Record<string, unknown> };
  return parsed.value;
}

function kind(rows: Row[], name: string): Row[] {
  return rows.filter(row => col(row, 'kind') === name);
}

function decodeChunks(rows: Row[]): Buffer {
  return Buffer.concat(kind(rows, 'body_chunk').map(row => {
    const data = payload(row);
    return Buffer.from(String(data.base64), 'base64');
  }));
}

function byteStream(bytes: Uint8Array, onPull?: () => void): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.();
      if (index >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(index, index + 1));
      index += 1;
    },
  }, { highWaterMark: 0 });
}

function responseWithStream(stream: ReadableStream<Uint8Array>): Response {
  const response = new Response(stream, {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'text/event-stream', 'x-visible': 'yes' },
  });
  Object.defineProperties(response, {
    url: { value: 'https://provider.test/v1/responses', enumerable: true },
    redirected: { value: true, enumerable: true },
    type: { value: 'basic', enumerable: true },
  });
  return response;
}

describe('Step C response body observation', () => {
  it('reconstructs byte-exact UTF-8 split one byte per chunk and preserves Response identity fields', async () => {
    const source = Buffer.from('汉字🌰\nsecond line', 'utf8');
    const { rows, evidence } = fixture();
    const original = responseWithStream(byteStream(source));
    evidence.noteExchange(1);
    const observed = await observeResponseBody(original, evidence, 1);

    expect(observed).not.toBe(original);
    expect(observed.status).toBe(200);
    expect(observed.statusText).toBe('OK');
    expect(observed.url).toBe('https://provider.test/v1/responses');
    expect(observed.redirected).toBe(true);
    expect(observed.type).toBe('basic');
    expect(observed.headers.get('x-visible')).toBe('yes');
    expect(await observed.text()).toBe(source.toString('utf8'));

    expectBuffersEqual(decodeChunks(rows), source);
    expect(kind(rows, 'body_eof')).toHaveLength(1);
    const facts = evidence.facts();
    expect(facts.transport).toMatchObject({ state: 'observed_eof', bytes: source.length, chunks: source.length });
    expect(facts.exchanges).toBe(1);
  });

  it('retains binary and non-JSON bytes without text decoding', async () => {
    const source = Buffer.from([0, 255, 1, 254, 0x7b, 0x22, 0x00, 0x80]);
    const { rows, evidence } = fixture();
    const observed = await observeResponseBody(responseWithStream(byteStream(source)), evidence, 1);

    expectBuffersEqual(Buffer.from(await observed.arrayBuffer()), source);
    expectBuffersEqual(decodeChunks(rows), source);
    expectBuffersEqual(Buffer.concat(kind(rows, 'body_chunk').map(row => Buffer.from(String(payload(row).base64), 'base64'))), source);
  });

  it('[P2321-F03] preserves a token and UTF-8 characters split across HTTP chunks byte for byte', async () => {
    const token = 'sk-f03-split-token';
    const source = Buffer.from(`prefix 汉${token} 中文 suffix`, 'utf8');
    const cuts = [source.indexOf(Buffer.from('汉')) + 1, source.indexOf(Buffer.from(token)) + 4].sort((a, b) => a - b);
    const parts = [source.subarray(0, cuts[0]), source.subarray(cuts[0], cuts[1]), source.subarray(cuts[1])];
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index === parts.length) controller.close();
        else controller.enqueue(parts[index++]);
      },
    }, { highWaterMark: 0 });
    const { rows, evidence } = fixture();
    evidence.setSecret(token);
    const observed = await observeResponseBody(responseWithStream(stream), evidence, 1);

    expectBuffersEqual(Buffer.from(await observed.arrayBuffer()), source);
    const chunks = kind(rows, 'body_chunk');
    expect(chunks.length).toBe(parts.length);
    expectBuffersEqual(decodeChunks(rows), source);
    expect(chunks.every(row => col(row, 'payload')!.includes('response-verbatim-v1'))).toBe(true);
    expect(chunks.every(row => (JSON.parse(col(row, 'payload')!) as { redactions: { total_count: number } }).redactions.total_count === 0)).toBe(true);
  });

  it('is demand driven: no source pull happens before the consumer reads', async () => {
    const source = Buffer.from('demand');
    let pulls = 0;
    const { evidence } = fixture();
    const observed = await observeResponseBody(responseWithStream(byteStream(source, () => { pulls += 1; })), evidence, 1);

    expect(pulls).toBe(0);
    const reader = observed.body!.getReader();
    expect(pulls).toBe(0);
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(pulls).toBe(1);
    await reader.cancel('test done');
  });

  it('[P2321-G02] cancel success preserves one terminal and releases the original body lock', async () => {
    const reason = { kind: 'consumer_done' };
    const cancelled: unknown[] = [];
    const stream = new ReadableStream<Uint8Array>({
      pull() { /* never produces: cancellation must be the only terminal path */ },
      cancel(value) { cancelled.push(value); },
    }, { highWaterMark: 0 });
    const { rows, evidence } = fixture();
    const original = responseWithStream(stream);
    const observed = await observeResponseBody(original, evidence, 1);

    await observed.body!.cancel(reason);

    expect(cancelled).toEqual([reason]);
    expect(kind(rows, 'body_cancel')).toHaveLength(1);
    expect(payload(kind(rows, 'body_cancel')[0]!).reason).toEqual({ kind: 'consumer_done' });
    expect(kind(rows, 'body_eof')).toHaveLength(0);
    expect(kind(rows, 'body_read_error')).toHaveLength(0);
    expect(evidence.facts().transport.state).toBe('cancelled');
    expect(original.body!.locked).toBe(false);
    expect(kind(rows, 'body_cancel')).toHaveLength(1);
  });

  it('[P2321-G02] read error keeps one terminal and releases the original body lock', async () => {
    const cause = new Error('socket reset');
    const error = new Error('body read failed', { cause });
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(error); },
    }, { highWaterMark: 0 });
    const { rows, evidence } = fixture();
    const original = responseWithStream(stream);
    const observed = await observeResponseBody(original, evidence, 1);

    await expect(observed.text()).rejects.toBe(error);

    const failure = kind(rows, 'body_read_error');
    expect(failure).toHaveLength(1);
    const encoded = payload(failure[0]!).error as Record<string, unknown>;
    expect(encoded.message).toBe('body read failed');
    expect((encoded.cause as Record<string, unknown>).message).toBe('socket reset');
    expect(kind(rows, 'body_eof')).toHaveLength(0);
    expect(evidence.facts().transport.state).toBe('read_failed');
    expect(original.body!.locked).toBe(false);
    expect(kind(rows, 'body_read_error')).toHaveLength(1);
  });

  it('[P2321-G02] no body preserves one EOF fact without acquiring a reader', async () => {
    const { rows, evidence } = fixture();
    const original = new Response(null, { status: 204 });
    const observed = await observeResponseBody(original, evidence, 3);

    expect(observed).toBe(original);
    expect(kind(rows, 'body_absent')).toHaveLength(1);
    expect(evidence.facts().transport).toMatchObject({ state: 'observed_eof', bytes: 0, chunks: 0, reason: 'body_absent' });
  });

  it('[P2321-G01] wrapped cancel rejects with the exact source error and preserves reason and count', async () => {
    const reason = { kind: 'g01_cancel' };
    const failure = new Error('G01 source cancel rejected');
    const makeResponse = (cancelled: unknown[]): Response => responseWithStream(new ReadableStream<Uint8Array>({
      pull() { /* cancellation is the only terminal path */ },
      cancel(value) { cancelled.push(value); throw failure; },
    }, { highWaterMark: 0 }));
    const unwrappedCancelled: unknown[] = [];
    const unwrapped = makeResponse(unwrappedCancelled);
    await expect(unwrapped.body!.cancel(reason)).rejects.toBe(failure);

    const wrappedCancelled: unknown[] = [];
    const { rows, evidence } = fixture();
    const original = makeResponse(wrappedCancelled);
    const observed = await observeResponseBody(original, evidence, 1);
    await expect(observed.body!.cancel(reason)).rejects.toBe(failure);

    expect(unwrappedCancelled).toEqual([reason]);
    expect(wrappedCancelled).toEqual([reason]);
    expect(kind(rows, 'body_cancel_failed')).toHaveLength(1);
    expect(payload(kind(rows, 'body_cancel_failed')[0]!).error).toMatchObject({ message: failure.message });
    expect(kind(rows, 'body_eof')).toHaveLength(0);
    expect(original.body!.locked).toBe(false);
  });

  it('[P2321-G03] wrapper construction failure returns the readable original response without cancelling it', async () => {
    const source = Buffer.from('G03 original body remains readable');
    let cancels = 0;
    const original = responseWithStream(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(source); controller.close(); },
      cancel() { cancels += 1; },
    }));
    const { rows, evidence } = fixture();
    const failure = new Error('G03 Response constructor failed');
    vi.stubGlobal('Response', class { constructor() { throw failure; } });

    const observed = await observeResponseBody(original, evidence, 1);
    expect(observed).toBe(original);
    expect(cancels).toBe(0);
    expect(original.body!.locked).toBe(false);
    expect(await original.text()).toBe(source.toString('utf8'));
    expect(kind(rows, 'wrap_error')).toHaveLength(1);
    expect(payload(kind(rows, 'wrap_error')[0]!).error).toMatchObject({ message: failure.message });
  });

  it('[P2321-G04] late read results after cancel are recorded without EOF, redelivery or duplicate release', async () => {
    for (const outcome of ['bytes', 'done', 'error'] as const) {
      const { rows, evidence } = fixture();
      const original = responseWithStream(byteStream(Buffer.from('unused')));
      let settle!: (result: { done: false; value: Uint8Array } | { done: true; value?: undefined }) => void;
      let fail!: (error: Error) => void;
      const readPromise = new Promise<{ done: false; value: Uint8Array } | { done: true; value?: undefined }>((resolve, reject) => {
        settle = resolve;
        fail = reject;
      });
      const lateBytes = new TextEncoder().encode(`late-${outcome}`);
      const lateError = new Error(`G04 late ${outcome}`);
      const fakeReader = {
        read: vi.fn(() => readPromise),
        cancel: vi.fn(async () => undefined),
        releaseLock: vi.fn(),
      };
      Object.defineProperty(original.body, 'getReader', { value: () => fakeReader });
      const observed = await observeResponseBody(original, evidence, 1);
      const consumer = observed.body!.getReader();
      const pending = consumer.read();
      await vi.waitFor(() => expect(fakeReader.read).toHaveBeenCalledTimes(1));
      await consumer.cancel('G04 cancel');
      await pending;

      if (outcome === 'bytes') settle({ done: false, value: lateBytes });
      else if (outcome === 'done') settle({ done: true });
      else fail(lateError);
      if (outcome === 'bytes') await vi.waitFor(() => expect(kind(rows, 'body_chunk')).toHaveLength(1));
      if (outcome === 'error') await vi.waitFor(() => expect(kind(rows, 'body_read_error_after_cancel')).toHaveLength(1));

      expect(fakeReader.cancel).toHaveBeenCalledTimes(1);
      expect(fakeReader.releaseLock).toHaveBeenCalledTimes(1);
      expect(kind(rows, 'body_cancel')).toHaveLength(1);
      expect(kind(rows, 'body_eof')).toHaveLength(0);
      if (outcome === 'bytes') {
        expect(payload(kind(rows, 'body_chunk')[0]!)).toMatchObject({
          base64: Buffer.from(lateBytes).toString('base64'),
          delivery: 'not_delivered_after_cancel',
        });
      } else expect(kind(rows, 'body_chunk')).toHaveLength(0);
    }
  });

  it('[P2321-G05] enqueue failure remains primary over source cancel failure and stops further reads', async () => {
    const primary = new Error('G05 enqueue failed');
    const secondary = new Error('G05 source cancel failed');
    const RealReadableStream = ReadableStream;
    vi.stubGlobal('ReadableStream', class extends RealReadableStream<Uint8Array> {
      constructor(source: { pull: (controller: { enqueue: (chunk: Uint8Array) => void }) => void }, strategy: { highWaterMark: number }) {
        super({
          pull: controller => source.pull({ enqueue: () => { throw primary; } }),
          cancel: reason => source.cancel?.(reason),
        } as UnderlyingByteSource, strategy);
      }
    });
    const original = responseWithStream(byteStream(Buffer.from('unused')));
    const fakeReader = {
      read: vi.fn(async () => ({ done: false as const, value: new TextEncoder().encode('first') })),
      cancel: vi.fn(async () => { throw secondary; }),
      releaseLock: vi.fn(),
    };
    Object.defineProperty(original.body, 'getReader', { value: () => fakeReader });
    const { rows, evidence } = fixture();
    const observed = await observeResponseBody(original, evidence, 1);

    await expect(observed.text()).rejects.toBe(primary);
    expect(fakeReader.read).toHaveBeenCalledTimes(1);
    expect(fakeReader.cancel).toHaveBeenCalledWith(primary);
    expect(fakeReader.releaseLock).toHaveBeenCalledTimes(1);
    expect(kind(rows, 'body_enqueue_error')).toHaveLength(1);
    expect(kind(rows, 'body_cancel_failed')).toHaveLength(1);
    expect(payload(kind(rows, 'body_cancel_failed')[0]!).error).toMatchObject({ message: secondary.message });
    expect(kind(rows, 'body_eof')).toHaveLength(0);
  });

  it('[P2321-F05] applies fixed response header exclusions without archiving request headers or exposing diagnostic credentials', async () => {
    const { rows, evidence } = fixture();
    const original = new Response('x', {
      status: 200,
      headers: {
        'x-visible': 'kept',
        authorization: 'Bearer secret-auth',
        'proxy-authorization': 'Basic secret-proxy',
        cookie: 'session=secret-cookie',
        'set-cookie': 'token=secret-set-cookie',
      },
    });
    await observeResponseBody(original, evidence, 1);

    const responseRow = kind(rows, 'response')[0]!;
    const raw = col(responseRow, 'payload')!;
    expect(raw).not.toContain('secret-auth');
    expect(raw).not.toContain('secret-proxy');
    expect(raw).not.toContain('secret-cookie');
    expect(raw).not.toContain('secret-set-cookie');
    expect(raw).toContain('x-visible');
    const data = payload(responseRow);
    expect(data.header_policy).toBe(RESPONSE_HEADER_POLICY);
    expect(data.excluded_headers).toEqual(expect.arrayContaining(['authorization', 'proxy-authorization', 'cookie', 'set-cookie']));
    expect(data.excluded_count).toBe(4);
    expect(raw).not.toContain('request');
    expect(raw).not.toContain('request-headers');

    evidence.setSecret('secret-diagnostic-token');
    evidence.record('lifecycle', 'diagnostic_error', {
      error: new Error('failed with secret-diagnostic-token'),
      authorization: 'request-secret-authorization',
      apiKey: 'request-secret-api-key',
    });
    const diagnosticRaw = col(kind(rows, 'diagnostic_error')[0]!, 'payload')!;
    expect(diagnosticRaw).not.toContain('secret-diagnostic-token');
    expect(diagnosticRaw).not.toContain('request-secret-authorization');
    expect(diagnosticRaw).not.toContain('request-secret-api-key');
  });

  it('keeps header filtering case-insensitive', () => {
    const observed = observeResponseHeaders(new Headers({
      Authorization: 'secret',
      Cookie: 'secret',
      'X-Keep': 'yes',
    }));
    expect(observed.headers).toEqual([['x-keep', 'yes']]);
    expect(observed.excluded).toEqual(['authorization', 'cookie']);
  });
});

describe('Step C fetch capability facts', () => {
  it('classifies supported, explicitly unsupported and unverified APIs', () => {
    expect(piAiFetchCapability('openai-responses')).toEqual({ kind: 'supported' });
    expect(piAiFetchCapability('openai-completions')).toEqual({ kind: 'supported' });
    expect(piAiFetchCapability('anthropic-messages')).toEqual({ kind: 'supported' });
    expect(piAiFetchCapability('google-generative-ai')).toEqual({ kind: 'unsupported', reason: 'sdk_fetch_not_supported' });
    expect(piAiFetchCapability('google-vertex')).toEqual({ kind: 'unsupported', reason: 'sdk_fetch_not_supported' });
    expect(piAiFetchCapability('bedrock-converse-stream')).toEqual({ kind: 'unsupported', reason: 'sdk_fetch_not_supported' });
    expect(piAiFetchCapability('future-api')).toEqual({ kind: 'unverified', reason: 'api_fetch_capability_unverified' });
  });
});
