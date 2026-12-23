/**
 * Phase 2296 Step L: real new-process recovery and delivery window.
 *
 * Each case launches the production ATS completion committer / packet preparer /
 * delivery driver in a fresh Node process (the worker fixture imports src/ via
 * the project TypeScript compiler). The parent only observes disk and terminates its own
 * worker. No tool, subagent callback or post-processor is run by any worker, so
 * the persistent execution/processor probe must stay at zero across restarts.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runChildProcess, type ChildProcessResult } from '../utils/child-process.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';
import { PROCESS_EXEC_DEFAULT_TIMEOUT_MS } from '../../src/foundation/process-exec/constants.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createInboxReader, writeInboxAsync } from '../../src/foundation/messaging/index.js';
import { buildDeliveryInboxMessage } from '../../src/core/async-task-system/delivery-message.js';
import { InheritedAccessFixture } from '../helpers/inherited-access-fixture.js';
import { makeFullTaskId, makeShortTaskId } from '../../src/core/async-task-system/types.js';
import type { ToolTask } from '../../src/core/async-task-system/types.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_RESULTS_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from '../../src/core/async-task-system/dirs.js';

const WORKER = path.resolve(process.cwd(), 'tests/integration/fixtures/ats-worker.ts');
const LOADER = path.resolve(process.cwd(), 'tests/integration/fixtures/ats-source-loader.mjs');

function idFor(n: number): string {
  return `${n.toString(16).padStart(8, '0')}-e29b-41d4-a716-${n.toString(16).padStart(12, '0')}`;
}

function toolTask(id: string): ToolTask {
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

function sha256File(filename: string): string {
  return createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
}

async function withWorkerFixture<T>(
  seedComponentTask: boolean,
  run: (ctx: { root: string; claw: string; taskId: string; jobDir: string; probe: string }) => Promise<T>,
): Promise<T> {
  const root = await createTrackedTempDir('phase2296-worker-');
  try {
    const claw = path.join(root, '.chestnut', 'claws', 'alice');
    fs.mkdirSync(path.join(claw, TASKS_QUEUES_RUNNING_DIR), { recursive: true });
    const taskId = idFor(1);
    if (seedComponentTask) fs.writeFileSync(
      path.join(claw, TASKS_QUEUES_RUNNING_DIR, `${taskId}.json`),
      JSON.stringify(toolTask(taskId), null, 2),
    );
    const probe = path.join(claw, 'execution-probe.json');
    fs.writeFileSync(probe, JSON.stringify({ executions: 0, processors: 0 }));
    const jobDir = path.join(root, 'jobs');
    fs.mkdirSync(jobDir, { recursive: true });
    return await run({ root, claw, taskId, jobDir, probe });
  } finally {
    await cleanupTempDir(root);
  }
}

describe('Phase 2296 Step L: real new-process ATS delivery recovery', () => {

  async function runWorker(
    root: string,
    jobDir: string,
    job: Record<string, unknown>,
    name: string,
  ): Promise<{ result: ChildProcessResult; payload: Record<string, any> }> {
    const jobPath = path.join(jobDir, `${name}.json`);
    fs.writeFileSync(jobPath, JSON.stringify(job));
    const atsArgs: string[] = ['--import', LOADER, WORKER, jobPath];
    const result = await runChildProcess(
      process.execPath,
      atsArgs,
      {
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
        timeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const line = result.stdout.trim().split('\n').filter(Boolean).at(-1);
    if (line === undefined) throw new Error(`worker produced no JSON: ${result.stdout}\n${result.stderr}`);
    return { result, payload: JSON.parse(line) as Record<string, any> };
  }

  describe.concurrent('independent worker restart windows', () => {
    it('records before move survive a crash; a fresh process moves once; delivery retries only the missing ack', async () => {
      await withWorkerFixture(true, async ({ root, claw, taskId, jobDir, probe }) => {
    const task = toolTask(taskId);
    const content = `跨进程-${'r'.repeat(2_000)}`;
    const envelopePath = path.join(claw, TASKS_QUEUES_RESULTS_DIR, taskId, 'result-envelope.json');

    const first = await runWorker(root, jobDir, {
      action: 'commit', clawDir: claw, task, content, failMove: true,
    }, '01-commit-pending');
    expect(first.payload).toMatchObject({
      kind: 'pending_confirmation', observedQueue: 'running', hasEnvelope: true, inRunning: true, inDone: false,
    });
    const envelopeHash = sha256File(envelopePath);

    const second = await runWorker(root, jobDir, {
      action: 'commit', clawDir: claw, task, content,
    }, '02-commit-resume');
    expect(second.payload).toMatchObject({
      kind: 'committed', observedQueue: 'done', hasEnvelope: true, inRunning: false, inDone: true,
    });
    expect(sha256File(envelopePath)).toBe(envelopeHash);

    const third = await runWorker(root, jobDir, {
      action: 'deliver', clawDir: claw, task, content, failAckOnce: true, budgetBytes: 1_024,
    }, '03-deliver-ack-failure');
    expect(third.payload).toMatchObject({ submission: 'absent', inboxPending: 1 });
    expect(third.payload.pendingAck).toHaveLength(1);

    const fourth = await runWorker(root, jobDir, {
      action: 'deliver', clawDir: claw, task, content, budgetBytes: 1_024,
    }, '04-deliver-restart');
    expect(fourth.payload).toMatchObject({ submission: 'found', inboxPending: 2 });
    expect(fourth.payload.outcomes).toContain('submitted');
    // The ack-only failure leaves no outcome record; the durable duplicate in
    // the inbox is the at-least-once window after restart.
    expect(fourth.payload.inboxPending).toBe(2);

    const fifth = await runWorker(root, jobDir, {
      action: 'verify', clawDir: claw, task, content,
    }, '05-verify-after-ack');
    expect(fifth.payload).toMatchObject({
      recordContent: content,
      taskInDone: true,
      submission: 'found',
    });
    expect(fifth.payload.view).toMatchObject({
      queueState: 'done',
      resultState: 'completed',
      deliveryState: 'submitted',
    });
    expect(fifth.payload.reference).toBeDefined();
    expect(JSON.parse(fifth.payload.reference).content).toBe(content);
    expect(fifth.payload.outcomes.length).toBeGreaterThanOrEqual(1);

    // The execution/processor probe is a persistent disk fact owned by the
    // parent; no worker path may increment it. Delivery attempts may vary.
    expect(JSON.parse(fs.readFileSync(probe, 'utf8'))).toEqual({ executions: 0, processors: 0 });
    expect(fs.existsSync(path.join(claw, TASKS_QUEUES_DONE_DIR, `${taskId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(claw, TASKS_QUEUES_RUNNING_DIR, `${taskId}.json`))).toBe(false);

    // Evidence remains readable from a fresh filesystem after every worker exits.
    const fresh = new NodeFileSystem({ baseDir: claw });
    expect(JSON.parse(await fresh.read(`${TASKS_QUEUES_RESULTS_DIR}/${taskId}/result-envelope.json`)).result.content)
      .toBe(content);
      expect(fs.existsSync(path.join(claw, TASKS_QUEUES_RESULTS_DIR, taskId, 'delivery-result.json'))).toBe(true);
      });
    });

    for (const crash of ['before_move', 'after_move'] as const) {
      it(`real ATS restart after ${crash} keeps actual execution and processor counts at one`, async () => {
        await withWorkerFixture(false, async ({ root, claw, taskId, jobDir, probe }) => {
          const content = `real production ${crash}`;
          const first = await runWorker(root, jobDir, { action: 'production', clawDir: claw, task: toolTask(taskId), content, crash }, 'production-first');
          expect(first.payload.crash).toBe(crash);
          expect(JSON.parse(fs.readFileSync(probe, 'utf8'))).toEqual({ executions: 1, processors: 1 });
          const { id } = JSON.parse(fs.readFileSync(path.join(claw, 'production-task.json'), 'utf8'));
          const envelope = path.join(claw, TASKS_QUEUES_RESULTS_DIR, id, 'result-envelope.json');
          const originalHash = sha256File(envelope);
          expect(fs.existsSync(path.join(claw, TASKS_QUEUES_RUNNING_DIR, `${id}.json`))).toBe(crash === 'before_move');
          const restarted = await runWorker(root, jobDir, { action: 'production', clawDir: claw, task: toolTask(taskId), content }, 'production-restart');
          expect(restarted.payload.counters).toEqual({ executions: 1, processors: 1 });
          expect(restarted.payload.view).toMatchObject({ queueState: 'done', deliveryState: 'submitted' });
          expect(sha256File(envelope)).toBe(originalHash);
        });
      }, PROCESS_EXEC_DEFAULT_TIMEOUT_MS * 2);
    }
  });

  it('A22: a real Runtime formats the delivered task_result without losing bytes', async () => {
    const fixture = await InheritedAccessFixture.create();
    try {
      const motion = await fixture.root('motion');
      const fs = new NodeFileSystem({ baseDir: motion.clawDir });
      const packetId = idFor(900);
      const content = JSON.stringify({
        schema_version: 2,
        taskId: packetId.slice(0, 8),
        fullTaskId: packetId,
        task_state: 'done',
        toolName: 'exec',
        result: '多字节-final-内容',
        is_error: false,
        metadata: { exitCode: 0, text: '元数据' },
      });
      await writeInboxAsync(fs, '.', buildDeliveryInboxMessage({
        packetId,
        parentClawId: 'motion',
        priority: 'normal',
        createdAt: '2026-12-02T00:00:00.000Z',
        content,
      }), motion.instances.auditWriter);

      const reader = createInboxReader(fs, motion.instances.auditWriter, '.');
      expect(await reader.init()).toMatchObject({ kind: 'ready' });
      const batch = await reader.drainAndDeliver();
      expect(batch.kind).toBe('complete');
      expect(batch.entries).toHaveLength(1);
      const formatted = await motion.runtime.formatPreparedInbox({
        entries: batch.entries.map((entry, index) => ({
          message: entry.message,
          handle: batch.handles[index],
        })),
      });
      expect(formatted.count).toBe(1);
      const injected = formatted.injected.map(message => String(message.content)).join('\n');
      expect(injected).toContain('多字节-final-内容');
      expect(injected).toContain('元数据');
    } finally {
      await fixture.dispose();
    }
  });
});
