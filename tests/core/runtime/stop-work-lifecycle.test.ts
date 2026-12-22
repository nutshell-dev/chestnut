import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Runtime } from '../../../src/core/runtime/runtime.js';
import { RELOAD_LLM_CONFIG_MESSAGE_TYPE } from '../../../src/core/runtime/index.js';
import type { RuntimeOptions } from '../../../src/core/runtime/types.js';
import type {
  TaskShutdownHandle,
  TaskShutdownObservation,
} from '../../../src/core/async-task-system/index.js';
import { makeRuntimeDeps } from '../../helpers/runtime-deps.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import {
  createCompletedTaskShutdownHandle,
  createMockLLMConfig,
} from '../_runtime-test-helpers.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function taskObservation(
  work: TaskShutdownObservation['work'],
  pending: readonly string[] = [],
): TaskShutdownObservation {
  return {
    observedAt: new Date().toISOString(),
    phase: work === 'quiesced' ? 'quiesced' : work === 'unknown' ? 'unknown' : 'draining',
    work,
    pending,
    failures: [],
    recoveryRefs: [],
  };
}

class StopLifecycleTestRuntime extends Runtime {
  testSetInitialized(): void { this.initialized = true; }
  testSetActiveDialogOperation(operation: Promise<unknown> | null): void {
    this.activeDialogOperation = operation;
  }
  testSetTaskSystem(taskSystem: RuntimeOptions['dependencies']['taskSystem']): void {
    this.taskSystem = taskSystem;
  }
  testSetContractManager(manager: RuntimeOptions['dependencies']['contractManager']): void {
    this.contractManager = manager;
  }
  testSetLLM(llm: RuntimeOptions['dependencies']['llm']): void { this.llm = llm; }
}

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (roots.length > 0) await cleanupTempDir(roots.pop()!);
});

async function makeControlledRuntime() {
  const root = await createTempDir('runtime-stop-controlled-');
  roots.push(root);
  const deps = await makeRuntimeDeps({
    clawDir: root,
    clawId: 'test-claw',
    llmConfig: createMockLLMConfig(),
    fsFactory: createNoFsyncFileSystem,
  });
  const runtime = new StopLifecycleTestRuntime({
    clawId: 'test-claw',
    clawDir: root,
    llmConfig: createMockLLMConfig(),
    idleTimeoutMs: 0,
    dependencies: deps,
  });
  runtime.testSetInitialized();
  runtime.testSetTaskSystem(deps.taskSystem);
  runtime.testSetContractManager(deps.contractManager);
  runtime.testSetLLM(deps.llm);
  const requestShutdown = vi.spyOn(deps.taskSystem, 'requestShutdown')
    .mockReturnValue(createCompletedTaskShutdownHandle());
  const legacyShutdown = vi.spyOn(deps.taskSystem, 'shutdown');
  const contractClose = vi.spyOn(deps.contractManager, 'close')
    .mockResolvedValue({ alreadyClosed: false, failures: [] });
  const llmClose = vi.spyOn(deps.llm, 'close').mockResolvedValue(undefined);
  return { runtime, requestShutdown, legacyShutdown, contractClose, llmClose, auditWriter: deps.auditWriter };
}

describe('Phase 2257 Step F: Runtime work stop and final release', () => {
  it('F1: a dialog gate holds LLM while ATS and Contract requests are issued immediately', async () => {
    const { runtime, requestShutdown, contractClose, llmClose } = await makeControlledRuntime();
    const dialog = deferred();
    runtime.testSetActiveDialogOperation(dialog.promise);

    const handle = runtime.requestStop();
    const stopping = runtime.stop();
    expect(runtime.requestStop()).toBe(handle);
    expect(requestShutdown).toHaveBeenCalledTimes(1);
    expect(contractClose).toHaveBeenCalledTimes(1);
    expect(llmClose).not.toHaveBeenCalled();
    expect(handle.snapshot().work).toBe('active');
    expect(handle.snapshot().pending).toContain('dialog');

    dialog.resolve();
    await expect(stopping).resolves.toMatchObject({
      kind: 'complete',
      dialogJoin: 'joined',
      llm: { resource: 'llm', state: 'closed' },
    });
    expect(llmClose).toHaveBeenCalledTimes(1);
  });

  it('F1: an ATS completion gate holds LLM without delaying dialog abort or Contract.close', async () => {
    const { runtime, requestShutdown, contractClose, llmClose } = await makeControlledRuntime();
    const completion = deferred<TaskShutdownObservation>();
    let current = taskObservation('active', ['claw:task-gate']);
    const handle: TaskShutdownHandle = {
      snapshot: () => current,
      completion: completion.promise,
    };
    requestShutdown.mockReturnValue(handle);

    const work = runtime.requestStop();
    const stopping = runtime.stop();
    expect(contractClose).toHaveBeenCalledTimes(1);
    expect(llmClose).not.toHaveBeenCalled();
    expect(work.snapshot().work).toBe('active');
    expect(work.snapshot().pending).toContain('claw:task-gate');

    current = taskObservation('quiesced');
    completion.resolve(current);
    await expect(stopping).resolves.toMatchObject({ kind: 'complete' });
    expect(llmClose).toHaveBeenCalledTimes(1);
  });

  it('F1: a Contract.close gate holds LLM while ATS completion remains independent', async () => {
    const { runtime, requestShutdown, contractClose, llmClose } = await makeControlledRuntime();
    const close = deferred<{ alreadyClosed: boolean; failures: readonly string[] }>();
    contractClose.mockReturnValue(close.promise);

    const work = runtime.requestStop();
    const stopping = runtime.stop();
    expect(requestShutdown).toHaveBeenCalledTimes(1);
    expect(llmClose).not.toHaveBeenCalled();
    expect(work.snapshot().work).toBe('active');
    expect(work.snapshot().pending).toContain('contract_close');

    close.resolve({ alreadyClosed: false, failures: [] });
    await expect(stopping).resolves.toMatchObject({ kind: 'complete' });
    expect(llmClose).toHaveBeenCalledTimes(1);
  });

  it('F2: all stop callers join the LLM gate and retain the same close failure', async () => {
    const { runtime, llmClose } = await makeControlledRuntime();
    const close = deferred<void>();
    llmClose.mockImplementation(() => close.promise);

    const first = runtime.stop();
    const second = runtime.stop();
    expect(second).toBe(first);
    await vi.waitUntil(() => llmClose.mock.calls.length === 1);
    let settled = false;
    void first.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    close.reject(new Error('llm close failed'));
    const firstOutcome = await first;
    const secondOutcome = await runtime.stop();
    expect(secondOutcome).toBe(firstOutcome);
    expect(firstOutcome).toMatchObject({
      kind: 'partial_failure',
      llm: {
        resource: 'llm',
        state: 'failed',
        error: expect.stringContaining('llm close failed'),
      },
    });
    expect(firstOutcome.failures).toEqual([
      expect.objectContaining({
        stage: 'llm_close',
        error: expect.stringContaining('llm close failed'),
      }),
    ]);
    expect(llmClose).toHaveBeenCalledTimes(1);
  });

  it('F3: ATS unknown returns blocked with the original pending/failure facts and LLM held', async () => {
    const { runtime, requestShutdown, legacyShutdown, contractClose, llmClose } = await makeControlledRuntime();
    const unknown = taskObservation('unknown', ['claw:task-unknown']);
    requestShutdown.mockReturnValue(createCompletedTaskShutdownHandle({
      ...unknown,
      failures: [{ stage: 'execution_result', error: 'result disposition failed', workRef: 'claw:task-unknown' }],
      recoveryRefs: ['tasks/queues/running/task-unknown'],
    }));
    legacyShutdown.mockResolvedValue({ kind: 'already_shutting_down' });

    const work = runtime.requestStop();
    const outcome = await runtime.stop();
    expect(runtime.requestStop()).toBe(work);
    expect(legacyShutdown).not.toHaveBeenCalled();
    expect(contractClose).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      kind: 'blocked',
      work: 'unknown',
      llm: { resource: 'llm', state: 'held' },
      tasks: { work: 'unknown', pending: ['claw:task-unknown'] },
      recoveryRefs: ['tasks/queues/running/task-unknown'],
    });
    expect(outcome.failures).toEqual([
      expect.objectContaining({
        stage: 'tasks:execution_result',
        error: 'result disposition failed',
        workRef: 'claw:task-unknown',
      }),
    ]);
    expect(llmClose).not.toHaveBeenCalled();
  });

  it('retains abort and ATS request failures independently while Contract.close is still issued', async () => {
    const { runtime, requestShutdown, contractClose, llmClose } = await makeControlledRuntime();
    vi.spyOn(runtime, 'abort').mockImplementation(() => { throw new Error('abort failed'); });
    requestShutdown.mockImplementation(() => { throw new Error('ATS request failed'); });

    const outcome = await runtime.stop();
    expect(contractClose).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('blocked');
    expect(outcome.llm.state).toBe('held');
    expect(outcome.failures).toEqual([
      expect.objectContaining({ stage: 'dialog_abort', error: expect.stringContaining('abort failed') }),
      expect.objectContaining({ stage: 'tasks_request', error: expect.stringContaining('ATS request failed') }),
    ]);
    expect(llmClose).not.toHaveBeenCalled();
  });

  it('retains a dialog join logging failure without hiding the original rejection', async () => {
    const { runtime, auditWriter, llmClose } = await makeControlledRuntime();
    runtime.testSetActiveDialogOperation(Promise.reject(new Error('dialog write failed')));
    vi.spyOn(auditWriter, 'write').mockImplementation(() => { throw new Error('audit write failed'); });

    const outcome = await runtime.stop();
    expect(outcome.kind).toBe('partial_failure');
    expect(outcome.dialogJoin).toBe('failed');
    expect(outcome.failures).toEqual([
      expect.objectContaining({ stage: 'dialog_join', error: expect.stringContaining('dialog write failed') }),
      expect.objectContaining({ stage: 'dialog_join_audit', error: expect.stringContaining('audit write failed') }),
    ]);
    expect(llmClose).toHaveBeenCalledTimes(1);
  });

  it('holds an already admitted configuration application until its result is known', async () => {
    const root = await createTempDir('runtime-stop-controls-');
    roots.push(root);
    const deps = await makeRuntimeDeps({
      clawDir: root,
      clawId: 'test-claw',
      llmConfig: createMockLLMConfig(),
      fsFactory: createNoFsyncFileSystem,
    });
    const reload = deferred<ReturnType<typeof createMockLLMConfig>>();
    let reloadStarted = false;
    const runtime = new StopLifecycleTestRuntime({
      clawId: 'test-claw',
      clawDir: root,
      llmConfig: createMockLLMConfig(),
      idleTimeoutMs: 0,
      configReloader: () => {
        reloadStarted = true;
        return reload.promise;
      },
      dependencies: deps,
    });
    const llmClose = vi.spyOn(deps.llm, 'close').mockResolvedValue(undefined);
    await runtime.initialize();
    await fs.writeFile(path.join(root, 'inbox', 'pending', 'reload.md'), `---\nid: reload\ntype: ${RELOAD_LLM_CONFIG_MESSAGE_TYPE}\nfrom: motion\npriority: normal\ntimestamp: ${new Date().toISOString()}\n---\n\nreload\n`);

    const applying = runtime.consumePendingControls();
    await vi.waitUntil(() => reloadStarted);
    runtime.requestStop();
    const stopping = runtime.stop();
    expect(llmClose).not.toHaveBeenCalled();
    await expect(runtime.consumePendingControls()).rejects.toThrow('Runtime is stopping');

    reload.resolve(createMockLLMConfig());
    await expect(applying).resolves.toMatchObject({ consumed: 1 });
    await expect(stopping).resolves.toMatchObject({ kind: 'complete' });
    expect(llmClose).toHaveBeenCalledTimes(1);
  });

  it('F4: claimed inbox cleanup remains admissible while new turn/trim/claim work is rejected', async () => {
    const root = await createTempDir('runtime-stop-inbox-');
    roots.push(root);
    const deps = await makeRuntimeDeps({
      clawDir: root,
      clawId: 'test-claw',
      llmConfig: createMockLLMConfig(),
      fsFactory: createNoFsyncFileSystem,
    });
    const runtime = new StopLifecycleTestRuntime({
      clawId: 'test-claw',
      clawDir: root,
      llmConfig: createMockLLMConfig(),
      idleTimeoutMs: 0,
      dependencies: deps,
    });
    const llmClose = vi.spyOn(deps.llm, 'close').mockResolvedValue(undefined);
    await runtime.initialize();
    const pendingDir = path.join(root, 'inbox', 'pending');
    const message = (id: string) => `---\nid: ${id}\ntype: user_chat\nfrom: motion\npriority: normal\ntimestamp: ${new Date().toISOString()}\n---\n\n${id}\n`;
    await fs.writeFile(path.join(pendingDir, 'ack.md'), message('ack'));
    await fs.writeFile(path.join(pendingDir, 'nack.md'), message('nack'));
    const prepared = await runtime.prepareInbox();
    expect(prepared.entries).toHaveLength(2);

    const work = runtime.requestStop();
    const stopping = runtime.stop();
    const formatted = await runtime.formatPreparedInbox(prepared);
    await expect(runtime.recheckFormattedInbox(formatted)).resolves.toBeDefined();
    await expect(runtime.processTurn([], '', [])).rejects.toThrow('Runtime is stopping');
    await expect(runtime.proactiveTrimIfNeeded([], '', [])).rejects.toThrow('Runtime is stopping');
    await expect(runtime.prepareInbox()).rejects.toThrow('Runtime is stopping');
    await expect(runtime.drainInbox()).rejects.toThrow('Runtime is stopping');
    await expect(runtime.consumePendingControls()).rejects.toThrow('Runtime is stopping');
    await expect(runtime.initialize()).rejects.toThrow('Runtime is stopping');

    await runtime.ackHandles([prepared.entries[0].handle], 'stop_cleanup_test');
    await runtime.nackHandles([prepared.entries[1].handle], 'stop_cleanup_test', 'stop_cleanup_test');
    const outcome = await stopping;
    expect(await work.completion).toMatchObject({ work: 'quiesced' });
    expect(outcome).toMatchObject({
      kind: 'complete',
      llm: { resource: 'llm', state: 'closed' },
    });
    expect(llmClose).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(path.join(root, 'inbox', 'done')))
      .toEqual(expect.arrayContaining([expect.stringMatching(/_ack\.md$/)]));
    expect(await fs.readdir(path.join(root, 'inbox', 'pending')))
      .toEqual(expect.arrayContaining([expect.stringMatching(/(?:^|_)nack\.md$/)]));
  });
});
