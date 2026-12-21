/**
 * Phase 1925 Step C: PiAiAdapter 行为测试。
 *
 * mock 方式：vi.stubGlobal('fetch') 手搓协议真形态 SSE / 错误响应（与旧适配器
 * 测试同形），经 createLLMProvider factory 拿 adapter（pi-ai 动态 import 真实
 * 执行——协议解析走 pi-ai 真实现，不 mock pi-ai 本身）。
 * 覆盖：三协议 text/tool/thinking/usage chunk 语义、typed error 分类
 * （401/404/429+retry-after/400 context/400 budget/500/network/abort/timeout）、
 * catalog 命中与 baseUrl 覆盖、自建 Model、extra headers、apiKey 传递、
 * dropThinkingBlocks、output budget 自动重试、Google 族退化（无注入 fetch）。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  createLLMProvider,
  createProviderFromConnection,
} from '../../../src/foundation/llm-provider/provider-factory.js';
import { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
const { LLMAuthError, LLMModelNotFoundError, LLMRateLimitError, LLMQuotaError, LLMContextExceededError, LLMOutputBudgetExceededError, LLMTimeoutError, LLMNetworkError, LLMError, LLMEmptyResponseError } = llmProviderCall;
type ProviderStreamChunk = llmProviderCall.ProviderStreamChunk;
import { llmProviderConfigContract } from '../../../src/foundation/llm-provider/index.js';
const { DEFAULT_LLM_TIMEOUT_MS } = llmProviderConfigContract;
import type { ProviderConfig } from '../../../src/foundation/llm-provider/types.js';
import type { Message } from '../../../src/foundation/dialog-store/index.js';

import { LLMQuotaError as RootLLMQuotaError } from '../../../src/index.js';
import { ExternalAbortError } from '../../../src/foundation/llm-provider/abort-helper.js';
import { createPiAiCredentialStore } from '../../../src/foundation/llm-provider/pi-ai-credentials.js';
import { llmProviderConfigSchema } from '../../../src/foundation/llm-provider/llm-provider-config-schema.js';
import { toProviderConfig } from '../../../src/foundation/llm-provider/config-adapter.js';
import { loadPiAiRuntime, resolvePiAiModel } from '../../../src/foundation/llm-provider/pi-ai-support.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function baseConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    name: 'test-provider',
    apiKey: 'sk-test-key',
    baseUrl: 'https://api.test.invalid/v1',
    model: 'test-model',
    temperature: 0.7,
    timeoutMs: DEFAULT_LLM_TIMEOUT_MS,
    apiFormat: 'openai',
    ...overrides,
  };
}

function sseResponse(lines: string[], status = 200, headers: Record<string, string> = {}): Response {
  // SSE 事件之间必须空行分隔（否则 pi-ai 将相邻 data 行视为同一事件的多 data 字段拼接）
  const body = lines.map((l) => `${l}\n\n`).join('');
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/event-stream', ...headers },
  });
}

function jsonResponse(data: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Phase 1977：Kimi 实际报文（exceeded 后带 model id，上游 predicate 0.87.1/1.4.0 均 miss）。 */
const KIMI_TOKEN_LIMIT = 'Your request exceeded k3-256k model token limit: 262144';

/** OpenAI chat.completions SSE 帧 */
function openaiSse(frames: unknown[]): string[] {
  return [...frames.map((f) => `data: ${JSON.stringify(f)}`), 'data: [DONE]'];
}

function openaiTextFrames(text: string, finish = 'stop'): unknown[] {
  return [
    { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
  ];
}

async function collectChunks(adapter: { stream?: (o: object) => AsyncIterableIterator<ProviderStreamChunk> }): Promise<ProviderStreamChunk[]> {
  const chunks: ProviderStreamChunk[] = [];
  for await (const chunk of adapter.stream!({ messages: [{ role: 'user', content: 'hi' }] })) {
    chunks.push(chunk);
  }
  return chunks;
}

describe('PiAiAdapter — openai-completions 协议', () => {
  it('text delta + usage + stopReason 归一（end_turn）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('hello')))));
    const adapter = createLLMProvider(baseConfig());
    const chunks = await collectChunks(adapter);
    expect(chunks).toContainEqual({ type: 'text_delta', delta: 'hello' });
    const done = chunks.find((c) => c.type === 'done');
    expect(done).toBeDefined();
    expect(done!.stopReason).toBe('end_turn');
    expect(done!.usage).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      totalTokens: 18,
      details: { reasoningTokens: 0 },
    });
  });

  it('call() 返回与 stream 相同的 ProviderUsage', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('world')))));
    const adapter = createLLMProvider(baseConfig());
    const response = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([{ type: 'text', text: 'world' }]);
    expect(response.stop_reason).toBe('end_turn');
    expect(response.usage).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      totalTokens: 18,
      details: { reasoningTokens: 0 },
    });
  });

  it('call/stream 保留有效输入、缓存、总量和 reasoning 细分', async () => {
    const frames = [
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'usage' }, finish_reason: null }] },
      {
        id: 'c1', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 100_500,
          completion_tokens: 22,
          total_tokens: 100_522,
          prompt_tokens_details: { cached_tokens: 80_000 },
          completion_tokens_details: { reasoning_tokens: 10 },
        },
      },
    ];
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(sseResponse(openaiSse(frames)))
      .mockResolvedValueOnce(sseResponse(openaiSse(frames))));
    const adapter = createLLMProvider(baseConfig());
    const response = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    const chunks = await collectChunks(adapter);
    const expected = {
      inputTokens: 100_500,
      outputTokens: 22,
      cacheReadInputTokens: 80_000,
      cacheWriteInputTokens: 0,
      totalTokens: 100_522,
      details: { reasoningTokens: 10 },
    };
    expect(response.usage).toEqual(expected);
    expect(chunks.find(chunk => chunk.type === 'done')?.usage).toEqual(expected);
  });

  it('tool call：start 带 id/name、delta 拼接语义、finish toolUse → tool_use', async () => {
    const frames = [
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"Par' } }] }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'is"}' } }] }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(frames))));
    const adapter = createLLMProvider(baseConfig());
    const chunks = await collectChunks(adapter);

    const start = chunks.find((c) => c.type === 'tool_use_start');
    expect(start?.toolUse).toMatchObject({ id: 'call_1', name: 'get_weather' });
    const deltas = chunks.filter((c) => c.type === 'tool_use_delta');
    expect(deltas.length).toBeGreaterThan(0);
    const assembled = deltas.map((d) => d.toolUse?.partialInput ?? '').join('');
    expect(JSON.parse(assembled)).toEqual({ city: 'Paris' });
    expect(chunks.find((c) => c.type === 'done')?.stopReason).toBe('tool_use');
  });

  it('call() tool call 交付已解析 input', async () => {
    const frames = [
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(frames))));
    const adapter = createLLMProvider(baseConfig());
    const response = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([
      { type: 'tool_use', id: 'call_9', name: 'f', input: { a: 1 } },
    ]);
    expect(response.stop_reason).toBe('tool_use');
  });

  it('apiKey → Authorization Bearer、baseUrl → /chat/completions、extraHeaders 透传', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('ok'))));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({
      baseUrl: 'https://gateway.example.com/v1',
      extraHeaders: { 'X-Custom': 'yes' },
    }));
    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://gateway.example.com/v1/chat/completions');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer sk-test-key');
    expect(headers.get('x-custom')).toBe('yes');
  });

  it('capability authentication resolves once per provider handle', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseResponse(openaiSse(openaiTextFrames('one'))))
      .mockResolvedValueOnce(sseResponse(openaiSse(openaiTextFrames('two'))))
      .mockResolvedValueOnce(sseResponse(openaiSse(openaiTextFrames('three'))));
    vi.stubGlobal('fetch', fetchMock);
    const resolve = vi.fn()
      .mockResolvedValueOnce({ accessToken: 'token-one' })
      .mockResolvedValueOnce({ accessToken: 'token-two' });
    const createAdapter = () => createProviderFromConnection({
      providerId: 'capability-provider',
      model: 'test-model',
      baseUrl: 'https://api.test.invalid/v1',
      apiFormat: 'openai',
      authentication: { kind: 'capability', identity: 'credential:v1', resolve },
    });
    const adapter = createAdapter();
    await adapter.prepareInputMeter();
    expect(resolve).toHaveBeenCalledTimes(1);
    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('authorization')).toBe('Bearer token-one');
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get('authorization')).toBe('Bearer token-one');

    const nextAdapter = createAdapter();
    expect(resolve).toHaveBeenCalledTimes(2);
    await nextAdapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(new Headers(fetchMock.mock.calls[2][1].headers).get('authorization')).toBe('Bearer token-two');
  });

  it('capability authentication failures stay typed and never fall back to a request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createProviderFromConnection({
      providerId: 'capability-provider',
      model: 'test-model',
      baseUrl: 'https://api.test.invalid/v1',
      apiFormat: 'openai',
      authentication: {
        kind: 'capability',
        identity: 'credential:v1',
        resolve: () => Promise.reject(new Error('secret resolver detail')),
      },
    });
    const error = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch(reason => reason);
    expect(error).toBeInstanceOf(LLMAuthError);
    expect(JSON.stringify(error)).not.toContain('secret resolver detail');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('401 → LLMAuthError（status+body 来自注入 fetch 截获）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: { message: 'bad key' } }, 401)));
    const adapter = createLLMProvider(baseConfig());
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMAuthError);
  });

  it('404 → LLMModelNotFoundError（model 为权威源）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: { message: 'no such model' } }, 404)));
    const adapter = createLLMProvider(baseConfig());
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMModelNotFoundError);
  });

  it('402 → LLMQuotaError，保留 provider 原文并经根 SDK 导出', async () => {
    const providerMessage = 'payment required: quota exhausted';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse({ error: { message: providerMessage } }, 402),
    ));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);

    expect(err).toBeInstanceOf(LLMQuotaError);
    expect(err).not.toBeInstanceOf(LLMRateLimitError);
    expect((err as Error).message).toContain(providerMessage);
    expect(RootLLMQuotaError).toBe(LLMQuotaError);
  });

  it('429 + retry-after → LLMRateLimitError 带 typed retryAfter 秒数', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse({ error: { message: 'slow down' } }, 429, { 'retry-after': '7' }),
    ));
    const adapter = createLLMProvider(baseConfig());
    try {
      await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(LLMRateLimitError);
      expect((err as InstanceType<typeof LLMRateLimitError>).retryAfter).toBe(7);
    }
  });

  it('400 context 字面 → LLMContextExceededError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse({ error: { message: "This model's maximum context length is 8192 tokens" } }, 400),
    ));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 4_321 }).catch(error => error);
    expect(err).toBeInstanceOf(LLMContextExceededError);
    if (!(err instanceof LLMContextExceededError)) throw err;
    expect(err.inputBudget?.descriptor.revision).toEqual(expect.any(String));
    expect(err.inputBudget?.requestedMaxTokens).toBe(4_321);
    expect(err.inputBudget?.inputTokens).toBeUndefined();
    expect(err.inputBudget).not.toHaveProperty('measurement');
    expect(err.inputBudget).not.toHaveProperty('tokens');
  });

  it('500 → LLMError server 档', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: { message: 'boom' } }, 500)));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect((err as Error).message).toContain('server error (500)');
  });

  it('传输层抛错 → LLMNetworkError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));
    const adapter = createLLMProvider(baseConfig());
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMNetworkError);
  });

  it('output budget 400 → 自动调低 maxTokens 重试一次', async () => {
    const budgetMessage = 'maximum context length is 8192 tokens. requested 9000 tokens (8000 in the messages, 1000 in the completion)';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: budgetMessage } }, 400))
      .mockResolvedValueOnce(sseResponse(openaiSse(openaiTextFrames('retried'))));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig());
    const response = await adapter.call({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 1000 });
    expect(response.content).toEqual([{ type: 'text', text: 'retried' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    // pi-ai openai-completions 缺省使用 max_completion_tokens 字段（compat.maxTokensField）
    expect(secondBody.max_completion_tokens).toBe(8192 - 8000);
  });

  it('空 done（零内容块）→ LLMEmptyResponseError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse([
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]))));
    const adapter = createLLMProvider(baseConfig());
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMEmptyResponseError);
  });

  it('外部 signal abort → ExternalAbortError（非 typed timeout）', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) => {
      controller.abort();
      // 模拟传输尊重 signal
      throw new DOMException('The operation was aborted', 'AbortError');
    }));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({
      messages: [{ role: 'user', content: 'hi' }],
      signal: controller.signal,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ExternalAbortError);
  });

  it('内部超时 → LLMTimeoutError', async () => {
    const NOMINAL_TIMEOUT_MS = 10_000;
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn().mockImplementation((_u: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        })));
      const adapter = createLLMProvider(baseConfig({ timeoutMs: NOMINAL_TIMEOUT_MS }));
      const pending = adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(NOMINAL_TIMEOUT_MS);
      expect(await pending).toBeInstanceOf(LLMTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Phase 1960 Step B：context overflow 检测矩阵（L1 单一入口）。
 * pi-ai 官方 predicate 为 event 主判定，capture 原文兜底顶层 message/SSE；
 * 429/401/5xx 与普通 400 不得被拖入 context。
 */
describe('PiAiAdapter — Phase 1960 context overflow 检测', () => {
  it('aliyun SSE event:error（HTTP 400）→ LLMContextExceededError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      'event:error\ndata: {"error":{"message":"Range of input length should be [1, 1000000]","type":"invalid_parameter_error"}}\n\n',
      { status: 400, headers: { 'content-type': 'text/event-stream' } },
    )));
    const adapter = createLLMProvider(baseConfig({
      name: 'aliyun-ds',
      model: 'deepseek-v4-pro',
    }));
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMContextExceededError);
    expect((err as InstanceType<typeof LLMContextExceededError>).status).toBe(400);
  });

  it('aliyun 顶层 message JSON（HTTP 400）→ LLMContextExceededError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(
      { message: 'Range of input length should be [1, 1000000]' },
      400,
    )));
    const adapter = createLLMProvider(baseConfig({
      name: 'aliyun-ds',
      model: 'deepseek-v4-pro',
    }));
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMContextExceededError);
  });

  it('HTTP 413 → LLMContextExceededError(status=413)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(
      { error: { message: 'request too large' } },
      413,
    )));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMContextExceededError);
    expect((err as InstanceType<typeof LLMContextExceededError>).status).toBe(413);
  });

  it('Kimi 400（带 model id 文案）call → LLMContextExceededError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(
      { error: { message: KIMI_TOKEN_LIMIT } },
      400,
    )));
    const adapter = createLLMProvider(baseConfig({ name: 'custom-anthropic', model: 'k3-256k' }));
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMContextExceededError);
    expect((err as InstanceType<typeof LLMContextExceededError>).status).toBe(400);
  });

  it('Kimi 400（带 model id 文案）stream → LLMContextExceededError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(
      { error: { message: KIMI_TOKEN_LIMIT } },
      400,
    )));
    const adapter = createLLMProvider(baseConfig({ name: 'custom-anthropic', model: 'k3-256k' }));
    const err = await collectChunks(adapter).catch((e) => e);
    expect(err).toBeInstanceOf(LLMContextExceededError);
  });

  it('429 + rate-limit 文案不被拖入 context', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(
      { error: { message: 'rate limit reached: too many requests' } },
      429,
      { 'retry-after': '3' },
    )));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMRateLimitError);
    expect(err).not.toBeInstanceOf(LLMContextExceededError);
  });

  it('Bedrock throttling "Too many tokens" → 非 context', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(
      { error: { message: 'Throttling error: Too many tokens, please wait before trying again.' } },
      400,
    )));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect(err).not.toBeInstanceOf(LLMContextExceededError);
  });

  it('普通 400 invalid_request → 非 context', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(
      { error: { message: 'invalid_request: missing field model' } },
      400,
    )));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect(err).not.toBeInstanceOf(LLMContextExceededError);
  });

  it('output budget 400 仍走 LLMOutputBudgetExceededError（priority 不回归）', async () => {
    const budgetMessage = 'maximum context length is 8192 tokens. requested 9000 tokens (8000 in the messages, 1000 in the completion)';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: budgetMessage } }, 400))
      .mockResolvedValueOnce(jsonResponse({ error: { message: budgetMessage } }, 400));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMOutputBudgetExceededError);
    expect(err).not.toBeInstanceOf(LLMContextExceededError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

/**
 * Phase 1960 Step C / Phase 2012：成功响应 context 检查。
 * - silent overflow 写 audit 并 throw，length-stop 同样 throw，均进 reactive trim；
 * - stop / toolUse 等成功完成态统一检查 usage。
 * context window：test-provider/test-model 未命中 1M 特判 → 256000。
 */
describe('PiAiAdapter — Phase 2012 成功响应 context enforcement', () => {
  const CONTEXT_WINDOW = 256_000;

  function auditSink() {
    return { write: vi.fn() };
  }

  /** Phase 2321: response evidence also writes to the same L1 sink; assert the owner event only. */
  function contextOverflowCalls(auditLog: ReturnType<typeof auditSink>) {
    return auditLog.write.mock.calls.filter(call => call[0] === 'llm_context_overflow_observed');
  }

  function openaiFramesWithUsage(
    text: string | null,
    finish: string,
    usage: { prompt: number; completion: number },
  ): unknown[] {
    const frames: unknown[] = [];
    const delta = text === null
      ? { choices: [{ index: 0, delta: {}, finish_reason: null }] }
      : { choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] };
    frames.push({ id: 'c1', object: 'chat.completion.chunk', ...delta });
    frames.push({
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: {
        prompt_tokens: usage.prompt,
        completion_tokens: usage.completion,
        total_tokens: usage.prompt + usage.completion,
      },
    });
    return frames;
  }

  it('call silent overflow → LLMContextExceededError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(
      openaiFramesWithUsage('hello', 'stop', { prompt: CONTEXT_WINDOW + 44_000, completion: 7 }),
    ))));
    const auditLog = auditSink();
    const adapter = createLLMProvider(baseConfig({ auditLog }));
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch(error => error);
    expect(err).toBeInstanceOf(LLMContextExceededError);
    if (!(err instanceof LLMContextExceededError)) throw err;
    expect(err.inputBudget?.descriptor.revision).toEqual(expect.any(String));
    expect(err.inputBudget?.inputTokens).toBe(CONTEXT_WINDOW + 44_000);
    expect(err.inputBudget).not.toHaveProperty('measurement');
    expect(err.inputBudget).not.toHaveProperty('tokens');
    const overflowCalls = contextOverflowCalls(auditLog);
    expect(overflowCalls).toHaveLength(1);
    const [event, ...details] = overflowCalls[0];
    expect(event).toBe('llm_context_overflow_observed');
    expect(details).toEqual(expect.arrayContaining([
      'provider=test-provider',
      'model=test-model',
      'kind=silent_overflow',
      `input_tokens=${CONTEXT_WINDOW + 44_000}`,
      `context_window=${CONTEXT_WINDOW}`,
      'stop_reason=stop',
    ]));
  });

  it('stream silent overflow → LLMContextExceededError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(
      openaiFramesWithUsage('hello', 'stop', { prompt: CONTEXT_WINDOW + 1, completion: 2 }),
    ))));
    const auditLog = auditSink();
    const adapter = createLLMProvider(baseConfig({ auditLog }));
    const err = await collectChunks(adapter).catch((e) => e);

    expect(err).toBeInstanceOf(LLMContextExceededError);
    const overflowCalls = contextOverflowCalls(auditLog);
    expect(overflowCalls).toHaveLength(1);
    expect(overflowCalls[0][0]).toBe('llm_context_overflow_observed');
  });

  it('stream toolUse overflow → LLMContextExceededError，audit 保留真实 stopReason', async () => {
    const frames = [
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_overflow', type: 'function', function: { name: 'search', arguments: '{}' } }] }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: CONTEXT_WINDOW + 1, completion_tokens: 3, total_tokens: CONTEXT_WINDOW + 4 } },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(frames))));
    const auditLog = auditSink();
    const adapter = createLLMProvider(baseConfig({ auditLog }));
    const err = await collectChunks(adapter).catch((e) => e);

    expect(err).toBeInstanceOf(LLMContextExceededError);
    const overflowCalls = contextOverflowCalls(auditLog);
    expect(overflowCalls).toHaveLength(1);
    const [event, ...details] = overflowCalls[0];
    expect(event).toBe('llm_context_overflow_observed');
    expect(details).toContain('stop_reason=toolUse');
  });

  it('call toolUse 不超窗 → 正常返回', async () => {
    const frames = [
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_ok', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }] }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(frames))));
    const auditLog = auditSink();
    const adapter = createLLMProvider(baseConfig({ auditLog }));
    const response = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });

    expect(response.content).toEqual([
      { type: 'tool_use', id: 'call_ok', name: 'search', input: { q: 'x' } },
    ]);
    expect(response.stop_reason).toBe('tool_use');
    expect(contextOverflowCalls(auditLog)).toHaveLength(0);
  });

  it('silent 边界：输入 == window 不写 audit', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(
      openaiFramesWithUsage('hello', 'stop', { prompt: CONTEXT_WINDOW, completion: 2 }),
    ))));
    const auditLog = auditSink();
    const adapter = createLLMProvider(baseConfig({ auditLog }));
    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(contextOverflowCalls(auditLog)).toHaveLength(0);
  });

  it('call length-stop（output=0 + 输入≥99%）→ LLMContextExceededError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(
      openaiFramesWithUsage(null, 'length', { prompt: Math.ceil(CONTEXT_WINDOW * 0.99), completion: 0 }),
    ))));
    const auditLog = auditSink();
    const adapter = createLLMProvider(baseConfig({ auditLog }));
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);

    expect(err).toBeInstanceOf(LLMContextExceededError);
    expect((err as InstanceType<typeof LLMContextExceededError>).status).toBe(0);
    expect(contextOverflowCalls(auditLog)).toHaveLength(0);
  });

  it('stream length-stop（output=0 + 输入≥99%）→ LLMContextExceededError（done 未交付）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(
      openaiFramesWithUsage(null, 'length', { prompt: Math.ceil(CONTEXT_WINDOW * 0.99), completion: 0 }),
    ))));
    const adapter = createLLMProvider(baseConfig());
    const err = await collectChunks(adapter).catch((e) => e);

    expect(err).toBeInstanceOf(LLMContextExceededError);
  });

  it('length + output>0 → 不判 context（max_tokens 正常返回）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(
      openaiFramesWithUsage('partial', 'length', { prompt: CONTEXT_WINDOW + 10_000, completion: 5 }),
    ))));
    const auditLog = auditSink();
    const adapter = createLLMProvider(baseConfig({ auditLog }));
    const response = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });

    expect(response.stop_reason).toBe('max_tokens');
    expect(contextOverflowCalls(auditLog)).toHaveLength(0);
  });

  it('length + output=0 + 输入<99% → 不判 context（落 empty response）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(openaiSse(
      openaiFramesWithUsage(null, 'length', { prompt: 200_000, completion: 0 }),
    ))));
    const adapter = createLLMProvider(baseConfig());
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);

    expect(err).toBeInstanceOf(LLMEmptyResponseError);
    expect(err).not.toBeInstanceOf(LLMContextExceededError);
  });
});

/**
 * Phase 1941 (D1) 时限分层回归：
 * - stream 的 timeoutMs 只覆盖首事件前握手；首 event 后持续 chunk 总时长超过
 *   timeoutMs 不得被 adapter 内部 timer 中止（本 phase 修复的缺陷形态）；
 * - call 的 timeoutMs 仍是整次调用的 wall-clock 上限；
 * - 用户 abort 在首事件前后均归因为 ExternalAbortError，不误报 provider timeout。
 *
 * mock 方式同上：真实 pi-ai 协议解析 + 可控步进 SSE body + 局部虚拟时钟，
 * 由测试显式推进每一帧与超时时间，不依赖墙钟等待。
 */
describe('PiAiAdapter — Phase 1941 时限分层（stream 首事件时限 vs call 总时长）', () => {
  const NOMINAL_STREAM_TIMEOUT_MS = 10_000;
  const NOMINAL_CALL_TIMEOUT_MS = 10_000;

  interface ControllableSse {
    response: Response;
    pushNext(): void;
    pushAll(): void;
  }

  /** 可控步进 SSE Response：测试逐帧 enqueue；signal abort 时以 AbortError 终止 body（对齐真实 fetch 行为）。 */
  function createControllableSseResponse(lines: string[], signal?: AbortSignal): ControllableSse {
    const encoder = new TextEncoder();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let index = 0;
    let closed = false;

    const onAbort = () => {
      if (closed) return;
      closed = true;
      streamController.error(new DOMException('The operation was aborted', 'AbortError'));
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      },
      cancel() {
        closed = true;
        signal?.removeEventListener('abort', onAbort);
      },
    });

    const pushNext = () => {
      if (closed) return;
      if (index < lines.length) {
        streamController.enqueue(encoder.encode(`${lines[index++]}\n\n`));
      }
      if (index >= lines.length && !closed) {
        closed = true;
        signal?.removeEventListener('abort', onAbort);
        streamController.close();
      }
    };

    const pushAll = () => {
      while (!closed && index < lines.length) pushNext();
    };

    return {
      response: new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
      pushNext,
      pushAll,
    };
  }

  /** 三段文本帧（delta a / delta b / finish stop + usage）。 */
  function dripFrames(): unknown[] {
    return [
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'a' }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'b' }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ];
  }

  async function collectStream(
    adapter: { stream: (o: object) => AsyncIterableIterator<ProviderStreamChunk> },
    options: Record<string, unknown> = {},
  ): Promise<ProviderStreamChunk[]> {
    const chunks: ProviderStreamChunk[] = [];
    for await (const chunk of adapter.stream({ messages: [{ role: 'user', content: 'hi' }], ...options })) {
      chunks.push(chunk);
    }
    return chunks;
  }

  it('stream 首事件迟于 timeoutMs → LLMTimeoutError（provider/timeoutMs 可审计）', async () => {
    vi.useFakeTimers();
    try {
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => { notifyFetchStarted = resolve; });
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) => {
        const sse = createControllableSseResponse(openaiSse(dripFrames()), init.signal ?? undefined);
        notifyFetchStarted();
        return sse.response;
      }));
      const adapter = createLLMProvider(baseConfig({ timeoutMs: NOMINAL_STREAM_TIMEOUT_MS }));
      const pending = collectStream(adapter).catch((e) => e);
      await fetchStarted;
      await vi.advanceTimersByTimeAsync(NOMINAL_STREAM_TIMEOUT_MS);
      const err = await pending;
      expect(err).toBeInstanceOf(LLMTimeoutError);
      expect((err as LLMTimeoutError).context).toMatchObject({ provider: 'test-provider', timeoutMs: NOMINAL_STREAM_TIMEOUT_MS });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stream 首事件及时到达、持续 chunk 总时长超过 timeoutMs → 成功完成（缺陷回归）', async () => {
    vi.useFakeTimers();
    try {
      let sse!: ControllableSse;
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => { notifyFetchStarted = resolve; });
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) => {
        sse = createControllableSseResponse(openaiSse(dripFrames()), init.signal ?? undefined);
        notifyFetchStarted();
        return sse.response;
      }));
      const adapter = createLLMProvider(baseConfig({ timeoutMs: NOMINAL_STREAM_TIMEOUT_MS }));
      const iter = adapter.stream({ messages: [{ role: 'user', content: 'hi' }] });
      const firstP = iter.next();
      await fetchStarted;
      sse.pushNext();
      const first = await firstP;
      expect(first.done).toBe(false);
      // 首 event 已交付且握手 timer 已清除；跨越多个标称时限也不得误杀后续流。
      await vi.advanceTimersByTimeAsync(NOMINAL_STREAM_TIMEOUT_MS * 3);
      sse.pushAll();
      const chunks: ProviderStreamChunk[] = first.done ? [] : [first.value];
      for await (const chunk of iter) chunks.push(chunk);
      const deltas = chunks.filter((c) => c.type === 'text_delta').map((c) => (c as { delta: string }).delta);
      expect(deltas).toEqual(['a', 'b']);
      expect(chunks.some((c) => c.type === 'done')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stream 首事件后消费方提前关闭 → cleanup 执行，无残留 abort/泄漏', async () => {
    vi.useFakeTimers();
    try {
      let sse!: ControllableSse;
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => { notifyFetchStarted = resolve; });
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) => {
        sse = createControllableSseResponse(openaiSse(dripFrames()), init.signal ?? undefined);
        notifyFetchStarted();
        return sse.response;
      }));
      const adapter = createLLMProvider(baseConfig({ timeoutMs: NOMINAL_STREAM_TIMEOUT_MS }));
      const iter = adapter.stream({ messages: [{ role: 'user', content: 'hi' }] });
      const firstP = iter.next();
      await fetchStarted;
      sse.pushNext();
      const first = await firstP;
      expect(first.done).toBe(false);
      // 消费方提前 return（等价 break for-await）→ generator finally 必须跑 cleanup。
      await iter.return(undefined);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(NOMINAL_STREAM_TIMEOUT_MS * 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stream 首事件后用户 abort（晚于 timeoutMs）→ ExternalAbortError 而非 LLMTimeoutError', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let sse!: ControllableSse;
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => { notifyFetchStarted = resolve; });
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) => {
        sse = createControllableSseResponse(openaiSse(dripFrames()), init.signal ?? undefined);
        notifyFetchStarted();
        return sse.response;
      }));
      const adapter = createLLMProvider(baseConfig({ timeoutMs: NOMINAL_STREAM_TIMEOUT_MS }));
      const iter = adapter.stream({ messages: [{ role: 'user', content: 'hi' }], signal: controller.signal });
      const firstP = iter.next();
      await fetchStarted;
      sse.pushNext();
      const first = await firstP;
      expect(first.done).toBe(false);
      await vi.advanceTimersByTimeAsync(NOMINAL_STREAM_TIMEOUT_MS * 2);
      const nextP = iter.next().catch((e) => e);
      controller.abort({ type: 'user' });
      const err = await nextP;
      expect(err).toBeInstanceOf(ExternalAbortError);
      expect((err as ExternalAbortError).cause).toEqual({ type: 'user' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stream 首事件前用户 abort → ExternalAbortError（非 timeout）', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => { notifyFetchStarted = resolve; });
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) => {
        const sse = createControllableSseResponse(openaiSse(dripFrames()), init.signal ?? undefined);
        notifyFetchStarted();
        return sse.response;
      }));
      const adapter = createLLMProvider(baseConfig({ timeoutMs: NOMINAL_STREAM_TIMEOUT_MS }));
      const pending = collectStream(adapter, { signal: controller.signal }).catch((e) => e);
      await fetchStarted;
      controller.abort({ type: 'user' });
      const err = await pending;
      expect(err).toBeInstanceOf(ExternalAbortError);
      expect(err).not.toBeInstanceOf(LLMTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('call() 完整事件流超过 timeoutMs → LLMTimeoutError（总时长语义不变）', async () => {
    vi.useFakeTimers();
    try {
      let sse!: ControllableSse;
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => { notifyFetchStarted = resolve; });
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: RequestInit) => {
        sse = createControllableSseResponse(openaiSse(dripFrames()), init.signal ?? undefined);
        notifyFetchStarted();
        return sse.response;
      }));
      const adapter = createLLMProvider(baseConfig({ timeoutMs: NOMINAL_CALL_TIMEOUT_MS }));
      const pending = adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
      await fetchStarted;
      sse.pushNext();
      await vi.advanceTimersByTimeAsync(NOMINAL_CALL_TIMEOUT_MS);
      const err = await pending;
      expect(err).toBeInstanceOf(LLMTimeoutError);
      expect((err as LLMTimeoutError).context).toMatchObject({ provider: 'test-provider', timeoutMs: NOMINAL_CALL_TIMEOUT_MS });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PiAiAdapter — anthropic-messages 协议', () => {
  function anthropicSse(events: Array<[string, unknown]>): string[] {
    return events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify(data)}`);
  }

  it('text + thinking(含 signature) + tool_use + usage 全要素', async () => {
    const sse = anthropicSse([
      ['message_start', { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 500, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 20_000 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'ponder' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"x"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 2 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 22 } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(sse));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({ apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.test' }));
    const chunks = await collectChunks(adapter);

    expect(chunks).toContainEqual({ type: 'thinking_delta', delta: 'ponder' });
    expect(chunks).toContainEqual({ type: 'thinking_signature', signature: 'sig-abc' });
    expect(chunks).toContainEqual({ type: 'text_delta', delta: 'answer' });
    expect(chunks.find((c) => c.type === 'tool_use_start')?.toolUse).toMatchObject({ id: 'toolu_1', name: 'lookup' });
    const toolInput = chunks.filter((c) => c.type === 'tool_use_delta').map((d) => d.toolUse?.partialInput ?? '').join('');
    expect(JSON.parse(toolInput)).toEqual({ q: 'x' });
    const done = chunks.find((c) => c.type === 'done');
    expect(done?.stopReason).toBe('tool_use');
    expect(done?.usage).toEqual({
      inputTokens: 100_500,
      outputTokens: 22,
      cacheReadInputTokens: 80_000,
      cacheWriteInputTokens: 20_000,
      totalTokens: 100_522,
    });

    // anthropic 端点与 auth 头（pi-ai 会追加 ?beta=true 查询参数）
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/^https:\/\/api\.anthropic\.test\/v1\/messages/);
    const headers = new Headers(init.headers);
    expect(headers.get('x-api-key')).toBe('sk-test-key');
  });

  it('call() thinking 块带 signature 回放字段', async () => {
    const sse = anthropicSse([
      ['message_start', { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 3 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 't' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'S' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'done' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(sse)));
    const adapter = createLLMProvider(baseConfig({ apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.test' }));
    const response = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toEqual([
      { type: 'thinking', thinking: 't', signature: 'S' },
      { type: 'text', text: 'done' },
    ]);
    expect(response.stop_reason).toBe('end_turn');
  });
});

describe('PiAiAdapter — model 解析与 catalog', () => {
  it.each([
    { catalogModel: 'k3', wireModel: 'k3-256k', contextWindow: 262_144, source: 'catalog' },
    { catalogModel: 'k3-256k', wireModel: 'k3.1-pro', contextWindow: 1_000_000, source: 'heuristic' },
  ] as const)('Phase 2235 Step C：$catalogModel metadata / $wireModel request 的 endpoint、guard 与 meter 窗口一致', async ({
    catalogModel, wireModel, contextWindow, source,
  }) => {
    const config = toProviderConfig(llmProviderConfigSchema.parse({
      provider_id: 'kimi-coding',
      api_format: 'anthropic',
      auth_profile: 'api_key',
      api_key: 'synthetic-key',
      model: wireModel,
      base_url: 'https://api.kimi.com/coding',
      catalog_provider: 'kimi-coding',
      catalog_model: catalogModel,
    }));
    const endpoint = resolvePiAiModel(await loadPiAiRuntime(), config);
    expect(endpoint.model).toMatchObject({
      id: wireModel, api: 'anthropic-messages', contextWindow,
    });

    const inputTokens = contextWindow + 1;
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', usage: { input_tokens: inputTokens } } })}`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } })}`,
      'event: message_stop\ndata: {"type":"message_stop"}',
    ]));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(config);
    const meter = await adapter.prepareInputMeter();
    expect(meter.descriptor).toMatchObject({
      model: wireModel, contextWindow,
      windowResolution: { contextWindow, source, modelId: wireModel },
    });
    expect(meter.descriptor.windowResolution).toBe(endpoint.resolution.window);

    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch(error => error);
    expect(err).toBeInstanceOf(LLMContextExceededError);
    if (!(err instanceof LLMContextExceededError)) throw err;
    expect(err.providerMessage).toContain(`input ${inputTokens} > ${contextWindow}`);
    expect(err.inputBudget?.descriptor).toMatchObject({ contextWindow });
    expect(err.inputBudget?.descriptor.windowResolution).toBe(endpoint.resolution.window);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/^https:\/\/api\.kimi\.com\/coding\/v1\/messages/);
    expect(JSON.parse(init.body as string).model).toBe(wireModel);
  });

  it('catalog 命中（deepseek/deepseek-v4-pro）：api 与 baseUrl 取 catalog 权威', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('ok'))));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({
      name: 'deepseek',
      model: 'deepseek-v4-pro',
      baseUrl: 'https://api.deepseek.com',
      piAiProvider: 'deepseek',
    }));
    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://api.deepseek.com/chat/completions');
  });

  it('catalog 命中但用户显式 baseUrl → baseUrl 覆盖生效', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('ok'))));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({
      name: 'deepseek',
      model: 'deepseek-v4-pro',
      baseUrl: 'https://proxy.example.com/v1',
      piAiProvider: 'deepseek',
    }));
    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://proxy.example.com/v1/chat/completions');
  });

  it('Phase 2080：Moonshot CN preset 经真实 SDK 序列化到默认中国站地址', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('ok'))));
    vi.stubGlobal('fetch', fetchMock);
    const config = toProviderConfig(llmProviderConfigSchema.parse({
      provider_id: 'moonshotai-cn',
      api_format: 'openai',
      auth_profile: 'api_key',
      model: 'kimi-k2.6',
      api_key: 'synthetic-key',
    }));
    const adapter = createLLMProvider(config);

    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://api.moonshot.cn/v1/chat/completions');
    expect(JSON.parse(init.body as string).model).toBe('kimi-k2.6');
  });

  it('Phase 2080：Moonshot CN preset 的显式代理地址覆盖请求 URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('ok'))));
    vi.stubGlobal('fetch', fetchMock);
    const config = toProviderConfig(llmProviderConfigSchema.parse({
      provider_id: 'moonshotai-cn',
      api_format: 'openai',
      auth_profile: 'api_key',
      model: 'kimi-k2.6',
      api_key: 'synthetic-key',
      base_url: 'https://proxy.example.com/v1',
    }));
    const adapter = createLLMProvider(config);

    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://proxy.example.com/v1/chat/completions');
    expect(JSON.parse(init.body as string).model).toBe('kimi-k2.6');
  });

  it('catalog model api 与显式 apiFormat 不一致时 fail closed', async () => {
    const adapter = createLLMProvider(baseConfig({
      name: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
      piAiProvider: 'openai',
      apiFormat: 'openai',
    }));
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(/explicit apiFormat resolves to "openai-completions"/);
  });

  it('catalog 未命中 + 无 baseUrl → loud LLMError（不做协议/地址猜测）', () => {
    const adapter = createLLMProvider(baseConfig({ baseUrl: undefined, model: 'mystery-model' }));
    return expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(/base URL is required/);
  });

  it('catalog 未命中 + 显式 baseUrl → 自建 Model（apiFormat 显式协议）', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('ok'))));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({
      name: 'custom-openai',
      model: 'my-ft-model',
      baseUrl: 'https://my-gateway.local/v1',
      piAiProvider: undefined,
    }));
    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://my-gateway.local/v1/chat/completions');
  });

  it('Phase 1926 Step D：catalog ambient provider 不再 loud out-of-scope —— builtin provider 接管请求', async () => {
    // mistral（mistral-conversations，Step C 旧边界外 api）：baseUrl 覆盖后经全局
    // fetch 发请求（Step C 会 loud "not supported"）；fetch stub 401 → LLMAuthError。
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ message: 'Unauthorized' }, 401));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({
      name: 'mistral',
      model: 'mistral-large-latest',
      baseUrl: 'https://api.test.invalid/v1',
      piAiProvider: 'mistral',
      apiFormat: undefined,
    }));
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMAuthError);
    expect(fetchMock).toHaveBeenCalled();
  });

  it('Phase 1926 Step D：azure（pi-ai 1.4.0 provider 归并；catalog baseUrl 空 + config.baseUrl 覆盖）走 builtin provider', async () => {
    // azure catalog model baseUrl 为空（deployment 由用户给）——config.baseUrl 覆盖后
    // 经全局 fetch 发请求；fetch stub 401 → LLMAuthError（证明路由+auth 装配完成）
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ error: { message: 'unauthorized' } }, 401));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({
      name: 'azure',
      model: 'gpt-4.1',
      baseUrl: 'https://my-deployment.openai.azure.com',
      // pi-ai 1.4.0：provider id 由 azure-openai-responses 归并为 azure（api 仍是 azure-openai-responses）
      piAiProvider: 'azure',
      apiFormat: undefined,
    }));
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMAuthError);
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('https://my-deployment.openai.azure.com');
  });

  it('Phase 1926 Step D：OAuth-only provider 配 api_key → loud LLMError（不静默忽略 override）', async () => {
    const adapter = createLLMProvider(baseConfig({
      name: 'codex',
      model: 'gpt-6.1-sol',
      piAiProvider: 'openai-codex',
      apiFormat: undefined,
      apiKey: 'sk-should-not-be-here',
    }));
    await expect(adapter.call({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(/OAuth-only/);
  });
});

describe('PiAiAdapter — Google 族退化（设计稿 G1 登记）', () => {
  it('Google 五小时 usage limit → LLMQuotaError（非 rate limit）', async () => {
    const providerMessage = 'reached your 5-hour usage limit';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse({ error: { code: 429, message: providerMessage, status: 'RESOURCE_EXHAUSTED' } }, 429),
    ));
    const adapter = createLLMProvider(baseConfig({
      apiFormat: 'gemini',
      model: 'gemini-2.5-pro',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    }));
    const err = await adapter.call({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);

    expect(err).toBeInstanceOf(LLMQuotaError);
    expect(err).not.toBeInstanceOf(LLMRateLimitError);
    expect((err as Error).message).toContain(providerMessage);
  });

  it('不注入 fetch 且 429 文本判定为 LLMRateLimitError（无 retryAfter）', async () => {
    // google-generative-ai 走 genai SDK 形态；mock 其 REST 端点返回 429 JSON
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse({ error: { code: 429, message: 'slow down', status: 'RESOURCE_EXHAUSTED' } }, 429),
    ));
    const adapter = createLLMProvider(baseConfig({
      apiFormat: 'gemini',
      model: 'gemini-2.5-pro',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      piAiProvider: 'google',
    }));
    try {
      await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(LLMRateLimitError);
      // 退化登记：Google 族 HTTP status/retry-after 不可得 → retryAfter 恒 undefined
      expect((err as InstanceType<typeof LLMRateLimitError>).retryAfter).toBeUndefined();
    }
  });
});

describe('PiAiAdapter — wire 映射', () => {
  it('tool_result 恢复 toolName；dropThinkingBlocks 剥离 thinking；system 折叠', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('ok'))));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({ dropThinkingBlocks: true }));
    await adapter.call({
      system: 'SYS',
      messages: [
        { role: 'assistant', content: [
          { type: 'thinking', thinking: 'secret-thought', signature: 'sig' },
          { type: 'tool_use', id: 'call_1', name: 'do_thing', input: { x: 1 } },
        ] },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'result-text' },
        ] },
        { role: 'user', content: 'next' },
      ],
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toBe('SYS');
    const assistant = body.messages[1];
    // thinking 被剥离；tool call 保留
    expect(JSON.stringify(assistant)).not.toContain('secret-thought');
    const toolMsg = body.messages[2];
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.tool_call_id).toBe('call_1');
    // 注：wire 层已恢复 toolName 交给 pi-ai；openai-completions 序列化仅在
    // compat.requiresToolResultName 时携带 name 字段，缺省 compat 不携带
  });
});

describe('PiAiAdapter — production message projection', () => {
  it('真实 OpenAI 发送链剥离 canonical 元数据并保留工具同名业务键与输入', async () => {
    const businessInput = {
      query: 'adapter-business-query',
      origin: 'adapter-business-origin',
      systemSubtype: 'adapter-business-system-subtype',
      addedAt: 'adapter-business-added-at',
      trimmed: { trimmedAt: 'adapter-business-trimmed-at', originalContentBytes: 11 },
    };
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'adapter-assistant-text' },
          { type: 'tool_use', id: 'adapter_call', name: 'adapter_tool', input: businessInput },
        ],
        origin: 'system',
        systemSubtype: 'PHASE2076_ADAPTER_ASSISTANT_SUBTYPE',
        addedAt: 'PHASE2076_ADAPTER_ASSISTANT_ADDED',
        trimmed: { trimmedAt: 'PHASE2076_ADAPTER_ASSISTANT_TRIMMED', originalContentBytes: 1 },
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result', tool_use_id: 'adapter_call', content: 'adapter-tool-result',
        }],
        origin: 'system',
        systemSubtype: 'PHASE2076_ADAPTER_RESULT_SUBTYPE',
        addedAt: 'PHASE2076_ADAPTER_RESULT_ADDED',
        trimmed: { trimmedAt: 'PHASE2076_ADAPTER_RESULT_TRIMMED', originalContentBytes: 2 },
      },
      {
        role: 'user',
        content: 'adapter-plain-text',
        origin: 'system',
        systemSubtype: 'PHASE2076_ADAPTER_USER_SUBTYPE',
        addedAt: 'PHASE2076_ADAPTER_USER_ADDED',
        trimmed: { trimmedAt: 'PHASE2076_ADAPTER_USER_TRIMMED', originalContentBytes: 3 },
      },
    ];
    const before = structuredClone(messages);
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse(openaiSse(openaiTextFrames('projection-ok'))),
    );
    vi.stubGlobal('fetch', fetchMock);

    await createLLMProvider(baseConfig()).call({ messages });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    for (const message of body.messages) {
      for (const key of ['origin', 'systemSubtype', 'addedAt', 'trimmed']) {
        expect(message).not.toHaveProperty(key);
      }
    }
    expect(JSON.stringify(body)).not.toContain('PHASE2076_ADAPTER_');
    expect(body.messages[0].role).toBe('assistant');
    expect(JSON.parse(body.messages[0].tool_calls[0].function.arguments)).toEqual(businessInput);
    expect(body.messages[1]).toMatchObject({
      role: 'tool', tool_call_id: 'adapter_call', content: 'adapter-tool-result',
    });
    expect(body.messages[2]).toMatchObject({ role: 'user', content: 'adapter-plain-text' });
    expect(messages).toEqual(before);
  });
});

/**
 * Phase 1979: adapter reasoningLevel 优先级与请求体透传。
 * 自建 Model 无 thinkingLevelMap → pi-ai 将 xhigh/max clamp 为 high（已登记行为）。
 */
describe('PiAiAdapter — Phase 1979 thinking/effort', () => {
  const openaiBase = { baseUrl: 'https://api.openai.com/v1' } as const;

  async function bodyFor(overrides: Record<string, unknown>) {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(openaiSse(openaiTextFrames('ok'))));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createLLMProvider(baseConfig({ ...openaiBase, ...overrides }));
    await adapter.call({ messages: [{ role: 'user', content: 'hi' }] });
    return JSON.parse(fetchMock.mock.calls[0][1].body as string);
  }

  it('reasoningEffort 优先于 thinkingMode/thinking', async () => {
    const body = await bodyFor({
      reasoningEffort: 'medium',
      thinkingMode: 'adaptive',
      thinkingEffort: 'low',
      thinking: true,
    });
    expect(body.reasoning_effort).toBe('medium');
  });

  it('thinkingMode 生效（无 thinking:true）→ 发送 reasoning_effort', async () => {
    const body = await bodyFor({ thinkingMode: 'adaptive', thinkingEffort: 'low' });
    expect(body.reasoning_effort).toBe('low');
  });

  it('thinking:false 显式关闭（压过 mode/effort）', async () => {
    const body = await bodyFor({ thinking: false, thinkingMode: 'adaptive', thinkingEffort: 'high' });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it('单独 thinkingEffort 也可启用', async () => {
    const body = await bodyFor({ thinkingEffort: 'minimal' });
    expect(body.reasoning_effort).toBe('minimal');
  });

  it('max 在无 thinkingLevelMap 的自建模型上被 pi-ai clamp 为 high', async () => {
    const body = await bodyFor({ reasoningEffort: 'max' });
    expect(body.reasoning_effort).toBe('high');
  });
});
