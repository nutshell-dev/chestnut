import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createGateway } from '../../../src/core/gateway/index.js';
import type { Gateway, GatewayInput } from '../../../src/core/gateway/index.js';
import type { Transport, Connection } from '../../../src/foundation/transport/index.js';
import type { StreamReader, StreamEvent } from '../../../src/foundation/stream/index.js';
import { GATEWAY_AUDIT_EVENTS } from '../../../src/core/gateway/audit-events.js';

function registerCallback<T>(callbacks: T[], callback: T): () => void {
  callbacks.push(callback);
  return () => {
    const index = callbacks.indexOf(callback);
    if (index >= 0) callbacks.splice(index, 1);
  };
}

function mockAudit() {
  return { write: vi.fn() };
}

function createStubTransport(): Transport & {
  _connect(conn: Connection): void;
  _disconnect(conn: Connection): void;
  _message(conn: Connection, data: string): void;
  fireTransportError(evt: import('../../../src/foundation/transport/index.js').TransportErrorEvent): void;
} {
  const connections = new Map<string, Connection>();
  const connectCbs: Array<(conn: Connection) => void> = [];
  const disconnectCbs: Array<(conn: Connection, reason?: Error) => void> = [];
  const messageCbs: Array<(conn: Connection, data: string) => void> = [];
  const transportErrorCbs: Array<(evt: import('../../../src/foundation/transport/index.js').TransportErrorEvent) => void> = [];

  return {
    listen: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(),
    broadcast: vi.fn().mockReturnValue({ failed: [] }),
    getConnections: () => Array.from(connections.values()),
    onConnect: (cb) => registerCallback(connectCbs, cb),
    onDisconnect: (cb) => registerCallback(disconnectCbs, cb),
    onMessage: (cb) => registerCallback(messageCbs, cb),
    onTransportError: (cb) => registerCallback(transportErrorCbs, cb),
    _connect: (conn) => {
      connections.set(conn.id, conn);
      for (const cb of connectCbs) {
        try { cb(conn); } catch (err) { /* Transport safeFire isolates */ }
      }
    },
    _disconnect: (conn) => {
      connections.delete(conn.id);
      for (const cb of disconnectCbs) {
        try { cb(conn); } catch (err) { /* Transport safeFire isolates */ }
      }
    },
    _message: (conn, data) => {
      for (const cb of messageCbs) {
        try {
          cb(conn, data);
        } catch (err) {
          transportErrorCbs.forEach((tcb) => tcb({
            kind: 'callback_error',
            callbackName: 'onMessage',
            error: err instanceof Error ? err : new Error(String(err)),
          }));
        }
      }
    },
    fireTransportError: (evt) => {
      transportErrorCbs.forEach((tcb) => tcb(evt));
    },
  };
}

function createStubStreamReaderFactory(): {
  factory: (onEvent: (ev: StreamEvent) => void) => StreamReader;
  fireEvent: (ev: StreamEvent) => void;
  lastReader: StreamReader | null;
} {
  let onEventRef: ((ev: StreamEvent) => void) | null = null;
  const readers: StreamReader[] = [];

  const factory = (cb: (ev: StreamEvent) => void): StreamReader => {
    onEventRef = cb;
    const reader: StreamReader = {
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      isActive: vi.fn().mockReturnValue(true),
    };
    readers.push(reader);
    return reader;
  };

  return {
    factory,
    fireEvent: (ev) => onEventRef?.(ev),
    get lastReader() {
      return readers[readers.length - 1] ?? null;
    },
  };
}

describe('transport nullness single source-of-truth (phase 877 / r113 E fork)', () => {
  let audit: ReturnType<typeof mockAudit>;
  let transport: ReturnType<typeof createStubTransport>;
  let streamStub: ReturnType<typeof createStubStreamReaderFactory>;
  let gateway: Gateway | null = null;

  beforeEach(() => {
    audit = mockAudit();
    transport = createStubTransport();
    streamStub = createStubStreamReaderFactory();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
  });

  function createOnlineInput(): GatewayInput {
    return {
      streamFactory: streamStub.factory,
      transport,
      interrupt: vi.fn(),
      audit,
    };
  }

  describe('offline mode (transport=undefined)', () => {
    it('offline lifecycle is explicit and transport-free', async () => {
      gateway = await createGateway({
        streamFactory: streamStub.factory,
        transport: undefined,
        interrupt: vi.fn(),
        audit,
      } as GatewayInput);
      await gateway.stop();
      expect(audit.write).toHaveBeenNthCalledWith(1, 'gateway_started', 'isOnline=false');
      expect(audit.write).toHaveBeenNthCalledWith(2, 'gateway_stopped');
    });
  });

  describe('online mode: stop sequence broadcast', () => {
    it('dropConnection during stop broadcasts connection_dropped (started committed at end, phase 971)', async () => {
      gateway = await createGateway(createOnlineInput());
      const conn: Connection = { id: 'c1', remoteAddr: '127.0.0.1' };
      transport._connect(conn);
      expect(transport.getConnections().length).toBe(1);

      // phase 956 legacy: clear pre-stop broadcasts then verify broadcast during stop
      transport.broadcast.mockClear();
      await gateway.stop();

      // phase 971: stop 期间 started 保持 true，dropConnection 会触发 transport.broadcast
      expect(transport.broadcast).toHaveBeenCalledTimes(1);
      expect(JSON.parse(transport.broadcast.mock.calls[0][0] as string)).toEqual(
        expect.objectContaining({ type: 'connection_dropped', connectionId: 'c1', reason: 'gateway stopping' }),
      );
      expect(transport.close).toHaveBeenCalledOnce();

      // audit CONNECTION_DROPPED 仍 emit per drop（observability 完整）
      const droppedEvents = audit.write.mock.calls.filter(([type]) => type === GATEWAY_AUDIT_EVENTS.CONNECTION_DROPPED);
      expect(droppedEvents.length).toBe(1);
    });
  });

  describe('online mode: transport.close throw', () => {
    it('close error is observed and reentry returns the same result without closing again', async () => {
      const closeError = new Error('mock close failure');
      transport.close.mockRejectedValueOnce(closeError);
      gateway = await createGateway(createOnlineInput());

      const result = await gateway.stop();
      expect(result.work).toBe('unknown');
      expect(result.pending).toContain('transport');
      expect(result.failures).toContainEqual({
        stage: 'transport.close',
        error: closeError.message,
        workRef: 'transport',
      });
      expect(transport.close).toHaveBeenCalledOnce();

      const repeated = await gateway.stop();
      expect(repeated).toBe(result);
      expect(transport.close).toHaveBeenCalledOnce();
      expect(audit.write).not.toHaveBeenCalledWith(GATEWAY_AUDIT_EVENTS.STOP_NOOP);
    });
  });

  describe('online mode: stop() idempotent', () => {
    it('second stop returns the same result without closing again or emitting STOP_NOOP', async () => {
      gateway = await createGateway(createOnlineInput());
      const result = await gateway.stop();
      expect(transport.close).toHaveBeenCalledOnce();

      const repeated = await gateway.stop();
      expect(repeated).toBe(result);
      expect(transport.close).toHaveBeenCalledOnce();

      const stopNoopCalls = audit.write.mock.calls.filter(([type]) => type === GATEWAY_AUDIT_EVENTS.STOP_NOOP);
      expect(stopNoopCalls.length).toBe(0);
    });
  });

  describe('inverse oracle (defense against single source regression)', () => {
    it('post-stop late stream event must not trigger broadcast (covered by broadcast-after-stop)', async () => {
      gateway = await createGateway(createOnlineInput());
      const ev: StreamEvent = { ts: 1, type: 'test', data: 'hello' };
      streamStub.fireEvent(ev);
      const broadcastsBeforeStop = transport.broadcast.mock.calls.length;
      await gateway.stop();
      streamStub.fireEvent({ ts: 2, type: 'test', data: 'late' });
      expect(transport.broadcast.mock.calls.length).toBe(broadcastsBeforeStop);
    });
  });
});
