/** Explicit legacy-document migration capability; never used by the canonical runtime catalog. */
export { PRESETS, resolvePreset, presetAuthProfile, presetRequiresBaseUrl } from '../presets.js';
export type { ApiFormat } from '../api-format.js';
export {
  resolveLegacyCatalogDefaults,
  resolveLegacyPresetConnection,
} from '../legacy-connection-defaults.js';
export type {
  LegacyCatalogDefaults,
  LegacyPresetConnection,
} from '../legacy-connection-defaults.js';
export { resolveThinkingDefaults } from '../thinking-defaults.js';
export type { ResolvedThinkingDefaults } from '../thinking-defaults.js';
