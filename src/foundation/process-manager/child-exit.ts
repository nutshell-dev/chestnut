/**
 * @module L2a.ProcessManager.ChildExit
 *
 * Immutable child exit input (phase 2280 B04). A stopping child publishes its
 * own exit fact without taking the operation authority, so a terminator waiting
 * for technical gone never deadlocks against a child waiting for that same
 * authority. The fact is evidence only: retirement still requires the technical
 * gone observation by the owner that holds the lifecycle transaction.
 */
import { isFileNotFound, hostPath } from '../fs/index.js';
import type { ProcessRef } from '../process-exec/index.js';
import { childIdentityDigest } from './child-admission.js';
import { getExitsDir } from './paths.js';
import type { DaemonDir, ProcessManagerContext } from './types.js';

const CHILD_EXIT_VERSION = 1;
const CHILD_EXIT_KIND = 'child_exit';
const EXIT_FILE_PATTERN = /^(?:[0-9a-f]{64})\.json$/;

export interface ChildExitFact {
  readonly generationId: string;
  readonly processRef: ProcessRef;
  readonly cause: string;
  readonly requestedAt: string;
  readonly unfinishedEvidenceIds: readonly string[];
}

interface ChildExitRecord extends ChildExitFact {
  readonly version: typeof CHILD_EXIT_VERSION;
  readonly kind: typeof CHILD_EXIT_KIND;
  readonly daemonDir: string;
  readonly identityDigest: string;
  readonly createdAt: string;
}

export type ChildExitOutcome =
  | {
      readonly kind: 'published';
      readonly generationId: string;
      readonly identityDigest: string;
      readonly evidenceId: string;
    }
  | {
      readonly kind: 'blocked';
      readonly stage: 'conflict' | 'exit_write' | 'exit_sync';
      readonly evidenceId: string;
      readonly cause?: unknown;
    };

export type ChildExitRead =
  | { readonly kind: 'ok'; readonly facts: readonly ChildExitRecord[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed'; readonly path: string; readonly cause: unknown };

export function getGenerationExitsDir(daemonDir: DaemonDir, generationId: string): string {
  return hostPath.join(getExitsDir(daemonDir), generationId);
}

export function getChildExitPath(
  daemonDir: DaemonDir, generationId: string, identityDigest: string,
): string {
  return hostPath.join(getGenerationExitsDir(daemonDir, generationId), `${identityDigest}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeExit(content: string): ChildExitRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // silent: a damaged exit record is reported as an unreadable input fact.
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.version !== CHILD_EXIT_VERSION || parsed.kind !== CHILD_EXIT_KIND
    || typeof parsed.daemonDir !== 'string' || parsed.daemonDir.length === 0
    || typeof parsed.generationId !== 'string' || parsed.generationId.length === 0
    || typeof parsed.identityDigest !== 'string' || !EXIT_FILE_PATTERN.test(`${parsed.identityDigest}.json`)
    || typeof parsed.processRef !== 'string' || parsed.processRef.length === 0
    || typeof parsed.cause !== 'string' || parsed.cause.length === 0
    || typeof parsed.requestedAt !== 'string' || parsed.requestedAt.length === 0
    || !Array.isArray(parsed.unfinishedEvidenceIds)
    || !parsed.unfinishedEvidenceIds.every(item => typeof item === 'string')
    || typeof parsed.createdAt !== 'string' || parsed.createdAt.length === 0) {
    return undefined;
  }
  return parsed as unknown as ChildExitRecord;
}

function sameFact(left: ChildExitRecord, right: ChildExitFact, generationId: string): boolean {
  return left.generationId === generationId
    && left.processRef === right.processRef
    && left.cause === right.cause
    && left.unfinishedEvidenceIds.length === right.unfinishedEvidenceIds.length
    && left.unfinishedEvidenceIds.every((value, index) => value === right.unfinishedEvidenceIds[index]);
}

/**
 * Publish the child's own exit fact. This never consults claims, never waits on
 * another operation and never changes a generation directory.
 */
export async function publishChildExit(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  fact: ChildExitFact,
): Promise<ChildExitOutcome> {
  const identityDigest = childIdentityDigest(fact.processRef);
  const exitPath = getChildExitPath(daemonDir, fact.generationId, identityDigest);
  const record: ChildExitRecord = {
    version: CHILD_EXIT_VERSION,
    kind: CHILD_EXIT_KIND,
    daemonDir,
    generationId: fact.generationId,
    identityDigest,
    processRef: fact.processRef,
    cause: fact.cause,
    requestedAt: fact.requestedAt,
    unfinishedEvidenceIds: [...fact.unfinishedEvidenceIds],
    createdAt: new Date().toISOString(),
  };

  const existingContent = readContent(ctx, exitPath);
  if (existingContent.kind === 'ok') {
    const existing = decodeExit(existingContent.content);
    if (existing !== undefined && sameFact(existing, fact, fact.generationId)) {
      try {
        ctx.fs.syncSync(hostPath.dirname(exitPath));
      } catch (error) {
        // silent: a visible exit whose directory sync fails stays unconfirmed.
        return {
          kind: 'blocked', stage: 'exit_sync',
          evidenceId: `exit_not_durable:${exitPath}`,
          cause: error,
        };
      }
      return {
        kind: 'published', generationId: fact.generationId, identityDigest,
        evidenceId: `exit:${exitPath}`,
      };
    }
    return {
      kind: 'blocked', stage: 'conflict',
      evidenceId: `exit_conflict:${exitPath}`,
      cause: existing === undefined ? 'exit_shape_mismatch' : 'exit_fact_mismatch',
    };
  }
  if (existingContent.kind === 'malformed') {
    return {
      kind: 'blocked', stage: 'conflict',
      evidenceId: `exit_conflict:${exitPath}`,
      cause: existingContent.cause,
    };
  }

  try {
    ctx.fs.ensureDirSync(hostPath.dirname(exitPath));
    ctx.fs.writeExclusiveSync(exitPath, JSON.stringify(record, null, 2));
  } catch (error) {
    // silent: the write failure is delivered as a typed blocked outcome.
    return {
      kind: 'blocked', stage: 'exit_write',
      evidenceId: `exit_write_failed:${exitPath}`,
      cause: error,
    };
  }
  try {
    ctx.fs.syncSync(hostPath.dirname(exitPath));
  } catch (error) {
    // silent: a visible exit whose directory sync fails is never reported published.
    return {
      kind: 'blocked', stage: 'exit_sync',
      evidenceId: `exit_not_durable:${exitPath}`,
      cause: error,
    };
  }
  return {
    kind: 'published', generationId: fact.generationId, identityDigest,
    evidenceId: `exit:${exitPath}`,
  };
}

function readContent(
  ctx: ProcessManagerContext, filePath: string,
): { kind: 'ok'; content: string } | { kind: 'none' } | { kind: 'malformed'; cause: unknown } {
  try {
    return { kind: 'ok', content: ctx.fs.readSync(filePath) };
  } catch (error) {
    // silent: a missing exit file is a typed none outcome; other read failures are malformed.
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'malformed', cause: error };
  }
}

/**
 * Read all exit facts for an exact generation. A malformed fact is surfaced;
 * the caller must not turn it into a gone observation.
 */
export function readChildExits(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  generationId: string,
): ChildExitRead {
  const dir = getGenerationExitsDir(daemonDir, generationId);
  let entries;
  try {
    entries = ctx.fs.listSync(dir, { includeDirs: false });
  } catch (error) {
    // silent: no exit directory means no exit fact has been published.
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'malformed', path: dir, cause: error };
  }
  const facts: ChildExitRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile || !EXIT_FILE_PATTERN.test(entry.name)) {
      return { kind: 'malformed', path: hostPath.join(dir, entry.name), cause: 'unexpected_exit_entry' };
    }
    const filePath = hostPath.join(dir, entry.name);
    const content = readContent(ctx, filePath);
    if (content.kind !== 'ok') {
      return {
        kind: 'malformed', path: filePath,
        cause: content.kind === 'malformed' ? content.cause : 'exit_disappeared',
      };
    }
    const record = decodeExit(content.content);
    if (record === undefined || record.generationId !== generationId) {
      return { kind: 'malformed', path: filePath, cause: 'exit_shape_or_generation_mismatch' };
    }
    facts.push(record);
  }
  return facts.length === 0 ? { kind: 'none' } : { kind: 'ok', facts };
}
