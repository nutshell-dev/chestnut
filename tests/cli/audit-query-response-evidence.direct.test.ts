/**
 * Phase 2321 Step D: durable response evidence through the real CLI query path.
 *
 * This file replaces process-global stdout/stderr for direct command assertions,
 * so it is registered in PROCESS_OUTPUT_FILES and runs in the isolated project.
 * The built-CLI subprocess coverage lives in
 * `audit-query-response-evidence.test.ts` (integration-process).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { auditQueryCommand } from '../../src/cli/commands/audit-query.js';
import { createProviderInputFactory } from '../../src/foundation/llm-provider/provider-factory.js';
import { createRequestEvidence } from '../../src/foundation/llm-provider/response-evidence.js';
import { createAuditWriter } from '../../src/foundation/audit/factory.js';
import { createAuditReader, type AuditRecord } from '../../src/foundation/audit/reader.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeAuditCommandDeps } from '../helpers/audit-command-deps.js';
import { createTrackedTempDirSync } from '../utils/temp.js';

const TEXT = 'CLI durable response evidence text';
const SECOND_TEXT = 'CLI rotated response evidence text';

let savedRoot: string | undefined;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  savedRoot = process.env.CHESTNUT_ROOT;
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  if (savedRoot === undefined) delete process.env.CHESTNUT_ROOT;
  else process.env.CHESTNUT_ROOT = savedRoot;
});

function sse(frames: unknown[]): Response {
  const wire = frames.map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function frames(text: string): unknown[] {
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  return [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } },
  ];
}

function makeFixture(): { tempDir: string; motionDir: string; fs: NodeFileSystem; writer: ReturnType<typeof createAuditWriter> } {
  const tempDir = createTrackedTempDirSync('chestnut-phase2321-cli-direct-');
  const motionDir = path.join(tempDir, '.chestnut', 'motion');
  fsNative.mkdirSync(motionDir, { recursive: true });
  const fs = new NodeFileSystem({ baseDir: motionDir });
  const writer = createAuditWriter(fs, 'audit.tsv');
  return { tempDir, motionDir, fs, writer };
}

async function writeProductionEvidence(
  writer: ReturnType<typeof createAuditWriter>,
  fs: NodeFileSystem,
  text: string,
  file = 'audit.tsv',
): Promise<{ requestId: string; rows: AuditRecord[] }> {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(frames(text))));
  const provider = createProviderInputFactory({}, { auditLog: writer }).create({
    model: 'probe-model',
    protocol: 'openai-responses',
    baseUrl: 'https://cli.test/v1',
    authentication: { kind: 'api_key', value: 'sk-test-key' },
  }).provider;
  const response = await provider.call({ messages: [{ role: 'user', content: 'hi' }] });
  expect(response.content).toEqual([{ type: 'text', text }]);
  const rows = await readRows(fs, file);
  return { requestId: col(rows[0]!, 'request')!, rows };
}

async function readRows(fs: NodeFileSystem, file = 'audit.tsv'): Promise<AuditRecord[]> {
  const reader = createAuditReader(fs, file);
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
  return (JSON.parse(col(row, 'payload')!) as { value: Record<string, unknown> }).value;
}

function bodyBytes(rows: AuditRecord[]): Buffer {
  return Buffer.concat(rows
    .filter(row => col(row, 'kind') === 'body_chunk')
    .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
}

function parseStdoutLines(): Array<Record<string, unknown>> {
  return stdoutSpy.mock.calls
    .map(call => String(call[0]))
    .join('')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('Phase 2321 D — direct auditQueryCommand over durable evidence', () => {
  it('R13: real writer -> new reader -> auditQueryCommand returns the complete payload and original bytes', async () => {
    const fixture = makeFixture();
    const { requestId, rows: diskRows } = await writeProductionEvidence(fixture.writer, fixture.fs, TEXT);
    const expectedBytes = bodyBytes(diskRows);
    expect(expectedBytes.length).toBeGreaterThan(0);

    process.env.CHESTNUT_ROOT = fixture.tempDir;
    await auditQueryCommand(
      makeAuditCommandDeps(dir => new NodeFileSystem({ baseDir: dir })),
      { claw: 'motion', file: 'audit', type: 'llm_response_evidence', col: { request: requestId }, json: true },
    );

    const output = parseStdoutLines();
    expect(output.length).toBe(diskRows.length);
    expect(output.every(row => row.type === 'llm_response_evidence')).toBe(true);
    const close = output.find(row => (row.cols as string[]).some(value => value === 'kind=request_closed'))!;
    expect(close).toBeDefined();
    const payloadCol = (close.cols as string[]).find(value => value.startsWith('payload='))!;
    const decoded = JSON.parse(payloadCol.slice('payload='.length)) as { value: Record<string, unknown> };
    expect(decoded.value.outcome).toBe('completed');
    expect(decoded.value.transport).toMatchObject({ state: 'observed_eof' });

    const reconstructedBytes = Buffer.concat(output
      .filter(row => (row.cols as string[]).some(value => value === 'kind=body_chunk'))
      .map(row => {
        const raw = (row.cols as string[]).find(value => value.startsWith('payload='))!.slice('payload='.length);
        return Buffer.from(String((JSON.parse(raw) as { value: { base64: string } }).value.base64), 'base64');
      }));
    expect(reconstructedBytes).toEqual(expectedBytes);
    expect(reconstructedBytes.toString('utf8')).toContain(TEXT);
  });

  it('[P2321-F06] real CLI returns v2 response content verbatim and leaves historical v1 payload untouched', async () => {
    const fixture = makeFixture();
    const token = 'sk-f06-synthetic-token';
    const responsePayload = { chunk: { type: 'tool_result', content: `returned ${token}`, apiKey: 'tool-owned-f06-key' } };
    const evidence = createRequestEvidence(fixture.writer, {
      requestId: 'req-f06-response', provider: 'cli-provider', model: 'cli-model', api: 'openai',
    });
    evidence.setSecret(token);
    evidence.recordResponse('adapter', 'chunk', responsePayload);
    evidence.finishRequest({ outcome: 'completed', path: 'fixture_complete' });
    const legacyPayload = JSON.stringify({
      $encoding: 'tagged-json-v1',
      value: { historical: 'legacy-value-must-not-be-rewritten' },
      redactions: { policy: 'credential-exclusion-v1', key_paths: [], key_count: 0, secret_paths: [], secret_count: 0, total_count: 0 },
    });
    fixture.writer.write(
      'llm_response_evidence', 'schema=1', 'request=req-f06-legacy', 'provider=cli-provider',
      'model=cli-model', 'api=openai', 'evidence_seq=1', 'layer=sdk', 'kind=legacy',
      'payload_encoding=tagged-json-v1', `payload=${legacyPayload}`,
    );
    const diskRows = await readRows(fixture.fs);

    process.env.CHESTNUT_ROOT = fixture.tempDir;
    await auditQueryCommand(
      makeAuditCommandDeps(dir => new NodeFileSystem({ baseDir: dir })),
      { claw: 'motion', file: 'audit', type: 'llm_response_evidence', col: { request: 'req-f06-response' }, json: true },
    );
    const responseOutput = parseStdoutLines();
    const outputChunk = responseOutput.find(row => (row.cols as string[]).includes('kind=chunk'))!;
    const outputRaw = (outputChunk.cols as string[]).find(value => value.startsWith('payload='))!.slice('payload='.length);
    const diskChunk = diskRows.find(row => col(row, 'request') === 'req-f06-response' && col(row, 'kind') === 'chunk')!;
    expect(outputRaw).toBe(col(diskChunk, 'payload'));
    expect(JSON.parse(outputRaw)).toMatchObject({
      $encoding: 'tagged-json-v2', policy: 'response-verbatim-v1', value: responsePayload,
    });
    expect(outputRaw).toContain(token);
    expect(outputRaw).toContain('tool-owned-f06-key');

    stdoutSpy.mockClear();
    await auditQueryCommand(
      makeAuditCommandDeps(dir => new NodeFileSystem({ baseDir: dir })),
      { claw: 'motion', file: 'audit', type: 'llm_response_evidence', col: { request: 'req-f06-legacy' }, json: true },
    );
    const legacyOutput = parseStdoutLines();
    expect(legacyOutput).toHaveLength(1);
    const legacyRaw = (legacyOutput[0]!.cols as string[]).find(value => value.startsWith('payload='))!.slice('payload='.length);
    expect(legacyRaw).toBe(legacyPayload);
    expect(JSON.parse(legacyRaw)).toEqual(JSON.parse(legacyPayload));
  });

  it('R13: --all-files reads rotated evidence files and filters by type', async () => {
    const fixture = makeFixture();
    const first = await writeProductionEvidence(fixture.writer, fixture.fs, TEXT);
    const rotated = createAuditWriter(fixture.fs, 'audit.old.tsv');
    const second = await writeProductionEvidence(rotated, fixture.fs, SECOND_TEXT, 'audit.old.tsv');

    process.env.CHESTNUT_ROOT = fixture.tempDir;
    await auditQueryCommand(
      makeAuditCommandDeps(dir => new NodeFileSystem({ baseDir: dir })),
      { claw: 'motion', file: 'audit', allFiles: true, type: 'llm_response_evidence', json: true },
    );

    const output = parseStdoutLines();
    const requests = new Set(output
      .map(row => (row.cols as string[]).find(value => value.startsWith('request='))!.slice('request='.length)));
    expect(requests).toEqual(new Set([first.requestId, second.requestId]));
  });

  it('R13: a corrupt tail is diagnosed and skipped while valid rows remain queryable', async () => {
    const fixture = makeFixture();
    const { requestId } = await writeProductionEvidence(fixture.writer, fixture.fs, TEXT);
    fsNative.appendFileSync(path.join(fixture.motionDir, 'audit.tsv'), 'this is not a valid audit row\n');

    process.env.CHESTNUT_ROOT = fixture.tempDir;
    await auditQueryCommand(
      makeAuditCommandDeps(dir => new NodeFileSystem({ baseDir: dir })),
      { claw: 'motion', file: 'audit', type: 'llm_response_evidence', col: { request: requestId }, json: true },
    );

    const output = parseStdoutLines();
    expect(output.length).toBeGreaterThan(0);
    expect(output.every(row => (row.cols as string[]).includes(`request=${requestId}`))).toBe(true);
    const stderr = stderrSpy.mock.calls.map(call => String(call[0])).join('');
    expect(stderr).toContain('[audit-reader] malformed row skipped');
  });

  it('R13: a historical request with no rows stays absent (exit 3), no upstream-empty inference', async () => {
    const fixture = makeFixture();
    await writeProductionEvidence(fixture.writer, fixture.fs, TEXT);

    process.env.CHESTNUT_ROOT = fixture.tempDir;
    await auditQueryCommand(
      makeAuditCommandDeps(dir => new NodeFileSystem({ baseDir: dir })),
      { claw: 'motion', file: 'audit', type: 'llm_response_evidence', col: { request: 'not-recorded' }, json: true },
    );

    expect(parseStdoutLines()).toHaveLength(0);
    expect(process.exitCode).toBe(3);
    const stderr = stderrSpy.mock.calls.map(call => String(call[0])).join('');
    expect(stderr).toContain('No audit rows match filter');
    expect(stderr).not.toContain('empty upstream');
  });
});
