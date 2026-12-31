/**
 * Protected interrupt-target watcher.
 *
 * Directory changes only wake reconciliation. The former untargeted
 * `<agentDir>/interrupt` delete+abort path deliberately has no watcher or
 * cancellation capability; legacy files are audited and retained at startup.
 */
import * as path from 'path';
import { createWatcher, type Watcher } from '../foundation/file-watcher/index.js';
import type { WatcherFactory } from '../foundation/file-watcher/index.js';
import { DAEMON_INTERRUPTS_DIR } from './interrupt-target.js';

export interface InterruptTargetWatcherDeps {
  readonly agentDir: string;
  /** Synchronous hot-path wake: protected target recheck plus independent delivery wake. */
  readonly onTargets: () => void;
  readonly onError: (error: Error) => void;
  readonly createWatcher?: WatcherFactory;
}

/** Watch the protected namespace itself so open->stop/end directory renames are visible. */
export function createInterruptTargetWatcher(deps: InterruptTargetWatcherDeps): Watcher {
  const watcherFactory = deps.createWatcher ?? createWatcher;
  const wakeTargets = (): void => {
    try {
      deps.onTargets();
    } catch (error) {
      deps.onError(error instanceof Error ? error : new Error(String(error)));
    }
  };
  return watcherFactory(
    path.join(deps.agentDir, DAEMON_INTERRUPTS_DIR),
    (event) => {
      if (
        event.type !== 'add' && event.type !== 'change' && event.type !== 'addDir'
        && event.type !== 'unlink' && event.type !== 'unlinkDir'
      ) return;
      wakeTargets();
    },
    {
      recursive: true,
      stability: 'immediate',
      persistent: false,
      onReady: wakeTargets,
      onError: error => deps.onError(error),
    },
  );
}
