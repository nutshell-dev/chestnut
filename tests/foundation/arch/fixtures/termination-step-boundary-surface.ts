import {
  beginTermination,
  type ProcessRef,
  type TerminationTiming,
} from '../../../../src/foundation/process-exec/index.js';

// Never executed: the TypeScript program below proves each owner-shaped input is
// rejected at compile time (an unused @ts-expect-error is itself an error).
export function rejectedStepSurface(ref: ProcessRef, timing: TerminationTiming): void {
  // @ts-expect-error bare PID numbers never enter the neutral step surface
  beginTermination(4242, timing);
  // @ts-expect-error timing requires grace, confirm and poll measurements
  beginTermination(ref, { graceMs: 1, confirmMs: 1 });
  // @ts-expect-error owner journal fields are not L1 input
  beginTermination(ref, { ...timing, ownerJournal: 'owner-private' });
  // @ts-expect-error upper-layer callbacks are not L1 input
  beginTermination(ref, { ...timing, beforeSignal: () => undefined });
}
