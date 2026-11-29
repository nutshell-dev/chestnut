/**
 * Watchdog-owned stepwise disposition (phase 2280 B07).
 *
 * Watchdog inspects its own persisted owner record, keeps the full opaque
 * ProcessRef and drives L1 one technical step at a time. Every returned step is
 * persisted in the watchdog-owned journal before the next call. When the owner
 * record is not provably alive, the observation is retained; no signal or fresh
 * authority is invented from a bare pid.
 */
import {
  advanceTermination,
  beginTermination,
  type ProcessEvidence,
  type TerminationCheckpoint,
  type TerminationStep,
  type TerminationTiming,
} from '../foundation/process-exec/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import { watchdogOwnedTerminationRef } from './process-capabilities.js';
import {
  digestWatchdogRecord,
  getWatchdogFinalPath,
  getWatchdogRequestPath,
  getWatchdogStepPath,
  getWatchdogTargetPath,
  publishWatchdogRecord,
  readWatchdogSteps,
  type WatchdogDispositionFinalRecord,
  type WatchdogDispositionRequestRecord,
  type WatchdogDispositionStepRecord,
  type WatchdogDispositionTargetRecord,
  type WatchdogPublishResult,
  type WatchdogStepReturnKind,
} from './disposition-records.js';
import type { WatchdogDispositionDeps, WatchdogProcessDeps } from './types.js';

const MAX_STEPS_PER_TARGET = 100;

export interface WatchdogDispositionTarget {
  readonly requestId: string;
  readonly targetId: string;
  readonly attemptId: string;
  readonly workspaceRoot: string;
  readonly watchdogGenerationId: string;
  readonly actorRef: string;
  readonly cause: string;
  readonly pid: number;
  /** Persisted owner record identity (schema 2 process_ref or legacy schema 1 shape). */
  readonly processRefInput: unknown;
  readonly timing: TerminationTiming;
}

export interface WatchdogDispositionAdapters extends WatchdogDispositionDeps {
  readonly begin?: typeof beginTermination;
  readonly advance?: typeof advanceTermination;
  readonly inspectDeps?: WatchdogProcessDeps;
}

export type WatchdogDispositionReceipt =
  | {
      readonly kind: 'complete';
      readonly outcome: 'gone' | 'still_alive';
      readonly evidenceId: string;
      readonly steps: number;
    }
  | {
      readonly kind: 'retained';
      readonly observation: 'gone' | 'unknown';
      readonly reason: string;
      readonly evidenceId: string;
    }
  | {
      readonly kind: 'blocked';
      readonly stage: 'records' | 'l1';
      readonly evidenceId: string;
      readonly cause?: unknown;
    };

function returnKindOf(step: TerminationStep): WatchdogStepReturnKind {
  if (step.kind === 'progress') return 'progress';
  if (step.kind === 'complete') return 'complete';
  return 'blocked';
}

function stepEvidence(step: TerminationStep): ProcessEvidence {
  return step.evidence;
}

function sleepUntil(atMs: number, adapters: WatchdogDispositionAdapters): Promise<void> {
  const now = adapters.now?.() ?? Date.now();
  const delay = Math.max(0, atMs - now);
  const sleep = adapters.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  return sleep(delay);
}

function retained(
  fact: Extract<ReturnType<typeof watchdogOwnedTerminationRef>, { kind: 'retained' }>,
): WatchdogDispositionReceipt {
  return {
    kind: 'retained',
    observation: fact.observation,
    reason: fact.reason,
    evidenceId: fact.evidenceId,
  };
}

function recordBlocked(
  evidenceId: string,
  cause?: unknown,
): WatchdogDispositionReceipt {
  return { kind: 'blocked', stage: 'records', evidenceId, ...(cause !== undefined ? { cause } : {}) };
}

/**
 * Drive one watchdog-owned target. The caller supplies the exact persisted
 * owner identity and request ids; this function never scans for a replacement.
 */
export async function driveWatchdogDisposition(
  fs: FileSystem,
  target: WatchdogDispositionTarget,
  adapters: WatchdogDispositionAdapters = {},
): Promise<WatchdogDispositionReceipt> {
  const ownedRef = watchdogOwnedTerminationRef(
    target.processRefInput,
    target.pid,
    adapters.inspectDeps,
  );
  if (ownedRef.kind !== 'alive') return retained(ownedRef);

  const request: WatchdogDispositionRequestRecord = {
    version: 1,
    kind: 'request',
    requestId: target.requestId,
    workspaceRoot: target.workspaceRoot,
    watchdogGenerationId: target.watchdogGenerationId,
    actorRef: target.actorRef,
    cause: target.cause,
    targetIds: [target.targetId],
    createdAt: new Date().toISOString(),
  };
  const requestPublished = publishWatchdogRecord(
    fs, getWatchdogRequestPath(target.requestId), request,
  );
  if (requestPublished.kind === 'blocked') {
    return recordBlocked(`request_record_blocked:${requestPublished.stage}`, requestPublished.cause);
  }

  const ref = ownedRef.ref;
  const targetRecord: WatchdogDispositionTargetRecord = {
    version: 1,
    kind: 'target',
    requestId: target.requestId,
    targetId: target.targetId,
    attemptId: target.attemptId,
    workspaceRoot: target.workspaceRoot,
    watchdogGenerationId: target.watchdogGenerationId,
    processRef: ref,
    ownership: {
      kind: 'owned',
      evidenceId: `watchdog-owner:${target.watchdogGenerationId}:${target.actorRef}`,
    },
    createdAt: new Date().toISOString(),
  };
  const targetPublished = publishWatchdogRecord(
    fs,
    getWatchdogTargetPath(target.requestId, target.targetId, target.attemptId),
    targetRecord,
  );
  if (targetPublished.kind === 'blocked') {
    return recordBlocked(`target_record_blocked:${targetPublished.stage}`, targetPublished.cause);
  }

  const recovered = readWatchdogSteps(fs, target.requestId, target.targetId, target.attemptId);
  if (recovered.kind === 'malformed') {
    return recordBlocked(`step_records_malformed:${recovered.record}`, recovered.cause);
  }
  const begin = adapters.begin ?? beginTermination;
  const advance = adapters.advance ?? advanceTermination;
  const last = recovered.kind === 'ok' ? recovered.steps.at(-1) : undefined;
  let previousDigest = last?.digest ?? null;
  let seq = recovered.kind === 'ok' ? recovered.steps.length : 0;
  let step: TerminationStep = last !== undefined && last.record.checkpoint !== null
    ? await advance({ kind: 'recover', stored: last.record.checkpoint })
    : begin(ref, target.timing);

  for (let iteration = 0; iteration < MAX_STEPS_PER_TARGET; iteration += 1) {
    seq += 1;
    const record: WatchdogDispositionStepRecord = {
      version: 1,
      kind: 'step',
      requestId: target.requestId,
      targetId: target.targetId,
      attemptId: target.attemptId,
      seq,
      workspaceRoot: target.workspaceRoot,
      watchdogGenerationId: target.watchdogGenerationId,
      returnKind: returnKindOf(step),
      checkpoint: step.checkpoint,
      evidence: stepEvidence(step),
      previousDigest,
      createdAt: new Date().toISOString(),
    };
    const published = publishWatchdogRecord(
      fs,
      getWatchdogStepPath(target.requestId, target.targetId, target.attemptId, seq),
      record,
    );
    const stepPath = getWatchdogStepPath(target.requestId, target.targetId, target.attemptId, seq);
    if (published.kind === 'durable' || published.kind === 'existing_same') {
      previousDigest = digestWatchdogRecord(fs.readSync(stepPath));
    } else {
      return recordBlocked(`step_record_blocked:${published.stage}:${seq}`, published.cause);
    }

    if (step.kind === 'complete') {
      const final = publishFinal(fs, target, step.outcome, seq);
      if (final.kind === 'blocked') {
        return recordBlocked(`final_record_blocked:${final.stage}`, final.cause);
      }
      return {
        kind: 'complete',
        outcome: step.outcome,
        evidenceId: `step:${stepPath}`,
        steps: seq,
      };
    }
    if (step.kind === 'blocked') {
      const final = publishFinal(fs, target, 'unknown', seq);
      if (final.kind === 'blocked') {
        return recordBlocked(`final_record_blocked:${final.stage}`, final.cause);
      }
      return {
        kind: 'blocked',
        stage: 'l1',
        evidenceId: `step_blocked:${step.reason}:${stepPath}`,
      };
    }
    if (step.next.kind === 'wait') await sleepUntil(step.next.atMs, adapters);
    step = await advance({ kind: 'continue', checkpoint: step.checkpoint as TerminationCheckpoint });
  }
  const exhausted = publishFinal(fs, target, 'unknown', seq);
  if (exhausted.kind === 'blocked') {
    return recordBlocked(`final_record_blocked:${exhausted.stage}`, exhausted.cause);
  }
  return {
    kind: 'blocked',
    stage: 'l1',
    evidenceId: `step_budget_exhausted:${target.requestId}:${target.targetId}`,
  };
}

function publishFinal(
  fs: FileSystem,
  target: WatchdogDispositionTarget,
  outcome: 'gone' | 'still_alive' | 'unknown',
  steps: number,
): WatchdogPublishResult {
  const final: WatchdogDispositionFinalRecord = {
    version: 1,
    kind: 'final',
    requestId: target.requestId,
    workspaceRoot: target.workspaceRoot,
    watchdogGenerationId: target.watchdogGenerationId,
    outcome: outcome === 'gone' ? 'complete' : 'blocked',
    summary: outcome === 'gone'
      ? `watchdog target disposed in ${steps} step(s)`
      : `watchdog target incomplete: ${outcome} after ${steps} step(s)`,
    targets: [{
      targetId: target.targetId,
      outcome,
      evidenceId: `final:${target.requestId}:${target.targetId}`,
    }],
    createdAt: new Date().toISOString(),
  };
  return publishWatchdogRecord(fs, getWatchdogFinalPath(target.requestId), final);
}
