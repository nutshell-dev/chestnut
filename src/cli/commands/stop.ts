/**
 * stop command - Stop all chestnut processes
 */

import { formatErr } from "../../foundation/node-utils/index.js";
import { getCliChestnutRoot, getCliNamedSubrootDir } from '../instance-root.js';

import { type ClawId } from '../../foundation/claw-identity/index.js';
import {
  resolveClawDaemonDir,
  enumerateOrdinaryClaws,
  MOTION_CLAW_ID,
  requireMotionAccess,
} from '../../core/claw-topology/index.js';
import { getCapturedCliMotionAccess } from '../motion-cli-guard.js';
import { createWatchdogActionAudit } from '../../watchdog/index.js';
import { stopCommand as watchdogStop } from './watchdog-cli.js';
import { stopCommand as motionStop } from './motion.js';
import {
  createProcessManagerForCLI,
  type StopProcessOutcome,
} from '../../foundation/process-manager/index.js';
import {
  kill,
  observeProcessTargetWithLegacyProbeForTest,
} from '../../foundation/process-exec/index.js';
import { actionAuditFor, registerActionResource } from '../action-scope.js';
import type { AuditLog } from '../../foundation/audit/index.js';

import { CLI_AUDIT_EVENTS } from '../audit-events.js';
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { CliError } from '../errors.js';

interface StopCommandDeps {
  fsFactory(baseDir: string): FileSystem;
}

interface StopExtraDeps {
  audit?: AuditLog;
  kill?: typeof kill;
  isPidArgvMatching?: (pid: number, expectedToken: string) => boolean;
  isAlive?: (pid: number, expectedStartTime?: string) => boolean;
}

type Attempt<T> = { ok: true; result: T } | { ok: false; error: unknown };

async function attempt<T>(run: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, result: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function stopAllCommand(
  deps: StopCommandDeps,
  extraDeps?: StopExtraDeps,
): Promise<void> {
  requireMotionAccess(getCapturedCliMotionAccess('stop'), 'stop', 'stop');

  // motion-level audit（α 模板复用 / 同 daemon-entry shim / fail-soft）
  let audit: AuditLog | null = extraDeps?.audit ?? null;
  if (!audit) {
    try {
      const motionDir = getCliNamedSubrootDir(MOTION_CLAW_ID);
      audit = actionAuditFor(motionDir, deps);
    } catch (err) {
      console.error('Failed to construct audit for stop command:', err);
      audit = null;
    }
  }

  const watchdogActionAudit = createWatchdogActionAudit(deps.fsFactory);
  const watchdogAuditScoped = registerActionResource(
    'watchdog-action-audit',
    () => watchdogActionAudit.dispose(),
  );
  const baseDir = getCliChestnutRoot();
  const stopErrors: unknown[] = [];
  const cleanupFailures: string[] = [];
  let disposeError: unknown;
  let disposeFailed = false;

  try {
    // Watchdog normal stop and orphan sweep are independent attempts. Discovery
    // below remains read-only even when either result blocks downstream stops.
    const watchdogAttempt = await attempt(() => watchdogStop(deps.fsFactory));
    if (!watchdogAttempt.ok) {
      cleanupFailures.push(`watchdog stop unknown: ${formatErr(watchdogAttempt.error)}`);
      stopErrors.push(watchdogAttempt.error);
    }

    const sweepAttempt = await attempt(async () => {
      const { sweepOrphanWatchdogs } = await import('../../watchdog/index.js');
      return sweepOrphanWatchdogs(deps.fsFactory, { excludePid: null }, {
        ...(extraDeps?.isAlive !== undefined ? {
          observeProcessTarget: (target: { pid: number }) =>
            observeProcessTargetWithLegacyProbeForTest(target, {
              legacyProbe: extraDeps.isAlive!,
              argvMatch: (pid, token) => extraDeps.isPidArgvMatching?.(pid, token) ?? true,
            }),
        } : {}),
      });
    });
    const orphanSweep = sweepAttempt.ok
      ? sweepAttempt.result
      : {
          kind: 'blocked' as const,
          killed: [],
          skipped: [],
          failures: [{ stage: 'find' as const, error: sweepAttempt.error }],
        };
    if (!sweepAttempt.ok) {
      cleanupFailures.push(`watchdog sweep unknown: ${formatErr(sweepAttempt.error)}`);
      stopErrors.push(sweepAttempt.error);
    }
    if (orphanSweep.killed.length > 0) {
      console.log(
        `Cleaned up ${orphanSweep.killed.length} orphan watchdog process(es): ${orphanSweep.killed.join(', ')}`,
      );
    }
    if (orphanSweep.failures.length > 0) {
      console.warn(`Failed to confirm ${orphanSweep.failures.length} orphan watchdog stop(s)`);
      for (const failure of orphanSweep.failures) stopErrors.push(failure.error);
    }

    const downstreamBlocked = !watchdogAttempt.ok
      || !sweepAttempt.ok
      || orphanSweep.failures.length > 0;
    if (downstreamBlocked) {
      const error = new Error('downstream blocked: watchdog stop/sweep was not confirmed');
      cleanupFailures.push(error.message);
      stopErrors.push(error);
    }

    // Motion failure is independent from claw cleanup. An intent is not exit.
    const motionFailures: string[] = [];
    let motionOutcome: StopProcessOutcome['kind'] | 'not_attempted' = 'not_attempted';
    if (!downstreamBlocked) {
      const motionAttempt = await attempt(() => motionStop({ fsFactory: deps.fsFactory }));
      if (!motionAttempt.ok) {
        motionOutcome = 'failed';
        motionFailures.push(`failed: ${formatErr(motionAttempt.error)}`);
        stopErrors.push(motionAttempt.error);
      } else {
        motionOutcome = motionAttempt.result.kind;
        if (motionAttempt.result.kind === 'failed') {
          const error = new Error(
            `Motion stop failed (stage=${motionAttempt.result.stage}): ${motionAttempt.result.reason}`,
          );
          motionFailures.push(`failed: ${motionAttempt.result.stage}: ${motionAttempt.result.reason}`);
          stopErrors.push(motionAttempt.result.error ?? error);
        } else if (motionAttempt.result.kind === 'intent_recorded') {
          const error = new Error('Motion stop intent recorded; daemon exit not confirmed');
          motionFailures.push('intent_recorded: daemon exit not confirmed');
          stopErrors.push(error);
        }
      }
    }

    const pm = createProcessManagerForCLI({ fsFactory: deps.fsFactory, baseDir });
    let clawNames: ClawId[] = [];
    const clawEnumerationFailures: string[] = [];
    try {
      const baseFs = deps.fsFactory(baseDir);
      const { valid, invalid } = enumerateOrdinaryClaws(baseFs, 'claws');
      clawNames = valid;
      for (const { dir, reason } of invalid) {
        if (reason === 'reserved_motion') {
          console.warn(`[stop] Skipping reserved claw directory: ${dir}`);
        }
      }
    } catch (error) {
      if (!isFileNotFound(error)) {
        clawEnumerationFailures.push(formatErr(error));
        stopErrors.push(error);
        console.error(`[stop] readdirSync claws dir failed: ${(error as Error).message}`);
      }
    }

    const running = clawNames;
    const stopFailed: string[] = [];
    const clawIntents: string[] = [];
    const clawOutcomes = new Map<string, StopProcessOutcome['kind']>();

    if (running.length > 0 && !downstreamBlocked) {
      console.log(`Stopping ${running.length} claw(s): ${running.join(', ')}...`);
      await Promise.all(running.map(async name => {
        const daemonDir = resolveClawDaemonDir(getCliChestnutRoot(), name);
        try {
          // Phase 2280 C02: each stop commits the owner intent first, then
          // targets only the generation + revision observed in that commit.
          const intent = await pm.requestRunMode(daemonDir, 'stopped');
          if (intent.kind !== 'committed') {
            const error = new Error(
              `stop intent ${intent.kind} for ${name}: ${intent.evidenceId}`,
            );
            clawOutcomes.set(name, 'failed');
            stopFailed.push(name);
            stopErrors.push(error);
            return;
          }
          const outcome = intent.targetGenerationId === null
            ? { kind: 'not_running' as const }
            : await pm.stopGeneration(daemonDir, {
                expectedGeneration: intent.targetGenerationId,
                expectedIntentRevision: intent.intent.revision,
                cause: 'requested_stop',
              });
          clawOutcomes.set(name, outcome.kind);
          if (outcome.kind === 'failed') {
            const error = new Error(
              `stopProcess failed for ${name} (stage=${outcome.stage}): ${outcome.reason}`,
            );
            stopFailed.push(name);
            stopErrors.push(outcome.error ?? error);
            return;
          }
          if (outcome.kind === 'intent_recorded') {
            clawIntents.push(name);
            stopErrors.push(new Error(`${name}: stop intent recorded; daemon exit not confirmed`));
          }
        } catch (error) {
          // silent: each rejection is retained in the final aggregate while peers continue.
          clawOutcomes.set(name, 'failed');
          stopFailed.push(name);
          stopErrors.push(error);
        }
      }));
      if (stopFailed.length > 0 || clawIntents.length > 0) {
        console.warn(
          `Failed to confirm claw stop(s): ${[...stopFailed, ...clawIntents].join(', ')}`,
        );
      } else {
        console.log('All claws stopped');
      }
    }

    audit?.write(CLI_AUDIT_EVENTS.DAEMON_STOP, `scope=all`);

    // Phase 2280 B06: daemon disposition goes only through the resource owner.
    // Candidate selection is the owner's own generation records; this command
    // sends no signal and never authorizes by argv or cwd.
    if (!downstreamBlocked) {
      for (const name of running) {
        try {
          const receipt = await pm.reconcileProcesses(resolveClawDaemonDir(getCliChestnutRoot(), name), {
            cause: 'requested_stop',
            selection: 'retired',
          });
          if (receipt.kind === 'blocked') {
            // E01: surface the owner's structured candidate-read evidence without
            // reading PM private paths from the CLI.
            const problemDetails = (receipt.problems ?? [])
              .map(problem => `${problem.source}:${problem.reason}`)
              .join('; ');
            const error = new Error(
              `owner disposition blocked for ${name}: ${receipt.summary}` +
              (problemDetails.length > 0 ? `; ${problemDetails}` : ''),
            );
            cleanupFailures.push(error.message);
            stopErrors.push(error);
            audit?.write(
              CLI_AUDIT_EVENTS.DAEMON_STOP,
              `name=${name}`,
              'owner_disposition=blocked',
              `sources=${problemDetails || 'none'}`,
              `evidence=${JSON.stringify((receipt.problems ?? []).map(problem => problem.evidence))}`,
            );
          }
        } catch (error) {
          // One resource's owner failure must not suppress another resource.
          cleanupFailures.push(`owner disposition ${name} unknown: ${formatErr(error)}`);
          stopErrors.push(error);
        }
      }
    }

    if (
      motionFailures.length > 0
      || clawEnumerationFailures.length > 0
      || stopFailed.length > 0
      || clawIntents.length > 0
      || orphanSweep.failures.length > 0
      || cleanupFailures.length > 0
    ) {
      const details = [
        ...(motionFailures.length > 0 ? [`motion ${motionOutcome}: ${motionFailures.join(', ')}`] : []),
        ...(clawEnumerationFailures.length > 0
          ? [`claw enumeration: ${clawEnumerationFailures.join(', ')}`]
          : []),
        ...(stopFailed.length > 0 ? [`claws failed: ${stopFailed.join(', ')}`] : []),
        ...(clawIntents.length > 0 ? [`claws intent_recorded: ${clawIntents.join(', ')}`] : []),
        ...(orphanSweep.failures.length > 0
          ? [`orphan watchdogs: ${orphanSweep.failures.map(f => f.pid ?? 'discovery').join(', ')}`]
          : []),
        ...(cleanupFailures.length > 0 ? [`cleanup: ${cleanupFailures.join(', ')}`] : []),
      ];
      throw new CliError(`Failed to stop ${details.join('; ')}`, {
        code: 1,
        cause: new AggregateError(stopErrors),
      });
    }
  } finally {
    if (!watchdogAuditScoped) {
      try {
        await watchdogActionAudit.dispose();
      } catch (error) {
        // Never replace an in-flight terminal error with a disposal failure.
        disposeFailed = true;
        disposeError = error;
        console.error(`[stop] watchdog audit dispose failed: ${formatErr(error)}`);
      }
    }
  }

  if (disposeFailed) {
    throw new CliError(`Failed to stop cleanup: watchdog audit dispose: ${formatErr(disposeError)}`, {
      code: 1,
      cause: disposeError,
    });
  }
  console.log('Done.');
}
