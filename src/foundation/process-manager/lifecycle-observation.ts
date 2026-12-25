/**
 * @module L2a.ProcessManager.LifecycleObservation
 *
 * Minimal structured lifecycle projection for consumers (phase 2280 C01).
 * Consumers re-read on notification; the stream only signals that disk facts
 * changed. Closing a subscription never changes the resource intent.
 */
import { scheduleInterval, systemClock } from '../clock/index.js';
import { liveness } from './alive.js';
import { readiness } from './ready.js';
import { readRunIntent, type IntentRead } from './run-intent.js';
import type { DaemonDir, ProcessManagerContext } from './types.js';

const DEFAULT_POLL_INTERVAL_MS = 100;

export interface LifecycleProcessProjection {
  readonly kind: 'ready' | 'starting' | 'dead' | 'absent' | 'unknown';
  readonly generationId?: string;
  readonly evidenceId: string;
}

export type LifecycleAdmission =
  | { readonly kind: 'eligible'; readonly revision: number }
  | { readonly kind: 'waiting' | 'suppressed' | 'unknown'; readonly evidenceId: string };

export interface LifecycleObservation {
  readonly observedAt: string;
  readonly revision: number;
  readonly intent: IntentRead;
  readonly process: LifecycleProcessProjection;
  readonly admission: LifecycleAdmission;
}

function projectProcess(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
): LifecycleProcessProjection {
  const ready = readiness(ctx, daemonDir);
  if (ready.kind === 'ready') {
    return { kind: 'ready', generationId: ready.generationId, evidenceId: `ready:${ready.generationId}` };
  }
  const live = liveness(ctx, daemonDir);
  switch (live.kind) {
    case 'alive':
      return {
        kind: 'starting',
        ...(live.generationId !== undefined ? { generationId: live.generationId } : {}),
        evidenceId: `alive:${live.pid}`,
      };
    case 'dead':
      return {
        kind: 'dead',
        ...(live.generationId !== undefined ? { generationId: live.generationId } : {}),
        evidenceId: `dead:${live.reason}:${live.pid}`,
      };
    case 'absent':
      return { kind: 'absent', evidenceId: `absent:${live.reason}` };
    case 'malformed':
      return { kind: 'unknown', evidenceId: `malformed:${live.file}` };
    case 'probe_unavailable':
      return { kind: 'unknown', evidenceId: `probe_unavailable:${live.pid}` };
  }
}

function projectAdmission(
  intent: IntentRead,
  processProjection: LifecycleProcessProjection,
): LifecycleAdmission {
  if (intent.kind === 'unknown') return { kind: 'unknown', evidenceId: intent.evidenceId };
  if (intent.kind === 'never_requested') {
    return { kind: 'waiting', evidenceId: 'intent:never_requested' };
  }
  if (intent.value.mode === 'stopped') {
    return { kind: 'suppressed', evidenceId: `intent:${intent.value.revision}:stopped` };
  }
  if (processProjection.kind === 'dead' || processProjection.kind === 'absent') {
    return { kind: 'eligible', revision: intent.value.revision };
  }
  if (processProjection.kind === 'unknown') {
    return { kind: 'unknown', evidenceId: processProjection.evidenceId };
  }
  return { kind: 'waiting', evidenceId: `intent:${intent.value.revision}:running` };
}

/** Combine intent, generation/readiness and the structured admission gate. */
export function inspectLifecycle(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
): LifecycleObservation {
  const intent = readRunIntent(ctx, daemonDir);
  const processProjection = projectProcess(ctx, daemonDir);
  return {
    observedAt: new Date().toISOString(),
    revision: intent.kind === 'known' ? intent.value.revision : 0,
    intent,
    process: processProjection,
    admission: projectAdmission(intent, processProjection),
  };
}

export interface LifecycleSubscriptionOptions {
  readonly pollIntervalMs?: number;
}

export interface LifecycleSubscription extends AsyncIterable<LifecycleObservation> {
  close(): Promise<void>;
}

function signature(observation: LifecycleObservation): string {
  const admission = observation.admission.kind === 'eligible'
    ? `eligible:${observation.admission.revision}`
    : `${observation.admission.kind}:${observation.admission.evidenceId}`;
  return [
    observation.revision,
    observation.intent.kind,
    observation.process.kind,
    observation.process.generationId ?? '-',
    admission,
  ].join('|');
}

/**
 * Poll the durable projection and yield only changed observations. The stream
 * is a notification hint: a consumer may always re-read inspectLifecycle, so a
 * missed event cannot change the business decision.
 */
export function subscribeLifecycle(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  options: LifecycleSubscriptionOptions = {},
): LifecycleSubscription {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const queue: LifecycleObservation[] = [];
  let lastSignature: string | undefined;
  let closed = false;
  let wake: (() => void) | undefined;

  const enqueueIfChanged = (observation: LifecycleObservation): void => {
    const next = signature(observation);
    if (next === lastSignature) return;
    lastSignature = next;
    queue.push(observation);
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };

  enqueueIfChanged(inspectLifecycle(ctx, daemonDir));
  const timer = scheduleInterval(systemClock, Math.max(1, pollIntervalMs), () => {
    if (closed) return;
    try {
      enqueueIfChanged(inspectLifecycle(ctx, daemonDir));
    } catch {
      // silent: the typed inspectors deliver unknown states; an unexpected throw
      // is retried on the next poll instead of fabricating a lifecycle fact.
    }
  }, { keepAlive: false });

  const iterator = (async function* (): AsyncGenerator<LifecycleObservation> {
    while (!closed) {
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      await new Promise<void>(resolve => { wake = resolve; });
    }
  })();

  return {
    [Symbol.asyncIterator]: () => iterator,
    async close() {
      if (closed) return;
      closed = true;
      timer.cancel();
      const resolve = wake;
      wake = undefined;
      resolve?.();
    },
  };
}
