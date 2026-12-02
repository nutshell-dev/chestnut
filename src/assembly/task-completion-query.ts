/**
 * @module L6.Assembly.TaskCompletionQuery
 * Phase 2296 Step K: CLI-facing read-only composition for task execution and
 * result-delivery state.
 *
 * Ownership: ATS owns the queue/completion/packet/attempt facts and exposes
 * `queryTaskCompletion` / `listTaskCompletions`. This module only binds the
 * per-claw `FileSystem` from the CLI's existing instance/topology resolution;
 * it never parses queue schema itself and never writes, fsyncs or dispatches.
 */
import type { FileSystem } from '../foundation/fs/index.js';
import {
  listTaskCompletions,
  queryTaskCompletion,
  type TaskCompletionList,
  type TaskCompletionView,
} from '../core/async-task-system/index.js';

export interface TaskCompletionQueryDeps {
  readonly fsFactory: (baseDir: string) => FileSystem;
}

export interface TaskCompletionQuery {
  status(clawDir: string, taskId: string): Promise<TaskCompletionView>;
  list(clawDir: string): Promise<TaskCompletionList>;
}

export function createTaskCompletionQuery(deps: TaskCompletionQueryDeps): TaskCompletionQuery {
  return {
    status: (clawDir, taskId) => queryTaskCompletion(deps.fsFactory(clawDir), taskId),
    list: (clawDir) => listTaskCompletions(deps.fsFactory(clawDir)),
  };
}
