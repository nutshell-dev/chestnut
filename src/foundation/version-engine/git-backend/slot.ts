import { VersionEngineError } from '../errors.js';
import type {
  SlotCasResult,
  SlotRecord,
  TreeId,
} from '../types.js';
import { assertValidSlotName } from '../validation.js';
import {
  confirmStoreDurability,
  failureText,
  HEAD_REF,
  isRefExpectedMismatch,
  isRefLockContention,
  OID_RE,
  runGit,
  slotRefForName,
  ZERO_OID,
} from './exec.js';
import type { GitBackendContext } from './exec.js';
import { assertTreeObject } from './tree.js';

const SLOT_BLOB_PATH = 'slot.json';

interface SlotEnvelope {
  readonly v: 1;
  readonly slot: string;
  readonly payloadBase64: string;
  readonly retainedTrees: readonly string[];
}

export async function readSlotRecord(
  ctx: GitBackendContext,
  slot: string,
  stage = 'read_slot',
): Promise<SlotRecord | null> {
  assertValidSlotName(slot, stage);
  const ref = slotRefForName(slot);
  const rev = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['rev-parse', '--verify', '--quiet', ref],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!rev.ok || rev.stdout.trim().length === 0) return null;
  const revision = rev.stdout.trim();

  const blob = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['cat-file', 'blob', `${revision}:${SLOT_BLOB_PATH}`],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!blob.ok) {
    throw new VersionEngineError('engine_failure', 'Failed to read slot payload object', {
      stage,
      outcome: 'not_applied',
      cause: blob.error,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(blob.stdout);
  } catch (cause) {
    throw new VersionEngineError('engine_failure', 'Slot record payload envelope is corrupt', {
      stage,
      outcome: 'not_applied',
      cause,
    });
  }
  if (
    typeof parsed !== 'object' || parsed === null
    || (parsed as SlotEnvelope).v !== 1
    || typeof (parsed as SlotEnvelope).payloadBase64 !== 'string'
    || !Array.isArray((parsed as SlotEnvelope).retainedTrees)
  ) {
    throw new VersionEngineError('engine_failure', 'Slot record schema mismatch', {
      stage,
      outcome: 'not_applied',
    });
  }
  const env = parsed as SlotEnvelope;
  const bytes = Buffer.from(env.payloadBase64, 'base64');
  return {
    revision,
    payload: new Uint8Array(bytes),
    retainedTrees: env.retainedTrees.map(t => t as TreeId),
  };
}

export async function compareAndSwapSlotRecord(
  ctx: GitBackendContext,
  input: {
    readonly slot: string;
    readonly expectedRevision: string | null;
    readonly nextPayload: Uint8Array;
    readonly retainTrees?: readonly TreeId[];
    readonly guardLatestVersion?: string | null;
  },
): Promise<SlotCasResult> {
  const stage = 'compare_and_swap_slot';
  assertValidSlotName(input.slot, stage);
  if (input.expectedRevision !== null && typeof input.expectedRevision !== 'string') {
    throw new VersionEngineError('invalid_input', 'expectedRevision must be a string or null', {
      stage,
      outcome: 'not_applied',
    });
  }
  if (!(input.nextPayload instanceof Uint8Array)) {
    throw new VersionEngineError('invalid_input', 'nextPayload must be a Uint8Array', {
      stage,
      outcome: 'not_applied',
    });
  }
  if (
    input.guardLatestVersion !== undefined
    && input.guardLatestVersion !== null
    && typeof input.guardLatestVersion !== 'string'
  ) {
    throw new VersionEngineError('invalid_input', 'guardLatestVersion must be a string or null', {
      stage,
      outcome: 'not_applied',
    });
  }

  const retainTrees = Array.from(new Set(input.retainTrees ?? []));
  for (const tree of retainTrees) {
    await assertTreeObject(ctx, tree, stage);
  }

  // Non-hex tokens can never equal an engine-generated hex revision/commit id; short-circuit mismatch.
  const expectedRevUnmatchable = input.expectedRevision !== null && !OID_RE.test(input.expectedRevision);
  const guardHeadUnmatchable = input.guardLatestVersion !== undefined
    && input.guardLatestVersion !== null
    && !OID_RE.test(input.guardLatestVersion);
  if (expectedRevUnmatchable || guardHeadUnmatchable) {
    return { kind: 'mismatch', current: await readSlotRecord(ctx, input.slot, stage) };
  }

  const envelope: SlotEnvelope = {
    v: 1,
    slot: input.slot,
    payloadBase64: Buffer.from(input.nextPayload).toString('base64'),
    retainedTrees: retainTrees,
  };

  const blobRes = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['hash-object', '-w', '--stdin'],
    stdin: JSON.stringify(envelope),
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!blobRes.ok || blobRes.stdout.trim().length === 0) {
    throw new VersionEngineError('engine_failure', 'Slot payload object write failed before ref update', {
      stage,
      outcome: 'not_applied',
      cause: blobRes.ok ? undefined : blobRes.error,
    });
  }
  const payloadBlobOid = blobRes.stdout.trim();

  const treeRes = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['mktree'],
    stdin: `100644 blob ${payloadBlobOid}\t${SLOT_BLOB_PATH}\n`,
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!treeRes.ok || treeRes.stdout.trim().length === 0) {
    throw new VersionEngineError('engine_failure', 'Slot tree object creation failed before ref update', {
      stage,
      outcome: 'not_applied',
      cause: treeRes.ok ? undefined : treeRes.error,
    });
  }
  const slotTreeOid = treeRes.stdout.trim();

  // Anchor commits keep every retained tree reachable from the slot commit's parent list.
  const anchorOids: string[] = [];
  for (const retainTree of retainTrees) {
    const anchor = await runGit({
      cwd: ctx.storeDir,
      gitDir: ctx.repoGitDir,
      args: ['commit-tree', retainTree],
      stdin: 've-retain\n',
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!anchor.ok || anchor.stdout.trim().length === 0) {
      throw new VersionEngineError('engine_failure', 'Retained tree anchor creation failed before ref update', {
        stage,
        outcome: 'not_applied',
        cause: anchor.ok ? undefined : anchor.error,
      });
    }
    anchorOids.push(anchor.stdout.trim());
  }

  const slotCommitArgs = [
    'commit-tree',
    slotTreeOid,
    ...anchorOids.flatMap(anchor => ['-p', anchor]),
  ];
  const slotCommitRes = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: slotCommitArgs,
    stdin: 've-slot\n',
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!slotCommitRes.ok || slotCommitRes.stdout.trim().length === 0) {
    throw new VersionEngineError('engine_failure', 'Slot commit creation failed before ref update', {
      stage,
      outcome: 'not_applied',
      cause: slotCommitRes.ok ? undefined : slotCommitRes.error,
    });
  }
  const newSlotCommitOid = slotCommitRes.stdout.trim();

  const ref = slotRefForName(input.slot);
  const scriptLines = ['start'];
  if (input.guardLatestVersion !== undefined) {
    scriptLines.push(`verify ${HEAD_REF} ${input.guardLatestVersion ?? ZERO_OID}`);
  }
  scriptLines.push(
    `update ${ref} ${newSlotCommitOid} ${input.expectedRevision ?? ZERO_OID}`,
    'prepare',
    'commit',
    '',
  );

  const txn = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['update-ref', '--stdin'],
    stdin: scriptLines.join('\n'),
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });

  if (txn.ok) {
    confirmStoreDurability(ctx, stage, newSlotCommitOid);
    return { kind: 'applied', revision: newSlotCommitOid };
  }

  const detail = failureText(txn);
  if (isRefLockContention(detail)) return { kind: 'busy' };
  if (isRefExpectedMismatch(detail)) {
    return { kind: 'mismatch', current: await readSlotRecord(ctx, input.slot, stage) };
  }

  throw new VersionEngineError('engine_failure', 'Slot ref update was interrupted or failed', {
    stage,
    outcome: 'unknown',
    cause: txn.error,
  });
}
