import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRequestEvidence,
  resetResponseEvidenceDiagnosticsForTest,
  RESPONSE_EVIDENCE_REDACTION_POLICY,
  type RequestEvidence,
} from '../../../src/foundation/llm-provider/response-evidence.js';
import type { AuditSink } from '../../../src/foundation/llm-provider/types.js';
import { createAuditWriter } from '../../../src/foundation/audit/factory.js';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';

interface CapturedRow {
  type: string;
  cols: readonly string[];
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

function col(row: { cols: readonly string[] }, name: string): string | undefined {
  return row.cols.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function decoded(row: { cols: readonly string[] }): {
  encoding: string;
  policy: string;
  completeness: 'complete' | 'partial';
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
    policy: string;
    completeness: 'complete' | 'partial';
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
    policy: parsed.policy,
    completeness: parsed.completeness,
    value: parsed.value,
    redactions: parsed.redactions,
  };
}

async function readDiskRows(fs: NodeFileSystem): Promise<AuditRecord[]> {
  const reader = createAuditReader(fs, 'audit.tsv');
  const rows: AuditRecord[] = [];
  try {
    for await (const row of reader.read()) rows.push(row);
  } finally {
    reader.close();
  }
  return rows;
}

async function diskEvidence(payload: unknown, secret?: string): Promise<{
  body: ReturnType<typeof decoded>;
  raw: string;
}> {
  // Same real AuditWriter -> fresh AuditReader path as the SDK disk harness.
  const dir = createTrackedTempDirSync('chestnut-phase2321-e-');
  const fs = new NodeFileSystem({ baseDir: dir });
  const writer = createAuditWriter(fs, 'audit.tsv');
  const evidence = evidenceFor(writer);
  evidence.setSecret(secret);
  evidence.record('lifecycle', 'disk_probe', payload);
  const rows = await readDiskRows(fs);
  expect(rows).toHaveLength(1);
  return { body: decoded(rows[0]!), raw: col(rows[0]!, 'payload')! };
}

function atPointer(root: unknown, pointer: string): unknown {
  if (pointer === '') return root;
  return pointer.split('/').slice(1).reduce<unknown>((value, segment) => {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    return (value as Record<string, unknown>)[key];
  }, root);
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
    expect(body.encoding).toBe('tagged-json-v2');
    expect(body.policy).toBe('diagnostic-credential-exclusion-v2');
    expect(body.completeness).toBe('complete');
    const value = body.value as Record<string, unknown>;
    expect(value.plain).toBe('text');
    expect(value.missing).toEqual({ $type: 'undefined' });
    expect(value.big).toEqual({ $type: 'bigint', value: '12345678901234567890' });
    expect(value.bytes).toEqual({ $type: 'bytes', encoding: 'base64', value: 'AP8B' });
    expect(value.nan).toEqual({ $type: 'number', value: 'NaN' });
    expect(value.positiveInfinity).toEqual({ $type: 'number', value: 'Infinity' });
    expect(value.negativeInfinity).toEqual({ $type: 'number', value: '-Infinity' });
    expect(value.fn).toEqual({ $type: 'function', name: 'namedFunction', reason: 'not_reconstructable' });
    expect(value.self).toEqual({ $type: 'ref', pointer: '' });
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
    expect(value.computed).toEqual({ $type: 'accessor-not-evaluated', enumerable: true, hasGetter: true, hasSetter: false });
  });

  it('[P2321-E08] serializes immediately so a later partial mutation cannot rewrite the earlier row', () => {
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
    expect(value.stage).toBe('ownKeys');
    expect((value.error as Record<string, unknown>).message).toBe('ownKeys exploded');
  });
});

describe('Phase 2321 Step E serialization completeness', () => {
  it('[P2321-E01] preserves AggregateError errors and custom non-enumerable fields through disk read-back', async () => {
    const aggregate = new AggregateError([new Error('child')], 'aggregate');
    Object.defineProperty(aggregate, 'diagnosticDetail', { value: 'non-enumerable-kept', enumerable: false });

    const { body } = await diskEvidence(aggregate);

    const error = body.value as Record<string, unknown>;
    const fields = error.fields as Record<string, unknown>;
    const errors = fields.errors as Array<Record<string, unknown>>;
    expect(errors[0]!.message).toBe('child');
    expect(fields.diagnosticDetail).toBe('non-enumerable-kept');
    expect(body.completeness).toBe('complete');
  });

  it('[P2321-E02] preserves own __proto__/constructor/prototype/toJSON data without prototype pollution', async () => {
    const payload = JSON.parse(`{
      "__proto__": { "own": "proto-value" },
      "constructor": "own-constructor",
      "prototype": "own-prototype",
      "toJSON": "not-callable-data",
      "symbols": "own-string-field"
    }`) as Record<string, unknown>;
    Object.defineProperty(payload, Symbol('own-symbol'), { value: 'symbol-kept', enumerable: false });

    const { body } = await diskEvidence(payload);

    const value = body.value as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(value, '__proto__')).toBe(true);
    expect(value.__proto__).toEqual({ own: 'proto-value' });
    expect(value.constructor).toBe('own-constructor');
    expect(value.prototype).toBe('own-prototype');
    expect(value.toJSON).toBe('not-callable-data');
    expect(value.symbols).toBe('own-string-field');
    expect(value.$symbols).toMatchObject([{ key: { type: 'symbol', description: 'own-symbol' }, value: 'symbol-kept' }]);
    expect(({} as Record<string, unknown>).own).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('[P2321-E03] never evaluates own or inherited Error accessors and records stack safety facts', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    const ownGetters = {
      name: vi.fn(() => 'own-name'),
      message: vi.fn(() => 'own-message'),
      stack: vi.fn(() => 'own-stack'),
      cause: vi.fn(() => 'own-cause'),
    };
    const own = new Error('placeholder', { cause: 'placeholder' });
    Object.defineProperties(own, {
      name: { get: ownGetters.name, configurable: true },
      message: { get: ownGetters.message, configurable: true },
      stack: { get: ownGetters.stack, configurable: true },
      cause: { get: ownGetters.cause, configurable: true },
    });

    evidence.record('lifecycle', 'own_accessors', own);

    const ownValue = decoded(rows[0]!).value as Record<string, unknown>;
    expect(ownValue.message).toMatchObject({ $type: 'accessor-not-evaluated', hasGetter: true });
    expect(ownValue.cause).toMatchObject({ $type: 'accessor-not-evaluated', hasGetter: true });
    expect(ownValue.stack).toEqual({ $type: 'unavailable', reason: 'stack_would_evaluate_accessor' });
    expect(decoded(rows[0]!).completeness).toBe('partial');
    for (const getter of Object.values(ownGetters)) expect(getter).not.toHaveBeenCalled();

    const inheritedGetters = {
      name: vi.fn(() => 'inherited-name'),
      message: vi.fn(() => 'inherited-message'),
      stack: vi.fn(() => 'inherited-stack'),
      cause: vi.fn(() => 'inherited-cause'),
    };
    const prototype = Object.create(Error.prototype) as Record<string, unknown>;
    Object.defineProperties(prototype, {
      name: { get: inheritedGetters.name, configurable: true },
      message: { get: inheritedGetters.message, configurable: true },
      stack: { get: inheritedGetters.stack, configurable: true },
      cause: { get: inheritedGetters.cause, configurable: true },
    });
    const inherited = new Error('placeholder');
    Object.defineProperty(inherited, 'message', { value: undefined, writable: true, configurable: true });
    delete (inherited as Record<string, unknown>).message;
    delete (inherited as Record<string, unknown>).stack;
    Object.setPrototypeOf(inherited, prototype);

    evidence.record('lifecycle', 'inherited_accessors', inherited);

    const inheritedValue = decoded(rows[1]!).value as Record<string, unknown>;
    expect(inheritedValue.name).toMatchObject({ $type: 'accessor-not-evaluated', inherited: true });
    expect(inheritedValue.message).toMatchObject({ $type: 'accessor-not-evaluated', inherited: true });
    expect(inheritedValue.stack).toEqual({ $type: 'unavailable', reason: 'stack_would_evaluate_accessor' });
    expect(inheritedValue.cause).toMatchObject({ $type: 'accessor-not-evaluated', inherited: true });
    for (const getter of Object.values(inheritedGetters)) expect(getter).not.toHaveBeenCalled();

    const proxiedStackGetter = vi.fn(() => 'must-not-run');
    const stackOnly = new Error('safe-message');
    Object.defineProperty(stackOnly, 'stack', {
      get: new Proxy(proxiedStackGetter, {}),
      configurable: true,
    });
    evidence.record('lifecycle', 'proxied_stack_accessor', stackOnly);
    const stackOnlyValue = decoded(rows[2]!).value as Record<string, unknown>;
    expect(stackOnlyValue.stack).toMatchObject({ $type: 'accessor-not-evaluated', hasGetter: true });
    expect(proxiedStackGetter).not.toHaveBeenCalled();
  });
});

describe('Phase 2321 Step E inspection failures and collections', () => {
  it('[P2321-E04] isolates ownKeys failure and redacts its safe error description on disk', async () => {
    const secret = 'sk-e04-synthetic-token';
    const failure = new Error(`ownKeys rejected ${secret}`);
    Object.defineProperty(failure, 'readableSibling', { value: 'still-present', enumerable: false });
    const hostile = new Proxy({}, { ownKeys(): string[] { throw failure; } });

    const { body, raw } = await diskEvidence(hostile, secret);

    const value = body.value as Record<string, unknown>;
    expect(value.$type).toBe('serialization_failure');
    expect(value.stage).toBe('ownKeys');
    const error = value.error as Record<string, unknown>;
    expect(error.message).toContain('credential-excluded');
    expect((error.fields as Record<string, unknown>).readableSibling).toBe('still-present');
    expect(body.redactions.secret_paths).toEqual(expect.arrayContaining(['/error/message']));
    expect(body.completeness).toBe('partial');
    expect(raw).not.toContain(secret);
  });

  it('[P2321-E05] preserves readable facts when the thrown Error message getter would also throw', async () => {
    const message = vi.fn((): string => { throw new Error('message getter must not run'); });
    const failure = new Error('placeholder');
    Object.defineProperties(failure, {
      message: { get: message, configurable: true },
      readableSibling: { value: 'sibling-kept', enumerable: false },
    });
    const hostile = new Proxy({}, { ownKeys(): string[] { throw failure; } });

    const { body } = await diskEvidence(hostile);

    expect(message).not.toHaveBeenCalled();
    const value = body.value as Record<string, unknown>;
    const error = value.error as Record<string, unknown>;
    expect(error.message).toMatchObject({
      $type: 'accessor-not-evaluated',
      hasGetter: true,
      hasSetter: false,
    });
    expect(error.stack).toEqual({ $type: 'unavailable', reason: 'stack_would_evaluate_accessor' });
    expect((error.fields as Record<string, unknown>).readableSibling).toBe('sibling-kept');
    expect(body.completeness).toBe('partial');
  });

  it('[P2321-E06] distinguishes array states and emits resolvable JSON Pointers for arrays, Map and Set', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    const indexGetter = vi.fn(() => 'never-read');
    const array = new Array(4) as unknown[];
    array[1] = undefined;
    Object.defineProperty(array, '2', { get: indexGetter, enumerable: true, configurable: true });
    array[3] = 'present';
    Object.defineProperty(array, 'extra/key', { value: 'extra-kept', enumerable: false });
    Object.defineProperty(array, 'self', { value: array, enumerable: true });
    const map = new Map<unknown, unknown>();
    map.set('self', map);
    const set = new Set<unknown>();
    set.add(set);

    evidence.record('lifecycle', 'collections', { array, 'a/b': map, set });

    expect(indexGetter).not.toHaveBeenCalled();
    const value = decoded(rows[0]!).value as Record<string, unknown>;
    const encodedArray = value.array as Record<string, unknown>;
    expect(encodedArray.$type).toBe('array-properties');
    expect(encodedArray.length).toBe(4);
    const items = encodedArray.items as Array<{ index: number; value: unknown }>;
    expect(items.map(item => item.index)).toEqual([1, 2, 3]);
    expect(items[0]!.value).toEqual({ $type: 'undefined' });
    expect(items[1]!.value).toMatchObject({ $type: 'accessor-not-evaluated', hasGetter: true });
    expect(items[2]!.value).toBe('present');
    const properties = encodedArray.properties as Record<string, unknown>;
    expect(properties['extra/key']).toBe('extra-kept');
    expect(properties.self).toEqual({ $type: 'ref', pointer: '/array' });
    expect(atPointer(value, '/array')).toBe(encodedArray);

    const encodedMap = value['a/b'] as Record<string, unknown>;
    const mapEntries = encodedMap.entries as Array<{ value: unknown }>;
    expect(mapEntries[0]!.value).toEqual({ $type: 'ref', pointer: '/a~1b' });
    expect(atPointer(value, '/a~1b')).toBe(encodedMap);
    const encodedSet = value.set as Record<string, unknown>;
    expect((encodedSet.values as unknown[])[0]).toEqual({ $type: 'ref', pointer: '/set' });
    expect(atPointer(value, '/set')).toBe(encodedSet);

    const lengthFailure = new Error('length descriptor rejected');
    const hostileLength = new Proxy(['zero', 'one'], {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'length') throw lengthFailure;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    evidence.record('lifecycle', 'array_length_failure', hostileLength);
    const lengthBody = decoded(rows[1]!);
    const partialArray = lengthBody.value as Record<string, unknown>;
    expect(lengthBody.completeness).toBe('partial');
    expect(partialArray.length).toMatchObject({ $type: 'property-inspection-failure', stage: 'getOwnPropertyDescriptor' });
    expect(partialArray.items).toMatchObject([{ index: 0, value: 'zero' }, { index: 1, value: 'one' }]);
  });
});

describe('Phase 2321 Step F response content policy', () => {
  it('[P2321-F01] preserves response token and tool apiKey data while the diagnostic twin excludes them', () => {
    const { rows, sink } = memorySink();
    const evidence = evidenceFor(sink);
    const secret = 'sk-f01-synthetic-token';
    const payload = { text: `returned ${secret}`, toolResult: { apiKey: 'tool-owned-key', nested: { accessToken: secret } } };
    evidence.setSecret(secret);

    evidence.recordResponse('sdk', 'done', payload);
    evidence.record('lifecycle', 'diagnostic', payload);

    const response = decoded(rows[0]!);
    const diagnostic = decoded(rows[1]!);
    expect(response.policy).toBe('response-verbatim-v1');
    expect(response.value).toEqual(payload);
    expect(response.redactions).toMatchObject({ key_count: 0, secret_count: 0, total_count: 0 });
    expect(col(rows[0]!, 'payload')).toContain(secret);
    expect(diagnostic.policy).toBe(RESPONSE_EVIDENCE_REDACTION_POLICY);
    expect(col(rows[1]!, 'payload')).not.toContain(secret);
    expect(col(rows[1]!, 'payload')).not.toContain('tool-owned-key');
    expect(diagnostic.redactions.key_count).toBe(2);
    expect(diagnostic.redactions.secret_count).toBeGreaterThan(0);
    expect(Number(col(rows[0]!, 'evidence_seq'))).toBe(1);
    expect(Number(col(rows[1]!, 'evidence_seq'))).toBe(2);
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
      bytes: new TextEncoder().encode('prefix sk-live-super-secret suffix'),
      symbol: Symbol('symbol sk-live-super-secret'),
      headers: { cookie: 'session=abc', 'set-cookie': 'a=b' },
    });

    const raw = col(rows[0]!, 'payload')!;
    expect(raw).not.toContain('sk-live-super-secret');
    expect(raw).not.toContain('session=abc');
    expect(raw).toContain(RESPONSE_EVIDENCE_REDACTION_POLICY);
    const body = decoded(rows[0]!);
    const { redactions } = body;
    const bytes = (body.value as Record<string, unknown>).bytes as Record<string, unknown>;
    expect(bytes.$type).toBe('bytes-redacted');
    expect(Buffer.from(String(bytes.value), 'base64').toString('utf8')).not.toContain('sk-live-super-secret');
    expect(redactions.secret_paths).toContain('/bytes');
    expect(redactions.policy).toBe(RESPONSE_EVIDENCE_REDACTION_POLICY);
    expect(redactions.key_paths).toEqual(expect.arrayContaining([
      '/error/fields/apiKey',
      '/error/fields/authorization',
      '/headers/cookie',
      '/headers/set-cookie',
    ]));
    expect(redactions.key_count).toBe(4);
    expect(redactions.secret_paths).toEqual(expect.arrayContaining([
      '/error/message',
      '/error/stack',
      '/body',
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

  it('[P2321-E07] isolates ordinary, accessor and Proxy sink failures with a complete redacted pending row', () => {
    const secret = 'sk-e07-sink-token';
    const getter = vi.fn((): string => { throw new Error('sink message getter must not run'); });
    const accessorError = new Error('placeholder');
    Object.defineProperties(accessorError, {
      message: { get: getter, configurable: true },
      readable: { value: 'accessor-sink-field', enumerable: false },
    });
    const proxyError = new Proxy({}, {
      ownKeys(): string[] { throw new Error(`proxy sink rejected ${secret}`); },
    });
    const cases: Array<{ label: string; error: unknown; fact: string }> = [
      { label: 'ordinary', error: new Error(`ordinary sink rejected ${secret}`), fact: 'ordinary sink rejected' },
      { label: 'accessor', error: accessorError, fact: 'accessor-not-evaluated' },
      { label: 'proxy', error: proxyError, fact: 'ownKeys' },
    ];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    for (const entry of cases) {
      stderr.mockClear();
      const evidence = evidenceFor({ write(): void { throw entry.error; } });
      evidence.setSecret(secret);

      expect(() => evidence.record('adapter', 'chunk', { sentinel: `pending-${entry.label}` })).not.toThrow();

      const written = stderr.mock.calls.map(call => String(call[0])).join('');
      expect(written).toContain('audit sink write failed');
      expect(written).toContain('tagged-json-v2');
      expect(written).toContain(entry.fact);
      expect(written).toContain('[pending-row]');
      expect(written).toContain(`pending-${entry.label}`);
      expect(written).toContain('payload_encoding=tagged-json-v2');
      expect(written).not.toContain(secret);
    }
    expect(getter).not.toHaveBeenCalled();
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
    expect(diagnostics[0]).toContain('response evidence is not persisted');
    expect(diagnostics[0]).not.toContain('retained in-process');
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
