import { describe, expect, it, vi } from 'vitest';

import { createGateway } from '../../../src/core/gateway/index.js';
import type {
  Gateway,
  GatewayInput,
  GatewayStopHandle,
} from '../../../src/core/gateway/index.js';
import type { Connection, Transport } from '../../../src/foundation/transport/index.js';
import type { TransportErrorEvent } from '../../../src/foundation/transport/types.js';
import type { StreamEvent, StreamReader } from '../../../src/foundation/stream/index.js';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createAudit(): { audit: GatewayInput['audit']; write: ReturnType<typeof vi.fn> } {
  const write = vi.fn();
  return {
    write,
    audit: {
      __brand: 'AuditLog',
      write,
      preview: (value) => value,
      message: (value) => value,
      summary: (value) => value,
      artifact: () => [],
      loss: () => [],
    },
  };
}

class ControlledReader implements StreamReader {
  readonly stopped = deferred<void>();
  readonly start = vi.fn();
  readonly stop = vi.fn(() => this.stopped.promise);
  readonly isActive = vi.fn(() => true);
}

class ControlledTransport implements Transport {
  readonly closed = deferred<void>();
  readonly close = vi.fn(() => this.closed.promise);
  readonly listen = vi.fn(async () => undefined);
  readonly send = vi.fn(() => true);
  readonly broadcast = vi.fn(() => ({ failed: [] }));
  readonly connections = new Map<string, Connection>();
  unsubscribeCount = 0;

  private readonly connectCallbacks: Array<(conn: Connection) => void> = [];
  private readonly disconnectCallbacks: Array<(conn: Connection, reason?: Error) => void> = [];
  private readonly messageCallbacks: Array<(conn: Connection, data: string) => void> = [];
  private readonly errorCallbacks: Array<(event: TransportErrorEvent) => void> = [];

  getConnections(): Connection[] {
    return [...this.connections.values()];
  }

  onConnect(callback: (conn: Connection) => void): () => void {
    this.connectCallbacks.push(callback);
    return () => this.unsubscribe(this.connectCallbacks, callback);
  }

  onDisconnect(callback: (conn: Connection, reason?: Error) => void): () => void {
    this.disconnectCallbacks.push(callback);
    return () => this.unsubscribe(this.disconnectCallbacks, callback);
  }

  onMessage(callback: (conn: Connection, data: string) => void): () => void {
    this.messageCallbacks.push(callback);
    return () => this.unsubscribe(this.messageCallbacks, callback);
  }

  onTransportError(callback: (event: TransportErrorEvent) => void): () => void {
    this.errorCallbacks.push(callback);
    return () => this.unsubscribe(this.errorCallbacks, callback);
  }

  connect(conn: Connection): void {
    this.connections.set(conn.id, conn);
    for (const callback of [...this.connectCallbacks]) callback(conn);
  }

  message(conn: Connection, data: string): void {
    for (const callback of [...this.messageCallbacks]) callback(conn, data);
  }

  private unsubscribe<T>(callbacks: T[], callback: T): void {
    this.unsubscribeCount += 1;
    const index = callbacks.indexOf(callback);
    if (index >= 0) callbacks.splice(index, 1);
  }
}

function createOnlineFixture(interrupt: (reason: 'user') => void = vi.fn()) {
  const transport = new ControlledTransport();
  const reader = new ControlledReader();
  let onStreamEvent: ((event: StreamEvent) => void) | null = null;
  const streamFactory = vi.fn((onEvent: (event: StreamEvent) => void): StreamReader => {
    onStreamEvent = onEvent;
    return reader;
  });
  const audit = createAudit();
  const input: GatewayInput = {
    streamFactory,
    transport,
    interrupt,
    audit: audit.audit,
  };
  return {
    input,
    transport,
    reader,
    streamFactory,
    audit,
    fireStream(event: StreamEvent): void {
      if (!onStreamEvent) throw new Error('stream callback was not registered');
      onStreamEvent(event);
    },
  };
}

const conn = (id: string): Connection => ({ id, connectedAt: 1 });
const interruptMessage = JSON.stringify({ type: 'interrupt', reason: 'user' });

describe('Gateway stop admission', () => {
  it('D1 closes admission before reader.stop and cleans a late connection through Transport.close', async () => {
    const interrupt = vi.fn();
    const fixture = createOnlineFixture(interrupt);
    const gateway = await createGateway(fixture.input);
    const late = conn('late');

    const handle = gateway.requestStop();
    expect(handle.snapshot().work).toBe('active');
    expect(handle.snapshot().pending).toContain('streamReader');

    fixture.transport.connect(late);
    fixture.transport.message(late, interruptMessage);
    fixture.fireStream({ ts: 1, type: 'test', data: 'blocked' });

    expect(interrupt).not.toHaveBeenCalled();
    expect(fixture.transport.close).toHaveBeenCalledTimes(1);
    expect(fixture.transport.broadcast).not.toHaveBeenCalled();
    await expect(gateway.start()).rejects.toThrow('closing');

    fixture.reader.stopped.resolve();
    fixture.transport.closed.resolve();
    const result = await handle.completion;
    expect(result.work).toBe('quiesced');
    expect(result.failures).toEqual([]);
    expect(fixture.transport.close).toHaveBeenCalledTimes(1);
    await expect(gateway.start()).rejects.toThrow('closed');
  });

  it('D2 holds a synchronous interrupt with try/finally and does not self-wait on reentrant stop', async () => {
    let gateway!: Gateway;
    const reentry: {
      handle?: GatewayStopHandle;
      duringCallback?: ReturnType<GatewayStopHandle['snapshot']>;
    } = {};
    let callbackReturned = false;
    const interrupt = vi.fn(() => {
      reentry.handle = gateway.requestStop();
      reentry.duringCallback = reentry.handle.snapshot();
    });
    const fixture = createOnlineFixture(interrupt);
    fixture.reader.stopped.resolve();
    fixture.transport.closed.resolve();
    gateway = await createGateway(fixture.input);
    const client = conn('interrupt');
    fixture.transport.connect(client);

    fixture.transport.message(client, interruptMessage);
    callbackReturned = true;

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(reentry.duringCallback).toBeDefined();
    expect(reentry.duringCallback?.work).toBe('active');
    expect(reentry.duringCallback?.pending).toContain('interrupt');
    if (!reentry.handle) throw new Error('interrupt did not request stop');
    const result = await reentry.handle.completion;
    expect(callbackReturned).toBe(true);
    expect(result.work).toBe('quiesced');
    expect(result.pending).toEqual([]);
    expect(fixture.transport.close).toHaveBeenCalledTimes(1);
  });

  it('D3 attempts every cleanup and returns reader/transport failures with unknown work', async () => {
    const fixture = createOnlineFixture();
    const gateway = await createGateway(fixture.input);
    fixture.transport.connect(conn('existing'));
    fixture.reader.stopped.reject(new Error('reader boom'));
    fixture.transport.closed.reject(new Error('transport boom'));

    const result = await gateway.requestStop().completion;

    expect(result.work).toBe('unknown');
    expect(result.pending).toEqual(expect.arrayContaining(['streamReader', 'transport']));
    expect(result.failures).toEqual(expect.arrayContaining([
      { stage: 'reader.stop', error: 'reader boom', workRef: 'streamReader' },
      { stage: 'transport.close', error: 'transport boom', workRef: 'transport' },
    ]));
    expect(fixture.reader.stop).toHaveBeenCalledTimes(1);
    expect(fixture.transport.unsubscribeCount).toBe(4);
    expect(fixture.transport.broadcast).toHaveBeenCalledWith(
      JSON.stringify({ type: 'connection_dropped', connectionId: 'existing', reason: 'gateway stopping' }),
    );
    expect(fixture.transport.close).toHaveBeenCalledTimes(1);

    const repeated = await gateway.stop();
    expect(repeated).toBe(result);
    expect(fixture.reader.stop).toHaveBeenCalledTimes(1);
    expect(fixture.transport.close).toHaveBeenCalledTimes(1);
  });

  it('D4 joins requestStop/stop reentry onto one completion and one close', async () => {
    const fixture = createOnlineFixture();
    const gateway = await createGateway(fixture.input);

    const firstHandle = gateway.requestStop();
    const secondHandle = gateway.requestStop();
    const firstStop = gateway.stop();
    const secondStop = gateway.stop();

    expect(secondHandle).toBe(firstHandle);
    expect(firstStop).toBe(firstHandle.completion);
    expect(secondStop).toBe(firstHandle.completion);
    fixture.reader.stopped.resolve();
    fixture.transport.closed.resolve();

    const results = await Promise.all([
      firstHandle.completion,
      secondHandle.completion,
      firstStop,
      secondStop,
    ]);
    for (const result of results) expect(result).toBe(results[0]);
    expect(results[0]?.work).toBe('quiesced');
    expect(firstHandle.snapshot()).toEqual(results[0]);
    expect(fixture.reader.stop).toHaveBeenCalledTimes(1);
    expect(fixture.transport.close).toHaveBeenCalledTimes(1);
  });

  it('D4 returns an explicit quiesced observation for offline stop and repeats the same result', async () => {
    const fixture = createOnlineFixture();
    const gateway = await createGateway({
      ...fixture.input,
      transport: undefined,
    });

    const handle = gateway.requestStop();
    const first = await handle.completion;
    const repeated = await gateway.stop();

    expect(first.work).toBe('quiesced');
    expect(first.pending).toEqual([]);
    expect(first.failures).toEqual([]);
    expect(repeated).toBe(first);
    expect(handle.snapshot()).toEqual(first);
    expect(fixture.streamFactory).not.toHaveBeenCalled();
    expect(fixture.transport.close).not.toHaveBeenCalled();
    expect(fixture.audit.write).toHaveBeenCalledWith('gateway_stopped');
    expect(fixture.audit.write).toHaveBeenCalledTimes(2);
  });

  it('keeps the original registration failure and does not start the reader', async () => {
    const fixture = createOnlineFixture();
    const registrationFailure = new Error('message registration failed');
    fixture.transport.onMessage = vi.fn(() => {
      throw registrationFailure;
    });

    await expect(createGateway(fixture.input)).rejects.toBe(registrationFailure);
    expect(fixture.streamFactory).not.toHaveBeenCalled();
    expect(fixture.reader.start).not.toHaveBeenCalled();
    expect(fixture.transport.unsubscribeCount).toBe(2);
  });
});
