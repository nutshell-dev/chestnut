/** Legacy-document connection defaults; kept separate from normal setup selection. */
import type { ApiFormat, AuthProfile } from './api-format.js';
import {
  catalogModelKnown,
  catalogProviderEntry,
  deriveCatalogAuthProfile,
  isCatalogProvider,
} from './catalog-strategy.js';
import { resolveOpenAICompatibleProtocol } from './openai-connection-policy.js';
import { resolvePreset } from './presets.js';

export interface LegacyPresetConnection {
  readonly kind: 'metadata_only' | 'catalog_model' | 'custom';
  readonly providerId: string;
  readonly apiFormat: ApiFormat | undefined;
  readonly catalogProvider?: string | undefined;
  readonly catalogModel?: string | undefined;
}

export interface LegacyCatalogDefaults {
  readonly authProfile: AuthProfile;
  readonly protocolCount: number;
  readonly apiFormat: ApiFormat | undefined;
}

/** Resolve legacy preset identity/protocol without weakening L4's document validation. */
export function resolveLegacyPresetConnection(
  presetId: string,
  model: string,
): LegacyPresetConnection {
  const preset = resolvePreset(presetId);
  if (preset.catalogProvider || preset.catalogModel) {
    return {
      kind: 'metadata_only',
      providerId: preset.piAiProvider ?? preset.id,
      apiFormat: preset.apiFormat,
      catalogProvider: preset.catalogProvider,
      catalogModel: preset.catalogModel,
    };
  }
  if (preset.id === 'openai' || preset.id === 'grok') {
    const selection = resolveOpenAICompatibleProtocol(
      preset.id === 'openai' ? 'openai' : 'xai',
      model,
    );
    return {
      kind: selection.providerId === 'openai' || selection.providerId === 'xai'
        ? 'catalog_model'
        : 'custom',
      ...selection,
    };
  }
  if (preset.piAiProvider && catalogModelKnown(preset.piAiProvider, model)) {
    return {
      kind: 'catalog_model',
      providerId: preset.piAiProvider,
      apiFormat: preset.catalogApiFormat ?? preset.apiFormat,
    };
  }
  return {
    kind: 'custom',
    providerId: `custom:${preset.id}`,
    apiFormat: preset.apiFormat,
  };
}

/** Supply legacy catalog defaults only when the provider inventory has a unique protocol. */
export function resolveLegacyCatalogDefaults(providerId: string): LegacyCatalogDefaults | undefined {
  if (!isCatalogProvider(providerId)) return undefined;
  const apis = catalogProviderEntry(providerId).apis;
  return {
    authProfile: deriveCatalogAuthProfile(providerId),
    protocolCount: apis.length,
    apiFormat: apis.length === 1 ? apis[0] as ApiFormat : undefined,
  };
}
