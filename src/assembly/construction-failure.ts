import type { AssemblyStopHandle, AssemblyStopObservation } from './types.js';

/** Live cleanup facts retained alongside the original construction failure. */
export type AssemblyCleanupObservation = AssemblyStopObservation;
export type AssemblyCleanupHandle = AssemblyStopHandle;

/** A failed assembly never hides its primary cause behind secondary cleanup. */
export class AssemblyConstructionError extends Error {
  constructor(readonly cause: unknown, readonly cleanup: AssemblyCleanupHandle) {
    super('Assembly construction failed', { cause });
    this.name = 'AssemblyConstructionError';
  }
}
