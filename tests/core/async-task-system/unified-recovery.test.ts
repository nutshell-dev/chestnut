/**
 * Phase 2296 Step I: root-version ordering, explicit v1->v2 migration, legacy
 * terminal history and rollback baseline. Real NoFsyncFileSystem.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  RESULT_ENVELOPE_FILE,
} from '../../../src/core/async-task-system/dirs.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import type { ToolTask } from '../../../src/core/async-task-system/types.js';
import {
  TASKS_QUEUES_PROTOCOL_FILE,
  QUEUE_PROTOCOL_SUPPORTED_VERSION,
  activateQueueProtocol,
  assertQueueProtocol,
  readQueueProtocol,
  QueueProtocolUnavailableError,
  QueueProtocolUnsupportedError,
} from '../../../src/core/async-task-system/queue-protocol.js';
import {
  MIGRATION_DIR,
  MIGRATION_ENVELOPE_FILE,
  MIGRATION_MANIFEST_FILE,
  MIGRATION_TASK_FILE,
  MIGRATION_TRANSITION_FILE,
  migrateLegacyTaskToV2,
} from '../../../src/core/async-task-system/completion-migration.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';

const ID = '550e8401-e29b-41d4-a716-446655440601';

function task(overrides: Partial<ToolTask> = {}): ToolTask {
  return {
    kind: 'tool',
    id: makeFullTaskId(ID),
    shortId: makeShortTaskId(ID.slice(0, 8)),
    toolName: 'exec',
    args: {},
    parentClawDir: '/tmp/claw',
    parentClawId: 'parent-claw',
    createdAt: '2026-12-01T00:00:00.000Z',
    isIdempotent: false,
    maxRetries: 0,
    retryCount: 0,
    completionProtocol: 2,
    deliveryMode: 'inbox',
    ...overrides,
  };
}

describe('Phase 2296 Step I: startup migration and activation ordering', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NoFsyncFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-recovery-');
    clawDir = path.join(tmpDir, 'claw');
    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR]) {
      fs.mkdirSync(path.join(clawDir, dir), { recursive: true });
    }
    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function seedActive(queue: 'running' | 'pending' = 'running', overrides: Partial<ToolTask> = {}): void {
    fs.writeFileSync(
      path.join(clawDir, queue === 'running' ? TASKS_QUEUES_RUNNING_DIR : TASKS_QUEUES_PENDING_DIR, `${ID}.json`),
      JSON.stringify(task(overrides), null, 2),
    );
  }

  function seedV1(result: { content: string; is_error: boolean; metadata?: Record<string, string> } = { content: 'legacy result', is_error: false }): void {
    const dir = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, RESULT_ENVELOPE_FILE), JSON.stringify({ schema_version: 1, ...result }));
  }

  it('refuses migration before the root version is activated and writes no v2 data', async () => {
    seedActive();
    seedV1();
    await expect(migrateLegacyTaskToV2({ fs: nodeFs }, { task: task() }))
      .rejects.toBeInstanceOf(QueueProtocolUnavailableError);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, RESULT_ENVELOPE_FILE))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, RESULT_ENVELOPE_FILE), 'utf8')).schema_version).toBe(1);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, MIGRATION_DIR))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(false);
  });

  it('persists version 3 durably/idempotently and the rollback baseline then rejects it', async () => {
    await activateQueueProtocol(nodeFs, 3);
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 3, source: 'file' });
    const bytes = fs.readFileSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE), 'utf8');
    await activateQueueProtocol(nodeFs, 3);
    expect(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_PROTOCOL_FILE), 'utf8')).toBe(bytes);
    await expect(assertQueueProtocol(nodeFs, 1)).rejects.toBeInstanceOf(QueueProtocolUnsupportedError);
    expect(QUEUE_PROTOCOL_SUPPORTED_VERSION).toBe(3);
  });

  it('migrates an active v1 envelope after activation with backup hashes and no resend', async () => {
    seedActive('running', { terminalState: 'done' });
    seedV1({ content: 'legacy processed', is_error: false, metadata: { k: 'v' } });
    const taskBytes = fs.readFileSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`), 'utf8');
    const envelopeBytes = fs.readFileSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, RESULT_ENVELOPE_FILE), 'utf8');
    await activateQueueProtocol(nodeFs, 3);

    const result = await migrateLegacyTaskToV2({ fs: nodeFs, now: () => '2026-12-02T03:00:00.000Z' }, { task: task({ terminalState: 'done' }) });
    expect(result.kind).toBe('migrated');
    if (result.kind !== 'migrated') throw new Error('unexpected result');
    expect(result.record).toMatchObject({
      schema_version: 2,
      terminal: 'done',
      disposition: 'returned',
      result: { content: 'legacy processed', is_error: false, metadata: { k: 'v' } },
    });
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`))).toBe(true);

    const dir = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, MIGRATION_DIR);
    expect(fs.readFileSync(path.join(dir, MIGRATION_TASK_FILE), 'utf8')).toBe(taskBytes);
    expect(fs.readFileSync(path.join(dir, MIGRATION_ENVELOPE_FILE), 'utf8')).toBe(envelopeBytes);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, MIGRATION_MANIFEST_FILE), 'utf8'));
    expect(manifest.inputHashes[MIGRATION_TASK_FILE]).toBe(sha256Hex(taskBytes));
    expect(manifest.inputHashes[MIGRATION_ENVELOPE_FILE]).toBe(sha256Hex(envelopeBytes));
    const transition = JSON.parse(fs.readFileSync(path.join(dir, MIGRATION_TRANSITION_FILE), 'utf8'));
    expect(transition.outputHash).toHaveLength(64);
    expect(fs.existsSync(path.join(clawDir, 'inbox'))).toBe(false);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, 'delivery-packets'))).toBe(false);
  });

  it('is idempotent across a restart and does not duplicate backups or v2 writes', async () => {
    seedActive();
    seedV1();
    await activateQueueProtocol(nodeFs, 3);
    const first = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: task({ terminalState: 'done' }) });
    if (first.kind !== 'migrated') throw new Error('unexpected first');
    const v2Path = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, RESULT_ENVELOPE_FILE);
    const v2Bytes = fs.readFileSync(v2Path, 'utf8');
    const second = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: task({ terminalState: 'done' }) });
    expect(second.kind).toBe('already_migrated');
    if (second.kind !== 'already_migrated') throw new Error('unexpected second');
    expect(second.record.completedAt).toBe(first.record.completedAt);
    expect(fs.readFileSync(v2Path, 'utf8')).toBe(v2Bytes);
    expect(fs.readdirSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, MIGRATION_DIR)).sort())
      .toEqual([
        'conversion-intent.json',
        MIGRATION_ENVELOPE_FILE,
        MIGRATION_MANIFEST_FILE,
        MIGRATION_TASK_FILE,
        MIGRATION_TRANSITION_FILE,
      ].sort());
  });

  it.each(['missing', 'malformed', 'nonzero_exit'] as const)('classifies migrated exec from exit facts, preserving original bytes: %s', async kind => {
    const original = task({ mode: 'migrated', terminalState: 'failed' });
    seedActive('running', original);
    seedV1({ content: 'command output', is_error: true });
    const exitPath = `${TASKS_QUEUES_RESULTS_DIR}/${ID}/exit.json`;
    const exit = kind === 'malformed' ? '{broken' : JSON.stringify({ version: 1, taskId: ID,
      completedAt: '2026-12-02T00:00:00.000Z', classification: 'nonzero_exit', exitCode: 7 });
    if (kind !== 'missing') await nodeFs.writeAtomic(exitPath, exit);
    await activateQueueProtocol(nodeFs, 3);
    const result = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: original });
    if (kind === 'nonzero_exit') {
      expect(result.kind).toBe('migrated');
      expect(await readTaskCompletionRecord(nodeFs, ID)).toMatchObject({ terminal: 'done',
        disposition: 'returned', result: { content: 'command output', is_error: true } });
    } else {
      expect(result.kind).toBe('not_migratable');
      expect(JSON.parse(await nodeFs.read(`${TASKS_QUEUES_RESULTS_DIR}/${ID}/${RESULT_ENVELOPE_FILE}`)).schema_version).toBe(1);
      expect(await nodeFs.exists(`${TASKS_QUEUES_RUNNING_DIR}/${ID}.json`)).toBe(true);
    }
    if (kind !== 'missing') {
      expect(await nodeFs.read(`${TASKS_QUEUES_RESULTS_DIR}/${ID}/${MIGRATION_DIR}/exit.json`)).toBe(exit);
    }
  });

  it('classifies old terminal history without writing v2 or resending', async () => {
    const donePath = path.join(clawDir, TASKS_QUEUES_DONE_DIR, `${ID}.json`);
    fs.writeFileSync(donePath, JSON.stringify(task({ terminalState: 'done' })));
    seedV1();
    await activateQueueProtocol(nodeFs, 3);
    const result = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: task({ terminalState: 'done' }) });
    expect(result).toEqual({ kind: 'historical_terminal', queue: 'done' });
    expect(JSON.parse(fs.readFileSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, RESULT_ENVELOPE_FILE), 'utf8')).schema_version).toBe(1);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID, MIGRATION_DIR))).toBe(false);
  });

  it('backs up but does not fabricate a result when an active task has no v1 envelope', async () => {
    seedActive();
    await activateQueueProtocol(nodeFs, 3);
    const result = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: task() });
    expect(result.kind).toBe('not_migratable');
    if (result.kind !== 'not_migratable') throw new Error('unexpected');
    expect(result.reason).toContain('no complete v1 envelope');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`))).toBe(true);
    expect(await readTaskCompletionRecord(nodeFs, ID)).toBeUndefined();
    expect(fs.existsSync(path.join(clawDir, String(result.backupDir), MIGRATION_TASK_FILE))).toBe(true);
  });

  it('preserves a corrupt v1 envelope and stays non-terminal', async () => {
    seedActive();
    const dir = path.join(clawDir, TASKS_QUEUES_RESULTS_DIR, ID);
    fs.mkdirSync(dir, { recursive: true });
    const corrupt = '{ not json';
    fs.writeFileSync(path.join(dir, RESULT_ENVELOPE_FILE), corrupt);
    await activateQueueProtocol(nodeFs, 3);
    const result = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: task() });
    expect(result.kind).toBe('not_migratable');
    expect(fs.readFileSync(path.join(dir, RESULT_ENVELOPE_FILE), 'utf8')).toBe(corrupt);
    expect(fs.readFileSync(path.join(clawDir, String((result as { backupDir?: string }).backupDir), MIGRATION_ENVELOPE_FILE), 'utf8')).toBe(corrupt);
    await expect(readTaskCompletionRecord(nodeFs, ID)).rejects.toThrow(/corrupt/);
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_RUNNING_DIR, `${ID}.json`))).toBe(true);
  });

  it('imports a failed v1 result as failed/execution_failed', async () => {
    seedActive('pending', { terminalState: 'failed' });
    seedV1({ content: 'legacy failure', is_error: true });
    await activateQueueProtocol(nodeFs, 3);
    const result = await migrateLegacyTaskToV2({ fs: nodeFs }, { task: task({ terminalState: 'failed' }) });
    expect(result.kind).toBe('migrated');
    if (result.kind !== 'migrated') throw new Error('unexpected');
    expect(result.record.terminal).toBe('failed');
    expect(result.record.disposition).toBe('execution_failed');
    expect(fs.existsSync(path.join(clawDir, TASKS_QUEUES_FAILED_DIR, `${ID}.json`))).toBe(true);
  });
});
