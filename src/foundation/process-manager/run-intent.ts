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
import * as path from 'node:path';
import { isFileNotFound } from '../fs/index.js';
import { newUuid } from '../node-utils/index.js';
import {
  claimOperation,
  completeOperation,
  type OperationAuthority,
} from './operation-authority.js';
import {
  digestOperationRecord,
  getOperationCompletionPath,
  readOperationRecord,
} from './operation-records.js';
import { inspectActive } from './generation.js';
import { getOperationsDir, getRunIntentPath } from './paths.js';
import { stopProcess } from './stop.js';
import type { DaemonDir, ProcessManagerContext, StopProcessOutcome } from './types.js';

const RUN_INTENT_VERSION = 1;
const RUN_INTENT_KIND = 'run_intent';
const MAX_COMMIT_ATTEMPTS = 5;
const RUN_INTENT_ACTOR = `pm-run-intent:${process.pid}`;
/**
 * The claim sequence is one durable intent stream, not one caller request: the
 * completion of seq N is cited by the new request that publishes seq N+1.
 */
const RUN_INTENT_CLAIM_REQUEST_ID = 'run-intent';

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

function nextClaimSequence(
  ctx: ProcessManagerContext,
  opsDir: string,
): { kind: 'ok'; sequence: number } | { kind: 'unknown'; evidenceId: string } {
  let entries;
  try {
    entries = ctx.fs.listSync(`${opsDir}/claims`, { includeDirs: false });
  } catch (error) {
    // silent: an absent claims directory means this is the first operation.
    if (isFileNotFound(error)) return { kind: 'ok', sequence: 1 };
    return { kind: 'unknown', evidenceId: `claims:${opsDir}` };
  }
  let max = 0;
  for (const entry of entries) {
    const match = /^([1-9][0-9]*)\.json$/.exec(entry.name);
    if (!match) return { kind: 'unknown', evidenceId: `claims-entry:${entry.name}` };
    max = Math.max(max, Number(match[1]));
  }
  return { kind: 'ok', sequence: max + 1 };
}

function previousCompletionDigest(
  ctx: ProcessManagerContext,
  opsDir: string,
  sequence: number,
): { kind: 'ok'; digest: string | null } | { kind: 'unknown'; evidenceId: string } {
  if (sequence === 1) return { kind: 'ok', digest: null };
  const completionPath = getOperationCompletionPath(opsDir, sequence - 1);
  const read = readOperationRecord(ctx.fs, completionPath);
  if (read.kind !== 'ok' || read.record.kind !== 'completion') {
    return { kind: 'unknown', evidenceId: `completion:${completionPath}` };
  }
  return { kind: 'ok', digest: digestOperationRecord(read.content) };
}

function completeClaim(
  ctx: ProcessManagerContext,
  opsDir: string,
  authority: OperationAuthority,
  evidenceId: string,
): void {
  completeOperation(ctx.fs, opsDir, {
    authority,
    actorRef: RUN_INTENT_ACTOR,
    evidenceId,
  });
}

function blocked(receiptRequestId: string, evidenceId: string): OperationReceipt {
  return { kind: 'blocked', requestId: receiptRequestId, evidenceId };
}

/**
 * Commit an explicit run-mode request. `onlyIf: never_requested` is evaluated
 * inside the held claim; a failed condition returns unchanged without bumping
 * the revision. Unknown intent and unknown claim state block the request.
 */
export async function requestRunMode(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  mode: RunMode,
  condition?: RunIntentCondition,
): Promise<OperationReceipt> {
  const opsDir = getOperationsDir(daemonDir);
  const requestId = newUuid();
  for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
    const sequence = nextClaimSequence(ctx, opsDir);
    if (sequence.kind === 'unknown') return blocked(requestId, sequence.evidenceId);
    const previous = previousCompletionDigest(ctx, opsDir, sequence.sequence);
    if (previous.kind === 'unknown') return blocked(requestId, previous.evidenceId);

    const claim = claimOperation(ctx.fs, opsDir, {
      requestId: RUN_INTENT_CLAIM_REQUEST_ID,
      sequence: sequence.sequence,
      actorRef: RUN_INTENT_ACTOR,
      previousCompletionDigest: previous.digest,
    });
    if (claim.kind === 'blocked') {
      return blocked(requestId, `claim_blocked:${claim.stage}`);
    }
    if (claim.kind === 'lost') continue;

    const intent = readRunIntent(ctx, daemonDir);
    if (intent.kind === 'unknown') {
      completeClaim(ctx, opsDir, claim.authority, `intent_unknown:${intent.evidenceId}`);
      return blocked(requestId, intent.evidenceId);
    }
    if (condition?.onlyIf === 'never_requested' && intent.kind !== 'never_requested') {
      completeClaim(ctx, opsDir, claim.authority, 'condition_not_met');
      return {
        kind: 'unchanged',
        requestId,
        intent,
        evidenceId: `intent:${getRunIntentPath(daemonDir)}`,
      };
    }

    const active = inspectActive(ctx, daemonDir);
    const targetGenerationId = active.status === 'ok' ? active.record.generation_id : null;
    const revision = intent.kind === 'known' ? intent.value.revision + 1 : 1;
    const record: RunIntentRecord = {
      schema_version: RUN_INTENT_VERSION,
      kind: RUN_INTENT_KIND,
      revision,
      mode,
      request_id: requestId,
      target_generation_id: targetGenerationId,
      updated_at: new Date().toISOString(),
    };
    let write;
    try {
      ctx.fs.ensureDirSync(path.dirname(getRunIntentPath(daemonDir)));
      write = ctx.fs.writeAtomicSync(getRunIntentPath(daemonDir), JSON.stringify(record, null, 2));
    } catch (error) {
      // silent: the intent write failure is surfaced as a blocked receipt with
      // its evidence; the claim is completed so a later request is not stuck.
      completeClaim(ctx, opsDir, claim.authority, `intent_write_failed:${revision}`);
      return blocked(requestId, `intent_write_failed:${String(error)}`);
    }
    completeClaim(ctx, opsDir, claim.authority, `intent_committed:${revision}`);
    const value: RunIntent = { revision, mode, requestId };
    return {
      kind: 'committed',
      requestId,
      intent: value,
      targetGenerationId,
      evidenceId: write.kind === 'durable'
        ? `intent:${getRunIntentPath(daemonDir)}:${revision}`
        : `intent_durability_unknown:${getRunIntentPath(daemonDir)}:${revision}`,
    };
  }
  return { kind: 'pending', requestId, evidenceId: 'claim_retries_exhausted' };
}

export interface StopGenerationTarget {
  readonly expectedGeneration: string;
  readonly expectedIntentRevision: number;
  readonly cause: 'replace' | 'failed_start' | 'requested_stop';
}

/**
 * Stop only the generation and intent revision the caller observed. A stale
 * stop never signals a newer generation, even when the generation id matches
 * but the intent revision has advanced.
 */
export async function stopGeneration(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  target: StopGenerationTarget,
): Promise<StopProcessOutcome> {
  const intent = readRunIntent(ctx, daemonDir);
  if (intent.kind !== 'known' || intent.value.revision !== target.expectedIntentRevision) {
    return {
      kind: 'failed',
      stage: 'target_lookup',
      reason: 'stop request is stale: intent revision changed or is unknown',
    };
  }
  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'ok' && active.record.generation_id !== target.expectedGeneration) {
    return {
      kind: 'failed',
      stage: 'target_lookup',
      reason: 'stop request is stale: active generation changed',
    };
  }
  return stopProcess(ctx, daemonDir);
}
