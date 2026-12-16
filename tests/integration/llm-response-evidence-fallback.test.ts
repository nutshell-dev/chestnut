/**
 * Phase 2321 H08: real provider evidence survives an audit append outage through
 * the production fallback dump and reconcile path. Only os.tmpdir is module-mocked;
 * dump creation, fsync, replay and AuditReader all use the real filesystem.
 */
import { describe, expect, it, vi } from 'vitest';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createProviderInputFactory } from '../../src/foundation/llm-provider/provider-factory.js';
import { createAuditWriter } from '../../src/foundation/audit/factory.js';
import { createAuditReader, type AuditRecord } from '../../src/foundation/audit/reader.js';
import { _resetFallbackForTest, reconcileFallbackDumps } from '../../src/foundation/audit/writer.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/types.js';
import { createTrackedTempDirSync } from '../utils/temp.js';
import { evidenceResponse, evidenceWire } from '../helpers/response-evidence-wire.js';
import { expectBuffersEqual } from '../helpers/buffer-assert.js';

const realTmpdir = vi.hoisted(() => {
  const { tmpdir: fn } = require('node:os');
  return fn as () => string;
});
const mockTmpdir = vi.hoisted(() => vi.fn(() => realTmpdir()));

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, tmpdir: mockTmpdir };
});

interface AppendGate {
  fs: FileSystem;
  failAppend: boolean;
  attempts: number;
}

function appendGateFs(inner: NodeFileSystem): AppendGate {
  const gate: AppendGate = { fs: undefined as unknown as FileSystem, failAppend: true, attempts: 0 };
  gate.fs = new Proxy(inner, {
    get(target, property, receiver) {
      if (property === 'appendSync') {
        return (origin: string, content: string): void => {
          gate.attempts += 1;
          if (gate.failAppend) throw new Error('P2321-H08 appendSync EIO');
          target.appendSync(origin, content);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return gate;
}

async function readRows(fs: FileSystem, filePath: string): Promise<AuditRecord[]> {
  const reader = createAuditReader(fs, filePath);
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
  const parsed = JSON.parse(col(row, 'payload')!) as { $encoding: string; value: Record<string, unknown> };
  expect(parsed.$encoding).toBe('tagged-json-v2');
  return parsed.value;
}

function onlyKind(rows: AuditRecord[], layer: string, kind: string): AuditRecord {
  const matches = rows.filter(row => col(row, 'layer') === layer && col(row, 'kind') === kind);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

function sdkDoneText(row: AuditRecord): string {
  const message = payloadOf(row).message as { content?: Array<{ text?: string }> };
  return (message.content ?? []).map(block => block.text ?? '').join('');
}

function bodyBytes(rows: AuditRecord[]): Buffer {
  return Buffer.concat(rows
    .filter(row => col(row, 'kind') === 'body_chunk')
    .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
}

function contiguous(values: number[]): number[] {
  return Array.from({ length: values.length }, (_, index) => index + 1);
}

function expectRecoveredEvidence(
  rows: AuditRecord[],
  originalRequest: string,
  originalSdkSentinel: string,
  sourceWire: Buffer,
): void {
  const requestRows = rows.filter(row =>
    row.type === 'llm_response_evidence' && col(row, 'request') === originalRequest);
  expect(requestRows).toHaveLength(rows.length);
  expect(requestRows.length).toBeGreaterThan(0);
  expect(requestRows.map(row => row.seq)).toEqual(contiguous(requestRows.map(row => row.seq)));
  expect(requestRows.map(row => Number(col(row, 'evidence_seq'))))
    .toEqual(contiguous(requestRows.map(row => Number(col(row, 'evidence_seq')))));

  const begin = onlyKind(requestRows, 'lifecycle', 'begin');
  expect(payloadOf(begin)).toMatchObject({ mode: 'call', configuredModel: 'probe-model' });
  const done = onlyKind(requestRows, 'sdk', 'done');
  expect(sdkDoneText(done)).toBe(originalSdkSentinel);
  const callResult = onlyKind(requestRows, 'adapter', 'call_result');
  expect(payloadOf(callResult).content).toEqual([{ type: 'text', text: originalSdkSentinel }]);

  const response = onlyKind(requestRows, 'transport', 'response');
  expect(payloadOf(response)).toMatchObject({ exchange_seq: 1, status: 200 });
  const chunks = requestRows.filter(row =>
    col(row, 'layer') === 'transport' && col(row, 'kind') === 'body_chunk');
  expect(chunks.length).toBeGreaterThan(0);
  expect(chunks.map(row => Number(payloadOf(row).chunk_seq)))
    .toEqual(contiguous(chunks.map(row => Number(payloadOf(row).chunk_seq))));
  for (const row of [response, ...chunks, onlyKind(requestRows, 'transport', 'body_eof')]) {
    expect(payloadOf(row).exchange_seq).toBe(1);
  }
  expectBuffersEqual(bodyBytes(requestRows), sourceWire);
  const bodyEof = onlyKind(requestRows, 'transport', 'body_eof');
  expect(payloadOf(bodyEof)).toMatchObject({
    exchange_seq: 1,
    bytes: sourceWire.length,
    chunks: chunks.length,
  });

  const sdkClosed = onlyKind(requestRows, 'lifecycle', 'sdk_closed');
  const requestClosed = onlyKind(requestRows, 'lifecycle', 'request_closed');
  const transport = {
    state: 'observed_eof',
    exchangeSeq: 1,
    bytes: sourceWire.length,
    chunks: chunks.length,
  };
  expect(payloadOf(sdkClosed)).toMatchObject({
    sdkStarted: true,
    sdkTerminal: true,
    sdkFailure: false,
    sdkEndKind: 'done',
    cleanupStatus: 'complete',
    wireModel: 'probe-model',
    wireApi: 'openai-responses',
    transport,
  });
  expect(payloadOf(requestClosed)).toMatchObject({
    outcome: 'completed',
    path: 'call_returned',
    sdkStarted: true,
    sdkTerminal: true,
    sdkEndKind: 'done',
    cleanupStatus: 'complete',
    events: requestRows.filter(row => col(row, 'layer') === 'sdk').length,
    exchanges: 1,
    transport,
  });
  expect(Number(col(sdkClosed, 'evidence_seq'))).toBe(Number(col(callResult, 'evidence_seq')) - 1);
  expect(Number(col(callResult, 'evidence_seq'))).toBe(requestRows.length - 1);
  expect(Number(col(requestClosed, 'evidence_seq'))).toBe(requestRows.length);
}

describe('Phase 2321 H08 — real fallback dump and reconcile', () => {
  it('[P2321-H08] replays the complete provider request through real node:fs without duplication', async () => {
    _resetFallbackForTest();
    const trackedRoot = createTrackedTempDirSync('chestnut-phase2321-h08-');
    const clawDir = join(trackedRoot, 'claw');
    const fallbackDir = join(trackedRoot, 'private-tmp');
    mkdirSync(clawDir, { recursive: true });
    mkdirSync(fallbackDir, { recursive: true });
    mockTmpdir.mockReturnValue(fallbackDir);

    const realFs = new NodeFileSystem({ baseDir: clawDir });
    const gate = appendGateFs(realFs);
    const auditPath = join(clawDir, 'audit.tsv');
    const writer = createAuditWriter(gate.fs, auditPath);
    const writeSpy = vi.spyOn(writer, 'write');
    const originalSdkSentinel = 'P2321-H08-SDK-sentinel-中文';
    const sourceWire = Buffer.from(evidenceWire('openai-responses', 'text', originalSdkSentinel), 'utf8');
    const fetchMock = vi.fn(async () => evidenceResponse('openai-responses', 'text', originalSdkSentinel));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const provider = createProviderInputFactory({}, { auditLog: writer }).create({
        model: 'probe-model',
        protocol: 'openai-responses',
        baseUrl: 'https://fallback-evidence.invalid/v1',
        authentication: { kind: 'api_key', value: 'sk-test-key' },
      }).provider;
      const adapterResponse = await provider.call({ messages: [{ role: 'user', content: 'H08 request' }] });
      expect(adapterResponse.content).toEqual([{ type: 'text', text: originalSdkSentinel }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const writes = writeSpy.mock.results;
      expect(writes.length).toBeGreaterThan(0);
      expect(gate.attempts).toBe(writes.length);
      const pendingRows = writes.map(result => {
        expect(result.type).toBe('return');
        if (result.type !== 'return') throw new Error('provider audit write did not return');
        expect(result.value.kind).toBe('pending_fallback');
        if (result.value.kind !== 'pending_fallback') throw new Error('append outage did not enter fallback');
        expect(result.value.path).toBe(auditPath);
        expect((result.value.error as Error).message).toBe('P2321-H08 appendSync EIO');
        return result.value.row;
      });
      const requestIds = new Set(pendingRows.map(row =>
        row.split('\t').find(column => column.startsWith('request='))?.slice('request='.length)));
      expect(requestIds.size).toBe(1);
      const [originalRequest] = requestIds;
      if (!originalRequest) throw new Error('fallback rows have no original request id');
      expect(pendingRows.some(row => row.includes('\tkind=done\t') && row.includes(originalSdkSentinel))).toBe(true);
      expect(existsSync(auditPath)).toBe(false);

      // Immediate production disposal performs the real write + fsync; no timer wait.
      const dump = writer.dispose();
      expect(dump?.kind).toBe('durable');
      if (dump?.kind !== 'durable') throw new Error('fallback dump was not durable');
      expect(dirname(dump.path)).toBe(fallbackDir);
      const dumpBytes = readFileSync(dump.path);
      expect(dumpBytes.length).toBeGreaterThan(0);
      expectBuffersEqual(dumpBytes, Buffer.from(
        pendingRows.map(row => `${auditPath}\t${row}`).join(''),
        'utf8',
      ));
      expect(dumpBytes.includes(Buffer.from(originalSdkSentinel, 'utf8'))).toBe(true);

      gate.failAppend = false;
      const first = await reconcileFallbackDumps(gate.fs);
      expect(first).toMatchObject({ ok: true, scanned: 1, retained: 0, malformed: [] });
      expect(first.dumps).toEqual([{
        path: dump.path,
        deleted: true,
        origins: [{ kind: 'durable', origin: auditPath }],
      }]);
      expect(existsSync(dump.path)).toBe(false);

      const recoveredBytes = readFileSync(auditPath);
      const recoveredRows = await readRows(realFs, auditPath);
      expect(recoveredRows).toHaveLength(pendingRows.length);
      expectRecoveredEvidence(recoveredRows, originalRequest, originalSdkSentinel, sourceWire);

      const attemptsAfterFirstReconcile = gate.attempts;
      const second = await reconcileFallbackDumps(gate.fs);
      expect(second).toEqual({ ok: true, scanned: 0, retained: 0, malformed: [], dumps: [] });
      expect(gate.attempts).toBe(attemptsAfterFirstReconcile);
      expectBuffersEqual(readFileSync(auditPath), recoveredBytes);
      expect(await readRows(realFs, auditPath)).toEqual(recoveredRows);
    } finally {
      gate.failAppend = false;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      mockTmpdir.mockImplementation(() => realTmpdir());
      _resetFallbackForTest();
    }
  });
});
