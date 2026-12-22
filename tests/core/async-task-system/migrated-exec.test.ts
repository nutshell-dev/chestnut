/**
 * Phase 770 — AsyncTaskSystem migrated exec + createAsyncExecWrapper tests
 *
 * Covers:
 * - executeToolTask migrated path: monitor running process, deliver result.
 * - PID reuse detection via startTime mismatch.
 * - createAsyncExecWrapper: sync completion, soft timeout migration,
 *   partial output persistence, running task registration.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';

import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { executeToolTask } from '../../../src/core/async-task-system/tool-executor.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { createExecWithHandle, createExecTool, EXEC_TOOL_NAME, type ExecWithHandleArgs } from '../../../src/foundation/command-tool/exec.js';
import { createToolRegistry } from '../../../src/foundation/tools/index.js';
import { createPerTaskRegistry } from '../../../src/core/subagent/registry-helper.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { makeTaskSystemDeps } from '../../helpers/task-system.js';
import { TASKS_QUEUES_RESULTS_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR } from '../../../src/core/async-task-system/dirs.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import { ProcessExecError, PROCESS_EXEC_DEFAULT_TIMEOUT_MS, type ExecHandle, type ExecResult, type ExecutionIdentity } from '../../../src/foundation/process-exec/index.js';
import { getProcessStartTime } from '../../../src/foundation/process-exec/process-starttime.js';
import { isAlive } from '../../../src/foundation/process-exec/process-control.js';
import { isProcessGroupAlive } from '../../../src/foundation/process-exec/execution-group.js';
import type { ToolTask, TaskId } from '../../../src/core/async-task-system/types.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';

const ASYNC_SETTLE_TIMEOUT_MS = 5_000; // Allows background persistence and delivery on a loaded host.
const WAIT_POLL_INTERVAL_MS = 10; // Polls often enough without busy-waiting on task files.
const RETRY_BASE_DELAY_MS = 50; // Keeps the existing immediate test retry schedule.
const ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS = 1000; // Matches the existing bounded teardown budget.
const FAST_SOFT_TIMEOUT_MS = 100; // Migrates quickly while allowing process startup first.
const NO_MIGRATION_SOFT_TIMEOUT_MS = 10_000; // Long enough for commands intended to finish synchronously.
const SYNC_SUCCESS_TIMEOUT_MS = 5_000; // Explicit success paths need only a short command budget.
const ASSEMBLY_SOFT_TIMEOUT_MS = 60_000; // Assembly budget must not preempt the migration-policy override.
const POST_ABORT_SURVIVAL_OBSERVATION_MS = 150; // Gives a stray abort time to kill a surviving process.
const INDETERMINATE_SOFT_TIMEOUT_MS = 50; // Migrates before injecting indeterminate cleanup.
const INDETERMINATE_HARD_TIMEOUT_MS = 100; // Hard timeout follows immediately after migration.
const GROUP_HARD_TIMEOUT_MS = 500; // Enough time for group output before forced termination.
const DISTANT_HARD_TIMEOUT_MS = 5_000; // Stays beyond release-gated natural completion.

function sleepMs(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * Fake timers pause Date/setTimeout, but the wrapper still performs real async
 * queue-protocol I/O before spawning and arming its soft-timeout timer. If the
 * test advances the fake clock before that prelude completes, the soft timer is
 * registered at the already-advanced instant and migration never fires. Poll
 * real event-loop turns until the expected fake timers exist.
 */
async function waitForFakeTimersArmed(expected: number, label: string): Promise<void> {
  const startedAt = performance.now();
  while (vi.getTimerCount() < expected) {
    if (performance.now() - startedAt > ASYNC_SETTLE_TIMEOUT_MS) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

type TaskDirReader = (dir: string) => Promise<string[]>;
const taskDirReader: { readdir: TaskDirReader } = {
  readdir: (dir) => fs.readdir(dir),
};

async function waitForRunningTaskFile(
  dir: string,
  timeoutMs = ASYNC_SETTLE_TIMEOUT_MS,
  readdir: TaskDirReader = taskDirReader.readdir,
): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const names = await readdir(dir);
    const found = names.find(name => name.endsWith('.json'));
    if (found !== undefined) return found;
    await sleepMs(WAIT_POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for a running task file in ${dir}`);
}

const EXEC_CLEANUP_TIMEOUT_MS = 5_000; // Bounded cleanup wait; expiry triggers explicit termination.

type Settlement<T> =
  | { kind: 'resolved'; value: T }
  | { kind: 'rejected'; error: unknown };

function observeSettlement<T>(promise: Promise<T>): Promise<Settlement<T>> {
  return promise.then(
    value => ({ kind: 'resolved' as const, value }),
    error => ({ kind: 'rejected' as const, error }),
  );
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isExpectedAbortSettlement(settlement: Settlement<ExecResult>): boolean {
  return settlement.kind === 'rejected'
    && settlement.error instanceof ProcessExecError
    && settlement.error.termination?.trigger === 'abort'
    && settlement.error.termination.status === 'gone';
}

function isTerminatedGoneSettlement(settlement: Settlement<ExecResult>): boolean {
  return settlement.kind === 'rejected'
    && settlement.error instanceof ProcessExecError
    && settlement.error.termination?.status === 'gone';
}

function isTestInitiatedGoneSettlement(settlement: Settlement<ExecResult>): boolean {
  if (settlement.kind !== 'rejected' || !(settlement.error instanceof ProcessExecError)) return false;
  const termination = settlement.error.termination;
  return termination?.status === 'gone'
    && (termination.trigger === 'abort' || termination.trigger === 'caller_requested');
}

function retainFailure(failures: unknown[], error: unknown): void {
  const identityBearing = error !== null && (typeof error === 'object' || typeof error === 'function');
  if (identityBearing && failures.some(item => item === error)) return;
  failures.push(error);
}

async function terminateAndObserveHandle(
  handle: ExecHandle,
  failures: unknown[],
  timeoutMs: number,
): Promise<void> {
  try {
    const outcome = await settleWithin(
      handle.terminate('caller_requested'),
      timeoutMs,
      'test-owned execution termination',
    );
    if (outcome.status !== 'gone') {
      retainFailure(failures, new Error('test-owned execution termination is unconfirmed', { cause: outcome }));
    }
  } catch (error) {
    retainFailure(failures, error);
  }

  try {
    const finalSettlement = await settleWithin(
      observeSettlement(handle.promise),
      timeoutMs,
      'handle settlement after terminate',
    );
    if (finalSettlement.kind === 'rejected' && !isTestInitiatedGoneSettlement(finalSettlement)) {
      retainFailure(failures, finalSettlement.error);
    }
  } catch (error) {
    retainFailure(failures, error);
  }
}

async function runWithCleanup(
  exercise: () => Promise<void>,
  cleanup: (failures: unknown[]) => Promise<void>,
): Promise<void> {
  const failures: unknown[] = [];
  try {
    await exercise();
  } catch (error) {
    retainFailure(failures, error);
  }
  try {
    await cleanup(failures);
  } catch (error) {
    retainFailure(failures, error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'exec test and cleanup failed');
}

interface RunInProgressCleanup {
  parent: AbortController;
  execSettlement: Promise<Settlement<unknown>>;
  handle: () => ExecHandle | undefined;
  handleSettlement: () => Promise<Settlement<ExecResult>> | undefined;
  failures: unknown[];
  cleanupTimeoutMs?: number;
}

async function cleanupRunInProgress(input: RunInProgressCleanup): Promise<void> {
  const timeoutMs = input.cleanupTimeoutMs ?? EXEC_CLEANUP_TIMEOUT_MS;
  if (!input.parent.signal.aborted) {
    try {
      input.parent.abort(new Error('R2 cleanup: abort test-owned execution'));
    } catch (error) {
      retainFailure(input.failures, error);
    }
  }

  let handle = input.handle();
  let settlementPromise = input.handleSettlement();
  let observedSettlementPromise: Promise<Settlement<ExecResult>> | undefined;
  let settlement: Settlement<ExecResult> | undefined;
  const observeHandleBeforeTermination = async (): Promise<void> => {
    if (settlementPromise === undefined || settlementPromise === observedSettlementPromise) return;
    observedSettlementPromise = settlementPromise;
    try {
      settlement = await settleWithin(settlementPromise, timeoutMs, 'handle settlement');
      if (settlement.kind === 'rejected' && !isExpectedAbortSettlement(settlement)) {
        retainFailure(input.failures, settlement.error);
      }
    } catch (error) {
      retainFailure(input.failures, error);
    }
  };
  await observeHandleBeforeTermination();

  let toolSettlementObserved = false;
  const observeTool = async (label: string): Promise<void> => {
    if (toolSettlementObserved) return;
    try {
      const outcome = await settleWithin(input.execSettlement, timeoutMs, label);
      toolSettlementObserved = true;
      if (outcome.kind === 'rejected') retainFailure(input.failures, outcome.error);
    } catch (error) {
      retainFailure(input.failures, error);
    }
  };
  await observeTool('tool execution settlement');

  // Factory completion and tool settlement can cross an await. Re-read both so
  // a handle acquired during the tool wait cannot escape its cleanup consumer.
  handle = input.handle();
  settlementPromise = input.handleSettlement();
  await observeHandleBeforeTermination();

  if (handle !== undefined && (settlement === undefined || !isExpectedAbortSettlement(settlement))) {
    try {
      await terminateAndObserveHandle(handle, input.failures, timeoutMs);
    } catch (error) {
      retainFailure(input.failures, error);
    } finally {
      await observeTool('tool execution settlement after terminate');
    }
  }
}

interface MigratedCleanup {
  handle: () => ExecHandle | undefined;
  handleSettlement: () => Promise<Settlement<ExecResult>> | undefined;
  releaseFile: string;
  runningFile: string;
  failures: unknown[];
  cleanupTimeoutMs?: number;
}

async function cleanupMigratedExecution(input: MigratedCleanup): Promise<void> {
  const timeoutMs = input.cleanupTimeoutMs ?? EXEC_CLEANUP_TIMEOUT_MS;
  let mustTerminate = false;
  try {
    await fs.writeFile(input.releaseFile, 'go', 'utf-8');
  } catch (error) {
    retainFailure(input.failures, error);
    mustTerminate = true;
  }

  if (!mustTerminate) {
    try {
      await waitForOwnedRunningTaskGone(input.runningFile, ASYNC_SETTLE_TIMEOUT_MS);
    } catch (error) {
      retainFailure(input.failures, error);
      mustTerminate = true;
    }
  }

  if (mustTerminate) {
    const handle = input.handle();
    if (handle === undefined) {
      retainFailure(input.failures, new Error('cleanup has no held handle to terminate'));
    } else {
      await terminateAndObserveHandle(handle, input.failures, timeoutMs);
    }
  }

  const settlementPromise = input.handleSettlement();
  if (settlementPromise !== undefined) {
    try {
      const settlement = await settleWithin(settlementPromise, timeoutMs, 'migrated handle settlement');
      if (settlement.kind === 'rejected' && !isTestInitiatedGoneSettlement(settlement)) {
        retainFailure(input.failures, settlement.error);
      }
    } catch (error) {
      retainFailure(input.failures, error);
    }
  }
}

interface OwnedExecutionFallback {
  parent?: AbortController;
  abortReason?: Error;
  execSettlement?: Promise<Settlement<unknown>>;
  handle: () => ExecHandle | undefined;
  handleSettlement: () => Promise<Settlement<ExecResult>> | undefined;
  failures: unknown[];
  cleanupTimeoutMs?: number;
}

async function cleanupOwnedExecutionFallback(input: OwnedExecutionFallback): Promise<void> {
  const timeoutMs = input.cleanupTimeoutMs ?? EXEC_CLEANUP_TIMEOUT_MS;
  if (input.parent !== undefined && !input.parent.signal.aborted) {
    try {
      input.parent.abort(input.abortReason);
    } catch (error) {
      retainFailure(input.failures, error);
    }
  }

  const handle = input.handle();
  if (handle !== undefined) {
    await terminateAndObserveHandle(handle, input.failures, timeoutMs);
  }

  const settlementPromise = input.handleSettlement();
  if (settlementPromise !== undefined) {
    try {
      const settlement = await settleWithin(settlementPromise, timeoutMs, 'fallback handle settlement');
      if (settlement.kind === 'rejected' && !isTestInitiatedGoneSettlement(settlement)) {
        retainFailure(input.failures, settlement.error);
      }
    } catch (error) {
      retainFailure(input.failures, error);
    }
  }

  if (input.execSettlement !== undefined) {
    try {
      const settlement = await settleWithin(input.execSettlement, timeoutMs, 'fallback tool execution settlement');
      if (settlement.kind === 'rejected') retainFailure(input.failures, settlement.error);
    } catch (error) {
      retainFailure(input.failures, error);
    }
  }
}

function makeMockAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
  const events: Array<[string, ...(string | number)[]]> = [];
  const audit: AuditLog = {
    write: (type: string, ...cols: (string | number)[]) => { events.push([type, ...cols]); },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
  return { audit, events };
}

function makeBaseToolTask(id: TaskId): ToolTask {
  return {
    kind: 'tool',
    id,
    toolName: 'exec',
    args: { command: 'sleep 0.5' },
    parentClawDir: '/tmp/test-claw',
    parentClawId: 'test-claw',
    createdAt: new Date().toISOString(),
    isIdempotent: false,
    maxRetries: 0,
    retryCount: 0,
  };
}

async function waitUntilGone(file: string, timeoutMs = ASYNC_SETTLE_TIMEOUT_MS): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await fs.access(file);
    } catch {
      return;
    }
    await sleepMs(WAIT_POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for ${file} to disappear`);
}

const ownedRunningTaskAccess = {
  access: (file: string): Promise<void> => fs.access(file),
};

async function waitForOwnedRunningTaskGone(
  file: string,
  timeoutMs = ASYNC_SETTLE_TIMEOUT_MS,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await ownedRunningTaskAccess.access(file);
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
    await sleepMs(WAIT_POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for ${file} to disappear`);
}

describe('executeToolTask migrated path', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `migrated-exec-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;
    auditEvents = mockAudit.events;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  it('should wait for migrated process to exit and deliver persisted result', async () => {
    const releaseFile = path.join(tmpDir, 'release-migrated-result');
    const proc = spawn('sh', ['-c', 'while [ ! -f "$1" ]; do sleep 0.01; done', '_', releaseFile], { stdio: 'ignore' });
    const pid = proc.pid!;
    const startTime = getProcessStartTime(pid);

    const taskId = makeFullTaskId(randomUUID());
    const partialOutput = 'partial output before migration\n';
    await fs.mkdir(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, taskId), { recursive: true });
    await fs.writeFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, taskId, 'result.txt'), partialOutput);

    const task: ToolTask = {
      ...makeBaseToolTask(taskId),
      mode: 'migrated',
      migratedPid: pid,
      migratedStartTime: startTime,
    };

    // executeToolTask assumes the running file already exists (moved from pending).
    await fs.mkdir(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR), { recursive: true });
    await fs.writeFile(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${taskId}.json`), JSON.stringify(task));

    const controller = new AbortController();
    const execution = executeToolTask(
      task,
      () => Promise.resolve({ success: true, content: 'unused' }),
      controller.signal,
      {
        fs: nodeFs,
        auditWriter: audit,
        retryBaseDelayMs: RETRY_BASE_DELAY_MS,
        moveTaskToDone: async (id) => {
          await fs.mkdir(path.join(tmpDir, TASKS_QUEUES_DONE_DIR), { recursive: true });
          await fs.rename(
            path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${id}.json`),
            path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${id}.json`),
          );
        },
        moveTaskToFailed: async (id) => {
          await fs.mkdir(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR), { recursive: true });
          await fs.rename(
            path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${id}.json`),
            path.join(tmpDir, TASKS_QUEUES_FAILED_DIR, `${id}.json`),
          );
        },
      },
    );
    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await execution;

    const doneFile = path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${taskId}.json`);
    expect(await fs.stat(doneFile).then(() => true).catch(() => false)).toBe(true);
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_COMPLETED)).toBe(true);
  });

  it('should detect PID reuse via startTime mismatch and fail task', async () => {
    // Use a live process with a deliberately stale persisted startTime; L1
    // observes the mismatch without ATS calling getProcessStartTime itself.
    const proc = spawn('sleep', ['5'], { stdio: 'ignore' });
    const pid = proc.pid!;

    try {
      const taskId = makeFullTaskId(randomUUID());
      const task: ToolTask = {
        ...makeBaseToolTask(taskId),
        mode: 'migrated',
        migratedPid: pid,
        migratedStartTime: 'Sat May 18 10:30:00 2026',
      };

      await fs.mkdir(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR), { recursive: true });
      await fs.writeFile(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${taskId}.json`), JSON.stringify(task));

      const controller = new AbortController();
      await executeToolTask(
        task,
        () => Promise.resolve({ success: true, content: 'unused' }),
        controller.signal,
        {
          fs: nodeFs,
          auditWriter: audit,
          retryBaseDelayMs: RETRY_BASE_DELAY_MS,
          moveTaskToDone: async () => { throw new Error('should not move to done'); },
          moveTaskToFailed: async (id) => {
            await fs.mkdir(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR), { recursive: true });
            await fs.writeFile(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR, `${id}.json`), JSON.stringify(task));
          },
        },
      );

      const failedFile = path.join(tmpDir, TASKS_QUEUES_FAILED_DIR, `${taskId}.json`);
      expect(await fs.stat(failedFile).then(() => true).catch(() => false)).toBe(true);
      expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_PID_REUSED)).toBe(true);
    } finally {
      proc.kill('SIGKILL');
      vi.restoreAllMocks();
    }
  });
});

describe('createAsyncExecWrapper', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;
  let system: AsyncTaskSystem;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `async-exec-wrapper-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;
    auditEvents = mockAudit.events;

    system = new AsyncTaskSystem(tmpDir, nodeFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
  });

  afterEach(async () => {
    await system.shutdown(ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });




  it('should return sync result for short command', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'echo hi' }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('hi');
    const doneFiles = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_DONE_DIR));
    expect(doneFiles.some(name => name.endsWith('.json'))).toBe(true);
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.EXEC_IDENTITY_CHECKPOINTED)).toBe(true);
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.EXEC_CHECKPOINT_COMPLETED_SYNC)).toBe(true);
  });

  it('should return taskId for long command (soft timeout) and not kill process', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-long-taskid');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'while [ ! -f release-long-taskid ]; do sleep 0.01; done; echo done',
    }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toMatch(/Execution moved to async\. Task:/);
    expect(result.metadata).toMatchObject({ async: true, migrated: true });
    expect(typeof result.metadata?.taskId).toBe('string');
    expect(typeof result.metadata?.fullTaskId).toBe('string');

    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;

    // Agent-visible content uses the shortId.
    expect(result.content).toContain(shortId);

    // Running task file should exist immediately after migration (persistence uses fullId).
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    expect(await fs.stat(runningFile).then(() => true).catch(() => false)).toBe(true);

    // Migrated audit should have been emitted.
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_REGISTERED)).toBe(true);

    // Wait for the background chain to finish and move the running file to done.
    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    // The durable result file exists from identity checkpoint and is updated by the replaying subscription.
    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
    expect(await fs.stat(resultFile).then(() => true).catch(() => false)).toBe(true);

    const doneFile = path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`);
    expect(await fs.stat(doneFile).then(() => true).catch(() => false)).toBe(true);
  });

  it('phase 1863 (AT-D9/H1): migratable=false 声明 → soft 超时即终止（不建迁移任务）', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
      migrationPolicy: { migratable: false },
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'sleep 5' }, ctx);

    // 终止语义 = 显式 timeout 语义（复用既有路径）：超时被 L1 终止 → ProcessExecError 归类
    expect(result.success).toBe(false);
    expect(result.content).toContain('[command]: sleep 5');

    // 不建迁移任务：无 TASK_MIGRATED_* 事件族、无 running/ 文件、无 done/ 文件
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_REGISTERED)).toBe(false);
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.EXEC_IDENTITY_CHECKPOINTED)).toBe(false);
    const runningEntries = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR)).catch(() => []);
    expect(runningEntries.filter(n => n.endsWith('.json'))).toHaveLength(0);
    const doneEntries = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_DONE_DIR)).catch(() => []);
    expect(doneEntries.filter(n => n.endsWith('.json'))).toHaveLength(0);
  });

  it('phase 1863 (AT-D9/H1): migratable=false + softTimeoutMs 覆盖生效（声明预算为命令时限）', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: ASSEMBLY_SOFT_TIMEOUT_MS,          // 装配级预算：足够长，不应生效
      migrationPolicy: { migratable: false, softTimeoutMs: FAST_SOFT_TIMEOUT_MS },   // 声明覆盖：100ms 即终止
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'sleep 5' }, ctx);

    expect(result.success).toBe(false);
    // 由声明预算（100ms）终止、而非装配预算（60s）；验证终止结果本身，
    // 不把真实子进程调度耗时当作契约。
  });

  it('should deliver full output after migration', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    // Produce 20 lines of output; the release-file gate tail (not duration)
    // guarantees migration fires before the process exits.
    const releaseFile = path.join(tmpDir, 'release-full-output');
    const command = 'for i in $(seq 1 10); do echo "line $i"; done; while [ ! -f release-full-output ]; do sleep 0.01; done; for i in $(seq 11 20); do echo "line $i"; done';
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command }, ctx);

    expect(result.success).toBe(true);
    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');

    // Wait for the background chain to finish and move the task to done.
    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    const output = await fs.readFile(resultFile, 'utf-8');
    for (let i = 1; i <= 20; i += 1) {
      expect(output).toContain(`line ${i}`);
    }
  });

  it('writes exit.json marker when migrated process exits cleanly', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    // Release-file 门控进程退出（4f6c334f6 同文件先例）：保证软超时迁移必先于进程结束，
    // 消除高负载下 timer 延迟越过进程退出 → 同步路径无 fullTaskId 的 race。
    const releaseFile = path.join(tmpDir, 'release-clean-exit');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'while [ ! -f release-clean-exit ]; do sleep 0.01; done; echo done',
    }, ctx);

    expect(result.success).toBe(true);
    const fullId = result.metadata?.fullTaskId as string;
    expect(fullId).toBeTruthy();
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const exitMarkerFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json');

    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    const exitMarker = JSON.parse(await fs.readFile(exitMarkerFile, 'utf-8'));
    expect(exitMarker).toMatchObject({
      version: 1,
      taskId: fullId,
      classification: 'success',
      exitCode: 0,
    });
    expect(typeof exitMarker.completedAt).toBe('string');
  });

  it('should include post-migration output', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-post-migration');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'echo before; while [ ! -f release-post-migration ]; do sleep 0.01; done; echo after' }, ctx);

    expect(result.success).toBe(true);
    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');

    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    const output = await fs.readFile(resultFile, 'utf-8');
    expect(output).toContain('before');
    expect(output).toContain('after');
  });

  it('should deliver output when process exits with error', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-exit-error');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'echo partial; while [ ! -f release-exit-error ]; do sleep 0.01; done; exit 1',
    }, ctx);

    expect(result.success).toBe(true);
    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');

    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    const output = await fs.readFile(resultFile, 'utf-8');
    expect(output).toContain('partial');
    expect(output).toMatch(/Process exited with error/i);
    const exitRecord = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json'), 'utf-8'));
    expect(exitRecord).toMatchObject({
      version: 1,
      taskId: fullId,
      classification: 'nonzero_exit',
      exitCode: 1,
    });
  });




  it('should respect AbortSignal', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const controller = new AbortController();
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });

    // Start a long command and abort immediately.
    const execPromise = tool.execute({ command: 'sleep 5' }, ctx);
    controller.abort();

    const result = await execPromise;
    expect(result.success).toBe(false);
    expect(result.content).toMatch(/aborted/i);
  });


  it('forwards the parent abort reason to the execution factory before migration', async () => {
    const reason = new Error('cancel-before-migration');
    const entered = deferred();
    let proxySignal: AbortSignal | undefined;
    let heldHandle: ExecHandle | undefined;
    let handleSettlement: Promise<Settlement<ExecResult>> | undefined;
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args, ctx) => {
        proxySignal = ctx.signal;
        const handle = await execWithHandle(args, ctx);
        heldHandle = handle;
        handleSettlement = observeSettlement(handle.promise);
        entered.resolve();
        return handle;
      },
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });
    const controller = new AbortController();
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });

    const execPromise = tool.execute({
      command: 'while [ ! -f release-before-migration ]; do sleep 0.01; done',
    }, ctx);
    const execSettlement = observeSettlement(execPromise);

    await runWithCleanup(async () => {
      const first = await settleWithin(Promise.race([
        entered.promise.then(() => ({ kind: 'entered' as const })),
        execSettlement,
      ]), EXEC_CLEANUP_TIMEOUT_MS, 'factory entry or early settlement');
      if (first.kind !== 'entered') {
        if (first.kind === 'rejected') throw first.error;
        throw new Error('execution resolved before the factory entered');
      }

      await waitForRunningTaskFile(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR));
      controller.abort(reason);

      const resultSettlement = await execSettlement;
      if (resultSettlement.kind === 'rejected') throw resultSettlement.error;
      const result = resultSettlement.value;
      expect(proxySignal?.reason).toBe(reason);
      expect(result.success).toBe(false);
      expect(result.content).toMatch(/aborted/i);
      const termEvents = auditEvents.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION);
      expect(termEvents).toHaveLength(1);
      expect(termEvents[0]).toContain('trigger=abort');
      expect(termEvents[0]).toContain('context=caller_abort');
      expect(termEvents[0].some(c => c === 'status=gone')).toBe(true);
    }, async failures => {
      await cleanupRunInProgress({
        parent: controller,
        execSettlement,
        handle: () => heldHandle,
        handleSettlement: () => handleSettlement,
        failures,
      });
    });
  });

  it('should not kill process when original signal aborts after migration', async () => {
    let proxySignal: AbortSignal | undefined;
    let heldHandle: ExecHandle | undefined;
    let handleSettlement: Promise<Settlement<ExecResult>> | undefined;
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args, ctx) => {
        proxySignal = ctx.signal;
        const handle = await execWithHandle(args, ctx);
        heldHandle = handle;
        handleSettlement = observeSettlement(handle.promise);
        return handle;
      },
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const controller = new AbortController();
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });

    const releaseFile = path.join(tmpDir, 'release-abort-survive');
    let runningFile: string | undefined;
    await runWithCleanup(async () => {
      const result = await tool.execute({
        command: 'while [ ! -f release-abort-survive ]; do sleep 0.01; done; echo survived',
      }, ctx);
      expect(result.success).toBe(true);
      expect(result.content).toMatch(/Execution moved to async\. Task:/);

      const fullId = result.metadata?.fullTaskId as string;
      runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
      const task = JSON.parse(await fs.readFile(runningFile, 'utf-8'));
      // phase 1269 Step E: v1 execution-group identity replaces migratedPid.
      const pid = task.migratedExecution.leaderPid as number;
      expect(pid).toBeGreaterThan(0);

      // Abort the original turn signal after migration with an explicit reason.
      const reason = new Error('parent cancelled after migration');
      controller.abort(reason);
      await sleepMs(POST_ABORT_SURVIVAL_OBSERVATION_MS);

      // The proxy was detached from the parent, so the reason never reaches it and
      // the process must still be alive because we detached the proxy signal.
      expect(proxySignal?.aborted).toBe(false);
      expect(isAlive(pid)).toBe(true);

      // Wait for the process to finish naturally and the background chain to deliver output.
      await fs.writeFile(releaseFile, 'go', 'utf-8');
      await waitForOwnedRunningTaskGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

      const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
      const output = await fs.readFile(resultFile, 'utf-8');
      expect(output).toContain('survived');
    }, async failures => {
      await cleanupMigratedExecution({
        handle: () => heldHandle,
        handleSettlement: () => handleSettlement,
        releaseFile,
        runningFile: runningFile ?? path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, 'missing-running-task.json'),
        failures,
      });
    });
  });

  describe('Phase 2275 R2: failure exits settle owned execution', () => {

    it('aborts and settles a real execution when the running-file wait fails', async () => {
      const ioError = Object.assign(new Error('EIO: injected running-dir read'), { code: 'EIO' });
      const entered = deferred();
      let proxySignal: AbortSignal | undefined;
      let heldHandle: ExecHandle | undefined;
      let handleSettlement: Promise<Settlement<ExecResult>> | undefined;
      const execWithHandle = createExecWithHandle();
      const tool = system.createAsyncExecWrapper({
        execWithHandle: async (args, ctx) => {
          proxySignal = ctx.signal;
          const handle = await execWithHandle(args, ctx);
          heldHandle = handle;
          handleSettlement = observeSettlement(handle.promise);
          entered.resolve();
          return handle;
        },
        softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
      });
      const controller = new AbortController();
      const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });
      const execSettlement = observeSettlement(tool.execute({
        command: 'while [ ! -f release-r2-wait-failure ]; do sleep 0.01; done',
      }, ctx));

      await runWithCleanup(async () => {
        await entered.promise;
        const spy = vi.spyOn(taskDirReader, 'readdir').mockRejectedValueOnce(ioError);
        try {
          await expect(runWithCleanup(async () => {
            await waitForRunningTaskFile(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR));
          }, async failures => {
            await cleanupRunInProgress({
              parent: controller,
              execSettlement,
              handle: () => heldHandle,
              handleSettlement: () => handleSettlement,
              failures,
            });
          })).rejects.toBe(ioError);
        } finally {
          spy.mockRestore();
        }

        expect(controller.signal.aborted).toBe(true);
        expect(proxySignal?.reason).toBeInstanceOf(Error);
        const settlement = await settleWithin(
          handleSettlement!,
          EXEC_CLEANUP_TIMEOUT_MS,
          'handle settlement after wait failure',
        );
        expect(isExpectedAbortSettlement(settlement)).toBe(true);
        const identity = heldHandle?.identity;
        expect(identity).toBeDefined();
        expect(isProcessGroupAlive(identity!.processGroupId)).toBe(false);
      }, async failures => {
        await cleanupOwnedExecutionFallback({
          parent: controller,
          abortReason: new Error('R2 fault-test outer cleanup'),
          execSettlement,
          handle: () => heldHandle,
          handleSettlement: () => handleSettlement,
          failures,
        });
      });
    });

    it('aborts and settles when a pre-cancel assertion fails', async () => {
      const entered = deferred();
      let heldHandle: ExecHandle | undefined;
      let handleSettlement: Promise<Settlement<ExecResult>> | undefined;
      const execWithHandle = createExecWithHandle();
      const tool = system.createAsyncExecWrapper({
        execWithHandle: async (args, ctx) => {
          const handle = await execWithHandle(args, ctx);
          heldHandle = handle;
          handleSettlement = observeSettlement(handle.promise);
          entered.resolve();
          return handle;
        },
        softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
      });
      const controller = new AbortController();
      const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });
      const execSettlement = observeSettlement(tool.execute({
        command: 'while [ ! -f release-r2-pre-cancel-failure ]; do sleep 0.01; done',
      }, ctx));

      await runWithCleanup(async () => {
        await entered.promise;
        const originalError = new Error('R2 pre-cancel assertion failed');
        await expect(runWithCleanup(async () => {
          throw originalError;
        }, async failures => {
          await cleanupRunInProgress({
            parent: controller,
            execSettlement,
            handle: () => heldHandle,
            handleSettlement: () => handleSettlement,
            failures,
          });
        })).rejects.toBe(originalError);

        expect(controller.signal.aborted).toBe(true);
        const settlement = await settleWithin(
          handleSettlement!,
          EXEC_CLEANUP_TIMEOUT_MS,
          'pre-cancel failure handle settlement',
        );
        expect(isExpectedAbortSettlement(settlement)).toBe(true);
        const identity = heldHandle?.identity;
        expect(identity).toBeDefined();
        expect(isProcessGroupAlive(identity!.processGroupId)).toBe(false);
      }, async failures => {
        await cleanupOwnedExecutionFallback({
          parent: controller,
          abortReason: new Error('R2 pre-cancel outer cleanup'),
          execSettlement,
          handle: () => heldHandle,
          handleSettlement: () => handleSettlement,
          failures,
        });
      });
    });

    it('releases and waits for natural completion when a post-handoff assertion fails', async () => {
      let heldHandle: ExecHandle | undefined;
      let handleSettlement: Promise<Settlement<ExecResult>> | undefined;
      const execWithHandle = createExecWithHandle();
      const tool = system.createAsyncExecWrapper({
        execWithHandle: async (args, ctx) => {
          const handle = await execWithHandle(args, ctx);
          heldHandle = handle;
          handleSettlement = observeSettlement(handle.promise);
          return handle;
        },
        softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
      });
      const controller = new AbortController();
      const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });
      const releaseFile = path.join(tmpDir, 'release-r2-post-handoff-failure');

      await runWithCleanup(async () => {
        const result = await tool.execute({
          command: 'while [ ! -f release-r2-post-handoff-failure ]; do sleep 0.01; done; echo survived',
        }, ctx);
        expect(result.success).toBe(true);
        const fullId = result.metadata?.fullTaskId as string;
        const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
        const originalError = new Error('R2 post-handoff assertion failed');

        const caught = await runWithCleanup(async () => {
          throw originalError;
        }, async failures => {
          await cleanupMigratedExecution({
            handle: () => heldHandle,
            handleSettlement: () => handleSettlement,
            releaseFile,
            runningFile,
            failures,
          });
        }).then(() => undefined, error => error);

        expect(caught).toBe(originalError);
        const settlement = await settleWithin(
          handleSettlement!,
          EXEC_CLEANUP_TIMEOUT_MS,
          'natural completion handle settlement',
        );
        expect(settlement.kind).toBe('resolved');
        const identity = heldHandle?.identity;
        expect(identity).toBeDefined();
        expect(isProcessGroupAlive(identity!.processGroupId)).toBe(false);
        const output = await fs.readFile(
          path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt'),
          'utf-8',
        );
        expect(output).toContain('survived');
      }, async failures => {
        await cleanupOwnedExecutionFallback({
          handle: () => heldHandle,
          handleSettlement: () => handleSettlement,
          failures,
        });
      });
    });

    it('terminates a migrated execution and preserves both errors when release fails', async () => {
      let heldHandle: ExecHandle | undefined;
      let handleSettlement: Promise<Settlement<ExecResult>> | undefined;
      const execWithHandle = createExecWithHandle();
      const tool = system.createAsyncExecWrapper({
        execWithHandle: async (args, ctx) => {
          const handle = await execWithHandle(args, ctx);
          heldHandle = handle;
          handleSettlement = observeSettlement(handle.promise);
          return handle;
        },
        softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
      });
      const controller = new AbortController();
      const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });
      const releaseFile = path.join(tmpDir, 'release-r2-write-failure');
      await fs.mkdir(releaseFile, { recursive: true });

      await runWithCleanup(async () => {
        const result = await tool.execute({
          command: 'while [ ! -f release-r2-write-failure ]; do sleep 0.01; done; echo survived',
        }, ctx);
        expect(result.success).toBe(true);
        const fullId = result.metadata?.fullTaskId as string;
        const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
        const originalError = new Error('R2 post-handoff assertion failed');

        const caught = await runWithCleanup(async () => {
          throw originalError;
        }, async failures => {
          await cleanupMigratedExecution({
            handle: () => heldHandle,
            handleSettlement: () => handleSettlement,
            releaseFile,
            runningFile,
            failures,
          });
        }).then(() => undefined, error => error);

        expect(caught).toBeInstanceOf(AggregateError);
        const aggregated = (caught as AggregateError).errors;
        expect(aggregated).toContain(originalError);
        expect(aggregated.some(error => (error as NodeJS.ErrnoException).code === 'EISDIR')).toBe(true);

        const settlement = await settleWithin(
          handleSettlement!,
          EXEC_CLEANUP_TIMEOUT_MS,
          'terminated migrated handle settlement',
        );
        expect(isTerminatedGoneSettlement(settlement)).toBe(true);
        const identity = heldHandle?.identity;
        expect(identity).toBeDefined();
        expect(isProcessGroupAlive(identity!.processGroupId)).toBe(false);
      }, async failures => {
        await cleanupOwnedExecutionFallback({
          handle: () => heldHandle,
          handleSettlement: () => handleSettlement,
          failures,
        });
      });
    });

    it.each(['EACCES', 'EIO'])('Phase 2285 C: preserves %s from the owned running-file read and still terminates', async code => {
      const readError = Object.assign(new Error(`controlled ${code}`), { code });
      const expectedGone = new ProcessExecError({
        message: 'terminated',
        exitCode: null,
        killed: true,
        termination: { status: 'gone', trigger: 'caller_requested', termSent: true, killSent: false },
      });
      const handlePromise = Promise.reject(expectedGone);
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => ({ status: 'gone' })),
      } as unknown as ExecHandle;
      const handleSettlement = observeSettlement(handlePromise);
      const failures: unknown[] = [];
      const spy = vi.spyOn(ownedRunningTaskAccess, 'access').mockRejectedValueOnce(readError);
      try {
        await cleanupMigratedExecution({
          handle: () => handle,
          handleSettlement: () => handleSettlement,
          releaseFile: path.join(tmpDir, `release-${code}`),
          runningFile: path.join(tmpDir, `controlled-${code}-running.json`),
          failures,
          cleanupTimeoutMs: 10,
        });

        expect(failures).toEqual([readError]);
        expect(handle.terminate).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    it('Phase 2285 C: treats ENOENT as gone without extra termination', async () => {
      const absent = Object.assign(new Error('controlled ENOENT'), { code: 'ENOENT' });
      const handle = {
        promise: Promise.resolve({} as ExecResult),
        terminate: vi.fn(),
      } as unknown as ExecHandle;
      const failures: unknown[] = [];
      const spy = vi.spyOn(ownedRunningTaskAccess, 'access').mockRejectedValueOnce(absent);
      try {
        await cleanupMigratedExecution({
          handle: () => handle,
          handleSettlement: () => observeSettlement(handle.promise),
          releaseFile: path.join(tmpDir, 'release-ENOENT'),
          runningFile: path.join(tmpDir, 'controlled-ENOENT-running.json'),
          failures,
          cleanupTimeoutMs: 10,
        });

        expect(failures).toEqual([]);
        expect(handle.terminate).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('Phase 2285 C: accepts a successful read followed by ENOENT', async () => {
      const absent = Object.assign(new Error('controlled ENOENT after present'), { code: 'ENOENT' });
      const handle = {
        promise: Promise.resolve({} as ExecResult),
        terminate: vi.fn(),
      } as unknown as ExecHandle;
      const failures: unknown[] = [];
      const spy = vi.spyOn(ownedRunningTaskAccess, 'access')
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(absent);
      try {
        await cleanupMigratedExecution({
          handle: () => handle,
          handleSettlement: () => observeSettlement(handle.promise),
          releaseFile: path.join(tmpDir, 'release-present-then-ENOENT'),
          runningFile: path.join(tmpDir, 'controlled-present-then-ENOENT-running.json'),
          failures,
          cleanupTimeoutMs: 10,
        });

        expect(failures).toEqual([]);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(handle.terminate).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('should still kill process when signal aborts before migration', async () => {
    const ready = deferred();
    const base = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args, ctx) => {
        const handle = await base(args, ctx);
        let output = '';
        let unsubscribe: (() => void) | undefined;
        let readyObserved = false;
        unsubscribe = handle.subscribeOutput(chunk => {
          output += chunk.toString('utf8');
          if (!readyObserved && output.includes('READY')) {
            readyObserved = true;
            ready.resolve();
            // replay can invoke this callback synchronously before subscribeOutput returns.
            queueMicrotask(() => unsubscribe?.());
          }
        }, { replay: true });
        return handle;
      },
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const controller = new AbortController();
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });

    const execPromise = tool.execute({ command: 'echo READY; sleep 30' }, ctx);
    await ready.promise;
    controller.abort();

    const result = await execPromise;
    expect(result.success).toBe(false);
    expect(result.content).toMatch(/aborted/i);

    // phase 1269 Step E: caller abort awaits the L1 termination outcome and audits it.
    // The L1 abort listener fires first (registered at exec start), so the
    // shared in-flight outcome carries trigger=abort; the L4 context col
    // records the caller-abort origin.
    const termEvents = auditEvents.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION);
    expect(termEvents.length).toBe(1);
    expect(termEvents[0]).toContain('context=caller_abort');
    expect(termEvents[0]).toContain('trigger=abort');
    expect(termEvents[0].some(c => c === 'status=gone')).toBe(true);
  });

  it('keeps abort artifacts running when execution termination is indeterminate', async () => {
    const ready = deferred();
    const base = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args, ctx) => {
        const handle = await base(args, ctx);
        let output = '';
        let unsubscribe: (() => void) | undefined;
        let readyObserved = false;
        unsubscribe = handle.subscribeOutput(chunk => {
          output += chunk.toString('utf8');
          if (!readyObserved && output.includes('READY')) {
            readyObserved = true;
            ready.resolve();
            // replay can invoke this callback synchronously before subscribeOutput returns.
            queueMicrotask(() => unsubscribe?.());
          }
        }, { replay: true });
        return {
          ...handle,
          terminate: async (trigger) => {
            const outcome = await handle.terminate(trigger);
            return {
              status: 'indeterminate' as const,
              identity: outcome.identity,
              trigger: outcome.trigger,
              termSent: outcome.termSent,
              killSent: outcome.killSent,
              checkedAt: new Date().toISOString(),
              reason: 'injected_unknown',
              evidence: outcome.evidence,
            };
          },
        };
      },
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const controller = new AbortController();
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });
    const execPromise = tool.execute({ command: 'echo READY; sleep 30' }, ctx);
    await ready.promise;
    controller.abort();

    const result = await execPromise;
    expect(result.success).toBe(false);
    expect(result.content).toContain('execution cleanup: indeterminate (injected_unknown)');
    const runningFiles = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR));
    expect(runningFiles.filter(name => name.endsWith('.json'))).toHaveLength(1);
    const failedFiles = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR)).catch(() => []);
    expect(failedFiles.filter(name => name.endsWith('.json'))).toHaveLength(0);
    const termEvents = auditEvents.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION);
    expect(termEvents).toHaveLength(1);
    expect(termEvents[0].some(col => typeof col === 'string' && col.startsWith('evidence='))).toBe(true);
  });

  it('keeps hard-timeout artifacts running when cleanup is not confirmed gone', async () => {
    const base = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args, ctx) => {
        const handle = await base(args, ctx);
        return {
          ...handle,
          terminate: async (trigger) => {
            const outcome = await handle.terminate(trigger);
            return {
              status: 'still_alive' as const,
              identity: outcome.identity,
              trigger: outcome.trigger,
              termSent: outcome.termSent,
              killSent: outcome.killSent,
              checkedAt: new Date().toISOString(),
              evidence: outcome.evidence,
            };
          },
        };
      },
      softTimeoutMs: INDETERMINATE_SOFT_TIMEOUT_MS,
      migratedHardTimeoutMs: INDETERMINATE_HARD_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'sleep 5' }, ctx);
    const fullId = result.metadata?.fullTaskId as string;
    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
    await vi.waitFor(async () => {
      const text = await fs.readFile(resultFile, 'utf8');
      expect(text).toContain('execution cleanup: still_alive');
    }, { timeout: ASYNC_SETTLE_TIMEOUT_MS, interval: WAIT_POLL_INTERVAL_MS });

    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    expect(await fs.stat(runningFile).then(() => true).catch(() => false)).toBe(true);
    const doneFile = path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`);
    expect(await fs.stat(doneFile).then(() => true).catch(() => false)).toBe(false);
    expect(await fs.readFile(resultFile, 'utf8')).toContain('execution cleanup: still_alive');
  });

  it('persists v1 execution-group identity on migration (no legacy migratedPid write)', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-identity');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'while [ ! -f release-identity ]; do sleep 0.01; done; echo done',
    }, ctx);
    expect(result.success).toBe(true);
    const fullId = result.metadata?.fullTaskId as string;

    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const task = JSON.parse(await fs.readFile(runningFile, 'utf-8'));

    expect(task.migratedPid).toBeUndefined();
    expect(task.migratedExecution).toBeDefined();
    expect(task.migratedExecution.version).toBe(1);
    expect(typeof task.migratedExecution.leaderPid).toBe('number');
    // detached spawn: the leader is its own process-group leader.
    expect(task.migratedExecution.processGroupId).toBe(task.migratedExecution.leaderPid);
    // OS start-time lookup is an optional forensic fact. It must never be
    // fabricated when `ps` cannot observe a just-spawned leader.
    if (task.migratedExecution.leaderStartTime !== undefined) {
      expect(task.migratedExecution.leaderStartTime).toEqual(expect.any(String));
      expect(task.migratedExecution.leaderStartTime.length).toBeGreaterThan(0);
    }

    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);
  });

  it('identity checkpoint failure terminates the execution group and audits the outcome', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    vi.spyOn(nodeFs, 'writeAtomicSync').mockImplementation(() => { throw new Error('disk full'); });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'sleep 30' }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('Failed to checkpoint exec identity');

    const termEvents = auditEvents.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION);
    expect(termEvents.length).toBe(1);
    expect(termEvents[0]).toContain('context=identity_checkpoint_failed');
    expect(termEvents[0].some(c => c === 'status=gone')).toBe(true);

    // The terminated leader must actually be gone (outcome was awaited).
    const pidCol = termEvents[0].find(c => typeof c === 'string' && c.startsWith('leader_pid=')) as string;
    const leaderPid = Number(pidCol.split('=')[1]);
    expect(leaderPid).toBeGreaterThan(0);
    expect(isAlive(leaderPid)).toBe(false);
  });

  it('checkpoint failure commits a recoverable failed terminal after confirmed termination', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    // The authoritative task file is durable before the rebuildable index.
    // If index persistence fails, keep the file for restart recovery.
    const saveSpy = vi.spyOn(InMemoryShortIdIndex.prototype, 'save').mockImplementation(() => {
      throw new Error('index write failed');
    });

    try {
      const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
      const result = await tool.execute({ command: 'sleep 30' }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('Failed to checkpoint exec identity');
      const runningFiles = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR));
      const runningJson = runningFiles.filter(name => name.endsWith('.json'));
      expect(runningJson).toHaveLength(0);
      const failedFiles = (await fs.readdir(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR))).filter(name => name.endsWith('.json'));
      expect(failedFiles).toHaveLength(1);
      const fullId = failedFiles[0].replace(/\.json$/, '');
      const failedTask = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR, failedFiles[0]), 'utf-8'));
      expect(failedTask.migratedExecTerminalIntent).toMatchObject({
        version: 1,
        stage: 'short_id_index_save',
        error: expect.stringContaining('index write failed'),
        termination: { status: 'gone', trigger: 'caller_requested' },
      });
      const exitRecord = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json'), 'utf-8'));
      expect(exitRecord).toMatchObject({ version: 1, taskId: fullId, classification: 'error', exitCode: null });
    } finally {
      saveSpy.mockRestore();
    }
  });
});

describe('timeoutMs dual-mode (Phase 776)', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let system: AsyncTaskSystem;
  let audit: AuditLog;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `timeout-dual-mode-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;

    system = new AsyncTaskSystem(tmpDir, nodeFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
  });

  afterEach(async () => {
    await system.shutdown(ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  it('should return sync result when timeoutMs is set and command completes in time', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'echo hello', timeoutMs: SYNC_SUCCESS_TIMEOUT_MS }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('hello');
    expect(result.metadata).toBeUndefined();
  });

  it('should kill process and return error when timeoutMs is set and exceeded', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    // processExec clamps short timeouts to 1000ms, so expect a 1s hard timeout.
    const HARD_TIMEOUT_MS = 1000;
    const result = await tool.execute({ command: 'sleep 5', timeoutMs: HARD_TIMEOUT_MS }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain(`Error: Command timed out after ${HARD_TIMEOUT_MS}ms`);
    expect(result.content).toContain('[command]: sleep 5');
  });

  it('should auto-migrate when timeoutMs is not set and command runs long', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-automigrate');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'while [ ! -f release-automigrate ]; do sleep 0.01; done; echo done',
    }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toMatch(/Execution moved to async\. Task:/);
    expect(result.metadata).toMatchObject({ async: true, migrated: true });
    expect(typeof result.metadata?.taskId).toBe('string');

    const fullId = result.metadata?.fullTaskId as string;
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);
  });

  it('should return sync result when timeoutMs is not set and command is fast', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'echo fast' }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('fast');
    expect(result.metadata).toBeUndefined();
  });
});


describe('phase 1750: wrapper sync return path truncation', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let system: AsyncTaskSystem;
  let audit: AuditLog;

  const BIG_SEQ_LINES = 5000;
  const bigCommand = `seq 1 ${BIG_SEQ_LINES}`;
  // seq 1 5000 → "1\n2\n...\n5000\n"（约 24KB > EXEC_MAX_OUTPUT 2000）
  const bigExpected = Array.from({ length: BIG_SEQ_LINES }, (_, i) => String(i + 1)).join('\n') + '\n';

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `phase1750-wrapper-truncate-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;

    system = new AsyncTaskSystem(tmpDir, nodeFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
  });

  afterEach(async () => {
    await system.shutdown(ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  // persistOverflow 使用 ctx.clawDir 对应的 baseDir-relative tasks/sync/exec 路径。
  function makeWrapperCtx() {
    return makeExecContext({
      fs: nodeFs,
      clawDir: tmpDir,
      workspaceDir: tmpDir,
      syncDir: path.join(tmpDir, 'tasks', 'sync'),
    });
  }

  async function readOverflowFiles(): Promise<string[]> {
    const names = await fs.readdir(path.join(tmpDir, 'tasks', 'sync', 'exec')).catch(() => [] as string[]);
    return Promise.all(names.map(n => fs.readFile(path.join(tmpDir, 'tasks', 'sync', 'exec', n), 'utf8')));
  }

  it('pure sync (timeoutMs set) large output → truncated content + overflow file with full output', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const result = await tool.execute({ command: bigCommand, timeoutMs: SYNC_SUCCESS_TIMEOUT_MS }, makeWrapperCtx());

    expect(result.success).toBe(true);
    // head/tail 在最终 footer 预算内等比收缩，仍保留两端。
    expect(result.content).toMatch(/\[\.\.\.truncated \d+ bytes\.\.\.\]/);
    expect(result.content.startsWith(bigExpected.slice(0, 100))).toBe(true);
    expect(result.content).toContain('5000\n');
    expect(result.content).toContain(`Full output (${bigExpected.length} bytes) saved`);
    expect(result.content).toContain('read:');
    expect(result.content).toContain('tasks/sync/exec/');
    // 中间部分（第 2500 行）被截掉、全文不进 tool_result
    expect(result.content).not.toContain('\n2500\n');
    expect(result.content).not.toBe(bigExpected);

    // 溢出文件存在、frontmatter 记录 source/content_length、正文 = 完整 output
    const overflowFiles = await readOverflowFiles();
    expect(overflowFiles).toHaveLength(1);
    const match = overflowFiles[0].match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    expect(match).not.toBeNull();
    expect(match![1]).toContain('source: exec_overflow');
    expect(match![1]).toContain(`content_length: ${bigExpected.length}`);
    expect(match![2]).toBe(bigExpected);
  });


  it('pure sync (timeoutMs set) small output → unchanged content, no overflow file', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const result = await tool.execute({ command: 'echo small-output', timeoutMs: SYNC_SUCCESS_TIMEOUT_MS }, makeWrapperCtx());

    expect(result.success).toBe(true);
    expect(result.content).toBe('small-output\n');
    expect(await readOverflowFiles()).toHaveLength(0);
  });

  it('sync→async fast completion large output → truncated content + result.txt keeps full output + moved to done', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    // 不传 timeoutMs → sync→async 模式；命令 10s 内完成 → sync completion 分支
    const result = await tool.execute({ command: bigCommand }, makeWrapperCtx());

    expect(result.success).toBe(true);
    expect(result.metadata?.output).toMatchObject({
      ownerBounded: true,
      artifact: { kind: 'durable', path: expect.stringContaining('tasks/sync/exec/') },
    });
    expect(result.content).toMatch(/\[\.\.\.truncated \d+ bytes\.\.\.\]/);
    expect(result.content).not.toContain('\n2500\n');

    // result.txt 检查点完整保留全文
    const resultDirs = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR));
    expect(resultDirs).toHaveLength(1);
    const resultTxt = await fs.readFile(
      path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, resultDirs[0], 'result.txt'),
      'utf8',
    );
    expect(resultTxt).toBe(bigExpected);

    // task 经 moveTaskToDone
    const doneFiles = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_DONE_DIR));
    expect(doneFiles.some(name => name.endsWith('.json'))).toBe(true);
  });
});


describe('subagent exec registry (Phase 773)', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `subagent-exec-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  it('should use plain sync exec in subagent profile and not migrate', async () => {
    const plainExec = createExecTool();
    const baseRegistry = createToolRegistry();
    baseRegistry.register(plainExec);

    // Subagent registry mirrors what spawn-system creates from the base registry.
    const subagentRegistry = createPerTaskRegistry(baseRegistry, 'subagent');
    const execTool = subagentRegistry.get(EXEC_TOOL_NAME);

    expect(execTool).toBeDefined();
    expect(execTool!.profiles).toContain('subagent');

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, profile: 'subagent' });
    const result = await execTool!.execute({ command: 'echo subagent-sync' }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('subagent-sync');
    expect(result.metadata).toBeUndefined();
  });

});


describe('migrated process hard timeout (Phase 777)', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;
  let system: AsyncTaskSystem;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `migrated-hard-timeout-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;
    auditEvents = mockAudit.events;

    system = new AsyncTaskSystem(tmpDir, nodeFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
  });

  afterEach(async () => {
    await system.shutdown(ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  it('should kill the whole process group and deliver partial output after hard timeout', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
      migratedHardTimeoutMs: GROUP_HARD_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    // Background descendant in the same process group must not survive.
    const result = await tool.execute({ command: 'sleep 30 & while true; do echo tick; sleep 0.05; done' }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toMatch(/Execution moved to async\. Task:/);
    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;

    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
    const output = await fs.readFile(resultFile, 'utf-8');
    expect(output).toContain('tick');
    expect(output).toContain(`[Process timed out: Migrated process timed out after ${GROUP_HARD_TIMEOUT_MS}ms]`);

    const doneFile = path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`);
    expect(await fs.stat(doneFile).then(() => true).catch(() => false)).toBe(true);

    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_TIMED_OUT)).toBe(true);

    // phase 1269 Step E: hard timeout terminates via L1 — outcome audited,
    // and the WHOLE group (leader + background descendant) must be gone.
    const termEvents = auditEvents.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION);
    expect(termEvents.length).toBe(1);
    expect(termEvents[0]).toContain('context=hard_timeout');
    expect(termEvents[0].some(c => c === 'status=gone')).toBe(true);

    const runningTask = JSON.parse(await fs.readFile(doneFile, 'utf-8'));
    const exec = runningTask.migratedExecution as { leaderPid: number; processGroupId: number };
    expect(isAlive(exec.leaderPid)).toBe(false);
    expect(isProcessGroupAlive(exec.processGroupId)).toBe(false);
  });

  it('should deliver full output when process exits before hard timeout', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
      migratedHardTimeoutMs: DISTANT_HARD_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-before-hard-timeout');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'while [ ! -f release-before-hard-timeout ]; do sleep 0.01; done; echo done',
    }, ctx);

    expect(result.success).toBe(true);
    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');

    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    const output = await fs.readFile(resultFile, 'utf-8');
    expect(output).toContain('done');
    expect(output).not.toMatch(/\[Process timed out:/);
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_TIMED_OUT)).toBe(false);
  });

  it('should not trigger hard timeout when process exits quickly after migration', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
      migratedHardTimeoutMs: DISTANT_HARD_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const releaseFile = path.join(tmpDir, 'release-quick-exit');
    const result = await tool.execute({
      command: 'while [ ! -f release-quick-exit ]; do sleep 0.01; done; echo quick',
    }, ctx);

    expect(result.success).toBe(true);
    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;
    expect(shortId).toBeTruthy();
    expect(fullId).toBeTruthy();
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');

    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    const output = await fs.readFile(resultFile, 'utf-8');
    expect(output).toContain('quick');
    expect(output).not.toMatch(/\[Process timed out:/);
  });
});


describe('Phase 833: migrated exec stream events', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let system: AsyncTaskSystem;
  let streamEvents: Array<Record<string, unknown>>;
  const listeners: Array<(entry: Record<string, unknown>) => void> = [];

  beforeEach(async () => {
    streamEvents = [];
    listeners.length = 0;
    const events = streamEvents;
    const streamLog = {
      write: (entry: Record<string, unknown>) => {
        events.push(entry);
        for (const listener of [...listeners]) listener(entry);
      },
    };
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `migrated-exec-stream-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;

    system = new AsyncTaskSystem(tmpDir, nodeFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      // phase 1872 Step F: parentStreamLog 构造参数一次固定（setter 退役）
      parentStreamLog: streamLog,
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
  });

  afterEach(async () => {
    listeners.length = 0;
    await system.shutdown(ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  function completedFor(fullTaskId: string): Promise<Record<string, unknown>> {
    const completed = streamEvents.find(entry => entry.type === 'task_completed' && entry.fullTaskId === fullTaskId);
    if (completed) return Promise.resolve(completed);

    return new Promise(resolve => {
      const listener = (entry: Record<string, unknown>) => {
        if (entry.type !== 'task_completed' || entry.fullTaskId !== fullTaskId) return;
        listeners.splice(listeners.indexOf(listener), 1);
        resolve(entry);
      };
      listeners.push(listener);
    });
  }

  it('emits task_started when command migrates to background', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-task-started');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'while [ ! -f release-task-started ]; do sleep 0.01; done; echo done',
    }, ctx);

    expect(result.success).toBe(true);
    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;

    const started = streamEvents.find(e => e.type === 'task_started');
    expect(started).toBeDefined();
    expect(started?.taskId).toBe(shortId);
    expect(started?.fullTaskId).toBe(fullId);
    expect(started?.taskKind).toBe('exec_migrated');
    expect(started?.command).toBe('while [ ! -f release-task-started ]; do sleep 0.01; done; echo done');
    expect(typeof started?.startedAt).toBe('number');

    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);
  });

  it('emits task_completed after migrated process finishes', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-task-completed');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'while [ ! -f release-task-completed ]; do sleep 0.01; done; echo done',
    }, ctx);

    expect(result.success).toBe(true);
    const shortId = result.metadata?.taskId as string;
    const fullId = result.metadata?.fullTaskId as string;

    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const completion = completedFor(fullId);
    await fs.writeFile(releaseFile, 'go', 'utf-8');
    const completed = await completion;

    expect(await fs.stat(runningFile).then(() => true).catch(() => false)).toBe(false);
    expect(completed.taskId).toBe(shortId);
    expect(completed.fullTaskId).toBe(fullId);
    expect(completed.taskKind).toBe('exec_migrated');
  });

  it('preserves the complete long command in task_started and the running task', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const releaseFile = path.join(tmpDir, 'release-complete-command');
    const tailMarker = '命令尾部-EXEC_COMMAND_COMPLETE';
    const command = [
      'while [ ! -f release-complete-command ]; do sleep 0.01; done',
      `# ${'安全注释'.repeat(30)}`,
      `printf '%s' '${tailMarker}'`,
    ].join('\n');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    let runningFile: string | undefined;

    try {
      const result = await tool.execute({ command }, ctx);
      expect(result.success).toBe(true);
      const fullId = result.metadata?.fullTaskId as string;
      runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);

      const started = streamEvents.find(e => e.type === 'task_started');
      expect(started?.command).toBe(command);
      expect(started?.command).toContain(tailMarker);

      const runningTask = JSON.parse(await fs.readFile(runningFile, 'utf-8'));
      expect(runningTask.args.command).toBe(command);
    } finally {
      await fs.writeFile(releaseFile, 'go', 'utf-8');
      if (runningFile) await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);
    }
  });

  it('does not emit task_started for sync completion', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({ command: 'echo hi' }, ctx);

    expect(result.success).toBe(true);
    expect(streamEvents.some(e => e.type === 'task_started')).toBe(false);
    expect(streamEvents.some(e => e.type === 'task_completed')).toBe(false);
  });
});


/**
 * Phase 1272 Step C — migrated exec 单一 absolute deadline
 *
 * One absolute deadline is generated before spawn and flows end to end:
 * L1 `deadlineAtMs` arg === persisted `migratedDeadlineMs` === runtime hard
 * timer source === recovery source. The L1/L4 deadline race is classified by
 * the persisted wall-clock fact, not by a single closure boolean, and a
 * termination before the deadline keeps its structured L1 facts.
 */
describe('phase 1272 Step C: single migrated deadline end to end', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;
  let system: AsyncTaskSystem;

  const SOFT_TIMEOUT_MS = 100;
  const HARD_TIMEOUT_MS = 5_000;
  const MIGRATION_TIMER_SLACK_MS = SOFT_TIMEOUT_MS / 2; // Half the soft budget advances past migration only.
  const DEADLINE_TEST_TIMEOUT_MS = 20_000; // Covers fake-timer orchestration plus real cleanup.

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `phase1272-single-deadline-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;
    auditEvents = mockAudit.events;

    system = new AsyncTaskSystem(tmpDir, nodeFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await system.shutdown(ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  /**
   * Fake L1 handle backed by a REAL detached child (identity/unref/stream ops
   * in the wrapper hit the OS), whose promise rejects like an L1 timeout at a
   * caller-chosen moment. terminate() really SIGTERMs the group.
   */
  function makeFakeL1Handle(opts: {
    rejectAfterMs: number;
    makeError: (identity: ExecutionIdentity) => ProcessExecError;
  }): {
    handle: ExecHandle;
    identity: ExecutionIdentity;
    subscriptionOptions: Array<{ replay?: boolean } | undefined>;
  } {
    const proc = spawn('sh', ['-c', 'sleep 30'], { cwd: tmpDir, detached: true });
    const subscriptionOptions: Array<{ replay?: boolean } | undefined> = [];
    const identity: ExecutionIdentity = { leaderPid: proc.pid!, processGroupId: proc.pid! };
    const promise = new Promise<ExecResult>((_, reject) => {
      const timer = setTimeout(() => reject(opts.makeError(identity)), opts.rejectAfterMs);
      timer.unref?.();
    });
    const handle: ExecHandle = {
      identity,
      subscribeOutput: (listener, options) => {
        subscriptionOptions.push(options);
        proc.stdout?.on('data', listener);
        proc.stderr?.on('data', listener);
        return () => {
          proc.stdout?.off('data', listener);
          proc.stderr?.off('data', listener);
        };
      },
      detach: () => proc.unref(),
      promise,
      terminate: async (trigger = 'caller_requested') => {
        try {
          process.kill(-identity.processGroupId, 'SIGTERM');
        } catch { /* already gone */ }
        return {
          status: 'gone',
          identity,
          trigger,
          termSent: true,
          killSent: false,
          completedAt: new Date().toISOString(),
          evidence: { version: 1, atMs: Date.now(), facts: [] },
        };
      },
    };
    return { handle, identity, subscriptionOptions };
  }

  it('L1 arg and persisted task carry the exact same absolute deadline (single source)', async () => {
    const base = createExecWithHandle();
    let capturedArgs: ExecWithHandleArgs | undefined;
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args, ctx) => {
        capturedArgs = args;
        return base(args, ctx);
      },
      softTimeoutMs: SOFT_TIMEOUT_MS,
      migratedHardTimeoutMs: HARD_TIMEOUT_MS,
    });

    // phase 1892: release-file 门控（同文件 355 先例）——命令阻塞至释放文件出现，
    // 迁移必先于进程结束由构造保证；替换 phase 1891 的 sleep-2 时长余量权宜。
    const releaseFile = path.join(tmpDir, 'release-single-deadline');
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const result = await tool.execute({
      command: 'while [ ! -f release-single-deadline ]; do sleep 0.01; done; echo done',
    }, ctx);
    expect(result.success).toBe(true);
    const fullId = result.metadata?.fullTaskId as string;

    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const task = JSON.parse(await fs.readFile(runningFile, 'utf-8'));

    expect(capturedArgs?.timeoutMs).toBeUndefined();
    expect(typeof capturedArgs?.deadlineAtMs).toBe('number');
    // Strict equality — no approximation, no recomputation at migration time.
    expect(task.migratedDeadlineMs).toBe(capturedArgs?.deadlineAtMs);

    await fs.writeFile(releaseFile, 'go', 'utf-8');
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);
  });

  it('L1 winning the deadline race is still classified as migrated hard timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

    // The fake L1 handle rejects at the EXACT deadline the wrapper passes —
    // its timer is registered before the monitor's hard timer for the same
    // due instant, so L1 provably wins the race while the L4 closure boolean
    // stays false. Classification must come from the persisted deadline.
    let captured: ReturnType<typeof makeFakeL1Handle> | undefined;
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args) => {
        const deadlineAtMs = args.deadlineAtMs;
        if (deadlineAtMs === undefined) {
          throw new Error('expected an absolute deadline arg from the wrapper');
        }
        captured = makeFakeL1Handle({
          rejectAfterMs: Math.max(0, deadlineAtMs - Date.now()),
          makeError: (identity) => new ProcessExecError({
            message: `Command timed out at absolute deadline ${deadlineAtMs}`,
            exitCode: null,
            killed: true,
            termination: {
              status: 'gone',
              trigger: 'timeout',
              termSent: true,
              killSent: false,
              identity,
            },
          }),
        });
        return captured.handle;
      },
      softTimeoutMs: SOFT_TIMEOUT_MS,
      migratedHardTimeoutMs: HARD_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const resultP = tool.execute({ command: 'sleep 30' }, ctx);
    // Both the fake handle's L1 deadline timer and the wrapper's soft-timeout
    // timer must be armed before advancing fake time; otherwise the soft timer
    // is armed after the advance and migration never fires.
    await waitForFakeTimersArmed(2, 'the L1 deadline and soft-timeout timers');
    await vi.advanceTimersByTimeAsync(SOFT_TIMEOUT_MS + MIGRATION_TIMER_SLACK_MS); // migrate
    const result = await resultP;
    expect(result.success).toBe(true);
    const fullId = result.metadata?.fullTaskId as string;
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);

    // Reach the deadline: the fake L1 timer (registered first) fires ahead of
    // the monitor's hard timer for the same instant.
    await vi.advanceTimersByTimeAsync(HARD_TIMEOUT_MS);
    vi.useRealTimers();
    await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
    const output = await fs.readFile(resultFile, 'utf-8');
    // Canonical hard-timeout wording even though the L4 timer did not win —
    // no degradation to `exited with error`.
    expect(output).toContain(`[Process timed out: Migrated process timed out after ${HARD_TIMEOUT_MS}ms]`);
    expect(output).not.toContain('exited with error');
    const exitRecord = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json'), 'utf-8'));
    expect(exitRecord).toMatchObject({
      version: 1,
      taskId: fullId,
      classification: 'timeout',
      exitCode: null,
      termination: { status: 'gone', trigger: 'timeout' },
    });
    expect(exitRecord.evidence).toEqual({ version: 1, atMs: expect.any(Number), facts: [] });

    const termEvents = auditEvents.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION);
    expect(termEvents.length).toBe(1);
    expect(termEvents[0]).toContain('context=hard_timeout');
    expect(termEvents[0]).toContain('trigger=timeout');
    expect(termEvents[0].some(c => c === 'status=gone')).toBe(true);
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_TIMED_OUT)).toBe(true);
  }, DEADLINE_TEST_TIMEOUT_MS);

  it('termination before the deadline preserves the structured L1 fact (no flat drop)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

    const REJECT_AFTER_MS = 200; // after migration (100ms), long before the 5.1s deadline
    const captured = makeFakeL1Handle({
      rejectAfterMs: REJECT_AFTER_MS,
      makeError: (identity) => new ProcessExecError({
        message: 'Command output exceeded 1 MB limit',
        exitCode: null,
        killed: true,
        maxBufferExceeded: true,
        termination: {
          status: 'gone',
          trigger: 'max_buffer',
          termSent: true,
          killSent: false,
          identity,
        },
      }),
    });
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => captured.handle,
      softTimeoutMs: SOFT_TIMEOUT_MS,
      migratedHardTimeoutMs: HARD_TIMEOUT_MS,
    });

    try {
      const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
      const resultP = tool.execute({ command: 'sleep 30' }, ctx);
      // See the L1 race case: wait for the wrapper to reach its prelude before
      // advancing fake time, or the soft-timeout timer is armed too late.
      await waitForFakeTimersArmed(2, 'the L1 rejection and soft-timeout timers');
      await vi.advanceTimersByTimeAsync(SOFT_TIMEOUT_MS + MIGRATION_TIMER_SLACK_MS); // migrate
      const result = await resultP;
      expect(result.success).toBe(true);
      expect(captured.subscriptionOptions).toEqual([{ replay: true }]);
      const fullId = result.metadata?.fullTaskId as string;
      const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);

      await vi.advanceTimersByTimeAsync(REJECT_AFTER_MS); // pre-deadline rejection fires
      vi.useRealTimers();
      await waitUntilGone(runningFile, ASYNC_SETTLE_TIMEOUT_MS);

      const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
      const output = await fs.readFile(resultFile, 'utf-8');
      expect(output).toMatch(/\[Process exited with error:/);
      expect(output).not.toContain('[Process timed out:');
      const exitRecord = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json'), 'utf-8'));
      expect(exitRecord).toMatchObject({
        version: 1,
        taskId: fullId,
        classification: 'max_buffer',
        exitCode: null,
        termination: { status: 'gone', trigger: 'max_buffer' },
      });

      // The structured termination fact survives under its own context.
      const termEvents = auditEvents.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION);
      expect(termEvents.length).toBe(1);
      expect(termEvents[0]).toContain('context=pre_deadline_termination');
      expect(termEvents[0]).toContain('trigger=max_buffer');
      expect(termEvents[0].some(c => c === 'status=gone')).toBe(true);
      expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_TIMED_OUT)).toBe(false);
    } finally {
      // The wrapper does not terminate on this branch (L1 already reported
      // gone); the REAL child behind the fake handle is ours to clean up.
      if (isAlive(captured.identity.leaderPid)) {
        await captured.handle.terminate();
      }
    }
  }, DEADLINE_TEST_TIMEOUT_MS);
});

/**
 * Phase 1272 Step C — production 30s-default survival regression (real OS)
 *
 * The single direct production regression for the reported bug: with NO agent
 * timeoutMs, a migrated command must cross the production L1 default (30s)
 * alive and finish naturally before the single absolute deadline. Uses the
 * real createExecWithHandle() — no L1 timer mocks, no __testMinTimeoutMs.
 */
describe('phase 1272 Step C: production 30s-default survival regression (real OS)', () => {
  const SLOW_SURVIVAL_TEST_TIMEOUT_MS = 60_000; // Allows the ~31s command plus monitor and delivery slack.

  let tmpDir: string;
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;
  let system: AsyncTaskSystem;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `phase1272-30s-regression-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = createNoFsyncFileSystem(tmpDir);
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;
    auditEvents = mockAudit.events;

    system = new AsyncTaskSystem(tmpDir, nodeFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
  });

  afterEach(async () => {
    await system.shutdown(ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  // Phase 1305：全量默认跳过（31s 真实等待、占全量墙钟 1/3）；保真语义不动。
  // 手动回归：VITEST_RUN_SLOW=1 npx vitest run tests/core/async-task-system/migrated-exec.test.ts
  it.skipIf(process.env.VITEST_RUN_SLOW !== '1')('migrated exec crosses the production 30s L1 default and completes naturally before the deadline', async () => {
    // Named budget derivation (no magic numbers):
    const SURVIVE_BEYOND_L1_DEFAULT_MS = 1_000; // command provably outlives the production default
    const COMMAND_SLEEP_MS = PROCESS_EXEC_DEFAULT_TIMEOUT_MS + SURVIVE_BEYOND_L1_DEFAULT_MS; // 31_000
    const HARD_SLACK_AFTER_EXIT_MS = 4_000; // absolute deadline lands after the natural exit
    const SOFT_TIMEOUT_MS = 100;
    const MONITOR_SLACK_MS = 5_000; // waitUntilGone budget beyond the deadline
    const SENTINEL = 'PHASE1272_SURVIVED_30S';

    const base = createExecWithHandle();
    let capturedArgs: ExecWithHandleArgs | undefined;
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args, ctx) => {
        capturedArgs = args;
        return base(args, ctx);
      },
      softTimeoutMs: SOFT_TIMEOUT_MS,
      // deadline = spawn + soft + hard = spawn + COMMAND_SLEEP + slack
      migratedHardTimeoutMs: COMMAND_SLEEP_MS + HARD_SLACK_AFTER_EXIT_MS - SOFT_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir });
    const startedAt = Date.now();
    const result = await tool.execute(
      { command: `sleep ${COMMAND_SLEEP_MS / 1000} && echo ${SENTINEL}` },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(result.content).toMatch(/Execution moved to async\. Task:/);

    const fullId = result.metadata?.fullTaskId as string;
    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    const runningTask = JSON.parse(await fs.readFile(runningFile, 'utf-8'));
    // The same absolute deadline fact reached L1 and the disk verbatim.
    expect(runningTask.migratedDeadlineMs).toBe(capturedArgs?.deadlineAtMs);

    await waitUntilGone(runningFile, COMMAND_SLEEP_MS + HARD_SLACK_AFTER_EXIT_MS + MONITOR_SLACK_MS);

    // The command genuinely crossed the production 30s L1 default.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(PROCESS_EXEC_DEFAULT_TIMEOUT_MS);

    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
    const output = await fs.readFile(resultFile, 'utf-8');
    expect(output).toContain(SENTINEL);
    // No internal 30s kill, no hard timeout, no error marker at all.
    expect(output).not.toContain(`Command timed out after ${PROCESS_EXEC_DEFAULT_TIMEOUT_MS}ms`);
    expect(output).not.toContain('[Process timed out:');
    expect(output).not.toContain('exited with error');
    expect(auditEvents.some(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_TIMED_OUT)).toBe(false);
    expect(auditEvents.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_MIGRATED_EXEC_TERMINATION).length).toBe(0);

    const doneFile = path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`);
    expect(await fs.stat(doneFile).then(() => true).catch(() => false)).toBe(true);
  }, SLOW_SURVIVAL_TEST_TIMEOUT_MS); // wall ~31s: command sleep + monitor/delivery slack
});
