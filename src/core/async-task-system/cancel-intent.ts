/** ATS-owned cancellation fact. Callers serialize it with other task mutations. */
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { TASKS_QUEUES_RESULTS_DIR, RESULT_ENVELOPE_FILE } from './dirs.js';
import { requireDurableRecordWrite, confirmExistingRecordDurability } from './execution-durability.js';
import { requireConfirmedQueueProtocol } from './queue-protocol.js';

interface CancelIntent {
  readonly version: 1;
  readonly taskId: string;
  readonly requestedAt: string;
  readonly sourceQueue: 'pending' | 'running';
}
const intentPath = (id: string): string => `${TASKS_QUEUES_RESULTS_DIR}/${id}/cancel-intent.json`;

export async function readCancelIntent(fs: FileSystem, id: string): Promise<CancelIntent | undefined> {
  let raw: string;
  try { raw = await fs.read(intentPath(id)); }
  catch (error) { if (isFileNotFound(error)) return undefined; throw error; }
  const value = JSON.parse(raw) as CancelIntent;
  if (value.version !== 1 || value.taskId !== id || !Number.isFinite(Date.parse(value.requestedAt))
    || (value.sourceQueue !== 'pending' && value.sourceQueue !== 'running')) {
    throw new Error(`Invalid cancel intent for ${id}`);
  }
  return value;
}

export async function persistCancelIntent(fs: FileSystem, id: string, sourceQueue: CancelIntent['sourceQueue']): Promise<void> {
  await requireConfirmedQueueProtocol(fs);
  const location = { kind: 'result_envelope' as const, path: intentPath(id) };
  if (await readCancelIntent(fs, id) === undefined) {
    await fs.ensureDir(`${TASKS_QUEUES_RESULTS_DIR}/${id}`);
    requireDurableRecordWrite(location, await fs.writeAtomic(location.path, JSON.stringify({
      version: 1, taskId: id, requestedAt: new Date().toISOString(), sourceQueue,
    })));
  }
  confirmExistingRecordDurability(fs, location);
}

/** Even unreadable/invalid authority must block execution, never mean absence. */
export async function hasCompletionArtifact(fs: FileSystem, id: string): Promise<boolean> {
  try { await fs.read(`${TASKS_QUEUES_RESULTS_DIR}/${id}/${RESULT_ENVELOPE_FILE}`); return true; }
  catch (error) { if (isFileNotFound(error)) return false; throw error; }
}
