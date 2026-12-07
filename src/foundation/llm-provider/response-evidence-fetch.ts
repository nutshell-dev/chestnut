/**
 * @module L1.LLMProvider.ResponseEvidenceFetch
 *
 * Demand-driven response body observation (Phase 2321 Step C).
 *
 * The observer wraps `Response.body` only. Each `pull` reads the original reader
 * once, copies the exact `Uint8Array` view into base64 evidence, then enqueues the
 * same bytes. It never pre-reads the body, never clones a successful response and
 * never decodes text: unknown SSE frames, non-JSON bytes and split UTF-8 are
 * retained exactly as read.
 *
 * Terminal outcomes are distinct: EOF, cancel (with the original reason), read
 * failure (same Error object) and a missing body. Authentication-related response
 * headers are excluded under the visible `response-header-policy-v1`; request
 * headers/credentials are never handed to this observer.
 */

import type { RequestEvidence } from './response-evidence.js';

export const RESPONSE_HEADER_POLICY = 'response-header-policy-v1';
const EXCLUDED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
]);

interface HeaderEvidence {
  headers: Array<[string, string]>;
  excluded: string[];
  policy: string;
}

/** Copy visible response headers while removing credential-bearing values. */
export function observeResponseHeaders(headers: Headers): HeaderEvidence {
  const visible: Array<[string, string]> = [];
  const excluded: string[] = [];
  for (const [name, value] of headers.entries()) {
    const normalized = name.toLowerCase();
    if (EXCLUDED_RESPONSE_HEADERS.has(normalized)) {
      excluded.push(normalized);
      continue;
    }
    visible.push([name, value]);
  }
  return { headers: visible, excluded, policy: RESPONSE_HEADER_POLICY };
}

export interface ResponseObservation {
  response: Response;
  bodyObserved: boolean;
}

function finishTransport(
  evidence: RequestEvidence,
  state: 'observed_eof' | 'cancelled' | 'read_failed',
  exchangeSeq: number,
  bytes: number,
  chunks: number,
  reason?: string,
): void {
  evidence.noteTransport(state, {
    exchangeSeq,
    bytes,
    chunks,
    ...(reason !== undefined ? { reason } : {}),
  });
}

/**
 * Observe one actual fetch response. Returns either the original response (no
 * body) or a response with an observed body stream. Any wrapping failure is
 * recorded and the original response is returned unchanged so evidence never
 * becomes a provider/network failure.
 */
export async function observeResponseBody(
  response: Response,
  evidence: RequestEvidence,
  exchangeSeq: number,
): Promise<Response> {
  const headerEvidence = observeResponseHeaders(response.headers);
  evidence.record('transport', 'response', {
    exchange_seq: exchangeSeq,
    status: response.status,
    statusText: response.statusText,
    url: response.url,
    redirected: response.redirected,
    type: response.type,
    header_policy: headerEvidence.policy,
    headers: headerEvidence.headers,
    excluded_headers: headerEvidence.excluded,
    excluded_count: headerEvidence.excluded.length,
  });

  if (response.body === null) {
    evidence.record('transport', 'body_absent', { exchange_seq: exchangeSeq });
    finishTransport(evidence, 'observed_eof', exchangeSeq, 0, 0, 'body_absent');
    return response;
  }

  evidence.noteTransport('observed', { exchangeSeq });
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch (error) {
    // silent: wrapping failure is retained as transport/wrap_error and the original response is returned.
    evidence.record('transport', 'wrap_error', { exchange_seq: exchangeSeq, stage: 'get_reader', error });
    evidence.noteTransport('read_failed', { exchangeSeq, reason: 'get_reader_failed' });
    return response;
  }

  let finished = false;
  let cancelled = false;
  let armed = false;
  let abandoned = false;
  let released = false;
  let bytes = 0;
  let chunks = 0;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      reader.releaseLock();
    } catch (error) {
      // silent: release failure is retained as an explicit evidence fact below.
      evidence.record('transport', 'release_error', { exchange_seq: exchangeSeq, error });
    }
  };

  const observed = new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      if (!armed) {
        if (abandoned) controller.close();
        return;
      }
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (error) {
        if (cancelled) {
          evidence.record('transport', 'body_read_error_after_cancel', {
            exchange_seq: exchangeSeq,
            error,
            bytes,
            chunks,
          });
          return;
        }
        if (finished) return;
        finished = true;
        evidence.record('transport', 'body_read_error', {
          exchange_seq: exchangeSeq,
          error,
          bytes,
          chunks,
        });
        finishTransport(evidence, 'read_failed', exchangeSeq, bytes, chunks, 'body_read_error');
        release();
        controller.error(error);
        return;
      }
      if (cancelled) {
        if (!next.done) {
          const source = next.value;
          const copy = new Uint8Array(source);
          bytes += copy.byteLength;
          chunks += 1;
          evidence.recordResponse('transport', 'body_chunk', {
            exchange_seq: exchangeSeq,
            chunk_seq: chunks,
            bytes: copy.byteLength,
            base64: Buffer.from(copy).toString('base64'),
            delivery: 'not_delivered_after_cancel',
          });
        }
        return;
      }
      if (finished) return;
      if (next.done) {
        finished = true;
        evidence.record('transport', 'body_eof', { exchange_seq: exchangeSeq, bytes, chunks });
        finishTransport(evidence, 'observed_eof', exchangeSeq, bytes, chunks);
        release();
        controller.close();
        return;
      }
      const source = next.value;
      const copy = new Uint8Array(source);
      bytes += copy.byteLength;
      chunks += 1;
      evidence.recordResponse('transport', 'body_chunk', {
        exchange_seq: exchangeSeq,
        chunk_seq: chunks,
        bytes: copy.byteLength,
        base64: Buffer.from(copy).toString('base64'),
      });
      try {
        controller.enqueue(copy);
      } catch (error) {
        finished = true;
        evidence.record('transport', 'body_enqueue_error', {
          exchange_seq: exchangeSeq,
          stage: 'enqueue',
          error,
          bytes,
          chunks,
        });
        finishTransport(evidence, 'read_failed', exchangeSeq, bytes, chunks, 'body_enqueue_error');
        try {
          await reader.cancel(error);
        } catch (cancelError) {
          // silent: the secondary cancel failure is retained; the enqueue error remains primary.
          evidence.record('transport', 'body_cancel_failed', {
            exchange_seq: exchangeSeq,
            stage: 'enqueue_error',
            error: cancelError,
          });
        } finally {
          release();
        }
        throw error;
      }
    },
    async cancel(reason): Promise<void> {
      if (finished || abandoned) return;
      finished = true;
      cancelled = true;
      evidence.record('transport', 'body_cancel', {
        exchange_seq: exchangeSeq,
        reason,
        bytes,
        chunks,
      });
      finishTransport(evidence, 'cancelled', exchangeSeq, bytes, chunks, 'body_cancel');
      try {
        await reader.cancel(reason);
      } catch (error) {
        evidence.record('transport', 'body_cancel_failed', { exchange_seq: exchangeSeq, error });
        throw error;
      } finally {
        release();
      }
    },
  }, { highWaterMark: 0 });

  try {
    const wrapped = new Response(observed, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
    Object.defineProperties(wrapped, {
      url: { value: response.url, enumerable: true },
      redirected: { value: response.redirected, enumerable: true },
      type: { value: response.type, enumerable: true },
    });
    armed = true;
    return wrapped;
  } catch (error) {
    // silent: wrapping failure is audited and the original response remains usable.
    abandoned = true;
    evidence.record('transport', 'wrap_error', { exchange_seq: exchangeSeq, stage: 'constructor', error });
    evidence.noteTransport('read_failed', { exchangeSeq, reason: 'wrap_constructor_failed' });
    // The caller receives the original response: release our reader lock without
    // cancelling or otherwise changing the source body.
    release();
    return response;
  }
}
