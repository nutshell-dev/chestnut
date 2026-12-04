/**
 * Phase 2296 Step I: explicit v1 -> v2 completion migration.
 *
 * Ordering is part of the contract: the root protocol marker must already be
 * version 2 before this module writes any v2 envelope. Legacy bytes are backed
 * up (task + v1 envelope) with input hashes before the new record is written;
 * a transition record stores input and output hashes so a restart continues
 * idempotently. Old terminal history is classified but never auto-resent.
 *
 * Production initialization imports active historical results before execution recovery.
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
import { requireConfirmedQueueProtocol } from './queue-protocol.js';
import { hasConfirmedSentMarker, SENT_MARKER } from './result-delivery.js';
import { decodeMigratedExecResult, toMigratedTaskCompletion } from './migrated-exec-result.js';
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
  const exitBytes = await readOptional(fs, `${TASKS_QUEUES_RESULTS_DIR}/${taskId}/exit.json`);
  const sentBytes = await readOptional(fs, SENT_MARKER(taskId as import('./types.js').TaskId));
  if (sentBytes !== undefined) await hasConfirmedSentMarker(fs, taskId as import('./types.js').TaskId);
  const inputHashes: Record<string, string> = {
    [MIGRATION_TASK_FILE]: sha256Hex(taskBytes),
    ...(exitBytes !== undefined ? { 'exit.json': sha256Hex(exitBytes) } : {}),
    ...(sentBytes !== undefined ? { "result.txt.sent": sha256Hex(sentBytes) } : {}),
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
  if (exitBytes !== undefined) await writeBackup('exit.json', exitBytes);
  if (sentBytes !== undefined) await writeBackup("result.txt.sent", sentBytes);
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

  await requireConfirmedQueueProtocol(fs);

  let existingV2: TaskCompletionRecord | undefined;
  try { existingV2 = await readTaskCompletionRecord(fs, taskId); }
  catch (error) {
    const queue = await findTaskQueue(taskId, fs);
    if (queue === 'pending' || queue === 'running') {
      const source = `${queue === 'pending' ? TASKS_QUEUES_PENDING_DIR : TASKS_QUEUES_RUNNING_DIR}/${taskId}.json`;
      const backup = await backupLegacyBytes(fs, taskId, source);
      return { kind: 'not_migratable', reason: `completion unreadable: ${formatErr(error)}`, evidence: error, backupDir: backup.dir };
    }
    throw error;
  }
  if (existingV2 !== undefined) {
    confirmTaskCompletionDurability(fs, taskId);
    const receipt = await createTaskCompletionCommitter({ fs }).commitTaskCompletion(task,
      { content: existingV2.result.content, isError: existingV2.result.is_error,
        ...(existingV2.result.error !== undefined ? { error: existingV2.result.error } : {}),
        ...(existingV2.result.metadata !== undefined ? { metadata: existingV2.result.metadata } : {}) }, existingV2);
    if (receipt.kind !== 'committed') return { kind: 'pending_confirmation', receipt, backupDir: migrationDir(taskId) };
    await completeMigrationReceipt(fs, receipt.record);
    return { kind: 'already_migrated', record: receipt.record };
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

  let terminal = task.terminalState ?? (task.kind === 'tool' ? 'done' : envelope.isError ? 'failed' : 'done');
  if (task.kind === 'tool' && task.mode === 'migrated') {
    // A processed envelope describes command output, not proof of process exit.
    // Classify the backed-up owner fact; never turn missing/unknown exit into done.
    try {
      const exitBytes = await readOptional(fs, `${backup.dir}/exit.json`);
      if (exitBytes === undefined) return { kind: 'not_migratable', reason: 'migrated exec exit fact is absent', backupDir: backup.dir };
      const exit = decodeMigratedExecResult(exitBytes, taskId);
      if (exit.kind === 'legacy') return { kind: 'not_migratable', reason: 'migrated exec exit fact lacks termination details', backupDir: backup.dir };
      const completion = toMigratedTaskCompletion(exit.record, envelope.content, 'completed');
      if (completion.kind !== 'terminal') return { kind: 'not_migratable', reason: completion.reason, backupDir: backup.dir };
      terminal = completion.completion.terminal;
    } catch (error) {
      return { kind: 'not_migratable', reason: `migrated exec exit unreadable: ${formatErr(error)}`, evidence: error, backupDir: backup.dir };
    }
  }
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
    delivery: task.deliveryMode ?? 'inbox',
    legacySubmitted: backup.inputHashes['result.txt.sent'] !== undefined,
    completedAt: deps.now?.() ?? new Date().toISOString(),
  }, null, 2);
  const existingIntent = await readOptional(fs, intentPath);
  let intent: {
    completedAt: string;
    terminal: 'done' | 'failed';
    disposition: 'returned' | 'execution_failed';
    sourceEnvelopeHash: string;
    delivery: 'inbox' | 'foreground';
    legacySubmitted: boolean;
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
    delivery: intent.delivery,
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
  await completeMigrationReceipt(fs, receipt.record);
  return { kind: 'migrated', record: receipt.record, backupDir: backup.dir, outputHash };
}

/** Finish only an explicitly started conversion, including after a terminal move. */
export async function completeMigrationReceipt(fs: FileSystem, record: TaskCompletionRecord): Promise<void> {
  await requireConfirmedQueueProtocol(fs);
  const dir = migrationDir(record.taskId);
  const intentRaw = await readOptional(fs, `${dir}/conversion-intent.json`);
  if (intentRaw === undefined) return;
  const intent = JSON.parse(intentRaw);
  const manifest = JSON.parse(await fs.read(`${dir}/${MIGRATION_MANIFEST_FILE}`));
  if (intent.taskId !== record.taskId || intent.terminal !== record.terminal || intent.disposition !== record.disposition
    || intent.completedAt !== record.completedAt || manifest.taskId !== record.taskId) {
    throw new Error(`Migration authority mismatch for ${record.taskId}`);
  }
  // Verify original bytes as well as the manifest before consuming old delivery evidence.
  for (const [name, hash] of Object.entries(manifest.inputHashes)) {
    if (![MIGRATION_TASK_FILE, MIGRATION_ENVELOPE_FILE, 'result.txt.sent', 'exit.json'].includes(name)
      || sha256Hex(await fs.read(`${dir}/${name}`)) !== hash) throw new Error(`Migration backup mismatch: ${name}`);
  }
  const transitionPath = `${dir}/${MIGRATION_TRANSITION_FILE}`;
  const transition = JSON.stringify({ schema_version: 1, taskId: record.taskId,
    inputHashes: manifest.inputHashes, outputHash: sha256Hex(serializeTaskCompletionRecord(record)),
    completedAt: record.completedAt,
    legacySubmitted: manifest.inputHashes['result.txt.sent'] !== undefined }, null, 2);
  const existing = await readOptional(fs, transitionPath);
  if (existing !== undefined && existing !== transition) throw new Error(`Migration transition conflict for ${record.taskId}`);
  if (existing === undefined) requireDurableRecordWrite({ kind: 'result_envelope', path: transitionPath }, await fs.writeAtomic(transitionPath, transition));
  confirmExistingRecordDurability(fs, { kind: 'result_envelope', path: transitionPath });
}

/** Read-only legacy submission evidence; it never fabricates a Messaging attempt. */
export async function readLegacySubmission(fs: FileSystem, record: TaskCompletionRecord): Promise<boolean> {
  const raw = await readOptional(fs, `${migrationDir(record.taskId)}/${MIGRATION_TRANSITION_FILE}`);
  if (raw === undefined) return false;
  const receipt = JSON.parse(raw);
  if (receipt.schema_version !== 1 || receipt.taskId !== record.taskId
    || receipt.outputHash !== sha256Hex(serializeTaskCompletionRecord(record))) throw new Error('Invalid migration receipt');
  if (receipt.legacySubmitted !== true) return false;
  const sent = await fs.read(`${migrationDir(record.taskId)}/result.txt.sent`);
  if (sha256Hex(sent) !== receipt.inputHashes?.['result.txt.sent']) throw new Error('Invalid legacy submission backup');
  return true;
}
