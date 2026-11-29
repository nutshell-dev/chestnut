/** Watchdog stop control. CLI consumes this business outcome, never OS signals. */
import type { FileSystem } from '../foundation/fs/index.js';
import { getChestnutFs } from './watchdog-context.js';
import { inspectWatchdogOwner } from './watchdog-pid.js';
import { driveWatchdogDisposition, type WatchdogDispositionReceipt } from './disposition.js';
import type { WatchdogDispositionAdapters } from './disposition.js';
import type { WatchdogProcessDeps } from './types.js';

const WATCHDOG_STOP_OPTIONS = {
  graceMs: 5000,
  confirmMs: 500,
  pollIntervalMs: 100,
} as const;

export interface WatchdogStopDeps extends WatchdogProcessDeps {
  readonly dispositionAdapters?: WatchdogDispositionAdapters;
}

export type WatchdogStopOutcome =
  | {
      kind: 'not_running';
      pid?: number;
      reason: 'no_process' | 'already_gone' | 'identity_changed';
      receipt?: WatchdogDispositionReceipt;
    }
  | {
      kind: 'stopped';
      pid: number;
      receipt: WatchdogDispositionReceipt;
    }
  | {
      kind: 'still_alive';
      pid: number;
      receipt: WatchdogDispositionReceipt;
    }
  | {
      kind: 'indeterminate';
      pid?: number;
      stage: 'enumerate' | 'observe' | 'sigterm' | 'sigkill';
      error: unknown;
      receipt?: WatchdogDispositionReceipt;
    };

/**
 * Stop the recorded watchdog owner through its full persisted ProcessRef.
 * Owner-less candidates are diagnostic only: this path never selects a target
 * from argv and never sends a signal without an owner record.
 */
export async function stopWatchdog(
  fsFactory: (baseDir: string) => FileSystem,
  deps?: WatchdogStopDeps,
): Promise<WatchdogStopOutcome> {
  const recorded = inspectWatchdogOwner(fsFactory, deps);
  if (recorded.kind === 'none') {
    // No owner fact exists. This is a not-running claim, never an adoption:
    // owner-less processes are not enumerated or signalled by this path.
    return { kind: 'not_running', reason: 'no_process' };
  }
  if (recorded.kind === 'unknown' || recorded.kind === 'malformed') {
    return {
      kind: 'indeterminate',
      ...('pid' in recorded ? { pid: recorded.pid } : {}),
      stage: 'observe',
      error: new Error(
        'watchdog owner record is unreadable; owner-less candidates are diagnostic only',
      ),
    };
  }
  if (recorded.kind === 'gone') {
    return {
      kind: 'not_running',
      pid: recorded.pid,
      reason: recorded.reason === 'identity_changed' ? 'identity_changed' : 'already_gone',
    };
  }

  if (recorded.owner === undefined || recorded.owner.schema_version !== 2) {
    return {
      kind: 'indeterminate',
      pid: recorded.pid,
      stage: 'observe',
      error: new Error('legacy watchdog owner identity cannot drive a stepwise disposition'),
    };
  }

  const receipt = await driveWatchdogDisposition(
    getChestnutFs(fsFactory),
    {
      requestId: `stop-${recorded.owner.attempt_id}`,
      targetId: recorded.owner.attempt_id,
      attemptId: 'attempt-1',
      workspaceRoot: recorded.owner.workspace_root,
      watchdogGenerationId: recorded.owner.attempt_id,
      actorRef: `watchdog-stop:${process.pid}`,
      cause: 'user_stop',
      pid: recorded.pid,
      processRefInput: recorded.owner.process_ref,
      timing: WATCHDOG_STOP_OPTIONS,
    },
    deps?.dispositionAdapters,
  );

  if (receipt.kind === 'complete') {
    return receipt.outcome === 'gone'
      ? { kind: 'stopped', pid: recorded.pid, receipt }
      : { kind: 'still_alive', pid: recorded.pid, receipt };
  }
  if (receipt.kind === 'retained') {
    return receipt.observation === 'gone'
      ? { kind: 'not_running', pid: recorded.pid, reason: 'already_gone', receipt }
      : {
          kind: 'indeterminate',
          pid: recorded.pid,
          stage: 'observe',
          error: new Error(`watchdog identity observation is ${receipt.reason}`),
          receipt,
        };
  }
  return {
    kind: 'indeterminate',
    pid: recorded.pid,
    stage: 'observe',
    error: receipt.cause ?? new Error(`watchdog disposition blocked at ${receipt.evidenceId}`),
    receipt,
  };
}
