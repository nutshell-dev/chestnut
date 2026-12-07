/**
 * Phase 2321 Step D: built CLI subprocess over durable response evidence.
 *
 * Runs in integration-process; the real `auditQueryCommand` direct assertions
 * (which replace process-global stdout/stderr) live in the sibling
 * `audit-query-response-evidence.direct.test.ts` registered in
 * PROCESS_OUTPUT_FILES.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { createProviderInputFactory } from '../../src/foundation/llm-provider/provider-factory.js';
import { createAuditWriter } from '../../src/foundation/audit/factory.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { createTrackedTempDirSync } from '../utils/temp.js';
import { runChildProcess } from '../utils/child-process.js';

const CLI_ENTRY = path.resolve(process.cwd(), 'dist/cli.js');
const TEXT = 'CLI durable response evidence text';
/** 30s integration-process budget minus process startup and assertion reserve. */
const CLI_QUERY_TIMEOUT_MS = 20_000;

let savedRoot: string | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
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
  const tempDir = createTrackedTempDirSync('chestnut-phase2321-cli-');
  const motionDir = path.join(tempDir, '.chestnut', 'motion');
  fsNative.mkdirSync(motionDir, { recursive: true });
  const fs = new NodeFileSystem({ baseDir: motionDir });
  const writer = createAuditWriter(fs, 'audit.tsv');
  return { tempDir, motionDir, fs, writer };
}

async function writeProductionEvidence(writer: ReturnType<typeof createAuditWriter>, text: string): Promise<void> {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(frames(text))));
  const provider = createProviderInputFactory({}, { auditLog: writer }).create({
    model: 'probe-model',
    protocol: 'openai-responses',
    baseUrl: 'https://cli.test/v1',
    authentication: { kind: 'api_key', value: 'sk-test-key' },
  }).provider;
  const response = await provider.call({ messages: [{ role: 'user', content: 'hi' }] });
  expect(response.content).toEqual([{ type: 'text', text }]);
}

describe('Phase 2321 D — built CLI subprocess', () => {
  it('R13: built CLI parses --type/--col/--json against the fixture root', async context => {
    expect(fsNative.existsSync(CLI_ENTRY)).toBe(true);
    const fixture = makeFixture();
    await writeProductionEvidence(fixture.writer, TEXT);
    const auditText = fsNative.readFileSync(path.join(fixture.motionDir, 'audit.tsv'), 'utf8');
    const requestId = auditText.match(/request=([0-9a-f-]{36})/)?.[1];
    expect(requestId).toBeDefined();
    fsNative.writeFileSync(path.join(fixture.tempDir, '.chestnut', 'config.yaml'), [
      "version: '1'",
      'llm:',
      '  primary:',
      '    label: phase2321-cli',
      '    provider_id: custom:phase2321-cli',
      '    api_format: openai',
      '    auth_profile: api_key',
      '    api_key: ${CHESTNUT_PHASE2321_CLI_KEY}',
      '    model: probe-model',
      '    base_url: https://cli.test/v1',
      '  retry_attempts: 1',
      '  retry_delay_ms: 0',
      '',
    ].join('\n'));

    const result = await runChildProcess(process.execPath, [
      CLI_ENTRY,
      'audit', 'query',
      '--claw', 'motion',
      '--type', 'llm_response_evidence',
      '--col', `request=${requestId}`,
      '--json',
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CHESTNUT_ROOT: fixture.tempDir,
        CHESTNUT_PHASE2321_CLI_KEY: 'sk-test-key',
        CHESTNUT_AGENT_INVOCATION: undefined,
        CHESTNUT_CALLER_AGENT_ID: undefined,
        CHESTNUT_SUBAGENT_TASK_ID: undefined,
      },
      timeoutMs: CLI_QUERY_TIMEOUT_MS,
      signal: context.signal,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, String(result.stderr)).toBe(0);
    const lines = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every(row => (row.cols as string[]).includes(`request=${requestId}`))).toBe(true);
    const close = lines.find(row => (row.cols as string[]).includes('kind=request_closed'));
    expect(close).toBeDefined();
    expect(JSON.stringify(close!.cols)).toContain('observed_eof');
  });
});
