/**
 * @module L2a.ProcessManager.LifecycleActions
 *
 * PM-private durable business actions (phase 2280 E04).
 *
 * Each action freezes its payload in the owner request record, derives the next
 * step only from persisted facts, records a prepared fact before every external
 * effect and publishes the returned fact before advancing. A terminal receipt is
 * stored as action_result before session completion, so a completion failure is
 * recoverable without repeating any effect. Production writers are not switched
 * here; E05 wires the public entrypoints onto this module.
 */
import * as path from 'node:path';
import { sleep as clockSleep, systemClock } from '../clock/index.js';
import { isFileNotFound } from '../fs/index.js';
import { formatErr } from '../node-utils/index.js';
import {
  getCurrentProcessId,
  advanceTermination,
  beginTermination,
  decodeProcessRef,
  inspectProcessRef,
  sameProcessRefIdentity,
  spawnDetached,
  type ProcessRef,
  type TerminationCheckpoint,
  type TerminationStep,
  type TerminationTiming,
} from '../process-exec/index.js';
import {
  acquireOperationSession,
  completeOperationSession,
  inspectOperationChain,
  verifyOperationSession,
  type OperationSessionInput,
} from './operation-session.js';
import { canonicalDaemonDir, readResourceState } from './resource-state.js';
import {
  confirmOperationRecordDurable,
  digestOperationRecord,
  getOperationActionResultPath,
  getOperationEffectPreparedPath,
  getOperationEffectResultPath,
  getOperationIntentCommitPath,
  getOperationProposalPath,
  getOperationRequestPath,
  getOperationStepPath,
  getOperationTargetPath,
  publishActionResultRecord,
  publishEffectPreparedRecord,
  publishEffectResultRecord,
  publishFinalRecord,
  publishIntentCommitRecord,
  publishProposalRecord,
  publishRequestRecord,
  publishStepRecord,
  publishTargetRecord,
  readOperationRecord,
  readOperationRecovery,
  type OperationEffectPreparedRecord,
  type OperationEffectResultRecord,
  type OperationFinalRecord,
  type OperationIntentCommitRecord,
  type OperationProposalRecord,
  type OperationRequestRecord,
  type OperationResourceIdentity,
  type OperationStepRecord,
  type OperationStepReturnKind,
  type OperationTargetRecord,
} from './operation-records.js';
import {
  validateLifecycleAction,
  type HeldOperation,
  type LifecycleAction,
  type LifecycleActionKind,
  type LifecycleEffectKind,
  type LifecycleIntentProjection,
  type LifecycleOutcome,
  type LifecycleReceiptPayload,
  type LifecycleStopResult,
} from './operation-types.js';
import type { GoneEvidence } from './operation-authority.js';
import {
  activateGeneration,
  commitSpawning,
  getRetiredDirFor,
  inspectActive,
  inspectActivePid,
  inspectBusinessFact,
  inspectSpawning,
  inspectSpawningPid,
  newProcessGeneration,
  prepareGeneration,
  PROCESS_GENERATION_ENV,
  hasStopIntentForGeneration,
  retireGeneration,
  updateActiveBusinessFact,
  writeChildPid,
  writeFailureFact,
  writeStopIntent,
} from './generation.js';
import { captureProcessFactRef, decodeProcessFact, observeProcessFact } from './process-facts.js';
import { readChildExits } from './child-exit.js';
import { PROCESS_MANAGER_AUDIT_EVENTS } from './audit-events.js';
import { getArrivalsDir, getOperationsDir, getRunIntentPath } from './paths.js';
import { DAEMON_SHUTDOWN_GRACE_MS, PROCESS_STOP_POLL_INTERVAL_MS, SIGKILL_DEAD_VERIFY_GRACE_MS } from './constants.js';
import type { DaemonDir, ProcessManagerContext } from './types.js';

const INTENT_VERSION = 1;
const INTENT_KIND = 'run_intent';
const LEGACY_REF_UNREADABLE = 'process_identity_unavailable';
const MAX_STEPS_PER_TARGET = 100;
const STOP_TIMING: TerminationTiming = {
  graceMs: DAEMON_SHUTDOWN_GRACE_MS,
  confirmMs: SIGKILL_DEAD_VERIFY_GRACE_MS,
  pollIntervalMs: PROCESS_STOP_POLL_INTERVAL_MS,
};

export interface LifecycleActionAdapters {
  readonly begin?: typeof beginTermination;
  readonly advance?: typeof advanceTermination;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export type LifecycleReceipt = LifecycleReceiptPayload;

type IntentRead =
  | { readonly kind: 'never' }
  | { readonly kind: 'known'; readonly value: LifecycleIntentProjection }
  | { readonly kind: 'unknown'; readonly evidenceId: string; readonly cause: unknown };

type ReceiptDraft = Omit<LifecycleReceiptPayload, 'requestId' | 'actionKind'>;

/**
 * Blocked receipts for provably pre-effect validation failures are terminal:
 * nothing was written or signalled, so the claim is completed to unlock the next
 * request. Partial-effect or unknown outcomes stay blocked.
 */
const PRE_EFFECT_TERMINAL_PREFIXES: readonly string[] = [
  'spawn_in_progress:',
  'spawn_active_owner:',
  'spawn_commit_lost:',
  'spawn_active_malformed',
  'spawn_spawning_malformed',
  'spawn_commit_blocked:',
  'activate_not_spawning:',
  'activate_pid_missing:',
  'activate_pid_mismatch:',
  'activate_spawning_malformed:',
  'activate_active_malformed:',
  'fact_no_active:',
  'fact_generation_not_active:',
  'fact_generation_moved:',
  'fact_active_malformed:',
  'fact_pid_missing:',
  'fact_pid_mismatch:',
  'fact_malformed:',
  'stop_self_target:',
];

function isPreEffectTerminal(evidenceId: string): boolean {
  return PRE_EFFECT_TERMINAL_PREFIXES.some(prefix => evidenceId.startsWith(prefix));
}

function receipt(
  draft: ReceiptDraft,
  actionKind: LifecycleActionKind,
  requestId: string,
): LifecycleReceiptPayload {
  return { ...draft, actionKind, requestId };
}

function blockedDraft(
  evidenceId: string,
  cause?: unknown,
  extras: Partial<Pick<LifecycleReceiptPayload, 'intent' | 'outcome'>> = {},
): ReceiptDraft {
  return {
    receiptKind: 'blocked',
    evidenceId,
    ...(cause !== undefined ? { causeText: formatErr(cause) } : {}),
    ...extras,
  };
}

function completedDraft(evidenceId: string, outcome: LifecycleOutcome): ReceiptDraft {
  return { receiptKind: 'completed', evidenceId, outcome };
}

function targetsOf(action: LifecycleAction): string[] {
  if (action.kind === 'set_intent' || action.kind === 'spawn') return [];
  return action.generationId === null ? [] : [action.generationId];
}

function expectedIntentRevision(action: LifecycleAction): number | null {
  return action.kind === 'set_intent' ? null : action.intentRevision;
}

// === Intent projection (PM-private consumer of run-intent.json) ===

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Key-order independent comparison; the journal stores sorted JSON. */
function canonicalJson(value: unknown): string {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (isRecord(input)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(input).sort()) sorted[key] = sort(input[key]);
      return sorted;
    }
    return input;
  };
  return JSON.stringify(sort(value));
}

function sameActionPayload(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function decodeIntent(content: string): LifecycleIntentProjection | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // silent: a damaged projection is reported as unknown with its path.
    return undefined;
  }
  if (!isRecord(parsed) || parsed.schema_version !== INTENT_VERSION
    || parsed.kind !== INTENT_KIND
    || typeof parsed.revision !== 'number' || !Number.isSafeInteger(parsed.revision)
    || parsed.revision < 1
    || (parsed.mode !== 'running' && parsed.mode !== 'stopped')
    || typeof parsed.request_id !== 'string' || parsed.request_id.length === 0
    || (parsed.target_generation_id !== null && typeof parsed.target_generation_id !== 'string')) {
    return undefined;
  }
  return {
    revision: parsed.revision,
    mode: parsed.mode,
    requestId: parsed.request_id,
    targetGenerationId: parsed.target_generation_id as string | null,
  };
}

function readIntentProjection(ctx: ProcessManagerContext, daemonDir: DaemonDir): IntentRead {
  const intentPath = getRunIntentPath(daemonDir);
  let content: string;
  try {
    content = ctx.fs.readSync(intentPath);
  } catch (error) {
    // silent: only a provable absent projection is "never requested".
    if (isFileNotFound(error)) return { kind: 'never' };
    return { kind: 'unknown', evidenceId: `intent-read:${intentPath}`, cause: error };
  }
  const decoded = decodeIntent(content);
  if (decoded === undefined) {
    return { kind: 'unknown', evidenceId: `intent-malformed:${intentPath}`, cause: 'intent shape mismatch' };
  }
  return { kind: 'known', value: decoded };
}

function serializeIntent(intent: LifecycleIntentProjection): string {
  return JSON.stringify({
    schema_version: INTENT_VERSION,
    kind: INTENT_KIND,
    revision: intent.revision,
    mode: intent.mode,
    request_id: intent.requestId,
    target_generation_id: intent.targetGenerationId,
    updated_at: new Date().toISOString(),
  }, null, 2);
}

// === Shared durable step helpers ===

function resourceOf(daemonDir: DaemonDir, held: HeldOperation): OperationResourceIdentity {
  return { daemonDir, incarnationId: held.resourceId };
}

function preparedEffectId(effectKind: LifecycleEffectKind): string {
  return effectKind;
}

interface DurableGate {
  readonly ok: boolean;
  readonly evidenceId?: string;
  readonly cause?: unknown;
}

function publishPrepared(
  ctx: ProcessManagerContext,
  opsDir: string,
  requestId: string,
  resource: OperationResourceIdentity,
  effectId: string,
  effectKind: LifecycleEffectKind,
  payload: unknown,
): DurableGate {
  const preparedPath = getOperationEffectPreparedPath(opsDir, requestId, effectId);
  const existing = readOperationRecord(ctx.fs, preparedPath);
  let record: OperationEffectPreparedRecord;
  if (existing.kind === 'ok' && existing.record.kind === 'os_prepared') {
    record = existing.record;
  } else if (existing.kind === 'none') {
    record = {
      version: 1,
      kind: 'os_prepared',
      requestId,
      resource,
      effectId,
      effectKind,
      payload,
      createdAt: new Date().toISOString(),
    };
    const published = publishEffectPreparedRecord(ctx.fs, opsDir, record);
    if (published.kind === 'blocked') {
      return { ok: false, evidenceId: `effect_prepared_blocked:${published.stage}`, cause: published.cause };
    }
  } else {
    return { ok: false, evidenceId: `effect_prepared_malformed:${preparedPath}`, cause: existing.kind === 'malformed' ? existing.cause : 'not a prepared record' };
  }
  const durable = confirmOperationRecordDurable(ctx.fs, preparedPath);
  return durable.kind === 'durable'
    ? { ok: true }
    : { ok: false, evidenceId: `effect_prepared_not_durable:${durable.stage}`, cause: durable.cause };
}

function readEffectResult(
  ctx: ProcessManagerContext,
  opsDir: string,
  requestId: string,
  effectId: string,
): OperationEffectResultRecord | 'none' | 'malformed' {
  const resultPath = getOperationEffectResultPath(opsDir, requestId, effectId);
  const read = readOperationRecord(ctx.fs, resultPath);
  if (read.kind === 'none') return 'none';
  if (read.kind !== 'ok' || read.record.kind !== 'os_result') return 'malformed';
  return read.record;
}

function publishEffectResult(
  ctx: ProcessManagerContext,
  opsDir: string,
  requestId: string,
  resource: OperationResourceIdentity,
  effectId: string,
  effectKind: LifecycleEffectKind,
  visible: boolean,
  durability: 'durable' | 'unknown',
  payload: unknown,
): DurableGate {
  const resultPath = getOperationEffectResultPath(opsDir, requestId, effectId);
  const existing = readOperationRecord(ctx.fs, resultPath);
  if (existing.kind !== 'none') {
    if (existing.kind === 'ok' && existing.record.kind === 'os_result') {
      const durable = confirmOperationRecordDurable(ctx.fs, resultPath);
      return durable.kind === 'durable'
        ? { ok: true }
        : { ok: false, evidenceId: `effect_result_not_durable:${durable.stage}`, cause: durable.cause };
    }
    return {
      ok: false,
      evidenceId: `effect_result_malformed:${resultPath}`,
      cause: existing.kind === 'malformed' ? existing.cause : 'not a result record',
    };
  }
  const published = publishEffectResultRecord(ctx.fs, opsDir, {
    version: 1,
    kind: 'os_result',
    requestId,
    resource,
    effectId,
    effectKind,
    visible,
    durability,
    payload,
    createdAt: new Date().toISOString(),
  });
  if (published.kind === 'blocked') {
    return { ok: false, evidenceId: `effect_result_blocked:${published.stage}`, cause: published.cause };
  }
  return { ok: true };
}

function activeGenerationId(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly cause: unknown } {
  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'malformed') return { ok: false, cause: active.cause };
  return { ok: true, value: active.status === 'ok' ? active.record.generation_id : null };
}

// === Receipt finalization (action_result + session completion) ===

function readActionReceipt(
  ctx: ProcessManagerContext,
  opsDir: string,
  requestId: string,
): LifecycleReceiptPayload | 'none' | 'malformed' {
  const resultPath = getOperationActionResultPath(opsDir, requestId);
  const read = readOperationRecord(ctx.fs, resultPath);
  if (read.kind === 'none') return 'none';
  if (read.kind !== 'ok' || read.record.kind !== 'action_result') return 'malformed';
  return read.record.receipt;
}

async function finalizeReceipt(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  actorRef: string,
  actionKind: LifecycleActionKind,
  receiptPayload: LifecycleReceiptPayload,
): Promise<LifecycleReceipt> {
  const opsDir = getOperationsDir(daemonDir);
  if (readActionReceipt(ctx, opsDir, held.requestId) === 'none') {
    const published = publishActionResultRecord(ctx.fs, opsDir, {
      version: 1,
      kind: 'action_result',
      requestId: held.requestId,
      resource: resourceOf(daemonDir, held),
      receipt: receiptPayload,
      createdAt: new Date().toISOString(),
    });
    if (published.kind === 'blocked') {
      return receipt(
        blockedDraft(`action_result_blocked:${published.stage}`, published.cause),
        actionKind,
        held.requestId,
      );
    }
  }
  const completion = completeOperationSession(ctx.fs, daemonDir, held, {
    actorRef,
    evidenceId: receiptPayload.evidenceId,
  });
  if (completion.kind === 'completed') return receiptPayload;
  return receipt(
    {
      ...receiptPayload,
      receiptKind: 'blocked',
      causeText: formatErr(completion.evidence),
      ...(receiptPayload.intent !== undefined ? { intent: receiptPayload.intent } : {}),
      ...(receiptPayload.outcome !== undefined ? { outcome: receiptPayload.outcome } : {}),
    },
    actionKind,
    held.requestId,
  );
}

/**
 * A completed request replayed with the same frozen payload returns its stored
 * terminal receipt; nothing is re-executed and no new claim is created.
 */
function replayCompletedAction(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  requestId: string,
  action: LifecycleAction,
): LifecycleReceipt {
  const opsDir = getOperationsDir(daemonDir);
  const requestRead = readOperationRecord(ctx.fs, getOperationRequestPath(opsDir, requestId));
  if (requestRead.kind !== 'ok' || requestRead.record.kind !== 'request'
    || requestRead.record.action === undefined) {
    return receipt(blockedDraft(`request_record_mismatch:${requestId}`), action.kind, requestId);
  }
  if (!sameActionPayload(requestRead.record.action, action)) {
    return receipt(blockedDraft(`action_payload_mismatch:${requestId}`), action.kind, requestId);
  }
  const resource = readResourceState(ctx.fs, daemonDir);
  const canonical = canonicalDaemonDir(ctx.fs, daemonDir);
  if (resource.kind !== 'ok' || canonical.kind !== 'ok'
    || canonical.value !== resource.record.canonicalDaemonDir
    || requestRead.record.resource.incarnationId !== resource.record.incarnationId) {
    return receipt(blockedDraft(`resource_identity_mismatch:${requestId}`), action.kind, requestId);
  }
  const stored = readActionReceipt(ctx, opsDir, requestId);
  if (stored === 'none' || stored === 'malformed') {
    return receipt(blockedDraft(`action_result_unreadable:${requestId}`), action.kind, requestId);
  }
  if (stored.actionKind !== action.kind) {
    return receipt(blockedDraft(`action_result_kind_mismatch:${requestId}`), action.kind, requestId);
  }
  return stored;
}

export type UnfinishedRecovery =
  | { readonly kind: 'clear' }
  | { readonly kind: 'resumed' }
  | { readonly kind: 'blocked'; readonly evidenceId: string; readonly cause?: unknown };

/**
 * Complete the latest unfinished operation before any new public mutation.
 * The original request id and frozen payload are reused; a different actor may
 * proceed only after the recorded holder is observed gone.
 */
export async function recoverUnfinishedOperation(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  actorRef: string,
  sourceEvidence: unknown,
): Promise<UnfinishedRecovery> {
  const inspection = inspectOperationChain(ctx.fs, daemonDir);
  if (inspection.kind === 'clear') return { kind: 'clear' };
  if (inspection.kind === 'blocked') {
    return { kind: 'blocked', evidenceId: inspection.evidenceId, cause: inspection.cause };
  }
  const opsDir = getOperationsDir(daemonDir);
  const requestRead = readOperationRecord(
    ctx.fs,
    getOperationRequestPath(opsDir, inspection.requestId),
  );
  if (requestRead.kind !== 'ok' || requestRead.record.kind !== 'request'
    || requestRead.record.action === undefined) {
    return {
      kind: 'blocked',
      evidenceId: `unfinished_request_unreadable:${inspection.requestId}`,
      ...(requestRead.kind === 'malformed' ? { cause: requestRead.cause } : {}),
    };
  }
  let takeover: GoneEvidence | undefined;
  if (!sameProcessRefIdentity(inspection.holderActorRef, actorRef)) {
    const decoded = decodeProcessRef(inspection.holderActorRef);
    if (decoded.kind !== 'decoded') {
      return {
        kind: 'blocked',
        evidenceId: `unfinished_holder_unverifiable:${inspection.evidenceId}`,
        cause: decoded.evidence,
      };
    }
    const observation = (ctx.inspectProcessRef ?? inspectProcessRef)(decoded.value);
    if (observation.kind !== 'gone') {
      return {
        kind: 'blocked',
        evidenceId: `unfinished_holder_not_gone:${inspection.evidenceId}`,
        cause: new Error(`the unfinished holder is ${observation.kind}`),
      };
    }
    takeover = {
      kind: 'gone',
      actorRef: inspection.holderActorRef,
      evidenceId: `holder_gone:${inspection.evidenceId}`,
    };
  }
  const receipt = await executeLifecycleAction(ctx, daemonDir, {
    requestId: inspection.requestId,
    actorRef,
    sourceEvidence,
    ...(takeover !== undefined ? { takeover } : {}),
  }, requestRead.record.action);
  if (receipt.receiptKind === 'committed' || receipt.receiptKind === 'unchanged'
    || receipt.receiptKind === 'completed') {
    return { kind: 'resumed' };
  }
  return {
    kind: 'blocked',
    evidenceId: receipt.evidenceId,
    ...(receipt.causeText !== undefined ? { cause: receipt.causeText } : {}),
  };
}

// === executeLifecycleAction ===

/**
 * Execute one closed owner business action. The frozen payload and all returned
 * facts live in the PM operation journal; re-entry with the same request id
 * resumes from those facts and never re-runs an unknown external effect.
 */
export async function executeLifecycleAction(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  sessionInput: OperationSessionInput,
  action: LifecycleAction,
  adapters: LifecycleActionAdapters = {},
): Promise<LifecycleReceipt> {
  const invalid = validateLifecycleAction(action);
  if (invalid !== undefined) {
    return receipt(blockedDraft(`action_invalid:${invalid}`), action.kind, sessionInput.requestId);
  }
  const session = acquireOperationSession(ctx.fs, daemonDir, sessionInput);
  if (session.kind === 'blocked') {
    if (session.evidence.evidenceId === `request-already-completed:${sessionInput.requestId}`) {
      return replayCompletedAction(ctx, daemonDir, sessionInput.requestId, action);
    }
    return receipt(
      blockedDraft(session.evidence.evidenceId, session.evidence.cause),
      action.kind,
      sessionInput.requestId,
    );
  }
  const held = session.authority;
  const opsDir = getOperationsDir(daemonDir);
  const resource = resourceOf(daemonDir, held);

  const requestPath = getOperationRequestPath(opsDir, sessionInput.requestId);
  const existingRequest = readOperationRecord(ctx.fs, requestPath);
  if (existingRequest.kind === 'malformed') {
    return receipt(
      blockedDraft(`request_record_malformed:${requestPath}`, existingRequest.cause),
      action.kind,
      sessionInput.requestId,
    );
  }
  if (existingRequest.kind === 'ok') {
    if (existingRequest.record.kind !== 'request' || existingRequest.record.action === undefined) {
      return receipt(
        blockedDraft(`request_record_mismatch:${requestPath}`),
        action.kind,
        sessionInput.requestId,
      );
    }
    if (!sameActionPayload(existingRequest.record.action, action)) {
      return receipt(
        blockedDraft(`action_payload_mismatch:${sessionInput.requestId}`),
        action.kind,
        sessionInput.requestId,
      );
    }
    const durable = confirmOperationRecordDurable(ctx.fs, requestPath);
    if (durable.kind !== 'durable') {
      return receipt(
        blockedDraft(`request_record_not_durable:${durable.stage}`, durable.cause),
        action.kind,
        sessionInput.requestId,
      );
    }
  } else {
    const record: OperationRequestRecord = {
      version: 1,
      kind: 'request',
      requestId: sessionInput.requestId,
      resource,
      generationId: action.kind === 'set_intent' || action.kind === 'spawn'
        ? null
        : action.generationId,
      actorRef: sessionInput.actorRef,
      cause: action.kind,
      previousIntentRevision: expectedIntentRevision(action),
      targets: targetsOf(action),
      action,
      createdAt: new Date().toISOString(),
    };
    const published = publishRequestRecord(ctx.fs, opsDir, record);
    if (published.kind === 'blocked') {
      return receipt(
        blockedDraft(`request_record_blocked:${published.stage}`, published.cause),
        action.kind,
        sessionInput.requestId,
      );
    }
  }

  const storedReceipt = readActionReceipt(ctx, opsDir, sessionInput.requestId);
  if (storedReceipt === 'malformed') {
    return receipt(
      blockedDraft(`action_result_malformed:${sessionInput.requestId}`),
      action.kind,
      sessionInput.requestId,
    );
  }
  if (storedReceipt !== 'none') {
    if (storedReceipt.actionKind !== action.kind) {
      return receipt(
        blockedDraft(`action_result_kind_mismatch:${sessionInput.requestId}`),
        action.kind,
        sessionInput.requestId,
      );
    }
    return finalizeReceipt(ctx, daemonDir, held, sessionInput.actorRef, action.kind, storedReceipt);
  }

  const draft = await driveAction(
    ctx, daemonDir, held, sessionInput.actorRef, action, adapters, opsDir, resource,
  );
  const payload = receipt(draft, action.kind, sessionInput.requestId);
  if (payload.receiptKind === 'pending') return payload;
  if (payload.receiptKind === 'blocked' && !isPreEffectTerminal(payload.evidenceId)) {
    // A possibly-partial external action keeps the claim open.
    return payload;
  }
  return finalizeReceipt(ctx, daemonDir, held, sessionInput.actorRef, action.kind, payload);
}

async function driveAction(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  actorRef: string,
  action: LifecycleAction,
  adapters: LifecycleActionAdapters,
  opsDir: string,
  resource: OperationResourceIdentity,
): Promise<ReceiptDraft> {
  switch (action.kind) {
    case 'set_intent':
      return driveSetIntent(ctx, daemonDir, held, action, opsDir, resource);
    case 'stop_generation':
      return driveExactStop(ctx, daemonDir, held, actorRef, action, adapters, opsDir, resource);
    case 'spawn':
      return driveSpawn(ctx, daemonDir, held, action, opsDir, resource);
    case 'activate':
      return driveActivate(ctx, daemonDir, held, action, opsDir, resource);
    case 'retire':
      return driveRetire(ctx, daemonDir, held, action, opsDir, resource);
    case 'update_fact':
      return driveUpdateFact(ctx, daemonDir, held, action, opsDir, resource);
  }
}

// === set_intent ===

async function driveSetIntent(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  action: Extract<LifecycleAction, { kind: 'set_intent' }>,
  opsDir: string,
  resource: OperationResourceIdentity,
): Promise<ReceiptDraft> {
  const current = readIntentProjection(ctx, daemonDir);
  if (current.kind === 'unknown') {
    return blockedDraft(`intent_unknown:${current.evidenceId}`, current.cause);
  }
  const proposalPath = getOperationProposalPath(opsDir, held.requestId);
  const proposalRead = readOperationRecord(ctx.fs, proposalPath);
  let proposal: OperationProposalRecord;
  if (proposalRead.kind === 'ok' && proposalRead.record.kind === 'proposal') {
    proposal = proposalRead.record;
    const durable = confirmOperationRecordDurable(ctx.fs, proposalPath);
    if (durable.kind !== 'durable') {
      return blockedDraft(`proposal_not_durable:${durable.stage}`, durable.cause);
    }
  } else if (proposalRead.kind === 'none') {
    const oldRevision = current.kind === 'known' ? current.value.revision : null;
    const unchanged = action.onlyIf === 'never_requested' && current.kind === 'known';
    if (unchanged) {
      proposal = {
        version: 1,
        kind: 'proposal',
        requestId: held.requestId,
        resource,
        oldRevision,
        newRevision: current.kind === 'known' ? current.value.revision : 1,
        mode: action.mode,
        targetGenerationId: current.kind === 'known' ? current.value.targetGenerationId : null,
        condition: 'never_requested',
        decision: 'unchanged',
        createdAt: new Date().toISOString(),
      };
    } else {
      const active = activeGenerationId(ctx, daemonDir);
      if (!active.ok) {
        return blockedDraft(`intent_active_unknown:${daemonDir}`, active.cause);
      }
      proposal = {
        version: 1,
        kind: 'proposal',
        requestId: held.requestId,
        resource,
        oldRevision,
        newRevision: (oldRevision ?? 0) + 1,
        mode: action.mode,
        targetGenerationId: active.value,
        condition: action.onlyIf ?? null,
        decision: 'commit',
        createdAt: new Date().toISOString(),
      };
    }
    const published = publishProposalRecord(ctx.fs, opsDir, proposal);
    if (published.kind === 'blocked') {
      return blockedDraft(`proposal_blocked:${published.stage}`, published.cause);
    }
  } else {
    return blockedDraft(
      `proposal_malformed:${proposalPath}`,
      proposalRead.kind === 'malformed' ? proposalRead.cause : 'not a proposal record',
    );
  }

  if (proposal.mode !== action.mode
    || proposal.condition !== (action.onlyIf ?? null)) {
    return blockedDraft(`proposal_conflict:${held.requestId}`);
  }
  if (proposal.decision === 'unchanged') {
    const intent = current.kind === 'known' ? current.value : null;
    if (intent === null) {
      return blockedDraft(`intent_unchanged_missing:${held.requestId}`);
    }
    const evidenceId = `intent_unchanged:${intent.revision}`;
    const commit = publishIntentCommitRecord(ctx.fs, opsDir, {
      version: 1,
      kind: 'intent_commit',
      requestId: held.requestId,
      resource,
      revision: intent.revision,
      mode: intent.mode,
      targetGenerationId: intent.targetGenerationId,
      projectionDurability: 'durable',
      evidenceId,
      createdAt: new Date().toISOString(),
    });
    if (commit.kind === 'blocked') {
      return blockedDraft(`intent_commit_blocked:${commit.stage}`, commit.cause);
    }
    return {
      receiptKind: 'unchanged',
      evidenceId,
      intent,
    };
  }

  const targetIntent: LifecycleIntentProjection = {
    revision: proposal.newRevision,
    mode: proposal.mode,
    requestId: held.requestId,
    targetGenerationId: proposal.targetGenerationId,
  };
  const prepared = publishPrepared(
    ctx, opsDir, held.requestId, resource, preparedEffectId('intent_projection'),
    'intent_projection', targetIntent,
  );
  if (!prepared.ok) return blockedDraft(prepared.evidenceId ?? 'intent_prepare_failed', prepared.cause);

  const observed = readIntentProjection(ctx, daemonDir);
  if (observed.kind === 'unknown') {
    return blockedDraft(`intent_unknown:${observed.evidenceId}`, observed.cause);
  }
  const alreadyApplied = observed.kind === 'known'
    && observed.value.revision === targetIntent.revision
    && observed.value.mode === targetIntent.mode
    && observed.value.targetGenerationId === targetIntent.targetGenerationId;
  let projectionDurability: 'durable' | 'visible_unknown' = 'durable';
  let durabilityCause: unknown;
  if (!alreadyApplied) {
    if (observed.kind === 'known'
      && observed.value.revision !== (proposal.oldRevision ?? 0)) {
      return blockedDraft(
        `intent_conflict:${held.requestId}:${observed.value.revision}`,
        new Error('a different intent revision is current; the proposal is not applied'),
      );
    }
    let write;
    try {
      write = ctx.fs.writeAtomicSync(getRunIntentPath(daemonDir), serializeIntent(targetIntent));
    } catch (error) {
      // silent: the projection write error is delivered as typed evidence.
      return blockedDraft(`intent_write_failed:${held.requestId}`, error);
    }
    if (write.kind === 'committed_durability_unknown') {
      projectionDurability = 'visible_unknown';
      durabilityCause = write.error;
    }
    const result = publishEffectResult(
      ctx, opsDir, held.requestId, resource, preparedEffectId('intent_projection'),
      'intent_projection', true, write.kind === 'durable' ? 'durable' : 'unknown',
      { revision: targetIntent.revision, durability: write.kind },
    );
    if (!result.ok) return blockedDraft(result.evidenceId ?? 'intent_result_failed', result.cause);
  } else {
    const result = publishEffectResult(
      ctx, opsDir, held.requestId, resource, preparedEffectId('intent_projection'),
      'intent_projection', true, 'durable', { revision: targetIntent.revision, durability: 'durable' },
    );
    if (!result.ok) return blockedDraft(result.evidenceId ?? 'intent_result_failed', result.cause);
  }
  if (projectionDurability === 'durable') {
    try {
      ctx.fs.syncSync(getRunIntentPath(daemonDir));
      ctx.fs.syncSync(path.dirname(getRunIntentPath(daemonDir)));
    } catch (error) {
      // silent: a visible projection whose fsync fails stays durability-unknown.
      projectionDurability = 'visible_unknown';
      durabilityCause = error;
    }
  }

  const evidenceId = projectionDurability === 'durable'
    ? `intent:${targetIntent.revision}`
    : `intent_visible_unknown:${targetIntent.revision}`;
  const commit: OperationIntentCommitRecord = {
    version: 1,
    kind: 'intent_commit',
    requestId: held.requestId,
    resource,
    revision: targetIntent.revision,
    mode: targetIntent.mode,
    targetGenerationId: targetIntent.targetGenerationId,
    projectionDurability,
    evidenceId,
    createdAt: new Date().toISOString(),
  };
  const commitRead = readOperationRecord(ctx.fs, getOperationIntentCommitPath(opsDir, held.requestId));
  if (commitRead.kind === 'malformed') {
    return blockedDraft(`intent_commit_malformed:${held.requestId}`, commitRead.cause);
  }
  if (commitRead.kind === 'none') {
    const published = publishIntentCommitRecord(ctx.fs, opsDir, commit);
    if (published.kind === 'blocked') {
      return blockedDraft(`intent_commit_blocked:${published.stage}`, published.cause);
    }
  }
  if (projectionDurability !== 'durable') {
    return {
      receiptKind: 'pending',
      evidenceId,
      intent: targetIntent,
      ...(durabilityCause !== undefined ? { causeText: formatErr(durabilityCause) } : {}),
    };
  }
  return {
    receiptKind: 'committed',
    evidenceId,
    intent: targetIntent,
    outcome: {
      kind: 'intent',
      revision: targetIntent.revision,
      mode: targetIntent.mode,
      targetGenerationId: targetIntent.targetGenerationId,
    },
  };
}

// === exact stop ===

function timingFrom(_adapters: LifecycleActionAdapters): TerminationTiming {
  return STOP_TIMING;
}

function returnKindOf(step: TerminationStep): OperationStepReturnKind {
  if (step.kind === 'progress') return 'progress';
  if (step.kind === 'complete') return 'complete';
  return 'blocked';
}

function sleepUntil(
  atMs: number,
  adapters: LifecycleActionAdapters,
  ctx: ProcessManagerContext,
): Promise<void> {
  const now = adapters.now?.() ?? Date.now();
  const delay = Math.max(0, atMs - now);
  const sleep = adapters.sleep ?? ctx.sleep
    ?? ((ms: number) => clockSleep(systemClock, Math.max(0, ms)));
  return sleep(delay);
}

function sessionStillCurrent(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  actorRef: string,
  intentRevision: number,
  requireStopped: boolean,
): { readonly ok: true } | { readonly ok: false; readonly cause: unknown } {
  const verified = verifyOperationSession(ctx.fs, daemonDir, held, { actorRef });
  if (verified.kind !== 'held') {
    return { ok: false, cause: new Error(`session authority lost: ${verified.evidence.evidenceId}`) };
  }
  const intent = readIntentProjection(ctx, daemonDir);
  if (intent.kind !== 'known'
    || intent.value.revision !== intentRevision
    || (requireStopped && intent.value.mode !== 'stopped')) {
    return { ok: false, cause: new Error('intent revision or mode changed; old stop is stale') };
  }
  return { ok: true };
}

async function driveExactStop(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  actorRef: string,
  action: Extract<LifecycleAction, { kind: 'stop_generation' }>,
  adapters: LifecycleActionAdapters,
  opsDir: string,
  resource: OperationResourceIdentity,
): Promise<ReceiptDraft> {
  const intent = readIntentProjection(ctx, daemonDir);
  if (intent.kind === 'unknown') {
    return blockedDraft(`intent_unknown:${intent.evidenceId}`, intent.cause);
  }
  const requireStopped = action.cause === 'requested_stop';
  if (intent.kind !== 'known'
    || intent.value.revision !== action.intentRevision
    || (requireStopped && intent.value.mode !== 'stopped')) {
    return completedDraft(`stop_stale:${held.requestId}`, { kind: 'stop', result: 'stale' });
  }
  const target = action.generationId;
  if (target === null) {
    return completedDraft(`stop_no_target:${held.requestId}`, { kind: 'stop', result: 'no_target' });
  }
  if (ctx.fs.existsSync(getRetiredDirFor(daemonDir, target))) {
    return completedDraft(`stop_already_gone:${target}`, { kind: 'stop', result: 'already_gone' });
  }
  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'malformed') {
    return blockedDraft(`stop_active_malformed:${target}`, active.cause);
  }
  let source: 'active' | 'spawning';
  let pidFact: ReturnType<typeof inspectActivePid>;
  if (active.status === 'ok' && active.record.generation_id === target) {
    source = 'active';
    pidFact = inspectActivePid(ctx, daemonDir);
  } else {
    const spawning = inspectSpawning(ctx, daemonDir);
    if (spawning.status === 'malformed') {
      return blockedDraft(`stop_spawning_malformed:${target}`, spawning.cause);
    }
    if (spawning.status !== 'ok' || spawning.record.generation_id !== target) {
      return completedDraft(
        `stop_no_current_generation:${target}`,
        { kind: 'stop', result: 'no_current_generation' },
      );
    }
    const spawningPid = inspectSpawningPid(ctx, daemonDir);
    if (spawningPid.status === 'malformed') {
      return blockedDraft(`stop_pid_malformed:${target}`, spawningPid.cause);
    }
    if (spawningPid.status === 'none') {
      // A not-yet-arrived generation owns no process. Record the immutable stop
      // intent so the parent's spawn barrier aborts this exact generation; a
      // sibling generation is never signalled.
      const marker = writeStopIntent(ctx, daemonDir, held.requestId, target, 'spawning');
      if (marker.kind !== 'written') {
        return blockedDraft(
          `stop_intent_write_${marker.kind}:${target}`,
          'cause' in marker ? marker.cause : marker,
        );
      }
      return completedDraft(`stop_not_started:${target}`, { kind: 'stop', result: 'not_started' });
    }
    source = 'spawning';
    pidFact = spawningPid;
  }
  if (pidFact.status !== 'ok' || pidFact.record.generation_id !== target) {
    return blockedDraft(
      `stop_pid_missing:${target}`,
      pidFact.status === 'malformed'
        ? pidFact.cause
        : `${source} pid fact is missing or mismatched`,
    );
  }
  const decoded = decodeProcessFact(pidFact.record);
  const targetRef = decoded.kind === 'decoded' ? decoded.value : null;
  if (pidFact.record.pid === getCurrentProcessId()
    && adapters.begin === undefined && adapters.advance === undefined
    && ctx.beginTermination === undefined && ctx.advanceTermination === undefined) {
    // Never signal the owner process itself through the real L1 path.
    return blockedDraft(
      `stop_self_target:${target}`,
      new Error('refusing to signal the current process as a termination target'),
    );
  }

  const attemptId = 'attempt-1';
  const targetPath = getOperationTargetPath(opsDir, held.requestId, target, attemptId);
  const targetRead = readOperationRecord(ctx.fs, targetPath);
  if (targetRead.kind === 'malformed' || (targetRead.kind === 'ok' && targetRead.record.kind !== 'target')) {
    return blockedDraft(`stop_target_record_malformed:${target}`,
      targetRead.kind === 'malformed' ? targetRead.cause : 'not a target record');
  }
  if (targetRead.kind === 'none') {
    const record: OperationTargetRecord = {
      version: 1,
      kind: 'target',
      requestId: held.requestId,
      targetId: target,
      attemptId,
      resource,
      targetRef: targetRef ?? LEGACY_REF_UNREADABLE,
      targetGenerationId: target,
      ownership: { kind: 'owned', evidenceId: `${source}:${target}` },
      authorization: { decision: 'allowed', evidenceId: `authorization:${target}` },
      createdAt: new Date().toISOString(),
    };
    const published = publishTargetRecord(ctx.fs, opsDir, record);
    if (published.kind === 'blocked') {
      return blockedDraft(`stop_target_record_blocked:${published.stage}`, published.cause);
    }
  }
  const prepared = publishPrepared(
    ctx, opsDir, held.requestId, resource, preparedEffectId('terminate'),
    'terminate', { target, revision: action.intentRevision },
  );
  if (!prepared.ok) return blockedDraft(prepared.evidenceId ?? 'stop_prepare_failed', prepared.cause);

  const recovery = readOperationRecovery(ctx.fs, opsDir, held.requestId);
  if (recovery.kind === 'malformed') {
    return blockedDraft(`stop_steps_malformed:${recovery.record}`, recovery.cause);
  }
  if (recovery.kind === 'none') {
    return blockedDraft(`stop_request_missing:${held.requestId}`);
  }
  const attempt = recovery.kind === 'ok'
    ? recovery.targets.find(entry => entry.targetId === target)?.attempts[0]
    : undefined;
  const steps = attempt?.steps ?? [];
  const final = recovery.kind === 'ok' ? recovery.final : null;
  if (final !== null) {
    const targetOutcome = final.targets.find(entry => entry.targetId === target)?.outcome;
    const result: LifecycleStopResult = targetOutcome === 'gone' || targetOutcome === 'still_alive'
      ? targetOutcome
      : 'unknown';
    if (result === 'gone' && action.cause !== 'failed_start') {
      const retireBlocked = retireGoneGeneration(ctx, daemonDir, target);
      if (retireBlocked !== undefined) return retireBlocked;
    }
    ctx.audit.write(
      result === 'gone'
        ? PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_STOPPED
        : PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_STOP_FAILED,
      `daemon_dir=${daemonDir}`,
      `pid=${pidFact.record.pid}`,
      `via=${result === 'gone' ? 'confirmed_gone' : result}`,
      `from=${source}`,
      `child_exit_facts=${exitFactCount(ctx, daemonDir, target)}`,
    );
    return completedDraft(`stop_final:${held.requestId}`, {
      kind: 'stop',
      result,
      pid: pidFact.record.pid,
      ...(result === 'gone' ? { via: 'confirmed_gone' as const } : {}),
    });
  }
  if (targetRef === null) {
    const blockedFinal: OperationFinalRecord = finalRecordOf(held, resource, target, 'unknown', 0);
    const published = publishFinalRecord(ctx.fs, opsDir, blockedFinal);
    if (published.kind === 'blocked') {
      return blockedDraft(`stop_final_blocked:${published.stage}`, published.cause);
    }
    return completedDraft(`stop_identity_unavailable:${target}`, { kind: 'stop', result: 'unknown' });
  }

  const begin = adapters.begin ?? ctx.beginTermination ?? beginTermination;
  const advance = adapters.advance ?? ctx.advanceTermination ?? advanceTermination;
  const last = steps.at(-1);
  let previousDigest = last?.digest ?? null;
  let seq = steps.length;
  let step: TerminationStep;
  if (last === undefined) {
    step = begin(targetRef as ProcessRef, timingFrom(adapters));
  } else {
    const current = sessionStillCurrent(ctx, daemonDir, held, actorRef, action.intentRevision, requireStopped);
    if (!current.ok) {
      return blockedDraft(`stop_stale_before_recover:${target}`, current.cause);
    }
    if (last.record.returnKind === 'blocked' || last.record.checkpoint === null) {
      const resultFinal = finalRecordOf(held, resource, target, 'unknown', seq);
      const published = publishFinalRecord(ctx.fs, opsDir, resultFinal);
      if (published.kind === 'blocked') {
        return blockedDraft(`stop_final_blocked:${published.stage}`, published.cause);
      }
      return completedDraft(`stop_terminal_blocked:${target}`, { kind: 'stop', result: 'unknown' });
    }
    step = await advance({ kind: 'recover', stored: last.record.checkpoint });
  }

  for (let iteration = 0; iteration < MAX_STEPS_PER_TARGET; iteration += 1) {
    seq += 1;
    const record: OperationStepRecord = {
      version: 1,
      kind: 'step',
      requestId: held.requestId,
      targetId: target,
      attemptId,
      seq,
      resource,
      returnKind: returnKindOf(step),
      checkpoint: step.checkpoint,
      evidence: step.evidence,
      l1Result: { visible: true, durability: 'durable' },
      previousDigest,
      createdAt: new Date().toISOString(),
    };
    const published = publishStepRecord(ctx.fs, opsDir, record);
    const stepPath = getOperationStepPath(opsDir, held.requestId, target, attemptId, seq);
    if (published.kind !== 'durable' && published.kind !== 'existing_same') {
      return blockedDraft(`stop_step_blocked:${published.stage}:${seq}`, published.cause);
    }
    previousDigest = digestOperationRecord(ctx.fs.readSync(stepPath));

    if (step.kind === 'complete') {
      const final = finalRecordOf(held, resource, target, step.outcome, seq);
      const finalPublished = publishFinalRecord(ctx.fs, opsDir, final);
      if (finalPublished.kind === 'blocked') {
        return blockedDraft(`stop_final_blocked:${finalPublished.stage}`, finalPublished.cause);
      }
      if (step.outcome === 'gone' && action.cause !== 'failed_start') {
        const retireBlocked = retireGoneGeneration(ctx, daemonDir, target);
        if (retireBlocked !== undefined) return retireBlocked;
      }
      ctx.audit.write(
        step.outcome === 'gone'
          ? PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_STOPPED
          : PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_STOP_FAILED,
        `daemon_dir=${daemonDir}`,
        `pid=${pidFact.record.pid}`,
        `via=${step.outcome === 'gone' ? 'confirmed_gone' : step.outcome}`,
        `from=${source}`,
        `child_exit_facts=${exitFactCount(ctx, daemonDir, target)}`,
      );
      return completedDraft(`stop_step:${stepPath}`, {
        kind: 'stop',
        result: step.outcome,
        pid: pidFact.record.pid,
        ...(step.outcome === 'gone' ? { via: 'confirmed_gone' as const } : {}),
      });
    }
    if (step.kind === 'blocked') {
      const final = finalRecordOf(held, resource, target, 'unknown', seq);
      const finalPublished = publishFinalRecord(ctx.fs, opsDir, final);
      if (finalPublished.kind === 'blocked') {
        return blockedDraft(`stop_final_blocked:${finalPublished.stage}`, finalPublished.cause);
      }
      ctx.audit.write(
        PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_STOP_FAILED,
        `daemon_dir=${daemonDir}`,
        `pid=${pidFact.record.pid}`,
        `via=blocked:${step.reason}`,
        `from=${source}`,
        `child_exit_facts=${exitFactCount(ctx, daemonDir, target)}`,
      );
      return completedDraft(`stop_step_blocked:${step.reason}:${stepPath}`, { kind: 'stop', result: 'unknown' });
    }
    if (step.next.kind === 'wait') await sleepUntil(step.next.atMs, adapters, ctx);
    const current = sessionStillCurrent(ctx, daemonDir, held, actorRef, action.intentRevision, requireStopped);
    if (!current.ok) {
      return blockedDraft(`stop_stale_before_signal:${target}:${seq}`, current.cause);
    }
    step = await advance({ kind: 'continue', checkpoint: step.checkpoint as TerminationCheckpoint });
  }
  const exhausted = finalRecordOf(held, resource, target, 'unknown', seq);
  const exhaustedPublished = publishFinalRecord(ctx.fs, opsDir, exhausted);
  if (exhaustedPublished.kind === 'blocked') {
    return blockedDraft(`stop_final_blocked:${exhaustedPublished.stage}`, exhaustedPublished.cause);
  }
  return completedDraft(`stop_budget_exhausted:${target}`, { kind: 'stop', result: 'unknown' });
}

/**
 * Retire the frozen generation at whichever owned slot currently holds its
 * exact id. Relocation between spawning and active is tolerated; a different
 * generation is never touched.
 */
function retireGoneGeneration(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  target: string,
): ReceiptDraft | undefined {
  if (ctx.fs.existsSync(getRetiredDirFor(daemonDir, target))) return undefined;
  const activeNow = inspectActive(ctx, daemonDir);
  let sourceNow: 'active' | 'spawning' | null = null;
  if (activeNow.status === 'ok' && activeNow.record.generation_id === target) {
    sourceNow = 'active';
  } else {
    const spawningNow = inspectSpawning(ctx, daemonDir);
    if (spawningNow.status === 'ok' && spawningNow.record.generation_id === target) {
      sourceNow = 'spawning';
    }
  }
  if (sourceNow === null) return undefined;
  const retired = retireGeneration(ctx, daemonDir, { generationId: target }, 'stopped', sourceNow);
  if (retired.kind === 'retired' || retired.kind === 'no_generation'
    || retired.kind === 'collision') {
    return undefined;
  }
  return blockedDraft(
    `stop_retire_${retired.kind}:${target}`,
    'cause' in retired ? retired.cause : retired.record,
  );
}

function exitFactCount(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  generationId: string,
): string {
  const read = readChildExits(ctx, daemonDir, generationId);
  return read.kind === 'ok' ? String(read.facts.length) : 'unknown';
}

function finalRecordOf(
  held: HeldOperation,
  resource: OperationResourceIdentity,
  target: string,
  outcome: 'gone' | 'still_alive' | 'unknown' | 'foreign',
  steps: number,
): OperationFinalRecord {
  return {
    version: 1,
    kind: 'final',
    requestId: held.requestId,
    resource,
    outcome: outcome === 'gone' ? 'complete' : 'blocked',
    summary: outcome === 'gone'
      ? `target ${target} disposed in ${steps} step(s)`
      : `target ${target} incomplete: ${outcome} after ${steps} step(s)`,
    targets: [{ targetId: target, outcome, evidenceId: `final:${target}` }],
    createdAt: new Date().toISOString(),
  };
}

// === spawn ===

type SpawnResultPayload =
  | { readonly result: 'spawned'; readonly pid: number; readonly generationId: string }
  | { readonly result: 'failed'; readonly errorText?: string };

function spawnResultOf(value: unknown): SpawnResultPayload | undefined {
  if (!isRecord(value)) return undefined;
  if (value.result === 'spawned'
    && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0
    && typeof value.generationId === 'string' && value.generationId.length > 0) {
    return { result: 'spawned', pid: value.pid, generationId: value.generationId };
  }
  if (value.result === 'failed') {
    return {
      result: 'failed',
      ...(typeof value.errorText === 'string' ? { errorText: value.errorText } : {}),
    };
  }
  return undefined;
}

async function driveSpawn(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  action: Extract<LifecycleAction, { kind: 'spawn' }>,
  opsDir: string,
  resource: OperationResourceIdentity,
): Promise<ReceiptDraft> {
  const intent = readIntentProjection(ctx, daemonDir);
  if (intent.kind === 'unknown') {
    return blockedDraft(`intent_unknown:${intent.evidenceId}`, intent.cause);
  }
  if (intent.kind !== 'known' || intent.value.revision !== action.intentRevision
    || intent.value.mode !== 'running') {
    return completedDraft(`spawn_stale:${held.requestId}`, {
      kind: 'spawn_skipped',
      reason: intent.kind === 'known' && intent.value.mode !== 'running'
        ? 'mode_not_running'
        : 'revision_mismatch',
    });
  }

  const effectId = preparedEffectId('spawn_os');
  const existingResult = readEffectResult(ctx, opsDir, held.requestId, effectId);
  if (existingResult === 'malformed') {
    return blockedDraft(`spawn_result_malformed:${held.requestId}`);
  }
  if (existingResult !== 'none') {
    const parsed = spawnResultOf(existingResult.payload);
    if (parsed === undefined) return blockedDraft(`spawn_result_unreadable:${held.requestId}`);
    if (parsed.result === 'failed') {
      return blockedDraft(
        `spawn_failed:${held.requestId}`,
        new Error(parsed.errorText ?? 'spawn failed with no child evidence'),
      );
    }
    if (action.generationId !== null && parsed.generationId !== action.generationId) {
      return blockedDraft(
        `spawn_generation_mismatch:${held.requestId}`,
        new Error('the persisted spawn fact belongs to another generation'),
      );
    }
    return completedDraft(`spawn_result:${held.requestId}`, {
      kind: 'spawn',
      pid: parsed.pid,
      generationId: parsed.generationId,
    });
  }

  const preparedPath = getOperationEffectPreparedPath(opsDir, held.requestId, effectId);
  const preparedRead = readOperationRecord(ctx.fs, preparedPath);
  if (preparedRead.kind === 'ok' && preparedRead.record.kind === 'os_prepared') {
    // A prepared OS effect with no returned fact may have created a child. Only
    // a persisted spawning PID proves what happened; otherwise the handoff stays
    // unresolved and a second spawn is forbidden.
    const spawningPid = inspectSpawningPid(ctx, daemonDir);
    if (spawningPid.status === 'ok' && (action.generationId === null
      || spawningPid.record.generation_id === action.generationId)) {
      const result = publishEffectResult(
        ctx, opsDir, held.requestId, resource, effectId, 'spawn_os', true, 'durable',
        { result: 'spawned', pid: spawningPid.record.pid, generationId: spawningPid.record.generation_id },
      );
      if (!result.ok) return blockedDraft(result.evidenceId ?? 'spawn_result_failed', result.cause);
      return completedDraft(`spawn_recovered:${held.requestId}`, {
        kind: 'spawn',
        pid: spawningPid.record.pid,
        generationId: spawningPid.record.generation_id,
      });
    }
    const arrivalEvidence = anyArrivalEvidence(ctx, daemonDir);
    return blockedDraft(
      `spawn_handoff_unresolved:${held.requestId}`,
      new Error(
        'OS spawn may have created a child; no persisted PID confirms the handoff'
        + (arrivalEvidence === undefined ? '' : ` (arrival evidence: ${arrivalEvidence})`),
      ),
    );
  }
  if (preparedRead.kind === 'malformed') {
    return blockedDraft(`spawn_prepared_malformed:${held.requestId}`, preparedRead.cause);
  }

  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'malformed') {
    return blockedDraft(`spawn_active_malformed:${held.requestId}`, active.cause);
  }
  if (active.status === 'ok') {
    const pidFact = inspectActivePid(ctx, daemonDir);
    if (pidFact.status !== 'ok' || pidFact.record.generation_id !== active.record.generation_id) {
      return blockedDraft(
        `spawn_active_unverified:${active.record.generation_id}`,
        pidFact.status === 'malformed' ? pidFact.cause : 'active pid fact is missing',
      );
    }
    if (observeProcessFact(ctx, pidFact.record).kind !== 'gone') {
      return blockedDraft(
        `spawn_active_owner:${active.record.generation_id}`,
        new Error('an active owner is still alive or unverifiable'),
      );
    }
    const retired = retireGeneration(
      ctx, daemonDir, { generationId: active.record.generation_id }, 'confirmed_dead', 'active',
    );
    if (retired.kind !== 'retired' && retired.kind !== 'no_generation'
      && retired.kind !== 'collision') {
      return blockedDraft(
        `spawn_active_retire_failed:${retired.kind}`,
        'cause' in retired ? retired.cause : retired,
      );
    }
  }
  const spawning = inspectSpawning(ctx, daemonDir);
  if (spawning.status === 'malformed') {
    return blockedDraft(`spawn_spawning_malformed:${held.requestId}`, spawning.cause);
  }
  if (spawning.status === 'ok') {
    return blockedDraft(
      `spawn_in_progress:${spawning.record.generation_id}`,
      new Error('a spawning generation already exists'),
    );
  }

  const record = newProcessGeneration(ctx, daemonDir);
  if (action.generationId !== null && record.generation_id !== action.generationId) {
    return blockedDraft(
      `spawn_generation_frozen_mismatch:${action.generationId}`,
      new Error('a pre-frozen generation id cannot be assigned by the spawn action'),
    );
  }
  prepareGeneration(ctx, record);
  const commit = commitSpawning(ctx, record);
  if (commit.kind === 'foreign_spawning') {
    return blockedDraft(
      `spawn_commit_lost:${commit.winner.generation_id}`,
      new Error('another generation owns the spawning slot'),
    );
  }
  if (commit.kind !== 'committed') {
    return blockedDraft(
      `spawn_commit_blocked:${commit.kind}`,
      'cause' in commit ? commit.cause : commit,
    );
  }
  const prepared = publishPrepared(
    ctx, opsDir, held.requestId, resource, effectId, 'spawn_os',
    { generationId: record.generation_id, revision: action.intentRevision, options: action.options },
  );
  if (!prepared.ok) return blockedDraft(prepared.evidenceId ?? 'spawn_prepare_failed', prepared.cause);

  // Spawn barrier: a stop intent bound to this exact generation aborts before
  // the OS spawn; the generation is retired with its failure fact retained.
  if (hasStopIntentForGeneration(ctx, daemonDir, record.generation_id)) {
    const failure = await writeFailureFact(
      ctx, record, 'stop intent recorded before child spawned',
    );
    if (failure.kind !== 'written') {
      return blockedDraft(
        `spawn_stop_intent_failure_${failure.kind}:${held.requestId}`,
        'cause' in failure ? failure.cause : failure,
      );
    }
    const retired = retireGeneration(
      ctx, daemonDir, { generationId: record.generation_id }, 'stopped', 'spawning',
    );
    if (retired.kind !== 'retired' && retired.kind !== 'no_generation'
      && retired.kind !== 'collision') {
      return blockedDraft(
        `spawn_stop_intent_retire_${retired.kind}:${held.requestId}`,
        'cause' in retired ? retired.cause : retired,
      );
    }
    return completedDraft(`spawn_stop_intent:${held.requestId}`, {
      kind: 'spawn_skipped',
      reason: 'stop_intent',
    });
  }

  const childEnv = {
    ...(action.options.env ?? {}),
    [PROCESS_GENERATION_ENV]: record.generation_id,
  };
  ctx.fs.ensureDirSync(path.dirname(action.options.logFile));
  let spawnOutcome;
  try {
    spawnOutcome = await (ctx.spawnDetached ?? spawnDetached)(
      action.options.command,
      [...action.options.args],
      {
        ...(action.options.cwd !== undefined ? { cwd: action.options.cwd } : {}),
        env: childEnv,
        logFile: action.options.logFile,
      },
    );
  } catch (error) {
    const failed = publishEffectResult(
      ctx, opsDir, held.requestId, resource, effectId, 'spawn_os', false, 'durable',
      { result: 'failed', errorText: formatErr(error) },
    );
    if (!failed.ok) return blockedDraft(failed.evidenceId ?? 'spawn_result_failed', failed.cause);
    return blockedDraft(`spawn_failed:${held.requestId}`, error);
  }
  if (spawnOutcome.kind === 'failed') {
    const failure = spawnOutcome.failure;
    const failed = publishEffectResult(
      ctx, opsDir, held.requestId, resource, effectId, 'spawn_os', false, 'durable',
      {
        result: 'failed',
        errorText: `${failure.message} (errno=${failure.errno ?? failure.code ?? 'unknown'})`,
      },
    );
    if (!failed.ok) return blockedDraft(failed.evidenceId ?? 'spawn_result_failed', failed.cause);
    return blockedDraft(`spawn_failed:${held.requestId}`, new Error(failure.message));
  }

  const pid = spawnOutcome.pid;
  const captured = captureProcessFactRef(ctx, pid);
  const startTime = captured.kind === 'captured' ? captured.target.startTime : undefined;
  const processRef = captured.kind === 'captured' ? captured.value : undefined;
  const pidWrite = await writeChildPid(ctx, record, pid, startTime, processRef);
  if (pidWrite.kind !== 'written') {
    return blockedDraft(
      `spawn_handoff_unresolved:${record.generation_id}:${pidWrite.kind}`,
      new Error('child was created but its persisted identity could not be written'),
    );
  }
  // The child identity is durable before the session completes; readiness is
  // observed by the caller after the authority is released (never held here).
  const result = publishEffectResult(
    ctx, opsDir, held.requestId, resource, effectId, 'spawn_os', true, 'durable',
    { result: 'spawned', pid, generationId: record.generation_id },
  );
  if (!result.ok) return blockedDraft(result.evidenceId ?? 'spawn_result_failed', result.cause);
  return completedDraft(`spawn:${held.requestId}`, {
    kind: 'spawn',
    pid,
    generationId: record.generation_id,
  });
}

function anyArrivalEvidence(ctx: ProcessManagerContext, daemonDir: DaemonDir): string | undefined {
  const arrivalsDir = getArrivalsDir(daemonDir);
  try {
    const entries = ctx.fs.listSync(arrivalsDir, { includeDirs: true });
    return entries.length > 0 ? `arrivals:${arrivalsDir}` : undefined;
  } catch {
    // silent: arrival presence is diagnostic here; its absence proves nothing.
    return undefined;
  }
}

// === activate / retire / fact ===

function requireRevision(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  action: Extract<LifecycleAction, { kind: 'activate' | 'retire' | 'update_fact' }>,
  requireRunning: boolean,
): { readonly ok: true; readonly intent: LifecycleIntentProjection } | {
  readonly ok: false; readonly draft: ReceiptDraft;
} {
  const intent = readIntentProjection(ctx, daemonDir);
  if (intent.kind === 'unknown') {
    return { ok: false, draft: blockedDraft(`intent_unknown:${intent.evidenceId}`, intent.cause) };
  }
  if (intent.kind !== 'known' || intent.value.revision !== action.intentRevision
    || (requireRunning && intent.value.mode !== 'running')) {
    return {
      ok: false,
      draft: blockedDraft(`intent_stale:${action.kind}:${action.generationId}`,
        new Error('intent revision or mode changed')),
    };
  }
  return { ok: true, intent: intent.value };
}

async function driveActivate(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  action: Extract<LifecycleAction, { kind: 'activate' }>,
  opsDir: string,
  resource: OperationResourceIdentity,
): Promise<ReceiptDraft> {
  const revision = requireRevision(ctx, daemonDir, action, true);
  if (!revision.ok) return revision.draft;
  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'malformed') {
    return blockedDraft(`activate_active_malformed:${action.generationId}`, active.cause);
  }
  if (active.status === 'ok' && active.record.generation_id === action.generationId) {
    return completedDraft(`activate_already:${action.generationId}`, {
      kind: 'activate',
      generationId: action.generationId,
    });
  }
  const prepared = publishPrepared(
    ctx, opsDir, held.requestId, resource, preparedEffectId('activate_move'),
    'activate_move', { generationId: action.generationId },
  );
  if (!prepared.ok) return blockedDraft(prepared.evidenceId ?? 'activate_prepare_failed', prepared.cause);

  const spawning = inspectSpawning(ctx, daemonDir);
  if (spawning.status === 'malformed') {
    return blockedDraft(`activate_spawning_malformed:${action.generationId}`, spawning.cause);
  }
  if (spawning.status !== 'ok' || spawning.record.generation_id !== action.generationId) {
    return blockedDraft(
      `activate_not_spawning:${action.generationId}`,
      new Error('the frozen generation is not the current spawning generation'),
    );
  }
  const pidFact = inspectSpawningPid(ctx, daemonDir);
  if (pidFact.status !== 'ok' || pidFact.record.generation_id !== action.generationId) {
    return blockedDraft(`activate_pid_missing:${action.generationId}`,
      pidFact.status === 'malformed' ? pidFact.cause : 'spawning pid fact is missing');
  }
  if (action.pid !== undefined && action.pid !== pidFact.record.pid) {
    return blockedDraft(`activate_pid_mismatch:${action.generationId}`,
      new Error('the spawning pid fact does not match the frozen activation pid'));
  }
  const outcome = activateGeneration(ctx, daemonDir, {
    generationId: action.generationId,
    pid: pidFact.record.pid,
  });
  if (outcome.kind === 'activated' || outcome.kind === 'already_active') {
    const result = publishEffectResult(
      ctx, opsDir, held.requestId, resource, preparedEffectId('activate_move'),
      'activate_move', true, 'durable', { generationId: action.generationId, result: outcome.kind },
    );
    if (!result.ok) return blockedDraft(result.evidenceId ?? 'activate_result_failed', result.cause);
    return completedDraft(`activate:${action.generationId}`, {
      kind: 'activate',
      generationId: action.generationId,
    });
  }
  const cause = 'cause' in outcome ? outcome.cause : outcome;
  return blockedDraft(`activate_${outcome.kind}:${action.generationId}`, cause);
}

async function driveRetire(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  action: Extract<LifecycleAction, { kind: 'retire' }>,
  opsDir: string,
  resource: OperationResourceIdentity,
): Promise<ReceiptDraft> {
  const revision = requireRevision(ctx, daemonDir, action, false);
  if (!revision.ok) return revision.draft;
  if (ctx.fs.existsSync(getRetiredDirFor(daemonDir, action.generationId))) {
    return completedDraft(`retire_already:${action.generationId}`, {
      kind: 'retire',
      generationId: action.generationId,
      result: 'already_retired',
    });
  }
  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'malformed') {
    return blockedDraft(`retire_active_malformed:${action.generationId}`, active.cause);
  }
  const spawning = inspectSpawning(ctx, daemonDir);
  if (spawning.status === 'malformed') {
    return blockedDraft(`retire_spawning_malformed:${action.generationId}`, spawning.cause);
  }
  const source = active.status === 'ok' && active.record.generation_id === action.generationId
    ? 'active'
    : spawning.status === 'ok' && spawning.record.generation_id === action.generationId
      ? 'spawning'
      : null;
  if (source === null) {
    return completedDraft(`retire_no_generation:${action.generationId}`, {
      kind: 'retire',
      generationId: action.generationId,
      result: 'no_generation',
    });
  }
  const prepared = publishPrepared(
    ctx, opsDir, held.requestId, resource, preparedEffectId('retire_move'),
    'retire_move', { generationId: action.generationId, source },
  );
  if (!prepared.ok) return blockedDraft(prepared.evidenceId ?? 'retire_prepare_failed', prepared.cause);

  const pidFact = source === 'active'
    ? inspectActivePid(ctx, daemonDir)
    : inspectSpawningPid(ctx, daemonDir);
  if (pidFact.status !== 'ok' || pidFact.record.generation_id !== action.generationId) {
    return blockedDraft(`retire_pid_missing:${action.generationId}`,
      pidFact.status === 'malformed' ? pidFact.cause : 'generation pid fact is missing');
  }
  const observation = observeProcessFact(ctx, pidFact.record);
  if (observation.kind !== 'gone') {
    return blockedDraft(
      `retire_not_gone:${action.generationId}`,
      new Error(`generation is ${observation.kind}; retire requires confirmed gone`),
    );
  }
  if (action.failureReason !== undefined && source === 'spawning') {
    const current = inspectSpawning(ctx, daemonDir);
    if (current.status !== 'ok' || current.record.generation_id !== action.generationId) {
      return blockedDraft(`retire_failure_source_moved:${action.generationId}`);
    }
    const failure = await writeFailureFact(ctx, current.record, action.failureReason);
    if (failure.kind !== 'written') {
      return blockedDraft(
        `retire_failure_fact_${failure.kind}:${action.generationId}`,
        'cause' in failure ? failure.cause : failure,
      );
    }
  }
  const outcome = retireGeneration(
    ctx, daemonDir, { generationId: action.generationId }, 'confirmed_dead', source,
  );
  if (outcome.kind === 'retired' || outcome.kind === 'no_generation' || outcome.kind === 'collision') {
    const result = publishEffectResult(
      ctx, opsDir, held.requestId, resource, preparedEffectId('retire_move'),
      'retire_move', true, 'durable',
      { generationId: action.generationId, result: outcome.kind },
    );
    if (!result.ok) return blockedDraft(result.evidenceId ?? 'retire_result_failed', result.cause);
    return completedDraft(`retire:${action.generationId}`, {
      kind: 'retire',
      generationId: action.generationId,
      result: outcome.kind === 'retired' ? 'retired' : 'already_retired',
    });
  }
  const cause = 'cause' in outcome ? outcome.cause : outcome;
  return blockedDraft(`retire_${outcome.kind}:${action.generationId}`, cause);
}

async function driveUpdateFact(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  held: HeldOperation,
  action: Extract<LifecycleAction, { kind: 'update_fact' }>,
  opsDir: string,
  resource: OperationResourceIdentity,
): Promise<ReceiptDraft> {
  const revision = requireRevision(ctx, daemonDir, action, true);
  if (!revision.ok) return revision.draft;
  const active = inspectActive(ctx, daemonDir);
  if (active.status === 'malformed') {
    return blockedDraft(`fact_active_malformed:${action.generationId}`, active.cause);
  }
  if (active.status !== 'ok') {
    return blockedDraft(`fact_no_active:${action.generationId}`);
  }
  if (active.record.generation_id !== action.generationId) {
    return blockedDraft(
      `fact_generation_not_active:${action.generationId}`,
      new Error('the frozen generation is not active; a fact never targets another generation'),
    );
  }
  const existingFact = inspectBusinessFact(ctx, daemonDir, action.generationId);
  if (existingFact.status === 'ok' && existingFact.raw === action.fact) {
    return completedDraft(`fact_already:${action.generationId}`, {
      kind: 'fact',
      generationId: action.generationId,
      result: 'already_applied',
      previousRaw: existingFact.raw,
    });
  }
  if (existingFact.status === 'malformed') {
    return blockedDraft(`fact_malformed:${action.generationId}`, existingFact.cause);
  }
  const prepared = publishPrepared(
    ctx, opsDir, held.requestId, resource, preparedEffectId('business_fact'),
    'business_fact', { generationId: action.generationId },
  );
  if (!prepared.ok) return blockedDraft(prepared.evidenceId ?? 'fact_prepare_failed', prepared.cause);
  const pidFact = inspectActivePid(ctx, daemonDir);
  if (pidFact.status !== 'ok' || pidFact.record.generation_id !== action.generationId) {
    return blockedDraft(`fact_pid_missing:${action.generationId}`,
      pidFact.status === 'malformed' ? pidFact.cause : 'active pid fact is missing');
  }
  if (action.pid !== undefined && action.pid !== pidFact.record.pid) {
    return blockedDraft(`fact_pid_mismatch:${action.generationId}`,
      new Error('the active pid fact does not match the frozen update pid'));
  }
  const outcome = await updateActiveBusinessFact(ctx, daemonDir, {
    generationId: action.generationId,
    pid: pidFact.record.pid,
  }, action.fact);
  if (outcome.kind === 'written') {
    const result = publishEffectResult(
      ctx, opsDir, held.requestId, resource, preparedEffectId('business_fact'),
      'business_fact', true, 'durable', { generationId: action.generationId, result: 'written' },
    );
    if (!result.ok) return blockedDraft(result.evidenceId ?? 'fact_result_failed', result.cause);
    return completedDraft(`fact:${action.generationId}`, {
      kind: 'fact',
      generationId: action.generationId,
      result: 'written',
      ...(outcome.previousRaw !== undefined ? { previousRaw: outcome.previousRaw } : {}),
    });
  }
  const cause = 'cause' in outcome ? outcome.cause : outcome;
  return blockedDraft(`fact_${outcome.kind}:${action.generationId}`, cause);
}
