/** @module L1.LLMProvider.KimiK3TextMeter */
import type { Tiktoken } from 'js-tiktoken/lite';
import provenance from './tokenizers/kimi-k3.provenance.json' with { type: 'json' };
import { loadKimiBpe, loadTiktoken } from './tokenizer-resource.js';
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

export const KIMI_K3_TEXT_METHOD = 'kimi-k3-text' as const;
export const KIMI_K3_TEXT_ASSET_REVISION = [
  `${provenance.source.repository}:tiktoken.model:${provenance.source.modelSha256}`,
  `asset-sha256:${provenance.conversion.assetSha256}`,
  `conversion:${provenance.conversion.version}`,
].join(':');
/** Legacy descriptor field: this meter performs no final-wire projection. */
export const KIMI_K3_TEXT_PROJECTION_REVISION = 'estimate-only:no-final-wire-projection' as const;
export const KIMI_K3_TEXT_PROFILE_ID = 'kimi-k3-text-v1' as const;

const CONTROL_TOKENS = ['<|open|>', '<|close|>', '<|sep|>', '<|end_of_msg|>'] as const;
type KimiK3Encoder = Pick<Tiktoken, 'encode'>;
type KimiK3EncoderFactory = () => KimiK3Encoder;

const TEXT_ESTIMATE_REASON = 'context_trim_only:kimi_k3_text' as const;

class KimiK3TextEstimateUnsupported extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'KimiK3TextEstimateUnsupported';
  }
}

function stableReason(error: unknown): string {
  if (error instanceof KimiK3TextEstimateUnsupported
    || error instanceof CommonInputProjectionUnsupported
    || error instanceof TextSourceCounterUnsupported) {
    return error.reason;
  }
  return `encoding_failed:${error instanceof Error ? error.name : 'UnknownError'}`;
}

function defaultEncoderFactory(): KimiK3Encoder {
  const TiktokenConstructor = loadTiktoken();
  return new TiktokenConstructor(loadKimiBpe());
}

/** Local common-input estimate; never a provider usage or final-wire count. */
export function createKimiK3TextMeter(
  descriptor: Readonly<InputMeterDescriptor>,
  encoderFactory: KimiK3EncoderFactory = defaultEncoderFactory,
  options?: { readonly cache?: InputTextCacheOptions },
): ModelInputMeter {
  const asset = acquireInputMeterAsset<KimiK3Encoder>(
    descriptor.profile,
    KIMI_K3_TEXT_ASSET_REVISION,
    `${COMMON_INPUT_PROJECTION_REVISION}+${TEXT_COUNTER_REVISION}`,
    encoderFactory,
    options?.cache,
  );
  let assetError: unknown;

  function getEncoder(): KimiK3Encoder {
    if (assetError !== undefined) throw new KimiK3TextEstimateUnsupported('asset_initialization_failed');
    if (!asset.encoder) {
      try {
        const candidate = encoderFactory();
        for (const token of CONTROL_TOKENS) {
          if (candidate.encode(token, [token], []).length !== 1) {
            throw new Error(`Invalid K3 control token: ${token}`);
          }
        }
        asset.encoder = candidate;
      } catch (error) {
        // silent: retained as meter-local state and exposed as typed unavailable on every measure.
        assetError = error;
        throw new KimiK3TextEstimateUnsupported('asset_initialization_failed');
      }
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
            text => activeEncoder.encode(text, [], [...CONTROL_TOKENS]).length,
            CONTROL_TOKENS,
            asset.textCache,
          );
          if (!Number.isSafeInteger(tokens)) throw new TextSourceCounterUnsupported('token_count_overflow');
        }
        return {
          kind: 'estimated',
          method: KIMI_K3_TEXT_METHOD,
          tokens,
          reason: TEXT_ESTIMATE_REASON,
        };
      } catch (error) {
        // silent: unsupported input and local asset/encoding failures become typed unavailable.
        return {
          kind: 'unavailable',
          reason: `kimi_k3_text_estimate_unavailable:${stableReason(error)}`,
        };
      }
    },
  };
}

/** Model-family membership is resolved centrally from the model name alone. */
export const kimiK3TextInputProfile = Object.freeze({
  id: KIMI_K3_TEXT_PROFILE_ID,
  family: 'kimi' as const,
  descriptor(): MeterQualification {
    return {
      kind: 'estimated',
      method: KIMI_K3_TEXT_METHOD,
      projection: KIMI_K3_TEXT_PROJECTION_REVISION,
      assetRevision: KIMI_K3_TEXT_ASSET_REVISION,
      reason: TEXT_ESTIMATE_REASON,
      limits: Object.freeze({ supportedTools: 'declared' }),
    };
  },
  create(descriptor: Readonly<InputMeterDescriptor>): ModelInputMeter {
    return createKimiK3TextMeter(descriptor);
  },
});
