/** Phase 2276: omitted temperature stays absent on the actual SDK request JSON. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createExplicitSetupDraft,
  makeExplicitSetupProvider,
  SETUP_PROVIDER_CATALOG,
} from '../../src/cli/setup-provider-catalog.js';
import { checkLLMConnectionFor } from '../../src/cli/llm-probe.js';
import { llmOrchestratorRuntimeConfigSchema } from '../../src/core/llm-configuration/config-schema.js';
import { resolveLLMConfig } from '../../src/core/llm-configuration/selection.js';
import type { SharedLLMInput } from '../../src/core/llm-configuration/selection.js';
import { toOrchestratorConfig } from '../../src/assembly/llm-orchestrator-config.js';
import { createLLMOrchestrator } from '../../src/foundation/llm-orchestrator/index.js';
import { llmProviderCall } from '../../src/foundation/llm-provider/index.js';

interface CapturedRequest {
  readonly path: string;
  readonly hasOwnTemperature: boolean;
  readonly temperature: unknown;
}

const requests: CapturedRequest[] = [];
const messages = [{ role: 'user' as const, content: 'Ping' }];
const factory: llmProviderCall.ProviderFactory = {
  create: input => llmProviderCall.createProviderFromInput(input),
};

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a JSON object');
  }
  return value as Record<string, unknown>;
}

async function captureUnauthorizedRequest(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const body = asRecord(await request.json());
  const url = new URL(request.url);
  const fields = url.hostname === 'generativelanguage.googleapis.com'
    ? asRecord(body.generationConfig)
    : body;
  requests.push({
    path: url.pathname,
    hasOwnTemperature: Object.hasOwn(fields, 'temperature'),
    temperature: fields.temperature,
  });
  return Response.json({
    error: { message: 'Offline fixture', status: 'UNAUTHENTICATED', code: 401 },
  }, { status: 401 });
}

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal('fetch', captureUnauthorizedRequest);
});

afterEach(() => vi.unstubAllGlobals());

function candidate(doc: SharedLLMInput['primary']) {
  return resolveLLMConfig({
    llm: llmOrchestratorRuntimeConfigSchema.parse({
      primary: doc,
      retry_attempts: 1,
      retry_delay_ms: 0,
    }),
  });
}

function expectOnlyRequestTemperature(expected: number | undefined): void {
  expect(requests).toHaveLength(1);
  const request = requests[0];
  if (!request) throw new Error('expected one captured request');
  expect(request.hasOwnTemperature, request.path).toBe(expected !== undefined);
  expect(request.temperature, request.path).toBe(expected);
}

const SETUP_METHODS = SETUP_PROVIDER_CATALOG.filter(choice => choice.id !== 'other');
const PROTOCOLS = [
  { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-haiku-4-5' },
  { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
  { protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
  {
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
  },
] as const;
type ProtocolSpec = (typeof PROTOCOLS)[number];

function providerDocument(
  spec: ProtocolSpec,
  configured?: number,
): SharedLLMInput['primary'] {
  return {
    provider_id: `custom:${spec.protocol}`,
    api_format: spec.protocol,
    base_url: spec.baseUrl,
    model: spec.model,
    auth_profile: 'api_key',
    api_key: 'synthetic-fixture-key',
    ...(configured === undefined ? {} : { temperature: configured }),
  };
}

const TEMPERATURE_CASES = [
  { label: 'absent', configured: undefined, perCall: undefined, expected: undefined },
  { label: 'configured-0.7', configured: 0.7, perCall: undefined, expected: 0.7 },
  { label: 'configured-0.6-overridden-by-0', configured: 0.6, perCall: 0, expected: 0 },
] as const;
const ORCHESTRATOR_CASES = (['call', 'stream'] as const).flatMap(method =>
  TEMPERATURE_CASES.map(values => ({ method, ...values })),
);

describe('setup provider candidate probes', () => {
  it.each(SETUP_METHODS)('$id leaves temperature out of drafts, defaults, and request JSON', async choice => {
    const draft = createExplicitSetupDraft(choice, {
      model: choice.defaultModel!,
      apiKey: 'synthetic-fixture-key',
    });
    expect(draft).not.toHaveProperty('temperature');
    const doc = makeExplicitSetupProvider(draft);
    expect(doc).not.toHaveProperty('temperature');
    const resolved = candidate(doc);
    expect(resolved.primary.callDefaults).not.toHaveProperty('temperature');

    // Candidate probes deliberately do not forward candidate callDefaults.
    const probe = await checkLLMConnectionFor(resolved.primary.input);
    expect(probe.ok).toBe(false);
    expectOnlyRequestTemperature(undefined);
  });
});

describe.each(PROTOCOLS)('$protocol orchestrator actual SDK wire', spec => {
  it.each(ORCHESTRATOR_CASES)('$method / $label', async testCase => {
    const resolved = candidate(providerDocument(spec, testCase.configured));
    expect(Object.hasOwn(resolved.primary.callDefaults, 'temperature'))
      .toBe(testCase.configured !== undefined);
    expect(resolved.primary.callDefaults.temperature).toBe(testCase.configured);
    const orchestrator = createLLMOrchestrator(toOrchestratorConfig(resolved, {
      lifecycle: { mode: 'ephemeral' },
      providerFactory: factory,
      events: { emit() {} },
    }));
    const options: llmProviderCall.LLMCallOptions = {
      messages,
      ...(testCase.perCall === undefined ? {} : { temperature: testCase.perCall }),
    };

    try {
      if (testCase.method === 'call') {
        await expect(orchestrator.call(options)).rejects.toThrow();
      } else {
        await expect((async () => {
          for await (const chunk of orchestrator.stream(options)) void chunk;
        })()).rejects.toThrow();
      }
    } finally {
      await orchestrator.close();
    }
    expectOnlyRequestTemperature(testCase.expected);
  });
});

describe('direct provider calls without callDefaults', () => {
  it.each(PROTOCOLS)('$protocol leaves temperature out of request JSON', async spec => {
    const resolved = candidate(providerDocument(spec));
    const { provider } = llmProviderCall.createProviderFromInput(resolved.primary.input);
    await expect(provider.call({ messages })).rejects.toThrow();
    expectOnlyRequestTemperature(undefined);
  });
});
