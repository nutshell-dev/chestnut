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

import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { executeToolTask } from '../../../src/core/async-task-system/tool-executor.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { createExecWithHandle, createExecTool, EXEC_TOOL_NAME, type ExecWithHandleArgs } from '../../../src/foundation/command-tool/exec.js';
import { EXEC_MAX_OUTPUT } from '../../../src/foundation/command-tool/constants.js';
import { assertWellFormedUnicode, truncateUtf8Prefix } from '../../../src/foundation/node-utils/utf8.js';
import { createToolRegistry } from '../../../src/foundation/tools/index.js';
import { createPerTaskRegistry } from '../../../src/core/subagent/registry-helper.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { makeTaskSystemDeps } from '../../helpers/task-system.js';
import { TASKS_QUEUES_RESULTS_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR } from '../../../src/core/async-task-system/dirs.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import { ProcessExecError, PROCESS_EXEC_DEFAULT_TIMEOUT_MS, resolveHostCommand, type ExecHandle, type ExecResult, type ExecutionIdentity } from '../../../src/foundation/process-exec/index.js';
import { getProcessStartTime } from '../../../src/foundation/process-exec/process-starttime.js';
import { isAlive } from '../../../src/foundation/process-exec/process-control.js';
import { isProcessGroupAlive } from '../../../src/foundation/process-exec/execution-group.js';
import type { ToolTask, TaskId } from '../../../src/core/async-task-system/types.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';

const ASYNC_SETTLE_TIMEOUT_MS = 5_000; // Allows background persistence and delivery on a loaded host.
const WAIT_POLL_INTERVAL_MS = 50; // Polls often enough without busy-waiting on task files.
const RETRY_BASE_DELAY_MS = 50; // Keeps the existing immediate test retry schedule.
const ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS = 1000; // Matches the existing bounded teardown budget.
const FAST_SOFT_TIMEOUT_MS = 100; // Migrates quickly while allowing process startup first.
const NO_MIGRATION_SOFT_TIMEOUT_MS = 10_000; // Long enough for commands intended to finish synchronously.
const SYNC_SUCCESS_TIMEOUT_MS = 5_000; // Explicit success paths need only a short command budget.
const CONTROLLED_EXPLICIT_TIMEOUT_MS = 1000; // Controlled handles use the minimum explicit timeout.
const IMMEDIATE_MIGRATION_SOFT_TIMEOUT_MS = 10; // Forces controlled-handle migration almost immediately.
const ASSEMBLY_SOFT_TIMEOUT_MS = 60_000; // Assembly budget must not preempt the migration-policy override.
const PARTIAL_OUTPUT_SOFT_TIMEOUT_MS = 500; // Leaves time to emit partial output before migration.
const LONG_BLOCKING_TIMEOUT_MS = 10 * 60_000; // Explicit ten-minute timeout exercises long-blocking rejection.
const POST_ABORT_SURVIVAL_OBSERVATION_MS = 150; // Gives a stray abort time to kill a surviving process.
const PRE_ABORT_SPAWN_WAIT_MS = 100; // Gives the real child a moment to spawn before aborting.
const INDETERMINATE_SOFT_TIMEOUT_MS = 50; // Migrates before injecting indeterminate cleanup.
const INDETERMINATE_HARD_TIMEOUT_MS = 100; // Hard timeout follows immediately after migration.
const INDETERMINATE_CLEANUP_OBSERVATION_MS = 400; // Allows hard-timeout cleanup and persistence to settle.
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

async function assertNoRunningTasks(
  dir: string,
  readdir: TaskDirReader = taskDirReader.readdir,
): Promise<void> {
  expect(await readdir(dir)).toHaveLength(0);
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
  let nodeFs: NodeFileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `migrated-exec-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;
    auditEvents = mockAudit.events;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  it('should wait for migrated process to exit and deliver persisted result', async () => {
    const proc = spawn('sleep', ['0.4'], { stdio: 'ignore' });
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
    await executeToolTask(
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
  let nodeFs: NodeFileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;
  let system: AsyncTaskSystem;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `async-exec-wrapper-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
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


  describe('Phase 2275 R1: directory read failure is not an empty directory', () => {
    const injectedCodes = ['EACCES', 'EIO', 'ENOENT'] as const;
    const injectedReadError = (code: string): Error => Object.assign(
      new Error(`${code}: injected running-dir read`),
      { code, errno: code },
    );

    it('propagates each wait read failure as the original object', async () => {
      const runningDir = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR);
      for (const code of injectedCodes) {
        const error = injectedReadError(code);
        const spy = vi.spyOn(taskDirReader, 'readdir').mockRejectedValueOnce(error);
        try {
          await expect(waitForRunningTaskFile(runningDir)).rejects.toBe(error);
        } finally {
          spy.mockRestore();
        }
      }
    });

    it('returns a discovered name and keeps the real empty-directory timeout', async () => {
      const runningDir = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR);
      const spy = vi.spyOn(taskDirReader, 'readdir')
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(['task.json']);
      try {
        await expect(waitForRunningTaskFile(runningDir)).resolves.toBe('task.json');
      } finally {
        spy.mockRestore();
      }
      await expect(waitForRunningTaskFile(runningDir, 20))
        .rejects.toThrow('Timed out waiting for a running task file');
    });

    it('assertNoRunningTasks accepts a real empty dir and rejects real contents', async () => {
      const runningDir = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR);
      await expect(assertNoRunningTasks(runningDir)).resolves.toBeUndefined();

      const taskFile = path.join(runningDir, 'task.json');
      await fs.writeFile(taskFile, '{}');
      try {
        await expect(assertNoRunningTasks(runningDir)).rejects.toThrow();
      } finally {
        await fs.rm(taskFile, { force: true });
      }
    });

    it('propagates each assertion read failure as the original object', async () => {
      const runningDir = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR);
      for (const code of injectedCodes) {
        const error = injectedReadError(code);
        const spy = vi.spyOn(taskDirReader, 'readdir').mockRejectedValueOnce(error);
        try {
          await expect(assertNoRunningTasks(runningDir)).rejects.toBe(error);
        } finally {
          spy.mockRestore();
        }
      }
    });
  });

  it('phase 2066: describes the L1 host invocation without Unix-only examples or schema expansion', () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
    });
    const props = tool.schema.properties as Record<string, { description?: string }>;
    const { invocation } = resolveHostCommand('');

    expect(tool.description).toContain(`Runs via \`${invocation}\``);
    expect(tool.description).toContain('commands and syntax supported by that interpreter');
    expect(tool.description).toContain('automatically moved to async execution');
    expect(tool.description).toContain('powershell.exe -NoProfile -Command');
    expect(props.command.description).toContain('supported by the host interpreter');
    expect(props.command.description).not.toContain('ls -la');
    expect(props.command.description).not.toContain('grep -r');
    expect(props.command.description).not.toContain('head -20');
    expect(props.stdin.description).toContain('pipe directly');
    expect(props.stdin.description).toContain('not parsed by the shell');
    expect(props.stdin.description).not.toContain('cat > file');
    expect(props).not.toHaveProperty('shell');
    expect(props).not.toHaveProperty('platform');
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
      softTimeoutMs: PARTIAL_OUTPUT_SOFT_TIMEOUT_MS,
    });

    // Produce 20 lines of output; the release-file gate tail (not duration)
    // guarantees migration fires before the process exits.
    const releaseFile = path.join(tmpDir, 'release-full-output');
    const command = 'for i in $(seq 1 20); do echo "line $i"; sleep 0.1; done; while [ ! -f release-full-output ]; do sleep 0.01; done';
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

  it('should only expose async wrapper in full profile', () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    expect(tool.profiles).toEqual(['full']);
  });

  it('phase 2135: rejects explicit long synchronous sleep before spawning a process', async () => {
    const execWithHandle = vi.fn();
    const tool = system.createAsyncExecWrapper({ execWithHandle, softTimeoutMs: FAST_SOFT_TIMEOUT_MS });
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, auditWriter: audit });

    const result = await tool.execute({ command: 'sleep 540', timeoutMs: LONG_BLOCKING_TIMEOUT_MS }, ctx);

    expect(result).toMatchObject({
      success: false,
      error: 'exec_long_blocking_rejected',
      metadata: { ruleId: 'exec_long_sleep', disposition: 'rejected' },
    });
    expect(result.content).toContain('task_result');
    expect(execWithHandle).not.toHaveBeenCalled();
    expect(auditEvents.some(event => event[0] === 'exec_long_blocking_rejected')).toBe(true);
  });

  it('propagates the original spawn rejection and removes the parent abort listener', async () => {
    const spawnError = new Error('spawn denied');
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    let proxySignal: AbortSignal | undefined;
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (_args, ctx) => {
        proxySignal = ctx.signal;
        throw spawnError;
      },
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });

    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });
    await expect(tool.execute({ command: 'true' }, ctx)).rejects.toBe(spawnError);

    const installed = addListener.mock.calls.find(call => call[0] === 'abort')?.[1];
    expect(installed).toBeTypeOf('function');
    expect(removeListener).toHaveBeenCalledWith('abort', installed);
    expect(proxySignal?.aborted).toBe(false);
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

  it('preserves the parent abort reason when the signal is already aborted', async () => {
    const reason = { kind: 'pre-abort', detail: new Error('parent cancelled before spawn') };
    const controller = new AbortController();
    controller.abort(reason);
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    let proxySignal: AbortSignal | undefined;
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => {
        proxySignal = ctx.signal;
        return execWithHandle(args, ctx);
      },
      softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
    });
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });

    const result = await tool.execute({ command: 'true' }, ctx);

    expect(proxySignal?.aborted).toBe(true);
    expect(proxySignal?.reason).toBe(reason);
    expect(addListener).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.content).toContain('Command not started: abort signal already aborted');
    await assertNoRunningTasks(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR));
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
    it('waits for the held handle settlement before cleanup returns', async () => {
      const failures: unknown[] = [];
      const expectedAbort = new ProcessExecError({
        message: 'aborted',
        exitCode: null,
        killed: true,
        termination: { status: 'gone', trigger: 'abort', termSent: false, killSent: false },
      });
      let resolveSettlement!: (settlement: Settlement<ExecResult>) => void;
      const settlementPromise = new Promise<Settlement<ExecResult>>(resolve => {
        resolveSettlement = resolve;
      });
      const terminate = vi.fn();
      const handle = { promise: Promise.resolve({} as ExecResult), terminate } as unknown as ExecHandle;
      let completed = false;

      const cleanup = cleanupRunInProgress({
        parent: new AbortController(),
        execSettlement: Promise.resolve({ kind: 'resolved', value: undefined }),
        handle: () => handle,
        handleSettlement: () => settlementPromise,
        failures,
      }).then(() => { completed = true; });

      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(completed).toBe(false);
      resolveSettlement({ kind: 'rejected', error: expectedAbort });
      await cleanup;

      expect(completed).toBe(true);
      expect(failures).toEqual([]);
      expect(terminate).not.toHaveBeenCalled();
    });

    it('collects an unexpected settlement and a termination failure', async () => {
      const failures: unknown[] = [];
      const settlementError = new Error('unexpected handle rejection');
      const terminationError = new Error('cleanup terminate failed');
      let rejectSettlement!: (settlement: Settlement<ExecResult>) => void;
      const settlementPromise = new Promise<Settlement<ExecResult>>(resolve => {
        rejectSettlement = resolve;
      });
      const handle = {
        promise: Promise.resolve({} as ExecResult),
        terminate: vi.fn(async () => { throw terminationError; }),
      } as unknown as ExecHandle;

      const cleanup = cleanupRunInProgress({
        parent: new AbortController(),
        execSettlement: Promise.resolve({ kind: 'resolved', value: undefined }),
        handle: () => handle,
        handleSettlement: () => settlementPromise,
        failures,
      });
      rejectSettlement({ kind: 'rejected', error: settlementError });
      await cleanup;

      expect(failures).toContain(settlementError);
      expect(failures).toContain(terminationError);
    });

    it('preserves a factory rejection without a handle and does not fabricate termination', async () => {
      const spawnError = new Error('factory rejected before handle');
      const tool = system.createAsyncExecWrapper({
        execWithHandle: async () => { throw spawnError; },
        softTimeoutMs: FAST_SOFT_TIMEOUT_MS,
      });
      const controller = new AbortController();
      const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });
      const execSettlement = observeSettlement(tool.execute({ command: 'true' }, ctx));

      await expect(runWithCleanup(async () => {
        const settlement = await execSettlement;
        if (settlement.kind === 'rejected') throw settlement.error;
        throw new Error('expected the factory rejection');
      }, async failures => {
        await cleanupRunInProgress({
          parent: controller,
          execSettlement,
          handle: () => undefined,
          handleSettlement: () => undefined,
          failures,
        });
      })).rejects.toBe(spawnError);
    });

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

    it('Phase 2285 B: preserves exercise and tagged tool rejection objects', async () => {
      const primary = new Error('exercise failed');
      const secondary = new Error('tool execution failed');
      const caught = await runWithCleanup(async () => {
        throw primary;
      }, async failures => {
        await cleanupRunInProgress({
          parent: new AbortController(),
          execSettlement: Promise.resolve({ kind: 'rejected', error: secondary }),
          handle: () => undefined,
          handleSettlement: () => undefined,
          failures,
          cleanupTimeoutMs: 10,
        });
      }).then(() => undefined, error => error);

      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toEqual([primary, secondary]);
    });

    it('Phase 2285 B: deduplicates only the same object, not equal messages or primitives', async () => {
      const shared = new Error('shared failure');
      await expect(runWithCleanup(async () => {
        throw shared;
      }, async failures => {
        await cleanupRunInProgress({
          parent: new AbortController(),
          execSettlement: Promise.resolve({ kind: 'rejected', error: shared }),
          handle: () => undefined,
          handleSettlement: () => undefined,
          failures,
          cleanupTimeoutMs: 10,
        });
      })).rejects.toBe(shared);

      for (const primitive of [null, undefined]) {
        const caught = await runWithCleanup(async () => {
          throw primitive;
        }, async failures => {
          await cleanupRunInProgress({
            parent: new AbortController(),
            execSettlement: Promise.resolve({ kind: 'rejected', error: primitive }),
            handle: () => undefined,
            handleSettlement: () => undefined,
            failures,
            cleanupTimeoutMs: 10,
          });
        }).then(() => undefined, error => error);
        expect(caught).toBeInstanceOf(AggregateError);
        expect((caught as AggregateError).errors).toEqual([primitive, primitive]);
      }

      const first = new Error('same message');
      const second = new Error('same message');
      const caught = await runWithCleanup(async () => {
        throw first;
      }, async failures => {
        await cleanupRunInProgress({
          parent: new AbortController(),
          execSettlement: Promise.resolve({ kind: 'rejected', error: second }),
          handle: () => undefined,
          handleSettlement: () => undefined,
          failures,
          cleanupTimeoutMs: 10,
        });
      }).then(() => undefined, error => error);
      expect((caught as AggregateError).errors).toEqual([first, second]);
    });

    it('Phase 2285 B: keeps a raw rejection that arrives when terminate settles the same handle', async () => {
      const rawError = new Error('raw rejection after terminate');
      let rejectHandle!: (error: unknown) => void;
      const handlePromise = new Promise<ExecResult>((_resolve, reject) => { rejectHandle = reject; });
      const handleSettlement = observeSettlement(handlePromise);
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => {
          rejectHandle(rawError);
          return { status: 'gone' };
        }),
      } as unknown as ExecHandle;
      const failures: unknown[] = [];

      await cleanupRunInProgress({
        parent: new AbortController(),
        execSettlement: Promise.resolve({ kind: 'resolved', value: undefined }),
        handle: () => handle,
        handleSettlement: () => handleSettlement,
        failures,
        cleanupTimeoutMs: 10,
      });

      expect(handle.terminate).toHaveBeenCalledTimes(1);
      expect(failures).toContain(rawError);
      expect(failures.some(error => error instanceof Error && error.message.includes('handle settlement'))).toBe(true);
    });

    it('Phase 2285 B: retains the complete non-gone termination outcome as cause', async () => {
      const outcome = {
        status: 'indeterminate',
        identity: { leaderPid: 41, processGroupId: 41 },
        trigger: 'caller_requested',
        termSent: true,
        killSent: false,
        checkedAt: 'controlled',
        reason: 'controlled_unknown',
        evidence: { controlled: true },
      };
      const expectedGone = new ProcessExecError({
        message: 'terminated',
        exitCode: null,
        killed: true,
        termination: { status: 'gone', trigger: 'caller_requested', termSent: true, killSent: false },
      });
      let rejectHandle!: (error: unknown) => void;
      const handlePromise = new Promise<ExecResult>((_resolve, reject) => { rejectHandle = reject; });
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => {
          rejectHandle(expectedGone);
          return outcome;
        }),
      } as unknown as ExecHandle;
      const failures: unknown[] = [];

      await cleanupRunInProgress({
        parent: new AbortController(),
        execSettlement: Promise.resolve({ kind: 'resolved', value: undefined }),
        handle: () => handle,
        handleSettlement: () => undefined,
        failures,
        cleanupTimeoutMs: 10,
      });

      const unconfirmed = failures.find(error => error instanceof Error && error.cause === outcome);
      expect(unconfirmed).toBeInstanceOf(Error);
      expect((unconfirmed as Error & { cause: typeof outcome }).cause).toBe(outcome);
      expect((unconfirmed as Error & { cause: typeof outcome }).cause.identity).toEqual(outcome.identity);
      expect((unconfirmed as Error & { cause: typeof outcome }).cause.evidence).toBe(outcome.evidence);
    });

    it('Phase 2285 B: rereads a handle acquired while awaiting tool settlement', async () => {
      let heldHandle: ExecHandle | undefined;
      let handleSettlement: Promise<Settlement<ExecResult>> | undefined;
      let rejectHandle!: (error: unknown) => void;
      const handlePromise = new Promise<ExecResult>((_resolve, reject) => { rejectHandle = reject; });
      const handle = { promise: handlePromise, terminate: vi.fn() } as unknown as ExecHandle;
      let publishHandle!: () => void;
      const execSettlement = new Promise<Settlement<unknown>>(resolve => {
        publishHandle = () => {
          heldHandle = handle;
          handleSettlement = observeSettlement(handlePromise);
          resolve({ kind: 'resolved', value: undefined });
        };
      });
      const failures: unknown[] = [];
      let completed = false;
      const cleanup = cleanupRunInProgress({
        parent: new AbortController(),
        execSettlement,
        handle: () => heldHandle,
        handleSettlement: () => handleSettlement,
        failures,
        cleanupTimeoutMs: 100,
      }).then(() => { completed = true; });

      publishHandle();
      await sleepMs(20);
      expect(completed).toBe(false);
      const expectedAbort = new ProcessExecError({
        message: 'aborted',
        exitCode: null,
        killed: true,
        termination: { status: 'gone', trigger: 'abort', termSent: false, killSent: false },
      });
      rejectHandle(expectedAbort);
      await cleanup;

      expect(failures).toEqual([]);
      expect(handle.terminate).not.toHaveBeenCalled();
    });

    it('Phase 2285 B: accepts resolved tool and expected-abort controls without failures', async () => {
      const expectedAbort = new ProcessExecError({
        message: 'aborted',
        exitCode: null,
        killed: true,
        termination: { status: 'gone', trigger: 'abort', termSent: false, killSent: false },
      });
      const failures: unknown[] = [];
      const handle = { promise: Promise.reject(expectedAbort), terminate: vi.fn() } as unknown as ExecHandle;
      await cleanupRunInProgress({
        parent: new AbortController(),
        execSettlement: Promise.resolve({ kind: 'resolved', value: undefined }),
        handle: () => handle,
        handleSettlement: () => observeSettlement(handle.promise),
        failures,
        cleanupTimeoutMs: 10,
      });
      expect(failures).toEqual([]);
      expect(handle.terminate).not.toHaveBeenCalled();
    });

    it('Phase 2285 R1: preserves the late tool rejection after a timed-out wait and terminate', async () => {
      const primary = new Error('exercise failed before late tool settlement');
      const handleError = new Error('raw handle rejection after terminate');
      const toolError = new Error('independent tool rejection after terminate');
      let rejectHandle!: (error: unknown) => void;
      const handlePromise = new Promise<ExecResult>((_resolve, reject) => { rejectHandle = reject; });
      const execSettlement = observeSettlement(handlePromise.then(
        () => { throw toolError; },
        () => { throw toolError; },
      ));
      const handleSettlement = observeSettlement(handlePromise);
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => {
          rejectHandle(handleError);
          return { status: 'gone' };
        }),
      } as unknown as ExecHandle;

      const caught = await runWithCleanup(async () => {
        throw primary;
      }, async failures => {
        await cleanupRunInProgress({
          parent: new AbortController(),
          execSettlement,
          handle: () => handle,
          handleSettlement: () => handleSettlement,
          failures,
          cleanupTimeoutMs: 10,
        });
      }).then(() => undefined, error => error);

      expect(caught).toBeInstanceOf(AggregateError);
      const errors = (caught as AggregateError).errors;
      expect(errors).toHaveLength(5);
      expect(errors[0]).toBe(primary);
      expect(errors[1]).toMatchObject({ message: 'Timed out waiting for handle settlement' });
      expect(errors[2]).toMatchObject({ message: 'Timed out waiting for tool execution settlement' });
      expect(errors[3]).toBe(handleError);
      expect(errors[4]).toBe(toolError);
    });

    it('Phase 2285 R1: observes a late tool rejection even when terminate rejects', async () => {
      const stopError = new Error('terminate rejected before late tool settlement');
      const handleError = new Error('handle rejection with failed terminate');
      const toolError = new Error('tool rejection with failed terminate');
      let rejectHandle!: (error: unknown) => void;
      const handlePromise = new Promise<ExecResult>((_resolve, reject) => { rejectHandle = reject; });
      const execSettlement = observeSettlement(handlePromise.catch(() => { throw toolError; }));
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => {
          rejectHandle(handleError);
          throw stopError;
        }),
      } as unknown as ExecHandle;
      const failures: unknown[] = [];

      await cleanupRunInProgress({
        parent: new AbortController(),
        execSettlement,
        handle: () => handle,
        handleSettlement: () => undefined,
        failures,
        cleanupTimeoutMs: 10,
      });

      expect(failures).toHaveLength(4);
      expect(failures[0]).toMatchObject({ message: 'Timed out waiting for tool execution settlement' });
      expect(failures[1]).toBe(stopError);
      expect(failures[2]).toBe(handleError);
      expect(failures[3]).toBe(toolError);
    });

    it('Phase 2285 R1: accepts a tool that resolves after terminate without a new failure', async () => {
      let resolveHandle!: (result: ExecResult) => void;
      const handlePromise = new Promise<ExecResult>(resolve => { resolveHandle = resolve; });
      const execSettlement = observeSettlement(handlePromise);
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => {
          resolveHandle({} as ExecResult);
          return { status: 'gone' };
        }),
      } as unknown as ExecHandle;
      const failures: unknown[] = [];

      await cleanupRunInProgress({
        parent: new AbortController(),
        execSettlement,
        handle: () => handle,
        handleSettlement: () => undefined,
        failures,
        cleanupTimeoutMs: 10,
      });

      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ message: 'Timed out waiting for tool execution settlement' });
    });

    it('Phase 2285 R1: records a bounded second timeout when the tool remains pending', async () => {
      let resolveHandle!: (result: ExecResult) => void;
      const handlePromise = new Promise<ExecResult>(resolve => { resolveHandle = resolve; });
      const execSettlement = observeSettlement(handlePromise);
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => ({ status: 'gone' })),
      } as unknown as ExecHandle;
      const failures: unknown[] = [];

      try {
        await cleanupRunInProgress({
          parent: new AbortController(),
          execSettlement,
          handle: () => handle,
          handleSettlement: () => undefined,
          failures,
          cleanupTimeoutMs: 10,
        });

        expect(failures.map(error => (error as Error).message)).toEqual([
          'Timed out waiting for tool execution settlement',
          'Timed out waiting for handle settlement after terminate',
          'Timed out waiting for tool execution settlement after terminate',
        ]);
      } finally {
        resolveHandle({} as ExecResult);
        await execSettlement;
      }
    });

    it.each([undefined, null, { source: 'already rejected tool' }])(
      'Phase 2285 R1: does not consume an initially rejected tool settlement twice (%s)',
      async toolError => {
        const handle = {
          promise: Promise.resolve({} as ExecResult),
          terminate: vi.fn(async () => ({ status: 'gone' })),
        } as unknown as ExecHandle;
        const failures: unknown[] = [];

        await cleanupRunInProgress({
          parent: new AbortController(),
          execSettlement: Promise.resolve({ kind: 'rejected', error: toolError }),
          handle: () => handle,
          handleSettlement: () => undefined,
          failures,
          cleanupTimeoutMs: 10,
        });

        expect(failures).toEqual([toolError]);
        expect(handle.terminate).toHaveBeenCalledTimes(1);
      },
    );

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

    it('Phase 2285 C: does not misclassify a file that remains through the deadline', async () => {
      const file = path.join(tmpDir, 'controlled-still-present-running.json');
      const spy = vi.spyOn(ownedRunningTaskAccess, 'access').mockResolvedValue(undefined);
      try {
        await expect(waitForOwnedRunningTaskGone(file, 5)).rejects.toThrow(`Timed out waiting for ${file} to disappear`);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('Phase 2285 D: rethrows a lone fallback termination rejection by identity', async () => {
      const stopError = new Error('fallback terminate rejected');
      const expectedGone = new ProcessExecError({
        message: 'terminated',
        exitCode: null,
        killed: true,
        termination: { status: 'gone', trigger: 'caller_requested', termSent: true, killSent: false },
      });
      const handlePromise = Promise.reject(expectedGone);
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => { throw stopError; }),
      } as unknown as ExecHandle;
      const handleSettlement = observeSettlement(handlePromise);

      await expect(runWithCleanup(async () => {}, async failures => {
        await cleanupOwnedExecutionFallback({
          handle: () => handle,
          handleSettlement: () => handleSettlement,
          failures,
          cleanupTimeoutMs: 10,
        });
      })).rejects.toBe(stopError);
      expect(handle.terminate).toHaveBeenCalledTimes(1);
    });

    it('Phase 2285 D: aggregates the exercise and fallback rejection without replacement', async () => {
      const primary = new Error('primary assertion failed');
      const stopError = new Error('fallback terminate rejected with primary');
      const expectedGone = new ProcessExecError({
        message: 'terminated',
        exitCode: null,
        killed: true,
        termination: { status: 'gone', trigger: 'caller_requested', termSent: true, killSent: false },
      });
      const handlePromise = Promise.reject(expectedGone);
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => { throw stopError; }),
      } as unknown as ExecHandle;
      const handleSettlement = observeSettlement(handlePromise);
      const caught = await runWithCleanup(async () => {
        throw primary;
      }, async failures => {
        await cleanupOwnedExecutionFallback({
          handle: () => handle,
          handleSettlement: () => handleSettlement,
          failures,
          cleanupTimeoutMs: 10,
        });
      }).then(() => undefined, error => error);

      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toEqual([primary, stopError]);
    });

    it('Phase 2285 D: preserves a complete non-gone fallback outcome', async () => {
      const outcome = {
        status: 'still_alive',
        identity: { leaderPid: 42, processGroupId: 42 },
        trigger: 'caller_requested',
        termSent: true,
        killSent: true,
        checkedAt: 'controlled',
        evidence: { controlled: 'fallback' },
      };
      const handle = {
        promise: Promise.resolve({} as ExecResult),
        terminate: vi.fn(async () => outcome),
      } as unknown as ExecHandle;
      const caught = await runWithCleanup(async () => {}, async failures => {
        await cleanupOwnedExecutionFallback({
          handle: () => handle,
          handleSettlement: () => observeSettlement(handle.promise),
          failures,
          cleanupTimeoutMs: 10,
        });
      }).then(() => undefined, error => error);

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).cause).toBe(outcome);
      expect(((caught as Error).cause as typeof outcome).identity).toEqual(outcome.identity);
      expect(((caught as Error).cause as typeof outcome).evidence).toBe(outcome.evidence);
    });

    it('Phase 2285 D: accepts a gone outcome and resolved handle without extra failure', async () => {
      const handle = {
        promise: Promise.resolve({} as ExecResult),
        terminate: vi.fn(async () => ({ status: 'gone' })),
      } as unknown as ExecHandle;

      await expect(runWithCleanup(async () => {}, async failures => {
        await cleanupOwnedExecutionFallback({
          handle: () => handle,
          handleSettlement: () => observeSettlement(handle.promise),
          failures,
          cleanupTimeoutMs: 10,
        });
      })).resolves.toBeUndefined();
      expect(handle.terminate).toHaveBeenCalledTimes(1);
    });

    it('Phase 2285 D: observes the original settlement after fallback termination rejects', async () => {
      const stopError = new Error('fallback terminate failed before settlement');
      const rawError = new Error('raw handle rejection after failed fallback');
      let rejectHandle!: (error: unknown) => void;
      const handlePromise = new Promise<ExecResult>((_resolve, reject) => { rejectHandle = reject; });
      let observed = false;
      const handleSettlement = observeSettlement(handlePromise).then(settlement => {
        observed = true;
        return settlement;
      });
      const handle = {
        promise: handlePromise,
        terminate: vi.fn(async () => {
          rejectHandle(rawError);
          throw stopError;
        }),
      } as unknown as ExecHandle;
      const caught = await runWithCleanup(async () => {}, async failures => {
        await cleanupOwnedExecutionFallback({
          handle: () => handle,
          handleSettlement: () => handleSettlement,
          failures,
          cleanupTimeoutMs: 10,
        });
      }).then(() => undefined, error => error);

      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toEqual([stopError, rawError]);
      expect(observed).toBe(true);
      expect(handle.terminate).toHaveBeenCalledTimes(1);
    });
  });

  it('should still kill process when signal aborts before migration', async () => {
    const execWithHandle = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: (args, ctx) => execWithHandle(args, ctx),
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const controller = new AbortController();
    const ctx = makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal });

    const execPromise = tool.execute({ command: 'sleep 5' }, ctx);
    // Give spawn a moment to start before aborting.
    await sleepMs(PRE_ABORT_SPAWN_WAIT_MS);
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
    const base = createExecWithHandle();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async (args, ctx) => {
        const handle = await base(args, ctx);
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
    const execPromise = tool.execute({ command: 'sleep 5' }, ctx);
    await sleepMs(PRE_ABORT_SPAWN_WAIT_MS);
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
    await sleepMs(INDETERMINATE_CLEANUP_OBSERVATION_MS);

    const runningFile = path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`);
    expect(await fs.stat(runningFile).then(() => true).catch(() => false)).toBe(true);
    const doneFile = path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`);
    expect(await fs.stat(doneFile).then(() => true).catch(() => false)).toBe(false);
    const resultFile = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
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
  let nodeFs: NodeFileSystem;
  let system: AsyncTaskSystem;
  let audit: AuditLog;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `timeout-dual-mode-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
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
  let nodeFs: NodeFileSystem;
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
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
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

  it('phase 2110: explicit timeout persists 2001B Unicode output through the shared formatter', async () => {
    const output = '中'.repeat(667);
    const child = spawn(process.execPath, ['-e', '']);
    const handle: ExecHandle = {
      subscribeOutput: (listener) => {
        child.stdout?.on('data', listener);
        child.stderr?.on('data', listener);
        return () => {
          child.stdout?.off('data', listener);
          child.stderr?.off('data', listener);
        };
      },
      detach: () => child.unref(),
      promise: Promise.resolve({ output, stdout: output, exitCode: 0 }),
      terminate: async () => { throw new Error('explicit timeout success must not terminate'); },
    };
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => handle,
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const result = await tool.execute({ command: 'unused', timeoutMs: CONTROLLED_EXPLICIT_TIMEOUT_MS }, makeWrapperCtx());

    expect(result.success).toBe(true);
    expect(result.content).toContain('Full output (2001 bytes) saved.');
    const overflowFiles = await readOverflowFiles();
    expect(overflowFiles).toHaveLength(1);
    expect(overflowFiles[0].endsWith(output)).toBe(true);
  });

  it('phase 2120: async sync success propagates committed durability without changing success', async () => {
    const output = 'x'.repeat(2001);
    const child = spawn(process.execPath, ['-e', '']);
    const handle: ExecHandle = {
      subscribeOutput: (listener) => {
        child.stdout?.on('data', listener);
        child.stderr?.on('data', listener);
        return () => {
          child.stdout?.off('data', listener);
          child.stderr?.off('data', listener);
        };
      },
      detach: () => child.unref(),
      promise: Promise.resolve({ output, stdout: output, exitCode: 0 }),
      terminate: async () => { throw new Error('sync success must not terminate'); },
    };
    const outcome = {
      kind: 'committed_platform_limited' as const,
      error: Object.assign(new Error('async directory sync unsupported'), { code: 'ENOTSUP' }),
    };
    const realWrite = nodeFs.writeAtomic.bind(nodeFs);
    const write = vi.spyOn(nodeFs, 'writeAtomic').mockImplementation(async (file, content) => {
      await realWrite(file, content);
      return outcome;
    });
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => handle,
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const result = await tool.execute({ command: 'unused', timeoutMs: CONTROLLED_EXPLICIT_TIMEOUT_MS }, makeWrapperCtx());

    expect(result.success).toBe(true);
    expect(result.content).toContain('Full output (2001 bytes) saved.');
    expect(result.content).toContain('[artifact committed but durability unconfirmed: committed_platform_limited]');
    expect(result.content).toContain('async directory sync unsupported');
    expect(result.content).toContain('[path]: tasks/sync/exec/');
    expect(write).toHaveBeenCalledTimes(1);
    const overflowFiles = await readOverflowFiles();
    expect(overflowFiles).toHaveLength(1);
    expect(overflowFiles[0].endsWith(output)).toBe(true);
  });

  it('phase 2122: async sync errors propagate the UTF-8-byte-budgeted failure preview', async () => {
    const output = '😀'.repeat(501);
    const child = spawn(process.execPath, ['-e', '']);
    const handle: ExecHandle = {
      subscribeOutput: (listener) => {
        child.stdout?.on('data', listener);
        child.stderr?.on('data', listener);
        return () => {
          child.stdout?.off('data', listener);
          child.stderr?.off('data', listener);
        };
      },
      detach: () => child.unref(),
      promise: Promise.reject(new ProcessExecError({
        message: `Command timed out after ${CONTROLLED_EXPLICIT_TIMEOUT_MS}ms`,
        output,
        exitCode: null,
        killed: true,
      })),
      terminate: async () => { throw new Error('sync error must not terminate again'); },
    };
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => handle,
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const result = await tool.execute({ command: 'unused', timeoutMs: CONTROLLED_EXPLICIT_TIMEOUT_MS }, makeWrapperCtx());

    expect(result.success).toBe(false);
    expect(result.content).toContain(`Error: Command timed out after ${CONTROLLED_EXPLICIT_TIMEOUT_MS}ms`);
    expect(result.content).toContain('Full output (2004 bytes) saved.');
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
    expect(() => assertWellFormedUnicode(result.content)).not.toThrow();
    const overflowFiles = await readOverflowFiles();
    expect(overflowFiles).toHaveLength(1);
    expect(overflowFiles[0].endsWith(output)).toBe(true);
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
  let nodeFs: NodeFileSystem;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `subagent-exec-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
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
    const result = await execTool!.execute({ command: 'sleep 0.15 && echo subagent-sync' }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('subagent-sync');
    expect(result.metadata).toBeUndefined();
  });

  it('should exclude async wrapper from subagent profile', async () => {
    const plainExec = createExecTool();
    const baseRegistry = createToolRegistry();
    baseRegistry.register(plainExec);

    const subagentTools = baseRegistry.getForProfile('subagent');
    const execTool = subagentTools.find(t => t.name === EXEC_TOOL_NAME);

    expect(execTool).toBeDefined();
    // The async wrapper only declares 'full', so the subagent profile must keep the plain tool.
    expect(execTool!.profiles).toContain('subagent');
  });
});


describe('migrated process hard timeout (Phase 777)', () => {
  let tmpDir: string;
  let nodeFs: NodeFileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;
  let system: AsyncTaskSystem;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `migrated-hard-timeout-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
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
  let nodeFs: NodeFileSystem;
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
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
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
  let nodeFs: NodeFileSystem;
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
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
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
  let nodeFs: NodeFileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;
  let system: AsyncTaskSystem;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `phase1272-30s-regression-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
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


/** Phase 2146 B5: durable output/terminal records with a controlled L1 handle. */
describe('phase 2146 B5: migrated exec persistence owner', () => {
  interface ControlledHandle {
    handle: ExecHandle;
    identity: ExecutionIdentity;
    subscribed: Promise<void>;
    subscriptionOptions: Array<{ replay?: boolean } | undefined>;
    resolve(result?: ExecResult): void;
    reject(error: unknown): void;
    stop(): Promise<void>;
  }

  let tmpDir: string;
  let nodeFs: NodeFileSystem;
  let audit: AuditLog;
  let system: AsyncTaskSystem;
  let sendToolResult: ReturnType<typeof vi.fn>;
  let streamEvents: Array<Record<string, unknown>>;
  let controlledHandles: ControlledHandle[];

  function makeControlledHandle(earlyOutput?: string): ControlledHandle {
    // A 1s keep-alive interval is long enough to cover each controlled test.
    const KEEP_ALIVE_INTERVAL_MS = 1000;
    const child = spawn(process.execPath, ['-e', `setInterval(() => {}, ${KEEP_ALIVE_INTERVAL_MS})`], {
      cwd: tmpDir,
      detached: true,
      stdio: 'ignore',
    });
    const identity: ExecutionIdentity = { leaderPid: child.pid!, processGroupId: child.pid! };
    const subscriptionOptions: Array<{ replay?: boolean } | undefined> = [];
    const listeners = new Set<(chunk: Buffer) => void>();
    let resolvePromise!: (result: ExecResult) => void;
    let rejectPromise!: (error: unknown) => void;
    let markSubscribed!: () => void;
    const subscribed = new Promise<void>(resolve => { markSubscribed = resolve; });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    let stopPromise: Promise<void> | undefined;
    const stop = (): Promise<void> => {
      stopPromise ??= (async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      })();
      return stopPromise;
    };
    const promise = new Promise<ExecResult>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const handle: ExecHandle = {
      identity,
      promise,
      subscribeOutput: (listener, options) => {
        subscriptionOptions.push(options);
        listeners.add(listener);
        if (options?.replay === true && earlyOutput !== undefined) listener(Buffer.from(earlyOutput));
        markSubscribed();
        return () => { listeners.delete(listener); };
      },
      detach: () => child.unref(),
      terminate: async (trigger = 'caller_requested') => {
        await stop();
        return {
          status: 'gone',
          identity,
          trigger,
          termSent: false,
          killSent: true,
          completedAt: new Date().toISOString(),
          evidence: { version: 1, atMs: Date.now(), facts: [{ source: 'controlled-handle' }] },
        };
      },
    };
    const controlled: ControlledHandle = {
      handle,
      identity,
      subscribed,
      subscriptionOptions,
      resolve: (result = { output: '', stdout: '', stderr: '', exitCode: 0 }) => resolvePromise(result),
      reject: error => rejectPromise(error),
      stop,
    };
    controlledHandles.push(controlled);
    return controlled;
  }

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `phase2146-b5-wrapper-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: tmpDir });
    const mockAudit = makeMockAudit();
    audit = mockAudit.audit;
    sendToolResult = vi.fn().mockResolvedValue(undefined);
    streamEvents = [];
    controlledHandles = [];
    system = new AsyncTaskSystem(tmpDir, nodeFs, {
      shortIdIndex: new InMemoryShortIdIndex(),
      auditWriter: audit,
      parentStreamLog: { write: entry => { streamEvents.push(entry); } },
      sendToolResult,
      sendFallbackResult: vi.fn().mockResolvedValue(undefined),
      ...makeTaskSystemDeps(),
    });
    await system.initialize();
  });

  afterEach(async () => {
    await system.shutdown(ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS).catch(() => { /* silent */ });
    for (const controlled of controlledHandles) await controlled.stop();
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* silent cleanup */ });
  });

  it('R1: failed inbox intent keeps abort attached and never detaches or reports background acceptance', async () => {
    const controlled = makeControlledHandle();
    const detach = vi.spyOn(controlled.handle, 'detach');
    const terminate = vi.spyOn(controlled.handle, 'terminate');
    const parent = new AbortController();
    let proxySignal: AbortSignal | undefined;
    let failedIntent = false;
    const write = nodeFs.writeAtomicSync.bind(nodeFs);
    vi.spyOn(nodeFs, 'writeAtomicSync').mockImplementation((file, bytes) => {
      if (file.startsWith(TASKS_QUEUES_RUNNING_DIR) && JSON.parse(bytes).deliveryMode === 'inbox') {
        failedIntent = true;
        parent.abort(new Error('abort during unsuccessful migration'));
        expect(proxySignal?.aborted).toBe(true);
        throw new Error('inbox intent disk failure');
      }
      return write(file, bytes);
    });
    const tool = system.createAsyncExecWrapper({ softTimeoutMs: 0,
      execWithHandle: async (args, ctx) => {
        proxySignal = ctx.signal;
        args.onExecutionIdentity?.(controlled.identity);
        return controlled.handle;
      } });
    const result = await tool.execute({ command: 'controlled' }, makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: parent.signal }));
    expect(failedIntent).toBe(true);
    expect(result.success).toBe(false);
    expect(result.content).toContain('Failed to persist background delivery intent');
    expect(detach).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledTimes(1);
    const ids = (await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR))).filter(id => id.length === 36);
    const record = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, ids[0], 'result-envelope.json'), 'utf8'));
    expect(record.delivery).toBe('foreground');
  });

  it('R1: background acceptance detaches only after durable inbox intent and shutdown observes the monitor', async () => {
    const controlled = makeControlledHandle();
    const originalDetach = controlled.handle.detach;
    let fullId: string | undefined;
    vi.spyOn(controlled.handle, 'detach').mockImplementation(() => {
      const rows = nodeFs.listSync(TASKS_QUEUES_RUNNING_DIR);
      expect(rows).toHaveLength(1);
      const task = JSON.parse(nodeFs.readSync(rows[0].path));
      expect(task.deliveryMode).toBe('inbox');
      fullId = task.id;
      originalDetach();
    });
    const tool = system.createAsyncExecWrapper({ softTimeoutMs: 0,
      execWithHandle: async args => { args.onExecutionIdentity?.(controlled.identity); return controlled.handle; } });
    const accepted = await tool.execute({ command: 'controlled' }, makeExecContext({ fs: nodeFs, workspaceDir: tmpDir }));
    expect(accepted.success).toBe(true);
    expect(fullId).toBeDefined();
    const shutdown = system.requestShutdown();
    expect(shutdown.snapshot().pending).toContain(fullId);
    expect(shutdown.snapshot().work).toBe('active');
    controlled.resolve({ output: 'exact body', stdout: 'exact body', stderr: '', exitCode: 0 });
    expect((await shutdown.completion).work).toBe('quiesced');
    const record = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId!, 'result-envelope.json'), 'utf8'));
    expect(record).toMatchObject({ terminal: 'done', disposition: 'returned', delivery: 'inbox' });
  });

  it('creates result.txt at identity checkpoint and persists replayed early output exactly once', async () => {
    const controlled = makeControlledHandle('early-before-subscription\n');
    let checkpointObserved = false;
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async args => {
        args.onExecutionIdentity?.(controlled.identity);
        const resultIds = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR));
        expect(resultIds).toHaveLength(1);
        const checkpointOutput = await fs.readFile(
          path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, resultIds[0], 'result.txt'), 'utf-8',
        );
        expect(checkpointOutput).toBe('');
        checkpointObserved = true;
        return controlled.handle;
      },
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const execution = tool.execute(
      { command: 'controlled' },
      makeExecContext({ fs: nodeFs, workspaceDir: tmpDir }),
    );
    await controlled.subscribed;
    const [fullId] = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR));
    const resultPath = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result.txt');
    expect(await fs.readFile(resultPath, 'utf-8')).toBe('early-before-subscription\n');

    controlled.resolve({ output: 'early-before-subscription\n', stdout: 'early-before-subscription\n', stderr: '', exitCode: 0 });
    const result = await execution;
    expect(result.success).toBe(true);
    expect(checkpointObserved).toBe(true);
    expect(controlled.subscriptionOptions).toEqual([{ replay: true }]);
    expect(await fs.readFile(resultPath, 'utf-8')).toBe('early-before-subscription\n');
    const exitRecord = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json'), 'utf-8'));
    expect(exitRecord).toMatchObject({ version: 1, taskId: fullId, classification: 'success', exitCode: 0 });
  });

  it('contains append failures inside the output callback and vetoes clean exit/done', async () => {
    const controlled = makeControlledHandle('cannot-persist\n');
    vi.spyOn(nodeFs, 'appendSync').mockImplementation(() => {
      throw Object.assign(new Error('injected append EIO'), { code: 'EIO' });
    });
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => controlled.handle,
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const execution = tool.execute(
      { command: 'controlled' },
      makeExecContext({ fs: nodeFs, workspaceDir: tmpDir }),
    );
    await controlled.subscribed;
    controlled.resolve({ output: 'cannot-persist\n', stdout: 'cannot-persist\n', stderr: '', exitCode: 0 });
    const result = await execution;

    expect(result.success).toBe(false);
    expect(result.content).toContain('Failed to persist migrated exec output');
    const runningFiles = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR));
    expect(runningFiles.filter(name => name.endsWith('.json'))).toHaveLength(1);
    const fullId = runningFiles.find(name => name.endsWith('.json'))!.replace(/\.json$/, '');
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`)).then(() => true).catch(() => false)).toBe(false);
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json')).then(() => true).catch(() => false)).toBe(false);
    const runningTask = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`), 'utf-8'));
    expect(runningTask.migratedExecTerminalIntent).toMatchObject({
      version: 1,
      stage: 'output_append',
      error: expect.stringContaining('injected append EIO'),
    });
    expect(sendToolResult).not.toHaveBeenCalled();
  });

  it('exit record write failure blocks delivery, terminal move, and completion event', async () => {
    const controlled = makeControlledHandle();
    let markExitWriteAttempt!: () => void;
    const exitWriteAttempt = new Promise<void>(resolve => { markExitWriteAttempt = resolve; });
    const realWriteAtomicSync = nodeFs.writeAtomicSync.bind(nodeFs);
    vi.spyOn(nodeFs, 'writeAtomicSync').mockImplementation((file, content) => {
      if (file.endsWith('exit.json')) {
        markExitWriteAttempt();
        throw Object.assign(new Error('injected exit ENOSPC'), { code: 'ENOSPC' });
      }
      return realWriteAtomicSync(file, content);
    });
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => controlled.handle,
      softTimeoutMs: IMMEDIATE_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const migrated = await tool.execute(
      { command: 'controlled' },
      makeExecContext({ fs: nodeFs, workspaceDir: tmpDir }),
    );
    expect(migrated.metadata).toMatchObject({ async: true, migrated: true });
    const fullId = migrated.metadata?.fullTaskId as string;
    controlled.resolve({ output: 'finished', stdout: 'finished', stderr: '', exitCode: 0 });
    await exitWriteAttempt;
    await Promise.resolve();

    expect(sendToolResult).not.toHaveBeenCalled();
    expect(streamEvents.some(entry => entry.type === 'task_started')).toBe(true);
    expect(streamEvents.some(entry => entry.type === 'task_completed')).toBe(false);
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`)).then(() => true).catch(() => false)).toBe(true);
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`)).then(() => true).catch(() => false)).toBe(false);
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json')).then(() => true).catch(() => false)).toBe(false);
    const runningTask = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, `${fullId}.json`), 'utf-8'));
    expect(runningTask.migratedExecTerminalIntent).toMatchObject({
      version: 1,
      stage: 'exit_record_write',
      error: expect.stringContaining('injected exit ENOSPC'),
    });
  });

  it.each([
    { classification: 'nonzero_exit', exitCode: 23, signal: undefined, trigger: undefined, maxBufferExceeded: false },
    { classification: 'timeout', exitCode: null, signal: 'SIGTERM', trigger: 'timeout', maxBufferExceeded: false },
    { classification: 'max_buffer', exitCode: null, signal: 'SIGTERM', trigger: 'max_buffer', maxBufferExceeded: true },
  ] as const)('persists a task-bound $classification ProcessExecError record with available evidence', async fixture => {
    const controlled = makeControlledHandle();
    const evidence = { version: 1 as const, atMs: 1234, facts: [{ fixture: fixture.classification }] };
    const error = new ProcessExecError({
      message: `injected ${fixture.classification}`,
      output: 'partial',
      exitCode: fixture.exitCode,
      signal: fixture.signal,
      stderr: 'raw stderr',
      maxBufferExceeded: fixture.maxBufferExceeded,
      evidence,
      termination: fixture.trigger === undefined ? undefined : {
        status: 'gone',
        trigger: fixture.trigger,
        termSent: true,
        killSent: false,
        identity: controlled.identity,
        evidence,
      },
    });
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => controlled.handle,
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const execution = tool.execute(
      { command: 'controlled' },
      makeExecContext({ fs: nodeFs, workspaceDir: tmpDir }),
    );
    await controlled.subscribed;
    controlled.reject(error);
    const result = await execution;
    // A plain nonzero exit is a completed command (success=true); timeout and
    // maxBuffer have exitCode=null and remain real tool failures.
    expect(result.success).toBe(fixture.exitCode !== null);

    const doneFiles = (await fs.readdir(path.join(tmpDir, TASKS_QUEUES_DONE_DIR))).filter(name => name.endsWith('.json'));
    expect(doneFiles).toHaveLength(1);
    const fullId = doneFiles[0].replace(/\.json$/, '');
    const exitRecord = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json'), 'utf-8'));
    expect(exitRecord).toMatchObject({
      version: 1,
      taskId: fullId,
      classification: fixture.classification,
      exitCode: fixture.exitCode,
      stderr: 'raw stderr',
      evidence,
    });
    expect(exitRecord.signal).toBe(fixture.signal);
    if (fixture.trigger === undefined) {
      expect(exitRecord.termination).toBeUndefined();
    } else {
      expect(exitRecord.termination).toMatchObject({
        status: 'gone',
        trigger: fixture.trigger,
        identity: controlled.identity,
      });
    }
  });

  it('closes a migration presentation index failure through the same recoverable failed path', async () => {
    const controlled = makeControlledHandle();
    const realSave = InMemoryShortIdIndex.prototype.save;
    let saveCount = 0;
    vi.spyOn(InMemoryShortIdIndex.prototype, 'save').mockImplementation(function () {
      saveCount += 1;
      if (saveCount === 2) throw new Error('injected migration index EIO');
      realSave.call(this);
    });
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => controlled.handle,
      softTimeoutMs: IMMEDIATE_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const result = await tool.execute(
      { command: 'controlled' },
      makeExecContext({ fs: nodeFs, workspaceDir: tmpDir }),
    );

    expect(result.success).toBe(false);
    expect(result.content).toContain('injected migration index EIO');
    const failedFiles = (await fs.readdir(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR))).filter(name => name.endsWith('.json'));
    expect(failedFiles).toHaveLength(1);
    const fullId = failedFiles[0].replace(/\.json$/, '');
    const failedTask = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR, failedFiles[0]), 'utf-8'));
    expect(failedTask.migratedExecTerminalIntent).toMatchObject({
      stage: 'migration_index_save',
      error: expect.stringContaining('injected migration index EIO'),
      termination: { status: 'gone' },
    });
    expect(JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json'), 'utf-8'))).toMatchObject({
      classification: 'error',
      taskId: fullId,
    });
  });

  it('keeps a non-gone checkpoint failure running with durable intent without awaiting process settlement', async () => {
    const controlled = makeControlledHandle();
    controlled.handle.terminate = vi.fn().mockResolvedValue({
      status: 'still_alive',
      identity: controlled.identity,
      trigger: 'caller_requested',
      termSent: true,
      killSent: false,
      checkedAt: new Date().toISOString(),
      evidence: { version: 1, atMs: 1234, facts: [{ source: 'injected-non-gone' }] },
    });
    const realEnsureDirSync = nodeFs.ensureDirSync.bind(nodeFs);
    vi.spyOn(nodeFs, 'ensureDirSync').mockImplementation(dir => {
      if (dir.includes(TASKS_QUEUES_RESULTS_DIR)) throw Object.assign(new Error('injected result dir EIO'), { code: 'EIO' });
      realEnsureDirSync(dir);
    });
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => controlled.handle,
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const result = await tool.execute(
      { command: 'controlled' },
      makeExecContext({ fs: nodeFs, workspaceDir: tmpDir }),
    );

    expect(result.success).toBe(false);
    expect(result.content).toContain('injected result dir EIO');
    const runningFiles = (await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR))).filter(name => name.endsWith('.json'));
    expect(runningFiles).toHaveLength(1);
    const fullId = runningFiles[0].replace(/\.json$/, '');
    const runningTask = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RUNNING_DIR, runningFiles[0]), 'utf-8'));
    expect(runningTask.terminalState).toBeUndefined();
    expect(runningTask.migratedExecTerminalIntent).toMatchObject({
      version: 1,
      stage: 'result_dir_create',
      error: expect.stringContaining('injected result dir EIO'),
      termination: { status: 'still_alive', trigger: 'caller_requested' },
      evidence: { facts: [{ source: 'injected-non-gone' }] },
    });
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json')).then(() => true).catch(() => false)).toBe(false);
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR, `${fullId}.json`)).then(() => true).catch(() => false)).toBe(false);
  });

  it('persists command abort as a returned tool call, with abort evidence retained', async () => {
    const controlled = makeControlledHandle();
    const controller = new AbortController();
    const tool = system.createAsyncExecWrapper({
      execWithHandle: async () => controlled.handle,
      softTimeoutMs: NO_MIGRATION_SOFT_TIMEOUT_MS,
    });

    const execution = tool.execute(
      { command: 'controlled' },
      makeExecContext({ fs: nodeFs, workspaceDir: tmpDir, signal: controller.signal }),
    );
    await controlled.subscribed;
    controller.abort();
    const result = await execution;
    expect(result.success).toBe(false);

    const [fullId] = await fs.readdir(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR));
    const exitRecord = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'exit.json'), 'utf-8'));
    expect(exitRecord).toMatchObject({
      version: 1,
      taskId: fullId,
      classification: 'abort',
      exitCode: null,
      termination: {
        status: 'gone',
        trigger: 'abort',
        identity: controlled.identity,
        termSent: false,
        killSent: true,
      },
      evidence: { version: 1, atMs: expect.any(Number), facts: [{ source: 'controlled-handle' }] },
    });
    expect(typeof exitRecord.termination.completedAt).toBe('string');
    const completion = JSON.parse(await fs.readFile(path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, fullId, 'result-envelope.json'), 'utf8'));
    expect(completion).toMatchObject({ terminal: 'done', disposition: 'returned', delivery: 'foreground',
      result: { is_error: true, metadata: { classification: 'abort', termination: { status: 'gone' } } } });
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_FAILED_DIR, `${fullId}.json`)).then(() => true).catch(() => false)).toBe(false);
    expect(await fs.stat(path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${fullId}.json`)).then(() => true).catch(() => false)).toBe(true);
  });
});
