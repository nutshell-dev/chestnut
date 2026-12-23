/**
 * Phase 2302 Step F: real ATS → SubAgent → outcome → completion → packet →
 * inbox composition across independent OS processes.
 *
 * O = original owner (real receiver + non-cooperative controlled tool)
 * A = fresh ATS that creates the task and persists the cancellation, then exits
 * B = fresh ATS that recovers, binds O's exact attempt, drives the stop port and
 *     consumes the real outcome through the production completion/delivery path.
 */
import { describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { prepareSubagentInput } from '../../src/core/subagent/index.js';
import { createCanonicalToolManifestFromDefinitions } from '../../src/foundation/tools/index.js';
import { makeTestAgentAccess } from '../helpers/agent-access.js';
import { waitFor } from '../helpers/wait-for.js';
import { cleanupTempDir, createScopedTempDirSync, getTrackedDirs } from '../utils/temp.js';
import { DEFAULT_TEST_CHILD_EXIT_CONFIRM_MS, runChildProcess } from '../utils/child-process.js';
import { withStopOwner } from './fixtures/stop-owner.js';

const OWNER = path.resolve(process.cwd(), 'tests/integration/fixtures/stop-request-owner.ts');
const REQUESTER = path.resolve(process.cwd(), 'tests/integration/fixtures/stop-request-requester.ts');
const CONSUMER = path.resolve(process.cwd(), 'tests/integration/fixtures/stop-request-consumer.ts');
const LOADER = path.resolve(process.cwd(), 'tests/integration/fixtures/ats-source-loader.mjs');
const CLI_ENTRY = path.resolve(process.cwd(), 'dist/cli.js');
const WORKER_TIMEOUT_MS = 30_000; // Covers worker startup and in-process assertion flushes.
const F_TASK_TIMEOUT_MS = 60_000; // Task budget must outlive the controlled non-cooperative tool.
const F_TEST_TIMEOUT_MS = 60_000; // Two/three workers plus owner release and delivery.
const F_WAIT_BUDGET_MS = 10_000; // Covers receiver start + request write + ack flush.

interface ChildHandle {
  readonly child: ChildProcess;
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stdout(): string;
  stderr(): string;
}

type ScopedDir = ReturnType<typeof createScopedTempDirSync>;

async function bounded<T>(pending: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runConfirmedCliStatus(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<Awaited<ReturnType<typeof runChildProcess>>> {
  let latest: Awaited<ReturnType<typeof runChildProcess>> | undefined;
  await waitFor(async () => {
    const res = await runChildProcess(process.execPath, [CLI_ENTRY, ...args], {
      env,
      cwd,
      timeoutMs: WORKER_TIMEOUT_MS,
    });
    latest = res;
    // Consumer B persists a brief `unknown` (`stop_request_inflight`) observation
    // while each 2s backoff recheck is in flight; CLI honestly exits 1 during that
    // transient window and returns 0 once the recheck confirms `applied` again.
    if (res.status === 1 && res.stderr.includes('Task state could not be confirmed')) {
      return false;
    }
    return true;
  }, F_WAIT_BUDGET_MS);
  if (latest === undefined) throw new Error(`CLI status did not run: ${args.join(' ')}`);
  return latest;
}

interface CaseScope {
  fixture(tag: string): {
    root: string;
    claw: string;
    markerDir: string;
    fs: NodeFileSystem;
  };
  spawnWorker(script: string, root: string, job: Record<string, unknown>, name: string): ChildHandle;
}

async function withCaseScope<T>(run: (scope: CaseScope) => Promise<T>): Promise<T> {
  const cleanup: Array<{ root: string; dispose: () => Promise<void> }> = [];
  const dirs: ScopedDir[] = [];

  const scopedDir = (prefix: string): string => {
    const scope = createScopedTempDirSync(prefix);
    dirs.push(scope);
    return scope.dir;
  };

  const caseScope: CaseScope = {
    fixture(tag: string) {
      const root = scopedDir(`phase2302-f-${tag}-`);
      const claw = path.join(root, '.chestnut', 'claws', 'alice');
      const markerDir = path.join(root, 'markers');
      fsSync.mkdirSync(markerDir, { recursive: true });
      fsSync.mkdirSync(claw, { recursive: true });
      return { root, claw, markerDir, fs: new NodeFileSystem({ baseDir: claw }) };
    },
    spawnWorker(script: string, root: string, job: Record<string, unknown>, name: string): ChildHandle {
      return spawnWorker(cleanup, script, root, job, name);
    },
  };

  let bodyFailed = false;
  let bodyError: unknown;
  let value!: T;
  try {
    value = await run(caseScope);
  } catch (error) {
    bodyFailed = true;
    bodyError = error;
  }

  const processErrors: Array<{ root: string; error: unknown }> = [];
  for (const item of cleanup.splice(0)) {
    try {
      await item.dispose();
    } catch (error) {
      processErrors.push({ root: item.root, error });
    }
  }

  const bodyErrors = bodyFailed ? [bodyError] : [];
  const newErrors: unknown[] = processErrors.map(item => item.error);
  for (const scope of dirs.splice(0)) {
    const scopedErrors = processErrors.filter(item => item.root === scope.dir).map(item => item.error);
    if (bodyFailed || scopedErrors.length > 0) {
      try {
        scope.retention.retain({
          code: scopedErrors.length > 0 ? 'process_cleanup_failed' : 'test_failed',
          error: scopedErrors[0] ?? bodyErrors[0],
          evidence: { processErrors: scopedErrors, bodyErrors },
        });
      } catch (error) {
        newErrors.push(error);
      }
      continue;
    }
    try {
      scope.retention.complete();
      await cleanupTempDir(scope.dir);
      if (fsSync.existsSync(scope.dir) || getTrackedDirs().has(scope.dir)) {
        throw new Error(`Scoped temp dir was not fully cleaned: ${scope.dir}`);
      }
    } catch (error) {
      newErrors.push(error);
      try {
        scope.retention.retain({ code: 'test_cleanup_failed', error });
      } catch (retentionError) {
        newErrors.push(retentionError);
      }
    }
  }
  if (newErrors.length > 0) {
    if (bodyErrors.length > 0) {
      throw new AggregateError(
        [...bodyErrors, ...newErrors],
        'Test body and case cleanup both failed',
        { cause: bodyErrors[0] },
      );
    }
    throw new AggregateError(newErrors, 'Case cleanup failed');
  }
  if (bodyFailed) throw bodyError;
  return value;
}

function workerEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CHESTNUT_ROOT: root,
    CHESTNUT_CALLER_AGENT_ID: undefined,
    CHESTNUT_AGENT_INVOCATION: undefined,
    CHESTNUT_SUBAGENT_TASK_ID: undefined,
    NODE_ENV: 'test',
    NODE_OPTIONS: '',
  };
}

function spawnWorker(
  cleanup: Array<{ root: string; dispose: () => Promise<void> }>,
  script: string,
  root: string,
  job: Record<string, unknown>,
  name: string,
): ChildHandle {
  const jobPath = path.join(root, `${name}-job.json`);
  fsSync.writeFileSync(jobPath, JSON.stringify(job));
  const restartArgs: string[] = ['--import', LOADER, script, jobPath];
  const child = spawn(process.execPath, restartArgs, {
    cwd: root,
    env: workerEnv(root),
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += String(chunk); });
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  cleanup.push({ root, dispose: async () => {
    if (child.exitCode === null && child.signalCode === null) {
      if (!child.kill('SIGKILL')) throw new Error(`${name} cleanup kill returned false`);
    }
    await bounded(exit, DEFAULT_TEST_CHILD_EXIT_CONFIRM_MS, `${name} cleanup exit was not confirmed`);
  } });
  return { child, exit, stdout: () => stdout, stderr: () => stderr };
}

async function expectExit(handle: ChildHandle, expected: number): Promise<void> {
  const result = await bounded(handle.exit, WORKER_TIMEOUT_MS, 'worker did not exit');
  expect(result, `${handle.stdout()}\n${handle.stderr()}`).toEqual({ code: expected, signal: null });
}

function prepared(access: ReturnType<typeof makeTestAgentAccess>) {
  return prepareSubagentInput({
    inheritedAccess: access,
    parentActorId: 'test-parent',
    prompt: 'Phase 2302 F real composition',
    tools: { manifest: createCanonicalToolManifestFromDefinitions([]) },
    budget: { timeoutMs: F_TASK_TIMEOUT_MS },
  });
}

type CaseFixture = ReturnType<CaseScope['fixture']>;

/** Match only published JSON records, ignoring hidden atomic `.staging.json` files (aligned with cancellation-recovery.ts:344). */
function isPublishedJson(name: string): boolean {
  return !name.startsWith('.') && name.endsWith('.json');
}

async function verifyDeadOwnerDelivery(
  scope: CaseScope,
  f: CaseFixture,
  taskId: string,
  resultDir: string,
  access: ReturnType<typeof makeTestAgentAccess>,
): Promise<void> {
  const consumer = scope.spawnWorker(CONSUMER, f.root, {
    clawDir: f.claw, markerDir: f.markerDir, taskId,
    access: JSON.parse(JSON.stringify(access)), postProcessor: 'phase2302-f-processor',
  }, 'dead-consumer');
  const attemptsDir = path.join(f.claw, resultDir, 'cancellation-attempts');
  await waitFor(() => fsSync.existsSync(attemptsDir) && fsSync.readdirSync(attemptsDir).some(isPublishedJson),
    F_WAIT_BUDGET_MS);
  const observations = fsSync.readdirSync(attemptsDir)
    .filter(isPublishedJson)
    .map(name => JSON.parse(fsSync.readFileSync(path.join(attemptsDir, name), 'utf8')));
  expect(observations.every((record: { state: string }) => record.state !== 'settled')).toBe(true);
  expect(fsSync.existsSync(path.join(f.claw, resultDir, 'result-envelope.json'))).toBe(false);
  expect(fsSync.existsSync(path.join(f.claw, 'inbox/pending'))).toBe(false);
  expect(fsSync.existsSync(path.join(f.claw, 'tasks/queues/running', `${taskId}.json`))).toBe(true);
  expect(fsSync.existsSync(path.join(f.claw, resultDir, 'execution/attempts/2/claim.json'))).toBe(false);
  const executionCountFile = path.join(f.markerDir, 'execution-count');
  expect(Number(fsSync.readFileSync(executionCountFile, 'utf8'))).toBe(1);
  expect(fsSync.existsSync(path.join(f.markerDir, 'b-done'))).toBe(false);

  consumer.child.kill('SIGKILL');
  await consumer.exit;
}

describe.concurrent('Phase 2302 Step F real restart-cancel delivery composition', () => {
  it('P20: O executes once, A persists cancel, B recovers through the real port and delivers the original body once', async () => {
    await withCaseScope(async scope => {
    const f = scope.fixture('main');
    const access = makeTestAgentAccess();
    const input = prepared(access);
    const taskId = randomUUID();
    const resultDir = `tasks/queues/results/${taskId}`;

    const jobPath = path.join(f.root, 'owner-job.json');
    fsSync.writeFileSync(jobPath, JSON.stringify({
      root: f.claw, markerDir: f.markerDir, runId: taskId, resultDir,
      access: JSON.parse(JSON.stringify(access)), input,
    }));
    await withStopOwner({
      command: process.execPath,
      args: ['--import', LOADER, OWNER, jobPath],
      cwd: f.root,
      env: workerEnv(f.root),
      markerDir: f.markerDir,
    }, async owner => {
      const { identity } = owner;
      expect(identity).toMatchObject({ runId: taskId, resultDir });

      const requester = scope.spawnWorker(REQUESTER, f.root, {
        clawDir: f.claw, markerDir: f.markerDir, taskId, identity,
        access: JSON.parse(JSON.stringify(access)), input,
        postProcessor: 'phase2302-f-processor',
      }, 'requester');
      await expectExit(requester, 0);
      const cancelMarker = JSON.parse(fsSync.readFileSync(path.join(f.markerDir, 'a-cancel'), 'utf8'));
      expect(cancelMarker.kind).toBe('completion_pending');
      expect(cancelMarker.reason).toBe('execution_stop_unconfirmed');

      expect(fsSync.existsSync(path.join(f.claw, 'tasks/queues/running', `${taskId}.json`))).toBe(true);
      expect(fsSync.existsSync(path.join(f.claw, resultDir, 'result-envelope.json'))).toBe(false);
      expect(fsSync.existsSync(path.join(f.claw, 'inbox/pending'))).toBe(false);

      const consumer = scope.spawnWorker(CONSUMER, f.root, {
        clawDir: f.claw, markerDir: f.markerDir, taskId,
        access: JSON.parse(JSON.stringify(access)), postProcessor: 'phase2302-f-processor',
      }, 'consumer');
      const ackDir = path.join(f.claw, resultDir, 'execution/attempts/1/stop-acknowledgements');
      await waitFor(() => fsSync.existsSync(ackDir) && fsSync.readdirSync(ackDir).some(isPublishedJson),
        F_WAIT_BUDGET_MS);
      const attemptsDir = path.join(f.claw, resultDir, 'cancellation-attempts');
      await waitFor(() => {
        if (!fsSync.existsSync(attemptsDir)) return false;
        return fsSync.readdirSync(attemptsDir).some(name => {
          if (!isPublishedJson(name)) return false;
          const record = JSON.parse(fsSync.readFileSync(path.join(attemptsDir, name), 'utf8')) as { state?: string };
          return record.state === 'applied';
        });
      }, F_WAIT_BUDGET_MS);
      // R4-01: the real owner/ATS/CLI chain shows applied while the owner is still blocked.
      const cliEnvelope = {
        ...process.env,
        CHESTNUT_ROOT: f.root,
        CHESTNUT_CALLER_AGENT_ID: undefined,
        CHESTNUT_AGENT_INVOCATION: undefined,
        CHESTNUT_SUBAGENT_TASK_ID: undefined,
        NODE_ENV: 'test',
        GIT_CONFIG_NOSYSTEM: '1',
      };
      const [cliJson, cliText] = await Promise.all([
        runConfirmedCliStatus(['task', 'status', taskId, '--claw', 'alice', '--json'], cliEnvelope, f.root),
        runConfirmedCliStatus(['task', 'status', taskId, '--claw', 'alice'], cliEnvelope, f.root),
      ]);
      expect(cliJson.status, cliJson.stderr).toBe(0);
      expect(JSON.parse(cliJson.stdout)).toMatchObject({ cancellation: { state: 'applied' } });
      expect(cliText.status, cliText.stderr).toBe(0);
      expect(cliText.stdout).toContain('取消：执行者已接收，尚未确认执行结束。');

      // The owner process is still alive while its non-cooperative tool is unfinished.
      expect(() => process.kill(owner.child.pid!, 0)).not.toThrow();
      expect(fsSync.existsSync(path.join(f.claw, resultDir, 'execution/attempts/1/outcome.json'))).toBe(false);
      expect(fsSync.existsSync(path.join(f.claw, resultDir, 'result-envelope.json'))).toBe(false);
      expect(fsSync.existsSync(path.join(f.claw, 'inbox/pending'))).toBe(false);

      fsSync.writeFileSync(path.join(f.markerDir, 'release-tool'), 'release');
      await owner.finish({ code: 0, signal: null });
      await expectExit(consumer, 0);

      const b = JSON.parse(fsSync.readFileSync(path.join(f.markerDir, 'b-done'), 'utf8'));
      expect(b.record).toMatchObject({
        terminal: 'failed', disposition: 'cancelled',
        result: { content: 'original-owner-result|processed', is_error: true, metadata: { processorRuns: 1 } },
      });
      expect(b.view).toMatchObject({
        queueState: 'failed', resultState: 'failed', disposition: 'cancelled', deliveryState: 'submitted',
      });
      expect(b.view.packetId).toBeTypeOf('string');
      expect(b.target).toMatchObject({ kind: 'ok', target: { identity } });
      expect(b.observation).toMatchObject({ kind: 'ok', record: { state: 'settled' } });
      expect(b.executionCount).toBe(1);
      expect(b.processorCount).toBe(1);
      expect(b.inbox).toHaveLength(1);
      expect(b.inbox[0].body).toContain('original-owner-result|processed');
      expect(b.inbox[0].body).not.toContain('Task cancelled');

      expect(fsSync.existsSync(path.join(f.claw, 'tasks/queues/done', `${taskId}.json`))).toBe(false);
      expect(fsSync.existsSync(path.join(f.claw, 'tasks/queues/failed', `${taskId}.json`))).toBe(true);
      expect(fsSync.existsSync(path.join(f.claw, resultDir, 'execution/attempts/2/claim.json'))).toBe(false);
      const requestId = b.target.target.requestId as string;
      const requests = fsSync.readdirSync(path.join(f.claw, resultDir, 'execution/attempts/1/stop-requests'));
      expect(requests.filter(isPublishedJson)).toEqual([`${requestId}.json`]);
    });
    });
  }, F_TEST_TIMEOUT_MS);

  it('P11: an owner that exits without an outcome leaves B unconfirmed with no re-execution or fake completion', async () => {
    await withCaseScope(async scope => {
    const f = scope.fixture('dead');
    const access = makeTestAgentAccess();
    const input = prepared(access);
    const taskId = randomUUID();
    const resultDir = `tasks/queues/results/${taskId}`;
    const jobPath = path.join(f.root, 'dead-owner-job.json');
    fsSync.writeFileSync(jobPath, JSON.stringify({
      root: f.claw, markerDir: f.markerDir, runId: taskId, resultDir,
      access: JSON.parse(JSON.stringify(access)), input,
    }));
    await withStopOwner({
      command: process.execPath,
      args: ['--import', LOADER, OWNER, jobPath],
      cwd: f.root,
      env: workerEnv(f.root),
      markerDir: f.markerDir,
    }, async owner => {
      const { identity } = owner;
      expect(identity).toMatchObject({ runId: taskId, resultDir });
      const requester = scope.spawnWorker(REQUESTER, f.root, {
        clawDir: f.claw, markerDir: f.markerDir, taskId, identity,
        access: JSON.parse(JSON.stringify(access)), input,
      }, 'dead-requester');
      await expectExit(requester, 0);

      expect(owner.child.kill('SIGKILL')).toBe(true);
      await owner.finish({ code: null, signal: 'SIGKILL' });
      expect(fsSync.existsSync(path.join(f.claw, resultDir, 'execution/attempts/1/outcome.json'))).toBe(false);
      await verifyDeadOwnerDelivery(scope, f, taskId, resultDir, access);
    });
    });
  }, F_TEST_TIMEOUT_MS);
});
