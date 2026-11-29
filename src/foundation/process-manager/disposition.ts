/**
 * @module L2a.ProcessManager.Disposition
 *
 * Owner-authorized process disposition (phase 2280 B05).
 *
 * Candidate targets come only from this resource's own generation records; host
 * argv scans are diagnostics, never authorization. Each target is driven one
 * L1 technical step at a time, and every returned step is published as an
 * immutable operation record before the next call. A persisted checkpoint is
 * recovered through L1 before any new signal, and a failed step record stops
 * further driving of that target.
 */
import * as path from 'node:path';
import { newUuid } from '../node-utils/index.js';
import type { ProcessEvidence, ProcessRef } from '../process-exec/index.js';
import {
  advanceTermination,
  beginTermination,
  encodeProcessEvidence,
  type TerminationCheckpoint,
  type TerminationStep,
  type TerminationTiming,
} from '../process-exec/index.js';
import { isFileNotFound } from '../fs/index.js';
import { DAEMON_SHUTDOWN_GRACE_MS, PROCESS_STOP_POLL_INTERVAL_MS, SIGKILL_DEAD_VERIFY_GRACE_MS } from './constants.js';
import {
  getActiveDir,
  getRetiredDirFor,
  inspectActive,
  inspectRetiredGeneration,
  PID_FILE,
} from './generation.js';
import {
  digestOperationRecord,
  getOperationsDir,
  getOperationStepPath,
  getOperationFinalPath,
  publishFinalRecord,
  publishRequestRecord,
  publishStepRecord,
  publishTargetRecord,
  type OperationResourceIdentity,
  type OperationStepReturnKind,
} from './operation-records.js';
import { decodeProcessFact, readPersistentPidFact } from './process-facts.js';
import { PROCESS_DIR_NAME } from './paths.js';
import type { DaemonDir, ProcessManagerContext } from './types.js';

const RECONCILE_ACTOR = 'pm-owned-disposition';
const RETIRED_DIR = 'retired';
const LEGACY_REF_UNREADABLE = 'process_identity_unavailable';

export interface DispositionTiming extends TerminationTiming {}

export interface DispositionAdapters {
  readonly begin?: typeof beginTermination;
  readonly advance?: typeof advanceTermination;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface OwnedDispositionTarget {
  readonly targetId: string;
  readonly generationId: string;
  readonly location: 'active' | 'retired';
  readonly processRef: string | null;
  readonly ownershipEvidenceId: string;
}

export interface DispositionProblem {
  readonly source: string;
  readonly reason:
    | 'root_missing'
    | 'list_failed'
    | 'retired_not_directory'
    | 'generation_read_failed'
    | 'generation_malformed'
    | 'pid_missing'
    | 'pid_mismatch'
    | 'pid_read_failed';
  readonly evidenceId: string;
  readonly evidence: ProcessEvidence;
}

export interface OwnedTargets {
  readonly targets: readonly OwnedDispositionTarget[];
  readonly problems: readonly DispositionProblem[];
}

export type DispositionTargetOutcome = 'gone' | 'still_alive' | 'unknown' | 'foreign';

export interface DispositionTargetResult {
  readonly generationId: string;
  readonly outcome: DispositionTargetOutcome;
  readonly evidenceId: string;
}

export interface DispositionReceipt {
  readonly kind: 'complete' | 'blocked';
  readonly requestId: string;
  readonly summary: string;
  readonly targets: readonly DispositionTargetResult[];
  readonly problems?: readonly DispositionProblem[];
}

export interface ReconcileOptions {
  readonly cause: string;
  readonly timing?: DispositionTiming;
  readonly adapters?: DispositionAdapters;
  /** `retired` is the spawn-cleanup selection; `all` also includes the active owner. */
  readonly selection?: 'retired' | 'all';
}

function candidateProblem(
  source: string,
  reason: DispositionProblem['reason'],
  evidence: ProcessEvidence,
): DispositionProblem {
  return {
    source,
    reason,
    evidenceId: `candidate:${source}:${reason}`,
    evidence,
  };
}

function readProblem(
  source: string,
  reason: DispositionProblem['reason'],
  detail: unknown,
): DispositionProblem {
  return candidateProblem(source, reason, encodeProcessEvidence(Date.now(), [{
    operation: 'candidate_read', outcome: reason, source, detail,
  }]));
}

function generationProblem(
  generationId: string,
  generation: ReturnType<typeof inspectRetiredGeneration>,
): DispositionProblem {
  if (generation.status === 'malformed') {
    return readProblem(
      `retired:${generationId}`,
      generation.source === 'read' ? 'generation_read_failed' : 'generation_malformed',
      generation.cause,
    );
  }
  return readProblem(
    `retired:${generationId}`,
    'generation_malformed',
    generation.status === 'none' ? 'generation_missing' : 'generation_identity_mismatch',
  );
}

function activeTarget(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  problems: DispositionProblem[],
): OwnedDispositionTarget | undefined {
  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'none') return undefined;
  if (active.status === 'malformed') {
    problems.push(readProblem('active:generation', 'generation_malformed', active.cause));
    return undefined;
  }
  const pidPath = path.join(getActiveDir(daemonDir), PID_FILE);
  const pid = readPersistentPidFact(ctx, pidPath);
  if (pid.kind !== 'ok') {
    problems.push(pid.kind === 'missing'
      ? readProblem(pidPath, 'pid_missing', active.record.generation_id)
      : readProblem(pidPath, 'pid_read_failed', { stage: pid.stage, evidence: pid.evidence }));
    return undefined;
  }
  if (pid.record.generation_id !== active.record.generation_id) {
    problems.push(readProblem(pidPath, 'pid_mismatch', active.record.generation_id));
    return undefined;
  }
  const decoded = decodeProcessFact(pid.record);
  return {
    targetId: active.record.generation_id,
    generationId: active.record.generation_id,
    location: 'active',
    processRef: decoded.kind === 'decoded' ? decoded.value : null,
    ownershipEvidenceId: `active:${active.record.generation_id}`,
  };
}

function retiredTargets(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  problems: DispositionProblem[],
): OwnedDispositionTarget[] {
  const retiredRoot = path.join(daemonDir, 'status', PROCESS_DIR_NAME, RETIRED_DIR);
  let entries;
  try {
    entries = ctx.fs.listSync(retiredRoot, { includeDirs: true });
  } catch (error) {
    // E01: only a provable absent optional directory under a live resource root
    // is an empty candidate set. Every other outcome keeps its source and cause.
    if (!isFileNotFound(error)) {
      problems.push(readProblem(retiredRoot, 'list_failed', error));
      return [];
    }
    // NodeFileSystem reports both ENOENT and non-directories as
    // FileNotFoundError; a missing root or a non-directory path is unknown,
    // never "no owned targets".
    if (!ctx.fs.existsSync(daemonDir)) {
      problems.push(readProblem(daemonDir, 'root_missing', error));
      return [];
    }
    if (ctx.fs.existsSync(retiredRoot)) {
      problems.push(readProblem(retiredRoot, 'retired_not_directory', error));
      return [];
    }
    return [];
  }
  const targets: OwnedDispositionTarget[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const generationDir = getRetiredDirFor(daemonDir, entry.name);
    const generation = inspectRetiredGeneration(ctx, daemonDir, entry.name);
    if (generation.status !== 'ok' || generation.record.generation_id !== entry.name) {
      problems.push(generationProblem(entry.name, generation));
      continue;
    }
    const pidPath = path.join(generationDir, PID_FILE);
    const pid = readPersistentPidFact(ctx, pidPath);
    if (pid.kind !== 'ok') {
      problems.push(pid.kind === 'missing'
        ? readProblem(pidPath, 'pid_missing', entry.name)
        : readProblem(pidPath, 'pid_read_failed', { stage: pid.stage, evidence: pid.evidence }));
      continue;
    }
    if (pid.record.generation_id !== entry.name) {
      problems.push(readProblem(pidPath, 'pid_mismatch', entry.name));
      continue;
    }
    const decoded = decodeProcessFact(pid.record);
    targets.push({
      targetId: entry.name,
      generationId: entry.name,
      location: 'retired',
      processRef: decoded.kind === 'decoded' ? decoded.value : null,
      ownershipEvidenceId: `retired:${entry.name}`,
    });
  }
  return targets;
}

/**
 * Collect only targets this resource can prove it owns. Spawning generations
 * are deliberately excluded: a concurrent spawn is the legitimate winner, not
 * an orphan. Host argv scanning is never consulted here.
 */
export function collectOwnedDispositionTargets(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  selection: 'retired' | 'all' = 'all',
): OwnedTargets {
  const problems: DispositionProblem[] = [];
  const targets: OwnedDispositionTarget[] = [];
  if (selection === 'all') {
    const active = activeTarget(ctx, daemonDir, problems);
    if (active !== undefined) targets.push(active);
  }
  targets.push(...retiredTargets(ctx, daemonDir, problems));
  return { targets, problems };
}

function timingFrom(options: ReconcileOptions): DispositionTiming {
  return options.timing ?? {
    graceMs: DAEMON_SHUTDOWN_GRACE_MS,
    confirmMs: SIGKILL_DEAD_VERIFY_GRACE_MS,
    pollIntervalMs: PROCESS_STOP_POLL_INTERVAL_MS,
  };
}

function evidenceOf(step: TerminationStep): ProcessEvidence {
  return step.evidence;
}

function returnKindOf(step: TerminationStep): OperationStepReturnKind {
  if (step.kind === 'progress') return 'progress';
  if (step.kind === 'complete') return 'complete';
  return 'blocked';
}

function sleepUntil(atMs: number, adapters: DispositionAdapters): Promise<void> {
  const now = adapters.now?.() ?? Date.now();
  const delay = Math.max(0, atMs - now);
  const sleep = adapters.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  return sleep(delay);
}

const MAX_STEPS_PER_TARGET = 100;

/**
 * Drive one owned target until L1 reports a terminal step. Every technical step
 * is published before the next call; a blocked publication stops this target.
 */
async function driveTarget(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  requestId: string,
  resource: OperationResourceIdentity,
  target: OwnedDispositionTarget,
  timing: DispositionTiming,
  adapters: DispositionAdapters,
  previousDigestRef: { value: string | null },
): Promise<DispositionTargetResult> {
  const opsDir = getOperationsDir(daemonDir);
  const begin = adapters.begin ?? beginTermination;
  const advance = adapters.advance ?? advanceTermination;

  const targetRecord = publishTargetRecord(ctx.fs, opsDir, {
    version: 1,
    kind: 'target',
    requestId,
    targetId: target.targetId,
    attemptId: 'attempt-1',
    resource,
    targetRef: target.processRef ?? LEGACY_REF_UNREADABLE,
    targetGenerationId: target.generationId,
    ownership: { kind: 'owned', evidenceId: target.ownershipEvidenceId },
    authorization: { decision: 'allowed', evidenceId: `authorization:${target.ownershipEvidenceId}` },
    createdAt: new Date().toISOString(),
  });
  if (targetRecord.kind !== 'durable' && targetRecord.kind !== 'existing_same') {
    return {
      generationId: target.generationId,
      outcome: 'unknown',
      evidenceId: `target_record_blocked:${targetRecord.stage}`,
    };
  }
  if (target.processRef === null) {
    return {
      generationId: target.generationId,
      outcome: 'unknown',
      evidenceId: `identity_unavailable:${target.generationId}`,
    };
  }

  let step: TerminationStep = begin(target.processRef as ProcessRef, timing);
  let seq = 0;
  for (let iteration = 0; iteration < MAX_STEPS_PER_TARGET; iteration += 1) {
    seq += 1;
    const returnKind = returnKindOf(step);
    const published = publishStepRecord(ctx.fs, opsDir, {
      version: 1,
      kind: 'step',
      requestId,
      targetId: target.targetId,
      attemptId: 'attempt-1',
      seq,
      resource,
      returnKind,
      checkpoint: step.kind === 'blocked' && step.checkpoint === null ? null : step.checkpoint,
      evidence: evidenceOf(step),
      // The L1 step and its evidence are in hand before publication; durability
      // of the owner record is checked separately below.
      l1Result: { visible: true, durability: 'durable' },
      previousDigest: previousDigestRef.value,
      createdAt: new Date().toISOString(),
    });
    const stepPath = getOperationStepPath(opsDir, requestId, target.targetId, 'attempt-1', seq);
    if (published.kind === 'durable') {
      previousDigestRef.value = digestOperationRecord(ctx.fs.readSync(stepPath));
    } else if (published.kind === 'existing_same') {
      previousDigestRef.value = digestOperationRecord(ctx.fs.readSync(stepPath));
    } else {
      return {
        generationId: target.generationId,
        outcome: 'unknown',
        evidenceId: `step_record_blocked:${published.stage}:${target.generationId}`,
      };
    }

    if (step.kind === 'complete') {
      return {
        generationId: target.generationId,
        outcome: step.outcome,
        evidenceId: `step:${stepPath}`,
      };
    }
    if (step.kind === 'blocked') {
      return {
        generationId: target.generationId,
        outcome: 'unknown',
        evidenceId: `step_blocked:${step.reason}:${target.generationId}`,
      };
    }
    if (step.next.kind === 'wait') {
      await sleepUntil(step.next.atMs, adapters);
    }
    const checkpoint = step.checkpoint as TerminationCheckpoint;
    step = await advance({ kind: 'continue', checkpoint });
  }
  return {
    generationId: target.generationId,
    outcome: 'unknown',
    evidenceId: `step_budget_exhausted:${target.generationId}`,
  };
}

/**
 * Reconcile this resource's owned targets and return a lossless per-target
 * receipt. The request, target, each step and the final summary are separate
 * immutable records.
 */
export async function reconcileOwnedProcesses(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  options: ReconcileOptions,
): Promise<DispositionReceipt> {
  const requestId = newUuid();
  const opsDir = getOperationsDir(daemonDir);
  const collected = collectOwnedDispositionTargets(ctx, daemonDir, options.selection ?? 'all');
  const resource: OperationResourceIdentity = { daemonDir, incarnationId: requestId };
  const targets: DispositionTargetResult[] = [];

  if (collected.problems.length > 0) {
    // A failed candidate read means the selection is incomplete: no new signal
    // may be driven. Already-read targets are preserved as not-started facts,
    // not reset into "no targets".
    for (const target of collected.targets) {
      targets.push({
        generationId: target.generationId,
        outcome: 'unknown',
        evidenceId: `not_started:candidate_read_failed:${target.generationId}`,
      });
    }
    return {
      kind: 'blocked',
      requestId,
      summary: `candidate read failed: ${
        collected.problems.map(problem => `${problem.source}=${problem.reason}`).join(', ')
      }`,
      targets,
      problems: collected.problems,
    };
  }

  if (collected.targets.length === 0) {
    return {
      kind: 'complete',
      requestId,
      summary: 'no owned targets',
      targets: [],
    };
  }

  const request = publishRequestRecord(ctx.fs, opsDir, {
    version: 1,
    kind: 'request',
    requestId,
    resource,
    generationId: collected.targets[0]?.generationId ?? null,
    actorRef: RECONCILE_ACTOR,
    cause: options.cause,
    previousIntentRevision: null,
    targets: collected.targets.map(target => target.targetId),
    createdAt: new Date().toISOString(),
  });
  if (request.kind !== 'durable' && request.kind !== 'existing_same') {
    return {
      kind: 'blocked',
      requestId,
      summary: `request record blocked at ${request.stage}`,
      targets: [...targets],
    };
  }

  const timing = timingFrom(options);
  const adapters = options.adapters ?? {};
  for (const target of collected.targets) {
    const previousDigestRef = { value: null as string | null };
    targets.push(await driveTarget(
      ctx, daemonDir, requestId, resource, target, timing, adapters, previousDigestRef,
    ));
  }

  const allGone = targets.every(target => target.outcome === 'gone');
  const kind = allGone ? 'complete' : 'blocked';
  const summary = allGone
    ? `disposed ${targets.length} owned target(s)`
    : `owned targets incomplete: ${targets.map(target => `${target.generationId}=${target.outcome}`).join(',')}`;
  const final = publishFinalRecord(ctx.fs, opsDir, {
    version: 1,
    kind: 'final',
    requestId,
    resource,
    outcome: kind,
    summary,
    targets: targets.map(target => ({
      targetId: target.generationId,
      outcome: target.outcome,
      evidenceId: target.evidenceId,
    })),
    createdAt: new Date().toISOString(),
  });
  if (final.kind !== 'durable' && final.kind !== 'existing_same') {
    return {
      kind: 'blocked',
      requestId,
      summary: `final record blocked at ${final.stage}; ${summary}`,
      targets,
    };
  }
  return { kind, requestId, summary, targets };
}

/** Exposes the final record path for diagnostics; not part of the public barrel. */
export function getDispositionFinalPath(daemonDir: DaemonDir, requestId: string): string {
  return getOperationFinalPath(getOperationsDir(daemonDir), requestId);
}
