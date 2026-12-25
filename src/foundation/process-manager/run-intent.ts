/**
 * @module L2a.ProcessManager.RunIntent
 *
 * PM-owned durable cross-generation run intent (phase 2280 C01).
 *
 * Only explicit start/stop operations change the intent; query/status never do.
 * Commits are serialized through the owner claim sequence: the condition is
 * re-read inside the held claim and the write happens before the claim is
 * completed. A stopped intent is never overwritten by background ensure.
 */
import { getCurrentProcessId } from '../process-exec/index.js';
import { isFileNotFound } from '../fs/index.js';
import { newUuid } from '../node-utils/index.js';
import { captureProcessFactRef } from './process-facts.js';
import {
  executeLifecycleAction,
  recoverUnfinishedOperation,
  type LifecycleReceipt,
} from './lifecycle-actions.js';
import { getRunIntentPath } from './paths.js';
import type { DaemonDir, ProcessManagerContext, StopProcessOutcome } from './types.js';

const RUN_INTENT_VERSION = 1;
const RUN_INTENT_KIND = 'run_intent';

export type RunMode = 'running' | 'stopped';

export interface RunIntent {
  readonly revision: number;
  readonly mode: RunMode;
  readonly requestId: string;
}

export type IntentRead =
  | { readonly kind: 'never_requested' }
  | { readonly kind: 'known'; readonly value: RunIntent }
  | { readonly kind: 'unknown'; readonly reason: string; readonly evidenceId: string };

interface RunIntentRecord {
  readonly schema_version: typeof RUN_INTENT_VERSION;
  readonly kind: typeof RUN_INTENT_KIND;
  readonly revision: number;
  readonly mode: RunMode;
  readonly request_id: string;
  readonly target_generation_id: string | null;
  readonly updated_at: string;
}

export type OperationReceipt =
  | {
      readonly kind: 'committed';
      readonly requestId: string;
      readonly intent: RunIntent;
      readonly targetGenerationId: string | null;
      readonly evidenceId: string;
    }
  | {
      readonly kind: 'unchanged';
      readonly requestId: string;
      readonly intent: IntentRead;
      readonly evidenceId: string;
    }
  | {
      readonly kind: 'pending' | 'blocked';
      readonly requestId: string;
      readonly evidenceId: string;
      /** Phase 2280 E05: an already-visible intent the caller may inspect. */
      readonly visibleIntent?: RunIntent;
      readonly cause?: unknown;
    };

export interface RunIntentCondition {
  readonly onlyIf: 'never_requested';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntentRecord(value: unknown): value is RunIntentRecord {
  if (!isRecord(value)) return false;
  return value.schema_version === RUN_INTENT_VERSION
    && value.kind === RUN_INTENT_KIND
    && typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision > 0
    && (value.mode === 'running' || value.mode === 'stopped')
    && typeof value.request_id === 'string' && value.request_id.length > 0
    && (value.target_generation_id === null || typeof value.target_generation_id === 'string')
    && typeof value.updated_at === 'string' && value.updated_at.length > 0;
}

/**
 * Read the durable intent. A damaged file is explicitly unknown; it is never
 * interpreted as "never requested" or as a fresh permission to run.
 */
export function readRunIntent(ctx: ProcessManagerContext, daemonDir: DaemonDir): IntentRead {
  const intentPath = getRunIntentPath(daemonDir);
  let raw: string;
  try {
    raw = ctx.fs.readSync(intentPath);
  } catch (error) {
    // silent: absence is a typed never_requested; other read failures are unknown.
    if (isFileNotFound(error)) return { kind: 'never_requested' };
    return { kind: 'unknown', reason: 'read_failed', evidenceId: `intent:${intentPath}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // silent: malformed JSON is delivered as an explicit unknown intent.
    return { kind: 'unknown', reason: 'malformed_json', evidenceId: `intent:${intentPath}` };
  }
  if (!isIntentRecord(parsed)) {
    return { kind: 'unknown', reason: 'shape_mismatch', evidenceId: `intent:${intentPath}` };
  }
  return {
    kind: 'known',
    value: { revision: parsed.revision, mode: parsed.mode, requestId: parsed.request_id },
  };
}

const RUN_INTENT_SOURCE = 'pm-run-intent';

function captureActorRef(
  ctx: ProcessManagerContext,
): { readonly kind: 'ok'; readonly value: string } | { readonly kind: 'blocked' } {
  const captured = captureProcessFactRef(ctx, getCurrentProcessId());
  return captured.kind === 'captured'
    ? { kind: 'ok', value: captured.value }
    : { kind: 'blocked' };
}

function visibleIntent(receipt: LifecycleReceipt): RunIntent | undefined {
  if (receipt.intent === undefined) return undefined;
  return {
    revision: receipt.intent.revision,
    mode: receipt.intent.mode,
    requestId: receipt.intent.requestId,
  };
}

function mapIntentReceipt(receipt: LifecycleReceipt): OperationReceipt {
  if (receipt.receiptKind === 'committed' && receipt.intent !== undefined) {
    return {
      kind: 'committed',
      requestId: receipt.requestId,
      intent: {
        revision: receipt.intent.revision,
        mode: receipt.intent.mode,
        requestId: receipt.intent.requestId,
      },
      targetGenerationId: receipt.intent.targetGenerationId,
      evidenceId: receipt.evidenceId,
    };
  }
  if (receipt.receiptKind === 'unchanged' && receipt.intent !== undefined) {
    return {
      kind: 'unchanged',
      requestId: receipt.requestId,
      intent: {
        kind: 'known',
        value: {
          revision: receipt.intent.revision,
          mode: receipt.intent.mode,
          requestId: receipt.intent.requestId,
        },
      },
      evidenceId: receipt.evidenceId,
    };
  }
  return {
    kind: receipt.receiptKind === 'pending' ? 'pending' : 'blocked',
    requestId: receipt.requestId,
    evidenceId: receipt.evidenceId,
    ...(receipt.intent !== undefined ? { visibleIntent: visibleIntent(receipt) } : {}),
    ...(receipt.causeText !== undefined ? { cause: receipt.causeText } : {}),
  };
}

function blockedReceipt(requestId: string, evidenceId: string, cause?: unknown): OperationReceipt {
  return {
    kind: 'blocked',
    requestId,
    evidenceId,
    ...(cause !== undefined ? { cause } : {}),
  };
}

/**
 * Commit an explicit run-mode request through the owner session. Any unfinished
 * operation is completed from its original facts first; committed is returned
 * only when the intent projection and the operation completion are both durable.
 */
export async function requestRunMode(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  mode: RunMode,
  condition?: RunIntentCondition,
): Promise<OperationReceipt> {
  const requestId = newUuid();
  const actor = captureActorRef(ctx);
  if (actor.kind === 'blocked') {
    return blockedReceipt(requestId, 'actor_ref_unavailable');
  }
  const recovery = await recoverUnfinishedOperation(ctx, daemonDir, actor.value, {
    caller: RUN_INTENT_SOURCE,
  });
  if (recovery.kind === 'blocked') {
    return blockedReceipt(
      requestId,
      `unfinished_operation:${recovery.evidenceId}`,
      recovery.cause,
    );
  }
  const receipt = await executeLifecycleAction(ctx, daemonDir, {
    requestId,
    actorRef: actor.value,
    sourceEvidence: { caller: RUN_INTENT_SOURCE },
  }, {
    kind: 'set_intent',
    mode,
    ...(condition?.onlyIf === 'never_requested' ? { onlyIf: 'never_requested' } : {}),
  });
  return mapIntentReceipt(receipt);
}

export interface StopGenerationTarget {
  readonly expectedGeneration: string;
  readonly expectedIntentRevision: number;
  readonly cause: 'replace' | 'failed_start' | 'requested_stop';
}

/**
 * Stop only the generation and intent revision the caller observed. A stale
 * stop never signals a newer generation, and a null target is expressed by the
 * caller not issuing this action at all. All effects run inside the owner
 * session after the original operation (if any) is recovered.
 */
export async function stopGeneration(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  target: StopGenerationTarget,
): Promise<StopProcessOutcome> {
  const actor = captureActorRef(ctx);
  if (actor.kind === 'blocked') {
    return {
      kind: 'failed',
      stage: 'target_lookup',
      reason: 'cannot capture an opaque process identity for the stop request',
    };
  }
  const recovery = await recoverUnfinishedOperation(ctx, daemonDir, actor.value, {
    caller: `${RUN_INTENT_SOURCE}:stop`,
  });
  if (recovery.kind === 'blocked') {
    return {
      kind: 'failed',
      stage: 'target_lookup',
      reason: `unfinished operation recovery blocked: ${recovery.evidenceId}`,
      ...(recovery.cause !== undefined ? { error: recovery.cause } : {}),
    };
  }
  const receipt = await executeLifecycleAction(ctx, daemonDir, {
    requestId: newUuid(),
    actorRef: actor.value,
    sourceEvidence: { caller: `${RUN_INTENT_SOURCE}:stop` },
  }, {
    kind: 'stop_generation',
    generationId: target.expectedGeneration,
    intentRevision: target.expectedIntentRevision,
    cause: target.cause,
  });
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
