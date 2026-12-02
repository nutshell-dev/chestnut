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

// ─── Phase 2296 Step J: read-only completion query (ATS owner) ────────────────
import { readTaskCompletionRecord, type TaskCompletionRecord } from './processed-result-store.js';
import { scanDeliveryPackets } from './delivery-packet-store.js';
import { readDeliverySubmission } from './delivery-attempt-store.js';

export type TaskCompletionDeliveryState =
  | 'foreground'
  | 'pending'
  | 'submitted'
  | 'historical_unknown'
  | 'unknown';

export type TaskCompletionRead =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'active'; readonly queue: 'pending' | 'running'; readonly evidence?: unknown }
  | {
      readonly kind: 'terminal';
      readonly queue: 'done' | 'failed';
      readonly record?: TaskCompletionRecord;
      readonly delivery: TaskCompletionDeliveryState;
      readonly packetId?: string;
      readonly evidence?: unknown;
    }
  | { readonly kind: 'unknown'; readonly observedQueue?: string; readonly evidence: unknown };

export interface TaskCompletionReader {
  read(fullId: string): Promise<TaskCompletionRead>;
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
        await new Promise(resolve => setTimeout(resolve, 5));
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
        // Old terminal history without a v2 record: readable but delivery intent
        // is unknown; it is never auto-resent by the query.
        return { kind: 'terminal', queue: current.queue, delivery: 'historical_unknown' };
      }

      const deliveryMode = record.delivery;
      if (deliveryMode === 'foreground') {
        return { kind: 'terminal', queue: current.queue, record, delivery: 'foreground' };
      }
      try {
        const scan = await scanDeliveryPackets(fs);
        const packet = scan.packets.find(p => p.members.some(m => m.taskId === record!.taskId));
        if (packet === undefined) {
          return { kind: 'terminal', queue: current.queue, record, delivery: 'pending' };
        }
        const submission = await readDeliverySubmission(fs, packet.packetId);
        return {
          kind: 'terminal',
          queue: current.queue,
          record,
          delivery: submission.kind === 'found' ? 'submitted' : 'pending',
          packetId: packet.packetId,
          ...(submission.kind === 'unknown' ? { evidence: submission } : {}),
        };
      } catch (error) {
        // silent: the original delivery-query error is returned as evidence.
        return { kind: 'terminal', queue: current.queue, record, delivery: 'unknown', evidence: error };
      }
    },
  };
}
