import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createLLMOrchestrator } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { computeDynamicCallTimeoutMs, estimatePromptTokens } from '../../../src/foundation/llm-orchestrator/utils.js';
import {
  DEFAULT_LLM_TIMEOUT_MS,
  LLM_TIMEOUT_MAX_MS,
  LLM_TIMEOUT_TOKENS_PER_SECOND,
} from '../../../src/foundation/llm-orchestrator/defaults.js';
import { isContextExceededError, type LLMEvent, type LLMStreamChunk } from '../../../src/foundation/llm-orchestrator/index.js';
import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { LLM_INSTANCE_STATE_FILE } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import type { LLMOrchestratorOwner } from '../../../src/foundation/llm-orchestrator/recovery.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { providerEntryId } from './provider-test-fixtures.js';

const SMALL_WINDOW_MODEL = 'openai/gpt-3.5-turbo-0613';
const SMALL_WINDOW = 4_095;
const CONTEXT_INPUT_TOKENS = 200_000;
const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorOwner[] = [];
const dirs: string[] = [];

function candidate(name: string, model = 'gpt-4o-mini') {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`, model, protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return {
    entryId: providerEntryId(name), input,
    callDefaults: { temperature: 0, timeoutMs: DEFAULT_LLM_TIMEOUT_MS },
    displayName: name,
  };
}

function outputItem(text: string) {
  return {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function success(text = 'ok', inputTokens = 1): Response {
  const item = outputItem(text);
  const frames = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: inputTokens, output_tokens: 1, total_tokens: inputTokens + 1 } } },
  ];
  const wire = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function httpError(status: number, message: string, retryAfterSeconds?: number): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) }),
    },
  });
}

async function fixture(
  names: string[],
  respond: (url: string, count: number) => Response | Promise<Response>,
) {
  const dir = await createTrackedTempDir('context-budget-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const emitted: LLMEvent[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request) => respond(String(input), fetchMock.mock.calls.length));
  vi.stubGlobal('fetch', fetchMock);
  const owner = createLLMOrchestrator({
    lifecycle: { mode: 'durable', fs },
    primary: candidate(names[0]!, names[0] === 'openrouter' ? SMALL_WINDOW_MODEL : 'gpt-4o-mini'),
    fallbacks: names.slice(1).map(name => candidate(name)),
    maxAttempts: 1,
    retryDelayMs: 0,
    events: { emit: event => { emitted.push(event); } },
    providerFactory,
  });
  owners.push(owner);
  const readState = () => JSON.parse(fsNative.readFileSync(path.join(dir, 'status', LLM_INSTANCE_STATE_FILE), 'utf8'));
  return { owner, emitted, fetchMock, readState };
}

function overFormerHardLimitMessages() {
  return [{ role: 'user' as const, content: 'word '.repeat(4_000) }];
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

describe('no preflight admission with real provider I/O', () => {
  it('dynamic timeout still grows with input and remains capped', () => {
    expect(computeDynamicCallTimeoutMs(DEFAULT_LLM_TIMEOUT_MS, 0)).toBe(DEFAULT_LLM_TIMEOUT_MS);
    expect(computeDynamicCallTimeoutMs(DEFAULT_LLM_TIMEOUT_MS, 50_000)).toBe(
      DEFAULT_LLM_TIMEOUT_MS + (50_000 / LLM_TIMEOUT_TOKENS_PER_SECOND) * 1_000,
    );
    expect(computeDynamicCallTimeoutMs(DEFAULT_LLM_TIMEOUT_MS, 10_000_000)).toBe(LLM_TIMEOUT_MAX_MS);
  });

  it.each(['call', 'stream'] as const)('former hard-limit input reaches real fetch through %s without budget warning', async mode => {
    const f = await fixture(['openrouter'], () => success('ok'));
    const options = { messages: overFormerHardLimitMessages() };
    expect(estimatePromptTokens(options)).toBeGreaterThan(SMALL_WINDOW * 0.8);

    if (mode === 'call') {
      await expect(f.owner.call(options)).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    } else {
      const chunks: LLMStreamChunk[] = [];
      for await (const chunk of f.owner.stream(options)) chunks.push(chunk);
      expect(chunks).toContainEqual({ type: 'text_delta', delta: 'ok' });
    }
    expect(f.fetchMock).toHaveBeenCalledTimes(1);
    expect(f.emitted.map(event => event.type)).not.toContain('context_budget_warning');
  });
});

describe('real context-exceeded failover and failure accounting', () => {
  // @verifies LLMOrchestrator-CONTEXT
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('single real 413 retains its typed cause without polluting shared candidate health', async () => {
    const f = await fixture(['primary'], () => httpError(413, 'request too large'));
    let caught: unknown;
    await f.owner.call({ messages: overFormerHardLimitMessages() }).catch(error => { caught = error; });

    expect(isContextExceededError(caught)).toBe(true);
    expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
    const aggregate = caught as LLMAllProvidersFailedError;
    expect(aggregate.failures).toHaveLength(1);
    expect(aggregate.failures[0]!.error.name).toBe('LLMContextExceededError');
    expect(f.fetchMock).toHaveBeenCalledTimes(1);
    expect(f.emitted).toContainEqual(expect.objectContaining({
      type: 'all_providers_context_exceeded', totalAttempted: 1, skippedCount: 0,
    }));
    expect(f.readState().providers[0]).toMatchObject({ status: 'available' });
    expect(f.readState().providers[0].consecutiveFailures ?? 0).toBe(0);
    expect(f.readState().providers[0].retryAt).toBeUndefined();
  });

  // @verifies LLMOrchestrator-CONTEXT
  it('primary 413 ends that candidate and a real fallback response succeeds', async () => {
    const f = await fixture(['primary', 'fallback'], url =>
      url.includes('primary.test') ? httpError(413, 'primary too large') : success('fallback ok'));
    await expect(f.owner.call({ messages: [] })).resolves.toMatchObject({ content: [{ type: 'text', text: 'fallback ok' }] });
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
    expect(f.emitted.filter(event => event.type === 'context_exceeded_throwthrough')).toHaveLength(1);
    expect(f.emitted.filter(event => event.type === 'all_providers_context_exceeded')).toHaveLength(0);
  });

  // @verifies LLMOrchestrator-CONTEXT
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('mixed transient and context failures retain both ordered causes without all-context aggregation', async () => {
    const f = await fixture(['primary', 'fallback'], url =>
      url.includes('primary.test') ? httpError(503, 'primary unavailable') : httpError(413, 'fallback too large'));
    let caught: unknown;
    await f.owner.call({ messages: [] }).catch(error => { caught = error; });

    expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
    const aggregate = caught as LLMAllProvidersFailedError;
    expect(aggregate.failures.map(failure => failure.provider)).toEqual(['primary', 'fallback']);
    expect(aggregate.failures.map(failure => failure.error.name)).toEqual(['LLMError', 'LLMContextExceededError']);
    expect(f.emitted.filter(event => event.type === 'all_providers_context_exceeded')).toHaveLength(0);
  });

  // @verifies LLMOrchestrator-CONTEXT
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('natural sticky state skips primary and reports attempted and skipped counts for fallback 413', async () => {
    let fallbackCalls = 0;
    const f = await fixture(['primary', 'fallback'], url => {
      if (url.includes('primary.test')) return httpError(503, 'primary unavailable');
      fallbackCalls++;
      return fallbackCalls === 1 ? success('sticky fallback') : httpError(413, 'fallback too large');
    });
    await expect(f.owner.call({ messages: [] })).resolves.toMatchObject({ content: [{ type: 'text', text: 'sticky fallback' }] });
    expect(f.readState().providers[0]).toMatchObject({ status: 'waiting', consecutiveFailures: 1 });

    let caught: unknown;
    await f.owner.call({ messages: [] }).catch(error => { caught = error; });
    expect(caught).toBeInstanceOf(LLMAllProvidersFailedError);
    const aggregate = caught as LLMAllProvidersFailedError;
    expect(aggregate.failures.map(failure => failure.provider)).toEqual(['fallback']);
    expect(f.emitted).toContainEqual(expect.objectContaining({
      type: 'all_providers_context_exceeded', totalAttempted: 1, skippedCount: 1,
    }));
    expect(f.fetchMock).toHaveBeenCalledTimes(3);
  });

  // @verifies LLMOrchestrator-CONTEXT
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('completion-time context overflow emits reset before failure, switches once and preserves shared health', async () => {
    const f = await fixture(['primary', 'fallback'], url =>
      url.includes('primary.test') ? success('partial', CONTEXT_INPUT_TOKENS) : success('fallback complete'));
    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of f.owner.stream({ messages: [] })) chunks.push(chunk);

    expect(chunks[0]).toEqual({ type: 'text_delta', delta: 'partial' });
    const resetIndex = chunks.findIndex(chunk => chunk.type === 'reset' && chunk.provider === 'primary');
    const failedIndex = chunks.findIndex(chunk => chunk.type === 'provider_failed' && chunk.provider === 'primary');
    expect(resetIndex).toBeGreaterThan(0);
    expect(failedIndex).toBeGreaterThan(resetIndex);
    expect(chunks).toContainEqual({ type: 'text_delta', delta: 'fallback complete' });
    expect(chunks.at(-1)).toMatchObject({ type: 'done' });
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
    expect(f.readState().providers[0]).toMatchObject({ status: 'available' });
    expect(f.readState().providers[0].consecutiveFailures ?? 0).toBe(0);
    expect(f.readState().providers[0].retryAt).toBeUndefined();
  });
});
