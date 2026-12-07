import { beforeEach, describe, expect, it, vi } from 'vitest';

const resources = vi.hoisted(() => ({
  loadDeepseekSpec: vi.fn(() => ({
    added_tokens: [{ content: '<think>', id: 1, special: true }],
  })),
  loadQwenSpec: vi.fn(() => ({
    added_tokens: [
      { content: '<|im_start|>', id: 248045, special: true },
      { content: '<|im_end|>', id: 248046, special: true },
    ],
  })),
  loadGlmSpec: vi.fn(() => ({
    added_tokens: [
      { content: '[gMASK]', id: 154822, special: true },
      { content: '<sop>', id: 154824, special: true },
      { content: '<|system|>', id: 154826, special: true },
      { content: '<|user|>', id: 154827, special: true },
      { content: '<|assistant|>', id: 154828, special: true },
    ],
  })),
  loadKimiBpe: vi.fn(() => ({ bpe_ranks: '', special_tokens: {}, pat_str: '' })),
  loadHuggingfaceTokenizer: vi.fn(() => class {
    encode(text: string): { ids: number[] } {
      return { ids: Array.from(text, (_, index) => index) };
    }
  }),
  loadTiktoken: vi.fn(() => class {
    encode(text: string): number[] {
      return text.startsWith('<|') ? [1] : Array.from(text, (_, index) => index);
    }
  }),
}));

vi.mock('../../../src/foundation/llm-provider/tokenizer-resource.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/foundation/llm-provider/tokenizer-resource.js')>();
  return { ...actual, ...resources };
});

import { createDeepseekV41Meter } from '../../../src/foundation/llm-provider/deepseek-v41-meter.js';
import { createGlm53TextMeter } from '../../../src/foundation/llm-provider/glm53-text-meter.js';
import { createInputMeter, qualifyMeter } from '../../../src/foundation/llm-provider/input-meter.js';
import { createKimiK3TextMeter } from '../../../src/foundation/llm-provider/kimi-k3-text-meter.js';
import { createQwenTextMeter } from '../../../src/foundation/llm-provider/qwen-text-meter.js';
import type { CatalogResolution } from '../../../src/foundation/llm-provider/catalog-strategy.js';
import type { InputMeterDescriptor } from '../../../src/foundation/llm-provider/input-meter-types.js';
import type { ProviderConfig } from '../../../src/foundation/llm-provider/types.js';

const FAMILIES = [
  {
    family: 'deepseek', configuredModel: 'deepseek-flash[1m]',
    specLoader: 'loadDeepseekSpec', runtimeLoader: 'loadHuggingfaceTokenizer',
    unavailablePrefix: 'deepseek_v41_text_estimate_unavailable',
  },
  {
    family: 'qwen', configuredModel: 'qwen3.8-max',
    specLoader: 'loadQwenSpec', runtimeLoader: 'loadHuggingfaceTokenizer',
    unavailablePrefix: 'qwen_text_estimate_unavailable',
  },
  {
    family: 'glm', configuredModel: 'glm-5.3',
    specLoader: 'loadGlmSpec', runtimeLoader: 'loadHuggingfaceTokenizer',
    unavailablePrefix: 'glm53_text_estimate_unavailable',
  },
  {
    family: 'kimi', configuredModel: 'kimi-k3',
    specLoader: 'loadKimiBpe', runtimeLoader: 'loadTiktoken',
    unavailablePrefix: 'kimi_k3_text_estimate_unavailable',
  },
] as const;

type Family = typeof FAMILIES[number];
type HuggingfaceFamily = Extract<Family, { family: 'qwen' | 'glm' }>;
type LoaderName = keyof typeof resources;
const HF_CONTROL_FAMILIES = FAMILIES.filter(
  (family): family is HuggingfaceFamily => family.family === 'qwen' || family.family === 'glm',
);

const model = {
  id: 'fixture-wire-model', api: 'openai-completions', maxTokens: 4096, reasoning: false,
} as Parameters<typeof createInputMeter>[1];
const resolution: CatalogResolution = {
  kind: 'custom', source: 'explicit_custom', modelId: model.id,
  wire: { model: model.id }, revision: 'tokenizer-resource-catalog-v1',
  window: {
    contextWindow: 131_072, source: 'configured', providerId: 'fixture',
    modelId: model.id, revision: 'tokenizer-resource-window-v1',
  },
};
const INPUT = { messages: [{ role: 'user' as const, content: 'hello' }] };
/** Offline asset fixture only needs a short, positive provider timeout. */
const TEST_PROVIDER_TIMEOUT_MS = 1_000;
const loaderCallsAtImport = loaderCalls();

function loaderCalls(): Record<LoaderName, number> {
  return Object.fromEntries(
    Object.entries(resources).map(([name, loader]) => [name, loader.mock.calls.length]),
  ) as Record<LoaderName, number>;
}

function configFor(family: Family): ProviderConfig {
  return {
    name: 'fixture', model: family.configuredModel, apiFormat: 'openai',
    apiKey: 'offline-only', timeoutMs: TEST_PROVIDER_TIMEOUT_MS,
  };
}

function descriptorFor(family: Family, profile: string): InputMeterDescriptor {
  const qualification = qualifyMeter(family.configuredModel, resolution, model);
  return {
    revision: `tokenizer-resource-${profile}`, provider: 'fixture', model: model.id,
    configuredModel: family.configuredModel, api: String(model.api),
    contextWindow: resolution.window.contextWindow, effectiveMaxTokens: 1024,
    profile, method: qualification.method, projection: qualification.projection,
    assetRevision: qualification.assetRevision, limits: qualification.limits,
  };
}

function createFamilyMeter(family: Family, descriptor: Readonly<InputMeterDescriptor>) {
  switch (family.family) {
    case 'deepseek': return createDeepseekV41Meter(descriptor);
    case 'qwen': return createQwenTextMeter(descriptor);
    case 'glm': return createGlm53TextMeter(descriptor);
    case 'kimi': return createKimiK3TextMeter(descriptor);
  }
}

function expectSelectedLoaders(family: Family): void {
  for (const name of Object.keys(resources) as LoaderName[]) {
    if (name === family.specLoader) {
      expect(resources[name], name).toHaveBeenCalled();
    } else if (name === family.runtimeLoader) {
      expect(resources[name], name).toHaveBeenCalledTimes(1);
    } else {
      expect(resources[name], name).not.toHaveBeenCalled();
    }
  }
}

beforeEach(() => {
  for (const loader of Object.values(resources)) loader.mockClear();
});

describe('tokenizer resource activation', () => {
  it('does not invoke a loader while importing, qualifying, or creating any family', () => {
    expect(loaderCallsAtImport).toEqual(Object.fromEntries(
      Object.keys(resources).map(name => [name, 0]),
    ));
    for (const family of FAMILIES) {
      const qualification = qualifyMeter(family.configuredModel, resolution, model);
      const meter = createInputMeter(configFor(family), model, {}, resolution);
      expect(meter.descriptor.assetRevision).toBe(qualification.assetRevision);
      expect(meter.descriptor.method).toBe(qualification.method);
      expect(meter.descriptor.revision).not.toBe('');
    }
    expect(loaderCalls()).toEqual(loaderCallsAtImport);
  });

  it.each(FAMILIES)('loads only $family on first measure and reuses it on repeat', family => {
    const qualification = qualifyMeter(family.configuredModel, resolution, model);
    const meter = createInputMeter(configFor(family), model, {}, resolution);
    expect(loaderCalls()).toEqual(loaderCallsAtImport);

    const first = meter.measure(INPUT);
    expect(first).toMatchObject({ kind: 'estimated', method: qualification.method });
    expect(first.kind === 'estimated' ? first.tokens : 0).toBeGreaterThan(0);
    expect(meter.descriptor.assetRevision).toBe(qualification.assetRevision);
    expectSelectedLoaders(family);

    const callsAfterFirst = loaderCalls();
    expect(meter.measure(INPUT)).toEqual(first);
    expect(loaderCalls()).toEqual(callsAfterFirst);
  });

  for (const family of HF_CONTROL_FAMILIES) {
    it(`keeps ${family.family} control ID validation inside asset initialization`, () => {
      resources[family.specLoader].mockImplementationOnce(() => ({ added_tokens: [] }));
      const meter = createFamilyMeter(
        family,
        descriptorFor(family, `invalid-control-${family.family}`),
      );

      expect(meter.measure(INPUT)).toEqual({
        kind: 'unavailable',
        reason: `${family.unavailablePrefix}:asset_initialization_failed`,
      });
      expect(resources[family.runtimeLoader]).not.toHaveBeenCalled();
    });
  }

  it.each(FAMILIES)('keeps $family asset failure stably unavailable instead of zero', family => {
    resources[family.specLoader].mockImplementationOnce(() => {
      throw new Error('missing test tokenizer asset');
    });
    const meter = createFamilyMeter(
      family,
      descriptorFor(family, `asset-failure-${family.family}`),
    );
    expect(loaderCalls()).toEqual(loaderCallsAtImport);

    const first = meter.measure(INPUT);
    expect(first).toEqual({
      kind: 'unavailable',
      reason: `${family.unavailablePrefix}:asset_initialization_failed`,
    });
    expect(first).not.toHaveProperty('tokens');
    const callsAfterFirst = loaderCalls();
    expect(meter.measure(INPUT)).toEqual(first);
    expect(loaderCalls()).toEqual(callsAfterFirst);
  });
});
