/**
 * Assembly-private partial-construction cleanup.
 *
 * Every owner is asked to stop before any dependent resource is released. The
 * returned handle makes active/unknown work observable without making the
 * original construction failure wait for that work.
 */
import { formatErr } from '../foundation/node-utils/index.js';
import type {
  AssemblyOwnerWorkObservation,
  AssemblyResourceObservation,
  AssemblyStopHandle,
  AssemblyStopObservation,
  AssemblyWorkFailure,
  AssemblyWorkState,
} from './types.js';

export interface AssemblyRollbackWorkObservation {
  readonly observedAt: string;
  readonly work: AssemblyWorkState;
  readonly pending: readonly string[];
  readonly failures: readonly AssemblyWorkFailure[];
  readonly recoveryRefs: readonly string[];
}

export interface AssemblyRollbackWorkHandle<
  T extends AssemblyRollbackWorkObservation = AssemblyRollbackWorkObservation,
> {
  snapshot(): T;
  readonly completion: Promise<T>;
}

export interface AssemblyRollbackReleaseOutcome {
  readonly resource: AssemblyResourceObservation;
  readonly failures: readonly AssemblyWorkFailure[];
}

export type AssemblyRollbackRelease =
  | { readonly kind: 'owner'; readonly resource: string }
  | {
      readonly kind: 'close';
      readonly resource: string;
      readonly close: () => AssemblyRollbackReleaseOutcome | Promise<AssemblyRollbackReleaseOutcome>;
    };

export interface AssemblyRollbackEntry {
  /** False reserves the entry before a factory can start work; markCreated follows success. */
  readonly created: boolean;
  /** Called synchronously for every independent owner before release begins. */
  readonly requestWorkStop: () => AssemblyRollbackWorkHandle;
  readonly release: AssemblyRollbackRelease;
  /** Fixed construction-time dependency edges; unknown names are not created. */
  readonly dependsOn: readonly string[];
}

export interface AssemblyRollback {
  register(name: string, entry: AssemblyRollbackEntry): void;
  markCreated(name: string): void;
  /** Transfer both stop and release authority while retaining the old entry. */
  handoff(name: string, owner: string): void;
  /** Idempotently start cleanup and return its live observation immediately. */
  run(): AssemblyStopHandle;
}

interface RollbackEntryState {
  readonly name: string;
  readonly requestWorkStop: () => AssemblyRollbackWorkHandle;
  readonly release: AssemblyRollbackRelease;
  readonly dependsOn: readonly string[];
  readonly workCompletion: Promise<void>;
  readonly settled: Promise<void>;
  handle?: AssemblyRollbackWorkHandle;
  observation: AssemblyOwnerWorkObservation;
  resource: AssemblyResourceObservation;
  transferredTo?: string;
  created: boolean;
  workSettled: boolean;
  releaseSettled: boolean;
  settleWork: () => void;
  settleRelease: () => void;
}

/** Explicitly mark a resource-only entry as having no work-stop phase. */
export function quiescedAssemblyRollbackWork(): AssemblyRollbackWorkHandle {
  const observation: AssemblyRollbackWorkObservation = {
    observedAt: new Date().toISOString(),
    work: 'quiesced',
    pending: [],
    failures: [],
    recoveryRefs: [],
  };
  return { snapshot: () => ({ ...observation }), completion: Promise.resolve(observation) };
}

/** Adapt ContractSystem.close without discarding fulfilled failure outcomes. */
export function requestAssemblyRollbackClose(
  owner: string,
  close: () => Promise<{ readonly failures: readonly string[] }>,
): AssemblyRollbackWorkHandle {
  let current: AssemblyRollbackWorkObservation = {
    observedAt: new Date().toISOString(),
    work: 'active',
    pending: [`${owner}:close`],
    failures: [],
    recoveryRefs: [],
  };
  const request = close();
  const completion = request.then(outcome => {
    current = {
      observedAt: new Date().toISOString(),
      work: 'quiesced',
      pending: [],
      failures: outcome.failures.map((error, index) => ({
        stage: 'close',
        error,
        workRef: `failure[${index}]`,
      })),
      recoveryRefs: [],
    };
    return current;
  });
  return { snapshot: () => current, completion };
}

export function createAssemblyRollback(
  reportSecondaryFailure: (step: string, error: unknown) => void,
): AssemblyRollback {
  const entries: RollbackEntryState[] = [];
  const globalFailures: AssemblyWorkFailure[] = [];
  let stopHandle: AssemblyStopHandle | undefined;
  let running = false;

  function addFailure(failures: AssemblyWorkFailure[], failure: AssemblyWorkFailure): void {
    if (!failures.some(candidate => sameFailure(candidate, failure))) {
      failures.push({ ...failure });
    }
  }

  function writeStderr(message: string): void {
    try {
      process.stderr.write(message);
    } catch (error) {
      addFailure(globalFailures, { stage: 'rollback:stderr', error: formatErr(error) });
    }
  }

  function report(step: string, error: unknown): void {
    try {
      reportSecondaryFailure(step, error);
    } catch (reporterError) {
      addFailure(globalFailures, {
        stage: `rollback:report:${step}`,
        error: formatErr(reporterError),
      });
      writeStderr(
        `[assembly] rollback teardown failed step=${step}: ${formatErr(error)}; `
        + `reporter failed: ${formatErr(reporterError)}\n`,
      );
    }
  }

  function snapshot(): AssemblyStopObservation {
    if (!running) {
      return {
        observedAt: new Date().toISOString(),
        work: entries.length === 0 ? 'quiesced' : 'active',
        pending: entries.map(entry => `${entry.name}:not_started`),
        owners: [],
        resources: entries.map(entry => ({ ...entry.resource })),
        failures: [],
      };
    }
    for (const entry of entries) {
      if (entry.transferredTo || entry.workSettled || !entry.handle) continue;
      try {
        entry.observation = projectOwner(entry, entry.handle.snapshot(), 'snapshot');
      } catch (error) {
        // silent: snapshot failure is retained in the owner observation.
        // Snapshot remains I/O-free; the owner-local read failure is retained.
        recordOwnerFailure(entry, 'snapshot', error, true);
      }
    }
    const owners = entries.map(entry => cloneOwner(entry.observation));
    const resources: AssemblyResourceObservation[] = [];
    for (const entry of entries) {
      if (entry.transferredTo && entries.some(candidate =>
        candidate.name === entry.transferredTo
        && candidate.release.resource === entry.release.resource
      )) continue;
      resources.push({ ...entry.resource });
    }
    const failures: AssemblyWorkFailure[] = [];
    for (const owner of owners) {
      for (const failure of owner.failures) {
        addFailure(failures, {
          stage: `${owner.owner}:${failure.stage}`,
          error: failure.error,
          ...(failure.workRef !== undefined ? { workRef: failure.workRef } : {}),
        });
      }
    }
    for (const failure of globalFailures) addFailure(failures, failure);
    const active = owners.some(owner => owner.work === 'active');
    const unknown = owners.some(owner => owner.work === 'unknown');
    return {
      observedAt: new Date().toISOString(),
      work: active ? 'active' : unknown ? 'unknown' : 'quiesced',
      pending: owners.flatMap(owner => [...owner.pending]),
      owners,
      resources,
      failures,
    };
  }

  function recordOwnerFailure(
    entry: RollbackEntryState,
    stage: string,
    error: unknown,
    unknownWork: boolean,
  ): void {
    const failure = { stage, error: formatErr(error) };
    const failures = [...entry.observation.failures];
    addFailure(failures, failure);
    entry.observation = {
      ...entry.observation,
      work: unknownWork ? 'unknown' : entry.observation.work,
      pending: unknownWork && entry.observation.pending.length === 0
        ? [`${entry.name}:${stage}`]
        : [...entry.observation.pending],
      failures,
    };
  }

  function settleWork(entry: RollbackEntryState): void {
    if (entry.workSettled) return;
    entry.workSettled = true;
    entry.settleWork();
  }

  function settleRelease(entry: RollbackEntryState): void {
    if (entry.releaseSettled) return;
    entry.releaseSettled = true;
    entry.settleRelease();
  }

  function completeWork(entry: RollbackEntryState, observation: AssemblyRollbackWorkObservation): void {
    entry.observation = projectOwner(entry, observation, 'completion');
    if (observation.work === 'active') {
      const error = new Error(`${entry.name} completion returned active work`);
      recordOwnerFailure(entry, 'completion_active', error, true);
      report(`${entry.name}:completion_active`, error);
    }
    settleWork(entry);
  }

  function request(entry: RollbackEntryState): void {
    let handle: AssemblyRollbackWorkHandle;
    try {
      handle = entry.requestWorkStop();
      entry.handle = handle;
      // Attach rejection consumption before any snapshot/adaptor step can throw.
      void handle.completion.then(
        observation => { completeWork(entry, observation); },
        (error: unknown) => {
          recordOwnerFailure(entry, 'completion', error, true);
          report(`${entry.name}:completion`, error);
          settleWork(entry);
        },
      );
    } catch (error) {
      recordOwnerFailure(entry, 'request', error, true);
      report(`${entry.name}:request`, error);
      settleWork(entry);
      return;
    }
    try {
      entry.observation = projectOwner(entry, handle.snapshot(), 'request');
    } catch (error) {
      // silent: request snapshot failure is retained and reported in rollback observations.
      recordOwnerFailure(entry, 'snapshot', error, true);
      report(`${entry.name}:snapshot`, error);
    }
  }

  function dependencyBlocksRelease(entry: RollbackEntryState): boolean {
    return entry.dependsOn.some(name => {
      const dependency = entries.find(candidate => candidate.name === name);
      return dependency !== undefined
        && (dependency.observation.work !== 'quiesced' || dependency.resource.state === 'held');
    });
  }

  async function release(entry: RollbackEntryState): Promise<void> {
    if (!entry.created) {
      entry.observation = {
        ...entry.observation,
        phase: 'not_created',
        work: 'quiesced',
        pending: [],
      };
      entry.resource = { resource: entry.release.resource, state: 'not_created' };
      settleWork(entry);
      settleRelease(entry);
      return;
    }
    if (entry.transferredTo) {
      const owner = entries.find(candidate => candidate.name === entry.transferredTo);
      if (!owner) {
        const error = new Error(`Rollback handoff owner ${entry.transferredTo} is not registered`);
        recordOwnerFailure(entry, 'handoff', error, true);
        entry.resource = { resource: entry.release.resource, state: 'held' };
        report(`${entry.name}:handoff`, error);
        settleWork(entry);
        settleRelease(entry);
        return;
      }
      await owner.settled;
      entry.observation = {
        ...cloneOwner(owner.observation),
        owner: entry.name,
        phase: 'transferred',
      };
      entry.resource = { ...owner.resource, resource: entry.release.resource };
      settleWork(entry);
      settleRelease(entry);
      return;
    }

    await entry.workCompletion;
    await Promise.all(entry.dependsOn.flatMap(name => {
      const dependency = entries.find(candidate => candidate.name === name);
      return dependency ? [dependency.settled] : [];
    }));
    if (entry.observation.work !== 'quiesced' || dependencyBlocksRelease(entry)) {
      entry.resource = { resource: entry.release.resource, state: 'held' };
      settleRelease(entry);
      return;
    }
    if (entry.release.kind === 'owner') {
      entry.resource = {
        resource: entry.release.resource,
        state: entry.observation.failures.length > 0 ? 'failed' : 'closed',
      };
      settleRelease(entry);
      return;
    }
    try {
      const outcome = await entry.release.close();
      entry.resource = { ...outcome.resource };
      for (const failure of outcome.failures) addFailure(globalFailures, failure);
    } catch (error) {
      entry.resource = {
        resource: entry.release.resource,
        state: 'failed',
        error: formatErr(error),
      };
      addFailure(globalFailures, { stage: `${entry.name}:release`, error: formatErr(error) });
      report(entry.name, error);
    } finally {
      settleRelease(entry);
    }
  }

  return {
    register(name, definition) {
      if (running) throw new Error(`Cannot register rollback resource after cleanup started: ${name}`);
      if (entries.some(entry => entry.name === name)) {
        throw new Error(`Rollback resource is already registered: ${name}`);
      }
      let settleWork!: () => void;
      let settleRelease!: () => void;
      const entry: RollbackEntryState = {
        name,
        requestWorkStop: definition.requestWorkStop,
        release: definition.release,
        created: definition.created,
        dependsOn: definition.dependsOn,
        workCompletion: new Promise<void>(resolve => { settleWork = resolve; }),
        settled: new Promise<void>(resolve => { settleRelease = resolve; }),
        observation: {
          owner: name,
          phase: definition.created ? 'constructed' : 'not_created',
          observedAt: new Date().toISOString(),
          work: definition.created ? 'active' : 'quiesced',
          pending: definition.created ? [`${name}:request`] : [],
          failures: [],
          recoveryRefs: [],
        },
        resource: {
          resource: definition.release.resource,
          state: definition.created ? 'held' : 'not_created',
        },
        workSettled: false,
        releaseSettled: false,
        settleWork: () => settleWork(),
        settleRelease: () => settleRelease(),
      };
      entries.push(entry);
    },

    markCreated(name) {
      if (running) throw new Error(`Cannot mark rollback resource after cleanup started: ${name}`);
      const entry = entries.find(candidate => candidate.name === name);
      if (!entry) throw new Error(`Rollback resource is not registered: ${name}`);
      if (entry.created) throw new Error(`Rollback resource is already created: ${name}`);
      entry.created = true;
      entry.observation = {
        ...entry.observation,
        phase: 'constructed',
        work: 'active',
        pending: [`${name}:request`],
      };
      entry.resource = { resource: entry.release.resource, state: 'held' };
    },

    handoff(name, owner) {
      if (running) throw new Error(`Cannot transfer rollback resource after cleanup started: ${name}`);
      const entry = entries.find(candidate => candidate.name === name);
      if (!entry) throw new Error(`Rollback resource is not registered: ${name}`);
      if (!entries.some(candidate => candidate.name === owner)) {
        throw new Error(`Rollback handoff owner is not registered: ${owner}`);
      }
      if (name === owner) throw new Error(`Rollback resource cannot hand off to itself: ${name}`);
      entry.transferredTo = owner;
    },

    run() {
      if (stopHandle) return stopHandle;
      running = true;
      const completion = Promise.all(entries.map(entry => entry.settled)).then(
        () => snapshot(),
        (error: unknown) => {
          addFailure(globalFailures, { stage: 'rollback:completion', error: formatErr(error) });
          report('rollback:completion', error);
          return snapshot();
        },
      );
      stopHandle = { snapshot, completion };

      // Phase 1: publish every request and rejection observer before any release.
      for (const entry of entries) {
        if (entry.created && !entry.transferredTo) request(entry);
      }
      // Phase 2: fixed dependency edges control all final release authority.
      for (const entry of entries) {
        void release(entry).catch((error: unknown) => {
          // silent: release adapter failure is retained, reported, and settles both slots.
          recordOwnerFailure(entry, 'adapter', error, true);
          entry.resource = { resource: entry.release.resource, state: 'held' };
          report(`${entry.name}:adapter`, error);
          settleWork(entry);
          settleRelease(entry);
        });
      }
      return stopHandle;
    },
  };
}

function projectOwner(
  entry: RollbackEntryState,
  observation: AssemblyRollbackWorkObservation,
  phase: string,
): AssemblyOwnerWorkObservation {
  const failures = entry.observation.failures.map(failure => ({ ...failure }));
  for (const failure of observation.failures) {
    if (!failures.some(candidate => sameFailure(candidate, failure))) failures.push({ ...failure });
  }
  return {
    owner: entry.name,
    phase,
    observedAt: observation.observedAt,
    work: observation.work,
    pending: [...observation.pending],
    failures,
    recoveryRefs: [...observation.recoveryRefs],
  };
}

function cloneOwner(observation: AssemblyOwnerWorkObservation): AssemblyOwnerWorkObservation {
  return {
    ...observation,
    pending: [...observation.pending],
    failures: observation.failures.map(failure => ({ ...failure })),
    recoveryRefs: [...observation.recoveryRefs],
  };
}

function sameFailure(a: AssemblyWorkFailure, b: AssemblyWorkFailure): boolean {
  return a.stage === b.stage && a.error === b.error && a.workRef === b.workRef;
}
