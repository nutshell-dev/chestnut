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
  confirmWatchdogRecordDurable,
  digestWatchdogRecord,
  getWatchdogFinalPath,
  getWatchdogRequestPath,
  getWatchdogStepPath,
  getWatchdogTargetPath,
  publishWatchdogRecord,
  readWatchdogRecord,
  readWatchdogSteps,
  type WatchdogDispositionFinalRecord,
  type WatchdogDispositionRequestRecord,
  type WatchdogDispositionStepRecord,
  type WatchdogDispositionTargetRecord,
  type WatchdogPublishResult,
  type WatchdogStepRecovery,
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

type Ensured<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'blocked'; readonly receipt: WatchdogDispositionReceipt };

function conflictBlocked(evidenceId: string, cause?: unknown): Ensured<never> {
  return { kind: 'blocked', receipt: recordBlocked(evidenceId, cause) };
}

function requestIdentityConflict(
  request: WatchdogDispositionRequestRecord,
  target: WatchdogDispositionTarget,
): string | undefined {
  if (request.requestId !== target.requestId) return 'request_id';
  if (request.workspaceRoot !== target.workspaceRoot) return 'workspace_root';
  if (request.watchdogGenerationId !== target.watchdogGenerationId) return 'watchdog_generation';
  if (request.cause !== target.cause) return 'cause';
  if (request.targetIds.length !== 1 || request.targetIds[0] !== target.targetId) return 'target_ids';
  return undefined;
}

function targetIdentityConflict(
  record: WatchdogDispositionTargetRecord,
  target: WatchdogDispositionTarget,
  ref: string,
): string | undefined {
  if (record.requestId !== target.requestId) return 'request_id';
  if (record.targetId !== target.targetId) return 'target_id';
  if (record.attemptId !== target.attemptId) return 'attempt_id';
  if (record.workspaceRoot !== target.workspaceRoot) return 'workspace_root';
  if (record.watchdogGenerationId !== target.watchdogGenerationId) return 'watchdog_generation';
  if (record.processRef !== ref) return 'process_ref';
  return undefined;
}

function finalIdentityConflict(
  final: WatchdogDispositionFinalRecord,
  target: WatchdogDispositionTarget,
): string | undefined {
  if (final.requestId !== target.requestId) return 'request_id';
  if (final.workspaceRoot !== target.workspaceRoot) return 'workspace_root';
  if (final.watchdogGenerationId !== target.watchdogGenerationId) return 'watchdog_generation';
  if (!final.targets.some(entry => entry.targetId === target.targetId)) return 'target_id';
  return undefined;
}

/**
 * First-attempt publishes a fresh request; every re-entry reads the original,
 * proves the semantic identity still matches this action and confirms
 * durability from the original bytes. The original createdAt is never replaced.
 */
function ensureRequest(
  fs: FileSystem,
  target: WatchdogDispositionTarget,
): Ensured<WatchdogDispositionRequestRecord> {
  const requestPath = getWatchdogRequestPath(target.requestId);
  const existing = readWatchdogRecord(fs, requestPath);
  if (existing.kind === 'malformed') {
    return conflictBlocked('request_record_malformed', existing.cause);
  }
  if (existing.kind === 'ok') {
    if (existing.record.kind !== 'request') return conflictBlocked('request_record_kind_conflict');
    const conflict = requestIdentityConflict(existing.record, target);
    if (conflict !== undefined) return conflictBlocked(`request_identity_conflict:${conflict}`);
    const durable = confirmWatchdogRecordDurable(fs, requestPath);
    if (durable.kind !== 'durable') {
      return conflictBlocked(`request_record_not_durable:${durable.stage}`, durable.cause);
    }
    return { kind: 'ok', value: existing.record };
  }
  const fresh: WatchdogDispositionRequestRecord = {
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
  const published = publishWatchdogRecord(fs, requestPath, fresh);
  if (published.kind === 'durable') return { kind: 'ok', value: fresh };
  if (published.kind === 'existing_same') {
    const reread = readWatchdogRecord(fs, requestPath);
    if (reread.kind !== 'ok' || reread.record.kind !== 'request') {
      return conflictBlocked(
        'request_record_reread_failed',
        reread.kind === 'malformed' ? reread.cause : undefined,
      );
    }
    const conflict = requestIdentityConflict(reread.record, target);
    if (conflict !== undefined) return conflictBlocked(`request_identity_conflict:${conflict}`);
    const durable = confirmWatchdogRecordDurable(fs, requestPath);
    if (durable.kind !== 'durable') {
      return conflictBlocked(`request_record_not_durable:${durable.stage}`, durable.cause);
    }
    return { kind: 'ok', value: reread.record };
  }
  return conflictBlocked(`request_record_blocked:${published.stage}`, published.cause);
}

function ensureTarget(
  fs: FileSystem,
  target: WatchdogDispositionTarget,
  ref: string,
  hasSteps: boolean,
): Ensured<WatchdogDispositionTargetRecord> {
  const targetPath = getWatchdogTargetPath(target.requestId, target.targetId, target.attemptId);
  const existing = readWatchdogRecord(fs, targetPath);
  if (existing.kind === 'malformed') {
    return conflictBlocked('target_record_malformed', existing.cause);
  }
  if (existing.kind === 'ok') {
    if (existing.record.kind !== 'target') return conflictBlocked('target_record_kind_conflict');
    const conflict = targetIdentityConflict(existing.record, target, ref);
    if (conflict !== undefined) return conflictBlocked(`target_identity_conflict:${conflict}`);
    const durable = confirmWatchdogRecordDurable(fs, targetPath);
    if (durable.kind !== 'durable') {
      return conflictBlocked(`target_record_not_durable:${durable.stage}`, durable.cause);
    }
    return { kind: 'ok', value: existing.record };
  }
  if (hasSteps) {
    // Steps cannot be attributed to a process ref without the frozen target.
    return conflictBlocked('target_record_missing_after_steps');
  }
  const fresh: WatchdogDispositionTargetRecord = {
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
  const published = publishWatchdogRecord(fs, targetPath, fresh);
  if (published.kind === 'durable') return { kind: 'ok', value: fresh };
  if (published.kind === 'existing_same') {
    const reread = readWatchdogRecord(fs, targetPath);
    if (reread.kind !== 'ok' || reread.record.kind !== 'target') {
      return conflictBlocked(
        'target_record_reread_failed',
        reread.kind === 'malformed' ? reread.cause : undefined,
      );
    }
    const conflict = targetIdentityConflict(reread.record, target, ref);
    if (conflict !== undefined) return conflictBlocked(`target_identity_conflict:${conflict}`);
    const durable = confirmWatchdogRecordDurable(fs, targetPath);
    if (durable.kind !== 'durable') {
      return conflictBlocked(`target_record_not_durable:${durable.stage}`, durable.cause);
    }
    return { kind: 'ok', value: reread.record };
  }
  return conflictBlocked(`target_record_blocked:${published.stage}`, published.cause);
}

function readValidatedSteps(
  fs: FileSystem,
  target: WatchdogDispositionTarget,
): Ensured<readonly WatchdogStepRecovery[]> {
  const steps = readWatchdogSteps(fs, target.requestId, target.targetId, target.attemptId);
  if (steps.kind === 'malformed') {
    return conflictBlocked(`step_records_malformed:${steps.record}`, steps.cause);
  }
  const recovered = steps.kind === 'ok' ? steps.steps : [];
  for (const step of recovered) {
    if (step.record.workspaceRoot !== target.workspaceRoot
      || step.record.watchdogGenerationId !== target.watchdogGenerationId) {
      return conflictBlocked(`step_records_identity_conflict:${step.record.seq}`);
    }
  }
  return { kind: 'ok', value: recovered };
}

function finishedReceipt(
  final: WatchdogDispositionFinalRecord,
  target: WatchdogDispositionTarget,
  steps: number,
): WatchdogDispositionReceipt {
  const outcome = final.targets.find(entry => entry.targetId === target.targetId)?.outcome;
  const evidenceId = `final:${getWatchdogFinalPath(target.requestId)}`;
  if (outcome === 'gone' || outcome === 'still_alive') {
    return { kind: 'complete', outcome, evidenceId, steps };
  }
  return { kind: 'blocked', stage: 'l1', evidenceId };
}

/**
 * Drive one watchdog-owned target. The caller supplies the exact persisted
 * owner identity and request ids; this function never scans for a replacement.
 * An existing request/target/final is the recovery authority: the original
 * bytes are validated and reused, never republished with a new timestamp.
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

  const ensuredRequest = ensureRequest(fs, target);
  if (ensuredRequest.kind === 'blocked') return ensuredRequest.receipt;

  const ensuredSteps = readValidatedSteps(fs, target);
  if (ensuredSteps.kind === 'blocked') return ensuredSteps.receipt;
  const recoveredSteps = ensuredSteps.value;

  const finalPath = getWatchdogFinalPath(target.requestId);
  const finalRead = readWatchdogRecord(fs, finalPath);
  if (finalRead.kind === 'malformed') {
    return recordBlocked('final_record_malformed', finalRead.cause);
  }
  if (finalRead.kind === 'ok') {
    if (finalRead.record.kind !== 'final') return recordBlocked('final_record_kind_conflict');
    const conflict = finalIdentityConflict(finalRead.record, target);
    if (conflict !== undefined) return recordBlocked(`final_identity_conflict:${conflict}`);
    const durable = confirmWatchdogRecordDurable(fs, finalPath);
    if (durable.kind !== 'durable') {
      return recordBlocked(`final_record_not_durable:${durable.stage}`, durable.cause);
    }
    return finishedReceipt(finalRead.record, target, recoveredSteps.length);
  }

  const ref = ownedRef.ref;
  const ensuredTarget = ensureTarget(fs, target, ref, recoveredSteps.length > 0);
  if (ensuredTarget.kind === 'blocked') return ensuredTarget.receipt;

  const begin = adapters.begin ?? beginTermination;
  const advance = adapters.advance ?? advanceTermination;
  const last = recoveredSteps.at(-1);
  let previousDigest = last?.digest ?? null;
  let seq = recoveredSteps.length;
  let step: TerminationStep;
  if (last === undefined) {
    step = begin(ref, target.timing);
  } else if (last.record.returnKind === 'blocked') {
    // The persisted blocked step already concluded this attempt; publish the
    // missing terminal record instead of starting a second action.
    const final = publishFinal(fs, target, 'unknown', seq);
    if (final.kind === 'blocked') {
      return recordBlocked(`final_record_blocked:${final.stage}`, final.cause);
    }
    return {
      kind: 'blocked',
      stage: 'l1',
      evidenceId: `step_blocked:${getWatchdogStepPath(
        target.requestId, target.targetId, target.attemptId, seq,
      )}`,
    };
  } else if (last.record.checkpoint === null) {
    return recordBlocked(`step_checkpoint_missing:${seq}`);
  } else {
    step = await advance({ kind: 'recover', stored: last.record.checkpoint });
  }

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
