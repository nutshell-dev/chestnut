/** Phase 2476 Step D：turn_start、活动事实、stream 与执行共用同一轮次身份。 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { EventLoop } from '../../../src/core/event-loop/index.js';
import type { EventLoopTurnStateSink } from '../../../src/core/event-loop/types.js';
import type {
  FormattedInboxBatch,
  Runtime,
  RuntimeTurnCallbacks,
  TurnResult,
} from '../../../src/core/runtime/index.js';
import { makeTraceId, type AuditLog, type TraceId } from '../../../src/foundation/audit/index.js';
import type { StreamEvent, StreamWriter } from '../../../src/foundation/stream/index.js';
import type { InboxHandle, InboxMessage } from '../../../src/foundation/messaging/index.js';
import type { Message } from '../../../src/foundation/dialog-store/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';

function makeSink(): EventLoopTurnStateSink {
  return {
    turnStart: vi.fn(),
    turnEnd: vi.fn(),
    turnInterrupted: vi.fn(),
    turnError: vi.fn(),
    turnFinish: vi.fn(),
  };
}

function makeAudit(): AuditLog {
  return { write: () => {} };
}

describe('EventLoop turn target (phase 2476 Step D)', () => {
  let agentDir: string;

  beforeEach(() => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    agentDir = path.join(os.tmpdir(), `event-loop-turn-target-${randomUUID()}`);
    fs.mkdirSync(path.join(agentDir, 'inbox', 'pending'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  function makeRuntime(options: {
    getCurrentTraceId?: () => TraceId | undefined;
    onProcessTurn?: (callbacks: RuntimeTurnCallbacks | undefined, reuseTraceId: TraceId | undefined) => void;
    emptySelection?: 'recheck' | 'defer';
  } = {}) {
    const message = {
      id: 'message-1',
      type: 'user_chat',
      from: 'test',
      to: '',
      content: 'hi',
      priority: 'normal',
      timestamp: new Date(0).toISOString(),
    } as InboxMessage;
    const entry = { message, handle: 'handle-1' as InboxHandle };
    let prepareCalls = 0;
    const processTurn = vi.fn(async (
      _messages: Message[],
      _systemPrompt: string,
      _tools: unknown[],
      callbacks?: RuntimeTurnCallbacks,
      reuseTraceId?: TraceId,
    ): Promise<TurnResult> => {
      options.onProcessTurn?.(callbacks, reuseTraceId);
      return { status: 'success' };
    });
    const formatted = {
      injected: [{ role: 'user', content: 'hi' } as Message],
      sources: [{ text: 'hi', type: 'user_chat' }],
      count: 1,
      infos: [message],
      selected: [entry],
      deferred: [],
      oversizedAlone: false,
    };
    const runtime = {
      prepareInbox: vi.fn().mockImplementation(async () => ({ entries: prepareCalls++ === 0 ? [entry] : [] })),
      formatPreparedInbox: vi.fn().mockResolvedValue(options.emptySelection === 'defer'
        ? { ...formatted, injected: [], sources: [], count: 0, selected: [], deferred: [entry] }
        : formatted),
      recheckFormattedInbox: vi.fn().mockImplementation(async (batch: FormattedInboxBatch) =>
        options.emptySelection === 'recheck'
          ? { ...batch, injected: [], sources: [], count: 0, selected: [] }
          : batch),
      deferHandles: vi.fn().mockResolvedValue([]),
      getSystemPrompt: vi.fn().mockResolvedValue('sys'),
      getToolsForLLM: vi.fn().mockReturnValue([]),
      getMessages: vi.fn().mockResolvedValue([]),
      proactiveTrimIfNeeded: vi.fn().mockImplementation(async (messages: Message[]) => messages),
      processTurn,
      ackHandles: vi.fn().mockResolvedValue(undefined),
      nackHandles: vi.fn().mockResolvedValue(undefined),
      reactiveTrim: vi.fn(),
      getLLMFailureDisposition: vi.fn().mockReturnValue('unknown'),
      abort: vi.fn(),
      computeTurnRequestFingerprint: vi.fn().mockResolvedValue('fp'),
      peekPendingTurnFacts: vi.fn().mockResolvedValue({ addressed: [message], controls: [] }),
      peekPendingInterventionFacts: vi.fn().mockResolvedValue({ userIds: [] }),
      consumePendingControls: vi.fn().mockResolvedValue({ consumed: 0 }),
      getCurrentTraceId: vi.fn().mockImplementation(() => options.getCurrentTraceId?.()),
    } as unknown as Runtime;
    return { runtime, processTurn };
  }

  function makeLoop(options: {
    runtime: Runtime;
    turnState?: EventLoopTurnStateSink;
    streamWriter?: StreamWriter;
  }): EventLoop {
    return new EventLoop({
      runtime: options.runtime,
      recoveryDelays: { unknownErrorRecoveryDelayMs: 0 },
      fsFactory: (baseDir: string) => new NodeFileSystem({ baseDir }),
      agentDir,
      clawId: 'motion',
      audit: makeAudit(),
      inbox: { clawRoot: agentDir, fallbackTimeoutMs: 1 },
      turnState: options.turnState,
      streamWriter: options.streamWriter,
    });
  }

  it('首个 stream 事件不沿用旧 trace，执行与终态绑定同一新身份', async () => {
    const previousTraceId = makeTraceId('aaaaaaaaaaaaaaaa');
    const laterTraceId = makeTraceId('bbbbbbbbbbbbbbbb');
    let currentTraceId: TraceId | undefined = previousTraceId;
    const { runtime, processTurn } = makeRuntime({
      getCurrentTraceId: () => currentTraceId,
      onProcessTurn: (callbacks, reuseTraceId) => {
        currentTraceId = reuseTraceId;
        callbacks?.onTextDelta?.('hello');
        currentTraceId = laterTraceId;
        callbacks?.onTurnEnd?.();
      },
    });
    const turnState = makeSink();
    const events: StreamEvent[] = [];
    const streamWriter = { write: (event: StreamEvent) => { events.push(event); } } as StreamWriter;
    await makeLoop({ runtime, turnState, streamWriter }).run();

    const activeTraceId = vi.mocked(turnState.turnStart).mock.calls[0]?.[0];
    expect(activeTraceId).toMatch(/^[0-9a-f]{16}$/);
    expect(activeTraceId).not.toBe(previousTraceId);
    expect(processTurn.mock.calls[0]?.[4]).toBe(activeTraceId);
    expect(events.map(event => event.type)).toEqual(['turn_start', 'text_delta', 'turn_end']);
    expect(events.every(event => event.trace_id === activeTraceId)).toBe(true);
  });

  it('无 streamWriter 时仍向 active 与 processTurn 传递同一身份', async () => {
    const turnState = makeSink();
    const { runtime, processTurn } = makeRuntime();
    await makeLoop({ runtime, turnState }).run();

    const activeTraceId = vi.mocked(turnState.turnStart).mock.calls[0]?.[0];
    expect(activeTraceId).toMatch(/^[0-9a-f]{16}$/);
    expect(processTurn.mock.calls[0]?.[4]).toBe(activeTraceId);
  });

  it.each(['recheck', 'defer'] as const)('%s 后 selected 为空时不发布目标或进入执行', async emptySelection => {
    const turnState = makeSink();
    const events: StreamEvent[] = [];
    const streamWriter = { write: (event: StreamEvent) => { events.push(event); } } as StreamWriter;
    const { runtime, processTurn } = makeRuntime({ emptySelection });
    await makeLoop({ runtime, turnState, streamWriter }).run();

    expect(turnState.turnStart).not.toHaveBeenCalled();
    expect(processTurn).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});
