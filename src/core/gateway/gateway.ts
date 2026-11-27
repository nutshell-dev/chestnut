/**
 * Gateway (L5): 外部客户端 ↔ 内部系统 的实时交互门面。
 *
 * 不可消除耦合（显式）：
 * 1. Gateway → Daemon interrupt 回调（反向控制流；回调由 Daemon 注入）
 * 2. Gateway → Stream 只读订阅（不阻塞 writer；backpressure 契约已定）
 * 3. Gateway ↔ Transport 生命周期绑定（同 start/stop 周期）
 * 4. Gateway → Transport 连接视图派生（Map 跟随 onConnect/onDisconnect）
 *
 * 派生状态不持久化：connections、lastInterruptTs 重启后从事件流自然重建。
 */

import type {
  Gateway,
  GatewayInput,
  ClientMessage,
  ServerMessage,
  GatewayStopFailure,
  GatewayStopHandle,
  GatewayStopObservation,
} from './types.js';
import type { Connection, Transport } from '../../foundation/transport/index.js';
import type { StreamReader, StreamEvent } from '../../foundation/stream/index.js';
import { GATEWAY_AUDIT_EVENTS } from './audit-events.js';
import { GATEWAY_INTERRUPT_DEBOUNCE_MS } from './constants.js';
import { formatErr } from '../../foundation/node-utils/index.js';

type GatewayPhase = 'idle' | 'running' | 'closing' | 'closed';
type TransportCloseResult = { ok: true } | { ok: false; error: unknown };

interface StopState {
  readonly failures: GatewayStopFailure[];
  readonly unknown: Set<string>;
  final: GatewayStopObservation | null;
}

function createObservation(
  work: GatewayStopObservation['work'],
  pending: readonly string[],
  failures: readonly GatewayStopFailure[],
): GatewayStopObservation {
  return {
    observedAt: new Date().toISOString(),
    work,
    pending: [...pending],
    failures: failures.map((failure) => ({ ...failure })),
    recoveryRefs: [],
  };
}

export async function createGateway(input: GatewayInput): Promise<Gateway> {
  const { streamFactory, interrupt, audit } = input;
  const isOnlineMode = input.transport !== undefined;
  let transport: Transport | null = input.transport ?? null;   // phase 932: type union narrow 至 2 token 单 absent (phase 877 sister-open-extension)

  const connections = new Map<string, Connection>();
  let streamReader: StreamReader | null = null;
  let lastInterruptTs = 0;
  let debouncedAuditedInWindow = false;
  let started = false;
  let phase: GatewayPhase = 'idle';
  let unsubListeners: Array<() => void> = [];
  let activeInterrupts = 0;
  let interruptDrainWaiters: Array<() => void> = [];
  let stopHandle: GatewayStopHandle | null = null;
  let transportCloseResult: Promise<TransportCloseResult> | null = null;

  const recordFailure = (state: StopState, stage: string, error: unknown, workRef?: string): void => {
    state.failures.push({
      stage,
      error: formatErr(error),
      ...(workRef === undefined ? {} : { workRef }),
    });
  };

  const writeStopAudit = (state: StopState, event: string, ...fields: string[]): void => {
    try {
      audit.write(event, ...fields);
    } catch (error) {
      recordFailure(state, 'audit.write', error, event);
    }
  };

  const requestTransportClose = (): Promise<TransportCloseResult> => {
    if (transportCloseResult) return transportCloseResult;
    if (!transport) return Promise.resolve({ ok: true });

    const t = transport;
    let resolveClose!: (result: TransportCloseResult) => void;
    const result = new Promise<TransportCloseResult>((resolve) => {
      resolveClose = resolve;
    });
    // Register the shared result before close(): a synchronous throw or reentrant close joins this slot.
    transportCloseResult = result;
    try {
      const closing = t.close();
      void closing.then(
        () => resolveClose({ ok: true }),
        (error: unknown) => resolveClose({ ok: false, error }),
      );
    } catch (error) {
      // silent: synchronous transport close failure is retained in the shared close result.
      resolveClose({ ok: false, error });
    }
    return result;
  };

  const waitForInterrupts = (): Promise<void> => {
    if (activeInterrupts === 0) return Promise.resolve();
    return new Promise((resolve) => {
      interruptDrainWaiters.push(resolve);
    });
  };

  const snapshotStop = (state: StopState): GatewayStopObservation => {
    if (state.final) {
      return {
        ...state.final,
        pending: [...state.final.pending],
        failures: state.final.failures.map((failure) => ({ ...failure })),
        recoveryRefs: [...state.final.recoveryRefs],
      };
    }
    const pending = new Set<string>(state.unknown);
    if (activeInterrupts > 0) pending.add('interrupt');
    if (streamReader) pending.add('streamReader');
    if (unsubListeners.length > 0) pending.add('transportListeners');
    if (connections.size > 0) pending.add('connections');
    if (transport) pending.add('transport');
    if (pending.size === 0) pending.add('gateway.stop');
    return createObservation('active', [...pending], state.failures);
  };

  const broadcast = (msg: ServerMessage): void => {
    // phase 956 (audit-2026-05-15 new.P2.5): stop 期间 (started=false at line 216) skip broadcast 防 O(n²) transport writes + cascade depth N
    if (!started) return;
    // phase 877 (audit-2026-05-15 new.P1.3): transport nullness 单 source-of-truth
    // stop 期间 dropConnection 在 transport.close 前 broadcast connection_dropped 仍 emit
    // transport.close 完成后 transport=null → 后续 late callback 静默
    if (!transport) return;
    const { failed } = transport.broadcast(JSON.stringify(msg));
    for (const { connectionId } of failed) {
      dropConnection(connectionId, 'broadcast write failed');
    }
  };

  const dropConnection = (connId: string, reason: string): void => {
    if (!connections.has(connId)) return;
    connections.delete(connId);
    audit.write(GATEWAY_AUDIT_EVENTS.CONNECTION_DROPPED, `connId=${connId}`, `reason=${reason}`);
    broadcast({ type: 'connection_dropped', connectionId: connId, reason });
  };

  const handleClientMessage = (conn: Connection, data: string): void => {
    if (phase !== 'running') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      dropConnection(conn.id, 'malformed JSON');
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      dropConnection(
        conn.id,
        `invalid message: expected object, got ${parsed === null ? 'null' : typeof parsed}`,
      );
      return;
    }

    const msg = parsed as ClientMessage;
    switch (msg.type) {
      case 'interrupt': {
        const now = Date.now();
        if (now - lastInterruptTs < GATEWAY_INTERRUPT_DEBOUNCE_MS) {
          // sampling：window 内仅首次 audit / 防 client spam flood audit log
          if (!debouncedAuditedInWindow) {
            audit.write(GATEWAY_AUDIT_EVENTS.INTERRUPT_DEBOUNCED, `connId=${conn.id}`);
            debouncedAuditedInWindow = true;
          }
          return;
        }
        lastInterruptTs = now;
        debouncedAuditedInWindow = false;
        activeInterrupts += 1;
        try {
          // interrupt is deliberately synchronous. A reentrant requestStop must not wait on its own caller.
          interrupt('user');
        } finally {
          activeInterrupts -= 1;
          if (activeInterrupts === 0) {
            const waiters = interruptDrainWaiters;
            interruptDrainWaiters = [];
            for (const resolve of waiters) resolve();
          }
        }
        audit.write(GATEWAY_AUDIT_EVENTS.INTERRUPT_TRIGGERED, `connId=${conn.id}`);
        return;
      }
      default:
        dropConnection(conn.id, `unknown message type: ${String((msg as { type?: unknown }).type)}`);
        return;
    }
  };

  const performStop = async (state: StopState): Promise<GatewayStopObservation> => {
    if (!isOnlineMode) {
      await waitForInterrupts();
      started = false;
      phase = 'closed';
      writeStopAudit(state, GATEWAY_AUDIT_EVENTS.STOPPED);
      return createObservation('quiesced', [], state.failures);
    }

    // Keep callbacks registered until reader.stop settles so late technical events remain observable,
    // while the closing gate prevents them from starting new business work.
    if (streamReader) {
      const reader = streamReader;
      try {
        await reader.stop();
        streamReader = null;
      } catch (error) {
        // silent: reader stop failure is retained and marks streamReader unknown.
        recordFailure(state, 'reader.stop', error, 'streamReader');
        state.unknown.add('streamReader');
      }
    }

    const remainingListeners: Array<() => void> = [];
    for (const [index, unsubscribe] of unsubListeners.entries()) {
      try {
        unsubscribe();
      } catch (error) {
        // silent: unsubscribe failure is retained and the listener remains tracked.
        recordFailure(state, 'listener.unsubscribe', error, `listener[${index}]`);
        remainingListeners.push(unsubscribe);
      }
    }
    unsubListeners = remainingListeners;

    for (const id of [...connections.keys()]) {
      try {
        dropConnection(id, 'gateway stopping');
      } catch (error) {
        // silent: connection drop failure is retained in the stop observation.
        recordFailure(state, 'connection.drop', error, id);
      }
    }

    // A late onConnect may already have requested this exact close; await its outcome, never close twice.
    const closeResult = await requestTransportClose();
    if (closeResult.ok) {
      transport = null;
    } else {
      recordFailure(state, 'transport.close', closeResult.error, 'transport');
      state.unknown.add('transport');
    }

    await waitForInterrupts();
    started = false;
    phase = 'closed';
    if (state.failures.length > 0) {
      writeStopAudit(state, GATEWAY_AUDIT_EVENTS.STOPPED_WITH_ERRORS, `count=${state.failures.length}`);
    } else {
      writeStopAudit(state, GATEWAY_AUDIT_EVENTS.STOPPED);
    }
    return createObservation(
      state.unknown.size > 0 ? 'unknown' : 'quiesced',
      [...state.unknown],
      state.failures,
    );
  };

  const gateway: Gateway = {
    async start() {
      if (phase === 'closing' || phase === 'closed') {
        throw new Error(`Gateway cannot restart while ${phase}`);
      }
      if (started) throw new Error('Gateway already started');
      started = true;
      phase = 'running';
      if (!isOnlineMode) {
        audit.write(GATEWAY_AUDIT_EVENTS.STARTED, 'isOnline=false');
        return;
      }

      const t = transport!;
      // G1: cleanup stale listeners + F2: clear stale connections before registering
      connections.clear();
      unsubListeners.forEach((u) => u());
      unsubListeners = [];
      try {
        // Register each unsubscribe immediately: a later registration failure must not leak earlier listeners.
        unsubListeners.push(t.onConnect((c) => {
          if (phase !== 'running') {
            // Transport has no per-connection close protocol; its public close is the late-connection cleanup exit.
            void requestTransportClose();
            return;
          }
          connections.set(c.id, c);
          audit.write(GATEWAY_AUDIT_EVENTS.CONNECTION_ACCEPTED, `connId=${c.id}`);
        }));
        unsubListeners.push(t.onDisconnect((c, reason) => {
          connections.delete(c.id);
          audit.write(GATEWAY_AUDIT_EVENTS.CONNECTION_DISCONNECTED, `connId=${c.id}`, `reason=${String(reason)}`);
        }));
        unsubListeners.push(t.onMessage((c, data) => {
          if (phase !== 'running') return;
          handleClientMessage(c, data);
          // 抛错由 Transport safeFire 捕获 → fireTransportError({ kind: 'callback_error', callbackName: 'onMessage', error })
          // → Gateway 的 onTransportError 处理器接收（见下方）
        }));
        unsubListeners.push(t.onTransportError((evt) => {
            const baseFields = [`kind=${evt.kind}`];
            switch (evt.kind) {
              case 'callback_error':
                baseFields.push(`error=${String(evt.error)}`, `callbackName=${evt.callbackName}`);
                if (evt.connectionId) baseFields.push(`connId=${evt.connectionId}`);
                break;
              case 'server_error':
                baseFields.push(`error=${String(evt.error)}`);
                break;
              case 'write_failed':
                baseFields.push(`connId=${evt.connectionId}`, `error=${String(evt.error)}`, `bytes=${evt.bytes}`);
                break;
              case 'backpressure_pending':
                baseFields.push(`connId=${evt.connectionId}`, `bufferedBytes=${evt.bufferedBytes}`);
                break;
              case 'drain_completed':
                baseFields.push(`connId=${evt.connectionId}`);
                break;
              case 'partial_message_lost':
                baseFields.push(`connId=${evt.connectionId}`, `bufferedBytes=${evt.bufferedBytes}`, `bufferPreview=${evt.bufferPreview}`);
                break;
              case 'send_error':
                baseFields.push(`connId=${evt.connectionId}`, `error=${String(evt.error)}`);
                break;
              case 'buffer_overflow':
                // phase 364 D1: 之前漏分支 — write buffer 满、connection 即将丢消息
                baseFields.push(`connId=${evt.connectionId}`, `bufferedBytes=${evt.bufferedBytes}`);
                break;
              default: {
                // phase 364 D1 (review-2026-06-13): exhaustive 守 TransportErrorEvent variant
                const _exhaustive: never = evt;
                throw new Error(`gateway onTransportError: unhandled variant: ${JSON.stringify(_exhaustive)}`);
              }
            }
          audit.write(GATEWAY_AUDIT_EVENTS.TRANSPORT_ERROR, ...baseFields);
        }));

        streamReader = streamFactory((ev: StreamEvent) => {
          if (phase !== 'running') return;
          broadcast({ type: 'stream', event: ev });
        });
        const initialOffset = input.getInitialOffset?.();
        if (initialOffset !== undefined) streamReader.start(initialOffset);
        else streamReader.start();
      } catch (err) {
        const startupFailures: unknown[] = [err];
        for (const unsubscribe of unsubListeners) {
          try {
            unsubscribe();
          } catch (cleanupError) {
            // silent: cleanup failure is retained in startupFailures and rethrown with the startup error.
            startupFailures.push(cleanupError);
          }
        }
        unsubListeners = [];
        started = false;
        phase = 'idle';
        streamReader = null;
        try {
          audit.write(GATEWAY_AUDIT_EVENTS.STARTUP_FAILED, `error=${String(err)}`);
        } catch (auditError) {
          startupFailures.push(auditError);
        }
        if (startupFailures.length > 1) {
          throw new AggregateError(startupFailures, `Gateway start failed: ${String(err)}`, { cause: err });
        }
        throw err;
      }
      audit.write(GATEWAY_AUDIT_EVENTS.STARTED, `isOnline=${isOnlineMode}`);
    },

    requestStop() {
      if (stopHandle) return stopHandle;

      // Close admission and publish the completion slot before invoking any cleanup capability.
      phase = 'closing';
      const state: StopState = { failures: [], unknown: new Set<string>(), final: null };
      let resolveCompletion!: (observation: GatewayStopObservation) => void;
      const completion = new Promise<GatewayStopObservation>((resolve) => {
        resolveCompletion = resolve;
      });
      const handle: GatewayStopHandle = {
        completion,
        snapshot: () => snapshotStop(state),
      };
      stopHandle = handle;

      const complete = (observation: GatewayStopObservation): void => {
        state.final = observation;
        resolveCompletion(observation);
      };
      void performStop(state).then(complete, (error: unknown) => {
        // Unexpected adapter failures are still data; expected cleanup failures are handled in performStop.
        recordFailure(state, 'gateway.stop', error, 'gateway');
        state.unknown.add('gateway.stop');
        started = false;
        phase = 'closed';
        complete(createObservation('unknown', [...state.unknown], state.failures));
      });
      return handle;
    },

    stop() {
      return gateway.requestStop().completion;
    },
  };

  // phase 1445 Step D（裁定②）：start 内化进工厂 —— 构造后工厂内 await start()；
  // start 失败原样冒泡（start 内部已回滚 started/listeners 并写 STARTUP_FAILED）。
  // 工厂返回的实例已 started；显式重复 start() 仍抛 'Gateway already started'。
  await gateway.start();
  return gateway;
}
