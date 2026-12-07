/** @module L1.LLMProvider.DeepseekV41Meter */
import type { Tokenizer } from '@huggingface/tokenizers';
import provenance from './tokenizers/provenance.json' with { type: 'json' };
import { loadDeepseekSpec, loadHuggingfaceTokenizer } from './tokenizer-resource.js';
import type {
  CompleteInput,
  InputMeasurement,
  InputMeterDescriptor,
  ModelInputMeter,
} from './input-meter-types.js';
import { COMMON_INPUT_PROJECTION_REVISION, commonInputTextSegments, CommonInputProjectionUnsupported } from './common-input-projection.js';
import { acquireInputMeterAsset } from './input-meter-asset.js';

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

function unsupported(reason: string): never {
  throw new DeepseekV41EstimateUnsupported(reason);
}

/** Measure common input content without reconstructing a provider chat template. */
const textSegments = commonInputTextSegments;

function makePlainTokenizer(): InstanceType<typeof Tokenizer> {
  const TokenizerConstructor = loadHuggingfaceTokenizer();
  const plain = { ...loadDeepseekSpec(), added_tokens: [] };
  return new TokenizerConstructor(plain, {});
}

function stableReason(error: unknown): string {
  if (error instanceof DeepseekV41EstimateUnsupported || error instanceof CommonInputProjectionUnsupported) {
    return error.reason;
  }
  return `encoding_failed:${error instanceof Error ? error.name : 'UnknownError'}`;
}

export function createDeepseekV41Meter(
  descriptor: Readonly<InputMeterDescriptor>,
  tokenizerFactory: () => InstanceType<typeof Tokenizer> = makePlainTokenizer,
): ModelInputMeter {
  const asset = acquireInputMeterAsset(
    descriptor.profile,
    DEEPSEEK_V41_ASSET_REVISION,
    COMMON_INPUT_PROJECTION_REVISION,
    tokenizerFactory,
  );
  let assetError: unknown;
  let plainTextConflicts: readonly string[] | undefined;
  const getTokenizer = (): InstanceType<typeof Tokenizer> => {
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
  const countPlain = (text: string): number => {
    const activeTokenizer = getTokenizer();
    if (!text) return 0;
    // Successful writes below prove this exact text passed validation with the same asset.
    const hit = asset.textCache.read(text);
    if (hit !== undefined) return hit;
    const conflict = plainTextConflicts?.find(token => text.includes(token));
    if (conflict) unsupported(`control_token_in_text:${conflict}`);
    const count = activeTokenizer.encode(text, { add_special_tokens: false }).ids.length;
    asset.textCache.write(text, count);
    return count;
  };
  return {
    descriptor,
    capability: { kind: 'complete_only' },
    measure(input: CompleteInput): InputMeasurement {
      try {
        countPlain('');
        const tokens = textSegments(input).reduce((sum, text) => sum + countPlain(text), 0);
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
