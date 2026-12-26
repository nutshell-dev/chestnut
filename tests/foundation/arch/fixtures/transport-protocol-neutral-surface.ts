import type { Connection, Transport } from '../../../../src/foundation/transport/index.js';

export function acceptedAndRejectedTransportSurface(transport: Transport, conn: Connection): void {
  void transport.listen();
  void transport.close();
  void transport.send(conn.id, 'payload');
  void transport.broadcast('payload');
  void transport.getConnections();

  // @ts-expect-error Transport.listen is protocol-neutral and never accepts an endpoint argument
  void transport.listen('/tmp/chestnut.sock');
  // @ts-expect-error Transport public surface never exposes socketPath
  void transport.socketPath;
  // @ts-expect-error Transport public surface never exposes wsUrl
  void transport.wsUrl;
  // @ts-expect-error Transport public surface never exposes raw socket handles
  void transport.socket;
  // @ts-expect-error Connection public surface never exposes raw socket handles
  void conn.socket;
}
