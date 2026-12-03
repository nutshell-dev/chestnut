/**
 * Phase 2302 Step F: real ATS → SubAgent → outcome → completion → packet →
 * inbox composition across independent OS processes.
 *
 * O = original owner (real receiver + non-cooperative controlled tool)
 * A = fresh ATS that creates the task and persists the cancellation, then exits
 * B = fresh ATS that recovers, binds O's exact attempt, drives the stop port and
 *     consumes the real outcome through the production completion/delivery path.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { prepareSubagentInput } from '../../src/core/subagent/index.js';
import { createCanonicalToolManifestFromDefinitions } from '../../src/foundation/tools/index.js';
import { makeTestAgentAccess } from '../helpers/agent-access.js';
import { waitFor } from '../helpers/wait-for.js';
import { waitForPathExists } from '../helpers/wait-for-file.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';
import { runChildProcess } from '../utils/child-process.js';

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

const cleanup: Array<() => Promise<void>> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
  while (dirs.length > 0) await cleanupTempDir(dirs.pop()!);
});

function spawnWorker(script: string, root: string, job: Record<string, unknown>, name: string): ChildHandle {
  const jobPath = path.join(root, `${name}-job.json`);
  fsSync.writeFileSync(jobPath, JSON.stringify(job));
  const child = spawn(process.execPath, [
    '--experimental-transform-types',
    '--disable-warning=ExperimentalWarning',
    '--import', LOADER,
    script,
    jobPath,
  ], {
    cwd: root,
    env: {
      ...process.env,
      CHESTNUT_ROOT: root,
      CHESTNUT_CALLER_AGENT_ID: undefined,
      CHESTNUT_AGENT_INVOCATION: undefined,
      CHESTNUT_SUBAGENT_TASK_ID: undefined,
      NODE_ENV: 'test',
      NODE_OPTIONS: '',
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += String(chunk); });
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exit;
    }
  });
  return { child, exit, stdout: () => stdout, stderr: () => stderr };
}

async function expectExit(handle: ChildHandle, expected: number): Promise<void> {
  const result = await Promise.race([
    handle.exit,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('worker did not exit')), WORKER_TIMEOUT_MS)),
  ]);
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

async function fixture(tag: string) {
  const root = await createTrackedTempDir(`phase2302-f-${tag}-`);
  dirs.push(root);
  const claw = path.join(root, '.chestnut', 'claws', 'alice');
  const markerDir = path.join(root, 'markers');
  fsSync.mkdirSync(markerDir, { recursive: true });
  fsSync.mkdirSync(claw, { recursive: true });
  return { root, claw, markerDir, fs: new NodeFileSystem({ baseDir: claw }) };
}

describe('Phase 2302 Step F real restart-cancel delivery composition', () => {
  it('P20: O executes once, A persists cancel, B recovers through the real port and delivers the original body once', async () => {
    const f = await fixture('main');
    const access = makeTestAgentAccess();
    const input = prepared(access);
    const taskId = randomUUID();
    const resultDir = `tasks/queues/results/${taskId}`;

    const owner = spawnWorker(OWNER, f.root, {
      root: f.claw, markerDir: f.markerDir, runId: taskId, resultDir,
      access: JSON.parse(JSON.stringify(access)), input,
    }, 'owner');
    await waitForPathExists(path.join(f.markerDir, 'tool-entered'));
    const identity = JSON.parse(fsSync.readFileSync(path.join(f.markerDir, 'owner-ref'), 'utf8')) as {
      runId: string; resultDir: string; attemptId: string;
    };
    expect(identity).toMatchObject({ runId: taskId, resultDir });

    const requester = spawnWorker(REQUESTER, f.root, {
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

    const consumer = spawnWorker(CONSUMER, f.root, {
      clawDir: f.claw, markerDir: f.markerDir, taskId,
      access: JSON.parse(JSON.stringify(access)), postProcessor: 'phase2302-f-processor',
    }, 'consumer');
    const ackDir = path.join(f.claw, resultDir, 'execution/attempts/1/stop-acknowledgements');
    await waitFor(() => fsSync.existsSync(ackDir) && fsSync.readdirSync(ackDir).some(name => name.endsWith('.json')),
      F_WAIT_BUDGET_MS);
    const attemptsDir = path.join(f.claw, resultDir, 'cancellation-attempts');
    await waitFor(() => {
      if (!fsSync.existsSync(attemptsDir)) return false;
      return fsSync.readdirSync(attemptsDir).some(name => {
        if (!name.endsWith('.json')) return false;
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
    const cliJson = await runChildProcess(process.execPath, [CLI_ENTRY, 'task', 'status', taskId, '--claw', 'alice', '--json'], {
      env: cliEnvelope, cwd: f.root, timeoutMs: WORKER_TIMEOUT_MS,
    });
    expect(cliJson.status, cliJson.stderr).toBe(0);
    expect(JSON.parse(cliJson.stdout)).toMatchObject({ cancellation: { state: 'applied' } });
    const cliText = await runChildProcess(process.execPath, [CLI_ENTRY, 'task', 'status', taskId, '--claw', 'alice'], {
      env: cliEnvelope, cwd: f.root, timeoutMs: WORKER_TIMEOUT_MS,
    });
    expect(cliText.status, cliText.stderr).toBe(0);
    expect(cliText.stdout).toContain('取消：执行者已接收，尚未确认执行结束。');

    // The owner process is still alive while its non-cooperative tool is unfinished.
    expect(() => process.kill(owner.child.pid!, 0)).not.toThrow();
    expect(fsSync.existsSync(path.join(f.claw, resultDir, 'execution/attempts/1/outcome.json'))).toBe(false);
    expect(fsSync.existsSync(path.join(f.claw, resultDir, 'result-envelope.json'))).toBe(false);
    expect(fsSync.existsSync(path.join(f.claw, 'inbox/pending'))).toBe(false);

    fsSync.writeFileSync(path.join(f.markerDir, 'release-tool'), 'release');
    await expectExit(owner, 0);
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
    expect(requests.filter(name => name.endsWith('.json'))).toEqual([`${requestId}.json`]);
  }, F_TEST_TIMEOUT_MS);

  it('P11: an owner that exits without an outcome leaves B unconfirmed with no re-execution or fake completion', async () => {
    const f = await fixture('dead');
    const access = makeTestAgentAccess();
    const input = prepared(access);
    const taskId = randomUUID();
    const resultDir = `tasks/queues/results/${taskId}`;
    const owner = spawnWorker(OWNER, f.root, {
      root: f.claw, markerDir: f.markerDir, runId: taskId, resultDir,
      access: JSON.parse(JSON.stringify(access)), input,
    }, 'dead-owner');
    await waitForPathExists(path.join(f.markerDir, 'tool-entered'));
    const identity = JSON.parse(fsSync.readFileSync(path.join(f.markerDir, 'owner-ref'), 'utf8')) as {
      runId: string; resultDir: string; attemptId: string;
    };
    const requester = spawnWorker(REQUESTER, f.root, {
      clawDir: f.claw, markerDir: f.markerDir, taskId, identity,
      access: JSON.parse(JSON.stringify(access)), input,
    }, 'dead-requester');
    await expectExit(requester, 0);

    owner.child.kill('SIGKILL');
    await owner.exit;
    expect(fsSync.existsSync(path.join(f.claw, resultDir, 'execution/attempts/1/outcome.json'))).toBe(false);

    const consumer = spawnWorker(CONSUMER, f.root, {
      clawDir: f.claw, markerDir: f.markerDir, taskId,
      access: JSON.parse(JSON.stringify(access)), postProcessor: 'phase2302-f-processor',
    }, 'dead-consumer');
    const attemptsDir = path.join(f.claw, resultDir, 'cancellation-attempts');
    await waitFor(() => fsSync.existsSync(attemptsDir) && fsSync.readdirSync(attemptsDir).some(name => name.endsWith('.json')),
      F_WAIT_BUDGET_MS);
    const observations = fsSync.readdirSync(attemptsDir)
      .filter(name => name.endsWith('.json'))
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
  }, F_TEST_TIMEOUT_MS);
});
