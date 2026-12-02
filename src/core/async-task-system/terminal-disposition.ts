/**
 * Phase 2296 Step H: fixed terminal-disposition result texts (M05).
 *
 * These constructors are used only when ATS itself generates the terminal and
 * there is no owner business body. An existing execution/processor error is
 * always passed through unchanged; unknown facts never become a fabricated
 * terminal. The result text is a business payload, not a transport error.
 */

import type { TaskCompletionResult } from './result-delivery-types.js';

export const CANCELLED_BEFORE_EXECUTION_TEXT = 'Task cancelled before execution.';
export const CANCELLED_WAITING_TEXT = 'Task cancelled while waiting for LLM recovery.';
export const START_FAILED_PREFIX = 'Task failed to start: ';
export const WAIT_EXPIRED_PREFIX = 'Task stopped waiting for LLM recovery because its deadline expired: ';

export function cancelledBeforeExecutionResult(): TaskCompletionResult {
  return { content: CANCELLED_BEFORE_EXECUTION_TEXT, isError: true, error: CANCELLED_BEFORE_EXECUTION_TEXT };
}

export function cancelledWhileWaitingResult(): TaskCompletionResult {
  return { content: CANCELLED_WAITING_TEXT, isError: true, error: CANCELLED_WAITING_TEXT };
}

export function overflowResult(pendingCount: number, pendingQueueMax: number): TaskCompletionResult {
  const content = `Task rejected: pending queue overflow (${pendingCount} > ${pendingQueueMax}).`;
  return { content, isError: true, error: content };
}

export function startFailureResult(originalReason: string): TaskCompletionResult {
  const content = `${START_FAILED_PREFIX}${originalReason}`;
  return { content, isError: true, error: originalReason };
}

export function waitExpiredResult(originalReason: string): TaskCompletionResult {
  const content = `${WAIT_EXPIRED_PREFIX}${originalReason}`;
  return { content, isError: true, error: originalReason };
}

/** Cancellation that already has an owner-generated body keeps that body. */
export function cancelledResult(original?: TaskCompletionResult): TaskCompletionResult {
  return original ?? cancelledBeforeExecutionResult();
}
