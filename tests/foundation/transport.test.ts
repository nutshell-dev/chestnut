import { describe, it, expect, afterEach, vi } from 'vitest';
import { getHostTmpDir } from '../utils/run-root.js';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect as netConnect, Server, Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { UnixDomainSocketTransport } from '../../src/foundation/transport/unix-socket.js';
import type { Connection, TransportErrorEvent } from '../../src/foundation/transport/types.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { waitFor as waitForCondition } from '../helpers/wait-for.js';

import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../helpers/test-timeouts.js';
/** Test-level safety deadline (2s). 远大于 unix-domain socket I/O 实测 << 100ms / 防 hang */

const createdSockets: string[] = [];

function makeSocketPath(): string {
  // Unix domain socket 路径长度受限；TMPDIR 重定向后路径过长，
  // 因此 socket 路径必须使用真实系统 tmpdir。文件名缩短以避开 macOS 104 字节上限。
  const p = join(getHostTmpDir(), `ct-${randomUUID().slice(0, 16)}.sock`);
  createdSockets.push(p);
  return p;
}

// phase 1492: 注入 NodeFileSystem (baseDir=tmpdir) 满足 transport ctor required deps。
// 原代码 21 处 new UnixDomainSocketTransport() 不传 deps，constructor 签名要求 {fs}、
// 因 tsconfig exclude tests 漏 type-check，长期潜伏。F4 stale-socket-cleanup test 在
// Linux (EADDRINUSE → probeAndCleanStale → this.deps.fs.delete) 上撞 TypeError、
// macOS 上 server.listen 在 regular file 上不返 EADDRINUSE 故走运没暴露。
// phase 1373: endpoint 改为构造注入——makeTransport(socketPath) 在构造期绑定 endpoint，
// listen() 零参数；跨进程 connect/probe 的测试必须显式传入同一 path。
function makeTransport(socketPath = makeSocketPath()): UnixDomainSocketTransport {
  return new UnixDomainSocketTransport({
    fs: new NodeFileSystem({ baseDir: getHostTmpDir() }),
    socketPath,
  });
}

function connectClient(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(path);
    const timer = setTimeout(() => reject(new Error('client connect timeout')), WAIT_FOR_DEFAULT_BUDGET_MS);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.setEncoding('utf8');
      resolve(sock);
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitFor<T>(p: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), WAIT_FOR_DEFAULT_BUDGET_MS);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function nextLine(sock: Socket): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    const onData = (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        sock.off('data', onData);
        resolve(buf.slice(0, nl));
      }
    };
    sock.on('data', onData);
  });
}

describe('UnixDomainSocketTransport', () => {
  let transport: UnixDomainSocketTransport | null = null;
  let clients: Socket[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const c of clients) c.destroy();
    clients = [];
    if (transport) await transport.close().catch(() => undefined);
    transport = null;
    // 清理 socket 文件（transport.close() 不保证 unlink）
    for (const p of createdSockets) {
      try {
        await fs.unlink(p);
      } catch (e: any) {
        if (e?.code !== 'ENOENT') throw e;
      }
    }
    createdSockets.length = 0;
  });

  it('listen and close idempotently', async () => {
    transport = makeTransport();
    await transport.listen();
    await transport.close();
    // second close is no-op (idempotent / 0 throw)
    await expect(transport.close()).resolves.toBeUndefined();
  });

  it('concurrent close calls share one successful release', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    await transport.listen();
    const origClose = Server.prototype.close;
    let finishServerClose!: () => void;
    const closeSpy = vi.spyOn(Server.prototype, 'close').mockImplementationOnce(function (
      this: Server,
      cb?: (err?: Error) => void,
    ) {
      finishServerClose = () => { origClose.call(this, cb); };
      return this;
    });
    const deleteSpy = vi.spyOn(NodeFileSystem.prototype, 'delete');

    const first = transport.close();
    const second = transport.close();
    expect(second).toBe(first);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).not.toHaveBeenCalled();

    finishServerClose();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(path);
  });

  it('concurrent close calls share one failed release result', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    await transport.listen();
    const closeError = new Error('server close failed');
    const unlinkError = Object.assign(new Error('endpoint cleanup failed'), { code: 'EPERM' });
    const origClose = Server.prototype.close;
    let finishServerClose!: () => void;
    const closeSpy = vi.spyOn(Server.prototype, 'close').mockImplementationOnce(function (
      this: Server,
      cb?: (err?: Error) => void,
    ) {
      finishServerClose = () => { origClose.call(this, () => cb?.(closeError)); };
      return this;
    });
    const deleteSpy = vi.spyOn(NodeFileSystem.prototype, 'delete').mockRejectedValueOnce(unlinkError);

    const first = transport.close();
    const second = transport.close();
    expect(second).toBe(first);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).not.toHaveBeenCalled();

    finishServerClose();
    const firstFailure = await first.catch((error: unknown) => error);
    const secondFailure = await second.catch((error: unknown) => error);
    expect(secondFailure).toBe(firstFailure);
    expect(firstFailure).toBeInstanceOf(AggregateError);
    const aggregate = firstFailure as AggregateError;
    expect(aggregate.errors).toEqual([closeError, unlinkError]);
    expect(aggregate.cause).toBe(closeError);
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    const later = transport.close();
    expect(later).toBe(first);
    const laterFailure = await later.catch((error: unknown) => error);
    expect(laterFailure).toBe(firstFailure);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });

  it('close resolves when endpoint cleanup reports ENOENT', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    await transport.listen();
    const deleteSpy = vi.spyOn(NodeFileSystem.prototype, 'delete')
      .mockRejectedValueOnce(Object.assign(new Error('socket already missing'), { code: 'ENOENT' }));

    await expect(transport.close()).resolves.toBeUndefined();
    expect(deleteSpy).toHaveBeenCalledWith(path);
  });

  it('close rejects with the original non-ENOENT endpoint cleanup error', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    await transport.listen();
    const unlinkError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const deleteSpy = vi.spyOn(NodeFileSystem.prototype, 'delete')
      .mockRejectedValueOnce(unlinkError);

    await expect(transport.close()).rejects.toBe(unlinkError);
    expect(deleteSpy).toHaveBeenCalledWith(path);
    await expect(transport.listen()).rejects.toThrow(/already closed/);
    await expect(transport.close()).rejects.toBe(unlinkError);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });

  it('close preserves server and endpoint cleanup failures in an AggregateError', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    await transport.listen();
    const closeError = new Error('server close failed');
    const unlinkError = Object.assign(new Error('endpoint cleanup failed'), { code: 'EPERM' });
    const origClose = Server.prototype.close;
    const closeSpy = vi.spyOn(Server.prototype, 'close').mockImplementationOnce(function (
      this: Server,
      cb?: (err?: Error) => void,
    ) {
      return origClose.call(this, () => cb?.(closeError));
    });
    vi.spyOn(NodeFileSystem.prototype, 'delete').mockRejectedValueOnce(unlinkError);

    const failure = await transport.close().catch((error: unknown) => error);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError;
    expect(aggregate.errors).toEqual([closeError, unlinkError]);
    expect(aggregate.cause).toBe(closeError);
    await expect(transport.listen()).rejects.toThrow(/already closed/);
  });

  it('accepts a client connection and fires onConnect', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const connSeen = new Promise<Connection>((resolve) => {
      transport!.onConnect((c) => resolve(c));
    });
    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    const conn = await waitFor(connSeen, 'onConnect');
    expect(conn.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(transport.getConnections()).toHaveLength(1);
  });

  it('server.send reaches the client', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const connSeen = new Promise<Connection>((resolve) => {
      transport!.onConnect((c) => resolve(c));
    });
    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    const conn = await waitFor(connSeen, 'onConnect');
    const recv = nextLine(c);
    transport.send(conn.id, '{"hello":"world"}');
    const line = await waitFor(recv, 'client recv');
    expect(line).toBe('{"hello":"world"}');
  });

  it('server.broadcast reaches all clients', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    let connects = 0;
    const twoConnected = new Promise<void>((resolve) => {
      transport!.onConnect(() => {
        connects++;
        if (connects === 2) resolve();
      });
    });
    await transport.listen();
    const c1 = await connectClient(path);
    const c2 = await connectClient(path);
    clients.push(c1, c2);
    await waitFor(twoConnected, 'two connects');
    const r1 = nextLine(c1);
    const r2 = nextLine(c2);
    const { failed } = transport.broadcast('ping');
    expect(failed).toHaveLength(0);
    const [l1, l2] = await waitFor(Promise.all([r1, r2]), 'broadcast recv');
    expect(l1).toBe('ping');
    expect(l2).toBe('ping');
  });

  it('client disconnect fires onDisconnect', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const connRegistered = new Promise<void>((resolve) => {
      transport!.onConnect(() => resolve());
    });
    const gone = new Promise<Connection>((resolve) => {
      transport!.onDisconnect((c, _reason) => resolve(c));
    });
    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    await connRegistered;
    c.end();
    const conn = await waitFor(gone, 'onDisconnect');
    expect(conn.id).toMatch(/^[0-9a-f-]{36}$/);
    // phase 370: src 已先 connections.delete(id) 后 safeFire(disconnectCbs)、gone 解析后 getConnections 已空
    expect(transport.getConnections()).toHaveLength(0);
  });

  it('client message fires onMessage', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const got = new Promise<{ conn: Connection; data: string }>((resolve) => {
      transport!.onMessage((conn, data) => resolve({ conn, data }));
    });
    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    c.write('{"type":"interrupt"}\n');
    const { data } = await waitFor(got, 'onMessage');
    expect(data).toBe('{"type":"interrupt"}');
  });

  it('throws on send to unknown connectionId', async () => {
    transport = makeTransport();
    await transport.listen();
    expect(() => transport!.send('not-a-real-id', 'x')).toThrow(/unknown connection/);
  });

  it('handles many concurrent connections independently', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const conns: Connection[] = [];
    // phase 368: 替 recursive setTimeout polling — onConnect 事件触发 resolve.
    const fiveConnectsP = new Promise<void>((resolve) => {
      transport!.onConnect((c) => {
        conns.push(c);
        if (conns.length >= 5) resolve();
      });
    });
    // phase 370: 同模式 onDisconnect Promise 等 cs[2].destroy() 后 getConnections().length === 4
    const fourLeftP = new Promise<void>((resolve) => {
      transport!.onDisconnect(() => {
        if (transport!.getConnections().length === 4) resolve();
      });
    });
    await transport.listen();

    const cs = await Promise.all([0, 1, 2, 3, 4].map(() => connectClient(path)));
    clients.push(...cs);
    await waitFor(fiveConnectsP, '5 connects');

    const recvs = cs.map((c) => nextLine(c));
    const { failed: failed1 } = transport.broadcast('hi');
    expect(failed1).toHaveLength(0);
    const lines = await waitFor(Promise.all(recvs), 'all receive');
    expect(lines).toEqual(['hi', 'hi', 'hi', 'hi', 'hi']);

    cs[2].destroy();
    await fourLeftP;
    const recvs2 = [cs[0], cs[1], cs[3], cs[4]].map((c) => nextLine(c));
    const { failed: failed2 } = transport.broadcast('again');
    expect(failed2).toHaveLength(0);
    const lines2 = await waitFor(Promise.all(recvs2), 'remaining receive');
    expect(lines2).toEqual(['again', 'again', 'again', 'again']);
    expect(transport.getConnections()).toHaveLength(4);
  });

  it('recovers a stale UDS endpoint left by a killed process and accepts only new connections', async () => {
    const path = makeSocketPath();
    const child = spawn(process.execPath, [
      '-e',
      'const net=require("node:net");const s=net.createServer().listen(process.argv[1],()=>process.stdout.write("READY\\n"));',
      path,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    try {
      const readyP = new Promise<void>((resolve, reject) => {
        let stdout = '';
        child.stdout!.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('READY\n')) resolve();
        });
        child.once('error', reject);
        child.once('exit', (code, signal) => {
          reject(new Error(`stale UDS child exited before ready: code=${code} signal=${signal}`));
        });
      });
      await waitFor(readyP, 'stale UDS child ready');

      const exitedP = once(child, 'exit');
      child.kill('SIGKILL');
      await waitFor(exitedP, 'stale UDS child exit');

      const staleStat = await fs.lstat(path);
      expect(staleStat.isSocket()).toBe(true);

      transport = makeTransport(path);
      const connectedP = new Promise<Connection>((resolve) => {
        transport!.onConnect((conn) => resolve(conn));
      });
      await transport.listen();
      const c = await connectClient(path);
      clients.push(c);
      const newConn = await waitFor(connectedP, 'new connection after stale UDS recovery');
      expect(transport.getConnections()).toEqual([newConn]);
      expect(transport.getConnections()).toHaveLength(1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const cleanupExitP = once(child, 'exit');
        child.kill('SIGKILL');
        await waitFor(cleanupExitP, 'stale UDS child cleanup').catch(() => undefined);
      }
    }
  });

  it('rejects an empty concrete UDS endpoint at construction', () => {
    expect(() => new UnixDomainSocketTransport({
      fs: new NodeFileSystem({ baseDir: getHostTmpDir() }),
      socketPath: '',
    })).toThrow('socketPath required');
  });


  it('refuses to steal a socket held by a live listener', async () => {
    const path = makeSocketPath();
    const t1 = makeTransport(path);
    await t1.listen();
    const t2 = makeTransport(path);
    await expect(t2.listen()).rejects.toThrow(
      `socket ${path} is in use by a live process`,
    );
    await t1.close();
  });

  it('splits and merges TCP chunks into whole-line messages', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const msgs: string[] = [];
    const fourMsgsP = new Promise<void>((resolve) => {
      transport!.onMessage((_c, d) => {
        msgs.push(d);
        if (msgs.length === 4) resolve();
      });
    });
    const connRegistered = new Promise<void>((resolve) => {
      transport!.onConnect(() => resolve());
    });
    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    await connRegistered;
    c.write('a\nb\nc\n');
    c.write('hel');
    c.write('lo\n');
    await fourMsgsP;
    expect(msgs).toEqual(['a', 'b', 'c', 'hello']);
  });

  it('rejects new connections after close', async () => {
    const socketPath = makeSocketPath();
    const t = makeTransport(socketPath);
    await t.listen();
    await t.close();
    await waitForCondition(() => !existsSync(socketPath));
    await expect(connectClient(socketPath)).rejects.toThrow();
  });

  it('close during pending listen rejects listen', async () => {
    const path = makeSocketPath();
    const t = makeTransport(path);
    const p = t.listen();
    await t.close();
    await expect(p).rejects.toThrow(/closed during listen/);
  });

  it('throws on double listen', async () => {
    transport = makeTransport();
    await transport.listen();
    await expect(transport.listen()).rejects.toThrow(
      /already listening/,
    );
  });

  it('isolates exceptions thrown in onMessage callbacks and fires onTransportError', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const errors: TransportErrorEvent[] = [];
    const got: string[] = [];
    const twoErrsP = new Promise<void>((resolve) => {
      transport!.onTransportError((evt) => {
        errors.push(evt);
        if (errors.length >= 2) resolve();
      });
    });
    transport.onMessage(() => {
      throw new Error('cb1 boom');
    });
    const twoMsgsP = new Promise<void>((resolve) => {
      transport!.onMessage((_c, d) => {
        got.push(d);
        if (got.length === 2) resolve();
      });
    });
    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    c.write('a\nb\n');
    await Promise.all([twoMsgsP, twoErrsP]);
    expect(got).toEqual(['a', 'b']);
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors[0]).toMatchObject({ kind: 'callback_error', callbackName: 'onMessage' });
  });

  it('broadcast returns empty failed list when no connections', async () => {
    transport = makeTransport();
    await transport.listen();
    const result = transport.broadcast('hello');
    expect(result.failed).toEqual([]);
  });

  it('onDisconnect receives undefined reason on normal close', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    let disconnectReason: Error | undefined = new Error('should-be-overwritten');
    const disconnected = new Promise<void>((resolve) => {
      transport!.onDisconnect((_c, reason) => {
        disconnectReason = reason;
        resolve();
      });
    });
    const connRegistered = new Promise<void>((resolve) => {
      transport!.onConnect(() => resolve());
    });
    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    await connRegistered;
    c.end();
    await disconnected;
    expect(disconnectReason).toBeUndefined();
  });

  it('emits server_error via onTransportError', async () => {
    transport = makeTransport();
    const errors: TransportErrorEvent[] = [];
    const serverErrorP = new Promise<void>((resolve) => {
      transport!.onTransportError((evt) => {
        if (evt.kind === 'server_error') {
          errors.push(evt);
          resolve();
        }
      });
    });
    await transport.listen();
    // Simulate a server-level error by forcing the internal server to emit 'error'
    const server = (transport as unknown as { server: import('node:net').Server }).server;
    server.emit('error', new Error('simulated server error'));
    await serverErrorP;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ kind: 'server_error' });
    expect(errors[0].error.message).toBe('simulated server error');
  });

  it('delivers empty messages from consecutive delimiters', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const msgs: string[] = [];
    const threeMsgsP = new Promise<void>((resolve) => {
      transport!.onMessage((_c, d) => {
        msgs.push(d);
        if (msgs.length === 3) resolve();
      });
    });
    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    c.write('a\n\nb\n');
    await threeMsgsP;
    expect(msgs).toEqual(['a', '', 'b']);
  });

  it('throws when listen is called after close', async () => {
    const t = makeTransport();
    await t.listen();
    await t.close();
    await expect(t.listen()).rejects.toThrow(
      /already closed/,
    );
  });

  it('broadcast delivers to remaining clients and reports exact write_failed failures (TR-PARTIAL)', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const conns: Connection[] = [];
    const twoConnectedP = new Promise<void>((resolve) => {
      transport!.onConnect((conn) => {
        conns.push(conn);
        if (conns.length === 2) resolve();
      });
    });
    await transport.listen();
    const c1 = await connectClient(path);
    const c2 = await connectClient(path);
    clients.push(c1, c2);
    await waitFor(twoConnectedP, 'two connections for partial broadcast');

    const transportErrors: TransportErrorEvent[] = [];
    transport.onTransportError((evt) => { transportErrors.push(evt); });
    let markDelivered!: (line: string) => void;
    const deliveredP = new Promise<string>((resolve) => { markDelivered = resolve; });
    for (const client of [c1, c2]) {
      client.on('data', (chunk: string) => markDelivered(chunk));
    }

    const writeErr = new Error('broken pipe');
    const origWrite = Socket.prototype.write;
    let failNextBroadcastWrite = true;
    vi.spyOn(Socket.prototype, 'write').mockImplementation(function (
      this: Socket,
      chunk: unknown,
      ...rest: unknown[]
    ) {
      if (chunk === 'partial-msg\n' && failNextBroadcastWrite) {
        failNextBroadcastWrite = false;
        throw writeErr;
      }
      return (origWrite as (...args: unknown[]) => boolean).apply(this, [chunk, ...rest]);
    });

    const { failed } = transport.broadcast('partial-msg');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error).toBe(writeErr);
    expect(conns.some((conn) => conn.id === failed[0]?.connectionId)).toBe(true);
    expect(transportErrors).toEqual([
      expect.objectContaining({
        kind: 'write_failed',
        connectionId: failed[0]?.connectionId,
        error: writeErr,
      }),
    ]);
    await expect(waitFor(deliveredP, 'other client receives partial-msg')).resolves.toBe('partial-msg\n');
  });

  it('passes abrupt socket errors to onDisconnect without emitting server_error (TR-ERROR)', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const origSetEncoding = Socket.prototype.setEncoding;
    let lastEncodedSocket: Socket | undefined;
    vi.spyOn(Socket.prototype, 'setEncoding').mockImplementation(function (
      this: Socket,
      encoding: BufferEncoding,
      cb?: () => void,
    ) {
      lastEncodedSocket = this;
      return origSetEncoding.call(this, encoding, cb);
    });

    const transportErrors: TransportErrorEvent[] = [];
    transport.onTransportError((evt) => { transportErrors.push(evt); });
    let serverSock: Socket | undefined;
    const connectedP = new Promise<Connection>((resolve) => {
      transport!.onConnect((conn) => {
        serverSock = lastEncodedSocket;
        resolve(conn);
      });
    });
    const disconnectedP = new Promise<{ conn: Connection; reason?: Error }>((resolve) => {
      transport!.onDisconnect((conn, reason) => resolve({ conn, reason }));
    });

    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    const conn = await waitFor(connectedP, 'onConnect before abrupt destroy');
    expect(serverSock).toBeDefined();

    const abruptErr = new Error('abrupt server-side socket failure');
    serverSock!.destroy(abruptErr);
    const disconnected = await waitFor(disconnectedP, 'onDisconnect after abrupt destroy');
    expect(disconnected.conn).toEqual(conn);
    expect(disconnected.reason).toBe(abruptErr);
    expect(transportErrors.filter((evt) => evt.kind === 'server_error')).toEqual([]);
  });

  it('isolates throwing onConnect and onDisconnect callbacks and reports callback_error (TR-CALLBACK-LIFE)', async () => {
    const path = makeSocketPath();
    transport = makeTransport(path);
    const connectErr = new Error('onConnect callback boom');
    const disconnectErr = new Error('onDisconnect callback boom');
    const transportErrors: TransportErrorEvent[] = [];
    transport.onTransportError((evt) => { transportErrors.push(evt); });

    let secondConnectSeen = false;
    let secondDisconnectSeen = false;
    let markSecondConnect!: () => void;
    let markSecondDisconnect!: () => void;
    const secondConnectP = new Promise<void>((resolve) => { markSecondConnect = resolve; });
    const secondDisconnectP = new Promise<void>((resolve) => { markSecondDisconnect = resolve; });

    transport.onConnect(() => { throw connectErr; });
    transport.onConnect(() => {
      secondConnectSeen = true;
      markSecondConnect();
    });
    transport.onDisconnect(() => { throw disconnectErr; });
    transport.onDisconnect(() => {
      secondDisconnectSeen = true;
      markSecondDisconnect();
    });

    await transport.listen();
    const c = await connectClient(path);
    clients.push(c);
    await waitFor(secondConnectP, 'second onConnect callback');
    c.end();
    await waitFor(secondDisconnectP, 'second onDisconnect callback');

    expect(secondConnectSeen).toBe(true);
    expect(secondDisconnectSeen).toBe(true);
    expect(transportErrors).toEqual([
      { kind: 'callback_error', callbackName: 'onConnect', error: connectErr },
      { kind: 'callback_error', callbackName: 'onDisconnect', error: disconnectErr },
    ]);
  });
});
