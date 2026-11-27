import { formatErr } from '../foundation/node-utils/index.js';
import { ASSEMBLY_AUDIT_EVENTS } from './audit-events.js';
import type { AuditLog } from '../foundation/audit/index.js';
import type { StreamWriter } from '../foundation/stream/index.js';
import type {
  Runtime,
  RuntimeStopOutcome,
} from '../core/runtime/index.js';
import type { CronRunner } from '../foundation/cron/index.js';
import type { Gateway } from '../core/gateway/index.js';
import type {
  CacheCloseCompletion,
  CacheCloseRequestPort,
} from './contract-system-cache-lifecycle.js';
import type { ContractBridgeDisposeResult } from './contract-bridge-dispose.js';
import type {
  AssemblyDisposeOutcome,
  AssemblyOwnerWorkObservation,
  AssemblyResourceObservation,
  AssemblyStopHandle,
  AssemblyStopObservation,
  AssemblyWorkFailure,
  AssemblyWorkState,
} from './types.js';

/** Assembly-private teardown ports. These are deliberately absent from the barrel. */
interface DisassemblyResources {
  readonly gateway?: Pick<Gateway, 'requestStop'>;
  readonly runtime: Pick<Runtime, 'requestStop' | 'stop'>;
  readonly streamWriter: Pick<StreamWriter, 'close'>;
  readonly auditWriter: Pick<AuditLog, 'write'>;
  readonly cronRunner?: Pick<CronRunner, 'requestStop'>;
  readonly contractSystemCache?: CacheCloseRequestPort;
}

interface OwnerWorkObservation {
  readonly observedAt: string;
  readonly work: AssemblyWorkState;
  readonly pending: readonly string[];
  readonly failures: readonly AssemblyWorkFailure[];
  readonly recoveryRefs: readonly string[];
}

interface OwnerWorkHandle<T extends OwnerWorkObservation = OwnerWorkObservation> {
  snapshot(): OwnerWorkObservation;
  readonly completion: Promise<T>;
}

interface OwnerSession {
  readonly owner: string;
  readonly completion: Promise<AssemblyOwnerWorkObservation>;
  readonly settle: (observation: AssemblyOwnerWorkObservation) => void;
  readonly adapterFailures: AssemblyWorkFailure[];
  handle?: OwnerWorkHandle;
  observation: AssemblyOwnerWorkObservation;
  completed: boolean;
}

export interface SessionDisposal {
  requestDispose(cause: string): AssemblyStopHandle;
  dispose(cause: string): Promise<AssemblyDisposeOutcome>;
}

/** Create one lazy lifecycle per assembled Instances object. */
export function createDisassemblySession(resources: DisassemblyResources): SessionDisposal {
  const owners: OwnerSession[] = [];
  const sessionFailures: AssemblyWorkFailure[] = [];
  const sessionPending: string[] = [];
  let sessionUnknown = false;
  let firstCause = '';
  let stopHandle: AssemblyStopHandle | undefined;
  let finalPromise: Promise<AssemblyDisposeOutcome> | undefined;
  let cacheResult: ContractBridgeDisposeResult | null = null;
  let runtimeResource: AssemblyResourceObservation = { resource: 'llm', state: 'held' };
  let streamResource: AssemblyResourceObservation = { resource: 'stream', state: 'held' };

  let requestsReady!: () => void;
  const requestsIssued = new Promise<void>(resolve => { requestsReady = resolve; });

  function safeAudit(type: string, ...cols: (string | number)[]): void {
    try {
      resources.auditWriter.write(type, ...cols);
    } catch (error) {
      sessionFailures.push({ stage: `audit:${type}`, error: formatErr(error) });
    }
  }

  function addOwner(owner: string): OwnerSession {
    let settle!: (observation: AssemblyOwnerWorkObservation) => void;
    const completion = new Promise<AssemblyOwnerWorkObservation>(resolve => { settle = resolve; });
    const entry: OwnerSession = {
      owner,
      completion,
      settle,
      adapterFailures: [],
      completed: false,
      observation: {
        owner,
        phase: 'request',
        observedAt: new Date().toISOString(),
        work: 'active',
        pending: [`${owner}:request`],
        failures: [],
        recoveryRefs: [],
      },
    };
    owners.push(entry);
    return entry;
  }

  function projectOwner(
    entry: OwnerSession,
    observation: OwnerWorkObservation,
    phase: string,
  ): AssemblyOwnerWorkObservation {
    return {
      owner: entry.owner,
      phase,
      observedAt: observation.observedAt,
      work: observation.work,
      pending: [...observation.pending],
      failures: mergeFailures(entry.observation.failures, observation.failures, entry.adapterFailures),
      recoveryRefs: [...observation.recoveryRefs],
    };
  }

  function recordOwnerFailure(entry: OwnerSession, stage: string, error: unknown, unknownWork: boolean): void {
    const failure: AssemblyWorkFailure = { stage, error: formatErr(error) };
    if (!containsFailure(entry.adapterFailures, failure)) entry.adapterFailures.push(failure);
    entry.observation = {
      ...entry.observation,
      work: unknownWork ? 'unknown' : entry.observation.work,
      pending: unknownWork && entry.observation.pending.length === 0
        ? [`${entry.owner}:${stage}`]
        : [...entry.observation.pending],
      failures: mergeFailures(entry.observation.failures, [failure]),
    };
  }

  function reportOwnerFailure(entry: OwnerSession, stage: string, error: unknown): void {
    recordOwnerFailure(entry, stage, error, true);
    safeAudit(
      ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_STEP_FAILED,
      `owner=${entry.owner}`,
      `stage=${stage}`,
      `reason=${formatErr(error)}`,
    );
  }

  function auditOwnerObservation(
    type: string,
    entry: OwnerSession,
  ): void {
    const observation = entry.observation;
    safeAudit(
      type,
      `owner=${entry.owner}`,
      `phase=${observation.phase}`,
      `observed_at=${observation.observedAt}`,
      `work=${observation.work}`,
      `pending=${JSON.stringify(observation.pending)}`,
      `failures=${JSON.stringify(observation.failures)}`,
    );
  }

  function readOwnerSnapshot(entry: OwnerSession): void {
    if (!entry.handle || entry.completed) return;
    try {
      entry.observation = projectOwner(entry, entry.handle.snapshot(), 'snapshot');
    } catch (error) {
      // silent: snapshot failure is retained in the owner's typed observation.
      // Snapshot is I/O-free: a failed read affects only this owner and is retained.
      recordOwnerFailure(entry, 'snapshot', error, true);
    }
  }

  function rejectCompletion(entry: OwnerSession, error: unknown): void {
    reportOwnerFailure(entry, 'completion', error);
    entry.completed = true;
    entry.observation = { ...entry.observation, phase: 'completion' };
    auditOwnerObservation(ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_COMPLETED, entry);
    entry.settle(entry.observation);
  }

  function completeOwner<T extends OwnerWorkObservation>(
    entry: OwnerSession,
    observation: T,
    onCompletion?: (observation: T) => void,
  ): void {
    entry.observation = projectOwner(entry, observation, 'completion');
    entry.completed = true;
    if (observation.work === 'active') {
      recordOwnerFailure(
        entry,
        'completion_active',
        new Error(`${entry.owner} completion returned active work`),
        true,
      );
    }
    try {
      onCompletion?.(observation);
    } catch (error) {
      // silent: completion adapter failure is retained in the owner observation and audit.
      reportOwnerFailure(entry, 'completion_adapter', error);
    }
    auditOwnerObservation(ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_COMPLETED, entry);
    entry.settle(entry.observation);
  }

  function requestOwner<T extends OwnerWorkObservation>(
    entry: OwnerSession,
    request: () => OwnerWorkHandle<T>,
    onCompletion?: (observation: T) => void,
  ): void {
    let requestFailed = false;
    try {
      const handle = request();
      entry.handle = handle;
      readOwnerSnapshot(entry);
      // Attach both fulfilment and rejection observers before requesting the next owner.
      void handle.completion.then(
        observation => {
          try {
            completeOwner(entry, observation, onCompletion);
          } catch (error) {
            // silent: completion failure is retained and reported through the owner observation.
            rejectCompletion(entry, error);
          }
        },
        (error: unknown) => { rejectCompletion(entry, error); },
      );
    } catch (error) {
      // silent: request failure is retained in the owner observation and audit.
      reportOwnerFailure(entry, 'request', error);
      entry.completed = true;
      requestFailed = true;
    }
    auditOwnerObservation(ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_REQUESTED, entry);
    if (requestFailed) {
      entry.observation = { ...entry.observation, phase: 'completion' };
      auditOwnerObservation(ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_OWNER_COMPLETED, entry);
      entry.settle(entry.observation);
    }
  }

  function cacheCompleted(observation: CacheCloseCompletion): void {
    cacheResult = observation.result;
    if (observation.result.kind === 'partial_failure') {
      safeAudit(
        ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_STEP_FAILED,
        'step=dispose_contract_systems',
        'result=partial_failure',
        ...observation.result.failures.map(failure => `failure=${failure.clawId}:${failure.error}`),
      );
    }
  }

  function optionalOwnerResource(resource: string, owner?: OwnerSession): AssemblyResourceObservation {
    if (!owner) return { resource, state: 'not_created' };
    if (owner.observation.work !== 'quiesced') return { resource, state: 'held' };
    return {
      resource,
      state: owner.observation.failures.length > 0 ? 'failed' : 'closed',
    };
  }

  function resourceSnapshot(): AssemblyResourceObservation[] {
    const cache = resources.contractSystemCache;
    return [
      { ...runtimeResource },
      { ...streamResource },
      optionalOwnerResource('cron', owners.find(owner => owner.owner === 'cron')),
      optionalOwnerResource('gateway', owners.find(owner => owner.owner === 'gateway')),
      {
        resource: 'contract_system_cache',
        state: !cache
          ? 'not_created'
          : cacheResult === null
            ? 'held'
            : cacheResult.kind === 'complete'
              ? 'closed'
              : 'failed',
      },
    ];
  }

  function snapshot(): AssemblyStopObservation {
    for (const entry of owners) readOwnerSnapshot(entry);
    const ownerObservations = owners.map(entry => ({
      ...entry.observation,
      pending: [...entry.observation.pending],
      failures: entry.observation.failures.map(failure => ({ ...failure })),
      recoveryRefs: [...entry.observation.recoveryRefs],
    }));
    const active = ownerObservations.some(owner => owner.work === 'active');
    const unknown = sessionUnknown || ownerObservations.some(owner => owner.work === 'unknown');
    const failures = [
      ...ownerObservations.flatMap(owner => owner.failures.map(failure => ({
        stage: `${owner.owner}:${failure.stage}`,
        error: failure.error,
        ...(failure.workRef !== undefined ? { workRef: failure.workRef } : {}),
      }))),
      ...sessionFailures.map(failure => ({ ...failure })),
    ];
    return {
      observedAt: new Date().toISOString(),
      work: active ? 'active' : unknown ? 'unknown' : 'quiesced',
      pending: [
        ...sessionPending,
        ...ownerObservations.flatMap(owner => owner.pending),
      ],
      owners: ownerObservations,
      resources: resourceSnapshot(),
      failures,
    };
  }

  function finishFinal(kind?: AssemblyDisposeOutcome['kind']): AssemblyDisposeOutcome {
    // This is only a session boundary marker; kind/failures carry the actual outcome.
    safeAudit(ASSEMBLY_AUDIT_EVENTS.DAEMON_STOP, `signal=${firstCause.toLowerCase()}`);
    const observation = snapshot();
    return {
      ...observation,
      kind: kind ?? (observation.failures.length > 0 ? 'partial_failure' : 'complete'),
    };
  }

  function runtimeOwner(): OwnerSession {
    const entry = owners.find(owner => owner.owner === 'runtime');
    if (!entry) throw new Error('Assembly runtime owner was not registered');
    return entry;
  }

  async function finalize(handle: AssemblyStopHandle): Promise<AssemblyDisposeOutcome> {
    // A reentrant dispose from an owner request must wait until every request was issued.
    await requestsIssued;
    try {
      await handle.completion;
    } catch (error) {
      sessionUnknown = true;
      if (!sessionPending.includes('assembly:completion')) sessionPending.push('assembly:completion');
      sessionFailures.push({ stage: 'assembly:completion', error: formatErr(error) });
    }

    if (snapshot().work !== 'quiesced') {
      runtimeResource = { resource: 'llm', state: 'held' };
      streamResource = { resource: 'stream', state: 'held' };
      return finishFinal('blocked');
    }

    const runtime = runtimeOwner();
    let outcome: RuntimeStopOutcome;
    try {
      outcome = await resources.runtime.stop();
    } catch (error) {
      // silent: runtime final-stop failure is retained and reported before returning blocked.
      reportOwnerFailure(runtime, 'final', error);
      runtimeResource = { resource: 'llm', state: 'held' };
      streamResource = { resource: 'stream', state: 'held' };
      return finishFinal('blocked');
    }

    runtime.observation = projectOwner(runtime, outcome, 'final');
    runtimeResource = { ...outcome.llm };
    if (outcome.work !== 'quiesced' || outcome.kind === 'blocked') {
      if (outcome.work !== 'unknown') {
        recordOwnerFailure(
          runtime,
          'final_not_quiesced',
          new Error(`Runtime final stop returned work=${outcome.work} kind=${outcome.kind}`),
          true,
        );
      }
      streamResource = { resource: 'stream', state: 'held' };
      return finishFinal('blocked');
    }

    try {
      resources.streamWriter.close();
      streamResource = { resource: 'stream', state: 'closed' };
    } catch (error) {
      streamResource = { resource: 'stream', state: 'failed', error: formatErr(error) };
      sessionFailures.push({ stage: 'stream_close', error: formatErr(error) });
      safeAudit(
        ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_STEP_FAILED,
        'owner=stream',
        'stage=close',
        `reason=${formatErr(error)}`,
      );
    }
    return finishFinal();
  }

  function requestDispose(cause: string): AssemblyStopHandle {
    if (stopHandle) return stopHandle;
    firstCause = cause;

    const cron = resources.cronRunner;
    const gateway = resources.gateway;
    const cache = resources.contractSystemCache;
    const cronEntry = cron ? addOwner('cron') : undefined;
    const gatewayEntry = gateway ? addOwner('gateway') : undefined;
    const runtimeEntry = addOwner('runtime');
    const cacheEntry = cache ? addOwner('contract_system_cache') : undefined;

    let settleWork!: (observation: AssemblyStopObservation) => void;
    const completion = new Promise<AssemblyStopObservation>(resolve => { settleWork = resolve; });
    stopHandle = { snapshot, completion };

    // Register the completion observer before any owner callback can reenter.
    void Promise.all(owners.map(owner => owner.completion)).then(
      () => { settleWork(snapshot()); },
      (error: unknown) => {
        sessionUnknown = true;
        if (!sessionPending.includes('assembly:completion')) sessionPending.push('assembly:completion');
        sessionFailures.push({ stage: 'assembly:completion', error: formatErr(error) });
        settleWork(snapshot());
      },
    );

    if (cronEntry && cron) requestOwner(cronEntry, () => cron.requestStop());
    if (gatewayEntry && gateway) requestOwner(gatewayEntry, () => gateway.requestStop());
    requestOwner(runtimeEntry, () => resources.runtime.requestStop());
    if (cacheEntry && cache) requestOwner(cacheEntry, () => cache.requestClose(), cacheCompleted);
    requestsReady();
    return stopHandle;
  }

  function dispose(cause: string): Promise<AssemblyDisposeOutcome> {
    if (finalPromise) return finalPromise;
    const handle = requestDispose(cause);
    // requestDispose may have synchronously reentered dispose through an owner callback.
    if (finalPromise) return finalPromise;
    const final = finalize(handle).catch((error: unknown): AssemblyDisposeOutcome => {
      sessionUnknown = true;
      if (!sessionPending.includes('assembly:final')) sessionPending.push('assembly:final');
      sessionFailures.push({ stage: 'assembly:final', error: formatErr(error) });
      runtimeResource = { resource: 'llm', state: 'held' };
      streamResource = { resource: 'stream', state: 'held' };
      return finishFinal('blocked');
    });
    finalPromise = final;
    return final;
  }

  return { requestDispose, dispose };
}

function failureKey(failure: AssemblyWorkFailure): string {
  return JSON.stringify([failure.stage, failure.error, failure.workRef ?? null]);
}

function containsFailure(
  failures: readonly AssemblyWorkFailure[],
  candidate: AssemblyWorkFailure,
): boolean {
  const key = failureKey(candidate);
  return failures.some(failure => failureKey(failure) === key);
}

function mergeFailures(
  ...groups: readonly (readonly AssemblyWorkFailure[])[]
): AssemblyWorkFailure[] {
  const merged: AssemblyWorkFailure[] = [];
  for (const group of groups) {
    for (const failure of group) {
      if (!containsFailure(merged, failure)) merged.push({ ...failure });
    }
  }
  return merged;
}
