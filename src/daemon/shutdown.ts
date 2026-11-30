import type {
  AssemblyDisposeOutcome,
  AssemblyOwnerWorkObservation,
  AssemblyResourceObservation,
  AssemblyStopHandle,
  AssemblyStopObservation,
  AssemblyWorkFailure,
  Instances,
} from '../assembly/index.js';
import type {
  AuditDisposeOutcome,
  AuditWriteOutcome,
  ConfirmedAuditLog,
} from '../foundation/audit/index.js';
import { formatErr, newUuid } from '../foundation/node-utils/index.js';
import type { DriverHandle, DriverStopHandle, DriverStopObservation } from './daemon-loop.js';
import { DAEMON_AUDIT_EVENTS } from './audit-events.js';

export type ShutdownBudget =
  | { readonly kind: 'deadline'; readonly timeoutMs: number }
  | { readonly kind: 'existing_unbounded' };

export interface ShutdownFailure {
  readonly stage: string;
  readonly error: string;
  readonly workRef?: string;
}

export interface ShutdownDriverObservation extends DriverStopObservation {
  readonly owner: 'driver';
  readonly phase: 'not_started' | 'requested' | 'completed';
}

export interface ShutdownBudgetObservation {
  readonly kind: ShutdownBudget['kind'];
  readonly timeoutMs?: number;
  readonly deadlineAt?: string;
}

export interface ShutdownPersistenceObservation {
  readonly stage: string;
  readonly kind: AuditWriteOutcome['kind'] | 'threw';
  readonly error?: string;
  readonly retentionFailures?: readonly string[];
}

export interface ShutdownExitObservation {
  /** Phase 2280 E05: exit publication replaces live-process retirement. */
  readonly kind: 'pending' | 'not_registered' | 'completed' | 'threw';
  readonly result?: string;
  readonly error?: string;
}

/** Daemon-owned, lossless navigation summary. Owner artifacts remain authoritative. */
export interface DaemonShutdownSummary {
  readonly schemaVersion: 1;
  readonly shutdownId: string;
  readonly generation: string | null;
  readonly firstCause: string;
  readonly causes: readonly string[];
  readonly requestedAt: string;
  readonly observedAt: string;
  readonly budget: ShutdownBudgetObservation;
  readonly state: 'in_progress' | 'completed' | 'deadline';
  readonly driver: ShutdownDriverObservation;
  readonly session: AssemblyStopObservation | AssemblyDisposeOutcome | null;
  readonly owners: readonly AssemblyOwnerWorkObservation[];
  readonly pending: readonly string[];
  readonly failures: readonly ShutdownFailure[];
  readonly resources: readonly AssemblyResourceObservation[];
  readonly persistence: readonly ShutdownPersistenceObservation[];
}

export interface ShutdownAuditWrite {
  readonly stage: string;
  readonly outcome: AuditWriteOutcome | { readonly kind: 'threw'; readonly error: unknown };
}

export interface ShutdownResult {
  readonly summary: DaemonShutdownSummary;
  readonly writes: readonly ShutdownAuditWrite[];
  readonly finalWrite: ShutdownAuditWrite;
  readonly exit: ShutdownExitObservation;
  readonly auditDispose: AuditDisposeOutcome | { readonly kind: 'threw'; readonly error: unknown };
}

export interface ShutdownHandle {
  snapshot(): DaemonShutdownSummary;
  readonly completion: Promise<ShutdownResult>;
}

export interface ShutdownCoordinator {
  request(cause: string, budget: ShutdownBudget): ShutdownHandle;
  /** Preserve a post-assemble primary failure before the first request. */
  recordFailure(stage: string, error: unknown): void;
}

interface ShutdownCoordinatorDeps {
  readonly instances: Pick<Instances, 'requestDispose' | 'dispose' | 'auditWriter'>;
  readonly driver: () => DriverHandle | null;
  readonly generation: string | null;
  readonly exit: (snapshot: {
    readonly firstCause: string;
    readonly requestedAt: string;
    readonly pending: readonly string[];
  }) => Promise<unknown>;
  readonly reportError?: (message: string) => void;
  readonly shutdownId?: string;
}

interface CompositionObservation {
  readonly driver: ShutdownDriverObservation;
  readonly session: AssemblyStopObservation | AssemblyDisposeOutcome | null;
}

function copyFailures(failures: readonly AssemblyWorkFailure[]): ShutdownFailure[] {
  return failures.map(failure => ({
    stage: failure.stage,
    error: failure.error,
    ...(failure.workRef !== undefined ? { workRef: failure.workRef } : {}),
  }));
}

function unknownDriver(error: unknown, phase: ShutdownDriverObservation['phase']): ShutdownDriverObservation {
  return {
    owner: 'driver',
    phase,
    observedAt: new Date().toISOString(),
    work: 'unknown',
    pending: ['driver:completion'],
    failures: [{ stage: 'driver:completion', error: formatErr(error) }],
    recoveryRefs: [],
  };
}

function projectDriver(
  observation: DriverStopObservation,
  phase: ShutdownDriverObservation['phase'],
): ShutdownDriverObservation {
  return {
    owner: 'driver',
    phase,
    observedAt: observation.observedAt,
    work: observation.work,
    pending: [...observation.pending],
    failures: observation.failures.map(failure => ({ ...failure })),
    recoveryRefs: [...observation.recoveryRefs],
  };
}

function notStartedDriver(): ShutdownDriverObservation {
  return {
    owner: 'driver',
    phase: 'not_started',
    observedAt: new Date().toISOString(),
    work: 'quiesced',
    pending: [],
    failures: [],
    recoveryRefs: [],
  };
}

function cloneSession<T extends AssemblyStopObservation>(session: T): T {
  return {
    ...session,
    pending: [...session.pending],
    owners: session.owners.map(owner => ({
      ...owner,
      pending: [...owner.pending],
      failures: owner.failures.map(failure => ({ ...failure })),
      recoveryRefs: [...owner.recoveryRefs],
    })),
    resources: session.resources.map(resource => ({ ...resource })),
    failures: session.failures.map(failure => ({ ...failure })),
  };
}

function retentionDetails(outcome: Extract<AuditWriteOutcome, { kind: 'committed_with_retention_failure' }>): string[] {
  return outcome.failures.map(failure => `${failure.stage}:${failure.path}:${formatErr(failure.error)}`);
}

/** A corrupt or missing next-process summary is unknown, never a synthetic clean stop. */
export type DaemonShutdownSummaryRead =
  | { readonly kind: 'ok'; readonly summary: DaemonShutdownSummary }
  | { readonly kind: 'unknown'; readonly reason: string };

export function decodeDaemonShutdownSummary(raw: string): DaemonShutdownSummaryRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: 'unknown', reason: formatErr(error) };
  }
  if (!isDaemonShutdownSummary(parsed)) {
    return { kind: 'unknown', reason: 'invalid daemon shutdown summary schema' };
  }
  return { kind: 'ok', summary: parsed };
}

export function createShutdownCoordinator(deps: ShutdownCoordinatorDeps): ShutdownCoordinator {
  const audit: ConfirmedAuditLog = deps.instances.auditWriter;
  const reportError = deps.reportError ?? ((message: string) => console.error(message)); // console: stderr is the last-resort shutdown channel when audit is unavailable.
  const shutdownId = deps.shutdownId ?? newUuid();
  const failures: ShutdownFailure[] = [];
  const writes: ShutdownAuditWrite[] = [];
  const persistence: ShutdownPersistenceObservation[] = [];

  let handle: ShutdownHandle | null = null;
  let firstCause = '';
  let requestedAt = '';
  let budgetObservation: ShutdownBudgetObservation = { kind: 'existing_unbounded' };
  let causes: string[] = [];
  let driverHandle: DriverStopHandle | null = null;
  let driverObservation: ShutdownDriverObservation | null = null;
  let sessionHandle: AssemblyStopHandle | null = null;
  let sessionObservation: AssemblyStopObservation | AssemblyDisposeOutcome | null = null;
  let sessionRequestFailed = false;
  let latestResult: ShutdownResult | null = null;
  let settled = false;
  let exitObservation: ShutdownExitObservation = { kind: 'pending' };
  let exitPromise: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveCompletion!: (result: ShutdownResult) => void;
  const completion = new Promise<ShutdownResult>(resolve => { resolveCompletion = resolve; });

  function recordFailure(stage: string, error: unknown, workRef?: string): void {
    const failure = { stage, error: formatErr(error), ...(workRef !== undefined ? { workRef } : {}) };
    if (!failures.some(existing => JSON.stringify(existing) === JSON.stringify(failure))) {
      failures.push(failure);
    }
  }

  function safeWrite(stage: string, type: string, ...cols: (string | number)[]): ShutdownAuditWrite {
    let outcome: ShutdownAuditWrite['outcome'];
    try {
      outcome = audit.write(type, ...cols);
    } catch (error) {
      outcome = { kind: 'threw', error };
      recordFailure(`audit:${stage}`, error);
    }
    const receipt = { stage, outcome };
    writes.push(receipt);
    persistence.push({
      stage,
      kind: outcome.kind,
      ...('error' in outcome ? { error: formatErr(outcome.error) } : {}),
      ...(outcome.kind === 'committed_with_retention_failure'
        ? { retentionFailures: retentionDetails(outcome) }
        : {}),
    });
    if (outcome.kind !== 'durable') {
      reportError(`[daemon] audit ${stage} outcome=${outcome.kind}: ${formatAuditOutcome(outcome)}`);
    }
    return receipt;
  }

  function readDriver(): ShutdownDriverObservation {
    if (driverObservation?.phase === 'completed') return driverObservation;
    if (!driverHandle) return driverObservation ?? notStartedDriver();
    try {
      const observation = projectDriver(driverHandle.snapshot(), 'requested');
      if (observation.work === 'active') return observation;
      driverObservation = observation;
      return observation;
    } catch (error) {
      // silent: driver snapshot failure is retained and converted to an unknown observation.
      recordFailure('driver:snapshot', error);
      driverObservation = unknownDriver(error, 'requested');
      return driverObservation;
    }
  }

  function readSession(): AssemblyStopObservation | AssemblyDisposeOutcome | null {
    if (sessionObservation && 'kind' in sessionObservation) return sessionObservation;
    if (!sessionHandle || (sessionRequestFailed && sessionObservation?.work === 'unknown')) return sessionObservation;
    try {
      sessionObservation = cloneSession(sessionHandle.snapshot());
    } catch (error) {
      recordFailure('session:snapshot', error);
      sessionObservation = {
        observedAt: new Date().toISOString(),
        work: 'unknown',
        pending: ['session:snapshot'],
        owners: [],
        resources: [{ resource: 'session', state: 'held', error: formatErr(error) }],
        failures: [{ stage: 'session:snapshot', error: formatErr(error) }],
      };
    }
    return sessionObservation;
  }

  function summary(state: DaemonShutdownSummary['state']): DaemonShutdownSummary {
    const driver = readDriver();
    const session = readSession();
    const waitingForDriver = state !== 'in_progress' && driver.work !== 'quiesced'
      ? ['session:final_dispose_waiting_driver']
      : [];
    const owners: AssemblyOwnerWorkObservation[] = [
      driver,
      ...(session?.owners ?? []),
    ];
    const sessionFailures = session ? copyFailures(session.failures) : [];
    const heldSession: AssemblyResourceObservation[] = session === null
      ? [{ resource: 'session', state: 'held' }]
      : [];
    return {
      schemaVersion: 1,
      shutdownId,
      generation: deps.generation,
      firstCause,
      causes: [...causes],
      requestedAt,
      observedAt: new Date().toISOString(),
      budget: { ...budgetObservation },
      state,
      driver,
      session: session ? cloneSession(session) : null,
      owners,
      pending: [...driver.pending, ...(session?.pending ?? []), ...waitingForDriver],
      failures: [
        ...failures.map(failure => ({ ...failure })),
        ...driver.failures.map(failure => ({ ...failure })),
        ...sessionFailures,
      ],
      resources: [...(session?.resources.map(resource => ({ ...resource })) ?? []), ...heldSession],
      persistence: persistence.map(entry => ({
        ...entry,
        ...(entry.retentionFailures ? { retentionFailures: [...entry.retentionFailures] } : {}),
      })),
    };
  }

  function reportDispose(outcome: AuditDisposeOutcome): void {
    for (const observation of outcome.observations) {
      if (observation.kind === 'threw') {
        reportError(`[daemon] audit dispose threw: ${formatErr(observation.error)}`);
      } else if (observation.result?.kind === 'pending_retry' || observation.result?.kind === 'failed_retained') {
        reportError(`[daemon] audit dispose outcome=${observation.result.kind}: ${formatErr(observation.result.error)}`);
      }
    }
  }

  function settle(state: 'completed' | 'deadline', composition?: CompositionObservation): ShutdownResult {
    if (latestResult) return latestResult;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (composition) {
      driverObservation = composition.driver;
      sessionObservation = composition.session;
    }

    const observed = summary(state);
    const driver = observed.driver;
    safeWrite(
      'driver_observation',
      DAEMON_AUDIT_EVENTS.SHUTDOWN_OWNER_OBSERVED,
      `shutdown_id=${observed.shutdownId}`,
      `generation=${observed.generation ?? 'none'}`,
      'owner=driver',
      `phase=${driver.phase}`,
      `observed_at=${driver.observedAt}`,
      `work=${driver.work}`,
      `pending=${JSON.stringify(driver.pending)}`,
      `failures=${JSON.stringify(driver.failures)}`,
      `recovery_refs=${JSON.stringify(driver.recoveryRefs)}`,
    );
    // Owner-write failures/receipts are part of the final summary, before the
    // summary's own write receipt is returned separately to the caller.
    const finalSummary = summary(state);
    const finalWrite = safeWrite(
      'final_observation',
      DAEMON_AUDIT_EVENTS.SHUTDOWN_FINAL_OBSERVATION,
      `shutdown_id=${finalSummary.shutdownId}`,
      `schema_version=1`,
      `generation=${finalSummary.generation ?? 'none'}`,
      `first_cause=${finalSummary.firstCause}`,
      `requested_at=${finalSummary.requestedAt}`,
      `observed_at=${finalSummary.observedAt}`,
      `state=${finalSummary.state}`,
      `summary=${JSON.stringify(finalSummary)}`,
    );



    let auditDispose: ShutdownResult['auditDispose'];
    try {
      auditDispose = deps.instances.auditWriter.disposeWithOutcome();
      reportDispose(auditDispose);
    } catch (error) {
      auditDispose = { kind: 'threw', error };
      reportError(`[daemon] audit flush failed before exit: ${formatErr(error)}`);
    }
    latestResult = { summary: finalSummary, writes: [...writes], finalWrite, exit: exitObservation, auditDispose };
    resolveCompletion(latestResult);
    return latestResult;
  }

  function reportLateComposition(composition: CompositionObservation): void {
    const lateFailures = [
      ...composition.driver.failures,
      ...(composition.session?.failures ?? []),
    ];
    for (const failure of lateFailures) {
      reportError(`[daemon] late shutdown outcome ${failure.stage}: ${failure.error}`);
    }
  }

  async function compose(): Promise<CompositionObservation> {
    if (exitPromise !== null) await exitPromise;
    const driver = await (async (): Promise<ShutdownDriverObservation> => {
      if (!driverHandle) return driverObservation ?? notStartedDriver();
      try {
        const observation = projectDriver(await driverHandle.completion, 'completed');
        if (observation.work === 'active') {
          const error = new Error('driver completion returned active work');
          recordFailure('driver:completion_active', error);
          return unknownDriver(error, 'completed');
        }
        return observation;
      } catch (error) {
        // silent: driver completion failure is retained and converted to an unknown observation.
        recordFailure('driver:completion', error);
        return unknownDriver(error, 'completed');
      }
    })();
    driverObservation = driver;
    if (driver.work !== 'quiesced') {
      return { driver, session: readSession() };
    }

    try {
      const session = cloneSession(await deps.instances.dispose(firstCause));
      sessionObservation = session;
      return { driver, session };
    } catch (error) {
      recordFailure('session:dispose', error);
      const current = readSession();
      const blocked: AssemblyDisposeOutcome = {
        ...(current ?? {
          observedAt: new Date().toISOString(),
          work: 'unknown' as const,
          pending: ['session:dispose'],
          owners: [],
          resources: [{ resource: 'session', state: 'held' as const, error: formatErr(error) }],
          failures: [],
        }),
        kind: 'blocked',
        work: 'unknown',
        pending: [...(current?.pending ?? []), 'session:dispose'],
        failures: [
          ...(current?.failures ?? []),
          { stage: 'session:dispose', error: formatErr(error) },
        ],
      };
      sessionObservation = blocked;
      return { driver, session: blocked };
    }
  }

  function request(cause: string, budget: ShutdownBudget): ShutdownHandle {
    if (handle) {
      causes.push(cause);
      if (!settled) {
        safeWrite(
          'reentry',
          DAEMON_AUDIT_EVENTS.SHUTDOWN_REENTRY_SUPPRESSED,
          `cause=${cause}`,
          `in_progress=${firstCause}`,
          `shutdown_id=${shutdownId}`,
        );
      }
      return handle;
    }

    firstCause = cause;
    causes = [cause];
    requestedAt = new Date().toISOString();
    budgetObservation = budget.kind === 'deadline'
      ? {
          kind: budget.kind,
          timeoutMs: budget.timeoutMs,
          deadlineAt: new Date(Date.now() + budget.timeoutMs).toISOString(),
        }
      : { kind: budget.kind };
    const currentHandle: ShutdownHandle = { snapshot: () => latestResult?.summary ?? summary('in_progress'), completion };
    handle = currentHandle;
    safeWrite(
      'started',
      DAEMON_AUDIT_EVENTS.SHUTDOWN_STARTED,
      `shutdown_id=${shutdownId}`,
      `generation=${deps.generation ?? 'none'}`,
      `cause=${cause}`,
      `requested_at=${requestedAt}`,
      `budget=${budget.kind}`,
      ...(budget.kind === 'deadline' ? [`timeout_ms=${budget.timeoutMs}`, `deadline_at=${budgetObservation.deadlineAt ?? ''}`] : []),
      `failures=${JSON.stringify(failures)}`,
    );

    const driver = deps.driver();
    if (driver) {
      try {
        driverHandle = driver.requestStop();
        driverObservation = projectDriver(driverHandle.snapshot(), 'requested');
        void driverHandle.completion.then(
          observation => { driverObservation = projectDriver(observation, 'completed'); },
          (error: unknown) => {
            recordFailure('driver:completion', error);
            driverObservation = unknownDriver(error, 'completed');
          },
        );
      } catch (error) {
        // silent: driver request failure is retained and converted to an unknown observation.
        recordFailure('driver:request', error);
        driverObservation = unknownDriver(error, 'requested');
        driverHandle = null;
      }
    } else {
      driverObservation = notStartedDriver();
    }

    try {
      sessionHandle = deps.instances.requestDispose(cause);
      sessionObservation = cloneSession(sessionHandle.snapshot());
      void sessionHandle.completion.then(
        observation => {
          if (!sessionObservation || !('kind' in sessionObservation)) {
            sessionObservation = cloneSession(observation);
          }
        },
        (error: unknown) => {
          recordFailure('session:completion', error);
          sessionRequestFailed = true;
          sessionObservation = {
            observedAt: new Date().toISOString(),
            work: 'unknown',
            pending: ['session:completion'],
            owners: [],
            resources: [{ resource: 'session', state: 'held', error: formatErr(error) }],
            failures: [{ stage: 'session:completion', error: formatErr(error) }],
          };
        },
      );
    } catch (error) {
      // silent: session request failure is retained for the shutdown observation.
      recordFailure('session:request', error);
      sessionRequestFailed = true;
    }
    if (sessionRequestFailed && !sessionObservation) {
      sessionObservation = {
        observedAt: new Date().toISOString(),
        work: 'unknown',
        pending: ['session:request'],
        owners: [],
        resources: [{ resource: 'session', state: 'held' }],
        failures: [{ stage: 'session:request', error: 'request or completion failed; see coordinator failures' }],
      };
    }

    const requestedSummary = summary('in_progress');
    exitPromise = (async () => {
      try {
        const result = await deps.exit({
          firstCause: requestedSummary.firstCause,
          requestedAt: requestedSummary.requestedAt,
          pending: [...requestedSummary.pending],
        });
        exitObservation = result === undefined
          ? { kind: 'not_registered' }
          : { kind: 'completed', result: formatUnknown(result) };
      } catch (error) {
        exitObservation = { kind: 'threw', error: formatErr(error) };
        safeWrite(
          'exit_publication',
          DAEMON_AUDIT_EVENTS.CLEANUP_PID_FAILED,
          'context=exit_publication',
          `shutdown_id=${shutdownId}`,
          `reason=${formatErr(error)}`,
        );
      }
    })();

    const operation = compose();
    void operation.then(
      composition => {
        if (settled) reportLateComposition(composition);
        else settle('completed', composition);
      },
      (error: unknown) => {
        recordFailure('coordinator:composition', error);
        if (settled) reportError(`[daemon] late shutdown coordinator failure: ${formatErr(error)}`);
        else settle('completed');
      },
    );

    if (budget.kind === 'deadline') {
      const remaining = Math.max(0, Date.parse(budgetObservation.deadlineAt ?? '') - Date.now());
      timer = setTimeout(() => {
        timer = null;
        if (!settled) settle('deadline');
      }, remaining);
    }
    return currentHandle;
  }

  return {
    request,
    recordFailure: (stage, error) => recordFailure(stage, error),
  };
}

function formatUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, (_key, nested: unknown) => nested instanceof Error ? formatErr(nested) : nested) ?? String(value);
  } catch {
    return formatErr(value);
  }
}

function formatAuditOutcome(outcome: ShutdownAuditWrite['outcome']): string {
  if (outcome.kind === 'durable') return 'append+sync confirmed';
  if (outcome.kind === 'committed_with_retention_failure') {
    return `row durable; retention failures=${retentionDetails(outcome).join(';')}`;
  }
  if (outcome.kind === 'committed_platform_limited') {
    return `row appended; sync unconfirmed path=${outcome.path} error=${formatErr(outcome.error)}`;
  }
  if (outcome.kind === 'pending_fallback') {
    return `primary append failed; fallback pending path=${outcome.path} error=${formatErr(outcome.error)}`;
  }
  return formatErr(outcome.error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isWork(value: unknown): boolean {
  return value === 'active' || value === 'quiesced' || value === 'unknown';
}

function isFailureArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => isRecord(item)
    && typeof item.stage === 'string'
    && typeof item.error === 'string'
    && (item.workRef === undefined || typeof item.workRef === 'string'));
}

function isOwnerArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => isRecord(item)
    && typeof item.owner === 'string'
    && typeof item.phase === 'string'
    && typeof item.observedAt === 'string'
    && isWork(item.work)
    && isStringArray(item.pending)
    && isFailureArray(item.failures)
    && isStringArray(item.recoveryRefs));
}

function isResourceArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => isRecord(item)
    && typeof item.resource === 'string'
    && (item.state === 'held' || item.state === 'closed' || item.state === 'failed' || item.state === 'not_created')
    && (item.error === undefined || typeof item.error === 'string'));
}

function isSession(value: unknown): boolean {
  return isRecord(value)
    && typeof value.observedAt === 'string'
    && isWork(value.work)
    && isStringArray(value.pending)
    && isOwnerArray(value.owners)
    && isResourceArray(value.resources)
    && isFailureArray(value.failures)
    && (value.kind === undefined || value.kind === 'complete' || value.kind === 'partial_failure' || value.kind === 'blocked');
}

function isDaemonShutdownSummary(value: unknown): value is DaemonShutdownSummary {
  if (!isRecord(value) || !isRecord(value.driver) || !isRecord(value.budget)) return false;
  return value.schemaVersion === 1
    && typeof value.shutdownId === 'string'
    && value.shutdownId.length > 0
    && (typeof value.generation === 'string' || value.generation === null)
    && typeof value.firstCause === 'string'
    && isStringArray(value.causes)
    && typeof value.requestedAt === 'string'
    && typeof value.observedAt === 'string'
    && (value.state === 'in_progress' || value.state === 'completed' || value.state === 'deadline')
    && (value.budget.kind === 'deadline' || value.budget.kind === 'existing_unbounded')
    && (value.budget.kind !== 'deadline' || (typeof value.budget.timeoutMs === 'number' && typeof value.budget.deadlineAt === 'string'))
    && value.driver.owner === 'driver'
    && (value.driver.phase === 'not_started' || value.driver.phase === 'requested' || value.driver.phase === 'completed')
    && typeof value.driver.observedAt === 'string'
    && isWork(value.driver.work)
    && isStringArray(value.driver.pending)
    && isFailureArray(value.driver.failures)
    && isStringArray(value.driver.recoveryRefs)
    && (value.session === null || isSession(value.session))
    && isOwnerArray(value.owners)
    && isStringArray(value.pending)
    && isFailureArray(value.failures)
    && isResourceArray(value.resources)
    && Array.isArray(value.persistence)
    && value.persistence.every(item => isRecord(item) && typeof item.stage === 'string' && typeof item.kind === 'string');
}
