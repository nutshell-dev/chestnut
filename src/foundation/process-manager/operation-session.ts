/**
 * @module L2a.ProcessManager.OperationSession
 *
 * PM-private recoverable operation session (phase 2280 E03).
 *
 * Every lifecycle request joins one resource-owned claim sequence. The latest
 * unfinished claim is resumed by its original request id; a new request is only
 * admitted after the previous completion is durability-confirmed. Authority is
 * re-checked from disk on each verification, and an existing claim/completion is
 * never republished with a different createdAt.
 */
import * as path from 'node:path';
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import { sameProcessRefIdentity } from '../process-exec/index.js';
import {
  checkOperationAuthority,
  claimOperation,
  completeOperation,
  takeoverOperation,
  type GoneEvidence,
} from './operation-authority.js';
import {
  confirmOperationRecordDurable,
  digestOperationRecord,
  getOperationClaimPath,
  getOperationCompletionPath,
  getOperationTakeoverDir,
  getOperationTakeoverPath,
  readOperationRecord,
  type OperationClaimRecord,
} from './operation-records.js';
import {
  canonicalDaemonDir,
  ensureResourceState,
  readResourceState,
  type EnsureResourceInput,
} from './resource-state.js';
import {
  heldOperationIdentity,
  mintHeldOperation,
  type CompleteSessionResult,
  type HeldOperation,
  type OperationSessionEvidence,
  type SessionResult,
} from './operation-types.js';
import { getOperationsDir } from './paths.js';
import type { DaemonDir } from './types.js';

const CLAIM_FILE_PATTERN = /^([1-9][0-9]*)\.json$/;
const TAKEOVER_FILE_PATTERN = /^([1-9][0-9]*)\.json$/;

export interface OperationSessionInput extends EnsureResourceInput {
  readonly requestId: string;
  /** Opaque L1 ProcessRef captured by the caller; never a composed PID string. */
  readonly actorRef: string;
  readonly takeover?: GoneEvidence;
}

export interface CompleteSessionInput {
  readonly actorRef: string;
  readonly evidenceId: string;
}

export interface VerifySessionInput {
  readonly actorRef: string;
}

export type VerifySessionResult =
  | { readonly kind: 'held'; readonly evidenceId: string }
  | { readonly kind: 'blocked'; readonly evidence: OperationSessionEvidence };

interface ClaimAuthority {
  readonly claim: OperationClaimRecord;
  readonly claimDigest: string;
  readonly epoch: number;
  readonly actorRef: string;
  readonly evidenceId: string;
}

type ClaimChain =
  | {
      readonly kind: 'ok';
      readonly latest: ClaimAuthority | null;
      readonly latestSequence: number;
      readonly latestCompleted: boolean;
      readonly lastCompletionDigest: string | null;
      readonly completedRequestIds: ReadonlySet<string>;
    }
  | {
      readonly kind: 'blocked';
      readonly evidenceId: string;
      readonly cause: unknown;
    };

type EntriesRead =
  | { readonly kind: 'ok'; readonly entries: readonly { name: string; isFile: boolean }[] }
  | { readonly kind: 'none' };

function listEntries(fs: FileSystem, dir: string): EntriesRead {
  try {
    return { kind: 'ok', entries: fs.listSync(dir, { includeDirs: true }) };
  } catch (error) {
    // silent: only a provable absent directory is an empty fact set.
    if (isFileNotFound(error)) return { kind: 'none' };
    throw error;
  }
}

function blockedChain(evidenceId: string, cause: unknown): ClaimChain {
  return { kind: 'blocked', evidenceId, cause };
}

function evidenceOf(
  stage: OperationSessionEvidence['stage'],
  evidenceId: string,
  cause?: unknown,
  visible?: boolean,
): OperationSessionEvidence {
  return {
    stage,
    evidenceId,
    ...(cause !== undefined ? { cause } : {}),
    ...(visible !== undefined ? { visible } : {}),
  };
}

function numberedSequences(
  entries: readonly { name: string; isFile: boolean }[],
  pattern: RegExp,
  dir: string,
): { kind: 'ok'; sequences: number[] } | { kind: 'blocked'; evidenceId: string } {
  const sequences: number[] = [];
  for (const entry of entries) {
    if (!entry.isFile) return { kind: 'blocked', evidenceId: `unexpected-entry:${dir}/${entry.name}` };
    const match = pattern.exec(entry.name);
    if (match === null) {
      return { kind: 'blocked', evidenceId: `unexpected-entry:${dir}/${entry.name}` };
    }
    sequences.push(Number(match[1]));
  }
  sequences.sort((left, right) => left - right);
  for (const [index, sequence] of sequences.entries()) {
    if (sequence !== index + 1) {
      return { kind: 'blocked', evidenceId: `sequence-gap:${dir}:${index + 1}` };
    }
  }
  return { kind: 'ok', sequences };
}

/**
 * Read the single claim sequence and every authority epoch in full. Any gap,
 * unexpected entry or identity mismatch blocks instead of being filtered.
 */
function readClaimChain(fs: FileSystem, daemonDir: DaemonDir): ClaimChain {
  const opsDir = getOperationsDir(daemonDir);
  const claimsDir = path.dirname(getOperationClaimPath(opsDir, 1));
  let claimEntries;
  try {
    claimEntries = listEntries(fs, claimsDir);
  } catch (error) {
    // silent: a claims listing failure is typed evidence, never "first operation".
    return blockedChain(`claims-list:${claimsDir}`, error);
  }
  if (claimEntries.kind === 'none' || claimEntries.entries.length === 0) {
    return {
      kind: 'ok',
      latest: null,
      latestSequence: 0,
      latestCompleted: true,
      lastCompletionDigest: null,
      completedRequestIds: new Set<string>(),
    };
  }
  const claimSequences = numberedSequences(claimEntries.entries, CLAIM_FILE_PATTERN, claimsDir);
  if (claimSequences.kind === 'blocked') {
    return blockedChain(claimSequences.evidenceId, 'claim sequence is not recoverable');
  }
  const completedRequestIds = new Set<string>();
  let latest: ClaimAuthority | null = null;
  let lastCompletionDigest: string | null = null;
  let latestCompleted = false;
  let previousClaim: OperationClaimRecord | null = null;
  let previousAuthority: ClaimAuthority | null = null;

  for (const [index, sequence] of claimSequences.sequences.entries()) {
    const claimPath = getOperationClaimPath(opsDir, sequence);
    const claimRead = readOperationRecord(fs, claimPath);
    if (claimRead.kind !== 'ok' || claimRead.record.kind !== 'claim') {
      return blockedChain(
        `claim-malformed:${claimPath}`,
        claimRead.kind === 'malformed' ? claimRead.cause : 'claim record is missing or not a claim',
      );
    }
    const claim = claimRead.record;
    if (claim.sequence !== sequence) {
      return blockedChain(`claim-sequence-mismatch:${claimPath}`, sequence);
    }
    if (index === 0) {
      if (claim.previousCompletionDigest !== null) {
        return blockedChain(`claim-previous-digest:${claimPath}`, 'seq 1 cites a completion');
      }
    } else {
      const completionPath = getOperationCompletionPath(opsDir, sequence - 1);
      const completionRead = readOperationRecord(fs, completionPath);
      if (completionRead.kind !== 'ok' || completionRead.record.kind !== 'completion') {
        return blockedChain(
          `completion-missing:${completionPath}`,
          completionRead.kind === 'malformed' ? completionRead.cause : 'previous completion is missing',
        );
      }
      const completion = completionRead.record;
      const previousClaimRecord = previousClaim;
      const previousAuthorityRecord = previousAuthority;
      if (previousClaimRecord === null || previousAuthorityRecord === null
        || completion.sequence !== sequence - 1
        || completion.requestId !== previousClaimRecord.requestId
        || completion.epoch !== previousAuthorityRecord.epoch
        || !sameProcessRefIdentity(completion.actorRef, previousAuthorityRecord.actorRef)) {
        return blockedChain(`completion-identity:${completionPath}`, 'previous completion does not match its claim authority');
      }
      const completionDigest = digestOperationRecord(completionRead.content);
      if (claim.previousCompletionDigest !== completionDigest) {
        return blockedChain(`claim-completion-digest:${claimPath}`, 'claim does not cite the previous completion');
      }
      completedRequestIds.add(previousClaimRecord.requestId);
    }

    let authority: ClaimAuthority = {
      claim,
      claimDigest: digestOperationRecord(claimRead.content),
      epoch: 0,
      actorRef: claim.actorRef,
      evidenceId: `claim:${claimPath}`,
    };
    const takeoverDir = getOperationTakeoverDir(opsDir, sequence);
    let takeoverEntries;
    try {
      takeoverEntries = listEntries(fs, takeoverDir);
    } catch (error) {
      // silent: a takeover listing failure blocks the sequence with its cause.
      return blockedChain(`takeover-list:${takeoverDir}`, error);
    }
    if (takeoverEntries.kind === 'ok' && takeoverEntries.entries.length > 0) {
      const epochs = numberedSequences(takeoverEntries.entries, TAKEOVER_FILE_PATTERN, takeoverDir);
      if (epochs.kind === 'blocked') {
        return blockedChain(epochs.evidenceId, 'takeover epoch is not recoverable');
      }
      let previousTakeoverActor = claim.actorRef;
      let previousTakeoverDigest = authority.claimDigest;
      for (const [epochIndex, epoch] of epochs.sequences.entries()) {
        const takeoverPath = getOperationTakeoverPath(opsDir, sequence, epoch);
        const takeoverRead = readOperationRecord(fs, takeoverPath);
        if (takeoverRead.kind !== 'ok' || takeoverRead.record.kind !== 'takeover') {
          return blockedChain(
            `takeover-malformed:${takeoverPath}`,
            takeoverRead.kind === 'malformed' ? takeoverRead.cause : 'takeover record is missing',
          );
        }
        const takeover = takeoverRead.record;
        if (takeover.sequence !== sequence || takeover.requestId !== claim.requestId
          || takeover.epoch !== epochIndex + 1
          || takeover.previousActorRef !== previousTakeoverActor
          || takeover.previousClaimDigest !== previousTakeoverDigest) {
          return blockedChain(`takeover-identity:${takeoverPath}`, 'takeover chain is inconsistent');
        }
        authority = {
          claim,
          claimDigest: authority.claimDigest,
          epoch: takeover.epoch,
          actorRef: takeover.actorRef,
          evidenceId: `takeover:${takeoverPath}`,
        };
        previousTakeoverActor = takeover.actorRef;
        previousTakeoverDigest = digestOperationRecord(takeoverRead.content);
      }
    }

    latest = authority;
    previousClaim = claim;
    previousAuthority = authority;

    const completionPath = getOperationCompletionPath(opsDir, sequence);
    const completionRead = readOperationRecord(fs, completionPath);
    if (completionRead.kind === 'malformed') {
      return blockedChain(`completion-malformed:${completionPath}`, completionRead.cause);
    }
    if (completionRead.kind === 'none') {
      if (sequence !== claimSequences.sequences.at(-1)) {
        return blockedChain(`completion-missing:${completionPath}`, 'a later claim exists');
      }
      latestCompleted = false;
      lastCompletionDigest = null;
      continue;
    }
    if (completionRead.record.kind !== 'completion'
      || completionRead.record.sequence !== sequence
      || completionRead.record.requestId !== claim.requestId
      || completionRead.record.epoch !== authority.epoch
      || !sameProcessRefIdentity(completionRead.record.actorRef, authority.actorRef)) {
      return blockedChain(`completion-identity:${completionPath}`, 'completion does not match its claim authority');
    }
    latestCompleted = true;
    lastCompletionDigest = digestOperationRecord(completionRead.content);
  }

  if (latest !== null && latestCompleted) {
    const maxCompletionPath = getOperationCompletionPath(opsDir, latest.claim.sequence);
    const durable = confirmOperationRecordDurable(fs, maxCompletionPath);
    if (durable.kind !== 'durable') {
      return blockedChain(
        `completion-not-durable:${maxCompletionPath}:${durable.stage}`,
        durable.cause,
      );
    }
  }
  return {
    kind: 'ok',
    latest,
    latestSequence: latest?.claim.sequence ?? 0,
    latestCompleted,
    lastCompletionDigest: latestCompleted ? lastCompletionDigest : null,
    completedRequestIds,
  };
}

function held(
  resourceId: string,
  requestId: string,
  seq: number,
  epoch: number,
  recovered: boolean,
  evidenceId: string,
): SessionResult {
  return {
    kind: 'held',
    authority: mintHeldOperation({ resourceId, requestId, seq, epoch }),
    recovered,
    evidenceId,
  };
}

function blockedSession(
  stage: OperationSessionEvidence['stage'],
  evidenceId: string,
  cause?: unknown,
): SessionResult {
  return { kind: 'blocked', evidence: evidenceOf(stage, evidenceId, cause) };
}

/**
 * Join the resource's claim sequence. The latest unfinished claim may only be
 * resumed by its original request id; other actors need explicit gone evidence
 * for the recorded holder. A new request is admitted only after the previous
 * completion is durable.
 */
export function acquireOperationSession(
  fs: FileSystem,
  daemonDir: DaemonDir,
  input: OperationSessionInput,
): SessionResult {
  if (input.requestId.length === 0) {
    return blockedSession('records', 'request-id-missing');
  }
  if (input.actorRef.length === 0) {
    return blockedSession('authority', 'actor-ref-missing');
  }
  const resource = ensureResourceState(fs, daemonDir, {
    sourceEvidence: input.sourceEvidence,
    ...(input.legacyWritersGone !== undefined
      ? { legacyWritersGone: input.legacyWritersGone }
      : {}),
  });
  if (resource.kind === 'blocked') {
    return blockedSession('resource', resource.evidenceId, resource.cause);
  }
  const resourceId = resource.record.incarnationId;
  const chain = readClaimChain(fs, daemonDir);
  if (chain.kind === 'blocked') {
    return blockedSession('records', chain.evidenceId, chain.cause);
  }
  const opsDir = getOperationsDir(daemonDir);

  if (chain.latest !== null && !chain.latestCompleted) {
    const holder = chain.latest;
    if (holder.claim.requestId !== input.requestId) {
      return blockedSession(
        'records',
        `operation-unfinished:${holder.claim.sequence}:${holder.claim.requestId}`,
        new Error('an earlier operation is still unfinished; resume it before starting another'),
      );
    }
    const check = checkOperationAuthority(fs, opsDir, {
      authority: {
        requestId: holder.claim.requestId,
        sequence: holder.claim.sequence,
        epoch: holder.epoch,
      },
      actorRef: input.actorRef,
      isSameActor: recorded => sameProcessRefIdentity(recorded, input.actorRef),
    });
    if (check.kind === 'held') {
      return held(
        resourceId,
        holder.claim.requestId,
        holder.claim.sequence,
        holder.epoch,
        true,
        holder.evidenceId,
      );
    }
    if (input.takeover !== undefined) {
      if (input.takeover.kind !== 'gone' || input.takeover.actorRef !== holder.actorRef) {
        return blockedSession(
          'authority',
          `takeover-holder-mismatch:${holder.claim.sequence}`,
          new Error('gone evidence does not name the recorded holder'),
        );
      }
      const taken = takeoverOperation(fs, opsDir, {
        requestId: holder.claim.requestId,
        sequence: holder.claim.sequence,
        actorRef: input.actorRef,
        previousActor: {
          kind: 'gone',
          actorRef: holder.actorRef,
          evidenceId: input.takeover.evidenceId,
        },
      });
      if (taken.kind === 'taken_over') {
        return held(
          resourceId,
          holder.claim.requestId,
          holder.claim.sequence,
          taken.authority.epoch,
          true,
          taken.evidenceId,
        );
      }
      if (taken.kind === 'lost') {
        return blockedSession('authority', taken.evidenceId);
      }
      return blockedSession('authority', `takeover-blocked:${taken.stage}`, taken.cause);
    }
    return blockedSession('authority', check.evidenceId);
  }

  if (chain.completedRequestIds.has(input.requestId)) {
    return blockedSession(
      'records',
      `request-already-completed:${input.requestId}`,
      new Error('a completed request id cannot start another operation'),
    );
  }
  const sequence = chain.latestSequence + 1;
  const claimed = claimOperation(fs, opsDir, {
    requestId: input.requestId,
    sequence,
    actorRef: input.actorRef,
    previousCompletionDigest: sequence === 1 ? null : chain.lastCompletionDigest,
  });
  if (claimed.kind === 'claimed') {
    return held(resourceId, input.requestId, sequence, 0, false, claimed.evidenceId);
  }
  if (claimed.kind === 'lost') {
    return blockedSession('authority', claimed.evidenceId);
  }
  return blockedSession('authority', `claim-blocked:${claimed.stage}`, claimed.cause);
}

/**
 * Re-check the held authority and resource binding before a mutation or L1
 * technical step. A newer epoch, a foreign actor or a moved resource root is a
 * typed blocker.
 */
export function verifyOperationSession(
  fs: FileSystem,
  daemonDir: DaemonDir,
  authority: HeldOperation,
  input: VerifySessionInput,
): VerifySessionResult {
  const identity = heldOperationIdentity(authority);
  const resource = readResourceState(fs, daemonDir);
  if (resource.kind === 'blocked') {
    return { kind: 'blocked', evidence: evidenceOf('resource', resource.evidenceId, resource.cause) };
  }
  if (resource.kind === 'none') {
    return {
      kind: 'blocked',
      evidence: evidenceOf('resource', `resource-missing:${daemonDir}`),
    };
  }
  const canonical = canonicalDaemonDir(fs, daemonDir);
  if (canonical.kind === 'blocked') {
    return { kind: 'blocked', evidence: evidenceOf('resource', canonical.evidenceId, canonical.cause) };
  }
  if (canonical.value !== resource.record.canonicalDaemonDir) {
    return {
      kind: 'blocked',
      evidence: evidenceOf('resource', `resource-path-mismatch:${daemonDir}`),
    };
  }
  if (resource.record.incarnationId !== identity.resourceId) {
    return {
      kind: 'blocked',
      evidence: evidenceOf('resource', `resource-incarnation-mismatch:${daemonDir}`),
    };
  }
  const check = checkOperationAuthority(fs, getOperationsDir(daemonDir), {
    authority: {
      requestId: identity.requestId,
      sequence: identity.seq,
      epoch: identity.epoch,
    },
    actorRef: input.actorRef,
    isSameActor: recorded => sameProcessRefIdentity(recorded, input.actorRef),
  });
  if (check.kind === 'held') {
    return { kind: 'held', evidenceId: `authority:${identity.requestId}:${identity.seq}:${identity.epoch}` };
  }
  return { kind: 'blocked', evidence: evidenceOf('authority', check.evidenceId) };
}

/**
 * Publish the completion for the held sequence. Only a durability-confirmed
 * completion is reported completed; otherwise the original error and any
 * visible fact are preserved and the next sequence stays locked.
 */
export function completeOperationSession(
  fs: FileSystem,
  daemonDir: DaemonDir,
  authority: HeldOperation,
  input: CompleteSessionInput,
): CompleteSessionResult {
  const verified = verifyOperationSession(fs, daemonDir, authority, {
    actorRef: input.actorRef,
  });
  if (verified.kind === 'blocked') {
    return { kind: 'blocked', evidence: verified.evidence };
  }
  const identity = heldOperationIdentity(authority);
  const result = completeOperation(fs, getOperationsDir(daemonDir), {
    authority: {
      requestId: identity.requestId,
      sequence: identity.seq,
      epoch: identity.epoch,
    },
    actorRef: input.actorRef,
    evidenceId: input.evidenceId,
    isSameActor: recorded => sameProcessRefIdentity(recorded, input.actorRef),
  });
  if (result.kind === 'completed') return result;
  if (result.kind === 'blocked') {
    return {
      kind: 'blocked',
      evidence: evidenceOf('completion', `completion-blocked:${result.stage}`, result.cause),
    };
  }
  return {
    kind: 'blocked',
    evidence: evidenceOf('authority', result.evidenceId),
  };
}

export type OperationChainInspection =
  | { readonly kind: 'clear' }
  | {
      readonly kind: 'unfinished';
      readonly requestId: string;
      readonly sequence: number;
      readonly epoch: number;
      readonly holderActorRef: string;
      readonly evidenceId: string;
    }
  | { readonly kind: 'blocked'; readonly evidenceId: string; readonly cause: unknown };

/**
 * Public-entry recovery inspection (phase 2280 E05): only the latest unfinished
 * operation is reported; a visible completion whose durability cannot be
 * confirmed stays blocked instead of being treated as clear.
 */
export function inspectOperationChain(
  fs: FileSystem,
  daemonDir: DaemonDir,
): OperationChainInspection {
  const chain = readClaimChain(fs, daemonDir);
  if (chain.kind === 'blocked') {
    return { kind: 'blocked', evidenceId: chain.evidenceId, cause: chain.cause };
  }
  if (chain.latest === null || chain.latestCompleted) return { kind: 'clear' };
  return {
    kind: 'unfinished',
    requestId: chain.latest.claim.requestId,
    sequence: chain.latest.claim.sequence,
    epoch: chain.latest.epoch,
    holderActorRef: chain.latest.actorRef,
    evidenceId: chain.latest.evidenceId,
  };
}

export type { SessionResult, HeldOperation };
