/** @module L1.LLMProvider.Glm53TextMeter */
import type { Tokenizer } from '@huggingface/tokenizers';
import { loadGlmSpec, loadHuggingfaceTokenizer } from './tokenizer-resource.js';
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

export const GLM53_TEXT_METHOD = 'glm5.3-text' as const;
export const GLM53_TEXT_ASSET_REVISION =
  'zai-org/GLM-5.3:tokenizer.json:19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d' as const;
/** Legacy descriptor field: this meter performs no final-wire projection. */
export const GLM53_TEXT_PROJECTION_REVISION = 'estimate-only:no-final-wire-projection' as const;
export const GLM53_TEXT_PROFILE_ID = 'glm-text-v1' as const;

const PROJECTION_CONTROLS = ['[gMASK]', '<sop>', '<|system|>', '<|user|>', '<|assistant|>'] as const;
const PROJECTION_CONTROL_IDS: Readonly<Record<string, number>> = Object.freeze({
  '[gMASK]': 154822,
  '<sop>': 154824,
  '<|system|>': 154826,
  '<|user|>': 154827,
  '<|assistant|>': 154828,
});
type Glm53TextEncoder = Pick<InstanceType<typeof Tokenizer>, 'encode'>;
type Glm53TextEncoderFactory = () => Glm53TextEncoder;

const TEXT_ESTIMATE_REASON = 'context_trim_only:glm53_text' as const;

class Glm53TextEstimateUnsupported extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'Glm53TextEstimateUnsupported';
  }
}

function stableReason(error: unknown): string {
  if (error instanceof Glm53TextEstimateUnsupported
    || error instanceof CommonInputProjectionUnsupported
    || error instanceof TextSourceCounterUnsupported) {
    return error.reason;
  }
  return `encoding_failed:${error instanceof Error ? error.name : 'UnknownError'}`;
}

function defaultEncoderFactory(): Glm53TextEncoder {
  // Added tokens are disabled so their textual spellings are never wire syntax.
  const TokenizerConstructor = loadHuggingfaceTokenizer();
  return new TokenizerConstructor({ ...loadGlmSpec(), added_tokens: [] }, {});
}

/** Local common-input estimate; never a provider usage or final-wire count. */
export function createGlm53TextMeter(
  descriptor: Readonly<InputMeterDescriptor>,
  encoderFactory: Glm53TextEncoderFactory = defaultEncoderFactory,
  options?: { readonly cache?: InputTextCacheOptions },
): ModelInputMeter {
  const asset = acquireInputMeterAsset<Glm53TextEncoder>(
    descriptor.profile,
    GLM53_TEXT_ASSET_REVISION,
    `${COMMON_INPUT_PROJECTION_REVISION}+${TEXT_COUNTER_REVISION}`,
    encoderFactory,
    options?.cache,
  );
  let assetError: unknown;
  let plainTextConflicts: readonly string[] | undefined;

  function getEncoder(): Glm53TextEncoder {
    if (assetError !== undefined) throw new Glm53TextEstimateUnsupported('asset_initialization_failed');
    try {
      if (plainTextConflicts === undefined || !asset.encoder) {
        const tokenizerSpec = loadGlmSpec();
        plainTextConflicts ??= Object.freeze(tokenizerSpec.added_tokens.map(token => token.content));
        if (!asset.encoder) {
          for (const token of PROJECTION_CONTROLS) {
            const added = tokenizerSpec.added_tokens.find(candidate => candidate.content === token);
            if (added?.id !== PROJECTION_CONTROL_IDS[token] || !added.special) {
              throw new Error(`Invalid Glm53 control token: ${token}`);
            }
          }
          asset.encoder = encoderFactory();
        }
      }
    } catch (error) {
      // silent: retained as meter-local state and exposed as typed unavailable on every measure.
      assetError = error;
      throw new Glm53TextEstimateUnsupported('asset_initialization_failed');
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
          method: GLM53_TEXT_METHOD,
          tokens,
          reason: TEXT_ESTIMATE_REASON,
        };
      } catch (error) {
        // silent: unsupported input and local asset/encoding failures become typed unavailable.
        return {
          kind: 'unavailable',
          reason: `glm53_text_estimate_unavailable:${stableReason(error)}`,
        };
      }
    },
  };
}



/** Model-family membership is resolved centrally from the model name alone. */
export const glm53TextInputProfile = Object.freeze({
  id: GLM53_TEXT_PROFILE_ID,
  family: 'glm' as const,
  descriptor(): MeterQualification {
    return {
      kind: 'estimated',
      method: GLM53_TEXT_METHOD,
      projection: GLM53_TEXT_PROJECTION_REVISION,
      assetRevision: GLM53_TEXT_ASSET_REVISION,
      reason: TEXT_ESTIMATE_REASON,
      limits: Object.freeze({ supportedTools: 'declared' }),
    };
  },
  create(descriptor: Readonly<InputMeterDescriptor>): ModelInputMeter {
    return createGlm53TextMeter(descriptor);
  },
});
