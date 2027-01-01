import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createLLMOrchestrator } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLM_INSTANCE_STATE_FILE } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { LLMRecoveryWaitRequiredError } from '../../../src/foundation/llm-orchestrator/errors.js';
import type { LLMEvent } from '../../../src/foundation/llm-orchestrator/types.js';
import type { LLMOrchestratorOwner } from '../../../src/foundation/llm-orchestrator/recovery.js';
import {
  LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS,
  LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
  DEFAULT_LLM_TIMEOUT_MS,
} from '../../../src/foundation/llm-orchestrator/defaults.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { providerStatesOf } from './test-internals.js';

const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };
const providerFactory = createProviderInputFactory({});
const dirs: string[] = [];
const owners: LLMOrchestratorOwner[] = [];

function candidate(name: string) {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return {
    entryId: providerEntryId(name),
    input,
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

function success(text = 'ok'): Response {
  const item = outputItem(text);
  const frames = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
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

async function fixture(names: string[], maxAttempts = 1) {
  const dir = await createTrackedTempDir('retry-after-deferred-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const events: LLMEvent[] = [];
  const makeOwner = () => {
    const owner = createLLMOrchestrator({
      lifecycle: { mode: 'durable', fs },
      primary: candidate(names[0]!),
      fallbacks: names.slice(1).map(candidate),
      maxAttempts,
      retryDelayMs: 0,
      events: { emit: event => { events.push(event); } },
      providerFactory,
    });
    owners.push(owner);
    return owner;
  };
  const owner = makeOwner();
  const readState = () => JSON.parse(fsNative.readFileSync(path.join(dir, 'status', LLM_INSTANCE_STATE_FILE), 'utf8'));
  return { owner, makeOwner, events, readState };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-11-04T00:00:00.000Z');
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

describe('Retry-After defers provider instead of sleeping in-call', () => {
  // @verifies LLMOrchestrator-AFTER
  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('third-provider success preserves both exact Retry-After floors and the next call skips them', async () => {
    const startedAt = Date.now();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('primary.test')) return httpError(429, 'primary limited', 120);
      if (url.includes('second.test')) return httpError(429, 'second limited', 300);
      return success('third ok');
    });
    vi.stubGlobal('fetch', fetchMock);
    const f = await fixture(['primary', 'second', 'third']);

    await expect(f.owner.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'third ok' }] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(f.events.filter(event => event.type === 'retry_scheduled')).toHaveLength(0);
    let state = f.readState();
    expect(state.providers[0].retryAt).toBe(startedAt + 120_000);
    expect(state.providers[1].retryAt).toBe(startedAt + 300_000);
    expect(state.providers[0].lastError).toMatchObject({ class: 'rate_limit', retryAfterSec: 120 });
    expect(state.providers[1].lastError).toMatchObject({ class: 'rate_limit', retryAfterSec: 300 });
    expect(state.recovery.failures).toHaveLength(2);

    await expect(f.owner.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'third ok' }] });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.slice(3).map(call => String(call[0])).join('')).toContain('third.test');
    state = f.readState();
    expect(state.providers[0].retryAt).toBe(startedAt + 120_000);
    expect(state.providers[1].retryAt).toBe(startedAt + 300_000);
    expect(state.recovery.failures).toHaveLength(2);
  });

  // @verifies LLMOrchestrator-AFTER
  it('stream records a real 429 before fallback success without an in-call retry delay', async () => {
    const startedAt = Date.now();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(httpError(429, 'primary limited', 7))
      .mockResolvedValueOnce(success('fallback ok'));
    vi.stubGlobal('fetch', fetchMock);
    const f = await fixture(['primary', 'fallback']);

    const chunks = [];
    for await (const chunk of f.owner.stream(CALL)) chunks.push(chunk);
    expect(chunks.some(chunk => chunk.type === 'done')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(f.events.filter(event => event.type === 'retry_scheduled')).toHaveLength(0);
    expect(f.readState().providers[0].retryAt).toBe(startedAt + 7_000);
    expect(f.readState().recovery.failures).toHaveLength(1);
  });

  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('all-failed aggregation records each real candidate failure exactly once', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(httpError(429, 'primary limited', 3))
      .mockResolvedValueOnce(httpError(429, 'fallback limited', 4)));
    const f = await fixture(['primary', 'fallback']);
    await expect(f.owner.call(CALL)).rejects.toThrow();

    const state = f.readState();
    expect(state.recovery.failures).toHaveLength(2);
    expect(state.providers.map((provider: { consecutiveFailures: number }) => provider.consecutiveFailures)).toEqual([1, 1]);
    expect(state.recovery.providers).toEqual([]);
    expect(state.recovery.budget).toMatchObject({
      retryCount: 0,
      retryDelayMs: LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
      quotaDelayMs: LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS,
    });
    expect(providerStatesOf(f.owner).map(provider => provider.consecutiveFailures)).toEqual([1, 1]);
  });

  // @verifies LLMOrchestrator-FAILURE-ACCOUNTING
  it('two real 429 responses with equal Retry-After values keep independent failure accounting', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      httpError(429, `${String(input).includes('primary.test') ? 'primary' : 'fallback'} limited`, 2));
    vi.stubGlobal('fetch', fetchMock);
    const f = await fixture(['primary', 'fallback']);

    await expect(f.owner.call(CALL)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const state = f.readState();
    expect(state.recovery.failures).toHaveLength(2);
    expect(state.providers.map((provider: { consecutiveFailures: number }) => provider.consecutiveFailures)).toEqual([1, 1]);
    expect(f.events.filter(event => event.type === 'call_attempt_result' && event.outcome === 'failure')).toHaveLength(2);
    expect(providerStatesOf(f.owner).map(provider => provider.consecutiveFailures)).toEqual([1, 1]);
  });

  // @verifies LLMOrchestrator-AFTER
  it('restart retains the exact lower bound and admits the real provider only after it', async () => {
    const startedAt = Date.now();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(httpError(429, 'limited', 2))
      .mockImplementation(async () => success('recovered'));
    vi.stubGlobal('fetch', fetchMock);
    const f = await fixture(['primary']);
    await expect(f.owner.call(CALL)).rejects.toThrow();
    await f.owner.close();

    const restarted = f.makeOwner();
    await vi.advanceTimersByTimeAsync(1_999);
    await expect(restarted.call(CALL)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(f.readState().providers[0].retryAt).toBe(startedAt + 2_000);
    expect(await restarted.inspectRecoverySchedule()).toMatchObject({ resumeAt: new Date(startedAt + 2_000).toISOString() });

    await vi.advanceTimersByTimeAsync(1);
    await expect(restarted.call(CALL)).resolves.toMatchObject({ content: [{ type: 'text', text: 'recovered' }] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('ordinary transient failures retain the same-provider real retry path', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(httpError(503, 'offline'))
      .mockResolvedValueOnce(success('retry ok')));
    const f = await fixture(['primary'], 2);
    const pending = f.owner.call(CALL);
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toMatchObject({ content: [{ type: 'text', text: 'retry ok' }] });
    expect(f.readState().recovery.failures).toHaveLength(0);
    expect(f.events.filter(event => event.type === 'retry_scheduled')).toHaveLength(1);
  });
});
