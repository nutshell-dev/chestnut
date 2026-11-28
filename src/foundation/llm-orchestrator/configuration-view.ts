/** Internal immutable configuration views and their secret-safe projections. */
import type { llmProviderCall } from '../llm-provider/index.js';
type LLMProvider = llmProviderCall.LLMProvider;
type ProviderHandle = llmProviderCall.ProviderHandle;
type ProviderInput = llmProviderCall.ProviderInput;
type ProviderCallDefaults = llmProviderCall.ProviderCallDefaults;
import type { ConfiguredProviderCandidate, LLMCallOptions } from './types.js';
import type { EffectiveCallParameter, EffectiveCandidate, EffectivePolicy } from './instance-state.js';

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

/** The complete admission-time execution contract; never re-derived after Facade await. */
export type InvocationCompletionOutcome = 'completed' | 'interrupted' | 'failed';

export type BoundInvocation = Readonly<{
  invocationId: string;
  attemptId: string;
  view: ConfigurationView;
  effective: EffectivePolicy;
  admission: Readonly<{ probeOnly: boolean; allowBreakerProbe: boolean }>;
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

export function projectCallDefaults(defaults: ProviderCallDefaults): ProviderCallDefaults {
  const source = defaults as Readonly<Record<string, unknown>>;
  const projection: Record<string, unknown> = {};
  for (const key of CALL_DEFAULT_KEYS) {
    if (source[key] !== undefined) projection[key] = cloneConfigurationData(source[key]);
  }
  return Object.freeze(projection) as ProviderCallDefaults;
}

function explicit<T>(value: T | undefined): EffectiveCallParameter<T> {
  return value === undefined
    ? { kind: 'l1_default', reason: 'not_explicitly_provided' }
    : { kind: 'explicit', value };
}

/** Capture all L2-owned scalar policy before the first await or user observation. */
export function createEffectivePolicy(
  view: ConfigurationView,
  options: LLMCallOptions,
  probeOnly: boolean,
): EffectivePolicy {
  const candidates: EffectiveCandidate[] = view.candidates.map(candidate => Object.freeze({
    providerId: candidate.providerId,
    operationalIdentity: candidate.operationalIdentity,
    ordinal: candidate.ordinal,
    role: candidate.role,
    name: candidate.name,
    model: candidate.model,
    callDefaults: projectCallDefaults(candidate.callDefaults),
    baseTimeoutMs: candidate.baseTimeoutMs,
    overrides: Object.freeze({
      temperature: explicit(options.temperature),
      maxTokens: explicit(options.maxTokens),
      model: explicit(options.model),
      timeoutMs: explicit(options.timeoutMs),
    }),
  }));
  return Object.freeze({
    maxAttempts: probeOnly ? 1 : view.policy.maxAttempts,
    retryDelayMs: view.policy.retryDelayMs,
    candidates: Object.freeze(candidates) as unknown as EffectiveCandidate[],
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.hardTimeoutMs !== undefined ? { hardTimeoutMs: options.hardTimeoutMs } : {}),
    ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
    ...(options.streamIdleProbeTimeoutMs !== undefined
      ? { streamIdleProbeTimeoutMs: options.streamIdleProbeTimeoutMs } : {}),
  });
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
