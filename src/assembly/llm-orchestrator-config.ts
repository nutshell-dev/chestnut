/**
 * @module L6.Assembly.LLMOrchestratorConfig
 *
 * L4 resolved configuration 到 L2 runtime config 的唯一结构映射。
 */
import type {
  LLMDurableConfigSnapshot,
  LLMResolvedConfiguration,
} from '../core/llm-configuration/index.js';
import type {
  RuntimeConfigApplication,
  RuntimeConfigApplicationPort,
} from '../core/runtime/index.js';
import type {
  DurableCandidateConfig,
  DurableOrchestratorConfig,
  LLMEventSink,
  LLMInstanceLifecycle,
  LLMOrchestratorConfig,
} from '../foundation/llm-orchestrator/index.js';
import type { llmProviderCall } from '../foundation/llm-provider/index.js';
type ProviderFactory = llmProviderCall.ProviderFactory;

export interface OrchestratorAssemblyDeps {
  readonly events: LLMEventSink;
  readonly providerFactory: ProviderFactory;
  readonly lifecycle: LLMInstanceLifecycle;
}

export type DurableOrchestratorAssemblyDeps = Omit<OrchestratorAssemblyDeps, 'lifecycle'> & {
  readonly lifecycle: Extract<LLMInstanceLifecycle, { mode: 'durable' }>;
};

/** Only the durable snapshot mapper in this module can mint a production application. */
class AssembledConfigApplication implements RuntimeConfigApplication {
  readonly #state: RuntimeConfigApplication;

  private constructor(state: RuntimeConfigApplication) {
    this.#state = state;
    Object.freeze(this);
  }

  static fromSnapshot(
    snapshot: LLMDurableConfigSnapshot,
    deps: DurableOrchestratorAssemblyDeps,
  ): AssembledConfigApplication {
    return new AssembledConfigApplication(Object.freeze({
      config: mapDurableCandidates(snapshot.config, deps),
      savedRevision: snapshot.savedRevision,
      applyIdentity: Object.freeze({ kind: 'apply', value: snapshot.applyIdentity }),
      operationalIdentity: Object.freeze({ kind: 'operational', value: snapshot.operationalIdentity }),
    }));
  }

  get config(): RuntimeConfigApplication['config'] { return this.#state.config; }
  get savedRevision(): string { return this.#state.savedRevision; }
  get applyIdentity(): RuntimeConfigApplication['applyIdentity'] { return this.#state.applyIdentity; }
  get operationalIdentity(): RuntimeConfigApplication['operationalIdentity'] { return this.#state.operationalIdentity; }
}

export type { AssembledConfigApplication };

/** The production Assembly handoff retains the private mapper brand through initial and load. */
export type AssembledConfigApplicationPort = RuntimeConfigApplicationPort & Readonly<{
  initial: AssembledConfigApplication;
  load: () => Promise<AssembledConfigApplication>;
}>;

function commonConfigFields(
  resolved: Pick<LLMResolvedConfiguration, 'retry' | 'legacyCircuitBreaker'>,
  deps: OrchestratorAssemblyDeps,
) {
  return {
    maxAttempts: resolved.retry.maxAttempts,
    retryDelayMs: resolved.retry.delayMs,
    ...(resolved.legacyCircuitBreaker !== undefined ? {
      circuitBreaker: { ...resolved.legacyCircuitBreaker },
    } : {}),
    events: deps.events,
    providerFactory: deps.providerFactory,
  };
}

export function toOrchestratorConfig(
  resolved: LLMResolvedConfiguration,
  deps: OrchestratorAssemblyDeps,
): LLMOrchestratorConfig & { lifecycle: LLMInstanceLifecycle } {
  return {
    primary: resolved.primary,
    fallbacks: [...resolved.fallbacks],
    ...commonConfigFields(resolved, deps),
    lifecycle: deps.lifecycle,
  };
}

function freezeCopiedValue(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const nested of Object.values(value)) freezeCopiedValue(nested);
  Object.freeze(value);
}

function copyDurableCandidate(candidate: DurableCandidateConfig): DurableCandidateConfig {
  const copy = structuredClone(candidate);
  freezeCopiedValue(copy);
  return copy;
}

function mapDurableCandidates(
  resolved: LLMDurableConfigSnapshot['config'],
  deps: DurableOrchestratorAssemblyDeps,
): DurableOrchestratorConfig {
  const common = commonConfigFields(resolved, deps);
  if (common.circuitBreaker !== undefined) Object.freeze(common.circuitBreaker);
  const fallbacks = resolved.fallbacks.map(copyDurableCandidate);
  Object.freeze(fallbacks);
  return Object.freeze({
    primary: copyDurableCandidate(resolved.primary),
    fallbacks,
    ...common,
    lifecycle: Object.freeze({ ...deps.lifecycle }),
  });
}

/** Map every production field from one complete durable L4 snapshot. */
export function assembleConfigApplication(
  snapshot: LLMDurableConfigSnapshot,
  deps: DurableOrchestratorAssemblyDeps,
): AssembledConfigApplication {
  return AssembledConfigApplication.fromSnapshot(snapshot, deps);
}
