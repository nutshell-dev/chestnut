import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { NodeFileSystem, type AtomicWriteResult, type FileSystem } from '../../../src/foundation/fs/index.js';
import { createWatcher, type Watcher, type WatcherFactory } from '../../../src/foundation/file-watcher/index.js';
import { createSubagentRunner } from '../../../src/core/subagent/execution-reference.js';
import {
  createSubagentExecutionRunner,
  prepareSubagentInput,
  STOP_REQUEST_RECHECK_MS,
  type SubagentAttempt,
  type SubagentExecutionDriver,
} from '../../../src/core/subagent/index.js';
import { createCanonicalToolManifestFromDefinitions } from '../../../src/foundation/tools/index.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { testProcessCapability } from '../../helpers/test-process-capability.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const RECEIVER_TASK_TIMEOUT_MS = 30_000; // Fixture task budget; request handling is barrier-driven.
const RECEIVER_WAIT_BUDGET_MS = 5_000; // Covers retry scan cadence plus observer/ack flush.
/** Accelerated recheck cadence for deterministic stop-request retry/fallback tests; production default is asserted separately. */
const TEST_STOP_REQUEST_RECHECK_MS = 20;

function waitForReceiver<T>(callback: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(callback, { timeout: RECEIVER_WAIT_BUDGET_MS });
}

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

async function withTempRoot<T>(prefix: string, run: (root: string) => Promise<T>): Promise<T> {
  const root = await createTrackedTempDir(prefix);
  try {
    return await run(root);
  } finally {
    await cleanupTempDir(root);
  }
}

class ReceiverFaultFs extends NodeFileSystem {
  requestFileSyncFailures = 0;
  requestParentSyncFailures = 0;
  /** 测试控制的故障门：为 true 时持续失败，测试显式放行。 */
  holdRequestFileSync = false;
  holdRequestParentSync = false;
  ackFileSyncFailures = 0;
  ackParentSyncFailures = 0;
  ackWriteFailures = 0;
  requestFileSyncs = 0;
  requestParentSyncs = 0;
  ackFileSyncs = 0;
  ackParentSyncs = 0;
  ackReads = 0;

  override syncSync(recordPath: string): void {
    if (recordPath.includes('/stop-requests/') && recordPath.endsWith('.json')) {
      this.requestFileSyncs += 1;
      if (this.holdRequestFileSync) throw new Error('injected request file sync failure (held)');
      if (this.requestFileSyncFailures > 0) {
        this.requestFileSyncFailures -= 1;
        throw new Error('injected request file sync failure');
      }
    } else if (recordPath.endsWith('/stop-requests')) {
      this.requestParentSyncs += 1;
      if (this.holdRequestParentSync) throw new Error('injected request parent sync failure (held)');
      if (this.requestParentSyncFailures > 0) {
        this.requestParentSyncFailures -= 1;
        throw new Error('injected request parent sync failure');
      }
    } else if (recordPath.includes('/stop-acknowledgements/') && recordPath.endsWith('.json')) {
      this.ackFileSyncs += 1;
      if (this.ackFileSyncFailures > 0) {
        this.ackFileSyncFailures -= 1;
        throw new Error('injected ack file sync failure');
      }
    } else if (recordPath.endsWith('/stop-acknowledgements')) {
      this.ackParentSyncs += 1;
      if (this.ackParentSyncFailures > 0) {
        this.ackParentSyncFailures -= 1;
        throw new Error('injected ack parent sync failure');
      }
    }
    super.syncSync(recordPath);
  }

  override async writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    if (recordPath.includes('/stop-acknowledgements/.') && this.ackWriteFailures > 0) {
      this.ackWriteFailures -= 1;
      throw new Error('injected ack staging write failure');
    }
    return super.writeAtomic(recordPath, content);
  }

  override async read(recordPath: string): Promise<string> {
    if (recordPath.includes('/stop-acknowledgements/')) this.ackReads += 1;
    return super.read(recordPath);
  }
}

function silentWatcher(): WatcherFactory {
  return (absolutePath, _callback) => ({
    close: async () => {},
    isActive: () => true,
    getPath: () => absolutePath,
  });
}

async function withFixture<T>(tag: string, options: {
  createWatcher?: WatcherFactory;
  driver?: SubagentExecutionDriver;
  fs?: FileSystem;
  fsFactory?: (root: string) => FileSystem;
  requesterFs?: FileSystem;
  requesterFsFactory?: (root: string) => FileSystem;
  boundAccess?: ReturnType<typeof makeTestAgentAccess>;
  inputAccess?: ReturnType<typeof makeTestAgentAccess>;
  stopRequestRecheckMs?: number;
} = {}, run: (fixture: {
  fs: FileSystem;
  access: ReturnType<typeof makeTestAgentAccess>;
  runner: ReturnType<typeof createSubagentExecutionRunner>;
  requester: ReturnType<typeof createSubagentRunner>;
  runId: string;
  resultDir: string;
  ref: Awaited<ReturnType<ReturnType<typeof createSubagentExecutionRunner>['start']>>;
  completion: ReturnType<typeof deferred<{ content: string }>>;
  signals: AbortSignal[];
  startAttempt: ReturnType<typeof vi.fn>;
}) => Promise<T>): Promise<T> {
  return withTempRoot(`chestnut-stop-receiver-${tag}-`, async root => {
    const fs = options.fs ?? options.fsFactory?.(root) ?? new NodeFileSystem({ baseDir: root });
    const requesterFs = options.requesterFs ?? options.requesterFsFactory?.(root) ?? new NodeFileSystem({ baseDir: root });
    const access = options.boundAccess ?? makeTestAgentAccess();
    const inputAccess = options.inputAccess ?? access;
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
      stopRequestRecheckMs: options.stopRequestRecheckMs ?? TEST_STOP_REQUEST_RECHECK_MS,
      ...(options.createWatcher !== undefined ? { createWatcher: options.createWatcher } : {}),
    });
    const requester = createSubagentRunner({ fs: requesterFs, boundAccess: inputAccess, process: testProcessCapability() });
    const runId = `run-${tag}`;
    const resultDir = `results/${tag}`;
    const ref = await runner.start({ runId, resultDir, input: prepared(inputAccess) });
    try {
      return await run({ fs, access, runner, requester, runId, resultDir, ref, completion, signals, startAttempt });
    } finally {
      completion.resolve({ content: 'test cleanup' });
      await ref.completion.catch(() => { /* silent: test cleanup before temp dir removal */ });
    }
  });
}

function requestFor(ref: { identity: { runId: string; resultDir: string; attemptId: string } }, requestId = randomUUID()) {
  return { identity: ref.identity, requestId, reason: { type: 'caller_requested' } as never };
}

describe.concurrent('Phase 2302 Step C original-owner stop receiver', () => {
  it('retains the production default stop request recheck cadence', () => {
    expect(STOP_REQUEST_RECHECK_MS).toBe(1_000);
  });

  it('P08: applies the request and aborts, but never settles without a real outcome', async () => {
    await withFixture('p08', {}, async f => {
      await waitForReceiver(() => expect(f.startAttempt).toHaveBeenCalled());
      const requestId = randomUUID();
      const requested = await f.requester.requestStop(requestFor(f.ref, requestId));
      expect(requested.kind).toBe('requested');
      await waitForReceiver(() => expect(f.signals[0]?.aborted).toBe(true));
      const ackPath = path.join(f.resultDir, 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`);
      await waitForReceiver(async () => expect(await f.fs.exists(ackPath)).toBe(true));
      const ack = JSON.parse(await f.fs.read(ackPath));
      expect(ack).toMatchObject({ requestId, receipt: { accepted: true, state: 'stopping' } });
      expect((await f.ref.read()).outcome).toBeUndefined();

      f.completion.resolve({ content: 'actual-owner-result' });
      const outcome = await f.ref.completion;
      expect(outcome).toMatchObject({ kind: 'interrupted', content: 'actual-owner-result' });
      await waitForReceiver(async () => {
        expect((await f.requester.queryStop({ identity: f.ref.identity, requestId })).kind).toBe('settled');
      });
    });
  });

  it('P09: a request landed before the receiver starts is found by the initial scan', async () => {
    await withTempRoot('chestnut-stop-receiver-p09-', async root => {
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
        stopRequestRecheckMs: TEST_STOP_REQUEST_RECHECK_MS,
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
      try {
        // Hold the initial scan before it lists the request directory.
        await listEntered.promise;
        const requestId = randomUUID();
        expect((await requester.requestStop(requestFor(ref, requestId))).kind).toBe('requested');
        releaseList.resolve();
        await waitForReceiver(() => expect(signals[0]?.aborted).toBe(true));
        await waitForReceiver(async () => {
          expect(await fs.exists(path.join('results/p09', 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`))).toBe(true);
        });
        completion.resolve({ content: 'settled later' });
        await ref.completion;
      } finally {
        releaseList.resolve();
        completion.resolve({ content: 'test cleanup' });
        await ref.completion.catch(() => { /* silent: test cleanup */ });
      }
    });
  });

  it('P09: a bad request file is retained while a good request is acknowledged', async () => {
    await withFixture('p09-bad', {}, async f => {
      await waitForReceiver(() => expect(f.startAttempt).toHaveBeenCalled());
      const badPath = path.join(f.resultDir, 'execution/attempts/1/stop-requests/bad-name.json');
      await f.fs.ensureDir(path.dirname(badPath));
      await f.fs.writeAtomic(badPath, '{not-json');
      const requestId = randomUUID();
      await f.requester.requestStop(requestFor(f.ref, requestId));
      await waitForReceiver(async () => {
        expect(await f.fs.exists(path.join(f.resultDir, 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`))).toBe(true);
      });
      expect(await f.fs.read(badPath)).toBe('{not-json');
      f.completion.resolve({ content: 'done' });
      await f.ref.completion;
    });
  });

  it('P10: a failed acknowledgement confirmation retries the same request without a second local stop', async () => {
    await withTempRoot('chestnut-stop-receiver-p10-', async root => {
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
        stopRequestRecheckMs: TEST_STOP_REQUEST_RECHECK_MS,
        driver: {
          inspectInput: allowed,
          createAttempt: () => ({ completion: completion.promise, close: () => {} }),
        },
      });
      const requester = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
      const ref = await runner.start({ runId: 'run-p10', resultDir: 'results/p10', input: prepared(access) });
      try {
        const requestId = randomUUID();
        expect((await requester.requestStop(requestFor(ref, requestId))).kind).toBe('requested');
        const ackPath = path.join('results/p10', 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`);
        await waitForReceiver(async () => expect(await fs.exists(ackPath)).toBe(true));
        const stops = await fs.list(path.join('results/p10', 'execution/attempts/1/stops'));
        expect(stops.filter(entry => entry.isFile)).toHaveLength(1);
        const request = JSON.parse(await fs.read(path.join('results/p10', 'execution/attempts/1/stop-requests', `${requestId}.json`)));
        expect(request.requestId).toBe(requestId);
        completion.resolve({ content: 'settled after ack retry' });
        const outcome = await ref.completion;
        expect(outcome.kind).toBe('interrupted');
      } finally {
        completion.resolve({ content: 'test cleanup' });
        await ref.completion.catch(() => { /* silent: test cleanup */ });
      }
    });
  });

  it('P18: a receiver close failure is degraded evidence and never replaces the real outcome', async () => {
    await withFixture('p18', { createWatcher: failingCloseWatcher() }, async f => {
      await waitForReceiver(() => expect(f.startAttempt).toHaveBeenCalled());
      await f.requester.requestStop(requestFor(f.ref));
      await waitForReceiver(() => expect(f.signals[0]?.aborted).toBe(true));
      f.completion.resolve({ content: 'original body survives close failure' });
      const outcome = await f.ref.completion;
      expect(outcome).toMatchObject({ kind: 'interrupted', content: 'original body survives close failure' });
      expect(outcome.degraded).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: 'artifact', artifact: 'stop-request-receiver' }),
      ]));
    });
  });

  it('P11: a dead or unknown owner never gets a receiver, a new claim, or an outcome', async () => {
    await withTempRoot('chestnut-stop-receiver-p11-', async root => {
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
  });

  it('P09: watcher error is observable and a later scan still consumes the request', async () => {
    await withTempRoot('chestnut-stop-receiver-p09-watch-', async root => {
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
        stopRequestRecheckMs: TEST_STOP_REQUEST_RECHECK_MS,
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
      try {
        triggerWatcherError?.();
        const requestId = randomUUID();
        await requester.requestStop(requestFor(ref, requestId));
        // The watcher add event is deliberately absent: the named test recheck cadence
        // must still scan and consume the request.
        await waitForReceiver(() => expect(signals[0]?.aborted).toBe(true));
        completion.resolve({ content: 'retry scan consumed the request' });
        expect((await ref.completion).kind).toBe('interrupted');
      } finally {
        completion.resolve({ content: 'test cleanup' });
        await ref.completion.catch(() => { /* silent: test cleanup */ });
      }
    });
  });

  it('R3-01/R3-02: request file or parent confirm failure keeps the signal clear until retry', async () => {
    for (const target of ['file', 'parent'] as const) {
      await withFixture(`r3-${target}`, {
        fsFactory: root => {
          const fs = new ReceiverFaultFs({ baseDir: root });
          if (target === 'file') fs.holdRequestFileSync = true;
          else fs.holdRequestParentSync = true;
          return fs;
        },
      }, async f => {
        await waitForReceiver(() => expect(f.startAttempt).toHaveBeenCalled());
        const ownerFs = f.fs as ReceiverFaultFs;
        const requestId = randomUUID();
        const requested = await f.requester.requestStop(requestFor(f.ref, requestId));
        expect(requested.kind, target).toBe('requested');
        await waitForReceiver(() => expect(target === 'file' ? ownerFs.requestFileSyncs : ownerFs.requestParentSyncs)
          .toBeGreaterThan(0));
        // 故障门仍关着：确认失败期间信号必须保持清除（确定性观察点）。
        expect(f.signals[0]?.aborted, target).toBe(false);
        // 显式放行，接收方按既有重试节奏完成确认并 abort。
        if (target === 'file') ownerFs.holdRequestFileSync = false;
        else ownerFs.holdRequestParentSync = false;
        await waitForReceiver(() => expect(f.signals[0]?.aborted).toBe(true));
        f.completion.resolve({ content: `${target} confirmed once` });
        await f.ref.completion;
      });
    }
  });

  it('R3-03: a publisher-only confirm failure still allows the receiver to confirm and abort once', async () => {
    await withFixture('r3-03', {
      requesterFsFactory: root => {
        const fs = new ReceiverFaultFs({ baseDir: root });
        fs.requestFileSyncFailures = 1;
        return fs;
      },
    }, async f => {
      await waitForReceiver(() => expect(f.startAttempt).toHaveBeenCalled());
      const requestId = randomUUID();
      const requested = await f.requester.requestStop(requestFor(f.ref, requestId));
      expect(requested.kind).toBe('unknown');
      await waitForReceiver(() => expect(f.signals[0]?.aborted).toBe(true));
      expect(f.signals[0]?.aborted).toBe(true);
      f.completion.resolve({ content: 'receiver confirmed' });
      await f.ref.completion;
    });
  });

  it('R3-04: ack write/confirm failure only replays the original receipt and never the local stop', async () => {
    for (const fault of ['write', 'parent'] as const) {
      await withFixture(`r3-04-${fault}`, {
        fsFactory: root => {
          const fs = new ReceiverFaultFs({ baseDir: root });
          if (fault === 'write') fs.ackWriteFailures = 1;
          else fs.ackParentSyncFailures = 1;
          return fs;
        },
      }, async f => {
        await waitForReceiver(() => expect(f.startAttempt).toHaveBeenCalled());
        const stopSpy = vi.spyOn(f.ref, 'requestStop');
        const requestId = randomUUID();
        await f.requester.requestStop(requestFor(f.ref, requestId));
        const ackPath = path.join(f.resultDir, 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`);
        await waitForReceiver(async () => expect(await f.fs.exists(ackPath)).toBe(true));
        const original = await f.fs.read(ackPath);
        const ownerFs = f.fs as ReceiverFaultFs;
        await waitForReceiver(() => expect(fault === 'parent' ? ownerFs.ackParentSyncs : ownerFs.ackFileSyncs)
          .toBeGreaterThanOrEqual(1));
        f.completion.resolve({ content: 'ack replay done' });
        await f.ref.completion;
        expect(stopSpy, fault).toHaveBeenCalledTimes(1);
        expect(await f.fs.read(ackPath), fault).toBe(original);
      });
    }
  });

  it('R3-05/R3-06: bad request is retained, and a silent watcher still falls back to scanning', async () => {
    await withFixture('r3-05', { createWatcher: silentWatcher() }, async f => {
      await waitForReceiver(() => expect(f.startAttempt).toHaveBeenCalled());
      const badPath = path.join(f.resultDir, 'execution/attempts/1/stop-requests/bad-name.json');
      await f.fs.ensureDir(path.dirname(badPath));
      await f.fs.writeAtomic(badPath, '{not-json');
      const requestId = randomUUID();
      await f.requester.requestStop(requestFor(f.ref, requestId));
      await waitForReceiver(() => expect(f.signals[0]?.aborted).toBe(true));
      expect(await f.fs.read(badPath)).toBe('{not-json');
      f.completion.resolve({ content: 'fallback scan consumed valid request' });
      await f.ref.completion;
    });
  });

  it('R3-07: close during ensureDir barrier prevents a late watcher and late abort', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    class BlockingEnsureDirFs extends NodeFileSystem {
      private blocked = false;
      override async ensureDir(recordPath: string): Promise<void> {
        if (!this.blocked && recordPath.endsWith('/stop-requests')) {
          this.blocked = true;
          entered.resolve();
          await release.promise;
        }
        return super.ensureDir(recordPath);
      }
    }
    let watcherCreated = 0;
    await withFixture('r3-07', {
      fsFactory: root => new BlockingEnsureDirFs({ baseDir: root }),
      createWatcher: absolutePath => {
        watcherCreated += 1;
        return { close: async () => {}, isActive: () => true, getPath: () => absolutePath };
      },
    }, async f => {
      try {
        await entered.promise;
        f.completion.resolve({ content: 'closed at ensureDir barrier' });
        await new Promise<void>(resolve => setImmediate(resolve));
        release.resolve();
        const outcome = await f.ref.completion;
        expect(outcome.content).toBe('closed at ensureDir barrier');
        expect(watcherCreated).toBe(0);
        expect(f.signals[0]?.aborted).toBe(false);
      } finally {
        release.resolve();
      }
    });
  });
});
