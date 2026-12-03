/**
 * Phase 2302 Step F process B: a fresh ATS initializes against the persisted
 * task/cancel facts, binds the exact original attempt, drives the public
 * SubAgent stop port, consumes the real outcome and completes delivery.
 */
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { decodeAgentAccessBinding } from '../../../src/foundation/tools/index.js';
import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { createSubagentRunner } from '../../../src/core/subagent/execution-reference.js';
import { testProcessCapability } from '../../helpers/test-process-capability.js';
import { waitFor } from '../../helpers/wait-for.js';
import { readTaskCompletionRecord } from '../../../src/core/async-task-system/processed-result-store.js';
import { queryTaskCompletion } from '../../../src/core/async-task-system/task-query.js';
import { readLatestCancellationObservation } from '../../../src/core/async-task-system/cancellation-recovery.js';
import { readCancelTarget } from '../../../src/core/async-task-system/cancel-target.js';

interface Job {
  readonly clawDir: string;
  readonly markerDir: string;
  readonly taskId: string;
  readonly access: unknown;
  readonly postProcessor: string;
}

const job = JSON.parse(fsSync.readFileSync(process.argv[2]!, 'utf8')) as Job;
const fs = new NodeFileSystem({ baseDir: job.clawDir });
const access = decodeAgentAccessBinding(job.access);
const marker = (name: string, value?: unknown): void => {
  fsSync.writeFileSync(path.join(job.markerDir, name), value === undefined ? '' : JSON.stringify(value));
};
const increment = (name: string): void => {
  const counter = path.join(job.markerDir, name);
  const previous = fsSync.existsSync(counter) ? Number(fsSync.readFileSync(counter, 'utf8')) : 0;
  fsSync.writeFileSync(counter, String(previous + 1));
};

const CONSUMER_DELIVERY_BUDGET_MS = 20_000; // Covers owner release + completion + packet + inbox.
const CONSUMER_SHUTDOWN_BUDGET_MS = 5_000; // Bounded teardown after delivery is observed.
const execution = createSubagentRunner({
  fs,
  boundAccess: access,
  process: testProcessCapability(),
});
const system = new AsyncTaskSystem(job.clawDir, fs, {
  auditWriter: { write: () => undefined, preview: String, message: String, summary: String },
  shortIdIndex: new InMemoryShortIdIndex(),
  registry: new ToolRegistryImpl(),
  fsFactory: baseDir => new NodeFileSystem({ baseDir }),
  execution,
});
system.addPostProcessor(job.postProcessor, async input => {
  increment('processor-count');
  return {
    schema_version: 1,
    content: `${input.content}|processed`,
    isError: input.sourceIsError,
    metadata: { processor: job.postProcessor, processorRuns: 1 },
  };
});

await system.initialize();
await system.startDispatch();

let view = await queryTaskCompletion(fs, job.taskId);
await waitFor(async () => {
  view = await queryTaskCompletion(fs, job.taskId);
  return view.deliveryState === 'submitted';
}, CONSUMER_DELIVERY_BUDGET_MS);
const record = await readTaskCompletionRecord(fs, job.taskId);
const target = await readCancelTarget(fs, job.taskId);
const observation = await readLatestCancellationObservation(fs, job.taskId);
const pendingDir = path.join(job.clawDir, 'inbox', 'pending');
const inbox = fsSync.existsSync(pendingDir)
  ? fsSync.readdirSync(pendingDir).filter(name => name.endsWith('.md')).map(name => ({
    name,
    body: fsSync.readFileSync(path.join(pendingDir, name), 'utf8'),
  }))
  : [];
marker('b-done', {
  view,
  record,
  target,
  observation,
  inbox,
  executionCount: Number(fsSync.readFileSync(path.join(job.markerDir, 'execution-count'), 'utf8')),
  processorCount: Number(fsSync.readFileSync(path.join(job.markerDir, 'processor-count'), 'utf8')),
});
await system.shutdown(CONSUMER_SHUTDOWN_BUDGET_MS);
process.exit(0);
