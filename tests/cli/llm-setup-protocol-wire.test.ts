/** Phase 2277: setup protocol ownership and actual OpenAI-compatible SDK paths. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getChestnutRoot } from '../helpers/instance-root.js';

import {
  createExplicitSetupDraft,
  findSetupProvider,
  makeExplicitSetupDraft,
  makeExplicitSetupProvider,
} from '../../src/cli/setup-provider-catalog.js';
import { checkLLMConnectionFor } from '../../src/cli/llm-probe.js';
import {
  createLLMConfigurationDocumentStore,
  executeLLMSetupAttempt,
} from '../../src/core/llm-configuration/index.js';
import {
  makeLLMSetupWorkflowProbe,
  recheckLLMSetupIdentity,
} from '../../src/cli/setup-provider-probe.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { llmProviderCall, llmProviderConfigContract } from '../../src/foundation/llm-provider/index.js';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../utils/temp.js';

interface CapturedRequest {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

const requests: CapturedRequest[] = [];
const key = 'synthetic-fixture-key';
let root: string;

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a JSON object');
  }
  return value as Record<string, unknown>;
}

async function unauthorized(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  requests.push({ path: new URL(request.url).pathname, body: asRecord(await request.json()) });
  return Response.json({
    error: { message: 'Offline fixture', status: 'UNAUTHENTICATED', code: 401 },
  }, { status: 401 });
}

beforeEach(() => {
  requests.length = 0;
  root = createTrackedTempDirSync('chestnut-phase2277-wire-');
  vi.stubEnv('CHESTNUT_ROOT', root);
  vi.stubEnv('PHASE2277_WIRE_KEY', key);
  vi.stubGlobal('fetch', unauthorized);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  cleanupTempDirSync(root);
});

function fixedProvider(id: 'openai' | 'grok', model: string, baseUrl?: string) {
  return makeExplicitSetupProvider(createExplicitSetupDraft(findSetupProvider(id)!, {
    model,
    apiKey: key,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  }));
}

async function expectWire(
  document: ReturnType<typeof makeExplicitSetupProvider>,
  expected: { providerId: string; protocol: string; path: string },
): Promise<void> {
  const input = llmProviderConfigContract.toProviderInput(document);
  expect(document.provider_id).toBe(expected.providerId);
  expect(input.protocol).toBe(expected.protocol);
  const result = await checkLLMConnectionFor(input);
  expect(result.ok).toBe(false);
  expect(requests.map(request => request.path)).toEqual([expected.path]);
  requests.length = 0;
}

describe('OpenAI-compatible setup protocol wire compatibility', () => {
  it.each([
    { id: 'openai', model: 'gpt-4o', providerId: 'openai', protocol: 'openai-responses', path: '/v1/responses' },
    { id: 'openai', model: 'gpt-6.2-sol', providerId: 'custom:openai', protocol: 'openai-responses', path: '/v1/responses' },
    { id: 'grok', model: 'grok-4', providerId: 'custom:grok', protocol: 'openai', path: '/v1/chat/completions' },
    { id: 'grok', model: 'grok-4.7', providerId: 'xai', protocol: 'openai-responses', path: '/v1/responses' },
  ] as const)('$id / $model keeps identity and actual path', async testCase => {
    await expectWire(fixedProvider(testCase.id, testCase.model), testCase);
  });

  it('re-resolves the final provider after a fixed OpenAI draft model edit', async () => {
    const choice = findSetupProvider('openai')!;
    const original = createExplicitSetupDraft(choice, { model: 'gpt-4o', apiKey: key });
    await expectWire(makeExplicitSetupProvider({ ...original, model: 'gpt-6.2-sol' }), {
      providerId: 'custom:openai', protocol: 'openai-responses', path: '/v1/responses',
    });
  });

  it('xAI keeps Chat Completions even when its override uses the OpenAI host', async () => {
    await expectWire(fixedProvider('grok', 'grok-4', 'https://api.openai.com/v1'), {
      providerId: 'custom:grok', protocol: 'openai', path: '/v1/chat/completions',
    });
  });

  it.each(['gpt-4o', 'gpt-6.2-sol'])('proxy override %s retains legacy directory behavior', async model => {
    await expectWire(fixedProvider('openai', model, 'https://api.openai.com.proxy.example.test/v1'), {
      providerId: model === 'gpt-4o' ? 'openai' : 'custom:openai',
      protocol: model === 'gpt-4o' ? 'openai-responses' : 'openai',
      path: model === 'gpt-4o' ? '/v1/responses' : '/v1/chat/completions',
    });
  });

  it.each([
    { baseUrl: 'https://api.openai.com/v1', protocol: 'openai-responses', path: '/v1/responses' },
    { baseUrl: 'https://api.openai.com/v1/', protocol: 'openai-responses', path: '/v1/responses' },
    { baseUrl: 'https://api.openai.com:443/v1', protocol: 'openai-responses', path: '/v1/responses' },
    { baseUrl: 'http://api.openai.com/v1', protocol: 'openai', path: '/v1/chat/completions' },
    { baseUrl: 'https://api.openai.com:444/v1', protocol: 'openai', path: '/v1/chat/completions' },
    { baseUrl: 'https://api.openai.com.example.test/v1', protocol: 'openai', path: '/v1/chat/completions' },
    { baseUrl: 'https://api.openai.com/v1beta', protocol: 'openai', path: '/v1beta/chat/completions' },
    { baseUrl: 'https://user@api.openai.com/v1', protocol: 'openai', path: undefined },
    { baseUrl: 'https://api.openai.com/v1?fixture=1', protocol: 'openai', path: undefined },
    { baseUrl: 'https://api.openai.com/v1#fixture', protocol: 'openai', path: undefined },
  ] as const)('unknown model at $baseUrl uses the scoped official default', async testCase => {
    const document = fixedProvider('openai', 'gpt-6.2-sol', testCase.baseUrl);
    expect(document).toMatchObject({ provider_id: 'custom:openai', api_format: testCase.protocol });
    // Credentials/query/fragment are policy-only edge cases; SDKs may reject or
    // normalize those URLs before fetch, so only well-formed endpoints go on wire.
    if (testCase.path === undefined) return;
    await expectWire(document, {
      providerId: 'custom:openai', protocol: testCase.protocol, path: testCase.path,
    });
  });

  it.each([
    { apiFormat: 'openai', path: '/v1/chat/completions' },
    { apiFormat: 'openai-completions', path: '/v1/chat/completions' },
    { apiFormat: 'openai-responses', path: '/v1/responses' },
  ] as const)('Other preserves explicit $apiFormat at the official host', async testCase => {
    const document = makeExplicitSetupProvider(createExplicitSetupDraft(findSetupProvider('other')!, {
      model: 'gpt-6.2-sol', apiKey: key, apiFormat: testCase.apiFormat, baseUrl: 'https://api.openai.com/v1',
    }));
    await expectWire(document, {
      providerId: `custom:${testCase.apiFormat}`,
      protocol: testCase.apiFormat,
      path: testCase.path,
    });
  });
});

describe('setup commit protocol consistency', () => {
  it('uses Responses for an unknown official OpenAI model through probe, recheck and persistence', async () => {
    const trace: string[] = [];
    const item = {
      id: 'msg_fixture', type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'OK', annotations: [] }],
    };
    const frames = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'OK' },
      { type: 'response.output_item.done', output_index: 0, item },
      {
        type: 'response.completed',
        response: {
          id: 'resp_fixture', status: 'completed', model: 'gpt-6.2-sol', output: [item],
          usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
        },
      },
    ];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      trace.push(new URL(request.url).pathname);
      return new Response(
        frames.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const deps = { fsFactory: (baseDir: string) => createNoFsyncFileSystem(baseDir), get chestnutRoot(): string { return getChestnutRoot(); } };
    const store = createLLMConfigurationDocumentStore(deps);
    const probe = makeLLMSetupWorkflowProbe(deps);
    const draft = makeExplicitSetupDraft(createExplicitSetupDraft(findSetupProvider('openai')!, {
      apiKey: '${PHASE2277_WIRE_KEY}', model: 'gpt-6.2-sol',
    }), { label: 'main' });
    const outcome = await executeLLMSetupAttempt({
      store,
      probe: async (candidate, context) => {
        trace.push(`probe:${candidate.provider.api_format}`);
        return probe(candidate, context);
      },
      recheckIdentity: async (candidate, verified) => {
        trace.push(`recheck:${candidate.provider.api_format}`);
        return recheckLLMSetupIdentity(deps, candidate, verified);
      },
    }, draft, { kind: 'initialize' });

    expect(outcome.kind).toBe('committed');
    trace.push(`persisted:${store.read().primary.api_format}`);
    expect(trace).toEqual([
      'probe:openai-responses', '/v1/responses',
      'recheck:openai-responses', 'persisted:openai-responses',
    ]);
    expect(store.read().primary).toMatchObject({ provider_id: 'custom:openai', model: 'gpt-6.2-sol' });
  });
});

describe('official OpenAI Responses tool request', () => {
  it('sends an unknown model and function tool through the final fixed-setup document', async () => {
    const document = fixedProvider('openai', 'gpt-6.2-sol');
    expect(document).toMatchObject({ provider_id: 'custom:openai', api_format: 'openai-responses' });
    const input = llmProviderConfigContract.toProviderInput(document);
    const { provider } = llmProviderCall.createProviderFromInput(input);

    await expect(provider.call({
      messages: [{ role: 'user', content: 'Lookup' }],
      tools: [{
        name: 'lookup', description: 'Read fixture',
        input_schema: { type: 'object', properties: {} },
      }],
    })).rejects.toThrow();

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.path).toBe('/v1/responses');
    expect(request.body.model).toBe('gpt-6.2-sol');
    expect(request.body.tools).toEqual([expect.objectContaining({ type: 'function', name: 'lookup' })]);
    expect(request.body).not.toHaveProperty('temperature');
  });
});
