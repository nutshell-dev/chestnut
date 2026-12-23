// Fixture execution guard only; explicit barriers and terminal observations control ordering.
import { vi } from 'vitest';
import { NodeFileSystem, type FileSystem } from '../../src/foundation/fs/index.js';
import { AsyncTaskSystem } from '../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../src/core/async-task-system/short-id-index.js';
import { ToolRegistryImpl } from '../../src/foundation/tools/registry.js';
import { makeTaskSystemDeps, makeTaskExecutionStub, createMockWatcherFactory } from './task-system.js';
import { makeMockAudit } from './audit.js';
import { TEST_LLM_TIMEOUT_MS } from './test-timeouts.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';

export function barrier<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

/** Real owner + real filesystem. Only execution and watching are controlled edges. */
export async function atsLifecycleFixture(options: {
  waitGate?: import('../../src/core/async-task-system/llm-wait-state.js').LLMWaitGate;
  fsFactory?: (baseDir: string) => FileSystem;
} = {}) {
  const root = await createTrackedTempDir('ats-lifecycle-');
  const { fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir }), ...systemOptions } = options;
  const fs = fsFactory(root);
  const audit = makeMockAudit();
  const registry = new ToolRegistryImpl();
  const execution = makeTaskExecutionStub();
  const index = new InMemoryShortIdIndex();
  const writeInbox = vi.fn(async () => undefined);
  const createOwner = () => new AsyncTaskSystem(root, fs, {
    ...systemOptions,
    ...makeTaskSystemDeps(undefined, fs, root),
    auditWriter: audit, shortIdIndex: index, registry, execution,
    createWatcher: createMockWatcherFactory(fs).factory,
    writeInboxAsync: writeInbox,
  });
  const system = createOwner();
  await system.initialize();
  const schedule = async () => {
    const short = await system.schedule('subagent', {
      kind: 'subagent', intent: 'cancel concurrency fixture', parentClawId: 'motion',
      timeoutMs: TEST_LLM_TIMEOUT_MS, // execution budget; barriers, not this timeout, control test ordering
      executionInput: { schema_version: 1, input: { kind: 'fixture' } },
    });
    const id = system.resolveFullTaskId(short);
    if (!id) throw new Error('scheduled identity missing');
    return id;
  };
  return { root, fs, system, execution, registry, audit, schedule, index, writeInbox, createOwner,
    async dispose() { await system.requestShutdown().completion; await cleanupTempDir(root); } };
}
