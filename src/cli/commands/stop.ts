/**
 * stop command - Stop all chestnut processes
 */

import * as path from 'path';
import { formatErr } from "../../foundation/node-utils/index.js";
import { getChestnutRoot, getNamedSubrootDir } from '../../foundation/claw-identity/index.js';
import { getRelativeClawDir, type ClawId } from '../../foundation/claw-identity/index.js';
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
import {
  commitCleanStopMarker,
  type CleanStopMarkerOutcome,
} from './clean-stop-marker.js';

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
      const motionDir = getNamedSubrootDir(MOTION_CLAW_ID);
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
  const baseDir = getChestnutRoot();
  const stopErrors: unknown[] = [];
  const cleanupFailures: string[] = [];
  const markerOutcomes: CleanStopMarkerOutcome[] = [];
  const markerFailures: string[] = [];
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
        kill: extraDeps?.kill,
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
    const recordMarkerOutcome = (
      outcome: CleanStopMarkerOutcome,
      label: string,
      event: string,
      columns: string[],
    ): void => {
      markerOutcomes.push(outcome);
      if (outcome.kind === 'committed') return;
      const markerError = outcome.kind === 'not_attempted'
        ? { name: 'Error', message: 'marker write was not attempted' }
        : outcome.error;
      markerFailures.push(
        `${label} ${outcome.kind}: ${markerError.name}: ${markerError.message}`,
      );
      stopErrors.push(markerError);
      try {
        audit?.write(
          event,
          ...columns,
          `status=clean_stop_marker_${outcome.kind}`,
          `path=${outcome.path}`,
          `operation_id=${outcome.operationId}`,
          `error=${markerError.name}: ${markerError.message}`,
        );
      } catch (err) {
        markerFailures.push(`${label} marker audit failed: ${formatErr(err)}`);
        stopErrors.push(err);
      }
    };

    if (running.length > 0 && !downstreamBlocked) {
      console.log(`Stopping ${running.length} claw(s): ${running.join(', ')}...`);
      await Promise.all(running.map(async name => {
        try {
          const outcome = await pm.stop(resolveClawDaemonDir(name));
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

    // Marker success never cancels a target or supervision failure.
    const baseFs = deps.fsFactory(baseDir);
    const globalMarker = await commitCleanStopMarker({
      scope: 'global',
      path: path.join(baseDir, 'clean-stop'),
      write: () => baseFs.writeAtomicSync('clean-stop', String(Date.now())),
    });
    recordMarkerOutcome(globalMarker, 'global', CLI_AUDIT_EVENTS.DAEMON_STOP, ['scope=all']);

    for (const [name, outcome] of clawOutcomes) {
      if (outcome !== 'stopped' && outcome !== 'not_running') continue;
      const clawDir = path.join(baseDir, getRelativeClawDir(name));
      const clawFs = deps.fsFactory(clawDir);
      const marker = await commitCleanStopMarker({
        scope: 'claw',
        path: path.join(clawDir, 'clean-stop'),
        write: () => clawFs.writeAtomicSync('clean-stop', String(Date.now())),
      });
      recordMarkerOutcome(marker, name, CLI_AUDIT_EVENTS.CLAW_STOP, [`name=${name}`]);
    }

    audit?.write(CLI_AUDIT_EVENTS.DAEMON_STOP, `scope=all`);

    // Phase 2280 B06: daemon disposition goes only through the resource owner.
    // Candidate selection is the owner's own generation records; this command
    // sends no signal and never authorizes by argv or cwd.
    if (!downstreamBlocked) {
      for (const name of running) {
        try {
          const receipt = await pm.reconcileProcesses(resolveClawDaemonDir(name), {
            cause: 'requested_stop',
            selection: 'retired',
          });
          if (receipt.kind === 'blocked') {
            const error = new Error(`owner disposition blocked for ${name}: ${receipt.summary}`);
            cleanupFailures.push(error.message);
            stopErrors.push(error);
            audit?.write(CLI_AUDIT_EVENTS.DAEMON_STOP, `name=${name}`, `owner_disposition=blocked`);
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
      || markerFailures.length > 0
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
        ...(markerFailures.length > 0 ? [`clean-stop markers: ${markerFailures.join(', ')}`] : []),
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
