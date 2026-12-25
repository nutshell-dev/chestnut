/**
 * Task 单条只读查询 capability（phase 1872 Step D，assembly-async-task-storage-bypass 收口）。
 *
 * callers（Summon verify 等）需要「按 taskId 读 task 事实」——此前 Assembly 自行
 * 枚举 `tasks/queues/*` 四目录 + 直调 validateTaskShape（直读 owner 私有布局与
 * schema）。本查询把目录布局与 shape 校验收口回 owner（形态同 listMigratedExecTasks
 * 的 0-instance-dep 直读）；owner 布局演进只影响本文件。
 *
 * 语义（与迁移前 Assembly 内联实现逐语义等价）：
 * - 按 owner 目录顺序（pending → running → done → failed）读取首个命中；
 * - 单目录读取 ENOENT → 尝试下一目录；全部未命中 → undefined；
 * - 非 ENOENT 读取错误原样抛出；JSON.parse 失败原样抛出（读取未知 ≠ 不存在）；
 * - shape 无效或 kind !== 'subagent' → 跳过继续（该文件不构成命中）。
 * 只读：不 init / 不 dispatch / 无写副作用。
 */
import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import { sleep, systemClock } from '../../foundation/clock/index.js';
import {
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_RESULTS_DIR,
} from './dirs.js';
import { validateTaskShape } from './task-corrupt-helpers.js';
import { deriveShortIdFromTaskId } from './types.js';
import type { SubAgentTask, TaskId } from './types.js';

/** owner 目录读取顺序（单条 task 事实首次命中即返回）。 */
const TASK_QUERY_DIRS = [
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
] as const;

/** 按 taskId 读取 subagent task 事实（首个命中；缺失 undefined；未知原样抛）。 */
export async function loadSubAgentTask(
  fs: Pick<FileSystem, 'read'>,
  taskId: TaskId,
): Promise<SubAgentTask | undefined> {
  for (const dir of TASK_QUERY_DIRS) {
    let content: string;
    try {
      content = await fs.read(`${dir}/${taskId}.json`);
    } catch (err) {
      if (isFileNotFound(err)) continue;
      throw err;
    }
    const parsed = JSON.parse(content) as unknown;
    if (validateTaskShape(parsed) && (parsed as SubAgentTask).kind === 'subagent') {
      // Phase 1908 Step D: 路径—内容 identity 绑定 —— 不得把路径 A 中内容
      // id B 的 task 返回给 caller；shortId 必须是内容 id 的 canonical 派生。
      // 错配文件不构成本查询的命中。
      if ((parsed as SubAgentTask).id !== taskId) continue;
      if ((parsed as SubAgentTask).shortId !== deriveShortIdFromTaskId(taskId)) continue;
      return parsed as SubAgentTask;
    }
  }
  return undefined;
}

/**
 * task result 目录存在性查询（phase 1879 Step C，cli-subagent-layout-probing 收口）。
 *
 * callers（Assembly subagent 结果目录解析）需要「某 id 的 async task result 目录是否
 * 存在、在哪」——此前 CLI 自行拼 `tasks/queues/results/<id>` 做存在性探测（owner 私有
 * 布局泄漏）。本查询把 results 命名空间的布局知识收口回 ATS owner；布局演进只影响本文件。
 *
 * 只读：命中返回 clawDir 相对路径（`tasks/queues/results/<id>`），未命中 null。
 */
export function resolveTaskResultDir(
  fs: Pick<FileSystem, 'existsSync'>,
  taskId: string,
): string | null {
  const rel = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}`;
  return fs.existsSync(rel) ? rel : null;
}

// ─── Phase 2296 Step J/K: read-only completion query (ATS owner) ──────────────
import { formatErr } from '../../foundation/node-utils/index.js';
import { parseEnvelope, readTaskCompletionRecord, type TaskCompletionRecord } from './processed-result-store.js';
import { readLegacySubmission } from './completion-migration.js';
import { scanDeliveryPackets } from './delivery-packet-store.js';
import {
  readDeliveryAttempts,
  readDeliverySubmission,
  type DeliveryAttemptsRead,
} from './delivery-attempt-store.js';
import { readTaskExecutionLinkForQuery } from './execution-consumer.js';
import { readCancelIntent } from './cancel-intent.js';
import { readCancelTarget } from './cancel-target.js';
import { readLatestCancellationObservation } from './cancellation-recovery.js';

export type TaskCompletionDeliveryState =
  | 'foreground'
  | 'pending'
  | 'submitted'
  | 'historical_unknown'
  | 'unknown'
  /** No final result exists yet (pending/running task). */
  | 'not_applicable'
  | 'not_found';

export type TaskCompletionAttemptView = {
  readonly attemptId: string;
  readonly operation?: 'send' | 'ack';
  readonly startedAt?: string;
  readonly result?: 'submitted' | 'failed';
  readonly endedAt?: string;
  readonly nextAt?: string | null;
  readonly error?: unknown;
};

export type TaskCompletionHistoryEntry = {
  readonly at: string;
  readonly kind:
    | 'completed'
    | 'packet_allocated'
    | 'attempt_started'
    | 'attempt_failed'
    | 'attempt_submitted';
  readonly attemptId?: string;
  readonly detail?: string;
};

export type TaskCompletionContent =
  | {
      readonly kind: 'available';
      readonly result: import('./result-delivery-types.js').TaskCompletionResult;
      readonly log:
        | { readonly kind: 'available'; readonly location: import('./types.js').TaskExecutionQuery }
        | { readonly kind: 'absent' }
        | { readonly kind: 'unknown'; readonly evidence: unknown };
    }
  | { readonly kind: 'unavailable'; readonly evidence: unknown };

export type TaskCompletionRead =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'active'; readonly queue: 'pending' | 'running'; readonly evidence?: unknown }
  | {
      readonly kind: 'terminal';
      readonly queue: 'done' | 'failed';
      readonly record?: TaskCompletionRecord;
      readonly content?: TaskCompletionContent;
      readonly delivery: TaskCompletionDeliveryState;
      readonly packetId?: string;
      readonly attempts: readonly TaskCompletionAttemptView[];
      readonly nextAttemptAt?: string;
      readonly latestErrors: readonly unknown[];
      readonly history: readonly TaskCompletionHistoryEntry[];
      readonly evidence?: unknown;
    }
  | { readonly kind: 'unknown'; readonly observedQueue?: string; readonly evidence: unknown };

export interface TaskCompletionReader {
  read(fullId: string): Promise<TaskCompletionRead>;
}

/** One row of the user-observable task view (D09/M06 field names). */
export type TaskCompletionViewQueueState = 'pending' | 'running' | 'done' | 'failed' | 'unknown' | 'not_found';
export type TaskCompletionResultState =
  | 'active'
  | 'completed'
  | 'failed'
  | 'historical_unknown'
  | 'unknown'
  | 'not_found';

export type TaskCancellationState = 'requested' | 'applied' | 'unconfirmed' | 'completion_pending' | 'settled';

/** Phase 2302 Step E: read-only projection of ATS-owned cancellation facts. */
export interface TaskCancellationView {
  readonly state: TaskCancellationState;
  readonly requestId?: string;
  readonly attemptId?: string;
  readonly reason?: string;
  readonly nextAttemptAt?: string;
  readonly evidence?: unknown;
}

export interface TaskCompletionView {
  readonly taskId: string;
  readonly found: boolean;
  readonly queueState: TaskCompletionViewQueueState;
  readonly resultState: TaskCompletionResultState;
  readonly deliveryState: TaskCompletionDeliveryState;
  readonly terminal?: 'done' | 'failed';
  readonly disposition?: 'returned' | 'execution_failed' | 'cancelled' | 'rejected' | 'wait_expired';
  readonly completedAt?: string;
  readonly isError?: boolean;
  readonly exitCode?: number | null;
  readonly error?: string;
  readonly packetId?: string;
  readonly attempts: readonly TaskCompletionAttemptView[];
  readonly nextAttemptAt?: string;
  readonly latestErrors: readonly unknown[];
  readonly history: readonly TaskCompletionHistoryEntry[];
  readonly evidence?: unknown;
  readonly cancellation?: TaskCancellationView;
}

export interface TaskCompletionListError {
  readonly path: string;
  readonly reason: string;
}

export interface TaskCompletionList {
  readonly entries: readonly TaskCompletionView[];
  readonly errors: readonly TaskCompletionListError[];
}

function mergeAttempts(read: DeliveryAttemptsRead): TaskCompletionAttemptView[] {
  const byId = new Map<string, TaskCompletionAttemptView>();
  for (const begin of read.begins) {
    byId.set(begin.attemptId, {
      attemptId: begin.attemptId,
      operation: begin.operation,
      startedAt: begin.startedAt,
    });
  }
  for (const outcome of read.outcomes) {
    const prior = byId.get(outcome.attemptId);
    const operation = prior?.operation ?? outcome.operation;
    byId.set(outcome.attemptId, {
      attemptId: outcome.attemptId,
      ...(operation !== undefined ? { operation } : {}),
      ...(prior?.startedAt !== undefined ? { startedAt: prior.startedAt } : {}),
      result: outcome.result,
      endedAt: outcome.endedAt,
      nextAt: outcome.nextAt,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    });
  }
  return [...byId.values()].sort((a, b) =>
    (a.startedAt ?? a.endedAt ?? '').localeCompare(b.startedAt ?? b.endedAt ?? ''));
}

function buildHistory(
  record: TaskCompletionRecord | undefined,
  packetId: string | undefined,
  packetCreatedAt: string | undefined,
  attempts: readonly TaskCompletionAttemptView[],
): TaskCompletionHistoryEntry[] {
  const history: TaskCompletionHistoryEntry[] = [];
  if (record !== undefined) history.push({ at: record.completedAt, kind: 'completed' });
  if (packetId !== undefined && packetCreatedAt !== undefined) {
    history.push({ at: packetCreatedAt, kind: 'packet_allocated', detail: packetId });
  }
  for (const attempt of attempts) {
    if (attempt.startedAt !== undefined) {
      history.push({ at: attempt.startedAt, kind: 'attempt_started', attemptId: attempt.attemptId });
    }
    if (attempt.endedAt !== undefined && attempt.result !== undefined) {
      history.push({
        at: attempt.endedAt,
        kind: attempt.result === 'submitted' ? 'attempt_submitted' : 'attempt_failed',
        attemptId: attempt.attemptId,
        ...(attempt.nextAt !== undefined && attempt.nextAt !== null
          ? { detail: `next=${attempt.nextAt}` }
          : {}),
      });
    }
  }
  return history.sort((a, b) => a.at.localeCompare(b.at));
}

interface DeliveryEvidence {
  readonly delivery: TaskCompletionDeliveryState;
  readonly packetId?: string;
  readonly attempts: readonly TaskCompletionAttemptView[];
  readonly nextAttemptAt?: string;
  readonly latestErrors: readonly unknown[];
  readonly history: readonly TaskCompletionHistoryEntry[];
  readonly evidence?: unknown;
  readonly cancellation?: TaskCancellationView;
}

async function buildCompletionContent(
  fs: FileSystem,
  record: TaskCompletionRecord,
): Promise<TaskCompletionContent> {
  const result = {
    content: record.result.content,
    isError: record.result.is_error,
    ...(record.result.error !== undefined ? { error: record.result.error } : {}),
    ...(record.result.metadata !== undefined ? { metadata: record.result.metadata } : {}),
  };
  try {
    const link = await readTaskExecutionLinkForQuery(fs, record.taskId);
    return {
      kind: 'available',
      result,
      log: link === undefined
        ? { kind: 'absent' }
        : {
            kind: 'available',
            location: { runId: link.runId, resultDir: link.resultDir, attemptId: link.attemptId },
          },
    };
  } catch (error) {
    // silent: a corrupt link is explicit evidence; the verified result remains available.
    return {
      kind: 'available',
      result,
      log: { kind: 'unknown', evidence: error },
    };
  }
}

async function readDeliveryEvidence(
  fs: FileSystem,
  record: TaskCompletionRecord,
): Promise<DeliveryEvidence> {
  if (await readLegacySubmission(fs, record)) {
    return { delivery: 'submitted', attempts: [], latestErrors: [], history: [],
      evidence: { kind: 'legacy_submission', taskId: record.taskId } };
  }
  const scan = await scanDeliveryPackets(fs);
  const matches = scan.packets.filter(packet =>
    packet.members.some(member => member.taskId === record.taskId));
  if (matches.length > 1) {
    return {
      delivery: 'unknown',
      attempts: [],
      latestErrors: [],
      history: [],
      evidence: {
        kind: 'duplicate_packet_member',
        taskId: record.taskId,
        packetIds: matches.map(packet => packet.packetId),
      },
    };
  }
  const packet = matches[0];
  if (packet === undefined) {
    if (scan.unknown.length > 0) {
      return {
        delivery: 'unknown',
        attempts: [],
        latestErrors: [],
        history: [],
        evidence: { kind: 'packet_scan_unknown', unknown: scan.unknown },
      };
    }
    return {
      delivery: 'pending',
      attempts: [],
      latestErrors: [],
      history: buildHistory(record, undefined, undefined, []),
    };
  }

  const submission = await readDeliverySubmission(fs, packet.packetId);
  const attemptsRead = await readDeliveryAttempts(fs, packet.packetId);
  const attempts = mergeAttempts(attemptsRead);
  const latestErrors = attemptsRead.outcomes
    .filter(outcome => outcome.result === 'failed')
    .slice(-5)
    .map(outcome => outcome.error ?? { message: 'delivery attempt failed without a recorded error' });
  const failed = attemptsRead.outcomes.filter(outcome => outcome.result === 'failed');
  const nextAttemptAt = failed.length > 0 ? failed[failed.length - 1].nextAt ?? undefined : undefined;
  const history = buildHistory(record, packet.packetId, packet.createdAt, attempts);

  if (submission.kind === 'unknown') {
    return {
      delivery: 'unknown', packetId: packet.packetId, attempts, latestErrors, history,
      ...(nextAttemptAt !== undefined ? { nextAttemptAt } : {}),
      evidence: submission,
    };
  }
  if (submission.kind === 'found') {
    return {
      delivery: 'submitted', packetId: packet.packetId, attempts, latestErrors, history,
    };
  }
  if (attemptsRead.unknown.length > 0) {
    return {
      delivery: 'unknown', packetId: packet.packetId, attempts, latestErrors, history,
      ...(nextAttemptAt !== undefined ? { nextAttemptAt } : {}),
      evidence: { kind: 'attempt_evidence_unknown', unknown: attemptsRead.unknown },
    };
  }
  return {
    delivery: 'pending', packetId: packet.packetId, attempts, latestErrors, history,
    ...(nextAttemptAt !== undefined ? { nextAttemptAt } : {}),
  };
}

async function locate(taskId: string, fs: Pick<FileSystem, 'exists'>): Promise<{ queue: 'pending' | 'running' | 'done' | 'failed'; path: string }[]> {
  const present: Array<{ queue: 'pending' | 'running' | 'done' | 'failed'; path: string }> = [];
  for (const [queue, dir] of [
    ['pending', TASKS_QUEUES_PENDING_DIR],
    ['running', TASKS_QUEUES_RUNNING_DIR],
    ['done', TASKS_QUEUES_DONE_DIR],
    ['failed', TASKS_QUEUES_FAILED_DIR],
  ] as const) {
    const path = `${dir}/${taskId}.json`;
    if (await fs.exists(path)) present.push({ queue, path });
  }
  return present;
}

/**
 * Pure read: no fsync, migration, dispatch or delivery. A record's presence is
 * not treated as a terminal directory; both facts are combined. Directory races
 * are retried three times before returning unknown with evidence.
 */
export function createTaskCompletionReader(fs: FileSystem): TaskCompletionReader {
  return {
    async read(fullId) {
      let present = await locate(fullId, fs);
      for (let attempt = 0; attempt < 2 && present.length > 1; attempt++) {
        await sleep(systemClock, 5);
        present = await locate(fullId, fs);
      }
      if (present.length > 1) {
        return { kind: 'unknown', observedQueue: present.map(p => p.queue).join(','), evidence: present };
      }
      if (present.length === 0) return { kind: 'not_found' };
      const current = present[0];
      if (current.queue === 'pending' || current.queue === 'running') {
        return { kind: 'active', queue: current.queue };
      }

      let record: TaskCompletionRecord | undefined;
      try {
        record = await readTaskCompletionRecord(fs, fullId);
      } catch (error) {
        // silent: the original read error is returned as typed unknown evidence.
        return { kind: 'unknown', observedQueue: current.queue, evidence: error };
      }
      if (record === undefined) {
        // Only ATS decodes historical result files. A v2 task without its
        // authority cannot be promoted by a legacy text projection.
        let content: TaskCompletionContent;
        try {
          const task = JSON.parse(await fs.read(current.path));
          if (task.completionProtocol === 2) {
            content = { kind: 'unavailable', evidence: { kind: 'missing_v2_authority', taskId: fullId } };
          } else {
            const dir = `${TASKS_QUEUES_RESULTS_DIR}/${fullId}`;
            let result: import('./result-delivery-types.js').TaskCompletionResult;
            try {
              const legacy = parseEnvelope(await fs.read(`${dir}/result-envelope.json`), fullId as TaskId);
              result = { content: legacy.content, isError: legacy.isError,
                ...(legacy.metadata !== undefined ? { metadata: legacy.metadata } : {}) };
            } catch (error) {
              if (!isFileNotFound(error)) throw error;
              result = { content: await fs.read(`${dir}/result.txt`), isError: current.queue === 'failed' };
            }
            const link = await readTaskExecutionLinkForQuery(fs, fullId as import('./types.js').FullTaskId);
            content = { kind: 'available', result, log: { kind: 'available', location: link ?? { runId: fullId, resultDir: dir } } };
          }
        } catch (error) {
          // silent: returned as unavailable content with original evidence.
          content = { kind: 'unavailable', evidence: error };
        }
        return {
          kind: 'terminal', queue: current.queue, delivery: 'historical_unknown', content,
          attempts: [], latestErrors: [], history: [],
        };
      }
      if (record.terminal !== current.queue) {
        return {
          kind: 'unknown',
          observedQueue: current.queue,
          evidence: {
            kind: 'terminal_directory_conflict',
            taskId: fullId,
            directory: current.queue,
            recordTerminal: record.terminal,
          },
        };
      }

      const content = await buildCompletionContent(fs, record);
      const deliveryMode = record.delivery;
      if (deliveryMode === 'foreground') {
        return {
          kind: 'terminal', queue: current.queue, record, content, delivery: 'foreground',
          attempts: [], latestErrors: [], history: buildHistory(record, undefined, undefined, []),
        };
      }
      try {
        const evidence = await readDeliveryEvidence(fs, record);
        return {
          kind: 'terminal',
          queue: current.queue,
          record,
          content,
          delivery: evidence.delivery,
          ...(evidence.packetId !== undefined ? { packetId: evidence.packetId } : {}),
          attempts: evidence.attempts,
          ...(evidence.nextAttemptAt !== undefined ? { nextAttemptAt: evidence.nextAttemptAt } : {}),
          latestErrors: evidence.latestErrors,
          history: evidence.history,
          ...(evidence.evidence !== undefined ? { evidence: evidence.evidence } : {}),
        };
      } catch (error) {
        // silent: the original delivery-query error is returned as evidence.
        return {
          kind: 'terminal', queue: current.queue, record, content, delivery: 'unknown',
          attempts: [], latestErrors: [], history: buildHistory(record, undefined, undefined, []),
          evidence: error,
        };
      }
    },
  };
}

/**
 * Resolve a short task id through the owner's persisted short-id map. Read-only:
 * a missing map or an unmapped id is returned unchanged and later reported as
 * not_found rather than reconstructed from a guessed prefix.
 */
export async function resolveFullTaskIdForQuery(
  fs: Pick<FileSystem, 'read'>,
  taskId: string,
): Promise<string> {
  if (taskId.length === 36) return taskId;
  try {
    const raw = await fs.read('tasks/queues/short-id-map.json');
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const mapped = (parsed as Record<string, unknown>)[taskId];
      if (typeof mapped === 'string') return mapped;
    }
  } catch (error) {
    if (!isFileNotFound(error)) throw error;
  }
  return taskId;
}

/**
 * Project cancellation only from ATS-owned intent/target/observation/completion.
 * No intent means the field is omitted; corrupt/unreadable records remain an
 * explicit unconfirmed observation, never "no cancellation".
 */
async function projectCancellation(fs: FileSystem, taskId: string, read: TaskCompletionRead): Promise<TaskCancellationView | undefined> {
  let intent;
  try {
    intent = await readCancelIntent(fs, taskId);
  } catch (error) {
    return {
      state: 'unconfirmed',
      reason: 'cancel_intent_unreadable',
      evidence: { kind: 'cancel_intent_unreadable', error: formatErr(error) },
    };
  }
  if (intent === undefined) return undefined;

  const record = read.kind === 'terminal' ? read.record : undefined;
  const target = await readCancelTarget(fs, taskId);
  const latest = await readLatestCancellationObservation(fs, taskId);
  const base = {
    ...(target.kind === 'ok' ? { requestId: target.target.requestId, attemptId: target.target.identity.attemptId } : {}),
    reason: 'caller_requested',
  };
  if (record !== undefined) {
    const expectedQueue = record.terminal === 'done' ? 'done' : 'failed';
    const queueMatches = read.kind === 'terminal' && read.queue === expectedQueue;
    return {
      state: queueMatches ? 'settled' : 'completion_pending',
      ...base,
      evidence: {
        kind: 'completion_authority', terminal: record.terminal, disposition: record.disposition,
        queue: read.kind === 'terminal' || read.kind === 'active' ? read.queue : 'unknown',
        completion: queueMatches ? 'committed' : 'pending', owner: 'ended',
      },
    };
  }
  if (read.kind === 'unknown') {
    return {
      state: 'unconfirmed',
      ...base,
      reason: 'task_query_unknown',
      evidence: { kind: 'task_query_unknown', evidence: read.evidence, owner: 'unknown', completion: 'unknown' },
    };
  }
  if (read.kind === 'terminal' && read.record === undefined) {
    return {
      state: 'unconfirmed',
      ...base,
      reason: 'terminal_without_completion_authority',
      evidence: { kind: 'terminal_without_completion_authority', queue: read.queue, owner: 'ended', completion: 'unknown' },
    };
  }
  if (latest.kind === 'unknown') {
    return {
      state: 'unconfirmed',
      ...base,
      reason: latest.reason,
      evidence: { kind: 'cancellation_observation_unknown', path: latest.path, reason: latest.reason },
    };
  }
  if (latest.kind === 'ok') {
    const observation = latest.record;
    const state: TaskCancellationState = observation.state === 'settled'
      ? 'completion_pending'
      : observation.state === 'applied'
        ? 'applied'
        : observation.state === 'requested'
          ? 'requested'
          : 'unconfirmed';
    return {
      state,
      ...(observation.requestId !== undefined ? { requestId: observation.requestId } : base.requestId !== undefined ? { requestId: base.requestId } : {}),
      ...(observation.attemptId !== undefined ? { attemptId: observation.attemptId } : base.attemptId !== undefined ? { attemptId: base.attemptId } : {}),
      reason: observation.reason ?? 'caller_requested',
      ...(observation.nextAtMs !== undefined ? { nextAttemptAt: new Date(observation.nextAtMs).toISOString() } : {}),
      evidence: {
        kind: 'cancellation_observation',
        path: latest.path,
        state: observation.state,
        owner: observation.state === 'settled' ? 'ended' : 'running',
        completion: observation.state === 'settled' ? 'pending' : 'unknown',
        ...(observation.evidence !== undefined ? { evidence: observation.evidence } : {}),
      },
    };
  }
  if (target.kind === 'corrupt') {
    return {
      state: 'unconfirmed',
      reason: 'cancel_target_unreadable',
      evidence: { kind: 'cancel_target_unreadable', path: target.path, reason: target.reason },
    };
  }
  return {
    state: 'requested',
    ...base,
    evidence: { kind: 'cancel_intent_only', sourceQueue: intent.sourceQueue, requestedAt: intent.requestedAt },
  };
}

function viewFromRead(taskId: string, read: TaskCompletionRead): TaskCompletionView {
  if (read.kind === 'not_found') {
    return {
      taskId, found: false, queueState: 'not_found', resultState: 'not_found',
      deliveryState: 'not_found', attempts: [], latestErrors: [], history: [],
    };
  }
  if (read.kind === 'active') {
    return {
      taskId, found: true, queueState: read.queue, resultState: 'active',
      deliveryState: 'not_applicable', attempts: [], latestErrors: [], history: [],
      ...(read.evidence !== undefined ? { evidence: read.evidence } : {}),
    };
  }
  if (read.kind === 'unknown') {
    const queue = read.observedQueue === 'pending' || read.observedQueue === 'running'
      || read.observedQueue === 'done' || read.observedQueue === 'failed'
      ? read.observedQueue
      : 'unknown';
    return {
      taskId, found: true, queueState: queue, resultState: 'unknown',
      deliveryState: 'unknown', attempts: [], latestErrors: [], history: [],
      evidence: read.evidence,
    };
  }

  const record = read.record;
  const resultState: TaskCompletionResultState = record === undefined
    ? 'historical_unknown'
    : record.terminal === 'done' ? 'completed' : 'failed';
  const metadata = record?.result.metadata;
  const exitCode = metadata !== undefined && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>).exitCode
    : undefined;
  return {
    taskId,
    found: true,
    queueState: read.queue,
    resultState,
    deliveryState: read.delivery,
    ...(record !== undefined ? {
      terminal: record.terminal,
      disposition: record.disposition,
      completedAt: record.completedAt,
      isError: record.result.is_error,
      ...(record.result.error !== undefined ? { error: record.result.error } : {}),
      ...(typeof exitCode === 'number' || exitCode === null ? { exitCode } : {}),
    } : {}),
    ...(read.packetId !== undefined ? { packetId: read.packetId } : {}),
    attempts: read.attempts,
    ...(read.nextAttemptAt !== undefined ? { nextAttemptAt: read.nextAttemptAt } : {}),
    latestErrors: read.latestErrors,
    history: read.history,
    ...(read.evidence !== undefined ? { evidence: read.evidence } : {}),
  };
}

/** Read-only single-task view used by the CLI/query consumers. */
export async function queryTaskCompletion(
  fs: FileSystem,
  requestedId: string,
): Promise<TaskCompletionView> {
  const taskId = await resolveFullTaskIdForQuery(fs, requestedId);
  const read = await createTaskCompletionReader(fs).read(taskId);
  const view = viewFromRead(taskId, read);
  const cancellation = await projectCancellation(fs, taskId, read);
  return cancellation === undefined ? view : { ...view, cancellation };
}

/**
 * Read-only list of every queued task in one claw. Partial read failures keep
 * the readable rows and report each unreadable directory as an error; they are
 * never flattened into an empty list.
 */
export async function listTaskCompletions(fs: FileSystem): Promise<TaskCompletionList> {
  const ids = new Set<string>();
  const errors: TaskCompletionListError[] = [];
  for (const dir of [
    TASKS_QUEUES_PENDING_DIR,
    TASKS_QUEUES_RUNNING_DIR,
    TASKS_QUEUES_DONE_DIR,
    TASKS_QUEUES_FAILED_DIR,
  ] as const) {
    let entries;
    try {
      entries = await fs.list(dir, { includeDirs: true });
    } catch (error) {
      if (!isFileNotFound(error)) {
        errors.push({ path: dir, reason: formatErr(error) });
      }
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory || !entry.name.endsWith('.json')) continue;
      ids.add(entry.name.slice(0, -'.json'.length));
    }
  }

  const entries: TaskCompletionView[] = [];
  for (const id of ids) {
    const view = await queryTaskCompletion(fs, id);
    if (view.found) entries.push(view);
  }
  entries.sort((a, b) => {
    const at = a.completedAt ?? '';
    const bt = b.completedAt ?? '';
    if (at !== bt) return bt.localeCompare(at);
    return a.taskId.localeCompare(b.taskId);
  });
  return { entries, errors };
}
