/** Internal immutable configuration views and their secret-safe projections. */
import type { llmProviderCall } from '../llm-provider/index.js';
type LLMProvider = llmProviderCall.LLMProvider;
type ProviderHandle = llmProviderCall.ProviderHandle;
type ProviderInput = llmProviderCall.ProviderInput;
type ProviderCallDefaults = llmProviderCall.ProviderCallDefaults;
import type { ConfiguredProviderCandidate } from './types.js';

export type BoundCandidate = Readonly<{
  providerId: string;
  operationalIdentity: string;
  ordinal: number;
  role: 'primary' | 'fallback';
  name: string;
  model: string;
  adapter: LLMProvider;
  input: ProviderInput;
  callDefaults: ProviderCallDefaults;
  baseTimeoutMs: number;
}>;

export type ConfigurationView = Readonly<{
  viewId: string;
  generation: number;
  candidates: readonly BoundCandidate[];
  policy: Readonly<{ maxAttempts: number; retryDelayMs: number }>;
}>;

export type PreparedView = Readonly<{
  baseViewId: string;
  view: ConfigurationView;
  createdHandles: readonly ProviderHandle[];
}>;

export type RecordedCandidate = Readonly<{
  providerId: string;
  operationalIdentity: string;
  ordinal: number;
  role: 'primary' | 'fallback';
  name: string;
  model: string;
  callDefaults: ProviderCallDefaults;
  baseTimeoutMs: number;
}>;

export type RecordedView = Readonly<{
  viewId: string;
  generation: number;
  createdAtMs: number;
  candidates: readonly RecordedCandidate[];
  maxAttempts: number;
  retryDelayMs: number;
}>;

function isPlainData(value: object): boolean {
  if (Array.isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

/** Clone and freeze only module-owned plain data; runtime objects keep their identity. */
export function cloneConfigurationData<T>(value: T): T {
  if (value === null || typeof value !== 'object' || !isPlainData(value)) return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map(entry => cloneConfigurationData(entry))) as T;
  }
  const clone: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    clone[key] = cloneConfigurationData(entry);
  }
  return Object.freeze(clone) as T;
}

export function cloneConfiguredCandidate(candidate: ConfiguredProviderCandidate): ConfiguredProviderCandidate {
  return Object.freeze({
    ...(candidate.entryId !== undefined ? { entryId: candidate.entryId } : {}),
    input: cloneConfigurationData(candidate.input),
    callDefaults: cloneConfigurationData(candidate.callDefaults),
    ...(candidate.displayName !== undefined ? { displayName: candidate.displayName } : {}),
  });
}

export function createConfigurationView(
  viewId: string,
  generation: number,
  candidates: readonly BoundCandidate[],
  policy: Readonly<{ maxAttempts: number; retryDelayMs: number }>,
): ConfigurationView {
  return Object.freeze({
    viewId,
    generation,
    candidates: Object.freeze(candidates.map(candidate => Object.freeze(candidate))),
    policy: Object.freeze({ ...policy }),
  });
}

const CALL_DEFAULT_KEYS = [
  'temperature',
  'maxTokens',
  'timeoutMs',
  'thinking',
  'thinkingMode',
  'thinkingEffort',
  'thinkingBudgetTokens',
  'reasoningEffort',
  'dropThinkingBlocks',
] as const;

function projectCallDefaults(defaults: ProviderCallDefaults): ProviderCallDefaults {
  const source = defaults as Readonly<Record<string, unknown>>;
  const projection: Record<string, unknown> = {};
  for (const key of CALL_DEFAULT_KEYS) {
    if (source[key] !== undefined) projection[key] = cloneConfigurationData(source[key]);
  }
  return Object.freeze(projection) as ProviderCallDefaults;
}

/** Persistence whitelist: never emit adapters, raw inputs, authentication or headers. */
export function projectConfigurationView(view: ConfigurationView, createdAtMs: number): RecordedView {
  return Object.freeze({
    viewId: view.viewId,
    generation: view.generation,
    createdAtMs,
    candidates: Object.freeze(view.candidates.map(candidate => Object.freeze({
      providerId: candidate.providerId,
      operationalIdentity: candidate.operationalIdentity,
      ordinal: candidate.ordinal,
      role: candidate.role,
      name: candidate.name,
      model: candidate.model,
      callDefaults: projectCallDefaults(candidate.callDefaults),
      baseTimeoutMs: candidate.baseTimeoutMs,
    }))),
    maxAttempts: view.policy.maxAttempts,
    retryDelayMs: view.policy.retryDelayMs,
  });
}
