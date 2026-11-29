import { encodeProcessEvidence } from '../../src/foundation/process-exec/process-evidence.js';
import type { WatchdogProcessDeps } from '../../src/watchdog/types.js';
import type {
  LifecycleObservation,
  LivenessResult,
} from '../../src/foundation/process-manager/index.js';

/** Deterministic self-identity for loop tests that do not exercise the OS probe. */
export function aliveWatchdogProcessDeps(): WatchdogProcessDeps {
  const evidence = encodeProcessEvidence(Date.now(), [{ operation: 'test', outcome: 'alive' }]);
  return {
    inspectProcessRef: () => ({ kind: 'alive', evidence }),
  };
}

/** Project a test liveness fixture into the structured lifecycle consumed by the loop. */
export function lifecycleForLiveness(live: LivenessResult): LifecycleObservation {
  const intent = {
    kind: 'known' as const,
    value: { revision: 1, mode: 'running' as const, requestId: 'request-1' },
  };
  const base = {
    observedAt: new Date().toISOString(),
    revision: 1,
    intent,
  };
  if (live.kind === 'alive') {
    return {
      ...base,
      process: {
        kind: 'ready',
        ...('generationId' in live && live.generationId !== undefined
          ? { generationId: live.generationId }
          : {}),
        evidenceId: 'ready:test',
      },
      admission: { kind: 'waiting', evidenceId: 'intent:1:running' },
    };
  }
  if (live.kind === 'dead' || live.kind === 'absent') {
    return {
      ...base,
      process: {
        kind: live.kind,
        ...('generationId' in live && live.generationId !== undefined
          ? { generationId: live.generationId }
          : {}),
        evidenceId: `lifecycle:${live.kind}`,
      },
      admission: { kind: 'eligible', revision: 1 },
    };
  }
  return {
    ...base,
    process: { kind: 'unknown', evidenceId: 'lifecycle:unknown' },
    admission: { kind: 'unknown', evidenceId: 'lifecycle:unknown' },
  };
}
