/**
 * Phase 2332 Step B: request-scoped call defaults must drive both the SDK model
 * capability projection and input-meter revision without shared-handle leakage.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLLMProvider,
  createProviderFromInput,
} from '../../../src/foundation/llm-provider/provider-factory.js';
import {
  resolveInternalConnection,
  toInternalProviderConfig,
  type ProviderInput,
} from '../../../src/foundation/llm-provider/provider-connection.js';
import type {
  AuditSink,
  ProviderCallDefaults,
} from '../../../src/foundation/llm-provider/types.js';
import {
  evidenceResponse,
  type EvidenceProtocol,
} from '../../helpers/response-evidence-wire.js';

const audit: AuditSink = { write: () => undefined };

interface WireBody {
  reasoning?: { effort?: string };
  reasoning_effort?: string;
  thinking?: { type?: string };
  input?: Array<{
    content?: Array<{ text?: string }>;
  }>;
}

function fakeInput(protocol: EvidenceProtocol = 'openai-responses'): ProviderInput {
  return {
    baseUrl: 'https://p2332.invalid/v1',
    model: 'p2332-custom-model',
    protocol,
    authentication: { kind: 'api_key', value: 'p2332-synthetic-key' },
  };
}

function captureRequests(): WireBody[] {
  const bodies: WireBody[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const protocol = String(_input).includes('anthropic') ? 'anthropic' : undefined;
    bodies.push(JSON.parse(String(init?.body)) as WireBody);
    return evidenceResponse(protocol ?? 'openai-responses', 'text', 'ok');
  }));
  return bodies;
}

function markerOf(body: WireBody): string | undefined {
  return body.input?.at(-1)?.content?.[0]?.text;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Phase 2332 request model capabilities', () => {
  it.each([
    ['openai-responses', 'high'],
    ['openai', 'high'],
    ['anthropic', 'high'],
    ['openai-responses', 'max'],
  ] as const)('B01: %s callDefaults reasoningEffort=%s reaches the real SDK request', async (protocol, effort) => {
    const bodies: WireBody[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as WireBody);
      return evidenceResponse(protocol, 'text', 'ok');
    }));
    const { provider } = createProviderFromInput(fakeInput(protocol), { auditLog: audit });

    await provider.call({
      messages: [{ role: 'user', content: 'test' }],
      callDefaults: { reasoningEffort: effort, thinkingBudgetTokens: 4096 },
    });

    expect(bodies).toHaveLength(1);
    if (protocol === 'openai-responses') expect(bodies[0]!.reasoning?.effort).toBe('high');
    if (protocol === 'openai') expect(bodies[0]!.reasoning_effort).toBe('high');
    if (protocol === 'anthropic') expect(bodies[0]!.thinking?.type).toBe('enabled');
  });

  it('B02: sequential and concurrent calls on one handle retain request-scoped capabilities', async () => {
    const bodies = captureRequests();
    const { provider } = createProviderFromInput(fakeInput(), { auditLog: audit });
    const call = (marker: string, callDefaults: ProviderCallDefaults) => provider.call({
      messages: [{ role: 'user', content: marker }],
      callDefaults,
    });

    await call('first-on', { reasoningEffort: 'high' });
    await call('second-off', {});
    await Promise.all([
      call('parallel-on', { reasoningEffort: 'high' }),
      call('parallel-off', {}),
    ]);

    const flags = Object.fromEntries(bodies.map(body => [
      markerOf(body), body.reasoning?.effort ?? 'absent',
    ]));
    expect(flags).toEqual({
      'first-on': 'high',
      'second-off': 'absent',
      'parallel-on': 'high',
      'parallel-off': 'absent',
    });
  });

  it('B03: meter revision and identity match the equivalent effective legacy configuration', async () => {
    const input = fakeInput();
    const defaults: ProviderCallDefaults = { reasoningEffort: 'high' };
    const base = toInternalProviderConfig(resolveInternalConnection(input));
    const modern = createProviderFromInput(input, { auditLog: audit }).provider;
    const legacy = createLLMProvider({ ...base, ...defaults, auditLog: audit });

    const actual = await modern.prepareInputMeter({ callDefaults: defaults });
    const expected = await legacy.prepareInputMeter();

    expect(actual.descriptor.revision).toBe(expected.descriptor.revision);
    expect(actual.descriptor).toMatchObject({
      provider: expected.descriptor.provider,
      model: expected.descriptor.model,
      api: expected.descriptor.api,
      contextWindow: expected.descriptor.contextWindow,
      windowResolution: expected.descriptor.windowResolution,
    });
  });

  it('B04: omitted defaults preserve legacy reasoning while explicit empty defaults disable it', async () => {
    const bodies = captureRequests();
    const base = toInternalProviderConfig(resolveInternalConnection(fakeInput()));
    const provider = createLLMProvider({ ...base, reasoningEffort: 'high', auditLog: audit });

    await provider.call({ messages: [{ role: 'user', content: 'legacy' }] });
    await provider.call({
      messages: [{ role: 'user', content: 'explicit empty' }],
      callDefaults: {},
    });

    expect(bodies[0]!.reasoning?.effort).toBe('high');
    expect(bodies[1]!.reasoning).toBeUndefined();
  });
});
