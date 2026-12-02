/**
 * Phase 2296 Step F: producer-side completion adapters.
 *
 * These functions translate owner facts (ToolResult / post-processed envelope)
 * into the single v2 completion contract. They never derive terminal from
 * `is_error`: a tool that returned `success:false` completed the tool call and
 * is `done`; only an execution-owner failure (callback throw after retries) is
 * `failed`. Delivery is not part of this adapter; the committer only persists
 * result+terminal and advances the queue directory.
 *
 * The adapters are opt-in (`unifiedCompletion` deps) so the old production
 * send-then-move path stays intact until the activation step.
 */

import type { ToolResult } from '../../foundation/tool-protocol/index.js';
import type { JsonValue, ProcessedTaskResult, TaskCompletionResult } from './result-delivery-types.js';
import type {
  CompletionCommitReceipt,
  TaskCompletionCommitOptions,
} from './completion-commit.js';
import {
  createTaskCompletionCommitter,
  type TaskCompletionCommitterDeps,
} from './completion-commit.js';
import type { SubAgentTask, ToolTask } from './types.js';

/** Minimal producer-facing completion port; tests and activation inject the real one. */
export interface UnifiedCompletionPort {
  commit(
    task: SubAgentTask | ToolTask,
    result: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
  ): Promise<CompletionCommitReceipt>;
}

export interface UnifiedCompletionPortDeps extends TaskCompletionCommitterDeps {}

export function createUnifiedCompletionPort(deps: UnifiedCompletionPortDeps): UnifiedCompletionPort {
  const committer = createTaskCompletionCommitter(deps);
  return {
    commit: (task, result, options) => committer.commitTaskCompletion(task, result, options),
  };
}

/** ToolResult is already the completed tool-call result; success:false only sets is_error. */
export function toolResultToCompletion(result: ToolResult): TaskCompletionResult {
  return {
    content: result.content,
    isError: !result.success,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.metadata !== undefined
      ? { metadata: result.metadata as unknown as Record<string, JsonValue> }
      : {}),
  };
}

/** An execution-owner failure (callback throw after the execution retry budget). */
export function thrownExecutionToCompletion(error: string, retries: number): TaskCompletionResult {
  return {
    content: retries > 0
      ? `Execution failed after ${retries} retries: ${error}`
      : error,
    isError: true,
    error,
  };
}

/** Post-processor output is the final business result for a subagent task. */
export function processedToCompletion(envelope: ProcessedTaskResult): TaskCompletionResult {
  return {
    content: envelope.content,
    isError: envelope.isError,
    ...(envelope.metadata !== undefined
      ? { metadata: envelope.metadata as unknown as Record<string, JsonValue> }
      : {}),
  };
}

/** Subagent terminal follows the existing post-processor authority, not source success. */
export function subagentTerminalOptions(
  envelope: ProcessedTaskResult,
): TaskCompletionCommitOptions {
  return envelope.isError
    ? { terminal: 'failed', disposition: 'execution_failed', delivery: 'inbox' }
    : { terminal: 'done', disposition: 'returned', delivery: 'inbox' };
}
