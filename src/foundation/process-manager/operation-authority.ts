/**
 * @module L2a.ProcessManager.OperationAuthority
 *
 * Appended claim sequence for PM lifecycle mutations (phase 2280 B02).
 *
 * A claim is an immutable no-replace fact at `claims/<seq>.json`. Only a
 * durably completed previous sequence unlocks the next one. A dead holder's
 * remaining work is recovered through `takeovers/<seq>/<epoch>.json`, which
 * requires explicit gone evidence for the current holder; alive/unknown never
 * take over and there is no TTL. The generation directory stays the sole
 * running-ownership authority; this claim only says who may advance this change.
 */
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import { sameProcessRefIdentity } from '../process-exec/index.js';
import {
  confirmOperationRecordDurable,
  digestOperationRecord,
  getOperationClaimPath,
  getOperationCompletionPath,
  getOperationTakeoverDir,
  getOperationTakeoverPath,
  publishClaimRecord,
  publishCompletionRecord,
  publishTakeoverRecord,
  readOperationRecord,
  type OperationClaimRecord,
  type OperationCompletionRecord,
  type OperationTakeoverRecord,
} from './operation-records.js';

const TAKEOVER_FILE_PATTERN = /^([1-9][0-9]*)\.json$/;

export interface OperationAuthority {
  readonly requestId: string;
  readonly sequence: number;
  readonly epoch: number;
}

export type AuthorityCheck =
  | { readonly kind: 'held'; readonly value: OperationAuthority }
  | { readonly kind: 'foreign' | 'unknown'; readonly evidenceId: string };

export interface GoneEvidence {
  readonly kind: 'gone';
  readonly actorRef: string;
  readonly evidenceId: string;
}

export class OperationAuthorityStateError extends Error {
  constructor(readonly evidenceId: string, message: string) {
    super(message);
    this.name = 'OperationAuthorityStateError';
  }
}

export class OperationAuthorityInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationAuthorityInputError';
  }
}

type AuthoritySnapshot =
  | {
      readonly kind: 'ok';
      readonly requestId: string;
      readonly sequence: number;
      readonly epoch: number;
      readonly actorRef: string;
      readonly content: string;
      readonly digest: string;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown'; readonly evidenceId: string };

function unknownSnapshot(evidenceId: string): AuthoritySnapshot {
  return { kind: 'unknown', evidenceId };
}

function listTakeoverEpochs(
  fs: FileSystem,
  opsDir: string,
  sequence: number,
): { kind: 'ok'; epochs: number[] } | { kind: 'unknown'; evidenceId: string } {
  const dir = getOperationTakeoverDir(opsDir, sequence);
  let entries;
  try {
    entries = fs.listSync(dir, { includeDirs: false });
  } catch (error) {
    // silent: an absent takeover directory means no epoch has been claimed;
    // other listing failures are delivered as an unknown authority state.
    if (isFileNotFound(error)) return { kind: 'ok', epochs: [] };
    return { kind: 'unknown', evidenceId: `takeover-list-failure:${dir}` };
  }
  const epochs: number[] = [];
  for (const entry of entries) {
    if (!entry.isFile) continue;
    const match = TAKEOVER_FILE_PATTERN.exec(entry.name);
    if (match === null) {
      return { kind: 'unknown', evidenceId: `takeover-unexpected-entry:${dir}/${entry.name}` };
    }
    epochs.push(Number(match[1]));
  }
  epochs.sort((left, right) => left - right);
  for (const [index, epoch] of epochs.entries()) {
    if (epoch !== index + 1) {
      return { kind: 'unknown', evidenceId: `takeover-epoch-gap:${dir}` };
    }
  }
  return { kind: 'ok', epochs };
}

function readAuthoritySnapshot(
  fs: FileSystem, opsDir: string, sequence: number,
): AuthoritySnapshot {
  const claimPath = getOperationClaimPath(opsDir, sequence);
  const claimRead = readOperationRecord(fs, claimPath);
  if (claimRead.kind === 'none') return { kind: 'none' };
  if (claimRead.kind !== 'ok' || claimRead.record.kind !== 'claim') {
    return unknownSnapshot(`malformed-claim:${claimPath}`);
  }
  const claim = claimRead.record;
  const takeoverEpochs = listTakeoverEpochs(fs, opsDir, sequence);
  if (takeoverEpochs.kind === 'unknown') return takeoverEpochs;
  const latestEpoch = takeoverEpochs.epochs.at(-1);
  if (latestEpoch === undefined) {
    return {
      kind: 'ok',
      requestId: claim.requestId,
      sequence: claim.sequence,
      epoch: 0,
      actorRef: claim.actorRef,
      content: claimRead.content,
      digest: digestOperationRecord(claimRead.content),
    };
  }
  const takeoverPath = getOperationTakeoverPath(opsDir, sequence, latestEpoch);
  const takeoverRead = readOperationRecord(fs, takeoverPath);
  if (takeoverRead.kind !== 'ok' || takeoverRead.record.kind !== 'takeover'
    || takeoverRead.record.sequence !== sequence
    || takeoverRead.record.requestId !== claim.requestId) {
    return unknownSnapshot(`malformed-takeover:${takeoverPath}`);
  }
  return {
    kind: 'ok',
    requestId: takeoverRead.record.requestId,
    sequence: takeoverRead.record.sequence,
    epoch: takeoverRead.record.epoch,
    actorRef: takeoverRead.record.actorRef,
    content: takeoverRead.content,
    digest: digestOperationRecord(takeoverRead.content),
  };
}

/**
 * Re-check that the caller is still the latest executor of this sequence.
 * No OS observation and no timeout is involved; a newer epoch or actor ref is a
 * foreign authority.
 */
export function checkOperationAuthority(
  fs: FileSystem,
  opsDir: string,
  expected: {
    readonly authority: OperationAuthority;
    readonly actorRef: string;
    /**
     * Optional semantic identity comparison for opaque actor refs; capture-time
     * bytes differ across two captures of the same process.
     */
    readonly isSameActor?: (recordedActorRef: string) => boolean;
  },
): AuthorityCheck {
  const snapshot = readAuthoritySnapshot(fs, opsDir, expected.authority.sequence);
  if (snapshot.kind === 'none') {
    return {
      kind: 'unknown',
      evidenceId: `missing-claim:${getOperationClaimPath(opsDir, expected.authority.sequence)}`,
    };
  }
  if (snapshot.kind === 'unknown') return { kind: 'unknown', evidenceId: snapshot.evidenceId };
  const sameActor = expected.isSameActor !== undefined
    ? expected.isSameActor(snapshot.actorRef)
    : snapshot.actorRef === expected.actorRef;
  if (snapshot.requestId !== expected.authority.requestId
    || snapshot.epoch !== expected.authority.epoch
    || !sameActor) {
    return { kind: 'foreign', evidenceId: `authority:${snapshot.digest}` };
  }
  return {
    kind: 'held',
    value: {
      requestId: snapshot.requestId,
      sequence: snapshot.sequence,
      epoch: snapshot.epoch,
    },
  };
}

function completionDigest(
  fs: FileSystem, opsDir: string, sequence: number,
): { kind: 'ok'; digest: string } | { kind: 'missing' } | { kind: 'unknown'; evidenceId: string } {
  const completionPath = getOperationCompletionPath(opsDir, sequence);
  const read = readOperationRecord(fs, completionPath);
  if (read.kind === 'none') return { kind: 'missing' };
  if (read.kind !== 'ok' || read.record.kind !== 'completion') {
    return { kind: 'unknown', evidenceId: `malformed-completion:${completionPath}` };
  }
  if (read.record.sequence !== sequence) {
    return { kind: 'unknown', evidenceId: `completion-sequence-mismatch:${completionPath}` };
  }
  // The previous completion belongs to the previous request; only its sequence
  // and cited digest bind it. The session layer validates the full chain.
  return { kind: 'ok', digest: digestOperationRecord(read.content) };
}

export interface ClaimOperationInput {
  readonly requestId: string;
  readonly sequence: number;
  readonly actorRef: string;
  readonly previousCompletionDigest: string | null;
}

export type ClaimOperationResult =
  | { readonly kind: 'claimed'; readonly authority: OperationAuthority; readonly evidenceId: string }
  | { readonly kind: 'lost'; readonly evidenceId: string }
  | {
      readonly kind: 'blocked';
      readonly stage: 'prepare' | 'publish' | 'sync';
      readonly cause: unknown;
    };

/**
 * Publish the immutable claim for this sequence. A different claim for the same
 * sequence never overwrites the winner; the next sequence stays locked until
 * the previous completion digest is published and cited.
 */
export function claimOperation(
  fs: FileSystem, opsDir: string, input: ClaimOperationInput,
): ClaimOperationResult {
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) {
    return { kind: 'blocked', stage: 'prepare', cause: new OperationAuthorityInputError('sequence must be positive') };
  }
  if (input.actorRef.length === 0) {
    return { kind: 'blocked', stage: 'prepare', cause: new OperationAuthorityInputError('actorRef is required') };
  }
  if (input.sequence === 1) {
    if (input.previousCompletionDigest !== null) {
      return {
        kind: 'blocked', stage: 'prepare',
        cause: new OperationAuthorityInputError('seq 1 cannot cite a previous completion'),
      };
    }
  } else {
    if (input.previousCompletionDigest === null) {
      return {
        kind: 'blocked', stage: 'prepare',
        cause: new OperationAuthorityInputError(`seq ${input.sequence} requires the previous completion digest`),
      };
    }
    const completion = completionDigest(fs, opsDir, input.sequence - 1);
    if (completion.kind === 'missing') {
      return {
        kind: 'blocked', stage: 'prepare',
        cause: new OperationAuthorityInputError(`seq ${input.sequence - 1} is not durably completed`),
      };
    }
    if (completion.kind === 'unknown') {
      return {
        kind: 'blocked', stage: 'prepare',
        cause: new OperationAuthorityStateError(completion.evidenceId, 'previous completion is unreadable'),
      };
    }
    if (completion.digest !== input.previousCompletionDigest) {
      return {
        kind: 'blocked', stage: 'prepare',
        cause: new OperationAuthorityInputError(`previous completion digest mismatch at seq ${input.sequence - 1}`),
      };
    }
  }

  const claimPath = getOperationClaimPath(opsDir, input.sequence);
  const existing = readOperationRecord(fs, claimPath);
  if (existing.kind === 'malformed') {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityStateError(
        `malformed-claim:${claimPath}`, 'claim state is unknown',
      ),
    };
  }
  if (existing.kind === 'ok') {
    if (existing.record.kind !== 'claim') {
      return {
        kind: 'blocked', stage: 'prepare',
        cause: new OperationAuthorityStateError(
          `claim-kind:${claimPath}`, 'claim state is unknown',
        ),
      };
    }
    const holder = existing.record;
    if (holder.requestId !== input.requestId
      || holder.sequence !== input.sequence
      || holder.actorRef !== input.actorRef
      || holder.previousCompletionDigest !== input.previousCompletionDigest) {
      return { kind: 'lost', evidenceId: `claim:${claimPath}` };
    }
    return acceptExistingClaim(fs, opsDir, claimPath, input);
  }

  const snapshot = readAuthoritySnapshot(fs, opsDir, input.sequence);
  if (snapshot.kind === 'unknown') {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityStateError(snapshot.evidenceId, 'claim state is unknown'),
    };
  }
  if (snapshot.kind === 'ok' && snapshot.epoch > 0) {
    return { kind: 'lost', evidenceId: `authority:${snapshot.digest}` };
  }

  const claim: OperationClaimRecord = {
    version: 1,
    kind: 'claim',
    requestId: input.requestId,
    sequence: input.sequence,
    epoch: 0,
    actorRef: input.actorRef,
    previousCompletionDigest: input.previousCompletionDigest,
    createdAt: new Date().toISOString(),
  };
  const published = publishClaimRecord(fs, opsDir, claim);
  if (published.kind === 'durable') {
    return {
      kind: 'claimed',
      authority: { requestId: input.requestId, sequence: input.sequence, epoch: 0 },
      evidenceId: `claim:${claimPath}`,
    };
  }
  if (published.kind === 'existing_same') {
    return acceptExistingClaim(fs, opsDir, claimPath, input);
  }
  if (published.stage === 'publish' && published.visible) {
    const winner = readOperationRecord(fs, claimPath);
    if (winner.kind === 'ok' && winner.record.kind === 'claim'
      && winner.record.requestId === input.requestId
      && winner.record.sequence === input.sequence
      && winner.record.actorRef === input.actorRef
      && winner.record.previousCompletionDigest === input.previousCompletionDigest) {
      return acceptExistingClaim(fs, opsDir, claimPath, input);
    }
    return { kind: 'lost', evidenceId: `claim:${claimPath}` };
  }
  return { kind: 'blocked', stage: published.stage, cause: published.cause };
}

/**
 * Phase 2280 E03: a claim found on disk authorizes work only after the latest
 * epoch is still zero and its original bytes are durability-confirmed.
 */
function acceptExistingClaim(
  fs: FileSystem,
  opsDir: string,
  claimPath: string,
  input: ClaimOperationInput,
): ClaimOperationResult {
  const snapshot = readAuthoritySnapshot(fs, opsDir, input.sequence);
  if (snapshot.kind === 'unknown') {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityStateError(snapshot.evidenceId, 'claim state is unknown'),
    };
  }
  if (snapshot.kind === 'none') {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityStateError(
        `missing-claim:${claimPath}`, 'claim disappeared before durability confirmation',
      ),
    };
  }
  if (snapshot.epoch > 0) {
    return { kind: 'lost', evidenceId: `authority:${snapshot.digest}` };
  }
  const durable = confirmOperationRecordDurable(fs, claimPath);
  if (durable.kind !== 'durable') {
    return {
      kind: 'blocked',
      stage: durable.stage === 'sync' ? 'sync' : 'prepare',
      cause: durable.cause,
    };
  }
  return {
    kind: 'claimed',
    authority: { requestId: input.requestId, sequence: input.sequence, epoch: 0 },
    evidenceId: `claim:${claimPath}`,
  };
}

export interface CompleteOperationInput {
  readonly authority: OperationAuthority;
  readonly actorRef: string;
  readonly evidenceId: string;
  readonly isSameActor?: (recordedActorRef: string) => boolean;
}

export type CompleteOperationResult =
  | { readonly kind: 'completed'; readonly evidenceId: string }
  | { readonly kind: 'lost' | 'unknown'; readonly evidenceId: string }
  | {
      readonly kind: 'blocked';
      readonly stage: 'prepare' | 'publish' | 'sync';
      readonly cause: unknown;
    };

/**
 * Publish the completion fact for a held sequence. Completion is immutable and
 * is the only key that unlocks the next sequence.
 */
export function completeOperation(
  fs: FileSystem, opsDir: string, input: CompleteOperationInput,
): CompleteOperationResult {
  if (input.evidenceId.length === 0) {
    return { kind: 'blocked', stage: 'prepare', cause: new OperationAuthorityInputError('evidenceId is required') };
  }
  const check = checkOperationAuthority(fs, opsDir, {
    authority: input.authority,
    actorRef: input.actorRef,
    ...(input.isSameActor !== undefined ? { isSameActor: input.isSameActor } : {}),
  });
  if (check.kind === 'unknown') return { kind: 'unknown', evidenceId: check.evidenceId };
  if (check.kind === 'foreign') return { kind: 'lost', evidenceId: check.evidenceId };

  const completionPath = getOperationCompletionPath(opsDir, input.authority.sequence);
  const existing = readOperationRecord(fs, completionPath);
  if (existing.kind === 'malformed') {
    return { kind: 'blocked', stage: 'prepare', cause: existing.cause };
  }
  if (existing.kind === 'ok') {
    if (existing.record.kind !== 'completion') {
      return {
        kind: 'blocked', stage: 'prepare',
        cause: new OperationAuthorityStateError(
          `completion-kind:${completionPath}`, 'completion state is unknown',
        ),
      };
    }
    return acceptExistingCompletion(existing.record, fs, completionPath, input);
  }

  const completion: OperationCompletionRecord = {
    version: 1,
    kind: 'completion',
    requestId: input.authority.requestId,
    sequence: input.authority.sequence,
    epoch: input.authority.epoch,
    actorRef: input.actorRef,
    evidenceId: input.evidenceId,
    createdAt: new Date().toISOString(),
  };
  const published = publishCompletionRecord(fs, opsDir, completion);
  if (published.kind === 'durable') {
    return { kind: 'completed', evidenceId: `completion:${completionPath}` };
  }
  if (published.kind === 'existing_same') {
    return acceptExistingCompletion(completion, fs, completionPath, input);
  }
  if (published.stage === 'publish' && published.visible) {
    const winner = readOperationRecord(fs, completionPath);
    if (winner.kind === 'ok' && winner.record.kind === 'completion'
      && winner.record.requestId === input.authority.requestId
      && winner.record.sequence === input.authority.sequence
      && winner.record.epoch === input.authority.epoch
      && winner.record.actorRef === input.actorRef
      && winner.record.evidenceId === input.evidenceId) {
      return acceptExistingCompletion(winner.record, fs, completionPath, input);
    }
    return { kind: 'lost', evidenceId: `completion:${completionPath}` };
  }
  return { kind: 'blocked', stage: published.stage, cause: published.cause };
}

/**
 * Phase 2280 E03: only a durability-confirmed completion unlocks the next
 * sequence. The original bytes are re-used; a visible-but-unsynced record stays
 * blocked with its original error until a later confirmation succeeds.
 */
function acceptExistingCompletion(
  record: OperationCompletionRecord,
  fs: FileSystem,
  completionPath: string,
  input: CompleteOperationInput,
): CompleteOperationResult {
  const sameActor = input.isSameActor !== undefined
    ? input.isSameActor(record.actorRef)
    : record.actorRef === input.actorRef;
  if (record.requestId !== input.authority.requestId
    || record.sequence !== input.authority.sequence
    || record.epoch !== input.authority.epoch
    || !sameActor
    || record.evidenceId !== input.evidenceId) {
    return { kind: 'lost', evidenceId: `completion:${completionPath}` };
  }
  const durable = confirmOperationRecordDurable(fs, completionPath);
  if (durable.kind !== 'durable') {
    return {
      kind: 'blocked',
      stage: durable.stage === 'sync' ? 'sync' : 'prepare',
      cause: durable.cause,
    };
  }
  return { kind: 'completed', evidenceId: `completion:${completionPath}` };
}

export interface TakeoverOperationInput {
  readonly requestId: string;
  readonly sequence: number;
  readonly actorRef: string;
  readonly previousActor: GoneEvidence;
}

export type TakeoverOperationResult =
  | { readonly kind: 'taken_over'; readonly authority: OperationAuthority; readonly evidenceId: string }
  | { readonly kind: 'lost'; readonly evidenceId: string }
  | {
      readonly kind: 'blocked';
      readonly stage: 'prepare' | 'publish' | 'sync';
      readonly cause: unknown;
    };

/**
 * Claim the next epoch after the current holder is proven gone. The input type
 * admits only gone evidence; alive or unknown observations cannot express a
 * takeover at all.
 */
export function takeoverOperation(
  fs: FileSystem, opsDir: string, input: TakeoverOperationInput,
): TakeoverOperationResult {
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) {
    return { kind: 'blocked', stage: 'prepare', cause: new OperationAuthorityInputError('sequence must be positive') };
  }
  if (input.actorRef.length === 0 || input.previousActor.evidenceId.length === 0) {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityInputError('actorRef and gone evidence are required'),
    };
  }
  if ((input.previousActor.kind as string) !== 'gone') {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityInputError('only a gone holder can be replaced'),
    };
  }
  const snapshot = readAuthoritySnapshot(fs, opsDir, input.sequence);
  if (snapshot.kind === 'none') {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityStateError(
        `missing-claim:${getOperationClaimPath(opsDir, input.sequence)}`,
        'takeover requires an existing claim',
      ),
    };
  }
  if (snapshot.kind === 'unknown') {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityStateError(snapshot.evidenceId, 'takeover base is unknown'),
    };
  }
  const completionPath = getOperationCompletionPath(opsDir, input.sequence);
  const completionRead = readOperationRecord(fs, completionPath);
  if (completionRead.kind === 'malformed') {
    return { kind: 'blocked', stage: 'prepare', cause: completionRead.cause };
  }
  if (completionRead.kind !== 'none') {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityStateError(
        `completed-operation:${completionPath}`,
        'a completed sequence cannot be taken over',
      ),
    };
  }
  if (snapshot.requestId !== input.requestId) {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityInputError('takeover request does not match the claim'),
    };
  }
  if (!sameProcessRefIdentity(input.previousActor.actorRef, snapshot.actorRef)) {
    return {
      kind: 'blocked', stage: 'prepare',
      cause: new OperationAuthorityInputError('gone evidence does not name the current holder'),
    };
  }

  const takeover: OperationTakeoverRecord = {
    version: 1,
    kind: 'takeover',
    requestId: input.requestId,
    sequence: input.sequence,
    epoch: snapshot.epoch + 1,
    actorRef: input.actorRef,
    previousActorRef: snapshot.actorRef,
    goneEvidenceId: input.previousActor.evidenceId,
    previousClaimDigest: snapshot.digest,
    createdAt: new Date().toISOString(),
  };
  const published = publishTakeoverRecord(fs, opsDir, takeover);
  const takeoverPath = getOperationTakeoverPath(opsDir, input.sequence, takeover.epoch);
  if (published.kind === 'durable') {
    return {
      kind: 'taken_over',
      authority: { requestId: input.requestId, sequence: input.sequence, epoch: takeover.epoch },
      evidenceId: `takeover:${takeoverPath}`,
    };
  }
  if (published.kind === 'existing_same') {
    return confirmTakeover(fs, takeoverPath, input, takeover.epoch);
  }
  if (published.stage === 'publish' && published.visible) {
    const existing = readOperationRecord(fs, takeoverPath);
    if (existing.kind === 'ok' && existing.record.kind === 'takeover'
      && existing.record.actorRef === input.actorRef
      && existing.record.previousActorRef === input.previousActor.actorRef
      && existing.record.goneEvidenceId === input.previousActor.evidenceId
      && existing.record.previousClaimDigest === snapshot.digest) {
      return confirmTakeover(fs, takeoverPath, input, takeover.epoch);
    }
    return { kind: 'lost', evidenceId: `takeover:${takeoverPath}` };
  }
  return { kind: 'blocked', stage: published.stage, cause: published.cause };
}

function confirmTakeover(
  fs: FileSystem,
  takeoverPath: string,
  input: TakeoverOperationInput,
  epoch: number,
): TakeoverOperationResult {
  const durable = confirmOperationRecordDurable(fs, takeoverPath);
  if (durable.kind !== 'durable') {
    return {
      kind: 'blocked',
      stage: durable.stage === 'sync' ? 'sync' : 'prepare',
      cause: durable.cause,
    };
  }
  return {
    kind: 'taken_over',
    authority: { requestId: input.requestId, sequence: input.sequence, epoch },
    evidenceId: `takeover:${takeoverPath}`,
  };
}
