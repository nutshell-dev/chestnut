/**
 * AsyncTaskSystem 资源命名空间 const (M#3 single owner)
 *
 * Canonical owner of task queue path constants per M#3.
 * Previously re-exported from foundation/paths.ts (phase 1105),
 * which violated M#5 (foundation knowing about L4 task concepts).
 * Now defined inline as canonical source.
 */

export const TASKS_QUEUES_PENDING_DIR = 'tasks/queues/pending' as const;
export const TASKS_QUEUES_RUNNING_DIR = 'tasks/queues/running' as const;
export const TASKS_QUEUES_DONE_DIR = 'tasks/queues/done' as const;
export const TASKS_QUEUES_FAILED_DIR = 'tasks/queues/failed' as const;
export const TASKS_QUEUES_RESULTS_DIR = 'tasks/queues/results' as const;
/**
 * Phase 1904 Step D: 跨 lifecycle 稳定身份 claim 目录。
 * claim 不随 pending→running→done/failed move，是同一 prepared fullId
 * 的唯一原子创建点（RACE-ATS-LIFECYCLE-CLAIM 治理）。
 */
export const TASKS_QUEUES_CLAIMS_DIR = 'tasks/queues/claims' as const;
export const TASKS_QUEUES_CANCELLATION_FAILURES_DIR = 'tasks/queues/cancellation-failures' as const;

// Phase 1396 Step J: durable post-process input + authoritative outcome envelope
export const POST_PROCESS_INPUT_FILE = 'post-process-input.json' as const;
// Phase 1396 Step L: legacy Step J read-only (recovery migration); new writer is RESULT_ENVELOPE_FILE
export const RESULT_META_FILE = 'result-meta.json' as const;
// Phase 1396 Step L: single-file authoritative final outcome (processed-result-store owner)
export const RESULT_ENVELOPE_FILE = 'result-envelope.json' as const;
// Phase 2296 Step C: complete display copy of the final result (incl. metadata).
// It is separate from exec's original result.txt/exit.json artifacts.
export const DELIVERY_RESULT_FILE = 'delivery-result.json' as const;
// phase 693 Step A: async-task 模块声明自家 ephemeral 资源 ignore list (M#3 single owner)
// Assembly 装配期 aggregate 各 owner 声明、注入 Snapshot ctor (per architecture §29)
// 用 dir prefix (trailing /) 形态：snapshot 按 dir 整忽略、与既有 TASKS_QUEUES_* (完整 path) 互补不重复
// phase 1489 Step B: tasks/sync/ 移出，由 Assembly 用 ClawIdentity 名称组合为跨 owner policy。
// phase 1490 Step B: tasks/subagents ignore 移出，归 SubAgent（其 canonical owner）声明。
export const TASK_SNAPSHOT_IGNORE: readonly string[] = [
  'tasks/queues/',
];
