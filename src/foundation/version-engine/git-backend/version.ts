import { VersionEngineError } from '../errors.js';
import type {
  AppendVersionResult,
  VersionId,
  VersionRecord,
} from '../types.js';
import { assertPositiveIntegerOrUndefined, assertValidSlotName } from '../validation.js';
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

const LOG_FORMAT = '%H%x1e%T%x1e%P%x1e%B%x1d';

interface VersionCommitEnvelope {
  readonly v: 1;
  readonly summary: string;
  readonly metadata: string | null;
  readonly createdAt: string;
}

function parseLogRecords(stdout: string, stage: string): VersionRecord[] {
  const out: VersionRecord[] = [];
  for (const rawSegment of stdout.split('\x1d')) {
    if (rawSegment.trim().length === 0) continue;
    const parts = rawSegment.split('\x1e');
    if (parts.length < 4) {
      throw new VersionEngineError('engine_failure', 'Malformed version commit record', {
        stage,
        outcome: 'not_applied',
      });
    }
    const id = parts[0].trim();
    const tree = parts[1].trim();
    const parentsRaw = parts[2].trim();
    const body = parts.slice(3).join('\x1e');
    let envelope: unknown;
    try {
      envelope = JSON.parse(body);
    } catch (cause) {
      throw new VersionEngineError('engine_failure', 'Version commit metadata is not valid JSON', {
        stage,
        outcome: 'not_applied',
        cause,
      });
    }
    if (
      typeof envelope !== 'object' || envelope === null
      || (envelope as VersionCommitEnvelope).v !== 1
      || typeof (envelope as VersionCommitEnvelope).summary !== 'string'
      || !(
        (envelope as VersionCommitEnvelope).metadata === null
        || typeof (envelope as VersionCommitEnvelope).metadata === 'string'
      )
      || typeof (envelope as VersionCommitEnvelope).createdAt !== 'string'
    ) {
      throw new VersionEngineError('engine_failure', 'Version commit envelope schema mismatch', {
        stage,
        outcome: 'not_applied',
      });
    }
    const env = envelope as VersionCommitEnvelope;
    const firstParent = parentsRaw.length === 0 ? null : parentsRaw.split(/\s+/)[0];
    out.push({
      id: id as VersionId,
      tree: tree as VersionRecord['tree'],
      parent: firstParent === null ? null : (firstParent as VersionId),
      summary: env.summary,
      metadata: env.metadata,
      createdAt: env.createdAt,
    });
  }
  return out;
}

async function hasHeadRef(ctx: GitBackendContext, stage: string): Promise<boolean> {
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['rev-parse', '--verify', '--quiet', HEAD_REF],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  return res.ok && res.stdout.trim().length > 0;
}

export async function readLatestVersion(ctx: GitBackendContext): Promise<VersionRecord | null> {
  const stage = 'read_latest';
  if (!(await hasHeadRef(ctx, stage))) return null;
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['log', '-n', '1', '--encoding=UTF-8', `--format=${LOG_FORMAT}`, HEAD_REF],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!res.ok) {
    throw new VersionEngineError('engine_failure', 'Failed to read latest version', {
      stage,
      outcome: 'not_applied',
      cause: res.error,
    });
  }
  return parseLogRecords(res.stdout, stage)[0] ?? null;
}

export async function getVersionRecord(
  ctx: GitBackendContext,
  id: VersionId,
): Promise<VersionRecord | null> {
  const stage = 'get_version';
  if (typeof id !== 'string' || !OID_RE.test(id)) return null;
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['log', '-n', '1', '--encoding=UTF-8', `--format=${LOG_FORMAT}`, id],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!res.ok) return null;
  const record = parseLogRecords(res.stdout, stage)[0] ?? null;
  return record !== null && record.id === id ? record : null;
}

export async function listVersionRecords(
  ctx: GitBackendContext,
  input?: { readonly limit?: number },
): Promise<readonly VersionRecord[]> {
  const stage = 'list_versions';
  assertPositiveIntegerOrUndefined(input?.limit, 'limit', stage);
  if (!(await hasHeadRef(ctx, stage))) return [];
  const limitArgs = input?.limit !== undefined ? ['-n', String(input.limit)] : [];
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['log', ...limitArgs, '--encoding=UTF-8', `--format=${LOG_FORMAT}`, HEAD_REF],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!res.ok) {
    throw new VersionEngineError('engine_failure', 'Failed to list version history', {
      stage,
      outcome: 'not_applied',
      cause: res.error,
    });
  }
  return parseLogRecords(res.stdout, stage);
}

export async function appendVersionRecord(
  ctx: GitBackendContext,
  input: {
    readonly expected: VersionId | null;
    readonly tree: string;
    readonly summary: string;
    readonly metadata?: string | null;
    readonly slotGuards?: readonly { readonly slot: string; readonly expectedRevision: string | null }[];
  },
): Promise<AppendVersionResult> {
  const stage = 'append_version';
  if (typeof input.summary !== 'string') {
    throw new VersionEngineError('invalid_input', 'summary must be a string', {
      stage,
      outcome: 'not_applied',
    });
  }
  const metadata = input.metadata ?? null;
  if (metadata !== null && typeof metadata !== 'string') {
    throw new VersionEngineError('invalid_input', 'metadata must be a string or null', {
      stage,
      outcome: 'not_applied',
    });
  }
  if (input.expected !== null && (typeof input.expected !== 'string' || !OID_RE.test(input.expected))) {
    throw new VersionEngineError('unknown_id', 'Expected version identifier is not a valid version id', {
      stage,
      outcome: 'not_applied',
    });
  }

  await assertTreeObject(ctx, input.tree, stage);

  if (input.expected !== null) {
    const parentType = await runGit({
      cwd: ctx.storeDir,
      gitDir: ctx.repoGitDir,
      args: ['cat-file', '-t', input.expected],
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!parentType.ok || parentType.stdout.trim() !== 'commit') {
      throw new VersionEngineError('unknown_id', 'Expected parent version does not exist', {
        stage,
        outcome: 'not_applied',
      });
    }
  }

  const guardsByRef = new Map<string, string | null>();
  let guardsConflict = false;
  for (const guard of input.slotGuards ?? []) {
    assertValidSlotName(guard.slot, stage);
    const ref = slotRefForName(guard.slot);
    if (guardsByRef.has(ref) && guardsByRef.get(ref) !== guard.expectedRevision) {
      guardsConflict = true;
    }
    guardsByRef.set(ref, guard.expectedRevision);
    if (guard.expectedRevision !== null && !OID_RE.test(guard.expectedRevision)) {
      guardsConflict = true;
    }
  }

  if (guardsConflict) {
    const latest = await readLatestVersion(ctx);
    return { kind: 'mismatch', current: latest?.id ?? null };
  }

  const createdAt = new Date().toISOString();
  const envelope: VersionCommitEnvelope = {
    v: 1,
    summary: input.summary,
    metadata,
    createdAt,
  };

  const commitArgs = ['commit-tree', input.tree, ...(input.expected !== null ? ['-p', input.expected] : [])];
  const commitRes = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: commitArgs,
    stdin: JSON.stringify(envelope),
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!commitRes.ok || commitRes.stdout.trim().length === 0) {
    throw new VersionEngineError('engine_failure', 'Version commit object creation failed before ref update', {
      stage,
      outcome: 'not_applied',
      cause: commitRes.ok ? undefined : commitRes.error,
    });
  }
  const newCommitOid = commitRes.stdout.trim();

  const scriptLines = ['start'];
  for (const [ref, expectedRevision] of guardsByRef) {
    scriptLines.push(`verify ${ref} ${expectedRevision ?? ZERO_OID}`);
  }
  scriptLines.push(
    `update ${HEAD_REF} ${newCommitOid} ${input.expected ?? ZERO_OID}`,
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
    confirmStoreDurability(ctx, stage, newCommitOid);
    return {
      kind: 'applied',
      version: {
        id: newCommitOid as VersionId,
        tree: input.tree as VersionRecord['tree'],
        parent: input.expected,
        summary: input.summary,
        metadata,
        createdAt,
      },
    };
  }

  const detail = failureText(txn);
  if (isRefLockContention(detail)) return { kind: 'busy' };
  if (isRefExpectedMismatch(detail)) {
    const latest = await readLatestVersion(ctx);
    return { kind: 'mismatch', current: latest?.id ?? null };
  }

  throw new VersionEngineError('engine_failure', 'Version ref update was interrupted or failed', {
    stage,
    outcome: 'unknown',
    cause: txn.error,
  });
}
