/**
 * @module L2a.ProcessManager.OperationRecords
 *
 * PM-private immutable operation journal (phase 2280 B01).
 *
 * Every request, target definition, step return and terminal fact is published
 * by writing a complete staging file, fsyncing it, hard-linking it to its
 * numbered path and fsyncing the target directory. An existing target is never
 * replaced: identical bytes are idempotent, different bytes are a typed
 * conflict. L1 checkpoints and evidence stay opaque; this owner only stores
 * their raw values and never reinterprets them.
 */
import { isFileNotFound, type FileEntry, type FileSystem, hostPath } from '../fs/index.js';
import { newUuid, sha256Hex } from '../node-utils/index.js';
import {
  isLifecycleEffectKind,
  validateLifecycleAction,
  validateLifecycleReceiptPayload,
  type LifecycleAction,
  type LifecycleEffectKind,
  type LifecycleReceiptPayload,
} from './operation-types.js';
import { getOperationsDir, OPERATIONS_DIR_NAME } from './paths.js';

const RECORD_VERSION = 1;
const STAGING_DIR_NAME = 'staging';
const REQUESTS_DIR_NAME = 'requests';
const TARGETS_DIR_NAME = 'targets';
const STEPS_DIR_NAME = 'steps';
const REQUEST_FILE = 'request.json';
const TARGET_FILE = 'target.json';
const FINAL_FILE = 'final.json';
const CLAIMS_DIR_NAME = 'claims';
const COMPLETIONS_DIR_NAME = 'completions';
const TAKEOVERS_DIR_NAME = 'takeovers';
const PROPOSAL_FILE = 'proposal.json';
const INTENT_COMMIT_FILE = 'intent-commit.json';
const EFFECTS_DIR_NAME = 'effects';
const PREPARED_FILE = 'prepared.json';
const EFFECT_RESULT_FILE = 'result.json';
const ACTION_RESULT_FILE = 'action-result.json';
const DIGEST_PREFIX = 'sha256:';
const STEP_FILE_PATTERN = /^[1-9][0-9]*\.json$/;
const EFFECT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export interface OperationResourceIdentity {
  readonly daemonDir: string;
  readonly incarnationId: string;
}

export type OperationOwnershipBasis =
  | { readonly kind: 'owned'; readonly evidenceId: string }
  | { readonly kind: 'foreign' | 'unknown' | 'blocked'; readonly evidenceId: string };

export type OperationAuthorization =
  | { readonly decision: 'allowed' | 'denied' | 'unknown'; readonly evidenceId: string };

export interface OperationRequestRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'request';
  readonly requestId: string;
  readonly resource: OperationResourceIdentity;
  readonly generationId: string | null;
  readonly actorRef: string;
  readonly cause: string;
  readonly previousIntentRevision: number | null;
  readonly targets: readonly string[];
  readonly createdAt: string;
  /** Phase 2280 E04: frozen business action for lifecycle operations. */
  readonly action?: LifecycleAction;
}

export interface OperationProposalRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'proposal';
  readonly requestId: string;
  readonly resource: OperationResourceIdentity;
  readonly oldRevision: number | null;
  readonly newRevision: number;
  readonly mode: 'running' | 'stopped';
  readonly targetGenerationId: string | null;
  readonly condition: 'never_requested' | null;
  readonly decision: 'commit' | 'unchanged';
  readonly createdAt: string;
}

export interface OperationIntentCommitRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'intent_commit';
  readonly requestId: string;
  readonly resource: OperationResourceIdentity;
  readonly revision: number;
  readonly mode: 'running' | 'stopped';
  readonly targetGenerationId: string | null;
  readonly projectionDurability: 'durable' | 'visible_unknown';
  readonly evidenceId: string;
  readonly createdAt: string;
}

export interface OperationEffectPreparedRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'os_prepared';
  readonly requestId: string;
  readonly resource: OperationResourceIdentity;
  readonly effectId: string;
  readonly effectKind: LifecycleEffectKind;
  readonly payload: unknown;
  readonly createdAt: string;
}

export interface OperationEffectResultRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'os_result';
  readonly requestId: string;
  readonly resource: OperationResourceIdentity;
  readonly effectId: string;
  readonly effectKind: LifecycleEffectKind;
  readonly visible: boolean;
  readonly durability: 'durable' | 'unknown';
  readonly payload: unknown;
  readonly createdAt: string;
}

export interface OperationActionResultRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'action_result';
  readonly requestId: string;
  readonly resource: OperationResourceIdentity;
  readonly receipt: LifecycleReceiptPayload;
  readonly createdAt: string;
}

export interface OperationTargetRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'target';
  readonly requestId: string;
  readonly targetId: string;
  readonly attemptId: string;
  readonly resource: OperationResourceIdentity;
  readonly targetRef: string;
  readonly targetGenerationId: string | null;
  readonly ownership: OperationOwnershipBasis;
  readonly authorization: OperationAuthorization;
  readonly createdAt: string;
}

export type OperationStepReturnKind = 'progress' | 'complete' | 'blocked' | 'failed';

export interface OperationStepRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'step';
  readonly requestId: string;
  readonly targetId: string;
  readonly attemptId: string;
  readonly seq: number;
  readonly resource: OperationResourceIdentity;
  readonly returnKind: OperationStepReturnKind;
  /** Opaque L1 checkpoint raw value. */
  readonly checkpoint: unknown;
  /** Opaque L1 evidence raw value. */
  readonly evidence: unknown;
  readonly l1Result: { readonly visible: boolean; readonly durability: 'durable' | 'unknown' };
  readonly previousDigest: string | null;
  readonly createdAt: string;
}

export type OperationFinalTargetOutcome = 'gone' | 'still_alive' | 'unknown' | 'foreign';

export interface OperationFinalRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'final';
  readonly requestId: string;
  readonly resource: OperationResourceIdentity;
  readonly outcome: 'complete' | 'blocked';
  readonly summary: string;
  readonly targets: readonly {
    readonly targetId: string;
    readonly outcome: OperationFinalTargetOutcome;
    readonly evidenceId: string;
  }[];
  readonly createdAt: string;
}

export interface OperationClaimRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'claim';
  readonly requestId: string;
  readonly sequence: number;
  readonly epoch: 0;
  readonly actorRef: string;
  readonly previousCompletionDigest: string | null;
  readonly createdAt: string;
}

export interface OperationCompletionRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'completion';
  readonly requestId: string;
  readonly sequence: number;
  readonly epoch: number;
  readonly actorRef: string;
  readonly evidenceId: string;
  readonly createdAt: string;
}

export interface OperationTakeoverRecord {
  readonly version: typeof RECORD_VERSION;
  readonly kind: 'takeover';
  readonly requestId: string;
  readonly sequence: number;
  readonly epoch: number;
  readonly actorRef: string;
  readonly previousActorRef: string;
  readonly goneEvidenceId: string;
  readonly previousClaimDigest: string;
  readonly createdAt: string;
}

export type OperationRecord =
  | OperationRequestRecord
  | OperationTargetRecord
  | OperationStepRecord
  | OperationFinalRecord
  | OperationClaimRecord
  | OperationCompletionRecord
  | OperationTakeoverRecord
  | OperationProposalRecord
  | OperationIntentCommitRecord
  | OperationEffectPreparedRecord
  | OperationEffectResultRecord
  | OperationActionResultRecord;

export type OperationPublishResult =
  | { readonly kind: 'durable'; readonly recordId: string }
  | { readonly kind: 'existing_same'; readonly recordId: string }
  | {
      readonly kind: 'blocked';
      readonly stage: 'prepare' | 'publish' | 'sync';
      readonly visible: boolean;
      readonly cause: unknown;
    };

export class OperationRecordValidationError extends Error {
  constructor(readonly detail: string) {
    super(`Invalid operation record: ${detail}`);
    this.name = 'OperationRecordValidationError';
  }
}

export class OperationRecordConflictError extends Error {
  constructor(readonly recordPath: string) {
    super(`Operation record already exists with different bytes: ${recordPath}`);
    this.name = 'OperationRecordConflictError';
  }
}

export class OperationStepSequenceError extends Error {
  constructor(readonly detail: string) {
    super(`Operation step sequence is not recoverable: ${detail}`);
    this.name = 'OperationStepSequenceError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.includes(key));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSafeSegment(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..'
    && !value.includes('/') && !value.includes('\\');
}

function assertSegment(value: string, label: string): void {
  if (!isSafeSegment(value)) throw new Error(`Unsafe ${label} path segment: ${JSON.stringify(value)}`);
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortValue(value[key]);
    return sorted;
  }
  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value), null, 2);
}

export function digestOperationRecord(content: string): string {
  return `${DIGEST_PREFIX}${sha256Hex(content)}`;
}

function validateResource(value: unknown): string | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, ['daemonDir', 'incarnationId'])) {
    return 'resource must contain daemonDir and incarnationId';
  }
  return nonEmptyString(value.daemonDir) && nonEmptyString(value.incarnationId)
    ? undefined
    : 'resource identity must be non-empty strings';
}

function validateRequest(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'resource', 'generationId', 'actorRef',
    'cause', 'previousIntentRevision', 'targets', 'createdAt', 'action'];
  if (!hasOnlyKeys(record, keys)) return 'request has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) return 'requestId is not a safe segment';
  if (!nonEmptyString(record.actorRef)) return 'actorRef is required';
  if (!nonEmptyString(record.cause)) return 'cause is required';
  if (record.generationId !== null && !nonEmptyString(record.generationId)) return 'generationId must be a string or null';
  if (record.previousIntentRevision !== null && !isSafeCount(record.previousIntentRevision)) {
    return 'previousIntentRevision must be a safe count or null';
  }
  if (!Array.isArray(record.targets) || !record.targets.every(nonEmptyString)) return 'targets must be non-empty strings';
  if (!nonEmptyString(record.createdAt)) return 'createdAt is required';
  if (record.action !== undefined) {
    const invalid = validateLifecycleAction(record.action);
    if (invalid !== undefined) return invalid;
  }
  return validateResource(record.resource);
}

function validateTarget(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'targetId', 'attemptId', 'resource', 'targetRef',
    'targetGenerationId', 'ownership', 'authorization', 'createdAt'];
  if (!hasOnlyKeys(record, keys)) return 'target has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) return 'target requestId is not a safe segment';
  if (!nonEmptyString(record.targetId) || !isSafeSegment(record.targetId)) return 'targetId is not a safe segment';
  if (!nonEmptyString(record.attemptId) || !isSafeSegment(record.attemptId)) return 'attemptId is not a safe segment';
  if (!nonEmptyString(record.targetRef)) return 'targetRef is required';
  if (record.targetGenerationId !== null && !nonEmptyString(record.targetGenerationId)) {
    return 'targetGenerationId must be a string or null';
  }
  if (!isRecord(record.ownership)) return 'ownership is required';
  const ownershipKind = record.ownership.kind;
  if (ownershipKind !== 'owned' && ownershipKind !== 'foreign'
    && ownershipKind !== 'unknown' && ownershipKind !== 'blocked') {
    return 'ownership.kind is invalid';
  }
  if (!nonEmptyString(record.ownership.evidenceId)) return 'ownership.evidenceId is required';
  if (!isRecord(record.authorization)) return 'authorization is required';
  const decision = record.authorization.decision;
  if (decision !== 'allowed' && decision !== 'denied' && decision !== 'unknown') {
    return 'authorization.decision is invalid';
  }
  if (!nonEmptyString(record.authorization.evidenceId)) return 'authorization.evidenceId is required';
  if (!nonEmptyString(record.createdAt)) return 'createdAt is required';
  return validateResource(record.resource);
}

function validateStep(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'targetId', 'attemptId', 'seq', 'resource',
    'returnKind', 'checkpoint', 'evidence', 'l1Result', 'previousDigest', 'createdAt'];
  if (!hasOnlyKeys(record, keys)) return 'step has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) return 'step requestId is not a safe segment';
  if (!nonEmptyString(record.targetId) || !isSafeSegment(record.targetId)) return 'step targetId is not a safe segment';
  if (!nonEmptyString(record.attemptId) || !isSafeSegment(record.attemptId)) return 'step attemptId is not a safe segment';
  if (typeof record.seq !== 'number' || !Number.isSafeInteger(record.seq) || record.seq < 1) {
    return 'step seq must be a positive integer';
  }
  if (record.returnKind !== 'progress' && record.returnKind !== 'complete'
    && record.returnKind !== 'blocked' && record.returnKind !== 'failed') {
    return 'step returnKind is invalid';
  }
  if (!isRecord(record.l1Result)
    || typeof record.l1Result.visible !== 'boolean'
    || (record.l1Result.durability !== 'durable' && record.l1Result.durability !== 'unknown')) {
    return 'step l1Result is invalid';
  }
  if (record.previousDigest !== null
    && !(typeof record.previousDigest === 'string' && record.previousDigest.startsWith(DIGEST_PREFIX))) {
    return 'step previousDigest must be a digest or null';
  }
  if (!nonEmptyString(record.createdAt)) return 'createdAt is required';
  return validateResource(record.resource);
}

function validateFinal(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'resource', 'outcome', 'summary', 'targets', 'createdAt'];
  if (!hasOnlyKeys(record, keys)) return 'final has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) return 'final requestId is not a safe segment';
  if (record.outcome !== 'complete' && record.outcome !== 'blocked') return 'final outcome is invalid';
  if (!nonEmptyString(record.summary)) return 'final summary is required';
  if (!Array.isArray(record.targets)) return 'final targets must be an array';
  for (const target of record.targets) {
    if (!isRecord(target)) return 'final target fact must be an object';
    if (!nonEmptyString(target.targetId) || !isSafeSegment(target.targetId)) return 'final targetId is invalid';
    if (target.outcome !== 'gone' && target.outcome !== 'still_alive'
      && target.outcome !== 'unknown' && target.outcome !== 'foreign') {
      return 'final target outcome is invalid';
    }
    if (!nonEmptyString(target.evidenceId)) return 'final target evidenceId is required';
  }
  if (!nonEmptyString(record.createdAt)) return 'createdAt is required';
  return validateResource(record.resource);
}

function validateClaim(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'sequence', 'epoch', 'actorRef',
    'previousCompletionDigest', 'createdAt'];
  if (!hasOnlyKeys(record, keys)) return 'claim has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) return 'claim requestId is invalid';
  if (!isSafeCount(record.sequence) || record.sequence === 0) return 'claim sequence must be positive';
  if (record.epoch !== 0) return 'claim epoch must be zero';
  if (!nonEmptyString(record.actorRef)) return 'claim actorRef is required';
  if (record.previousCompletionDigest !== null
    && !(typeof record.previousCompletionDigest === 'string'
      && record.previousCompletionDigest.startsWith(DIGEST_PREFIX))) {
    return 'claim previousCompletionDigest must be a digest or null';
  }
  if (!nonEmptyString(record.createdAt)) return 'claim createdAt is required';
  return undefined;
}

function validateCompletion(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'sequence', 'epoch', 'actorRef', 'evidenceId', 'createdAt'];
  if (!hasOnlyKeys(record, keys)) return 'completion has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) return 'completion requestId is invalid';
  if (!isSafeCount(record.sequence) || record.sequence === 0) return 'completion sequence must be positive';
  if (!isSafeCount(record.epoch)) return 'completion epoch must be a safe count';
  if (!nonEmptyString(record.actorRef)) return 'completion actorRef is required';
  if (!nonEmptyString(record.evidenceId)) return 'completion evidenceId is required';
  if (!nonEmptyString(record.createdAt)) return 'completion createdAt is required';
  return undefined;
}

function validateTakeover(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'sequence', 'epoch', 'actorRef',
    'previousActorRef', 'goneEvidenceId', 'previousClaimDigest', 'createdAt'];
  if (!hasOnlyKeys(record, keys)) return 'takeover has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) return 'takeover requestId is invalid';
  if (!isSafeCount(record.sequence) || record.sequence === 0) return 'takeover sequence must be positive';
  if (!isSafeCount(record.epoch) || record.epoch === 0) return 'takeover epoch must be positive';
  if (!nonEmptyString(record.actorRef)) return 'takeover actorRef is required';
  if (!nonEmptyString(record.previousActorRef)) return 'takeover previousActorRef is required';
  if (!nonEmptyString(record.goneEvidenceId)) return 'takeover goneEvidenceId is required';
  if (!nonEmptyString(record.previousClaimDigest)
    || !record.previousClaimDigest.startsWith(DIGEST_PREFIX)) {
    return 'takeover previousClaimDigest is invalid';
  }
  if (!nonEmptyString(record.createdAt)) return 'takeover createdAt is required';
  return undefined;
}

function validateProposal(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'resource', 'oldRevision', 'newRevision',
    'mode', 'targetGenerationId', 'condition', 'decision', 'createdAt'];
  if (!hasOnlyKeys(record, keys)) return 'proposal has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) {
    return 'proposal requestId is invalid';
  }
  if (record.oldRevision !== null && !isSafeCount(record.oldRevision)) {
    return 'proposal oldRevision is invalid';
  }
  if (!isSafeCount(record.newRevision) || record.newRevision < 1) {
    return 'proposal newRevision must be positive';
  }
  if (record.mode !== 'running' && record.mode !== 'stopped') return 'proposal mode is invalid';
  if (record.targetGenerationId !== null && !nonEmptyString(record.targetGenerationId)) {
    return 'proposal targetGenerationId is invalid';
  }
  if (record.condition !== null && record.condition !== 'never_requested') {
    return 'proposal condition is invalid';
  }
  if (record.decision !== 'commit' && record.decision !== 'unchanged') {
    return 'proposal decision is invalid';
  }
  if (!nonEmptyString(record.createdAt)) return 'proposal createdAt is required';
  return validateResource(record.resource);
}

function validateIntentCommit(record: Record<string, unknown>): string | undefined {
  const keys = ['version', 'kind', 'requestId', 'resource', 'revision', 'mode',
    'targetGenerationId', 'projectionDurability', 'evidenceId', 'createdAt'];
  if (!hasOnlyKeys(record, keys)) return 'intent_commit has unknown keys';
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) {
    return 'intent_commit requestId is invalid';
  }
  if (!isSafeCount(record.revision) || record.revision < 1) {
    return 'intent_commit revision must be positive';
  }
  if (record.mode !== 'running' && record.mode !== 'stopped') return 'intent_commit mode is invalid';
  if (record.targetGenerationId !== null && !nonEmptyString(record.targetGenerationId)) {
    return 'intent_commit targetGenerationId is invalid';
  }
  if (record.projectionDurability !== 'durable'
    && record.projectionDurability !== 'visible_unknown') {
    return 'intent_commit durability is invalid';
  }
  if (!nonEmptyString(record.evidenceId) || !nonEmptyString(record.createdAt)) {
    return 'intent_commit evidence/createdAt are required';
  }
  return validateResource(record.resource);
}

function effectIdentity(record: Record<string, unknown>): string | undefined {
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) {
    return 'effect requestId is invalid';
  }
  if (!nonEmptyString(record.effectId) || !EFFECT_ID_PATTERN.test(record.effectId)) {
    return 'effectId is invalid';
  }
  if (!isLifecycleEffectKind(record.effectKind)) return 'effectKind is invalid';
  if (!nonEmptyString(record.createdAt)) return 'effect createdAt is required';
  return validateResource(record.resource);
}

function validateEffectPrepared(record: Record<string, unknown>): string | undefined {
  if (!hasOnlyKeys(record, ['version', 'kind', 'requestId', 'resource', 'effectId',
    'effectKind', 'payload', 'createdAt'])) {
    return 'os_prepared has unknown keys';
  }
  return effectIdentity(record);
}

function validateEffectResult(record: Record<string, unknown>): string | undefined {
  if (!hasOnlyKeys(record, ['version', 'kind', 'requestId', 'resource', 'effectId',
    'effectKind', 'visible', 'durability', 'payload', 'createdAt'])) {
    return 'os_result has unknown keys';
  }
  if (typeof record.visible !== 'boolean') return 'os_result visible must be a boolean';
  if (record.durability !== 'durable' && record.durability !== 'unknown') {
    return 'os_result durability is invalid';
  }
  return effectIdentity(record);
}

function validateActionResult(record: Record<string, unknown>): string | undefined {
  if (!hasOnlyKeys(record, ['version', 'kind', 'requestId', 'resource', 'receipt', 'createdAt'])) {
    return 'action_result has unknown keys';
  }
  if (!nonEmptyString(record.requestId) || !isSafeSegment(record.requestId)) {
    return 'action_result requestId is invalid';
  }
  if (!nonEmptyString(record.createdAt)) return 'action_result createdAt is required';
  const invalid = validateLifecycleReceiptPayload(record.receipt);
  if (invalid !== undefined) return invalid;
  if (isRecord(record.receipt) && record.receipt.requestId !== record.requestId) {
    return 'action_result receipt request does not match';
  }
  return validateResource(record.resource);
}

export function validateOperationRecord(record: unknown): string | undefined {
  if (!isRecord(record)) return 'record must be an object';
  if (record.version !== RECORD_VERSION) return 'record version is not supported';
  switch (record.kind) {
    case 'request': return validateRequest(record);
    case 'target': return validateTarget(record);
    case 'step': return validateStep(record);
    case 'final': return validateFinal(record);
    case 'claim': return validateClaim(record);
    case 'completion': return validateCompletion(record);
    case 'takeover': return validateTakeover(record);
    case 'proposal': return validateProposal(record);
    case 'intent_commit': return validateIntentCommit(record);
    case 'os_prepared': return validateEffectPrepared(record);
    case 'os_result': return validateEffectResult(record);
    case 'action_result': return validateActionResult(record);
    default: return 'record kind is not supported';
  }
}

export function getOperationRequestDir(opsDir: string, requestId: string): string {
  assertSegment(requestId, 'requestId');
  return hostPath.join(opsDir, REQUESTS_DIR_NAME, requestId);
}

export function getOperationRequestPath(opsDir: string, requestId: string): string {
  return hostPath.join(getOperationRequestDir(opsDir, requestId), REQUEST_FILE);
}

export function getOperationTargetDir(
  opsDir: string, requestId: string, targetId: string, attemptId: string,
): string {
  assertSegment(targetId, 'targetId');
  assertSegment(attemptId, 'attemptId');
  return hostPath.join(getOperationRequestDir(opsDir, requestId), TARGETS_DIR_NAME, targetId, attemptId);
}

export function getOperationTargetPath(
  opsDir: string, requestId: string, targetId: string, attemptId: string,
): string {
  return hostPath.join(getOperationTargetDir(opsDir, requestId, targetId, attemptId), TARGET_FILE);
}

export function getOperationStepPath(
  opsDir: string, requestId: string, targetId: string, attemptId: string, seq: number,
): string {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`Invalid operation step seq: ${seq}`);
  return hostPath.join(
    getOperationTargetDir(opsDir, requestId, targetId, attemptId),
    STEPS_DIR_NAME,
    `${seq}.json`,
  );
}

export function getOperationFinalPath(opsDir: string, requestId: string): string {
  return hostPath.join(getOperationRequestDir(opsDir, requestId), FINAL_FILE);
}

export function getOperationProposalPath(opsDir: string, requestId: string): string {
  return hostPath.join(getOperationRequestDir(opsDir, requestId), PROPOSAL_FILE);
}

export function getOperationIntentCommitPath(opsDir: string, requestId: string): string {
  return hostPath.join(getOperationRequestDir(opsDir, requestId), INTENT_COMMIT_FILE);
}

export function getOperationEffectDir(
  opsDir: string, requestId: string, effectId: string,
): string {
  assertSegment(effectId, 'effectId');
  return hostPath.join(getOperationRequestDir(opsDir, requestId), EFFECTS_DIR_NAME, effectId);
}

export function getOperationEffectPreparedPath(
  opsDir: string, requestId: string, effectId: string,
): string {
  return hostPath.join(getOperationEffectDir(opsDir, requestId, effectId), PREPARED_FILE);
}

export function getOperationEffectResultPath(
  opsDir: string, requestId: string, effectId: string,
): string {
  return hostPath.join(getOperationEffectDir(opsDir, requestId, effectId), EFFECT_RESULT_FILE);
}

export function getOperationActionResultPath(opsDir: string, requestId: string): string {
  return hostPath.join(getOperationRequestDir(opsDir, requestId), ACTION_RESULT_FILE);
}

export function getOperationStagingDir(opsDir: string): string {
  return hostPath.join(opsDir, STAGING_DIR_NAME);
}

export function getOperationClaimsDir(opsDir: string): string {
  return hostPath.join(opsDir, CLAIMS_DIR_NAME);
}

export function getOperationClaimPath(opsDir: string, sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error(`Invalid claim sequence: ${sequence}`);
  return hostPath.join(getOperationClaimsDir(opsDir), `${sequence}.json`);
}

export function getOperationCompletionPath(opsDir: string, sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error(`Invalid completion sequence: ${sequence}`);
  return hostPath.join(opsDir, COMPLETIONS_DIR_NAME, `${sequence}.json`);
}

export function getOperationTakeoverDir(opsDir: string, sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error(`Invalid takeover sequence: ${sequence}`);
  return hostPath.join(opsDir, TAKEOVERS_DIR_NAME, String(sequence));
}

export function getOperationTakeoverPath(opsDir: string, sequence: number, epoch: number): string {
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error(`Invalid takeover epoch: ${epoch}`);
  return hostPath.join(getOperationTakeoverDir(opsDir, sequence), `${epoch}.json`);
}

export function publishOperationRecord(
  fs: FileSystem,
  opsDir: string,
  recordPath: string,
  record: OperationRecord,
): OperationPublishResult {
  const invalid = validateOperationRecord(record);
  if (invalid !== undefined) {
    return { kind: 'blocked', stage: 'prepare', visible: false, cause: new OperationRecordValidationError(invalid) };
  }
  let content: string;
  try {
    content = stableStringify(record);
  } catch (error) {
    // silent: the serialization error is returned as a typed blocked publish outcome.
    return { kind: 'blocked', stage: 'prepare', visible: false, cause: error };
  }
  const stagingDir = getOperationStagingDir(opsDir);
  const stagingPath = hostPath.join(stagingDir, `${newUuid()}.json`);
  try {
    fs.ensureDirSync(stagingDir);
    fs.writeExclusiveSync(stagingPath, content);
  } catch (error) {
    // silent: the staging write error is returned with the publish stage and cause.
    return { kind: 'blocked', stage: 'prepare', visible: false, cause: error };
  }

  try {
    fs.linkExclusiveSync(stagingPath, recordPath);
  } catch (linkError) {
    let existing: string | undefined;
    try {
      existing = fs.readSync(recordPath);
    } catch {
      // silent: the original link error is delivered below; an unreadable target
      // cannot prove idempotency or conflict.
    }
    if (existing === content) {
      removeStaging(fs, stagingPath);
      return { kind: 'existing_same', recordId: recordPath };
    }
    if (existing !== undefined) {
      removeStaging(fs, stagingPath);
      return {
        kind: 'blocked', stage: 'publish', visible: true,
        cause: new OperationRecordConflictError(recordPath),
      };
    }
    removeStaging(fs, stagingPath);
    return { kind: 'blocked', stage: 'publish', visible: false, cause: linkError };
  }

  try {
    fs.syncSync(hostPath.dirname(recordPath));
  } catch (syncError) {
    // silent: the committed-but-not-durable fact is returned with the sync stage.
    removeStaging(fs, stagingPath);
    return { kind: 'blocked', stage: 'sync', visible: true, cause: syncError };
  }
  removeStaging(fs, stagingPath);
  return { kind: 'durable', recordId: recordPath };
}

function removeStaging(fs: FileSystem, stagingPath: string): void {
  try {
    fs.deleteSync(stagingPath);
  } catch {
    // silent: staging files carry no authority; readers never take their
    // presence as a committed fact.
  }
}

export function publishRequestRecord(
  fs: FileSystem, opsDir: string, record: OperationRequestRecord,
): OperationPublishResult {
  return publishOperationRecord(fs, opsDir, getOperationRequestPath(opsDir, record.requestId), record);
}

export function publishTargetRecord(
  fs: FileSystem, opsDir: string, record: OperationTargetRecord,
): OperationPublishResult {
  return publishOperationRecord(
    fs, opsDir,
    getOperationTargetPath(opsDir, record.requestId, record.targetId, record.attemptId),
    record,
  );
}

export function publishStepRecord(
  fs: FileSystem, opsDir: string, record: OperationStepRecord,
): OperationPublishResult {
  if (record.seq === 1) {
    if (record.previousDigest !== null) {
      return {
        kind: 'blocked', stage: 'prepare', visible: false,
        cause: new OperationStepSequenceError('seq 1 must not have a previous digest'),
      };
    }
  } else {
    const previousPath = getOperationStepPath(
      opsDir, record.requestId, record.targetId, record.attemptId, record.seq - 1,
    );
    let previousContent: string;
    try {
      previousContent = fs.readSync(previousPath);
    } catch (error) {
      if (isFileNotFound(error)) {
        return {
          kind: 'blocked', stage: 'prepare', visible: false,
          cause: new OperationStepSequenceError(`previous seq ${record.seq - 1} is not published`),
        };
      }
      return { kind: 'blocked', stage: 'prepare', visible: false, cause: error };
    }
    if (record.previousDigest !== digestOperationRecord(previousContent)) {
      return {
        kind: 'blocked', stage: 'prepare', visible: false,
        cause: new OperationStepSequenceError(`previous digest mismatch at seq ${record.seq - 1}`),
      };
    }
  }
  return publishOperationRecord(
    fs, opsDir,
    getOperationStepPath(opsDir, record.requestId, record.targetId, record.attemptId, record.seq),
    record,
  );
}

export function publishFinalRecord(
  fs: FileSystem, opsDir: string, record: OperationFinalRecord,
): OperationPublishResult {
  return publishOperationRecord(fs, opsDir, getOperationFinalPath(opsDir, record.requestId), record);
}

export function publishProposalRecord(
  fs: FileSystem, opsDir: string, record: OperationProposalRecord,
): OperationPublishResult {
  return publishOperationRecord(fs, opsDir, getOperationProposalPath(opsDir, record.requestId), record);
}

export function publishIntentCommitRecord(
  fs: FileSystem, opsDir: string, record: OperationIntentCommitRecord,
): OperationPublishResult {
  return publishOperationRecord(
    fs, opsDir, getOperationIntentCommitPath(opsDir, record.requestId), record,
  );
}

export function publishEffectPreparedRecord(
  fs: FileSystem, opsDir: string, record: OperationEffectPreparedRecord,
): OperationPublishResult {
  return publishOperationRecord(
    fs, opsDir, getOperationEffectPreparedPath(opsDir, record.requestId, record.effectId), record,
  );
}

export function publishEffectResultRecord(
  fs: FileSystem, opsDir: string, record: OperationEffectResultRecord,
): OperationPublishResult {
  return publishOperationRecord(
    fs, opsDir, getOperationEffectResultPath(opsDir, record.requestId, record.effectId), record,
  );
}

export function publishActionResultRecord(
  fs: FileSystem, opsDir: string, record: OperationActionResultRecord,
): OperationPublishResult {
  return publishOperationRecord(
    fs, opsDir, getOperationActionResultPath(opsDir, record.requestId), record,
  );
}

export function publishClaimRecord(
  fs: FileSystem, opsDir: string, record: OperationClaimRecord,
): OperationPublishResult {
  return publishOperationRecord(fs, opsDir, getOperationClaimPath(opsDir, record.sequence), record);
}

export function publishCompletionRecord(
  fs: FileSystem, opsDir: string, record: OperationCompletionRecord,
): OperationPublishResult {
  return publishOperationRecord(fs, opsDir, getOperationCompletionPath(opsDir, record.sequence), record);
}

export function publishTakeoverRecord(
  fs: FileSystem, opsDir: string, record: OperationTakeoverRecord,
): OperationPublishResult {
  return publishOperationRecord(
    fs, opsDir,
    getOperationTakeoverPath(opsDir, record.sequence, record.epoch),
    record,
  );
}

export type OperationRecordRead =
  | { readonly kind: 'ok'; readonly record: OperationRecord; readonly content: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed'; readonly cause: unknown };

export function readOperationRecord(fs: FileSystem, recordPath: string): OperationRecordRead {
  let content: string;
  try {
    content = fs.readSync(recordPath);
  } catch (error) {
    // silent: read errors become typed none/malformed outcomes with the original cause.
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'malformed', cause: error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    // silent: the parse error is returned as a typed malformed outcome.
    return { kind: 'malformed', cause: error };
  }
  const invalid = validateOperationRecord(parsed);
  if (invalid !== undefined) return { kind: 'malformed', cause: invalid };
  return { kind: 'ok', record: parsed as OperationRecord, content };
}

export type OperationDurabilityResult =
  | { readonly kind: 'durable'; readonly recordId: string }
  | {
      readonly kind: 'blocked';
      readonly stage: 'publish' | 'sync';
      readonly visible: boolean;
      readonly cause: unknown;
    };

/**
 * Phase 2280 E03: an existing record authorizes the next action only after its
 * original bytes parse and its parent directory confirms durability. Recovery
 * never rewrites the record or invents a new createdAt.
 */
export function confirmOperationRecordDurable(
  fs: FileSystem,
  recordPath: string,
): OperationDurabilityResult {
  const existing = readOperationRecord(fs, recordPath);
  if (existing.kind !== 'ok') {
    return {
      kind: 'blocked',
      stage: 'publish',
      visible: existing.kind === 'malformed',
      cause: existing.kind === 'malformed'
        ? existing.cause
        : new Error(`operation record disappeared before durability confirmation: ${recordPath}`),
    };
  }
  try {
    fs.syncSync(hostPath.dirname(recordPath));
  } catch (error) {
    // silent: a visible record whose parent sync fails stays durability-unknown.
    return { kind: 'blocked', stage: 'sync', visible: true, cause: error };
  }
  return { kind: 'durable', recordId: recordPath };
}

export interface OperationStepRecovery {
  readonly record: OperationStepRecord;
  readonly digest: string;
}

export interface OperationAttemptRecovery {
  readonly attemptId: string;
  readonly target: OperationTargetRecord;
  readonly steps: readonly OperationStepRecovery[];
}

export interface OperationTargetRecovery {
  readonly targetId: string;
  readonly attempts: readonly OperationAttemptRecovery[];
}

export type OperationRecovery =
  | {
      readonly kind: 'ok';
      readonly request: OperationRequestRecord;
      readonly targets: readonly OperationTargetRecovery[];
      readonly final: OperationFinalRecord | null;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed'; readonly record: string; readonly cause: unknown };

type EntriesRead =
  | { readonly kind: 'ok'; readonly entries: readonly FileEntry[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed'; readonly record: string; readonly cause: unknown };

function listEntriesRead(fs: FileSystem, dir: string): EntriesRead {
  try {
    return { kind: 'ok', entries: fs.listSync(dir, { includeDirs: true }) };
  } catch (error) {
    // silent: only a provable absent directory is an empty fact set.
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'malformed', record: dir, cause: error };
  }
}

type AttemptRead =
  | { readonly kind: 'ok'; readonly attempt: OperationAttemptRecovery }
  | { readonly kind: 'malformed'; readonly record: string; readonly cause: unknown };

function malformedRead(
  read: OperationRecordRead,
  recordPath: string,
  expected: OperationRecord['kind'],
): AttemptRead {
  if (read.kind === 'malformed') {
    return { kind: 'malformed', record: recordPath, cause: read.cause };
  }
  if (read.kind === 'none') return { kind: 'malformed', record: recordPath, cause: 'record is missing' };
  return { kind: 'malformed', record: recordPath, cause: `record kind is not ${expected}` };
}

function sameResource(left: OperationResourceIdentity, right: OperationResourceIdentity): boolean {
  return left.daemonDir === right.daemonDir && left.incarnationId === right.incarnationId;
}

function readAttempt(
  fs: FileSystem,
  opsDir: string,
  requestId: string,
  targetId: string,
  attemptId: string,
  expectedResource: OperationResourceIdentity,
): AttemptRead {
  const targetPath = getOperationTargetPath(opsDir, requestId, targetId, attemptId);
  const targetRead = readOperationRecord(fs, targetPath);
  if (targetRead.kind !== 'ok' || targetRead.record.kind !== 'target') {
    return malformedRead(targetRead, targetPath, 'target');
  }
  const target = targetRead.record;
  if (target.requestId !== requestId || target.targetId !== targetId
    || target.attemptId !== attemptId) {
    return { kind: 'malformed', record: targetPath, cause: 'target identity does not match its path' };
  }
  if (!sameResource(target.resource, expectedResource)) {
    return {
      kind: 'malformed',
      record: targetPath,
      cause: 'target resource does not match the request resource',
    };
  }
  const stepsDir = hostPath.join(getOperationTargetDir(opsDir, requestId, targetId, attemptId), STEPS_DIR_NAME);
  const entriesRead = listEntriesRead(fs, stepsDir);
  if (entriesRead.kind === 'malformed') {
    return { kind: 'malformed', record: entriesRead.record, cause: entriesRead.cause };
  }
  const entries = entriesRead.kind === 'ok' ? entriesRead.entries : [];
  const unexpected = entries.find(entry => !entry.isFile || !STEP_FILE_PATTERN.test(entry.name));
  if (unexpected !== undefined) {
    return {
      kind: 'malformed',
      record: hostPath.join(stepsDir, unexpected.name),
      cause: 'unexpected step directory entry',
    };
  }
  const steps: OperationStepRecovery[] = [];
  const ordered = [...entries]
    .sort((left, right) => Number(left.name.split('.')[0]) - Number(right.name.split('.')[0]));
  for (const [index, entry] of ordered.entries()) {
    const stepPath = hostPath.join(stepsDir, entry.name);
    const stepRead = readOperationRecord(fs, stepPath);
    if (stepRead.kind !== 'ok' || stepRead.record.kind !== 'step') {
      return malformedRead(stepRead, stepPath, 'step');
    }
    const record = stepRead.record;
    if (record.requestId !== requestId || record.targetId !== targetId
      || record.attemptId !== attemptId) {
      return { kind: 'malformed', record: stepPath, cause: 'step identity does not match its path' };
    }
    const expectedSeq = index + 1;
    if (record.seq !== expectedSeq) {
      return {
        kind: 'malformed',
        record: stepPath,
        cause: new OperationStepSequenceError(`expected seq ${expectedSeq} at ${stepPath}`),
      };
    }
    if (!sameResource(record.resource, expectedResource)) {
      return {
        kind: 'malformed',
        record: stepPath,
        cause: 'step resource does not match the request resource',
      };
    }
    const expectedPrevious = index === 0 ? null : steps[index - 1].digest;
    if (record.previousDigest !== expectedPrevious) {
      return {
        kind: 'malformed',
        record: stepPath,
        cause: new OperationStepSequenceError(`previous digest chain is broken at ${stepPath}`),
      };
    }
    steps.push({ record, digest: digestOperationRecord(stepRead.content) });
  }
  return { kind: 'ok', attempt: { attemptId, target, steps } };
}

/**
 * Rebuild the full operation view from the immutable records. The summary is
 * derived on demand; publishing a final fact never rewrites target or step
 * records. Unknown entries, identity mismatches and sequence gaps are typed
 * malformed outcomes; nothing is silently filtered.
 */
export function readOperationRecovery(
  fs: FileSystem, opsDir: string, requestId: string,
): OperationRecovery {
  const requestPath = getOperationRequestPath(opsDir, requestId);
  const requestRead = readOperationRecord(fs, requestPath);
  if (requestRead.kind === 'none') return { kind: 'none' };
  if (requestRead.kind !== 'ok' || requestRead.record.kind !== 'request') {
    return {
      kind: 'malformed', record: requestPath,
      cause: requestRead.kind === 'malformed' ? requestRead.cause : 'record kind is not request',
    };
  }
  const request = requestRead.record;
  const targetsDir = hostPath.join(getOperationRequestDir(opsDir, requestId), TARGETS_DIR_NAME);
  const targetEntries = listEntriesRead(fs, targetsDir);
  if (targetEntries.kind === 'malformed') {
    return { kind: 'malformed', record: targetEntries.record, cause: targetEntries.cause };
  }
  const targetIds = new Set<string>(request.targets);
  if (targetEntries.kind === 'ok') {
    for (const entry of targetEntries.entries) {
      if (!entry.isDirectory) {
        return {
          kind: 'malformed',
          record: hostPath.join(targetsDir, entry.name),
          cause: 'unexpected targets directory entry',
        };
      }
      targetIds.add(entry.name);
    }
  }

  const targets: OperationTargetRecovery[] = [];
  for (const targetId of [...targetIds].sort()) {
    const targetDir = hostPath.join(targetsDir, targetId);
    const attemptEntries = listEntriesRead(fs, targetDir);
    if (attemptEntries.kind === 'malformed') {
      return { kind: 'malformed', record: attemptEntries.record, cause: attemptEntries.cause };
    }
    const attempts: OperationAttemptRecovery[] = [];
    if (attemptEntries.kind === 'ok') {
      for (const entry of attemptEntries.entries) {
        if (!entry.isDirectory) {
          return {
            kind: 'malformed',
            record: hostPath.join(targetDir, entry.name),
            cause: 'unexpected target directory entry',
          };
        }
        const attempt = readAttempt(
          fs, opsDir, requestId, targetId, entry.name, request.resource,
        );
        if (attempt.kind === 'malformed') return attempt;
        attempts.push(attempt.attempt);
      }
    }
    targets.push({ targetId, attempts });
  }

  const finalPath = getOperationFinalPath(opsDir, requestId);
  const finalRead = readOperationRecord(fs, finalPath);
  if (finalRead.kind === 'malformed') {
    return { kind: 'malformed', record: finalPath, cause: finalRead.cause };
  }
  if (finalRead.kind === 'none') return { kind: 'ok', request, targets, final: null };
  if (finalRead.record.kind !== 'final') {
    return { kind: 'malformed', record: finalPath, cause: 'record kind is not final' };
  }
  const final = finalRead.record;
  if (final.requestId !== requestId) {
    return { kind: 'malformed', record: finalPath, cause: 'final requestId does not match its path' };
  }
  if (!sameResource(final.resource, request.resource)) {
    return {
      kind: 'malformed',
      record: finalPath,
      cause: 'final resource does not match the request resource',
    };
  }
  for (const target of final.targets) {
    if (!targetIds.has(target.targetId)) {
      return {
        kind: 'malformed',
        record: finalPath,
        cause: `final target ${target.targetId} is not part of this request`,
      };
    }
  }
  return { kind: 'ok', request, targets, final };
}

export { OPERATIONS_DIR_NAME, getOperationsDir };
