import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import { loadPiAiRuntime } from '../../../src/foundation/llm-provider/pi-ai-support.js';
import { LLMError, LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import type {
  LLMProvider,
  LLMResponse,
  ProviderStreamChunk,
} from '../../../src/foundation/llm-provider/types.js';
import { createAuditWriter } from '../../../src/foundation/audit/factory.js';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';
import {
  EVIDENCE_SENTINEL,
  evidenceResponse,
  evidenceWire,
  type EvidenceContent,
  type EvidenceProtocol,
} from '../../helpers/response-evidence-wire.js';
import { expectBuffersEqual } from '../../helpers/buffer-assert.js';

const PROTOCOLS = ['openai', 'openai-responses', 'anthropic'] as const;
const MODES = ['call', 'stream'] as const;
const CONTENTS = ['text', 'thinking', 'tool'] as const;

function options() {
  return { messages: [{ role: 'user' as const, content: 'hi' }] };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function collect(provider: LLMProvider): Promise<ProviderStreamChunk[]> {
  const chunks: ProviderStreamChunk[] = [];
  for await (const chunk of provider.stream!(options())) chunks.push(chunk);
  return chunks;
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

async function exercise<T>(
  protocol: EvidenceProtocol,
  fetchImpl: typeof globalThis.fetch,
  run: (provider: LLMProvider) => Promise<T>,
) {
  const fetchMock = vi.fn(fetchImpl);
  vi.stubGlobal('fetch', fetchMock);
  const dir = createTrackedTempDirSync('chestnut-phase2321-h-');
  const fs = createNoFsyncFileSystem(dir);
  const writer = createAuditWriter(fs, 'audit.tsv');
  const provider = createProviderInputFactory({}, { auditLog: writer }).create({
    model: 'probe-model',
    protocol,
    baseUrl: 'https://protocols.test/v1',
    authentication: { kind: 'api_key', value: 'sk-test-key' },
  }).provider;
  let result!: T;
  try {
    result = await run(provider);
  } finally {
    writer.disposeWithOutcome();
    vi.unstubAllGlobals();
  }
  return { result, rows: await readRows(fs), fetchMock };
}

function col(row: AuditRecord, name: string): string | undefined {
  return row.cols.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function payloadOf(row: AuditRecord): Record<string, unknown> {
  const raw = col(row, 'payload');
  expect(raw).toBeDefined();
  const parsed = JSON.parse(raw!) as { $encoding: string; value: Record<string, unknown> };
  expect(parsed.$encoding).toBe('tagged-json-v2');
  return parsed.value;
}

function rowsOfKind(rows: AuditRecord[], kind: string): AuditRecord[] {
  return rows.filter(row => col(row, 'kind') === kind);
}

function onlyRequest(rows: AuditRecord[]): { id: string; rows: AuditRecord[] } {
  const evidence = rows.filter(row => row.type === 'llm_response_evidence');
  const ids = new Set(evidence.map(row => col(row, 'request')));
  expect(ids.size).toBe(1);
  const id = [...ids][0]!;
  expect(id).toBeTruthy();
  const requestRows = evidence.filter(row => col(row, 'request') === id);
  expect(requestRows).toHaveLength(evidence.length);
  const sequence = requestRows.map(row => Number(col(row, 'evidence_seq')));
  expect([...sequence].sort((a, b) => a - b))
    .toEqual(Array.from({ length: sequence.length }, (_, index) => index + 1));
  expect(rowsOfKind(requestRows, 'request_closed')).toHaveLength(1);
  expect(rowsOfKind(requestRows, 'sdk_closed')).toHaveLength(1);
  return { id: id!, rows: requestRows };
}

function bodyForExchange(rows: AuditRecord[], exchange: number): Buffer {
  return Buffer.concat(rowsOfKind(rows, 'body_chunk')
    .filter(row => payloadOf(row).exchange_seq === exchange)
    .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
}

function sdkDoneContent(rows: AuditRecord[]): Array<Record<string, unknown>> {
  const done = rows.find(row => col(row, 'layer') === 'sdk' && col(row, 'kind') === 'done');
  expect(done).toBeDefined();
  const message = payloadOf(done!).message as { content?: unknown };
  expect(Array.isArray(message.content)).toBe(true);
  return message.content as Array<Record<string, unknown>>;
}

function expectSdkDone(rows: AuditRecord[], protocol: EvidenceProtocol, kind: EvidenceContent): void {
  const content = sdkDoneContent(rows);
  expect(content).toHaveLength(1);
  const block = content[0]!;
  if (kind === 'text') {
    expect(block).toMatchObject({ type: 'text', text: EVIDENCE_SENTINEL });
  } else if (kind === 'thinking') {
    expect(block).toMatchObject({ type: 'thinking', thinking: EVIDENCE_SENTINEL });
    if (protocol === 'anthropic') expect(block.thinkingSignature).toBe('FAKE-SIGNATURE');
  } else {
    expect(block).toMatchObject({
      type: 'toolCall',
      name: 'lookup',
      arguments: { q: EVIDENCE_SENTINEL },
    });
    expect(String(block.id)).toMatch(protocol === 'openai-responses' ? /call_1|fc_1/ : /call_1/);
  }
}

function expectCallResult(response: LLMResponse, protocol: EvidenceProtocol, kind: EvidenceContent): void {
  expect(response.content).toHaveLength(1);
  const block = response.content[0]!;
  if (kind === 'text') {
    expect(block).toMatchObject({ type: 'text', text: EVIDENCE_SENTINEL });
  } else if (kind === 'thinking') {
    expect(block).toMatchObject({ type: 'thinking', thinking: EVIDENCE_SENTINEL });
    if (protocol === 'anthropic') expect(block).toMatchObject({ signature: 'FAKE-SIGNATURE' });
  } else {
    expect(block).toMatchObject({
      type: 'tool_use',
      name: 'lookup',
      input: { q: EVIDENCE_SENTINEL },
    });
    expect(String('id' in block ? block.id : ''))
      .toMatch(protocol === 'openai-responses' ? /call_1|fc_1/ : /call_1/);
  }
}

function expectStreamChunks(chunks: ProviderStreamChunk[], protocol: EvidenceProtocol, kind: EvidenceContent): void {
  expect(chunks.at(-1)?.type).toBe('done');
  if (kind === 'text') {
    expect(chunks.filter(chunk => chunk.type === 'text_delta').map(chunk => chunk.delta ?? '').join(''))
      .toBe(EVIDENCE_SENTINEL);
  } else if (kind === 'thinking') {
    expect(chunks.filter(chunk => chunk.type === 'thinking_delta').map(chunk => chunk.delta ?? '').join(''))
      .toBe(EVIDENCE_SENTINEL);
    if (protocol === 'anthropic') {
      expect(chunks.filter(chunk => chunk.type === 'thinking_signature').map(chunk => chunk.signature))
        .toEqual(['FAKE-SIGNATURE']);
    }
  } else {
    const start = chunks.find(chunk => chunk.type === 'tool_use_start');
    expect(start?.toolUse).toMatchObject({ name: 'lookup' });
    expect(String(start?.toolUse?.id ?? ''))
      .toMatch(protocol === 'openai-responses' ? /call_1|fc_1/ : /call_1/);
    const args = chunks.filter(chunk => chunk.type === 'tool_use_delta')
      .map(chunk => chunk.toolUse?.partialInput ?? '').join('');
    expect(JSON.parse(args)).toEqual({ q: EVIDENCE_SENTINEL });
  }
}

describe('Phase 2321 H — protocol evidence from real factory, SDK and disk', () => {
  for (const protocol of PROTOCOLS) {
    for (const mode of MODES) {
      for (const kind of CONTENTS) {
        it(`[P2321-H01] ${protocol}/${mode}/${kind}`, async () => {
          const executed = await exercise(protocol, async () => evidenceResponse(protocol, kind), async provider => {
            if (mode === 'call') return { call: await provider.call(options()) };
            return { stream: await collect(provider) };
          });
          const request = onlyRequest(executed.rows);

          expect(executed.fetchMock).toHaveBeenCalledTimes(1);
          expectBuffersEqual(bodyForExchange(request.rows, 1), Buffer.from(evidenceWire(protocol, kind), 'utf8'));
          expectSdkDone(request.rows, protocol, kind);
          if ('call' in executed.result) expectCallResult(executed.result.call, protocol, kind);
          else expectStreamChunks(executed.result.stream, protocol, kind);
          expect(payloadOf(rowsOfKind(request.rows, 'request_closed')[0]!)).toMatchObject({
            outcome: 'completed',
            sdkStarted: true,
            sdkTerminal: true,
            sdkEndKind: 'done',
            exchanges: 1,
          });
        });
      }
    }
  }

  it('[P2321-H02] endpoint preparation fails before fetch and before SDK startup', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const dir = createTrackedTempDirSync('chestnut-phase2321-h-prepare-');
    const fs = createNoFsyncFileSystem(dir);
    const writer = createAuditWriter(fs, 'audit.tsv');
    const provider = createProviderInputFactory({}, { auditLog: writer }).create({
      model: 'probe-model',
      protocol: 'openai-responses',
      baseUrl: 'https://prepare.test/v1',
      authentication: { kind: 'api_key', value: 'sk-test-key' },
    }).provider;
    const failure = new Error('prepare-sentinel');
    const endpointSpy = vi.spyOn(provider as unknown as { endpoint: () => Promise<unknown> }, 'endpoint')
      .mockRejectedValue(failure);
    let rows: AuditRecord[];
    try {
      await expect(provider.call(options())).rejects.toBe(failure);
      writer.disposeWithOutcome();
      rows = await readRows(fs);
    } finally {
      writer.disposeWithOutcome();
      endpointSpy.mockRestore();
      vi.unstubAllGlobals();
    }

    expect(fetchMock).not.toHaveBeenCalled();
    const request = onlyRequest(rows!);
    expect(rowsOfKind(request.rows, 'begin')).toHaveLength(1);
    const prepared = rowsOfKind(request.rows, 'prepare_failed');
    expect(prepared).toHaveLength(1);
    expect(payloadOf(prepared[0]!)).toMatchObject({ stage: 'endpoint_or_context' });
    expect(JSON.stringify(payloadOf(prepared[0]!))).toContain('prepare-sentinel');
    expect(payloadOf(rowsOfKind(request.rows, 'sdk_closed')[0]!)).toMatchObject({
      sdkStarted: false,
      sdkEndKind: 'not_started',
      transport: { state: 'not_started' },
    });
    expect(payloadOf(rowsOfKind(request.rows, 'request_closed')[0]!)).toMatchObject({
      outcome: 'failed',
      sdkStarted: false,
      sdkTerminal: false,
      sdkEndKind: 'not_started',
      transport: { state: 'not_started' },
    });
  });

  it('[P2321-H02] network failure after SDK startup remains distinct from preparation failure', async () => {
    const executed = await exercise('openai-responses', async () => {
      throw new Error('network-sentinel');
    }, async provider => {
      await expect(provider.call(options())).rejects.toBeInstanceOf(LLMNetworkError);
    });
    const request = onlyRequest(executed.rows);

    expect(executed.fetchMock).toHaveBeenCalledTimes(1);
    expect(rowsOfKind(request.rows, 'prepare_failed')).toHaveLength(0);
    const thrown = rowsOfKind(request.rows, 'thrown_error');
    expect(thrown).toHaveLength(1);
    expect(payloadOf(thrown[0]!).sdkStarted).toBe(true);
    expect(payloadOf(rowsOfKind(request.rows, 'sdk_closed')[0]!)).toMatchObject({
      sdkStarted: true,
      transport: { state: 'fetch_failed' },
    });
    expect(payloadOf(rowsOfKind(request.rows, 'request_closed')[0]!)).toMatchObject({
      outcome: 'failed',
      sdkStarted: true,
      sdkEndKind: 'error',
      transport: { state: 'fetch_failed' },
    });
  });

  it('[P2321-H03] explicit maxRetries=1 retains two exchanges in one request', async () => {
    const runtime = await loadPiAiRuntime();
    const realCreate = runtime.createModels;
    const errorBody = JSON.stringify({ error: { message: 'H03 retry sentinel' } });
    const successWire = evidenceWire('openai-responses', 'text');
    vi.spyOn(runtime, 'createModels').mockImplementation((...args) => {
      const models = realCreate(...args);
      const realStream = models.streamSimple.bind(models);
      vi.spyOn(models, 'streamSimple').mockImplementation((model, context, streamOptions) =>
        realStream(model, context, { ...streamOptions, maxRetries: 1 }));
      return models;
    });
    try {
      const fetchMock = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response(errorBody, {
          status: 500,
          headers: { 'content-type': 'application/json', 'retry-after-ms': '0' },
        }))
        .mockResolvedValueOnce(new Response(successWire, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }));
      const executed = await exercise('openai-responses', fetchMock, provider =>
        provider.call(options()));
      const request = onlyRequest(executed.rows);

      expect(executed.result.content).toEqual([{ type: 'text', text: EVIDENCE_SENTINEL }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const responses = rowsOfKind(request.rows, 'response').map(payloadOf);
      expect(responses.map(response => response.exchange_seq)).toEqual([1, 2]);
      expect(responses.map(response => response.status)).toEqual([500, 200]);
      expectBuffersEqual(bodyForExchange(request.rows, 1), Buffer.from(errorBody, 'utf8'));
      expectBuffersEqual(bodyForExchange(request.rows, 2), Buffer.from(successWire, 'utf8'));
      expect([...new Set(rowsOfKind(request.rows, 'body_chunk').map(row => payloadOf(row).exchange_seq))])
        .toEqual([1, 2]);
      expect(payloadOf(rowsOfKind(request.rows, 'request_closed')[0]!)).toMatchObject({
        outcome: 'completed', exchanges: 2, sdkEndKind: 'done',
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('[P2321-H04] production factory defaults to one exchange without SDK retry', async () => {
    const errorBody = JSON.stringify({ error: { message: 'H04 no retry sentinel' } });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(errorBody, {
      status: 500,
      headers: { 'content-type': 'application/json', 'retry-after-ms': '0' },
    }));
    const executed = await exercise('openai-responses', fetchMock, async provider => {
      await expect(provider.call(options())).rejects.toBeInstanceOf(LLMError);
    });
    const request = onlyRequest(executed.rows);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const responses = rowsOfKind(request.rows, 'response').map(payloadOf);
    expect(responses.map(response => response.exchange_seq)).toEqual([1]);
    expect(responses.map(response => response.status)).toEqual([500]);
    expectBuffersEqual(bodyForExchange(request.rows, 1), Buffer.from(errorBody, 'utf8'));
    expect(rowsOfKind(request.rows, 'body_chunk').some(row => payloadOf(row).exchange_seq === 2)).toBe(false);
    expect(payloadOf(rowsOfKind(request.rows, 'request_closed')[0]!)).toMatchObject({
      outcome: 'failed', exchanges: 1, sdkStarted: true,
    });
  });
});
