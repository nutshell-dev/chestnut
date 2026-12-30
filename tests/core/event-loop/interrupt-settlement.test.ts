/** Phase 2476 Step I: accepted-target settlement and ordinary scheduling isolation. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { EventLoop, type InterruptTargets } from '../../../src/core/event-loop/index.js';
import type { EventLoopRuntime, EventLoopTurnStateSink } from '../../../src/core/event-loop/types.js';
import { freezeInterruptSelection } from '../../../src/core/event-loop/interrupt-settlement.js';
import { createInterruptTargetStore } from '../../../src/daemon/interrupt-target.js';
import type {
  FormattedInboxBatch,
  RuntimeTurnCallbacks,
  TurnResult,
} from '../../../src/core/runtime/index.js';
import { Runtime } from '../../../src/core/runtime/index.js';
import type { AuditLog, TraceId } from '../../../src/foundation/audit/index.js';
import type { Message } from '../../../src/foundation/dialog-store/index.js';
import type { InboxHandle, InboxMessage } from '../../../src/foundation/messaging/index.js';
import { writeInboxAsync } from '../../../src/foundation/messaging/index.js';
import type { StreamEvent } from '../../../src/foundation/stream/index.js';
import { LLMRecoveryWaitRequiredError } from '../../../src/foundation/llm-orchestrator/index.js';
import { createTurnTracker } from '../../../src/viewport/chat-viewport-turn-tracker.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { makeRuntimeDeps } from '../../helpers/runtime-deps.js';
import { createTestEventLoop } from '../../helpers/test-event-loop.js';
import { createMockLLMConfig } from '../_runtime-test-helpers.js';

function inbox(id: string, to = 'motion'): InboxMessage {
  return {
    id,
    type: 'user_chat',
    from: 'user',
    to,
    content: `body-${id}`,
    priority: 'normal',
    timestamp: '2026-01-01T00:00:00.000Z',
  };
}

function dialog(id: string): Message {
  return { role: 'user', content: `body-${id}`, origin: 'user', inboxId: id };
}

function formatted(entry: { message: InboxMessage; handle: InboxHandle }): FormattedInboxBatch {
  return {
    injected: [dialog(entry.message.id)],
    sources: [{ text: entry.message.content, type: entry.message.type, id: entry.message.id }],
    count: 1,
    infos: [entry.message],
    selected: [entry],
    deferred: [],
    oversizedAlone: false,
  };
}

function mockTargets(decision: () => Promise<'ended' | 'accepted' | 'unknown'>): InterruptTargets {
  return {
    open: vi.fn(async () => {}),
    accepted: vi.fn(() => false),
    close: vi.fn(decision),
    pendingInputs: vi.fn(async () => []),
    inputsDone: vi.fn(async () => {}),
  };
}

describe('EventLoop interrupt settlement decisions (Phase 2476 Step I)', () => {
  let agentDir: string;

  beforeEach(async () => {
    agentDir = await createTrackedTempDir('event-loop-interrupt-settlement-');
    await fs.mkdir(path.join(agentDir, 'inbox', 'pending'), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(agentDir);
  });

  function harness(
    targets: InterruptTargets,
    options: {
      order?: string[];
      outcome?: 'success' | 'throw' | 'recovery_wait';
      withStream?: boolean;
      interruptRecoveryDelayMs?: number;
      onProcessTurn?: () => void;
      onStreamEvent?: (event: StreamEvent) => void;
      turnState?: EventLoopTurnStateSink;
    } = {},
  ) {
    const message = inbox('A');
    const handle = 'handle-A' as InboxHandle;
    const entry = { message, handle };
    const batch = formatted(entry);
    let prepareCalls = 0;
    const processTurn = vi.fn(async (
      _messages: Message[],
      _prompt: string,
      _tools: unknown[],
      _callbacks?: RuntimeTurnCallbacks,
    ): Promise<TurnResult> => {
      options.order?.push('process');
      options.onProcessTurn?.();
      if (options.outcome === 'throw') throw new Error('provider failed after stop');
      if (options.outcome === 'recovery_wait') {
        throw new LLMRecoveryWaitRequiredError({ kind: 'on_change', revision: 1 }, false);
      }
      return { status: 'success' };
    });
    const ensureInterruptedInputs = vi.fn(async (inputs: readonly Message[]) =>
      inputs.map(input => ({ id: input.inboxId!, state: 'present' as const })));
    const ackInterruptedInput = vi.fn(async () => {});
    const ackHandles = vi.fn(async () => { options.order?.push('ordinary-ack'); });
    const nackHandles = vi.fn(async () => {});
    const runtime = {
      abort: vi.fn(),
      prepareInbox: vi.fn(async () => ({ entries: prepareCalls++ === 0 ? [entry] : [] })),
      formatPreparedInbox: vi.fn(async () => batch),
      deferHandles: vi.fn(async () => []),
      getSystemPrompt: vi.fn(async () => 'system'),
      getToolsForLLM: vi.fn(() => []),
      getMessages: vi.fn(async () => []),
      proactiveTrimIfNeeded: vi.fn(async (messages: Message[]) => messages),
      processTurn,
      ackHandles,
      nackHandles,
      ensureInterruptedInputs,
      ackInterruptedInput,
      peekPendingInterruptControlIds: vi.fn(async () => []),
      reactiveTrim: vi.fn(),
      getLLMFailureDisposition: vi.fn(() => 'unknown'),
      computeTurnRequestFingerprint: vi.fn(async () => 'fingerprint'),
      peekPendingTurnFacts: vi.fn(async () => ({ addressed: [message], controls: [] })),
      peekPendingInterventionFacts: vi.fn(async () => ({ userIds: [] })),
      consumePendingControls: vi.fn(async () => ({ consumed: 0 })),
      getCurrentTraceId: vi.fn(() => undefined),
    } as unknown as EventLoopRuntime;
    const streamWriter = options.withStream
      ? {
          write: (event: StreamEvent) => {
            if (event.type === 'turn_start') options.order?.push('turn_start');
            options.onStreamEvent?.(event);
          },
        }
      : undefined;
    const audit: AuditLog = { write: vi.fn() };
    const loop = new EventLoop({
      runtime,
      interruptTargets: targets,
      fsFactory: baseDir => new NodeFileSystem({ baseDir }),
      agentDir,
      clawId: 'motion',
      audit,
      inbox: { clawRoot: agentDir, fallbackTimeoutMs: 1 },
      recoveryDelays: {
        interruptRecoveryDelayMs: options.interruptRecoveryDelayMs ?? 1,
        unknownErrorRecoveryDelayMs: 1,
      },
      ...(streamWriter ? { streamWriter: streamWriter as never } : {}),
      ...(options.turnState ? { turnState: options.turnState } : {}),
    });
    return {
      loop,
      runtime,
      processTurn,
      ensureInterruptedInputs,
      ackInterruptedInput,
      ackHandles,
      nackHandles,
      audit,
    };
  }

  async function expectBoundedShutdown(run: Promise<void>): Promise<void> {
    // Value derive: resolved in-memory mocks need no I/O; 50 × 10ms scheduler quanta = 500ms CI slack.
    const INTERRUPT_SETTLEMENT_SHUTDOWN_TIMEOUT_MS = 500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('interrupt settlement shutdown did not finish')),
        INTERRUPT_SETTLEMENT_SHUTDOWN_TIMEOUT_MS,
      );
    });
    try {
      await expect(Promise.race([run, timeout])).resolves.toBeUndefined();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  it('opens before turn_start; ended preserves ordinary success disposition after close', async () => {
    const order: string[] = [];
    let targets!: InterruptTargets;
    targets = {
      open: vi.fn(async () => { order.push('open'); }),
      accepted: vi.fn(() => false),
      close: vi.fn(async () => { order.push('close'); return 'ended' as const; }),
      pendingInputs: vi.fn(async () => []),
      inputsDone: vi.fn(async () => {}),
    };
    const h = harness(targets, { order, withStream: true });

    await h.loop.run();

    expect(order).toEqual(['open', 'turn_start', 'process', 'close', 'ordinary-ack']);
    expect(h.ackHandles).toHaveBeenCalledTimes(1);
    expect(h.ackInterruptedInput).not.toHaveBeenCalled();
    expect(h.ensureInterruptedInputs).not.toHaveBeenCalled();
  });

  it('unknown close retains the original success; accepted settles only selected handles once', async () => {
    let closeCalls = 0;
    const targets = mockTargets(async () => ++closeCalls === 1 ? 'unknown' : 'accepted');
    const h = harness(targets);

    await h.loop.run();

    expect(h.processTurn).toHaveBeenCalledTimes(1);
    expect(targets.close).toHaveBeenCalledTimes(2);
    expect(h.ensureInterruptedInputs).toHaveBeenCalledTimes(1);
    expect(h.ackInterruptedInput).toHaveBeenCalledTimes(1);
    expect(targets.inputsDone).toHaveBeenCalledTimes(1);
    expect(h.ackHandles).not.toHaveBeenCalled();
    expect(h.nackHandles).not.toHaveBeenCalled();
    const selection = JSON.parse(vi.mocked(targets.open).mock.calls[0][1]) as {
      items: Array<{ input: Message }>;
    };
    expect(selection.items.map(item => item.input.inboxId)).toEqual(['A']);
  });

  it('an accepted late provider failure is recorded but cannot requeue or rerun the turn', async () => {
    const targets = mockTargets(async () => 'accepted');
    const h = harness(targets, { outcome: 'throw' });

    await expect(h.loop.run()).resolves.toBeUndefined();

    expect(h.processTurn).toHaveBeenCalledTimes(1);
    expect(h.ackInterruptedInput).toHaveBeenCalledTimes(1);
    expect(h.nackHandles).not.toHaveBeenCalled();
    expect(h.ackHandles).not.toHaveBeenCalled();
  });

  it('permanent unknown close aborts its retry wait without ordinary disposition', async () => {
    const targets = mockTargets(async () => 'unknown');
    const h = harness(targets, { interruptRecoveryDelayMs: 60_000 });
    const running = h.loop.run();
    await vi.waitFor(() => expect(targets.close).toHaveBeenCalledTimes(1));

    h.loop.abort();
    await expectBoundedShutdown(running);

    expect(targets.close).toHaveBeenCalledTimes(1);
    expect(h.ackHandles).not.toHaveBeenCalled();
    expect(h.nackHandles).not.toHaveBeenCalled();
    expect(h.ensureInterruptedInputs).not.toHaveBeenCalled();
  });

  it('permanent interrupted-input ack failure aborts settlement and retains recovery ownership', async () => {
    const targets = mockTargets(async () => 'accepted');
    const h = harness(targets, { interruptRecoveryDelayMs: 60_000 });
    h.ackInterruptedInput.mockRejectedValue(new Error('permanent ack failure'));
    const running = h.loop.run();
    await vi.waitFor(() => expect(h.ackInterruptedInput).toHaveBeenCalledTimes(1));

    h.loop.abort();
    await expectBoundedShutdown(running);

    expect(h.ackInterruptedInput).toHaveBeenCalledTimes(1);
    expect(targets.inputsDone).not.toHaveBeenCalled();
    expect(h.ackHandles).not.toHaveBeenCalled();
    expect(h.nackHandles).not.toHaveBeenCalled();
  });

  it('accepted stop with a terminal-less recovery exception publishes one traced interrupt and returns UI idle', async () => {
    const targets = mockTargets(async () => 'accepted');
    const streamEvents: StreamEvent[] = [];
    const mainUI = {
      enterPhase: vi.fn(),
      flushThinking: vi.fn(),
      flushStreaming: vi.fn(),
      flushStreamingNormal: vi.fn(),
      clearPreview: vi.fn(),
      appendToBuffer: vi.fn(),
    };
    const tracker = createTurnTracker({ mainUI, INTERRUPT_CLEANUP_TIMEOUT_MS: 60_000 });
    const turnState: EventLoopTurnStateSink = {
      turnStart: vi.fn(),
      turnEnd: vi.fn(),
      turnInterrupted: vi.fn(),
      turnError: vi.fn(),
      turnFinish: vi.fn(),
    };
    const h = harness(targets, {
      outcome: 'recovery_wait',
      withStream: true,
      turnState,
      onProcessTurn: () => {
        const request = tracker.requestInterrupt('esc');
        expect(request).not.toBeNull();
        if (request) tracker.resolveInterrupt(request, 'accepted');
        expect(tracker.isActive()).toBe(true);
      },
      onStreamEvent: event => {
        streamEvents.push(event);
        const traceId = typeof event.trace_id === 'string' ? event.trace_id : undefined;
        if (event.type === 'turn_start') tracker.begin(traceId);
        if (event.type === 'turn_interrupted') tracker.interrupted(traceId);
      },
    });

    try {
      await h.loop.run();

      expect(streamEvents.map(event => event.type)).toEqual(['turn_start', 'turn_interrupted']);
      const startedTrace = streamEvents[0].trace_id;
      expect(startedTrace).toMatch(/^[0-9a-f]{16}$/);
      expect(streamEvents[1]).toMatchObject({
        type: 'turn_interrupted',
        cause: 'user_interrupt',
        trace_id: startedTrace,
      });
      expect(tracker.isActive()).toBe(false);
      expect(mainUI.enterPhase).toHaveBeenLastCalledWith('idle');
      expect(turnState.turnStart).toHaveBeenCalledExactlyOnceWith(startedTrace);
      expect(turnState.turnInterrupted).toHaveBeenCalledTimes(1);
      expect(turnState.turnFinish).toHaveBeenCalledTimes(1);
      expect(h.ackInterruptedInput).toHaveBeenCalledTimes(1);
      expect(h.ackHandles).not.toHaveBeenCalled();
      expect(h.nackHandles).not.toHaveBeenCalled();
    } finally {
      tracker.destroy();
    }
  });

  it('isolates and audits a failed fallback terminal without entering ordinary disposition', async () => {
    const targets = mockTargets(async () => 'accepted');
    const turnState: EventLoopTurnStateSink = {
      turnStart: vi.fn(),
      turnEnd: vi.fn(),
      turnInterrupted: vi.fn(),
      turnError: vi.fn(),
      turnFinish: vi.fn(),
    };
    const h = harness(targets, {
      outcome: 'recovery_wait',
      withStream: true,
      turnState,
      onStreamEvent: event => {
        if (event.type === 'turn_interrupted') throw new Error('terminal stream failed');
      },
    });

    await expect(h.loop.run()).resolves.toBeUndefined();

    expect(turnState.turnInterrupted).toHaveBeenCalledTimes(1);
    expect(h.audit.write).toHaveBeenCalledWith(
      'eventloop_fatal',
      'context=interrupt_terminal_fallback',
      expect.stringMatching(/^trace_id=[0-9a-f]{16}$/),
      'error=terminal stream failed',
    );
    expect(h.ackInterruptedInput).toHaveBeenCalledTimes(1);
    expect(h.ackHandles).not.toHaveBeenCalled();
    expect(h.nackHandles).not.toHaveBeenCalled();
  });
});

class RecoveryRuntime extends Runtime {
  readonly requests: string[][] = [];

  protected override async _runReact(messages: Message[]): Promise<void> {
    this.requests.push(messages.map(message => message.inboxId).filter((id): id is string => !!id));
  }
}

describe('real Runtime/Messaging interrupted recovery (Phase 2476 Step I)', () => {
  let root: string;
  let clawDir: string;
  const runtimes: Runtime[] = [];

  beforeEach(async () => {
    root = await createTrackedTempDir('real-interrupt-settlement-');
    clawDir = path.join(root, 'claws', 'recovery-claw');
    await fs.mkdir(clawDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const runtime of runtimes.splice(0).reverse()) {
      await runtime.stop().catch(() => { /* best-effort cleanup */ });
    }
    await cleanupTempDir(root);
  });

  async function realHarness(ids: string[]) {
    const deps = await makeRuntimeDeps({
      clawId: 'recovery-claw',
      clawDir,
      fsFactory: createNoFsyncFileSystem,
    });
    for (const id of ids) {
      await writeInboxAsync(deps.systemFs, '.', inbox(id, 'recovery-claw'), deps.auditWriter);
    }
    const runtime = new RecoveryRuntime({
      clawId: 'recovery-claw',
      clawDir,
      llmConfig: createMockLLMConfig(),
      idleTimeoutMs: 0,
      dependencies: deps,
    });
    runtimes.push(runtime);
    await runtime.initialize();
    const targets = createInterruptTargetStore({ fs: deps.systemFs, clawId: 'recovery-claw' });
    const loop = createTestEventLoop({
      runtime,
      clawDir,
      clawId: 'recovery-claw',
      interruptTargets: targets,
      fallbackTimeoutMs: 1,
      recoveryDelays: {
        interruptRecoveryDelayMs: 1,
        unknownErrorRecoveryDelayMs: 1,
        contextTrimRetryInitialDelayMs: 1,
        contextTrimRetryMaxDelayMs: 2,
      },
    });
    return { deps, runtime, targets, loop };
  }

  async function acceptSelection(
    h: Awaited<ReturnType<typeof realHarness>>,
    selectedIds: string[],
  ) {
    const entries = selectedIds.map(id => ({
      message: inbox(id, 'recovery-claw'),
      handle: `old-${id}` as InboxHandle,
    }));
    const selection = freezeInterruptSelection({
      injected: selectedIds.map(dialog),
      sources: selectedIds.map(id => ({ text: `body-${id}`, type: 'user_chat', id })),
      count: selectedIds.length,
      infos: entries.map(entry => entry.message),
      selected: entries,
      deferred: [],
      oversizedAlone: false,
    }, selectedIds.map(dialog));
    const target = '0000000000000001' as TraceId;
    await h.targets.open(target, JSON.stringify(selection));
    expect(await h.targets.submit(target)).toMatchObject({ decision: 'accepted' });
    return target;
  }

  it('settles ABC without a model, then lets already pending DE trigger ABCDE exactly once', async () => {
    const h = await realHarness(['A', 'B', 'C', 'D', 'E']);
    await acceptSelection(h, ['A', 'B', 'C']);

    await h.loop.run();

    expect(h.runtime.requests).toEqual([['A', 'B', 'C', 'D', 'E']]);
    expect(await h.targets.pendingInputs()).toEqual([]);
    for (const id of ['A', 'B', 'C', 'D', 'E']) {
      expect(await h.deps.inboxReader.byId(id, 'inspect')).toMatchObject({ kind: 'done' });
    }

    await h.loop.run();
    expect(h.runtime.requests).toHaveLength(1);
  });

  it('retains a selectively claimed live handle after ack failure and converges next tick', async () => {
    const h = await realHarness(['A', 'B', 'C', 'D']);
    await acceptSelection(h, ['A', 'B', 'C']);
    const originalAck = h.runtime.ackInterruptedInput.bind(h.runtime);
    let failed = false;
    vi.spyOn(h.runtime, 'ackInterruptedInput').mockImplementation(async handle => {
      if (!failed) {
        failed = true;
        throw new Error('injected interrupted ack failure');
      }
      return originalAck(handle);
    });

    await h.loop.run();
    expect(h.runtime.requests).toEqual([]);
    expect(await h.deps.inboxReader.byId('A', 'inspect')).toMatchObject({ kind: 'inflight' });

    await h.loop.run();
    expect(h.runtime.requests).toEqual([['A', 'B', 'C', 'D']]);
    expect(await h.targets.pendingInputs()).toEqual([]);
    for (const id of ['A', 'B', 'C']) {
      expect(await h.deps.inboxReader.byId(id, 'inspect')).toMatchObject({ kind: 'done' });
    }
  });

  it('cleans a control-only copy outside ordinary gates without creating a model request', async () => {
    const h = await realHarness([]);
    await writeInboxAsync(h.deps.systemFs, '.', {
      ...inbox('interrupt-0000000000000001', 'recovery-claw'),
      type: 'user_interrupt',
      from: 'system',
      content: '',
      metadata: { target: '0000000000000001' },
    }, h.deps.auditWriter);

    await h.loop.run();
    await h.loop.run();

    expect(h.runtime.requests).toEqual([]);
    expect(await h.deps.inboxReader.byId('interrupt-0000000000000001', 'inspect'))
      .toMatchObject({ kind: 'done' });
  });
});
