import type { ActiveViewReader } from '../../../../src/foundation/llm-orchestrator/provider-runtime.js';
import {
  createDurableLLMOrchestrator,
  type DurableCandidateConfig,
  type DurableLLMOrchestratorOwner,
  type DurableOrchestratorConfig,
} from '../../../../src/foundation/llm-orchestrator/index.js';
import type { llmProviderCall } from '../../../../src/foundation/llm-provider/index.js';
import type { InvocationExecutor, InvocationExecutorDeps } from '../../../../src/foundation/llm-orchestrator/invocation-executor.js';
import type { BoundCandidate, BoundInvocation } from '../../../../src/foundation/llm-orchestrator/configuration-view.js';
import type { ProbeControllerDeps } from '../../../../src/foundation/llm-orchestrator/probe-controller.js';
import type { LLMDurableConfigSnapshot } from '../../../../src/core/llm-configuration/index.js';
import {
  createRuntime,
  type CreateRuntimeOptions,
  type RuntimeConfigApplication,
  type RuntimeConfigApplicationPort,
} from '../../../../src/core/runtime/index.js';
import {
  assembleConfigApplication,
  type AssembledConfigApplicationPort,
  type DurableOrchestratorAssemblyDeps,
} from '../../../../src/assembly/llm-orchestrator-config.js';

export function readActiveView(reader: ActiveViewReader) {
  return reader.currentView();
}

export function readExecutorView(deps: InvocationExecutorDeps) {
  return deps.runtime.currentView();
}

export function readProbeView(deps: ProbeControllerDeps) {
  return deps.runtime.currentView();
}

declare const executor: InvocationExecutor;
declare const selectedAttempt: Parameters<InvocationExecutor['tryCallProvider']>[0];
executor.tryCallProvider(selectedAttempt, () => 0);

declare const candidate: BoundCandidate;
declare const bound: BoundInvocation;
// @ts-expect-error Legacy candidate/bound/options/correlation entries must not compile.
executor.tryCallProvider(candidate, bound, { messages: [] }, () => 0, undefined);
const unbrandedAttempt = {
  invocation: selectedAttempt.invocation,
  candidate: selectedAttempt.candidate,
  options: selectedAttempt.options,
};
// @ts-expect-error Attempt selections cannot be assembled without the executor's private brand.
executor.tryCallProvider(unbrandedAttempt, () => 0);

declare const active: ActiveViewReader;
// @ts-expect-error Management consumers must use candidate.callDefaults from currentView().
active.callDefaults;
// @ts-expect-error Management consumers must not read the parallel descriptor array.
active.descriptors;
// @ts-expect-error Management consumers must not read the legacy parallel primary adapter.
active.primary;

declare const durableCandidate: DurableCandidateConfig;
declare const durableConfig: DurableOrchestratorConfig;
declare const providerInput: llmProviderCall.ProviderInput;
const durableOwner: DurableLLMOrchestratorOwner = createDurableLLMOrchestrator(durableConfig);
durableOwner.reloadConfig({ ...durableConfig, primary: durableCandidate });

const { entryId: omittedEntryId, ...candidateWithoutEntryId } = durableCandidate;
void omittedEntryId;
// @ts-expect-error Durable creation requires a persisted entry ID.
createDurableLLMOrchestrator({ ...durableConfig, primary: candidateWithoutEntryId });
// @ts-expect-error Durable reload requires a persisted entry ID.
durableOwner.reloadConfig({ ...durableConfig, primary: candidateWithoutEntryId });
// @ts-expect-error Durable creation rejects a bare ProviderInput.
createDurableLLMOrchestrator({ ...durableConfig, primary: providerInput });
// @ts-expect-error Durable reload rejects a bare ProviderInput.
durableOwner.reloadConfig({ ...durableConfig, primary: providerInput });
// @ts-expect-error Durable creation rejects ephemeral lifecycle.
createDurableLLMOrchestrator({ ...durableConfig, lifecycle: { mode: 'ephemeral' } });
// @ts-expect-error Durable reload rejects ephemeral lifecycle.
durableOwner.reloadConfig({ ...durableConfig, lifecycle: { mode: 'ephemeral' } });

// T3: production Assembly accepts only applications minted by the durable snapshot mapper.
declare const durableSnapshot: LLMDurableConfigSnapshot;
declare const durableDeps: DurableOrchestratorAssemblyDeps;
declare const productionOptions: Omit<CreateRuntimeOptions, 'configApplication'>;
const snapshotApplication = assembleConfigApplication(durableSnapshot, durableDeps);
const snapshotApplicationPort: AssembledConfigApplicationPort = {
  initial: snapshotApplication,
  load: async () => snapshotApplication,
  reload: config => durableOwner.reloadConfig(config),
};
createRuntime({ ...productionOptions, configApplication: snapshotApplicationPort });

const literalApplication: RuntimeConfigApplication = {
  config: durableConfig,
  savedRevision: 'revision-1',
  applyIdentity: { kind: 'apply', value: 'a'.repeat(64) },
  operationalIdentity: { kind: 'operational', value: 'b'.repeat(64) },
};
const literalApplicationPort: RuntimeConfigApplicationPort = {
  initial: literalApplication,
  load: async () => literalApplication,
  reload: config => durableOwner.reloadConfig(config),
};
// @ts-expect-error A structurally complete literal cannot forge the Assembly private brand.
const forgedApplicationPort: AssembledConfigApplicationPort = literalApplicationPort;
void forgedApplicationPort;

const { applyIdentity: omittedApplyIdentity, ...snapshotWithoutApplyIdentity } = durableSnapshot;
void omittedApplyIdentity;
// @ts-expect-error Production mapping requires the complete apply summary.
assembleConfigApplication(snapshotWithoutApplyIdentity, durableDeps);
const { savedRevision: omittedSavedRevision, ...snapshotWithoutSavedRevision } = durableSnapshot;
void omittedSavedRevision;
// @ts-expect-error Production mapping requires the saved revision from the same snapshot.
assembleConfigApplication(snapshotWithoutSavedRevision, durableDeps);

const wrongOrderApplication: RuntimeConfigApplication = {
  ...literalApplication,
  // @ts-expect-error An operational identity cannot occupy the apply position.
  applyIdentity: literalApplication.operationalIdentity,
  // @ts-expect-error An apply identity cannot occupy the operational position.
  operationalIdentity: literalApplication.applyIdentity,
};
void wrongOrderApplication;

// @ts-expect-error The narrow production factory no longer accepts legacy raw llmConfig wiring.
createRuntime({ ...productionOptions, llmConfig: durableConfig });
