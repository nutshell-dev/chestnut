/**
 * Test-run process action evidence.
 *
 * Every process action performed on test-owned fixtures is appended to a
 * run-scoped ledger. Successful and failed runs both archive the ledgers plus
 * the source/dist identity into an independent `test-evidence/<run-id>/`
 * directory; the run root is only removable after that archive is durable.
 * The sentinel ledger is deliberately separate from any product matcher: a
 * fixture observes signals delivered to its own process and records them.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspectRetention } from './resource-retention.js';

export const RUN_MANIFEST_FILE = 'manifest.json';
export const PROCESS_ACTION_LEDGER = 'process-actions.jsonl';
export const SENTINEL_LEDGER = 'process-sentinel-observations.jsonl';
export const EVIDENCE_METADATA = 'metadata.json';

const EVIDENCE_VERSION = 1;
const RETENTION_LEDGER = 'test-resource-failures.jsonl';
const GIT_TIMEOUT_MS = 5_000;
const SHA256_PREFIX = 'sha256:';

export interface TestRunIdentity {
  readonly invocationId: string;
  readonly pid: number;
  readonly worktree: string;
  readonly startedAt: string;
  readonly runRoot: string;
}

export type ActionTarget =
  | { readonly kind: 'process'; readonly processRef: string; readonly pid?: number }
  | { readonly kind: 'workspace'; readonly root: string }
  | { readonly kind: 'sentinel'; readonly sentinelId: string; readonly processRef: string };

export interface ProcessActionFact {
  readonly version: 1;
  readonly recordedAt: string;
  readonly runId: string;
  readonly action: string;
  readonly target: ActionTarget;
  readonly outcome: string;
  readonly error?: { readonly name: string; readonly message: string; readonly code?: string };
  readonly evidence?: unknown;
}

export interface SentinelSignalFact {
  readonly signal: string;
  readonly approved: boolean;
  readonly source?: string;
}

export interface SentinelObservationFact {
  readonly version: 1;
  readonly recordedAt: string;
  readonly runId: string;
  readonly sentinelId: string;
  readonly processRef: string;
  readonly heartbeatSequence: number;
  readonly signals: readonly SentinelSignalFact[];
}

export type SourceIdentity =
  | { readonly kind: 'known'; readonly commit: string; readonly dirty: boolean; readonly changedPaths: number }
  | { readonly kind: 'unknown'; readonly reason: string };

export type DistIdentity =
  | { readonly kind: 'known'; readonly sha256: string; readonly size: number; readonly mtime: string }
  | { readonly kind: 'unknown'; readonly reason: string };

export type EvidenceArchive =
  | { readonly kind: 'durable'; readonly archiveDir: string }
  | { readonly kind: 'not_applicable' }
  | { readonly kind: 'blocked'; readonly stage: 'write' | 'sync'; readonly error: unknown };

export interface ArchiveOptions {
  readonly evidenceRoot?: string;
}

function describeError(error: unknown): { name: string; message: string; code?: string } {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      name: error.name,
      message: error.message,
      ...(typeof code === 'string' ? { code } : {}),
    };
  }
  return { name: 'NonError', message: String(error) };
}

function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeDurableFile(target: string, content: string): void {
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, 'w');
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    fd = undefined;
    try {
      fs.unlinkSync(temp);
    } catch {
      // silent: the primary write failure is rethrown; a missing temp is harmless.
    }
    throw error;
  }
  fs.closeSync(fd);
  fs.renameSync(temp, target);
  syncDirectory(path.dirname(target));
}

function appendLedgerLine(runRoot: string, fileName: string, value: unknown): void {
  const target = path.join(runRoot, fileName);
  const existed = fs.existsSync(target);
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  const fd = fs.openSync(target, 'a');
  try {
    const written = fs.writeSync(fd, bytes, 0, bytes.length, null);
    if (written !== bytes.length) {
      throw new Error(`Short evidence append to ${target}: expected ${bytes.length} bytes, wrote ${written}`);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!existed) syncDirectory(runRoot);
}

export function readRunIdentity(runRoot = process.env.CHESTNUT_RUN_ROOT): TestRunIdentity | undefined {
  if (runRoot === undefined || runRoot.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(runRoot, RUN_MANIFEST_FILE), 'utf8')) as unknown;
  } catch {
    // silent: a missing or unreadable manifest means the caller is not inside a tracked vitest run.
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.invocationId !== 'string' || record.invocationId.length === 0
    || typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid)
    || typeof record.worktree !== 'string' || record.worktree.length === 0
    || typeof record.startedAt !== 'string' || record.startedAt.length === 0
    || typeof record.runRoot !== 'string' || record.runRoot.length === 0) {
    return undefined;
  }
  return {
    invocationId: record.invocationId,
    pid: record.pid,
    worktree: record.worktree,
    startedAt: record.startedAt,
    runRoot: record.runRoot,
  };
}

export function recordProcessAction(
  identity: TestRunIdentity,
  action: {
    readonly action: string;
    readonly target: ActionTarget;
    readonly outcome: string;
    readonly error?: unknown;
    readonly evidence?: unknown;
  },
): void {
  const fact: ProcessActionFact = {
    version: EVIDENCE_VERSION,
    recordedAt: new Date().toISOString(),
    runId: identity.invocationId,
    action: action.action,
    target: action.target,
    outcome: action.outcome,
    ...(action.error !== undefined ? { error: describeError(action.error) } : {}),
    ...(action.evidence !== undefined ? { evidence: action.evidence } : {}),
  };
  appendLedgerLine(identity.runRoot, PROCESS_ACTION_LEDGER, fact);
}

export function recordSentinelObservation(
  identity: TestRunIdentity,
  observation: Omit<SentinelObservationFact, 'version' | 'recordedAt' | 'runId'>,
): void {
  appendLedgerLine(identity.runRoot, SENTINEL_LEDGER, {
    version: EVIDENCE_VERSION,
    recordedAt: new Date().toISOString(),
    runId: identity.invocationId,
    ...observation,
  });
}

export function unauthorizedSentinelSignals(
  observation: Pick<SentinelObservationFact, 'signals'>,
): readonly SentinelSignalFact[] {
  return observation.signals.filter(signal => !signal.approved);
}

export function assertNoUnauthorizedSentinelSignals(
  observation: Pick<SentinelObservationFact, 'sentinelId' | 'processRef' | 'signals'>,
): void {
  const unauthorized = unauthorizedSentinelSignals(observation);
  if (unauthorized.length === 0) return;
  throw new Error(
    `Sentinel ${observation.sentinelId} (${observation.processRef}) received unauthorized signals: ` +
    unauthorized.map(signal => `${signal.signal}${signal.source === undefined ? '' : ` from ${signal.source}`}`).join(', '),
  );
}

export function readSourceIdentity(worktree: string): SourceIdentity {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: worktree,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: worktree,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
    }).trim();
    const changedPaths = status.length === 0 ? 0 : status.split('\n').length;
    return { kind: 'known', commit, dirty: changedPaths > 0, changedPaths };
  } catch (error) {
    return { kind: 'unknown', reason: describeError(error).message };
  }
}

export function readDistIdentity(worktree: string): DistIdentity {
  const distCli = path.join(worktree, 'dist', 'cli.js');
  try {
    const bytes = fs.readFileSync(distCli);
    return {
      kind: 'known',
      sha256: `${SHA256_PREFIX}${createHash('sha256').update(bytes).digest('hex')}`,
      size: bytes.length,
      mtime: fs.statSync(distCli).mtime.toISOString(),
    };
  } catch (error) {
    return { kind: 'unknown', reason: describeError(error).message };
  }
}

function retentionSummary(runRoot: string): unknown {
  const decision = inspectRetention(runRoot);
  if (decision.kind === 'allow') return { kind: 'allow' };
  if (decision.kind === 'preserve') {
    return { kind: 'preserve', scopeIds: [...decision.scopeIds], reasons: [...decision.reasons] };
  }
  return { kind: 'indeterminate', error: describeError(decision.error).message };
}

function copyEvidenceFile(source: string, destination: string): void {
  fs.copyFileSync(source, destination);
  const fd = fs.openSync(destination, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function defaultEvidenceRoot(identity: TestRunIdentity): string {
  const configured = process.env.CHESTNUT_TEST_EVIDENCE_DIR;
  return configured !== undefined && configured.length > 0
    ? configured
    : path.join(identity.worktree, 'test-evidence');
}

/**
 * Copy the run ledgers to an independent evidence directory. Returns
 * `not_applicable` when the run produced no process actions or sentinel
 * observations. A blocked result means the caller must not remove the run root.
 */
export function archiveRunEvidence(
  identity: TestRunIdentity,
  options: ArchiveOptions = {},
): EvidenceArchive {
  const ledgers = [PROCESS_ACTION_LEDGER, SENTINEL_LEDGER];
  const present = ledgers.some(file => fs.existsSync(path.join(identity.runRoot, file)));
  if (!present) return { kind: 'not_applicable' };

  const archiveDir = path.join(
    options.evidenceRoot ?? defaultEvidenceRoot(identity),
    identity.invocationId,
  );
  let stage: 'write' | 'sync' = 'write';
  try {
    fs.mkdirSync(archiveDir, { recursive: true });
    const metadata = {
      version: EVIDENCE_VERSION,
      archivedAt: new Date().toISOString(),
      run: {
        invocationId: identity.invocationId,
        pid: identity.pid,
        worktree: identity.worktree,
        startedAt: identity.startedAt,
        runRoot: identity.runRoot,
      },
      source: readSourceIdentity(identity.worktree),
      dist: readDistIdentity(identity.worktree),
      retention: retentionSummary(identity.runRoot),
    };
    writeDurableFile(path.join(archiveDir, EVIDENCE_METADATA), JSON.stringify(metadata, null, 2));
    for (const file of [RUN_MANIFEST_FILE, RETENTION_LEDGER, ...ledgers]) {
      const source = path.join(identity.runRoot, file);
      if (fs.existsSync(source)) copyEvidenceFile(source, path.join(archiveDir, file));
    }
    stage = 'sync';
    syncDirectory(archiveDir);
    return { kind: 'durable', archiveDir };
  } catch (error) {
    return { kind: 'blocked', stage, error };
  }
}

/**
 * Archive, then invoke the caller's run-root removal. Removal is skipped for a
 * blocked archive so the only copy of the action facts stays available.
 */
export function finalizeRunRoot(
  identity: TestRunIdentity,
  remove: () => void,
  options: ArchiveOptions = {},
): EvidenceArchive {
  const archived = archiveRunEvidence(identity, options);
  if (archived.kind !== 'blocked') remove();
  return archived;
}
