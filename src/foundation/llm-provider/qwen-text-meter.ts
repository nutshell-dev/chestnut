/** @module L1.LLMProvider.QwenTextMeter */
import type { Tokenizer } from '@huggingface/tokenizers';
import { loadHuggingfaceTokenizer, loadQwenSpec } from './tokenizer-resource.js';
import type {
  CompleteInput,
  InputMeasurement,
  InputMeterDescriptor,
  MeterQualification,
  ModelInputMeter,
} from './input-meter-types.js';
import { COMMON_INPUT_PROJECTION_REVISION, commonInputTextSources, CommonInputProjectionUnsupported } from './common-input-projection.js';
import { countTextSource, TEXT_COUNTER_REVISION, TextSourceCounterUnsupported } from './text-source-counter.js';
import { acquireInputMeterAsset, type InputTextCacheOptions } from './input-meter-asset.js';

export const QWEN3_8_TEXT_METHOD = 'qwen3.8-text' as const;
export const QWEN3_8_TEXT_ASSET_REVISION =
  'Qwen/Qwen3.8-27B:tokenizer.json:0997f410c57a1f4e53b09e4be8f4a172d90edd9564368fb0847030937229b9f3' as const;
/** Legacy descriptor field: this meter performs no final-wire projection. */
export const QWEN3_8_TEXT_PROJECTION_REVISION = 'estimate-only:no-final-wire-projection' as const;
export const QWEN3_8_TEXT_PROFILE_ID = 'qwen-text-v1' as const;

const PROJECTION_CONTROLS = ['<|im_start|>', '<|im_end|>'] as const;
const PROJECTION_CONTROL_IDS: Readonly<Record<string, number>> = Object.freeze({
  '<|im_start|>': 248045,
  '<|im_end|>': 248046,
});
type QwenTextEncoder = Pick<InstanceType<typeof Tokenizer>, 'encode'>;
type QwenTextEncoderFactory = () => QwenTextEncoder;

const TEXT_ESTIMATE_REASON = 'context_trim_only:qwen_text' as const;

class QwenTextEstimateUnsupported extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'QwenTextEstimateUnsupported';
  }
}

function stableReason(error: unknown): string {
  if (error instanceof QwenTextEstimateUnsupported
    || error instanceof CommonInputProjectionUnsupported
    || error instanceof TextSourceCounterUnsupported) {
    return error.reason;
  }
  return `encoding_failed:${error instanceof Error ? error.name : 'UnknownError'}`;
}

function defaultEncoderFactory(): QwenTextEncoder {
  // Added tokens are disabled so their textual spellings are never wire syntax.
  const TokenizerConstructor = loadHuggingfaceTokenizer();
  return new TokenizerConstructor({ ...loadQwenSpec(), added_tokens: [] }, {});
}

/** Local common-input estimate; never a provider usage or final-wire count. */
export function createQwenTextMeter(
  descriptor: Readonly<InputMeterDescriptor>,
  encoderFactory: QwenTextEncoderFactory = defaultEncoderFactory,
  options?: { readonly cache?: InputTextCacheOptions },
): ModelInputMeter {
  const asset = acquireInputMeterAsset<QwenTextEncoder>(
    descriptor.profile,
    QWEN3_8_TEXT_ASSET_REVISION,
    `${COMMON_INPUT_PROJECTION_REVISION}+${TEXT_COUNTER_REVISION}`,
    encoderFactory,
    options?.cache,
  );
  let assetError: unknown;
  let plainTextConflicts: readonly string[] | undefined;

  function getEncoder(): QwenTextEncoder {
    if (assetError !== undefined) throw new QwenTextEstimateUnsupported('asset_initialization_failed');
    try {
      if (plainTextConflicts === undefined || !asset.encoder) {
        const tokenizerSpec = loadQwenSpec();
        plainTextConflicts ??= Object.freeze(tokenizerSpec.added_tokens.map(token => token.content));
        if (!asset.encoder) {
          for (const token of PROJECTION_CONTROLS) {
            const added = tokenizerSpec.added_tokens.find(candidate => candidate.content === token);
            if (added?.id !== PROJECTION_CONTROL_IDS[token] || !added.special) {
              throw new Error(`Invalid Qwen control token: ${token}`);
            }
          }
          asset.encoder = encoderFactory();
        }
      }
    } catch (error) {
      // silent: retained as meter-local state and exposed as typed unavailable on every measure.
      assetError = error;
      throw new QwenTextEstimateUnsupported('asset_initialization_failed');
    }
    return asset.encoder;
  }

  return {
    descriptor,
    capability: { kind: 'complete_only' },
    measure(input: CompleteInput): InputMeasurement {
      try {
        const activeEncoder = getEncoder();
        let tokens = 0;
        for (const source of commonInputTextSources(input)) {
          tokens += countTextSource(
            source,
            text => activeEncoder.encode(text, { add_special_tokens: false }).ids.length,
            plainTextConflicts ?? [],
            asset.textCache,
          );
          if (!Number.isSafeInteger(tokens)) throw new TextSourceCounterUnsupported('token_count_overflow');
        }
        return {
          kind: 'estimated',
          method: QWEN3_8_TEXT_METHOD,
          tokens,
          reason: TEXT_ESTIMATE_REASON,
        };
      } catch (error) {
        // silent: unsupported input and local asset/encoding failures become typed unavailable.
        return {
          kind: 'unavailable',
          reason: `qwen_text_estimate_unavailable:${stableReason(error)}`,
        };
      }
    },
  };
}

/** Model-family membership is resolved centrally from the model name alone. */
export const qwenTextInputProfile = Object.freeze({
  id: QWEN3_8_TEXT_PROFILE_ID,
  family: 'qwen' as const,
  descriptor(): MeterQualification {
    return {
      kind: 'estimated',
      method: QWEN3_8_TEXT_METHOD,
      projection: QWEN3_8_TEXT_PROJECTION_REVISION,
      assetRevision: QWEN3_8_TEXT_ASSET_REVISION,
      reason: TEXT_ESTIMATE_REASON,
      limits: Object.freeze({ supportedTools: 'declared' }),
    };
  },
  create(descriptor: Readonly<InputMeterDescriptor>): ModelInputMeter {
    return createQwenTextMeter(descriptor);
  },
});
