/** @module L1.LLMProvider.InputMeter */
import type * as PiAi from '@earendil-works/pi-ai';
import { sha256Hex } from '../node-utils/index.js';
import type { ProviderCallDefaults, ProviderConfig, ProviderWireMessage, ToolDefinition } from './types.js';
import type {
  InputMeterDescriptor,
  InputMeasurement,
  MessageAdditiveInputCounter,
  MeterQualification,
  ModelInputMeter,
} from './input-meter-types.js';
import {
  estimateMessagesTokens,
  estimateTextTokens,
  estimateToolsTokens,
  LEGACY_CL100K_ASSET_REVISION,
  LEGACY_CL100K_METHOD,
  LEGACY_CL100K_UNSUPPORTED_REASON,
} from './token-estimator.js';
import type { CatalogResolution } from './catalog-strategy.js';
import {
  COMMON_INPUT_PROJECTION_REVISION,
  commonFixedTextSources,
  commonInputTextSources,
  commonMessageTextSources,
} from './common-input-projection.js';
import { CommonInputProjectionUnsupported } from './input-projection-error.js';
import { TEXT_COUNTER_REVISION } from './text-source-counter.js';
import { deepseekV41InputProfile } from './deepseek-input-profile.js';
import { kimiK3TextInputProfile } from './kimi-k3-text-meter.js';
import { glm53TextInputProfile } from './glm53-text-meter.js';
import { qwenTextInputProfile } from './qwen-text-meter.js';
import {
  MODEL_FAMILY_RESOLVER_REVISION,
  resolveModelFamily,
  type InputModelFamily,
} from './model-family-resolver.js';
export type { CompleteInput, InputMeterDescriptor, InputMeasurement, InputMeasurementCapability, MeterQualification, ModelInputMeter } from './input-meter-types.js';

interface InputMeterProfile {
  readonly id: string;
  readonly family: InputModelFamily;
  readonly descriptor: () => MeterQualification;
  readonly create: (descriptor: Readonly<InputMeterDescriptor>) => ModelInputMeter;
}

const INPUT_METER_PROFILES = [
  deepseekV41InputProfile,
  kimiK3TextInputProfile,
  glm53TextInputProfile,
  qwenTextInputProfile,
] as const satisfies readonly InputMeterProfile[];

function matchingProfile(configuredModel: string): InputMeterProfile | undefined {
  const family = resolveModelFamily(configuredModel);
  return INPUT_METER_PROFILES.find(profile => profile.family === family);
}

/** Stable audit reason with resolved identity; no credentials or request content are included. */
function unsupportedMeterReason(
  resolution: CatalogResolution,
  model: PiAi.Model<PiAi.Api>,
): string {
  return `${LEGACY_CL100K_UNSUPPORTED_REASON}:catalog=${resolution.kind};provider=${resolution.providerId ?? 'unresolved'};model=${resolution.modelId};wireModel=${model.id};api=${String(model.api)}`;
}

function legacyQualification(
  resolution: CatalogResolution,
  model: PiAi.Model<PiAi.Api>,
): MeterQualification {
  return {
    kind: 'estimated',
    method: LEGACY_CL100K_METHOD,
    projection: 'estimate-only:no-final-wire-projection',
    assetRevision: LEGACY_CL100K_ASSET_REVISION,
    reason: unsupportedMeterReason(resolution, model),
    limits: Object.freeze({ supportedTools: 'declared' }),
  };
}

function consumeTextSources(sources: Iterable<Iterable<string>>): void {
  for (const source of sources) for (const _fragment of source) void _fragment;
}

function legacyMeasurementUnavailable(error: unknown): InputMeasurement {
  return {
    kind: 'unavailable',
    reason: `legacy_cl100k_estimate_unavailable:${error instanceof CommonInputProjectionUnsupported
      ? error.reason : error instanceof Error ? error.name : 'UnknownError'}`,
  };
}

function measureLegacy(
  qualification: MeterQualification,
  estimate: () => number,
): InputMeasurement {
  try {
    return {
      kind: 'estimated',
      method: LEGACY_CL100K_METHOD,
      reason: qualification.reason ?? LEGACY_CL100K_UNSUPPORTED_REASON,
      tokens: estimate(),
    };
  } catch (error) {
    // silent: local cl100k initialization/encoding failures become typed unavailable.
    return legacyMeasurementUnavailable(error);
  }
}

/** Select a local estimator by model family; request wire facts never qualify it. */
export function qualifyMeter(
  configuredModel: string,
  resolution: CatalogResolution,
  model: PiAi.Model<PiAi.Api>,
): MeterQualification {
  return matchingProfile(configuredModel)?.descriptor()
    ?? legacyQualification(resolution, model);
}

/** Descriptor facts remain auditable but do not participate in family selection. */
export function createInputMeter(
  config: ProviderConfig,
  model: PiAi.Model<PiAi.Api>,
  effective: Pick<PiAi.SimpleStreamOptions, 'maxTokens' | 'temperature' | 'reasoning' | 'thinkingBudgets'>,
  resolution: CatalogResolution,
  callDefaults?: ProviderCallDefaults,
): ModelInputMeter {
  const effectiveOptions = Object.freeze({
    ...effective,
    ...(effective.thinkingBudgets && { thinkingBudgets: Object.freeze({ ...effective.thinkingBudgets }) }),
  });
  const meterProfile = matchingProfile(config.model);
  const qualification = meterProfile?.descriptor() ?? legacyQualification(resolution, model);
  const profile = meterProfile?.id ?? 'legacy-cl100k-v2';
  const { method, projection, assetRevision, limits } = qualification;
  const effectiveMaxTokens = effectiveOptions.maxTokens ?? model.maxTokens;
  const descriptor: Readonly<InputMeterDescriptor> = Object.freeze({
    provider: resolution.providerId ?? config.name,
    providerLabel: config.name,
    model: model.id,
    configuredModel: config.model,
    api: String(model.api),
    contextWindow: resolution.window.contextWindow,
    windowResolution: resolution.window,
    ...((callDefaults?.maxTokens ?? config.maxTokens) !== undefined && {
      explicitMaxTokens: callDefaults?.maxTokens ?? config.maxTokens,
    }),
    effectiveMaxTokens,
    profile,
    method,
    projection,
    assetRevision,
    limits,
    revision: sha256Hex(JSON.stringify({
      profile, method, projection, assetRevision, limits, effectiveMaxTokens,
      commonInputProjection: COMMON_INPUT_PROJECTION_REVISION,
      textCounter: TEXT_COUNTER_REVISION,
      resolver: MODEL_FAMILY_RESOLVER_REVISION,
      sdk: 'pi-ai-1.4.0', provider: resolution.providerId ?? config.name,
      model: model.id, configuredModel: config.model, api: model.api,
      window: resolution.window, maxTokens: model.maxTokens,
      catalog: { kind: resolution.kind, source: resolution.source, revision: resolution.revision,
        providerId: resolution.providerId, modelId: resolution.modelId },
      reasoning: model.reasoning, compat: model.compat, thinkingLevelMap: model.thinkingLevelMap,
      dropThinkingBlocks: (callDefaults?.dropThinkingBlocks ?? config.dropThinkingBlocks) === true,
      effective: effectiveOptions,
    })),
  });
  if (meterProfile) return meterProfile.create(descriptor);
  const capability: MessageAdditiveInputCounter = {
    kind: 'message_additive',
    measureFixed(input) {
      return measureLegacy(qualification, () => {
        consumeTextSources(commonFixedTextSources(input));
        return estimateTextTokens(input.system ?? '')
          + estimateToolsTokens(input.tools as ToolDefinition[] ?? []);
      });
    },
    measureMessage(message) {
      return measureLegacy(qualification, () => {
        consumeTextSources(commonMessageTextSources(message));
        return estimateMessagesTokens([message as ProviderWireMessage]);
      });
    },
  };
  return {
    descriptor,
    capability,
    measure(input) {
      try {
        consumeTextSources(commonInputTextSources(input));
      } catch (error) {
        // silent: unsupported common-input projection remains typed unavailable.
        return legacyMeasurementUnavailable(error);
      }
      const fixed = capability.measureFixed(input);
      if (fixed.kind === 'unavailable') return fixed;
      let tokens = fixed.tokens;
      for (const message of input.messages) {
        const measurement = capability.measureMessage(message);
        if (measurement.kind === 'unavailable') return measurement;
        tokens += measurement.tokens;
      }
      if (!Number.isSafeInteger(tokens)) {
        return { kind: 'unavailable', reason: 'legacy_cl100k_estimate_unavailable:token_count_overflow' };
      }
      return {
        kind: 'estimated',
        method: LEGACY_CL100K_METHOD,
        reason: qualification.reason ?? LEGACY_CL100K_UNSUPPORTED_REASON,
        tokens,
      };
    },
  };
}
