/**
 * @module L3.SubAgent.StopRequest
 * Phase 2302 Step B: persistent stop request for one exact attempt.
 *
 * This module owns only the requester side. It writes the immutable request,
 * reads the original owner's acknowledgements, and reads the real outcome.
 * It never acquires a claim, starts/resumes execution, or writes receiver facts.
 */

import * as path from 'node:path';
import { z } from 'zod';
import { isFileNotFound, type AtomicWriteResult, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr, newUuid, sha256Hex } from '../../foundation/node-utils/index.js';
import {
  inspectSubagentInputAccess,
  SubagentAccessBindingError,
} from './access-binding.js';
import {
  SubagentExecutionStore,
  SubagentExecutionStoreError,
  normalizeSubagentLocation,
  type SubagentAttemptClaim,
} from './execution-store.js';
import type {
  SubagentExecutionIdentity,
  SubagentExecutionLocation,
  SubagentFinalOutcome,
  SubagentJsonValue,
  SubagentStopAcknowledgementFact,
  SubagentStopBlockedReason,
  SubagentStopDurability,
  SubagentStopObservation,
  SubagentStopQuery,
  SubagentStopRequest,
  SubagentStopRequestFact,
} from './execution-types.js';
import type { AgentAccessBinding } from '../../foundation/tools/index.js';
import { SUBAGENT_AUDIT_EVENTS } from './audit-events.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const jsonValueSchema: z.ZodType<SubagentJsonValue> = z.lazy(() => z.union([
  z.null(),
  z.boolean(),
  z.number().finite(),
  z.string(),
  z.array(jsonValueSchema),
  z.record(jsonValueSchema),
]));

const identityFields = {
  runId: z.string().min(1),
  resultDir: z.string().min(1),
  attemptId: z.string().min(1),
  ordinal: z.number().int().positive(),
} as const;

export const STOP_REQUEST_DIR = 'stop-requests';
export const STOP_ACKNOWLEDGEMENT_DIR = 'stop-acknowledgements';

export const stopRequestSchema = z.object({
  schema_version: z.literal(1),
  kind: z.literal('subagent_stop_request'),
  ...identityFields,
  requestId: z.string().regex(UUID_RE),
  reason: jsonValueSchema,
  inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  authorization: jsonValueSchema,
  requestedAtMs: z.number().int().nonnegative(),
}).strict();

export const stopAcknowledgementSchema = z.object({
  schema_version: z.literal(1),
  kind: z.literal('subagent_stop_acknowledgement'),
  ...identityFields,
  requestId: z.string().regex(UUID_RE),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  receipt: z.object({
    accepted: z.boolean(),
    state: z.enum(['prepared', 'running', 'stopping', 'settling', 'settled', 'recovery_required']),
    persisted: z.boolean(),
    durable: z.boolean(),
  }).strict(),
  acknowledgedAtMs: z.number().int().nonnegative(),
}).strict();

export type StopRequestDocument = z.infer<typeof stopRequestSchema>;
export type StopAcknowledgementDocument = z.infer<typeof stopAcknowledgementSchema>;

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'EEXIST';
}

function isJsonValue(value: unknown): value is SubagentJsonValue {
  return jsonValueSchema.safeParse(value).success;
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(entry => normalize(entry));
    if (item !== null && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, normalize(entry)]));
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

export function requestDigestOf(input: {
  readonly identity: SubagentExecutionIdentity;
  readonly ordinal: number;
  readonly requestId: string;
  readonly reason: SubagentJsonValue;
  readonly inputDigest: string;
}): string {
  return sha256Hex(canonicalJson({
    runId: input.identity.runId,
    resultDir: input.identity.resultDir,
    attemptId: input.identity.attemptId,
    ordinal: input.ordinal,
    requestId: input.requestId,
    reason: input.reason,
    inputDigest: input.inputDigest,
  }));
}

function durability(pathname: string, kind: AtomicWriteResult['kind'] | 'unknown', error?: string): SubagentStopDurability {
  return {
    path: pathname,
    persisted: true,
    durable: kind === 'durable',
    ...(kind === 'durable' ? {} : { error: error ?? `durability is ${kind}` }),
  };
}

function unknown(reason: string, pathname: string, error: string): SubagentJsonValue {
  return { path: pathname, reason, error };
}

function validateUuid(requestId: string): string | undefined {
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) return 'requestId must be a canonical UUID';
  return undefined;
}

function validateIdentity(identity: SubagentExecutionIdentity): SubagentExecutionLocation {
  const location = normalizeSubagentLocation(identity);
  if (typeof identity.attemptId !== 'string' || identity.attemptId.trim() === '') {
    throw new SubagentExecutionStoreError('conflict', 'attemptId must be a non-empty string');
  }
  return location;
}

type StopStore = Pick<SubagentExecutionStore,
  | 'resultDir'
  | 'read'
  | 'latestClaim'
  | 'attemptDirPath'
  | 'outcomeRecordPath'
  | 'stopRequestsDir'
  | 'stopRequestPath'
  | 'stopAcknowledgementsDir'
  | 'stopAcknowledgementPath'
  | 'stopRequestConflictsDir'
  | 'exists'>;

interface StopDeps {
  readonly fs: FileSystem;
  readonly store: StopStore;
  readonly now: () => number;
  readonly audit?: (event: string, ...columns: unknown[]) => void;
}

function audit(deps: StopDeps, event: string, ...columns: unknown[]): void {
  try {
    deps.audit?.(event, ...columns);
  } catch {
    // silent: audit failure cannot change the stop-request fact.
  }
}

function attemptIdentity(claim: SubagentAttemptClaim): SubagentExecutionIdentity {
  return { runId: claim.runId, resultDir: claim.resultDir, attemptId: claim.attemptId };
}

async function readJson(fs: FileSystem, pathname: string): Promise<unknown | typeof MISSING> {
  let raw: string;
  try {
    raw = await fs.read(pathname);
  } catch (error) {
    if (isFileNotFound(error)) return MISSING;
    throw error;
  }
  return JSON.parse(raw) as unknown;
}

const MISSING = Symbol('missing');

function requestFact(document: StopRequestDocument, pathname: string): SubagentStopRequestFact {
  return { requestId: document.requestId, path: pathname, requestedAtMs: document.requestedAtMs };
}

async function writeConflictCandidate(
  deps: StopDeps,
  claim: SubagentAttemptClaim,
  requestId: string,
  candidate: unknown,
): Promise<string | undefined> {
  const directory = deps.store.stopRequestConflictsDir(claim.ordinal);
  const pathname = path.join(directory, `${requestId}-${newUuid()}.json`);
  try {
    await deps.fs.ensureDir(directory);
    const receipt = await deps.fs.writeAtomic(pathname, canonicalJson(candidate));
    try {
      deps.fs.syncSync(pathname);
      deps.fs.syncSync(directory);
    } catch {
      // silent: candidate persistence is diagnostic only; its visibility is enough.
    }
    return receipt.kind === 'durable' || receipt.kind === 'committed_platform_limited'
      || receipt.kind === 'committed_durability_unknown' ? pathname : undefined;
  } catch {
    return undefined;
  }
}

/** Read only the existing request document; never create the directory or file. */
export async function readStopRequestDocument(
  fs: FileSystem,
  store: StopStore,
  claim: SubagentAttemptClaim,
  requestId: string,
): Promise<
  | { readonly kind: 'found'; readonly document: StopRequestDocument; readonly path: string }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unknown'; readonly reason: string; readonly path: string }
> {
  const pathname = store.stopRequestPath(claim.ordinal, requestId);
  let value: unknown | typeof MISSING;
  try {
    value = await readJson(fs, pathname);
  } catch (error) {
    return { kind: 'unknown', reason: formatErr(error), path: pathname };
  }
  if (value === MISSING) return { kind: 'not_found' };
  const parsed = stopRequestSchema.safeParse(value);
  if (!parsed.success) return { kind: 'unknown', reason: formatErr(parsed.error), path: pathname };
  const document = parsed.data;
  if (document.runId !== claim.runId || document.resultDir !== claim.resultDir
      || document.attemptId !== claim.attemptId || document.ordinal !== claim.ordinal
      || document.requestId !== requestId) {
    return { kind: 'unknown', reason: 'stop request identity does not match its path/claim', path: pathname };
  }
  return { kind: 'found', document, path: pathname };
}

/** B queries the owner-written acknowledgement; it never writes one. */
export async function readStopAcknowledgement(
  fs: FileSystem,
  store: StopStore,
  claim: SubagentAttemptClaim,
  requestId: string,
): Promise<
  | { readonly kind: 'found'; readonly document: StopAcknowledgementDocument; readonly path: string }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unknown'; readonly reason: string; readonly path: string }
> {
  const pathname = store.stopAcknowledgementPath(claim.ordinal, requestId);
  let value: unknown | typeof MISSING;
  try {
    value = await readJson(fs, pathname);
  } catch (error) {
    return { kind: 'unknown', reason: formatErr(error), path: pathname };
  }
  if (value === MISSING) return { kind: 'not_found' };
  const parsed = stopAcknowledgementSchema.safeParse(value);
  if (!parsed.success) return { kind: 'unknown', reason: formatErr(parsed.error), path: pathname };
  const document = parsed.data;
  if (document.runId !== claim.runId || document.resultDir !== claim.resultDir
      || document.attemptId !== claim.attemptId || document.ordinal !== claim.ordinal
      || document.requestId !== requestId) {
    return { kind: 'unknown', reason: 'stop acknowledgement identity does not match its path/claim', path: pathname };
  }
  return { kind: 'found', document, path: pathname };
}

/**
 * Publish or confirm an identical request. The first complete record is
 * immutable: an existing identical request is only confirmed, never rewritten;
 * a different reason/identity keeps the original and saves the candidate.
 */
async function publishRequest(
  deps: StopDeps,
  claim: SubagentAttemptClaim,
  requestId: string,
  reason: SubagentJsonValue,
  authorization: SubagentJsonValue,
): Promise<SubagentStopObservation> {
  const identity = attemptIdentity(claim);
  const directory = deps.store.stopRequestsDir(claim.ordinal);
  const recordPath = deps.store.stopRequestPath(claim.ordinal, requestId);
  const requestDigest = requestDigestOf({
    identity,
    ordinal: claim.ordinal,
    requestId,
    reason,
    inputDigest: claim.inputDigest,
  });
  const document: StopRequestDocument = {
    schema_version: 1,
    kind: 'subagent_stop_request',
    ...identity,
    ordinal: claim.ordinal,
    requestId,
    reason,
    inputDigest: claim.inputDigest,
    requestDigest,
    authorization,
    requestedAtMs: deps.now(),
  };
  try {
    await deps.fs.ensureDir(directory);
  } catch (error) {
    audit(deps, SUBAGENT_AUDIT_EVENTS.EXECUTION_RECORD_COMMITTED,
      `runId=${identity.runId}`, `path=${recordPath}`, 'kind=failed', 'durable=false');
    return {
      kind: 'unknown', identity, requestId,
      reason: `stop request directory could not be created: ${formatErr(error)}`,
      evidence: unknown('directory_unavailable', directory, formatErr(error)),
    };
  }

  const existing = await readStopRequestDocument(deps.fs, deps.store, claim, requestId);
  if (existing.kind === 'unknown') {
    return {
      kind: 'unknown', identity, requestId,
      reason: `visible stop request is unreadable: ${existing.reason}`,
      evidence: unknown('request_unreadable', existing.path, existing.reason),
    };
  }
  if (existing.kind === 'found') {
    if (existing.document.requestDigest !== requestDigest) {
      const candidatePath = await writeConflictCandidate(deps, claim, requestId, document);
      return {
        kind: 'blocked', identity, requestId, reason: 'request_conflict',
        evidence: { path: existing.path, requestDigest: existing.document.requestDigest, candidateDigest: requestDigest,
          ...(candidatePath !== undefined ? { candidatePath } : {}) },
      };
    }
    try {
      deps.fs.syncSync(existing.path);
      deps.fs.syncSync(path.dirname(existing.path));
    } catch (error) {
      return {
        kind: 'unknown', identity, requestId,
        reason: `visible stop request could not be confirmed durable: ${formatErr(error)}`,
        evidence: unknown('confirm_failed', existing.path, formatErr(error)),
      };
    }
    const fact = requestFact(existing.document, existing.path);
    return { kind: 'requested', identity, requestId, request: fact,
      durability: durability(existing.path, 'durable') };
  }

  const stagingPath = path.join(directory, `.${requestId}.staging-${newUuid()}`);
  let stagingReceipt: AtomicWriteResult | undefined;
  let keepStaging = false;
  try {
    stagingReceipt = await deps.fs.writeAtomic(stagingPath, canonicalJson(document));
  } catch (error) {
    return {
      kind: 'unknown', identity, requestId,
      reason: `stop request staging write failed: ${formatErr(error)}`,
      evidence: unknown('staging_write_failed', stagingPath, formatErr(error)),
    };
  }
  if (stagingReceipt === undefined || stagingReceipt === null) {
    return {
      kind: 'unknown', identity, requestId,
      reason: 'stop request staging write returned no receipt',
      evidence: unknown('staging_receipt_missing', stagingPath, 'writeAtomic returned no receipt'),
    };
  }
  if (stagingReceipt.kind !== 'durable') {
    // A staging receipt that is not fully durable cannot authorize the request.
    // Keep the visible staging artifact for diagnosis; the next identical request
    // retries instead of treating this as success.
    keepStaging = true;
    return {
      kind: 'unknown', identity, requestId,
      reason: `stop request staging write was not durable (${stagingReceipt.kind})`,
      evidence: {
        path: stagingPath,
        receiptKind: stagingReceipt.kind,
        error: formatErr(stagingReceipt.error),
      },
    };
  }

  try {
    try {
      deps.fs.linkExclusiveSync(stagingPath, recordPath);
    } catch (error) {
      if (!isEexist(error)) throw error;
      // A concurrent identical writer won the no-replace publish.
      const winner = await readStopRequestDocument(deps.fs, deps.store, claim, requestId);
      if (winner.kind === 'found' && winner.document.requestDigest === requestDigest) {
        try {
          deps.fs.syncSync(winner.path);
          deps.fs.syncSync(path.dirname(winner.path));
        } catch (confirmError) {
          return {
            kind: 'unknown', identity, requestId,
            reason: `visible stop request could not be confirmed durable: ${formatErr(confirmError)}`,
            evidence: unknown('confirm_failed', winner.path, formatErr(confirmError)),
          };
        }
        return { kind: 'requested', identity, requestId, request: requestFact(winner.document, winner.path),
          durability: durability(winner.path, 'durable') };
      }
      const candidatePath = await writeConflictCandidate(deps, claim, requestId, document);
      return {
        kind: 'blocked', identity, requestId, reason: 'request_conflict',
        evidence: { path: recordPath,
          ...(winner.kind === 'found' ? { requestDigest: winner.document.requestDigest } : {}),
          candidateDigest: requestDigest,
          ...(candidatePath !== undefined ? { candidatePath } : {}) },
      };
    }
    try {
      deps.fs.syncSync(recordPath);
      deps.fs.syncSync(directory);
    } catch (error) {
      return {
        kind: 'unknown', identity, requestId,
        reason: `published stop request could not be confirmed durable: ${formatErr(error)}`,
        evidence: unknown('confirm_failed', recordPath, formatErr(error)),
      };
    }
    audit(deps, SUBAGENT_AUDIT_EVENTS.EXECUTION_RECORD_COMMITTED,
      `runId=${identity.runId}`, `path=${recordPath}`, `kind=${stagingReceipt.kind}`, 'durable=true');
    return { kind: 'requested', identity, requestId, request: requestFact(document, recordPath),
      durability: durability(recordPath, 'durable') };
  } catch (error) {
    return {
      kind: 'unknown', identity, requestId,
      reason: `stop request publish failed: ${formatErr(error)}`,
      evidence: unknown('publish_failed', recordPath, formatErr(error)),
    };
  } finally {
    if (!keepStaging) {
      try {
        await deps.fs.delete(stagingPath);
      } catch {
        // silent: staging has no authority; preserve the publish result.
      }
    }
  }
}

function settledFromRequest(
  deps: StopDeps,
  claim: SubagentAttemptClaim,
  requestId: string,
  request: SubagentStopRequestFact | undefined,
  outcome: SubagentFinalOutcome,
  confirm: boolean,
): SubagentStopObservation {
  const identity = attemptIdentity(claim);
  const pathname = deps.store.outcomeRecordPath(claim.ordinal);
  if (confirm) {
    try {
      deps.fs.syncSync(pathname);
      deps.fs.syncSync(path.dirname(pathname));
    } catch (error) {
      return {
        kind: 'unknown', identity, requestId,
        reason: `settled outcome could not be confirmed durable: ${formatErr(error)}`,
        evidence: unknown('outcome_confirm_failed', pathname, formatErr(error)),
      };
    }
    return { kind: 'settled', identity, requestId, ...(request !== undefined ? { request } : {}),
      outcome, durability: durability(pathname, 'durable') };
  }
  return { kind: 'settled', identity, requestId, ...(request !== undefined ? { request } : {}),
    outcome, durability: durability(pathname, 'unknown',
      'read-only query cannot confirm outcome durability') };
}

function blockedFromAccess(
  identity: SubagentExecutionIdentity,
  requestId: string,
  error: SubagentAccessBindingError,
): SubagentStopObservation {
  return {
    kind: 'blocked', identity, requestId, reason: error.reason,
    evidence: error.diagnostics as SubagentJsonValue,
  };
}

/** Request publication (write path). */
export async function submitSubagentStopRequest(
  deps: StopDeps,
  boundAccess: AgentAccessBinding | undefined,
  request: SubagentStopRequest,
): Promise<SubagentStopObservation> {
  const identity: SubagentExecutionIdentity = {
    runId: request.identity.runId,
    resultDir: request.identity.resultDir,
    attemptId: request.identity.attemptId,
  };
  const requestId = request.requestId;
  const uuidError = validateUuid(requestId);
  if (uuidError !== undefined) {
    throw new SubagentExecutionStoreError('conflict', uuidError);
  }
  validateIdentity(identity);
  if (!isJsonValue(request.reason)) {
    throw new SubagentExecutionStoreError('conflict', 'stop request reason must be a finite JSON value');
  }
  if (!boundAccess) {
    return {
      kind: 'blocked', identity, requestId, reason: 'fixed_capability_unavailable',
      evidence: { reason: 'fixed SubAgent access capability is unavailable' },
    };
  }

  let read;
  try {
    read = await deps.store.read(identity.runId, identity.attemptId);
  } catch (error) {
    return {
      kind: 'unknown', identity, requestId,
      reason: `exact attempt could not be read: ${formatErr(error)}`,
      evidence: unknown('attempt_read_failed', deps.store.resultDir, formatErr(error)),
    };
  }
  if (read.kind === 'not_found') return { kind: 'not_found', identity, requestId };
  if (read.kind === 'corrupt') {
    return {
      kind: 'unknown', identity, requestId,
      reason: `exact attempt is corrupt: ${read.reason}`,
      evidence: { path: read.path ?? deps.store.resultDir, reason: read.reason },
    };
  }
  const claim = read.claim;
  if (claim.runId !== identity.runId || claim.resultDir !== identity.resultDir
      || claim.attemptId !== identity.attemptId) {
    return {
      kind: 'blocked', identity, requestId, reason: 'identity_mismatch',
      evidence: { claim: attemptIdentity(claim) as unknown as SubagentJsonValue },
    };
  }

  const inspected = inspectSubagentInputAccess(read.input.input, boundAccess);
  if (inspected.kind === 'rejected') return blockedFromAccess(identity, requestId, inspected.error);

  // A visible outcome is the only terminal fact this requester may return.
  if (read.view.outcome) {
    return settledFromRequest(deps, claim, requestId, undefined, read.view.outcome, true);
  }

  let latest: SubagentAttemptClaim | undefined;
  try {
    latest = await deps.store.latestClaim(identity.runId);
  } catch (error) {
    return {
      kind: 'unknown', identity, requestId,
      reason: `latest attempt could not be read: ${formatErr(error)}`,
      evidence: unknown('latest_attempt_read_failed', deps.store.resultDir, formatErr(error)),
    };
  }
  if (latest === undefined || latest.attemptId !== identity.attemptId) {
    return {
      kind: 'blocked', identity, requestId, reason: 'attempt_superseded',
      evidence: {
        targetAttemptId: identity.attemptId,
        ...(latest !== undefined ? { latestAttemptId: latest.attemptId } : { evidence: 'no_latest_claim' }),
      },
    };
  }

  const observation = await publishRequest(
    deps,
    claim,
    requestId,
    request.reason,
    inspected.fact,
  );
  return observation;
}

/** Pure read path. It never creates directories/files or confirms durability. */
export async function querySubagentStopRequest(
  deps: StopDeps,
  query: SubagentStopQuery,
): Promise<SubagentStopObservation> {
  const identity: SubagentExecutionIdentity = {
    runId: query.identity.runId,
    resultDir: query.identity.resultDir,
    attemptId: query.identity.attemptId,
  };
  const requestId = query.requestId;
  const uuidError = validateUuid(requestId);
  if (uuidError !== undefined) {
    throw new SubagentExecutionStoreError('conflict', uuidError);
  }
  validateIdentity(identity);

  let read;
  try {
    read = await deps.store.read(identity.runId, identity.attemptId);
  } catch (error) {
    return {
      kind: 'unknown', identity, requestId,
      reason: `exact attempt could not be read: ${formatErr(error)}`,
      evidence: unknown('attempt_read_failed', deps.store.resultDir, formatErr(error)),
    };
  }
  if (read.kind === 'not_found') return { kind: 'not_found', identity, requestId };
  if (read.kind === 'corrupt') {
    return {
      kind: 'unknown', identity, requestId,
      reason: `exact attempt is corrupt: ${read.reason}`,
      evidence: { path: read.path ?? deps.store.resultDir, reason: read.reason },
    };
  }
  const claim = read.claim;
  if (claim.runId !== identity.runId || claim.resultDir !== identity.resultDir
      || claim.attemptId !== identity.attemptId) {
    return {
      kind: 'blocked', identity, requestId, reason: 'identity_mismatch',
      evidence: { claim: attemptIdentity(claim) as unknown as SubagentJsonValue },
    };
  }

  const requestRead = await readStopRequestDocument(deps.fs, deps.store, claim, requestId);
  if (requestRead.kind === 'unknown') {
    return {
      kind: 'unknown', identity, requestId,
      reason: `visible stop request is unreadable: ${requestRead.reason}`,
      evidence: unknown('request_unreadable', requestRead.path, requestRead.reason),
    };
  }
  if (requestRead.kind === 'not_found') {
    if (read.view.outcome) return settledFromRequest(deps, claim, requestId, undefined, read.view.outcome, false);
    return { kind: 'not_found', identity, requestId };
  }
  const fact = requestFact(requestRead.document, requestRead.path);

  if (read.view.outcome) {
    return settledFromRequest(deps, claim, requestId, fact, read.view.outcome, false);
  }

  const acknowledgement = await readStopAcknowledgement(deps.fs, deps.store, claim, requestId);
  if (acknowledgement.kind === 'unknown') {
    return {
      kind: 'unknown', identity, requestId,
      reason: `visible acknowledgement is unreadable: ${acknowledgement.reason}`,
      evidence: unknown('acknowledgement_unreadable', acknowledgement.path, acknowledgement.reason),
    };
  }
  if (acknowledgement.kind === 'found') {
    if (acknowledgement.document.requestDigest !== requestRead.document.requestDigest) {
      return {
        kind: 'unknown', identity, requestId,
        reason: 'acknowledgement does not describe this request',
        evidence: { path: acknowledgement.path, requestDigest: requestRead.document.requestDigest },
      };
    }
    const ackFact: SubagentStopAcknowledgementFact = {
      requestId,
      path: acknowledgement.path,
      acknowledgedAtMs: acknowledgement.document.acknowledgedAtMs,
    };
    return {
      kind: 'applied', identity, requestId, request: fact, acknowledgement: ackFact,
      durability: durability(requestRead.path, 'unknown',
        'read-only query cannot confirm request durability'),
    };
  }
  return {
    kind: 'requested', identity, requestId, request: fact,
    durability: durability(requestRead.path, 'unknown',
      'read-only query cannot confirm request durability'),
  };
}

/** Shared readiness check used by the owner receiver (Step C) without re-writing. */
export function stopRequestMatchesClaim(
  document: StopRequestDocument,
  claim: SubagentAttemptClaim,
  requestId: string,
): boolean {
  return document.runId === claim.runId && document.resultDir === claim.resultDir
    && document.attemptId === claim.attemptId && document.ordinal === claim.ordinal
    && document.requestId === requestId
    && document.inputDigest === claim.inputDigest
    && document.requestDigest === requestDigestOf({
      identity: attemptIdentity(claim),
      ordinal: claim.ordinal,
      requestId,
      reason: document.reason,
      inputDigest: document.inputDigest,
    });
}

export function stopBlockedReasonOf(error: SubagentAccessBindingError): SubagentStopBlockedReason {
  return error.reason;
}
