import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  createDurableLLMOrchestrator,
  createLLMOrchestrator,
  DEFAULT_LLM_TIMEOUT_MS,
  LLMAllProvidersFailedError,
  LLMRecoveryWaitRequiredError,
  type LLMEventSink,
  type LLMOrchestratorOwner,
} from '../../../src/foundation/llm-orchestrator/index.js';
import { LLM_INSTANCE_STATE_FILE } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import {
  LLMAuthError,
  LLMContextExceededError,
  LLMError,
  LLMNetworkError,
  LLMOutputBudgetExceededError,
  LLMRateLimitError,
  LLMQuotaError,
} from '../../../src/foundation/llm-provider/errors.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };
const RESPONSE_TEXT = 'phase 2481 complete response';
const RETRY_AFTER_SECONDS = 30;
const ENTRY_ID = '11111111-1111-4111-8111-111111111111';
const providerFactory = createProviderInputFactory({});
const owners: LLMOrchestratorOwner[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

function providerInput(model: string): ProviderInput {
  return {
    baseUrl: 'https://api.test.local/v1',
    model,
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: 'sk-test-key' },
  };
}

function candidate(name: string, entryId?: string) {
  return {
    ...(entryId === undefined ? {} : { entryId }),
    input: providerInput(`gpt-4o-mini-${name}`),
    callDefaults: { temperature: 0, timeoutMs: DEFAULT_LLM_TIMEOUT_MS },
    displayName: name,
  };
}

function makeOrchestrator(withFallback = false) {
  const events: LLMEventSink = { emit: () => {} };
  const orchestrator = createLLMOrchestrator({
    lifecycle: { mode: 'ephemeral' },
    primary: candidate('primary'),
    fallbacks: withFallback ? [candidate('fallback')] : [],
    maxAttempts: 1,
    retryDelayMs: 0,
    events,
    providerFactory,
  });
  owners.push(orchestrator);
  return { orchestrator, events };
}

function outputItem(text: string): Record<string, unknown> {
  return {
    type: 'message',
    id: 'msg_1',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function responseFrames(text: string, complete: boolean): unknown[] {
  const item = outputItem(text);
  const frames: unknown[] = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    {
      type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1',
      part: { type: 'output_text', text: '', annotations: [] },
    },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
  ];
  if (complete) frames.push({
    type: 'response.completed',
    response: {
      id: 'r_1', status: 'completed', output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  });
  return frames;
}

function sse(frames: unknown[]): Response {
  const wire = frames.map(frame =>
    `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function httpError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('phase 1944 Step B: LLMOrchestrator.getFailureDisposition', () => {
  it('transient / rate_limit / quota / permanent 类失败 → provider_recovery_scheduled', () => {
    const { orchestrator } = makeOrchestrator();

    expect(orchestrator.getFailureDisposition(new LLMNetworkError('p', new Error('ECONNRESET')))).toBe('provider_recovery_scheduled');
    expect(orchestrator.getFailureDisposition(new LLMRateLimitError('p'))).toBe('provider_recovery_scheduled');
    expect(orchestrator.getFailureDisposition(new LLMQuotaError('p', 'quota exceeded'))).toBe('provider_recovery_scheduled');
    expect(orchestrator.getFailureDisposition(new LLMAuthError('p', 401))).toBe('provider_recovery_scheduled');
    expect(orchestrator.getFailureDisposition(new LLMError('base llm error'))).toBe('provider_recovery_scheduled');
  });

  it('聚合错误按 nested 分类归派（transient 优先 / 全 permanent）', () => {
    const { orchestrator } = makeOrchestrator();

    const transientAggregate = new LLMAllProvidersFailedError([
      { provider: 'p1', error: new LLMNetworkError('p1', new Error('down')) },
      { provider: 'p2', error: new LLMAuthError('p2', 401) },
    ]);
    expect(orchestrator.getFailureDisposition(transientAggregate)).toBe('provider_recovery_scheduled');

    const permanentAggregate = new LLMAllProvidersFailedError([
      { provider: 'p1', error: new LLMAuthError('p1', 401) },
      { provider: 'p2', error: new LLMAuthError('p2', 403) },
    ]);
    expect(orchestrator.getFailureDisposition(permanentAggregate)).toBe('provider_recovery_scheduled');
  });

  it('context_exceeded / abort / unknown 各自归类，不误标 provider recovery', () => {
    const { orchestrator } = makeOrchestrator();

    expect(orchestrator.getFailureDisposition(new LLMContextExceededError('p', 400, 'context length exceeded')))
      .toBe('context_exceeded');
    expect(orchestrator.getFailureDisposition(new LLMOutputBudgetExceededError('p', 200_000, 190_000, 20_000, 'output budget exceeded')))
      .toBe('context_exceeded');

    const abort = new Error('aborted');
    abort.name = 'AbortError';
    expect(orchestrator.getFailureDisposition(abort)).toBe('abort');

    expect(orchestrator.getFailureDisposition(new Error('plain crash'))).toBe('unknown');
    expect(orchestrator.getFailureDisposition('string failure')).toBe('unknown');
    expect(orchestrator.getFailureDisposition(undefined)).toBe('unknown');
  });

  it('owner 直接提供统一失败处置结论（无 session/scoped 视图）', () => {
    const { orchestrator } = makeOrchestrator();

    const err = new LLMNetworkError('p', new Error('offline'));
    expect(orchestrator.getFailureDisposition(err)).toBe('provider_recovery_scheduled');
    expect(orchestrator.getFailureDisposition(new Error('nope'))).toBe('unknown');
  });

  it('查询只读：不触发 retry/状态变化，provider 信息不变', () => {
    const { orchestrator } = makeOrchestrator();
    const before = orchestrator.getProviderInfo();

    orchestrator.getFailureDisposition(new LLMRateLimitError('p'));
    orchestrator.getFailureDisposition(new LLMAuthError('p', 401));

    expect(orchestrator.getProviderInfo()).toEqual(before);
  });

  // @verifies LLMOrchestrator-FINAL
  it('returns text only for a complete real Responses stream and rejects a truncated stream', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sse(responseFrames(RESPONSE_TEXT, true)));
    vi.stubGlobal('fetch', fetchMock);
    const { orchestrator } = makeOrchestrator();
    await expect(orchestrator.call(CALL)).resolves.toMatchObject({
      content: [{ type: 'text', text: RESPONSE_TEXT }],
      stop_reason: 'end_turn',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const truncatedFetch = vi.fn().mockResolvedValue(sse(responseFrames('truncated', false)));
    vi.stubGlobal('fetch', truncatedFetch);
    const truncated = makeOrchestrator();
    await expect(truncated.orchestrator.call(CALL)).rejects.toThrow();
    expect(truncatedFetch).toHaveBeenCalledTimes(1);
  });

  // @verifies LLMOrchestrator-FINAL
  it('exposes all real exhausted candidate failures and keeps disposition read-only', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(httpError(503, 'primary unavailable'))
      .mockResolvedValueOnce(httpError(401, 'fallback unauthorized'));
    vi.stubGlobal('fetch', fetchMock);
    const { orchestrator } = makeOrchestrator(true);

    let thrown: unknown;
    await orchestrator.call(CALL).catch(error => { thrown = error; });
    expect(thrown).toBeInstanceOf(LLMAllProvidersFailedError);
    if (!(thrown instanceof LLMAllProvidersFailedError)) throw new Error('expected aggregate failure');
    expect(thrown.failures).toHaveLength(2);
    expect(thrown.failures.map(failure => failure.error.message)).toEqual([
      expect.stringContaining('primary unavailable'),
      expect.stringContaining('fallback unauthorized'),
    ]);
    const providerBefore = orchestrator.getProviderInfo();
    const scheduleBefore = await orchestrator.inspectRecoverySchedule();

    expect(orchestrator.getFailureDisposition(thrown)).toBe('provider_recovery_scheduled');
    expect(orchestrator.getFailureDisposition(thrown)).toBe('provider_recovery_scheduled');
    expect(orchestrator.getProviderInfo()).toEqual(providerBefore);
    expect(await orchestrator.inspectRecoverySchedule()).toEqual(scheduleBefore);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // @verifies LLMOrchestrator-FINAL
  it('persists a real 429 wait schedule and admits no network call before its lower bound', async () => {
    const dir = await createTrackedTempDir('failure-disposition-');
    dirs.push(dir);
    const fs = new NodeFileSystem({ baseDir: dir });
    const fetchMock = vi.fn().mockResolvedValue(httpError(429, 'rate limited', {
      'retry-after': String(RETRY_AFTER_SECONDS),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const orchestrator = createDurableLLMOrchestrator({
      lifecycle: { mode: 'durable', fs },
      primary: candidate('primary', ENTRY_ID),
      maxAttempts: 1,
      retryDelayMs: 0,
      events: { emit: () => {} },
      providerFactory,
    });
    owners.push(orchestrator);

    let failure: unknown;
    await orchestrator.call(CALL).catch(error => { failure = error; });
    expect(failure).toBeInstanceOf(LLMAllProvidersFailedError);
    const state = JSON.parse(fsNative.readFileSync(path.join(dir, 'status', LLM_INSTANCE_STATE_FILE), 'utf8'));
    const retryAt = state.providers[0].retryAt as number;
    const expectedSchedule = {
      kind: 'at' as const,
      revision: state.revision as number,
      resumeAt: new Date(retryAt).toISOString(),
    };
    expect(retryAt).toBe(state.providers[0].lastError.at + RETRY_AFTER_SECONDS * 1000);
    const providerBefore = orchestrator.getProviderInfo();
    const scheduleBefore = await orchestrator.inspectRecoverySchedule();
    expect(scheduleBefore).toEqual(expectedSchedule);

    let waiting: unknown;
    await orchestrator.call(CALL).catch(error => { waiting = error; });
    expect(waiting).toBeInstanceOf(LLMRecoveryWaitRequiredError);
    if (!(waiting instanceof LLMRecoveryWaitRequiredError)) throw new Error('expected recovery wait');
    expect(waiting.schedule).toEqual(expectedSchedule);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(orchestrator.getFailureDisposition(failure)).toBe('provider_recovery_scheduled');
    expect(orchestrator.getProviderInfo()).toEqual(providerBefore);
    expect(await orchestrator.inspectRecoverySchedule()).toEqual(scheduleBefore);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
