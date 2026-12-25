/** @module L1.LLMProvider.DeepseekV41Meter */
import provenance from './tokenizers/provenance.json' with { type: 'json' };
import { loadDeepseekSpec, loadHuggingfaceTokenizer } from './tokenizer-resource.js';
import type {
  CompleteInput,
  InputMeasurement,
  InputMeterDescriptor,
  ModelInputMeter,
} from './input-meter-types.js';
import { COMMON_INPUT_PROJECTION_REVISION, commonInputTextSources, CommonInputProjectionUnsupported } from './common-input-projection.js';
import { countTextSource, TEXT_COUNTER_REVISION, TextSourceCounterUnsupported } from './text-source-counter.js';
import { acquireInputMeterAsset, type InputTextCacheOptions } from './input-meter-asset.js';

export interface DeepseekTextTokenizer {
  encode(
    text: string,
    options?: { readonly add_special_tokens?: boolean },
  ): { readonly ids: readonly unknown[] };
}

export const DEEPSEEK_V41_TEXT_METHOD = 'deepseek-v41-text' as const;
export const DEEPSEEK_V41_ASSET_REVISION = [
  `deepseek-recipe@${provenance.recipe}`,
  provenance.commit,
  `tokenizer-sha256:${provenance.tokenizerSha256}`,
  `hf-tokenizers@${provenance.hfTokenizer}`,
].join('+');

class DeepseekV41EstimateUnsupported extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'DeepseekV41EstimateUnsupported';
  }
}

function makePlainTokenizer(): DeepseekTextTokenizer {
  const TokenizerConstructor = loadHuggingfaceTokenizer();
  const plain = { ...loadDeepseekSpec(), added_tokens: [] };
  return new TokenizerConstructor(plain, {});
}

function stableReason(error: unknown): string {
  if (error instanceof DeepseekV41EstimateUnsupported
    || error instanceof CommonInputProjectionUnsupported
    || error instanceof TextSourceCounterUnsupported) {
    return error.reason;
  }
  return `encoding_failed:${error instanceof Error ? error.name : 'UnknownError'}`;
}

export function createDeepseekV41Meter(
  descriptor: Readonly<InputMeterDescriptor>,
  tokenizerFactory: () => DeepseekTextTokenizer = makePlainTokenizer,
  options?: { readonly cache?: InputTextCacheOptions },
): ModelInputMeter {
  const asset = acquireInputMeterAsset(
    descriptor.profile,
    DEEPSEEK_V41_ASSET_REVISION,
    `${COMMON_INPUT_PROJECTION_REVISION}+${TEXT_COUNTER_REVISION}`,
    tokenizerFactory,
    options?.cache,
  );
  let assetError: unknown;
  let plainTextConflicts: readonly string[] | undefined;
  const getTokenizer = (): DeepseekTextTokenizer => {
    if (assetError !== undefined) throw new DeepseekV41EstimateUnsupported('asset_initialization_failed');
    try {
      plainTextConflicts ??= Object.freeze(loadDeepseekSpec().added_tokens.map(token => token.content));
      if (!asset.encoder) asset.encoder = tokenizerFactory();
    } catch (error) {
      // silent: retained as stable typed unavailable on every measurement.
      assetError = error;
      throw new DeepseekV41EstimateUnsupported('asset_initialization_failed');
    }
    return asset.encoder;
  };
  return {
    descriptor,
    capability: { kind: 'complete_only' },
    measure(input: CompleteInput): InputMeasurement {
      try {
        const activeTokenizer = getTokenizer();
        let tokens = 0;
        for (const source of commonInputTextSources(input)) {
          tokens += countTextSource(
            source,
            text => activeTokenizer.encode(text, { add_special_tokens: false }).ids.length,
            plainTextConflicts ?? [],
            asset.textCache,
          );
          if (!Number.isSafeInteger(tokens)) throw new TextSourceCounterUnsupported('token_count_overflow');
        }
        return {
          kind: 'estimated',
          tokens,
          method: DEEPSEEK_V41_TEXT_METHOD,
          reason: 'context_trim_only:deepseek_v41_text',
        };
      } catch (error) {
        // silent: unsupported input and local asset/encoding failures become typed unavailable.
        return {
          kind: 'unavailable',
          reason: `deepseek_v41_text_estimate_unavailable:${stableReason(error)}`,
        };
      }
    },
  };
}
