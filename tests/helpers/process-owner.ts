/**
 * Shared helpers for owner-session lifecycle tests (phase 2280 E05).
 *
 * Tests assemble fixed L1 seams at construction and establish an explicit run
 * intent first; production entries never receive per-call adapters.
 */
import * as path from 'node:path';
import { vi } from 'vitest';
import { newUuid } from '../../src/foundation/node-utils/index.js';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/process-evidence.js';
import type {
  TerminationCheckpoint,
  TerminationStep,
} from '../../src/foundation/process-exec/index.js';
import { getResourceStatePath, getRunIntentPath } from '../../src/foundation/process-manager/paths.js';
import { requestRunMode, type RunMode } from '../../src/foundation/process-manager/run-intent.js';
import type { DaemonDir, ProcessManagerContext } from '../../src/foundation/process-manager/types.js';

function evidence(tag: string) {
  return encodeProcessEvidence(Date.now(), [{ operation: 'test', outcome: tag }]);
}

export function ownerProgress(checkpoint = 'owner-cp-1'): TerminationStep {
  return {
    kind: 'progress',
    checkpoint: checkpoint as TerminationCheckpoint,
    next: { kind: 'advance' },
    evidence: evidence(checkpoint),
  };
}

export function ownerComplete(
  outcome: 'gone' | 'still_alive',
  checkpoint = 'owner-cp-2',
): TerminationStep {
  return {
    kind: 'complete',
    checkpoint: checkpoint as TerminationCheckpoint,
    outcome,
    evidence: evidence(outcome),
  };
}

export function ownerBlocked(checkpoint = 'owner-cp-blocked'): TerminationStep {
  return {
    kind: 'blocked',
    checkpoint: checkpoint as TerminationCheckpoint,
    reason: 'identity_unverifiable',
    evidence: evidence('blocked'),
  };
}

export function ownerStepwise(outcome: 'gone' | 'still_alive' = 'gone') {
  return {
    begin: vi.fn(() => ownerProgress()),
    advance: vi.fn(async () => ownerComplete(outcome)),
    sleep: async () => {},
  };
}

/**
 * Establish the resource identity and a durable run intent before any mutation.
 * Returns the committed revision.
 */
export async function primeIntent(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  mode: RunMode = 'running',
): Promise<number> {
  if (!ctx.fs.existsSync(daemonDir)) ctx.fs.ensureDirSync(daemonDir);
  const receipt = await requestRunMode(ctx, daemonDir, mode);
  if (receipt.kind !== 'committed') {
    throw new Error(`intent prime failed: ${receipt.kind}:${receipt.evidenceId}`);
  }
  return receipt.intent.revision;
}

export function ownerCtx(
  base: Pick<ProcessManagerContext, 'fs' | 'audit'>,
  seams: Partial<Omit<ProcessManagerContext, 'fs' | 'audit' | 'isReady'>> = {},
): ProcessManagerContext {
  return { ...base, ...seams };
}

/**
 * Fixture convenience for legacy suites that materialize generations before the
 * resource bootstrap ran. Seeds the exact resource.json + run-intent.json that
 * production creates before any generation, without touching claim history.
 * Idempotent; returns the seeded revision.
 */
export function seedOwnerIntent(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  mode: RunMode = 'running',
  revision = 1,
): number {
  if (!ctx.fs.existsSync(daemonDir)) ctx.fs.ensureDirSync(daemonDir);
  const statusDir = path.dirname(getResourceStatePath(daemonDir));
  ctx.fs.ensureDirSync(statusDir);
  const canonical = ctx.fs.realpathSync(daemonDir);
  if (!ctx.fs.existsSync(getResourceStatePath(daemonDir))) {
    ctx.fs.writeAtomicSync(getResourceStatePath(daemonDir), JSON.stringify({
      version: 2,
      incarnationId: newUuid(),
      canonicalDaemonDir: canonical,
      createdAt: new Date().toISOString(),
      sourceEvidence: { fixture: 'seedOwnerIntent' },
    }, null, 2));
  }
  ctx.fs.writeAtomicSync(getRunIntentPath(daemonDir), JSON.stringify({
    schema_version: 1,
    kind: 'run_intent',
    revision,
    mode,
    request_id: `fixture-intent-${revision}`,
    target_generation_id: null,
    updated_at: new Date().toISOString(),
  }, null, 2));
  try {
    ctx.fs.syncSync(statusDir);
  } catch {
    // silent: fixture durability confirmation is best-effort in-memory/temp FS.
  }
  return revision;
}
