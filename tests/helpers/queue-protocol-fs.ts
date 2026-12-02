/**
 * Test double adapter for the R1 queue-protocol admission.
 *
 * Partial FileSystem fakes predate the v2 root marker and often omit `read`,
 * `syncSync` or return non-durable write receipts. Production requires both the
 * marker and a durable receipt, so this adapter exposes an already-activated
 * `{version:2}` protocol without changing the fake's task/file behaviour.
 *
 * It never bypasses a test's task-write failure: only the protocol path is
 * answered here. `stubMissingWriteAtomic` is for cancel/move-race fakes that do
 * not implement writes at all; callers must opt in explicitly.
 */
export interface QueueProtocolFsOptions {
  readonly stubMissingWriteAtomic?: boolean;
}

export function withQueueProtocol<T extends object>(
  fs: T,
  options: QueueProtocolFsOptions = {},
): T {
  const target = fs as unknown as Record<string, unknown>;
  return new Proxy(fs, {
    get(obj, prop) {
      if (prop === 'read') {
        return async (path: string) => {
          if (path === 'tasks/queues/protocol.json') return JSON.stringify({ version: 2 });
          const read = (obj as unknown as { read?: (p: string) => Promise<string> }).read;
          if (read === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return read.call(obj, path);
        };
      }
      if (prop === 'syncSync') {
        return (path: string) => {
          const sync = (obj as unknown as { syncSync?: (p: string) => void }).syncSync;
          if (sync !== undefined) return sync.call(obj, path);
          return undefined;
        };
      }
      if (prop === 'writeAtomic' && options.stubMissingWriteAtomic === true
        && typeof target.writeAtomic !== 'function') {
        return async () => ({ kind: 'durable' });
      }
      const value = Reflect.get(obj, prop) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(obj) : value;
    },
  }) as T;
}
