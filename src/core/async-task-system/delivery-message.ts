/**
 * Phase 2296 Step D: message presentation for one immutable delivery packet.
 *
 * Single results (M02/M03) and aggregated batches (M04) are built from the same
 * frozen completion records. The message is the packet's only payload; every
 * send reuses the exact same bytes/identity/timestamp. Large results are
 * replaced by a reference to a durable `delivery-result.json` display copy that
 * includes error and recursive JSON metadata; the original result envelope is
 * never deleted or overwritten.
 */

import { isFileNotFound } from '../../foundation/fs/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type { InboxMessage, Priority } from '../../foundation/messaging/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { TASKS_QUEUES_RESULTS_DIR, DELIVERY_RESULT_FILE } from './dirs.js';
import { requireDurableRecordWrite, confirmExistingRecordDurability } from './execution-durability.js';
import type { TaskCompletionRecord } from './processed-result-store.js';
import type { JsonValue } from './result-delivery-types.js';
import type { SubAgentTask, ToolTask } from './types.js';
import { taskShortId } from './types.js';

/** ATS context-burden budget; the effective packet cap also respects Messaging. */
export const ATS_DELIVERY_BUDGET_BYTES = 32 * 1024;
/** M02/M03/M04 summary cap (Unicode code points, not UTF-16 units). */
export const DELIVERY_SUMMARY_MAX_CODE_POINTS = 500;
export const DELIVERY_BATCH_MAX_ITEMS = 20;

export const DELIVERY_RESULT_NOTE =
  'The complete tool result, including error details and metadata, is saved at resultRef. Read that file if needed.';
export const DELIVERY_BATCH_NOTICE =
  'The following asynchronous tasks have finished. Each item contains its result or links to the complete tool result.';

export type DeliveryPriority = Extract<Priority, 'high' | 'normal'>;

export interface DeliveryItemInput {
  readonly task: SubAgentTask | ToolTask;
  readonly completion: TaskCompletionRecord;
}

interface DeliveryItemBase {
  readonly schema_version: 2;
  readonly taskId: string;
  readonly fullTaskId: string;
  readonly task_state: 'done' | 'failed';
  readonly toolName?: string;
  readonly is_error: boolean;
}

export interface InlineDeliveryItem extends DeliveryItemBase {
  readonly result: string;
  readonly error?: string;
  readonly metadata?: Record<string, JsonValue>;
}

export interface ReferencedDeliveryItem extends DeliveryItemBase {
  readonly summary: string;
  readonly resultRef: string;
  readonly note: string;
}

export type DeliveryItem = InlineDeliveryItem | ReferencedDeliveryItem;

export interface DeliveryItemView extends DeliveryItemInput {
  readonly inline: DeliveryItem;
  readonly reference: ReferencedDeliveryItem;
  readonly resultRef: string;
}

/** Summary truncation is code-point based so multi-byte content is never split. */
export function summarizeDeliveryResult(content: string, maxCodePoints = DELIVERY_SUMMARY_MAX_CODE_POINTS): string {
  const points = Array.from(content);
  if (points.length <= maxCodePoints) return content;
  return points.slice(0, maxCodePoints).join('');
}

/** Parent-claw default clawspace-relative path to the complete display copy. */
export function deliveryResultRef(taskId: string): string {
  return `../${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${DELIVERY_RESULT_FILE}`;
}

export function deliveryPriority(input: DeliveryItemInput): DeliveryPriority {
  return input.completion.result.is_error ? 'high' : 'normal';
}

function baseItem(input: DeliveryItemInput): DeliveryItemBase {
  const toolName = input.task.kind === 'tool' ? input.task.toolName : undefined;
  return {
    schema_version: 2,
    taskId: String(taskShortId(input.task)),
    fullTaskId: String(input.task.id),
    task_state: input.completion.terminal,
    ...(toolName !== undefined ? { toolName } : {}),
    is_error: input.completion.result.is_error,
  };
}

export function buildInlineDeliveryItem(input: DeliveryItemInput): InlineDeliveryItem {
  const result = input.completion.result;
  return {
    ...baseItem(input),
    result: result.content,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
  };
}

export function buildReferencedDeliveryItem(
  input: DeliveryItemInput,
  summary: string,
): ReferencedDeliveryItem {
  return {
    ...baseItem(input),
    summary,
    resultRef: deliveryResultRef(String(input.task.id)),
    is_error: input.completion.result.is_error,
    note: DELIVERY_RESULT_NOTE,
  };
}

export function buildDeliveryItemView(input: DeliveryItemInput): DeliveryItemView {
  return {
    ...input,
    inline: buildInlineDeliveryItem(input),
    reference: buildReferencedDeliveryItem(
      input,
      summarizeDeliveryResult(input.completion.result.content),
    ),
    resultRef: deliveryResultRef(String(input.task.id)),
  };
}

export function buildSingleMessageContent(item: DeliveryItem): string {
  return JSON.stringify(item);
}

export function buildBatchMessageContent(packetId: string, items: readonly DeliveryItem[]): string {
  return JSON.stringify({
    schema_version: 2,
    aggregated: true,
    batchId: packetId,
    notice: DELIVERY_BATCH_NOTICE,
    items,
  });
}

export interface BuildInboxMessageParams {
  readonly packetId: string;
  readonly parentClawId: string;
  readonly priority: DeliveryPriority;
  readonly createdAt: string;
  readonly content: string;
}

/** Outer identity is frozen with the packet; every send reuses this object. */
export function buildDeliveryInboxMessage(params: BuildInboxMessageParams): InboxMessage {
  return {
    id: params.packetId,
    type: 'task_result',
    from: 'system',
    to: params.parentClawId,
    content: params.content,
    priority: params.priority,
    timestamp: params.createdAt,
  };
}

export class DeliveryReferenceError extends Error {
  readonly name: string = 'DeliveryReferenceError';

  constructor(
    readonly taskId: string,
    readonly path: string,
    readonly stage: 'read' | 'write' | 'confirm' | 'verify' | 'conflict',
    cause: unknown,
  ) {
    super(JSON.stringify({
      code: 'delivery_result_reference_failed',
      taskId,
      path,
      stage,
      error: formatErr(cause),
    }), { cause });
  }
}

function referenceBytes(record: TaskCompletionRecord): string {
  return JSON.stringify(record.result, null, 2);
}

/**
 * Ensure the complete display copy exists, is durable and matches the
 * authoritative completion record before a message may reference it.
 * Same bytes are confirmed and reused; different bytes are a typed conflict
 * and are never overwritten.
 */
export async function ensureDeliveryResultReference(
  fs: FileSystem,
  record: TaskCompletionRecord,
): Promise<string> {
  const taskId = String(record.taskId);
  const dir = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}`;
  const path = `${dir}/${DELIVERY_RESULT_FILE}`;
  const expected = referenceBytes(record);

  let current: string | undefined;
  try {
    current = await fs.read(path);
  } catch (error) {
    if (!isFileNotFound(error)) {
      throw new DeliveryReferenceError(taskId, path, 'read', error);
    }
  }

  if (current !== undefined) {
    if (current !== expected) {
      throw new DeliveryReferenceError(taskId, path, 'conflict', new Error('delivery-result.json differs from the completion record'));
    }
    try {
      confirmExistingRecordDurability(fs, { kind: 'delivery_result', path });
    } catch (error) {
      throw new DeliveryReferenceError(taskId, path, 'confirm', error);
    }
    return path;
  }

  try {
    await fs.ensureDir(dir);
    const receipt = await fs.writeAtomic(path, expected);
    requireDurableRecordWrite({ kind: 'delivery_result', path }, receipt);
  } catch (error) {
    throw new DeliveryReferenceError(taskId, path, 'write', error);
  }
  try {
    confirmExistingRecordDurability(fs, { kind: 'delivery_result', path });
  } catch (error) {
    throw new DeliveryReferenceError(taskId, path, 'confirm', error);
  }

  let readBack: string;
  try {
    readBack = await fs.read(path);
  } catch (error) {
    throw new DeliveryReferenceError(taskId, path, 'verify', error);
  }
  if (readBack !== expected) {
    throw new DeliveryReferenceError(taskId, path, 'verify', new Error('delivery-result.json read-back differs from written content'));
  }
  return path;
}

/** Test/consumer helper: verify the reference path resolves to readable bytes. */
export async function readDeliveryResultReference(fs: FileSystem, taskId: string): Promise<string | undefined> {
  const path = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${DELIVERY_RESULT_FILE}`;
  try {
    return await fs.read(path);
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw error;
  }
}
