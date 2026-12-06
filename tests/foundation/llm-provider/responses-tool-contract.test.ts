import { afterEach, describe, expect, it, vi } from 'vitest';
import { llmProviderConfigSchema } from '../../../src/foundation/llm-provider/llm-provider-config-schema.js';
import { toProviderConfig, toProviderInput } from '../../../src/foundation/llm-provider/config-adapter.js';
import {
  createLLMProvider,
  createProviderInputFactory,
} from '../../../src/foundation/llm-provider/provider-factory.js';
import { LLMAuthError, LLMError } from '../../../src/foundation/llm-provider/errors.js';
import { API_FORMAT_TO_PI_AI_API } from '../../../src/foundation/llm-provider/catalog-strategy.js';
import { loadPiAiRuntime, resolvePiAiModel } from '../../../src/foundation/llm-provider/pi-ai-support.js';
import type { PiAiCredentialStore } from '../../../src/foundation/llm-provider/pi-ai-credentials.js';
import type {
  LLMCallOptions,
  LLMResponse,
  ProviderStreamChunk,
  ToolDefinition,
} from '../../../src/foundation/llm-provider/types.js';

type Entry = 'public' | 'internal';
type Method = 'call' | 'stream';

interface WireTool {
  type?: string;
  name?: string;
  description?: string;
  strict?: boolean;
  parameters?: unknown;
}

interface WireBody {
  model?: string;
  tools?: WireTool[];
  input?: Array<{ type?: string; tools?: WireTool[] }>;
  strict?: unknown;
}

interface CapturedCall {
  body: WireBody;
  response?: LLMResponse;
  chunks: ProviderStreamChunk[];
  error?: unknown;
}

const credentialStore: PiAiCredentialStore = {
  async read() { return undefined; },
  async list() { return []; },
  async modify() { throw new Error('offline test forbids credential writes'); },
  async delete() { throw new Error('offline test forbids credential writes'); },
};

const common = {
  api_format: 'openai-responses',
  auth_profile: 'api_key',
  api_key: 'sk-offline-probe',
} as const;

function definitions(): ToolDefinition[] {
  return [
    { name: 'read_probe', description: 'Read a path; omit claw for self.', input_schema: {
      type: 'object', properties: {
        path: { type: 'string' }, claw: { type: 'string' }, offset: { type: 'integer' },
        options: { type: 'object', properties: { limit: { type: 'integer' } } },
      }, required: ['path'],
    } },
    { name: 'ls_probe', description: 'List optionally.', input_schema: {
      type: 'object', properties: { path: { type: 'string' }, claw: { type: 'string' } },
    } },
    { name: 'schema_probe', description: 'Keep business properties.', input_schema: {
      type: 'object', properties: {
        strict: { type: 'string' }, nullable: { type: ['string', 'null'] },
        values: { type: 'array', items: { type: 'object', properties: { note: { type: 'string' } } } },
      }, additionalProperties: true,
    } },
  ];
}

function createProvider(document: Record<string, unknown>, entry: Entry) {
  const parsed = llmProviderConfigSchema.parse(document);
  return entry === 'public'
    ? createProviderInputFactory({ credentialStore }).create(toProviderInput(parsed)).provider
    : createLLMProvider(toProviderConfig(parsed), { credentialStore });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function offlineFailure(): Response {
  return Response.json({ error: { message: 'offline fixture', code: 401 } }, { status: 401 });
}

async function captureCall(
  document: Record<string, unknown>,
  entry: Entry,
  method: Method,
  tools: ToolDefinition[] | undefined,
  respond: () => Response = offlineFailure,
): Promise<CapturedCall> {
  const originalTools = structuredClone(tools);
  const bodies: WireBody[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(await new Request(input, init).json() as WireBody);
    return respond();
  });
  vi.stubGlobal('fetch', fetchMock);
  const provider = createProvider(document, entry);
  const options: LLMCallOptions = {
    messages: [{ role: 'user', content: 'probe' }],
    ...(tools === undefined ? {} : { tools }),
  };
  const chunks: ProviderStreamChunk[] = [];
  let response: LLMResponse | undefined;
  let error: unknown;
  try {
    if (method === 'call') {
      response = await provider.call(options);
    } else {
      for await (const chunk of provider.stream!(options)) chunks.push(chunk);
    }
  } catch (caught) {
    error = caught;
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(tools).toEqual(originalTools);
  const body = bodies[0];
  if (!body) throw new Error('offline fetch did not capture a request body');
  return { body, chunks, ...(response === undefined ? {} : { response }), ...(error === undefined ? {} : { error }) };
}

function declaredTools(body: WireBody): Array<{ site: string; tool: WireTool }> {
  const declarations: Array<{ site: string; tool: WireTool }> = [];
  for (const tool of body.tools ?? []) {
    if (tool.type === 'function') declarations.push({ site: 'tools', tool });
  }
  for (const item of body.input ?? []) {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') continue;
    for (const tool of item.tools ?? []) {
      if (tool.type === 'function') declarations.push({ site: `input.${item.type}.tools`, tool });
    }
  }
  return declarations;
}

function expectToolContract(body: WireBody, tools: ToolDefinition[], expectedSite: string): void {
  const declarations = declaredTools(body);
  expect(declarations).toHaveLength(tools.length);
  expect(declarations.map(declaration => declaration.site)).toEqual(Array(tools.length).fill(expectedSite));
  expect(declarations.map(declaration => declaration.tool.name).sort())
    .toEqual(tools.map(tool => tool.name).sort());
  for (const definition of tools) {
    const declaration = declarations.find(candidate => candidate.tool.name === definition.name);
    expect(declaration).toBeDefined();
    expect(declaration!.tool.description).toBe(definition.description);
    expect(Object.hasOwn(declaration!.tool, 'strict')).toBe(true);
    expect(declaration!.tool.strict).toBe(false);
    expect(declaration!.tool.parameters).toEqual(definition.input_schema);
  }
}

function expectOfflineAuthentication(error: unknown): void {
  expect(error).toBeInstanceOf(LLMAuthError);
  expect((error as Error).message).toContain('offline fixture');
}

describe('Responses function tool request contract', () => {
  const requestCases = [
    {
      name: 'custom official URL',
      document: { ...common, provider_id: 'custom:probe', model: 'uncatalogued-model', base_url: 'https://api.openai.com/v1' },
      site: 'tools',
    },
    {
      name: 'custom third-party URL',
      document: { ...common, provider_id: 'custom:probe', model: 'uncatalogued-model', base_url: 'https://gateway.invalid/v1' },
      site: 'tools',
    },
    {
      name: 'metadata-only wire identity',
      document: {
        ...common, provider_id: 'custom:probe', model: 'wire-model', base_url: 'https://api.openai.com/v1',
        catalog_provider: 'openai', catalog_model: 'gpt-4.1',
      },
      site: 'tools',
    },
    {
      name: 'catalog top-level tools',
      document: { ...common, provider_id: 'openai', model: 'gpt-4.1', base_url: 'https://api.openai.com/v1' },
      site: 'tools',
    },
    {
      name: 'catalog additional tools',
      document: { ...common, provider_id: 'openai', model: 'gpt-6.1-sol', base_url: 'https://api.openai.com/v1' },
      site: 'input.additional_tools.tools',
    },
  ];

  it.each(requestCases)('$name: public/internal call/stream emit explicit non-strict functions', async ({ document, site }) => {
    for (const entry of ['public', 'internal'] as const) {
      for (const method of ['call', 'stream'] as const) {
        const tools = definitions();
        const captured = await captureCall(document, entry, method, tools);
        expectOfflineAuthentication(captured.error);
        // Public ProviderInput deliberately has no catalog identity, so its
        // self-built gpt-6.1-sol model uses top-level tools; only the internal
        // catalog branch exercises additional_tools.
        expectToolContract(captured.body, tools, entry === 'public' ? 'tools' : site);
        expect(captured.body.model).toBe(document.model);
      }
    }
  });

  it.each([{ tools: 'absent' }, { tools: 'empty' }] as const)(
    'does not invent functions or top-level strict for $tools tools',
    async ({ tools: toolMode }) => {
      const document = {
        ...common, provider_id: 'custom:probe', model: 'uncatalogued-model', base_url: 'https://gateway.invalid/v1',
      };
      for (const entry of ['public', 'internal'] as const) {
        for (const method of ['call', 'stream'] as const) {
          const captured = await captureCall(document, entry, method, toolMode === 'absent' ? undefined : []);
          expectOfflineAuthentication(captured.error);
          expect(declaredTools(captured.body)).toEqual([]);
          expect(Object.hasOwn(captured.body, 'strict')).toBe(false);
        }
      }
    },
  );
});

describe('Responses model resolution contract', () => {
  it.each([undefined, false, true])(
    'catalog supportsStrictMode=%s becomes true without mutating catalog or config',
    async supportsStrictMode => {
      const runtime = await loadPiAiRuntime();
      const original = runtime.getBuiltinModels('openai').find(model => model.id === 'gpt-4.1');
      if (!original) throw new Error('openai/gpt-4.1 catalog fixture is missing');
      const originalSnapshot = structuredClone(original);
      const candidate = structuredClone(original);
      if (supportsStrictMode === undefined) {
        if (candidate.compat) delete (candidate.compat as Record<string, unknown>).supportsStrictMode;
      } else {
        candidate.compat = { ...candidate.compat, supportsStrictMode };
      }
      const candidateSnapshot = structuredClone(candidate);
      const config = toProviderConfig(llmProviderConfigSchema.parse({
        ...common, provider_id: 'openai', model: 'gpt-4.1', base_url: 'https://api.openai.com/v1',
      }));
      const configSnapshot = structuredClone({ ...config, catalogResolution: config.catalogResolution });
      const projectedRuntime = {
        ...runtime,
        getBuiltinModels: (provider: string) => provider === 'openai' ? [candidate] : runtime.getBuiltinModels(provider),
      };
      const resolved = resolvePiAiModel(projectedRuntime, config);
      const { compat, ...modelFacts } = resolved.model;
      const { compat: originalCompat, ...candidateFacts } = candidateSnapshot;
      expect(modelFacts).toEqual(candidateFacts);
      expect(compat).toEqual({ ...originalCompat, supportsStrictMode: true });
      expect(resolved.fromCatalog).toBe(true);
      expect(resolved.resolution).toEqual(config.catalogResolution);
      expect(candidate).toEqual(candidateSnapshot);
      expect(original).toEqual(originalSnapshot);
      expect({ ...config, catalogResolution: config.catalogResolution }).toEqual(configSnapshot);
    },
  );

  it.each(['openai', 'anthropic', 'gemini', 'azure-openai-responses', 'openai-codex-responses'] as const)(
    'does not add Responses strict capability to custom %s',
    async apiFormat => {
      const runtime = await loadPiAiRuntime();
      const config = toProviderConfig(llmProviderConfigSchema.parse({
        provider_id: 'custom:probe', api_format: apiFormat, auth_profile: 'api_key',
        api_key: 'sk-offline-probe', model: 'uncatalogued-model', base_url: 'https://gateway.invalid/v1',
      }));
      const configSnapshot = structuredClone({ ...config, catalogResolution: config.catalogResolution });
      const resolved = resolvePiAiModel(runtime, config);
      expect(resolved.model.api).toBe(API_FORMAT_TO_PI_AI_API[apiFormat]);
      expect(resolved.fromCatalog).toBe(false);
      expect(Object.hasOwn(resolved.model.compat ?? {}, 'supportsStrictMode')).toBe(false);
      expect({ ...config, catalogResolution: config.catalogResolution }).toEqual(configSnapshot);
    },
  );

  it('keeps non-Responses metadata and catalog compat unchanged', async () => {
    const runtime = await loadPiAiRuntime();
    const metadataConfig = toProviderConfig(llmProviderConfigSchema.parse({
      provider_id: 'minimax', api_format: 'anthropic', auth_profile: 'api_key', api_key: 'sk-offline-probe',
      model: 'MiniMax-M3.1-Flash', base_url: 'https://api.minimax.io/anthropic',
      catalog_provider: 'minimax', catalog_model: 'MiniMax-M3.1-Flash',
    }));
    const metadata = resolvePiAiModel(runtime, metadataConfig);
    expect(metadata.model.compat).toMatchObject({ forceAdaptiveThinking: true });
    expect(Object.hasOwn(metadata.model.compat ?? {}, 'supportsStrictMode')).toBe(false);
    expect(metadata.model.id).toBe('MiniMax-M3.1-Flash');
    expect(metadata.model.api).toBe('anthropic-messages');

    const catalogConfig = toProviderConfig(llmProviderConfigSchema.parse({
      provider_id: 'anthropic', api_format: 'anthropic', auth_profile: 'api_key', api_key: 'sk-offline-probe',
      model: 'claude-sonnet-4-6',
    }));
    const catalog = resolvePiAiModel(runtime, catalogConfig);
    expect(catalog.model.compat).toEqual(
      runtime.getBuiltinModels('anthropic').find(model => model.id === 'claude-sonnet-4-6')?.compat,
    );
    expect(Object.hasOwn(catalog.model.compat ?? {}, 'supportsStrictMode')).toBe(false);
  });

  it('applies the same contract to custom and metadata-only Responses while preserving identity', async () => {
    const runtime = await loadPiAiRuntime();
    for (const document of [
      { ...common, provider_id: 'custom:probe', model: 'uncatalogued-model', base_url: 'https://gateway.invalid/v1' },
      {
        ...common, provider_id: 'custom:probe', model: 'wire-model', base_url: 'https://api.openai.com/v1',
        catalog_provider: 'openai', catalog_model: 'gpt-4.1',
      },
    ]) {
      const config = toProviderConfig(llmProviderConfigSchema.parse(document));
      const resolved = resolvePiAiModel(runtime, config);
      expect(resolved.model.id).toBe(document.model);
      expect(resolved.model.baseUrl).toBe(document.base_url);
      expect(resolved.model.api).toBe('openai-responses');
      expect(resolved.model.compat).toMatchObject({ supportsStrictMode: true });
      expect(resolved.fromCatalog).toBe(false);
      expect(resolved.resolution.wire).toMatchObject({
        model: document.model, api: 'openai-responses', baseUrl: document.base_url,
      });
    }
  });
});

function successfulToolCall(argumentsValue: Record<string, unknown>): Response {
  const item = {
    type: 'function_call', id: 'fc_probe', call_id: 'call_probe', name: 'read_probe',
    arguments: JSON.stringify(argumentsValue), status: 'completed',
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
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('Responses function tool response contract', () => {
  const customDocument = {
    ...common, provider_id: 'custom:probe', model: 'uncatalogued-model', base_url: 'https://api.openai.com/v1',
  };

  it.each([
    { path: 'a.txt' },
    { path: 'a.txt', claw: '' },
    { path: 'a.txt', claw: null },
  ])('preserves returned arguments %j through call and stream', async argumentsValue => {
    for (const method of ['call', 'stream'] as const) {
      const tools = definitions();
      const captured = await captureCall(
        customDocument, 'public', method, tools, () => successfulToolCall(argumentsValue),
      );
      expect(captured.error).toBeUndefined();
      expectToolContract(captured.body, tools, 'tools');
      let delivered: Record<string, unknown> | undefined;
      if (method === 'call') {
        const toolUse = captured.response?.content.find(content => content.type === 'tool_use');
        expect(toolUse).toBeDefined();
        if (toolUse?.type !== 'tool_use') throw new Error('call did not return tool_use');
        delivered = toolUse.input;
        expect(captured.response?.stop_reason).toBe('tool_use');
      } else {
        const start = captured.chunks.find(chunk => chunk.type === 'tool_use_start');
        const toolUseId = start?.toolUse?.id;
        expect(toolUseId).toBeDefined();
        const partialInput = captured.chunks
          .filter(chunk => chunk.type === 'tool_use_delta' && chunk.toolUse?.id === toolUseId)
          .map(chunk => chunk.toolUse?.partialInput ?? '')
          .join('');
        delivered = JSON.parse(partialInput) as Record<string, unknown>;
        expect(captured.chunks.find(chunk => chunk.type === 'done')?.stopReason).toBe('tool_use');
      }
      expect(delivered).toEqual(argumentsValue);
      expect(Object.hasOwn(delivered!, 'claw')).toBe(Object.hasOwn(argumentsValue, 'claw'));
    }
  });

  it.each(['call', 'stream'] as const)('keeps strict:false and does not retry a rejected %s request', async method => {
    const tools = definitions();
    const captured = await captureCall(customDocument, 'public', method, tools, () => Response.json(
      { error: { message: 'strict field rejected by fixture', type: 'invalid_request_error' } },
      { status: 400 },
    ));
    expect(captured.error).toBeInstanceOf(LLMError);
    expect((captured.error as Error).message).toContain('strict field rejected by fixture');
    expectToolContract(captured.body, tools, 'tools');
  });
});
