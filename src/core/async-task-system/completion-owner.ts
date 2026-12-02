/**
 * Phase 2296 Step R1: the ATS-internal completion owner.
 *
 * One object per AsyncTaskSystem owns the shared mutation queue, the single
 * completion committer, the pending-confirmation retry set, the packet preparer
 * and the delivery driver. Producers only call `complete`; they never create
 * packets, wake the driver, or move task directories by hand.
 *
 * The owner never calls Assembly/Memory back. Durable task/completion/packet
 * records remain the recovery authority; the in-memory retry set only keeps the
 * running handle while a confirmation is still pending.
 */

import type { FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import {
  createTaskCompletionCommitter,
  type CompletionCommitReceipt,
  type TaskCompletionCommitOptions,
} from './completion-commit.js';
import {
  readTaskCompletionRecord,
  type TaskCompletionRecord,
} from './processed-result-store.js';
import {
  createDeliveryPacketPreparer,
  type DeliveryPacketPreparer,
} from './delivery-packet-store.js';
import { TaskMutationQueue } from './task-mutation-queue.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
} from './dirs.js';
import type { TaskCompletionResult } from './result-delivery-types.js';
import type { SubAgentTask, ToolTask, TaskDeliveryDriverLifecycle } from './types.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';

export interface TaskCompletionOwner {
  complete(
    task: SubAgentTask | ToolTask,
    result: TaskCompletionResult,
    options: TaskCompletionCommitOptions,
  ): Promise<CompletionCommitReceipt>;
  initialize(): Promise<void>;
  requestStop(): void;
  whenIdle(): Promise<void>;
}

/** Internal collaborator surface for the driver's completion-retry scan. */
export interface InternalTaskCompletionOwner extends TaskCompletionOwner {
  retryPendingCompletions(): Promise<void>;
}

export interface TaskCompletionOwnerDeps {
  readonly fs: FileSystem;
  readonly auditWriter: AuditLog;
  readonly deliveryDriver: TaskDeliveryDriverLifecycle;
  readonly now?: () => string;
  readonly mutationQueue?: TaskMutationQueue;
}

interface PendingCompletion {
  readonly task: SubAgentTask | ToolTask;
  readonly result: TaskCompletionResult;
  readonly options: TaskCompletionCommitOptions;
}

type AnyTask = SubAgentTask | ToolTask;

export function createTaskCompletionOwner(deps: TaskCompletionOwnerDeps): InternalTaskCompletionOwner {
  const { fs, auditWriter, deliveryDriver } = deps;
  const mutationQueue = deps.mutationQueue ?? new TaskMutationQueue();
  const committer = createTaskCompletionCommitter({
    fs,
    auditWriter,
    mutationQueue,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });
  const packetPreparer: DeliveryPacketPreparer = createDeliveryPacketPreparer({ fs });
  const pending = new Map<string, PendingCompletion>();
  let retryTail: Promise<void> = Promise.resolve();

  async function readTaskAt(path: string): Promise<AnyTask | undefined> {
    try {
      return JSON.parse(await fs.read(path)) as AnyTask;
    } catch {
      // silent: the caller distinguishes absence from a typed read error.
      return undefined;
    }
  }

  async function readTerminalTask(taskId: string): Promise<AnyTask | undefined> {
    return await readTaskAt(`${TASKS_QUEUES_DONE_DIR}/${taskId}.json`)
      ?? await readTaskAt(`${TASKS_QUEUES_FAILED_DIR}/${taskId}.json`);
  }

  async function ensurePacket(record: TaskCompletionRecord): Promise<void> {
    if (record.delivery !== 'inbox') return;
    const task = await readTerminalTask(String(record.taskId));
    if (task === undefined) {
      auditWriter.write(
        TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
        `taskId=${record.taskId}`,
        'stage=packet_source_missing',
        'error=completion is terminal but the task file is not in done/failed',
      );
      return;
    }
    try {
      await packetPreparer.preparePackets([{ task, completion: record }]);
    } catch (error) {
      // silent: the completion is durable; packet preparation is retried by the
      // driver's completion-retry scan, which calls this owner again.
      auditWriter.write(
        TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
        `taskId=${record.taskId}`,
        'stage=packet_prepare',
        `error=${formatErr(error)}`,
      );
    }
  }

  function wakeDriver(): void {
    const maybeWake = (deliveryDriver as { wake?: () => void }).wake;
    if (typeof maybeWake === 'function') maybeWake.call(deliveryDriver);
  }

  async function finalizeReceipt(taskId: string, receipt: CompletionCommitReceipt): Promise<void> {
    if (receipt.kind === 'committed') {
      pending.delete(taskId);
      await ensurePacket(receipt.record);
      wakeDriver();
      return;
    }
    if (receipt.kind === 'conflict' || receipt.kind === 'invalid_result') {
      pending.delete(taskId);
      auditWriter.write(
        TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
        `taskId=${taskId}`,
        `stage=completion_${receipt.kind}`,
      );
    }
  }

  async function retryPendingCompletions(): Promise<void> {
    retryTail = retryTail.then(async () => {
      for (const [taskId, item] of [...pending]) {
        const receipt = await committer.commitTaskCompletion(item.task, item.result, item.options);
        if (receipt.kind === 'committed') {
          pending.delete(taskId);
          await ensurePacket(receipt.record);
        } else if (receipt.kind === 'conflict' || receipt.kind === 'invalid_result') {
          pending.delete(taskId);
          auditWriter.write(
            TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
            `taskId=${taskId}`,
            `stage=completion_retry_${receipt.kind}`,
          );
        }
      }
    }, () => undefined);
    await retryTail;
  }

  async function recoverTerminalRecords(): Promise<void> {
    let entries;
    try {
      entries = await fs.list(TASKS_QUEUES_RESULTS_DIR, { includeDirs: true });
    } catch (error) {
      auditWriter.write(
        TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
        'stage=completion_recovery_list',
        `error=${formatErr(error)}`,
      );
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      const taskId = entry.name;
      let record: TaskCompletionRecord | undefined;
      try {
        record = await readTaskCompletionRecord(fs, taskId);
      } catch (error) {
        auditWriter.write(
          TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
          `taskId=${taskId}`,
          'stage=completion_recovery_read',
          `error=${formatErr(error)}`,
        );
        continue;
      }
      if (record === undefined) continue;

      // A task still in pending/running with a durable v2 record only needs its
      // directory advanced; never re-run its callback/processor.
      const activeTask = await readTaskAt(`${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`)
        ?? await readTaskAt(`${TASKS_QUEUES_RUNNING_DIR}/${taskId}.json`);
      if (activeTask !== undefined) {
        const receipt = await committer.commitTaskCompletion(activeTask, {
          content: record.result.content,
          isError: record.result.is_error,
          ...(record.result.error !== undefined ? { error: record.result.error } : {}),
          ...(record.result.metadata !== undefined ? { metadata: record.result.metadata } : {}),
        }, {
          terminal: record.terminal,
          disposition: record.disposition,
          delivery: record.delivery,
        });
        if (receipt.kind !== 'committed') {
          auditWriter.write(
            TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
            `taskId=${taskId}`,
            `stage=completion_recovery_advance`,
            `kind=${receipt.kind}`,
          );
          continue;
        }
      }
      await ensurePacket(record);
    }
  }

  return {
    async complete(task, result, options) {
      const taskId = String(task.id);
      // Register before the executor releases the result.
      pending.set(taskId, { task, result, options });
      const receipt = await committer.commitTaskCompletion(task, result, options);
      if (receipt.kind === 'pending_confirmation') {
        wakeDriver();
      } else {
        await finalizeReceipt(taskId, receipt);
      }
      return receipt;
    },
    async initialize() {
      await recoverTerminalRecords();
      await retryPendingCompletions();
      await deliveryDriver.initialize();
    },
    requestStop() {
      deliveryDriver.requestStop();
    },
    async whenIdle() {
      await deliveryDriver.whenIdle();
    },
    retryPendingCompletions,
  };
}
