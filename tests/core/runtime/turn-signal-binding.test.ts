/** Phase 2476 Step J: one caller signal is bound to one Runtime execution. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Runtime } from '../../../src/core/runtime/index.js';
import type { RuntimeTurnSignal } from '../../../src/core/runtime/index.js';
import type {
  LLMCallOptions,
  LLMOrchestrator,
  LLMStreamChunk,
} from '../../../src/foundation/llm-orchestrator/index.js';
import type { IToolExecutor } from '../../../src/foundation/tools/index.js';
import { makeRuntimeDeps } from '../../helpers/runtime-deps.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { createMockLLMConfig } from '../_runtime-test-helpers.js';

type StreamImplementation = (options: LLMCallOptions) => AsyncIterableIterator<LLMStreamChunk>;

async function* textStream(): AsyncIterableIterator<LLMStreamChunk> {
  yield { type: 'text_delta', delta: 'ok' };
  yield { type: 'done', stopReason: 'end_turn' };
}

async function* toolStream(): AsyncIterableIterator<LLMStreamChunk> {
  yield { type: 'tool_use_start', toolUse: { id: 'tool-1', name: 'noop', partialInput: '' } };
  yield { type: 'tool_use_delta', toolUse: { id: '', name: '', partialInput: '{}' } };
  yield { type: 'done', stopReason: 'tool_use' };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function binding(controller: AbortController, recheck: () => void): RuntimeTurnSignal {
  return { signal: controller.signal, recheck };
}

describe('Runtime turn signal binding (Phase 2476 Step J)', () => {
  let root: string;
  let clawDir: string;
  const runtimes: Runtime[] = [];

  beforeEach(async () => {
    root = await createTrackedTempDir('runtime-turn-signal-');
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

  async function harness(streamImplementation: StreamImplementation, toolExecutor?: IToolExecutor) {
    const originalDeps = await makeRuntimeDeps({
      clawId: 'signal-claw', clawDir, fsFactory: createNoFsyncFileSystem,
    });
    const deps = toolExecutor ? { ...originalDeps, toolExecutor } : originalDeps;
    const runtime = new Runtime({
      clawId: 'signal-claw', clawDir, llmConfig: createMockLLMConfig(),
      idleTimeoutMs: 0, maxSteps: 4, dependencies: deps,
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
    return { runtime, stream, sessionManager: (runtime as any).sessionManager };
  }

  function listenerSpies(controller: AbortController) {
    return {
      add: vi.spyOn(controller.signal, 'addEventListener'),
      remove: vi.spyOn(controller.signal, 'removeEventListener'),
    };
  }

  function expectListenerRemoved(spies: ReturnType<typeof listenerSpies>) {
    expect(spies.add).toHaveBeenCalledTimes(1);
    expect(spies.remove).toHaveBeenCalledTimes(1);
    expect(spies.remove).toHaveBeenCalledWith('abort', spies.add.mock.calls[0]![1]);
  }

  it('pre-aborted signal follows StepAbortError settlement with zero provider calls', async () => {
    const h = await harness(() => textStream());
    const controller = new AbortController();
    const spies = listenerSpies(controller);
    controller.abort({ type: 'user' });
    const recheck = vi.fn();
    const commitTurn = vi.spyOn(h.sessionManager, 'commitTurn');

    const result = await h.runtime.processTurn(
      [{ role: 'user', content: 'hello' }], 'system', [], undefined, undefined, undefined,
      binding(controller, recheck),
    );

    expect(result).toMatchObject({ status: 'interrupted', cause: 'user_interrupt' });
    expect(h.stream).not.toHaveBeenCalled();
    expect(recheck).toHaveBeenCalled();
    expect(commitTurn).toHaveBeenCalledWith('user_interrupt');
    expectListenerRemoved(spies);
  });

  it('recheck at the model boundary wins even though onBeforeLLMCall is error-isolated', async () => {
    const h = await harness(() => textStream());
    const controller = new AbortController();
    const spies = listenerSpies(controller);
    let rechecks = 0;
    const recheck = vi.fn(() => {
      rechecks++;
      // setup=1, _runReact=2, onBeforeLLMCall=3. The guarded orchestrator entry
      // must recheck again and prevent the offline provider from being invoked.
      if (rechecks === 3) controller.abort({ type: 'user' });
    });

    const result = await h.runtime.processTurn(
      [{ role: 'user', content: 'hello' }], 'system', [], undefined, undefined, undefined,
      binding(controller, recheck),
    );

    expect(result).toMatchObject({ status: 'interrupted', cause: 'user_interrupt' });
    expect(rechecks).toBeGreaterThanOrEqual(4);
    expect(h.stream).not.toHaveBeenCalled();
    expectListenerRemoved(spies);
  });

  it('in-flight abort reaches the real StepExecutor chain and cleans the caller listener', async () => {
    const started = deferred<AbortSignal>();
    const h = await harness(options => (async function* () {
      const signal = options.signal!;
      started.resolve(signal);
      await new Promise<never>((_resolve, reject) => {
        const fail = () => reject(new Error('offline provider aborted'));
        if (signal.aborted) fail();
        else signal.addEventListener('abort', fail, { once: true });
      });
    })());
    const controller = new AbortController();
    const spies = listenerSpies(controller);
    const running = h.runtime.processTurn(
      [{ role: 'user', content: 'hello' }], 'system', [], undefined, undefined, undefined,
      binding(controller, vi.fn()),
    );
    const providerSignal = await started.promise;
    expect(providerSignal).not.toBe(controller.signal);
    expect(providerSignal.aborted).toBe(false);

    controller.abort({ type: 'user' });
    const result = await running;

    expect(result).toMatchObject({ status: 'interrupted', cause: 'user_interrupt' });
    expect(providerSignal.aborted).toBe(true);
    expect(providerSignal.reason).toEqual({ type: 'user' });
    expect(h.stream).toHaveBeenCalledTimes(1);
    expectListenerRemoved(spies);
  });

  it('recheck after the last step-complete await prevents the next model call', async () => {
    let toolFinished = false;
    const executor = {
      execute: vi.fn(async () => {
        toolFinished = true;
        return { success: true, content: 'done' };
      }),
      executeParallel: vi.fn(),
      validateArgs: vi.fn(),
    } as unknown as IToolExecutor;
    const h = await harness(() => toolStream(), executor);
    const controller = new AbortController();
    const spies = listenerSpies(controller);
    const recheck = vi.fn(() => {
      if (toolFinished && !controller.signal.aborted) controller.abort({ type: 'user' });
    });

    const result = await h.runtime.processTurn(
      [{ role: 'user', content: 'hello' }], 'system', [], undefined, undefined, undefined,
      binding(controller, recheck),
    );

    expect(result).toMatchObject({ status: 'interrupted', cause: 'user_interrupt' });
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(h.stream).toHaveBeenCalledTimes(1);
    expectListenerRemoved(spies);
  });

  it('terminal observer failure still removes the caller listener', async () => {
    const h = await harness(() => textStream());
    const controller = new AbortController();
    const spies = listenerSpies(controller);

    const result = await h.runtime.processTurn(
      [{ role: 'user', content: 'hello' }], 'system', [],
      { onTurnEnd: () => { throw new Error('observer failed'); } },
      undefined, undefined, binding(controller, vi.fn()),
    );

    expect(result.status).toBe('failed');
    expectListenerRemoved(spies);
  });

  it('an ordinary turn without the optional binding keeps its original success semantics', async () => {
    const h = await harness(() => textStream());

    const result = await h.runtime.processTurn([{ role: 'user', content: 'hello' }], 'system', []);

    expect(result).toEqual({ status: 'success' });
    expect(h.stream).toHaveBeenCalledTimes(1);
  });
});
