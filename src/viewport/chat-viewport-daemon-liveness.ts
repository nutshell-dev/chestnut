/**
 * Daemon lifecycle monitor — consumes the PM owner's public projection.
 *
 * Phase 2280 C05: the viewport no longer reads active/pid files. It subscribes
 * to the ProcessManager lifecycle stream and re-reads on every notification;
 * a missed event is harmless because each render is derived from the durable
 * projection, and closing the subscription never changes the resource intent.
 */
import type {
  DaemonDir,
  LifecycleObservation,
  LifecycleSubscription,
  ProcessManager,
} from '../foundation/process-manager/index.js';

export interface DaemonLifecycleMonitorDeps {
  readonly pm: Pick<ProcessManager, 'inspectLifecycle' | 'subscribeLifecycle'>;
  readonly daemonDir: DaemonDir;
  readonly onObservation: (view: LifecycleObservation) => void;
  readonly onError?: (err: Error) => void;
  readonly pollIntervalMs?: number;
}

export interface DaemonLifecycleMonitor {
  close(): Promise<void>;
}

export interface LifecyclePresentation {
  readonly key: 'ready' | 'starting' | 'recovering' | 'stopped' | 'unknown' | 'absent';
  readonly color: string;
  readonly text: string;
}

/**
 * Pure presentation of the structured lifecycle projection. Message commit
 * state is rendered separately; this function only describes the consumer.
 */
export function describeLifecycleStatus(view: LifecycleObservation): LifecyclePresentation {
  if (view.admission.kind === 'unknown') {
    return {
      key: 'unknown',
      color: '\x1b[33m',
      text: `? Daemon lifecycle unknown (${view.admission.evidenceId})`,
    };
  }
  if (view.intent.kind === 'unknown') {
    return {
      key: 'unknown',
      color: '\x1b[33m',
      text: `? Daemon lifecycle unknown (${view.intent.evidenceId})`,
    };
  }
  if (view.admission.kind === 'suppressed') {
    return {
      key: 'stopped',
      color: '\x1b[2m',
      text: `Daemon stopped by user intent (revision ${view.revision})`,
    };
  }
  if (view.process.kind === 'ready') {
    return { key: 'ready', color: '\x1b[32m', text: 'Daemon ready' };
  }
  if (view.process.kind === 'starting') {
    return { key: 'starting', color: '\x1b[36m', text: 'Daemon starting…' };
  }
  if (view.process.kind === 'dead' || view.process.kind === 'absent') {
    if (view.admission.kind === 'eligible') {
      return { key: 'recovering', color: '\x1b[31m', text: 'Daemon lost; recovery is eligible' };
    }
    return { key: 'absent', color: '\x1b[31m', text: 'Daemon not running' };
  }
  return { key: 'unknown', color: '\x1b[33m', text: 'Daemon lifecycle unknown' };
}

export function createDaemonLifecycleMonitor(
  deps: DaemonLifecycleMonitorDeps,
): DaemonLifecycleMonitor {
  const subscription: LifecycleSubscription = deps.pm.subscribeLifecycle(deps.daemonDir, {
    ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
  });
  void (async () => {
    try {
      for await (const view of subscription) {
        deps.onObservation(view);
      }
    } catch (err) {
      deps.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  })();
  return {
    async close() {
      await subscription.close();
    },
  };
}
