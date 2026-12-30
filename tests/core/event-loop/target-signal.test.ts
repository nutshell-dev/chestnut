/** Phase 2476 Step J: accepted target notification binds only to its executing turn. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { EventLoop } from '../../../src/core/event-loop/index.js';
import { Runtime } from '../../../src/core/runtime/index.js';
import {
  createInterruptTargetStore,
  DAEMON_INTERRUPTS_DIR,
  type InterruptTargetStore,
} from '../../../src/daemon/interrupt-target.js';
import type { InterruptTargets } from '../../../src/core/event-loop/types.js';
import type {
  LLMCallOptions,
  LLMOrchestrator,
  LLMStreamChunk,
} from '../../../src/foundation/llm-orchestrator/index.js';
import type { TraceId } from '../../../src/foundation/audit/index.js';
import { makeTraceId } from '../../../src/foundation/audit/index.js';
import { writeInboxAsync } from '../../../src/foundation/messaging/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { makeRuntimeDeps } from '../../helpers/runtime-deps.js';
import { createTestEventLoop } from '../../helpers/test-event-loop.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { createMockLLMConfig } from '../_runtime-test-helpers.js';

type StreamImplementation = (options: LLMCallOptions) => AsyncIterableIterator<LLMStreamChunk>;
let nextInput = 0;

async function* textStream(): AsyncIterableIterator<LLMStreamChunk> {
  yield { type: 'text_delta', delta: 'ok' };
  yield { type: 'done', stopReason: 'end_turn' };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('EventLoop target signal (Phase 2476 Step J)', () => {
  let root: string;
  let clawDir: string;
  const runtimes: Runtime[] = [];

  beforeEach(async () => {
    root = await createTrackedTempDir('event-loop-target-signal-');
    clawDir = path.join(root, 'claws', 'signal-claw');
    await fs.mkdir(clawDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const runtime of runtimes.splice(0).reverse()) {
      await runtime.stop().catch(() => { /* best-effort cleanup */ });
    }
    await cleanupTempDir(root);
  });

  async function harness(
    streamImplementation: StreamImplementation,
    options: { acceptBeforeExecution?: boolean } = {},
  ) {
    const deps = await makeRuntimeDeps({
      clawId: 'signal-claw', clawDir, fsFactory: createNoFsyncFileSystem,
    });
    await writeInboxAsync(deps.systemFs, '.', {
      id: `input-${++nextInput}`,
      type: 'user_chat', from: 'user', to: 'signal-claw', content: 'hello',
      priority: 'normal', timestamp: new Date().toISOString(),
    }, deps.auditWriter);
    const runtime = new Runtime({
      clawId: 'signal-claw', clawDir, llmConfig: createMockLLMConfig(),
      idleTimeoutMs: 0, dependencies: deps,
    });
    runtimes.push(runtime);
    await runtime.initialize();
    const stream = vi.fn(streamImplementation);
    (runtime as any).llm = {
      stream,
      call: vi.fn(),
      getProviderInfo: () => ({ name: 'offline', model: 'offline', isFallback: false }),
      getFailureDisposition: () => 'unknown',
      close: vi.fn(async () => {}),
    } as unknown as LLMOrchestrator;
    const store = createInterruptTargetStore({ fs: deps.systemFs, clawId: 'signal-claw' });
    let currentTarget: TraceId | undefined;
    let loop!: EventLoop;
    const targets: InterruptTargets = {
      ...store,
      open: async (target, selection) => {
        await store.open(target, selection);
        currentTarget = target;
        if (options.acceptBeforeExecution) {
          await store.submit(target);
          loop.signalInterrupt(target);
        }
      },
    };
    loop = createTestEventLoop({
      runtime, clawDir, clawId: 'signal-claw', interruptTargets: targets,
      fallbackTimeoutMs: 1,
      recoveryDelays: {
        interruptRecoveryDelayMs: 1, unknownErrorRecoveryDelayMs: 1,
        contextTrimRetryInitialDelayMs: 1, contextTrimRetryMaxDelayMs: 2,
      },
    });
    return { deps, runtime, store, targets, stream, loop, target: () => currentTarget! };
  }

  it('notification before Runtime setup still prevents every provider call', async () => {
    const h = await harness(() => textStream(), { acceptBeforeExecution: true });

    await expect(h.loop.run()).resolves.toBeUndefined();

    expect(h.stream).not.toHaveBeenCalled();
    expect(h.store.accepted(h.target())).toBe(true);
    expect(await h.store.pendingInputs()).toEqual([]);
  });

  it('accepted in-flight notification aborts immediately and repeated notices are idempotent', async () => {
    const started = deferred<AbortSignal>();
    const streamImplementation: StreamImplementation = options => (async function* () {
      const signal = options.signal!;
      started.resolve(signal);
      await new Promise<never>((_resolve, reject) => {
        const fail = () => reject(new Error('offline provider aborted'));
        if (signal.aborted) fail();
        else signal.addEventListener('abort', fail, { once: true });
      });
    })();
    const h = await harness(streamImplementation);
    const running = h.loop.run();
    const providerSignal = await started.promise;
    const aborted = vi.fn();
    providerSignal.addEventListener('abort', aborted, { once: true });

    expect(providerSignal.aborted).toBe(false);
    await h.store.submit(h.target());
    h.loop.signalInterrupt(h.target());
    h.loop.signalInterrupt(h.target());

    expect(providerSignal.aborted).toBe(true);
    expect(providerSignal.reason).toEqual({ type: 'user' });
    expect(aborted).toHaveBeenCalledTimes(1);
    await expect(running).resolves.toBeUndefined();
    expect(h.stream).toHaveBeenCalledTimes(1);
    expect(await h.store.pendingInputs()).toEqual([]);
  });

  it('late notice for A cannot abort B and each turn has a fresh controller', async () => {
    const secondStarted = deferred<AbortSignal>();
    const releaseSecond = deferred<void>();
    let calls = 0;
    const firstSignals: AbortSignal[] = [];
    const h = await harness(options => {
      const call = calls++;
      if (call === 0) {
        firstSignals.push(options.signal!);
        return textStream();
      }
      return (async function* () {
        secondStarted.resolve(options.signal!);
        await releaseSecond.promise;
        yield* textStream();
      })();
    });

    await h.loop.run();
    const targetA = h.target();
    const signalA = firstSignals[0]!;
    await writeInboxAsync(h.deps.systemFs, '.', {
      id: 'input-B', type: 'user_chat', from: 'user', to: 'signal-claw', content: 'next',
      priority: 'normal', timestamp: new Date().toISOString(),
    }, h.deps.auditWriter);
    const running = h.loop.run();
    const signalB = await secondStarted.promise;

    expect(signalB).not.toBe(signalA);
    await expect(h.store.submit(targetA)).resolves.toMatchObject({ decision: 'ended' });
    h.loop.signalInterrupt(targetA);
    h.loop.signalInterrupt(targetA);
    expect(signalA.aborted).toBe(false);
    expect(signalB.aborted).toBe(false);

    releaseSecond.resolve();
    await expect(running).resolves.toBeUndefined();
    expect(signalB.aborted).toBe(false);
    expect(h.stream).toHaveBeenCalledTimes(2);
  });
});

describe('InterruptTargetStore.accepted (Phase 2476 Step J)', () => {
  let root: string;
  let agentFs: FileSystem;

  beforeEach(async () => {
    root = await createTrackedTempDir('interrupt-target-accepted-');
    agentFs = createNoFsyncFileSystem(root);
  });

  afterEach(async () => {
    await cleanupTempDir(root);
  });

  it('recognizes hot and archived stop, and fails closed with a warning on read errors', async () => {
    const target = makeTraceId('00000000000000a1');
    const store = createInterruptTargetStore({ fs: agentFs, clawId: 'motion' });
    await store.open(target, 'v1:A');
    expect(store.accepted(target)).toBe(false);
    await store.submit(target);
    expect(store.accepted(target)).toBe(true);

    await agentFs.moveDirAtomic(
      path.join(DAEMON_INTERRUPTS_DIR, `stop-${target}`),
      path.join(DAEMON_INTERRUPTS_DIR, 'archive', `stop-${target}`),
    );
    expect(store.accepted(target)).toBe(true);

    const warnings = vi.fn();
    const broken = new Proxy(agentFs, {
      get(object, property) {
        if (property === 'statSync') {
          return (relative: string, options?: { followSymlinks?: boolean }) => {
            if (relative === path.join(DAEMON_INTERRUPTS_DIR, 'archive', `stop-${target}`)) {
              throw Object.assign(new Error('injected sync read failure'), { code: 'EIO' });
            }
            return object.statSync(relative, options);
          };
        }
        const value = Reflect.get(object, property, object) as unknown;
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
    const unreadable: InterruptTargetStore = createInterruptTargetStore({
      fs: broken, clawId: 'motion', onWarning: warnings,
    });
    expect(unreadable.accepted(target)).toBe(false);
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(store.accepted(target)).toBe(true);
  });
});
