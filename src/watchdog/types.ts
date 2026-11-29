import type {
  captureOwnedProcessRef as defaultCaptureOwnedProcessRef,
  decodeProcessRef as defaultDecodeProcessRef,
  inspectProcessRef as defaultInspectProcessRef,
  ProcessTarget,
  ProcessTargetObservation,
} from '../foundation/process-exec/index.js';

/**
 * Phase 2280 B07/B08: owner-driven disposition exposes only timing seams.
 * No upper-layer callback or verification closure is accepted on this path.
 */
export interface WatchdogDispositionDeps {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface WatchdogProcessDeps {
  /** Typed capture seam for new persisted owner records. */
  captureOwnedProcessRef?: typeof defaultCaptureOwnedProcessRef;
  /** Typed persisted-identity seams; decoding never performs an OS query. */
  decodeProcessRef?: typeof defaultDecodeProcessRef;
  inspectProcessRef?: typeof defaultInspectProcessRef;
  /** Typed dynamic-target observation seam for diagnostics on enumerated pids. */
  observeProcessTarget?: (target: ProcessTarget) => ProcessTargetObservation;
}
