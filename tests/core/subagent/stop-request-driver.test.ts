import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import { createWatcher, type Watcher, type WatcherFactory } from '../../../src/foundation/file-watcher/index.js';
import { createSubagentRunner } from '../../../src/core/subagent/execution-reference.js';
import {
  createSubagentExecutionRunner,
  prepareSubagentInput,
  type SubagentAttempt,
  type SubagentExecutionDriver,
} from '../../../src/core/subagent/index.js';
import { createCanonicalToolManifestFromDefinitions } from '../../../src/foundation/tools/index.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { testProcessCapability } from '../../helpers/test-process-capability.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const RECEIVER_TASK_TIMEOUT_MS = 30_000; // Fixture task budget; request handling is barrier-driven.
const RECEIVER_WAIT_BUDGET_MS = 5_000; // Covers the 1s recheck cadence plus observer/ack flush.

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const allowed: SubagentExecutionDriver['inspectInput'] = () => ({
  kind: 'allowed',
  fact: { code: 'allowed', stage: 'input_admission' },
});

function prepared(access = makeTestAgentAccess()) {
  return prepareSubagentInput({
    inheritedAccess: access,
    parentActorId: 'test-parent',
    prompt: 'receiver fixture',
    tools: { manifest: createCanonicalToolManifestFromDefinitions([]) },
    budget: { timeoutMs: RECEIVER_TASK_TIMEOUT_MS },
  });
}

function blockingWatcher(onReadyCalled = true): WatcherFactory {
  return (_absolutePath, _callback, options) => {
    if (onReadyCalled) queueMicrotask(() => options?.onReady?.());
    return {
      close: async () => {},
      isActive: () => true,
      getPath: () => _absolutePath,
    };
  };
}

function failingCloseWatcher(): WatcherFactory {
  return (absolutePath, callback, options) => {
    const real = createWatcher(absolutePath, callback, options);
    return {
      close: async () => {
        await real.close();
        throw new Error('injected watcher close failure');
      },
      isActive: () => real.isActive(),
      getPath: () => absolutePath,
    } as Watcher;
  };
}

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (roots.length > 0) await cleanupTempDir(roots.pop()!);
});

async function fixture(tag: string, options: {
  createWatcher?: WatcherFactory;
  driver?: SubagentExecutionDriver;
  fs?: FileSystem;
} = {}) {
  const root = await createTrackedTempDir(`chestnut-stop-receiver-${tag}-`);
  roots.push(root);
  const fs = options.fs ?? new NodeFileSystem({ baseDir: root });
  const access = makeTestAgentAccess();
  const completion = deferred<{ content: string }>();
  const signals: AbortSignal[] = [];
  const startAttempt = vi.fn();
  const driver: SubagentExecutionDriver = options.driver ?? {
    inspectInput: allowed,
    createAttempt: (request): SubagentAttempt => {
      startAttempt();
      signals.push(request.signal);
      return { completion: completion.promise, close: () => {} };
    },
  };
  const runner = createSubagentExecutionRunner({
    fs,
    boundAccess: access,
    process: testProcessCapability(),
    driver,
    ...(options.createWatcher !== undefined ? { createWatcher: options.createWatcher } : {}),
  });
  const requester = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
  const runId = `run-${tag}`;
  const resultDir = `results/${tag}`;
  const ref = await runner.start({ runId, resultDir, input: prepared(access) });
  return { fs, access, runner, requester, runId, resultDir, ref, completion, signals, startAttempt };
}

function requestFor(ref: { identity: { runId: string; resultDir: string; attemptId: string } }, requestId = randomUUID()) {
  return { identity: ref.identity, requestId, reason: { type: 'caller_requested' } as never };
}

describe('Phase 2302 Step C original-owner stop receiver', () => {
  it('P08: applies the request and aborts, but never settles without a real outcome', async () => {
    const f = await fixture('p08');
    await vi.waitFor(() => expect(f.startAttempt).toHaveBeenCalled());
    const requestId = randomUUID();
    const requested = await f.requester.requestStop(requestFor(f.ref, requestId));
    expect(requested.kind).toBe('requested');
    await vi.waitFor(() => expect(f.signals[0]?.aborted).toBe(true));
    const ackPath = path.join(f.resultDir, 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`);
    await vi.waitFor(async () => expect(await f.fs.exists(ackPath)).toBe(true));
    const ack = JSON.parse(await f.fs.read(ackPath));
    expect(ack).toMatchObject({ requestId, receipt: { accepted: true, state: 'stopping' } });
    expect((await f.ref.read()).outcome).toBeUndefined();

    f.completion.resolve({ content: 'actual-owner-result' });
    const outcome = await f.ref.completion;
    expect(outcome).toMatchObject({ kind: 'interrupted', content: 'actual-owner-result' });
    await vi.waitFor(async () => {
      expect((await f.requester.queryStop({ identity: f.ref.identity, requestId })).kind).toBe('settled');
    });
  });

  it('P09: a request landed before the receiver starts is found by the initial scan', async () => {
    const root = await createTrackedTempDir('chestnut-stop-receiver-p09-');
    roots.push(root);
    const listEntered = deferred<void>();
    const releaseList = deferred<void>();
    class BlockingListFs extends NodeFileSystem {
      private blocked = false;
      override async list(recordPath: string, options?: { includeDirs?: boolean }) {
        if (!this.blocked && recordPath.includes('/stop-requests')) {
          this.blocked = true;
          listEntered.resolve();
          await releaseList.promise;
        }
        return super.list(recordPath, options);
      }
    }
    const fs = new BlockingListFs({ baseDir: root });
    const access = makeTestAgentAccess();
    const completion = deferred<{ content: string }>();
    const signals: AbortSignal[] = [];
    const runner = createSubagentExecutionRunner({
      fs, boundAccess: access, process: testProcessCapability(), createWatcher: blockingWatcher(),
      driver: {
        inspectInput: allowed,
        createAttempt: request => {
          signals.push(request.signal);
          return { completion: completion.promise, close: () => {} };
        },
      },
    });
    const requester = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
    const ref = await runner.start({ runId: 'run-p09', resultDir: 'results/p09', input: prepared(access) });
    // Hold the initial scan before it lists the request directory.
    await listEntered.promise;
    const requestId = randomUUID();
    expect((await requester.requestStop(requestFor(ref, requestId))).kind).toBe('requested');
    releaseList.resolve();
    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true), { timeout: RECEIVER_WAIT_BUDGET_MS });
    await vi.waitFor(async () => {
      expect(await fs.exists(path.join('results/p09', 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`))).toBe(true);
    });
    completion.resolve({ content: 'settled later' });
    await ref.completion;
  });

  it('P09: a bad request file is retained while a good request is acknowledged', async () => {
    const f = await fixture('p09-bad');
    await vi.waitFor(() => expect(f.startAttempt).toHaveBeenCalled());
    const badPath = path.join(f.resultDir, 'execution/attempts/1/stop-requests/bad-name.json');
    await f.fs.ensureDir(path.dirname(badPath));
    await f.fs.writeAtomic(badPath, '{not-json');
    const requestId = randomUUID();
    await f.requester.requestStop(requestFor(f.ref, requestId));
    await vi.waitFor(async () => {
      expect(await f.fs.exists(path.join(f.resultDir, 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`))).toBe(true);
    });
    expect(await f.fs.read(badPath)).toBe('{not-json');
    f.completion.resolve({ content: 'done' });
    await f.ref.completion;
  });

  it('P10: a failed acknowledgement confirmation retries the same request without a second local stop', async () => {
    const root = await createTrackedTempDir('chestnut-stop-receiver-p10-');
    roots.push(root);
    class FailingAckSyncFs extends NodeFileSystem {
      private failures = 1;
      override syncSync(recordPath: string): void {
        if (recordPath.includes('/stop-acknowledgements/') && this.failures > 0) {
          this.failures -= 1;
          throw new Error('injected ack confirm failure');
        }
        super.syncSync(recordPath);
      }
    }
    const fs = new FailingAckSyncFs({ baseDir: root });
    const access = makeTestAgentAccess();
    const completion = deferred<{ content: string }>();
    const runner = createSubagentExecutionRunner({
      fs, boundAccess: access, process: testProcessCapability(), createWatcher: blockingWatcher(),
      driver: {
        inspectInput: allowed,
        createAttempt: () => ({ completion: completion.promise, close: () => {} }),
      },
    });
    const requester = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
    const ref = await runner.start({ runId: 'run-p10', resultDir: 'results/p10', input: prepared(access) });
    const requestId = randomUUID();
    expect((await requester.requestStop(requestFor(ref, requestId))).kind).toBe('requested');
    const ackPath = path.join('results/p10', 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`);
    await vi.waitFor(async () => expect(await fs.exists(ackPath)).toBe(true), { timeout: RECEIVER_WAIT_BUDGET_MS });
    const stops = await fs.list(path.join('results/p10', 'execution/attempts/1/stops'));
    expect(stops.filter(entry => entry.isFile)).toHaveLength(1);
    const request = JSON.parse(await fs.read(path.join('results/p10', 'execution/attempts/1/stop-requests', `${requestId}.json`)));
    expect(request.requestId).toBe(requestId);
    completion.resolve({ content: 'settled after ack retry' });
    const outcome = await ref.completion;
    expect(outcome.kind).toBe('interrupted');
  });

  it('P18: a receiver close failure is degraded evidence and never replaces the real outcome', async () => {
    const f = await fixture('p18', { createWatcher: failingCloseWatcher() });
    await vi.waitFor(() => expect(f.startAttempt).toHaveBeenCalled());
    await f.requester.requestStop(requestFor(f.ref));
    await vi.waitFor(() => expect(f.signals[0]?.aborted).toBe(true));
    f.completion.resolve({ content: 'original body survives close failure' });
    const outcome = await f.ref.completion;
    expect(outcome).toMatchObject({ kind: 'interrupted', content: 'original body survives close failure' });
    expect(outcome.degraded).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'artifact', artifact: 'stop-request-receiver' }),
    ]));
  });

  it('P11: a dead or unknown owner never gets a receiver, a new claim, or an outcome', async () => {
    const root = await createTrackedTempDir('chestnut-stop-receiver-p11-');
    roots.push(root);
    const fs = new NodeFileSystem({ baseDir: root });
    const access = makeTestAgentAccess();
    const base = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
    const ref = await base.start({ runId: 'run-p11', resultDir: 'results/p11', input: prepared(access) });
    const dead = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability('gone') });
    const observation = await dead.open({ runId: 'run-p11', resultDir: 'results/p11', attemptId: ref.identity.attemptId });
    expect(observation).toMatchObject({ kind: 'found', owner: 'gone' });
    const requestId = randomUUID();
    expect((await dead.requestStop(requestFor(ref, requestId))).kind).toBe('requested');
    expect(await fs.exists(path.join('results/p11', 'execution/attempts/2/claim.json'))).toBe(false);
    expect((await dead.queryStop({ identity: ref.identity, requestId })).kind).toBe('requested');
    expect((await dead.open({ runId: 'run-p11', resultDir: 'results/p11' })).kind).toBe('found');
    expect(await fs.exists(path.join('results/p11', 'execution/attempts/1/outcome.json'))).toBe(false);

    const unknown = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability('unknown') });
    const unknownObservation = await unknown.open({ runId: 'run-p11', resultDir: 'results/p11', attemptId: ref.identity.attemptId });
    expect(unknownObservation.kind).toBe('owner_unavailable');
    expect(await fs.exists(path.join('results/p11', 'execution/attempts/2/claim.json'))).toBe(false);
  });

  it('P09: watcher error is observable and a later scan still consumes the request', async () => {
    const root = await createTrackedTempDir('chestnut-stop-receiver-p09-watch-');
    roots.push(root);
    const fs = new NodeFileSystem({ baseDir: root });
    const access = makeTestAgentAccess();
    const completion = deferred<{ content: string }>();
    const signals: AbortSignal[] = [];
    let triggerWatcherError: (() => void) | undefined;
    const factory: WatcherFactory = (_absolute, _callback, options) => {
      queueMicrotask(() => { options?.onReady?.(); });
      triggerWatcherError = () => {
        options?.onError?.(new Error('injected watcher failure'), 'watch');
      };
      return { close: async () => {}, isActive: () => true, getPath: () => _absolute };
    };
    const runner = createSubagentExecutionRunner({
      fs, boundAccess: access, process: testProcessCapability(), createWatcher: factory,
      driver: {
        inspectInput: allowed,
        createAttempt: request => {
          signals.push(request.signal);
          return { completion: completion.promise, close: () => {} };
        },
      },
    });
    const requester = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
    const ref = await runner.start({ runId: 'run-p09-watch', resultDir: 'results/p09-watch', input: prepared(access) });
    triggerWatcherError?.();
    const requestId = randomUUID();
    await requester.requestStop(requestFor(ref, requestId));
    // The watcher add event is deliberately absent: the named 1s recheck cadence
    // must still scan and consume the request.
    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true), { timeout: RECEIVER_WAIT_BUDGET_MS });
    completion.resolve({ content: 'retry scan consumed the request' });
    expect((await ref.completion).kind).toBe('interrupted');
  });
});
