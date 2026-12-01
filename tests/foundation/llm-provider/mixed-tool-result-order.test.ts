/**
 * Phase 2288 Step B: mixed user message tool-result ordering.
 *
 * When one user message carries supported text and tool_result blocks, every real
 * tool result must reach the SDK before that message's text. Otherwise the SDK
 * closes the assistant tool calls at the text/user boundary and synthesizes a
 * "No result provided" result, then receives the real result later as a duplicate.
 *
 * Context assertions (C01-C08) exercise the real buildPiAiContext projection.
 * Wire assertions (W01-W07) exercise the real installed SDK through the three
 * protocols and both entry points with synthetic SSE responses and in-memory
 * credentials. The input fixtures below are declared independently; expected
 * values are never produced by calling the production builder.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as PiAi from '@earendil-works/pi-ai';
import { createLLMProvider } from '../../../src/foundation/llm-provider/provider-factory.js';
import { buildPiAiContext } from '../../../src/foundation/llm-provider/pi-ai-wire.js';
import { loadPiAiRuntime, resolvePiAiModel } from '../../../src/foundation/llm-provider/pi-ai-support.js';
import type { PiAiCredentialStore } from '../../../src/foundation/llm-provider/pi-ai-credentials.js';
import type {
  ContentBlock,
  LLMCallOptions,
  LLMResponse,
  ProviderConfig,
  ProviderStreamChunk,
  ProviderWireMessage,
  ToolDefinition,
} from '../../../src/foundation/llm-provider/types.js';

/** Offline requests must finish promptly; this is a per-request cap, not a runner budget. */
const REQUEST_TIMEOUT_MS = 5_000;
const BASE_URL = 'https://phase2288.invalid/v1';
const SYSTEM_PROMPT = 'policy top';
const API_FORMATS = ['anthropic', 'openai', 'openai-responses'] as const;
type ApiFormat = (typeof API_FORMATS)[number];
type Mode = 'call' | 'stream';

const WEATHER_TOOL = 'lookup_weather';
const OTHER_TOOL = 'lookup_other';
const CALL_ONE = 'call_one';
const CALL_TWO = 'call_two';

const METADATA_KEYS = ['origin', 'systemSubtype', 'addedAt', 'trimmed'];

function text(value: string): ContentBlock {
  return { type: 'text', text: value };
}

function result(toolUseId: string, content: string, isError?: boolean): ContentBlock {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content,
    ...(isError === undefined ? {} : { is_error: isError }),
  };
}

interface CallFixture {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

const CALL_ONE_FIXTURE: CallFixture = {
  id: CALL_ONE,
  name: WEATHER_TOOL,
  input: { city: 'Hangzhou', model: 'business-model', origin: 'business-origin' },
};

const CALL_TWO_FIXTURE: CallFixture = {
  id: CALL_TWO,
  name: OTHER_TOOL,
  input: { city: 'Shanghai', model: 'business-model-2' },
};

function definitions(): ToolDefinition[] {
  return [
    {
      name: WEATHER_TOOL,
      description: 'look up weather',
      input_schema: {
        type: 'object',
        properties: {
          city: { type: 'string' },
          model: { type: 'string' },
          origin: { type: 'string' },
        },
        required: ['city'],
      },
    },
    {
      name: OTHER_TOOL,
      description: 'look up another city',
      input_schema: {
        type: 'object',
        properties: { city: { type: 'string' }, model: { type: 'string' } },
        required: ['city'],
      },
    },
  ];
}

function assistantMessage(calls: CallFixture[]): ProviderWireMessage {
  return {
    role: 'assistant',
    content: [
      text('checking'),
      ...calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.input }) as ContentBlock),
    ],
  };
}

function baseMessages(calls: CallFixture[], tails: ProviderWireMessage[]): ProviderWireMessage[] {
  return [
    { role: 'user', content: 'weather?' },
    assistantMessage(calls),
    ...tails,
  ];
}

/** DialogStore metadata must remain on the caller's message, never on the wire projection. */
function withMetadata(message: ProviderWireMessage, marker: string): ProviderWireMessage {
  return {
    ...message,
    origin: 'system',
    systemSubtype: `PHASE2288_META_SUBTYPE_${marker}`,
    addedAt: `PHASE2288_META_ADDED_${marker}`,
    trimmed: { trimmedAt: `PHASE2288_META_TRIMMED_${marker}`, originalContentBytes: 1 },
  } as ProviderWireMessage;
}

function staleContextConfig(): ProviderConfig {
  return {
    name: 'phase2288-context',
    model: 'test-model',
    apiFormat: 'openai',
    baseUrl: BASE_URL,
    apiKey: 'synthetic-only',
    timeoutMs: REQUEST_TIMEOUT_MS,
    thinking: false,
  };
}

interface ProjectedResult {
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

type ProjectedMessage = {
  role: string;
  content: unknown;
  [key: string]: unknown;
};

function projected(context: PiAi.Context): ProjectedMessage[] {
  return context.messages as unknown as ProjectedMessage[];
}

function projectedResults(context: PiAi.Context): ProjectedResult[] {
  const results: ProjectedResult[] = [];
  for (const message of projected(context)) {
    if (message.role !== 'toolResult') continue;
    const blocks = message.content as Array<{ type: string; text: string }>;
    results.push({
      toolCallId: String(message.toolCallId),
      toolName: String(message.toolName),
      content: blocks.map((block) => block.text).join(''),
      isError: message.isError === true,
    });
  }
  return results;
}

async function buildContext(options: LLMCallOptions): Promise<PiAi.Context> {
  const runtime = await loadPiAiRuntime();
  const config = staleContextConfig();
  const { model } = resolvePiAiModel(runtime, config);
  return buildPiAiContext(config, options, model);
}

function providerConfig(apiFormat: ApiFormat): ProviderConfig {
  return {
    name: 'offline-probe',
    model: 'test-model',
    apiFormat,
    baseUrl: BASE_URL,
    apiKey: 'synthetic-only',
    timeoutMs: REQUEST_TIMEOUT_MS,
    thinking: false,
  };
}

// ---------------------------------------------------------------------------
// W fixtures: original mixed inputs are never split for the regression itself.
// ---------------------------------------------------------------------------

interface WireResult {
  id: string;
  content: string;
  isError: boolean;
}

interface WireSample {
  name: string;
  calls: CallFixture[];
  users: ProviderWireMessage[];
  results: WireResult[];
  texts: string[];
}

const WIRE_SAMPLES: WireSample[] = [
  {
    name: 'W01 result-text',
    calls: [CALL_ONE_FIXTURE],
    users: [{ role: 'user', content: [result(CALL_ONE, 'sunny', false), text('summarize')] }],
    results: [{ id: CALL_ONE, content: 'sunny', isError: false }],
    texts: ['summarize'],
  },
  {
    name: 'W02 text-result without is_error',
    calls: [CALL_ONE_FIXTURE],
    users: [{ role: 'user', content: [text('summarize'), result(CALL_ONE, 'sunny')] }],
    results: [{ id: CALL_ONE, content: 'sunny', isError: false }],
    texts: ['summarize'],
  },
  {
    name: 'W03 interleaved two results',
    calls: [CALL_ONE_FIXTURE, CALL_TWO_FIXTURE],
    users: [{
      role: 'user',
      content: [
        text('前文\n'),
        result(CALL_TWO, '失败原文\nEACCES', true),
        text('后文'),
        result(CALL_ONE, '', false),
      ],
    }],
    results: [
      { id: CALL_TWO, content: '失败原文\nEACCES', isError: true },
      { id: CALL_ONE, content: '', isError: false },
    ],
    texts: ['前文\n', '后文'],
  },
  {
    name: 'W04 result-only',
    calls: [CALL_ONE_FIXTURE],
    users: [{ role: 'user', content: [result(CALL_ONE, 'sunny', false)] }],
    results: [{ id: CALL_ONE, content: 'sunny', isError: false }],
    texts: [],
  },
  {
    name: 'W05 already-separated messages',
    calls: [CALL_ONE_FIXTURE],
    users: [
      { role: 'user', content: [result(CALL_ONE, 'sunny', false)] },
      { role: 'user', content: [text('summarize')] },
    ],
    results: [{ id: CALL_ONE, content: 'sunny', isError: false }],
    texts: ['summarize'],
  },
  {
    name: 'W06 genuinely missing result',
    calls: [CALL_ONE_FIXTURE],
    users: [{ role: 'user', content: [text('summarize')] }],
    results: [{ id: CALL_ONE, content: 'No result provided', isError: true }],
    texts: ['summarize'],
  },
  {
    name: 'W07 literal sentinel body',
    calls: [CALL_ONE_FIXTURE],
    users: [{ role: 'user', content: [result(CALL_ONE, 'No result provided', false), text('literal text is valid')] }],
    results: [{ id: CALL_ONE, content: 'No result provided', isError: false }],
    texts: ['literal text is valid'],
  },
];

function wireOptions(sample: WireSample): LLMCallOptions {
  return {
    system: SYSTEM_PROMPT,
    messages: baseMessages(sample.calls, sample.users),
    tools: definitions(),
  };
}

/** OpenAI protocols have no is_error field; an empty result becomes the SDK placeholder. */
function openAiResultContent(content: string): string {
  return content.trim().length === 0 ? '(no tool output)' : content;
}

interface CapturedRequest {
  url: URL;
  method: string;
  body: Record<string, unknown>;
}

async function captureRequest(input: string | URL | Request, init?: RequestInit): Promise<CapturedRequest> {
  const request = input instanceof Request ? input : undefined;
  const rawBody = init?.body ?? (request === undefined ? undefined : await request.clone().text());
  if (rawBody === undefined) throw new Error('synthetic request must carry a body');
  return {
    url: new URL(request?.url ?? String(input)),
    method: init?.method ?? request?.method ?? 'GET',
    body: JSON.parse(String(rawBody)) as Record<string, unknown>,
  };
}

function anthropicResponse(): Response {
  const frames = [
    { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [], usage: { input_tokens: 15, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return new Response(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function chatCompletionResponse(): Response {
  const frames = [
    { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 } },
  ];
  const body = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function responsesToolResponse(): Response {
  const item = {
    type: 'function_call',
    id: 'fc_probe',
    call_id: 'call_probe',
    name: WEATHER_TOOL,
    arguments: '{"city":"Beijing"}',
    status: 'completed',
  };
  const events = [
    { type: 'response.created', response: { id: 'resp_probe' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_probe', status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function syntheticResponse(apiFormat: ApiFormat): Response {
  if (apiFormat === 'anthropic') return anthropicResponse();
  if (apiFormat === 'openai') return chatCompletionResponse();
  return responsesToolResponse();
}

function memoryCredentials(writes: string[]): PiAiCredentialStore {
  return {
    async read() { return undefined; },
    async list() { return []; },
    async modify() {
      writes.push('modify');
      throw new Error('offline test forbids credential writes');
    },
    async delete() {
      writes.push('delete');
      throw new Error('offline test forbids credential writes');
    },
  };
}

function assertEndpoint(apiFormat: ApiFormat, request: CapturedRequest): void {
  expect(request.method).toBe('POST');
  expect(request.url.origin).toBe('https://phase2288.invalid');
  if (apiFormat === 'anthropic') {
    expect(request.url.pathname).toBe('/v1/v1/messages');
    expect(request.url.searchParams.get('beta')).toBe('true');
    return;
  }
  expect(request.url.pathname).toBe(apiFormat === 'openai' ? '/v1/chat/completions' : '/v1/responses');
}

function assertCalls(calls: CallFixture[], wireCalls: Array<{ id: unknown; name: unknown; input: unknown }>): void {
  expect(wireCalls).toHaveLength(calls.length);
  expect(wireCalls.map((call) => ({ id: call.id, name: call.name, input: call.input }))).toEqual(calls);
}

function assertAnthropicRequest(sample: WireSample, body: Record<string, unknown>): void {
  const messages = body.messages as Array<Record<string, unknown>>;
  expect(Array.isArray(messages)).toBe(true);
  const textMessages = sample.texts.length > 0 ? 1 : 0;
  const resultMessages = sample.results.length > 0 ? 1 : 0;
  expect(messages).toHaveLength(2 + resultMessages + textMessages);

  expect(messages[0]).toEqual({ role: 'user', content: 'weather?' });
  const assistant = messages[1]!;
  expect(assistant.role).toBe('assistant');
  const assistantBlocks = assistant.content as Array<Record<string, unknown>>;
  expect(assistantBlocks[0]).toEqual({ type: 'text', text: 'checking' });
  assertCalls(
    sample.calls,
    assistantBlocks.slice(1).map((block) => ({
      id: block.id,
      name: block.name,
      input: block.input,
    })),
  );

  let index = 2;
  if (sample.results.length > 0) {
    const resultMessage = messages[index++]!;
    expect(resultMessage.role).toBe('user');
    const blocks = resultMessage.content as Array<Record<string, unknown>>;
    expect(blocks).toHaveLength(sample.results.length);
    for (const [blockIndex, expected] of sample.results.entries()) {
      expect(blocks[blockIndex]).toMatchObject({
        type: 'tool_result',
        tool_use_id: expected.id,
        content: expected.content,
        is_error: expected.isError,
      });
    }
  }
  if (sample.texts.length > 0) {
    const textMessage = messages[index++]!;
    expect(textMessage.role).toBe('user');
    const blocks = textMessage.content as Array<Record<string, unknown>>;
    expect(blocks).toHaveLength(sample.texts.length);
    expect(blocks.map((block) => block.text)).toEqual(sample.texts);
    for (const block of blocks) expect(block.type).toBe('text');
  }
  expect(index).toBe(messages.length);
}

function assertOpenAiChatRequest(sample: WireSample, body: Record<string, unknown>): void {
  const messages = body.messages as Array<Record<string, unknown>>;
  const textMessages = sample.texts.length > 0 ? 1 : 0;
  // system + initial user + assistant + one tool message per result + optional text.
  expect(messages).toHaveLength(3 + sample.results.length + textMessages);

  expect(messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
  expect(messages[1]).toEqual({ role: 'user', content: 'weather?' });
  const assistant = messages[2]!;
  expect(assistant.role).toBe('assistant');
  expect(assistant.content).toBe('checking');
  const toolCalls = assistant.tool_calls as Array<{ id: unknown; function: { name: unknown; arguments: unknown } }>;
  assertCalls(
    sample.calls,
    toolCalls.map((call) => ({
      id: call.id,
      name: call.function.name,
      input: JSON.parse(String(call.function.arguments)) as unknown,
    })),
  );

  let index = 3;
  for (const expected of sample.results) {
    expect(messages[index++]).toEqual({
      role: 'tool',
      content: openAiResultContent(expected.content),
      tool_call_id: expected.id,
    });
  }
  if (sample.texts.length > 0) {
    const textMessage = messages[index++]!;
    expect(textMessage.role).toBe('user');
    expect(textMessage.content).toEqual(sample.texts.map((value) => ({ type: 'text', text: value })));
  }
  expect(index).toBe(messages.length);
}

function assertResponsesRequest(sample: WireSample, body: Record<string, unknown>): void {
  const input = body.input as Array<Record<string, unknown>>;
  const textItems = sample.texts.length > 0 ? 1 : 0;
  expect(input).toHaveLength(2 + 1 + sample.calls.length + sample.results.length + textItems);

  expect(input[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
  expect(input[1]).toEqual({ role: 'user', content: [{ type: 'input_text', text: 'weather?' }] });
  expect(input[2]).toMatchObject({
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'checking', annotations: [] }],
  });

  let index = 3;
  for (const call of sample.calls) {
    const item = input[index++]!;
    expect(item).toMatchObject({ type: 'function_call', call_id: call.id, name: call.name });
    expect(JSON.parse(String(item.arguments))).toEqual(call.input);
  }
  // The whole call group precedes the whole result group; no cross-group interleaving.
  expect(index).toBe(3 + sample.calls.length);

  for (const expected of sample.results) {
    expect(input[index++]).toEqual({
      type: 'function_call_output',
      call_id: expected.id,
      output: openAiResultContent(expected.content),
    });
  }
  if (sample.texts.length > 0) {
    expect(input[index++]).toEqual({
      role: 'user',
      content: sample.texts.map((value) => ({ type: 'input_text', text: value })),
    });
  }
  expect(index).toBe(input.length);
}

function assertRequest(apiFormat: ApiFormat, sample: WireSample, request: CapturedRequest): void {
  assertEndpoint(apiFormat, request);
  if (apiFormat === 'anthropic') {
    const tools = request.body.tools as Array<{ name: string; input_schema: Record<string, unknown> }>;
    expect(tools.map((tool) => tool.name)).toEqual([WEATHER_TOOL, OTHER_TOOL]);
    expect(tools.map((tool) => tool.input_schema)).toEqual(definitions().map((tool) => tool.input_schema));
    assertAnthropicRequest(sample, request.body);
    return;
  }
  if (apiFormat === 'openai') {
    const tools = request.body.tools as Array<{
      type: string;
      function: { name: string; parameters: Record<string, unknown> };
    }>;
    expect(tools.map((tool) => tool.type)).toEqual(['function', 'function']);
    expect(tools.map((tool) => tool.function.name)).toEqual([WEATHER_TOOL, OTHER_TOOL]);
    expect(tools.map((tool) => tool.function.parameters)).toEqual(definitions().map((tool) => tool.input_schema));
    assertOpenAiChatRequest(sample, request.body);
    return;
  }
  const tools = request.body.tools as Array<{ name: string; parameters: Record<string, unknown> }>;
  expect(tools.map((tool) => tool.name)).toEqual([WEATHER_TOOL, OTHER_TOOL]);
  expect(tools.map((tool) => tool.parameters)).toEqual(definitions().map((tool) => tool.input_schema));
  assertResponsesRequest(sample, request.body);
}

function assertResponse(
  apiFormat: ApiFormat,
  mode: Mode,
  response: LLMResponse | undefined,
  chunks: ProviderStreamChunk[],
): void {
  if (apiFormat === 'anthropic' || apiFormat === 'openai') {
    if (mode === 'call') {
      expect(response).toBeDefined();
      expect(response!.content).toStrictEqual([{ type: 'text', text: 'ok' }]);
      expect(response!.stop_reason).toBe('end_turn');
      return;
    }
    expect(chunks.map((chunk) => chunk.type)).toStrictEqual(['text_delta', 'done']);
    expect(chunks[0]).toStrictEqual({ type: 'text_delta', delta: 'ok' });
    expect(chunks[1]).toMatchObject({ type: 'done', stopReason: 'end_turn' });
    expect(chunks.filter((chunk) => chunk.type === 'done')).toHaveLength(1);
    return;
  }

  if (mode === 'call') {
    expect(response).toBeDefined();
    expect(response!.content).toStrictEqual([{
      type: 'tool_use',
      id: 'call_probe|fc_probe',
      name: WEATHER_TOOL,
      input: { city: 'Beijing' },
    }]);
    expect(response!.stop_reason).toBe('tool_use');
    return;
  }
  expect(chunks.filter((chunk) => chunk.type === 'done')).toHaveLength(1);
  const start = chunks.find((chunk) => chunk.type === 'tool_use_start');
  expect(start?.toolUse).toEqual({ id: 'call_probe|fc_probe', name: WEATHER_TOOL });
  const partial = chunks
    .filter((chunk) => chunk.type === 'tool_use_delta')
    .map((chunk) => chunk.toolUse?.partialInput ?? '')
    .join('');
  expect(JSON.parse(partial)).toEqual({ city: 'Beijing' });
  expect(chunks.find((chunk) => chunk.type === 'done')?.stopReason).toBe('tool_use');
}

async function runWireCase(apiFormat: ApiFormat, mode: Mode, sample: WireSample): Promise<void> {
  const requests: CapturedRequest[] = [];
  const writes: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(await captureRequest(input, init));
    return syntheticResponse(apiFormat);
  });
  // Install the transport stub before the adapter exists so no real fetch can run.
  vi.stubGlobal('fetch', fetchMock);
  try {
    const provider = createLLMProvider(providerConfig(apiFormat), {
      credentialStore: memoryCredentials(writes),
    });
    await provider.prepareInputMeter();

    const options = wireOptions(sample);
    const before = structuredClone(options);
    const chunks: ProviderStreamChunk[] = [];
    let response: LLMResponse | undefined;
    if (mode === 'call') {
      response = await provider.call(options);
    } else {
      if (!provider.stream) throw new Error('stream support is required');
      for await (const chunk of provider.stream(options)) chunks.push(chunk);
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(options).toEqual(before);
    expect(writes).toEqual([]);
    assertRequest(apiFormat, sample, requests[0]!);
    assertResponse(apiFormat, mode, response, chunks);
  } finally {
    vi.unstubAllGlobals();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Phase 2288 Context projection: mixed user text/tool_result', () => {
  it('C01 result before text: result identity survives and text follows', async () => {
    const options: LLMCallOptions = {
      system: SYSTEM_PROMPT,
      messages: baseMessages([CALL_ONE_FIXTURE], [{
        role: 'user',
        content: [result(CALL_ONE, 'sunny', false), text('summarize')],
      }]),
    };
    const before = structuredClone(options);
    const context = await buildContext(options);

    expect(projected(context).map((message) => message.role)).toEqual([
      'user', 'assistant', 'toolResult', 'user',
    ]);
    expect(projectedResults(context)).toEqual([{
      toolCallId: CALL_ONE, toolName: WEATHER_TOOL, content: 'sunny', isError: false,
    }]);
    expect(projected(context)[3]).toMatchObject({
      role: 'user', content: [{ type: 'text', text: 'summarize' }], timestamp: expect.any(Number),
    });
    expect(options).toEqual(before);
  });

  it('C02 text declared first still projects the result group before the text group', async () => {
    const options: LLMCallOptions = {
      system: SYSTEM_PROMPT,
      messages: baseMessages([CALL_ONE_FIXTURE], [{
        role: 'user',
        content: [text('summarize'), result(CALL_ONE, 'sunny')],
      }]),
    };
    const before = structuredClone(options);
    const context = await buildContext(options);

    expect(projected(context).map((message) => message.role)).toEqual([
      'user', 'assistant', 'toolResult', 'user',
    ]);
    expect(projectedResults(context)).toEqual([{
      toolCallId: CALL_ONE, toolName: WEATHER_TOOL, content: 'sunny', isError: false,
    }]);
    expect(projected(context)[3]).toMatchObject({
      role: 'user', content: [{ type: 'text', text: 'summarize' }], timestamp: expect.any(Number),
    });
    expect(options).toEqual(before);
  });

  it('C03 interleaved two calls: result group keeps input order and text group keeps its order', async () => {
    const options: LLMCallOptions = {
      system: SYSTEM_PROMPT,
      messages: baseMessages([CALL_ONE_FIXTURE, CALL_TWO_FIXTURE], [{
        role: 'user',
        content: [
          text('前文'),
          result(CALL_TWO, '失败原文\nEACCES', true),
          text('后文'),
          result(CALL_ONE, '', false),
        ],
      }]),
    };
    const before = structuredClone(options);
    const context = await buildContext(options);

    expect(projected(context).map((message) => message.role)).toEqual([
      'user', 'assistant', 'toolResult', 'toolResult', 'user',
    ]);
    expect(projectedResults(context)).toEqual([
      { toolCallId: CALL_TWO, toolName: OTHER_TOOL, content: '失败原文\nEACCES', isError: true },
      { toolCallId: CALL_ONE, toolName: WEATHER_TOOL, content: '', isError: false },
    ]);
    expect(projected(context)[4]).toMatchObject({
      role: 'user', content: [{ type: 'text', text: '前文' }, { type: 'text', text: '后文' }],
    });
    expect(options).toEqual(before);
  });

  it('C04 empty result body is preserved and only is_error=true maps to true', async () => {
    for (const explicit of [undefined, false, true] as const) {
      const options: LLMCallOptions = {
        system: SYSTEM_PROMPT,
        messages: baseMessages([CALL_ONE_FIXTURE], [{
          role: 'user',
          content: [result(CALL_ONE, '', explicit)],
        }]),
      };
      const before = structuredClone(options);
      const context = await buildContext(options);
      const results = projectedResults(context);
      expect(results).toHaveLength(1);
      expect(results[0]).toEqual({
        toolCallId: CALL_ONE,
        toolName: WEATHER_TOOL,
        content: '',
        isError: explicit === true,
      });
      expect(options).toEqual(before);
    }
  });

  it('C05 result-only, text arrays, string user, and empty arrays keep their current shapes', async () => {
    const resultOnly = await buildContext({
      system: SYSTEM_PROMPT,
      messages: baseMessages([CALL_ONE_FIXTURE], [{
        role: 'user',
        content: [result(CALL_ONE, 'sunny', false)],
      }]),
    });
    expect(projected(resultOnly).map((message) => message.role)).toEqual(['user', 'assistant', 'toolResult']);
    expect(projectedResults(resultOnly)).toEqual([{
      toolCallId: CALL_ONE, toolName: WEATHER_TOOL, content: 'sunny', isError: false,
    }]);

    const textArray = await buildContext({
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [text('first'), text('second')] }],
    });
    expect(projected(textArray)).toHaveLength(1);
    expect(projected(textArray)[0]).toMatchObject({
      role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }],
    });

    const stringUser = await buildContext({
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: 'plain' }],
    });
    expect(projected(stringUser)).toHaveLength(1);
    expect(projected(stringUser)[0]).toMatchObject({ role: 'user', content: 'plain' });

    const emptyArray = await buildContext({
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [] }],
    });
    expect(projected(emptyArray)).toHaveLength(0);
  });

  it('C06 literal sentinel body stays a real single result (not filtered by text)', async () => {
    const options: LLMCallOptions = {
      system: SYSTEM_PROMPT,
      messages: baseMessages([CALL_ONE_FIXTURE], [{
        role: 'user',
        content: [result(CALL_ONE, 'No result provided', false), text('keep me')],
      }]),
    };
    const before = structuredClone(options);
    const context = await buildContext(options);

    expect(projectedResults(context)).toEqual([{
      toolCallId: CALL_ONE,
      toolName: WEATHER_TOOL,
      content: 'No result provided',
      isError: false,
    }]);
    expect(projectedResults(context)).toHaveLength(1);
    expect(projected(context).map((message) => message.role)).toEqual([
      'user', 'assistant', 'toolResult', 'user',
    ]);
    expect(projected(context)[3]).toMatchObject({ content: [{ type: 'text', text: 'keep me' }] });
    expect(options).toEqual(before);
  });

  it('C07 system folding, thinking signature, business keys, and metadata guards survive', async () => {
    const systemMessage = withMetadata({ role: 'system', content: 'SYSTEM_TEXT' }, 'system');
    const assistant = withMetadata({
      role: 'assistant',
      content: [
        text('checking'),
        { type: 'thinking', thinking: 'THINKING_TEXT', signature: 'thinking-signature' },
        {
          type: 'tool_use',
          id: CALL_ONE,
          name: WEATHER_TOOL,
          input: {
            query: 'business-query',
            model: 'business-model',
            origin: 'business-origin',
            systemSubtype: 'business-system-subtype',
            addedAt: 'business-added-at',
            trimmed: { trimmedAt: 'business-trimmed', originalContentBytes: 7 },
          },
        },
      ],
    }, 'assistant');
    const mixed = withMetadata({
      role: 'user',
      content: [text('MIXED_USER_TEXT'), result(CALL_ONE, 'TOOL_RESULT_TEXT', true)],
    }, 'mixed');
    const options: LLMCallOptions = {
      system: 'OPTIONS_SYSTEM',
      messages: [systemMessage, { role: 'user', content: 'weather?' }, assistant, mixed],
    };
    const before = structuredClone(options);
    const context = await buildContext(options);

    expect(context.systemPrompt).toBe('OPTIONS_SYSTEM\n\nSYSTEM_TEXT');
    for (const message of projected(context)) {
      for (const key of METADATA_KEYS) expect(message).not.toHaveProperty(key);
    }
    expect(JSON.stringify(context)).not.toContain('PHASE2288_META_');
    expect(projected(context).map((message) => message.role)).toEqual([
      'user', 'assistant', 'toolResult', 'user',
    ]);
    const assistantContent = projected(context)[1]!.content as Array<Record<string, unknown>>;
    expect(assistantContent).toEqual([
      { type: 'text', text: 'checking' },
      { type: 'thinking', thinking: 'THINKING_TEXT', thinkingSignature: 'thinking-signature' },
      {
        type: 'toolCall',
        id: CALL_ONE,
        name: WEATHER_TOOL,
        arguments: {
          query: 'business-query',
          model: 'business-model',
          origin: 'business-origin',
          systemSubtype: 'business-system-subtype',
          addedAt: 'business-added-at',
          trimmed: { trimmedAt: 'business-trimmed', originalContentBytes: 7 },
        },
      },
    ]);
    expect(projectedResults(context)).toEqual([{
      toolCallId: CALL_ONE, toolName: WEATHER_TOOL, content: 'TOOL_RESULT_TEXT', isError: true,
    }]);
    expect(projected(context)[3]).toMatchObject({ content: [{ type: 'text', text: 'MIXED_USER_TEXT' }] });
    expect(options).toEqual(before);
  });

  it('C08 separate user messages keep their boundary instead of cross-message collection', async () => {
    const options: LLMCallOptions = {
      system: SYSTEM_PROMPT,
      messages: baseMessages([CALL_ONE_FIXTURE], [
        { role: 'user', content: 'earlier ordinary text' },
        { role: 'user', content: [result(CALL_ONE, 'sunny', false)] },
      ]),
    };
    const before = structuredClone(options);
    const context = await buildContext(options);

    expect(projected(context).map((message) => message.role)).toEqual([
      'user', 'assistant', 'user', 'toolResult',
    ]);
    expect(projected(context)[2]).toMatchObject({ role: 'user', content: 'earlier ordinary text' });
    expect(projectedResults(context)).toEqual([{
      toolCallId: CALL_ONE, toolName: WEATHER_TOOL, content: 'sunny', isError: false,
    }]);
    expect(projected(context)[3]).toMatchObject({ role: 'toolResult', toolCallId: CALL_ONE });
    expect(options).toEqual(before);
  });
});

describe('Phase 2288 real SDK request: mixed user text/tool_result', () => {
  it.each(
    API_FORMATS.flatMap((apiFormat) => (
      WIRE_SAMPLES.flatMap((sample) => (
        (['call', 'stream'] as const).map((mode) => ({ apiFormat, mode, sample }))
      ))
    )),
  )('$sample.name [$apiFormat/$mode]', async ({ apiFormat, mode, sample }) => {
    await runWireCase(apiFormat, mode, sample);
  });
});
