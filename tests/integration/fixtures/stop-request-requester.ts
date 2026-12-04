/**
 * Phase 2302 Step F process A: create the ATS task fact for the original owner,
 * persist the cancellation through the public ATS entry, then exit. It never
 * executes the task and never talks to the owner directly.
 */
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { decodeAgentAccessBinding } from '../../../src/foundation/tools/index.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { persistCancelIntent } from '../../../src/core/async-task-system/cancel-intent.js';
import { activateQueueProtocol } from '../../../src/core/async-task-system/queue-protocol.js';
import type { SubAgentTask, TaskExecutionIdentity, TaskExecutionPort, TaskStopObservation } from '../../../src/core/async-task-system/types.js';

interface Job {
  readonly clawDir: string;
  readonly markerDir: string;
  readonly taskId: string;
  readonly identity: TaskExecutionIdentity;
  readonly access: unknown;
  readonly input: unknown;
  readonly postProcessor?: string;
}

const job = JSON.parse(fsSync.readFileSync(process.argv[2]!, 'utf8')) as Job;
const fs = new NodeFileSystem({ baseDir: job.clawDir });
const access = decodeAgentAccessBinding(job.access);
const marker = (name: string, value?: unknown): void => {
  fsSync.writeFileSync(path.join(job.markerDir, name), value === undefined ? '' : JSON.stringify(value));
};
const REQUESTER_TASK_TIMEOUT_MS = 60_000; // Task budget must outlive the owner's controlled tool.
const resultDir = `tasks/queues/results/${job.taskId}`;
const task: SubAgentTask = {
  kind: 'subagent',
  id: job.taskId as never,
  shortId: job.taskId.slice(0, 8) as never,
  intent: 'phase2302-f-real-composition',
  timeoutMs: REQUESTER_TASK_TIMEOUT_MS,
  parentClawId: 'motion',
  createdAt: new Date().toISOString(),
  completionProtocol: 2,
  deliveryMode: 'inbox',
  ...(job.postProcessor !== undefined ? { postProcessor: job.postProcessor } : {}),
  executionInput: { schema_version: 1, input: job.input },
};

await fs.ensureDir('tasks/queues/running');
await fs.ensureDir('tasks/queues/pending');
await fs.ensureDir(resultDir);
await fs.writeAtomic(`tasks/queues/running/${job.taskId}.json`, JSON.stringify(task));
await fs.writeAtomic(`${resultDir}/execution-link.json`, JSON.stringify({ schema_version: 1, ...job.identity }));
// This fixture seeds a store already initialized by the daemon: activate the
// exact root before the direct cancellation writer runs.
await activateQueueProtocol(fs, 3);
await persistCancelIntent(fs, job.taskId, 'running');

const requested = (requestId: string): TaskStopObservation => ({
  kind: 'requested', identity: job.identity, requestId,
  durability: { path: 'process-a-stub', persisted: true, durable: true },
});

const execution: TaskExecutionPort = {
  start: async () => { throw new Error('process A must never execute'); },
  resume: async () => { throw new Error('process A must never resume'); },
  inspectRecoveryReadiness: async () => ({ kind: 'unavailable', reason: 'process A never resumes' }),
  open: async query => ({
    kind: 'found',
    runId: query.runId,
    resultDir: query.resultDir,
    identity: job.identity,
    view: { identity: job.identity, sequence: 1, state: 'running' },
    ref: {
      identity: job.identity,
      read: async () => ({ identity: job.identity, sequence: 1, state: 'running' }),
      observe: () => () => {},
    },
    owner: 'alive',
  }),
  requestStop: async request => requested(request.requestId),
  queryStop: async query => requested(query.requestId),
};

const system = new AsyncTaskSystem(job.clawDir, fs, {
  auditWriter: { write: () => undefined, preview: String, message: String, summary: String },
  shortIdIndex: new InMemoryShortIdIndex(),
  registry: new ToolRegistryImpl(),
  fsFactory: baseDir => new NodeFileSystem({ baseDir }),
  execution,
});
await system.initialize();
const outcome = await system.cancelDetailed(job.taskId);
marker('a-cancel', outcome);
await system.requestShutdown().completion;
marker('a-done', { outcome });
process.exit(0);
