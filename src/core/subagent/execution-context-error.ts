/**
 * Phase 2286 Step D: in-process projection for an accepted execution-context
 * failure. The owner's original outcome is retained whole; upper tools consume
 * this public type instead of inferring the failure from Error.message.
 */

import type { SubagentFinalOutcome } from './execution-types.js';

export class SubagentExecutionContextError extends Error {
  readonly name = 'SubagentExecutionContextError';

  constructor(readonly outcome: SubagentFinalOutcome) {
    super(outcome.content, { cause: outcome.cause });
  }
}
