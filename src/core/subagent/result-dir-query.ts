/**
 * @module L3.SubAgent.ResultDirQuery
 * SubAgent result-directory layout and read-only lifecycle observation.
 *
 * The CLI supplies a claw-relative result directory; this owner module is the
 * only layer that interprets the private execution record schema. Querying
 * replays committed records and never acquires a claim, starts or resumes work.
 */
import { hostPath } from '../../foundation/fs/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import { TASKS_SYNC_SUBAGENT_DIR, TASKS_SUBAGENTS_DIR, SUBAGENT_EXECUTION_DIR } from './constants.js';
import { projectExecutionCorrelation, type SubagentExecutionCorrelation } from './execution-correlation.js';
import {
  normalizeSubagentLocation,
  SubagentExecutionStore,
  SubagentExecutionStoreError,
} from './execution-store.js';
import type {
  SubagentExecutionIdentity,
  SubagentExecutionLocation,
  SubagentExecutionQuery,
  SubagentExecutionView,
} from './execution-types.js';

/** owner 命名空间探测顺序（sync → legacy；与历史 CLI 探测顺序一致）。 */
const SUBAGENT_RUN_DIRS = [TASKS_SYNC_SUBAGENT_DIR, TASKS_SUBAGENTS_DIR] as const;

/** 按 id 探测 subagent run 结果目录（首个命名空间命中即返回；未命中 null）。 */
export function resolveSubagentRunDir(
  fs: Pick<FileSystem, 'existsSync'>,
  id: string,
): string | null {
  for (const dir of SUBAGENT_RUN_DIRS) {
    const rel = `${dir}/${id}`;
    if (fs.existsSync(rel)) return rel;
  }
  return null;
}

type SubagentResultDirObservationBase = SubagentExecutionLocation;

export type SubagentResultDirObservation =
  | (SubagentResultDirObservationBase & {
      readonly kind: 'found';
      readonly identity: SubagentExecutionIdentity;
      readonly view: SubagentExecutionView;
      readonly correlation: SubagentExecutionCorrelation;
    })
  | (SubagentResultDirObservationBase & {
      readonly kind: 'legacy';
      readonly artifacts: readonly string[];
    })
  | (SubagentResultDirObservationBase & { readonly kind: 'not_found' })
  | (SubagentResultDirObservationBase & {
      readonly kind: 'corrupt';
      readonly path?: string;
      readonly reason: string;
    });

function corruptObservation(
  location: SubagentExecutionLocation,
  error: unknown,
): SubagentResultDirObservation {
  return {
    kind: 'corrupt',
    ...location,
    ...(error instanceof SubagentExecutionStoreError && error.recordPath ? { path: error.recordPath } : {}),
    reason: formatErr(error),
  };
}

/**
 * Read the latest (or explicitly selected) execution attempt without exposing
 * the store's private documents or any execution-control capability.
 */
export async function querySubagentExecution(
  fs: FileSystem,
  query: SubagentExecutionQuery,
): Promise<SubagentResultDirObservation> {
  let location: SubagentExecutionLocation;
  try {
    location = normalizeSubagentLocation(query);
  } catch (error) {
    // silent: returned verbatim as an explicit corrupt observation for the caller.
    return corruptObservation(query, error);
  }
  const store = new SubagentExecutionStore({ fs, resultDir: location.resultDir });
  try {
    const read = await store.read(location.runId, query.attemptId);
    if (read.kind === 'found') {
      return {
        kind: 'found',
        ...location,
        identity: read.view.identity,
        view: read.view,
        correlation: projectExecutionCorrelation(read.input.input),
      };
    }
    if (read.kind === 'corrupt') {
      return {
        kind: 'corrupt',
        ...location,
        ...(read.path ? { path: read.path } : {}),
        reason: read.reason,
      };
    }

    const executionDir = hostPath.join(location.resultDir, SUBAGENT_EXECUTION_DIR);
    if (await store.exists(executionDir)) {
      // A requested attempt may legitimately be absent. A latest-attempt query
      // reaching this branch means execution metadata exists but is incomplete.
      if (query.attemptId !== undefined) return { kind: 'not_found', ...location };
      return {
        kind: 'corrupt',
        ...location,
        path: executionDir,
        reason: 'execution metadata exists but its latest attempt is not readable',
      };
    }
    if (!(await store.exists(location.resultDir))) return { kind: 'not_found', ...location };

    const candidates = ['recovery/cursor.json', 'messages.json', 'result.txt', 'stream.jsonl', 'audit.tsv'];
    const artifacts: string[] = [];
    for (const candidate of candidates) {
      if (await store.exists(hostPath.join(location.resultDir, candidate))) artifacts.push(candidate);
    }
    // An existing old result directory is legacy even if no known artifact remains.
    return { kind: 'legacy', ...location, artifacts };
  } catch (error) {
    // silent: returned verbatim as an explicit corrupt observation for the caller.
    return corruptObservation(location, error);
  }
}

// ─── Phase 2296 Step J: read-only SubAgent log owner entry ───────────────────
export type SubagentLogRead =
  | { readonly kind: 'found'; readonly text: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown'; readonly evidence: string };

/**
 * Read the owner's own daemon.log at an already validated execution location.
 * Found includes empty content; only ENOENT is absent. Any other I/O failure is
 * unknown and must not be reinterpreted as a result file by Memory.
 */
export async function readSubagentLog(
  fs: FileSystem,
  location: SubagentExecutionQuery,
): Promise<SubagentLogRead> {
  // Validate the owner's execution identity/location before reading its log.
  const observed = await querySubagentExecution(fs, location);
  const queryAttemptId = location.attemptId;
  if (observed.kind === 'not_found') {
    return queryAttemptId === undefined ? { kind: 'absent' }
      : { kind: 'unknown', evidence: JSON.stringify({ kind: 'attempt_execution_missing', location }) };
  }
  if (observed.kind === 'corrupt') {
    return { kind: 'unknown', evidence: JSON.stringify({ kind: 'execution_corrupt', path: observed.path, reason: observed.reason }) };
  }
  if (observed.kind === 'legacy' && queryAttemptId !== undefined) {
    return { kind: 'unknown', evidence: JSON.stringify({ kind: 'attempt_missing_in_legacy_execution', attemptId: queryAttemptId }) };
  }
  if (observed.kind === 'found') {
    if (observed.identity.runId !== location.runId || observed.identity.resultDir !== location.resultDir) {
      return { kind: 'unknown', evidence: JSON.stringify({ kind: 'execution_identity_mismatch', expected: location, observed: observed.identity }) };
    }
    if (queryAttemptId !== undefined && observed.identity.attemptId !== queryAttemptId) {
      return { kind: 'unknown', evidence: JSON.stringify({ kind: 'attempt_identity_mismatch', expected: queryAttemptId, observed: observed.identity.attemptId }) };
    }
  }
  const logPath = hostPath.join(location.resultDir, 'daemon.log');
  try {
    return { kind: 'found', text: await fs.read(logPath) };
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'absent' };
    return { kind: 'unknown', evidence: `${logPath}: ${formatErr(error)}` };
  }
}
