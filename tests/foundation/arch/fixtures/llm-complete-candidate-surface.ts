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
  type AssembledConfigApplication,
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
// @verifies LLMOrchestrator-DURABLE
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
declare const firstSnapshot: LLMDurableConfigSnapshot;
declare const secondSnapshot: LLMDurableConfigSnapshot;
declare const durableDeps: DurableOrchestratorAssemblyDeps;
declare const productionOptions: Omit<CreateRuntimeOptions, 'configApplication'>;
const firstApplication = assembleConfigApplication(firstSnapshot, durableDeps);
const secondApplication = assembleConfigApplication(secondSnapshot, durableDeps);
// @ts-expect-error L4 config cannot be replaced while keeping the first snapshot identities.
assembleConfigApplication({ ...firstSnapshot, config: secondSnapshot.config }, durableDeps);

const snapshotPublicProjection: Pick<LLMDurableConfigSnapshot, keyof LLMDurableConfigSnapshot> = {
  config: firstSnapshot.config,
  savedRevision: firstSnapshot.savedRevision,
  applyIdentity: firstSnapshot.applyIdentity,
  operationalIdentity: firstSnapshot.operationalIdentity,
  scope: firstSnapshot.scope,
  identity: firstSnapshot.identity,
  auth: firstSnapshot.auth,
  credentials: firstSnapshot.credentials,
  credentialFacts: firstSnapshot.credentialFacts,
};
const acceptedSnapshotProjection: Pick<LLMDurableConfigSnapshot, keyof LLMDurableConfigSnapshot> = snapshotPublicProjection;
void acceptedSnapshotProjection;
// @ts-expect-error A complete public projection still lacks the snapshot owner's private state.
assembleConfigApplication(snapshotPublicProjection, durableDeps);

const applicationPublicProjection: Pick<AssembledConfigApplication, keyof AssembledConfigApplication> = {
  config: firstApplication.config,
  savedRevision: firstApplication.savedRevision,
  applyIdentity: firstApplication.applyIdentity,
  operationalIdentity: firstApplication.operationalIdentity,
};
const acceptedApplicationProjection: Pick<AssembledConfigApplication, keyof AssembledConfigApplication> = applicationPublicProjection;
void acceptedApplicationProjection;
// @ts-expect-error A complete public projection cannot manufacture a production application.
const projectedApplication: AssembledConfigApplication = applicationPublicProjection;
void projectedApplication;

const projectedApplicationPort: AssembledConfigApplicationPort = {
  // @ts-expect-error A complete public projection cannot enter the production port either.
  initial: applicationPublicProjection,
  load: async () => firstApplication,
  reload: config => durableOwner.reloadConfig(config),
};
void projectedApplicationPort;

const validApplication: AssembledConfigApplication = firstApplication;
void validApplication;
const mixedApplication = { ...firstApplication, config: secondApplication.config };
// @ts-expect-error A spread cannot manufacture a production application.
const forgedMixedApplication: AssembledConfigApplication = mixedApplication;
void forgedMixedApplication;

const snapshotApplicationPort: AssembledConfigApplicationPort = {
  initial: firstApplication,
  load: async () => secondApplication,
  reload: config => durableOwner.reloadConfig(config),
};
createRuntime({ ...productionOptions, configApplication: snapshotApplicationPort });

const mixedLoadApplicationPort: AssembledConfigApplicationPort = {
  initial: firstApplication,
  // @ts-expect-error The production port load cannot return an application assembled by spread.
  load: async () => mixedApplication,
  reload: config => durableOwner.reloadConfig(config),
};
void mixedLoadApplicationPort;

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
// @ts-expect-error A structurally complete literal cannot forge the Assembly private state.
const forgedApplicationPort: AssembledConfigApplicationPort = literalApplicationPort;
void forgedApplicationPort;

const { applyIdentity: omittedApplyIdentity, ...snapshotWithoutApplyIdentity } = firstSnapshot;
void omittedApplyIdentity;
// @ts-expect-error Production mapping requires the complete apply summary.
assembleConfigApplication(snapshotWithoutApplyIdentity, durableDeps);
const { savedRevision: omittedSavedRevision, ...snapshotWithoutSavedRevision } = firstSnapshot;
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
