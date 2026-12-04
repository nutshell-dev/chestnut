/** ATS-private pure constructor for the bounded post-processor failure result. */
import type { TaskCompletionResult } from './result-delivery-types.js';
import type { TaskCompletionCommitOptions } from './completion-commit.js';

export function postProcessFailureResult(reason: string): {
  readonly result: TaskCompletionResult;
  readonly options: TaskCompletionCommitOptions;
} {
  return {
    result: { content: reason, isError: true, error: reason },
    options: { terminal: 'failed', disposition: 'execution_failed', delivery: 'inbox' },
  };
}
