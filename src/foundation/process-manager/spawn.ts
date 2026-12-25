/**
 * @module L2a.ProcessManager.Spawn
 *
 * Phase 2280 E05: spawn is one owner action plus a post-handoff readiness wait.
 *
 * Pipeline:
 *   1. require an established running run intent (never invent a revision);
 *   2. orphan cleanup must reach a provable terminal state (fail-closed);
 *   3. the spawn action runs inside the resource claim session: durable
 *      spawning + prepared → OS spawn → PID/parent identity persisted; the
 *      session completes and releases authority before readiness is awaited;
 *   4. readiness is observed outside the session; a failed boot disposes the
 *      exact frozen generation through the same stepwise stop/retire actions.
 */
import { getCurrentProcessId } from '../process-exec/index.js';
import { formatErr, newUuid } from '../node-utils/index.js';
import { BOOT_DEADLINE_MS } from './constants.js';
import { awaitReadyConvergence } from './ready-convergence.js';
import { PROCESS_MANAGER_AUDIT_EVENTS } from './audit-events.js';
import { isReady as checkReady } from './ready.js';
import { runOrphanCleanup } from './orphan-cleanup.js';
import { captureProcessFactRef, observeProcessFact } from './process-facts.js';
import { inspectSpawning, inspectSpawningPid } from './generation.js';
import { inspectOperationChain } from './operation-session.js';
import { executeLifecycleAction, type LifecycleReceipt } from './lifecycle-actions.js';
import { readRunIntent } from './run-intent.js';
import {
  ProcessGenerationStateError,
  ProcessOrphanCleanupError,
  ProcessOwnedActionError,
  ProcessRunIntentNotRunningError,
  ProcessRunIntentUnknownError,
  ProcessSpawnConflictError,
} from './types.js';
import type { DaemonDir, ProcessManagerContext, SpawnOptions } from './types.js';

const SPAWN_ACTOR_SOURCE = 'pm-spawn';

function spawnOptionsPayload(
  options: SpawnOptions,
): { command: string; args: string[]; cwd?: string; logFile: string; env?: Record<string, string> } {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value !== undefined) env[key] = value;
  }
  return {
    command: options.command,
    args: [...options.args],
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    logFile: options.logFile,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

function captureActorRef(ctx: ProcessManagerContext): string {
  const captured = captureProcessFactRef(ctx, getCurrentProcessId());
  if (captured.kind !== 'captured') {
    throw new ProcessOwnedActionError('spawn', 'actor_ref_unavailable', captured);
  }
  return captured.value;
}

function conflictFromReceipt(
  receipt: LifecycleReceipt,
): { reason: 'spawn_in_progress' | 'active_owner' | 'commit_lost'; generationId: string } | undefined {
  if (receipt.evidenceId.startsWith('spawn_commit_lost:')) {
    return {
      reason: 'commit_lost',
      generationId: receipt.evidenceId.slice('spawn_commit_lost:'.length),
    };
  }
  if (receipt.evidenceId.startsWith('spawn_in_progress:')) {
    return {
      reason: 'spawn_in_progress',
      generationId: receipt.evidenceId.slice('spawn_in_progress:'.length),
    };
  }
  if (receipt.evidenceId.startsWith('spawn_active_owner:')) {
    return {
      reason: 'active_owner',
      generationId: receipt.evidenceId.slice('spawn_active_owner:'.length),
    };
  }
  return undefined;
}

async function awaitWinnerSpawning(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
): Promise<string | undefined> {
  try {
    return await awaitReadyConvergence<string>(
      () => {
        const spawning = inspectSpawning(ctx, daemonDir);
        if (spawning.status === 'ok') {
          return { kind: 'ready', value: spawning.record.generation_id };
        }
        if (spawning.status === 'malformed') {
          return { kind: 'failed', error: new Error('spawning winner is malformed') };
        }
        const chain = inspectOperationChain(ctx.fs, daemonDir);
        if (chain.kind !== 'unfinished') {
          return { kind: 'failed', error: new Error('no spawn winner emerged') };
        }
        return { kind: 'pending' };
      },
      () => new Error('no spawn winner appeared within the shared deadline'),
    );
  } catch {
    // silent: the caller falls back to a typed owner-action failure.
    return undefined;
  }
}

function auditSpawnConflict(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  generationId: string,
): void {
  // The join protocol consumes this observable handoff signal; it now comes from
  // the owner precheck/commit outcome instead of the retired spawn pipeline.
  ctx.audit.write(
    PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_COMMIT_LOST,
    `daemon_dir=${daemonDir}`,
    `generation=${generationId}`,
    'ctx=spawn',
    `winner_generation=${generationId}`,
  );
}

async function disposeFailedSpawn(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  generationId: string,
  intentRevision: number,
  failure: unknown,
): Promise<void> {
  let actorRef: string;
  try {
    actorRef = captureActorRef(ctx);
  } catch (error) {
    // silent: cleanup cannot start without an owner identity; the original
    // boot failure stays primary and the generation is retained.
    ctx.audit.write(
      PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_STOP_FAILED,
      `daemon_dir=${daemonDir}`,
      `generation=${generationId}`,
      'ctx=spawn_failed_cleanup',
      `reason=${formatErr(error)}`,
    );
    return;
  }
  const stop = await executeLifecycleAction(ctx, daemonDir, {
    requestId: newUuid(),
    actorRef,
    sourceEvidence: { caller: 'spawn-failed-cleanup' },
  }, {
    kind: 'stop_generation',
    generationId,
    intentRevision,
    cause: 'failed_start',
  });
  const gone = stop.receiptKind === 'completed' && stop.outcome?.kind === 'stop'
    && (stop.outcome.result === 'gone' || stop.outcome.result === 'already_gone');
  if (!gone) {
    ctx.audit.write(
      PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_STOP_FAILED,
      `daemon_dir=${daemonDir}`,
      `generation=${generationId}`,
      'ctx=spawn_failed_cleanup',
      `reason=${stop.evidenceId}`,
    );
    return;
  }
  const retire = await executeLifecycleAction(ctx, daemonDir, {
    requestId: newUuid(),
    actorRef,
    sourceEvidence: { caller: 'spawn-failed-cleanup' },
  }, {
    kind: 'retire',
    generationId,
    intentRevision,
    failureReason: formatErr(failure),
  });
  if (retire.receiptKind !== 'completed') {
    ctx.audit.write(
      PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_SPAWN_FAILED,
      `daemon_dir=${daemonDir}`,
      `generation=${generationId}`,
      'phase=cleanup_retire',
      `reason=${retire.evidenceId}`,
    );
  }
}

/**
 * Spawn the daemon and resolve once the child is ready.
 *
 * @throws ProcessRunIntentUnknownError   the durable intent is unreadable
 * @throws ProcessRunIntentNotRunningError no explicit running intent exists
 * @throws ProcessOrphanCleanupError      legacy processes are not provably gone
 * @throws ProcessSpawnConflictError      a live owner or spawning winner exists
 * @throws ProcessOwnedActionError        the owner action did not complete
 * @throws Error                          the child died/timed out during boot
 */
export async function spawnProcess(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  options: SpawnOptions,
): Promise<number> {
  const startMs = Date.now();
  const intent = readRunIntent(ctx, daemonDir);
  if (intent.kind === 'unknown') {
    throw new ProcessRunIntentUnknownError(daemonDir, intent.reason, intent.evidenceId);
  }
  if (intent.kind !== 'known' || intent.value.mode !== 'running') {
    throw new ProcessRunIntentNotRunningError(
      daemonDir,
      intent.kind === 'known' ? 'the durable intent is stopped' : 'no explicit intent exists',
    );
  }

  const orphanCleanup = await runOrphanCleanup(ctx, daemonDir, options);
  if (orphanCleanup.kind === 'blocked') {
    ctx.audit.write(
      PROCESS_MANAGER_AUDIT_EVENTS.ORPHAN_CLEANUP_BLOCKED,
      `daemon_dir=${daemonDir}`,
      `stage=${orphanCleanup.stage}`,
      `pids=${orphanCleanup.pids.length > 0 ? orphanCleanup.pids.join(',') : 'unknown'}`,
      `request_id=${orphanCleanup.requestId ?? 'unavailable'}`,
      `reason=${ctx.audit.message(formatErr(orphanCleanup.error))}`,
    );
    throw new ProcessOrphanCleanupError(
      daemonDir,
      orphanCleanup.stage,
      orphanCleanup.error,
      orphanCleanup.pids,
      undefined,
      { requestId: orphanCleanup.requestId, recoveryPending: true },
    );
  }

  const actorRef = captureActorRef(ctx);
  const intentRevision = intent.value.revision;
  const receipt = await executeLifecycleAction(ctx, daemonDir, {
    requestId: newUuid(),
    actorRef,
    sourceEvidence: { caller: SPAWN_ACTOR_SOURCE },
  }, {
    kind: 'spawn',
    generationId: null,
    intentRevision,
    options: spawnOptionsPayload(options),
  });

  if (receipt.receiptKind !== 'completed' || receipt.outcome?.kind !== 'spawn') {
    const conflict = conflictFromReceipt(receipt);
    if (conflict !== undefined) {
      auditSpawnConflict(ctx, daemonDir, conflict.generationId);
      throw new ProcessSpawnConflictError(
        daemonDir,
        conflict.reason,
        conflict.generationId,
      );
    }
    if (receipt.evidenceId.startsWith('spawn_active_malformed')) {
      ctx.audit.write(
        PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_MALFORMED,
        `daemon_dir=${daemonDir}`,
        'dir=active',
        'ctx=spawn_precheck',
        `reason=${ctx.audit.message(String(receipt.causeText ?? receipt.evidenceId))}`,
      );
      throw new ProcessGenerationStateError(
        daemonDir, 'active', 'inspect', receipt.causeText ?? receipt.evidenceId,
      );
    }
    if (receipt.evidenceId.startsWith('spawn_spawning_malformed')) {
      ctx.audit.write(
        PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_MALFORMED,
        `daemon_dir=${daemonDir}`,
        'dir=spawning',
        'ctx=spawn_precheck',
        `reason=${ctx.audit.message(String(receipt.causeText ?? receipt.evidenceId))}`,
      );
      throw new ProcessGenerationStateError(
        daemonDir, 'spawning', 'inspect', receipt.causeText ?? receipt.evidenceId,
      );
    }
    if (receipt.evidenceId.startsWith('spawn_commit_blocked:malformed_spawning')) {
      ctx.audit.write(
        PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_MALFORMED,
        `daemon_dir=${daemonDir}`,
        'dir=spawning',
        'ctx=spawn',
        `reason=${ctx.audit.message(String(receipt.causeText ?? receipt.evidenceId))}`,
      );
      throw new ProcessGenerationStateError(
        daemonDir, 'spawning', 'commit', receipt.causeText ?? receipt.evidenceId,
      );
    }
    if (receipt.evidenceId.startsWith('operation-unfinished:')
      || receipt.evidenceId.startsWith('claim:')) {
      const winner = await awaitWinnerSpawning(ctx, daemonDir);
      if (winner !== undefined) {
        auditSpawnConflict(ctx, daemonDir, winner);
        throw new ProcessSpawnConflictError(daemonDir, 'spawn_in_progress', winner);
      }
    }
    throw new ProcessOwnedActionError('spawn', receipt.evidenceId, receipt.causeText);
  }

  const { generationId, pid } = receipt.outcome;
  const pidFact = inspectSpawningPid(ctx, daemonDir);
  const childIdentity = pidFact.status === 'ok' && pidFact.record.generation_id === generationId
    && pidFact.record.pid === pid
    ? pidFact.record
    : { pid };

  try {
    const isReady = ctx.isReady ?? ((id: DaemonDir) => checkReady(ctx, id));
    await awaitReadyConvergence(
      () => {
        if (isReady(daemonDir)) return { kind: 'ready', value: undefined };
        const observation = observeProcessFact(ctx, childIdentity);
        if (observation.kind === 'gone') {
          return {
            kind: 'failed',
            error: new Error(
              `Process "${daemonDir}" died during boot. Check logs at: ${options.logFile}`,
            ),
          };
        }
        if (observation.kind === 'unknown') {
          return {
            kind: 'failed',
            error: new Error(
              `Process "${daemonDir}" observation unavailable during boot: ${formatErr(observation.error ?? observation)}`,
            ),
          };
        }
        return { kind: 'pending' };
      },
      () => new Error(
        `Process "${daemonDir}" did not become ready within ${BOOT_DEADLINE_MS}ms. `
        + `Check logs at: ${options.logFile}`,
      ),
    );
  } catch (error) {
    await disposeFailedSpawn(ctx, daemonDir, generationId, intentRevision, error);
    ctx.audit.write(
      PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_SPAWN_FAILED,
      `daemon_dir=${daemonDir}`,
      `generation=${generationId}`,
      `command=${options.command}`,
      `reason=${formatErr(error)}`,
      `code=${(error as NodeJS.ErrnoException).code ?? 'unknown'}`,
      `duration_ms=${Date.now() - startMs}`,
    );
    throw error;
  }

  ctx.audit.write(
    PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_SPAWNED,
    `daemon_dir=${daemonDir}`,
    `pid=${pid}`,
    `generation=${generationId}`,
    `command=${options.command}`,
    `args=${ctx.audit.message(options.args.join(' '))}`,
    `duration_ms=${Date.now() - startMs}`,
  );
  return pid;
}
