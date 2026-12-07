import { createRequire } from 'node:module';
import { createDeepseekV41Meter } from '../../../src/foundation/llm-provider/deepseek-v41-meter.js';
import { createGlm53TextMeter } from '../../../src/foundation/llm-provider/glm53-text-meter.js';
import { createInputMeter, qualifyMeter } from '../../../src/foundation/llm-provider/input-meter.js';
import { createKimiK3TextMeter } from '../../../src/foundation/llm-provider/kimi-k3-text-meter.js';
import { createQwenTextMeter } from '../../../src/foundation/llm-provider/qwen-text-meter.js';
import type { CatalogResolution } from '../../../src/foundation/llm-provider/catalog-strategy.js';
import type {
  CompleteInput,
  InputMeasurement,
  InputMeterDescriptor,
  ModelInputMeter,
} from '../../../src/foundation/llm-provider/input-meter-types.js';
import type { ProviderConfig } from '../../../src/foundation/llm-provider/types.js';

const FAMILIES = ['deepseek', 'qwen', 'glm', 'kimi', 'unknown'] as const;
type Family = typeof FAMILIES[number];
type DirectFamily = Exclude<Family, 'unknown'>;
type Action = 'inspect' | 'measure';

const TOKENIZER_FILES = [
  'deepseek-v41.tokenizer.json',
  'qwen3.8.tokenizer.json',
  'glm53.tokenizer.json',
  'kimi-k3.tiktoken.json',
] as const;
const TOKENIZER_RUNTIMES = [
  { id: 'huggingface', suffix: '/node_modules/@huggingface/tokenizers/dist/tokenizers.cjs' },
  { id: 'tiktoken', suffix: '/node_modules/js-tiktoken/dist/lite.cjs' },
] as const;
const INPUT: CompleteInput = { messages: [{ role: 'user', content: 'hello from tokenizer demand fixture' }] };
/** Offline asset fixture only needs a short, positive provider timeout. */
const TEST_PROVIDER_TIMEOUT_MS = 1_000;
const requireModule = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);

const model = {
  id: 'fixture-wire-model', api: 'openai-completions', maxTokens: 4096, reasoning: false,
} as Parameters<typeof createInputMeter>[1];
const resolution: CatalogResolution = {
  kind: 'custom', source: 'explicit_custom', modelId: model.id,
  wire: { model: model.id }, revision: 'tokenizer-demand-catalog-v1',
  window: {
    contextWindow: 131_072, source: 'configured', providerId: 'fixture',
    modelId: model.id, revision: 'tokenizer-demand-window-v1',
  },
};

function configuredModel(family: Family): string {
  switch (family) {
    case 'deepseek': return 'deepseek-flash[1m]';
    case 'qwen': return 'qwen3.8-max';
    case 'glm': return 'glm-5.3';
    case 'kimi': return 'kimi-k3';
    case 'unknown': return 'unknown-model';
  }
}

function configFor(family: Family): ProviderConfig {
  return {
    name: 'fixture', model: configuredModel(family), apiFormat: 'openai',
    apiKey: 'offline-only', timeoutMs: TEST_PROVIDER_TIMEOUT_MS,
  };
}

function profileId(family: DirectFamily): string {
  switch (family) {
    case 'deepseek': return 'deepseek-v41-text-v1';
    case 'qwen': return 'qwen-text-v1';
    case 'glm': return 'glm-text-v1';
    case 'kimi': return 'kimi-k3-text-v1';
  }
}

function createDirectMeter(family: DirectFamily): ModelInputMeter {
  const qualification = qualifyMeter(configuredModel(family), resolution, model);
  const descriptor: Readonly<InputMeterDescriptor> = Object.freeze({
    revision: `tokenizer-demand-${family}-v1`, provider: 'fixture', model: model.id,
    configuredModel: configuredModel(family), api: String(model.api),
    contextWindow: resolution.window.contextWindow, effectiveMaxTokens: 1024,
    profile: profileId(family), method: qualification.method,
    projection: qualification.projection, assetRevision: qualification.assetRevision,
    limits: qualification.limits,
  });
  switch (family) {
    case 'deepseek': return createDeepseekV41Meter(descriptor);
    case 'qwen': return createQwenTextMeter(descriptor);
    case 'glm': return createGlm53TextMeter(descriptor);
    case 'kimi': return createKimiK3TextMeter(descriptor);
  }
}

function createMeter(family: Family): ModelInputMeter {
  return family === 'unknown'
    ? createInputMeter(configFor(family), model, {}, resolution)
    : createDirectMeter(family);
}

function cachedTokenizerAssets(): string[] {
  return Object.keys(requireModule.cache).filter(candidate => {
    const normalized = candidate.replaceAll('\\', '/');
    return TOKENIZER_FILES.some(filename => normalized.endsWith(`/tokenizers/${filename}`));
  }).sort();
}

function cachedTokenizerRuntimes(): string[] {
  const cached = Object.keys(requireModule.cache).map(candidate => candidate.replaceAll('\\', '/'));
  return TOKENIZER_RUNTIMES.filter(runtime => cached.some(candidate => candidate.endsWith(runtime.suffix)))
    .map(runtime => runtime.id);
}

function parseFamily(value: string | undefined): Family {
  if (FAMILIES.includes(value as Family)) return value as Family;
  throw new Error(`usage: tokenizer-demand-entry <${FAMILIES.join('|')}> <inspect|measure>`);
}

function parseAction(value: string | undefined): Action {
  if (value === 'inspect' || value === 'measure') return value;
  throw new Error(`usage: tokenizer-demand-entry <${FAMILIES.join('|')}> <inspect|measure>`);
}

const family = parseFamily(process.argv[2]);
const action = parseAction(process.argv[3]);
const importedAssets = cachedTokenizerAssets();
const importedRuntimes = cachedTokenizerRuntimes();
const meter = createMeter(family);
const initialAssets = cachedTokenizerAssets();
const initialRuntimes = cachedTokenizerRuntimes();
let result: InputMeasurement | null = null;
let repeated: InputMeasurement | null = null;
let afterMeasureAssets: string[] | null = null;
let afterRepeatAssets: string[] | null = null;
let afterMeasureRuntimes: string[] | null = null;
let afterRepeatRuntimes: string[] | null = null;

if (action === 'measure') {
  result = meter.measure(INPUT);
  afterMeasureAssets = cachedTokenizerAssets();
  afterMeasureRuntimes = cachedTokenizerRuntimes();
  repeated = meter.measure(INPUT);
  afterRepeatAssets = cachedTokenizerAssets();
  afterRepeatRuntimes = cachedTokenizerRuntimes();
}

console.log(JSON.stringify({
  family,
  action,
  importedAssets,
  initialAssets,
  afterMeasureAssets,
  afterRepeatAssets,
  importedRuntimes,
  initialRuntimes,
  afterMeasureRuntimes,
  afterRepeatRuntimes,
  descriptor: meter.descriptor,
  result,
  repeated,
}));
