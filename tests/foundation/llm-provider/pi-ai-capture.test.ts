import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCapturingFetch,
  type HttpErrorCapture,
} from '../../../src/foundation/llm-provider/pi-ai-capture.js';
import { createRequestEvidence, type RequestEvidence } from '../../../src/foundation/llm-provider/response-evidence.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('createCapturingFetch', () => {
  it('captures non-2xx status, retry-after and body without replacing the response', async () => {
    const original = new Response('provider error', {
      status: 400,
      headers: { 'retry-after': '3' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original));
    const capture: HttpErrorCapture = {};

    const response = await createCapturingFetch(capture)('https://provider.test', {});

    expect(response).toBe(original);
    expect(capture).toEqual({ status: 400, retryAfter: '3', body: 'provider error' });
  });

  it('distinguishes an absent body from a body-read failure', async () => {
    const original = new Response(null, { status: 400 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original));
    const capture: HttpErrorCapture = {};

    const response = await createCapturingFetch(capture)('https://provider.test', {});

    expect(response).toBe(original);
    expect(capture).toEqual({ status: 400, retryAfter: null, body: '' });
    expect(capture.bodyReadError).toBeUndefined();
  });

  it('preserves clone text rejection and returns the original response', async () => {
    const bodyReadError = new Error('body stream failed');
    const original = new Response(null, { status: 400 });
    vi.spyOn(original, 'clone').mockReturnValue({
      text: vi.fn().mockRejectedValue(bodyReadError),
    } as unknown as Response);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original));
    const capture: HttpErrorCapture = {};

    const response = await createCapturingFetch(capture)('https://provider.test', {});

    expect(response).toBe(original);
    expect(capture).toMatchObject({ status: 400, bodyReadError });
    expect(capture.body).toBeUndefined();
    expect(capture.networkError).toBeUndefined();
  });

  it('preserves clone rejection as body-read evidence', async () => {
    const bodyReadError = new Error('clone failed');
    const original = new Response(null, { status: 500 });
    vi.spyOn(original, 'clone').mockImplementation(() => {
      throw bodyReadError;
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original));
    const capture: HttpErrorCapture = {};

    const response = await createCapturingFetch(capture)('https://provider.test', {});

    expect(response).toBe(original);
    expect(capture).toMatchObject({ status: 500, bodyReadError });
    expect(capture.networkError).toBeUndefined();
  });

  it('does not clone a successful response', async () => {
    const original = new Response('ok', { status: 200 });
    const clone = vi.spyOn(original, 'clone');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original));
    const capture: HttpErrorCapture = {};

    const response = await createCapturingFetch(capture)('https://provider.test', {});

    expect(response).toBe(original);
    expect(clone).not.toHaveBeenCalled();
    expect(capture).toEqual({});
  });

  it('records only networkError and rethrows fetch rejection', async () => {
    const networkError = new Error('socket failed');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(networkError));
    const capture: HttpErrorCapture = {};

    await expect(createCapturingFetch(capture)('https://provider.test', {}))
      .rejects.toBe(networkError);
    expect(capture).toEqual({ networkError });
  });
});


function evidenceFixture(): { evidence: RequestEvidence; rows: Array<{ event: string; cols: string[] }> } {
  const rows: Array<{ event: string; cols: string[] }> = [];
  const evidence = createRequestEvidence({
    write(event: string, ...cols: string[]): void {
      rows.push({ event, cols });
    },
  }, {
    requestId: 'req-capture',
    provider: 'capture-provider',
    model: 'capture-model',
    api: 'openai-responses',
  });
  return { evidence, rows };
}

function rowsOf(rows: Array<{ event: string; cols: string[] }>, kind: string) {
  return rows.filter(row => row.cols.some(col => col === `kind=${kind}`));
}

function payloadOf(row: { cols: string[] }): Record<string, unknown> {
  const raw = row.cols.find(col => col.startsWith('payload='))!.slice('payload='.length);
  return (JSON.parse(raw) as { value: Record<string, unknown> }).value;
}

describe('createCapturingFetch — Phase 2321 transport bytes', () => {
  it('wraps before cloning a non-2xx body so classification and transport share one upstream read', async () => {
    const body = 'provider error body with UTF-8 中文';
    const original = new Response(body, {
      status: 400,
      headers: { 'retry-after': '3', 'content-type': 'text/plain' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original));
    const { evidence, rows } = evidenceFixture();
    const capture: HttpErrorCapture = {};

    const response = await createCapturingFetch(capture, evidence)('https://provider.test', {});

    expect(response.status).toBe(400);
    expect(capture).toEqual({ status: 400, retryAfter: '3', body });
    expect(Buffer.concat(rowsOf(rows, 'body_chunk').map(row => Buffer.from(String(payloadOf(row).base64), 'base64'))))
      .toEqual(Buffer.from(body));
    expect(rowsOf(rows, 'body_eof')).toHaveLength(1);
    expect(evidence.facts().transport).toMatchObject({ state: 'observed_eof', bytes: Buffer.byteLength(body) });
  });

  it('records one exchange_seq per actual fetch under the same request', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('first', { status: 200 }))
      .mockResolvedValueOnce(new Response('second', { status: 200 })));
    const { evidence, rows } = evidenceFixture();
    const capturingFetch = createCapturingFetch({}, evidence);

    const first = await capturingFetch('https://provider.test/one', {});
    const second = await capturingFetch('https://provider.test/two', {});
    expect(await first.text()).toBe('first');
    expect(await second.text()).toBe('second');

    const sequences = rowsOf(rows, 'response').map(row => payloadOf(row).exchange_seq);
    expect(sequences).toEqual([1, 2]);
    const chunkSequences = rowsOf(rows, 'body_chunk').map(row => payloadOf(row).exchange_seq);
    expect(new Set(chunkSequences)).toEqual(new Set([1, 2]));
    expect(evidence.facts().exchanges).toBe(2);
  });

  it('records fetch rejection as fetch_failed and rethrows the same error', async () => {
    const failure = new Error('socket failed', { cause: new Error('dns') });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure));
    const { evidence, rows } = evidenceFixture();
    const capture: HttpErrorCapture = {};

    await expect(createCapturingFetch(capture, evidence)('https://provider.test', {}))
      .rejects.toBe(failure);

    expect(capture).toEqual({ networkError: failure });
    expect(rowsOf(rows, 'fetch_error')).toHaveLength(1);
    expect(payloadOf(rowsOf(rows, 'fetch_error')[0]!).exchange_seq).toBe(1);
    expect(evidence.facts().transport).toMatchObject({ state: 'fetch_failed', exchangeSeq: 1 });
  });

  it('still does not clone a successful response when observing bytes', async () => {
    const original = new Response('ok', { status: 200 });
    const clone = vi.spyOn(original, 'clone');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original));
    const { evidence } = evidenceFixture();

    const response = await createCapturingFetch({}, evidence)('https://provider.test', {});

    expect(await response.text()).toBe('ok');
    expect(clone).not.toHaveBeenCalled();
  });
});
