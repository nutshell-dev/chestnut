/**
 * @module L2a.ProcessManager.Stop
 *
 * Phase 2280 E05: the public stop capability resolves the current owner only to
 * freeze a target, then disposes it inside one owner session. There is no
 * whole-terminate fallback and no re-selection of a replacement generation.
 */
import { getCurrentProcessId } from '../process-exec/index.js';
import { newUuid } from '../node-utils/index.js';
import {
  hasStopIntentForGeneration,
  inspectActive,
  inspectSpawning,
} from './generation.js';
import { executeLifecycleAction, type LifecycleReceipt } from './lifecycle-actions.js';
import { captureProcessFactRef } from './process-facts.js';
import { readRunIntent } from './run-intent.js';
import type { DaemonDir, ProcessManagerContext, StopProcessOutcome } from './types.js';

function failed(reason: string, error?: unknown): StopProcessOutcome {
  return {
    kind: 'failed',
    stage: 'target_lookup',
    reason,
    ...(error !== undefined ? { error } : {}),
  };
}

function mapStopReceipt(receipt: LifecycleReceipt): StopProcessOutcome {
  if (receipt.receiptKind === 'completed' && receipt.outcome?.kind === 'stop') {
    const outcome = receipt.outcome;
    if (outcome.result === 'gone' && outcome.pid !== undefined) {
      return { kind: 'stopped', pid: outcome.pid, via: outcome.via ?? 'confirmed_gone' };
    }
    if (outcome.result === 'already_gone' || outcome.result === 'no_target'
      || outcome.result === 'no_current_generation') {
      return { kind: 'not_running' };
    }
    if (outcome.result === 'not_started') {
      // The immutable stop intent is durable; the parent's spawn barrier aborts
      // this exact generation before a child exists.
      return { kind: 'intent_recorded' };
    }
    if (outcome.result === 'still_alive') {
      return {
        kind: 'failed',
        stage: 'survived_sigkill',
        reason: 'the frozen generation survived termination',
      };
    }
    return {
      kind: 'failed',
      stage: 'target_lookup',
      reason: `stop did not complete (${outcome.result})`,
      ...(receipt.causeText !== undefined ? { error: receipt.causeText } : {}),
    };
  }
  return {
    kind: 'failed',
    stage: 'target_lookup',
    reason: `stop blocked: ${receipt.evidenceId}`,
    ...(receipt.causeText !== undefined ? { error: receipt.causeText } : {}),
  };
}

/**
 * Stop the current daemon generation for `daemonDir`.
 *
 * The generation and intent revision are frozen before any signal; the frozen
 * target is then disposed stepwise inside the owner session. A stale or absent
 * target is reported as a typed fact and never redirected to another generation.
 *
 * @throws nothing: every non-success is a typed StopProcessOutcome.
 */
export async function stopProcess(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
): Promise<StopProcessOutcome> {
  const intent = readRunIntent(ctx, daemonDir);
  if (intent.kind === 'unknown') {
    return failed(`run intent is unknown: ${intent.evidenceId}`);
  }
  if (intent.kind !== 'known') {
    return failed('no explicit run intent exists to freeze a stop target');
  }
  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'malformed') {
    return failed('active generation is malformed', active.cause);
  }
  const spawning = inspectSpawning(ctx, daemonDir);
  if (spawning.status === 'malformed') {
    return failed('spawning generation is malformed', spawning.cause);
  }
  const target = active.status === 'ok'
    ? active.record.generation_id
    : spawning.status === 'ok'
      ? spawning.record.generation_id
      : undefined;
  if (target === undefined) return { kind: 'not_running' };

  const actor = captureProcessFactRef(ctx, getCurrentProcessId());
  if (actor.kind !== 'captured') {
    return failed('cannot capture an opaque process identity for the stop request', actor);
  }
  const receipt = await executeLifecycleAction(ctx, daemonDir, {
    requestId: newUuid(),
    actorRef: actor.value,
    sourceEvidence: { caller: 'stopProcess' },
  }, {
    kind: 'stop_generation',
    generationId: target,
    intentRevision: intent.value.revision,
    cause: 'replace',
  });
  return mapStopReceipt(receipt);
}

/** Parent/child 路径调用：检查是否存在针对指定 generation 的 pending stop intent。 */
export function shouldAbortSpawningForStop(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  generationId: string,
): boolean {
  return hasStopIntentForGeneration(ctx, daemonDir, generationId);
}
