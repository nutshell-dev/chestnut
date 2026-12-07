import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRequestEvidence,
  resetResponseEvidenceDiagnosticsForTest,
  RESPONSE_EVIDENCE_REDACTION_POLICY,
  type RequestEvidence,
} from '../../../src/foundation/llm-provider/response-evidence.js';
import type { AuditSink } from '../../../src/foundation/llm-provider/types.js';

interface CapturedRow {
  type: string;
  cols: string[];
}

function memorySink(): { rows: CapturedRow[]; sink: AuditSink } {
  const rows: CapturedRow[] = [];
  return {
    rows,
    sink: {
      write(event: string, ...details: string[]): void {
        rows.push({ type: event, cols: details });
      },
    },
  };
}

function evidenceFor(
  sink: AuditSink | undefined,
  provider = `test-${Math.random().toString(36).slice(2)}`,
): RequestEvidence {
  return createRequestEvidence(sink, {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    provider,
    model: 'configured-model',
    api: 'openai-responses',
  });
}

function col(row: CapturedRow, name: string): string | undefined {
  return row.cols.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function decoded(row: CapturedRow): {
  encoding: string;
  value: unknown;
  redactions: {
    policy: string;
    key_paths: string[];
    key_count: number;
    secret_paths: string[];
    secret_count: number;
    total_count: number;
  };
} {
  const raw = col(row, 'payload');
  expect(raw).toBeDefined();
  const parsed = JSON.parse(raw!) as {
    $encoding: string;
    value: unknown;
    redactions: {
      policy: string;
      key_paths: string[];
      key_count: number;
      secret_paths: string[];
      secret_count: number;
      total_count: number;
    };
  };
  return {
    encoding: parsed.$encoding,
    value: parsed.value,
    redactions: parsed.redactions,
  };
}

beforeEach(() => {
  resetResponseEvidenceDiagnosticsForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('response evidence tagged serialization', () => {
  it('preserves undefined, bigint, bytes, non-finite numbers, Error cause and cycles with explicit tags', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    const cause = new Error('root cause');
    const error = new Error('outer failure', { cause });
    Object.defineProperty(error, 'statusCode', { value: 503, enumerable: true });
    const payload: Record<string, unknown> = {
      plain: 'text',
      missing: undefined,
      big: 12345678901234567890n,
      bytes: new Uint8Array([0, 255, 1]),
      nan: Number.NaN,
      positiveInfinity: Number.POSITIVE_INFINITY,
      negativeInfinity: Number.NEGATIVE_INFINITY,
      error,
      fn: function namedFunction() { /* retained as a non-reconstructable fact */ },
    };
    payload.self = payload;

    evidence.record('lifecycle', 'tagged', payload);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe('llm_response_evidence');
    const body = decoded(rows[0]!);
    expect(body.encoding).toBe('tagged-json-v1');
    const value = body.value as Record<string, unknown>;
    expect(value.plain).toBe('text');
    expect(value.missing).toEqual({ $type: 'undefined' });
    expect(value.big).toEqual({ $type: 'bigint', value: '12345678901234567890' });
    expect(value.bytes).toEqual({ $type: 'bytes', encoding: 'base64', value: 'AP8B' });
    expect(value.nan).toEqual({ $type: 'number', value: 'NaN' });
    expect(value.positiveInfinity).toEqual({ $type: 'number', value: 'Infinity' });
    expect(value.negativeInfinity).toEqual({ $type: 'number', value: '-Infinity' });
    expect(value.fn).toEqual({ $type: 'function', name: 'namedFunction' });
    expect(value.self).toEqual({ $type: 'ref', path: '$' });
    const encodedError = value.error as Record<string, unknown>;
    expect(encodedError.$type).toBe('error');
    expect(encodedError.name).toBe('Error');
    expect(encodedError.message).toBe('outer failure');
    expect((encodedError.cause as Record<string, unknown>).message).toBe('root cause');
    expect((encodedError.fields as Record<string, unknown>).statusCode).toBe(503);
  });

  it('never invokes an own getter and records the descriptor fact', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    const getter = vi.fn(() => 'secret-value');
    const payload = {};
    Object.defineProperty(payload, 'computed', { get: getter, enumerable: true });

    evidence.record('lifecycle', 'getter', payload);

    expect(getter).not.toHaveBeenCalled();
    const value = decoded(rows[0]!).value as Record<string, unknown>;
    expect(value.computed).toEqual({ $type: 'accessor-not-evaluated', enumerable: true });
  });

  it('serializes immediately so a later partial mutation cannot rewrite the earlier row', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    const partial: { content: Array<{ text: string }> } = { content: [{ text: 'first' }] };

    evidence.record('sdk', 'text_delta', partial);
    partial.content.push({ text: 'second' });
    evidence.record('sdk', 'text_delta', partial);

    const first = JSON.stringify(decoded(rows[0]!).value);
    const second = JSON.stringify(decoded(rows[1]!).value);
    expect(first).toContain('first');
    expect(first).not.toContain('second');
    expect(second).toContain('second');
  });

  it('keeps the original stage and error when serialization itself fails', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    const failure = new Error('ownKeys exploded');
    const hostile = new Proxy({}, {
      ownKeys(): string[] { throw failure; },
      getOwnPropertyDescriptor: () => undefined,
    });

    expect(() => evidence.record('lifecycle', 'hostile', hostile)).not.toThrow();

    const value = decoded(rows[0]!).value as Record<string, unknown>;
    expect(value.$type).toBe('serialization_failure');
    expect(value.stage).toBe('encode');
    expect((value.error as Record<string, unknown>).message).toBe('ownKeys exploded');
  });
});

describe('response evidence credential exclusion', () => {
  it('drops credential-key values and masks a resolved token anywhere in the payload', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    evidence.setSecret('sk-live-super-secret');
    const error = new Error('upstream rejected sk-live-super-secret');
    Object.defineProperties(error, {
      apiKey: { value: 'sk-live-super-secret', enumerable: true },
      authorization: { value: 'Bearer sk-live-super-secret', enumerable: true },
    });

    evidence.record('lifecycle', 'failure', {
      error,
      body: 'echo sk-live-super-secret',
      headers: { cookie: 'session=abc', 'set-cookie': 'a=b' },
    });

    const raw = col(rows[0]!, 'payload')!;
    expect(raw).not.toContain('sk-live-super-secret');
    expect(raw).not.toContain('session=abc');
    expect(raw).toContain(RESPONSE_EVIDENCE_REDACTION_POLICY);
    const { redactions } = decoded(rows[0]!);
    expect(redactions.policy).toBe(RESPONSE_EVIDENCE_REDACTION_POLICY);
    expect(redactions.key_paths).toEqual(expect.arrayContaining([
      '$.error.apiKey',
      '$.error.authorization',
      '$.headers.cookie',
      '$.headers.set-cookie',
    ]));
    expect(redactions.key_count).toBe(4);
    expect(redactions.secret_paths).toEqual(expect.arrayContaining([
      '$.error.message',
      '$.error.stack',
      '$.body',
    ]));
    expect(redactions.secret_count).toBeGreaterThanOrEqual(3);
    expect(redactions.total_count).toBe(redactions.key_count + redactions.secret_count);
  });
});

describe('response evidence failure isolation', () => {
  it('does not throw when the sink throws and preserves the pending row plus sink error on stderr', () => {
    const sinkError = new Error('sink offline');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const evidence = evidenceFor({
      write(): void { throw sinkError; },
    });

    expect(() => evidence.record('adapter', 'chunk', { sentinel: 'never-lost' })).not.toThrow();

    const written = stderr.mock.calls.map(call => String(call[0])).join('');
    expect(written).toContain('audit sink write failed');
    expect(written).toContain('sink offline');
    expect(written).toContain('[pending-row]');
    expect(written).toContain('sentinel');
    expect(written).toContain('never-lost');
  });

  it('emits one explicit unconfigured diagnostic per provider and still builds rows for inspection', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const evidence = evidenceFor(undefined, 'unconfigured-provider');

    evidence.record('lifecycle', 'begin', { mode: 'stream' });
    evidence.record('lifecycle', 'second', { mode: 'stream' });
    evidenceFor(undefined, 'unconfigured-provider');

    const diagnostics = stderr.mock.calls
      .map(call => String(call[0]))
      .filter(message => message.includes('audit sink unconfigured provider=unconfigured-provider'));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain('not durable');
  });

  it('orders evidence_seq monotonically within one request and records request_closed facts', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    evidence.record('lifecycle', 'begin', { mode: 'call' });
    evidence.record('sdk', 'done', { content: [] });
    evidence.noteSdkStarted();
    evidence.noteSdkTerminal();
    evidence.noteExchange(2);
    evidence.noteTransport('observed_eof', { exchangeSeq: 2, bytes: 4, chunks: 1 });
    evidence.finishRequest({ outcome: 'completed', path: 'call_returned' });

    expect(rows.map(row => Number(col(row, 'evidence_seq')))).toEqual([1, 2, 3]);
    const close = decoded(rows[2]!);
    const value = close.value as Record<string, unknown>;
    expect(value.outcome).toBe('completed');
    expect(value.path).toBe('call_returned');
    expect(value.sdkTerminal).toBe(true);
    expect(value.events).toBe(1);
    expect(value.exchanges).toBe(2);
    expect(value.transport).toMatchObject({ state: 'observed_eof', exchangeSeq: 2, bytes: 4, chunks: 1 });
  });
});
