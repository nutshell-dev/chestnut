// Poll only for the durable delivery observation; this is not a latency assertion.
const WORKER_OBSERVATION_POLL_MS = 10;
// Fixture execution guard only; explicit barriers and terminal observations control ordering.
const WORKER_EXECUTION_BUDGET_MS = 10_000;
/**
 * Phase 2296 Step L worker: production ATS completion/delivery code in a fresh
 * Node process, driven by one JSON job file argument.
 *
 * The production action uses the real ATS with a controllable external execution
 * port and real post-processor; counters survive abrupt worker exits. Other
 * actions remain focused persistence/delivery component probes.
 */
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { SubAgentTask, ToolTask } from '../../../src/core/async-task-system/types.js';
import { TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_RESULTS_DIR } from '../../../src/core/async-task-system/dirs.js';
import { createTaskCompletionCommitter } from '../../../src/core/async-task-system/completion-commit.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import {
  createDeliveryPacketPreparer,
  scanDeliveryPackets,
} from '../../../src/core/async-task-system/delivery-packet-store.js';
import { createDeliveryDriver } from '../../../src/core/async-task-system/delivery-driver.js';
import {
  readDeliveryAttempts,
  readDeliverySubmission,
} from '../../../src/core/async-task-system/delivery-attempt-store.js';
import { readDeliveryResultReference } from '../../../src/core/async-task-system/delivery-message.js';
import { createAsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { queryTaskCompletion } from '../../../src/core/async-task-system/task-query.js';

interface Job {
  readonly action: 'commit' | 'deliver' | 'verify' | 'production';
  readonly crash?: 'before_move' | 'after_move';
  readonly clawDir: string;
  readonly task: ToolTask | SubAgentTask;
  readonly content: string;
  readonly failMove?: boolean;
  readonly failAckOnce?: boolean;
  readonly budgetBytes?: number;
}

const job = JSON.parse(fsSync.readFileSync(process.argv[2]!, 'utf8')) as Job;
const audit: AuditLog = {
  write: () => undefined,
  preview: (value: string) => value,
  message: (value: string) => value,
  summary: (value: string) => value,
};

function proxyFs(
  inner: FileSystem,
  overrides: Partial<Pick<FileSystem, 'writeAtomic' | 'move'>>,
): FileSystem {
  return new Proxy(inner, {
    get(target, prop) {
      const override = overrides[prop as keyof typeof overrides];
      if (override !== undefined) return override;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as FileSystem;
}

function taskPath(id: string): string {
  return `${TASKS_QUEUES_DONE_DIR}/${id}.json`;
}

async function readDeliverableTask(fs: FileSystem, id: string): Promise<ToolTask | SubAgentTask> {
  return JSON.parse(await fs.read(taskPath(id))) as ToolTask | SubAgentTask;
}

async function commit(fs: FileSystem, task: ToolTask | SubAgentTask): Promise<Record<string, unknown>> {
  const result = { content: job.content, isError: false };
  const receipt = await createTaskCompletionCommitter({ fs, auditWriter: audit })
    .commitTaskCompletion(task, result, { terminal: 'done', disposition: 'returned', delivery: 'inbox' });
  const id = String(task.id);
  return {
    kind: receipt.kind,
    observedQueue: receipt.observedQueue,
    observedTerminal: receipt.observedTerminal,
    hasEnvelope: await fs.exists(`${TASKS_QUEUES_RESULTS_DIR}/${id}/result-envelope.json`),
    inRunning: await fs.exists(`tasks/queues/running/${id}.json`),
    inDone: await fs.exists(`tasks/queues/done/${id}.json`),
  };
}

async function deliver(fs: FileSystem): Promise<Record<string, unknown>> {
  const id = String(job.task.id);
  const record = await readTaskCompletionRecord(fs, id);
  if (record === undefined) throw new Error(`missing completion record ${id}`);
  const task = await readDeliverableTask(fs, id);
  const existing = await scanDeliveryPackets(fs);
  if (existing.unknown.length > 0) throw new Error(`packet scan unknown: ${JSON.stringify(existing.unknown)}`);
  if (!existing.packets.some(packet => packet.members.some(member => String(member.taskId) === id))) {
    await createDeliveryPacketPreparer({
      fs,
      budgetBytes: job.budgetBytes,
    }).preparePackets([{ task, completion: record }]);
  }

  let ackFailures = job.failAckOnce === true ? 1 : 0;
  const faulty = proxyFs(fs, {
    writeAtomic: async (p, content) => {
      if (p.endsWith('/submission.json') && ackFailures > 0) {
        ackFailures--;
        throw Object.assign(new Error('worker ack write failed'), { code: 'EIO' });
      }
      return fs.writeAtomic(p, content);
    },
  });
  const driver = createDeliveryDriver({ fs: faulty, auditWriter: audit });
  await driver.initialize();
  await driver.whenIdle();
  driver.requestStop();
  const packet = (await scanDeliveryPackets(fs)).packets
    .find(candidate => candidate.members.some(member => String(member.taskId) === id));
  if (packet === undefined) throw new Error(`missing packet for ${id}`);
  return {
    packetId: packet.packetId,
    submission: (await readDeliverySubmission(fs, packet.packetId)).kind,
    outcomes: (await readDeliveryAttempts(fs, packet.packetId)).outcomes.map(outcome => outcome.result),
    pendingAck: driver.observe().pendingAck,
    inboxPending: fsSync.existsSync(path.join(job.clawDir, 'inbox/pending'))
      ? fsSync.readdirSync(path.join(job.clawDir, 'inbox/pending')).length
      : 0,
  };
}

async function verify(fs: FileSystem): Promise<Record<string, unknown>> {
  const id = String(job.task.id);
  const view = await queryTaskCompletion(fs, id);
  const packet = (await scanDeliveryPackets(fs)).packets
    .find(candidate => candidate.members.some(member => String(member.taskId) === id));
  const record = await readTaskCompletionRecord(fs, id);
  return {
    view,
    recordContent: record?.result.content,
    recordError: record?.result.error,
    reference: await readDeliveryResultReference(fs, id),
    taskInDone: await fs.exists(taskPath(id)),
    submission: packet === undefined ? 'no_packet' : (await readDeliverySubmission(fs, packet.packetId)).kind,
    outcomes: packet === undefined ? [] : (await readDeliveryAttempts(fs, packet.packetId)).outcomes.map(outcome => outcome.result),
  };
}

async function production(inner: NodeFileSystem): Promise<Record<string, unknown>> {
  const counterPath = path.join(job.clawDir, 'execution-probe.json');
  const increment = (key: 'executions' | 'processors') => {
    const counters = JSON.parse(fsSync.readFileSync(counterPath, 'utf8'));
    counters[key]++;
    fsSync.writeFileSync(counterPath, JSON.stringify(counters));
  };
  const selectedId = path.join(job.clawDir, 'production-task.json');
  const fs = proxyFs(inner, { move: async (from, to) => {
    if (to.includes('/done/') && job.crash === 'before_move') {
      console.log(JSON.stringify({ crash: job.crash }));
      process.exit(0); // deliberate exit of this test-owned worker at the actual IO boundary
    }
    await inner.move(from, to);
    if (to.includes('/done/') && job.crash === 'after_move') {
      console.log(JSON.stringify({ crash: job.crash }));
      process.exit(0);
    }
  } });
  const index = new InMemoryShortIdIndex();
  const system = createAsyncTaskSystem(job.clawDir, fs, {
    auditWriter: audit, access: makeTestAgentAccess(), registry: new ToolRegistryImpl(),
    fsFactory: baseDir => new NodeFileSystem({ baseDir }), shortIdIndex: index,
    execution: {
      async start(request) {
        increment('executions');
        const identity = { runId: request.runId, resultDir: request.resultDir, attemptId: 'worker-external-attempt' };
        const outcome = { identity, kind: 'completed' as const, content: job.content, recovery: 'none' as const };
        return { identity, completion: Promise.resolve(outcome),
          read: async () => ({ identity, sequence: 1, state: 'settled' as const, outcome }),
          observe: () => () => undefined,
          requestStop: async () => ({ accepted: false, persisted: true, durable: true, state: 'settled' as const }) };
      },
      async open(query) { return { ...query, kind: 'not_found' as const }; },
      async resume() { throw new Error('unexpected execution resume'); },
      async inspectRecoveryReadiness() { return { kind: 'unavailable' as const, reason: 'fixture has no recovery dependency' }; },
    },
  });
  system.addPostProcessor('persistent-count', async input => {
    increment('processors');
    return { schema_version: 1, content: input.content, isError: false };
  });
  await system.initialize();
  if (!fsSync.existsSync(selectedId)) {
    const shortId = await system.schedule('subagent', { kind: 'subagent', parentClawId: 'alice', intent: 'worker',
      timeoutMs: WORKER_EXECUTION_BUDGET_MS, postProcessor: 'persistent-count', executionInput: { schema_version: 1, input: { kind: 'external-fixture' } } });
    fsSync.writeFileSync(selectedId, JSON.stringify({ id: index.resolve(shortId) }));
  }
  const { id } = JSON.parse(fsSync.readFileSync(selectedId, 'utf8'));
  await system.startDispatch();
  const deadline = Date.now() + 10_000;
  while ((await queryTaskCompletion(fs, id)).deliveryState !== 'submitted') {
    if (Date.now() >= deadline) throw new Error('production task did not reach submitted');
    await new Promise(resolve => setTimeout(resolve, WORKER_OBSERVATION_POLL_MS));
  }
  await system.shutdown(5_000);
  return { id, view: await queryTaskCompletion(fs, id), counters: JSON.parse(fsSync.readFileSync(counterPath, 'utf8')) };
}

try {
  const fs = new NodeFileSystem({ baseDir: job.clawDir });
  const output = job.action === 'production' ? await production(fs) : job.action === 'commit'
    ? await commit(
      proxyFs(fs, {
        move: async (from, to) => {
          if (job.failMove === true && to.includes('/done/')) {
            throw Object.assign(new Error('worker move denied'), { code: 'EACCES' });
          }
          return fs.move(from, to);
        },
      }),
      job.task,
    )
    : job.action === 'deliver'
      ? await deliver(fs)
      : await verify(fs);
  console.log(JSON.stringify(output));
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
}
