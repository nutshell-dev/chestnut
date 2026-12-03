/**
 * Phase 2296 Step K: user-observable task execution/result-delivery query.
 *
 * Real `dist/cli.js` subprocesses read a controlled claw directory. The fixture
 * writes only ATS-owned files (task/completion/packet/submission); assertions
 * cover exit codes, JSON and text, and prove the commands leave every byte
 * unchanged. Queue state stays independent of command exitCode / is_error.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { runChildProcess, type ChildProcessResult } from '../utils/child-process.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { makeFullTaskId, makeShortTaskId } from '../../src/core/async-task-system/types.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from '../../src/core/async-task-system/dirs.js';
import type { TaskCompletionRecord } from '../../src/core/async-task-system/processed-result-store.js';
import { buildDeliveryInboxMessage } from '../../src/core/async-task-system/delivery-message.js';
import { publishDeliveryPacket } from '../../src/core/async-task-system/delivery-packet-store.js';
import { writeDeliverySubmission } from '../../src/core/async-task-system/delivery-attempt-store.js';

const CLI_ENTRY = path.resolve(process.cwd(), 'dist/cli.js');
const CLI_TIMEOUT_MS = 30_000;

function idFor(n: number): string {
  return `${n.toString(16).padStart(8, '0')}-e29b-41d4-a716-${n.toString(16).padStart(12, '0')}`;
}

function makeTask(id: string): Record<string, unknown> {
  return {
    kind: 'tool',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    toolName: 'exec',
    args: {},
    parentClawDir: '/tmp/claw',
    parentClawId: 'alice',
    createdAt: '2026-12-02T00:00:00.000Z',
    isIdempotent: false,
    maxRetries: 0,
    retryCount: 0,
    completionProtocol: 2,
    deliveryMode: 'inbox',
  };
}

function makeRecord(
  id: string,
  overrides: {
    terminal?: 'done' | 'failed';
    disposition?: TaskCompletionRecord['disposition'];
    delivery?: 'inbox' | 'foreground';
    content?: string;
    isError?: boolean;
    error?: string;
    metadata?: Record<string, unknown>;
  } = {},
): TaskCompletionRecord {
  return {
    schema_version: 2,
    taskId: makeFullTaskId(id),
    terminal: overrides.terminal ?? 'done',
    disposition: overrides.disposition ?? 'returned',
    completedAt: '2026-12-02T01:00:00.000Z',
    delivery: overrides.delivery ?? 'inbox',
    result: {
      content: overrides.content ?? `result-${id.slice(0, 8)}`,
      is_error: overrides.isError ?? false,
      ...(overrides.error !== undefined ? { error: overrides.error } : {}),
      ...(overrides.metadata !== undefined
        ? { metadata: overrides.metadata as TaskCompletionRecord['result']['metadata'] }
        : {}),
    },
  };
}

function writeTask(root: string, queueDir: string, id: string, task = makeTask(id)): void {
  const dir = path.join(root, queueDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(task, null, 2));
}

function writeRecord(root: string, record: TaskCompletionRecord): void {
  const dir = path.join(root, TASKS_QUEUES_RESULTS_DIR, String(record.taskId));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'result-envelope.json'), JSON.stringify(record, null, 2));
}

async function writePacket(root: string, packetId: string, taskId: string): Promise<void> {
  const createdAt = '2026-12-02T01:00:01.000Z';
  const fs = new NodeFileSystem({ baseDir: root });
  await publishDeliveryPacket(fs, {
    version: 1,
    packetId,
    createdAt,
    members: [{ taskId: makeFullTaskId(taskId), resultSha256: `sha-${taskId.slice(0, 8)}` }],
    message: buildDeliveryInboxMessage({
      packetId,
      parentClawId: 'alice',
      priority: 'normal',
      createdAt,
      content: JSON.stringify({
        schema_version: 2,
        taskId: taskId.slice(0, 8),
        fullTaskId: taskId,
        task_state: 'done',
        result: { content: `result-${taskId.slice(0, 8)}`, is_error: false },
      }),
    }),
  });
}

async function writeSubmission(root: string, packetId: string): Promise<void> {
  const fs = new NodeFileSystem({ baseDir: root });
  await writeDeliverySubmission(fs, {
    version: 1,
    packetId,
    packetSha256: 'sha',
    attemptId: 'a1',
    submittedAt: '2026-12-02T01:05:00.000Z',
  });
}

function hashTree(root: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        hash.update(`D:${path.relative(root, full)}\n`);
        walk(full);
      } else {
        hash.update(`F:${path.relative(root, full)}\n`);
        hash.update(readFileSync(full));
      }
    }
  };
  walk(root);
  return hash.digest('hex');
}

async function runCli(root: string, args: string[]): Promise<ChildProcessResult> {
  return runChildProcess(process.execPath, [CLI_ENTRY, ...args], {
    env: {
      ...process.env,
      CHESTNUT_ROOT: root,
      CHESTNUT_CALLER_AGENT_ID: undefined,
      CHESTNUT_AGENT_INVOCATION: undefined,
      CHESTNUT_SUBAGENT_TASK_ID: undefined,
      NODE_ENV: 'test',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    cwd: root,
    timeoutMs: CLI_TIMEOUT_MS,
  });
}

function json(result: ChildProcessResult): any {
  return JSON.parse(result.stdout);
}


function writeCancellation(
  root: string,
  id: string,
  observation: { state: string; reason?: string; nextAtMs?: number; evidence?: unknown },
  options: { target?: boolean; intent?: boolean } = {},
): { requestId: string } {
  const resultDir = path.join(root, TASKS_QUEUES_RESULTS_DIR, id);
  mkdirSync(resultDir, { recursive: true });
  const requestId = idFor(900);
  if (options.intent !== false) {
    writeFileSync(path.join(resultDir, 'cancel-intent.json'), JSON.stringify({
      version: 1, taskId: id, requestedAt: '2026-12-02T00:30:00.000Z', sourceQueue: 'running',
    }));
  }
  if (options.target !== false) {
    writeFileSync(path.join(resultDir, 'cancel-target.json'), JSON.stringify({
      version: 1, kind: 'ats_cancel_target', taskId: id, requestId,
      identity: { runId: id, resultDir: `${TASKS_QUEUES_RESULTS_DIR}/${id}`, attemptId: 'attempt-cli' },
      reason: 'caller_requested', boundAt: '2026-12-02T00:31:00.000Z',
    }));
  }
  const attemptsDir = path.join(resultDir, 'cancellation-attempts');
  mkdirSync(attemptsDir, { recursive: true });
  writeFileSync(path.join(attemptsDir, `${randomUUID()}.json`), JSON.stringify({
    schema_version: 1, kind: 'ats_cancellation_observation', taskId: id,
    requestId, attemptId: 'attempt-cli', state: observation.state,
    ...(observation.reason !== undefined ? { reason: observation.reason } : {}),
    ...(observation.evidence !== undefined ? { evidence: observation.evidence } : {}),
    observedAtMs: Date.parse('2026-12-02T00:32:00.000Z'),
    ...(observation.nextAtMs !== undefined ? { nextAtMs: observation.nextAtMs } : {}),
  }));
  return { requestId };
}

describe('Phase 2296 Step K: task status/deliveries CLI', () => {
  const tempDirs: string[] = [];

  async function fixture(): Promise<{ root: string; chestnut: string; claw: string }> {
    const root = await createTrackedTempDir('phase2296-task-cli-');
    tempDirs.push(root);
    const chestnut = path.join(root, '.chestnut');
    const claw = path.join(chestnut, 'claws', 'alice');
    mkdirSync(claw, { recursive: true });
    return { root, chestnut, claw };
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map(dir => cleanupTempDir(dir)));
  });

  it('real help exposes the task family and both required --claw options', async () => {
    const { root } = await fixture();
    const top = await runCli(root, ['--help']);
    expect(top.status).toBe(0);
    expect(top.stdout).toContain('task');

    const status = await runCli(root, ['task', 'status', '--help']);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain('--claw');

    const deliveries = await runCli(root, ['task', 'deliveries', '--help']);
    expect(deliveries.status).toBe(0);
    expect(deliveries.stdout).toContain('--claw');
  });

  it('done + delivery pending: JSON/text keep task success independent of delivery', async () => {
    const { root, claw } = await fixture();
    const id = idFor(1);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, id);
    writeRecord(claw, makeRecord(id));
    const packetId = idFor(101);
    await writePacket(claw, packetId, id);

    const jsonResult = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(jsonResult.status).toBe(0);
    expect(json(jsonResult)).toMatchObject({
      taskId: id,
      found: true,
      queueState: 'done',
      resultState: 'completed',
      deliveryState: 'pending',
      packetId,
      attempts: [],
      latestErrors: [],
    });

    const textResult = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(textResult.status).toBe(0);
    expect(textResult.stdout).toContain(`任务：${id} · done`);
    expect(textResult.stdout).toContain('结果：已完成');
    expect(textResult.stdout).toContain('投递：待投递/待重试');
  });

  it('done + command exitCode 7 stays a completed task with delivery submitted', async () => {
    const { root, claw } = await fixture();
    const id = idFor(2);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, id);
    writeRecord(claw, makeRecord(id, {
      isError: true,
      error: 'command exited with code 7',
      metadata: { exitCode: 7, stderr: 'boom' },
    }));
    const packetId = idFor(102);
    await writePacket(claw, packetId, id);
    await writeSubmission(claw, packetId);

    const jsonResult = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(jsonResult.status).toBe(0);
    expect(json(jsonResult)).toMatchObject({
      queueState: 'done',
      resultState: 'completed',
      deliveryState: 'submitted',
      isError: true,
      exitCode: 7,
    });

    const textResult = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(textResult.status).toBe(0);
    expect(textResult.stdout).toContain('结果：已完成');
    expect(textResult.stdout).toContain('退出码：7');
    expect(textResult.stdout).not.toContain('结果：任务失败');
  });

  it('failed + submitted shows the task-level failure and the delivery fact separately', async () => {
    const { root, claw } = await fixture();
    const id = idFor(3);
    writeTask(claw, TASKS_QUEUES_FAILED_DIR, id);
    writeRecord(claw, makeRecord(id, {
      terminal: 'failed',
      disposition: 'cancelled',
      isError: true,
      error: 'Task cancelled',
    }));
    const packetId = idFor(103);
    await writePacket(claw, packetId, id);
    await writeSubmission(claw, packetId);

    const result = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(result.status).toBe(0);
    expect(json(result)).toMatchObject({
      queueState: 'failed',
      resultState: 'failed',
      terminal: 'failed',
      disposition: 'cancelled',
      deliveryState: 'submitted',
      error: 'Task cancelled',
    });
  });

  it('historical terminal without v2 is visibly unknown and never becomes a delivery', async () => {
    const { root, claw } = await fixture();
    const id = idFor(4);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, id);

    const result = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(result.status).toBe(0);
    expect(json(result)).toMatchObject({
      queueState: 'done',
      resultState: 'historical_unknown',
      deliveryState: 'historical_unknown',
      attempts: [],
    });
    const text = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(text.stdout).toContain('历史投递状态未知');
  });

  it('not_found exits 1 for text and JSON', async () => {
    const { root } = await fixture();
    const id = idFor(5);
    const text = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(text.status).toBe(1);
    expect(text.stderr).toContain(`Task not found: ${id}`);

    const jsonResult = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(jsonResult.status).toBe(1);
    expect(json(jsonResult)).toMatchObject({
      taskId: id,
      found: false,
      queueState: 'not_found',
      resultState: 'not_found',
      deliveryState: 'not_found',
    });
  });

  it('resolves an 8-char short id through the persisted owner map', async () => {
    const { root, claw } = await fixture();
    const id = idFor(6);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, id);
    writeRecord(claw, makeRecord(id));
    mkdirSync(path.join(claw, 'tasks/queues'), { recursive: true });
    writeFileSync(path.join(claw, 'tasks/queues/short-id-map.json'), JSON.stringify({
      [makeShortTaskId(id.slice(0, 8))]: id,
    }));

    const result = await runCli(root, ['task', 'status', id.slice(0, 8), '--claw', 'alice', '--json']);
    expect(result.status).toBe(0);
    expect(json(result)).toMatchObject({ taskId: id, found: true, queueState: 'done' });
  });

  it('corrupt completion evidence exits 1 and is locatable, not an empty success', async () => {
    const { root, claw } = await fixture();
    const id = idFor(7);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, id);
    const dir = path.join(claw, TASKS_QUEUES_RESULTS_DIR, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'result-envelope.json'), '{ broken');

    const result = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(result.status).toBe(1);
    const payload = json(result);
    expect(payload).toMatchObject({
      queueState: 'done',
      resultState: 'unknown',
      deliveryState: 'unknown',
    });
    expect(payload.evidence).toBeDefined();

    const text = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(text.status).toBe(1);
    expect(text.stdout).toContain('结果状态无法确认');
  });

  it('deliveries lists known rows together with a corrupt row and exits 1', async () => {
    const { root, claw } = await fixture();
    const pendingId = idFor(11);
    const submittedId = idFor(12);
    const historicalId = idFor(13);
    const corruptId = idFor(14);
    const runningId = idFor(15);

    writeTask(claw, TASKS_QUEUES_DONE_DIR, pendingId);
    writeRecord(claw, makeRecord(pendingId));
    await writePacket(claw, idFor(111), pendingId);

    writeTask(claw, TASKS_QUEUES_FAILED_DIR, submittedId);
    writeRecord(claw, makeRecord(submittedId, { terminal: 'failed', disposition: 'execution_failed', isError: true }));
    await writePacket(claw, idFor(112), submittedId);
    await writeSubmission(claw, idFor(112));

    writeTask(claw, TASKS_QUEUES_DONE_DIR, historicalId);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, corruptId);
    const corruptDir = path.join(claw, TASKS_QUEUES_RESULTS_DIR, corruptId);
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(path.join(corruptDir, 'result-envelope.json'), '{ broken');
    writeTask(claw, TASKS_QUEUES_RUNNING_DIR, runningId);

    const result = await runCli(root, ['task', 'deliveries', '--claw', 'alice', '--json']);
    expect(result.status).toBe(1);
    const payload = json(result);
    expect(payload.total).toBe(5);
    const byId = new Map(payload.entries.map((entry: any) => [entry.taskId, entry]));
    expect(byId.get(pendingId)).toMatchObject({ queueState: 'done', resultState: 'completed', deliveryState: 'pending' });
    expect(byId.get(submittedId)).toMatchObject({ queueState: 'failed', resultState: 'failed', deliveryState: 'submitted' });
    expect(byId.get(historicalId)).toMatchObject({ resultState: 'historical_unknown', deliveryState: 'historical_unknown' });
    expect(byId.get(corruptId)).toMatchObject({ resultState: 'unknown', deliveryState: 'unknown' });
    expect(byId.get(runningId)).toMatchObject({ queueState: 'running', resultState: 'active', deliveryState: 'not_applicable' });

    const text = await runCli(root, ['task', 'deliveries', '--claw', 'alice']);
    expect(text.status).toBe(1);
    expect(text.stdout).toContain('Total: 5 task(s)');
    expect(text.stdout).toContain(pendingId);
  });

  it('pending delivery alone is a legal exit 0 in the list', async () => {
    const { root, claw } = await fixture();
    const id = idFor(16);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, id);
    writeRecord(claw, makeRecord(id));
    await writePacket(claw, idFor(116), id);

    const result = await runCli(root, ['task', 'deliveries', '--claw', 'alice', '--json']);
    expect(result.status).toBe(0);
    expect(json(result).entries).toHaveLength(1);

    const text = await runCli(root, ['task', 'deliveries', '--claw', 'alice']);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain('pending');
  });

  it('queries a Motion-owned task through the registered guard path', async () => {
    const { root, chestnut } = await fixture();
    const motionDir = path.join(chestnut, 'motion');
    const id = idFor(17);
    writeTask(motionDir, TASKS_QUEUES_DONE_DIR, id);
    writeRecord(motionDir, makeRecord(id));

    const result = await runCli(root, ['task', 'status', id, '--claw', 'motion', '--json']);
    expect(result.status).toBe(0);
    expect(json(result)).toMatchObject({ taskId: id, queueState: 'done', resultState: 'completed' });
  });

  it('cancellation applied is visible in JSON/text but never presented as finished', async () => {
    const { root, claw } = await fixture();
    const id = idFor(31);
    writeTask(claw, TASKS_QUEUES_RUNNING_DIR, id);
    const nextAtMs = Date.parse('2026-12-02T00:33:00.000Z');
    const { requestId } = writeCancellation(claw, id, { state: 'applied', nextAtMs });
    const before = hashTree(claw);

    const jsonResult = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(jsonResult.status).toBe(0);
    expect(json(jsonResult)).toMatchObject({
      queueState: 'running',
      cancellation: {
        state: 'applied', requestId, attemptId: 'attempt-cli',
        nextAttemptAt: '2026-12-02T00:33:00.000Z',
      },
    });
    const text = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain('取消：执行者已接收，尚未确认执行结束。');
    expect(text.stdout).not.toContain('取消：执行已结算');
    expect(hashTree(claw)).toBe(before);
  });

  it('an unconfirmed cancellation keeps the diagnostic and exits non-success', async () => {
    const { root, claw } = await fixture();
    const id = idFor(32);
    writeTask(claw, TASKS_QUEUES_RUNNING_DIR, id);
    writeCancellation(claw, id, {
      state: 'unknown', reason: 'stop_request_access_policy_mismatch',
      evidence: { path: 'x', reason: 'policy_mismatch' }, nextAtMs: Date.parse('2026-12-02T00:34:00.000Z'),
    });
    const before = hashTree(claw);
    const jsonResult = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(jsonResult.status).toBe(1);
    expect(json(jsonResult).cancellation).toMatchObject({
      state: 'unconfirmed', reason: 'stop_request_access_policy_mismatch',
      nextAttemptAt: '2026-12-02T00:34:00.000Z',
    });
    expect(JSON.stringify(json(jsonResult).cancellation)).toContain('policy_mismatch');

    const text = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(text.status).toBe(1);
    expect(text.stdout).toContain('取消：状态尚未确认；请求和诊断记录已保留。');
    expect(hashTree(claw)).toBe(before);
  });

  it('a settled cancellation shows the real result without calling it a cancel success', async () => {
    const { root, claw } = await fixture();
    const id = idFor(33);
    writeTask(claw, TASKS_QUEUES_FAILED_DIR, id);
    writeRecord(claw, makeRecord(id, {
      terminal: 'failed', disposition: 'cancelled', isError: true, content: 'original-owner-body',
    }));
    writeCancellation(claw, id, { state: 'settled' }, { target: false, intent: true });
    const text = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain('取消：执行已结算，结果见任务结果。');
    expect(text.stdout).not.toContain('取消：执行者已接收');
    const jsonResult = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(jsonResult.status).toBe(0);
    expect(json(jsonResult)).toMatchObject({
      queueState: 'failed', resultState: 'failed', disposition: 'cancelled',
      cancellation: { state: 'settled' },
    });
  });

  it('R4-03: owner ended but ATS completion is not committed shows completion_pending and exits non-success', async () => {
    const { root, claw } = await fixture();
    const id = idFor(34);
    writeTask(claw, TASKS_QUEUES_RUNNING_DIR, id);
    writeCancellation(claw, id, { state: 'settled' });
    const jsonResult = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(jsonResult.status).toBe(1);
    expect(json(jsonResult).cancellation).toMatchObject({
      state: 'completion_pending',
      evidence: { owner: 'ended', completion: 'pending' },
    });
    const text = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(text.status).toBe(1);
    expect(text.stdout).toContain('取消：执行已有结束记录，任务结果尚未完成提交。');
    expect(text.stdout).not.toContain('取消：执行已结算');
  });

  it('R4-04: settled execution and pending delivery remain two independent facts', async () => {
    const { root, claw } = await fixture();
    const id = idFor(35);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, id);
    writeRecord(claw, makeRecord(id));
    writeCancellation(claw, id, { state: 'settled' }, { target: false, intent: true });
    const jsonResult = await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json']);
    expect(jsonResult.status).toBe(0);
    expect(json(jsonResult)).toMatchObject({
      resultState: 'completed', deliveryState: 'pending', cancellation: { state: 'settled' },
    });
    const text = await runCli(root, ['task', 'status', id, '--claw', 'alice']);
    expect(text.stdout).toContain('取消：执行已结算，结果见任务结果。');
    expect(text.stdout).toContain('投递：待投递/待重试');
  });

  it('is read-only: status and deliveries leave every file byte unchanged', async () => {
    const { root, claw } = await fixture();
    const id = idFor(21);
    writeTask(claw, TASKS_QUEUES_DONE_DIR, id);
    writeRecord(claw, makeRecord(id));
    await writePacket(claw, idFor(121), id);
    const before = hashTree(claw);

    expect((await runCli(root, ['task', 'status', id, '--claw', 'alice', '--json'])).status).toBe(0);
    expect((await runCli(root, ['task', 'deliveries', '--claw', 'alice', '--json'])).status).toBe(0);
    expect((await runCli(root, ['task', 'status', id, '--claw', 'alice'])).status).toBe(0);

    expect(hashTree(claw)).toBe(before);
    expect(existsSync(path.join(claw, TASKS_QUEUES_RESULTS_DIR, id, 'result-envelope.json'))).toBe(true);
  });
});
