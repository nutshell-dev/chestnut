/**
 * Zero-child-process unit cases split from migrated-exec.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as fs from 'fs/promises';

import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { createExecWithHandle, createExecTool, EXEC_TOOL_NAME } from '../../../src/foundation/command-tool/exec.js';
import { EXEC_MAX_OUTPUT } from '../../../src/foundation/command-tool/constants.js';
import { assertWellFormedUnicode } from '../../../src/foundation/node-utils/utf8.js';
import { createToolRegistry } from '../../../src/foundation/tools/index.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { makeTaskSystemDeps } from '../../helpers/task-system.js';
import { TASKS_QUEUES_RESULTS_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR } from '../../../src/core/async-task-system/dirs.js';
import { ProcessExecError, resolveHostCommand, type ExecHandle, type ExecResult, type ExecutionIdentity } from '../../../src/foundation/process-exec/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../../utils/temp.js';

const ASYNC_SETTLE_TIMEOUT_MS = 5_000;
const WAIT_POLL_INTERVAL_MS = 10;
const EXEC_CLEANUP_TIMEOUT_MS = 5_000;
const ASYNC_SYSTEM_SHUTDOWN_TIMEOUT_MS = 1000;
const FAST_SOFT_TIMEOUT_MS = 100;
const NO_MIGRATION_SOFT_TIMEOUT_MS = 10_000;
const CONTROLLED_EXPLICIT_TIMEOUT_MS = 1000;
const IMMEDIATE_MIGRATION_SOFT_TIMEOUT_MS = 10;
const LONG_BLOCKING_TIMEOUT_MS = 10 * 60_000;
const SHORT_EMPTY_WAIT_TIMEOUT_MS = 20;
const SHORT_CLEANUP_TIMEOUT_MS = 10;
const CONTROLLED_REREAD_CLEANUP_TIMEOUT_MS = 100;
const CONTROLLED_REREAD_OBSERVATION_MS = 20;
const SHORT_RUNNING_FILE_TIMEOUT_MS = 5;
const ZERO_SOFT_TIMEOUT_MS = 0;

function sleepMs(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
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

describe('createAsyncExecWrapper', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let auditEvents: Array<[string, ...(string | number)[]]>;
  let system: AsyncTaskSystem;

  beforeEach(async () => {
    tmpDir = createTrackedTempDirSync('migrated-exec-unit-wrapper-');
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
    cleanupTempDirSync(tmpDir);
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
      await expect(waitForRunningTaskFile(runningDir, SHORT_EMPTY_WAIT_TIMEOUT_MS))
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
            cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
        cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
        cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
        cleanupTimeoutMs: CONTROLLED_REREAD_CLEANUP_TIMEOUT_MS,
      }).then(() => { completed = true; });

      publishHandle();
      await sleepMs(CONTROLLED_REREAD_OBSERVATION_MS);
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
        cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
        cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
        cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
        });

        expect(failures).toEqual([toolError]);
        expect(handle.terminate).toHaveBeenCalledTimes(1);
      },
    );


    it('Phase 2285 C: does not misclassify a file that remains through the deadline', async () => {
      const file = path.join(tmpDir, 'controlled-still-present-running.json');
      const spy = vi.spyOn(ownedRunningTaskAccess, 'access').mockResolvedValue(undefined);
      try {
        await expect(waitForOwnedRunningTaskGone(file, SHORT_RUNNING_FILE_TIMEOUT_MS)).rejects.toThrow(`Timed out waiting for ${file} to disappear`);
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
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
          cleanupTimeoutMs: SHORT_CLEANUP_TIMEOUT_MS,
        });
      }).then(() => undefined, error => error);

      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toEqual([stopError, rawError]);
      expect(observed).toBe(true);
      expect(handle.terminate).toHaveBeenCalledTimes(1);
    });
  });
});


describe('phase 1750: wrapper sync return path truncation', () => {
  let tmpDir: string;
  let nodeFs: FileSystem;
  let system: AsyncTaskSystem;
  let audit: AuditLog;

  beforeEach(async () => {
    tmpDir = createTrackedTempDirSync('migrated-exec-unit-truncation-');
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
    cleanupTempDirSync(tmpDir);
  });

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

  it('phase 2110: explicit timeout persists 2001B Unicode output through the shared formatter', async () => {
    const output = '中'.repeat(667);
    const handle: ExecHandle = {
      subscribeOutput: () => () => {},
      detach: () => {},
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
    const handle: ExecHandle = {
      subscribeOutput: () => () => {},
      detach: () => {},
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
    const handle: ExecHandle = {
      subscribeOutput: () => () => {},
      detach: () => {},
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
});


describe('subagent exec registry (Phase 773)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTrackedTempDirSync('migrated-exec-unit-subagent-');
  });

  afterEach(() => {
    cleanupTempDirSync(tmpDir);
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
  let nodeFs: FileSystem;
  let audit: AuditLog;
  let system: AsyncTaskSystem;
  let sendToolResult: ReturnType<typeof vi.fn>;
  let streamEvents: Array<Record<string, unknown>>;
  let controlledHandles: ControlledHandle[];
  let nextFakePid = 0;
  const FAKE_PID_BASE = 900_000;

  function makeControlledHandle(earlyOutput?: string): ControlledHandle {
    const pid = FAKE_PID_BASE + nextFakePid++;
    const identity: ExecutionIdentity = { leaderPid: pid, processGroupId: pid };
    const subscriptionOptions: Array<{ replay?: boolean } | undefined> = [];
    const listeners = new Set<(chunk: Buffer) => void>();
    let resolvePromise!: (result: ExecResult) => void;
    let rejectPromise!: (error: unknown) => void;
    let markSubscribed!: () => void;
    const subscribed = new Promise<void>(resolve => { markSubscribed = resolve; });
    const stop = async (): Promise<void> => { /* pure in-memory handle: no OS child */ };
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
      detach: () => { /* pure in-memory handle */ },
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
    tmpDir = createTrackedTempDirSync('migrated-exec-unit-persistence-');
    nodeFs = createNoFsyncFileSystem(tmpDir);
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
    cleanupTempDirSync(tmpDir);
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
    const tool = system.createAsyncExecWrapper({ softTimeoutMs: ZERO_SOFT_TIMEOUT_MS,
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
    const tool = system.createAsyncExecWrapper({ softTimeoutMs: ZERO_SOFT_TIMEOUT_MS,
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
