/**
 * Phase 2296 Step I: explicit v1 -> v2 completion migration.
 *
 * Ordering is part of the contract: the root protocol marker must already be
 * version 2 before this module writes any v2 envelope. Legacy bytes are backed
 * up (task + v1 envelope) with input hashes before the new record is written;
 * a transition record stores input and output hashes so a restart continues
 * idempotently. Old terminal history is classified but never auto-resent.
 *
 * This module is a capability. It is not called by the running system until the
 * activation switch is flipped, and `QUEUE_PROTOCOL_SUPPORTED_VERSION` stays 1.
 */

import { formatErr, sha256Hex } from '../../foundation/node-utils/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  RESULT_ENVELOPE_FILE,
} from './dirs.js';
import {
  confirmTaskCompletionDurability,
  createProcessedResultStore,
  readTaskCompletionRecord,
  serializeTaskCompletionRecord,
  validateTaskCompletionResult,
  writeTaskCompletionRecord,
  type TaskCompletionRecord,
} from './processed-result-store.js';
import { createTaskCompletionCommitter } from './completion-commit.js';
import { requireDurableRecordWrite, confirmExistingRecordDurability } from './execution-durability.js';
import { requireActivatedQueueProtocol } from './queue-protocol.js';
import { readFullTaskId, type SubAgentTask, type ToolTask } from './types.js';

export const MIGRATION_DIR = 'migration-v2' as const;
export const MIGRATION_MANIFEST_FILE = 'manifest.json' as const;
export const MIGRATION_TASK_FILE = 'task.json' as const;
export const MIGRATION_ENVELOPE_FILE = RESULT_ENVELOPE_FILE;
export const MIGRATION_TRANSITION_FILE = 'migration.json' as const;

type AnyTask = SubAgentTask | ToolTask;

export type LegacyTaskMigrationResult =
  | { readonly kind: 'migrated'; readonly record: TaskCompletionRecord; readonly backupDir: string; readonly outputHash: string }
  | { readonly kind: 'already_migrated'; readonly record: TaskCompletionRecord; readonly backupDir?: string }
  | { readonly kind: 'historical_terminal'; readonly queue: 'done' | 'failed' }
  | { readonly kind: 'not_migratable'; readonly reason: string; readonly evidence?: unknown; readonly backupDir?: string }
  | { readonly kind: 'pending_confirmation'; readonly receipt: unknown; readonly backupDir: string };

export interface LegacyTaskMigrationDeps {
  readonly fs: FileSystem;
  readonly now?: () => string;
}

export interface LegacyTaskMigrationInput {
  readonly task: AnyTask;
}

interface BackupResult {
  readonly dir: string;
  readonly inputHashes: Readonly<Record<string, string>>;
}

function migrationDir(taskId: string): string {
  return `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${MIGRATION_DIR}`;
}

async function readOptional(fs: FileSystem, path: string): Promise<string | undefined> {
  try {
    return await fs.read(path);
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw error;
  }
}

async function backupLegacyBytes(fs: FileSystem, taskId: string, taskPath: string): Promise<BackupResult> {
  const dir = migrationDir(taskId);
  await fs.ensureDir(dir);
  const taskBytes = await fs.read(taskPath);
  const envelopePath = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`;
  const envelopeBytes = await readOptional(fs, envelopePath);
  const inputHashes: Record<string, string> = {
    [MIGRATION_TASK_FILE]: sha256Hex(taskBytes),
    ...(envelopeBytes !== undefined ? { [MIGRATION_ENVELOPE_FILE]: sha256Hex(envelopeBytes) } : {}),
  };

  const writeBackup = async (name: string, bytes: string): Promise<void> => {
    const path = `${dir}/${name}`;
    const existing = await readOptional(fs, path);
    if (existing !== undefined) {
      if (existing !== bytes) {
        throw new Error(`migration backup conflict for ${name}: existing bytes differ`);
      }
      confirmExistingRecordDurability(fs, { kind: 'result_envelope', path });
      return;
    }
    requireDurableRecordWrite(
      { kind: 'result_envelope', path },
      await fs.writeAtomic(path, bytes),
    );
    confirmExistingRecordDurability(fs, { kind: 'result_envelope', path });
  };

  await writeBackup(MIGRATION_TASK_FILE, taskBytes);
  if (envelopeBytes !== undefined) await writeBackup(MIGRATION_ENVELOPE_FILE, envelopeBytes);
  const manifestPath = `${dir}/${MIGRATION_MANIFEST_FILE}`;
  const manifest = JSON.stringify({ schema_version: 1, taskId, inputHashes }, null, 2);
  const existingManifest = await readOptional(fs, manifestPath);
  if (existingManifest !== undefined) {
    if (existingManifest !== manifest) throw new Error('migration backup manifest conflict');
    confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: manifestPath });
  } else {
    requireDurableRecordWrite(
      { kind: 'result_envelope', path: manifestPath },
      await fs.writeAtomic(manifestPath, manifest),
    );
    confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: manifestPath });
  }
  return { dir, inputHashes };
}

function findTaskQueue(taskId: string, fs: FileSystem): Promise<'pending' | 'running' | 'done' | 'failed' | 'absent'> {
  return (async () => {
    for (const [queue, dir] of [
      ['pending', TASKS_QUEUES_PENDING_DIR],
      ['running', TASKS_QUEUES_RUNNING_DIR],
      ['done', TASKS_QUEUES_DONE_DIR],
      ['failed', TASKS_QUEUES_FAILED_DIR],
    ] as const) {
      if (await fs.exists(`${dir}/${taskId}.json`)) return queue;
    }
    return 'absent';
  })();
}

function importedResult(envelope: { content: string; isError: boolean; metadata?: Record<string, string> }) {
  return {
    content: envelope.content,
    isError: envelope.isError,
    ...(envelope.metadata !== undefined ? { metadata: envelope.metadata } : {}),
  };
}

/**
 * Migrate one active legacy task with a complete v1 envelope. Root version must
 * already be 2. Returns typed outcomes; never executes a callback/processor.
 */
export async function migrateLegacyTaskToV2(
  deps: LegacyTaskMigrationDeps,
  input: LegacyTaskMigrationInput,
): Promise<LegacyTaskMigrationResult> {
  const { fs } = deps;
  const task = input.task;
  const taskId = String(task.id);

  await requireActivatedQueueProtocol(fs);

  const existingV2 = await readTaskCompletionRecord(fs, taskId).catch(() => undefined);
  if (existingV2 !== undefined) {
    confirmTaskCompletionDurability(fs, taskId);
    return { kind: 'already_migrated', record: existingV2 };
  }

  const queue = await findTaskQueue(taskId, fs);
  if (queue === 'done' || queue === 'failed') {
    // Old terminal is read-only history: no v2 write, no resend.
    return { kind: 'historical_terminal', queue };
  }
  if (queue === 'absent') {
    return { kind: 'not_migratable', reason: 'task is absent from lifecycle directories' };
  }

  const taskPath = `${queue === 'pending' ? TASKS_QUEUES_PENDING_DIR : TASKS_QUEUES_RUNNING_DIR}/${taskId}.json`;
  let backup: BackupResult;
  try {
    backup = await backupLegacyBytes(fs, taskId, taskPath);
  } catch (error) {
    return { kind: 'not_migratable', reason: `backup failed: ${formatErr(error)}`, evidence: error };
  }

  const envelope = await createProcessedResultStore(fs).read(task.id).catch(error => error as Error);
  if (envelope instanceof Error) {
    return { kind: 'not_migratable', reason: `v1 envelope unreadable: ${formatErr(envelope)}`, evidence: envelope, backupDir: backup.dir };
  }
  if (envelope === undefined) {
    return { kind: 'not_migratable', reason: 'no complete v1 envelope for active legacy task', backupDir: backup.dir };
  }

  const terminal = task.terminalState ?? (envelope.isError ? 'failed' : 'done');
  const disposition = terminal === 'done' ? 'returned' : 'execution_failed';
  const envelopePath = `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/${RESULT_ENVELOPE_FILE}`;
  const sourceEnvelopeHash = sha256Hex(await fs.read(envelopePath));

  // Conversion intent is durable BEFORE the v2 bytes. A restart reuses the
  // fixed completedAt/target selection and never re-derives business meaning.
  const intentPath = `${backup.dir}/conversion-intent.json`;
  const intentBody = JSON.stringify({
    schema_version: 1,
    taskId,
    sourceTaskHash: backup.inputHashes[MIGRATION_TASK_FILE],
    sourceEnvelopeHash,
    terminal,
    disposition,
    delivery: 'inbox',
    completedAt: deps.now?.() ?? new Date().toISOString(),
  }, null, 2);
  const existingIntent = await readOptional(fs, intentPath);
  let intent: {
    completedAt: string;
    terminal: 'done' | 'failed';
    disposition: 'returned' | 'execution_failed';
    sourceEnvelopeHash: string;
  };
  if (existingIntent !== undefined) {
    const parsed = JSON.parse(existingIntent) as typeof intent;
    if (parsed.sourceEnvelopeHash !== sourceEnvelopeHash) {
      return { kind: 'not_migratable', reason: 'conversion intent source hash no longer matches current envelope', backupDir: backup.dir };
    }
    intent = parsed;
  } else {
    requireDurableRecordWrite(
      { kind: 'result_envelope', path: intentPath },
      await fs.writeAtomic(intentPath, intentBody),
    );
    confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: intentPath });
    intent = JSON.parse(intentBody) as typeof intent;
  }

  const recordTaskId = readFullTaskId(taskId);
  if (recordTaskId === undefined) {
    return { kind: 'not_migratable', reason: 'task id is not a full UUID', backupDir: backup.dir };
  }
  const validated = validateTaskCompletionResult(importedResult(envelope));
  if (!validated.ok) {
    return { kind: 'not_migratable', reason: 'v1 envelope content is not a valid v2 result', evidence: validated.diagnostics, backupDir: backup.dir };
  }
  const record: TaskCompletionRecord = {
    schema_version: 2,
    taskId: recordTaskId,
    terminal: intent.terminal,
    disposition: intent.disposition,
    completedAt: intent.completedAt,
    delivery: 'inbox',
    result: {
      content: validated.value.content,
      is_error: validated.value.isError,
      ...(validated.value.error !== undefined ? { error: validated.value.error } : {}),
      ...(validated.value.metadata !== undefined ? { metadata: validated.value.metadata } : {}),
    },
  };

  // Atomic replacement at the SAME path: v1 bytes stay untouched on failure and
  // v2 is never rolled back to v1 once visible. The committer then confirms the
  // record and advances the lifecycle directory idempotently.
  const written = await writeTaskCompletionRecord(fs, record);
  requireDurableRecordWrite({ kind: 'result_envelope', path: envelopePath }, written);
  confirmTaskCompletionDurability(fs, taskId);
  const committer = createTaskCompletionCommitter({ fs, now: () => intent.completedAt });
  const receipt = await committer.commitTaskCompletion(task, {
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
    return { kind: 'pending_confirmation', receipt, backupDir: backup.dir };
  }

  const outputHash = sha256Hex(serializeTaskCompletionRecord(receipt.record));
  const transitionPath = `${backup.dir}/${MIGRATION_TRANSITION_FILE}`;
  const transition = JSON.stringify({
    schema_version: 1,
    taskId,
    inputHashes: backup.inputHashes,
    outputHash,
    completedAt: receipt.record.completedAt,
  }, null, 2);
  const existingTransition = await readOptional(fs, transitionPath);
  if (existingTransition !== undefined && existingTransition !== transition) {
    return { kind: 'not_migratable', reason: 'migration transition conflict', backupDir: backup.dir };
  }
  if (existingTransition === undefined) {
    requireDurableRecordWrite(
      { kind: 'result_envelope', path: transitionPath },
      await fs.writeAtomic(transitionPath, transition),
    );
    confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: transitionPath });
  }
  return { kind: 'migrated', record: receipt.record, backupDir: backup.dir, outputHash };
}
