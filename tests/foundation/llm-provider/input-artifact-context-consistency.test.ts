import { createHash } from 'node:crypto';
import type * as PiAi from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMAuthError } from '../../../src/foundation/llm-provider/errors.js';
import type {
  InputArtifactCapture,
  InputArtifactManifest,
  InputArtifactOwner,
} from '../../../src/foundation/llm-provider/input-artifact.js';
import type { InputMeasurementObservation } from '../../../src/foundation/llm-provider/input-measurement-observer.js';
import { loadPiAiRuntime } from '../../../src/foundation/llm-provider/pi-ai-runtime.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type {
  LLMCallOptions,
  LLMProvider,
  LLMResponse,
  ProviderStreamChunk,
} from '../../../src/foundation/llm-provider/types.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../../helpers/test-timeouts.js';

const REDACTED_BYTES = 'redacted-by-owner';
const REDACTION_POLICY = 'probe-policy';
const BUDGET_ERROR_MESSAGE = 'maximum context length is 8192 tokens. requested 9000 tokens (8000 in the messages, 1000 in the completion)';

type Protocol = 'openai' | 'openai-responses' | 'anthropic';
type Mode = 'call' | 'stream';
type ArtifactStatus = 'available' | 'redacted';
type DegradedScenario = 'unavailable' | 'unconfigured' | 'throw' | 'invalid';
type Scenario = ArtifactStatus | DegradedScenario | 'http-error' | 'retry';
type WireObject = Record<string, unknown>;

interface CaptureRecord {
  capture: InputArtifactCapture;
  json: string;
  bytes: string;
}

interface CapturedRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: WireObject;
}

interface Harness {
  provider: LLMProvider;
  options: LLMCallOptions;
  originalOptionsJson: string;
  captures: CaptureRecord[];
  sdkSnapshots: string[];
  observations: InputMeasurementObservation[];
  requests: CapturedRequest[];
  order: string[];
}

interface Consumption {
  response?: LLMResponse;
  chunks: ProviderStreamChunk[];
}

const toolSchema: NonNullable<LLMCallOptions['tools']>[number]['input_schema'] = {
  type: 'object',
  properties: { q: { type: 'string' } },
  required: ['q'],
};

function snapshotJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('expected a JSON-serializable snapshot');
  return json;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function eventStream(frames: WireObject[]): Response {
  return new Response(
    frames.map(frame => `event: ${String(frame.type)}\ndata: ${snapshotJson(frame)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function successfulResponse(protocol: Protocol): Response {
  if (protocol === 'openai') {
    const frames = [
      { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
      { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } },
    ];
    return new Response(
      `${frames.map(frame => `data: ${snapshotJson(frame)}\n\n`).join('')}data: [DONE]\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  }
  if (protocol === 'anthropic') {
    return eventStream([
      { type: 'message_start', message: { id: 'm', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
  }
  const item = {
    type: 'function_call', id: 'fc_probe', call_id: 'call_probe', name: 'lookup',
    arguments: '{"q":"ok"}', status: 'completed',
  };
  return eventStream([
    { type: 'response.created', response: { id: 'r' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } },
  ]);
}

async function captureRequest(input: string | URL | Request, init?: RequestInit): Promise<CapturedRequest> {
  const request = input instanceof Request ? input : undefined;
  const rawBody = init?.body ?? (request === undefined ? undefined : await request.clone().text());
  if (typeof rawBody !== 'string') throw new Error('synthetic request must carry a string body');
  return {
    url: new URL(request?.url ?? String(input)),
    method: init?.method ?? request?.method ?? 'GET',
    headers: Object.fromEntries(new Headers(init?.headers ?? request?.headers).entries()),
    body: JSON.parse(rawBody) as WireObject,
  };
}

function fixtureOptions(observations: InputMeasurementObservation[], order: string[], retry: boolean): LLMCallOptions {
  const userWithMetadata: LLMCallOptions['messages'][number] & { origin: string } = {
    role: 'user', content: 'USER-SENTINEL', origin: 'SHOULD-NOT-CAPTURE',
  };
  return {
    ...(retry ? { maxTokens: 1_000 } : {}),
    system: 'SYSTEM-TOP',
    messages: [
      { role: 'system', content: 'SYSTEM-HISTORY' },
      userWithMetadata,
      { role: 'assistant', content: [
        { type: 'text', text: 'ASSISTANT-SENTINEL' },
        { type: 'thinking', thinking: 'DROP-THINKING' },
        { type: 'tool_use', id: 'call_one', name: 'lookup', input: { q: 'ARG-SENTINEL' } },
      ] },
      { role: 'user', content: [
        { type: 'text', text: 'TAIL-SENTINEL' },
        { type: 'tool_result', tool_use_id: 'call_one', content: 'RESULT-SENTINEL', is_error: true },
      ] },
    ],
    tools: [{ name: 'lookup', description: 'LOOKUP-SENTINEL', input_schema: toolSchema }],
    callDefaults: { dropThinkingBlocks: true },
    inputArtifactPolicy: { redactionPolicy: REDACTION_POLICY },
    onInputMeasurement: fact => {
      observations.push(structuredClone(fact));
      order.push(fact.kind);
    },
  };
}

async function createHarness(protocol: Protocol, scenario: Scenario): Promise<Harness> {
  const captures: CaptureRecord[] = [];
  const sdkSnapshots: string[] = [];
  const observations: InputMeasurementObservation[] = [];
  const requests: CapturedRequest[] = [];
  const order: string[] = [];

  const runtime = await loadPiAiRuntime();
  const createModels = runtime.createModels;
  vi.spyOn(runtime, 'createModels').mockImplementation((...args) => {
    const models = createModels(...args);
    const realStream = models.streamSimple.bind(models);
    vi.spyOn(models, 'streamSimple').mockImplementation((...streamArgs) => {
      sdkSnapshots.push(snapshotJson(streamArgs[1]));
      order.push('sdk');
      return realStream(...streamArgs);
    });
    return models;
  });

  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push(await captureRequest(input, init));
    order.push('fetch');
    if (scenario === 'http-error') {
      return new Response(snapshotJson({ error: { message: 'invalid api key', type: 'invalid_request_error' } }), {
        status: 401, headers: { 'content-type': 'application/json' },
      });
    }
    if (scenario === 'retry' && requests.length === 1) {
      return new Response(snapshotJson({ error: { message: BUDGET_ERROR_MESSAGE } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    }
    return successfulResponse(protocol);
  }));

  const owner: InputArtifactOwner = {
    capture(capture): InputArtifactManifest {
      const json = snapshotJson(capture.input);
      const bytes = scenario === 'redacted' ? REDACTED_BYTES : json;
      captures.push({
        capture: structuredClone({ ...capture, input: JSON.parse(json) as unknown }), json, bytes,
      });
      order.push('capture');
      if (scenario === 'throw') throw new Error('SECRET-CAPTURE-FAILURE');
      if (scenario === 'invalid') return { status: 'available', contentHash: 'not-a-hash' };
      if (scenario === 'unavailable') return { status: 'unavailable', reason: 'declined-by-owner' };
      return {
        status: scenario === 'redacted' ? 'redacted' : 'available',
        contentHash: sha256(bytes),
        byteLength: Buffer.byteLength(bytes),
        redactionPolicy: REDACTION_POLICY,
      };
    },
  };
  const input: ProviderInput = {
    model: 'probe-model', protocol, baseUrl: 'https://probe.invalid/v1',
    authentication: { kind: 'api_key', value: 'probe-key' },
  };
  const provider = createProviderInputFactory(scenario === 'unconfigured' ? {} : { inputArtifactOwner: owner })
    .create(input).provider;
  const options = fixtureOptions(observations, order, scenario === 'retry');
  return {
    provider, options, originalOptionsJson: snapshotJson(options), captures, sdkSnapshots,
    observations, requests, order,
  };
}

async function consume(provider: LLMProvider, mode: Mode, options: LLMCallOptions): Promise<Consumption> {
  if (mode === 'call') return { response: await provider.call(options), chunks: [] };
  if (!provider.stream) throw new Error('expected stream capability');
  const chunks: ProviderStreamChunk[] = [];
  for await (const chunk of provider.stream(options)) chunks.push(chunk);
  return { chunks };
}

async function closeProvider(provider: LLMProvider): Promise<void> {
  const closable: LLMProvider & { close?: () => void | Promise<void> } = provider;
  await closable.close?.();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function assertRequestPair(harness: Harness, attempt: number, terminalKind: 'completed' | 'failed'): void {
  const prepared = harness.observations[attempt * 2];
  const terminal = harness.observations[attempt * 2 + 1];
  expect(prepared?.kind).toBe('prepared');
  expect(terminal?.kind).toBe(terminalKind);
  if (prepared?.kind !== 'prepared' || terminal?.kind !== terminalKind) {
    throw new Error('expected the request-local prepared/terminal pair');
  }
  const sdkJson = harness.sdkSnapshots[attempt];
  const capture = harness.captures[attempt];
  expect(sdkJson).toBeDefined();
  expect(capture).toBeDefined();
  if (sdkJson === undefined || capture === undefined) throw new Error('expected SDK and capture snapshots');

  expect(capture.json).toBe(sdkJson);
  expect(prepared.inputHash).toBe(sha256(sdkJson));
  expect(terminal.inputHash).toBe(sha256(sdkJson));
  expect(prepared.requestId).toBe(capture.capture.requestId);
  expect(terminal.requestId).toBe(prepared.requestId);
  expect(prepared.provider).toBe(capture.capture.provider);
  expect(prepared.model).toBe(capture.capture.model);
  expect(terminal.provider).toBe(prepared.provider);
  expect(terminal.model).toBe(prepared.model);
  expect(prepared.artifactRef?.artifactId).toBe(`input-artifact-${prepared.requestId}`);
  expect(prepared.artifactRef?.schemaVersion).toBe(1);
  expect(prepared.artifactRef?.hashAlgorithm).toBe('sha256');
  expect(terminal.artifactRef).toEqual(prepared.artifactRef);
  expect(terminal.inputSource).toBe(prepared.inputSource);
  if (terminal.kind === 'completed') expect(terminal.descriptorRevision).toBe(prepared.descriptor.revision);
  if (terminal.kind === 'failed') expect(terminal.descriptorRevision).toBe(prepared.descriptor.revision);
}

function assertObserverSecrets(harness: Harness, extra: string[] = []): void {
  const json = snapshotJson(harness.observations);
  const markers = [
    'SYSTEM-TOP', 'SYSTEM-HISTORY', 'USER-SENTINEL', 'ASSISTANT-SENTINEL',
    'DROP-THINKING', 'ARG-SENTINEL', 'RESULT-SENTINEL', 'TAIL-SENTINEL',
    'LOOKUP-SENTINEL', 'SHOULD-NOT-CAPTURE', 'probe-key', 'SECRET-CAPTURE-FAILURE',
    ...extra,
  ];
  for (const marker of markers) expect(json).not.toContain(marker);
}

function assertSuccessfulOutput(protocol: Protocol, mode: Mode, consumption: Consumption): void {
  if (protocol !== 'openai-responses') {
    if (mode === 'call') {
      expect(consumption.response?.content).toStrictEqual([{ type: 'text', text: 'ok' }]);
      expect(consumption.response?.stop_reason).toBe('end_turn');
      return;
    }
    expect(consumption.chunks.map(chunk => chunk.type)).toStrictEqual(['text_delta', 'done']);
    expect(consumption.chunks[0]).toStrictEqual({ type: 'text_delta', delta: 'ok' });
    expect(consumption.chunks[1]).toMatchObject({ type: 'done', stopReason: 'end_turn' });
    expect(consumption.chunks.filter(chunk => chunk.type === 'done')).toHaveLength(1);
    return;
  }

  if (mode === 'call') {
    expect(consumption.response?.content).toStrictEqual([{
      type: 'tool_use', id: 'call_probe|fc_probe', name: 'lookup', input: { q: 'ok' },
    }]);
    expect(consumption.response?.stop_reason).toBe('tool_use');
    return;
  }
  expect(consumption.chunks.filter(chunk => chunk.type === 'done')).toHaveLength(1);
  expect(consumption.chunks.find(chunk => chunk.type === 'tool_use_start')?.toolUse)
    .toEqual({ id: 'call_probe|fc_probe', name: 'lookup' });
  const partial = consumption.chunks.filter(chunk => chunk.type === 'tool_use_delta')
    .map(chunk => chunk.toolUse?.partialInput ?? '').join('');
  expect(JSON.parse(partial)).toEqual({ q: 'ok' });
  expect(consumption.chunks.find(chunk => chunk.type === 'done')?.stopReason).toBe('tool_use');
}

function assertContext(sdkJson: string): void {
  const context = JSON.parse(sdkJson) as PiAi.Context;
  expect(context.systemPrompt).toBe('SYSTEM-TOP\n\nSYSTEM-HISTORY');
  expect(context.messages.map(message => message.role)).toEqual(['user', 'assistant', 'toolResult', 'user']);
  expect(context.messages[0]).toMatchObject({ role: 'user', content: 'USER-SENTINEL' });
  expect(context.messages[1]).toMatchObject({
    role: 'assistant',
    content: [
      { type: 'text', text: 'ASSISTANT-SENTINEL' },
      { type: 'toolCall', id: 'call_one', name: 'lookup', arguments: { q: 'ARG-SENTINEL' } },
    ],
  });
  expect(context.messages[2]).toMatchObject({
    role: 'toolResult', toolCallId: 'call_one', toolName: 'lookup', isError: true,
    content: [{ type: 'text', text: 'RESULT-SENTINEL' }],
  });
  expect(context.messages[3]).toMatchObject({
    role: 'user', content: [{ type: 'text', text: 'TAIL-SENTINEL' }],
  });
  for (const message of context.messages) {
    expect(typeof message.timestamp).toBe('number');
    expect(Number.isFinite(message.timestamp)).toBe(true);
  }
  expect(context.tools).toEqual([{
    name: 'lookup', description: 'LOOKUP-SENTINEL', parameters: toolSchema,
  }]);
  expect(sdkJson).not.toContain('DROP-THINKING');
  expect(sdkJson).not.toContain('SHOULD-NOT-CAPTURE');
}

function assertCommonRequest(protocol: Protocol, request: CapturedRequest): void {
  expect(request.method).toBe('POST');
  expect(request.url.origin).toBe('https://probe.invalid');
  expect(request.url.pathname).toBe(protocol === 'openai'
    ? '/v1/chat/completions'
    : protocol === 'openai-responses' ? '/v1/responses' : '/v1/v1/messages');
  expect(request.body.model).toBe('probe-model');
  expect(request.body.stream).toBe(true);
  const wire = snapshotJson(request.body);
  expect(wire).not.toContain('DROP-THINKING');
  expect(wire).not.toContain('SHOULD-NOT-CAPTURE');
}

function assertChatRequest(body: WireObject): void {
  const messages = body.messages as WireObject[];
  expect(messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
  expect(messages[0]).toMatchObject({ content: 'SYSTEM-TOP\n\nSYSTEM-HISTORY' });
  expect(messages[1]).toMatchObject({ content: 'USER-SENTINEL' });
  expect(messages[2]?.content).toBe('ASSISTANT-SENTINEL');
  const toolCalls = messages[2]?.tool_calls as Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
  expect(toolCalls).toHaveLength(1);
  expect(toolCalls[0]).toMatchObject({ id: 'call_one', type: 'function', function: { name: 'lookup' } });
  expect(JSON.parse(toolCalls[0]!.function.arguments)).toEqual({ q: 'ARG-SENTINEL' });
  expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_one', content: 'RESULT-SENTINEL' });
  expect(messages[4]).toMatchObject({ content: [{ type: 'text', text: 'TAIL-SENTINEL' }] });
  const tools = body.tools as Array<{ type: string; function: WireObject }>;
  expect(tools).toHaveLength(1);
  expect(tools[0]?.type).toBe('function');
  expect(tools[0]?.function).toMatchObject({
    name: 'lookup', description: 'LOOKUP-SENTINEL', parameters: toolSchema,
  });
}

function assertResponsesRequest(body: WireObject): void {
  const input = body.input as WireObject[];
  expect(input).toHaveLength(6);
  expect(input[0]).toMatchObject({ role: 'system', content: 'SYSTEM-TOP\n\nSYSTEM-HISTORY' });
  expect(input[1]).toMatchObject({ role: 'user', content: [{ type: 'input_text', text: 'USER-SENTINEL' }] });
  expect(input[2]).toMatchObject({
    type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: 'ASSISTANT-SENTINEL' }],
  });
  expect(input[3]).toMatchObject({ type: 'function_call', call_id: 'call_one', name: 'lookup' });
  expect(JSON.parse(String(input[3]?.arguments))).toEqual({ q: 'ARG-SENTINEL' });
  expect(input[4]).toEqual({ type: 'function_call_output', call_id: 'call_one', output: 'RESULT-SENTINEL' });
  expect(input[5]).toMatchObject({ role: 'user', content: [{ type: 'input_text', text: 'TAIL-SENTINEL' }] });
  const tools = body.tools as WireObject[];
  expect(tools).toHaveLength(1);
  expect(tools[0]).toMatchObject({
    name: 'lookup', description: 'LOOKUP-SENTINEL', parameters: toolSchema, strict: false,
  });
}

function assertAnthropicRequest(body: WireObject): void {
  const system = body.system as WireObject[];
  expect(system[0]?.text).toBe('SYSTEM-TOP\n\nSYSTEM-HISTORY');
  const messages = body.messages as WireObject[];
  expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'user']);
  expect(messages[0]?.content).toBe('USER-SENTINEL');
  expect(messages[1]?.content).toEqual([
    { type: 'text', text: 'ASSISTANT-SENTINEL' },
    { type: 'tool_use', id: 'call_one', name: 'lookup', input: { q: 'ARG-SENTINEL' } },
  ]);
  expect(messages[2]?.content).toEqual([{
    type: 'tool_result', tool_use_id: 'call_one', content: 'RESULT-SENTINEL', is_error: true,
  }]);
  expect(messages[3]?.content).toMatchObject([{ type: 'text', text: 'TAIL-SENTINEL' }]);
  const tools = body.tools as WireObject[];
  expect(tools).toHaveLength(1);
  expect(tools[0]).toMatchObject({
    name: 'lookup', description: 'LOOKUP-SENTINEL', input_schema: toolSchema,
  });
}

function assertWire(protocol: Protocol, request: CapturedRequest): void {
  assertCommonRequest(protocol, request);
  if (protocol === 'openai') assertChatRequest(request.body);
  else if (protocol === 'openai-responses') assertResponsesRequest(request.body);
  else assertAnthropicRequest(request.body);
}

function assertAvailableManifest(harness: Harness, status: ArtifactStatus): void {
  const prepared = harness.observations[0];
  if (prepared?.kind !== 'prepared') throw new Error('expected prepared observation');
  const capture = harness.captures[0];
  expect(capture).toBeDefined();
  if (!capture) throw new Error('expected capture record');
  expect(prepared.artifactRef).toEqual({
    artifactId: `input-artifact-${prepared.requestId}`,
    schemaVersion: 1,
    status,
    hashAlgorithm: 'sha256',
    contentHash: sha256(capture.bytes),
    byteLength: Buffer.byteLength(capture.bytes),
    redactionPolicy: REDACTION_POLICY,
  });
  expect(prepared.inputSource).toBe(status === 'available' ? 'artifact' : 'unlinked');
  if (status === 'available') expect(prepared.artifactRef.contentHash).toBe(prepared.inputHash);
  else expect(prepared.artifactRef.contentHash).not.toBe(prepared.inputHash);
}

const successCases = (['openai', 'openai-responses', 'anthropic'] as const).flatMap((protocol, protocolIndex) =>
  (['call', 'stream'] as const).flatMap((mode, modeIndex) =>
    (['available', 'redacted'] as const).map((status, statusIndex) => ({
      id: `S${String(protocolIndex * 4 + modeIndex * 2 + statusIndex + 1).padStart(2, '0')}`,
      protocol, mode, status,
    }))));

describe('input artifact / SDK Context consistency', () => {
  for (const testCase of successCases) {
    it(`${testCase.id} ${testCase.protocol}/${testCase.mode}/${testCase.status}`, async () => {
      const harness = await createHarness(testCase.protocol, testCase.status);
      try {
        const consumption = await consume(harness.provider, testCase.mode, harness.options);
        assertSuccessfulOutput(testCase.protocol, testCase.mode, consumption);

        expect(harness.captures).toHaveLength(1);
        expect(harness.sdkSnapshots).toHaveLength(1);
        expect(harness.requests).toHaveLength(1);
        expect(harness.observations.map(fact => fact.kind)).toEqual(['prepared', 'completed']);
        assertRequestPair(harness, 0, 'completed');
        assertAvailableManifest(harness, testCase.status);
        assertContext(harness.sdkSnapshots[0]!);
        assertWire(testCase.protocol, harness.requests[0]!);
        expect(harness.order).toEqual(['capture', 'prepared', 'sdk', 'fetch', 'completed']);
        expect(snapshotJson(harness.options)).toBe(harness.originalOptionsJson);
        assertObserverSecrets(harness);
      } finally {
        await closeProvider(harness.provider);
      }
    });
  }

  const degradedCases = (['unavailable', 'unconfigured', 'throw', 'invalid'] as const).flatMap((scenario, scenarioIndex) =>
    (['call', 'stream'] as const).map((mode, modeIndex) => ({
      id: `D${String(scenarioIndex * 2 + modeIndex + 1).padStart(2, '0')}`, scenario, mode,
    })));

  for (const testCase of degradedCases) {
    it(`${testCase.id} openai/${testCase.mode}/${testCase.scenario}`, async () => {
      const harness = await createHarness('openai', testCase.scenario);
      try {
        const consumption = await consume(harness.provider, testCase.mode, harness.options);
        assertSuccessfulOutput('openai', testCase.mode, consumption);

        expect(harness.sdkSnapshots).toHaveLength(1);
        expect(harness.requests).toHaveLength(1);
        expect(harness.captures).toHaveLength(testCase.scenario === 'unconfigured' ? 0 : 1);
        expect(harness.observations.map(fact => fact.kind)).toEqual(['prepared', 'completed']);
        const prepared = harness.observations[0];
        const completed = harness.observations[1];
        if (prepared?.kind !== 'prepared' || completed?.kind !== 'completed') {
          throw new Error('expected prepared/completed observations');
        }
        const expectedReason = {
          unavailable: 'declined-by-owner',
          unconfigured: 'artifact_owner_unconfigured',
          throw: 'artifact_capture_failed',
          invalid: 'artifact_manifest_invalid',
        }[testCase.scenario];
        expect(prepared.inputHash).toBe(sha256(harness.sdkSnapshots[0]!));
        expect(completed.inputHash).toBe(prepared.inputHash);
        expect(completed.requestId).toBe(prepared.requestId);
        expect(prepared.inputSource).toBe('unlinked');
        expect(completed.inputSource).toBe('unlinked');
        expect(prepared.artifactRef).toMatchObject({
          artifactId: `input-artifact-${prepared.requestId}`,
          schemaVersion: 1, status: 'unavailable', hashAlgorithm: 'sha256', reason: expectedReason,
        });
        expect(prepared.artifactRef).not.toHaveProperty('contentHash');
        expect(completed.artifactRef).toEqual(prepared.artifactRef);
        if (testCase.scenario !== 'unconfigured') assertRequestPair(harness, 0, 'completed');
        expect(harness.order).toEqual([
          ...(testCase.scenario === 'unconfigured' ? [] : ['capture']),
          'prepared', 'sdk', 'fetch', 'completed',
        ]);
        expect(snapshotJson(harness.options)).toBe(harness.originalOptionsJson);
        assertObserverSecrets(harness, ['not-a-hash']);
      } finally {
        await closeProvider(harness.provider);
      }
    });
  }

  for (const [index, mode] of (['call', 'stream'] as const).entries()) {
    it(`F${String(index + 1).padStart(2, '0')} openai/${mode}/http-401`, async () => {
      const harness = await createHarness('openai', 'http-error');
      try {
        await expect(consume(harness.provider, mode, harness.options)).rejects.toBeInstanceOf(LLMAuthError);
        expect(harness.captures).toHaveLength(1);
        expect(harness.sdkSnapshots).toHaveLength(1);
        expect(harness.requests).toHaveLength(1);
        expect(harness.observations.map(fact => fact.kind)).toEqual(['prepared', 'failed']);
        assertRequestPair(harness, 0, 'failed');
        assertAvailableManifest(harness, 'available');
        expect(harness.order).toEqual(['capture', 'prepared', 'sdk', 'fetch', 'failed']);
        expect(snapshotJson(harness.options)).toBe(harness.originalOptionsJson);
        assertObserverSecrets(harness);
      } finally {
        await closeProvider(harness.provider);
      }
    });

    it(`R${String(index + 1).padStart(2, '0')} openai/${mode}/budget-retry`, async () => {
      const harness = await createHarness('openai', 'retry');
      try {
        const consumption = await consume(harness.provider, mode, harness.options);
        assertSuccessfulOutput('openai', mode, consumption);
        expect(harness.captures).toHaveLength(2);
        expect(harness.sdkSnapshots).toHaveLength(2);
        expect(harness.requests).toHaveLength(2);
        expect(harness.observations.map(fact => fact.kind)).toEqual([
          'prepared', 'failed', 'prepared', 'completed',
        ]);
        assertRequestPair(harness, 0, 'failed');
        assertRequestPair(harness, 1, 'completed');
        const firstPrepared = harness.observations[0];
        const secondPrepared = harness.observations[2];
        if (firstPrepared?.kind !== 'prepared' || secondPrepared?.kind !== 'prepared') {
          throw new Error('expected two prepared observations');
        }
        expect(firstPrepared.requestId).not.toBe(secondPrepared.requestId);
        expect(firstPrepared.artifactRef?.artifactId).not.toBe(secondPrepared.artifactRef?.artifactId);
        for (const [attempt, prepared] of [firstPrepared, secondPrepared].entries()) {
          const capture = harness.captures[attempt]!;
          expect(prepared.inputSource).toBe('artifact');
          expect(prepared.artifactRef).toMatchObject({
            status: 'available',
            contentHash: sha256(capture.bytes),
            byteLength: Buffer.byteLength(capture.bytes),
          });
          expect(prepared.artifactRef?.contentHash).toBe(prepared.inputHash);
        }
        expect(harness.order).toEqual([
          'capture', 'prepared', 'sdk', 'fetch', 'failed',
          'capture', 'prepared', 'sdk', 'fetch', 'completed',
        ]);
        expect(snapshotJson(harness.options)).toBe(harness.originalOptionsJson);
        assertObserverSecrets(harness);
      } finally {
        await closeProvider(harness.provider);
      }
    });
  }
});

describe('awaited input artifact capture', () => {
  for (const [index, mode] of (['call', 'stream'] as const).entries()) {
    it(`G${String(index + 1).padStart(2, '0')} openai/${mode}/capture-gate`, async () => {
      const sdkSnapshots: string[] = [];
      const observations: InputMeasurementObservation[] = [];
      const requests: CapturedRequest[] = [];
      const captures: CaptureRecord[] = [];
      let release!: () => void;
      let captureEntered = false;
      const gate = new Promise<void>(resolve => { release = resolve; });

      const runtime = await loadPiAiRuntime();
      const createModels = runtime.createModels;
      vi.spyOn(runtime, 'createModels').mockImplementation((...args) => {
        const models = createModels(...args);
        const realStream = models.streamSimple.bind(models);
        vi.spyOn(models, 'streamSimple').mockImplementation((...streamArgs) => {
          sdkSnapshots.push(snapshotJson(streamArgs[1]));
          return realStream(...streamArgs);
        });
        return models;
      });
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push(await captureRequest(input, init));
        return successfulResponse('openai');
      }));
      const owner: InputArtifactOwner = {
        async capture(capture): Promise<InputArtifactManifest> {
          const json = snapshotJson(capture.input);
          captures.push({ capture: structuredClone(capture), json, bytes: json });
          captureEntered = true;
          await gate;
          return { status: 'available', contentHash: sha256(json), byteLength: Buffer.byteLength(json) };
        },
      };
      const provider = createProviderInputFactory({ inputArtifactOwner: owner }).create({
        model: 'probe-model', protocol: 'openai', baseUrl: 'https://probe.invalid/v1',
        authentication: { kind: 'api_key', value: 'probe-key' },
      }).provider;
      const options: LLMCallOptions = {
        messages: [{ role: 'user', content: 'GATE-SENTINEL' }],
        onInputMeasurement: fact => observations.push(structuredClone(fact)),
      };
      const result = consume(provider, mode, options);
      void result.catch(() => { /* silent: the original promise remains asserted below. */ });
      try {
        await vi.waitFor(() => expect(captureEntered).toBe(true), { timeout: WAIT_FOR_DEFAULT_BUDGET_MS });
        expect(observations).toHaveLength(0);
        expect(sdkSnapshots).toHaveLength(0);
        expect(requests).toHaveLength(0);
        release();
        const consumption = await result;
        assertSuccessfulOutput('openai', mode, consumption);
        expect(captures).toHaveLength(1);
        expect(sdkSnapshots).toHaveLength(1);
        expect(requests).toHaveLength(1);
        expect(captures[0]?.json).toBe(sdkSnapshots[0]);
        expect(observations.map(fact => fact.kind)).toEqual(['prepared', 'completed']);
        const prepared = observations[0];
        const completed = observations[1];
        if (prepared?.kind !== 'prepared' || completed?.kind !== 'completed') {
          throw new Error('expected gated prepared/completed observations');
        }
        expect(prepared.requestId).toBe(captures[0]?.capture.requestId);
        expect(completed.requestId).toBe(prepared.requestId);
        expect(prepared.inputHash).toBe(sha256(sdkSnapshots[0]!));
        expect(completed.inputHash).toBe(prepared.inputHash);
        expect(prepared.inputSource).toBe('artifact');
        expect(prepared.artifactRef).toEqual({
          artifactId: `input-artifact-${prepared.requestId}`,
          schemaVersion: 1,
          status: 'available',
          hashAlgorithm: 'sha256',
          contentHash: sha256(captures[0]!.bytes),
          byteLength: Buffer.byteLength(captures[0]!.bytes),
        });
        expect(completed.artifactRef).toEqual(prepared.artifactRef);
        const observerJson = snapshotJson(observations);
        expect(observerJson).not.toContain('GATE-SENTINEL');
        expect(observerJson).not.toContain('probe-key');
      } finally {
        release();
        await Promise.allSettled([result]);
        await closeProvider(provider);
      }
    });
  }
});
